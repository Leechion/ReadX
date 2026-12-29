//! ReadX Lab（ResearchBot）深度纯 Rust 引擎：
//! - 多轮自主工具调用 Agent 循环（list_files / read_file / write_file / run_terminal / git_diff / search_library）
//! - 远端 SSH 算力节点 CRUD、实时 GPU/CPU/内存探测与远端命令执行
//! - 后台 Tokio 定时任务（researchbot_schedules）调度器
//! - 完整 CRUD：Groups / Sections / Messages / Parts / Works / Providers / Memories / Secrets / Files / Skills

use crate::routes::researchbot::{build_roster_snapshot, normalize_reactions, row_to_message};
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use readx_core::models::AiProviderConfig;
use readx_core::resolve_safe_in_dir;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path as StdPath, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub(crate) fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

#[derive(Clone)]
pub struct SshNodeConfig {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub host: String,
    pub port: i64,
    pub ssh_user: String,
    pub proxy_jump: String,
    pub auth_kind: String,
    pub auth_ref: String,
    pub ssh_password: Option<String>,
    pub env_init_cmd: String,
    pub experiment_roots: Vec<String>,
}

impl std::fmt::Debug for SshNodeConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SshNodeConfig")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("ssh_user", &self.ssh_user)
            .field("proxy_jump", &self.proxy_jump)
            .field("auth_kind", &self.auth_kind)
            .field(
                "auth_ref",
                &if self.auth_ref.trim().is_empty() {
                    ""
                } else {
                    "[REDACTED]"
                },
            )
            .field(
                "ssh_password",
                &self.ssh_password.as_ref().map(|_| "[REDACTED]"),
            )
            .field("env_init_cmd", &self.env_init_cmd)
            .field("experiment_roots", &self.experiment_roots)
            .finish()
    }
}

fn decrypt_node_password(data_root: &StdPath, node_id: &str, auth_kind: &str, auth_ref: &str) -> Option<String> {
    if auth_kind != "secret_password" || auth_ref.trim().is_empty() {
        return None;
    }
    let key = load_or_create_secret_key(data_root).ok()?;
    let aad = format!("ssh-node:{node_id}");
    open_secret(&key, &aad, auth_ref.trim())
        .ok()
        .filter(|s| !s.is_empty())
}

/// 临时 `SSH_ASKPASS` 辅助脚本守护器：密码仅通过子进程环境变量传入、绝不落盘或暴露到命令行参数，Drop 时立即清理脚本。
pub struct SshAskpassGuard {
    script_path: Option<PathBuf>,
}

impl Drop for SshAskpassGuard {
    fn drop(&mut self) {
        if let Some(ref p) = self.script_path {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// 为 `ssh` / `scp` 配置认证参数：
/// - 存在密码时通过 OpenSSH 原生 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force` 无交互完成密码认证；
/// - 否则使用 `BatchMode=yes` + 可选私钥路径。
pub fn prepare_ssh_auth(
    cmd: &mut Command,
    password: Option<&str>,
    key_path: Option<&str>,
) -> SshAskpassGuard {
    if let Some(pw) = password.filter(|s| !s.is_empty()) {
        let dir = std::env::temp_dir().join("readx-ssh-askpass");
        let _ = std::fs::create_dir_all(&dir);
        let uid = Uuid::new_v4().simple();
        #[cfg(target_os = "windows")]
        let (path, content) = (
            dir.join(format!("ask-{uid}.cmd")),
            "@echo off\r\npowershell -NoProfile -NonInteractive -Command \"[Console]::Out.Write($env:READX_SSH_PW)\"\r\n",
        );
        #[cfg(not(target_os = "windows"))]
        let (path, content) = (
            dir.join(format!("ask-{uid}.sh")),
            "#!/bin/sh\nprintf '%s\\n' \"$READX_SSH_PW\"\n",
        );
        if std::fs::write(&path, content).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700));
            }
            cmd.args([
                "-o",
                "PreferredAuthentications=password,keyboard-interactive",
                "-o",
                "PubkeyAuthentication=no",
                "-o",
                "NumberOfPasswordPrompts=1",
            ]);
            cmd.env("SSH_ASKPASS", &path);
            cmd.env("SSH_ASKPASS_REQUIRE", "force");
            cmd.env("DISPLAY", "readx:0");
            cmd.env("READX_SSH_PW", pw);
            return SshAskpassGuard {
                script_path: Some(path),
            };
        }
    }

    cmd.args(["-o", "BatchMode=yes"]);
    if let Some(kp) = key_path {
        if StdPath::new(kp).is_file() {
            cmd.args(["-i", kp]);
        }
    }
    SshAskpassGuard { script_path: None }
}

pub fn parse_experiment_roots_value(raw: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    match raw {
        Some(Value::Array(arr)) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    let t = s.trim();
                    if !t.is_empty() && !out.iter().any(|x| x == t) {
                        out.push(t.to_string());
                    }
                }
            }
        }
        Some(Value::String(s)) => {
            for part in s.split(|c| c == ',' || c == '\n' || c == ';' || c == '，') {
                let t = part.trim();
                if !t.is_empty() && !out.iter().any(|x| x == t) {
                    out.push(t.to_string());
                }
            }
        }
        _ => {}
    }
    out
}

fn parse_experiment_roots_json(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw)
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            return PathBuf::from(home).join(rest).display().to_string();
        }
    }
    trimmed.to_string()
}

pub fn default_local_ssh_key() -> Option<String> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    for name in ["id_ed25519", "id_rsa"] {
        let p = PathBuf::from(&home).join(".ssh").join(name);
        if p.is_file() {
            return Some(p.display().to_string());
        }
    }
    None
}

pub fn list_all_ssh_nodes(state: &AppState) -> Vec<SshNodeConfig> {
    let raw_rows: Vec<(
        String,
        String,
        String,
        String,
        i64,
        String,
        String,
        String,
        String,
        String,
        String,
    )> = {
        let Ok(conn) = state.db_lock() else {
            return Vec::new();
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref, env_init_cmd, COALESCE(experiment_roots_json, '[]')
             FROM researchbot_compute_nodes
             WHERE kind = 'remote_ssh' AND trim(host) != ''
             ORDER BY created_at ASC",
        ) else {
            return Vec::new();
        };
        stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
            ))
        })
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
    };

    raw_rows
        .into_iter()
        .map(
            |(
                id,
                name,
                kind,
                host,
                port,
                ssh_user,
                proxy_jump,
                auth_kind,
                auth_ref,
                env_init_cmd,
                roots_raw,
            )| {
                let ssh_password =
                    decrypt_node_password(&state.cfg.data_root, &id, &auth_kind, &auth_ref);
                SshNodeConfig {
                    id,
                    name,
                    kind,
                    host,
                    port,
                    ssh_user,
                    proxy_jump,
                    auth_kind,
                    auth_ref,
                    ssh_password,
                    env_init_cmd,
                    experiment_roots: parse_experiment_roots_json(&roots_raw),
                }
            },
        )
        .collect()
}

/// 完全基于用户已配置节点（researchbot_compute_nodes）动态解析 SSH 服务器，支持节点 ID、别名、Host/IP、IP 尾号或显式 user@host。
pub fn resolve_ssh_node(state: &AppState, selector: &str) -> Option<SshNodeConfig> {
    let sel = selector.trim();
    if sel.is_empty() || sel.eq_ignore_ascii_case("local") {
        return None;
    }
    if let Some(exact) = load_compute_node(state, sel) {
        if exact.kind == "remote_ssh" && !exact.host.trim().is_empty() {
            return Some(exact);
        }
    }
    let all = list_all_ssh_nodes(state);
    let low = sel
        .to_lowercase()
        .replace("服务器", "")
        .replace("server", "")
        .trim()
        .to_string();

    if let Some(found) = all.iter().find(|n| {
        n.id.eq_ignore_ascii_case(sel)
            || n.name.eq_ignore_ascii_case(sel)
            || n.name.eq_ignore_ascii_case(&low)
            || n.host.eq_ignore_ascii_case(sel)
            || n.host.eq_ignore_ascii_case(&low)
            || (!low.is_empty()
                && low.chars().all(|c| c.is_ascii_digit())
                && n.host.ends_with(&format!(".{low}")))
    }) {
        return Some(found.clone());
    }
    if let Some(found) = all.iter().find(|n| {
        (!low.is_empty() && n.name.to_lowercase().contains(&low))
            || (!low.is_empty() && n.host.to_lowercase().contains(&low))
    }) {
        return Some(found.clone());
    }

    // 允许显式传 user@host 或 IP/域名临时直连（不写死任何私有 IP 或用户名）
    let (fallback_user, fallback_host, fallback_name) = if let Some((u, h)) = sel.split_once('@') {
        let host_clean = h.trim();
        if host_clean.is_empty() {
            return None;
        }
        (u.trim().to_string(), host_clean.to_string(), sel.to_string())
    } else if sel.contains('.') && !sel.contains(' ') {
        (String::new(), sel.to_string(), sel.to_string())
    } else {
        return None;
    };

    Some(SshNodeConfig {
        id: format!("adhoc-{fallback_host}"),
        name: fallback_name,
        kind: "remote_ssh".into(),
        host: fallback_host,
        port: 22,
        ssh_user: fallback_user,
        proxy_jump: String::new(),
        auth_kind: "key_path".into(),
        auth_ref: default_local_ssh_key().unwrap_or_default(),
        ssh_password: None,
        env_init_cmd: String::new(),
        experiment_roots: Vec::new(),
    })
}

pub(crate) fn load_compute_node(state: &AppState, id: &str) -> Option<SshNodeConfig> {
    let (nid, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref, env_init_cmd, roots_raw): (
        String,
        String,
        String,
        String,
        i64,
        String,
        String,
        String,
        String,
        String,
        String,
    ) = {
        let conn = state.db_lock().ok()?;
        conn.query_row(
            "SELECT id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref, env_init_cmd, COALESCE(experiment_roots_json, '[]')
             FROM researchbot_compute_nodes WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                ))
            },
        )
        .optional()
        .ok()
        .flatten()?
    };

    let ssh_password = decrypt_node_password(&state.cfg.data_root, &nid, &auth_kind, &auth_ref);
    Some(SshNodeConfig {
        id: nid,
        name,
        kind,
        host,
        port,
        ssh_user,
        proxy_jump,
        auth_kind,
        auth_ref,
        ssh_password,
        env_init_cmd,
        experiment_roots: parse_experiment_roots_json(&roots_raw),
    })
}

pub fn shell_quote_single(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

/// 拦截可能破坏远端服务器的灾难性指令（如递归删除根/家/数据盘目录、磁盘格式化、关机重启、fork 炸弹）。
pub fn check_remote_command_safety(cmd: &str) -> Result<(), String> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Err("远端命令不能为空".into());
    }
    let compact: String = trimmed.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    if compact.contains(":(){") {
        return Err("安全护栏拦截：禁止执行疑似 fork 炸弹指令".into());
    }
    let forbidden_substrings = [
        "mkfs.",
        "mkfs ",
        "dd if=/dev/",
        "> /dev/sd",
        "> /dev/nvme",
        "chmod -r 777 /",
        "chown -r ",
    ];
    for pat in forbidden_substrings {
        if compact.contains(pat) {
            return Err(format!("安全护栏拦截：禁止在远端服务器执行高危系统命令 (`{pat}`)"));
        }
    }
    for seg in compact.split(|c| c == ';' || c == '&' || c == '|' || c == '\n') {
        let s = seg.trim().trim_start_matches("sudo ").trim();
        if matches!(s, "shutdown" | "reboot" | "poweroff" | "halt" | "init 0" | "init 6")
            || s.starts_with("shutdown ")
            || s.starts_with("reboot ")
            || s.starts_with("poweroff ")
        {
            return Err("安全护栏拦截：禁止在远端服务器执行关机或重启命令".into());
        }
        if s.starts_with("rm ") {
            let tokens: Vec<&str> = s.split_whitespace().collect();
            let has_rf = tokens.iter().skip(1).any(|t| {
                t.starts_with('-') && (t.contains('r') || *t == "--recursive")
            });
            if has_rf {
                for tok in tokens.iter().skip(1) {
                    if tok.starts_with('-') {
                        continue;
                    }
                    let clean = tok.trim_matches(|c| c == '\'' || c == '"').trim_end_matches('/');
                    let is_user_home_root = clean.starts_with("/home/") && clean.matches('/').count() == 2;
                    let is_top_data_root = (clean.starts_with("/data/") || clean.starts_with("/data2/"))
                        && clean.matches('/').count() == 2;
                    if is_user_home_root
                        || is_top_data_root
                        || matches!(
                            clean,
                            "" | "*" | "/*" | "~" | "$home" | "${home}" | "/home" | "/data" | "/data2" | "/root" | "/usr" | "/etc" | "/var" | "/mnt" | "/opt"
                        )
                    {
                        return Err(format!("安全护栏拦截：禁止递归删除远端根级或主工作区目录 (`{tok}`)"));
                    }
                }
            }
        }
    }
    Ok(())
}

pub fn run_ssh_command(node: &SshNodeConfig, remote_cmd: &str) -> Result<(i32, String, String, u128), String> {
    run_ssh_command_with_timeout(node, remote_cmd, Duration::from_secs(45))
}

pub fn run_ssh_command_with_timeout(
    node: &SshNodeConfig,
    remote_cmd: &str,
    timeout: Duration,
) -> Result<(i32, String, String, u128), String> {
    if node.kind == "local" || node.host.trim().is_empty() {
        return Err("本地节点无需 SSH 执行".into());
    }
    let started = Instant::now();
    let mut cmd = Command::new("ssh");
    hide_console(&mut cmd);
    // RemoteCommand=none 与 RequestTTY=no 防止 ~/.ssh/config 中针对 VSCode 配置的 RemoteCommand bash 导致远程命令被拒
    cmd.args([
        "-o", "ConnectTimeout=10",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "RemoteCommand=none",
        "-o", "RequestTTY=no",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=2",
        "-n",
        "-p", &node.port.max(1).to_string(),
    ]);
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    if !node.proxy_jump.trim().is_empty() {
        cmd.args(["-J", node.proxy_jump.trim()]);
    }
    let expanded_key = if node.auth_kind == "key_path" && !node.auth_ref.trim().is_empty() {
        Some(expand_tilde_path(&node.auth_ref))
    } else if node.auth_kind != "secret_password" {
        default_local_ssh_key()
    } else {
        None
    };
    let _askpass_guard = prepare_ssh_auth(
        &mut cmd,
        node.ssh_password.as_deref(),
        expanded_key.as_deref(),
    );
    let target = if node.ssh_user.trim().is_empty() {
        node.host.trim().to_string()
    } else {
        format!("{}@{}", node.ssh_user.trim(), node.host.trim())
    };
    let wrapped = if node.env_init_cmd.trim().is_empty() {
        remote_cmd.to_string()
    } else {
        format!("{} && {}", node.env_init_cmd.trim(), remote_cmd)
    };
    cmd.arg(&target).arg(&wrapped);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 ssh 失败（请确认已安装 OpenSSH 客户端）: {e}"))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut p) = stdout_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut p) = stderr_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });

    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!(
                        "SSH 远端命令执行超时（>{}s，已自动终止进程）：{}",
                        timeout.as_secs(),
                        node.host
                    ));
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(format!("等待 SSH 子进程失败: {e}"));
            }
        }
    };

    let stdout_bytes = out_handle.join().unwrap_or_default();
    let stderr_bytes = err_handle.join().unwrap_or_default();
    Ok((
        status.code().unwrap_or(-1),
        String::from_utf8_lossy(&stdout_bytes).to_string(),
        String::from_utf8_lossy(&stderr_bytes).to_string(),
        started.elapsed().as_millis(),
    ))
}

pub fn save_compute_node_internal(state: &AppState, body: &Value) -> Result<Value, String> {
    let id = body
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("node-{}", Uuid::new_v4().simple()));
    let kind = if body.get("kind").and_then(|v| v.as_str()) == Some("local") { "local" } else { "remote_ssh" };
    let host = body.get("host").and_then(|v| v.as_str()).unwrap_or("").trim();
    if kind == "remote_ssh" && host.is_empty() {
        return Err("远端服务器 host 不能为空".into());
    }
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if host.is_empty() { "SSH 算力节点" } else { host });
    let port = body.get("port").and_then(|v| v.as_i64()).unwrap_or(22).clamp(1, 65535);
    let ssh_user = body.get("sshUser").or_else(|| body.get("ssh_user")).and_then(|v| v.as_str()).unwrap_or("").trim();
    let proxy_jump = body.get("proxyJump").or_else(|| body.get("proxy_jump")).and_then(|v| v.as_str()).unwrap_or("").trim();
    let auth_kind = body.get("authKind").or_else(|| body.get("auth_kind")).and_then(|v| v.as_str()).unwrap_or("key_path").trim();
    let raw_auth_ref = body.get("authRef").or_else(|| body.get("auth_ref")).and_then(|v| v.as_str()).unwrap_or("").trim();
    let raw_secret = body
        .get("secretValue")
        .or_else(|| body.get("password"))
        .or_else(|| body.get("sshPassword"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let env_init = body.get("envInitCmd").or_else(|| body.get("env_init_cmd")).and_then(|v| v.as_str()).unwrap_or("").trim();
    let existing = load_compute_node(state, &id);
    let has_roots_field = body.get("experimentRoots").is_some() || body.get("experiment_roots").is_some();
    let mut experiment_roots = parse_experiment_roots_value(
        body.get("experimentRoots").or_else(|| body.get("experiment_roots")),
    );
    if !has_roots_field {
        if let Some(ref ex) = existing {
            experiment_roots = ex.experiment_roots.clone();
        }
    }

    let stored_auth_ref = if auth_kind == "secret_password" {
        if !raw_secret.is_empty() {
            let key = load_or_create_secret_key(&state.cfg.data_root)?;
            seal_secret(&key, &format!("ssh-node:{id}"), raw_secret)?
        } else if let Some(ref ex) = existing {
            if ex.auth_kind == "secret_password" && !ex.auth_ref.trim().is_empty() {
                ex.auth_ref.clone()
            } else {
                return Err("密码认证模式下请填写 SSH 登录密码".into());
            }
        } else {
            return Err("密码认证模式下请填写 SSH 登录密码".into());
        }
    } else {
        raw_auth_ref.to_string()
    };

    let roots_json = serde_json::to_string(&experiment_roots).unwrap_or_else(|_| "[]".into());
    let now = now_iso();

    let conn = state.db_lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO researchbot_compute_nodes(id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref, env_init_cmd, experiment_roots_json, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, host=excluded.host, port=excluded.port,
           ssh_user=excluded.ssh_user, proxy_jump=excluded.proxy_jump, auth_kind=excluded.auth_kind,
           auth_ref=excluded.auth_ref, env_init_cmd=excluded.env_init_cmd,
           experiment_roots_json=excluded.experiment_roots_json, updated_at=excluded.updated_at",
        params![id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, stored_auth_ref, env_init, roots_json, now],
    )
    .map_err(|e| format!("保存服务器节点失败: {e}"))?;

    let is_secret = auth_kind == "secret_password";
    Ok(json!({
        "id": id, "name": name, "kind": kind, "host": host, "port": port,
        "sshUser": ssh_user, "proxyJump": proxy_jump, "authKind": auth_kind,
        "authRef": if is_secret { "" } else { stored_auth_ref.as_str() },
        "hasSecret": is_secret && !stored_auth_ref.is_empty(),
        "envInitCmd": env_init, "experimentRoots": experiment_roots,
        "updatedAt": now,
    }))
}

pub async fn compute_nodes_save(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    match save_compute_node_internal(&state, &body) {
        Ok(node) => Json(json!({ "ok": true, "node": node })).into_response(),
        Err(msg) => api_err(StatusCode::BAD_REQUEST, msg).into_response(),
    }
}

/// 解析 OpenSSH 配置文件文本，返回所有具体主机条目（跳过 * / ? 通配符与注释）。
pub fn parse_ssh_config_text(text: &str) -> Vec<Value> {
    #[derive(Default)]
    struct Entry {
        aliases: Vec<String>,
        hostname: String,
        user: String,
        port: i64,
        identity_file: String,
        proxy_jump: String,
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut cur: Option<Entry> = None;

    for raw_line in text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let key = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let val = parts.next().unwrap_or("").trim().trim_start_matches('=').trim();
        if key.is_empty() || val.is_empty() {
            continue;
        }
        match key.as_str() {
            "host" => {
                if let Some(e) = cur.take() {
                    entries.push(e);
                }
                let aliases: Vec<String> = val
                    .split_whitespace()
                    .filter(|a| !a.contains('*') && !a.contains('?') && !a.starts_with('!'))
                    .map(str::to_string)
                    .collect();
                if !aliases.is_empty() {
                    cur = Some(Entry { aliases, port: 22, ..Default::default() });
                }
            }
            "hostname" => {
                if let Some(ref mut e) = cur {
                    if e.hostname.is_empty() {
                        e.hostname = val.to_string();
                    }
                }
            }
            "user" => {
                if let Some(ref mut e) = cur {
                    if e.user.is_empty() {
                        e.user = val.to_string();
                    }
                }
            }
            "port" => {
                if let Some(ref mut e) = cur {
                    if let Ok(p) = val.parse::<i64>() {
                        e.port = p.clamp(1, 65535);
                    }
                }
            }
            "identityfile" => {
                if let Some(ref mut e) = cur {
                    if e.identity_file.is_empty() {
                        e.identity_file = val.trim_matches('"').to_string();
                    }
                }
            }
            "proxyjump" => {
                if let Some(ref mut e) = cur {
                    if e.proxy_jump.is_empty() {
                        e.proxy_jump = val.to_string();
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(e) = cur {
        entries.push(e);
    }

    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for e in entries {
        for alias in e.aliases {
            let host = if e.hostname.is_empty() { alias.clone() } else { e.hostname.clone() };
            let key = format!("{}@{}:{}", e.user, host, e.port);
            if !seen.insert(key) {
                continue;
            }
            out.push(json!({
                "alias": alias,
                "name": alias,
                "host": host,
                "port": if e.port > 0 { e.port } else { 22 },
                "sshUser": e.user,
                "authKind": if e.identity_file.is_empty() { "key_path" } else { "key_path" },
                "authRef": e.identity_file,
                "proxyJump": e.proxy_jump,
            }));
        }
    }
    out
}

pub fn discover_local_ssh_config_entries(state: &AppState) -> (String, Vec<Value>) {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    let cfg_path = PathBuf::from(&home).join(".ssh").join("config");
    let cfg_display = cfg_path.display().to_string();
    let Ok(text) = std::fs::read_to_string(&cfg_path) else {
        return (cfg_display, Vec::new());
    };
    let existing = list_all_ssh_nodes(state);
    let mut items = parse_ssh_config_text(&text);
    for item in &mut items {
        let host = item["host"].as_str().unwrap_or("");
        let user = item["sshUser"].as_str().unwrap_or("");
        let port = item["port"].as_i64().unwrap_or(22);
        let already = existing.iter().any(|n| {
            n.host.eq_ignore_ascii_case(host)
                && n.port == port
                && (user.is_empty() || n.ssh_user.is_empty() || n.ssh_user.eq_ignore_ascii_case(user))
        });
        item["alreadyAdded"] = json!(already);
    }
    (cfg_display, items)
}

pub async fn compute_nodes_ssh_config(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (config_path, entries) = discover_local_ssh_config_entries(&state);
    Json(json!({
        "ok": true,
        "configPath": config_path,
        "entries": entries,
    }))
}

pub async fn compute_nodes_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if id == "local" {
        return api_err(StatusCode::BAD_REQUEST, "不能删除本机默认节点").into_response();
    }
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("DELETE FROM researchbot_compute_nodes WHERE id = ?1", params![id]);
    }
    Json(json!({ "ok": true, "deleted": id })).into_response()
}

pub fn probe_remote_ssh_hardware_sync(n: &SshNodeConfig) -> Value {
    let probe_script = "echo HOST=$(hostname); echo OS=$(uname -srm); echo CPU=$(nproc 2>/dev/null || echo 1); free -m 2>/dev/null | awk '/Mem:/{print \"MEM=\" $2 \"/\" $7}'; nvidia-smi --query-gpu=index,name,memory.total,memory.free,utilization.gpu --format=csv,noheader,nounits 2>/dev/null | sed 's/^/GPU=/'; df -hP / /home /data /data2 2>/dev/null | awk 'NR>1 && !seen[$6]++ {print \"DISK=\" $6 \"|\" $2 \"|\" $3 \"|\" $4 \"|\" $5}'";
    match run_ssh_command(n, probe_script) {
        Ok((code, stdout, _, elapsed_ms)) if code == 0 => {
            let mut gpus = Vec::new();
            let mut disks = Vec::new();
            let mut cpus = 1u64;
            let mut hostname = String::new();
            let mut os_name = String::new();
            let mut mem_mb = 0u64;
            let mut mem_avail_mb = 0u64;
            for line in stdout.lines() {
                if let Some(rest) = line.strip_prefix("GPU=") {
                    let p: Vec<&str> = rest.split(',').map(str::trim).collect();
                    if p.len() >= 5 {
                        let total = p[2].parse::<i64>().unwrap_or(0);
                        let free = p[3].parse::<i64>().unwrap_or(0);
                        gpus.push(json!({
                            "index": p[0].parse::<i64>().unwrap_or(0),
                            "name": p[1],
                            "memoryTotalMb": total,
                            "memoryFreeMb": free,
                            "memoryUsedMb": (total - free).max(0),
                            "utilizationPct": p[4].parse::<i64>().unwrap_or(0),
                        }));
                    }
                } else if let Some(rest) = line.strip_prefix("DISK=") {
                    let p: Vec<&str> = rest.split('|').map(str::trim).collect();
                    if p.len() >= 5 {
                        disks.push(json!({
                            "mount": p[0], "size": p[1], "used": p[2], "avail": p[3], "usePct": p[4],
                        }));
                    }
                } else if let Some(rest) = line.strip_prefix("HOST=") {
                    hostname = rest.trim().to_string();
                } else if let Some(rest) = line.strip_prefix("CPU=") {
                    cpus = rest.trim().parse().unwrap_or(1);
                } else if let Some(rest) = line.strip_prefix("OS=") {
                    os_name = rest.trim().to_string();
                } else if let Some(rest) = line.strip_prefix("MEM=") {
                    let mut sp = rest.split('/');
                    mem_mb = sp.next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    mem_avail_mb = sp.next().and_then(|s| s.parse().ok()).unwrap_or(0);
                }
            }
            let ram_gb = (mem_mb as f64 / 1024.0).round() as u64;
            let gpu_summary = if let Some(first_gpu) = gpus.first() {
                let gname = first_gpu["name"]
                    .as_str()
                    .unwrap_or("GPU")
                    .trim_start_matches("NVIDIA ")
                    .trim_start_matches("GeForce ");
                let vram_gb = (first_gpu["memoryTotalMb"].as_i64().unwrap_or(0) as f64 / 1024.0).round() as i64;
                format!("{}× {} ({}GB)", gpus.len(), gname, vram_gb)
            } else {
                "无独立 GPU".to_string()
            };
            let summary = if ram_gb > 0 {
                format!("{gpu_summary} · {cpus} 核 · {ram_gb} GB RAM")
            } else {
                format!("{gpu_summary} · {cpus} 核")
            };
            json!({
                "ok": true,
                "hostname": hostname,
                "tier": if !gpus.is_empty() { "ssh-remote-cuda" } else { "ssh-remote-cpu" },
                "accelerator": if !gpus.is_empty() { "cuda" } else { "cpu" },
                "torchCuda": !gpus.is_empty(),
                "os": os_name,
                "cpuCores": cpus,
                "ramMb": mem_mb,
                "ramTotalMb": mem_mb,
                "ramGb": ram_gb,
                "ramAvailMb": mem_avail_mb,
                "ramAvailableMb": mem_avail_mb,
                "gpus": gpus,
                "gpuCount": gpus.len(),
                "disks": disks,
                "summary": summary,
                "latencyMs": elapsed_ms,
            })
        }
        Ok((code, _, stderr, elapsed_ms)) => json!({ "ok": false, "exitCode": code, "error": stderr.trim(), "latencyMs": elapsed_ms }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

pub async fn compute_node_probe(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let node_opt = load_compute_node(&state, &id).or_else(|| resolve_ssh_node(&state, &id));
    let Some(node) = node_opt else {
        return api_err(StatusCode::NOT_FOUND, "算力节点不存在").into_response();
    };
    let real_id = node.id.clone();
    let host = node.host.clone();
    let name = node.name.clone();
    let hw = if node.kind == "local" {
        tokio::task::spawn_blocking(probe_local_hardware).await.unwrap_or_else(|_| json!({ "ok": false }))
    } else {
        let n = node.clone();
        tokio::task::spawn_blocking(move || probe_remote_ssh_hardware_sync(&n))
            .await
            .unwrap_or_else(|_| json!({ "ok": false }))
    };

    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE researchbot_compute_nodes SET last_hardware_json = ?1, last_probed_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![serde_json::to_string(&hw).unwrap_or_else(|_| "{}".into()), now, real_id],
        );
    }
    let node_json = json!({
        "id": real_id,
        "name": name,
        "kind": node.kind,
        "host": host,
        "port": node.port,
        "sshUser": node.ssh_user,
        "proxyJump": node.proxy_jump,
        "authKind": node.auth_kind,
        "authRef": if node.auth_kind == "secret_password" { "" } else { node.auth_ref.as_str() },
        "hasSecret": node.auth_kind == "secret_password" && node.ssh_password.is_some(),
        "envInitCmd": node.env_init_cmd,
        "experimentRoots": node.experiment_roots,
        "lastHardware": hw,
        "lastProbedAt": now,
        "updatedAt": now,
    });
    Json(json!({
        "ok": hw["ok"],
        "id": real_id,
        "name": name,
        "host": host,
        "probedAt": now,
        "hardware": hw,
        "node": node_json,
    }))
    .into_response()
}

pub async fn compute_nodes_probe_all(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let nodes = list_all_ssh_nodes(&state);
    let mut handles = Vec::new();
    for node in nodes {
        handles.push(tokio::task::spawn_blocking(move || {
            let hw = probe_remote_ssh_hardware_sync(&node);
            (node, hw)
        }));
    }
    let now = now_iso();
    let mut results = Vec::new();
    for h in handles {
        if let Ok((node, hw)) = h.await {
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "UPDATE researchbot_compute_nodes SET last_hardware_json = ?1, last_probed_at = ?2, updated_at = ?2 WHERE id = ?3",
                    params![serde_json::to_string(&hw).unwrap_or_else(|_| "{}".into()), now, node.id],
                );
            }
            results.push(json!({
                "id": node.id,
                "name": node.name,
                "host": node.host,
                "port": node.port,
                "sshUser": node.ssh_user,
                "proxyJump": node.proxy_jump,
                "authKind": node.auth_kind,
                "authRef": if node.auth_kind == "secret_password" { "" } else { node.auth_ref.as_str() },
                "hasSecret": node.auth_kind == "secret_password" && node.ssh_password.is_some(),
                "experimentRoots": node.experiment_roots,
                "probedAt": now,
                "ok": hw["ok"],
                "hardware": hw,
            }));
        }
    }
    Json(json!({ "ok": true, "probedAt": now, "servers": results })).into_response()
}

pub async fn compute_node_exec(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(node) = resolve_ssh_node(&state, &id) else {
        return api_err(StatusCode::NOT_FOUND, format!("未找到服务器节点: {id}")).into_response();
    };
    let command = body.get("command").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if let Err(reason) = check_remote_command_safety(&command) {
        return api_err(StatusCode::BAD_REQUEST, reason).into_response();
    }
    let cwd = body.get("cwd").and_then(|v| v.as_str()).map(str::trim).unwrap_or("").to_string();
    let timeout_secs = body.get("timeoutSecs").and_then(|v| v.as_u64()).unwrap_or(45).clamp(5, 180);
    let full_cmd = if cwd.is_empty() {
        command
    } else {
        format!("cd {} && {}", shell_quote_single(&cwd), command)
    };
    let n = node.clone();
    match tokio::task::spawn_blocking(move || {
        run_ssh_command_with_timeout(&n, &full_cmd, Duration::from_secs(timeout_secs))
    })
    .await
    {
        Ok(Ok((code, stdout, stderr, ms))) => Json(json!({
            "ok": code == 0,
            "nodeId": node.id,
            "name": node.name,
            "host": node.host,
            "exitCode": code,
            "stdout": readx_ai::truncate_context_chars(&stdout, 16_000),
            "stderr": readx_ai::truncate_context_chars(&stderr, 8_000),
            "elapsedMs": ms,
        }))
        .into_response(),
        Ok(Err(e)) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn compute_node_files(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let Some(node) = resolve_ssh_node(&state, &id) else {
        return api_err(StatusCode::NOT_FOUND, format!("未找到服务器节点: {id}")).into_response();
    };
    let default_dir = node
        .experiment_roots
        .first()
        .map(String::as_str)
        .unwrap_or("~");
    let path = q.get("path").map(|s| s.trim()).filter(|s| !s.is_empty()).unwrap_or(default_dir).to_string();
    let py = format!(
        "PYTHONIOENCODING=utf-8 python3 -c 'import os,sys,json,datetime; p=os.path.expanduser(sys.argv[1]); entries=[]; \
        [entries.append({{\"name\":n,\"kind\":\"dir\" if os.path.isdir(os.path.join(p,n)) else \"file\",\"size\":os.path.getsize(os.path.join(p,n)) if os.path.isfile(os.path.join(p,n)) else 0,\"mtime\":datetime.datetime.fromtimestamp(os.path.getmtime(os.path.join(p,n))).strftime(\"%Y-%m-%d %H:%M\")}}) for n in sorted(os.listdir(p))[:200]]; \
        print(json.dumps({{\"path\":p,\"entries\":entries}},ensure_ascii=False))' {}",
        shell_quote_single(&path)
    );
    let n = node.clone();
    match tokio::task::spawn_blocking(move || run_ssh_command(&n, &py)).await {
        Ok(Ok((0, stdout, _, _))) => {
            let parsed = serde_json::from_str::<Value>(stdout.trim()).unwrap_or_else(|_| json!({ "path": path, "raw": stdout }));
            Json(json!({ "ok": true, "host": node.host, "name": node.name, "data": parsed })).into_response()
        }
        Ok(Ok((_, _, stderr, _))) => api_err(StatusCode::BAD_GATEWAY, format!("读取远端目录失败: {}", stderr.trim())).into_response(),
        Ok(Err(e)) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn compute_node_read_file(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let Some(node) = resolve_ssh_node(&state, &id) else {
        return api_err(StatusCode::NOT_FOUND, format!("未找到服务器节点: {id}")).into_response();
    };
    let Some(path) = q.get("path").map(|s| s.trim()).filter(|s| !s.is_empty()).map(str::to_string) else {
        return api_err(StatusCode::BAD_REQUEST, "缺少 path 参数").into_response();
    };
    let max_chars = q.get("maxChars").and_then(|s| s.parse::<usize>().ok()).unwrap_or(12_000).clamp(200, 60_000);
    let tail_lines = q.get("tailLines").and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
    let remote_cmd = if tail_lines > 0 {
        format!("tail -n {} {}", tail_lines.min(1000), shell_quote_single(&path))
    } else {
        format!(
            "PYTHONIOENCODING=utf-8 python3 -c 'import sys; f=open(sys.argv[1],\"r\",encoding=\"utf-8\",errors=\"replace\"); print(f.read({}))' {}",
            max_chars,
            shell_quote_single(&path)
        )
    };
    let n = node.clone();
    match tokio::task::spawn_blocking(move || run_ssh_command(&n, &remote_cmd)).await {
        Ok(Ok((0, stdout, _, _))) => Json(json!({
            "ok": true,
            "host": node.host,
            "path": path,
            "content": readx_ai::truncate_context_chars(&stdout, max_chars),
        }))
        .into_response(),
        Ok(Ok((_, _, stderr, _))) => api_err(StatusCode::BAD_GATEWAY, format!("读取远端文件失败: {}", stderr.trim())).into_response(),
        Ok(Err(e)) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub(crate) fn probe_local_hardware() -> Value {
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let mut gpus = Vec::new();
    if let Ok(out) = hide_console(&mut Command::new("nvidia-smi"))
        .args(["--query-gpu=index,name,memory.total,memory.free,utilization.gpu", "--format=csv,noheader,nounits"])
        .output()
    {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let p: Vec<&str> = line.split(',').map(str::trim).collect();
                if p.len() >= 5 {
                    gpus.push(json!({
                        "index": p[0].parse::<i64>().unwrap_or(0),
                        "name": p[1],
                        "memoryTotalMb": p[2].parse::<i64>().unwrap_or(0),
                        "memoryFreeMb": p[3].parse::<i64>().unwrap_or(0),
                        "utilizationPct": p[4].parse::<i64>().unwrap_or(0),
                    }));
                }
            }
        }
    }
    let summary = if !gpus.is_empty() {
        let gname = gpus[0]["name"].as_str().unwrap_or("GPU");
        format!("{}× {} · {} 核 CPU", gpus.len(), gname, cpus)
    } else {
        format!("本机 {} ({} 核 CPU)", std::env::consts::OS, cpus)
    };
    json!({
        "ok": true,
        "tier": if !gpus.is_empty() { "cuda-local" } else { "cpu-only" },
        "accelerator": if !gpus.is_empty() { "cuda" } else { "cpu" },
        "torchCuda": !gpus.is_empty(),
        "os": std::env::consts::OS, "arch": std::env::consts::ARCH,
        "cpuCores": cpus, "gpus": gpus, "gpuCount": gpus.len(),
        "summary": summary,
    })
}

pub fn agent_tool_definitions() -> Vec<Value> {
    crate::agent_tools::direct_tool_definitions()
}

// =========================================================================
// 斜杠命令解析与实时上下文注入（/mcp 与 /skill）
// =========================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlashDirective {
    McpAll,
    McpServer { server: String, tool: Option<String> },
    Skill { skill_ref: String },
}

#[derive(Debug, Clone, Default)]
pub struct SlashResolution {
    pub directives: Vec<SlashDirective>,
    pub promote_mcp_tools: bool,
    pub prompt_addendum: String,
}

fn trim_slash_arg_punct(raw: &str) -> &str {
    raw.trim_end_matches(|c: char| {
        matches!(
            c,
            ',' | ';'
                | '。'
                | '，'
                | '；'
                | '：'
                | ')'
                | ']'
                | '}'
                | '?'
                | '？'
                | '!'
                | '！'
                | '"'
                | '\''
                | '、'
        )
    })
}

fn is_mcp_target_token(tok: &str) -> bool {
    !tok.is_empty()
        && !tok.starts_with('/')
        && !tok.contains("://")
        && tok
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':' | '@'))
}

fn truncate_chars_safe(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// 解析用户输入中的 `/mcp` 与 `/skill` 斜杠指令：
/// - `/mcp <server>`、`/mcp <server>:<tool>`、裸 `/mcp`
/// - `/skill <skill_ref>`
/// 仅匹配位于字符串开头或空白之后、且紧跟空白或字符串结尾的 `/mcp` / `/skill`，
/// 避免误伤 POSIX 路径（如 `/usr/bin/mcp`、`/v1/calendar`）或 URL（如 `https://example.com/mcp`）。
pub fn parse_slash_directives(prompt: &str) -> Vec<SlashDirective> {
    let tokens: Vec<&str> = prompt.split_whitespace().collect();
    let mut out: Vec<SlashDirective> = Vec::new();
    let mut i = 0usize;

    while i < tokens.len() {
        let tok = tokens[i];
        if tok.eq_ignore_ascii_case("/mcp") {
            let directive = if let Some(&next_raw) = tokens.get(i + 1) {
                let cleaned = trim_slash_arg_punct(next_raw);
                if is_mcp_target_token(cleaned) {
                    i += 1;
                    if let Some((srv, tool)) = cleaned.split_once(':') {
                        let srv = srv.trim();
                        let tool = tool.trim();
                        if !srv.is_empty() {
                            SlashDirective::McpServer {
                                server: srv.to_string(),
                                tool: if tool.is_empty() {
                                    None
                                } else {
                                    Some(tool.to_string())
                                },
                            }
                        } else {
                            SlashDirective::McpAll
                        }
                    } else {
                        SlashDirective::McpServer {
                            server: cleaned.to_string(),
                            tool: None,
                        }
                    }
                } else {
                    SlashDirective::McpAll
                }
            } else {
                SlashDirective::McpAll
            };
            if !out.contains(&directive) {
                out.push(directive);
            }
        } else if tok.eq_ignore_ascii_case("/skill") {
            if let Some(&next_raw) = tokens.get(i + 1) {
                let cleaned = trim_slash_arg_punct(next_raw);
                if !cleaned.is_empty() && !cleaned.starts_with('/') && !cleaned.contains("://") {
                    i += 1;
                    let directive = SlashDirective::Skill {
                        skill_ref: cleaned.to_string(),
                    };
                    if !out.contains(&directive) {
                        out.push(directive);
                    }
                }
            }
        }
        i += 1;
    }

    out
}

/// 将解析出的 `/mcp` 与 `/skill` 指令解析为本轮工具提前注入标记和 System Prompt 附加段落。
pub fn resolve_slash_directives(state: &AppState, bot_id: &str, prompt: &str) -> SlashResolution {
    let directives = parse_slash_directives(prompt);
    if directives.is_empty() {
        return SlashResolution::default();
    }

    let has_mcp = directives
        .iter()
        .any(|d| matches!(d, SlashDirective::McpAll | SlashDirective::McpServer { .. }));
    let has_skill = directives
        .iter()
        .any(|d| matches!(d, SlashDirective::Skill { .. }));

    let all_servers = if has_mcp {
        crate::routes::researchbot_mcp::load_all_servers(state)
    } else {
        Vec::new()
    };
    let allowed_mcp_ids = if has_mcp {
        crate::routes::researchbot::load_bot_allowed_mcp_ids(state, bot_id)
    } else {
        Vec::new()
    };
    let installed_skills = if has_skill {
        crate::routes::researchbot_skills::list_installed_skills(state)
    } else {
        Vec::new()
    };

    let mut sections: Vec<String> = Vec::new();

    for dir in &directives {
        match dir {
            SlashDirective::McpAll => {
                let accessible: Vec<&crate::routes::researchbot_mcp::McpServerRow> = all_servers
                    .iter()
                    .filter(|s| {
                        s.enabled
                            && crate::routes::researchbot_mcp::is_server_allowed_for_bot(
                                &allowed_mcp_ids,
                                s,
                            )
                    })
                    .collect();
                if accessible.is_empty() {
                    sections.push(
                        "[斜杠命令 · MCP]\n当前角色尚无已启用且被授权访问的 MCP 服务器。请如实告知用户先在「设置 → MCP 服务器 / 角色权限」中启用并授权，切勿编造工具调用结果。"
                            .to_string(),
                    );
                } else {
                    let mut block = String::from(
                        "[斜杠命令 · MCP 服务器总览]\n用户显式请求使用或查看 MCP 工具。`mcp_list_tools` 与 `mcp_call_tool` 已直接挂载到本轮工具列表，可直接调用而无需先调用 `tool_search`。\n当前可用 MCP 服务器：\n",
                    );
                    for s in accessible {
                        let tool_names: Vec<String> = s
                            .cached_tools
                            .iter()
                            .take(15)
                            .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(String::from))
                            .collect();
                        if tool_names.is_empty() {
                            block.push_str(&format!(
                                "- `{}` (serverId: `{}`): 暂无本地缓存工具，可直接调用 `mcp_list_tools(serverId: \"{}\")` 探测。\n",
                                s.name, s.id, s.id
                            ));
                        } else {
                            let more = s.cached_tools.len().saturating_sub(tool_names.len());
                            let suffix = if more > 0 {
                                format!(" 等共 {} 个工具", s.cached_tools.len())
                            } else {
                                String::new()
                            };
                            block.push_str(&format!(
                                "- `{}` (serverId: `{}`): {}{}\n",
                                s.name,
                                s.id,
                                tool_names.join(", "),
                                suffix
                            ));
                        }
                    }
                    sections.push(block.trim_end().to_string());
                }
            }
            SlashDirective::McpServer { server, tool } => {
                let matched = all_servers
                    .iter()
                    .find(|s| s.id == *server)
                    .or_else(|| {
                        all_servers
                            .iter()
                            .find(|s| s.id.eq_ignore_ascii_case(server))
                    })
                    .or_else(|| {
                        all_servers
                            .iter()
                            .find(|s| s.name.eq_ignore_ascii_case(server))
                    });

                let Some(srv) = matched else {
                    let available_hint: Vec<String> = all_servers
                        .iter()
                        .filter(|s| {
                            s.enabled
                                && crate::routes::researchbot_mcp::is_server_allowed_for_bot(
                                    &allowed_mcp_ids,
                                    s,
                                )
                        })
                        .map(|s| format!("`{}` (id: `{}`)", s.name, s.id))
                        .collect();
                    let hint = if available_hint.is_empty() {
                        String::new()
                    } else {
                        format!("\n当前可用服务器：{}", available_hint.join("、"))
                    };
                    sections.push(format!(
                        "[斜杠命令 · MCP: {server}]\n未找到名为 `{server}` 的 MCP 服务器。请如实告知用户检查服务器名称或先在「设置 → MCP 服务器」中添加，切勿编造执行结果。{hint}"
                    ));
                    continue;
                };

                if !srv.enabled {
                    sections.push(format!(
                        "[斜杠命令 · MCP: {}]\nMCP 服务器 `{}`（serverId: `{}`）当前处于已禁用状态（enabled=false）。请如实告知用户先在「设置 → MCP 服务器」中启用该服务器，切勿编造执行结果。",
                        srv.name, srv.name, srv.id
                    ));
                    continue;
                }

                if !crate::routes::researchbot_mcp::is_server_allowed_for_bot(&allowed_mcp_ids, srv)
                {
                    sections.push(format!(
                        "[斜杠命令 · MCP: {}]\n当前角色（botId: `{}`）未被授权访问 MCP 服务器 `{}`（serverId: `{}`）。请如实告知用户先在角色权限设置中开启该 MCP 服务器授权，切勿编造执行结果。",
                        srv.name, bot_id, srv.name, srv.id
                    ));
                    continue;
                }

                if let Some(tool_ref) = tool {
                    let matched_tool = srv.cached_tools.iter().find(|t| {
                        t.get("name")
                            .and_then(|v| v.as_str())
                            .is_some_and(|n| n.eq_ignore_ascii_case(tool_ref))
                    });
                    if let Some(tval) = matched_tool {
                        let actual_name = tval
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or(tool_ref.as_str());
                        let desc = tval
                            .get("description")
                            .and_then(|v| v.as_str())
                            .map(|s| truncate_chars_safe(s.trim(), 400))
                            .unwrap_or_default();
                        let schema_val = tval
                            .get("inputSchema")
                            .or_else(|| tval.get("input_schema"))
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        let schema_compact = truncate_chars_safe(
                            &serde_json::to_string(&schema_val).unwrap_or_else(|_| "{}".into()),
                            2000,
                        );
                        let mut block = format!(
                            "[斜杠命令 · MCP 工具直达: {}:{}]\n用户显式指定调用 MCP 服务器 `{}`（serverId: `{}`）的 `{}` 工具。\n",
                            srv.name, actual_name, srv.name, srv.id, actual_name
                        );
                        if !desc.is_empty() {
                            block.push_str(&format!("- 工具说明：{desc}\n"));
                        }
                        block.push_str(&format!("- inputSchema：{schema_compact}\n"));
                        block.push_str(&format!(
                            "执行要求：`mcp_call_tool` 已直接可用，请直接调用 `mcp_call_tool`（传入 `serverId: \"{}\"`、`tool: \"{}\"` 与符合 schema 的 `arguments`），无需先调用 `tool_search` 或 `mcp_list_tools`。",
                            srv.id, actual_name
                        ));
                        sections.push(block);
                    } else if srv.cached_tools.is_empty() {
                        sections.push(format!(
                            "[斜杠命令 · MCP 工具直达: {}:{}]\nMCP 服务器 `{}`（serverId: `{}`）已启用且已授权，但尚无本地缓存工具列表。请直接调用 `mcp_list_tools(serverId: \"{}\")` 确认工具定义后，再调用 `mcp_call_tool(serverId: \"{}\", tool: \"{}\", arguments: ...)`；若该工具不存在请如实告知用户。",
                            srv.name, tool_ref, srv.name, srv.id, srv.id, srv.id, tool_ref
                        ));
                    } else {
                        let known: Vec<String> = srv
                            .cached_tools
                            .iter()
                            .take(40)
                            .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(String::from))
                            .collect();
                        sections.push(format!(
                            "[斜杠命令 · MCP 工具未命中: {}:{}]\nMCP 服务器 `{}`（serverId: `{}`）的本地缓存中未找到名为 `{}` 的工具（已缓存工具：{}）。请先调用 `mcp_list_tools(serverId: \"{}\")` 刷新确认或如实告知用户可用工具名，切勿编造结果。",
                            srv.name,
                            tool_ref,
                            srv.name,
                            srv.id,
                            tool_ref,
                            known.join(", "),
                            srv.id
                        ));
                    }
                } else if !srv.cached_tools.is_empty() {
                    let mut block = format!(
                        "[斜杠命令 · MCP 服务器: {}]\n用户显式指定使用 MCP 服务器 `{}`（serverId: `{}`）。`mcp_call_tool` 与 `mcp_list_tools` 已直接可用，请直接调用 `mcp_call_tool`（传入 `serverId: \"{}\"`）完成任务，无需先执行 `tool_search`。\n可用工具列表：\n",
                        srv.name, srv.name, srv.id, srv.id
                    );
                    for t in srv.cached_tools.iter().take(40) {
                        let tname = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
                        if tname.is_empty() {
                            continue;
                        }
                        let tdesc = t
                            .get("description")
                            .and_then(|v| v.as_str())
                            .map(|s| {
                                let single = s.split_whitespace().collect::<Vec<_>>().join(" ");
                                truncate_chars_safe(&single, 160)
                            })
                            .unwrap_or_default();
                        if tdesc.is_empty() {
                            block.push_str(&format!("- `{tname}`\n"));
                        } else {
                            block.push_str(&format!("- `{tname}`: {tdesc}\n"));
                        }
                    }
                    if srv.cached_tools.len() > 40 {
                        block.push_str(&format!(
                            "- ...（共 {} 个工具，更多可调用 `mcp_list_tools(serverId: \"{}\")` 查看）\n",
                            srv.cached_tools.len(),
                            srv.id
                        ));
                    }
                    sections.push(block.trim_end().to_string());
                } else {
                    sections.push(format!(
                        "[斜杠命令 · MCP 服务器: {}]\n用户显式指定使用 MCP 服务器 `{}`（serverId: `{}`）。该服务器尚无本地缓存工具列表，请直接调用 `mcp_list_tools(serverId: \"{}\")` 获取工具清单与参数后，再用 `mcp_call_tool(serverId: \"{}\", ...)` 执行任务，无需先调用 `tool_search`。",
                        srv.name, srv.name, srv.id, srv.id, srv.id
                    ));
                }
            }
            SlashDirective::Skill { skill_ref } => {
                let matched =
                    crate::routes::researchbot_skills::find_skill_by_ref(&installed_skills, skill_ref)
                        .or_else(|| {
                            let q = skill_ref.trim().to_ascii_lowercase();
                            installed_skills.iter().find(|s| {
                                s.id.to_ascii_lowercase() == q || s.name.to_ascii_lowercase() == q
                            })
                        });
                let Some(skill) = matched else {
                    sections.push(format!(
                        "[斜杠命令 · Skill: {skill_ref}]\n未找到名为 `{skill_ref}` 的已安装 Skill。请如实告知用户检查技能名称或先安装该技能，切勿假装已加载或编造技能内容。"
                    ));
                    continue;
                };
                if !skill.enabled {
                    sections.push(format!(
                        "[斜杠命令 · Skill: {}]\n技能 `{}`（id: `{}`）当前已被禁用（enabled=false）。请如实告知用户先在技能管理中启用该技能，切勿按禁用技能继续执行。",
                        skill.name, skill.name, skill.id
                    ));
                    continue;
                }
                match crate::routes::researchbot_skills::read_skill_content(skill, "SKILL.md") {
                    Ok((_, body)) => {
                        let clipped = truncate_chars_safe(body.trim(), 6000);
                        sections.push(format!(
                            "[斜杠命令 · Skill: {}]\n用户显式指定本轮立即执行已安装技能 `{}`（id: `{}`）。以下为其 `SKILL.md` 正文，请在第 1 轮直接严格遵循该技能流程完成任务（若需读取技能目录内的参考文件或脚本，可调用 `read_skill`）：\n```markdown\n{}\n```",
                            skill.name, skill.name, skill.id, clipped
                        ));
                    }
                    Err(e) => {
                        sections.push(format!(
                            "[斜杠命令 · Skill: {}]\n读取技能 `{}`（id: `{}`）的 `SKILL.md` 失败：{e}。请如实告知用户。",
                            skill.name, skill.name, skill.id
                        ));
                    }
                }
            }
        }
    }

    SlashResolution {
        directives,
        promote_mcp_tools: has_mcp,
        prompt_addendum: sections.join("\n\n"),
    }
}

fn is_skill_confinement_path(raw_path: &str) -> bool {
    let norm = raw_path.replace('\\', "/").trim_start_matches("./").to_ascii_lowercase();
    let protected_prefixes = [
        ".agents/skills",
        ".claude/skills",
        ".gemini/skills",
        ".cursor/skills",
        ".opencode/skills",
    ];
    if norm == "skills-lock.json" || norm.ends_with("/skills-lock.json") {
        return true;
    }
    protected_prefixes
        .iter()
        .any(|p| norm == *p || norm.starts_with(&format!("{p}/")) || norm.contains(&format!("/{p}/")))
}

fn clip_island_text(raw: &str, max_chars: usize) -> String {
    let single_line: String = raw
        .chars()
        .map(|c| if c == '\n' || c == '\r' || c == '\t' { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let count = single_line.chars().count();
    if count <= max_chars {
        single_line
    } else {
        let head: String = single_line.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{head}…")
    }
}

fn format_live_doing_label(tool_name: &str, args_str: &str, step: usize) -> String {
    let args: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
    let short_file = |p: &str| -> String {
        let norm = p.replace('\\', "/");
        norm.rsplit('/').next().unwrap_or(&norm).to_string()
    };
    let raw = match tool_name {
        "search_library" => {
            let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            if q.is_empty() { "检索本地文献库".into() } else { format!("检索文献: {q}") }
        }
        "import_local_papers" => {
            let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            if p.is_empty() { "导入本地论文到文献库".into() } else { format!("导入本地论文: {}", short_file(p)) }
        }
        "read_library_paper" | "readx_read_paper" => {
            let k = args.get("documentKey").or_else(|| args.get("key")).and_then(|v| v.as_str()).unwrap_or("");
            if k.is_empty() { "精读文献库论文".into() } else { format!("阅读文献 {k}") }
        }
        "read_file" => {
            let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            format!("读取 {}", short_file(p))
        }
        "write_file" => {
            let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            format!("写入 {}", short_file(p))
        }
        "update_experiment_plan" => "更新实验计划进度卡".into(),
        "run_terminal" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
            format!("执行命令: {cmd}")
        }
        "read_skill" => {
            let sk = args.get("skill").and_then(|v| v.as_str()).unwrap_or("");
            format!("加载技能 {sk}")
        }
        "delegate_work" => {
            let callee = args.get("calleeBotId").and_then(|v| v.as_str()).unwrap_or("");
            format!("委派子任务 -> {callee}")
        }
        "tool_call" => {
            let target = args.get("name").and_then(|v| v.as_str()).unwrap_or(tool_name);
            format!("调用 {target}")
        }
        "readx_list_actions" => {
            let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            if q.is_empty() { "检索 ReadX 功能接口".into() } else { format!("检索 ReadX 接口: {q}") }
        }
        "readx_execute_action" => {
            let aid = args
                .get("actionId")
                .or_else(|| args.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or("action");
            format!("执行 ReadX 操作: {aid}")
        }
        _ => format!("执行 {tool_name} (第 {} 步)", step + 1),
    };
    clip_island_text(&raw, 36)
}

fn build_experiment_spec_widget(rel_path: &str, content: &str) -> Value {
    let mut title = String::from("顶会级实验方案白皮书");
    let mut positioning = String::new();
    let mut hypothesis = String::new();
    let mut sections: Vec<String> = Vec::new();
    let mut steps: Vec<String> = Vec::new();
    let mut in_step_sec = false;

    for line in content.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Some(h1) = t.strip_prefix("# ") {
            if title == "顶会级实验方案白皮书" && !h1.trim().is_empty() {
                title = clip_island_text(h1.trim(), 64);
            }
            continue;
        }
        if let Some(h2) = t.strip_prefix("## ") {
            let sec = h2.trim().to_string();
            in_step_sec = sec.contains("四") || sec.contains("实验设计") || sec.contains("步骤") || sec.to_lowercase().contains("step");
            if sections.len() < 6 {
                sections.push(clip_island_text(&sec, 32));
            }
            continue;
        }
        if t.starts_with("### ") {
            let sub = t.trim_start_matches('#').trim();
            if sub.contains("实施步骤") || sub.contains("执行步骤") || sub.contains("工程实现") {
                in_step_sec = true;
            }
            continue;
        }
        if hypothesis.is_empty() && (t.contains("科学假设") || t.contains("核心假设") || t.to_lowercase().contains("hypothesis")) {
            hypothesis = clip_island_text(t.trim_start_matches(|c: char| c == '-' || c == '*' || c.is_whitespace()), 140);
        } else if positioning.is_empty() && !t.starts_with('|') && !t.starts_with('`') && t.chars().count() >= 14 {
            positioning = clip_island_text(t.trim_start_matches(|c: char| c == '-' || c == '*' || c.is_whitespace()), 150);
        }
        if in_step_sec && steps.len() < 6 {
            let is_num = t.chars().next().is_some_and(|c| c.is_ascii_digit()) && (t.contains(". ") || t.contains("、"));
            if is_num {
                let clean = t
                    .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '、' || c.is_whitespace());
                if !clean.is_empty() {
                    steps.push(clip_island_text(clean, 80));
                }
            }
        }
    }

    let summary_json = json!({
        "path": rel_path,
        "title": title,
        "positioning": positioning,
        "hypothesis": hypothesis,
        "sections": sections,
        "stepPreview": steps,
    });
    json!({
        "id": "exp_spec_whitepaper",
        "kind": "experiment_spec",
        "title": summary_json["title"],
        "prompt": summary_json["positioning"],
        "rawJson": serde_json::to_string(&summary_json).unwrap_or_else(|_| "{}".into()),
        "status": "done",
    })
}

pub(crate) fn upsert_live_message_widget(
    state: &AppState,
    chat_kind: &str,
    chat_id: &str,
    bot_id: &str,
    widget: Value,
) {
    let w_kind = widget["kind"].as_str().unwrap_or("").to_string();
    let msg_opt: Option<Value> = state.db_lock().ok().and_then(|conn| {
        let target_id: Option<String> = conn
            .query_row(
                "SELECT id FROM researchbot_messages
                 WHERE chat_kind = ?1 AND chat_id = ?2 AND sender_kind = 'bot' AND sender_id = ?3
                 ORDER BY CASE WHEN status = 'streaming' THEN 0 ELSE 1 END, seq DESC, created_at DESC LIMIT 1",
                params![chat_kind, chat_id, bot_id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        let mid = target_id?;
        let raw_w: String = conn
            .query_row(
                "SELECT widgets_json FROM researchbot_messages WHERE id = ?1",
                params![mid],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "[]".into());
        let mut list: Vec<Value> = serde_json::from_str(&raw_w).unwrap_or_default();
        if let Some(pos) = list.iter().position(|x| x["kind"].as_str() == Some(w_kind.as_str())) {
            list[pos] = widget.clone();
        } else {
            list.push(widget.clone());
        }
        let _ = conn.execute(
            "UPDATE researchbot_messages SET widgets_json = ?1 WHERE id = ?2",
            params![serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()), mid],
        );
        conn.query_row(
            "SELECT m.id, m.seq, m.chat_kind, m.chat_id, m.part_id, m.sender_kind, m.sender_id, m.sender_name, m.recipient_id, m.work_id, m.reply_to_msg_id, m.thinking, m.content, m.tool_calls_json, m.widgets_json, m.attachments_json, m.reactions_json, m.usage_json, m.status, m.duration_ms, m.created_at, COALESCE(t.timeline_json, '[]')
             FROM researchbot_messages m LEFT JOIN researchbot_message_timelines t ON t.msg_id = m.id WHERE m.id = ?1",
            params![mid],
            crate::routes::researchbot::row_to_message,
        )
        .optional()
        .ok()
        .flatten()
    });
    if let Some(msg) = msg_opt {
        state.publish_sse("message", msg);
    }
}

#[allow(clippy::too_many_arguments)]
fn execute_agent_tool(
    state: &Arc<AppState>,
    bot_id: &str,
    chat_kind: &str,
    chat_id: &str,
    work_id: Option<&str>,
    work_dir: &StdPath,
    frozen_paths: &[String],
    compute_node: Option<&SshNodeConfig>,
    name: &str,
    args_str: &str,
) -> (bool, String) {
    let args: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
    let resolved_group_id: Option<&str> = if chat_kind == "group" {
        Some(chat_id)
    } else {
        chat_id.split_once("::").map(|(gid, _)| gid)
    };

    match name {
        "list_files" => {
            let sub = args.get("subdir").or_else(|| args.get("path")).and_then(|v| v.as_str()).unwrap_or("").trim();
            if let Some(srv) = args.get("server").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("local")) {
                let Some(node) = resolve_ssh_node(state, srv) else {
                    return (false, format!("未找到远端服务器: {srv}"));
                };
                let target_dir = if sub.is_empty() {
                    node.experiment_roots.first().map(String::as_str).unwrap_or("~")
                } else {
                    sub
                };
                let cmd = if target_dir == "~" {
                    "ls -la ~".to_string()
                } else {
                    format!("ls -la {}", shell_quote_single(target_dir))
                };
                return match run_ssh_command(&node, &cmd) {
                    Ok((code, stdout, stderr, ms)) => (
                        code == 0,
                        format!("[SSH {} ({}) {}ms]\n{}{}", node.name, node.host, ms, readx_ai::truncate_context_chars(&stdout, 10_000), stderr),
                    ),
                    Err(e) => (false, e),
                };
            }
            let dir = if sub.is_empty() {
                work_dir.to_path_buf()
            } else {
                match resolve_safe_in_dir(work_dir, sub) {
                    Ok(p) => p,
                    Err(e) => return (false, format!("目录非法: {e}")),
                }
            };
            (true, readx_lab::list_workspace_files(&dir, 120).join("\n"))
        }
        "read_file" => {
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
            if let Some(srv) = args.get("server").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("local")) {
                let Some(node) = resolve_ssh_node(state, srv) else {
                    return (false, format!("未找到远端服务器: {srv}"));
                };
                let cmd = format!(
                    "PYTHONIOENCODING=utf-8 python3 -c 'import sys; f=open(sys.argv[1],\"r\",encoding=\"utf-8\",errors=\"replace\"); print(f.read(12000))' {}",
                    shell_quote_single(path)
                );
                return match run_ssh_command(&node, &cmd) {
                    Ok((code, stdout, stderr, _)) => (
                        code == 0,
                        if code == 0 {
                            readx_ai::truncate_context_chars(&stdout, 10_000)
                        } else {
                            format!("读取远端文件失败: {}", stderr.trim())
                        },
                    ),
                    Err(e) => (false, e),
                };
            }
            match readx_lab::read_workspace_file_safe(work_dir, path) {
                Ok(txt) => (true, readx_ai::truncate_context_chars(&txt, 10_000)),
                Err(e) => (false, e.to_string()),
            }
        }
        "write_file" => {
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            if is_skill_confinement_path(path) {
                return (false, format!("拒绝写入受保护的 Skill 目录或锁文件：{path}（请通过技能管理器安装/更新）"));
            }
            if crate::routes::researchbot_lab::is_path_frozen(path, frozen_paths) {
                return (false, format!("拒绝写入冻结评测区文件：{path}"));
            }
            let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            match readx_lab::write_workspace_file_safe(work_dir, path, content) {
                Ok(_) => {
                    let norm = path.replace('\\', "/").trim_start_matches("./").to_string();
                    if norm.eq_ignore_ascii_case("plan/experiment_plan.md") || norm.ends_with("/plan/experiment_plan.md") {
                        let spec_widget = build_experiment_spec_widget(&norm, content);
                        upsert_live_message_widget(state, chat_kind, chat_id, bot_id, spec_widget);
                        if let Some(gid) = resolved_group_id {
                            if let Ok(conn) = state.db_lock() {
                                if let Some(mut g) = crate::routes::researchbot_lab::load_group_row(&conn, gid) {
                                    if !g.pipeline_meta.is_object() {
                                        g.pipeline_meta = json!({});
                                    }
                                    g.pipeline_meta["hasExperimentPlan"] = json!(true);
                                    let _ = crate::routes::researchbot_lab::save_group_pipeline_fields(&conn, &g);
                                }
                            }
                        }
                    }
                    (true, format!("已写入 {path}（{} 字节）", content.len()))
                }
                Err(e) => (false, e.to_string()),
            }
        }
        "update_experiment_plan" => {
            let raw_steps = match args.get("steps").and_then(|v| v.as_array()) {
                Some(arr) if !arr.is_empty() => arr,
                _ => return (false, "update_experiment_plan 需要非空 steps 数组".into()),
            };
            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("实验计划")
                .to_string();
            let default_src = if work_dir.join("plan").join("experiment_plan.md").is_file() {
                "plan/experiment_plan.md"
            } else {
                ""
            };
            let source_path = args
                .get("sourcePath")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(default_src)
                .to_string();

            let mut norm_steps: Vec<Value> = Vec::with_capacity(raw_steps.len());
            let mut completed_cnt = 0usize;
            for (idx, item) in raw_steps.iter().enumerate() {
                let st_title = item.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
                if st_title.is_empty() {
                    continue;
                }
                let raw_st = item.get("status").and_then(|v| v.as_str()).unwrap_or("pending").trim().to_lowercase();
                let st = match raw_st.as_str() {
                    "in_progress" | "in-progress" | "running" | "working" | "active" => "in_progress",
                    "completed" | "complete" | "done" | "ok" | "passed" => {
                        completed_cnt += 1;
                        "completed"
                    }
                    "error" | "failed" | "blocked" => "error",
                    _ => "pending",
                };
                let sid = item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("step-{}", idx + 1));
                let detail = item.get("detail").and_then(|v| v.as_str()).unwrap_or("").trim();
                let mut step_obj = json!({
                    "id": sid,
                    "title": st_title,
                    "status": st,
                });
                if !detail.is_empty() {
                    step_obj["detail"] = json!(detail);
                }
                norm_steps.push(step_obj);
            }
            if norm_steps.is_empty() {
                return (false, "steps 中至少需要一个包含非空 title 的步骤".into());
            }
            let total_cnt = norm_steps.len();
            let plan_obj = json!({
                "id": "exec_plan_main",
                "title": title,
                "sourcePath": source_path,
                "updatedAt": now_iso(),
                "steps": norm_steps,
            });
            let widget = json!({
                "id": "exec_plan_card",
                "kind": "execution_plan",
                "title": title,
                "steps": plan_obj["steps"],
                "rawJson": serde_json::to_string(&plan_obj).unwrap_or_else(|_| "{}".into()),
                "status": if completed_cnt == total_cnt { "done" } else { "pending" },
            });
            upsert_live_message_widget(state, chat_kind, chat_id, bot_id, widget);
            if let Some(gid) = resolved_group_id {
                if let Ok(conn) = state.db_lock() {
                    if let Some(mut g) = crate::routes::researchbot_lab::load_group_row(&conn, gid) {
                        if !g.pipeline_meta.is_object() {
                            g.pipeline_meta = json!({});
                        }
                        g.pipeline_meta["executionPlan"] = plan_obj;
                        let _ = crate::routes::researchbot_lab::save_group_pipeline_fields(&conn, &g);
                    }
                }
                state.publish_sse("roster", build_roster_snapshot(state));
            }
            (
                true,
                format!("已同步实验计划进度卡（已完成 {completed_cnt}/{total_cnt} 步）"),
            )
        }
        "run_terminal" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
            if cmd.is_empty() {
                return (false, "命令不能为空".into());
            }
            let explicit_srv = args
                .get("server")
                .or_else(|| args.get("nodeId"))
                .or_else(|| args.get("host"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_cwd = args.get("cwd").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
            let full_remote_cmd = if explicit_cwd.is_empty() {
                cmd.to_string()
            } else {
                format!("cd {} && {}", shell_quote_single(explicit_cwd), cmd)
            };

            if let Some(srv) = explicit_srv.filter(|s| !s.eq_ignore_ascii_case("local")) {
                if let Err(reason) = check_remote_command_safety(cmd) {
                    return (false, reason);
                }
                let Some(target_node) = resolve_ssh_node(state, srv) else {
                    return (false, format!("未找到指定的远端服务器: {srv}"));
                };
                match run_ssh_command(&target_node, &full_remote_cmd) {
                    Ok((code, stdout, stderr, ms)) => (
                        code == 0,
                        format!(
                            "[SSH {} ({}) exit={} {}ms]\n{}\n{}",
                            target_node.name,
                            target_node.host,
                            code,
                            ms,
                            readx_ai::truncate_context_chars(&stdout, 12_000),
                            readx_ai::truncate_context_chars(&stderr, 4_000)
                        ),
                    ),
                    Err(e) => (false, e),
                }
            } else if explicit_srv.is_none()
                && compute_node.is_some_and(|n| n.kind == "remote_ssh" && !n.host.is_empty())
            {
                if let Err(reason) = check_remote_command_safety(cmd) {
                    return (false, reason);
                }
                let node = compute_node.unwrap();
                match run_ssh_command(node, &full_remote_cmd) {
                    Ok((code, stdout, stderr, ms)) => (code == 0, format!("[SSH {} exit={} {}ms]\n{}\n{}", node.name, code, ms, stdout, stderr)),
                    Err(e) => (false, e),
                }
            } else {
                let extra_env = resolve_secret_env(state);
                match readx_lab::run_workspace_terminal_with_env(
                    work_dir,
                    cmd,
                    Duration::from_secs(60),
                    &extra_env,
                ) {
                    Ok(r) => (r.exit_code == 0, format!("[local exit={} {}ms]\n{}\n{}", r.exit_code, r.elapsed_ms, r.stdout, r.stderr)),
                    Err(e) => (false, e.to_string()),
                }
            }
        }
        "git_diff" | "read_branch_diff" => {
            let st = readx_lab::inspect_git_diff_stats(work_dir);
            let (intact, sha, _) = crate::routes::researchbot_lab::verify_worktree_frozen_intact(work_dir, work_dir, frozen_paths);
            if !st.is_repo {
                return (true, format!("当前工作区不是 Git 仓库（冻结区 SHA256={sha}，完整={intact}）"));
            }
            let summary: Vec<String> = st.files.iter().map(|f| format!("{} {} (+{} -{})", f.status, f.path, f.added, f.deleted)).collect();
            let body = if summary.is_empty() { "工作区干净".into() } else { summary.join("\n") };
            (true, format!("冻结区完整={intact} SHA256={sha}\n{body}"))
        }
        "search_library" => {
            let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
            if q.is_empty() {
                return (false, "检索词不能为空".into());
            }
            let mut hits = Vec::new();
            let mut seen_keys = std::collections::HashSet::new();
            if let Ok(conn) = state.db_lock() {
                let deleted_ids = crate::search_index::load_deleted_doc_ids(&conn);
                if let Some((cjk_hits, _)) = crate::search_index::search_pages_cjk_fts(&conn, q, 8) {
                    for item in cjk_hits {
                        let dk = item.get("key").and_then(|v| v.as_str()).unwrap_or("");
                        let pno = item.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
                        if dk.is_empty() || deleted_ids.contains(dk) {
                            continue;
                        }
                        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or(dk);
                        let before = item.get("before").and_then(|v| v.as_str()).unwrap_or("");
                        let matched = item.get("match").and_then(|v| v.as_str()).unwrap_or("");
                        let after = item.get("after").and_then(|v| v.as_str()).unwrap_or("");
                        seen_keys.insert((dk.to_string(), pno));
                        hits.push(format!(
                            "[documentKey={dk}] 《{title}》 P.{pno}: {before}{matched}{after}"
                        ));
                    }
                }
                if hits.len() < 8 {
                    let pattern = format!("%{q}%");
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT d.key, d.title, p.page, substr(p.text, 1, 240)
                         FROM document_pages p JOIN documents d ON d.id = p.document_id
                         WHERE p.text LIKE ?1 OR d.title LIKE ?1 OR d.translated_title LIKE ?1
                         LIMIT 16",
                    ) {
                        if let Ok(rows) = stmt.query_map(params![pattern], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, i64>(2)?,
                                r.get::<_, String>(3)?,
                            ))
                        }) {
                            for (dk, title, pno, snip) in rows.flatten() {
                                if deleted_ids.contains(&dk) || seen_keys.contains(&(dk.clone(), pno)) {
                                    continue;
                                }
                                seen_keys.insert((dk.clone(), pno));
                                hits.push(format!("[documentKey={dk}] 《{title}》 P.{pno}: {snip}"));
                                if hits.len() >= 8 {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            (true, if hits.is_empty() { "本地文库未命中相关片段".into() } else { hits.join("\n---\n") })
        }
        "import_local_papers" => {
            let st_arc = state.clone();
            let args_owned = args.clone();
            let wd_owned = work_dir.to_path_buf();
            let res = match tokio::runtime::Handle::try_current() {
                Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                    tokio::task::block_in_place(|| {
                        handle.block_on(crate::routes::documents::import_local_paths_into_library(
                            st_arc,
                            &args_owned,
                            Some(&wd_owned),
                        ))
                    })
                }
                Ok(_) => std::thread::spawn(move || {
                    match tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    {
                        Ok(rt) => rt.block_on(
                            crate::routes::documents::import_local_paths_into_library(
                                st_arc,
                                &args_owned,
                                Some(&wd_owned),
                            ),
                        ),
                        Err(e) => Err(format!("创建异步运行时失败: {e}")),
                    }
                })
                .join()
                .unwrap_or_else(|_| Err("本地论文导入线程异常中断".into())),
                Err(_) => match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt.block_on(
                        crate::routes::documents::import_local_paths_into_library(
                            st_arc,
                            &args_owned,
                            Some(&wd_owned),
                        ),
                    ),
                    Err(e) => Err(format!("创建异步运行时失败: {e}")),
                },
            };
            match res {
                Ok(val) => {
                    let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    (ok, serde_json::to_string_pretty(&val).unwrap_or_default())
                }
                Err(e) => (false, e),
            }
        }
        "read_library_paper" | "readx_read_paper" => {
            let doc_key = args
                .get("documentKey")
                .or_else(|| args.get("key"))
                .or_else(|| args.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let start_page = args.get("startPage").or_else(|| args.get("page")).and_then(|v| v.as_i64()).unwrap_or(1);
            let end_page = args.get("endPage").and_then(|v| v.as_i64()).unwrap_or(start_page + 4);
            let prefer_translated = args.get("preferTranslated").and_then(|v| v.as_bool()).unwrap_or(false);
            match crate::routes::documents::read_library_document_pages_for_agent(
                state,
                doc_key,
                start_page,
                end_page,
                prefer_translated,
            ) {
                Ok(val) => (true, serde_json::to_string_pretty(&val).unwrap_or_default()),
                Err(e) => (false, e),
            }
        }
        "ensure_worktree" => {
            let gid = resolved_group_id.unwrap_or(chat_id);
            let br = args.get("branch").and_then(|v| v.as_str()).unwrap_or("exp-1");
            let base = crate::routes::researchbot_lab::group_worktree_base_dir(state, gid);
            match crate::routes::researchbot_lab::ensure_worktree(work_dir, &base, br, frozen_paths) {
                Ok((wt, is_git)) => (true, format!("已就绪隔离分支 `{br}`（git={is_git}）路径：{}，冻结评测区已设为只读", wt.display())),
                Err(e) => (false, e.to_string()),
            }
        }
        "run_experiment" => {
            let gid = resolved_group_id.unwrap_or(chat_id);
            let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
            let br = args.get("branch").and_then(|v| v.as_str()).unwrap_or("exp-main");
            let role_tag = args.get("roleTag").and_then(|v| v.as_str()).unwrap_or("proposed");
            match crate::routes::researchbot_lab::run_experiment_and_record(
                state, gid, br, role_tag, cmd, work_dir, work_dir, frozen_paths, 3,
            ) {
                Ok(res) => (res["success"].as_bool().unwrap_or(false), serde_json::to_string_pretty(&res).unwrap_or_default()),
                Err(e) => (false, e.to_string()),
            }
        }
        "aggregate_experiment_results" => {
            let Some(gid) = resolved_group_id else {
                return (false, "仅科研课题群支持实验指标汇总".into());
            };
            match crate::routes::researchbot_lab::aggregate_experiment_results(state, gid) {
                Ok((agg, _)) => (true, serde_json::to_string_pretty(&agg).unwrap_or_default()),
                Err(e) => (false, e.to_string()),
            }
        }
        "veto_branch" => {
            let gid = resolved_group_id.unwrap_or(chat_id);
            let br = args.get("branch").and_then(|v| v.as_str()).unwrap_or("");
            let status = args.get("status").and_then(|v| v.as_str()).unwrap_or("vetoed");
            let reason = args.get("reason").or_else(|| args.get("note")).and_then(|v| v.as_str()).unwrap_or("");
            match crate::routes::researchbot_lab::review_experiment_run(state, gid, br, status, reason) {
                Ok(n) => (true, format!("已更新 {n} 条分支 `{br}` 的审核状态为 `{status}`（{reason}）")),
                Err(e) => (false, e.to_string()),
            }
        }
        "propose_innovation_ideas" => {
            let gid = resolved_group_id.unwrap_or(chat_id);
            match crate::routes::researchbot_lab::submit_innovation_ideas(state, gid, &args) {
                Ok((msg, _)) => (true, msg),
                Err(e) => (false, e.to_string()),
            }
        }
        "register_verified_citation" => {
            let gid = resolved_group_id.unwrap_or(chat_id);
            match crate::routes::researchbot_lab::register_verified_citation(state, gid, &args) {
                Ok(msg) => (true, msg),
                Err(e) => (false, e.to_string()),
            }
        }
        "verify_manuscript_grounding" => {
            let gid = resolved_group_id.unwrap_or(chat_id);
            match crate::routes::researchbot_lab::verify_manuscript_grounding(state, gid) {
                Ok((passed, issues, _)) => (
                    passed,
                    if passed {
                        "防幻觉双闸门核验全部通过（引用白名单与实测数值完全一致）！".into()
                    } else {
                        format!("核验发现 {} 项问题：\n- {}", issues.len(), issues.join("\n- "))
                    },
                ),
                Err(e) => (false, e.to_string()),
            }
        }
        "delegate_work" => {
            let raw_callee = args.get("calleeBotId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let goal = args.get("goal").and_then(|v| v.as_str()).unwrap_or("").trim();
            if raw_callee.is_empty() || goal.is_empty() {
                return (false, "delegate_work 需要 calleeBotId 与 goal".into());
            }

            let bots = crate::routes::researchbot::load_bots(state);
            let mut effective_callee = raw_callee.to_string();

            // 若在课题群上下文，严格校验：1) 被委派人必须在本群 members 中；2) 禁止方案修订轮重查 Scout；3) 评审打回最多 2 次！
            if let Some(gid) = resolved_group_id {
                if let Some(mut g) = state.db_lock().ok().and_then(|c| crate::routes::researchbot_lab::load_group_row(&c, gid)) {
                    if !g.members.is_empty() {
                        let matched_member = g.members.iter().find(|mid| {
                            if mid.eq_ignore_ascii_case(raw_callee) {
                                return true;
                            }
                            if let Some(b) = bots.iter().find(|b| b["id"].as_str() == Some(mid.as_str())) {
                                let bname = b["name"].as_str().unwrap_or("");
                                let role = crate::routes::researchbot_lab::canonical_research_role(
                                    mid,
                                    bname,
                                    b["isMain"].as_bool().unwrap_or(false),
                                );
                                bname.eq_ignore_ascii_case(raw_callee) || role.eq_ignore_ascii_case(raw_callee)
                            } else {
                                false
                            }
                        });
                        match matched_member {
                            Some(mid) => effective_callee = mid.clone(),
                            None => {
                                return (
                                    false,
                                    format!(
                                        "权限拦截：`{raw_callee}` 未加入当前课题群（本群已入群成员：{}），总管及群内成员无权委派未进群的 Bot！请由本群现有成员直接完成该工作，或请用户在右侧群详情中先勾选该成员入群。",
                                        g.members.join(", ")
                                    ),
                                );
                            }
                        }
                    }

                    let caller_role = crate::routes::researchbot_lab::canonical_research_role(bot_id, bot_id, bot_id == "chief");
                    let callee_role = crate::routes::researchbot_lab::canonical_research_role(&effective_callee, raw_callee, false);
                    let idea_round = g.pipeline_meta["ideationRound"].as_i64().unwrap_or(0);
                    let plan_rejects = g.pipeline_meta["planReviewRejects"].as_i64().unwrap_or(0);
                    let draft_rejects = g.pipeline_meta["draftReviewRejects"].as_i64().unwrap_or(0);

                    if callee_role == "scout"
                        && (g.pipeline_stage == "experiment_plan" || plan_rejects > 0 || idea_round > 0)
                    {
                        return (
                            false,
                            "收敛守卫拦截：当前处于方案设计/打回修订轮，严禁再次唤醒 Scout 补查文献缺口！请直接基于现有调研结果与文献库收敛定稿。".into(),
                        );
                    }

                    if caller_role == "critic" && (callee_role == "architect" || callee_role == "writer") {
                        let (counter_key, cur_rejects) = if g.pipeline_stage == "hypothesis_ideation" {
                            ("ideationRound", idea_round)
                        } else if callee_role == "writer" || g.pipeline_stage == "manuscript_draft" {
                            ("draftReviewRejects", draft_rejects)
                        } else {
                            ("planReviewRejects", plan_rejects)
                        };
                        if cur_rejects >= crate::routes::researchbot_lab::MAX_REVIEW_REJECTIONS {
                            return (
                                false,
                                format!(
                                    "评审收敛硬上限拦截：当前阶段评审不通过打回已达最多 {} 次上限（{}/{}），严禁第 {} 次打回！请直接给出 [APPROVE] / [IDEA_READY] 收敛放行，并将残余细节写入局限性备注。",
                                    crate::routes::researchbot_lab::MAX_REVIEW_REJECTIONS,
                                    cur_rejects,
                                    crate::routes::researchbot_lab::MAX_REVIEW_REJECTIONS,
                                    cur_rejects + 1
                                ),
                            );
                        }
                        if !g.pipeline_meta.is_object() {
                            g.pipeline_meta = json!({});
                        }
                        g.pipeline_meta[counter_key] = json!(cur_rejects + 1);
                        if let Ok(conn) = state.db_lock() {
                            let _ = crate::routes::researchbot_lab::save_group_pipeline_fields(&conn, &g);
                        }
                    }
                }
            }

            let room_for_work = resolved_group_id.unwrap_or(chat_id);
            let res = state.db_lock().and_then(|conn| {
                let created = crate::routes::researchbot_lab::create_delegated_work_record(
                    &conn,
                    work_id.unwrap_or(""),
                    bot_id,
                    &effective_callee,
                    room_for_work,
                    goal,
                )?;
                let idem_key = format!("delegate:{}:{}:{}:{}", room_for_work, bot_id, effective_callee, created.2);
                let _ = crate::channel_coord::enqueue_idempotent_mailbox(
                    &conn,
                    &idem_key,
                    room_for_work,
                    bot_id,
                    &effective_callee,
                    true,
                    &json!({ "goal": goal, "workId": created.0, "ref": created.1, "callId": created.2 }),
                );
                Ok(created)
            });
            match res {
                Ok((child_id, child_ref, call_id)) => {
                    state.publish_sse("roster", build_roster_snapshot(state));
                    if let Some(gid) = resolved_group_id {
                        crate::routes::researchbot_lab::spawn_delegated_group_worker(
                            state.clone(),
                            gid.to_string(),
                            bot_id.to_string(),
                            effective_callee.clone(),
                            child_id.clone(),
                            goal.to_string(),
                        );
                        (
                            true,
                            format!(
                                "已成功委派给 `{effective_callee}`（任务 #{child_ref} / {child_id}，call={call_id}），对方已在群里回复收到并在侧边工作流中开始并发执行。"
                            ),
                        )
                    } else {
                        (
                            true,
                            format!(
                                "已成功委派给 `{effective_callee}`（任务 #{child_ref} / {child_id}，call={call_id}），已写入幂等邮箱并通过成员权限与死锁检测。"
                            ),
                        )
                    }
                }
                Err(e) => (false, e.to_string()),
            }
        }
        "read_skill" => {
            let skill_ref = args.get("skill").and_then(|v| v.as_str()).unwrap_or("");
            let rel_file = args.get("file").and_then(|v| v.as_str()).unwrap_or("");
            crate::routes::researchbot_skills::execute_read_skill_tool(
                state, bot_id, skill_ref, rel_file,
            )
        }
        "tool_search" => crate::agent_tools::execute_tool_search(&args),
        "tool_describe" => crate::agent_tools::execute_tool_describe(&args),
        "readx_list_actions" => crate::readx_actions::execute_readx_list_actions_tool(&args),
        "readx_execute_action" => crate::readx_actions::execute_readx_action_tool(state, &args),
        "tool_call" => {
            let target = args.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            if target.is_empty() || target == "tool_call" {
                return (false, "tool_call 需要合法的目标工具名 name（不可递归调用 tool_call）".into());
            }
            let inner_args = match args.get("arguments") {
                Some(Value::String(s)) => s.clone(),
                Some(v) => v.to_string(),
                None => "{}".into(),
            };
            execute_agent_tool(
                state, bot_id, chat_kind, chat_id, work_id, work_dir, frozen_paths, compute_node, target, &inner_args,
            )
        }
        "routine_no_update" => {
            let reason = args.get("reason").and_then(|v| v.as_str()).unwrap_or("无新进展").trim();
            (true, format!("[[no-update]] {reason}"))
        }
        "list_agent_tables" => match crate::agent_data::list_agent_tables(&state.cfg.data_root) {
            Ok(v) => (true, serde_json::to_string_pretty(&v).unwrap_or_default()),
            Err(e) => (false, e),
        },
        "query_agent_data" => {
            let sql = args.get("sql").and_then(|v| v.as_str()).unwrap_or("");
            match crate::agent_data::query_agent_data(&state.cfg.data_root, sql) {
                Ok(v) => (true, serde_json::to_string_pretty(&v).unwrap_or_default()),
                Err(e) => (false, e),
            }
        }
        "exec_agent_data" => {
            let sql = args.get("sql").and_then(|v| v.as_str()).unwrap_or("");
            let desc = args.get("description").and_then(|v| v.as_str());
            match crate::agent_data::exec_agent_data(&state.cfg.data_root, bot_id, sql, desc, false) {
                Ok(v) => (true, serde_json::to_string_pretty(&v).unwrap_or_default()),
                Err(e) => (false, e),
            }
        }
        "cua_driver" => {
            crate::cua_driver::execute_cua_agent_tool(state, &args)
        }
        "skydive" | "freefall" => {
            let enabled = std::env::var("READX_ENABLE_SKYDIVE")
                .ok()
                .is_some_and(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"));
            if enabled {
                crate::cua_driver::execute_cua_agent_tool(state, &args)
            } else {
                (false, "安全限制：openSkydive 功能已在当前版本屏蔽，请改用 cua_driver 工具。".to_string())
            }
        }
        "acp_run_cli" => {
            let driver = args.get("driver").and_then(|v| v.as_str()).unwrap_or("claude");
            let prompt = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
            let timeout = args.get("timeoutSecs").and_then(|v| v.as_u64());
            let wd = work_dir.to_path_buf();
            match tokio::runtime::Handle::try_current() {
                Ok(handle) => match handle.block_on(crate::acp_driver::run_acp_cli_turn(driver, prompt, &wd, timeout)) {
                    Ok((out, ms)) => (true, format!("[ACP:{driver} {ms}ms]\n{out}")),
                    Err(e) => (false, e),
                },
                Err(e) => (false, format!("无法获取异步运行时执行 ACP CLI: {e}")),
            }
        }
        "mcp_list_tools" => crate::routes::researchbot_mcp::execute_mcp_list_tools(state, bot_id, &args),
        "mcp_call_tool" => crate::routes::researchbot_mcp::execute_mcp_call_tool(state, bot_id, &args),
        "mcp_list_resources" => crate::routes::researchbot_mcp::execute_mcp_list_resources(state, bot_id, &args),
        "mcp_read_resource" => crate::routes::researchbot_mcp::execute_mcp_read_resource(state, bot_id, &args),
        n if crate::personal_agent::is_personal_agent_tool(n) => {
            crate::personal_agent::execute_personal_agent_tool(state, bot_id, n, &args)
        }
        _ => (false, format!("未知工具：{name}")),
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn run_autonomous_bot_turn(
    state: Arc<AppState>,
    cfg: AiProviderConfig,
    bot_id: String,
    bot_name: String,
    system_prompt: String,
    chat_kind: String,
    chat_id: String,
    part_id: String,
    user_prompt: String,
    work_dir: PathBuf,
    frozen_paths: Vec<String>,
    compute_node_id: Option<String>,
) -> (String, String, Vec<Value>, u128) {
    run_autonomous_bot_turn_with_work(
        state, cfg, bot_id, bot_name, system_prompt, chat_kind, chat_id, part_id, user_prompt,
        work_dir, frozen_paths, compute_node_id, None,
    )
    .await
}

#[derive(Debug, Clone)]
pub struct LiveMessageTarget {
    pub id: String,
    pub seq: i64,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct BotTurnOutput {
    pub content: String,
    pub thinking: String,
    pub traces: Vec<Value>,
    pub timeline: Vec<Value>,
    pub elapsed_ms: u128,
}

/// 严格按时间顺序记录智能体单轮中的思考、中间进度回复与工具调用，
/// 彻底防止“下一轮思考或工具调用开始时，上一轮模型的进度回复消失”。
#[derive(Debug, Default)]
pub(crate) struct TimelineBuilder {
    committed: Vec<Value>,
    committed_texts: Vec<String>,
}

impl TimelineBuilder {
    pub(crate) fn push_thinking(&mut self, tag: &str, text: &str) {
        let t = text.trim();
        if t.is_empty() {
            return;
        }
        self.committed.push(json!({
            "id": format!("{tag}-think"),
            "kind": "thinking",
            "text": t,
            "active": false,
        }));
    }

    pub(crate) fn push_text(&mut self, tag: &str, text: &str, intermediate: bool) {
        let t = text.trim();
        if t.is_empty() {
            return;
        }
        self.committed.push(json!({
            "id": format!("{tag}-text"),
            "kind": "text",
            "text": t,
            "intermediate": intermediate,
        }));
        self.committed_texts.push(t.to_string());
    }

    pub(crate) fn upsert_tools(&mut self, tag: &str, step_traces: &[Value]) {
        if step_traces.is_empty() {
            return;
        }
        let id = format!("{tag}-tools");
        let seg = json!({
            "id": id,
            "kind": "tools",
            "traces": step_traces,
        });
        if let Some(pos) = self
            .committed
            .iter()
            .position(|v| v.get("id").and_then(|x| x.as_str()) == Some(id.as_str()))
        {
            self.committed[pos] = seg;
        } else {
            self.committed.push(seg);
        }
    }

    pub(crate) fn combined_content(&self, live_text: &str) -> String {
        let live = live_text.trim();
        if self.committed_texts.is_empty() {
            return live.to_string();
        }
        let mut out = self.committed_texts.join("\n\n");
        if !live.is_empty() {
            out.push_str("\n\n");
            out.push_str(live);
        }
        out
    }

    pub(crate) fn snapshot_live(
        &self,
        tag: &str,
        live_thinking: &str,
        live_content: &str,
    ) -> (Vec<Value>, String) {
        let mut segs = self.committed.clone();
        let lt = live_thinking.trim();
        let lc = live_content.trim();
        if !lt.is_empty() {
            segs.push(json!({
                "id": format!("{tag}-think"),
                "kind": "thinking",
                "text": lt,
                "active": lc.is_empty(),
            }));
        }
        if !lc.is_empty() {
            segs.push(json!({
                "id": format!("{tag}-text"),
                "kind": "text",
                "text": lc,
                "intermediate": false,
            }));
        }
        (segs, self.combined_content(live_content))
    }

    pub(crate) fn finish(&self) -> Vec<Value> {
        self.committed.clone()
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn run_autonomous_bot_turn_with_work(
    state: Arc<AppState>,
    cfg: AiProviderConfig,
    bot_id: String,
    bot_name: String,
    system_prompt: String,
    chat_kind: String,
    chat_id: String,
    part_id: String,
    user_prompt: String,
    work_dir: PathBuf,
    frozen_paths: Vec<String>,
    compute_node_id: Option<String>,
    work_id: Option<String>,
) -> (String, String, Vec<Value>, u128) {
    let out = run_autonomous_bot_turn_live(
        state, cfg, bot_id, bot_name, system_prompt, chat_kind, chat_id, part_id, user_prompt,
        work_dir, frozen_paths, compute_node_id, work_id, None,
    )
    .await;
    (out.content, out.thinking, out.traces, out.elapsed_ms)
}

#[allow(clippy::too_many_arguments)]
pub async fn run_autonomous_bot_turn_live(
    state: Arc<AppState>,
    cfg: AiProviderConfig,
    bot_id: String,
    bot_name: String,
    system_prompt: String,
    chat_kind: String,
    chat_id: String,
    part_id: String,
    user_prompt: String,
    work_dir: PathBuf,
    frozen_paths: Vec<String>,
    compute_node_id: Option<String>,
    work_id: Option<String>,
    live_target: Option<LiveMessageTarget>,
) -> BotTurnOutput {
    let started = Instant::now();
    let cancel = Arc::new(AtomicBool::new(false));
    let room_id_opt: Option<String> = if chat_kind == "group" {
        Some(chat_id.clone())
    } else {
        chat_id.split_once("::").map(|(gid, _)| gid.to_string())
    };
    let cancel_key = match &room_id_opt {
        Some(gid) => format!("{gid}::{bot_id}"),
        None => bot_id.clone(),
    };
    if let Ok(mut map) = state.bot_cancels.lock() {
        if let Some(prev) = map.insert(cancel_key.clone(), cancel.clone()) {
            prev.store(true, Ordering::Relaxed);
        }
        map.insert(bot_id.clone(), cancel.clone());
    }

    let compute_node = compute_node_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != "local")
        .and_then(|id| load_compute_node(&state, id));

    let mut tools = agent_tool_definitions();
    let slash_res = resolve_slash_directives(&state, &bot_id, &user_prompt);
    if slash_res.promote_mcp_tools {
        for tool_name in ["mcp_list_tools", "mcp_call_tool"] {
            let already_present = tools.iter().any(|t| {
                t.get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(|n| n.as_str())
                    == Some(tool_name)
            });
            if !already_present {
                if let Some(schema) = crate::agent_tools::tool_definition_by_name(tool_name) {
                    tools.push(schema);
                }
            }
        }
    }
    let skills_section =
        crate::routes::researchbot_skills::build_skills_prompt_section(&state, &bot_id);
    let deferred_tools_section = crate::agent_tools::deferred_catalog_prompt_summary();
    let mut full_system_prompt = crate::lab_prompt::build_lab_system_prompt(
        &bot_id,
        &bot_name,
        &system_prompt,
        &skills_section,
        &deferred_tools_section,
    );
    if !slash_res.prompt_addendum.is_empty() {
        full_system_prompt.push_str("\n\n");
        full_system_prompt.push_str(&slash_res.prompt_addendum);
    }
    let mut messages = vec![
        json!({ "role": "system", "content": full_system_prompt }),
    ];
    // 加载当前会话（chat_kind, chat_id, part_id）最近 16 条已完成消息作为多轮上下文
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT sender_kind, sender_name, content, COALESCE(attachments_json, '[]') FROM (
                SELECT seq, created_at, sender_kind, sender_name, content, attachments_json
                FROM researchbot_messages
                WHERE chat_kind = ?1 AND chat_id = ?2 AND part_id = ?3
                  AND status = 'done' AND content != '' AND sender_kind IN ('user', 'bot')
                ORDER BY seq DESC, created_at DESC LIMIT 16
             ) ORDER BY seq ASC, created_at ASC",
        ) {
            let mut history: Vec<(String, String, String, String)> = stmt
                .query_map(params![chat_kind, chat_id, part_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                })
                .ok()
                .map(|rows| rows.flatten().collect())
                .unwrap_or_default();
            if history.last().is_some_and(|(sk, _, c, att_raw)| {
                if sk != "user" {
                    return false;
                }
                if c.trim() == user_prompt.trim() || user_prompt.ends_with(c.trim()) {
                    return true;
                }
                let att_v: Value = serde_json::from_str(att_raw).unwrap_or_else(|_| json!([]));
                let enriched = crate::routes::researchbot::enrich_prompt_with_attachments(&state, c, &att_v, true);
                enriched.trim() == user_prompt.trim()
            }) {
                history.pop();
            }
            for (sk, sname, c, att_raw) in history {
                let role = if sk == "user" { "user" } else { "assistant" };
                let c_enriched = if role == "user" {
                    let att_v: Value = serde_json::from_str(&att_raw).unwrap_or_else(|_| json!([]));
                    crate::routes::researchbot::enrich_prompt_with_attachments(&state, &c, &att_v, false)
                } else {
                    c
                };
                let body = if role == "assistant" && chat_kind == "group" && !sname.is_empty() {
                    format!("[{sname}] {}", readx_ai::truncate_context_chars(&c_enriched, 3000))
                } else {
                    readx_ai::truncate_context_chars(&c_enriched, 3000)
                };
                messages.push(json!({ "role": role, "content": body }));
            }
        }
    }
    messages.push(json!({ "role": "user", "content": user_prompt }));
    let mut traces = Vec::new();
    let mut timeline = TimelineBuilder::default();
    let mut final_content = String::new();
    let mut final_reasoning = String::new();
    let mut total_in = 0i64;
    let mut total_out = 0i64;
    let session_key = format!("{chat_kind}:{chat_id}:{part_id}");

    let publish_work_activity = |doing_txt: &str| {
        let clipped = clip_island_text(doing_txt, 38);
        let ev = json!({
            "botId": bot_id,
            "chatKind": chat_kind,
            "chatId": chat_id,
            "partId": part_id,
            "roomId": room_id_opt.as_deref().unwrap_or(""),
            "workId": work_id.as_deref().unwrap_or(""),
            "sessionKey": session_key,
            "state": "work",
            "doing": clipped,
        });
        if let Ok(mut acts) = state.active_bot_activities.lock() {
            acts.insert(cancel_key.clone(), ev.clone());
        }
        state.publish_sse("activity", ev);
    };
    let clear_work_activity = || {
        if let Ok(mut map) = state.bot_cancels.lock() {
            map.remove(&cancel_key);
            map.remove(&bot_id);
        }
        if let Ok(mut acts) = state.active_bot_activities.lock() {
            acts.remove(&cancel_key);
            acts.remove(&bot_id);
        }
        state.publish_sse(
            "activity",
            json!({
                "botId": bot_id,
                "chatKind": chat_kind,
                "chatId": chat_id,
                "partId": part_id,
                "roomId": room_id_opt.as_deref().unwrap_or(""),
                "sessionKey": session_key,
                "state": "idle",
            }),
        );
    };

    let emit_live = |thinking_now: &str,
                     content_now: &str,
                     traces_now: &[Value],
                     timeline_now: &[Value],
                     persist_db: bool| {
        let Some(ref tgt) = live_target else { return };
        let elapsed_ms = started.elapsed().as_millis() as i64;
        if persist_db {
            let traces_json = serde_json::to_string(traces_now).unwrap_or_else(|_| "[]".into());
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "UPDATE researchbot_messages SET thinking=?1, content=?2, tool_calls_json=?3, duration_ms=?4 WHERE id=?5",
                    params![thinking_now, content_now, traces_json, elapsed_ms, tgt.id],
                );
                crate::state::save_message_timeline(&conn, &tgt.id, timeline_now);
            }
        }
        state.publish_sse(
            "message",
            json!({
                "id": tgt.id,
                "seq": tgt.seq,
                "chatKind": chat_kind,
                "chatId": chat_id,
                "partId": part_id,
                "senderKind": "bot",
                "senderId": bot_id,
                "senderName": bot_name,
                "workId": work_id.as_deref().unwrap_or(""),
                "thinking": thinking_now,
                "content": content_now,
                "toolCalls": traces_now,
                "timeline": timeline_now,
                "widgets": [],
                "attachments": [],
                "reactions": [],
                "usage": null,
                "status": "streaming",
                "durationMs": elapsed_ms,
                "createdAt": tgt.created_at,
            }),
        );
    };

    publish_work_activity("思考与规划中");

    // ACP CLI 引擎直通模式：切换引擎不清空 SQLite 历史，将历史上下文注入 CLI 单轮执行
    let is_acp = cfg.provider.eq_ignore_ascii_case("acp")
        || cfg.model.to_ascii_lowercase().starts_with("acp:");
    if is_acp {
        let driver = if cfg.model.to_ascii_lowercase().starts_with("acp:") {
            cfg.model[4..].trim().to_string()
        } else if !cfg.model.trim().is_empty() {
            cfg.model.trim().to_string()
        } else {
            "claude".to_string()
        };
        let mut acp_prompt = String::new();
        for msg in &messages {
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
            if !content.is_empty() {
                acp_prompt.push_str(&format!("[{role}]\n{content}\n\n"));
            }
        }
        let (ok, reply, elapsed_ms) = match crate::acp_driver::run_acp_cli_turn(&driver, &acp_prompt, &work_dir, Some(180)).await {
            Ok((out, ms)) => (true, out, ms),
            Err(e) => (false, format!("ACP CLI ({driver}) 执行失败：{e}"), started.elapsed().as_millis()),
        };
        let trace = json!({
            "id": format!("acp_{}", &Uuid::new_v4().simple().to_string()[..8]),
            "tool": "acp_run_cli",
            "label": format!("ACP CLI ({driver})"),
            "args": json!({ "driver": driver }).to_string(),
            "status": if ok { "ok" } else { "error" },
            "summary": reply.chars().take(160).collect::<String>(),
            "detail": reply.chars().take(2400).collect::<String>(),
            "elapsedMs": elapsed_ms as i64,
        });
        traces.push(trace.clone());
        timeline.upsert_tools("acp", &traces);
        timeline.push_text("acp", &reply, false);
        state.publish_sse("tool.call", json!({ "botId": bot_id, "trace": trace }));
        clear_work_activity();
        return BotTurnOutput {
            content: reply,
            thinking: String::new(),
            traces,
            timeline: timeline.finish(),
            elapsed_ms: started.elapsed().as_millis(),
        };
    }

    let role_tag = crate::routes::researchbot_lab::canonical_research_role(&bot_id, &bot_name, bot_id == "chief");
    let max_steps: usize = if bot_id == "butler" {
        99
    } else {
        match role_tag {
            "engineer" => 16,
            "critic" => 6,
            _ => 8,
        }
    };

    let mut stagnated = false;
    for step in 0..max_steps {
        if cancel.load(Ordering::Relaxed) {
            final_content = "已按用户指令停止当前智能体执行。".into();
            break;
        }
        let step_tag = format!("s{step}");
        let mut step_thinking = String::new();
        let mut step_content = String::new();
        let mut last_sse_emit: Option<Instant> = None;
        let mut last_db_emit: Option<Instant> = None;
        let turn = match state
            .ai_client
            .chat_with_tools_stream(&cfg, &messages, &tools, |c_delta, r_delta| {
                if cancel.load(Ordering::Relaxed) {
                    return;
                }
                if !r_delta.is_empty() {
                    step_thinking.push_str(r_delta);
                }
                if !c_delta.is_empty() {
                    step_content.push_str(c_delta);
                }
                let now = Instant::now();
                let should_sse = last_sse_emit
                    .map(|t| now.duration_since(t) >= Duration::from_millis(24))
                    .unwrap_or(true);
                if should_sse {
                    let should_db = last_db_emit
                        .map(|t| now.duration_since(t) >= Duration::from_millis(800))
                        .unwrap_or(false);
                    let combined_thinking = if final_reasoning.is_empty() {
                        step_thinking.as_str().to_string()
                    } else if step_thinking.is_empty() {
                        final_reasoning.clone()
                    } else {
                        format!("{final_reasoning}\n{step_thinking}")
                    };
                    let (live_tl, live_txt) =
                        timeline.snapshot_live(&step_tag, &step_thinking, &step_content);
                    emit_live(&combined_thinking, &live_txt, &traces, &live_tl, should_db);
                    last_sse_emit = Some(now);
                    if should_db {
                        last_db_emit = Some(now);
                    }
                }
            })
            .await
        {
            Ok(t) => t,
            Err(e) => {
                if cancel.load(Ordering::Relaxed) {
                    final_content = "已按用户指令停止当前智能体执行。".into();
                } else {
                    final_content = format!("模型调用失败：{e}");
                }
                timeline.push_text(&step_tag, &final_content, false);
                break;
            }
        };
        if cancel.load(Ordering::Relaxed) {
            final_content = "已按用户指令停止当前智能体执行。".into();
            timeline.push_text(&step_tag, &final_content, false);
            break;
        }
        total_in += turn.prompt_tokens;
        total_out += turn.completion_tokens;
        if !turn.reasoning.is_empty() {
            if !final_reasoning.is_empty() {
                final_reasoning.push('\n');
            }
            final_reasoning.push_str(&turn.reasoning);
            timeline.push_thinking(&step_tag, &turn.reasoning);
        }
        if turn.tool_calls.is_empty() {
            timeline.push_text(&step_tag, &turn.content, false);
            final_content = timeline.combined_content("");
            let tl_now = timeline.finish();
            emit_live(&final_reasoning, &final_content, &traces, &tl_now, true);
            break;
        }
        // 完整保留本轮工具调用前模型的中间进度回复，后续思考与工具调用将紧接在其下方展开，绝不覆盖或消失
        if !turn.content.trim().is_empty() {
            timeline.push_text(&step_tag, &turn.content, true);
        }
        let persisted_content = timeline.combined_content("");
        let tl_now = timeline.finish();
        emit_live(&final_reasoning, &persisted_content, &traces, &tl_now, true);
        let assistant_tcs: Vec<Value> = turn
            .tool_calls
            .iter()
            .map(|tc| json!({ "id": tc.id, "type": "function", "function": { "name": tc.name, "arguments": tc.arguments } }))
            .collect();
        messages.push(json!({ "role": "assistant", "content": turn.content, "tool_calls": assistant_tcs }));

        let mut step_traces: Vec<Value> = Vec::new();
        for tc in turn.tool_calls {
            if cancel.load(Ordering::Relaxed) {
                final_content = "已按用户指令停止当前智能体执行。".into();
                timeline.push_text(&format!("{step_tag}-cancel"), &final_content, false);
                break;
            }
            // 3 步停滞自动检测（防止相同工具调用死循环）
            if let Some(ref wid) = work_id {
                let sig = format!("{}:{}", tc.name, tc.arguments.chars().take(80).collect::<String>());
                if let Ok(conn) = state.db_lock() {
                    if crate::routes::researchbot_lab::record_work_progress(&conn, wid, &sig) {
                        stagnated = true;
                        final_content = format!("检测到连续 3 步重复调用 `{}` 无新进展，已自动暂停任务等待用户决策。", tc.name);
                        timeline.push_text(&format!("{step_tag}-stagnate"), &final_content, false);
                        break;
                    }
                }
            }
            let t0 = Instant::now();
            let doing_label = format_live_doing_label(&tc.name, &tc.arguments, step);
            publish_work_activity(&doing_label);
            let tool_label = clip_island_text(&doing_label, 42);
            let running_idx = traces.len();
            let step_running_idx = step_traces.len();
            let running_trace = json!({
                "id": tc.id, "tool": tc.name, "label": tool_label, "args": tc.arguments,
                "status": "running",
                "summary": "执行中…",
                "detail": "",
                "elapsedMs": 0,
            });
            traces.push(running_trace.clone());
            step_traces.push(running_trace);
            timeline.upsert_tools(&step_tag, &step_traces);
            let cur_content = timeline.combined_content("");
            let tl_now = timeline.finish();
            emit_live(&final_reasoning, &cur_content, &traces, &tl_now, true);

            let st_c = state.clone();
            let bid_c = bot_id.clone();
            let ck_c = chat_kind.clone();
            let cid_c = chat_id.clone();
            let wid_c = work_id.clone();
            let wd_c = work_dir.clone();
            let fr_c = frozen_paths.clone();
            let cn_c = compute_node.clone();
            let tname = tc.name.clone();
            let targs = tc.arguments.clone();
            let turn_id_s = format!("step-{step}");
            let idem_key = if crate::tool_idempotency::is_side_effect_tool(&tname) {
                Some(crate::tool_idempotency::tool_call_idempotency_key(&session_key, &turn_id_s, &tc.id))
            } else {
                None
            };
            let cached_idem = idem_key.as_ref().and_then(|k| {
                st_c.db_lock().ok().and_then(|conn| crate::tool_idempotency::lookup_idempotent_result(&conn, k))
            });
            let (ok, output) = if let Some(hit) = cached_idem {
                hit
            } else {
                let res = tokio::task::spawn_blocking(move || {
                    execute_agent_tool(&st_c, &bid_c, &ck_c, &cid_c, wid_c.as_deref(), &wd_c, &fr_c, cn_c.as_ref(), &tname, &targs)
                })
                .await
                .unwrap_or((false, "工具执行线程异常".into()));
                if let Some(ref k) = idem_key {
                    if let Ok(conn) = state.db_lock() {
                        crate::tool_idempotency::store_idempotent_result(&conn, k, &tc.name, res.0, &res.1);
                    }
                }
                res
            };

            let elapsed = t0.elapsed().as_millis() as i64;
            let trace = json!({
                "id": tc.id, "tool": tc.name, "label": tool_label, "args": tc.arguments,
                "status": if ok { "ok" } else { "error" },
                "summary": output.chars().take(160).collect::<String>(),
                "detail": output.chars().take(2400).collect::<String>(),
                "elapsedMs": elapsed,
            });
            traces[running_idx] = trace.clone();
            step_traces[step_running_idx] = trace.clone();
            timeline.upsert_tools(&step_tag, &step_traces);
            state.publish_sse("tool.call", json!({ "botId": bot_id, "trace": trace }));
            let cur_content = timeline.combined_content("");
            let tl_now = timeline.finish();
            emit_live(&final_reasoning, &cur_content, &traces, &tl_now, true);
            messages.push(json!({
                "role": "tool", "tool_call_id": tc.id,
                "content": readx_ai::truncate_context_chars(&output, 6000),
            }));
        }
        if stagnated || cancel.load(Ordering::Relaxed) {
            break;
        }
    }

    // 工具循环结束或达到步数上限时若仍未生成最终结论，强制以无工具模式汇总一次，保留所有中间进度消息。
    if !cancel.load(Ordering::Relaxed)
        && !stagnated
        && final_content.trim().is_empty()
        && !traces.is_empty()
    {
        publish_work_activity("汇总最终答复中");
        let mut synth_messages = messages.clone();
        synth_messages.push(json!({
            "role": "user",
            "content": "以上工具已执行完毕。请不要再调用任何工具，直接根据上述工具返回结果，用清晰简洁的中文完整回答用户的原始问题；如未查到相关内容或有工具报错，请明确说明原因。",
        }));
        let mut synth_thinking = String::new();
        let mut synth_content = String::new();
        let mut last_sse_emit: Option<Instant> = None;
        let mut last_db_emit: Option<Instant> = None;
        if let Ok(synth_turn) = state
            .ai_client
            .chat_with_tools_stream(&cfg, &synth_messages, &[], |c_delta, r_delta| {
                if cancel.load(Ordering::Relaxed) {
                    return;
                }
                if !r_delta.is_empty() {
                    synth_thinking.push_str(r_delta);
                }
                if !c_delta.is_empty() {
                    synth_content.push_str(c_delta);
                }
                let now = Instant::now();
                let should_sse = last_sse_emit
                    .map(|t| now.duration_since(t) >= Duration::from_millis(24))
                    .unwrap_or(true);
                if should_sse {
                    let should_db = last_db_emit
                        .map(|t| now.duration_since(t) >= Duration::from_millis(800))
                        .unwrap_or(false);
                    let combined_thinking = if final_reasoning.is_empty() {
                        synth_thinking.as_str().to_string()
                    } else if synth_thinking.is_empty() {
                        final_reasoning.clone()
                    } else {
                        format!("{final_reasoning}\n{synth_thinking}")
                    };
                    let (live_tl, live_txt) =
                        timeline.snapshot_live("synth", &synth_thinking, &synth_content);
                    emit_live(&combined_thinking, &live_txt, &traces, &live_tl, should_db);
                    last_sse_emit = Some(now);
                    if should_db {
                        last_db_emit = Some(now);
                    }
                }
            })
            .await
        {
            total_in += synth_turn.prompt_tokens;
            total_out += synth_turn.completion_tokens;
            if !synth_turn.reasoning.is_empty() {
                if !final_reasoning.is_empty() {
                    final_reasoning.push('\n');
                }
                final_reasoning.push_str(&synth_turn.reasoning);
                timeline.push_thinking("synth", &synth_turn.reasoning);
            }
            if !synth_turn.content.trim().is_empty() {
                timeline.push_text("synth", &synth_turn.content, false);
            }
            final_content = timeline.combined_content("");
            let tl_now = timeline.finish();
            emit_live(&final_reasoning, &final_content, &traces, &tl_now, true);
        }
    }

    if final_content.trim().is_empty() {
        let fallback_msg = format!("{} 已完成 {} 次工具调用，但模型未返回总结文本。请展开上方工具调用记录查看结果。", bot_name, traces.len());
        timeline.push_text("fallback", &fallback_msg, false);
        final_content = timeline.combined_content("");
    }

    // 独立 FinishCheck 完成度核验（仅在执行了工具且非取消/停滞/安静/失败回合触发，最多自动续跑 1 次）
    if !cancel.load(Ordering::Relaxed)
        && !stagnated
        && !traces.is_empty()
        && !final_content.starts_with("模型调用失败：")
        && !crate::channel_coord::is_quiet_turn(&final_content, &traces)
    {
        let fc = crate::finish_check::run_finish_check(&state, &cfg, &user_prompt, &final_content, &traces).await;
        if fc.verdict == "continue" {
            if let Some(missing) = fc.missing.as_deref() {
                state.publish_sse(
                    "finish_check.continue",
                    json!({ "botId": bot_id, "sessionKey": session_key, "missing": missing }),
                );
                messages.push(json!({ "role": "assistant", "content": final_content }));
                messages.push(json!({
                    "role": "user",
                    "content": format!("[FinishCheck] 仍缺少：{missing}。请立即补齐并给出最终结论；若无法完成请说明原因。"),
                }));
                let mut cont_thinking = String::new();
                let mut cont_content = String::new();
                let mut last_sse_emit: Option<Instant> = None;
                let mut last_db_emit: Option<Instant> = None;
                if let Ok(cont_turn) = state
                    .ai_client
                    .chat_with_tools_stream(&cfg, &messages, &tools, |c_delta, r_delta| {
                        if cancel.load(Ordering::Relaxed) {
                            return;
                        }
                        if !r_delta.is_empty() {
                            cont_thinking.push_str(r_delta);
                        }
                        if !c_delta.is_empty() {
                            cont_content.push_str(c_delta);
                        }
                        if r_delta.is_empty() && c_delta.is_empty() {
                            return;
                        }
                        let now = Instant::now();
                        let should_sse = last_sse_emit
                            .map(|t| now.duration_since(t) >= Duration::from_millis(24))
                            .unwrap_or(true);
                        if should_sse {
                            let should_db = last_db_emit
                                .map(|t| now.duration_since(t) >= Duration::from_millis(800))
                                .unwrap_or(false);
                            let combined_thinking = if final_reasoning.is_empty() {
                                cont_thinking.clone()
                            } else if cont_thinking.is_empty() {
                                final_reasoning.clone()
                            } else {
                                format!("{final_reasoning}\n{cont_thinking}")
                            };
                            let (live_tl, live_txt) =
                                timeline.snapshot_live("fc", &cont_thinking, &cont_content);
                            emit_live(&combined_thinking, &live_txt, &traces, &live_tl, should_db);
                            last_sse_emit = Some(now);
                            if should_db {
                                last_db_emit = Some(now);
                            }
                        }
                    })
                    .await
                {
                    total_in += cont_turn.prompt_tokens;
                    total_out += cont_turn.completion_tokens;
                    if !cont_turn.reasoning.is_empty() {
                        if !final_reasoning.is_empty() {
                            final_reasoning.push('\n');
                        }
                        final_reasoning.push_str(&cont_turn.reasoning);
                        timeline.push_thinking("fc", &cont_turn.reasoning);
                    }
                    if cont_turn.tool_calls.is_empty() {
                        if !cont_turn.content.trim().is_empty() {
                            timeline.push_text("fc", &cont_turn.content, false);
                            final_content = timeline.combined_content("");
                            let tl_now = timeline.finish();
                            emit_live(&final_reasoning, &final_content, &traces, &tl_now, true);
                        }
                    } else if !cancel.load(Ordering::Relaxed) {
                        if !cont_turn.content.trim().is_empty() {
                            timeline.push_text("fc", &cont_turn.content, true);
                        }
                        let assistant_tcs: Vec<Value> = cont_turn
                            .tool_calls
                            .iter()
                            .map(|tc| {
                                json!({
                                    "id": tc.id,
                                    "type": "function",
                                    "function": { "name": tc.name, "arguments": tc.arguments }
                                })
                            })
                            .collect();
                        messages.push(json!({
                            "role": "assistant",
                            "content": if cont_turn.content.is_empty() { Value::Null } else { Value::String(cont_turn.content.clone()) },
                            "tool_calls": assistant_tcs,
                        }));
                        let mut fc_step_traces: Vec<Value> = Vec::new();
                        for tc in &cont_turn.tool_calls {
                            if cancel.load(Ordering::Relaxed) {
                                break;
                            }
                            let t0 = Instant::now();
                            let doing_label = format_live_doing_label(&tc.name, &tc.arguments, max_steps);
                            publish_work_activity(&doing_label);
                            let tool_label = clip_island_text(&doing_label, 42);
                            let running_idx = traces.len();
                            let fc_idx = fc_step_traces.len();
                            let running_trace = json!({
                                "id": tc.id, "tool": tc.name, "label": tool_label, "args": tc.arguments,
                                "status": "running", "summary": "执行中…", "detail": "", "elapsedMs": 0,
                            });
                            traces.push(running_trace.clone());
                            fc_step_traces.push(running_trace);
                            timeline.upsert_tools("fc", &fc_step_traces);
                            let cur_content = timeline.combined_content("");
                            let tl_now = timeline.finish();
                            emit_live(&final_reasoning, &cur_content, &traces, &tl_now, true);

                            let st_c = state.clone();
                            let bid_c = bot_id.clone();
                            let ck_c = chat_kind.clone();
                            let cid_c = chat_id.clone();
                            let wid_c = work_id.clone();
                            let wd_c = work_dir.clone();
                            let fr_c = frozen_paths.clone();
                            let cn_c = compute_node.clone();
                            let tname = tc.name.clone();
                            let targs = tc.arguments.clone();
                            let (ok, output) = tokio::task::spawn_blocking(move || {
                                execute_agent_tool(&st_c, &bid_c, &ck_c, &cid_c, wid_c.as_deref(), &wd_c, &fr_c, cn_c.as_ref(), &tname, &targs)
                            })
                            .await
                            .unwrap_or((false, "工具执行线程异常".into()));

                            let elapsed = t0.elapsed().as_millis() as i64;
                            let trace = json!({
                                "id": tc.id, "tool": tc.name, "label": tool_label, "args": tc.arguments,
                                "status": if ok { "ok" } else { "error" },
                                "summary": output.chars().take(160).collect::<String>(),
                                "detail": output.chars().take(2400).collect::<String>(),
                                "elapsedMs": elapsed,
                            });
                            traces[running_idx] = trace.clone();
                            fc_step_traces[fc_idx] = trace.clone();
                            timeline.upsert_tools("fc", &fc_step_traces);
                            state.publish_sse("tool.call", json!({ "botId": bot_id, "trace": trace }));
                            let cur_content = timeline.combined_content("");
                            let tl_now = timeline.finish();
                            emit_live(&final_reasoning, &cur_content, &traces, &tl_now, true);
                            messages.push(json!({
                                "role": "tool", "tool_call_id": tc.id,
                                "content": readx_ai::truncate_context_chars(&output, 6000),
                            }));
                        }
                        if !cancel.load(Ordering::Relaxed) {
                            publish_work_activity("汇总最终答复中");
                            messages.push(json!({
                                "role": "user",
                                "content": "补充核查工具已执行完毕，请不要再调用工具，直接输出完整最终结论。",
                            }));
                            let mut fin_thinking = String::new();
                            let mut fin_content = String::new();
                            let mut fin_sse: Option<Instant> = None;
                            if let Ok(fin_turn) = state
                                .ai_client
                                .chat_with_tools_stream(&cfg, &messages, &[], |c_delta, r_delta| {
                                    if cancel.load(Ordering::Relaxed) {
                                        return;
                                    }
                                    if !r_delta.is_empty() {
                                        fin_thinking.push_str(r_delta);
                                    }
                                    if !c_delta.is_empty() {
                                        fin_content.push_str(c_delta);
                                    }
                                    if c_delta.is_empty() && r_delta.is_empty() {
                                        return;
                                    }
                                    let now = Instant::now();
                                    if fin_sse.map(|t| now.duration_since(t) >= Duration::from_millis(24)).unwrap_or(true) {
                                        let (live_tl, live_txt) =
                                            timeline.snapshot_live("fc-fin", &fin_thinking, &fin_content);
                                        emit_live(&final_reasoning, &live_txt, &traces, &live_tl, false);
                                        fin_sse = Some(now);
                                    }
                                })
                                .await
                            {
                                total_in += fin_turn.prompt_tokens;
                                total_out += fin_turn.completion_tokens;
                                if !fin_turn.reasoning.is_empty() {
                                    if !final_reasoning.is_empty() {
                                        final_reasoning.push('\n');
                                    }
                                    final_reasoning.push_str(&fin_turn.reasoning);
                                    timeline.push_thinking("fc-fin", &fin_turn.reasoning);
                                }
                                if !fin_turn.content.trim().is_empty() {
                                    timeline.push_text("fc-fin", &fin_turn.content, false);
                                    final_content = timeline.combined_content("");
                                    let tl_now = timeline.finish();
                                    emit_live(&final_reasoning, &final_content, &traces, &tl_now, true);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if total_in > 0 || total_out > 0 {
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "INSERT INTO researchbot_usage(id, bot_id, room_id, provider, model, input_tokens, cache_read_tokens, output_tokens, calls, created_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, 1, ?8)",
                params![Uuid::new_v4().to_string(), bot_id, chat_id, cfg.provider, cfg.model, total_in, total_out, now_iso()],
            );
        }
    }
    clear_work_activity();

    // 触发后台预压缩（65% 水位 / 90% TTL 到期）与记忆复盘游标推进（每 20 轮自动复盘）
    crate::compaction::observe_after_turn(
        state.clone(),
        bot_id.clone(),
        chat_kind.clone(),
        chat_id.clone(),
        part_id.clone(),
        session_key.clone(),
        None,
    );
    let should_review = state
        .db_lock()
        .ok()
        .map(|c| crate::memory_review::record_turn_for_review(&c, &session_key, &bot_id).1)
        .unwrap_or(false);
    if should_review {
        let st_rev = state.clone();
        let bid_rev = bot_id.clone();
        let ck_rev = chat_kind.clone();
        let cid_rev = chat_id.clone();
        let pid_rev = part_id.clone();
        let sk_rev = session_key.clone();
        tokio::spawn(async move {
            let _ = crate::memory_review::run_memory_review_session(
                st_rev, &bid_rev, &ck_rev, &cid_rev, &pid_rev, &sk_rev,
            )
            .await;
        });
    }
    BotTurnOutput {
        content: final_content,
        thinking: final_reasoning,
        traces,
        timeline: timeline.finish(),
        elapsed_ms: started.elapsed().as_millis(),
    }
}

pub fn spawn_schedule_runner(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(30));
        loop {
            ticker.tick().await;
            let now = chrono::Utc::now();
            let now_str = now.to_rfc3339();
            let due: Vec<(String, String, String, String, i64, String)> = {
                let Ok(conn) = state.db_lock() else { continue };
                let Ok(mut stmt) = conn.prepare(
                    "SELECT id, target_kind, target_id, prompt, interval_sec, COALESCE(check_script, '') FROM researchbot_schedules
                     WHERE active = 1 AND (next_run_at = '' OR next_run_at <= ?1)",
                ) else { continue };
                stmt.query_map(params![now_str], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
                    .ok()
                    .map(|it| it.flatten().collect())
                    .unwrap_or_default()
            };
            for (sched_id, target_kind, target_id, prompt, interval_sec, check_script) in due {
                let next_at = (now + chrono::Duration::seconds(interval_sec.max(60))).to_rfc3339();
                if let Ok(conn) = state.db_lock() {
                    let _ = conn.execute(
                        "UPDATE researchbot_schedules SET last_run_at = ?1, next_run_at = ?2, last_status = 'running', updated_at = ?1 WHERE id = ?3",
                        params![now_str, next_at, sched_id],
                    );
                }
                let st = state.clone();
                let scheduled_for = now_str.clone();
                tokio::spawn(async move {
                    let wd = st.cfg.data_root.clone();
                    let mut effective_prompt = prompt;
                    if !check_script.trim().is_empty() {
                        match crate::check_script::run_check_script(&wd, &check_script, &target_id, &sched_id, &scheduled_for).await {
                            Ok(crate::check_script::CheckScriptOutcome::Skip { reason }) => {
                                let ts = now_iso();
                                if let Ok(conn) = st.db_lock() {
                                    let _ = conn.execute(
                                        "UPDATE researchbot_schedules SET last_status = 'skipped_check', updated_at = ?1 WHERE id = ?2",
                                        params![ts, sched_id],
                                    );
                                }
                                st.publish_sse(
                                    "schedule.skipped",
                                    json!({ "scheduleId": sched_id, "reason": reason, "at": ts }),
                                );
                                return;
                            }
                            Ok(crate::check_script::CheckScriptOutcome::Wake { output }) if !output.trim().is_empty() => {
                                effective_prompt = format!("{effective_prompt}\n\n[CheckScript 输出]\n{}", readx_ai::truncate_context_chars(&output, 4000));
                            }
                            Err(e) => {
                                effective_prompt = format!("{effective_prompt}\n\n[CheckScript 异常]\n{e}");
                            }
                            _ => {}
                        }
                    }
                    let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&st, Some(&target_id));
                    if !readx_ai::is_config_ready(&cfg) {
                        if let Ok(conn) = st.db_lock() {
                            let _ = conn.execute(
                                "UPDATE researchbot_schedules SET last_status = 'skipped_no_key', updated_at = ?1 WHERE id = ?2",
                                params![now_iso(), sched_id],
                            );
                        }
                        return;
                    }
                    let part_id = crate::routes::researchbot::resolve_chat_part_id(
                        &st,
                        &target_kind,
                        &target_id,
                        None,
                    );
                    let turn_out = run_autonomous_bot_turn_live(
                        st.clone(), cfg, target_id.clone(), target_id.clone(),
                        crate::lab_prompt::build_lab_schedule_prompt(),
                        target_kind.clone(), target_id.clone(), part_id.clone(),
                        effective_prompt, wd, vec![], None, None, None,
                    ).await;
                    let reply = turn_out.content;
                    let reasoning = turn_out.thinking;
                    let traces = turn_out.traces;
                    let tl = turn_out.timeline;
                    let ms = turn_out.elapsed_ms;
                    let msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
                    let created = now_iso();
                    let seq: i64 = st
                        .db_lock()
                        .ok()
                        .and_then(|c| {
                            c.query_row(
                                "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind=?1 AND chat_id=?2",
                                params![target_kind, target_id],
                                |r| r.get(0),
                            )
                            .ok()
                        })
                        .unwrap_or(1);
                    let quiet = crate::channel_coord::is_quiet_turn(&reply, &traces);
                    let status = if reply.starts_with("模型调用失败：") {
                        "error"
                    } else if quiet {
                        "quiet"
                    } else {
                        "done"
                    };
                    if let Ok(conn) = st.db_lock() {
                        if !quiet {
                            let _ = conn.execute(
                                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, thinking, content, tool_calls_json, status, duration_ms, created_at)
                                 VALUES(?1, ?2, ?3, ?4, ?5, 'bot', ?4, ?4, ?6, ?7, ?8, ?9, ?10, ?11)",
                                params![msg_id, seq, target_kind, target_id, part_id, reasoning, reply, serde_json::to_string(&traces).unwrap_or_else(|_| "[]".into()), status, ms as i64, created],
                            );
                            crate::state::save_message_timeline(&conn, &msg_id, &tl);
                        }
                        let _ = conn.execute(
                            "UPDATE researchbot_schedules SET last_status = ?1, updated_at = ?2 WHERE id = ?3",
                            params![status, created, sched_id],
                        );
                    }
                    if !quiet {
                        st.publish_sse(
                            "message",
                            json!({
                                "id": msg_id, "seq": seq, "chatKind": target_kind, "chatId": target_id, "partId": part_id,
                                "senderKind": "bot", "senderId": target_id, "senderName": target_id,
                                "thinking": reasoning, "content": reply, "toolCalls": traces, "timeline": tl, "widgets": [],
                                "attachments": [], "reactions": [], "usage": null, "status": status,
                                "quiet": false,
                                "durationMs": ms as i64, "createdAt": created,
                            }),
                        );
                    } else {
                        st.publish_sse(
                            "schedule.quiet",
                            json!({ "scheduleId": sched_id, "targetKind": target_kind, "targetId": target_id, "quiet": true, "at": created }),
                        );
                    }
                });
            }
        }
    });
}

pub async fn schedules_save(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let id = body.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()).map(str::to_string).unwrap_or_else(|| format!("sched-{}", Uuid::new_v4().simple()));
    let target_kind = if body.get("targetKind").and_then(|v| v.as_str()) == Some("group") { "group" } else { "bot" };
    let target_id = body.get("targetId").and_then(|v| v.as_str()).unwrap_or("chief");
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("定时任务");
    let prompt = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
    let rrule = body.get("rrule").and_then(|v| v.as_str()).unwrap_or("");
    let interval_sec = body.get("intervalSec").and_then(|v| v.as_i64()).unwrap_or(3600).max(60);
    let check_script = body.get("checkScript").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if !check_script.is_empty() && !crate::check_script::is_valid_check_script_name(&check_script) {
        return api_err(StatusCode::BAD_REQUEST, "checkScript 只允许纯文件名").into_response();
    }
    let active = if body.get("active").and_then(|v| v.as_bool()).unwrap_or(true) { 1 } else { 0 };
    let now = chrono::Utc::now();
    let now_s = now.to_rfc3339();
    let next_at = (now + chrono::Duration::seconds(interval_sec)).to_rfc3339();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_schedules(id, target_kind, target_id, title, prompt, rrule, interval_sec, next_run_at, active, created_at, updated_at, check_script)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title, prompt=excluded.prompt, rrule=excluded.rrule, interval_sec=excluded.interval_sec, active=excluded.active, check_script=excluded.check_script, updated_at=excluded.updated_at",
            params![id, target_kind, target_id, title, prompt, rrule, interval_sec, next_at, active, now_s, check_script],
        );
    }
    Json(json!({ "ok": true, "id": id, "snapshot": build_roster_snapshot(&state) })).into_response()
}

pub async fn schedules_delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("DELETE FROM researchbot_schedules WHERE id = ?1", params![id]);
    }
    Json(json!({ "ok": true, "snapshot": build_roster_snapshot(&state) }))
}

pub async fn group_preflight(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let node_id = body
        .get("computeNodeId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local")
        .to_string();
    let path_mode = body
        .get("pathMode")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("local_only")
        .to_string();
    let local_dir = body
        .get("workDir")
        .or_else(|| body.get("repoPath"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let remote_dir = body
        .get("remoteRepoPath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if node_id != "local" {
        let Some(node) = load_compute_node(&state, &node_id).or_else(|| resolve_ssh_node(&state, &node_id)) else {
            return Json(json!({
                "ok": false,
                "isGitRepo": false,
                "error": format!("未找到算力节点: {node_id}"),
                "checks": [
                    { "key": "node", "label": "算力节点", "status": "error", "message": format!("节点 `{node_id}` 不存在") }
                ]
            }));
        };
        if node.kind == "remote_ssh" && !node.host.trim().is_empty() {
            let n_clone = node.clone();
            let rdir = remote_dir.clone();
            let pmode = path_mode.clone();
            let res = tokio::task::spawn_blocking(move || {
                let hw = probe_remote_ssh_hardware_sync(&n_clone);
                let ssh_ok = hw["ok"].as_bool().unwrap_or(false);
                let mut checks = Vec::new();
                checks.push(json!({
                    "key": "ssh",
                    "label": "SSH 算力连通",
                    "status": if ssh_ok { "ok" } else { "error" },
                    "message": if ssh_ok {
                        format!("{} ({}) · {}", n_clone.name, n_clone.host, hw["summary"].as_str().unwrap_or("已连接"))
                    } else {
                        hw["error"].as_str().unwrap_or("SSH 连接失败").to_string()
                    }
                }));

                let mut is_git = false;
                let mut dir_ok = true;
                let mut inferred_train = String::new();
                if pmode == "remote_direct" || pmode == "local_sync_remote" {
                    if rdir.is_empty() {
                        dir_ok = false;
                        checks.push(json!({
                            "key": "remote_dir",
                            "label": "远端项目路径",
                            "status": "error",
                            "message": "请填写远端服务器项目绝对路径（如 /home/user/project 或 /data/experiments）"
                        }));
                    } else if ssh_ok {
                        let qdir = shell_quote_single(&rdir);
                        let check_cmd = format!(
                            "if [ -d {qdir} ]; then echo DIR_OK=1; \
                             if git -C {qdir} rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo GIT_OK=1; fi; \
                             for f in train.py main.py run.py training/train_val_best.py; do if [ -f {qdir}/\"$f\" ]; then echo ENTRY=\"$f\"; break; fi; done; \
                             else echo DIR_OK=0; fi"
                        );
                        if let Ok((0, out, _, _)) = run_ssh_command(&n_clone, &check_cmd) {
                            let exists = out.lines().any(|l| l.trim() == "DIR_OK=1");
                            is_git = out.lines().any(|l| l.trim() == "GIT_OK=1");
                            for l in out.lines() {
                                if let Some(ent) = l.trim().strip_prefix("ENTRY=") {
                                    inferred_train = format!("python3 {ent}");
                                }
                            }
                            if exists {
                                checks.push(json!({
                                    "key": "remote_dir",
                                    "label": "远端项目路径",
                                    "status": "ok",
                                    "message": rdir
                                }));
                                checks.push(json!({
                                    "key": "git",
                                    "label": "Git 仓库状态",
                                    "status": if is_git { "ok" } else { "warn" },
                                    "message": if is_git { "远端有效 Git 仓库" } else { "非 Git 仓库（仍可直接运行实验）" }
                                }));
                            } else if pmode == "local_sync_remote" {
                                checks.push(json!({
                                    "key": "remote_dir",
                                    "label": "远端同步目录",
                                    "status": "warn",
                                    "message": format!("{rdir}（尚未创建，同步时将自动初始化）")
                                }));
                            } else {
                                dir_ok = false;
                                checks.push(json!({
                                    "key": "remote_dir",
                                    "label": "远端项目路径",
                                    "status": "error",
                                    "message": format!("远端目录不存在：{rdir}")
                                }));
                            }
                        }
                    }
                }
                (ssh_ok && dir_ok, is_git, inferred_train, hw)
            })
            .await;

            if let Ok((all_ok, is_git, inferred_train, hw)) = res {
                let now = now_iso();
                if hw["ok"].as_bool().unwrap_or(false) {
                    if let Ok(conn) = state.db_lock() {
                        let _ = conn.execute(
                            "UPDATE researchbot_compute_nodes SET last_hardware_json = ?1, last_probed_at = ?2, updated_at = ?2 WHERE id = ?3",
                            params![serde_json::to_string(&hw).unwrap_or_else(|_| "{}".into()), now, node.id],
                        );
                    }
                }
                let checks_val = {
                    let mut list = vec![json!({
                        "key": "ssh",
                        "label": "SSH 算力连通",
                        "status": if hw["ok"].as_bool().unwrap_or(false) { "ok" } else { "error" },
                        "message": if hw["ok"].as_bool().unwrap_or(false) {
                            format!("{} ({}) · {}", node.name, node.host, hw["summary"].as_str().unwrap_or("已就绪"))
                        } else {
                            hw["error"].as_str().unwrap_or("SSH 连接失败").to_string()
                        }
                    })];
                    if path_mode == "remote_direct" || path_mode == "local_sync_remote" {
                        list.push(json!({
                            "key": "remote_dir",
                            "label": "远端项目路径",
                            "status": if all_ok { "ok" } else { "error" },
                            "message": if remote_dir.is_empty() { "未填写远端路径".to_string() } else { remote_dir.clone() }
                        }));
                        if all_ok {
                            list.push(json!({
                                "key": "git",
                                "label": "Git 仓库状态",
                                "status": if is_git { "ok" } else { "warn" },
                                "message": if is_git { "远端有效 Git 仓库" } else { "非 Git 仓库（可直接执行命令）" }
                            }));
                        }
                    }
                    list
                };
                return Json(json!({
                    "ok": all_ok,
                    "isGitRepo": is_git,
                    "computeTier": hw["tier"].as_str().unwrap_or("ssh-remote-cuda"),
                    "hardware": hw,
                    "inferredTrainCmd": if inferred_train.is_empty() { Value::Null } else { json!(inferred_train) },
                    "checks": checks_val,
                }));
            }
        }
    }

    // 本机节点或无目录纯调研模式
    let need_local_dir = path_mode != "none" && !local_dir.is_empty();
    let dir_ok = if path_mode == "none" || local_dir.is_empty() {
        true
    } else {
        StdPath::new(&local_dir).is_dir()
    };
    let is_git = need_local_dir && dir_ok && readx_lab::inspect_git_diff_stats(StdPath::new(&local_dir)).is_repo;
    let hw = tokio::task::spawn_blocking(probe_local_hardware)
        .await
        .unwrap_or_else(|_| json!({ "ok": true, "tier": "cpu-only" }));

    Json(json!({
        "ok": dir_ok,
        "isGitRepo": is_git,
        "computeTier": hw["tier"].as_str().unwrap_or("cpu-only"),
        "hardware": hw,
        "checks": [
            {
                "key": "workdir",
                "label": "工作区目录",
                "status": if dir_ok { "ok" } else { "error" },
                "message": if path_mode == "none" {
                    "纯文献调研模式（无需绑定代码目录）".to_string()
                } else if local_dir.is_empty() {
                    "使用默认课题沙箱目录".to_string()
                } else if dir_ok {
                    local_dir
                } else {
                    format!("目录不存在：{local_dir}")
                }
            },
            {
                "key": "git",
                "label": "Git 仓库状态",
                "status": if is_git { "ok" } else { "warn" },
                "message": if is_git { "有效 Git 仓库" } else { "非 Git 仓库或使用默认沙箱" }
            },
            {
                "key": "node",
                "label": "本机算力",
                "status": "ok",
                "message": hw["summary"].as_str().unwrap_or("本机算力就绪")
            }
        ]
    }))
}

pub async fn group_todos(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Value>) -> impl IntoResponse {
    let mut todos: Vec<Value> = state
        .db_lock()
        .ok()
        .and_then(|c| c.query_row("SELECT todos_json FROM researchbot_groups WHERE id = ?1", params![id], |r| r.get::<_, String>(0)).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("add");
    match action {
        "toggle" => {
            let tid = body.get("id").or_else(|| body.get("todoId")).and_then(|v| v.as_str()).unwrap_or("");
            for t in &mut todos {
                if t.get("id").and_then(|v| v.as_str()) == Some(tid) {
                    let cur = t.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
                    t["done"] = json!(!cur);
                }
            }
        }
        "delete" | "remove" => {
            let tid = body.get("id").or_else(|| body.get("todoId")).and_then(|v| v.as_str()).unwrap_or("");
            todos.retain(|t| t.get("id").and_then(|v| v.as_str()) != Some(tid));
        }
        _ => {
            if let Some(arr) = body.get("todos").and_then(|v| v.as_array()) {
                todos = arr.clone();
            } else {
                let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                if !text.is_empty() {
                    todos.push(json!({ "id": format!("todo-{}", Uuid::new_v4().simple()), "text": text, "done": false, "createdAt": now_iso() }));
                }
            }
        }
    }
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE researchbot_groups SET todos_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![serde_json::to_string(&todos).unwrap_or_else(|_| "[]".into()), now_iso(), id],
        );
    }
    Json(json!({ "ok": true, "todos": todos, "snapshot": build_roster_snapshot(&state) }))
}

pub async fn group_goal(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Value>) -> impl IntoResponse {
    let now = now_iso();
    let goal_val = body.get("goal").cloned().unwrap_or_else(|| {
        json!({
            "id": format!("goal-{}", Uuid::new_v4().simple()),
            "revision": 1,
            "status": body.get("status").and_then(|v| v.as_str()).unwrap_or("running"),
            "title": body.get("title").and_then(|v| v.as_str()).unwrap_or("科研目标"),
            "objective": body.get("objective").or_else(|| body.get("brief")).and_then(|v| v.as_str()).unwrap_or(""),
            "current": 0,
            "stages": body.get("stages").cloned().unwrap_or_else(|| json!([])),
            "createdAt": now, "updatedAt": now,
        })
    });
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE researchbot_groups SET goal_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![serde_json::to_string(&goal_val).unwrap_or_else(|_| "null".into()), now, id],
        );
    }
    Json(json!({ "ok": true, "goal": goal_val, "snapshot": build_roster_snapshot(&state) }))
}

pub async fn group_worktrees(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    let wd = crate::routes::researchbot::group_work_dir(&state, &id);
    let branches = tokio::task::spawn_blocking(move || {
        let mut out_branches = Vec::new();
        if let Ok(out) = hide_console(&mut Command::new("git"))
            .current_dir(&wd)
            .args(["worktree", "list", "--porcelain"])
            .output()
        {
            if out.status.success() {
                let mut cur_path = String::new();
                let mut cur_branch = String::new();
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    if let Some(p) = line.strip_prefix("worktree ") {
                        if !cur_path.is_empty() {
                            out_branches.push(json!({ "path": cur_path, "branch": cur_branch }));
                        }
                        cur_path = p.trim().to_string();
                        cur_branch.clear();
                    } else if let Some(b) = line.strip_prefix("branch ") {
                        cur_branch = b.trim().trim_start_matches("refs/heads/").to_string();
                    }
                }
                if !cur_path.is_empty() {
                    out_branches.push(json!({ "path": cur_path, "branch": cur_branch }));
                }
            }
        }
        out_branches
    })
    .await
    .unwrap_or_default();
    Json(json!({ "worktrees": branches, "branches": branches }))
}

pub async fn group_runs(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    let mut runs = Vec::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, branch, role_tag, command, exit_code, success, runtime_sec, metrics_json, review_status, created_at
             FROM researchbot_experiment_runs WHERE group_id = ?1 ORDER BY created_at DESC LIMIT 50",
        ) {
            if let Ok(rows) = stmt.query_map(params![id], |r| {
                let metrics: Value = serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or(json!({}));
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "groupId": id,
                    "branch": r.get::<_, String>(1)?, "roleTag": r.get::<_, String>(2)?,
                    "command": r.get::<_, String>(3)?, "exitCode": r.get::<_, i64>(4)?,
                    "success": r.get::<_, i64>(5)? != 0, "runtimeSec": r.get::<_, f64>(6)?,
                    "metrics": metrics, "reviewStatus": r.get::<_, String>(8)?,
                    "createdAt": r.get::<_, String>(9)?,
                }))
            }) {
                runs.extend(rows.flatten());
            }
        }
    }
    Json(json!({ "runs": runs }))
}

pub async fn group_artifact(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let rel = q.get("path").map(|s| s.trim().to_string()).unwrap_or_default();
    let wd = crate::routes::researchbot::group_work_dir(&state, &id);
    let res = tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, String), (StatusCode, &'static str)> {
        let target = resolve_safe_in_dir(&wd, &rel).map_err(|_| (StatusCode::BAD_REQUEST, "非法产物路径"))?;
        let bytes = std::fs::read(&target).map_err(|_| (StatusCode::NOT_FOUND, "产物文件不存在"))?;
        let ct = mime_guess::from_path(&target).first_or_octet_stream().as_ref().to_string();
        Ok((bytes, ct))
    })
    .await;
    let (bytes, ct) = match res {
        Ok(Ok(v)) => v,
        Ok(Err((code, msg))) => return api_err(code, msg).into_response(),
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut r = Response::new(Body::from(bytes));
    if let Ok(v) = HeaderValue::from_str(&ct) {
        r.headers_mut().insert(header::CONTENT_TYPE, v);
    }
    r
}

pub async fn group_manuscript(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    let wd = crate::routes::researchbot::group_work_dir(&state, &id);
    let wd_str = wd.display().to_string();
    let files: Vec<Value> = tokio::task::spawn_blocking(move || {
        readx_lab::list_workspace_files(&wd, 200)
            .into_iter()
            .filter(|p| p.ends_with(".tex") || p.ends_with(".bib") || p.ends_with(".md"))
            .map(|p| json!({ "path": p }))
            .collect()
    })
    .await
    .unwrap_or_default();
    Json(json!({ "groupId": id, "workDir": wd_str, "files": files }))
}

pub async fn group_manuscript_import_latex(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    let wd = crate::routes::researchbot::group_work_dir(&state, &id);
    let new_proj_id = Uuid::new_v4().to_string();
    let dst = state.cfg.latex_projects_dir().join(&new_proj_id).join("src");
    let _ = std::fs::create_dir_all(&dst);
    let mut copied = 0usize;
    let mut main_file = "main.tex".to_string();
    for rel in readx_lab::list_workspace_files(&wd, 200) {
        if rel.ends_with(".tex") || rel.ends_with(".bib") || rel.ends_with(".sty") || rel.ends_with(".png") || rel.ends_with(".pdf") {
            if let (Ok(src_f), Ok(dst_f)) = (resolve_safe_in_dir(&wd, &rel), resolve_safe_in_dir(&dst, &rel)) {
                if let Some(p) = dst_f.parent() {
                    let _ = std::fs::create_dir_all(p);
                }
                if std::fs::copy(&src_f, &dst_f).is_ok() {
                    copied += 1;
                    if rel.ends_with("main.tex") {
                        main_file = rel;
                    }
                }
            }
        }
    }
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO latex_projects(id, title, main_file, engine, auto_compile, created_at, updated_at, last_build_id, last_success_build_id, ai_auto_fix)
             VALUES(?1, ?2, ?3, 'xelatex', 0, ?4, ?4, '', '', 0)",
            params![new_proj_id, format!("Lab 手稿 ({id})"), main_file, now],
        );
    }
    Json(json!({ "ok": true, "projectId": new_proj_id, "copiedFiles": copied, "mainFile": main_file }))
}

pub async fn group_pipeline(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Value>) -> impl IntoResponse {
    let stage = body.get("stage").or_else(|| body.get("pipelineStage")).and_then(|v| v.as_str()).unwrap_or("literature_survey");
    let auto_pilot = body.get("autoPilot").and_then(|v| v.as_str()).unwrap_or("full_auto");
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE researchbot_groups SET pipeline_stage = ?1, auto_pilot = ?2, updated_at = ?3 WHERE id = ?4",
            params![stage, auto_pilot, now, id],
        );
    }
    state.publish_sse("group.pipeline", json!({ "groupId": id, "stage": stage, "autoPilot": auto_pilot }));
    Json(json!({ "ok": true, "stage": stage, "snapshot": build_roster_snapshot(&state) }))
}

pub async fn sections_save(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let id = body.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| format!("sec-{}", Uuid::new_v4().simple()));
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("未命名分组");
    let color = body.get("color").and_then(|v| v.as_str()).unwrap_or("gray");
    let collapsed = if body.get("collapsed").and_then(|v| v.as_bool()).unwrap_or(false) { 1 } else { 0 };
    let sort_order = body.get("sortOrder").and_then(|v| v.as_i64()).unwrap_or(0);
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_sections(id, name, color, collapsed, sort_order, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, color=excluded.color, collapsed=excluded.collapsed, sort_order=excluded.sort_order",
            params![id, name, color, collapsed, sort_order, now_iso()],
        );
    }
    Json(json!({ "ok": true, "id": id, "snapshot": build_roster_snapshot(&state) }))
}

pub async fn sections_delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("DELETE FROM researchbot_sections WHERE id = ?1", params![id]);
    }
    Json(json!({ "ok": true, "snapshot": build_roster_snapshot(&state) }))
}

pub async fn messages_search(State(state): State<Arc<AppState>>, Query(q): Query<HashMap<String, String>>) -> impl IntoResponse {
    let needle = q.get("q").map(|s| s.trim()).unwrap_or("");
    if needle.is_empty() {
        return Json(json!({ "messages": [] }));
    }
    let pat = format!("%{needle}%");
    let mut out = Vec::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, chat_kind, chat_id, part_id, sender_name, content, created_at FROM researchbot_messages
             WHERE content LIKE ?1 ORDER BY created_at DESC LIMIT 50",
        ) {
            if let Ok(rows) = stmt.query_map(params![pat], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "chatKind": r.get::<_, String>(1)?, "chatId": r.get::<_, String>(2)?,
                    "partId": r.get::<_, String>(3)?, "senderName": r.get::<_, String>(4)?,
                    "content": r.get::<_, String>(5)?, "createdAt": r.get::<_, String>(6)?,
                }))
            }) {
                out.extend(rows.flatten());
            }
        }
    }
    Json(json!({ "messages": out }))
}

pub async fn message_reaction(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Value>) -> impl IntoResponse {
    let emoji = body.get("emoji").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or("👍");
    let mut updated_msg: Option<Value> = None;
    if let Ok(conn) = state.db_lock() {
        let raw: String = conn
            .query_row("SELECT reactions_json FROM researchbot_messages WHERE id = ?1", params![id], |r| r.get(0))
            .unwrap_or_else(|_| "[]".into());
        let mut next: Vec<Value> = Vec::new();
        let mut found = false;
        for item in normalize_reactions(&raw) {
            let item_emoji = item.get("emoji").and_then(|e| e.as_str()).unwrap_or("");
            let mut users: Vec<String> = item
                .get("users")
                .and_then(|u| u.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(ToString::to_string)).collect())
                .unwrap_or_default();
            if item_emoji == emoji {
                found = true;
                if let Some(pos) = users.iter().position(|u| u == "user") {
                    users.remove(pos);
                } else {
                    users.push("user".into());
                }
                if !users.is_empty() {
                    next.push(json!({ "emoji": emoji, "users": users }));
                }
            } else if !users.is_empty() {
                next.push(json!({ "emoji": item_emoji, "users": users }));
            }
        }
        if !found {
            next.push(json!({ "emoji": emoji, "users": ["user"] }));
        }
        let _ = conn.execute(
            "UPDATE researchbot_messages SET reactions_json = ?1 WHERE id = ?2",
            params![serde_json::to_string(&next).unwrap_or_else(|_| "[]".into()), id],
        );
        updated_msg = conn
            .query_row(
                "SELECT m.id, m.seq, m.chat_kind, m.chat_id, m.part_id, m.sender_kind, m.sender_id, m.sender_name, m.recipient_id, m.work_id, m.reply_to_msg_id, m.thinking, m.content, m.tool_calls_json, m.widgets_json, m.attachments_json, m.reactions_json, m.usage_json, m.status, m.duration_ms, m.created_at, COALESCE(t.timeline_json, '[]') FROM researchbot_messages m LEFT JOIN researchbot_message_timelines t ON t.msg_id = m.id WHERE m.id = ?1",
                params![id],
                row_to_message,
            )
            .optional()
            .ok()
            .flatten();
    }
    if let Some(msg) = updated_msg {
        state.publish_sse("message", msg.clone());
        return Json(json!({ "ok": true, "message": msg }));
    }
    Json(json!({ "ok": true }))
}

pub async fn parts_new(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let chat_kind = body.get("chatKind").and_then(|v| v.as_str()).unwrap_or("bot");
    let raw_chat_id = body.get("chatId").and_then(|v| v.as_str()).unwrap_or("chief");
    let target_id = if chat_kind == "group" {
        raw_chat_id
    } else {
        raw_chat_id.rsplit_once("::").map(|(_, b)| b).unwrap_or(raw_chat_id)
    };
    let part_id = format!("part_{}", Uuid::new_v4().simple().to_string().chars().take(8).collect::<String>());
    let part_obj = json!({ "id": part_id, "title": body.get("title").and_then(|v| v.as_str()).unwrap_or("新话题"), "createdAt": now_iso() });
    let table = if chat_kind == "group" { "researchbot_groups" } else { "researchbot_bots" };
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("数据库锁定失败: {e}")).into_response(),
    };
    let sql_sel = format!("SELECT parts_json FROM {table} WHERE id = ?1");
    let raw: String = conn
        .query_row(&sql_sel, params![target_id], |r| r.get(0))
        .unwrap_or_else(|_| "[]".into());
    let mut parts: Vec<Value> = serde_json::from_str(&raw).unwrap_or_default();
    parts.push(part_obj.clone());
    let sql_upd = format!("UPDATE {table} SET current_part_id = ?1, parts_json = ?2, updated_at = ?3 WHERE id = ?4");
    if let Err(e) = conn.execute(
        &sql_upd,
        params![
            part_id,
            serde_json::to_string(&parts).unwrap_or_else(|_| "[]".into()),
            now_iso(),
            target_id
        ],
    ) {
        tracing::error!(target: "readx::db", "parts_new 更新 {table} 失败: {e}");
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("新建话题失败: {e}")).into_response();
    }
    drop(conn);
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "ok": true, "part": part_obj, "snapshot": snap })).into_response()
}

pub async fn works_create(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let work_id = format!("work-{}", Uuid::new_v4().simple());
    let bot_id = body.get("botId").and_then(|v| v.as_str()).unwrap_or("chief");
    let room_id = body.get("roomId").and_then(|v| v.as_str()).unwrap_or("");
    let goal = body.get("goal").and_then(|v| v.as_str()).unwrap_or("");
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_works(work_id, work_ref, bot_id, room_id, kind, deliver_to, goal, status, created_at, updated_at)
             VALUES(?1, ?1, ?2, ?3, 'user', 'user', ?4, 'queued', ?5, ?5)",
            params![work_id, bot_id, room_id, goal, now],
        );
    }
    Json(json!({
        "work": { "workId": work_id, "botId": bot_id, "roomId": room_id, "goal": goal, "status": "queued", "createdAt": now },
        "snapshot": build_roster_snapshot(&state),
    }))
}

pub async fn works_action(State(state): State<Arc<AppState>>, Path(work_id): Path<String>, Json(body): Json<Value>) -> impl IntoResponse {
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let next_status = match action { "cancel" | "stop" => "stopped", "resume" => "working", "done" => "done", _ => "paused" };
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("UPDATE researchbot_works SET status = ?1, updated_at = ?2 WHERE work_id = ?3", params![next_status, now, work_id]);
        if action == "drop_wait" {
            let wid = body.get("waitId").and_then(|v| v.as_str()).unwrap_or("");
            let _ = conn.execute("UPDATE researchbot_waits SET status = 'dropped', resolved_at = ?1 WHERE wait_id = ?2", params![now, wid]);
        }
    }
    Json(json!({ "ok": true, "workId": work_id, "status": next_status, "snapshot": build_roster_snapshot(&state) }))
}

pub async fn providers_save(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("Custom Provider").trim();
    let kind = body.get("kind").and_then(|v| v.as_str()).unwrap_or("openai").trim();
    let base_url_raw = body
        .get("baseUrl")
        .or_else(|| body.get("baseURL"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let base_url = if base_url_raw.is_empty() && kind.eq_ignore_ascii_case("magpie") {
        readx_ai::MAGPIE_DEFAULT_BASE_URL
    } else {
        base_url_raw
    };
    let api_key = body.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim();
    let explicit_id = body
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let id = if let Some(eid) = explicit_id {
        eid.to_string()
    } else {
        let ch_key = crate::routes::researchbot::provider_channel_key(kind, base_url, api_key);
        crate::routes::researchbot::dedup_provider_records(
            crate::routes::researchbot::list_db_provider_records(&state),
        )
        .into_iter()
        .find(|(rec, _)| {
            crate::routes::researchbot::provider_channel_key(&rec.kind, &rec.base_url, &rec.api_key) == ch_key
        })
        .map(|(rec, _)| rec.id)
        .unwrap_or_else(|| format!("prv_{}", &Uuid::new_v4().simple().to_string()[..16]))
    };
    let models_val = body.get("models").cloned().unwrap_or_else(|| json!([]));
    let models_json = models_val.to_string();
    let enabled = if body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) { 1 } else { 0 };
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_providers(id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, base_url=excluded.base_url,
               api_key=CASE WHEN length(excluded.api_key)>0 THEN excluded.api_key ELSE researchbot_providers.api_key END,
               models_json=CASE WHEN length(excluded.models_json)>2 THEN excluded.models_json ELSE researchbot_providers.models_json END,
               enabled=excluded.enabled, updated_at=excluded.updated_at",
            params![id, name, kind, base_url, api_key, models_json, enabled, now],
        );
    }
    let saved_provider = crate::routes::researchbot::list_db_provider_records(&state)
        .into_iter()
        .find(|r| r.id == id)
        .map(|r| crate::routes::researchbot::provider_record_to_json(&r))
        .unwrap_or_else(|| json!({ "id": id, "name": name, "kind": kind, "baseUrl": base_url, "models": models_val, "enabled": enabled != 0 }));
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "ok": true, "id": id, "provider": saved_provider, "snapshot": snap }))
}

pub async fn providers_delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    let raw_rows = crate::routes::researchbot::list_db_provider_records(&state);
    let mut ids_to_delete: Vec<String> = vec![id.clone()];
    if let Some(target) = raw_rows.iter().find(|r| r.id == id) {
        let ch_key = crate::routes::researchbot::provider_channel_key(
            &target.kind,
            &target.base_url,
            &target.api_key,
        );
        for row in &raw_rows {
            if crate::routes::researchbot::provider_channel_key(&row.kind, &row.base_url, &row.api_key) == ch_key
                && !ids_to_delete.contains(&row.id)
            {
                ids_to_delete.push(row.id.clone());
            }
        }
    }
    if let Ok(conn) = state.db_lock() {
        for del_id in &ids_to_delete {
            let _ = conn.execute("DELETE FROM researchbot_providers WHERE id = ?1", params![del_id]);
        }
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "ok": true, "deletedIds": ids_to_delete, "snapshot": snap }))
}

fn magpie_items_to_provider_models(items: &[readx_ai::MagpieModelInfo]) -> Vec<Value> {
    items
        .iter()
        .map(|m| {
            let label = if !m.display_name.is_empty() {
                m.display_name.clone()
            } else if !m.label.is_empty() {
                m.label.clone()
            } else {
                m.id.clone()
            };
            json!({
                "id": m.id,
                "name": label,
                "efforts": m.reasoning_levels,
                "contextLength": m.context_length,
                "maxOutputTokens": m.max_output_tokens,
                "ownedBy": m.owned_by,
                "free": m.free,
            })
        })
        .collect()
}

fn find_provider_record_any(state: &AppState, provider_id: &str) -> Option<crate::routes::researchbot::ProviderRecord> {
    if provider_id.trim().is_empty() {
        return None;
    }
    crate::routes::researchbot::list_db_provider_records(state)
        .into_iter()
        .chain(crate::routes::researchbot::list_readx_synced_providers(state))
        .find(|r| r.id == provider_id.trim())
}

/// POST /v1/researchbot/providers/models — 拉取并可选持久化 Lab 供应商模型目录（支持 Magpie / WorkBuddy / OpenAI / Anthropic）
pub async fn providers_models(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let provider_id = body.get("providerId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let save_models = body.get("saveModels").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut kind = body.get("kind").or_else(|| body.get("provider")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut base_url = body.get("baseUrl").or_else(|| body.get("baseURL")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut api_key = body.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();

    let rec = find_provider_record_any(&state, &provider_id);
    if let Some(ref r) = rec {
        if kind.is_empty() {
            kind = r.kind.clone();
        }
        if base_url.is_empty() {
            base_url = r.base_url.clone();
        }
        if api_key.is_empty() {
            api_key = r.api_key.clone();
        }
    }
    if base_url.is_empty() {
        base_url = crate::routes::researchbot::default_base_url_for_kind(&kind).to_string();
    }
    if api_key.is_empty() && matches!(kind.as_str(), "openai" | "anthropic") && !base_url.is_empty() {
        api_key = crate::routes::ai::saved_connection_key(&state, &kind, &base_url);
    }

    let (names, provider_models, catalog_opt): (Vec<String>, Vec<Value>, Option<Value>) = if kind.eq_ignore_ascii_case("magpie") {
        match readx_ai::fetch_magpie_models(state.ai_client.http_client(), &base_url, &api_key).await {
            Ok(items) => {
                let names = items.iter().map(|m| m.id.clone()).collect();
                let pms = magpie_items_to_provider_models(&items);
                let cat = serde_json::to_value(&items).ok();
                (names, pms, cat)
            }
            Err(e) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        }
    } else if kind.eq_ignore_ascii_case("workbuddy") {
        let auth_path = readx_core::workbuddy_auth_path(&state.cfg.data_root);
        match readx_ai::fetch_workbuddy_models(state.ai_client.http_client(), &auth_path).await {
            Ok(names) => {
                let pms = names.iter().map(|id| json!({ "id": id, "name": id })).collect();
                (names, pms, None)
            }
            Err(e) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        }
    } else {
        match crate::routes::ai::fetch_http_models(state.ai_client.http_client(), &kind, &base_url, &api_key).await {
            Ok(names) => {
                let pms = names.iter().map(|id| json!({ "id": id, "name": id })).collect();
                (names, pms, None)
            }
            Err(msg) => return api_err(StatusCode::BAD_REQUEST, msg).into_response(),
        }
    };

    if save_models && !provider_id.is_empty() && rec.as_ref().is_some_and(|r| !r.read_only) && !provider_models.is_empty() {
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "UPDATE researchbot_providers SET models_json = ?1, updated_at = ?2 WHERE id = ?3",
                params![serde_json::to_string(&provider_models).unwrap_or_else(|_| "[]".into()), now_iso(), provider_id],
            );
        }
    }

    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    let mut payload = json!({ "models": names, "snapshot": snap });
    if let Some(cat) = catalog_opt {
        payload["modelCatalog"] = cat;
    }
    Json(payload).into_response()
}

/// POST /v1/researchbot/providers/test — 实测指定 Lab 供应商连通性（支持 providerId / baseUrl / Magpie / WorkBuddy）
pub async fn providers_test(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let provider_id = body.get("providerId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut kind = body.get("kind").or_else(|| body.get("provider")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut base_url = body.get("baseUrl").or_else(|| body.get("baseURL")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut api_key = body.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut model = body.get("model").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();

    if let Some(rec) = find_provider_record_any(&state, &provider_id) {
        if kind.is_empty() {
            kind = rec.kind.clone();
        }
        if base_url.is_empty() {
            base_url = rec.base_url.clone();
        }
        if api_key.is_empty() {
            api_key = rec.api_key.clone();
        }
        if model.is_empty() {
            model = rec.default_model.clone();
        }
    }
    if base_url.is_empty() {
        base_url = crate::routes::researchbot::default_base_url_for_kind(&kind).to_string();
    }
    if api_key.is_empty() && matches!(kind.as_str(), "openai" | "anthropic") && !base_url.is_empty() {
        api_key = crate::routes::ai::saved_connection_key(&state, &kind, &base_url);
    }
    if model.is_empty() && kind.eq_ignore_ascii_case("magpie") {
        model = readx_ai::MAGPIE_DEFAULT_MODEL.to_string();
    }

    let cfg = AiProviderConfig {
        provider: if kind.is_empty() { "openai".into() } else { kind },
        base_url,
        api_key: api_key.clone(),
        model,
        reasoning_effort: String::new(),
        temperature: 0.0,
        connections: Default::default(),
        workbuddy_auth_path: readx_core::workbuddy_auth_path(&state.cfg.data_root)
            .display()
            .to_string(),
    };
    let msgs = vec![
        readx_ai::ChatMessage { role: "system".into(), content: "You are a connectivity probe.".into() },
        readx_ai::ChatMessage { role: "user".into(), content: "Reply OK".into() },
    ];
    match state.ai_client.chat(&cfg, &msgs).await {
        Ok(reply) => Json(json!({ "ok": true, "reply": reply.content, "latencyMs": reply.elapsed_ms })).into_response(),
        Err(e) => Json(json!({ "ok": false, "error": readx_ai::redact_secret(&e.to_string(), &api_key) })).into_response(),
    }
}

pub async fn providers_sync_global(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let existing = crate::routes::researchbot::dedup_provider_records(
        crate::routes::researchbot::list_db_provider_records(&state),
    );
    let mut existing_by_ch: HashMap<String, crate::routes::researchbot::ProviderRecord> = HashMap::new();
    for (rec, _) in existing {
        let k = crate::routes::researchbot::provider_channel_key(&rec.kind, &rec.base_url, &rec.api_key);
        existing_by_ch.insert(k, rec);
    }

    let readx_providers: Vec<_> = crate::routes::researchbot::list_readx_synced_providers(&state)
        .into_iter()
        .filter(|bp| bp.id != "readx-default")
        .collect();

    // 1 & 2. 并发探测本机 Magpie 网关与所有 ReadX 全局渠道模型目录
    let http = state.ai_client.http_client();
    let magpie_fut = async {
        let magpie_st = readx_ai::probe_magpie(http, "").await;
        if magpie_st.available {
            if let Ok(items) = readx_ai::fetch_magpie_models(http, &magpie_st.base_url, "").await {
                let models_json = serde_json::to_string(&magpie_items_to_provider_models(&items))
                    .unwrap_or_else(|_| "[]".into());
                return Some((magpie_st.base_url, models_json));
            }
        }
        None
    };

    let data_root = &state.cfg.data_root;
    let bp_futs = readx_providers.into_iter().map(|bp| async move {
        let mut models = bp.models.clone();
        if bp.kind == "workbuddy" {
            let auth_path = readx_core::workbuddy_auth_path(data_root);
            if let Ok(names) = readx_ai::fetch_workbuddy_models(http, &auth_path).await {
                models = names.into_iter().map(|id| json!({ "id": id, "name": id })).collect();
            }
        } else if let Ok(names) =
            crate::routes::ai::fetch_http_models(http, &bp.kind, &bp.base_url, &bp.api_key).await
        {
            if !names.is_empty() {
                models = names.into_iter().map(|id| json!({ "id": id, "name": id })).collect();
            }
        }
        let models_json = serde_json::to_string(&models).unwrap_or_else(|_| "[]".into());
        (bp, models_json)
    });

    let (magpie_res, bp_results) = tokio::join!(magpie_fut, futures_util::future::join_all(bp_futs));

    let mut synced = 0usize;
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        if let Some((base_url, models_json)) = magpie_res {
            let ch_key = crate::routes::researchbot::provider_channel_key("magpie", &base_url, "");
            if let Some(prev) = existing_by_ch.get(&ch_key) {
                let _ = conn.execute(
                    "UPDATE researchbot_providers SET models_json = ?1, updated_at = ?2 WHERE id = ?3",
                    params![models_json, now, prev.id],
                );
            } else {
                let nid = format!("prv_{}", &Uuid::new_v4().simple().to_string()[..16]);
                let _ = conn.execute(
                    "INSERT INTO researchbot_providers(id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at)
                     VALUES(?1, 'Magpie 本机网关', 'magpie', ?2, '', ?3, 1, ?4, ?4)",
                    params![nid, base_url, models_json, now],
                );
            }
            synced += 1;
        }

        for (bp, models_json) in bp_results {
            let ch_key = crate::routes::researchbot::provider_channel_key(&bp.kind, &bp.base_url, &bp.api_key);
            if let Some(prev) = existing_by_ch.get(&ch_key) {
                let _ = conn.execute(
                    "UPDATE researchbot_providers SET models_json = ?1, api_key = CASE WHEN length(?2)>0 THEN ?2 ELSE api_key END, updated_at = ?3 WHERE id = ?4",
                    params![models_json, bp.api_key, now, prev.id],
                );
            } else {
                let nid = format!("prv_{}", &Uuid::new_v4().simple().to_string()[..16]);
                let _ = conn.execute(
                    "INSERT INTO researchbot_providers(id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at)
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?7)",
                    params![nid, bp.name, bp.kind, bp.base_url, bp.api_key, models_json, now],
                );
            }
            synced += 1;
        }
    }

    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "ok": true, "syncedCount": synced, "snapshot": snap }))
}

pub async fn memories_put(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let scope = body.get("scope").and_then(|v| v.as_str()).unwrap_or("team");
    let owner_id = body.get("ownerId").and_then(|v| v.as_str()).unwrap_or("");
    let content = body.get("content").or_else(|| body.get("markdown")).and_then(|v| v.as_str()).unwrap_or("");
    let now = now_iso();
    let id = body.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| format!("mem-{}", Uuid::new_v4().simple()));
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_memories(id, scope, owner_id, content, kind, enabled, created_at, updated_at)
             VALUES(?1, ?2, ?3, ?4, 'note', 1, ?5, ?5)
             ON CONFLICT(id) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at",
            params![id, scope, owner_id, content, now],
        );
        let _ = conn.execute(
            "INSERT INTO researchbot_memory_snapshots(id, scope, owner_id, markdown, note, created_at) VALUES(?1, ?2, ?3, ?4, 'auto', ?5)",
            params![format!("msnap-{}", Uuid::new_v4().simple()), scope, owner_id, content, now],
        );
    }
    Json(json!({ "ok": true, "id": id }))
}

pub async fn memory_patch(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Value>) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        if let Some(c) = body.get("content").and_then(|v| v.as_str()) {
            let _ = conn.execute("UPDATE researchbot_memories SET content = ?1, updated_at = ?2 WHERE id = ?3", params![c, now_iso(), id]);
        }
        if let Some(en) = body.get("enabled").and_then(|v| v.as_bool()) {
            let _ = conn.execute("UPDATE researchbot_memories SET enabled = ?1, updated_at = ?2 WHERE id = ?3", params![if en { 1 } else { 0 }, now_iso(), id]);
        }
    }
    Json(json!({ "ok": true }))
}

pub async fn memory_snapshot_restore(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        if let Ok(Some((scope, owner_id, md))) = conn
            .query_row("SELECT scope, owner_id, markdown FROM researchbot_memory_snapshots WHERE id = ?1", params![id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .optional()
        {
            let _ = conn.execute(
                "INSERT INTO researchbot_memories(id, scope, owner_id, content, kind, enabled, created_at, updated_at) VALUES(?1, ?2, ?3, ?4, 'restored', 1, ?5, ?5)",
                params![format!("mem-{}", Uuid::new_v4().simple()), scope, owner_id, md, now_iso()],
            );
        }
    }
    Json(json!({ "ok": true }))
}

// ==================== Go 兼容 AES-256-GCM 密钥保险箱 (secretbox.go) ====================

#[cfg(test)]
use crate::crypto::CIPHER_PREFIX as SECRET_CIPHER_PREFIX;

fn secret_key_file_path(data_root: &StdPath) -> PathBuf {
    data_root.join("app").join("researchbot").join("secrets.key")
}

pub(crate) fn load_or_create_secret_key(data_root: &StdPath) -> Result<[u8; 32], String> {
    use base64::Engine;
    let path = secret_key_file_path(data_root);
    if let Ok(raw) = std::fs::read_to_string(&path) {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(raw.trim())
            .map_err(|_| format!("密钥文件损坏: {}", path.display()))?;
        if decoded.len() != 32 {
            return Err(format!("密钥文件长度无效: {}", path.display()));
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&decoded);
        return Ok(key);
    }
    let rng = ring::rand::SystemRandom::new();
    let mut key = [0u8; 32];
    ring::rand::SecureRandom::fill(&rng, &mut key).map_err(|_| "生成随机主密钥失败".to_string())?;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(key);
    std::fs::write(&path, encoded).map_err(|e| format!("写入密钥文件失败: {e}"))?;
    Ok(key)
}

pub(crate) fn seal_secret(key: &[u8; 32], name: &str, plain: &str) -> Result<String, String> {
    crate::crypto::seal_aes_gcm(key, name.as_bytes(), plain)
}

pub(crate) fn open_secret(key: &[u8; 32], name: &str, stored: &str) -> Result<String, String> {
    crate::crypto::open_aes_gcm(key, name.as_bytes(), stored)
}

pub(crate) fn resolve_secret_env(state: &AppState) -> Vec<(String, String)> {
    let Ok(key) = load_or_create_secret_key(&state.cfg.data_root) else {
        return Vec::new();
    };
    let Ok(conn) = state.db_lock() else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare("SELECT name, value FROM researchbot_secrets WHERE delivery = 'env'") else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, stored) in rows.flatten() {
        if let Ok(plain) = open_secret(&key, &name, &stored) {
            if !plain.is_empty() {
                out.push((name, plain));
            }
        }
    }
    out
}

pub async fn secrets_save(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let value = body.get("value").and_then(|v| v.as_str()).unwrap_or("");
    let delivery = if body.get("delivery").and_then(|v| v.as_str()) == Some("file") { "file" } else { "env" };
    if name.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "密钥名称不能为空").into_response();
    }
    let masked = if value.chars().count() <= 6 {
        "***".to_string()
    } else {
        let chars: Vec<char> = value.chars().collect();
        let head: String = chars[..3].iter().collect();
        let tail: String = chars[chars.len() - 3..].iter().collect();
        format!("{head}***{tail}")
    };
    let sealed = match load_or_create_secret_key(&state.cfg.data_root)
        .and_then(|k| seal_secret(&k, name, value))
    {
        Ok(s) => s,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_secrets(name, masked, value, delivery, created_at, updated_at) VALUES(?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(name) DO UPDATE SET masked=excluded.masked, value=excluded.value, delivery=excluded.delivery, updated_at=excluded.updated_at",
            params![name, masked, sealed, delivery, now],
        );
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "ok": true, "name": name, "masked": masked, "snapshot": snap })).into_response()
}

pub async fn secrets_delete(State(state): State<Arc<AppState>>, Path(name): Path<String>) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("DELETE FROM researchbot_secrets WHERE name = ?1", params![name]);
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "ok": true, "snapshot": snap }))
}

#[cfg(test)]
mod secretbox_tests {
    use super::*;

    #[test]
    fn secretbox_roundtrip_aad_and_legacy_compat() {
        let key = [0x42u8; 32];
        let sealed = seal_secret(&key, "HF_TOKEN", "hf_test_secret_value").unwrap();
        assert!(sealed.starts_with(SECRET_CIPHER_PREFIX));
        assert_eq!(open_secret(&key, "HF_TOKEN", &sealed).unwrap(), "hf_test_secret_value");
        // AAD 绑定密钥名：换名解密必须失败
        assert!(open_secret(&key, "OTHER_TOKEN", &sealed).is_err());
        // 兼容无前缀的旧明文
        assert_eq!(open_secret(&key, "HF_TOKEN", "plain-legacy").unwrap(), "plain-legacy");
    }

    #[test]
    fn timeline_builder_preserves_intermediate_replies_across_steps() {
        let mut tb = TimelineBuilder::default();
        // Step 0: 思考 -> 中间进度回复 -> 工具调用
        tb.push_thinking("s0", "先检索用户的本地文献库");
        tb.push_text("s0", "我先帮你检查一下本地文献库和会议截稿日。", true);
        tb.upsert_tools(
            "s0",
            &[json!({ "id": "tc1", "tool": "readx_overview", "status": "running" })],
        );
        // 工具运行期间：中间回复必须仍然保留，绝不被清空
        assert_eq!(tb.combined_content(""), "我先帮你检查一下本地文献库和会议截稿日。");
        tb.upsert_tools(
            "s0",
            &[json!({ "id": "tc1", "tool": "readx_overview", "status": "ok" })],
        );

        // Step 1 开始新一轮思考（尚无新正文）：Step 0 的回复必须保留在新思考块之前！
        let (live_tl, live_txt) = tb.snapshot_live("s1", "查到了 13 篇论文，继续分析", "");
        assert_eq!(live_txt, "我先帮你检查一下本地文献库和会议截稿日。");
        let kinds: Vec<&str> = live_tl
            .iter()
            .filter_map(|v| v.get("kind").and_then(|x| x.as_str()))
            .collect();
        assert_eq!(kinds, vec!["thinking", "text", "tools", "thinking"]);
        assert_eq!(live_tl[1]["text"], "我先帮你检查一下本地文献库和会议截稿日。");
        assert_eq!(live_tl[3]["active"], true);

        // Step 1 完成最终答复
        tb.push_thinking("s1", "查到了 13 篇论文，继续分析");
        tb.push_text("s1", "已整理完成：当前共有 13 篇论文。", false);
        let final_tl = tb.finish();
        let final_kinds: Vec<&str> = final_tl
            .iter()
            .filter_map(|v| v.get("kind").and_then(|x| x.as_str()))
            .collect();
        assert_eq!(final_kinds, vec!["thinking", "text", "tools", "thinking", "text"]);
        assert!(tb.combined_content("").contains("我先帮你检查一下本地文献库和会议截稿日。"));
        assert!(tb.combined_content("").contains("已整理完成：当前共有 13 篇论文。"));
    }

    #[test]
    fn remote_command_safety_blocks_catastrophic_commands_and_allows_normal_work() {
        assert!(check_remote_command_safety("nvidia-smi").is_ok());
        assert!(check_remote_command_safety("rm -rf ./tmp_cache build/output").is_ok());
        assert!(check_remote_command_safety("python3 train.py --epochs 50 && ls -la /data2/lee").is_ok());

        assert!(check_remote_command_safety("").is_err());
        assert!(check_remote_command_safety("rm -rf /").is_err());
        assert!(check_remote_command_safety("sudo rm -rf /data2/lee/").is_err());
        assert!(check_remote_command_safety("rm -fr ~").is_err());
        assert!(check_remote_command_safety("sudo reboot").is_err());
        assert!(check_remote_command_safety("shutdown -h now").is_err());
        assert!(check_remote_command_safety(":(){ :|:& };:").is_err());
    }

    #[test]
    fn parse_ssh_config_handles_aliases_jump_and_wildcards() {
        let cfg = r#"
# global default ignored
Host *
    ServerAliveInterval 30

Host gpu-a100
    HostName 192.168.10.20
    User alice
    Port 2222
    IdentityFile ~/.ssh/id_ed25519
    ProxyJump bastion.lab.edu

Host cluster-02
    HostName 10.0.0.88
    User bob
"#;
        let items = parse_ssh_config_text(cfg);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["alias"], "gpu-a100");
        assert_eq!(items[0]["host"], "192.168.10.20");
        assert_eq!(items[0]["sshUser"], "alice");
        assert_eq!(items[0]["port"], 2222);
        assert_eq!(items[0]["proxyJump"], "bastion.lab.edu");
        assert_eq!(items[1]["alias"], "cluster-02");
        assert_eq!(items[1]["port"], 22);
    }

    #[test]
    fn parse_slash_directives_supports_mcp_skill_multi_and_ignores_paths_urls() {
        assert_eq!(
            parse_slash_directives("/mcp genoffice 帮我做一个PPT"),
            vec![SlashDirective::McpServer {
                server: "genoffice".into(),
                tool: None,
            }]
        );
        assert_eq!(
            parse_slash_directives("/mcp genoffice:create_pptx 生成汇报"),
            vec![SlashDirective::McpServer {
                server: "genoffice".into(),
                tool: Some("create_pptx".into()),
            }]
        );
        assert_eq!(
            parse_slash_directives("/skill my-skill 总结这篇论文"),
            vec![SlashDirective::Skill {
                skill_ref: "my-skill".into(),
            }]
        );
        assert_eq!(
            parse_slash_directives("/mcp"),
            vec![SlashDirective::McpAll]
        );
        assert_eq!(
            parse_slash_directives("/mcp 帮我列出可用工具"),
            vec![SlashDirective::McpAll]
        );
        assert_eq!(
            parse_slash_directives(
                "请先用 /skill paper-summary 分析，再用 /mcp genoffice:create_pptx 输出并对比 /mcp"
            ),
            vec![
                SlashDirective::Skill {
                    skill_ref: "paper-summary".into(),
                },
                SlashDirective::McpServer {
                    server: "genoffice".into(),
                    tool: Some("create_pptx".into()),
                },
                SlashDirective::McpAll,
            ]
        );
        // Must NOT falsely match POSIX paths or URLs
        assert!(parse_slash_directives(
            "检查 /usr/bin/mcp 和 /usr/bin/python 以及 /v1/calendar 和 https://example.com/mcp"
        )
        .is_empty());
    }

    #[test]
    fn resolve_slash_directives_promotes_mcp_embeds_schema_and_skill_body() {
        let tmp_root = std::env::temp_dir().join(format!(
            "readx-slash-test-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&tmp_root).unwrap();

        let state = crate::state::AppState::open(crate::state::ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: tmp_root.clone(),
            static_dir: None,
            token: "test-token".into(),
        })
        .expect("open test AppState");

        // Seed an enabled MCP server with cached tool schema, plus a disabled MCP server
        let cached_tools_json = json!([
            {
                "name": "create_pptx",
                "description": "Create a presentation deck with slides and charts",
                "inputSchema": {
                    "type": "object",
                    "required": ["title", "outputPath"],
                    "properties": {
                        "title": { "type": "string" },
                        "outputPath": { "type": "string" }
                    }
                }
            },
            {
                "name": "read_docx",
                "description": "Read a Word document"
            }
        ])
        .to_string();
        {
            let conn = state.db_lock().unwrap();
            crate::routes::researchbot_mcp::ensure_mcp_table(&conn);
            conn.execute(
                "INSERT INTO researchbot_mcp_servers
                    (id, name, transport, command, args_json, env_enc, url, headers_enc,
                     enabled, cached_tools_json, last_error, last_synced_at, created_at, updated_at)
                 VALUES (?1, ?2, 'stdio', 'node', '[]', '', '', '', ?3, ?4, '', '', '', '')",
                params!["genoffice-mcp", "genoffice", 1i64, cached_tools_json],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO researchbot_mcp_servers
                    (id, name, transport, command, args_json, env_enc, url, headers_enc,
                     enabled, cached_tools_json, last_error, last_synced_at, created_at, updated_at)
                 VALUES (?1, ?2, 'stdio', 'node', '[]', '', '', '', ?3, '[]', '', '', '', '')",
                params!["disabled-mcp", "disabled-srv", 0i64],
            )
            .unwrap();
            // Seed a bot with __none__ MCP permission to verify permission enforcement
            conn.execute(
                "INSERT INTO researchbot_bots (id, name, role, created_at, updated_at, mcp_server_ids_json)
                 VALUES (?1, ?2, 'assistant', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?3)",
                params!["bot-restricted", "RestrictedBot", r#"["__none__"]"#],
            )
            .unwrap();
        }

        // Seed a managed skill with SKILL.md
        let skill_dir = crate::routes::researchbot_skills::managed_skills_root(&tmp_root)
            .join("test-pack")
            .join("paper-summary");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: paper-summary\ndescription: Summarize papers cleanly\n---\n\n# Paper Summary Workflow\n1. Extract core contribution.\n2. List key ablations.\n",
        )
        .unwrap();
        crate::routes::researchbot_skills::invalidate_skills_cache();

        // 1. Plain prompt -> no promotion, empty addendum
        let plain = resolve_slash_directives(&state, "chief", "请帮我总结 /usr/bin/mcp 的日志");
        assert!(!plain.promote_mcp_tools);
        assert!(plain.prompt_addendum.is_empty());

        // 2. /mcp genoffice:create_pptx + /skill paper-summary -> promotes MCP, embeds schema & SKILL.md
        let combo = resolve_slash_directives(
            &state,
            "chief",
            "/mcp genoffice:create_pptx /skill paper-summary 生成科研汇报PPT",
        );
        assert!(combo.promote_mcp_tools);
        assert!(combo.prompt_addendum.contains("genoffice-mcp"));
        assert!(combo.prompt_addendum.contains("create_pptx"));
        assert!(combo.prompt_addendum.contains("outputPath"));
        assert!(combo.prompt_addendum.contains("mcp_call_tool"));
        assert!(combo.prompt_addendum.contains("[斜杠命令 · Skill: paper-summary]"));
        assert!(combo.prompt_addendum.contains("Extract core contribution."));

        // 3. /mcp genoffice -> lists cached tools
        let srv_only = resolve_slash_directives(&state, "chief", "/mcp genoffice 看看能做什么");
        assert!(srv_only.promote_mcp_tools);
        assert!(srv_only.prompt_addendum.contains("create_pptx"));
        assert!(srv_only.prompt_addendum.contains("read_docx"));

        // 4. Disabled server & bot permission check
        let disabled_res = resolve_slash_directives(&state, "chief", "/mcp disabled-srv 测试");
        assert!(disabled_res.promote_mcp_tools);
        assert!(disabled_res.prompt_addendum.contains("已禁用"));

        let blocked_res =
            resolve_slash_directives(&state, "bot-restricted", "/mcp genoffice:create_pptx 生成");
        assert!(blocked_res.promote_mcp_tools);
        assert!(blocked_res.prompt_addendum.contains("未被授权"));

        let _ = std::fs::remove_dir_all(&tmp_root);
    }
}

pub async fn files_mkdir(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let dir = body.get("dir").or_else(|| body.get("workDir")).and_then(|v| v.as_str()).map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(|| state.cfg.data_root.clone());
    let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    match resolve_safe_in_dir(&dir, path).and_then(|p| std::fs::create_dir_all(&p).map_err(Into::into)) {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    }
}

pub async fn files_rename(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let dir = body.get("dir").or_else(|| body.get("workDir")).and_then(|v| v.as_str()).map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(|| state.cfg.data_root.clone());
    let from = body.get("from").and_then(|v| v.as_str()).unwrap_or("");
    let to = body.get("to").and_then(|v| v.as_str()).unwrap_or("");
    match (resolve_safe_in_dir(&dir, from), resolve_safe_in_dir(&dir, to)) {
        (Ok(a), Ok(b)) => match std::fs::rename(&a, &b) {
            Ok(_) => Json(json!({ "ok": true })).into_response(),
            Err(e) => api_err(StatusCode::CONFLICT, e.to_string()).into_response(),
        },
        _ => api_err(StatusCode::BAD_REQUEST, "非法路径").into_response(),
    }
}

pub async fn files_delete(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let dir = body.get("dir").or_else(|| body.get("workDir")).and_then(|v| v.as_str()).map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(|| state.cfg.data_root.clone());
    let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    match resolve_safe_in_dir(&dir, path) {
        Ok(p) => {
            let res = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
            match res {
                Ok(_) => Json(json!({ "ok": true })).into_response(),
                Err(e) => api_err(StatusCode::CONFLICT, e.to_string()).into_response(),
            }
        }
        Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    }
}
