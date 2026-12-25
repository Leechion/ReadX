//! 真实 GitHub Releases 跨平台桌面端自动更新器（Windows / macOS / Linux 按平台与芯片架构精准匹配）。
//! - `check`: 优先直连当前操作系统对应的 GitHub Releases CDN 清单（Windows `latest.yml` / macOS `latest-mac.yml` / Linux `latest-linux.yml`，无 API 速率限制），不可达时回退 REST API 并严格按当前平台与架构筛选安装包。
//! - `download`: 流式下载安装包，实时推送 `percent` 进度，校验字节大小与 Base64 SHA-512。
//! - `install`: Windows 拉起 NSIS 静默覆盖安装并自动重启；macOS 自动挂载 `.dmg` / 打开 `.pkg` 并引导替换。

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const WIN_LATEST_YML_URL: &str = "https://github.com/Leechion/ReadX/releases/latest/download/latest.yml";
const MAC_LATEST_YML_URL: &str = "https://github.com/Leechion/ReadX/releases/latest/download/latest-mac.yml";
const LINUX_LATEST_YML_URL: &str = "https://github.com/Leechion/ReadX/releases/latest/download/latest-linux.yml";
const LATEST_RELEASE_URL: &str = "https://api.github.com/repos/Leechion/ReadX/releases/latest";
const RELEASE_TAG_WEB_BASE: &str = "https://github.com/Leechion/ReadX/releases/tag";
const RELEASE_DOWNLOAD_BASE: &str = "https://github.com/Leechion/ReadX/releases/download";

/// 启动后首次静默检测延迟（秒），避开首屏初始化竞争。
pub const AUTO_CHECK_INITIAL_DELAY_SECS: u64 = 15;
/// 后台自动检查更新周期：每 2 小时（7200 秒）检测一次。
pub const AUTO_CHECK_INTERVAL_SECS: u64 = 2 * 60 * 60;

/// 读取自动检测间隔（默认 2 小时；支持 `READX_UPDATE_CHECK_INTERVAL_SECS` 覆盖，最小 60 秒）。
pub fn auto_check_interval() -> Duration {
    let secs = std::env::var("READX_UPDATE_CHECK_INTERVAL_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|s| s.max(60))
        .unwrap_or(AUTO_CHECK_INTERVAL_SECS);
    Duration::from_secs(secs)
}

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

fn default_manifest_filename(ver: &str, target_os: &str, target_arch: &str) -> String {
    match target_os {
        "macos" => {
            if target_arch == "aarch64" {
                format!("ReadX-{ver}-macos-arm64.dmg")
            } else {
                format!("ReadX-{ver}-macos-x64.dmg")
            }
        }
        "linux" => format!("ReadX-{ver}-linux-x64.AppImage"),
        _ => format!("ReadX-Setup-{ver}.exe"),
    }
}

fn parse_latest_yml_manifest_for(yml: &str, target_os: &str, target_arch: &str) -> Option<LatestYmlManifest> {
    let mut version: Option<String> = None;
    let mut file: Option<String> = None;
    let mut size: u64 = 0;
    let mut sha512: Option<String> = None;

    for raw in yml.lines() {
        let trimmed = raw.trim().trim_start_matches("- ").trim();
        if let Some(rest) = trimmed.strip_prefix("version:") {
            let v = rest
                .trim()
                .trim_matches('\'')
                .trim_matches('"')
                .trim_start_matches('v')
                .trim_start_matches('V');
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
    let name = file.unwrap_or_else(|| default_manifest_filename(&ver, target_os, target_arch));
    if !is_asset_compatible_with_os(&name, target_os) {
        return None;
    }
    Some(LatestYmlManifest {
        version: ver,
        file: name,
        size,
        sha512,
    })
}

#[cfg(test)]
fn parse_latest_yml_manifest(yml: &str) -> Option<LatestYmlManifest> {
    parse_latest_yml_manifest_for(yml, "windows", "x86_64")
}

fn parse_latest_yml_sha512_for_file(yml: &str, expected_file: &str, target_os: &str, target_arch: &str) -> Option<String> {
    let m = parse_latest_yml_manifest_for(yml, target_os, target_arch)?;
    let f_base = m.file.rsplit('/').next().unwrap_or(&m.file);
    let exp_base = expected_file.rsplit('/').next().unwrap_or(expected_file);
    if f_base.eq_ignore_ascii_case(exp_base) {
        m.sha512
    } else {
        None
    }
}

fn platform_manifest_url(target_os: &str) -> Option<&'static str> {
    match target_os {
        "windows" => Some(WIN_LATEST_YML_URL),
        "macos" => Some(MAC_LATEST_YML_URL),
        "linux" => Some(LINUX_LATEST_YML_URL),
        _ => None,
    }
}

fn platform_manifest_asset_name(target_os: &str) -> &'static str {
    match target_os {
        "macos" => "latest-mac.yml",
        "linux" => "latest-linux.yml",
        _ => "latest.yml",
    }
}

fn is_asset_compatible_with_os(name: &str, target_os: &str) -> bool {
    let low = name.to_ascii_lowercase();
    match target_os {
        "windows" => {
            !low.ends_with(".dmg")
                && !low.ends_with(".pkg")
                && !low.ends_with(".appimage")
                && !low.ends_with(".deb")
                && !low.contains("macos")
                && !low.contains("darwin")
                && !low.contains("linux")
                && (low.ends_with(".exe") || low.ends_with(".msi") || low.ends_with(".zip"))
        }
        "macos" => {
            !low.ends_with(".exe")
                && !low.ends_with(".msi")
                && !low.ends_with(".appimage")
                && !low.ends_with(".deb")
                && !low.contains("windows")
                && !low.contains("win32")
                && !low.contains("win64")
                && !low.contains("linux")
                && (low.ends_with(".dmg")
                    || low.ends_with(".pkg")
                    || ((low.contains("mac") || low.contains("darwin") || low.contains("osx"))
                        && (low.ends_with(".zip") || low.ends_with(".tar.gz"))))
        }
        "linux" => {
            !low.ends_with(".exe")
                && !low.ends_with(".dmg")
                && !low.contains("windows")
                && !low.contains("macos")
                && !low.contains("darwin")
                && (low.ends_with(".appimage")
                    || low.ends_with(".deb")
                    || (low.contains("linux") && (low.ends_with(".tar.gz") || low.ends_with(".zip"))))
        }
        _ => false,
    }
}

fn arch_matches(name_low: &str, target_arch: &str) -> i32 {
    let mentions_arm = name_low.contains("arm64") || name_low.contains("aarch64") || name_low.contains("apple-silicon");
    let mentions_x64 = name_low.contains("x64") || name_low.contains("x86_64") || name_low.contains("amd64") || name_low.contains("intel");
    let mentions_universal = name_low.contains("universal");

    if target_arch == "aarch64" {
        if mentions_arm {
            3
        } else if mentions_universal {
            2
        } else if mentions_x64 {
            // macOS Rosetta 2 fallback only if no arm64/universal exists; reject on Windows/Linux
            0
        } else {
            1
        }
    } else if mentions_x64 {
        3
    } else if mentions_universal {
        2
    } else if mentions_arm {
        -1
    } else {
        1
    }
}

fn select_release_asset_for_platform(
    assets: &[Value],
    target_os: &str,
    target_arch: &str,
) -> (Option<(String, String, u64)>, Option<String>) {
    let manifest_name = platform_manifest_asset_name(target_os);
    let mut latest_yml_url: Option<String> = None;
    let mut best: Option<((bool, i32, i32), String, String, u64)> = None;

    for a in assets {
        let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let url = a.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or("");
        let size = a.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
        if name.is_empty() || url.is_empty() {
            continue;
        }
        if name.eq_ignore_ascii_case(manifest_name) {
            latest_yml_url = Some(url.to_string());
            continue;
        }
        if !is_asset_compatible_with_os(name, target_os) {
            continue;
        }
        let low = name.to_ascii_lowercase();
        let arch_score = arch_matches(&low, target_arch);
        if arch_score < 0 || (arch_score == 0 && target_os != "macos") {
            continue;
        }
        let format_score = match target_os {
            "windows" => {
                if low.starts_with("readx-setup-") && low.ends_with(".exe") {
                    20
                } else if low.ends_with(".exe") || low.ends_with(".msi") {
                    15
                } else {
                    5
                }
            }
            "macos" => {
                if low.ends_with(".dmg") {
                    20
                } else if low.ends_with(".pkg") {
                    15
                } else {
                    8
                }
            }
            "linux" => {
                if low.ends_with(".appimage") {
                    20
                } else if low.ends_with(".deb") {
                    12
                } else {
                    6
                }
            }
            _ => 0,
        };
        // Prefer native/arch-compatible assets first, then installer format (e.g. Setup .exe over portable .zip),
        // then exact arch match within the same format tier.
        let score = (arch_score > 0, format_score, arch_score);
        if best.as_ref().is_none_or(|b| score > b.0) {
            best = Some((score, name.to_string(), url.to_string(), size));
        }
    }

    (best.map(|(_, n, u, s)| (n, u, s)), latest_yml_url)
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("ReadX-Rust/{}", current_version()))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))
}

/// 从 GitHub Release HTML 页面提取 `<div ... class="markdown-body ...">...</div>` 正文，
/// 作为 REST API 触发 403 速率限制时的更新公告兜底来源。
fn extract_release_notes_from_html(html: &str) -> String {
    let Some(marker_pos) = html.find("markdown-body") else {
        return String::new();
    };
    let after_marker = &html[marker_pos..];
    let Some(open_end) = after_marker.find('>') else {
        return String::new();
    };
    let rest = &after_marker[(open_end + 1)..];
    let bytes = rest.as_bytes();
    let mut depth: i32 = 1;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let tail = &bytes[i..];
            if tail
                .get(..4)
                .is_some_and(|s| s.eq_ignore_ascii_case(b"<div"))
                && tail
                    .get(4)
                    .is_some_and(|c| c.is_ascii_whitespace() || *c == b'>')
            {
                depth += 1;
                i += 4;
                continue;
            }
            if tail
                .get(..6)
                .is_some_and(|s| s.eq_ignore_ascii_case(b"</div>"))
            {
                depth -= 1;
                if depth == 0 {
                    return rest[..i].trim().to_string();
                }
                i += 6;
                continue;
            }
        }
        i += 1;
    }
    String::new()
}

/// 尽力拉取指定版本的更新公告（优先 REST API，被 403 限流时回退公开 Release 页面 HTML）。
async fn fetch_release_notes(client: &reqwest::Client, version: &str) -> String {
    if let Ok(r) = client
        .get(LATEST_RELEASE_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        if r.status().is_success() {
            if let Ok(v) = r.json::<Value>().await {
                let body = v
                    .get("body")
                    .and_then(|b| b.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !body.is_empty() {
                    return body;
                }
            }
        }
    }
    let clean_ver = version.trim().trim_start_matches(['v', 'V']);
    if !clean_ver.is_empty() {
        let web_url = format!("{RELEASE_TAG_WEB_BASE}/v{clean_ver}");
        if let Ok(r) = client.get(&web_url).timeout(Duration::from_secs(10)).send().await {
            if r.status().is_success() {
                if let Ok(html) = r.text().await {
                    let extracted = extract_release_notes_from_html(&html);
                    if !extracted.is_empty() {
                        return extracted;
                    }
                }
            }
        }
    }
    String::new()
}

/// 后台静默自动检查更新（每 2 小时调用一次）：
/// - 若当前正在检查/下载/已下载待安装，直接跳过不打断；
/// - 离线或网络异常时不覆盖现有状态、不弹报错打扰用户；
/// - 检测到新版本（`available`）或确认已是最新（`current`）时更新状态并返回，由主循环推送给前端弹窗公告。
pub async fn check_for_updates_silent(state: &Arc<UpdaterState>) -> Option<Value> {
    let cur_state = state
        .get_status()
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("idle")
        .to_string();
    if matches!(cur_state.as_str(), "checking" | "downloading" | "downloaded") {
        return None;
    }

    let cur = current_version().to_string();
    let target_os = std::env::consts::OS;
    let target_arch = std::env::consts::ARCH;
    let client = build_http_client(20).ok()?;

    // 1. 优先平台专属 GitHub Releases CDN 清单（无 API 速率限制）
    if let Some(manifest_url) = platform_manifest_url(target_os) {
        if let Ok(yml_resp) = client.get(manifest_url).send().await {
            if yml_resp.status().is_success() {
                if let Ok(yml_text) = yml_resp.text().await {
                    if let Some(manifest) =
                        parse_latest_yml_manifest_for(&yml_text, target_os, target_arch)
                    {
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
                            return Some(st);
                        }

                        let release_notes = fetch_release_notes(&client, &manifest.version).await;
                        let dl_url = if manifest.file.starts_with("http://")
                            || manifest.file.starts_with("https://")
                        {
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
                                latest_yml_url: Some(manifest_url.to_string()),
                                downloaded_path: None,
                                release_notes: release_notes.clone(),
                            });
                        }
                        let st = json!({
                            "state": "available",
                            "currentVersion": cur,
                            "version": manifest.version,
                            "releaseNotes": release_notes,
                            "autoDetected": true,
                        });
                        state.set_status(st.clone());
                        return Some(st);
                    }
                }
            }
        }
    }

    // 2. 回退 GitHub REST API（失败则静默忽略，等待下一个 2 小时周期重试）
    let resp = client
        .get(LATEST_RELEASE_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    let tag = body.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let version = tag.trim_start_matches(['v', 'V']).to_string();
    if version.is_empty() {
        return None;
    }
    if !is_newer_version(&cur, &version) {
        if let Ok(mut p) = state.pending.lock() {
            *p = None;
        }
        let st = json!({
            "state": "current",
            "currentVersion": cur,
            "version": version,
            "message": "当前已是最新版本",
        });
        state.set_status(st.clone());
        return Some(st);
    }

    let assets = body
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let (picked, latest_yml_url) = select_release_asset_for_platform(&assets, target_os, target_arch);
    let (asset_name, asset_url, asset_size) = picked?;
    let mut release_notes = body
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if release_notes.is_empty() {
        release_notes = fetch_release_notes(&client, &version).await;
    }
    if let Ok(mut p) = state.pending.lock() {
        *p = Some(PendingAsset {
            version: version.clone(),
            name: asset_name,
            url: asset_url,
            size: asset_size,
            expected_sha512: None,
            latest_yml_url,
            downloaded_path: None,
            release_notes: release_notes.clone(),
        });
    }
    let st = json!({
        "state": "available",
        "currentVersion": cur,
        "version": version,
        "releaseNotes": release_notes,
        "autoDetected": true,
    });
    state.set_status(st.clone());
    Some(st)
}

pub async fn check_for_updates(state: &Arc<UpdaterState>) -> Value {
    let cur = current_version().to_string();
    let target_os = std::env::consts::OS;
    let target_arch = std::env::consts::ARCH;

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

    // 1. 优先直连当前操作系统对应的 GitHub Releases CDN 清单（无 API 速率限制）
    if let Some(manifest_url) = platform_manifest_url(target_os) {
        if let Ok(yml_resp) = client.get(manifest_url).send().await {
            if yml_resp.status().is_success() {
                if let Ok(yml_text) = yml_resp.text().await {
                    if let Some(manifest) = parse_latest_yml_manifest_for(&yml_text, target_os, target_arch) {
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

                        // 有新版本：尽力拉取 Release notes（优先 API，被限流时回退公开 Release 页面 HTML）
                        let release_notes = fetch_release_notes(&client, &manifest.version).await;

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
                                latest_yml_url: Some(manifest_url.to_string()),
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
    }

    // 2. 回退到 GitHub REST API（当平台专属 latest-*.yml 尚未上传或不可达时）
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

    let empty_vec = Vec::new();
    let assets = body.get("assets").and_then(|v| v.as_array()).unwrap_or(&empty_vec);
    let (chosen, latest_yml_url) = select_release_asset_for_platform(assets, target_os, target_arch);

    let Some((name, url, size)) = chosen else {
        if let Ok(mut p) = state.pending.lock() {
            *p = None;
        }
        let os_label = match target_os {
            "macos" => "macOS",
            "linux" => "Linux",
            _ => "Windows",
        };
        let st = json!({
            "state": "unavailable",
            "currentVersion": cur,
            "version": remote_ver,
            "releaseNotes": release_notes,
            "message": format!("已发现新版本 v{remote_ver}，但当前 Release 尚未上传 {os_label} 安装包（可前往 GitHub Releases 查看）。"),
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
    let target_os = std::env::consts::OS;
    let target_arch = std::env::consts::ARCH;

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

    // 若具备预期 SHA-512（来自平台清单文件），或 Release 附带对应清单且文件名吻合，则严格校验
    let mut expected_sha = asset.expected_sha512.clone();
    if expected_sha.is_none() {
        if let Some(ref yml_url) = asset.latest_yml_url {
            if let Ok(r) = client.get(yml_url).send().await {
                if let Ok(yml_text) = r.text().await {
                    expected_sha = parse_latest_yml_sha512_for_file(&yml_text, &asset.name, target_os, target_arch);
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

fn reveal_downloaded_file(path: &std::path::Path) {
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", path.display()))
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg("-R")
            .arg(path)
            .spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(parent) = path.parent() {
            let _ = std::process::Command::new("xdg-open").arg(parent).spawn();
        }
    }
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

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    #[cfg(target_os = "windows")]
    if ext == "exe" {
        std::process::Command::new(&path)
            .args(["--updated", "/S", "--force-run"])
            .spawn()
            .map_err(|e| format!("启动安装程序失败：{e}"))?;
        let st = json!({
            "state": "downloaded",
            "currentVersion": cur,
            "version": asset.version,
            "message": "正在启动安装程序并自动重启 ReadX…",
        });
        state.set_status(st.clone());
        return Ok(st);
    }

    #[cfg(target_os = "macos")]
    if ext == "dmg" || ext == "pkg" {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("打开 macOS 安装镜像失败：{e}"))?;
        let st = json!({
            "state": "downloaded",
            "currentVersion": cur,
            "version": asset.version,
            "message": "已打开新版 macOS 安装镜像并退出当前 ReadX，请将新版拖入 Applications 完成升级。",
        });
        state.set_status(st.clone());
        return Ok(st);
    }

    reveal_downloaded_file(&path);
    #[cfg(target_os = "macos")]
    {
        Err("已在 Finder 中定位下载好的更新压缩包，请退出 ReadX 后解压替换应用。".into())
    }
    #[cfg(target_os = "windows")]
    {
        Err("当前更新包为绿色 ZIP，已在资源管理器中定位该文件，请退出后解压覆盖。".into())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Err("已打开更新包所在目录，请退出 ReadX 后手动替换可执行文件。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_and_suffix() {
        assert!(is_newer_version("2.1.3-rust", "2.5.0"));
        assert!(is_newer_version("2.5.0", "v2.5.2"));
        assert!(!is_newer_version("2.5.2", "v2.5.2"));
        assert!(!is_newer_version("2.5.2", "v2.5.0"));
    }

    #[test]
    fn extracts_sha512_from_latest_yml_and_rejects_wrong_os() {
        let sample = "version: 2.5.2\nfiles:\n  - url: ReadX-Setup-2.5.2.exe\n    sha512: abc123==\n    size: 44808969\npath: ReadX-Setup-2.5.2.exe\nsha512: abc123==\n";
        let m = parse_latest_yml_manifest(sample).expect("windows manifest");
        assert_eq!(m.version, "2.5.2");
        assert_eq!(m.file, "ReadX-Setup-2.5.2.exe");
        assert_eq!(m.size, 44808969);
        assert_eq!(m.sha512.as_deref(), Some("abc123=="));
        assert!(parse_latest_yml_manifest_for(sample, "macos", "aarch64").is_none());
    }

    #[test]
    fn selects_platform_specific_release_assets() {
        let assets = vec![
            json!({ "name": "latest.yml", "browser_download_url": "https://example.com/latest.yml", "size": 200 }),
            json!({ "name": "ReadX-Setup-2.5.2.exe", "browser_download_url": "https://example.com/win.exe", "size": 1000 }),
            json!({ "name": "ReadX-2.5.2-windows-x64.zip", "browser_download_url": "https://example.com/win.zip", "size": 900 }),
        ];
        let (win_pick, win_yml) = select_release_asset_for_platform(&assets, "windows", "x86_64");
        assert_eq!(win_pick.unwrap().0, "ReadX-Setup-2.5.2.exe");
        assert_eq!(win_yml.as_deref(), Some("https://example.com/latest.yml"));

        let (mac_pick, _) = select_release_asset_for_platform(&assets, "macos", "aarch64");
        assert!(mac_pick.is_none());

        let mac_assets = vec![
            json!({ "name": "ReadX-Setup-2.5.2.exe", "browser_download_url": "https://example.com/win.exe", "size": 1000 }),
            json!({ "name": "ReadX-2.5.2-macos-x64.dmg", "browser_download_url": "https://example.com/x64.dmg", "size": 1100 }),
            json!({ "name": "ReadX-2.5.2-macos-arm64.dmg", "browser_download_url": "https://example.com/arm64.dmg", "size": 1200 }),
        ];
        let (arm_pick, _) = select_release_asset_for_platform(&mac_assets, "macos", "aarch64");
        assert_eq!(arm_pick.unwrap().0, "ReadX-2.5.2-macos-arm64.dmg");
    }

    #[test]
    fn extract_release_notes_from_html_parses_nested_markdown_body() {
        let html = r#"<html><body><div class="markdown-body my-3"><h3>新特性</h3><div><ul><li>自动每 2 小时检查更新</li></ul></div></div><div>tail</div></body></html>"#;
        let notes = extract_release_notes_from_html(html);
        assert!(notes.contains("<h3>新特性</h3>"));
        assert!(notes.contains("自动每 2 小时检查更新"));
        assert!(!notes.contains("tail"));
    }

    #[test]
    fn silent_check_skips_when_download_or_install_in_progress() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let st = Arc::new(UpdaterState::default());
        st.set_status(json!({ "state": "downloading", "percent": 42 }));
        assert!(rt.block_on(check_for_updates_silent(&st)).is_none());
        st.set_status(json!({ "state": "downloaded", "version": "2.6.0" }));
        assert!(rt.block_on(check_for_updates_silent(&st)).is_none());
        assert_eq!(AUTO_CHECK_INTERVAL_SECS, 7200);
    }
}
