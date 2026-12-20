//! 定时任务前置 Check Script（零 Token 巡检门禁）。
//! 借鉴 OpenBot `routine-check-script.ts`：
//! - 仅接受纯文件名（无目录段、无 `..`、无 shell 拼接），解析至 `<workspace>/scripts/<name>` 并校验 canonical 防软链逃逸；
//! - 无 shell 直接执行，限制 60s 超时、64 KB 输出、最小安全环境变量；
//! - 末行 stdout 为 JSON 且含 `"wakeAgent": false` 时跳过本轮 LLM 唤醒，实现 0 Token 巡检。

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

pub const CHECK_SCRIPT_FOLDER: &str = "scripts";
const CHECK_SCRIPT_TIMEOUT_SECS: u64 = 60;
const CHECK_SCRIPT_MAX_OUTPUT_BYTES: usize = 64 * 1024;

const ALLOWED_ENV: &[&str] = &[
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SHELL", "TZ",
    "SystemRoot", "windir", "SystemDrive", "USERPROFILE", "USERNAME", "USERDOMAIN",
    "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA", "ProgramData", "ALLUSERSPROFILE",
    "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "TEMP", "TMP", "PATHEXT", "ComSpec",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckScriptOutcome {
    Skip { reason: String },
    Wake { output: String },
}

pub fn is_valid_check_script_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    if trimmed == "." || trimmed == ".." {
        return false;
    }
    !trimmed.contains(['/', '\\', '\0', ':', ';', '|', '&', '$', '`'])
}

pub fn check_script_says_skip(stdout: &str) -> bool {
    let Some(last_line) = stdout
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .last()
    else {
        return false;
    };
    serde_json::from_str::<Value>(last_line)
        .ok()
        .and_then(|v| v.get("wakeAgent").and_then(|w| w.as_bool()))
        == Some(false)
}

pub fn resolve_check_script_path(workspace: &Path, script_name: &str) -> Result<PathBuf, String> {
    if !is_valid_check_script_name(script_name) {
        return Err("checkScript 只允许纯文件名，禁止包含路径分隔符或特殊字符".into());
    }
    let scripts_dir = workspace.join(CHECK_SCRIPT_FOLDER);
    let canonical_dir = scripts_dir
        .canonicalize()
        .map_err(|_| format!("未找到 scripts 目录: {}", scripts_dir.display()))?;
    let candidate = scripts_dir.join(script_name.trim());
    let canonical_file = candidate
        .canonicalize()
        .map_err(|_| format!("未找到前置脚本: {script_name}"))?;
    if !canonical_file.starts_with(&canonical_dir) {
        return Err("前置脚本路径越界（拒绝软链逃逸）".into());
    }
    if !canonical_file.is_file() {
        return Err(format!("前置脚本不是常规文件: {script_name}"));
    }
    Ok(canonical_file)
}

pub async fn run_check_script(
    workspace: &Path,
    script_name: &str,
    bot_id: &str,
    schedule_id: &str,
    scheduled_for: &str,
) -> Result<CheckScriptOutcome, String> {
    let path = resolve_check_script_path(workspace, script_name)?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut cmd = if ext == "py" {
        let mut c = Command::new("python");
        c.arg(&path);
        c
    } else if ext == "js" || ext == "mjs" {
        let mut c = Command::new("node");
        c.arg(&path);
        c
    } else if ext == "ps1" {
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
        c.arg(&path);
        c
    } else {
        Command::new(&path)
    };

    cmd.current_dir(workspace)
        .env_clear()
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000);
    }
    for key in ALLOWED_ENV {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    cmd.env("READX_BOT_ID", bot_id);
    cmd.env("READX_SCHEDULE_ID", schedule_id);
    cmd.env("READX_SCHEDULED_FOR", scheduled_for);

    let output = tokio::time::timeout(
        Duration::from_secs(CHECK_SCRIPT_TIMEOUT_SECS),
        cmd.output(),
    )
    .await
    .map_err(|_| format!("前置脚本超时 (>{CHECK_SCRIPT_TIMEOUT_SECS}s)"))?
    .map_err(|e| format!("启动前置脚本失败: {e}"))?;

    let mut stdout_bytes = output.stdout;
    if stdout_bytes.len() > CHECK_SCRIPT_MAX_OUTPUT_BYTES {
        stdout_bytes.truncate(CHECK_SCRIPT_MAX_OUTPUT_BYTES);
    }
    let stdout = String::from_utf8_lossy(&stdout_bytes).to_string();

    if !output.status.success() {
        let mut stderr_bytes = output.stderr;
        if stderr_bytes.len() > 2048 {
            stderr_bytes.truncate(2048);
        }
        return Ok(CheckScriptOutcome::Wake {
            output: format!(
                "checkScript exit={}: {}",
                output.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&stderr_bytes).trim()
            ),
        });
    }

    if check_script_says_skip(&stdout) {
        let reason = stdout
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .last()
            .unwrap_or("wakeAgent=false")
            .to_string();
        return Ok(CheckScriptOutcome::Skip { reason });
    }

    Ok(CheckScriptOutcome::Wake { output: stdout })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_script_names_strictly() {
        assert!(is_valid_check_script_name("check_arxiv.py"));
        assert!(is_valid_check_script_name("poll-logs.ps1"));
        assert!(!is_valid_check_script_name("../evil.py"));
        assert!(!is_valid_check_script_name("sub/script.py"));
        assert!(!is_valid_check_script_name("a.py && rm -rf /"));
        assert!(!is_valid_check_script_name(""));
    }

    #[test]
    fn detects_wake_agent_false_on_last_line_only() {
        assert!(check_script_says_skip("scanning...\n{\"wakeAgent\": false}\n"));
        assert!(!check_script_says_skip("{\"wakeAgent\": false}\nfound new paper!"));
        assert!(!check_script_says_skip("{\"wakeAgent\": true}"));
        assert!(!check_script_says_skip("plain text"));
    }
}
