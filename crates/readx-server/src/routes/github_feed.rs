//! GitHub 瀑布流探索接口（供研究工作台「GitHub 刷刷」小红书式卡片流使用）。
//! 内置内存 TTL 缓存与超时保护，避免前端直接请求触发 CORS 或频率限制。

use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use chrono::{Duration as ChronoDuration, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const FEED_CACHE_TTL: Duration = Duration::from_secs(600);
const README_CACHE_TTL: Duration = Duration::from_secs(900);
const STARRED_CACHE_TTL: Duration = Duration::from_secs(300);
const SAVED_REPOS_KEY: &str = "github.feed.saved.v1";
const GITHUB_AUTH_KEY: &str = "github.auth.v1";

fn user_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn starred_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn invalidate_starred_cache() {
    if let Ok(mut guard) = starred_cache().lock() {
        guard.clear();
    }
}

fn load_saved_auth(state: &AppState) -> (Option<String>, Option<Value>) {
    let val = state
        .load_app_state_value(GITHUB_AUTH_KEY)
        .ok()
        .flatten();
    let user = val
        .as_ref()
        .and_then(|v| v.get("user"))
        .filter(|u| u.is_object())
        .cloned();

    // 优先读取 AES-256-GCM 密文存储的 tokenEncrypted
    if let Some(enc) = val
        .as_ref()
        .and_then(|v| v.get("tokenEncrypted"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(plain) = crate::mail::decrypt_secret(&state.cfg.data_root, enc) {
            let trimmed = plain.trim().to_string();
            if !trimmed.is_empty() {
                return (Some(trimmed), user);
            }
        }
    }

    // 兼容旧版明文 token，并在首次读取时自动原位升级为 AES-256-GCM 密文
    let legacy_plain = val
        .as_ref()
        .and_then(|v| v.get("token"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    if let Some(ref plain) = legacy_plain {
        if let Ok(enc) = crate::mail::encrypt_secret(&state.cfg.data_root, plain) {
            let _ = state.save_app_state_value(
                GITHUB_AUTH_KEY,
                &json!({ "tokenEncrypted": enc, "user": user }),
            );
        }
    }
    (legacy_plain, user)
}

fn save_encrypted_auth(state: &AppState, plain_token: &str, user: &Value) -> Result<(), String> {
    let enc = crate::mail::encrypt_secret(&state.cfg.data_root, plain_token.trim())
        .map_err(|e| e.to_string())?;
    state
        .save_app_state_value(
            GITHUB_AUTH_KEY,
            &json!({ "tokenEncrypted": enc, "user": user }),
        )
        .map_err(|e| e.to_string())
}

pub(crate) fn resolve_github_token(state: &AppState) -> Option<String> {
    let (saved, _) = load_saved_auth(state);
    if saved.is_some() {
        return saved;
    }
    std::env::var("GITHUB_TOKEN")
        .or_else(|_| std::env::var("GH_TOKEN"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn apply_gh_headers(req: reqwest::RequestBuilder, token: Option<&str>) -> reqwest::RequestBuilder {
    let mut r = req
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28");
    if let Some(t) = token {
        if !t.is_empty() {
            r = r.bearer_auth(t);
        }
    }
    r
}

fn mask_token_hint(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    if chars.len() <= 8 {
        return "****".into();
    }
    let prefix: String = chars[..4].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}…{suffix}")
}

fn map_user_profile(v: &Value) -> Value {
    json!({
        "login": v.get("login").and_then(|x| x.as_str()).unwrap_or(""),
        "name": v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
        "avatarUrl": v.get("avatar_url").and_then(|x| x.as_str()).unwrap_or(""),
        "bio": v.get("bio").and_then(|x| x.as_str()).unwrap_or(""),
        "company": v.get("company").and_then(|x| x.as_str()).unwrap_or(""),
        "location": v.get("location").and_then(|x| x.as_str()).unwrap_or(""),
        "blog": v.get("blog").and_then(|x| x.as_str()).unwrap_or(""),
        "htmlUrl": v.get("html_url").and_then(|x| x.as_str()).unwrap_or(""),
        "publicRepos": v.get("public_repos").and_then(|x| x.as_u64()).unwrap_or(0),
        "followers": v.get("followers").and_then(|x| x.as_u64()).unwrap_or(0),
        "following": v.get("following").and_then(|x| x.as_u64()).unwrap_or(0),
        "type": v.get("type").and_then(|x| x.as_str()).unwrap_or("User"),
    })
}

pub(crate) async fn read_response_text_capped(mut resp: reqwest::Response, max_bytes: usize) -> Option<String> {
    let mut buf = Vec::with_capacity(max_bytes.min(32 * 1024));
    while let Ok(Some(chunk)) = resp.chunk().await {
        let remain = max_bytes.saturating_sub(buf.len());
        if remain == 0 {
            break;
        }
        if chunk.len() <= remain {
            buf.extend_from_slice(&chunk);
        } else {
            buf.extend_from_slice(&chunk[..remain]);
            break;
        }
    }
    if buf.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(&buf).into_owned())
    }
}

pub(crate) async fn enrich_items_with_readme_covers(items: &mut [Value]) {
    let sem = Arc::new(tokio::sync::Semaphore::new(12));
    let mut handles = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let full = item.get("fullName").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let br = item.get("defaultBranch").and_then(|v| v.as_str()).unwrap_or("main").to_string();
        let sem_c = sem.clone();
        handles.push(tokio::spawn(async move {
            if full.is_empty() {
                return (idx, Vec::new());
            }
            let _permit = sem_c.acquire_owned().await.ok();
            let imgs = fetch_readme_cover_urls(&full, &br).await;
            (idx, imgs)
        }));
    }
    for h in handles {
        if let Ok((idx, imgs)) = h.await {
            if !imgs.is_empty() {
                if let Some(obj) = items.get_mut(idx).and_then(|v| v.as_object_mut()) {
                    obj.insert("readmeImageUrl".into(), json!(imgs[0]));
                    obj.insert("readmeImages".into(), json!(imgs));
                }
            }
        }
    }
}

pub(crate) fn is_valid_gh_seg(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s != "."
        && s != ".."
        && !s.contains("..")
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn feed_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn readme_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn readme_img_cache() -> &'static Mutex<HashMap<String, (Instant, Vec<String>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<String>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn cover_http_client() -> reqwest::Client {
    crate::http_client::public_client(Duration::from_millis(1500), concat!("ReadX-GitHub-Feed/", env!("CARGO_PKG_VERSION")))
}

fn is_badge_or_junk_url(url: &str, alt: &str) -> bool {
    let low = url.to_lowercase();
    let alt_low = alt.to_lowercase();
    let bad_hosts = [
        "img.shields.io",
        "shields.io",
        "badge.fury.io",
        "badgen.net",
        "forthebadge.com",
        "star-history.com",
        "trendshift.io",
        "codecov.io",
        "coveralls.io",
        "travis-ci.org",
        "travis-ci.com",
        "circleci.com",
        "app.codacy.com",
        concat!("hits.", "seeyoufarm", ".com"),
        "visitor-badge",
        "komarev.com",
        "github-readme-stats",
        "vercel.com/button",
        "buymeacoffee.com",
        "ko-fi.com",
        "opencollective.com",
        "patreon.com",
        "coderabbit.ai",
        "actions/workflows",
        "raw.githubusercontent.com/sindresorhus/awesome",
        "awesome.re/badge",
    ];
    if bad_hosts.iter().any(|h| low.contains(h)) {
        return true;
    }
    let bad_tokens = [
        "badge",
        "shield",
        "sponsor",
        "donate",
        "license",
        "stargazers",
        "stars.svg",
        "forks.svg",
        "discord",
        "twitter",
        "youtube-badge",
        "button",
        "icon-",
        "favicon",
        "avatar",
        "star_history",
    ];
    if bad_tokens.iter().any(|t| low.contains(t) || alt_low.contains(t)) {
        return true;
    }
    false
}

fn resolve_readme_image_url(raw: &str, full_name: &str, branch: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'' || c == '<' || c == '>');
    if trimmed.is_empty() || trimmed.starts_with("data:") || trimmed.starts_with('#') {
        return None;
    }
    let clean = trimmed.split_whitespace().next().unwrap_or(trimmed);
    if clean.starts_with("http://") || clean.starts_with("https://") {
        // 将 github.com/{owner}/{repo}/blob/{branch}/... 转成直链 raw.githubusercontent.com
        if let Some(rest) = clean.strip_prefix("https://github.com/") {
            let parts: Vec<&str> = rest.splitn(5, '/').collect();
            if parts.len() == 5 && parts[2] == "blob" {
                let path = parts[4].split('?').next().unwrap_or(parts[4]);
                return Some(format!(
                    "https://raw.githubusercontent.com/{}/{}/{}/{}",
                    parts[0], parts[1], parts[3], path
                ));
            }
        }
        return Some(clean.to_string());
    }
    if clean.starts_with("//") {
        return Some(format!("https:{clean}"));
    }
    let rel = clean
        .trim_start_matches("./")
        .trim_start_matches('/')
        .split('#')
        .next()
        .unwrap_or("");
    if rel.is_empty() {
        return None;
    }
    Some(format!(
        "https://raw.githubusercontent.com/{full_name}/{branch}/{rel}"
    ))
}

fn extract_small_dimension(tag: &str) -> bool {
    let low = tag.to_lowercase();
    for attr in ["width=", "height="] {
        if let Some(idx) = low.find(attr) {
            let rest = low[idx + attr.len()..].trim_start_matches(|c| c == '"' || c == '\'' || c == ' ');
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(px) = digits.parse::<u32>() {
                if px > 0 && px < 120 {
                    return true;
                }
            }
        }
    }
    false
}

fn looks_like_raster_image(url: &str) -> bool {
    let low = url.split('?').next().unwrap_or(url).to_lowercase();
    low.ends_with(".png")
        || low.ends_with(".jpg")
        || low.ends_with(".jpeg")
        || low.ends_with(".webp")
        || low.ends_with(".gif")
        || low.ends_with(".avif")
        || low.contains("github.com/user-attachments/assets/")
        || low.contains("user-images.githubusercontent.com/")
        || low.contains("private-user-images.githubusercontent.com/")
        || low.contains("cdn.")
}

/// 从 README Markdown 中提取最多 `max_count` 张非徽章真实展示图/动图（优先 demo/preview/screenshot）。
pub(crate) fn extract_readme_images(
    md: &str,
    full_name: &str,
    branch: &str,
    max_count: usize,
) -> Vec<String> {
    let mut raster_candidates: Vec<String> = Vec::new();
    let mut svg_fallbacks: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();

    let mut push_url = |resolved: String| {
        if !seen.insert(resolved.clone()) {
            return;
        }
        if looks_like_raster_image(&resolved) {
            raster_candidates.push(resolved);
        } else if resolved.to_lowercase().contains(".svg") && svg_fallbacks.len() < 2 {
            svg_fallbacks.push(resolved);
        }
    };

    // 1. 扫描 HTML <img ... src="...">（按字节 ASCII 忽略大小写）
    let mut scan_idx = 0usize;
    while scan_idx < md.len() {
        let Some(rel_pos) = md.as_bytes()[scan_idx..]
            .windows(5)
            .position(|w| w.eq_ignore_ascii_case(b"<img "))
        else {
            break;
        };
        let pos = scan_idx + rel_pos;
        let after = &md[pos..];
        let Some(end) = after.find('>') else { break };
        let tag = &after[..end + 1];
        scan_idx = pos + end + 1;
        if extract_small_dimension(tag) {
            continue;
        }
        let Some(src_rel) = tag
            .as_bytes()
            .windows(4)
            .position(|w| w.eq_ignore_ascii_case(b"src="))
        else {
            continue;
        };
        let val_start = tag[src_rel + 4..].trim_start();
        let raw_url = if let Some(rest) = val_start.strip_prefix('"') {
            rest.split('"').next().unwrap_or("")
        } else if let Some(rest) = val_start.strip_prefix('\'') {
            rest.split('\'').next().unwrap_or("")
        } else {
            val_start.split_whitespace().next().unwrap_or("")
        };
        if let Some(resolved) = resolve_readme_image_url(raw_url, full_name, branch) {
            if is_badge_or_junk_url(&resolved, tag) {
                continue;
            }
            push_url(resolved);
        }
    }

    // 2. 扫描 Markdown ![alt](url)
    let mut mscan = md;
    while let Some(pos) = mscan.find("![") {
        let after = &mscan[pos + 2..];
        let Some(mid) = after.find("](") else {
            mscan = after;
            continue;
        };
        let alt = &after[..mid];
        let url_start = &after[mid + 2..];
        let Some(end) = url_start.find(')') else {
            break;
        };
        let raw_url = &url_start[..end];
        mscan = &url_start[end + 1..];
        if raw_url.trim().starts_with("http") && is_badge_or_junk_url(raw_url, alt) {
            continue;
        }
        if let Some(resolved) = resolve_readme_image_url(raw_url, full_name, branch) {
            if is_badge_or_junk_url(&resolved, alt) {
                continue;
            }
            push_url(resolved);
        }
    }

    // 把包含 demo/preview/screenshot/banner 的核心展示图排在首位
    let preferred_kw = [
        "screenshot",
        "preview",
        "demo",
        "showcase",
        "banner",
        "cover",
        "hero",
        "overview",
        "pipeline",
        "framework",
        "arch",
        "ui",
    ];
    if let Some(best_idx) = raster_candidates.iter().position(|u| {
        let low = u.to_lowercase();
        preferred_kw.iter().any(|k| low.contains(k))
    }) {
        if best_idx > 0 {
            let best = raster_candidates.remove(best_idx);
            raster_candidates.insert(0, best);
        }
    }

    if raster_candidates.is_empty() {
        svg_fallbacks.into_iter().take(max_count).collect()
    } else {
        raster_candidates.into_iter().take(max_count).collect()
    }
}

async fn fetch_readme_cover_urls(full_name: &str, default_branch: &str) -> Vec<String> {
    let key = full_name.to_string();
    if let Ok(guard) = readme_img_cache().lock() {
        if let Some((at, cached)) = guard.get(&key) {
            if at.elapsed() < Duration::from_secs(1800) {
                return cached.clone();
            }
        }
    }

    let client = cover_http_client();
    let branch = if default_branch.trim().is_empty() {
        "main"
    } else {
        default_branch.trim()
    };
    let mut found: Vec<String> = Vec::new();
    let raw_url = format!("https://raw.githubusercontent.com/{full_name}/{branch}/README.md");
    if let Ok(resp) = client.get(&raw_url).send().await {
        if resp.status().is_success() {
            if let Some(text) = read_response_text_capped(resp, 96 * 1024).await {
                let snippet: String = text.chars().take(32_000).collect();
                found = extract_readme_images(&snippet, full_name, branch, 4);
            }
        }
    }

    if let Ok(mut guard) = readme_img_cache().lock() {
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(key, (Instant::now(), found.clone()));
    }
    found
}

pub(crate) fn http_client() -> reqwest::Client {
    crate::http_client::public_client(Duration::from_secs(15), concat!("ReadX-GitHub-Feed/", env!("CARGO_PKG_VERSION")))
}

/// 发起任意 HTTP 方法的 GitHub API 请求（自动走系统代理 + 代理失败直连回退 + 空请求体补 Content-Length: 0）。
pub(crate) async fn send_github_method(
    method: reqwest::Method,
    url: &str,
    token: Option<&str>,
) -> Result<reqwest::Response, String> {
    let used_proxy = if crate::http_client::is_proxy_cooled_down() {
        None
    } else {
        crate::http_client::detect_system_proxy()
    };
    let build = |client: reqwest::Client| {
        let mut req = apply_gh_headers(client.request(method.clone(), url), token);
        if matches!(method, reqwest::Method::PUT | reqwest::Method::DELETE) {
            req = req.header("Content-Length", "0");
        }
        req
    };
    let first = build(http_client()).send().await;
    match first {
        Ok(resp) => Ok(resp),
        Err(err1) => {
            if used_proxy.is_some() {
                crate::http_client::mark_proxy_failed();
                let fallback = build(crate::http_client::direct_client(
                    Duration::from_secs(12),
                    concat!("ReadX-GitHub-Feed/", env!("CARGO_PKG_VERSION")),
                ))
                .send()
                .await;
                match fallback {
                    Ok(resp) => Ok(resp),
                    Err(_) => Err(crate::http_client::format_reqwest_error(&err1)),
                }
            } else {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let retry = build(http_client()).send().await;
                retry.map_err(|err2| crate::http_client::format_reqwest_error(&err2))
            }
        }
    }
}

/// 发起 GitHub GET 请求：自动走系统代理；若代理不可达则回退直连重试一次，若直连瞬断则自动重试一次。
pub(crate) async fn send_github_get(url: &str, token: Option<&str>) -> Result<reqwest::Response, String> {
    send_github_method(reqwest::Method::GET, url, token).await
}

#[derive(Debug, Deserialize)]
pub struct FeedQuery {
    pub category: Option<String>,
    pub q: Option<String>,
    pub window: Option<String>,
    pub page: Option<u32>,
    pub refresh: Option<u8>,
}

#[derive(Debug, Deserialize)]
pub struct ReadmeQuery {
    pub owner: String,
    pub repo: String,
    pub branch: Option<String>,
    pub file: Option<String>,
}

fn build_search_query(category: &str, custom_q: &str, window: &str) -> String {
    let trimmed_q = custom_q.trim();
    if !trimmed_q.is_empty() {
        return trimmed_q.to_string();
    }
    let cutoff_days = match window {
        "week" => 7,
        "month" => 30,
        "year" => 365,
        _ => 30,
    };
    let since = (Utc::now() - ChronoDuration::days(cutoff_days))
        .format("%Y-%m-%d")
        .to_string();
    let pushed_recent = (Utc::now() - ChronoDuration::days(cutoff_days.max(30)))
        .format("%Y-%m-%d")
        .to_string();

    if window == "all" {
        return match category {
            "ai" => "topic:llm OR topic:ai-agent OR topic:rag".into(),
            "cv" => "topic:computer-vision OR \"medical imaging\" OR \"3d reconstruction\"".into(),
            "rust" => "language:rust stars:>500".into(),
            "python" => "language:python topic:machine-learning stars:>1000".into(),
            "tools" => "topic:cli OR topic:developer-tools stars:>1000".into(),
            "skills" => "mcp-server OR \"claude skill\" OR \"agent skills\"".into(),
            _ => "stars:>5000".into(),
        };
    }

    match category {
        "ai" => format!("(llm OR agent OR rag OR transformer) pushed:>{pushed_recent} stars:>50"),
        "cv" => format!(
            "(vision OR medical OR diffusion OR 3dgs OR segmentation OR cbct) pushed:>{pushed_recent} stars:>15"
        ),
        "rust" => format!("language:rust created:>{since} stars:>10"),
        "python" => format!("language:python (pytorch OR ml OR research OR llm) created:>{since} stars:>15"),
        "tools" => format!("(cli OR terminal OR productivity OR devtools OR \"self-hosted\") created:>{since} stars:>20"),
        "skills" => format!("(mcp OR \"claude code\" OR \"agent skill\" OR \"ai workflow\") pushed:>{pushed_recent} stars:>15"),
        _ => format!("created:>{since} stars:>15"),
    }
}

pub(crate) fn map_repo_item(v: &Value) -> Option<Value> {
    let id = v.get("id")?.as_u64()?;
    let full_name = v.get("full_name")?.as_str()?;
    let name = v.get("name").and_then(|x| x.as_str()).unwrap_or(full_name);
    let owner_obj = v.get("owner");
    let owner = owner_obj
        .and_then(|o| o.get("login"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let owner_avatar = owner_obj
        .and_then(|o| o.get("avatar_url"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let topics: Vec<String> = v
        .get("topics")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.as_str().map(String::from))
                .take(6)
                .collect()
        })
        .unwrap_or_default();
    let license = v
        .get("license")
        .and_then(|l| l.get("spdx_id").or_else(|| l.get("name")))
        .and_then(|x| x.as_str())
        .filter(|s| *s != "NOASSERTION")
        .unwrap_or("");
    let og_image = format!("https://opengraph.githubassets.com/1/{full_name}");

    Some(json!({
        "id": id,
        "fullName": full_name,
        "name": name,
        "owner": owner,
        "ownerAvatar": owner_avatar,
        "description": v.get("description").and_then(|x| x.as_str()).unwrap_or(""),
        "language": v.get("language").and_then(|x| x.as_str()).unwrap_or(""),
        "stars": v.get("stargazers_count").and_then(|x| x.as_u64()).unwrap_or(0),
        "forks": v.get("forks_count").and_then(|x| x.as_u64()).unwrap_or(0),
        "watchers": v.get("watchers_count").and_then(|x| x.as_u64()).unwrap_or(0),
        "openIssues": v.get("open_issues_count").and_then(|x| x.as_u64()).unwrap_or(0),
        "topics": topics,
        "license": license,
        "htmlUrl": v.get("html_url").and_then(|x| x.as_str()).unwrap_or(""),
        "homepage": v.get("homepage").and_then(|x| x.as_str()).unwrap_or(""),
        "defaultBranch": v.get("default_branch").and_then(|x| x.as_str()).unwrap_or("main"),
        "createdAt": v.get("created_at").and_then(|x| x.as_str()).unwrap_or(""),
        "updatedAt": v.get("updated_at").and_then(|x| x.as_str()).unwrap_or(""),
        "pushedAt": v.get("pushed_at").and_then(|x| x.as_str()).unwrap_or(""),
        "ogImageUrl": og_image,
    }))
}

pub(crate) async fn search_github_feed_internal(
    state: &AppState,
    raw_category: &str,
    raw_custom_q: &str,
    raw_window: &str,
    raw_page: u32,
    force_refresh: bool,
) -> (StatusCode, Value) {
    let category = raw_category.trim().to_lowercase();
    let category = if category.is_empty() { "discover".to_string() } else { category };
    let custom_q = raw_custom_q.trim().to_string();
    let window = raw_window.trim().to_lowercase();
    let window = if window.is_empty() { "month".to_string() } else { window };
    let page = raw_page.clamp(1, 20);

    let cache_key = format!("{category}|{custom_q}|{window}|{page}");
    if !force_refresh {
        if let Ok(guard) = feed_cache().lock() {
            if let Some((at, val)) = guard.get(&cache_key) {
                if at.elapsed() < FEED_CACHE_TTL {
                    let mut out = val.clone();
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("cached".into(), json!(true));
                    }
                    return (StatusCode::OK, out);
                }
            }
        }
    }

    let search_q = build_search_query(&category, &custom_q, &window);
    let mut url = reqwest::Url::parse("https://api.github.com/search/repositories").unwrap();
    url.query_pairs_mut()
        .append_pair("q", &search_q)
        .append_pair("sort", "stars")
        .append_pair("order", "desc")
        .append_pair("per_page", "24")
        .append_pair("page", &page.to_string());

    let gh_token = resolve_github_token(state);
    let resp = match send_github_get(url.as_str(), gh_token.as_deref()).await {
        Ok(r) => r,
        Err(err) => {
            if let Ok(guard) = feed_cache().lock() {
                if let Some((_, val)) = guard.get(&cache_key) {
                    return (StatusCode::OK, val.clone());
                }
            }
            return (
                StatusCode::BAD_GATEWAY,
                json!({ "error": format!("连接 GitHub 失败：{err}"), "items": [] }),
            );
        }
    };

    let status = resp.status();
    if !status.is_success() {
        let detail = resp.text().await.unwrap_or_default();
        if let Ok(guard) = feed_cache().lock() {
            if let Some((_, val)) = guard.get(&cache_key) {
                let mut out = val.clone();
                if let Some(obj) = out.as_object_mut() {
                    obj.insert("cached".into(), json!(true));
                    obj.insert("note".into(), json!("GitHub 接口暂限流，已展示本地缓存"));
                }
                return (StatusCode::OK, out);
            }
        }
        let msg = if status.as_u16() == 403 || status.as_u16() == 429 {
            "GitHub 搜索接口暂时触发频率限制，请稍等片刻再试（可配置 GITHUB_TOKEN 提升额度）".to_string()
        } else {
            format!("GitHub 返回 HTTP {}: {}", status.as_u16(), detail.chars().take(180).collect::<String>())
        };
        return (
            StatusCode::BAD_GATEWAY,
            json!({ "error": msg, "items": [] }),
        );
    }

    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                json!({ "error": format!("解析 GitHub 响应失败：{err}"), "items": [] }),
            );
        }
    };

    let total_count = body
        .get("total_count")
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let mut items: Vec<Value> = body
        .get("items")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(map_repo_item).collect())
        .unwrap_or_default();
    let has_more = items.len() >= 24 && (page as u64 * 24) < total_count.min(480);

    // 并发从各仓库 README.md 中提取真实展示图/截图作为小红书卡片封面
    enrich_items_with_readme_covers(&mut items).await;

    let payload = json!({
        "items": items,
        "page": page,
        "hasMore": has_more,
        "totalCount": total_count,
        "query": search_q,
        "category": category,
        "window": window,
        "cached": false,
    });

    if let Ok(mut guard) = feed_cache().lock() {
        if guard.len() > 64 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), payload.clone()));
    }

    (StatusCode::OK, payload)
}

/// GET /v1/github/feed
pub async fn github_feed_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<FeedQuery>,
) -> impl IntoResponse {
    let (code, payload) = search_github_feed_internal(
        &state,
        q.category.as_deref().unwrap_or("discover"),
        q.q.as_deref().unwrap_or(""),
        q.window.as_deref().unwrap_or("month"),
        q.page.unwrap_or(1),
        q.refresh.unwrap_or(0) != 0,
    )
    .await;
    (code, Json(payload))
}

pub(crate) async fn fetch_github_readme_internal(
    state: &AppState,
    raw_owner: &str,
    raw_repo: &str,
    raw_branch: &str,
) -> (StatusCode, Value) {
    fetch_github_readme_with_file(state, raw_owner, raw_repo, raw_branch, None).await
}

fn is_safe_readme_file(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 140 || trimmed.starts_with('/') || trimmed.contains("..") {
        return false;
    }
    trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
}

pub(crate) async fn fetch_github_readme_with_file(
    state: &AppState,
    raw_owner: &str,
    raw_repo: &str,
    raw_branch: &str,
    raw_file: Option<&str>,
) -> (StatusCode, Value) {
    let owner = raw_owner.trim();
    let repo = raw_repo.trim();
    let requested_branch = if raw_branch.trim().is_empty() {
        "main"
    } else {
        raw_branch.trim()
    };
    let requested_file = raw_file
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_start_matches("./").trim_start_matches('/'));
    if let Some(f) = requested_file {
        if !is_safe_readme_file(f) {
            return (
                StatusCode::BAD_REQUEST,
                json!({ "error": "README 文件路径无效" }),
            );
        }
    }
    let valid_seg = is_valid_gh_seg;
    if !valid_seg(owner) || !valid_seg(repo) {
        return (
            StatusCode::BAD_REQUEST,
            json!({ "error": "仓库名称格式无效" }),
        );
    }

    let cache_key = format!(
        "{owner}/{repo}|{}",
        requested_file.unwrap_or("__default__")
    );
    if let Ok(guard) = readme_cache().lock() {
        if let Some((at, val)) = guard.get(&cache_key) {
            if at.elapsed() < README_CACHE_TTL {
                return (StatusCode::OK, val.clone());
            }
        }
    }

    let client = http_client();
    let full_name = format!("{owner}/{repo}");
    let primary_branch = if valid_seg(requested_branch) {
        requested_branch
    } else {
        "main"
    };

    let mut fetched_raw: Option<(String, String, String, &'static str)> = None;
    if let Some(f) = requested_file {
        // 指定语言/子路径 README：优先查目标分支，未命中时最多兜底一次 main/master
        let mut branches: Vec<&str> = vec![primary_branch];
        for fb in ["main", "master"] {
            if !branches.contains(&fb) {
                branches.push(fb);
            }
        }
        for br in branches {
            let raw_url = format!("https://raw.githubusercontent.com/{full_name}/{br}/{f}");
            if let Ok(resp) = client.get(&raw_url).send().await {
                if resp.status().is_success() {
                    if let Some(text) = read_response_text_capped(resp, 256 * 1024).await {
                        if !text.trim().is_empty() {
                            fetched_raw = Some((text, br.to_string(), f.to_string(), "raw"));
                            break;
                        }
                    }
                }
            }
        }
    } else {
        // 默认 README：仅尝试 1 次主分支 README.md 直链，未命中立即走 1-RTT GitHub REST /readme 兜底（取代 18 次串行猜测）
        let raw_url = format!("https://raw.githubusercontent.com/{full_name}/{primary_branch}/README.md");
        if let Ok(resp) = client.get(&raw_url).send().await {
            if resp.status().is_success() {
                if let Some(text) = read_response_text_capped(resp, 256 * 1024).await {
                    if !text.trim().is_empty() {
                        fetched_raw = Some((text, primary_branch.to_string(), "README.md".into(), "raw"));
                    }
                }
            }
        }
    }

    // 若 raw 直链未命中，立即回退到 1-RTT GitHub REST API（自动识别默认分支与任意 README 文件名）
    if fetched_raw.is_none() && requested_file.is_none() {
        let url = format!("https://api.github.com/repos/{owner}/{repo}/readme");
        let tok = resolve_github_token(state);
        let build_req = |cli: reqwest::Client| {
            let mut req = cli
                .get(&url)
                .header("Accept", "application/vnd.github.raw+json")
                .header("X-GitHub-Api-Version", "2022-11-28");
            if let Some(ref t) = tok {
                req = req.bearer_auth(t);
            }
            req
        };
        let used_proxy = if crate::http_client::is_proxy_cooled_down() {
            None
        } else {
            crate::http_client::detect_system_proxy()
        };
        let resp_res = match build_req(client).send().await {
            Ok(r) => Ok(r),
            Err(e) if used_proxy.is_some() => {
                crate::http_client::mark_proxy_failed();
                build_req(crate::http_client::direct_client(
                    Duration::from_secs(12),
                    concat!("ReadX-GitHub-Feed/", env!("CARGO_PKG_VERSION")),
                ))
                .send()
                .await
                .map_err(|_| e)
            }
            Err(e) => Err(e),
        };
        if let Ok(resp) = resp_res {
            if resp.status().is_success() {
                if let Some(text) = read_response_text_capped(resp, 256 * 1024).await {
                    if !text.trim().is_empty() {
                        fetched_raw = Some((text, primary_branch.to_string(), "README.md".into(), "api"));
                    }
                }
            }
        }
    }

    let Some((raw, used_branch, used_file, source)) = fetched_raw else {
        return (
            StatusCode::OK,
            json!({
                "owner": owner,
                "repo": repo,
                "branch": requested_branch,
                "file": requested_file.unwrap_or("README.md"),
                "markdown": "",
                "images": [],
                "papers": [],
                "languages": [],
                "badges": [],
                "detectedLang": "other",
                "missing": true,
            }),
        );
    };

    let images = extract_readme_images(&raw, &full_name, &used_branch, 10);
    let papers = crate::routes::github_feed_ext::extract_repo_papers(&raw);
    let badges = crate::routes::github_feed_ext::infer_repo_badges(&raw, "", "", 0);
    let detected_lang = crate::routes::github_feed_ext::detect_readme_lang(&raw);
    let languages = crate::routes::github_feed_ext::discover_readme_languages(
        &raw,
        &full_name,
        &used_branch,
        &used_file,
    )
    .await;

    let max_chars = 60_000;
    let truncated = raw.chars().count() > max_chars;
    let markdown: String = if truncated {
        format!(
            "{}\n\n---\n\n*（README 较长，已截取前段展示，可点击左下角「打开 GitHub」查看全文）*",
            raw.chars().take(max_chars).collect::<String>()
        )
    } else {
        raw
    };

    let payload = json!({
        "owner": owner,
        "repo": repo,
        "branch": used_branch,
        "file": used_file,
        "markdown": markdown,
        "images": images,
        "papers": papers,
        "badges": badges,
        "detectedLang": detected_lang,
        "languages": languages,
        "truncated": truncated,
        "source": source,
    });
    if let Ok(mut guard) = readme_cache().lock() {
        if guard.len() > 80 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), payload.clone()));
    }
    (StatusCode::OK, payload)
}

/// GET /v1/github/readme?owner=...&repo=...&branch=...&file=...
pub async fn github_readme_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ReadmeQuery>,
) -> impl IntoResponse {
    let (code, payload) = fetch_github_readme_with_file(
        &state,
        &q.owner,
        &q.repo,
        q.branch.as_deref().unwrap_or("main"),
        q.file.as_deref(),
    )
    .await;
    (code, Json(payload))
}

pub(crate) fn save_github_repos_internal(
    state: &AppState,
    items: Vec<Value>,
    source: &str,
) -> Result<Vec<Value>, String> {
    let capped: Vec<Value> = items.into_iter().take(300).collect();
    state
        .save_app_state_value(SAVED_REPOS_KEY, &Value::Array(capped.clone()))
        .map_err(|e| e.to_string())?;
    state.publish_sse(
        "github.saved.updated",
        json!({
            "source": source,
            "count": capped.len(),
            "items": capped,
        }),
    );
    Ok(capped)
}

/// GET /v1/github/saved — 读取本地收藏的 GitHub 项目卡片
pub async fn github_saved_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let items = state
        .load_app_state_value(SAVED_REPOS_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    Json(json!({ "items": items }))
}

/// PUT /v1/github/saved — 持久化收藏列表
pub async fn github_saved_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let items = body
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    match save_github_repos_internal(&state, items, "web") {
        Ok(capped) => (StatusCode::OK, Json(json!({ "ok": true, "items": capped }))),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": err })),
        ),
    }
}

/// GET /v1/github/auth — 查询当前已授权 GitHub 账号（不返回明文 token）
pub async fn github_auth_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (token, user) = load_saved_auth(&state);
    if let Some(tok) = token {
        let hint = mask_token_hint(&tok);
        if let Some(u) = user {
            return (
                StatusCode::OK,
                Json(json!({ "authorized": true, "tokenHint": hint, "user": u })),
            );
        }
        // 若只有 token 缺缓存资料，顺手向 GitHub 拉取一次并加密持久化
        if let Ok(resp) = send_github_get("https://api.github.com/user", Some(&tok)).await {
            if resp.status().is_success() {
                if let Ok(raw) = resp.json::<Value>().await {
                    let profile = map_user_profile(&raw);
                    let _ = save_encrypted_auth(&state, &tok, &profile);
                    return (
                        StatusCode::OK,
                        Json(json!({ "authorized": true, "tokenHint": hint, "user": profile })),
                    );
                }
            }
        }
        return (
            StatusCode::OK,
            Json(json!({ "authorized": true, "tokenHint": hint, "user": null })),
        );
    }
    (StatusCode::OK, Json(json!({ "authorized": false, "user": null })))
}

/// PUT /v1/github/auth — 验证并以 AES-256-GCM 密文保存用户 GitHub Token
pub async fn github_auth_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let token = body
        .get("token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if token.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "请输入有效的 GitHub Personal Access Token" })),
        );
    }

    let resp = match send_github_get("https://api.github.com/user", Some(&token)).await {
        Ok(r) => r,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("连接 GitHub 验证失败：{err}") })),
            );
        }
    };
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let msg = if code == 401 {
            "Token 无效或已过期，请确认已复制完整 Token"
        } else {
            "GitHub 验证接口暂时不可用，请稍后重试"
        };
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": msg, "status": code })));
    }

    let raw: Value = match resp.json().await {
        Ok(v) => v,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("解析 GitHub 用户信息失败：{err}") })),
            );
        }
    };
    let profile = map_user_profile(&raw);
    if let Err(err) = save_encrypted_auth(&state, &token, &profile) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": err })),
        );
    }
    if let Ok(mut g) = feed_cache().lock() {
        g.clear();
    }
    if let Ok(mut g) = user_cache().lock() {
        g.clear();
    }

    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "authorized": true,
            "tokenHint": mask_token_hint(&token),
            "user": profile,
        })),
    )
}

/// DELETE /v1/github/auth — 退出 GitHub 授权并清空缓存
pub async fn github_auth_delete(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let _ = state.save_app_state_value(GITHUB_AUTH_KEY, &json!({}));
    if let Ok(mut g) = feed_cache().lock() {
        g.clear();
    }
    if let Ok(mut g) = user_cache().lock() {
        g.clear();
    }
    (StatusCode::OK, Json(json!({ "ok": true, "authorized": false })))
}

#[derive(Debug, Deserialize)]
pub struct UserReposQuery {
    pub login: String,
    pub sort: Option<String>,
    pub page: Option<u32>,
    pub refresh: Option<u8>,
}

/// GET /v1/github/user?login=...&sort=stars|updated&page=1
pub async fn github_user_repos_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<UserReposQuery>,
) -> impl IntoResponse {
    let login = q.login.trim();
    if !is_valid_gh_seg(login) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "无效的 GitHub 用户名" })),
        );
    }
    let sort_mode = q.sort.as_deref().unwrap_or("stars").trim().to_lowercase();
    let page = q.page.unwrap_or(1).clamp(1, 10);
    let force_refresh = q.refresh.unwrap_or(0) != 0;
    let cache_key = format!("user|{login}|{sort_mode}|{page}");

    if !force_refresh {
        if let Ok(guard) = user_cache().lock() {
            if let Some((at, val)) = guard.get(&cache_key) {
                if at.elapsed() < FEED_CACHE_TTL {
                    return (StatusCode::OK, Json(val.clone()));
                }
            }
        }
    }

    let gh_token = resolve_github_token(&state);
    let profile_url = format!("https://api.github.com/users/{login}");
    let repos_url = if sort_mode == "stars" {
        format!("https://api.github.com/users/{login}/repos?per_page=100&sort=pushed&page={page}")
    } else {
        format!("https://api.github.com/users/{login}/repos?per_page=24&sort=updated&page={page}")
    };

    let (prof_res, repos_res) = tokio::join!(
        send_github_get(&profile_url, gh_token.as_deref()),
        send_github_get(&repos_url, gh_token.as_deref())
    );

    let profile = match prof_res {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok().map(|v| map_user_profile(&v)),
        _ => None,
    };

    let resp = match repos_res {
        Ok(r) => r,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("拉取作者仓库失败：{err}"), "items": [] })),
            );
        }
    };
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let msg = if code == 403 || code == 429 {
            "GitHub API 暂时限流，点击右上角授权自己的 GitHub 账号可大幅提升额度"
        } else if code == 404 {
            "未找到该 GitHub 用户"
        } else {
            "拉取作者仓库失败，请稍后重试"
        };
        return (StatusCode::BAD_GATEWAY, Json(json!({ "error": msg, "items": [] })));
    }

    let raw_repos: Vec<Value> = resp.json().await.unwrap_or_default();
    let mut items: Vec<Value> = raw_repos.iter().filter_map(map_repo_item).collect();
    if sort_mode == "stars" {
        items.sort_by(|a, b| {
            let sa = a.get("stars").and_then(|v| v.as_u64()).unwrap_or(0);
            let sb = b.get("stars").and_then(|v| v.as_u64()).unwrap_or(0);
            sb.cmp(&sa)
        });
        items.truncate(30);
    }

    enrich_items_with_readme_covers(&mut items).await;

    let payload = json!({
        "profile": profile,
        "items": items,
        "page": page,
        "sort": sort_mode,
        "hasMore": sort_mode != "stars" && raw_repos.len() >= 24,
    });
    if let Ok(mut guard) = user_cache().lock() {
        if guard.len() > 64 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), payload.clone()));
    }
    (StatusCode::OK, Json(payload))
}

#[derive(Debug, Deserialize)]
pub struct StarredQuery {
    pub page: Option<u32>,
    #[serde(default)]
    pub refresh: Option<u8>,
}

/// GET /v1/github/starred?page=1 — 浏览当前授权账号在 GitHub 上的 Star 仓库（300 秒内存 TTL 缓存）
pub async fn github_starred_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<StarredQuery>,
) -> impl IntoResponse {
    let Some(tok) = resolve_github_token(&state) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "请先在右上角授权 GitHub 账号", "items": [] })),
        );
    };
    let page = q.page.unwrap_or(1).clamp(1, 10);
    let force_refresh = q.refresh.unwrap_or(0) == 1;
    let mut hasher = DefaultHasher::new();
    tok.hash(&mut hasher);
    let cache_key = format!("{:x}:p{page}", hasher.finish());

    if !force_refresh {
        if let Ok(guard) = starred_cache().lock() {
            if let Some((at, val)) = guard.get(&cache_key) {
                if at.elapsed() < STARRED_CACHE_TTL {
                    return (StatusCode::OK, Json(val.clone()));
                }
            }
        }
    }

    let url = format!("https://api.github.com/user/starred?per_page=24&page={page}");
    let resp = match send_github_get(&url, Some(&tok)).await {
        Ok(r) => r,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("拉取我的 Star 失败：{err}"), "items": [] })),
            );
        }
    };
    if !resp.status().is_success() {
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("GitHub 返回 HTTP {}", resp.status().as_u16()), "items": [] })),
        );
    }
    let raw: Vec<Value> = resp.json().await.unwrap_or_default();
    let mut items: Vec<Value> = raw.iter().filter_map(map_repo_item).collect();
    enrich_items_with_readme_covers(&mut items).await;
    let payload = json!({ "items": items, "page": page, "hasMore": raw.len() >= 24 });
    if let Ok(mut guard) = starred_cache().lock() {
        if guard.len() > 32 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), payload.clone()));
    }
    (StatusCode::OK, Json(payload))
}
