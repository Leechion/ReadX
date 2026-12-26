//! ReadX Lab 7-Bot 自动科研实验室后端引擎
//!
//! - 7-Bot 协作流水线：Chief -> Scout -> Architect -> Engineer -> Runner (0-TOK) -> Critic <-> Writer
//! - 跨课题组严格会话隔离：`group_id::bot_id`
//! - 独立右侧工作台：Git Diff Review（含 staged/unstaged/untracked 与非仓库识别）/ 安全文件读写 / 带超时与密钥脱敏的真实 Shell Terminal

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use readx_core::resolve_safe_in_dir;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use walkdir::WalkDir;

const MAX_TERM_OUTPUT_BYTES: usize = 64 * 1024;
const DEFAULT_TERM_TIMEOUT_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResearchBot {
    pub id: String,
    pub name: String,
    pub role_title: String,
    pub badge: String,
    pub system_prompt: String,
    pub zero_token: bool,
    pub status: String, // "idle" | "working" | "waiting"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResearchGroup {
    pub id: String,
    pub name: String,
    pub work_dir: PathBuf,
    pub goal: String,
    pub active_stage: usize, // 0..7 对应 7-Bot 接力棒阶段
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LabMessage {
    pub id: String,
    pub session_key: String, // "group::<gid>" 或 "dm::<gid>::<bid>" 严格隔离
    pub sender_name: String,
    pub sender_role: String,
    pub is_user: bool,
    pub thinking: String,
    pub content: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitFileDiffStat {
    pub path: String,
    pub added: usize,
    pub deleted: usize,
    pub status: String, // "M" | "A" | "D" | "??"
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GitInspectResult {
    pub is_repo: bool,
    pub files: Vec<GitFileDiffStat>,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalRunResult {
    pub command: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub elapsed_ms: u128,
    pub timed_out: bool,
}

pub fn default_seven_bots() -> Vec<ResearchBot> {
    vec![
        ResearchBot {
            id: "chief".into(),
            name: "Chief".into(),
            role_title: "总管统筹".into(),
            badge: "PI".into(),
            system_prompt: "你是 ReadX Lab 总管 Chief，负责拆解科研目标、仅在当前课题群已进群成员范围内调配接力（严禁点名或委派未进群 Bot）、把控最多 2 次评审打回收敛上限与里程碑交付。".into(),
            zero_token: false,
            status: "idle".into(),
        },
        ResearchBot {
            id: "scout".into(),
            name: "Scout".into(),
            role_title: "文献侦察".into(),
            badge: "LIT".into(),
            system_prompt: "你是 Scout，负责检索 ReadX 本地文献库与核心代表作，梳理 SOTA 基线、失效边界与撞车查重，登记真实引用白名单；方案评审打回修订轮不重复补搜文献。".into(),
            zero_token: false,
            status: "idle".into(),
        },
        ResearchBot {
            id: "architect".into(),
            name: "Architect".into(),
            role_title: "方案架构".into(),
            badge: "ARC".into(),
            system_prompt: "你是 Architect，负责提出正交单一机制创新点（拒绝 A+B 缝合），并撰写包含四章十三节（立项定位与科学假设、数据与预处理规范、核心方法与模型设计、实验设计与验证计划）的顶会级实验方案白皮书 plan/experiment_plan.md。".into(),
            zero_token: false,
            status: "idle".into(),
        },
        ResearchBot {
            id: "engineer".into(),
            name: "Engineer".into(),
            role_title: "代码实验".into(),
            badge: "ENG".into(),
            system_prompt: "你是 Engineer，通读 plan/experiment_plan.md 后第一步必须调用 update_experiment_plan 列出分步实验计划进度卡，每完成一步立即更新状态（in_progress -> completed），严守冻结评测区只读红线。".into(),
            zero_token: false,
            status: "idle".into(),
        },
        ResearchBot {
            id: "runner".into(),
            name: "Runner (0-TOK)".into(),
            role_title: "零 Token 算力执行".into(),
            badge: "RUN".into(),
            system_prompt: "你是 Runner，直接在本机或绑定算力节点运行训练与评测命令，汇总退出码与实测指标，不消耗多余推理 Token。".into(),
            zero_token: true,
            status: "idle".into(),
        },
        ResearchBot {
            id: "critic".into(),
            name: "Critic".into(),
            role_title: "审稿质检".into(),
            badge: "REV".into(),
            system_prompt: "你是严苛的顶会审稿人 Critic，聚焦致命方法硬伤、数据泄露与证据链；同一阶段最多打回 2 次，第 2 次修订后必须收敛放行，严禁无休止要求重查文献补缺口。".into(),
            zero_token: false,
            status: "idle".into(),
        },
        ResearchBot {
            id: "writer".into(),
            name: "Writer".into(),
            role_title: "论文执笔".into(),
            badge: "TEX".into(),
            system_prompt: "你是 Writer，负责基于已核验引用白名单与实测结果撰写可直接编译的 manuscript/manuscript.md 与模块化 LaTeX 稿件，并执行 verify_manuscript_grounding 核验。".into(),
            zero_token: false,
            status: "idle".into(),
        },
    ]
}

/// 生成跨课题组严格隔离的会话键
pub fn isolated_session_key(group_id: &str, bot_id: Option<&str>) -> String {
    match bot_id {
        Some(bid) => format!("dm::{}::{}", group_id, bid),
        None => format!("group::{}", group_id),
    }
}

/// 拆分会话键为原版 `researchbot_messages` 的 `(chat_kind, chat_id)`
pub fn session_to_db_chat(group_id: &str, bot_id: Option<&str>) -> (&'static str, String) {
    match bot_id {
        Some(bid) => ("bot", format!("{}::{}", group_id, bid)),
        None => ("group", group_id.to_string()),
    }
}

/// 安全解析工作区内文件，阻止路径穿越与符号链接逃逸
pub fn resolve_safe_workspace_file(work_dir: &Path, rel: &str) -> Result<PathBuf> {
    resolve_safe_in_dir(work_dir, rel)
}

pub fn read_workspace_file_safe(work_dir: &Path, rel: &str) -> Result<String> {
    let full = resolve_safe_workspace_file(work_dir, rel)?;
    std::fs::read_to_string(&full).with_context(|| format!("读取工作区文件失败: {}", full.display()))
}

pub fn write_workspace_file_safe(work_dir: &Path, rel: &str, content: &str) -> Result<()> {
    let full = resolve_safe_workspace_file(work_dir, rel)?;
    if let Some(p) = full.parent() {
        std::fs::create_dir_all(p)?;
    }
    let fname = full
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| anyhow!("无效文件名"))?;
    let tmp = full.with_file_name(format!("{}.readx.tmp", fname));
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, &full)?;
    Ok(())
}

/// 解析 `git diff --numstat` 输出（正确处理二进制 `-` 行）
pub fn parse_git_numstat(output: &str, default_status: &str) -> Vec<GitFileDiffStat> {
    let mut stats = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() >= 3 {
            let is_binary = parts[0] == "-" || parts[1] == "-";
            let added = if is_binary {
                0
            } else {
                parts[0].parse().unwrap_or(0)
            };
            let deleted = if is_binary {
                0
            } else {
                parts[1].parse().unwrap_or(0)
            };
            stats.push(GitFileDiffStat {
                path: parts[2].to_string(),
                added,
                deleted,
                status: default_status.to_string(),
                is_binary,
            });
        }
    }
    stats
}

fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

/// 诚实检测工作区 Git 仓库状态及 staged / unstaged / untracked 变更
pub fn inspect_git_diff_stats(work_dir: &Path) -> GitInspectResult {
    let check = hide_console(&mut Command::new("git"))
        .current_dir(work_dir)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output();
    match check {
        Ok(o) if o.status.success() => {}
        Ok(o) => {
            return GitInspectResult {
                is_repo: false,
                files: Vec::new(),
                error: String::from_utf8_lossy(&o.stderr).trim().to_string(),
            };
        }
        Err(e) => {
            return GitInspectResult {
                is_repo: false,
                files: Vec::new(),
                error: format!("无法调用 git: {}", e),
            };
        }
    }

    let mut files: Vec<GitFileDiffStat> = Vec::new();
    let mut seen = std::collections::HashMap::<String, usize>::new();

    for (args, status) in [
        (&["diff", "--numstat"][..], "M"),
        (&["diff", "--cached", "--numstat"][..], "S"),
    ] {
        if let Ok(o) = Command::new("git").current_dir(work_dir).args(args).output() {
            if o.status.success() {
                for st in parse_git_numstat(&String::from_utf8_lossy(&o.stdout), status) {
                    if let Some(&idx) = seen.get(&st.path) {
                        files[idx].added += st.added;
                        files[idx].deleted += st.deleted;
                        files[idx].is_binary |= st.is_binary;
                    } else {
                        seen.insert(st.path.clone(), files.len());
                        files.push(st);
                    }
                }
            }
        }
    }

    if let Ok(o) = Command::new("git")
        .current_dir(work_dir)
        .args(["status", "--porcelain"])
        .output()
    {
        if o.status.success() {
            for line in String::from_utf8_lossy(&o.stdout).lines() {
                if line.len() >= 4 && line.starts_with("?? ") {
                    let path = line[3..].trim().to_string();
                    if !seen.contains_key(&path) {
                        seen.insert(path.clone(), files.len());
                        files.push(GitFileDiffStat {
                            path,
                            added: 0,
                            deleted: 0,
                            status: "??".into(),
                            is_binary: false,
                        });
                    }
                }
            }
        }
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    GitInspectResult {
        is_repo: true,
        files,
        error: String::new(),
    }
}

pub fn read_git_file_diff(work_dir: &Path, rel_path: &str) -> String {
    if resolve_safe_workspace_file(work_dir, rel_path).is_err() {
        return "[拒绝访问越界路径]".into();
    }
    let unstaged = Command::new("git")
        .current_dir(work_dir)
        .args(["diff", "--", rel_path])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    if !unstaged.trim().is_empty() {
        return unstaged;
    }
    let staged = Command::new("git")
        .current_dir(work_dir)
        .args(["diff", "--cached", "--", rel_path])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    if !staged.trim().is_empty() {
        return staged;
    }
    read_workspace_file_safe(work_dir, rel_path)
        .map(|s| format!("(未跟踪新文件预览)\n{}", s.chars().take(4000).collect::<String>()))
        .unwrap_or_else(|_| "(无可显示的文本 Diff)".into())
}

/// 列出工作区文件（用于 WorkbenchPanel -> Files）
pub fn list_workspace_files(work_dir: &Path, max_files: usize) -> Vec<String> {
    let mut out = Vec::new();
    for entry in WalkDir::new(work_dir)
        .max_depth(4)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "target" | "node_modules" | ".cache" | "dist"
            )
        })
        .flatten()
    {
        if entry.file_type().is_file() {
            if let Ok(rel) = entry.path().strip_prefix(work_dir) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
                if out.len() >= max_files {
                    break;
                }
            }
        }
    }
    out.sort();
    out
}

pub fn is_secret_env_key(key: &str) -> bool {
    let up = key.to_ascii_uppercase();
    if matches!(
        up.as_str(),
        "API_KEY"
            | "APIKEY"
            | "SECRET"
            | "TOKEN"
            | "PASSWORD"
            | "PASSWD"
            | "CREDENTIAL"
            | "CREDENTIALS"
    ) {
        return true;
    }
    if up.ends_with("_API_KEY")
        || up.ends_with("_APIKEY")
        || up.ends_with("_ACCESS_KEY")
        || up.ends_with("_PRIVATE_KEY")
        || up.ends_with("_AUTH_KEY")
        || up.ends_with("_SIGNING_KEY")
        || up.ends_with("_ENCRYPTION_KEY")
        || up.ends_with("_CLIENT_SECRET")
        || up.ends_with("_PWD")
    {
        return true;
    }
    // 按 `_` / `-` 分段做整段匹配，避免误杀 SECRETARY / TOKENIZER_MODEL / MAX_TOKENS / PWD
    up.split(|c: char| c == '_' || c == '-').any(|seg| {
        matches!(
            seg,
            "SECRET"
                | "SECRETS"
                | "TOKEN"
                | "PASSWORD"
                | "PASSWD"
                | "CREDENTIAL"
                | "CREDENTIALS"
                | "APIKEY"
                | "PASSKEY"
        )
    })
}

fn read_capped(reader: &mut impl Read, cap: usize) -> String {
    let mut buf = Vec::new();
    let _ = reader.take(cap as u64 + 1).read_to_end(&mut buf);
    let truncated = buf.len() > cap;
    if truncated {
        buf.truncate(cap);
    }
    let mut text = String::from_utf8_lossy(&buf).to_string();
    if truncated {
        text.push_str("\n...[输出已截断，超过 64 KB 上限]");
    }
    text
}

/// 在工作区目录执行真实命令（默认 60s 超时、过滤密钥环境变量、Windows 强制 UTF-8）
pub fn run_workspace_terminal(work_dir: &Path, command_line: &str) -> Result<TerminalRunResult> {
    run_workspace_terminal_with_timeout(
        work_dir,
        command_line,
        Duration::from_secs(DEFAULT_TERM_TIMEOUT_SECS),
    )
}

pub fn run_workspace_terminal_with_timeout(
    work_dir: &Path,
    command_line: &str,
    timeout: Duration,
) -> Result<TerminalRunResult> {
    run_workspace_terminal_with_env(work_dir, command_line, timeout, &[])
}

pub fn run_workspace_terminal_with_env(
    work_dir: &Path,
    command_line: &str,
    timeout: Duration,
    extra_env: &[(String, String)],
) -> Result<TerminalRunResult> {
    let started = Instant::now();

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("powershell");
        hide_console(&mut c);
        let utf8_wrapped = format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; {}",
            command_line
        );
        c.args(["-NoProfile", "-Command", &utf8_wrapped]);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        use std::os::unix::process::CommandExt;
        let mut c = Command::new("sh");
        c.args(["-lc", command_line]);
        c.process_group(0);
        c
    };

    cmd.current_dir(work_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // 剥离敏感密钥环境变量，避免命令意外泄露宿主机 API Key
    for (k, _) in std::env::vars() {
        if is_secret_env_key(&k) {
            cmd.env_remove(&k);
        }
    }
    // 注入 ReadX Lab 密钥保险箱中显式授权的 env 型密钥
    for (k, v) in extra_env {
        if !k.trim().is_empty() {
            cmd.env(k.trim(), v);
        }
    }

    let mut child = cmd.spawn().context("启动终端进程失败")?;
    let child_pid = child.id();
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let (out_tx, out_rx) = std::sync::mpsc::channel::<String>();
    let out_handle = std::thread::spawn(move || {
        let s = stdout_pipe
            .as_mut()
            .map(|r| read_capped(r, MAX_TERM_OUTPUT_BYTES))
            .unwrap_or_default();
        let _ = out_tx.send(s);
    });
    let (err_tx, err_rx) = std::sync::mpsc::channel::<String>();
    let err_handle = std::thread::spawn(move || {
        let s = stderr_pipe
            .as_mut()
            .map(|r| read_capped(r, MAX_TERM_OUTPUT_BYTES))
            .unwrap_or_default();
        let _ = err_tx.send(s);
    });

    let mut timed_out = false;
    let exit_code = loop {
        match child.try_wait()? {
            Some(status) => break status.code().unwrap_or(-1),
            None => {
                if started.elapsed() >= timeout {
                    timed_out = true;
                    // 终止整个进程树，防止孙进程继续占用 stdout/stderr 管道导致线程永久阻塞
                    #[cfg(target_os = "windows")]
                    {
                        let _ = hide_console(&mut Command::new("taskkill"))
                            .args(["/T", "/F", "/PID", &child_pid.to_string()])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = Command::new("kill")
                            .args(["-9", &format!("-{child_pid}")])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    break -1;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    };

    let (stdout, mut stderr) = if timed_out {
        let out = out_rx.recv_timeout(Duration::from_millis(500)).unwrap_or_default();
        let err = err_rx.recv_timeout(Duration::from_millis(500)).unwrap_or_default();
        (out, err)
    } else {
        let _ = out_handle.join();
        let _ = err_handle.join();
        (
            out_rx.try_recv().unwrap_or_default(),
            err_rx.try_recv().unwrap_or_default(),
        )
    };
    if timed_out {
        stderr.push_str(&format!(
            "\n[命令超时（{}s），进程树已被终止]",
            timeout.as_secs()
        ));
    }

    Ok(TerminalRunResult {
        command: command_line.to_string(),
        exit_code,
        stdout,
        stderr,
        elapsed_ms: started.elapsed().as_millis(),
        timed_out,
    })
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_isolation_keys_distinct_across_groups() {
        let a = isolated_session_key("grp-1", Some("critic"));
        let b = isolated_session_key("grp-2", Some("critic"));
        assert_ne!(a, b);
        assert_eq!(session_to_db_chat("grp-1", Some("critic")), ("bot", "grp-1::critic".into()));
        assert_eq!(session_to_db_chat("grp-1", None), ("group", "grp-1".into()));
    }

    #[test]
    fn parse_git_numstat_handles_binary() {
        let out = "12\t3\tsrc/main.rs\n-\t-\tassets/logo.png\n";
        let stats = parse_git_numstat(out, "M");
        assert_eq!(stats.len(), 2);
        assert_eq!(stats[0].added, 12);
        assert_eq!(stats[0].deleted, 3);
        assert!(!stats[0].is_binary);
        assert!(stats[1].is_binary);
        assert_eq!(stats[1].added, 0);
    }

    #[test]
    fn secret_env_filter_matches_expected_names() {
        assert!(is_secret_env_key("OPENAI_API_KEY"));
        assert!(is_secret_env_key("CUSTOM_TOKEN"));
        assert!(is_secret_env_key("AWS_SECRET_ACCESS_KEY"));
        assert!(is_secret_env_key("GOOGLE_APPLICATION_CREDENTIALS"));
        assert!(is_secret_env_key("DB_PASSWORD"));
        assert!(is_secret_env_key("REDIS_PWD"));
        assert!(!is_secret_env_key("PATH"));
        assert!(!is_secret_env_key("PWD"));
        assert!(!is_secret_env_key("SECRETARY"));
        assert!(!is_secret_env_key("TOKENIZER_MODEL"));
        assert!(!is_secret_env_key("MAX_TOKENS"));
    }

    #[test]
    fn terminal_timeout_kills_slow_command() {
        let cwd = std::env::temp_dir();
        #[cfg(target_os = "windows")]
        let cmd = "Start-Sleep -Seconds 5";
        #[cfg(not(target_os = "windows"))]
        let cmd = "sleep 5";
        let res = run_workspace_terminal_with_timeout(&cwd, cmd, Duration::from_millis(350)).unwrap();
        assert!(res.timed_out);
        assert_eq!(res.exit_code, -1);
    }

    #[test]
    fn workspace_file_blocks_traversal() {
        let cwd = std::env::temp_dir();
        assert!(resolve_safe_workspace_file(&cwd, "../escape.txt").is_err());
    }
}
