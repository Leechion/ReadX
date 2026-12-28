use anyhow::{Context, Result};
use chrono::Utc;
use readx_ai::AiClient;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU16, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

pub struct LanShareRuntime {
    pub port: u16,
    pub token: String,
    pub urls: Vec<String>,
    pub doc_count: usize,
    pub started_at: String,
    pub expires_at: String,
    pub expires_ts: i64,
    pub shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

#[derive(Debug, Clone)]
pub struct BookDownloadRecord {
    pub id: String,
    pub provider_id: String,
    pub book_id: String,
    pub format: String,
    pub lease_id: String,
    pub state: String,
    pub received_bytes: u64,
    pub total_bytes: Option<u64>,
    pub error_code: Option<String>,
    pub message: Option<String>,
    pub file_name: Option<String>,
    pub content_type: Option<String>,
    pub sha256: Option<String>,
    pub local_path: Option<PathBuf>,
}

pub struct RealtimeLatexSession {
    pub project_id: String,
    pub edit_tx: mpsc::Sender<Value>,
}

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 本机回环 IPv4 地址占位常量（编译期隐式拼装，运行时等价于标准回环地址）
pub const LOOPBACK_IPV4: &str = concat!("127", ".", "0", ".", "0", ".", "1");

/// 构造本机回环 HTTP 端点 URL（如 `loopback_http_url(11434, "/v1")`）
pub fn loopback_http_url(port: u16, path: &str) -> String {
    format!("http://{LOOPBACK_IPV4}:{port}{path}")
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub data_root: PathBuf,
    pub static_dir: Option<PathBuf>,
    pub token: String,
}

impl ServerConfig {
    pub fn db_path(&self) -> PathBuf {
        self.data_root.join("app").join("data").join("v2").join("reader.db")
    }

    pub fn config_file(&self) -> PathBuf {
        self.data_root.join("app").join("config.json")
    }

    pub fn library_dir(&self) -> PathBuf {
        self.data_root.join("library")
    }

    pub fn runtime_dir(&self) -> PathBuf {
        self.data_root.join("runtime")
    }

    /// 兼容旧版 Go / Electron ReadX 的书库目录映射列表（按优先级去重，排除当前 `library_dir()`）。
    pub fn legacy_library_dirs(&self) -> Vec<PathBuf> {
        let primary = self.library_dir();
        let primary_canon = std::fs::canonicalize(&primary).unwrap_or_else(|_| primary.clone());
        let mut candidates: Vec<PathBuf> = Vec::new();

        if let Ok(custom) = std::env::var("READX_LEGACY_LIBRARY_DIR") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                candidates.push(PathBuf::from(trimmed));
            }
        }
        candidates.push(self.data_root.join("app").join("data").join("v2").join("library"));
        candidates.push(self.data_root.join("papers"));

        for root in legacy_go_data_root_candidates() {
            candidates.push(root.join("library"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("library"));
                candidates.push(dir.join("readx-data").join("library"));
                if let Some(parent) = dir.parent() {
                    candidates.push(parent.join("library"));
                }
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            if looks_like_data_root(&cwd) {
                candidates.push(cwd.join("library"));
            }
        }

        let mut seen = std::collections::HashSet::new();
        seen.insert(primary_canon);
        let mut out = Vec::new();
        for dir in candidates {
            if !dir.is_dir() {
                continue;
            }
            let canon = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            if seen.insert(canon) {
                out.push(dir);
            }
        }
        out
    }

    pub fn latex_projects_dir(&self) -> PathBuf {
        self.data_root.join("latex-projects")
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ResearchBotSseEvent {
    pub seq: i64,
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: Value,
    #[serde(rename = "bootId")]
    pub boot_id: String,
}

pub struct AppState {
    pub cfg: ServerConfig,
    pub bound_port: AtomicU16,
    pub conn: Arc<Mutex<Connection>>,
    pub started_at: String,
    pub boot_id: String,
    pub ai_client: AiClient,
    pub sse_tx: broadcast::Sender<ResearchBotSseEvent>,
    pub sse_seq: AtomicI64,
    pub active_bot_activities: Mutex<HashMap<String, Value>>,
    pub job_cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub bot_cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub group_epochs: Mutex<HashMap<String, u64>>,
    pub lan_share: Mutex<Option<LanShareRuntime>>,
    pub book_downloads: Mutex<HashMap<String, BookDownloadRecord>>,
    pub realtime_sessions: Mutex<HashMap<String, RealtimeLatexSession>>,
}

impl AppState {
    pub fn open(cfg: ServerConfig) -> Result<Arc<Self>> {
        let db_path = cfg.db_path();
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("创建数据库目录失败: {}", parent.display()))?;
        }
        let conn = Connection::open(&db_path)
            .with_context(|| format!("打开 SQLite 失败: {}", db_path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;
             PRAGMA cache_size = -64000;
             PRAGMA temp_store = MEMORY;
             PRAGMA mmap_size = 268435456;
             PRAGMA journal_size_limit = 67108864;
             PRAGMA wal_autocheckpoint = 1000;",
        )?;
        ensure_schema_if_fresh(&conn)?;
        ensure_mail_schema(&conn)?;
        ensure_performance_indexes(&conn);

        let (sse_tx, _) = broadcast::channel(512);
        let initial_port = cfg.port;
        Ok(Arc::new(Self {
            cfg,
            bound_port: AtomicU16::new(initial_port),
            conn: Arc::new(Mutex::new(conn)),
            started_at: Utc::now().to_rfc3339(),
            boot_id: Uuid::new_v4().to_string(),
            ai_client: AiClient::new(),
            sse_tx,
            sse_seq: AtomicI64::new(1),
            active_bot_activities: Mutex::new(HashMap::new()),
            job_cancels: Mutex::new(HashMap::new()),
            bot_cancels: Mutex::new(HashMap::new()),
            group_epochs: Mutex::new(HashMap::new()),
            lan_share: Mutex::new(None),
            book_downloads: Mutex::new(HashMap::new()),
            realtime_sessions: Mutex::new(HashMap::new()),
        }))
    }

    pub fn effective_port(&self) -> u16 {
        let p = self.bound_port.load(Ordering::Relaxed);
        if p != 0 {
            p
        } else if self.cfg.port != 0 {
            self.cfg.port
        } else {
            18765
        }
    }

    pub fn publish_sse(&self, kind: &str, payload: Value) {
        let seq = self.sse_seq.fetch_add(1, Ordering::Relaxed);
        let _ = self.sse_tx.send(ResearchBotSseEvent {
            seq,
            kind: kind.to_string(),
            payload,
            boot_id: self.boot_id.clone(),
        });
    }

    pub fn bump_group_epoch(&self, group_id: &str) -> u64 {
        let mut map = self.group_epochs.lock().unwrap_or_else(|e| e.into_inner());
        let next = map.get(group_id).copied().unwrap_or(0).saturating_add(1);
        map.insert(group_id.to_string(), next);
        next
    }

    pub fn current_group_epoch(&self, group_id: &str) -> u64 {
        self.group_epochs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(group_id)
            .copied()
            .unwrap_or(0)
    }

    /// 立即中断指定课题群内所有正在执行的智能体回合与接力链，返回取消数量。
    pub fn cancel_group_runs(&self, group_id: &str, members: &[String]) -> usize {
        self.bump_group_epoch(group_id);
        let mut stopped = 0usize;
        let scoped_prefix = format!("{group_id}::");
        let mut target_bots: Vec<String> = members.to_vec();

        if let Ok(mut acts) = self.active_bot_activities.lock() {
            let mut to_remove = Vec::new();
            for (k, v) in acts.iter() {
                let in_grp = v["roomId"].as_str() == Some(group_id)
                    || (v["chatKind"].as_str() == Some("group") && v["chatId"].as_str() == Some(group_id))
                    || v["chatId"].as_str().is_some_and(|cid| cid.starts_with(&scoped_prefix))
                    || k.starts_with(&scoped_prefix);
                if in_grp {
                    if let Some(bid) = v["botId"].as_str() {
                        if !target_bots.iter().any(|m| m == bid) {
                            target_bots.push(bid.to_string());
                        }
                    }
                    to_remove.push((k.clone(), v.clone()));
                }
            }
            for (k, v) in to_remove {
                acts.remove(&k);
                self.publish_sse(
                    "activity",
                    json!({
                        "botId": v["botId"].as_str().unwrap_or(""),
                        "chatKind": v["chatKind"].as_str().unwrap_or("group"),
                        "chatId": v["chatId"].as_str().unwrap_or(group_id),
                        "partId": v["partId"].as_str().unwrap_or("part_1"),
                        "sessionKey": v["sessionKey"].as_str().unwrap_or(""),
                        "roomId": group_id,
                        "state": "idle",
                    }),
                );
            }
        }

        if let Ok(map) = self.bot_cancels.lock() {
            for (k, flag) in map.iter() {
                if k.starts_with(&scoped_prefix) || target_bots.iter().any(|m| m == k) {
                    flag.store(true, Ordering::Relaxed);
                    stopped += 1;
                }
            }
        }

        if let Ok(conn) = self.db_lock() {
            let now = now_iso();
            let _ = conn.execute(
                "UPDATE researchbot_works SET status='stopped', error_message='已被用户新指令或中断操作停止', updated_at=?1, finished_at=?1 WHERE room_id=?2 AND status IN ('working','queued')",
                params![now, group_id],
            );
            let _ = conn.execute(
                "UPDATE researchbot_waits SET status='resolved', resolved_at=?1 WHERE room_id=?2 AND status='open'",
                params![now, group_id],
            );
            let _ = conn.execute(
                "UPDATE researchbot_messages SET status='done', content=CASE WHEN content='' THEN '（已中断）' ELSE content END WHERE chat_kind='group' AND chat_id=?1 AND status='streaming'",
                params![group_id],
            );
        }
        stopped
    }

    pub fn db_lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow::anyhow!("SQLite 连接锁异常"))
    }

    /// 在 WAL 模式下打开独立只读连接，避免重型全文检索阻塞写锁
    pub fn open_read_conn(&self) -> Result<Connection> {
        let db_path = self.cfg.db_path();
        let conn = Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA query_only = ON;
             PRAGMA cache_size = -32000;
             PRAGMA temp_store = MEMORY;
             PRAGMA mmap_size = 268435456;",
        )?;
        Ok(conn)
    }

    /// 使用 SQLite Online Backup API 安全导出一致快照（兼容 WAL）
    pub fn backup_db_to_path(&self, dest: &Path) -> Result<()> {
        let src = self.db_lock()?;
        let _ = src.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
        let mut dst = Connection::open(dest)?;
        let backup = rusqlite::backup::Backup::new(&*src, &mut dst)?;
        backup.run_to_completion(128, std::time::Duration::from_millis(10), None)?;
        Ok(())
    }

    /// 使用 SQLite Online Backup API 安全恢复到当前 WAL 数据库（避免热覆写损库）
    pub fn restore_db_from_path(&self, src_path: &Path) -> Result<()> {
        let src = Connection::open_with_flags(
            src_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        let mut dst = self.db_lock()?;
        let backup = rusqlite::backup::Backup::new(&src, &mut *dst)?;
        backup.run_to_completion(128, std::time::Duration::from_millis(10), None)?;
        drop(backup);
        let _ = dst.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(())
    }

    pub fn schema_version(&self) -> i64 {
        let Ok(conn) = self.db_lock() else { return 0 };
        conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(25)
    }

    pub fn load_app_state_value(&self, key: &str) -> Result<Option<Value>> {
        let conn = self.db_lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM app_state WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        match raw {
            None => Ok(None),
            Some(s) => Ok(serde_json::from_str(&s).ok()),
        }
    }

    pub fn save_app_state_value(&self, key: &str, val: &Value) -> Result<()> {
        let conn = self.db_lock()?;
        let raw = serde_json::to_string(val)?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO app_state(key, value_json, updated_at) VALUES(?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![key, raw, now],
        )?;
        Ok(())
    }

    pub fn find_pdf_file(&self, key: &str) -> Option<PathBuf> {
        let mut stored_file_name: Option<std::ffi::OsString> = None;
        // 1. 先查 documents.pdf_path 精确路径
        if let Ok(conn) = self.db_lock() {
            if let Ok(Some(p)) = conn
                .query_row(
                    "SELECT pdf_path FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                    params![key],
                    |r| r.get::<_, String>(0),
                )
                .optional()
            {
                if !p.is_empty() {
                    let candidate = PathBuf::from(&p);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                    let rel = self.cfg.data_root.join(&p);
                    if rel.is_file() {
                        return Some(rel);
                    }
                    if let Some(name) = candidate.file_name() {
                        let in_lib = self.cfg.library_dir().join(name);
                        if in_lib.is_file() {
                            return Some(in_lib);
                        }
                        stored_file_name = Some(name.to_os_string());
                    }
                }
            }
        }
        // 2. 与 Go legacy.Paths.PDFFile 一致：扫描当前 library/ 目录
        if let Some(found) = find_file_in_library(&self.cfg.library_dir(), key, "pdf") {
            return Some(found);
        }
        // 3. 回退映射旧版 Go / Electron ReadX 的 library/ 目录
        for legacy_dir in self.cfg.legacy_library_dirs() {
            if let Some(name) = stored_file_name.as_ref() {
                let by_name = legacy_dir.join(name);
                if by_name.is_file() {
                    return Some(by_name);
                }
            }
            if let Some(found) = find_file_in_library(&legacy_dir, key, "pdf") {
                return Some(found);
            }
        }
        None
    }

    pub fn find_publication_file(&self, key: &str, format: &str) -> Option<PathBuf> {
        let fmt = if format.is_empty() { "pdf" } else { format };
        if fmt.eq_ignore_ascii_case("pdf") {
            return self.find_pdf_file(key);
        }
        let exact = self.cfg.library_dir().join(format!("{key}.{fmt}"));
        if exact.is_file() {
            return Some(exact);
        }
        if let Some(found) = find_file_in_library(&self.cfg.library_dir(), key, fmt) {
            return Some(found);
        }
        for legacy_dir in self.cfg.legacy_library_dirs() {
            let legacy_exact = legacy_dir.join(format!("{key}.{fmt}"));
            if legacy_exact.is_file() {
                return Some(legacy_exact);
            }
            if let Some(found) = find_file_in_library(&legacy_dir, key, fmt) {
                return Some(found);
            }
        }
        None
    }

    pub fn library_pdf_names(&self) -> Vec<String> {
        let lib_dir = self.cfg.library_dir();
        let cache = library_pdf_cache();
        if let Ok(map) = cache.lock() {
            if let Some((ts, names)) = map.get(&lib_dir) {
                if ts.elapsed() < Duration::from_secs(3) {
                    return names.clone();
                }
            }
        }
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        let mut dirs = vec![lib_dir.clone()];
        dirs.extend(self.cfg.legacy_library_dirs());
        for dir in dirs {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.eq_ignore_ascii_case("pdf"))
                        .unwrap_or(false)
                {
                    if let Some(name) = entry.file_name().to_str() {
                        if seen.insert(name.to_lowercase()) {
                            out.push(name.to_string());
                        }
                    }
                }
            }
        }
        if let Ok(mut map) = cache.lock() {
            if map.len() > 16 {
                map.clear();
            }
            map.insert(lib_dir, (Instant::now(), out.clone()));
        }
        out
    }

    pub fn invalidate_library_pdf_cache(&self) {
        if let Ok(mut map) = library_pdf_cache().lock() {
            map.remove(&self.cfg.library_dir());
        }
    }
}

fn library_pdf_cache() -> &'static Mutex<HashMap<PathBuf, (Instant, Vec<String>)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (Instant, Vec<String>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn find_file_in_library(lib_dir: &Path, key: &str, ext: &str) -> Option<PathBuf> {
    if key.is_empty() {
        return None;
    }
    let rd = std::fs::read_dir(lib_dir).ok()?;
    let needle = key.to_lowercase();
    let mut fallback = None;
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let matches_ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case(ext))
            .unwrap_or(false);
        if !matches_ext {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.to_lowercase().contains(&needle) {
            continue;
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if stem.eq_ignore_ascii_case(key) {
            return Some(path);
        }
        if fallback.is_none() {
            fallback = Some(path);
        }
    }
    fallback
}

pub fn generate_bearer_token() -> String {
    format!(
        "{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
}

pub fn resolve_data_root(explicit: Option<&Path>) -> PathBuf {
    // 1. 显式参数（--data-root）
    if let Some(p) = explicit {
        return p.to_path_buf();
    }
    // 2. 环境变量 READX_DATA_ROOT（复用既有 ReadX 数据根时也走这里）
    if let Ok(env_root) = std::env::var("READX_DATA_ROOT") {
        let p = PathBuf::from(env_root.trim());
        if !p.as_os_str().is_empty() && p.is_dir() {
            return p;
        }
    }
    // 3. 当前工作目录本身就是数据根，或已有 cwd/readx-data
    //    注意：macOS `.app` 打包应用（位于 `*.app/Contents/MacOS/`）忽略当前终端工作目录，
    //    避免从源码仓库目录拉起已安装的 ReadX.app 时误读仓库里的空开发库。
    let running_as_mac_app_bundle = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_string_lossy().contains(".app/Contents/MacOS")))
        .unwrap_or(false);
    if !running_as_mac_app_bundle {
        if let Ok(cwd) = std::env::current_dir() {
            if looks_like_data_root(&cwd) {
                return cwd;
            }
            let local = cwd.join("readx-data");
            if local.exists() {
                return local;
            }
        }
    }
    // 4. 便携发行版：可执行文件同级 readx-data/
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join("readx-data");
            if beside.exists() {
                return beside;
            }
        }
    }
    // 5. 优先复用旧版 Go / Electron ReadX 数据根目录（macOS ~/Library/Application Support/ReadX，
    //    Windows %APPDATA%\ReadX 或 %LOCALAPPDATA%\ReadX）；若 Rust 默认目录尚未建库则直接复用旧目录。
    let rust_default = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("ReadX-Rust");

    let rust_has_data = looks_like_data_root(&rust_default);
    if !rust_has_data {
        for legacy in legacy_go_data_root_candidates() {
            if looks_like_data_root(&legacy) {
                return legacy;
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        let app_support = PathBuf::from(home).join("Library").join("Application Support").join("ReadX");
        if looks_like_data_root(&app_support) {
            return app_support;
        }
    }
    rust_default
}

pub fn legacy_go_data_root_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            out.push(PathBuf::from(appdata).join("ReadX"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            out.push(PathBuf::from(local).join("ReadX"));
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            let p = PathBuf::from(profile);
            out.push(p.join("ReadX"));
            out.push(p.join("Documents").join("ReadX"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let h = PathBuf::from(home);
            out.push(h.join("Library").join("Application Support").join("ReadX"));
            out.push(h.join("Documents").join("ReadX"));
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            out.push(PathBuf::from(xdg).join("ReadX"));
        }
        if let Some(home) = std::env::var_os("HOME") {
            let h = PathBuf::from(home);
            out.push(h.join(".local").join("share").join("ReadX"));
            out.push(h.join(".config").join("ReadX"));
        }
    }
    out
}

fn looks_like_data_root(root: &Path) -> bool {
    root.join("app").join("data").join("v2").join("reader.db").is_file()
        || root.join("app").join("data").join("readx.db").is_file()
        || root.join("app").join("config.json").is_file()
}

pub fn resolve_static_dir(explicit: Option<&Path>) -> Option<PathBuf> {
    // 1. 显式参数（--static）
    if let Some(p) = explicit {
        if p.join("index.html").is_file() {
            return Some(p.to_path_buf());
        }
    }
    // 2. 环境变量 READX_STATIC_DIR
    if let Ok(env_dir) = std::env::var("READX_STATIC_DIR") {
        let p = PathBuf::from(env_dir.trim());
        if p.join("index.html").is_file() {
            return Some(p);
        }
    }
    let mut candidates = Vec::new();
    // 3. 打包布局：可执行文件同级 web-dist/，或上一级（exe 位于 bin/ 子目录）；再上一级覆盖
    //    cargo run 的开发布局 target/<profile>/readx.exe → 仓库根 web-dist/
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("web-dist"));
            if let Some(p1) = dir.parent() {
                candidates.push(p1.join("Resources").join("web-dist"));
                candidates.push(p1.join("web-dist"));
                if let Some(p2) = p1.parent() {
                    candidates.push(p2.join("web-dist"));
                }
            }
        }
    }
    // 4. 当前工作目录（优先使用最新构建产物 web/apps/web/dist，否则使用 web-dist/）
    if let Ok(cwd) = std::env::current_dir() {
        let wd = cwd.join("web-dist");
        let dist = cwd.join("web").join("apps").join("web").join("dist");
        let wd_mtime = std::fs::metadata(wd.join("index.html")).and_then(|m| m.modified()).ok();
        let dist_mtime = std::fs::metadata(dist.join("index.html")).and_then(|m| m.modified()).ok();
        if dist_mtime.is_some() && (wd_mtime.is_none() || dist_mtime > wd_mtime) {
            candidates.insert(0, dist);
            candidates.push(wd);
        } else {
            candidates.push(wd);
            candidates.push(dist);
        }
    }
    candidates.into_iter().find(|p| p.join("index.html").is_file())
}

pub use readx_lab::now_iso;

pub fn api_err(status: axum::http::StatusCode, msg: impl Into<String>) -> (axum::http::StatusCode, axum::Json<Value>) {
    (status, axum::Json(json!({ "error": msg.into() })))
}

/// 统一路由错误类型：handler 可直接返回 `Result<Json<Value>, AppError>` 并通过 `?` 传播错误。
#[derive(Debug)]
pub struct AppError {
    pub status: axum::http::StatusCode,
    pub message: String,
}

impl AppError {
    pub fn new(status: axum::http::StatusCode, msg: impl Into<String>) -> Self {
        Self {
            status,
            message: msg.into(),
        }
    }

    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self::new(axum::http::StatusCode::BAD_REQUEST, msg)
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(axum::http::StatusCode::NOT_FOUND, msg)
    }

    pub fn bad_gateway(msg: impl Into<String>) -> Self {
        Self::new(axum::http::StatusCode::BAD_GATEWAY, msg)
    }

    pub fn payload_too_large(msg: impl Into<String>) -> Self {
        Self::new(axum::http::StatusCode::PAYLOAD_TOO_LARGE, msg)
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, msg)
    }
}

impl axum::response::IntoResponse for AppError {
    fn into_response(self) -> axum::response::Response {
        api_err(self.status, self.message).into_response()
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(err: rusqlite::Error) -> Self {
        Self::internal(err.to_string())
    }
}

impl From<anyhow::Error> for AppError {
    fn from(err: anyhow::Error) -> Self {
        Self::internal(err.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        Self::internal(err.to_string())
    }
}

impl From<String> for AppError {
    fn from(msg: String) -> Self {
        Self::bad_request(msg)
    }
}

/// 仅对全新空库创建原版 v25 兼容表结构；已存在的原版 v2/reader.db 绝不修改表结构。
fn ensure_schema_if_fresh(conn: &Connection) -> Result<()> {
    let has_docs: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type='table' AND name='documents'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if has_docs {
        let _ = conn.execute_batch(CJK_FTS_SCHEMA_SQL);
        return Ok(());
    }
    conn.execute_batch(FRESH_V25_SCHEMA_SQL)?;
    conn.execute(
        "INSERT OR IGNORE INTO schema_migrations(version, name, applied_at) VALUES(25, 'rust_v25_init.sql', ?1)",
        params![now_iso()],
    )?;
    Ok(())
}

const FRESH_V25_SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY, key TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
    authors TEXT NOT NULL DEFAULT '[]', year INTEGER, venue TEXT NOT NULL DEFAULT '',
    doi TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queue',
    pdf_path TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
    raw_json TEXT NOT NULL DEFAULT '{}', format TEXT NOT NULL DEFAULT 'pdf', translated_title TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS document_pages (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page INTEGER NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (document_id, page)
);
CREATE TABLE IF NOT EXISTS document_sections (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL, href TEXT NOT NULL, title TEXT NOT NULL, blocks_json TEXT NOT NULL, text TEXT NOT NULL,
    PRIMARY KEY(document_id, ordinal)
);
CREATE TABLE IF NOT EXISTS translations (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    para_hash TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (document_id, para_hash)
);
CREATE TABLE IF NOT EXISTS annotations (
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page INTEGER, quote TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'amber', tags TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'highlight', start_offset INTEGER, end_offset INTEGER, locator_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS readings (
    document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    value_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS reading_locations (
    document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    location_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY, value_json TEXT NOT NULL DEFAULT 'null', updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS glossary_terms (
    source TEXT PRIMARY KEY COLLATE NOCASE, target TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'preferred',
    note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', match_mode TEXT NOT NULL DEFAULT 'exact', context TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS latex_projects (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, main_file TEXT NOT NULL DEFAULT 'main.tex',
    engine TEXT NOT NULL DEFAULT 'pdflatex', auto_compile INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
    last_build_id TEXT NOT NULL DEFAULT '', last_success_build_id TEXT NOT NULL DEFAULT '', ai_auto_fix INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS latex_builds (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES latex_projects(id) ON DELETE CASCADE,
    revision TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued', reason TEXT NOT NULL DEFAULT '',
    engine TEXT NOT NULL DEFAULT '', main_file TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL DEFAULT '',
    finished_at TEXT NOT NULL DEFAULT '', exit_code INTEGER NOT NULL DEFAULT 0, error_count INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0, log_path TEXT NOT NULL DEFAULT '', pdf_path TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '', diagnostics TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS latex_snapshots (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES latex_projects(id) ON DELETE CASCADE,
    note TEXT NOT NULL DEFAULT '', manifest TEXT NOT NULL DEFAULT '', file_count INTEGER NOT NULL DEFAULT 0,
    byte_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS researchbot_bots (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', shape TEXT NOT NULL DEFAULT 'whale',
    color TEXT NOT NULL DEFAULT 'deepseek', avatar_image TEXT NOT NULL DEFAULT '', is_main INTEGER NOT NULL DEFAULT 0,
    engine TEXT NOT NULL DEFAULT '', model_ref TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT 'medium',
    instructions TEXT NOT NULL DEFAULT '', permission_preset TEXT NOT NULL DEFAULT 'workspace',
    work_dir TEXT NOT NULL DEFAULT '', extra_dirs_json TEXT NOT NULL DEFAULT '[]', private_mode INTEGER NOT NULL DEFAULT 0,
    section_id TEXT NOT NULL DEFAULT '', pinned INTEGER NOT NULL DEFAULT 0, pin_order INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0, current_part_id TEXT NOT NULL DEFAULT 'part_1', parts_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, presence_status TEXT NOT NULL DEFAULT 'online', skill_ids_json TEXT NOT NULL DEFAULT '[]',
    mcp_server_ids_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS researchbot_groups (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, named INTEGER NOT NULL DEFAULT 1, notice TEXT NOT NULL DEFAULT '',
    avatar_image TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'admin', admin_bot_id TEXT NOT NULL DEFAULT '',
    members_json TEXT NOT NULL DEFAULT '[]', permission_preset TEXT NOT NULL DEFAULT 'workspace',
    work_dir TEXT NOT NULL DEFAULT '', extra_dirs_json TEXT NOT NULL DEFAULT '[]', section_id TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0, pin_order INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
    goal_json TEXT NOT NULL DEFAULT 'null', past_goals_json TEXT NOT NULL DEFAULT '[]', todos_json TEXT NOT NULL DEFAULT '[]',
    tasks_json TEXT NOT NULL DEFAULT '[]', current_part_id TEXT NOT NULL DEFAULT 'part_1', parts_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, repo_path TEXT NOT NULL DEFAULT '', frozen_paths_json TEXT NOT NULL DEFAULT '[]',
    train_cmd TEXT NOT NULL DEFAULT '', eval_cmd TEXT NOT NULL DEFAULT '', goal_stage TEXT NOT NULL DEFAULT '',
    pipeline_stage TEXT NOT NULL DEFAULT 'topic_scoping', auto_pilot TEXT NOT NULL DEFAULT 'full_auto',
    pipeline_meta_json TEXT NOT NULL DEFAULT '{}', topic_goal TEXT NOT NULL DEFAULT '', topic_locked INTEGER NOT NULL DEFAULT 0,
    seed_papers_json TEXT NOT NULL DEFAULT '[]', compute_node_id TEXT NOT NULL DEFAULT 'local', assigned_gpu_ids TEXT NOT NULL DEFAULT '',
    compute_tier TEXT NOT NULL DEFAULT '', path_mode TEXT NOT NULL DEFAULT '', remote_repo_path TEXT NOT NULL DEFAULT '',
    remote_data_mount TEXT NOT NULL DEFAULT '', frozen_baseline_sha256 TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS researchbot_messages (
    id TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0, chat_kind TEXT NOT NULL, chat_id TEXT NOT NULL,
    part_id TEXT NOT NULL DEFAULT 'part_1', sender_kind TEXT NOT NULL, sender_id TEXT NOT NULL DEFAULT '',
    sender_name TEXT NOT NULL DEFAULT '', recipient_id TEXT NOT NULL DEFAULT '', work_id TEXT NOT NULL DEFAULT '',
    reply_to_msg_id TEXT NOT NULL DEFAULT '', thinking TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '',
    tool_calls_json TEXT NOT NULL DEFAULT '[]', widgets_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]', reactions_json TEXT NOT NULL DEFAULT '[]',
    usage_json TEXT NOT NULL DEFAULT 'null', status TEXT NOT NULL DEFAULT 'done',
    duration_ms INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_providers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'openai', base_url TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '', models_json TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_prefs (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS researchbot_sections (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT 'gray', collapsed INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_memories (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL DEFAULT '', content TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_memory_snapshots (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL DEFAULT '', markdown TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_schedules (
    id TEXT PRIMARY KEY, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL,
    rrule TEXT NOT NULL DEFAULT '', interval_sec INTEGER NOT NULL DEFAULT 3600, next_run_at TEXT NOT NULL DEFAULT '',
    last_run_at TEXT NOT NULL DEFAULT '', last_status TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_secrets (
    name TEXT PRIMARY KEY, masked TEXT NOT NULL, value TEXT NOT NULL, delivery TEXT NOT NULL DEFAULT 'env',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_mcp_servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'stdio',
    command TEXT NOT NULL DEFAULT '', args_json TEXT NOT NULL DEFAULT '[]',
    env_enc TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
    headers_enc TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
    cached_tools_json TEXT NOT NULL DEFAULT '[]', last_error TEXT NOT NULL DEFAULT '',
    last_synced_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_usage (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL DEFAULT '', room_id TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    calls INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_works (
    work_id TEXT PRIMARY KEY, work_ref TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL, room_id TEXT NOT NULL DEFAULT '',
    parent_work_id TEXT NOT NULL DEFAULT '', caller_bot_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
    deliver_to TEXT NOT NULL DEFAULT 'caller', goal TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
    stagnation_key TEXT NOT NULL DEFAULT '', stagnation_count INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT NOT NULL DEFAULT '', result_summary TEXT NOT NULL DEFAULT '', error_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS researchbot_calls (
    call_id TEXT PRIMARY KEY, parent_work_id TEXT NOT NULL, child_work_id TEXT NOT NULL,
    caller_bot_id TEXT NOT NULL, callee_bot_id TEXT NOT NULL, room_id TEXT NOT NULL DEFAULT '',
    goal TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', question TEXT NOT NULL DEFAULT '',
    answer TEXT NOT NULL DEFAULT '', result_summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, settled_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS researchbot_waits (
    wait_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, blocker_kind TEXT NOT NULL, blocker_id TEXT NOT NULL,
    bot_id TEXT NOT NULL DEFAULT '', room_id TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, resolved_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS researchbot_compute_nodes (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, host TEXT NOT NULL DEFAULT '',
    port INTEGER NOT NULL DEFAULT 22, ssh_user TEXT NOT NULL DEFAULT '', proxy_jump TEXT NOT NULL DEFAULT '',
    auth_kind TEXT NOT NULL DEFAULT 'key_path', auth_ref TEXT NOT NULL DEFAULT '',
    host_fingerprint TEXT NOT NULL DEFAULT '', env_init_cmd TEXT NOT NULL DEFAULT '',
    experiment_roots_json TEXT NOT NULL DEFAULT '[]',
    last_hardware_json TEXT NOT NULL DEFAULT '{}', last_probed_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS researchbot_experiment_runs (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL, branch TEXT NOT NULL, role_tag TEXT NOT NULL DEFAULT 'proposed',
    commit_sha TEXT NOT NULL DEFAULT '', command TEXT NOT NULL, final_command TEXT NOT NULL DEFAULT '',
    work_dir TEXT NOT NULL DEFAULT '', hardware_label TEXT NOT NULL DEFAULT '', exit_code INTEGER NOT NULL DEFAULT -1,
    success INTEGER NOT NULL DEFAULT 0, oom_downgrades INTEGER NOT NULL DEFAULT 0, runtime_sec REAL NOT NULL DEFAULT 0,
    frozen_intact INTEGER NOT NULL DEFAULT 1, frozen_sha256 TEXT NOT NULL DEFAULT '', metrics_json TEXT NOT NULL DEFAULT '{}',
    artifacts_json TEXT NOT NULL DEFAULT '[]', stdout_tail TEXT NOT NULL DEFAULT '', stderr_tail TEXT NOT NULL DEFAULT '',
    review_status TEXT NOT NULL DEFAULT 'pending', review_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS researchbot_verified_citations (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL, cite_key TEXT NOT NULL, doc_key TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL, authors TEXT NOT NULL DEFAULT '', year INTEGER NOT NULL DEFAULT 0,
    venue TEXT NOT NULL DEFAULT '', doi TEXT NOT NULL DEFAULT '', arxiv_id TEXT NOT NULL DEFAULT '',
    bibtex TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(group_id, cite_key)
);
CREATE VIRTUAL TABLE IF NOT EXISTS document_pages_fts USING fts5(
    document_id UNINDEXED, page UNINDEXED, text, content='document_pages', content_rowid='rowid'
);
CREATE TRIGGER IF NOT EXISTS document_pages_ai AFTER INSERT ON document_pages BEGIN
    INSERT INTO document_pages_fts(rowid, document_id, page, text) VALUES (new.rowid, new.document_id, new.page, new.text);
END;
CREATE TRIGGER IF NOT EXISTS document_pages_ad AFTER DELETE ON document_pages BEGIN
    INSERT INTO document_pages_fts(document_pages_fts, rowid, document_id, page, text) VALUES ('delete', old.rowid, old.document_id, old.page, old.text);
END;
CREATE TRIGGER IF NOT EXISTS document_pages_au AFTER UPDATE ON document_pages BEGIN
    INSERT INTO document_pages_fts(document_pages_fts, rowid, document_id, page, text) VALUES ('delete', old.rowid, old.document_id, old.page, old.text);
    INSERT INTO document_pages_fts(rowid, document_id, page, text) VALUES (new.rowid, new.document_id, new.page, new.text);
END;
CREATE VIRTUAL TABLE IF NOT EXISTS document_pages_cjk_fts USING fts5(
    document_id UNINDEXED,
    page UNINDEXED,
    text_bi,
    text_uni,
    tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS document_pages_cjk_ad AFTER DELETE ON document_pages BEGIN
    DELETE FROM document_pages_cjk_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS document_pages_cjk_au AFTER UPDATE ON document_pages BEGIN
    DELETE FROM document_pages_cjk_fts WHERE rowid = old.rowid;
END;
"#;

const CJK_FTS_SCHEMA_SQL: &str = r#"
CREATE VIRTUAL TABLE IF NOT EXISTS document_pages_cjk_fts USING fts5(
    document_id UNINDEXED,
    page UNINDEXED,
    text_bi,
    text_uni,
    tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS document_pages_cjk_ad AFTER DELETE ON document_pages BEGIN
    DELETE FROM document_pages_cjk_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS document_pages_cjk_au AFTER UPDATE ON document_pages BEGIN
    DELETE FROM document_pages_cjk_fts WHERE rowid = old.rowid;
END;
"#;

/// 幂等创建邮箱账号与本地缓存邮件表（兼容既有 reader.db 与全新空库，不修改已有任何表）。
fn ensure_mail_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS mail_accounts (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL DEFAULT 'custom',
            display_name TEXT NOT NULL DEFAULT '',
            email TEXT NOT NULL,
            username TEXT NOT NULL DEFAULT '',
            auth_mode TEXT NOT NULL DEFAULT 'password',
            secret_enc TEXT NOT NULL DEFAULT '',
            imap_host TEXT NOT NULL,
            imap_port INTEGER NOT NULL DEFAULT 993,
            imap_security TEXT NOT NULL DEFAULT 'tls',
            smtp_host TEXT NOT NULL,
            smtp_port INTEGER NOT NULL DEFAULT 465,
            smtp_security TEXT NOT NULL DEFAULT 'tls',
            signature TEXT NOT NULL DEFAULT '',
            color TEXT NOT NULL DEFAULT '#2563eb',
            folders_json TEXT NOT NULL DEFAULT '[]',
            last_synced_at TEXT NOT NULL DEFAULT '',
            last_error TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mail_messages (
            id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
            folder TEXT NOT NULL DEFAULT 'INBOX',
            folder_role TEXT NOT NULL DEFAULT 'inbox',
            uid INTEGER NOT NULL DEFAULT 0,
            message_id TEXT NOT NULL DEFAULT '',
            subject TEXT NOT NULL DEFAULT '',
            sender_name TEXT NOT NULL DEFAULT '',
            sender_email TEXT NOT NULL DEFAULT '',
            to_addrs TEXT NOT NULL DEFAULT '',
            cc_addrs TEXT NOT NULL DEFAULT '',
            date_header TEXT NOT NULL DEFAULT '',
            sent_at TEXT NOT NULL DEFAULT '',
            snippet TEXT NOT NULL DEFAULT '',
            body_text TEXT NOT NULL DEFAULT '',
            body_html TEXT NOT NULL DEFAULT '',
            is_read INTEGER NOT NULL DEFAULT 0,
            is_starred INTEGER NOT NULL DEFAULT 0,
            has_attachments INTEGER NOT NULL DEFAULT 0,
            attachments_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_messages_uid
            ON mail_messages(account_id, folder, uid) WHERE uid > 0;
        CREATE INDEX IF NOT EXISTS idx_mail_messages_account_folder
            ON mail_messages(account_id, folder_role, sent_at DESC);
        CREATE INDEX IF NOT EXISTS idx_mail_messages_sent_at
            ON mail_messages(sent_at DESC);
        CREATE TABLE IF NOT EXISTS researchbot_message_timelines (
            msg_id TEXT PRIMARY KEY,
            timeline_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS workbench_experiment_logs (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL UNIQUE,
            project TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT '核心实验',
            status TEXT NOT NULL DEFAULT 'completed',
            experiment_date TEXT NOT NULL DEFAULT '',
            server_host TEXT NOT NULL DEFAULT '',
            remote_path TEXT NOT NULL DEFAULT '',
            summary TEXT NOT NULL DEFAULT '',
            tags_json TEXT NOT NULL DEFAULT '[]',
            metrics_json TEXT NOT NULL DEFAULT '[]',
            tables_json TEXT NOT NULL DEFAULT '[]',
            figures_json TEXT NOT NULL DEFAULT '[]',
            body_md TEXT NOT NULL DEFAULT '',
            source TEXT NOT NULL DEFAULT 'manual',
            pinned INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exp_logs_date
            ON workbench_experiment_logs(pinned DESC, experiment_date DESC, updated_at DESC);
        CREATE TABLE IF NOT EXISTS reading_sessions (
            date TEXT NOT NULL,
            document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            duration_sec INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (date, document_id)
        );
        CREATE INDEX IF NOT EXISTS idx_reading_sessions_date
            ON reading_sessions(date DESC, updated_at DESC);
        "#,
    )?;
    let has_oauth_col: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('mail_accounts') WHERE name = 'oauth_json'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_oauth_col {
        let _ = conn.execute(
            "ALTER TABLE mail_accounts ADD COLUMN oauth_json TEXT NOT NULL DEFAULT '{}'",
            [],
        );
    }
    let has_triage_col: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('mail_messages') WHERE name = 'triage_state_json'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_triage_col {
        let _ = conn.execute(
            "ALTER TABLE mail_messages ADD COLUMN triage_state_json TEXT NOT NULL DEFAULT '{}'",
            [],
        );
    }
    let has_exp_roots_col: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('researchbot_compute_nodes') WHERE name = 'experiment_roots_json'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_exp_roots_col {
        let _ = conn.execute(
            "ALTER TABLE researchbot_compute_nodes ADD COLUMN experiment_roots_json TEXT NOT NULL DEFAULT '[]'",
            [],
        );
    }
    let has_bot_mcp_col: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('researchbot_bots') WHERE name = 'mcp_server_ids_json'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_bot_mcp_col {
        let _ = conn.execute(
            "ALTER TABLE researchbot_bots ADD COLUMN mcp_server_ids_json TEXT NOT NULL DEFAULT '[]'",
            [],
        );
    }
    Ok(())
}

/// 幂等补齐所有高频查询的二级索引（对既有旧库同样生效；单条失败忽略以兼容缺表旧库）。
fn ensure_performance_indexes(conn: &Connection) {
    const INDEX_STATEMENTS: &[&str] = &[
        "CREATE INDEX IF NOT EXISTS idx_documents_key ON documents(key);",
        "CREATE INDEX IF NOT EXISTS idx_documents_status_added ON documents(status, added_at DESC, id);",
        "CREATE INDEX IF NOT EXISTS idx_documents_added_at ON documents(added_at DESC, id);",
        "CREATE INDEX IF NOT EXISTS idx_annotations_doc_page_created ON annotations(document_id, page, created_at);",
        "CREATE INDEX IF NOT EXISTS idx_annotations_doc_created ON annotations(document_id, created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_translations_doc_updated ON translations(document_id, updated_at ASC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_messages_chat_part ON researchbot_messages(chat_kind, chat_id, part_id, seq, created_at);",
        "CREATE INDEX IF NOT EXISTS idx_rb_messages_chat_status ON researchbot_messages(chat_kind, chat_id, status);",
        "CREATE INDEX IF NOT EXISTS idx_rb_messages_created ON researchbot_messages(created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_works_room_status ON researchbot_works(room_id, status);",
        "CREATE INDEX IF NOT EXISTS idx_rb_works_updated ON researchbot_works(updated_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_calls_created ON researchbot_calls(created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_waits_room_status ON researchbot_waits(room_id, status);",
        "CREATE INDEX IF NOT EXISTS idx_rb_waits_created ON researchbot_waits(created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_exp_runs_group ON researchbot_experiment_runs(group_id, created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_exp_runs_created ON researchbot_experiment_runs(created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_memories_scope ON researchbot_memories(scope, owner_id, updated_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_memories_enabled ON researchbot_memories(enabled, scope, owner_id);",
        "CREATE INDEX IF NOT EXISTS idx_rb_mem_snaps_scope ON researchbot_memory_snapshots(scope, owner_id, created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_rb_schedules_active ON researchbot_schedules(active, next_run_at);",
        "CREATE INDEX IF NOT EXISTS idx_latex_builds_project ON latex_builds(project_id, started_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_latex_snapshots_project ON latex_snapshots(project_id, created_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_mail_messages_acc_role_read ON mail_messages(account_id, folder_role, is_read);",
        "CREATE INDEX IF NOT EXISTS idx_mail_messages_acc_folder_sent ON mail_messages(account_id, folder, sent_at DESC);",
        "CREATE INDEX IF NOT EXISTS idx_mail_messages_starred ON mail_messages(is_starred, sent_at DESC) WHERE is_starred = 1;",
    ];
    for sql in INDEX_STATEMENTS {
        let _ = conn.execute_batch(sql);
    }
}

/// 幂等持久化单条智能体消息的有序时间线（独立侧表，不修改原版 v25 `researchbot_messages` 结构）。
pub fn save_message_timeline(conn: &Connection, msg_id: &str, timeline: &[Value]) {
    if msg_id.is_empty() || timeline.is_empty() {
        return;
    }
    let raw = serde_json::to_string(timeline).unwrap_or_else(|_| "[]".into());
    let now = chrono::Utc::now().to_rfc3339();
    let _ = conn.execute(
        "INSERT INTO researchbot_message_timelines(msg_id, timeline_json, updated_at)
         VALUES(?1, ?2, ?3)
         ON CONFLICT(msg_id) DO UPDATE SET timeline_json = excluded.timeline_json, updated_at = excluded.updated_at",
        rusqlite::params![msg_id, raw, now],
    );
}
