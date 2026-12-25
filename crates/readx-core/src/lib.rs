pub mod game2048;
pub mod models;
pub mod theme;

use anyhow::{Context, Result};
use models::AiProviderConfig;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

/// 默认数据根目录解析：
/// 1. 优先读取 `READX_DATA_ROOT` 环境变量；
/// 2. 否则检测当前目录是否符合原版 ReadX 数据布局（`app/data/v2/reader.db`、`queue.json`、`papers/` 或 `app/`）；
/// 3. 否则落在当前目录的 `readx-data/` 下。
pub fn resolve_data_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("READX_DATA_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if looks_like_data_root(&cwd) {
            return cwd;
        }
        return cwd.join("readx-data");
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("ReadX")
}

pub fn looks_like_data_root(root: &Path) -> bool {
    root.join("app").join("data").join("v2").join("reader.db").exists()
        || root.join("app").join("data").join("readx.db").exists()
        || root.join("queue.json").exists()
        || root.join("papers").exists()
        || root.join("app").join("config.json").exists()
}

/// 解析权威 SQLite 数据库路径：
/// 优先复用原版 v2 `app/data/v2/reader.db`；若仅存在旧路径 `app/data/readx.db` 则兼容读取；
/// 新建数据目录默认对齐原版 v2 落盘至 `app/data/v2/reader.db`。
pub fn db_path(data_root: &Path) -> PathBuf {
    let v2 = data_root.join("app").join("data").join("v2").join("reader.db");
    if v2.exists() {
        return v2;
    }
    let legacy = data_root.join("app").join("data").join("readx.db");
    if legacy.exists() {
        return legacy;
    }
    v2
}

pub fn library_dir(data_root: &Path) -> PathBuf {
    data_root.join("library")
}

pub fn latex_projects_dir(data_root: &Path) -> PathBuf {
    data_root.join("latex-projects")
}

pub fn config_path(data_root: &Path) -> PathBuf {
    data_root.join("app").join("config.json")
}

pub fn workbuddy_auth_path(data_root: &Path) -> PathBuf {
    data_root.join("app").join("workbuddy-auth.json")
}

pub fn connection_key(provider: &str, base_url: &str) -> String {
    format!("{}|{}", provider.trim(), base_url.trim().trim_end_matches('/'))
}

/// 读取原版 `app/config.json`（保留未知字段，不破坏原版 OCR / workflows / connectionModels 配置）
pub fn load_app_ai_config(data_root: &Path) -> Result<Option<AiProviderConfig>> {
    let path = config_path(data_root);
    if !path.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&path)
        .with_context(|| format!("读取配置文件失败: {}", path.display()))?;
    let val: Value = serde_json::from_str(&raw)
        .with_context(|| format!("解析配置文件 JSON 失败: {}", path.display()))?;
    let Some(obj) = val.as_object() else {
        return Ok(None);
    };

    let mut cfg = AiProviderConfig::default();
    cfg.workbuddy_auth_path = workbuddy_auth_path(data_root).display().to_string();
    if let Some(s) = obj.get("provider").and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            cfg.provider = s.trim().to_string();
        }
    }
    if let Some(s) = obj.get("baseURL").and_then(|v| v.as_str()) {
        cfg.base_url = s.trim().to_string();
    }
    if let Some(s) = obj.get("model").and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            cfg.model = s.trim().to_string();
        }
    }
    if let Some(s) = obj.get("reasoningEffort").and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            cfg.reasoning_effort = s.trim().to_string();
        }
    }
    if let Some(t) = obj.get("temperature").and_then(|v| v.as_f64()) {
        cfg.temperature = (t as f32).clamp(0.0, 2.0);
    }
    if let Some(conns) = obj.get("connections").and_then(|v| v.as_object()) {
        for (k, v) in conns {
            if let Some(s) = v.as_str() {
                cfg.connections.insert(k.clone(), s.to_string());
            }
        }
    }

    let direct_key = obj
        .get("apiKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !direct_key.is_empty() {
        cfg.api_key = direct_key;
    } else {
        let key_exact = connection_key(&cfg.provider, &cfg.base_url);
        let key_provider = format!("{}|", cfg.provider.trim());
        if let Some(k) = cfg
            .connections
            .get(&key_exact)
            .or_else(|| cfg.connections.get(&key_provider))
        {
            cfg.api_key = k.clone();
        }
    }

    Ok(Some(cfg))
}

/// 读取指定工作流（如 `"translation"` / `"reading"` / `"qa"`）的 AI 配置；
/// 当 `workflows.<name>.followGlobal == false` 时覆盖对应 provider/baseURL/model/apiKey/reasoningEffort，
/// 行为与原版 Go `workflowAIConfig` 一致。
pub fn load_workflow_ai_config(data_root: &Path, workflow: &str) -> Result<Option<AiProviderConfig>> {
    let Some(mut cfg) = load_app_ai_config(data_root)? else {
        return Ok(None);
    };
    let path = config_path(data_root);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Ok(Some(cfg));
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Ok(Some(cfg));
    };
    let Some(wf) = val
        .get("workflows")
        .and_then(|v| v.get(workflow))
        .and_then(|v| v.as_object())
    else {
        return Ok(Some(cfg));
    };
    if wf.get("followGlobal").and_then(|v| v.as_bool()).unwrap_or(true) {
        return Ok(Some(cfg));
    }
    if let Some(s) = wf.get("provider").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        cfg.provider = s.to_string();
    }
    if let Some(s) = wf.get("baseURL").and_then(|v| v.as_str()) {
        cfg.base_url = s.trim().to_string();
    }
    if let Some(s) = wf.get("model").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        cfg.model = s.to_string();
    }
    if let Some(s) = wf.get("reasoningEffort").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        cfg.reasoning_effort = s.to_string();
    }
    if let Some(t) = wf.get("temperature").and_then(|v| v.as_f64()) {
        cfg.temperature = (t as f32).clamp(0.0, 2.0);
    }
    let wf_key = wf
        .get("apiKey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if !wf_key.is_empty() {
        cfg.api_key = wf_key.to_string();
    } else {
        let key_exact = connection_key(&cfg.provider, &cfg.base_url);
        let key_provider = format!("{}|", cfg.provider.trim());
        if let Some(k) = cfg
            .connections
            .get(&key_exact)
            .or_else(|| cfg.connections.get(&key_provider))
        {
            cfg.api_key = k.clone();
        }
    }
    Ok(Some(cfg))
}

/// 与原版 Go `ai.Config.PublicBaseURL()` 一致。
pub fn public_base_url(cfg: &AiProviderConfig) -> String {
    let trimmed = cfg.base_url.trim().trim_end_matches('/');
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    match cfg.provider.trim().to_lowercase().as_str() {
        "deepseek" => "https://api.deepseek.com/v1".to_string(),
        "openai" => "https://api.openai.com/v1".to_string(),
        "anthropic" => "https://api.anthropic.com".to_string(),
        "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai".to_string(),
        "openrouter" => "https://openrouter.ai/api/v1".to_string(),
        "ollama" => "http://127.0.0.1:11434/v1".to_string(),
        "magpie" => "http://127.0.0.1:8787/v1".to_string(),
        _ => String::new(),
    }
}

/// 与原版 Go `ai.Config.RecommendedTranslationWorkers()` 一致。
pub fn recommended_translation_workers(data_root: &Path, cfg: &AiProviderConfig) -> usize {
    if let Ok(raw) = std::fs::read_to_string(config_path(data_root)) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(n) = val.get("translationWorkers").and_then(|v| v.as_u64()) {
                if n > 0 {
                    return (n as usize).clamp(1, 48);
                }
            }
        }
    }
    match cfg.provider.trim().to_lowercase().as_str() {
        "workbuddy" | "magpie" | "codex" | "claude" | "claude-code" | "gemini-cli" | "opencode" => 6,
        "deepseek" => 24,
        "anthropic" | "openai" | "gemini" => 16,
        _ => 12,
    }
}

/// 原子写回原版 `app/config.json`，完整保留原版其它字段（`ocr` / `workflows` / `connectionModels` / `codexFastMode` 等）
pub fn save_app_ai_config(data_root: &Path, cfg: &AiProviderConfig) -> Result<()> {
    let path = config_path(data_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("创建配置目录失败: {}", parent.display()))?;
    }

    let mut root: Map<String, Value> = if path.exists() {
        let raw = std::fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    } else {
        Map::new()
    };

    root.insert("provider".into(), Value::String(cfg.provider.trim().to_string()));
    root.insert("baseURL".into(), Value::String(cfg.base_url.trim().to_string()));
    root.insert("model".into(), Value::String(cfg.model.trim().to_string()));
    root.insert("apiKey".into(), Value::String(cfg.api_key.trim().to_string()));
    root.insert(
        "reasoningEffort".into(),
        Value::String(cfg.reasoning_effort.trim().to_string()),
    );
    root.insert(
        "temperature".into(),
        serde_json::json!(cfg.temperature),
    );

    let mut conns = root
        .get("connections")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    for (k, v) in &cfg.connections {
        conns.insert(k.clone(), Value::String(v.clone()));
    }
    if !cfg.api_key.trim().is_empty() {
        conns.insert(
            connection_key(&cfg.provider, &cfg.base_url),
            Value::String(cfg.api_key.trim().to_string()),
        );
    }
    root.insert("connections".into(), Value::Object(conns));

    let tmp = path.with_file_name("config.json.readx.tmp");
    let json = serde_json::to_string_pretty(&Value::Object(root))?;
    std::fs::write(&tmp, json)
        .with_context(|| format!("写入临时配置文件失败: {}", tmp.display()))?;
    std::fs::rename(&tmp, &path)
        .with_context(|| format!("原子替换配置文件失败: {}", path.display()))?;
    Ok(())
}

/// 严格校验项目内相对路径（拒绝 `..`、绝对路径、盘符、Windows 保留设备名）
pub fn validate_rel_path(rel: &str) -> Result<PathBuf> {
    let trimmed = rel.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err(anyhow::anyhow!("路径不能为空"));
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(anyhow::anyhow!("拒绝包含盘符的绝对路径: {}", rel));
    }
    let path = Path::new(&trimmed);
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            std::path::Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                let upper = s.to_uppercase();
                let stem = upper.split('.').next().unwrap_or("");
                if matches!(
                    stem,
                    "CON"
                        | "PRN"
                        | "AUX"
                        | "NUL"
                        | "COM1"
                        | "COM2"
                        | "COM3"
                        | "COM4"
                        | "COM5"
                        | "COM6"
                        | "COM7"
                        | "COM8"
                        | "COM9"
                        | "LPT1"
                        | "LPT2"
                        | "LPT3"
                        | "LPT4"
                        | "LPT5"
                        | "LPT6"
                        | "LPT7"
                        | "LPT8"
                        | "LPT9"
                ) {
                    return Err(anyhow::anyhow!("拒绝 Windows 保留设备名: {}", s));
                }
                clean.push(seg);
            }
            std::path::Component::CurDir => {}
            _ => return Err(anyhow::anyhow!("拒绝非法或越界相对路径: {}", rel)),
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(anyhow::anyhow!("路径不能为空"));
    }
    Ok(clean)
}

/// 在根目录内安全解析相对路径，并校验 canonical 前缀防止符号链接逃逸
pub fn resolve_safe_in_dir(root: &Path, rel: &str) -> Result<PathBuf> {
    let clean = validate_rel_path(rel)?;
    let canon_root = root
        .canonicalize()
        .with_context(|| format!("根目录不存在或不可访问: {}", root.display()))?;
    let candidate = canon_root.join(&clean);
    if candidate.exists() {
        let canon_target = candidate
            .canonicalize()
            .with_context(|| format!("解析目标路径失败: {}", candidate.display()))?;
        if !canon_target.starts_with(&canon_root) {
            return Err(anyhow::anyhow!("拒绝越界或符号链接逃逸路径: {}", rel));
        }
        return Ok(canon_target);
    }
    // 目标尚未存在时，校验最近的已存在祖先目录仍在根目录内
    let mut anc = candidate.parent();
    while let Some(dir) = anc {
        if dir.exists() {
            let canon_anc = dir.canonicalize()?;
            if !canon_anc.starts_with(&canon_root) {
                return Err(anyhow::anyhow!("拒绝越界祖先目录: {}", rel));
            }
            break;
        }
        anc = dir.parent();
    }
    Ok(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("readx-core-test-{}-{}", label, nanos));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn db_path_prefers_v2_reader_db() {
        let root = temp_dir("dbpath");
        assert_eq!(
            db_path(&root),
            root.join("app").join("data").join("v2").join("reader.db")
        );
        let legacy = root.join("app").join("data").join("readx.db");
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        std::fs::write(&legacy, b"").unwrap();
        assert_eq!(db_path(&root), legacy);

        let v2 = root.join("app").join("data").join("v2").join("reader.db");
        std::fs::create_dir_all(v2.parent().unwrap()).unwrap();
        std::fs::write(&v2, b"").unwrap();
        assert_eq!(db_path(&root), v2);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn config_roundtrip_preserves_unknown_keys() {
        let root = temp_dir("cfg");
        let cfg_file = config_path(&root);
        std::fs::create_dir_all(cfg_file.parent().unwrap()).unwrap();
        std::fs::write(
            &cfg_file,
            r#"{
                "provider": "openai",
                "baseURL": "https://api.example.com/v1",
                "model": "gpt-test",
                "apiKey": "",
                "connections": {
                    "openai|https://api.example.com/v1": "sk-conn-123"
                },
                "ocr": { "provider": "paddle" },
                "codexFastMode": true
            }"#,
        )
        .unwrap();

        let loaded = load_app_ai_config(&root).unwrap().unwrap();
        assert_eq!(loaded.provider, "openai");
        assert_eq!(loaded.api_key, "sk-conn-123");

        let mut updated = loaded.clone();
        updated.model = "gpt-test-2".into();
        updated.reasoning_effort = "high".into();
        save_app_ai_config(&root, &updated).unwrap();

        let raw: Value = serde_json::from_str(&std::fs::read_to_string(&cfg_file).unwrap()).unwrap();
        assert_eq!(raw["model"], "gpt-test-2");
        assert_eq!(raw["reasoningEffort"], "high");
        assert_eq!(raw["ocr"]["provider"], "paddle");
        assert_eq!(raw["codexFastMode"], true);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_rel_path_blocks_traversal_and_reserved_names() {
        assert!(validate_rel_path("chapters/intro.tex").is_ok());
        assert!(validate_rel_path("./main.tex").is_ok());
        assert!(validate_rel_path("../secret.txt").is_err());
        assert!(validate_rel_path("a/../../b").is_err());
        assert!(validate_rel_path("C:\\Windows\\System32").is_err());
        assert!(validate_rel_path("/etc/passwd").is_err());
        assert!(validate_rel_path("CON.txt").is_err());
        assert!(validate_rel_path("com7").is_err());
        assert!(validate_rel_path("lpt9.log").is_err());
        assert!(validate_rel_path("").is_err());
        assert!(validate_rel_path(".").is_err());
    }

    #[test]
    fn game2048_basic_merge_and_reset() {
        let mut g = game2048::Game2048::new(42);
        let before_nonzero: usize = g
            .board
            .iter()
            .flatten()
            .filter(|&&v| v > 0)
            .count();
        assert_eq!(before_nonzero, 2);
        g.board = [
            [2, 2, 4, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
        ];
        assert!(g.step(game2048::Direction::Left));
        assert_eq!(g.board[0][0], 4);
        assert_eq!(g.board[0][1], 4);
        assert_eq!(g.score, 4);
        g.reset();
        assert_eq!(g.score, 0);
        assert_eq!(g.best_score, 4);
    }
}
