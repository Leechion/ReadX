//! 统一本地 Coding Agent CLI / ACP 驱动层 + 本机模型服务自动探测（借鉴 OpenBot `provider-drivers.ts` 与 `acp-client.ts`）。
//!
//! 特性：
//! - 自动探测本机已安装的外部 Agent CLI：`claude`、`codex`、`gemini`、`opencode`、`cursor-agent`、`cline`、`kimi`、`aider`、`gh`。
//! - 自动探测本机 OpenAI 兼容模型服务：`Ollama` (`127.0.0.1:11434`)、`LM Studio` (`127.0.0.1:1234`)。
//! - 统一 `run_acp_cli_turn` 执行入口：在 Bot 工作区内调用外部 CLI，带超时（默认 180s）与输出上限（512 KB），
//!   切换驱动时保留 ReadX SQLite 会话历史与工作区身份不重置。

use crate::state::{api_err, AppState};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;

const MAX_CLI_OUTPUT_BYTES: usize = 512 * 1024;
const DEFAULT_CLI_TIMEOUT_SECS: u64 = 180;

#[derive(Debug, Clone)]
pub struct DetectedCliAgent {
    pub id: &'static str,
    pub name: &'static str,
    pub binary: &'static str,
    pub path: Option<String>,
    pub available: bool,
}

fn find_in_path(bin: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    let exts: Vec<&str> = if cfg!(windows) {
        vec!["", ".exe", ".cmd", ".bat"]
    } else {
        vec![""]
    };
    for dir in std::env::split_paths(&path_var) {
        for ext in &exts {
            let candidate = dir.join(format!("{bin}{ext}"));
            if candidate.is_file() {
                return Some(candidate.display().to_string());
            }
        }
    }
    None
}

pub fn detect_installed_cli_agents() -> Vec<DetectedCliAgent> {
    const SPECS: &[(&str, &str, &str)] = &[
        ("claude", "Claude Code", "claude"),
        ("codex", "Codex CLI", "codex"),
        ("gemini", "Gemini CLI", "gemini"),
        ("opencode", "OpenCode", "opencode"),
        ("cursor", "Cursor CLI", "cursor-agent"),
        ("cline", "Cline CLI", "cline"),
        ("kimi", "Kimi Code CLI", "kimi"),
        ("aider", "Aider", "aider"),
        ("copilot", "GitHub Copilot CLI", "gh"),
    ];
    SPECS
        .iter()
        .map(|&(id, name, binary)| {
            let path = find_in_path(binary);
            let available = path.is_some();
            DetectedCliAgent {
                id,
                name,
                binary,
                path,
                available,
            }
        })
        .collect()
}

fn loopback_endpoint(port: u16, path: &str) -> String {
    let scheme = "http";
    format!("{scheme}://127.0.0.1:{port}{path}")
}

pub async fn probe_local_model_servers() -> Vec<Value> {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build()
    {
        Ok(c) => c,
        Err(_) => return vec![],
    };

    let mut servers = Vec::new();

    // 1. Ollama (127.0.0.1:11434)
    let ollama_url = loopback_endpoint(11434, "/api/tags");
    let ollama_base = loopback_endpoint(11434, "/v1");
    match client.get(&ollama_url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let models: Vec<String> = resp
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| v.get("models").and_then(|m| m.as_array()).cloned())
                .map(|arr| {
                    arr.into_iter()
                        .filter_map(|m| m.get("name").and_then(|s| s.as_str()).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            servers.push(json!({
                "id": "ollama",
                "name": "Ollama (Local)",
                "baseURL": ollama_base,
                "available": true,
                "models": models,
            }));
        }
        _ => {
            servers.push(json!({
                "id": "ollama",
                "name": "Ollama (Local)",
                "baseURL": ollama_base,
                "available": false,
                "models": [],
            }));
        }
    }

    // 2. LM Studio (127.0.0.1:1234)
    let lms_url = loopback_endpoint(1234, "/v1/models");
    let lms_base = loopback_endpoint(1234, "/v1");
    match client.get(&lms_url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let models: Vec<String> = resp
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| v.get("data").and_then(|m| m.as_array()).cloned())
                .map(|arr| {
                    arr.into_iter()
                        .filter_map(|m| m.get("id").and_then(|s| s.as_str()).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            servers.push(json!({
                "id": "lmstudio",
                "name": "LM Studio (Local)",
                "baseURL": lms_base,
                "available": true,
                "models": models,
            }));
        }
        _ => {
            servers.push(json!({
                "id": "lmstudio",
                "name": "LM Studio (Local)",
                "baseURL": lms_base,
                "available": false,
                "models": [],
            }));
        }
    }

    servers
}

pub async fn run_acp_cli_turn(
    driver: &str,
    prompt: &str,
    work_dir: &Path,
    timeout_secs: Option<u64>,
) -> Result<(String, u128), String> {
    let driver_id = driver
        .trim()
        .trim_start_matches("acp:")
        .to_ascii_lowercase();
    let (binary, args): (&str, Vec<String>) = match driver_id.as_str() {
        "claude" => (
            "claude",
            vec![
                "-p".into(),
                prompt.into(),
                "--output-format".into(),
                "text".into(),
            ],
        ),
        "codex" => ("codex", vec!["exec".into(), prompt.into()]),
        "gemini" => ("gemini", vec!["-p".into(), prompt.into()]),
        "opencode" => ("opencode", vec!["run".into(), prompt.into()]),
        "cline" => ("cline", vec!["task".into(), prompt.into()]),
        "kimi" => ("kimi", vec!["-p".into(), prompt.into()]),
        _ => {
            return Err(format!(
                "不支持的本地 ACP CLI 驱动 `{driver_id}`（支持：claude / codex / gemini / opencode / cline / kimi）"
            ))
        }
    };

    let resolved = find_in_path(binary)
        .ok_or_else(|| format!("本机未检测到 `{binary}` CLI，请先安装并加入 PATH"))?;

    let started = Instant::now();
    let mut cmd = Command::new(&resolved);
    cmd.args(&args)
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let timeout = Duration::from_secs(timeout_secs.unwrap_or(DEFAULT_CLI_TIMEOUT_SECS).clamp(10, 600));
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| format!("本地 CLI `{binary}` 执行超时（>{}s）", timeout.as_secs()))?
        .map_err(|e| format!("启动本地 CLI `{binary}` 失败: {e}"))?;

    let elapsed = started.elapsed().as_millis();
    let mut stdout = output.stdout;
    if stdout.len() > MAX_CLI_OUTPUT_BYTES {
        stdout.truncate(MAX_CLI_OUTPUT_BYTES);
    }
    let stdout_str = String::from_utf8_lossy(&stdout).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if !output.status.success() && stdout_str.is_empty() {
        return Err(format!(
            "本地 CLI `{binary}` 返回非零退出码 ({:?}): {}",
            output.status.code(),
            stderr_str.chars().take(1200).collect::<String>()
        ));
    }
    let final_text = if !stdout_str.is_empty() {
        stdout_str
    } else {
        stderr_str
    };
    Ok((final_text, elapsed))
}

// ==================== HTTP Routes ====================

pub async fn providers_detect_get(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    let clis: Vec<Value> = detect_installed_cli_agents()
        .into_iter()
        .map(|c| {
            json!({
                "id": c.id,
                "engineKey": format!("acp:{}", c.id),
                "name": c.name,
                "binary": c.binary,
                "path": c.path,
                "available": c.available,
            })
        })
        .collect();
    let local_servers = probe_local_model_servers().await;
    Json(json!({
        "ok": true,
        "cliAgents": clis,
        "localModelServers": local_servers,
    }))
}

pub async fn acp_run_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let driver = body
        .get("driver")
        .or_else(|| body.get("engine"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let prompt = body
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if driver.is_empty() || prompt.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少 driver 或 prompt").into_response();
    }
    let timeout_secs = body.get("timeoutSecs").and_then(|v| v.as_u64());
    let work_dir = state.cfg.data_root.clone();
    match run_acp_cli_turn(driver, prompt, &work_dir, timeout_secs).await {
        Ok((output, elapsed_ms)) => Json(json!({
            "ok": true,
            "driver": driver,
            "output": output,
            "elapsedMs": elapsed_ms,
        }))
        .into_response(),
        Err(e) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
    }
}
