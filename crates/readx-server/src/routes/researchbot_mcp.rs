//! ReadX Lab MCP (Model Context Protocol) 客户端、服务器注册中心与智能体工具桥接。
//!
//! - 支持两种标准 MCP 传输协议：`stdio`（本地子进程 JSON-RPC 2.0）与 `http`（Streamable HTTP / SSE）。
//! - 敏感环境变量与自定义请求头复用 `researchbot_ext::seal_secret`（AES-256-GCM）加密存储。
//! - 提供完整的 CRUD、标准 `mcpServers` JSON 批量导入、连接探测（`tools/list`）与在线试调（`tools/call`）接口。
//! - 向 ReadX Lab 智能体暴露 `mcp_list_tools` / `mcp_call_tool` 延迟工具，支持在科研任务中无缝调用外部 MCP 工具。

use crate::routes::researchbot_ext::{load_or_create_secret_key, open_secret, seal_secret};
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use uuid::Uuid;

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const MCP_CALL_TIMEOUT_SECS: u64 = 25;
const MCP_MAX_RESULT_CHARS: usize = 16_000;
const MAX_MCP_HTTP_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerRow {
    pub id: String,
    pub name: String,
    pub transport: String, // "stdio" | "http"
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub enabled: bool,
    pub cached_tools: Vec<Value>,
    pub last_error: String,
    pub last_synced_at: String,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) fn ensure_mcp_table(conn: &Connection) {
    let _ = conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS researchbot_mcp_servers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            transport TEXT NOT NULL DEFAULT 'stdio',
            command TEXT NOT NULL DEFAULT '',
            args_json TEXT NOT NULL DEFAULT '[]',
            env_enc TEXT NOT NULL DEFAULT '',
            url TEXT NOT NULL DEFAULT '',
            headers_enc TEXT NOT NULL DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 1,
            cached_tools_json TEXT NOT NULL DEFAULT '[]',
            last_error TEXT NOT NULL DEFAULT '',
            last_synced_at TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    );
}

fn mask_secret_val(v: &str) -> String {
    let chars: Vec<char> = v.chars().collect();
    if chars.len() <= 6 {
        "***".to_string()
    } else {
        let head: String = chars[..3].iter().collect();
        let tail: String = chars[chars.len() - 3..].iter().collect();
        format!("{head}***{tail}")
    }
}

fn encrypt_map(state: &AppState, aad_name: &str, map: &HashMap<String, String>) -> Result<String, String> {
    if map.is_empty() {
        return Ok(String::new());
    }
    let raw = serde_json::to_string(map).map_err(|e| e.to_string())?;
    let key = load_or_create_secret_key(&state.cfg.data_root)?;
    seal_secret(&key, aad_name, &raw)
}

fn decrypt_map(state: &AppState, aad_name: &str, stored: &str) -> HashMap<String, String> {
    let trimmed = stored.trim();
    if trimmed.is_empty() {
        return HashMap::new();
    }
    let plain = if let Ok(key) = load_or_create_secret_key(&state.cfg.data_root) {
        open_secret(&key, aad_name, trimmed).unwrap_or_else(|_| trimmed.to_string())
    } else {
        trimmed.to_string()
    };
    serde_json::from_str(&plain).unwrap_or_default()
}

pub(crate) fn load_all_servers(state: &AppState) -> Vec<McpServerRow> {
    let Ok(conn) = state.db_lock() else {
        return Vec::new();
    };
    ensure_mcp_table(&conn);
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, name, transport, command, args_json, env_enc, url, headers_enc,
                enabled, cached_tools_json, last_error, last_synced_at, created_at, updated_at
         FROM researchbot_mcp_servers
         ORDER BY created_at ASC",
    ) else {
        return Vec::new();
    };
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, i64>(8)? != 0,
                r.get::<_, String>(9)?,
                r.get::<_, String>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, String>(12)?,
                r.get::<_, String>(13)?,
            ))
        })
        .ok()
        .map(|it| it.flatten().collect::<Vec<_>>())
        .unwrap_or_default();
    drop(stmt);
    drop(conn);

    rows.into_iter()
        .map(
            |(
                id,
                name,
                transport,
                command,
                args_json,
                env_enc,
                url,
                headers_enc,
                enabled,
                cached_tools_json,
                last_error,
                last_synced_at,
                created_at,
                updated_at,
            )| {
                let env = decrypt_map(state, &format!("mcp.env.{id}"), &env_enc);
                let headers = decrypt_map(state, &format!("mcp.headers.{id}"), &headers_enc);
                McpServerRow {
                    id,
                    name,
                    transport,
                    command,
                    args: serde_json::from_str(&args_json).unwrap_or_default(),
                    env,
                    url,
                    headers,
                    enabled,
                    cached_tools: serde_json::from_str(&cached_tools_json).unwrap_or_default(),
                    last_error,
                    last_synced_at,
                    created_at,
                    updated_at,
                }
            },
        )
        .collect()
}

fn load_server_by_id_or_name(state: &AppState, id_or_name: &str) -> Option<McpServerRow> {
    let needle = id_or_name.trim();
    if needle.is_empty() {
        return None;
    }
    let all = load_all_servers(state);
    all.iter()
        .find(|s| s.id == needle)
        .or_else(|| all.iter().find(|s| s.name.eq_ignore_ascii_case(needle)))
        .cloned()
}

fn server_to_public_json(s: &McpServerRow) -> Value {
    let env_masked: HashMap<String, String> = s
        .env
        .iter()
        .map(|(k, v)| (k.clone(), mask_secret_val(v)))
        .collect();
    let headers_masked: HashMap<String, String> = s
        .headers
        .iter()
        .map(|(k, v)| (k.clone(), mask_secret_val(v)))
        .collect();
    json!({
        "id": s.id,
        "name": s.name,
        "transport": s.transport,
        "command": s.command,
        "args": s.args,
        "envMasked": env_masked,
        "envKeys": s.env.keys().cloned().collect::<Vec<_>>(),
        "url": s.url,
        "headersMasked": headers_masked,
        "headerKeys": s.headers.keys().cloned().collect::<Vec<_>>(),
        "enabled": s.enabled,
        "tools": s.cached_tools,
        "toolCount": s.cached_tools.len(),
        "lastError": s.last_error,
        "lastSyncedAt": s.last_synced_at,
        "createdAt": s.created_at,
        "updatedAt": s.updated_at,
    })
}

fn parse_string_map(val: Option<&Value>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(obj) = val.and_then(|v| v.as_object()) {
        for (k, v) in obj {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            if let Some(s) = v.as_str() {
                out.insert(key.to_string(), s.to_string());
            } else if !v.is_null() {
                out.insert(key.to_string(), v.to_string());
            }
        }
    }
    out
}

fn parse_string_vec(val: Option<&Value>) -> Vec<String> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

fn upsert_single_server(state: &AppState, item: &Value) -> Result<String, String> {
    let name = item
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if name.is_empty() {
        return Err("MCP 服务器名称不能为空".into());
    }
    let url = item
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let command = item
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let raw_transport = item
        .get("transport")
        .or_else(|| item.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let transport = match raw_transport.as_str() {
        "http" | "streamable-http" | "sse" => "http".to_string(),
        "stdio" => "stdio".to_string(),
        "" => {
            if !url.is_empty() && command.is_empty() {
                "http".to_string()
            } else {
                "stdio".to_string()
            }
        }
        other => return Err(format!("不支持的传输类型: {other}（仅支持 stdio / http）")),
    };

    if transport == "stdio" && command.is_empty() {
        return Err("stdio 模式必须填写启动命令 command（如 npx、uvx、python）".into());
    }
    if transport == "http" {
        let parsed = reqwest::Url::parse(&url).map_err(|_| "http 模式必须填写合法的 http:// 或 https:// URL".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("MCP HTTP URL 仅支持 http / https 协议".into());
        }
    }

    let id = item
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("mcp_{}", &Uuid::new_v4().simple().to_string()[..10]));

    let args = parse_string_vec(item.get("args"));
    let incoming_env = parse_string_map(item.get("env"));
    let incoming_headers = parse_string_map(item.get("headers"));
    let enabled = item.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);

    // 若为编辑已有服务器且未传新 env/headers，保留既有加密凭据
    let existing = load_server_by_id_or_name(state, &id);
    let final_env = if item.get("env").is_some() {
        incoming_env
    } else {
        existing.as_ref().map(|e| e.env.clone()).unwrap_or_default()
    };
    let final_headers = if item.get("headers").is_some() {
        incoming_headers
    } else {
        existing.as_ref().map(|e| e.headers.clone()).unwrap_or_default()
    };

    let env_enc = encrypt_map(state, &format!("mcp.env.{id}"), &final_env)?;
    let headers_enc = encrypt_map(state, &format!("mcp.headers.{id}"), &final_headers)?;
    let args_json = serde_json::to_string(&args).unwrap_or_else(|_| "[]".into());
    let now = now_iso();

    let conn = state.db_lock().map_err(|e| e.to_string())?;
    ensure_mcp_table(&conn);
    conn.execute(
        "INSERT INTO researchbot_mcp_servers
            (id, name, transport, command, args_json, env_enc, url, headers_enc, enabled, cached_tools_json, last_error, last_synced_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '[]', '', '', ?10, ?10)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            transport = excluded.transport,
            command = excluded.command,
            args_json = excluded.args_json,
            env_enc = excluded.env_enc,
            url = excluded.url,
            headers_enc = excluded.headers_enc,
            enabled = excluded.enabled,
            updated_at = excluded.updated_at",
        params![
            id,
            name,
            transport,
            command,
            args_json,
            env_enc,
            url,
            headers_enc,
            if enabled { 1 } else { 0 },
            now
        ],
    )
    .map_err(|e| format!("保存 MCP 服务器失败: {e}"))?;
    invalidate_stdio_mcp_session(&id);
    Ok(id)
}

const DEFAULT_GENOFFICE_MCP_ID: &str = "genoffice-mcp";
const DEFAULT_GENOFFICE_SEEDED_KEY: &str = "mcp.defaults_seeded.genoffice";

fn command_exists_on_path(bin: &str) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".to_string())
            .split(';')
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_string())
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(&path_var) {
        let direct = dir.join(bin);
        if direct.is_file() {
            return true;
        }
        for ext in &exts {
            if !ext.is_empty() && dir.join(format!("{bin}{ext}")).is_file() {
                return true;
            }
        }
    }
    false
}

/// 按优先级自动发现本机或随包附带的 GenOffice CLI MCP 入口，避免硬编码开发者路径。
pub(crate) fn resolve_bundled_genoffice_cli(data_root: &std::path::Path) -> Option<(String, Vec<String>)> {
    let mut script_candidates: Vec<std::path::PathBuf> = Vec::new();

    if let Ok(env_path) = std::env::var("GENOFFICE_CLI_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            let p = std::path::PathBuf::from(trimmed);
            if p.is_file() {
                let ext = p
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if matches!(ext.as_str(), "js" | "cjs" | "mjs") {
                    return Some((
                        "node".to_string(),
                        vec![p.to_string_lossy().into_owned(), "mcp".to_string()],
                    ));
                }
                return Some((p.to_string_lossy().into_owned(), vec!["mcp".to_string()]));
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            script_candidates.push(exe_dir.join("resources").join("genoffice").join("genoffice.cjs"));
            script_candidates.push(exe_dir.join("resources").join("cli").join("genoffice.cjs"));
            // macOS .app 布局：Contents/MacOS/ReadX -> Contents/Resources/resources/genoffice/genoffice.cjs
            if let Some(contents_dir) = exe_dir.parent() {
                script_candidates.push(
                    contents_dir
                        .join("Resources")
                        .join("resources")
                        .join("genoffice")
                        .join("genoffice.cjs"),
                );
                script_candidates.push(
                    contents_dir
                        .join("Resources")
                        .join("cli")
                        .join("genoffice.cjs"),
                );
            }
            for ancestor in exe_dir.ancestors().take(5) {
                script_candidates.push(
                    ancestor
                        .join("genoffice")
                        .join("packages")
                        .join("cli")
                        .join("dist")
                        .join("genoffice.cjs"),
                );
            }
        }
    }

    script_candidates.push(data_root.join("resources").join("genoffice").join("genoffice.cjs"));

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(4) {
            script_candidates.push(
                ancestor
                    .join("genoffice")
                    .join("packages")
                    .join("cli")
                    .join("dist")
                    .join("genoffice.cjs"),
            );
        }
    }

    #[cfg(target_os = "windows")]
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let base = std::path::PathBuf::from(local_app);
        script_candidates.push(
            base.join("Programs")
                .join("GenOffice")
                .join("resources")
                .join("cli")
                .join("genoffice.cjs"),
        );
        script_candidates.push(
            base.join("GenOffice")
                .join("resources")
                .join("cli")
                .join("genoffice.cjs"),
        );
    }

    #[cfg(target_os = "macos")]
    script_candidates.push(std::path::PathBuf::from(
        "/Applications/GenOffice.app/Contents/Resources/cli/genoffice.cjs",
    ));

    #[cfg(target_os = "linux")]
    script_candidates.push(std::path::PathBuf::from(
        "/opt/GenOffice/resources/cli/genoffice.cjs",
    ));

    for cand in script_candidates {
        if cand.is_file() {
            return Some((
                "node".to_string(),
                vec![cand.to_string_lossy().into_owned(), "mcp".to_string()],
            ));
        }
    }

    if command_exists_on_path("genoffice") {
        return Some(("genoffice".to_string(), vec!["mcp".to_string()]));
    }

    None
}

/// 同步装配默认 MCP 服务器（当前为 GenOffice），返回需要进行首次工具同步的服务器列表。
pub(crate) fn ensure_default_mcp_servers_sync(state: &AppState) -> Vec<McpServerRow> {
    let mut to_sync = Vec::new();
    let Some((command, args)) = resolve_bundled_genoffice_cli(&state.cfg.data_root) else {
        return to_sync;
    };

    let existing = load_all_servers(state)
        .into_iter()
        .find(|s| s.id == DEFAULT_GENOFFICE_MCP_ID || s.name.eq_ignore_ascii_case("genoffice"));

    if let Some(srv) = existing {
        // 若已有记录指向的脚本路径已失效，自动修复为当前可用的 CLI 入口
        let script_missing = srv.transport == "stdio"
            && srv.command.eq_ignore_ascii_case("node")
            && srv
                .args
                .first()
                .map(|p| !std::path::Path::new(p).is_file())
                .unwrap_or(true);
        if script_missing {
            let _ = upsert_single_server(
                state,
                &json!({
                    "id": srv.id,
                    "name": srv.name,
                    "transport": "stdio",
                    "command": command,
                    "args": args,
                    "enabled": srv.enabled,
                }),
            );
            if let Some(updated) = load_server_by_id_or_name(state, &srv.id) {
                if updated.enabled {
                    to_sync.push(updated);
                }
            }
        } else if srv.enabled && srv.cached_tools.is_empty() {
            to_sync.push(srv);
        }
        return to_sync;
    }

    // 尊重用户手动删除行为：仅在从未自动装配过时写入默认配置
    let already_seeded = state
        .load_app_state_value(DEFAULT_GENOFFICE_SEEDED_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if already_seeded {
        return to_sync;
    }

    if let Ok(id) = upsert_single_server(
        state,
        &json!({
            "id": DEFAULT_GENOFFICE_MCP_ID,
            "name": "genoffice",
            "transport": "stdio",
            "command": command,
            "args": args,
            "enabled": true,
        }),
    ) {
        let _ = state.save_app_state_value(DEFAULT_GENOFFICE_SEEDED_KEY, &json!(true));
        if let Some(inserted) = load_server_by_id_or_name(state, &id) {
            to_sync.push(inserted);
        }
    }
    to_sync
}

/// 启动时默认装配可用内置 MCP（如 GenOffice），并在后台异步缓存工具清单。
pub fn ensure_default_mcp_servers(state: Arc<AppState>) {
    let to_sync = ensure_default_mcp_servers_sync(&state);
    if to_sync.is_empty() {
        return;
    }
    tokio::spawn(async move {
        for server in to_sync {
            let now = now_iso();
            match execute_mcp_rpc(&server, "tools/list", json!({})).await {
                Ok(result) => {
                    let tools: Vec<Value> = result
                        .get("tools")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let tools_json = serde_json::to_string(&tools).unwrap_or_else(|_| "[]".into());
                    let st = state.clone();
                    let sid = server.id.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Ok(conn) = st.db_lock() {
                            ensure_mcp_table(&conn);
                            let _ = conn.execute(
                                "UPDATE researchbot_mcp_servers
                                 SET cached_tools_json = ?1, last_error = '', last_synced_at = ?2, updated_at = ?2
                                 WHERE id = ?3",
                                params![tools_json, now, sid],
                            );
                        }
                    })
                    .await;
                }
                Err(err_msg) => {
                    tracing::warn!("default MCP `{}` initial tools/list sync skipped: {err_msg}", server.name);
                }
            }
        }
    });
}

// =========================================================================
// MCP JSON-RPC 2.0 客户端执行引擎（stdio + Streamable HTTP）
// =========================================================================

fn parse_sse_or_json_rpc(body: &str, expected_id: u64) -> Result<Value, String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err("MCP 服务器返回空响应".into());
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Ok(v);
    }
    // 兼容 text/event-stream 格式（data: {...}）
    let mut last_json: Option<Value> = None;
    for line in trimmed.lines() {
        let l = line.trim();
        if let Some(data) = l.strip_prefix("data:") {
            let payload = data.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(payload) {
                if v.get("id").and_then(|x| x.as_u64()) == Some(expected_id) {
                    return Ok(v);
                }
                last_json = Some(v);
            }
        }
    }
    last_json.ok_or_else(|| {
        let preview: String = trimmed.chars().take(240).collect();
        format!("无法解析 MCP 响应: {preview}")
    })
}

async fn read_jsonrpc_response_by_id<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    expected_id: u64,
) -> Result<Value, String> {
    let mut line = String::new();
    for _ in 0..256 {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("读取 MCP stdio 输出失败: {e}"))?;
        if n == 0 {
            return Err("MCP 进程在返回响应前已关闭 stdout".into());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if v.get("id").and_then(|x| x.as_u64()) == Some(expected_id) {
            return Ok(v);
        }
    }
    Err("读取 MCP stdio 响应超过最大行数限制".into())
}

const MCP_STDIO_IDLE_TTL: Duration = Duration::from_secs(300);

struct StdioMcpLiveProcess {
    fingerprint: String,
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    reader: BufReader<tokio::process::ChildStdout>,
    next_id: u64,
    last_used: Instant,
}

type SharedStdioSlot = Arc<tokio::sync::Mutex<Option<StdioMcpLiveProcess>>>;

fn stdio_mcp_pool() -> &'static std::sync::Mutex<HashMap<String, SharedStdioSlot>> {
    static POOL: std::sync::OnceLock<std::sync::Mutex<HashMap<String, SharedStdioSlot>>> =
        std::sync::OnceLock::new();
    POOL.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn server_stdio_fingerprint(server: &McpServerRow) -> String {
    let mut env_pairs: Vec<(&str, &str)> = server
        .env
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    env_pairs.sort_by_key(|(k, _)| *k);
    serde_json::to_string(&(
        server.command.as_str(),
        &server.args,
        env_pairs,
    ))
    .unwrap_or_default()
}

pub(crate) fn invalidate_stdio_mcp_session(server_id: &str) {
    let removed = stdio_mcp_pool()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(server_id));
    if let Some(slot) = removed {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                if let Some(mut proc) = slot.lock().await.take() {
                    let _ = proc.child.kill().await;
                }
            });
        }
    }
}

fn get_or_create_stdio_slot(server_id: &str) -> SharedStdioSlot {
    let mut expired_slots: Vec<SharedStdioSlot> = Vec::new();
    let target_slot = {
        let mut map = stdio_mcp_pool()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.retain(|id, slot| {
            if id == server_id {
                return true;
            }
            if let Ok(guard) = slot.try_lock() {
                if let Some(ref p) = *guard {
                    if p.last_used.elapsed() > MCP_STDIO_IDLE_TTL {
                        expired_slots.push(slot.clone());
                        return false;
                    }
                } else {
                    return false;
                }
            }
            true
        });
        map.entry(server_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(None)))
            .clone()
    };

    if !expired_slots.is_empty() {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                for slot in expired_slots {
                    if let Some(mut proc) = slot.lock().await.take() {
                        let _ = proc.child.kill().await;
                    }
                }
            });
        }
    }
    target_slot
}

async fn spawn_stdio_mcp_process(
    server: &McpServerRow,
    fingerprint: String,
) -> Result<StdioMcpLiveProcess, String> {
    let mut cmd = tokio::process::Command::new(&server.command);
    cmd.args(&server.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    for (k, _) in std::env::vars() {
        if readx_lab::is_secret_env_key(&k) {
            cmd.env_remove(&k);
        }
    }
    for (k, v) in &server.env {
        cmd.env(k, v);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 MCP 命令 `{}` 失败: {e}", server.command))?;

    let mut stdin = child.stdin.take().ok_or("无法获取 MCP 子进程 stdin")?;
    let stdout = child.stdout.take().ok_or("无法获取 MCP 子进程 stdout")?;
    let mut reader = BufReader::new(stdout);

    let init_res = tokio::time::timeout(Duration::from_secs(MCP_CALL_TIMEOUT_SECS), async {
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "readx-lab", "version": crate::state::APP_VERSION }
            }
        });
        let mut init_line = serde_json::to_string(&init_req).map_err(|e| e.to_string())?;
        init_line.push('\n');
        stdin
            .write_all(init_line.as_bytes())
            .await
            .map_err(|e| format!("写入 initialize 失败: {e}"))?;
        stdin.flush().await.map_err(|e| e.to_string())?;

        let init_resp = read_jsonrpc_response_by_id(&mut reader, 1).await?;
        if let Some(err) = init_resp.get("error") {
            return Err(format!("MCP initialize 失败: {err}"));
        }

        let notif = "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n";
        let _ = stdin.write_all(notif.as_bytes()).await;
        let _ = stdin.flush().await;
        Ok::<(), String>(())
    })
    .await;

    match init_res {
        Ok(Ok(())) => Ok(StdioMcpLiveProcess {
            fingerprint,
            child,
            stdin,
            reader,
            next_id: 2,
            last_used: Instant::now(),
        }),
        Ok(Err(e)) => {
            let _ = child.kill().await;
            Err(e)
        }
        Err(_) => {
            let _ = child.kill().await;
            Err(format!("MCP stdio 初始化超时（>{MCP_CALL_TIMEOUT_SECS}s）"))
        }
    }
}

enum StdioCallFailure {
    Transport(String),
    RpcError(String),
}

async fn send_on_stdio_process(
    proc: &mut StdioMcpLiveProcess,
    method: &str,
    params_val: &Value,
) -> Result<Value, StdioCallFailure> {
    let req_id = proc.next_id;
    proc.next_id = proc.next_id.saturating_add(1);
    let req = json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": method,
        "params": params_val,
    });
    let mut req_line =
        serde_json::to_string(&req).map_err(|e| StdioCallFailure::RpcError(e.to_string()))?;
    req_line.push('\n');

    let io_res = tokio::time::timeout(Duration::from_secs(MCP_CALL_TIMEOUT_SECS), async {
        proc.stdin
            .write_all(req_line.as_bytes())
            .await
            .map_err(|e| format!("写入 {method} 请求失败: {e}"))?;
        proc.stdin.flush().await.map_err(|e| e.to_string())?;
        read_jsonrpc_response_by_id(&mut proc.reader, req_id).await
    })
    .await;

    match io_res {
        Ok(Ok(resp)) => {
            proc.last_used = Instant::now();
            if let Some(err) = resp.get("error") {
                Err(StdioCallFailure::RpcError(format!(
                    "MCP {method} 返回错误: {err}"
                )))
            } else {
                Ok(resp.get("result").cloned().unwrap_or(Value::Null))
            }
        }
        Ok(Err(e)) => Err(StdioCallFailure::Transport(e)),
        Err(_) => Err(StdioCallFailure::Transport(format!(
            "MCP stdio 请求超时（>{MCP_CALL_TIMEOUT_SECS}s）"
        ))),
    }
}

async fn run_stdio_mcp_request(
    server: &McpServerRow,
    method: &str,
    params_val: Value,
) -> Result<Value, String> {
    let pool_key = if server.id.trim().is_empty() {
        format!("ephemeral:{}:{}", server.name, server.command)
    } else {
        server.id.clone()
    };
    let fingerprint = server_stdio_fingerprint(server);
    let slot = get_or_create_stdio_slot(&pool_key);
    let mut guard = slot.lock().await;

    let mut reused = false;
    if let Some(ref mut existing) = *guard {
        let alive = existing.fingerprint == fingerprint
            && existing.last_used.elapsed() <= MCP_STDIO_IDLE_TTL
            && matches!(existing.child.try_wait(), Ok(None));
        if alive {
            reused = true;
        } else if let Some(mut stale) = guard.take() {
            let _ = stale.child.kill().await;
        }
    }

    if guard.is_none() {
        let fresh = spawn_stdio_mcp_process(server, fingerprint.clone()).await?;
        *guard = Some(fresh);
    }

    let first_attempt = {
        let proc = guard.as_mut().expect("stdio process initialized");
        send_on_stdio_process(proc, method, &params_val).await
    };

    match first_attempt {
        Ok(val) => Ok(val),
        Err(StdioCallFailure::RpcError(msg)) => Err(msg),
        Err(StdioCallFailure::Transport(first_err)) => {
            if let Some(mut broken) = guard.take() {
                let _ = broken.child.kill().await;
            }
            if !reused {
                return Err(first_err);
            }
            // 若复用的长连接子进程已意外断开，自动重拉起重试一次
            let mut fresh = spawn_stdio_mcp_process(server, fingerprint).await?;
            match send_on_stdio_process(&mut fresh, method, &params_val).await {
                Ok(val) => {
                    *guard = Some(fresh);
                    Ok(val)
                }
                Err(StdioCallFailure::RpcError(msg)) => {
                    *guard = Some(fresh);
                    Err(msg)
                }
                Err(StdioCallFailure::Transport(retry_err)) => {
                    let _ = fresh.child.kill().await;
                    Err(retry_err)
                }
            }
        }
    }
}

/// 带字节上限流式读取 MCP HTTP 响应体（不阻断本机回环地址，兼容本地 HTTP MCP 服务）。
async fn read_mcp_http_text_capped(mut resp: reqwest::Response, max_bytes: usize) -> Result<String, String> {
    if let Some(len) = resp.content_length() {
        if len as usize > max_bytes {
            return Err(format!("MCP HTTP 响应体过大（超过 {} MB 上限）", max_bytes / (1024 * 1024)));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("读取 MCP HTTP 响应失败: {e}"))? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("MCP HTTP 响应体过大（超过 {} MB 上限）", max_bytes / (1024 * 1024)));
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).map_err(|_| "MCP HTTP 响应非有效 UTF-8".to_string())
}

async fn run_http_mcp_request(
    server: &McpServerRow,
    method: &str,
    params_val: Value,
) -> Result<Value, String> {
    let ua = format!("ReadX-Lab-MCP/{}", crate::state::APP_VERSION);
    let client = crate::http_client::safe_mcp_http_client(
        &server.url,
        MCP_CALL_TIMEOUT_SECS,
        &ua,
    )?;

    let apply_headers = |mut req: reqwest::RequestBuilder, session_id: Option<&str>| {
        req = req
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);
        if let Some(sid) = session_id {
            req = req.header("Mcp-Session-Id", sid);
        }
        for (k, v) in &server.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        req
    };

    // 1. initialize
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "readx-lab", "version": crate::state::APP_VERSION }
        }
    });
    let init_http = apply_headers(client.post(&server.url), None)
        .json(&init_req)
        .send()
        .await
        .map_err(|e| format!("连接 MCP HTTP 服务失败: {e}"))?;
    let status = init_http.status();
    let session_id = init_http
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let init_body = read_mcp_http_text_capped(init_http, MAX_MCP_HTTP_BYTES).await?;
    if !status.is_success() {
        return Err(format!("MCP HTTP initialize 失败 (HTTP {}): {}", status.as_u16(), init_body.chars().take(240).collect::<String>()));
    }
    let init_resp = parse_sse_or_json_rpc(&init_body, 1)?;
    if let Some(err) = init_resp.get("error") {
        return Err(format!("MCP initialize 错误: {err}"));
    }

    // 2. notifications/initialized (best-effort)
    let _ = apply_headers(client.post(&server.url), session_id.as_deref())
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .send()
        .await;

    // 3. target request
    let req_body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": method,
        "params": params_val,
    });
    let target_http = apply_headers(client.post(&server.url), session_id.as_deref())
        .json(&req_body)
        .send()
        .await
        .map_err(|e| format!("MCP HTTP {method} 请求失败: {e}"))?;
    let target_status = target_http.status();
    let target_body = read_mcp_http_text_capped(target_http, MAX_MCP_HTTP_BYTES).await?;
    if !target_status.is_success() {
        return Err(format!("MCP HTTP {method} 失败 (HTTP {}): {}", target_status.as_u16(), target_body.chars().take(240).collect::<String>()));
    }
    let target_resp = parse_sse_or_json_rpc(&target_body, 2)?;
    if let Some(err) = target_resp.get("error") {
        return Err(format!("MCP {method} 返回错误: {err}"));
    }
    Ok(target_resp.get("result").cloned().unwrap_or(Value::Null))
}

async fn execute_mcp_rpc(
    server: &McpServerRow,
    method: &str,
    params_val: Value,
) -> Result<Value, String> {
    if server.transport == "http" {
        run_http_mcp_request(server, method, params_val).await
    } else {
        run_stdio_mcp_request(server, method, params_val).await
    }
}

fn format_mcp_tool_result(result: &Value) -> (bool, String) {
    let is_error = result
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut parts: Vec<String> = Vec::new();
    if let Some(arr) = result.get("content").and_then(|v| v.as_array()) {
        for block in arr {
            let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("text");
            match kind {
                "text" => {
                    if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                        parts.push(t.to_string());
                    }
                }
                "image" => {
                    let mime = block.get("mimeType").and_then(|v| v.as_str()).unwrap_or("image");
                    parts.push(format!("[MCP 图像输出: {mime}]"));
                }
                "resource" => {
                    let uri = block
                        .pointer("/resource/uri")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let text = block
                        .pointer("/resource/text")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !text.is_empty() {
                        parts.push(format!("[资源 {uri}]\n{text}"));
                    } else {
                        parts.push(format!("[MCP 资源: {uri}]"));
                    }
                }
                _ => parts.push(block.to_string()),
            }
        }
    }
    let mut text = if parts.is_empty() {
        serde_json::to_string_pretty(result).unwrap_or_else(|_| result.to_string())
    } else {
        parts.join("\n\n")
    };
    if text.chars().count() > MCP_MAX_RESULT_CHARS {
        text = text.chars().take(MCP_MAX_RESULT_CHARS).collect::<String>();
        text.push_str("\n...[MCP 输出已截断至 16,000 字符]");
    }
    (!is_error, text)
}

// =========================================================================
// REST API 路由处理器（/v1/researchbot/mcp/...）
// =========================================================================

pub async fn mcp_servers_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let servers: Vec<Value> = load_all_servers(&state)
        .iter()
        .map(server_to_public_json)
        .collect();
    Json(json!({ "servers": servers }))
}

pub async fn mcp_servers_save(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    // 支持标准 Claude Desktop / Cursor `{"mcpServers": { "name": { ... } }}` 批量导入
    if let Some(map) = body.get("mcpServers").and_then(|v| v.as_object()) {
        let mut imported = Vec::new();
        for (srv_name, cfg) in map {
            let mut merged = cfg.clone();
            if let Some(obj) = merged.as_object_mut() {
                obj.entry("name").or_insert_with(|| json!(srv_name));
            }
            match upsert_single_server(&state, &merged) {
                Ok(id) => imported.push(id),
                Err(e) => {
                    return api_err(StatusCode::BAD_REQUEST, format!("导入 `{srv_name}` 失败: {e}"))
                        .into_response();
                }
            }
        }
        let servers: Vec<Value> = load_all_servers(&state)
            .iter()
            .map(server_to_public_json)
            .collect();
        return Json(json!({
            "ok": true,
            "importedIds": imported,
            "servers": servers,
        }))
        .into_response();
    }

    match upsert_single_server(&state, &body) {
        Ok(id) => {
            let servers: Vec<Value> = load_all_servers(&state)
                .iter()
                .map(server_to_public_json)
                .collect();
            let saved = servers.iter().find(|s| s["id"].as_str() == Some(&id)).cloned();
            Json(json!({
                "ok": true,
                "id": id,
                "server": saved,
                "servers": servers,
            }))
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

pub async fn mcp_server_toggle(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        ensure_mcp_table(&conn);
        let _ = conn.execute(
            "UPDATE researchbot_mcp_servers SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![if enabled { 1 } else { 0 }, now, id],
        );
    }
    if !enabled {
        invalidate_stdio_mcp_session(&id);
    }
    let servers: Vec<Value> = load_all_servers(&state)
        .iter()
        .map(server_to_public_json)
        .collect();
    Json(json!({ "ok": true, "servers": servers }))
}

pub async fn mcp_server_sync(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(server) = load_server_by_id_or_name(&state, &id) else {
        return api_err(StatusCode::NOT_FOUND, "未找到指定的 MCP 服务器").into_response();
    };
    let started = Instant::now();
    let rpc_res = execute_mcp_rpc(&server, "tools/list", json!({})).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let now = now_iso();

    match rpc_res {
        Ok(result) => {
            let tools: Vec<Value> = result
                .get("tools")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let tools_json = serde_json::to_string(&tools).unwrap_or_else(|_| "[]".into());
            if let Ok(conn) = state.db_lock() {
                ensure_mcp_table(&conn);
                let _ = conn.execute(
                    "UPDATE researchbot_mcp_servers
                     SET cached_tools_json = ?1, last_error = '', last_synced_at = ?2, updated_at = ?2
                     WHERE id = ?3",
                    params![tools_json, now, server.id],
                );
            }
            let servers: Vec<Value> = load_all_servers(&state)
                .iter()
                .map(server_to_public_json)
                .collect();
            let updated = servers
                .iter()
                .find(|s| s["id"].as_str() == Some(&server.id))
                .cloned();
            Json(json!({
                "ok": true,
                "elapsedMs": elapsed_ms,
                "tools": tools,
                "server": updated,
                "servers": servers,
            }))
            .into_response()
        }
        Err(err_msg) => {
            if let Ok(conn) = state.db_lock() {
                ensure_mcp_table(&conn);
                let _ = conn.execute(
                    "UPDATE researchbot_mcp_servers
                     SET last_error = ?1, last_synced_at = ?2, updated_at = ?2
                     WHERE id = ?3",
                    params![err_msg, now, server.id],
                );
            }
            let servers: Vec<Value> = load_all_servers(&state)
                .iter()
                .map(server_to_public_json)
                .collect();
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({
                    "ok": false,
                    "error": err_msg,
                    "elapsedMs": elapsed_ms,
                    "servers": servers,
                })),
            )
                .into_response()
        }
    }
}

pub async fn mcp_server_call(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(server) = load_server_by_id_or_name(&state, &id) else {
        return api_err(StatusCode::NOT_FOUND, "未找到指定的 MCP 服务器").into_response();
    };
    let tool_name = body
        .get("tool")
        .or_else(|| body.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if tool_name.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请指定要调用的 MCP 工具名称 tool").into_response();
    }
    let arguments = body.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let started = Instant::now();
    match execute_mcp_rpc(
        &server,
        "tools/call",
        json!({ "name": tool_name, "arguments": arguments }),
    )
    .await
    {
        Ok(raw) => {
            let (ok, text) = format_mcp_tool_result(&raw);
            Json(json!({
                "ok": ok,
                "isError": !ok,
                "elapsedMs": started.elapsed().as_millis() as u64,
                "content": text,
                "raw": raw,
            }))
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

pub async fn mcp_server_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    invalidate_stdio_mcp_session(&id);
    if let Ok(conn) = state.db_lock() {
        ensure_mcp_table(&conn);
        let _ = conn.execute("DELETE FROM researchbot_mcp_servers WHERE id = ?1", params![id]);
    }
    let servers: Vec<Value> = load_all_servers(&state)
        .iter()
        .map(server_to_public_json)
        .collect();
    Json(json!({ "ok": true, "servers": servers }))
}

/// GET /v1/researchbot/mcp/servers/{id}/resources — 探测指定 MCP 服务器暴露的 Resources
pub async fn mcp_server_resources_list(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(server) = load_server_by_id_or_name(&state, &id) else {
        return api_err(StatusCode::NOT_FOUND, "未找到指定的 MCP 服务器").into_response();
    };
    if !server.enabled {
        return api_err(
            StatusCode::BAD_REQUEST,
            format!("MCP 服务器 `{}` 当前已禁用", server.name),
        )
        .into_response();
    }
    match execute_mcp_rpc(&server, "resources/list", json!({})).await {
        Ok(raw) => {
            let resources = raw
                .get("resources")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            Json(json!({
                "ok": true,
                "serverId": server.id,
                "name": server.name,
                "resources": resources,
            }))
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

/// POST /v1/researchbot/mcp/servers/{id}/resources/read — 读取指定 MCP 服务器的资源 URI 内容
pub async fn mcp_server_resource_read(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(server) = load_server_by_id_or_name(&state, &id) else {
        return api_err(StatusCode::NOT_FOUND, "未找到指定的 MCP 服务器").into_response();
    };
    if !server.enabled {
        return api_err(
            StatusCode::BAD_REQUEST,
            format!("MCP 服务器 `{}` 当前已禁用", server.name),
        )
        .into_response();
    }
    let uri = body
        .get("uri")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if uri.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请提供资源 URI").into_response();
    }
    match execute_mcp_rpc(&server, "resources/read", json!({ "uri": uri })).await {
        Ok(raw) => Json(json!({
            "ok": true,
            "serverId": server.id,
            "uri": uri,
            "contents": raw.get("contents").cloned().unwrap_or_else(|| json!([])),
            "raw": raw,
        }))
        .into_response(),
        Err(e) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

// =========================================================================
// ReadX Lab 智能体工具桥接（mcp_list_tools / mcp_call_tool / mcp_list_resources / mcp_read_resource）
// =========================================================================

pub const MCP_NONE_SENTINEL: &str = "__none__";

pub(crate) fn is_server_allowed_for_bot(allowed_ids: &[String], server: &McpServerRow) -> bool {
    if allowed_ids.iter().any(|id| id == MCP_NONE_SENTINEL) {
        return false;
    }
    if allowed_ids.is_empty() {
        return true;
    }
    allowed_ids.iter().any(|id| {
        id.eq_ignore_ascii_case(&server.id) || id.eq_ignore_ascii_case(&server.name)
    })
}

pub fn execute_mcp_list_tools(state: &AppState, bot_id: &str, args: &Value) -> (bool, String) {
    let allowed_ids = crate::routes::researchbot::load_bot_allowed_mcp_ids(state, bot_id);
    let filter_server = args
        .get("serverId")
        .or_else(|| args.get("server"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let enabled_servers: Vec<McpServerRow> = load_all_servers(state)
        .into_iter()
        .filter(|s| s.enabled && is_server_allowed_for_bot(&allowed_ids, s))
        .filter(|s| {
            filter_server.is_empty()
                || s.id.to_ascii_lowercase() == filter_server
                || s.name.to_ascii_lowercase().contains(&filter_server)
        })
        .collect();

    if enabled_servers.is_empty() {
        return (
            true,
            json!({
                "servers": [],
                "message": "当前角色尚未授权或未启用任何可用的 MCP 服务器。可在「设置 → MCP 服务器 / Bot 成员设置」中配置。"
            })
            .to_string(),
        );
    }

    let items: Vec<Value> = enabled_servers
        .iter()
        .map(|s| {
            json!({
                "serverId": s.id,
                "name": s.name,
                "transport": s.transport,
                "lastSyncedAt": s.last_synced_at,
                "tools": s.cached_tools,
            })
        })
        .collect();
    (
        true,
        serde_json::to_string_pretty(&json!({ "servers": items })).unwrap_or_default(),
    )
}

const OFFICE_MCP_TOOL_NAMES: &[&str] = &[
    "create_docx",
    "docs_apply",
    "docs_read",
    "docs_check",
    "create_pptx",
    "slides_apply",
    "slides_replace",
    "slides_read",
    "slides_audit",
    "deck_build",
    "deck_replace",
    "create_xlsx",
    "sheet_apply",
    "sheet_read",
    "sheet_check",
    "merge",
    "convert",
    "info",
];

fn normalize_office_tool_name(tool_name: &str) -> String {
    let trimmed = tool_name.trim().to_ascii_lowercase();
    trimmed
        .rsplit_once("__")
        .or_else(|| trimmed.rsplit_once('.'))
        .map(|(_, suffix)| suffix.to_string())
        .unwrap_or(trimmed)
}

fn is_office_mcp_tool(tool_name: &str) -> bool {
    let norm = normalize_office_tool_name(tool_name);
    OFFICE_MCP_TOOL_NAMES.contains(&norm.as_str())
}

fn inferred_ext_from_office_tool(tool_name: &str) -> Option<&'static str> {
    match normalize_office_tool_name(tool_name).as_str() {
        "create_docx" | "docs_apply" | "docs_read" | "docs_check" => Some("docx"),
        "create_pptx" | "slides_apply" | "slides_replace" | "slides_read" | "slides_audit"
        | "deck_build" | "deck_replace" => Some("pptx"),
        "create_xlsx" | "sheet_apply" | "sheet_read" | "sheet_check" => Some("xlsx"),
        _ => None,
    }
}

fn office_op_summary(tool_name: &str, ext: &str) -> String {
    match normalize_office_tool_name(tool_name).as_str() {
        "create_docx" => "新建 Word 文档".into(),
        "docs_apply" => "编辑 Word 正文".into(),
        "docs_read" => "读取 Word 文档".into(),
        "docs_check" => "检查 Word 文档".into(),
        "create_pptx" | "deck_build" => "新建 PPT".into(),
        "slides_apply" | "slides_replace" | "deck_replace" => "更新幻灯片".into(),
        "slides_read" => "读取幻灯片".into(),
        "slides_audit" => "检查幻灯片".into(),
        "create_xlsx" => "新建 Excel 表格".into(),
        "sheet_apply" => "编辑 Excel 表格".into(),
        "sheet_read" => "读取 Excel 表格".into(),
        "sheet_check" => "检查 Excel 表格".into(),
        "merge" => "合并文档".into(),
        "convert" => "转换文档".into(),
        "info" => "查看文档信息".into(),
        _ => match ext {
            "docx" => "处理 Word 文档".into(),
            "pptx" => "处理 PPT 演示文稿".into(),
            "xlsx" => "处理 Excel 表格".into(),
            _ => "处理 Office 文档".into(),
        },
    }
}

fn office_ext_from_str(path_str: &str) -> Option<&'static str> {
    crate::office_preview::office_ext_of(std::path::Path::new(path_str.trim()))
}

fn detect_office_target_from_args(
    tool_name: &str,
    tool_args: &Value,
) -> Option<(String, String, String)> {
    const PATH_KEYS: &[&str] = &[
        "out",
        "output",
        "output_path",
        "outputPath",
        "file",
        "filePath",
        "file_path",
        "path",
        "target",
        "dest",
        "input",
    ];

    let mut first_non_empty_path: Option<String> = None;
    for key in PATH_KEYS {
        if let Some(val) = tool_args.get(*key).and_then(|v| v.as_str()) {
            let trimmed = val.trim();
            if trimmed.is_empty() {
                continue;
            }
            if first_non_empty_path.is_none() {
                first_non_empty_path = Some(trimmed.to_string());
            }
            if let Some(ext) = office_ext_from_str(trimmed) {
                return Some((
                    trimmed.to_string(),
                    String::from(ext),
                    office_op_summary(tool_name, ext),
                ));
            }
        }
    }

    if let Some(inferred_ext) = inferred_ext_from_office_tool(tool_name) {
        let path_str = first_non_empty_path.unwrap_or_default();
        return Some((
            path_str,
            String::from(inferred_ext),
            office_op_summary(tool_name, inferred_ext),
        ));
    }

    if is_office_mcp_tool(tool_name) {
        if let Some(fmt) = tool_args
            .get("format")
            .or_else(|| tool_args.get("to"))
            .and_then(|v| v.as_str())
        {
            let norm = fmt.trim().trim_start_matches('.').to_ascii_lowercase();
            if matches!(norm.as_str(), "docx" | "pptx" | "xlsx") {
                let path_str = first_non_empty_path.unwrap_or_default();
                return Some((
                    path_str,
                    norm.clone(),
                    office_op_summary(tool_name, &norm),
                ));
            }
        }
    }

    None
}

fn extract_output_path_from_json_val(val: &Value) -> Option<String> {
    for key in ["output_path", "outputPath", "file_path", "filePath", "out", "path"] {
        if let Some(s) = val.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if office_ext_from_str(trimmed).is_some() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_output_path_from_mcp_result(result_text: &str, raw: &Value) -> Option<String> {
    if let Ok(parsed) = serde_json::from_str::<Value>(result_text.trim()) {
        if let Some(p) = extract_output_path_from_json_val(&parsed) {
            return Some(p);
        }
    }
    if let (Some(start), Some(end)) = (result_text.find('{'), result_text.rfind('}')) {
        if end > start {
            if let Ok(parsed) = serde_json::from_str::<Value>(&result_text[start..=end]) {
                if let Some(p) = extract_output_path_from_json_val(&parsed) {
                    return Some(p);
                }
            }
        }
    }
    extract_output_path_from_json_val(raw)
}

fn office_file_name_for(path_str: &str, ext: &str) -> String {
    std::path::Path::new(path_str)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("document.{ext}"))
}

fn publish_office_preview_error(
    state: &AppState,
    file_path: &str,
    file_name: &str,
    ext: &str,
    tool_name: &str,
    server_name: &str,
    bot_id: &str,
    err_msg: &str,
) {
    let clipped_err: String = err_msg.chars().take(500).collect();
    state.publish_sse(
        "office.preview",
        json!({
            "phase": "error",
            "ok": false,
            "filePath": file_path,
            "fileName": file_name,
            "ext": ext,
            "toolName": tool_name,
            "serverName": server_name,
            "botId": bot_id,
            "error": clipped_err,
            "timestamp": now_iso(),
        }),
    );
}

fn publish_office_preview_post_success(
    state: &AppState,
    detected: Option<&(String, String, String)>,
    emitted_editing: bool,
    editing_file_path: &str,
    editing_file_name: &str,
    tool_name: &str,
    server_name: &str,
    bot_id: &str,
    result_text: &str,
    raw: &Value,
) {
    let output_path = extract_output_path_from_mcp_result(result_text, raw);
    let candidate_path = output_path
        .as_deref()
        .filter(|p| !p.is_empty())
        .or_else(|| detected.map(|(p, _, _)| p.as_str()).filter(|p| !p.is_empty()));

    let Some(cand) = candidate_path else {
        if emitted_editing {
            let (_, ext, op_summary) = detected.unwrap();
            state.publish_sse(
                "office.preview",
                json!({
                    "phase": "updated",
                    "ok": true,
                    "filePath": editing_file_path,
                    "fileName": editing_file_name,
                    "ext": ext,
                    "toolName": tool_name,
                    "serverName": server_name,
                    "botId": bot_id,
                    "opSummary": op_summary,
                    "revision": 0,
                    "timestamp": now_iso(),
                    "preview": Value::Null,
                }),
            );
        }
        return;
    };

    let cand_path = std::path::Path::new(cand);
    if let Some(canonical) = crate::office_preview::register_office_preview_path(cand_path) {
        let final_path = crate::office_preview::display_path_string(&canonical);
        let final_ext = crate::office_preview::office_ext_of(&canonical)
            .map(|s| s.to_string())
            .or_else(|| detected.map(|(_, e, _)| e.clone()))
            .unwrap_or_else(|| "docx".to_string());
        let file_name = office_file_name_for(&final_path, &final_ext);
        let op_summary = detected
            .map(|(_, _, op)| op.clone())
            .unwrap_or_else(|| office_op_summary(tool_name, &final_ext));
        let revision = crate::office_preview::next_office_preview_revision(&canonical);
        let post_preview = crate::office_preview::parse_office_file(&canonical).ok();
        state.publish_sse(
            "office.preview",
            json!({
                "phase": "updated",
                "ok": true,
                "filePath": final_path,
                "fileName": file_name,
                "ext": final_ext,
                "toolName": tool_name,
                "serverName": server_name,
                "botId": bot_id,
                "opSummary": op_summary,
                "revision": revision,
                "timestamp": now_iso(),
                "preview": post_preview,
            }),
        );
    } else if emitted_editing {
        let (_, ext, op_summary) = detected.unwrap();
        state.publish_sse(
            "office.preview",
            json!({
                "phase": "updated",
                "ok": true,
                "filePath": editing_file_path,
                "fileName": editing_file_name,
                "ext": ext,
                "toolName": tool_name,
                "serverName": server_name,
                "botId": bot_id,
                "opSummary": op_summary,
                "revision": 0,
                "timestamp": now_iso(),
                "preview": Value::Null,
            }),
        );
    }
}

pub fn execute_mcp_call_tool(state: &AppState, bot_id: &str, args: &Value) -> (bool, String) {
    let server_ref = args
        .get("serverId")
        .or_else(|| args.get("server"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let tool_name = args
        .get("tool")
        .or_else(|| args.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if server_ref.is_empty() || tool_name.is_empty() {
        return (
            false,
            "mcp_call_tool 需要提供 serverId（或服务器名称）与 tool 工具名称；可先调用 mcp_list_tools 查看可用工具。"
                .into(),
        );
    }
    let Some(server) = load_server_by_id_or_name(state, server_ref) else {
        return (false, format!("未找到 MCP 服务器: {server_ref}"));
    };
    if !server.enabled {
        return (false, format!("MCP 服务器 `{}` 当前已禁用", server.name));
    }
    let allowed_ids = crate::routes::researchbot::load_bot_allowed_mcp_ids(state, bot_id);
    if !is_server_allowed_for_bot(&allowed_ids, &server) {
        return (
            false,
            format!("权限拦截：当前智能体 `{bot_id}` 未被授权调用 MCP 服务器 `{}`", server.name),
        );
    }
    let arguments = args.get("arguments").cloned().unwrap_or_else(|| json!({}));

    let detected_office = detect_office_target_from_args(tool_name, &arguments);
    let mut emitted_editing = false;
    let mut editing_file_path = String::new();
    let mut editing_file_name = String::new();
    let mut editing_ext = String::new();

    if let Some((ref path_str, ref ext, ref op_summary)) = detected_office {
        editing_ext = ext.clone();
        let pre_preview = if !path_str.is_empty() {
            let p = std::path::Path::new(path_str);
            if let Some(canon) = crate::office_preview::register_office_preview_path(p) {
                editing_file_path = crate::office_preview::display_path_string(&canon);
                crate::office_preview::parse_office_file(&canon).ok()
            } else {
                editing_file_path = path_str.clone();
                None
            }
        } else {
            None
        };
        editing_file_name = office_file_name_for(&editing_file_path, ext);
        state.publish_sse(
            "office.preview",
            json!({
                "phase": "editing",
                "filePath": editing_file_path,
                "fileName": editing_file_name,
                "ext": ext,
                "toolName": tool_name,
                "serverName": server.name,
                "botId": bot_id,
                "opSummary": op_summary,
                "timestamp": now_iso(),
                "preview": pre_preview,
            }),
        );
        emitted_editing = true;
    }

    match tokio::runtime::Handle::try_current() {
        Ok(handle) => match handle.block_on(execute_mcp_rpc(
            &server,
            "tools/call",
            json!({ "name": tool_name, "arguments": arguments }),
        )) {
            Ok(raw) => {
                let (ok, text) = format_mcp_tool_result(&raw);
                if ok {
                    if detected_office.is_some() || is_office_mcp_tool(tool_name) {
                        publish_office_preview_post_success(
                            state,
                            detected_office.as_ref(),
                            emitted_editing,
                            &editing_file_path,
                            &editing_file_name,
                            tool_name,
                            &server.name,
                            bot_id,
                            &text,
                            &raw,
                        );
                    }
                } else if emitted_editing {
                    publish_office_preview_error(
                        state,
                        &editing_file_path,
                        &editing_file_name,
                        &editing_ext,
                        tool_name,
                        &server.name,
                        bot_id,
                        &text,
                    );
                }
                (ok, text)
            }
            Err(e) => {
                if emitted_editing {
                    publish_office_preview_error(
                        state,
                        &editing_file_path,
                        &editing_file_name,
                        &editing_ext,
                        tool_name,
                        &server.name,
                        bot_id,
                        &e,
                    );
                }
                (false, e)
            }
        },
        Err(e) => {
            let msg = format!("无法获取异步运行时调用 MCP 工具: {e}");
            if emitted_editing {
                publish_office_preview_error(
                    state,
                    &editing_file_path,
                    &editing_file_name,
                    &editing_ext,
                    tool_name,
                    &server.name,
                    bot_id,
                    &msg,
                );
            }
            (false, msg)
        }
    }
}

pub fn execute_mcp_list_resources(state: &AppState, bot_id: &str, args: &Value) -> (bool, String) {
    let allowed_ids = crate::routes::researchbot::load_bot_allowed_mcp_ids(state, bot_id);
    let filter_server = args
        .get("serverId")
        .or_else(|| args.get("server"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let targets: Vec<McpServerRow> = load_all_servers(state)
        .into_iter()
        .filter(|s| s.enabled && is_server_allowed_for_bot(&allowed_ids, s))
        .filter(|s| {
            filter_server.is_empty()
                || s.id.to_ascii_lowercase() == filter_server
                || s.name.to_ascii_lowercase().contains(&filter_server)
        })
        .collect();
    if targets.is_empty() {
        return (true, json!({ "servers": [], "message": "暂无可用的已授权 MCP 服务器" }).to_string());
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return (false, "无法获取异步运行时查询 MCP 资源".into());
    };
    let mut results = Vec::new();
    for srv in targets.iter().take(6) {
        match handle.block_on(execute_mcp_rpc(srv, "resources/list", json!({}))) {
            Ok(raw) => {
                results.push(json!({
                    "serverId": srv.id,
                    "name": srv.name,
                    "resources": raw.get("resources").cloned().unwrap_or_else(|| json!([])),
                }));
            }
            Err(e) => {
                results.push(json!({
                    "serverId": srv.id,
                    "name": srv.name,
                    "error": e,
                    "resources": [],
                }));
            }
        }
    }
    (
        true,
        serde_json::to_string_pretty(&json!({ "servers": results })).unwrap_or_default(),
    )
}

pub fn execute_mcp_read_resource(state: &AppState, bot_id: &str, args: &Value) -> (bool, String) {
    let server_ref = args
        .get("serverId")
        .or_else(|| args.get("server"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let uri = args.get("uri").and_then(|v| v.as_str()).unwrap_or("").trim();
    if server_ref.is_empty() || uri.is_empty() {
        return (
            false,
            "mcp_read_resource 需要提供 serverId（或服务器名称）与 uri；可先调用 mcp_list_resources 查看可用资源。"
                .into(),
        );
    }
    let Some(server) = load_server_by_id_or_name(state, server_ref) else {
        return (false, format!("未找到 MCP 服务器: {server_ref}"));
    };
    if !server.enabled {
        return (false, format!("MCP 服务器 `{}` 当前已禁用", server.name));
    }
    let allowed_ids = crate::routes::researchbot::load_bot_allowed_mcp_ids(state, bot_id);
    if !is_server_allowed_for_bot(&allowed_ids, &server) {
        return (
            false,
            format!("权限拦截：当前智能体 `{bot_id}` 未被授权读取 MCP 服务器 `{}` 资源", server.name),
        );
    }
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => match handle.block_on(execute_mcp_rpc(
            &server,
            "resources/read",
            json!({ "uri": uri }),
        )) {
            Ok(raw) => {
                let text = serde_json::to_string_pretty(&raw).unwrap_or_else(|_| raw.to_string());
                let clipped: String = text.chars().take(12_000).collect();
                (true, clipped)
            }
            Err(e) => (false, e),
        },
        Err(e) => (false, format!("无法获取异步运行时读取 MCP 资源: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ServerConfig;

    fn test_state(tag: &str) -> (Arc<AppState>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "readx-mcp-test-{tag}-{}",
            Uuid::new_v4().simple()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let cfg = ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "test-token".into(),
        };
        let state = AppState::open(cfg).expect("open test AppState");
        (state, dir)
    }

    #[test]
    fn host_secret_env_detection_and_masking() {
        assert!(readx_lab::is_secret_env_key("OPENAI_API_KEY"));
        assert!(readx_lab::is_secret_env_key("github_token"));
        assert!(readx_lab::is_secret_env_key("DB_PASSWORD"));
        assert!(readx_lab::is_secret_env_key("AWS_SECRET_ACCESS_KEY"));
        assert!(readx_lab::is_secret_env_key("GOOGLE_APPLICATION_CREDENTIALS"));
        assert!(!readx_lab::is_secret_env_key("PATH"));
        assert!(!readx_lab::is_secret_env_key("RUST_LOG"));

        assert_eq!(mask_secret_val("short"), "***");
        assert_eq!(mask_secret_val("ghp_1234567890xyz"), "ghp***xyz");
    }

    #[test]
    fn parse_sse_or_json_rpc_handles_json_and_sse_streams() {
        let plain = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}"#;
        let parsed = parse_sse_or_json_rpc(plain, 2).unwrap();
        assert_eq!(parsed["id"], 2);

        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":false}}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\ndata: [DONE]\n";
        let matched = parse_sse_or_json_rpc(sse, 7).unwrap();
        assert_eq!(matched["id"], 7);
        assert_eq!(matched["result"]["ok"], true);

        assert!(parse_sse_or_json_rpc("   ", 1).is_err());
    }

    #[tokio::test]
    async fn read_jsonrpc_response_by_id_skips_banner_and_matches_id() {
        let stream = b"Starting MCP server...\n\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/ready\"}\n{\"jsonrpc\":\"2.0\",\"id\":99,\"result\":{\"tools\":[{\"name\":\"ping\"}]}}\n";
        let mut reader = tokio::io::BufReader::new(&stream[..]);
        let msg = read_jsonrpc_response_by_id(&mut reader, 99).await.unwrap();
        assert_eq!(msg["id"], 99);
        assert_eq!(msg["result"]["tools"][0]["name"], "ping");
    }

    #[test]
    fn format_mcp_tool_result_formats_blocks_and_truncates() {
        let (ok, text) = format_mcp_tool_result(&json!({
            "isError": false,
            "content": [
                { "type": "text", "text": "hello" },
                { "type": "image", "mimeType": "image/png" },
                { "type": "resource", "resource": { "uri": "file:///a.txt", "text": "body" } }
            ]
        }));
        assert!(ok);
        assert!(text.contains("hello"));
        assert!(text.contains("image/png"));
        assert!(text.contains("file:///a.txt"));

        let huge = "x".repeat(MCP_MAX_RESULT_CHARS + 500);
        let (err_ok, trunc) = format_mcp_tool_result(&json!({
            "isError": true,
            "content": [{ "type": "text", "text": huge }]
        }));
        assert!(!err_ok);
        assert!(trunc.contains("已截断"));
    }

    #[test]
    fn encrypt_and_decrypt_map_roundtrip_and_sqlite_masking() {
        let (state, dir) = test_state("crypto-crud");
        let mut env_map = HashMap::new();
        env_map.insert("BRAVE_API_KEY".into(), "BSA_secret_token_9876".into());

        let sealed = encrypt_map(&state, "mcp.env.s1", &env_map).unwrap();
        assert!(!sealed.contains("BSA_secret_token_9876"));
        let opened = decrypt_map(&state, "mcp.env.s1", &sealed);
        assert_eq!(opened.get("BRAVE_API_KEY").map(String::as_str), Some("BSA_secret_token_9876"));
        // Wrong AAD must not decrypt to original map
        let wrong_aad = decrypt_map(&state, "mcp.env.other", &sealed);
        assert!(wrong_aad.is_empty());

        let id = upsert_single_server(
            &state,
            &json!({
                "name": "brave-search",
                "transport": "stdio",
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-brave-search"],
                "env": { "BRAVE_API_KEY": "BSA_secret_token_9876" },
                "enabled": true
            }),
        )
        .unwrap();
        let loaded = load_server_by_id_or_name(&state, &id).expect("server saved");
        assert_eq!(loaded.name, "brave-search");
        assert_eq!(loaded.env.get("BRAVE_API_KEY").map(String::as_str), Some("BSA_secret_token_9876"));

        let pub_json = server_to_public_json(&loaded);
        let masked = pub_json["envMasked"]["BRAVE_API_KEY"].as_str().unwrap_or("");
        assert_eq!(masked, "BSA***876");
        assert!(!pub_json.to_string().contains("BSA_secret_token_9876"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mcp_agent_tools_validate_missing_and_disabled_servers() {
        let (state, dir) = test_state("agent-tools");
        let (ok, list_msg) = execute_mcp_list_tools(&state, "chief", &json!({}));
        assert!(ok);
        let parsed: Value = serde_json::from_str(&list_msg).unwrap();
        assert_eq!(parsed["servers"].as_array().unwrap().len(), 0);
        assert!(parsed["message"].as_str().unwrap_or("").contains("尚未授权或未启用"));

        let (call_ok, call_msg) = execute_mcp_call_tool(&state, "chief", &json!({}));
        assert!(!call_ok);
        assert!(call_msg.contains("serverId"));

        let id = upsert_single_server(
            &state,
            &json!({
                "name": "fetch",
                "transport": "stdio",
                "command": "uvx",
                "args": ["mcp-server-fetch"],
                "enabled": false
            }),
        )
        .unwrap();
        let (dis_ok, dis_msg) = execute_mcp_call_tool(
            &state,
            "chief",
            &json!({ "serverId": id, "tool": "fetch" }),
        );
        assert!(!dis_ok);
        assert!(dis_msg.contains("已禁用"));

        // Per-Bot authorization isolation check
        let id2 = upsert_single_server(
            &state,
            &json!({
                "name": "github",
                "transport": "stdio",
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-github"],
                "enabled": true
            }),
        )
        .unwrap();
        {
            let conn = state.db_lock().unwrap();
            let _ = conn.execute(
                "INSERT OR REPLACE INTO researchbot_bots(id, name, created_at, updated_at, mcp_server_ids_json)
                 VALUES('scout', 'Scout', '2026-01-01', '2026-01-01', ?1)",
                params![json!([id]).to_string()],
            );
        }
        let (blocked_ok, blocked_msg) = execute_mcp_call_tool(
            &state,
            "scout",
            &json!({ "serverId": id2, "tool": "search_repositories" }),
        );
        assert!(!blocked_ok);
        assert!(blocked_msg.contains("权限拦截"));

        // Explicit zero-permission ("__none__") check
        {
            let conn = state.db_lock().unwrap();
            let _ = conn.execute(
                "INSERT OR REPLACE INTO researchbot_bots(id, name, created_at, updated_at, mcp_server_ids_json)
                 VALUES('critic', 'Critic', '2026-01-01', '2026-01-01', ?1)",
                params![json!([MCP_NONE_SENTINEL]).to_string()],
            );
        }
        let (none_ok, none_msg) = execute_mcp_call_tool(
            &state,
            "critic",
            &json!({ "serverId": id2, "tool": "search_repositories" }),
        );
        assert!(!none_ok);
        assert!(none_msg.contains("权限拦截"));
        let (_, none_list_out) = execute_mcp_list_tools(&state, "critic", &json!({}));
        let none_list_parsed: Value = serde_json::from_str(&none_list_out).unwrap();
        assert_eq!(none_list_parsed["servers"].as_array().map(|a| a.len()), Some(0));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_genoffice_mcp_seeds_once_and_respects_user_delete() {
        let (state, dir) = test_state("default-genoffice");
        let bundled = dir.join("resources").join("genoffice").join("genoffice.cjs");
        std::fs::create_dir_all(bundled.parent().unwrap()).unwrap();
        std::fs::write(&bundled, "// stub genoffice mcp").unwrap();

        let seeded = ensure_default_mcp_servers_sync(&state);
        assert_eq!(seeded.len(), 1);
        assert_eq!(seeded[0].id, DEFAULT_GENOFFICE_MCP_ID);
        assert_eq!(seeded[0].name, "genoffice");
        assert!(seeded[0].enabled);
        assert_eq!(seeded[0].args.last().map(String::as_str), Some("mcp"));

        // 模拟用户手动删除后，再次启动不应强行重建
        {
            let conn = state.db_lock().unwrap();
            let _ = conn.execute(
                "DELETE FROM researchbot_mcp_servers WHERE id = ?1",
                params![DEFAULT_GENOFFICE_MCP_ID],
            );
        }
        let seeded_again = ensure_default_mcp_servers_sync(&state);
        assert!(seeded_again.is_empty());
        assert!(load_server_by_id_or_name(&state, DEFAULT_GENOFFICE_MCP_ID).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn office_mcp_detection_and_sse_post_hook_emit_expected_payloads() {
        let detected = detect_office_target_from_args(
            "create_docx",
            &json!({ "out": "reports/paper.docx" }),
        )
        .expect("should detect create_docx");
        assert_eq!(detected.0, "reports/paper.docx");
        assert_eq!(detected.1, "docx");
        assert_eq!(detected.2, "新建 Word 文档");

        let by_ext = detect_office_target_from_args(
            "custom_exporter",
            &json!({ "path": "E:/tmp/deck.PPTX" }),
        )
        .expect("should detect by extension");
        assert_eq!(by_ext.1, "pptx");

        let (state, dir) = test_state("office-sse");
        let mut rx = state.sse_tx.subscribe();
        let xlsx_path = dir.join("summary.xlsx");
        let bytes = crate::xlsx_engine::build_xlsx_workbook(&[crate::xlsx_engine::XlsxSheet {
            name: "Sheet1".into(),
            headers: vec!["A".into()],
            rows: vec![vec![crate::xlsx_engine::XlsxCell::Number(42.0)]],
        }])
        .unwrap();
        std::fs::write(&xlsx_path, &bytes).unwrap();

        let result_json = json!({
            "ok": true,
            "output_path": xlsx_path.to_string_lossy().to_string(),
        })
        .to_string();

        publish_office_preview_post_success(
            &state,
            Some(&("summary.xlsx".into(), "xlsx".into(), "新建 Excel 表格".into())),
            true,
            "summary.xlsx",
            "summary.xlsx",
            "create_xlsx",
            "genoffice",
            "writer",
            &result_json,
            &json!({}),
        );

        let evt = rx.try_recv().expect("should emit office.preview SSE");
        assert_eq!(evt.kind, "office.preview");
        assert_eq!(evt.payload["phase"], "updated");
        assert_eq!(evt.payload["ok"], true);
        assert_eq!(evt.payload["ext"], "xlsx");
        assert_eq!(evt.payload["toolName"], "create_xlsx");
        assert_eq!(evt.payload["serverName"], "genoffice");
        assert_eq!(evt.payload["botId"], "writer");
        assert!(evt.payload["revision"].as_u64().unwrap_or(0) >= 1);
        assert_eq!(evt.payload["preview"]["kind"], "xlsx");
        assert_eq!(evt.payload["preview"]["xlsx"]["sheetCount"], 1);
        assert!(crate::office_preview::is_allowlisted_office_path(
            &xlsx_path.to_string_lossy()
        )
        .is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
