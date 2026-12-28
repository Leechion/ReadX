//! ReadX Lab · MCP Market（主流 MCP 精选收录 + 官方 Registry / GitHub 实时发现）
//! 与 GitHub Skill 商店（实时搜索、仓库 SKILL.md 目录预览、零 git 依赖 ZIP 按需下载安装）

use crate::routes::github_feed::{resolve_github_token, send_github_get};
use crate::routes::researchbot::build_roster_snapshot;
use crate::routes::researchbot_mcp::load_all_servers;
use crate::routes::researchbot_skills::{
    auto_assign_skills_by_role_sync, install_skill_repo, invalidate_skills_cache,
    list_installed_skills, managed_skills_root, parse_skill_markdown, rebuild_skills_lock,
    sanitize_pack_name,
};
use crate::state::{now_iso, AppError, AppState};
use axum::extract::{Query, State};
use axum::response::IntoResponse;
use axum::Json;
use futures_util::future::join_all;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const MARKET_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_SKILL_ZIP_BYTES: usize = 50 * 1024 * 1024;
const MAX_SKILL_ENTRY_BYTES: u64 = 15 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpEnvField {
    pub key: String,
    pub label: String,
    pub required: bool,
    pub secret: bool,
    pub placeholder: String,
    pub default_value: String,
    pub target: String, // "env" | "header" | "arg"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpMarketItem {
    pub id: String,
    pub name: String,
    pub title: String,
    pub description: String,
    pub category: String,
    pub author: String,
    pub official: bool,
    pub verified: bool,
    pub transport: String, // "stdio" | "http"
    pub command: String,
    pub args: Vec<String>,
    pub url: String,
    pub env_fields: Vec<McpEnvField>,
    pub repo_url: String,
    pub docs_url: String,
    pub tags: Vec<String>,
    pub stars: u64,
    pub source: String, // "curated" | "registry" | "github"
    pub installed: bool,
}

/// 收录市面上主流、可直接一键安装的 50+ MCP 服务器（数据由 assets/mcp-catalog.json 静态内嵌，首次访问反序列化缓存）。
fn curated_mcp_catalog() -> Vec<McpMarketItem> {
    static CATALOG: OnceLock<Vec<McpMarketItem>> = OnceLock::new();
    CATALOG
        .get_or_init(|| {
            serde_json::from_str(include_str!("../../assets/mcp-catalog.json"))
                .expect("invalid embedded assets/mcp-catalog.json")
        })
        .clone()
}

fn market_remote_cache() -> &'static Mutex<HashMap<String, (Instant, Vec<McpMarketItem>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<McpMarketItem>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(key: &str) -> Option<Vec<McpMarketItem>> {
    let guard = market_remote_cache().lock().ok()?;
    let (ts, items) = guard.get(key)?;
    if ts.elapsed() < MARKET_CACHE_TTL {
        Some(items.clone())
    } else {
        None
    }
}

fn cache_put(key: String, items: Vec<McpMarketItem>) {
    if let Ok(mut guard) = market_remote_cache().lock() {
        if guard.len() > 64 {
            guard.clear();
        }
        guard.insert(key, (Instant::now(), items));
    }
}

/// 实时拉取官方 MCP Registry（registry.modelcontextprotocol.io/v0/servers）
async fn fetch_official_mcp_registry(query: &str) -> Result<Vec<McpMarketItem>, String> {
    let cache_key = format!("registry:{}", query.trim().to_ascii_lowercase());
    if let Some(cached) = cache_get(&cache_key) {
        return Ok(cached);
    }

    let mut url = reqwest::Url::parse("https://registry.modelcontextprotocol.io/v0/servers")
        .map_err(|e| e.to_string())?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("limit", "36");
        if !query.trim().is_empty() {
            qp.append_pair("search", query.trim());
        }
    }

    let client = crate::http_client::public_client(
        Duration::from_secs(12),
        concat!("ReadX-Rust/", env!("CARGO_PKG_VERSION"), " (MCP-Market)"),
    );
    let resp = client
        .get(url.as_str())
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("连接官方 MCP Registry 失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("官方 MCP Registry 返回 HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析官方 MCP Registry 失败: {e}"))?;

    let mut out = Vec::new();
    let arr = body
        .get("servers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    for entry in arr {
        let srv = entry.get("server").unwrap_or(&entry);
        let raw_name = srv.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
        if raw_name.is_empty() {
            continue;
        }
        let desc = srv
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let repo_url = srv
            .get("repository")
            .and_then(|r| r.get("url"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let short_name = raw_name
            .rsplit('/')
            .next()
            .unwrap_or(raw_name)
            .to_string();
        let author = raw_name
            .split('/')
            .next()
            .unwrap_or("MCP Registry")
            .to_string();

        // 优先解析 packages (npm/pypi) 或 remotes (streamable-http/sse)
        let mut transport = "stdio".to_string();
        let mut command = String::new();
        let mut args: Vec<String> = Vec::new();
        let mut endpoint_url = String::new();
        let mut env_fields: Vec<McpEnvField> = Vec::new();

        if let Some(pkgs) = srv.get("packages").and_then(|v| v.as_array()) {
            if let Some(pkg) = pkgs.iter().find(|p| {
                let rt = p
                    .get("registryType")
                    .or_else(|| p.get("registry_type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                matches!(rt, "npm" | "pypi")
            }).or_else(|| pkgs.first()) {
                let rt = pkg
                    .get("registryType")
                    .or_else(|| pkg.get("registry_type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let ident = pkg
                    .get("identifier")
                    .or_else(|| pkg.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if rt == "npm" && !ident.is_empty() {
                    command = "npx".into();
                    args = vec!["-y".into(), ident.into()];
                } else if rt == "pypi" && !ident.is_empty() {
                    command = "uvx".into();
                    args = vec![ident.into()];
                }
                if let Some(envs) = pkg
                    .get("environmentVariables")
                    .or_else(|| pkg.get("environment_variables"))
                    .and_then(|v| v.as_array())
                {
                    for ev in envs {
                        let k = ev.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if k.is_empty() {
                            continue;
                        }
                        let lbl = ev.get("description").and_then(|v| v.as_str()).unwrap_or(k);
                        let req = ev.get("isRequired").or_else(|| ev.get("is_required")).and_then(|v| v.as_bool()).unwrap_or(false);
                        let sec = ev.get("isSecret").or_else(|| ev.get("is_secret")).and_then(|v| v.as_bool()).unwrap_or(true);
                        env_fields.push(McpEnvField {
                            key: k.to_string(),
                            label: lbl.to_string(),
                            required: req,
                            secret: sec,
                            placeholder: k.to_string(),
                            default_value: String::new(),
                            target: "env".to_string(),
                        });
                    }
                }
            }
        }

        if command.is_empty() {
            if let Some(remotes) = srv.get("remotes").and_then(|v| v.as_array()) {
                if let Some(rem) = remotes.first() {
                    let u = rem.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if u.starts_with("http://") || u.starts_with("https://") {
                        transport = "http".into();
                        endpoint_url = u.into();
                    }
                }
            }
        }

        if command.is_empty() && endpoint_url.is_empty() {
            continue;
        }

        out.push(McpMarketItem {
            id: format!("reg:{}", raw_name),
            name: short_name.clone(),
            title: raw_name.to_string(),
            description: if desc.is_empty() {
                "来自官方 MCP Registry 的服务器".into()
            } else {
                desc
            },
            category: "registry".into(),
            author,
            official: raw_name.contains("modelcontextprotocol"),
            verified: true,
            transport,
            command,
            args,
            url: endpoint_url,
            env_fields,
            repo_url: repo_url.clone(),
            docs_url: repo_url,
            tags: vec!["官方Registry".into()],
            stars: 0,
            source: "registry".into(),
            installed: false,
        });
    }

    cache_put(cache_key, out.clone());
    Ok(out)
}

/// 实时检索 GitHub 上的 MCP Server 开源仓库
async fn fetch_github_mcp_servers(
    state: &AppState,
    query: &str,
    page: u32,
) -> Result<Vec<McpMarketItem>, String> {
    let clean_q = query.trim();
    let cache_key = format!("gh-mcp:{}:p{}", clean_q.to_ascii_lowercase(), page);
    if let Some(cached) = cache_get(&cache_key) {
        return Ok(cached);
    }

    let gh_q = if clean_q.is_empty() {
        "topic:mcp-server stars:>50".to_string()
    } else {
        format!("{clean_q} (topic:mcp-server OR \"mcp-server\" OR \"model context protocol\")")
    };

    let mut url = reqwest::Url::parse("https://api.github.com/search/repositories")
        .map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("q", &gh_q)
        .append_pair("sort", "stars")
        .append_pair("order", "desc")
        .append_pair("per_page", "24")
        .append_pair("page", &page.max(1).to_string());

    let token = resolve_github_token(state);
    let resp = send_github_get(url.as_str(), token.as_deref()).await?;
    if !resp.status().is_success() {
        return Err(format!("GitHub 搜索返回 HTTP {}", resp.status().as_u16()));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 GitHub MCP 结果失败: {e}"))?;

    let mut out = Vec::new();
    for item in body
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
    {
        let full = item.get("full_name").and_then(|v| v.as_str()).unwrap_or("").trim();
        let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
        if full.is_empty() || name.is_empty() {
            continue;
        }
        let owner = item
            .pointer("/owner/login")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let desc = item
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("GitHub MCP 开源项目")
            .to_string();
        let html_url = item
            .get("html_url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let stars = item.get("stargazers_count").and_then(|v| v.as_u64()).unwrap_or(0);
        let lang = item.get("language").and_then(|v| v.as_str()).unwrap_or("");
        let mut tags: Vec<String> = item
            .get("topics")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|t| t.as_str().map(String::from))
                    .take(4)
                    .collect()
            })
            .unwrap_or_default();
        if !lang.is_empty() && !tags.iter().any(|t| t.eq_ignore_ascii_case(lang)) {
            tags.insert(0, lang.to_string());
        }

        // 根据语言推断最常见的默认启动方式（用户可在安装弹窗内自由修改）
        let is_python = lang.eq_ignore_ascii_case("python");
        let (command, args) = if is_python {
            ("uvx".to_string(), vec![name.to_string()])
        } else {
            ("npx".to_string(), vec!["-y".to_string(), name.to_string()])
        };

        out.push(McpMarketItem {
            id: format!("gh:{full}"),
            name: name.to_string(),
            title: full.to_string(),
            description: desc,
            category: "github".into(),
            author: owner,
            official: false,
            verified: false,
            transport: "stdio".into(),
            command,
            args,
            url: String::new(),
            env_fields: vec![],
            repo_url: html_url.clone(),
            docs_url: html_url,
            tags,
            stars,
            source: "github".into(),
            installed: false,
        });
    }

    cache_put(cache_key, out.clone());
    Ok(out)
}

#[derive(Debug, Deserialize)]
pub struct McpMarketQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub source: String, // "curated" | "registry" | "github" | "all"
    #[serde(default = "default_page_one")]
    pub page: u32,
}

fn default_page_one() -> u32 {
    1
}

/// GET /v1/researchbot/mcp/market
pub async fn mcp_market_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<McpMarketQuery>,
) -> impl IntoResponse {
    let installed_servers = load_all_servers(&state);
    let installed_names: HashSet<String> = installed_servers
        .iter()
        .map(|s| s.name.trim().to_ascii_lowercase())
        .collect();

    let source = if q.source.trim().is_empty() {
        "curated"
    } else {
        q.source.trim()
    };
    let needle = q.q.trim().to_ascii_lowercase();
    let cat_filter = q.category.trim().to_ascii_lowercase();

    let mut items: Vec<McpMarketItem> = Vec::new();
    let mut remote_notice = String::new();

    if source == "curated" || source == "all" {
        for mut item in curated_mcp_catalog() {
            if !cat_filter.is_empty() && cat_filter != "all" && item.category != cat_filter {
                continue;
            }
            if !needle.is_empty() {
                let hay = format!(
                    "{} {} {} {} {} {}",
                    item.name,
                    item.title,
                    item.description,
                    item.author,
                    item.category,
                    item.tags.join(" ")
                )
                .to_ascii_lowercase();
                if !hay.contains(&needle) {
                    continue;
                }
            }
            item.installed = installed_names.contains(&item.name.to_ascii_lowercase());
            items.push(item);
        }
    }

    if source == "registry" {
        match fetch_official_mcp_registry(&q.q).await {
            Ok(mut reg_items) => {
                for item in &mut reg_items {
                    item.installed = installed_names.contains(&item.name.to_ascii_lowercase());
                }
                items.extend(reg_items);
            }
            Err(e) => remote_notice = e,
        }
    } else if source == "github" {
        match fetch_github_mcp_servers(&state, &q.q, q.page).await {
            Ok(mut gh_items) => {
                for item in &mut gh_items {
                    item.installed = installed_names.contains(&item.name.to_ascii_lowercase());
                }
                items.extend(gh_items);
            }
            Err(e) => remote_notice = e,
        }
    }

    let categories = json!([
        { "id": "all", "label": "全部收录" },
        { "id": "official", "label": "官方参考" },
        { "id": "search", "label": "搜索与网页" },
        { "id": "browser", "label": "浏览器与自动化" },
        { "id": "academic", "label": "科研与学术" },
        { "id": "dev", "label": "代码与开发" },
        { "id": "database", "label": "数据库与向量库" },
        { "id": "productivity", "label": "效率与知识库" },
        { "id": "cloud", "label": "云与部署" },
        { "id": "media", "label": "多媒体与 3D" },
    ]);

    Json(json!({
        "source": source,
        "total": items.len(),
        "categories": categories,
        "items": items,
        "remoteNotice": remote_notice,
    }))
}

// =========================================================================
// 2. GitHub Skill 商店：精选 + 实时全网检索 + 仓库 SKILL.md 目录预览 + ZIP 一键下载
// =========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubSkillRepoItem {
    pub full_name: String,
    pub name: String,
    pub owner: String,
    pub owner_avatar: String,
    pub description: String,
    pub category: String,
    pub stars: u64,
    pub forks: u64,
    pub language: String,
    pub topics: Vec<String>,
    pub updated_at: String,
    pub html_url: String,
    pub default_branch: String,
    pub featured: bool,
    pub installed_pack: Option<String>,
    pub installed_count: usize,
}

/// 精选推荐的 GitHub Skill 仓库（数据由 assets/featured-skills.json 静态内嵌，首次访问反序列化缓存）。
fn featured_skill_repos() -> Vec<GitHubSkillRepoItem> {
    static REPOS: OnceLock<Vec<GitHubSkillRepoItem>> = OnceLock::new();
    REPOS
        .get_or_init(|| {
            serde_json::from_str(include_str!("../../assets/featured-skills.json"))
                .expect("invalid embedded assets/featured-skills.json")
        })
        .clone()
}

fn github_skills_search_cache() -> &'static Mutex<HashMap<String, (Instant, Vec<GitHubSkillRepoItem>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<GitHubSkillRepoItem>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Deserialize)]
pub struct GitHubSkillSearchQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub category: String, // "featured" | "live" | "academic" | "coding" | "writing" | "agent"
    #[serde(default = "default_page_one")]
    pub page: u32,
}

/// GET /v1/researchbot/skills/github/search
pub async fn skills_github_search_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<GitHubSkillSearchQuery>,
) -> impl IntoResponse {
    let installed = list_installed_skills(&state);
    let mut pack_counts: HashMap<String, usize> = HashMap::new();
    let mut repo_to_pack: HashMap<String, String> = HashMap::new();
    for sk in &installed {
        *pack_counts.entry(sk.pack.clone()).or_insert(0) += 1;
        if !sk.source_repo.trim().is_empty() {
            repo_to_pack.insert(sk.source_repo.trim().to_ascii_lowercase(), sk.pack.clone());
        }
    }

    let annotate = |item: &mut GitHubSkillRepoItem| {
        let pack_guess = sanitize_pack_name(&item.name);
        if let Some(pk) = repo_to_pack.get(&item.full_name.to_ascii_lowercase()) {
            item.installed_pack = Some(pk.clone());
            item.installed_count = *pack_counts.get(pk).unwrap_or(&0);
        } else if let Some(&cnt) = pack_counts.get(&pack_guess) {
            item.installed_pack = Some(pack_guess);
            item.installed_count = cnt;
        }
    };

    let cat = if q.category.trim().is_empty() {
        "featured"
    } else {
        q.category.trim()
    };
    let needle = q.q.trim().to_string();
    let needle_lower = needle.to_ascii_lowercase();

    let mut items: Vec<GitHubSkillRepoItem> = Vec::new();
    let mut remote_notice = String::new();
    let mut seen: HashSet<String> = HashSet::new();

    // 1. 精选推荐（当非纯 live 模式时先匹配精选）
    if cat != "live" {
        for mut repo in featured_skill_repos() {
            if cat != "featured" && cat != "all" && repo.category != cat {
                continue;
            }
            if !needle_lower.is_empty() {
                let hay = format!(
                    "{} {} {} {}",
                    repo.full_name,
                    repo.description,
                    repo.category,
                    repo.topics.join(" ")
                )
                .to_ascii_lowercase();
                if !hay.contains(&needle_lower) {
                    continue;
                }
            }
            annotate(&mut repo);
            seen.insert(repo.full_name.to_ascii_lowercase());
            items.push(repo);
        }
    }

    // 2. 当用户主动搜索关键词或切换到 GitHub 实时发现时，直连 GitHub Search API 实时拉取
    let should_query_github = cat == "live" || !needle.is_empty();
    if should_query_github {
        let gh_query = if needle.is_empty() {
            "(\"SKILL.md\" OR topic:claude-skills OR topic:agent-skills) stars:>15".to_string()
        } else if needle.contains('/') && !needle.contains(' ') {
            // 直接按 owner/repo 精准搜
            format!("repo:{needle}")
        } else {
            format!("{needle} (\"SKILL.md\" OR \"claude-skills\" OR \"agent-skills\" OR topic:agent-skills)")
        };

        let cache_key = format!("sk:{}:p{}", gh_query.to_ascii_lowercase(), q.page.max(1));
        let cached = github_skills_search_cache().lock().ok().and_then(|g| {
            let (ts, v) = g.get(&cache_key)?;
            if ts.elapsed() < MARKET_CACHE_TTL {
                Some(v.clone())
            } else {
                None
            }
        });

        let fetched = if let Some(v) = cached {
            Ok(v)
        } else {
            let mut url = reqwest::Url::parse("https://api.github.com/search/repositories").unwrap();
            url.query_pairs_mut()
                .append_pair("q", &gh_query)
                .append_pair("sort", "stars")
                .append_pair("order", "desc")
                .append_pair("per_page", "24")
                .append_pair("page", &q.page.max(1).to_string());
            let token = resolve_github_token(&state);
            match send_github_get(url.as_str(), token.as_deref()).await {
                Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                    Ok(body) => {
                        let mut live_list = Vec::new();
                        for it in body
                            .get("items")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default()
                        {
                            let full = it.get("full_name").and_then(|v| v.as_str()).unwrap_or("").trim();
                            let name = it.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
                            if full.is_empty() || name.is_empty() {
                                continue;
                            }
                            let owner = it.pointer("/owner/login").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let avatar = it
                                .pointer("/owner/avatar_url")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            live_list.push(GitHubSkillRepoItem {
                                full_name: full.to_string(),
                                name: name.to_string(),
                                owner,
                                owner_avatar: avatar,
                                description: it
                                    .get("description")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("GitHub Agent Skill 仓库")
                                    .to_string(),
                                category: "live".into(),
                                stars: it.get("stargazers_count").and_then(|v| v.as_u64()).unwrap_or(0),
                                forks: it.get("forks_count").and_then(|v| v.as_u64()).unwrap_or(0),
                                language: it.get("language").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                topics: it
                                    .get("topics")
                                    .and_then(|v| v.as_array())
                                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).take(5).collect())
                                    .unwrap_or_default(),
                                updated_at: it.get("pushed_at").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                html_url: it.get("html_url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                default_branch: it
                                    .get("default_branch")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("main")
                                    .to_string(),
                                featured: false,
                                installed_pack: None,
                                installed_count: 0,
                            });
                        }
                        if let Ok(mut g) = github_skills_search_cache().lock() {
                            if g.len() > 64 {
                                g.clear();
                            }
                            g.insert(cache_key, (Instant::now(), live_list.clone()));
                        }
                        Ok(live_list)
                    }
                    Err(e) => Err(format!("解析 GitHub 返回失败: {e}")),
                },
                Ok(resp) => Err(format!("GitHub API 返回 HTTP {}（可在工作台绑定 GitHub Token 提升限额）", resp.status().as_u16())),
                Err(e) => Err(e),
            }
        };

        match fetched {
            Ok(list) => {
                for mut repo in list {
                    let key = repo.full_name.to_ascii_lowercase();
                    if seen.insert(key) {
                        annotate(&mut repo);
                        items.push(repo);
                    }
                }
            }
            Err(e) => remote_notice = e,
        }
    }

    Json(json!({
        "category": cat,
        "total": items.len(),
        "hasGitHubToken": resolve_github_token(&state).is_some(),
        "items": items,
        "remoteNotice": remote_notice,
    }))
}

/// 解析 `owner/repo`、`https://github.com/owner/repo`、`https://github.com/owner/repo/tree/branch/subpath`
fn parse_github_repo_input(input: &str) -> Result<(String, String, Option<String>, Option<String>), String> {
    static SLUG_RE: OnceLock<Regex> = OnceLock::new();
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    let slug_re = SLUG_RE.get_or_init(|| Regex::new(r"^([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)$").unwrap());
    let url_re = URL_RE.get_or_init(|| {
        Regex::new(r"^https?://github\.com/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+?)(?:\.git)?(?:/(?:tree|blob)/([^/?#]+)(?:/([^?#]*))?)?/?$").unwrap()
    });

    let raw = input.trim();
    if raw.is_empty() {
        return Err("请输入 GitHub 仓库（如 anthropics/skills 或完整链接）".into());
    }
    match raw.to_ascii_lowercase().as_str() {
        "nature-skills" | "nature" => return Ok(("Yuan1z0825".into(), "nature-skills".into(), None, None)),
        "ccfa-skills" | "ccfa" => return Ok(("mikubaka88".into(), "CCFA-Skills".into(), None, None)),
        _ => {}
    }

    if let Some(caps) = url_re.captures(raw) {
        let owner = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
        let repo = caps.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
        let branch = caps.get(3).map(|m| m.as_str().to_string());
        let sub = caps
            .get(4)
            .map(|m| m.as_str().trim_matches('/').to_string())
            .filter(|s| !s.is_empty());
        return Ok((owner, repo, branch, sub));
    }
    if let Some(caps) = slug_re.captures(raw.trim_end_matches(".git")) {
        let owner = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
        let repo = caps.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
        return Ok((owner, repo, None, None));
    }
    Err(format!("无法识别 GitHub 仓库格式：{raw}（支持 owner/repo 或 https://github.com/owner/repo）"))
}

/// POST /v1/researchbot/skills/github/inspect
/// 在不克隆仓库的前提下，通过 GitHub Trees API 极速列出仓库内全部 SKILL.md 及其标题/简介
pub async fn skills_github_inspect_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    let raw_repo = body.get("repo").and_then(|v| v.as_str()).unwrap_or("");
    let (owner, repo, branch_hint, sub_hint) = parse_github_repo_input(raw_repo)?;
    let slug = format!("{owner}/{repo}");
    let token = resolve_github_token(&state);

    // 1. 获取仓库默认分支与元信息
    let mut default_branch = branch_hint.unwrap_or_else(|| "main".to_string());
    let mut repo_desc = String::new();
    let mut stars = 0u64;
    if let Ok(resp) = send_github_get(&format!("https://api.github.com/repos/{slug}"), token.as_deref()).await {
        if resp.status().is_success() {
            if let Ok(meta) = resp.json::<Value>().await {
                if let Some(b) = meta.get("default_branch").and_then(|v| v.as_str()) {
                    if !b.is_empty() {
                        default_branch = b.to_string();
                    }
                }
                repo_desc = meta.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string();
                stars = meta.get("stargazers_count").and_then(|v| v.as_u64()).unwrap_or(0);
            }
        }
    }

    // 2. 通过 Git Trees API 递归列出全部 SKILL.md
    let tree_url = format!("https://api.github.com/repos/{slug}/git/trees/{default_branch}?recursive=1");
    let tree_resp = send_github_get(&tree_url, token.as_deref())
        .await
        .map_err(AppError::bad_gateway)?;
    if !tree_resp.status().is_success() {
        return Err(AppError::bad_gateway(format!(
            "读取仓库目录树失败（HTTP {}），请检查仓库名或分支",
            tree_resp.status().as_u16()
        )));
    }
    let tree_json: Value = tree_resp
        .json()
        .await
        .map_err(|e| AppError::bad_gateway(format!("解析目录树失败: {e}")))?;

    let mut skill_md_paths: Vec<String> = Vec::new();
    for entry in tree_json
        .get("tree")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
    {
        if entry.get("type").and_then(|v| v.as_str()) != Some("blob") {
            continue;
        }
        let path = entry.get("path").and_then(|v| v.as_str()).unwrap_or("");
        if path == "SKILL.md" || path.ends_with("/SKILL.md") {
            if path.contains("node_modules/") || path.contains("evaluation/") {
                continue;
            }
            if let Some(ref sub) = sub_hint {
                if !path.starts_with(sub) {
                    continue;
                }
            }
            skill_md_paths.push(path.to_string());
        }
    }

    if skill_md_paths.is_empty() {
        return Ok(Json(json!({
            "repo": slug,
            "branch": default_branch,
            "description": repo_desc,
            "stars": stars,
            "skills": [],
            "message": format!("仓库 {slug} 中未找到 SKILL.md 文件"),
        })));
    }

    // 3. 并发预取前 16 个 SKILL.md 的 frontmatter 标题和描述（超出部分保留目录名）
    let client = crate::http_client::public_client(Duration::from_secs(10), concat!("ReadX-Rust/", env!("CARGO_PKG_VERSION")));
    let preview_futures = skill_md_paths.iter().enumerate().map(|(idx, md_path)| {
        let dir_path = md_path
            .strip_suffix("/SKILL.md")
            .unwrap_or(if md_path == "SKILL.md" { "." } else { md_path })
            .to_string();
        let fallback_name = if dir_path == "." {
            repo.clone()
        } else {
            dir_path.rsplit('/').next().unwrap_or(&dir_path).to_string()
        };
        let raw_url = format!("https://raw.githubusercontent.com/{slug}/{default_branch}/{md_path}");
        let cli = client.clone();
        let tok = token.clone();
        async move {
            let mut title = fallback_name.clone();
            let mut desc = String::new();
            if idx < 16 {
                let mut req = cli.get(&raw_url);
                if let Some(ref t) = tok {
                    req = req.header("Authorization", format!("Bearer {t}"));
                }
                if let Ok(r) = req.send().await {
                    if r.status().is_success() {
                        if let Ok(text) = r.text().await {
                            let (parsed_name, parsed_desc, _) = parse_skill_markdown(&text, &fallback_name);
                            title = parsed_name;
                            desc = parsed_desc;
                        }
                    }
                }
            }
            json!({
                "path": dir_path,
                "skillFile": md_path,
                "name": title,
                "description": desc,
            })
        }
    });

    let previews = join_all(preview_futures).await;

    Ok(Json(json!({
        "repo": slug,
        "branch": default_branch,
        "description": repo_desc,
        "stars": stars,
        "total": previews.len(),
        "skills": previews,
    })))
}

fn is_safe_rel_path(rel: &Path) -> bool {
    !rel.is_absolute()
        && rel.components().all(|c| matches!(c, Component::Normal(_)))
}

/// 通过 GitHub ZIP API 零 git 依赖下载并原子安装全部或指定 SKILL.md 子目录
async fn download_and_install_github_skills(
    state: &AppState,
    owner: &str,
    repo: &str,
    branch_hint: Option<String>,
    selected_paths: &[String],
) -> Result<(String, usize), String> {
    let slug = format!("{owner}/{repo}");
    let token = resolve_github_token(state);
    let pack = {
        let p = sanitize_pack_name(repo);
        if p.is_empty() { "github-skills".to_string() } else { p }
    };

    // 通过 GitHub zipball API 下载（支持代理 + GitHub Token + 私有仓库）
    let zip_url = match branch_hint.as_deref().filter(|b| !b.is_empty()) {
        Some(b) => format!("https://api.github.com/repos/{slug}/zipball/{b}"),
        None => format!("https://api.github.com/repos/{slug}/zipball"),
    };

    let mut resp = send_github_get(&zip_url, token.as_deref()).await?;
    if !resp.status().is_success() {
        return Err(format!("下载 GitHub 技能包失败（HTTP {}）", resp.status().as_u16()));
    }
    if let Some(cl) = resp.content_length() {
        if cl as usize > MAX_SKILL_ZIP_BYTES {
            return Err("GitHub 技能仓库压缩包超过 50 MB 上限".into());
        }
    }
    let mut zip_bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("读取压缩包流失败: {e}"))? {
        if zip_bytes.len().saturating_add(chunk.len()) > MAX_SKILL_ZIP_BYTES {
            return Err("GitHub 技能仓库压缩包超过 50 MB 上限".into());
        }
        zip_bytes.extend_from_slice(&chunk);
    }

    let data_root = state.cfg.data_root.clone();
    let slug_owned = slug.clone();
    let pack_owned = pack.clone();
    let selected: HashSet<String> = selected_paths
        .iter()
        .map(|s| s.trim().trim_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .collect();

    tokio::task::spawn_blocking(move || -> Result<(String, usize), String> {
        let cursor = std::io::Cursor::new(zip_bytes);
        let mut archive = zip::ZipArchive::new(cursor).map_err(|e| format!("解压 ZIP 失败: {e}"))?;

        // 1. 扫描所有剥离顶层目录后的 SKILL.md 所在相对目录
        let mut skill_dirs: Vec<String> = Vec::new();
        for i in 0..archive.len() {
            let Ok(entry) = archive.by_index(i) else { continue };
            if entry.is_dir() {
                continue;
            }
            let raw_name = entry.name().replace('\\', "/");
            let stripped = match raw_name.find('/') {
                Some(idx) => &raw_name[idx + 1..],
                None => raw_name.as_str(),
            };
            if stripped == "SKILL.md" || stripped.ends_with("/SKILL.md") {
                if stripped.contains("node_modules/") || stripped.contains("evaluation/") {
                    continue;
                }
                let dir = stripped
                    .strip_suffix("/SKILL.md")
                    .unwrap_or(".")
                    .to_string();
                if !selected.is_empty() && !selected.contains(&dir) {
                    continue;
                }
                if !skill_dirs.contains(&dir) {
                    skill_dirs.push(dir);
                }
            }
        }

        if skill_dirs.is_empty() {
            return Err(format!("仓库 {slug_owned} 中未匹配到任何 SKILL.md 技能定义"));
        }

        let managed_root = managed_skills_root(&data_root);
        fs::create_dir_all(&managed_root).map_err(|e| format!("创建技能根目录失败: {e}"))?;
        let target_dir = managed_root.join(&pack_owned);
        // 若按需勾选部分技能，则增量合并写入现有 pack 目录；否则原子整包替换
        let incremental = !selected.is_empty() && target_dir.exists();
        let stage_dir = if incremental {
            target_dir.clone()
        } else {
            let s = managed_root.join(format!(".{pack_owned}.staging"));
            let _ = fs::remove_dir_all(&s);
            fs::create_dir_all(&s).map_err(|e| format!("创建暂存目录失败: {e}"))?;
            s
        };

        // 计算每个 skill_dir 写入到 stage_dir 下的目标相对目录
        let dest_map: Vec<(String, String)> = skill_dirs
            .iter()
            .map(|dir| {
                let mut rel = dir.clone();
                if let Some(s) = rel.strip_prefix("skills/") {
                    rel = s.to_string();
                }
                if rel.is_empty() || rel == "." {
                    rel = pack_owned.clone();
                }
                (dir.clone(), rel)
            })
            .collect();

        // 2. 提取命中 skill_dir 的全部文件（含 references/、scripts/、assets/）
        for i in 0..archive.len() {
            let Ok(entry) = archive.by_index(i) else { continue };
            if entry.is_dir() {
                continue;
            }
            let raw_name = entry.name().replace('\\', "/");
            let stripped = match raw_name.find('/') {
                Some(idx) => &raw_name[idx + 1..],
                None => raw_name.as_str(),
            };
            if stripped.is_empty() || stripped.starts_with(".git/") {
                continue;
            }

            // 找到该文件归属的 skill 目录
            let matched = dest_map.iter().find_map(|(src_dir, dest_rel)| {
                if src_dir == "." {
                    // 根目录即是一个 skill，避免误吞无关顶层大目录
                    if !stripped.contains('/')
                        || stripped.starts_with("references/")
                        || stripped.starts_with("scripts/")
                        || stripped.starts_with("assets/")
                    {
                        return Some(format!("{dest_rel}/{stripped}"));
                    }
                    None
                } else {
                    let prefix = format!("{src_dir}/");
                    stripped
                        .strip_prefix(&prefix)
                        .map(|tail| format!("{dest_rel}/{tail}"))
                }
            });

            let Some(out_rel_str) = matched else { continue };
            let out_rel = PathBuf::from(out_rel_str.replace('/', std::path::MAIN_SEPARATOR_STR));
            if !is_safe_rel_path(&out_rel) {
                continue;
            }
            let out_path = stage_dir.join(&out_rel);
            if let Some(parent) = out_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let mut buf = Vec::new();
            if entry
                .take(MAX_SKILL_ENTRY_BYTES + 1)
                .read_to_end(&mut buf)
                .is_err()
            {
                continue;
            }
            if buf.len() as u64 > MAX_SKILL_ENTRY_BYTES {
                continue;
            }
            fs::write(&out_path, &buf).map_err(|e| format!("写入技能文件失败: {e}"))?;
        }

        let meta_json = json!({
            "repo": slug_owned,
            "url": format!("https://github.com/{slug_owned}"),
            "updatedAt": now_iso(),
        });
        let _ = fs::write(
            stage_dir.join(".source.json"),
            serde_json::to_string_pretty(&meta_json).unwrap_or_default(),
        );

        if !incremental {
            let backup_dir = managed_root.join(format!(".{pack_owned}.bak"));
            let _ = fs::remove_dir_all(&backup_dir);
            let had_target = target_dir.exists();
            if had_target {
                let _ = fs::rename(&target_dir, &backup_dir);
            }
            if let Err(e) = fs::rename(&stage_dir, &target_dir) {
                if had_target {
                    let _ = fs::rename(&backup_dir, &target_dir);
                }
                let _ = fs::remove_dir_all(&stage_dir);
                return Err(format!("替换技能包目录失败: {e}"));
            }
            let _ = fs::remove_dir_all(&backup_dir);
        }

        Ok((pack_owned, skill_dirs.len()))
    })
    .await
    .unwrap_or_else(|e| Err(format!("解压安装线程异常: {e}")))
}

/// POST /v1/researchbot/skills/github/download
/// Body: { repo: "owner/repo" | "https://github.com/...", branch?: string, selectedPaths?: string[], autoAssign?: boolean }
pub async fn skills_github_download_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    let raw_repo = body.get("repo").and_then(|v| v.as_str()).unwrap_or("");
    let (owner, repo, branch_from_url, sub_from_url) = parse_github_repo_input(raw_repo)?;
    let branch_hint = body
        .get("branch")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(branch_from_url);

    let mut selected_paths: Vec<String> = body
        .get("selectedPaths")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if selected_paths.is_empty() {
        if let Some(sub) = sub_from_url {
            selected_paths.push(sub);
        }
    }
    let auto_assign = body
        .get("autoAssign")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // 优先通过代理感知 GitHub ZIP API 下载（无需本机 git CLI），失败且未按需挑选时回退 git clone
    let (pack, count) = match download_and_install_github_skills(
        &state,
        &owner,
        &repo,
        branch_hint,
        &selected_paths,
    )
    .await
    {
        Ok(v) => v,
        Err(zip_err) if selected_paths.is_empty() => {
            let data_root = state.cfg.data_root.clone();
            let slug = format!("{owner}/{repo}");
            tokio::task::spawn_blocking(move || install_skill_repo(&data_root, &slug))
                .await
                .unwrap_or_else(|e| Err(format!("安装任务异常: {e}")))
                .map_err(|_| zip_err)?
        }
        Err(e) => return Err(AppError::bad_request(e)),
    };

    invalidate_skills_cache();
    let st_lock = state.clone();
    let _ = tokio::task::spawn_blocking(move || rebuild_skills_lock(&st_lock)).await;
    if auto_assign {
        let _ = auto_assign_skills_by_role_sync(&state);
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Ok(Json(json!({
        "ok": true,
        "pack": pack,
        "repo": format!("{owner}/{repo}"),
        "installedCount": count,
        "skills": snap["installedSkills"],
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ServerConfig;
    use axum::http::StatusCode;

    #[test]
    fn curated_mcp_catalog_has_unique_ids_and_valid_transports() {
        let items = curated_mcp_catalog();
        assert!(items.len() >= 45, "expected rich mainstream MCP catalog, got {}", items.len());
        let mut ids = HashSet::new();
        for item in &items {
            assert!(ids.insert(item.id.clone()), "duplicate curated MCP id: {}", item.id);
            assert!(!item.name.is_empty());
            assert!(!item.title.is_empty());
            match item.transport.as_str() {
                "stdio" => assert!(!item.command.is_empty(), "stdio MCP {} missing command", item.id),
                "http" => assert!(
                    item.url.starts_with("https://") || item.url.starts_with("http://"),
                    "http MCP {} invalid url {}",
                    item.id,
                    item.url
                ),
                other => panic!("unexpected transport {other} on {}", item.id),
            }
            for field in &item.env_fields {
                if field.target == "arg" {
                    let token = format!("{{{{{}}}}}", field.key);
                    assert!(
                        item.args.iter().any(|a| a.contains(&token)),
                        "arg field {} not referenced in args of {}",
                        field.key,
                        item.id
                    );
                }
            }
        }
    }

    #[test]
    fn featured_skill_repos_have_valid_slugs_and_urls() {
        let repos = featured_skill_repos();
        assert!(repos.len() >= 8);
        for r in &repos {
            assert!(r.full_name.contains('/'), "invalid slug {}", r.full_name);
            assert!(r.html_url.starts_with("https://github.com/"));
            assert!(!r.owner.is_empty() && !r.name.is_empty());
        }
    }

    #[test]
    fn parse_github_repo_input_handles_aliases_urls_and_rejects_bad_inputs() {
        assert_eq!(
            parse_github_repo_input("nature-skills").unwrap(),
            ("Yuan1z0825".into(), "nature-skills".into(), None, None)
        );
        assert_eq!(
            parse_github_repo_input("anthropics/skills").unwrap(),
            ("anthropics".into(), "skills".into(), None, None)
        );
        assert_eq!(
            parse_github_repo_input("https://github.com/anthropics/skills/tree/main/skills/pdf").unwrap(),
            ("anthropics".into(), "skills".into(), Some("main".into()), Some("skills/pdf".into()))
        );
        assert!(parse_github_repo_input("").is_err());
        assert!(parse_github_repo_input("https://evil.example.com/a/b").is_err());
        assert!(parse_github_repo_input("../etc/passwd").is_err());
    }

    #[test]
    fn is_safe_rel_path_blocks_zip_slip_and_absolute_paths() {
        assert!(is_safe_rel_path(Path::new("pdf/SKILL.md")));
        assert!(is_safe_rel_path(Path::new("pdf/references/guide.md")));
        assert!(!is_safe_rel_path(Path::new("../escape/SKILL.md")));
        assert!(!is_safe_rel_path(Path::new("a/../../escape")));
        assert!(!is_safe_rel_path(Path::new("/etc/passwd")));
    }

    #[tokio::test]
    async fn mcp_market_handler_filters_curated_items_and_marks_installed() {
        let dir = std::env::temp_dir().join(format!(
            "readx-market-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let _ = fs::create_dir_all(&dir);
        let state = AppState::open(ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "test-token".into(),
        })
        .expect("open test AppState");

        let resp = mcp_market_handler(
            State(state.clone()),
            Query(McpMarketQuery {
                q: "arxiv".into(),
                category: "academic".into(),
                source: "curated".into(),
                page: 1,
            }),
        )
        .await
        .into_response();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        let items = body["items"].as_array().unwrap();
        assert!(items.iter().any(|i| i["id"] == "arxiv-mcp"));

        let _ = fs::remove_dir_all(&dir);
    }
}
