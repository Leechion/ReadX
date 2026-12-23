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
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const FEED_CACHE_TTL: Duration = Duration::from_secs(600);
const README_CACHE_TTL: Duration = Duration::from_secs(900);
const SAVED_REPOS_KEY: &str = "github.feed.saved.v1";
const GITHUB_AUTH_KEY: &str = "github.auth.v1";

fn user_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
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

fn resolve_github_token(state: &AppState) -> Option<String> {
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

fn apply_gh_headers(req: reqwest::RequestBuilder, token: Option<&str>) -> reqwest::RequestBuilder {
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

async fn read_response_text_capped(mut resp: reqwest::Response, max_bytes: usize) -> Option<String> {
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

async fn enrich_items_with_readme_covers(items: &mut [Value]) {
    let sem = Arc::new(tokio::sync::Semaphore::new(6));
    let mut handles = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let full = item.get("fullName").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let br = item.get("defaultBranch").and_then(|v| v.as_str()).unwrap_or("main").to_string();
        let sem_c = sem.clone();
        handles.push(tokio::spawn(async move {
            if full.is_empty() {
                return (idx, None);
            }
            let _permit = sem_c.acquire_owned().await.ok();
            let img = fetch_readme_cover_url(&full, &br).await;
            (idx, img)
        }));
    }
    for h in handles {
        if let Ok((idx, Some(img_url))) = h.await {
            if let Some(obj) = items.get_mut(idx).and_then(|v| v.as_object_mut()) {
                obj.insert("readmeImageUrl".into(), json!(img_url));
            }
        }
    }
}

fn is_valid_gh_seg(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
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

fn readme_img_cache() -> &'static Mutex<HashMap<String, (Instant, Option<String>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Option<String>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cover_http_client() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_millis(3200))
                .user_agent("ReadX-GitHub-Feed/2.5.3")
                .build()
                .unwrap_or_else(|_| reqwest::Client::new())
        })
        .clone()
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
        "hits.seeyoufarm.com",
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

/// 从 README Markdown 中提取第一张适合作为小红书卡片封面的真实展示图/截图。
fn extract_readme_cover_image(md: &str, full_name: &str, branch: &str) -> Option<String> {
    let mut raster_candidates: Vec<String> = Vec::new();
    let mut svg_fallback: Option<String> = None;

    // 1. 扫描 HTML <img ... src="...">（按字节 ASCII 忽略大小写，避免 Unicode to_lowercase 改变字节偏移）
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
            if looks_like_raster_image(&resolved) {
                raster_candidates.push(resolved);
            } else if svg_fallback.is_none() && resolved.to_lowercase().contains(".svg") {
                svg_fallback = Some(resolved);
            }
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
        // 跳过 [![badge](img)](link) 的外层链接徽章
        if raw_url.trim().starts_with("http") && is_badge_or_junk_url(raw_url, alt) {
            continue;
        }
        if let Some(resolved) = resolve_readme_image_url(raw_url, full_name, branch) {
            if is_badge_or_junk_url(&resolved, alt) {
                continue;
            }
            if looks_like_raster_image(&resolved) {
                raster_candidates.push(resolved);
            } else if svg_fallback.is_none() && resolved.to_lowercase().contains(".svg") {
                svg_fallback = Some(resolved);
            }
        }
    }

    // 优先选择包含 demo/preview/screenshot/banner 的图片，否则取第一张非徽章位图
    let preferred_kw = ["screenshot", "preview", "demo", "showcase", "banner", "cover", "hero", "ui"];
    if let Some(best) = raster_candidates.iter().find(|u| {
        let low = u.to_lowercase();
        preferred_kw.iter().any(|k| low.contains(k))
    }) {
        return Some(best.clone());
    }
    raster_candidates.into_iter().next().or(svg_fallback)
}

async fn fetch_readme_cover_url(full_name: &str, default_branch: &str) -> Option<String> {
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
    let mut found: Option<String> = None;
    for filename in ["README.md", "readme.md", "README.MD"] {
        let raw_url = format!("https://raw.githubusercontent.com/{full_name}/{branch}/{filename}");
        if let Ok(resp) = client.get(&raw_url).send().await {
            if resp.status().is_success() {
                if let Some(text) = read_response_text_capped(resp, 96 * 1024).await {
                    let snippet: String = text.chars().take(24_000).collect();
                    found = extract_readme_cover_image(&snippet, full_name, branch);
                    break;
                }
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

fn http_client() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .user_agent("ReadX-GitHub-Feed/2.5.3")
                .build()
                .unwrap_or_else(|_| reqwest::Client::new())
        })
        .clone()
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
            "(\"computer vision\" OR \"medical imaging\" OR diffusion OR \"gaussian splatting\" OR cbct) pushed:>{pushed_recent} stars:>20"
        ),
        "rust" => format!("language:rust created:>{since} stars:>10"),
        "python" => format!("language:python (pytorch OR ml OR research OR llm) created:>{since} stars:>15"),
        "tools" => format!("(cli OR terminal OR productivity OR devtools OR \"self-hosted\") created:>{since} stars:>20"),
        "skills" => format!("(mcp OR \"claude code\" OR \"agent skill\" OR \"ai workflow\") pushed:>{pushed_recent} stars:>15"),
        _ => format!("created:>{since} stars:>15"),
    }
}

fn map_repo_item(v: &Value) -> Option<Value> {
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
    let req = apply_gh_headers(http_client().get(url), gh_token.as_deref());

    let resp = match req.send().await {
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
    let owner = raw_owner.trim();
    let repo = raw_repo.trim();
    let requested_branch = if raw_branch.trim().is_empty() {
        "main"
    } else {
        raw_branch.trim()
    };
    let valid_seg = is_valid_gh_seg;
    if !valid_seg(owner) || !valid_seg(repo) {
        return (
            StatusCode::BAD_REQUEST,
            json!({ "error": "仓库名称格式无效" }),
        );
    }

    let key = format!("{owner}/{repo}");
    if let Ok(guard) = readme_cache().lock() {
        if let Some((at, val)) = guard.get(&key) {
            if at.elapsed() < README_CACHE_TTL {
                return (StatusCode::OK, val.clone());
            }
        }
    }

    let client = http_client();
    let full_name = format!("{owner}/{repo}");
    let mut candidate_branches: Vec<String> = Vec::new();
    if valid_seg(requested_branch) {
        candidate_branches.push(requested_branch.to_string());
    }
    for fb in ["main", "master"] {
        if !candidate_branches.iter().any(|b| b == fb) {
            candidate_branches.push(fb.to_string());
        }
    }

    let mut fetched_raw: Option<(String, String, &'static str)> = None;
    'outer: for br in &candidate_branches {
        for filename in ["README.md", "readme.md", "README.MD", "Readme.md", "README.rst", "README"] {
            let raw_url = format!("https://raw.githubusercontent.com/{full_name}/{br}/{filename}");
            if let Ok(resp) = client.get(&raw_url).send().await {
                if resp.status().is_success() {
                    if let Some(text) = read_response_text_capped(resp, 256 * 1024).await {
                        if !text.trim().is_empty() {
                            fetched_raw = Some((text, br.clone(), "raw"));
                            break 'outer;
                        }
                    }
                }
            }
        }
    }

    // 若 raw 直链未命中，回退到 GitHub REST API
    if fetched_raw.is_none() {
        let url = format!("https://api.github.com/repos/{owner}/{repo}/readme");
        let mut req = client
            .get(&url)
            .header("Accept", "application/vnd.github.raw+json")
            .header("X-GitHub-Api-Version", "2022-11-28");
        if let Some(tok) = resolve_github_token(state) {
            req = req.bearer_auth(tok);
        }
        if let Ok(resp) = req.send().await {
            if resp.status().is_success() {
                if let Some(text) = read_response_text_capped(resp, 256 * 1024).await {
                    if !text.trim().is_empty() {
                        fetched_raw = Some((text, requested_branch.to_string(), "api"));
                    }
                }
            }
        }
    }

    let Some((raw, used_branch, source)) = fetched_raw else {
        return (
            StatusCode::OK,
            json!({
                "owner": owner,
                "repo": repo,
                "branch": requested_branch,
                "markdown": "",
                "missing": true,
            }),
        );
    };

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
        "markdown": markdown,
        "truncated": truncated,
        "source": source,
    });
    if let Ok(mut guard) = readme_cache().lock() {
        if guard.len() > 80 {
            guard.clear();
        }
        guard.insert(key, (Instant::now(), payload.clone()));
    }
    (StatusCode::OK, payload)
}

/// GET /v1/github/readme?owner=...&repo=...&branch=...
pub async fn github_readme_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ReadmeQuery>,
) -> impl IntoResponse {
    let (code, payload) = fetch_github_readme_internal(
        &state,
        &q.owner,
        &q.repo,
        q.branch.as_deref().unwrap_or("main"),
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
        let req = apply_gh_headers(http_client().get("https://api.github.com/user"), Some(&tok));
        if let Ok(resp) = req.send().await {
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

    let req = apply_gh_headers(http_client().get("https://api.github.com/user"), Some(&token));
    let resp = match req.send().await {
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
    let client = http_client();
    let profile_url = format!("https://api.github.com/users/{login}");
    let repos_url = if sort_mode == "stars" {
        format!("https://api.github.com/users/{login}/repos?per_page=100&sort=pushed&page={page}")
    } else {
        format!("https://api.github.com/users/{login}/repos?per_page=24&sort=updated&page={page}")
    };

    let (prof_res, repos_res) = tokio::join!(
        apply_gh_headers(client.get(&profile_url), gh_token.as_deref()).send(),
        apply_gh_headers(client.get(&repos_url), gh_token.as_deref()).send()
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
}

/// GET /v1/github/starred?page=1 — 浏览当前授权账号在 GitHub 上的 Star 仓库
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
    let url = format!("https://api.github.com/user/starred?per_page=24&page={page}");
    let resp = match apply_gh_headers(http_client().get(&url), Some(&tok)).send().await {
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
    (
        StatusCode::OK,
        Json(json!({ "items": items, "page": page, "hasMore": raw.len() >= 24 })),
    )
}
