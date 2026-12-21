//! 真实 GitHub Releases 桌面端自动更新器（取代旧版 `2.1.3-rust` 空桩）。
//! - `check`: 查询 `https://api.github.com/repos/Leechion/ReadX/releases/latest`，解析语义化版本号与资产。
//! - `download`: 流式下载 Windows NSIS 安装包（`ReadX-Setup-<ver>.exe`），实时推送 `percent` 进度，
//!   校验文件大小，若 Release 含 `latest.yml` 则同时校验 Base64 SHA-512。
//! - `install`: 拉起安装包（`--updated /S --force-run`）并通知主事件循环优雅退出以完成覆盖升级。

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const LATEST_YML_URL: &str = "https://github.com/Leechion/ReadX/releases/latest/download/latest.yml";
const LATEST_RELEASE_URL: &str = "https://api.github.com/repos/Leechion/ReadX/releases/latest";
const RELEASE_DOWNLOAD_BASE: &str = "https://github.com/Leechion/ReadX/releases/download";

pub fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[derive(Debug, Clone, Default)]
struct PendingAsset {
    version: String,
    name: String,
    url: String,
    size: u64,
    expected_sha512: Option<String>,
    latest_yml_url: Option<String>,
    downloaded_path: Option<PathBuf>,
    release_notes: String,
}

#[derive(Debug)]
pub struct UpdaterState {
    status: Mutex<Value>,
    pending: Mutex<Option<PendingAsset>>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            status: Mutex::new(json!({
                "state": "idle",
                "currentVersion": current_version(),
            })),
            pending: Mutex::new(None),
        }
    }
}

impl UpdaterState {
    pub fn get_status(&self) -> Value {
        self.status
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| json!({ "state": "idle", "currentVersion": current_version() }))
    }

    fn set_status(&self, v: Value) {
        if let Ok(mut g) = self.status.lock() {
            *g = v;
        }
    }
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V')
        .split(['-', '+'])
        .next()
        .unwrap_or("");
    let mut parts = cleaned.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, remote: &str) -> bool {
    match (parse_semver(current), parse_semver(remote)) {
        (Some(c), Some(r)) => r > c,
        _ => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LatestYmlManifest {
    version: String,
    file: String,
    size: u64,
    sha512: Option<String>,
}

fn parse_latest_yml_manifest(yml: &str) -> Option<LatestYmlManifest> {
    let mut version: Option<String> = None;
    let mut file: Option<String> = None;
    let mut size: u64 = 0;
    let mut sha512: Option<String> = None;

    for raw in yml.lines() {
        let trimmed = raw.trim().trim_start_matches("- ").trim();
        if let Some(rest) = trimmed.strip_prefix("version:") {
            let v = rest.trim().trim_matches('\'').trim_matches('"').trim_start_matches('v').trim_start_matches('V');
            if !v.is_empty() {
                version = Some(v.to_string());
            }
        } else if let Some(rest) = trimmed.strip_prefix("path:") {
            let v = rest.trim().trim_matches('\'').trim_matches('"');
            if !v.is_empty() {
                file = Some(v.to_string());
            }
        } else if let Some(rest) = trimmed.strip_prefix("url:") {
            if file.is_none() {
                let v = rest.trim().trim_matches('\'').trim_matches('"');
                if !v.is_empty() {
                    file = Some(v.to_string());
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("size:") {
            if let Ok(n) = rest.trim().trim_matches('\'').trim_matches('"').parse::<u64>() {
                size = n;
            }
        } else if let Some(rest) = trimmed.strip_prefix("sha512:") {
            let v = rest.trim().trim_matches('\'').trim_matches('"');
            if !v.is_empty() {
                sha512 = Some(v.to_string());
            }
        }
    }

    let ver = version?;
    let name = file.unwrap_or_else(|| format!("ReadX-Setup-{ver}.exe"));
    Some(LatestYmlManifest {
        version: ver,
        file: name,
        size,
        sha512,
    })
}

fn parse_latest_yml_sha512(yml: &str) -> Option<String> {
    parse_latest_yml_manifest(yml).and_then(|m| m.sha512)
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("ReadX-Rust/{}", current_version()))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))
}

pub async fn check_for_updates(state: &Arc<UpdaterState>) -> Value {
    let cur = current_version().to_string();
    let checking = json!({
        "state": "checking",
        "currentVersion": cur,
    });
    state.set_status(checking);

    let client = match build_http_client(20) {
        Ok(c) => c,
        Err(e) => {
            let st = json!({
                "state": "error",
                "currentVersion": cur,
                "operation": "check",
                "message": e,
            });
            state.set_status(st.clone());
            return st;
        }
    };

    // 1. 优先直连 GitHub Releases CDN 的 latest.yml（无 API 速率限制，不会因共享出口触发 403）
    if let Ok(yml_resp) = client.get(LATEST_YML_URL).send().await {
        if yml_resp.status().is_success() {
            if let Ok(yml_text) = yml_resp.text().await {
                if let Some(manifest) = parse_latest_yml_manifest(&yml_text) {
                    if !is_newer_version(&cur, &manifest.version) {
                        if let Ok(mut p) = state.pending.lock() {
                            *p = None;
                        }
                        let st = json!({
                            "state": "current",
                            "currentVersion": cur,
                            "version": manifest.version,
                            "message": "当前已是最新版本",
                        });
                        state.set_status(st.clone());
                        return st;
                    }

                    // 有新版本：尽力拉取 Release notes（API 被限流也不影响正常更新）
                    let release_notes = match client
                        .get(LATEST_RELEASE_URL)
                        .header("Accept", "application/vnd.github+json")
                        .send()
                        .await
                    {
                        Ok(r) if r.status().is_success() => r
                            .json::<Value>()
                            .await
                            .ok()
                            .and_then(|v| v.get("body").and_then(|b| b.as_str()).map(str::to_string))
                            .unwrap_or_default()
                            .trim()
                            .to_string(),
                        _ => String::new(),
                    };

                    let dl_url = if manifest.file.starts_with("http://") || manifest.file.starts_with("https://") {
                        manifest.file.clone()
                    } else {
                        format!("{RELEASE_DOWNLOAD_BASE}/v{}/{}", manifest.version, manifest.file)
                    };

                    if let Ok(mut p) = state.pending.lock() {
                        *p = Some(PendingAsset {
                            version: manifest.version.clone(),
                            name: manifest.file,
                            url: dl_url,
                            size: manifest.size,
                            expected_sha512: manifest.sha512,
                            latest_yml_url: Some(LATEST_YML_URL.to_string()),
                            downloaded_path: None,
                            release_notes: release_notes.clone(),
                        });
                    }

                    let st = json!({
                        "state": "available",
                        "currentVersion": cur,
                        "version": manifest.version,
                        "releaseNotes": release_notes,
                    });
                    state.set_status(st.clone());
                    return st;
                }
            }
        }
    }

    // 2. 回退到 GitHub REST API（仅当 latest.yml 不可达或缺失时）
    let resp = match client
        .get(LATEST_RELEASE_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let st = json!({
                "state": "error",
                "currentVersion": cur,
                "operation": "check",
                "message": format!("检查更新失败：{e}"),
            });
            state.set_status(st.clone());
            return st;
        }
    };

    if !resp.status().is_success() {
        let st = json!({
            "state": "error",
            "currentVersion": cur,
            "operation": "check",
            "message": format!("GitHub 接口返回异常状态 HTTP {}", resp.status().as_u16()),
        });
        state.set_status(st.clone());
        return st;
    }

    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            let st = json!({
                "state": "error",
                "currentVersion": cur,
                "operation": "check",
                "message": format!("解析更新信息失败：{e}"),
            });
            state.set_status(st.clone());
            return st;
        }
    };

    let tag = body.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let remote_ver = tag.trim_start_matches('v').trim_start_matches('V').to_string();
    let release_notes = body.get("body").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();

    if remote_ver.is_empty() || !is_newer_version(&cur, &remote_ver) {
        if let Ok(mut p) = state.pending.lock() {
            *p = None;
        }
        let st = json!({
            "state": "current",
            "currentVersion": cur,
            "version": if remote_ver.is_empty() { cur.clone() } else { remote_ver },
            "message": "当前已是最新版本",
        });
        state.set_status(st.clone());
        return st;
    }

    let assets = body.get("assets").and_then(|v| v.as_array());
    let mut setup_asset: Option<(String, String, u64)> = None;
    let mut zip_asset: Option<(String, String, u64)> = None;
    let mut latest_yml_url: Option<String> = None;

    if let Some(list) = assets {
        for a in list {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let url = a.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or("");
            let size = a.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            if name.eq_ignore_ascii_case("latest.yml") {
                latest_yml_url = Some(url.to_string());
            } else if name.to_ascii_lowercase().starts_with("readx-setup-") && name.to_ascii_lowercase().ends_with(".exe") {
                setup_asset = Some((name.to_string(), url.to_string(), size));
            } else if name.to_ascii_lowercase().contains("windows-x64") && name.to_ascii_lowercase().ends_with(".zip") {
                zip_asset = Some((name.to_string(), url.to_string(), size));
            }
        }
    }

    let chosen = setup_asset.or(zip_asset);
    let Some((name, url, size)) = chosen else {
        let st = json!({
            "state": "unavailable",
            "currentVersion": cur,
            "version": remote_ver,
            "releaseNotes": release_notes,
            "message": "已发现新版本，但当前 Release 尚未上传 Windows 安装包。",
        });
        state.set_status(st.clone());
        return st;
    };

    if let Ok(mut p) = state.pending.lock() {
        *p = Some(PendingAsset {
            version: remote_ver.clone(),
            name,
            url,
            size,
            expected_sha512: None,
            latest_yml_url,
            downloaded_path: None,
            release_notes: release_notes.clone(),
        });
    }

    let st = json!({
        "state": "available",
        "currentVersion": cur,
        "version": remote_ver,
        "releaseNotes": release_notes,
    });
    state.set_status(st.clone());
    st
}

pub async fn download_update<F>(state: &Arc<UpdaterState>, mut on_progress: F) -> Value
where
    F: FnMut(Value),
{
    let cur = current_version().to_string();
    let pending = state.pending.lock().ok().and_then(|g| g.clone());
    let Some(asset) = pending else {
        let st = json!({
            "state": "error",
            "currentVersion": cur,
            "operation": "check",
            "message": "请先检查是否有可用更新。",
        });
        state.set_status(st.clone());
        return st;
    };

    let client = match build_http_client(300) {
        Ok(c) => c,
        Err(e) => {
            let st = json!({
                "state": "error",
                "currentVersion": cur,
                "version": asset.version,
                "operation": "download",
                "message": e,
            });
            state.set_status(st.clone());
            return st;
        }
    };

    let start_st = json!({
        "state": "downloading",
        "currentVersion": cur,
        "version": asset.version,
        "releaseNotes": asset.release_notes,
        "percent": 0,
    });
    state.set_status(start_st.clone());
    on_progress(start_st);

    let mut resp = match client.get(&asset.url).send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            let st = json!({
                "state": "error",
                "currentVersion": cur,
                "version": asset.version,
                "operation": "download",
                "message": format!("下载更新包失败：HTTP {}", r.status().as_u16()),
            });
            state.set_status(st.clone());
            return st;
        }
        Err(e) => {
            let st = json!({
                "state": "error",
                "currentVersion": cur,
                "version": asset.version,
                "operation": "download",
                "message": format!("下载更新包失败：{e}"),
            });
            state.set_status(st.clone());
            return st;
        }
    };

    let total = resp.content_length().unwrap_or(asset.size).max(1);
    let update_dir = std::env::temp_dir().join("readx-update");
    if let Err(e) = std::fs::create_dir_all(&update_dir) {
        let st = json!({
            "state": "error",
            "currentVersion": cur,
            "version": asset.version,
            "operation": "download",
            "message": format!("创建更新临时目录失败：{e}"),
        });
        state.set_status(st.clone());
        return st;
    }

    let safe_name = asset.name.replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_");
    let dest = update_dir.join(&safe_name);
    let mut file = match std::fs::File::create(&dest) {
        Ok(f) => f,
        Err(e) => {
            let st = json!({
                "state": "error",
                "currentVersion": cur,
                "version": asset.version,
                "operation": "download",
                "message": format!("创建安装包文件失败：{e}"),
            });
            state.set_status(st.clone());
            return st;
        }
    };

    let mut hasher = Sha512::new();
    let mut downloaded: u64 = 0;
    let mut last_pct: i64 = -1;

    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if let Err(e) = file.write_all(&chunk) {
                    let _ = std::fs::remove_file(&dest);
                    let st = json!({
                        "state": "error",
                        "currentVersion": cur,
                        "version": asset.version,
                        "operation": "download",
                        "message": format!("写入安装包失败：{e}"),
                    });
                    state.set_status(st.clone());
                    return st;
                }
                hasher.update(&chunk);
                downloaded += chunk.len() as u64;
                let pct = ((downloaded as f64 / total as f64) * 100.0).min(100.0).round() as i64;
                if pct != last_pct && (pct == 100 || pct - last_pct >= 2) {
                    last_pct = pct;
                    let prog = json!({
                        "state": "downloading",
                        "currentVersion": cur,
                        "version": asset.version,
                        "releaseNotes": asset.release_notes,
                        "percent": pct,
                    });
                    state.set_status(prog.clone());
                    on_progress(prog);
                }
            }
            Ok(None) => break,
            Err(e) => {
                let _ = std::fs::remove_file(&dest);
                let st = json!({
                    "state": "error",
                    "currentVersion": cur,
                    "version": asset.version,
                    "operation": "download",
                    "message": format!("下载中断：{e}"),
                });
                state.set_status(st.clone());
                return st;
            }
        }
    }
    let _ = file.flush();
    drop(file);

    if downloaded == 0 || (asset.size > 0 && downloaded != asset.size) {
        let _ = std::fs::remove_file(&dest);
        let st = json!({
            "state": "error",
            "currentVersion": cur,
            "version": asset.version,
            "operation": "download",
            "message": format!("安装包大小校验失败（已下载 {downloaded}，预期 {}）", asset.size),
        });
        state.set_status(st.clone());
        return st;
    }

    // 若具备预期 SHA-512（来自 latest.yml），或 Release 附带 latest.yml，则严格校验
    if dest.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
        let mut expected_sha = asset.expected_sha512.clone();
        if expected_sha.is_none() {
            if let Some(ref yml_url) = asset.latest_yml_url {
                if let Ok(r) = client.get(yml_url).send().await {
                    if let Ok(yml_text) = r.text().await {
                        expected_sha = parse_latest_yml_sha512(&yml_text);
                    }
                }
            }
        }
        if let Some(expected_b64) = expected_sha {
            let actual_b64 = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
            if actual_b64 != expected_b64 {
                let _ = std::fs::remove_file(&dest);
                let st = json!({
                    "state": "error",
                    "currentVersion": cur,
                    "version": asset.version,
                    "operation": "download",
                    "message": "安装包 SHA-512 校验失败，已自动清除。",
                });
                state.set_status(st.clone());
                return st;
            }
        }
    }

    if let Ok(mut p) = state.pending.lock() {
        if let Some(ref mut item) = *p {
            item.downloaded_path = Some(dest);
        }
    }

    let done = json!({
        "state": "downloaded",
        "currentVersion": cur,
        "version": asset.version,
        "releaseNotes": asset.release_notes,
    });
    state.set_status(done.clone());
    done
}

pub fn launch_installer(state: &Arc<UpdaterState>) -> Result<Value, String> {
    let cur = current_version().to_string();
    let pending = state.pending.lock().ok().and_then(|g| g.clone());
    let Some(asset) = pending else {
        return Err("没有可安装的更新包".into());
    };
    let Some(path) = asset.downloaded_path else {
        return Err("更新包尚未下载完成".into());
    };
    if !path.is_file() {
        return Err("更新包文件不存在，请重新下载".into());
    }

    let is_exe = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"));

    if is_exe {
        std::process::Command::new(&path)
            .args(["--updated", "/S", "--force-run"])
            .spawn()
            .map_err(|e| format!("启动安装程序失败：{e}"))?;
        let st = json!({
            "state": "downloaded",
            "currentVersion": cur,
            "version": asset.version,
            "message": "正在启动安装程序并重启 ReadX…",
        });
        state.set_status(st.clone());
        Ok(st)
    } else {
        if let Some(parent) = path.parent() {
            let _ = std::process::Command::new("explorer.exe").arg(parent).spawn();
        }
        Err("当前更新包为绿色 ZIP，已为你打开所在目录，请退出后解压覆盖。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_and_suffix() {
        assert!(is_newer_version("2.1.3-rust", "2.5.0"));
        assert!(is_newer_version("2.5.0", "v2.5.1"));
        assert!(!is_newer_version("2.5.1", "v2.5.1"));
        assert!(!is_newer_version("2.5.1", "v2.5.0"));
    }

    #[test]
    fn extracts_sha512_from_latest_yml() {
        let sample = "version: 2.5.1\nfiles:\n  - url: ReadX-Setup-2.5.1.exe\n    sha512: abc123==\n    size: 44808969\npath: ReadX-Setup-2.5.1.exe\nsha512: abc123==\n";
        let m = parse_latest_yml_manifest(sample).expect("manifest");
        assert_eq!(m.version, "2.5.1");
        assert_eq!(m.file, "ReadX-Setup-2.5.1.exe");
        assert_eq!(m.size, 44808969);
        assert_eq!(m.sha512.as_deref(), Some("abc123=="));
        assert_eq!(parse_latest_yml_sha512(sample).as_deref(), Some("abc123=="));
    }
}
