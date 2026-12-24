//! 科研闭环工作流路由（Features #4, #5, #7, #8, #9）：
//! - #4 全局截屏问灵枢（Screen Snip & Ask）：多模态解析公式转 LaTeX / 图表解读 / 报错诊断 + 直推灵枢小窗
//! - #5 剪贴板科研链接感知（Smart URL Capture）：识别 arXiv / OpenReview / DOI / GitHub 一键入库翻译或收藏
//! - #7 Paper-to-Code 对照审计：自动发现官方/社区仓库 + 公式与代码逐行审计 + 最小可复现 PyTorch 脚手架生成
//! - #8 模拟审稿 & Rebuttal 作战室：多角色带行号审稿意见 + 审稿邮件自动拆点、联动书库找佐证文献起草 Rebuttal
//! - #9 组会周报 & 一键转 PPT：汇总本周阅读日历、批注、实验与待办 -> 周报 Markdown + 一键灌入 PPT 工作台

use crate::routes::ai::load_cfg;
use crate::routes::reader_intelligence::extract_json_object;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use chrono::{Duration, Utc};
use readx_ai::{is_config_ready, ChatMessage};
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

fn truncate_str(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

// ============================================================================
// #4 Screen Snip & Ask Lingshu
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnipAnalyzeRequest {
    pub image_base64: String,
    #[serde(default)]
    pub mode: String, // "formula" | "chart" | "error" | "general"
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub send_to_lingshu: bool,
    #[serde(default)]
    pub bot_id: String,
}

/// POST /v1/desktop/snip-analyze
pub async fn desktop_snip_analyze(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SnipAnalyzeRequest>,
) -> Response {
    let b64_clean = req
        .image_base64
        .trim()
        .strip_prefix("data:image/png;base64,")
        .or_else(|| req.image_base64.trim().strip_prefix("data:image/jpeg;base64,"))
        .unwrap_or(req.image_base64.trim());
    let Ok(png_bytes) = base64::engine::general_purpose::STANDARD.decode(b64_clean) else {
        return api_err(StatusCode::BAD_REQUEST, "截图 Base64 数据无效").into_response();
    };
    if png_bytes.is_empty() || png_bytes.len() > 25 * 1024 * 1024 {
        return api_err(StatusCode::BAD_REQUEST, "截图体积超出限制").into_response();
    }

    let mode = req.mode.trim().to_lowercase();
    let (system_prompt, default_prompt, mode_label) = match mode.as_str() {
        "formula" => (
            "你是精准的学术公式 OCR 与数学专家。先输出可编译的纯净 LaTeX 公式（用 $$...$$ 包裹），再简洁解释各符号含义与常见变形。",
            "请识别截图中的所有数学公式，输出标准 LaTeX 源码并解释符号含义。",
            "公式转 LaTeX",
        ),
        "chart" => (
            "你是顶会审稿级实验图表解读专家。请从坐标轴、曲线趋势、基线对比、消融结论与潜在问题五个维度简洁剖析这张科研图表。",
            "请详细解读这张实验图表，提炼核心数据结论与亮点/疑点。",
            "图表解读",
        ),
        "error" => (
            "你是资深 Python/PyTorch/Rust/LaTeX 排错工程师。请定位截图中的精确根因，并给出可直接复制执行的最小修复命令或代码补丁。",
            "请诊断截图中的终端报错或编译错误，指出根因并给出修复方案。",
            "报错诊断",
        ),
        _ => (
            "你是灵枢桌面科研助手，擅长解析论文截图、公式、图表、代码与终端报错。请用简洁清晰的中文回复。",
            "请分析这张屏幕截图中的科研/技术内容，给出关键结论与可操作建议。",
            "智能识图",
        ),
    };
    let user_prompt = if req.prompt.trim().is_empty() {
        default_prompt.to_string()
    } else {
        req.prompt.trim().to_string()
    };

    let cfg = load_cfg(&state);
    if !is_config_ready(&cfg) {
        return api_err(
            StatusCode::CONFLICT,
            "未配置支持视觉的 AI 模型，请先在 AI 设置中配置云端模型或本地 Ollama 视觉模型",
        )
        .into_response();
    }

    let reply = match state
        .ai_client
        .chat_with_image(&cfg, system_prompt, &user_prompt, &png_bytes)
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return api_err(StatusCode::BAD_GATEWAY, format!("多模态识图失败: {e}")).into_response();
        }
    };

    // 如果勾选同步到灵枢小窗，把问答直接写入灵枢主聊天记录并推送 SSE
    let mut posted_msg_id: Option<String> = None;
    if req.send_to_lingshu {
        let bot_id = if req.bot_id.trim().is_empty() {
            "butler".to_string()
        } else {
            req.bot_id.trim().to_string()
        };
        let now = now_iso();
        let u_id = format!("snip-u-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let a_id = format!("snip-a-{}", &Uuid::new_v4().simple().to_string()[..12]);
        if let Ok(conn) = state.db_lock() {
            let max_seq: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(seq), 0) FROM researchbot_messages WHERE chat_kind = 'bot' AND chat_id = ?1",
                    params![bot_id],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, content, status, created_at)
                 VALUES (?1, ?2, 'bot', ?3, 'main', 'user', 'user', '我', ?4, 'done', ?5)",
                params![u_id, max_seq + 1, bot_id, format!("【截屏·{mode_label}】{user_prompt}"), now],
            );
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, content, status, created_at)
                 VALUES (?1, ?2, 'bot', ?3, 'main', 'bot', ?4, '灵枢', ?5, 'done', ?6)",
                params![a_id, max_seq + 2, bot_id, bot_id, reply.content, now],
            );
            posted_msg_id = Some(a_id.clone());
        }
        let seq = state
            .sse_seq
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        let _ = state.sse_tx.send(crate::state::ResearchBotSseEvent {
            seq,
            kind: "message.created".into(),
            payload: json!({
                "chatKind": "bot",
                "chatId": bot_id,
                "messageId": posted_msg_id,
                "source": "desktop-snip",
            }),
            boot_id: state.boot_id.clone(),
        });
    }

    Json(json!({
        "ok": true,
        "mode": mode,
        "modeLabel": mode_label,
        "content": reply.content,
        "model": cfg.model,
        "postedMessageId": posted_msg_id,
    }))
    .into_response()
}

// ============================================================================
// #5 Smart Clipboard Research Link Capture (arXiv / OpenReview / DOI / GitHub)
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedResearchLink {
    pub kind: String, // "arxiv" | "openreview" | "doi" | "github" | "pdf"
    pub normalized_url: String,
    pub pdf_url: Option<String>,
    pub label: String,
    pub identifier: String,
}

pub fn detect_research_link(raw: &str) -> Option<DetectedResearchLink> {
    static RE_ARXIV: OnceLock<Regex> = OnceLock::new();
    static RE_OPENREVIEW: OnceLock<Regex> = OnceLock::new();
    static RE_GITHUB: OnceLock<Regex> = OnceLock::new();
    static RE_DOI: OnceLock<Regex> = OnceLock::new();

    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || trimmed.contains('\n') {
        return None;
    }

    let re_arxiv = RE_ARXIV.get_or_init(|| {
        Regex::new(r"(?i)(?:https?://)?arxiv\.org/(?:abs|pdf|html)/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)(?:\.pdf)?").unwrap()
    });
    if let Some(cap) = re_arxiv.captures(trimmed) {
        let id = cap[1].to_string();
        return Some(DetectedResearchLink {
            kind: "arxiv".into(),
            normalized_url: format!("https://arxiv.org/abs/{id}"),
            pdf_url: Some(format!("https://arxiv.org/pdf/{id}.pdf")),
            label: format!("arXiv:{id}"),
            identifier: id,
        });
    }

    let re_or = RE_OPENREVIEW.get_or_init(|| {
        Regex::new(r"(?i)https?://openreview\.net/(?:forum|pdf)\?id=([A-Za-z0-9_-]+)").unwrap()
    });
    if let Some(cap) = re_or.captures(trimmed) {
        let id = cap[1].to_string();
        return Some(DetectedResearchLink {
            kind: "openreview".into(),
            normalized_url: format!("https://openreview.net/forum?id={id}"),
            pdf_url: Some(format!("https://openreview.net/pdf?id={id}")),
            label: format!("OpenReview:{id}"),
            identifier: id,
        });
    }

    let re_gh = RE_GITHUB.get_or_init(|| {
        Regex::new(r"(?i)^https?://(?:www\.)?github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)(?:/.*)?$").unwrap()
    });
    if let Some(cap) = re_gh.captures(trimmed) {
        let owner = cap[1].to_string();
        let repo = cap[2].trim_end_matches(".git").to_string();
        if !matches!(
            owner.to_lowercase().as_str(),
            "settings" | "notifications" | "explore" | "topics" | "trending" | "search" | "login" | "pulls" | "issues"
        ) {
            let full = format!("{owner}/{repo}");
            return Some(DetectedResearchLink {
                kind: "github".into(),
                normalized_url: format!("https://github.com/{full}"),
                pdf_url: None,
                label: full.clone(),
                identifier: full,
            });
        }
    }

    let re_doi = RE_DOI.get_or_init(|| {
        Regex::new(r"(?i)(?:https?://(?:dx\.)?doi\.org/|doi:\s*)(10\.\d{4,9}/[-._;()/:A-Za-z0-9]+)").unwrap()
    });
    if let Some(cap) = re_doi.captures(trimmed) {
        let doi = cap[1].trim_end_matches('.').to_string();
        return Some(DetectedResearchLink {
            kind: "doi".into(),
            normalized_url: format!("https://doi.org/{doi}"),
            pdf_url: None,
            label: format!("DOI:{doi}"),
            identifier: doi,
        });
    }

    if (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        && trimmed.to_lowercase().ends_with(".pdf")
    {
        let fname = trimmed.rsplit('/').next().unwrap_or("paper.pdf").to_string();
        return Some(DetectedResearchLink {
            kind: "pdf".into(),
            normalized_url: trimmed.to_string(),
            pdf_url: Some(trimmed.to_string()),
            label: fname.clone(),
            identifier: fname,
        });
    }
    None
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartUrlRequest {
    pub url: String,
    #[serde(default)]
    pub action: String, // "detect" | "import_translate" | "bookmark_github"
}

/// POST /v1/capture/smart-url
pub async fn capture_smart_url(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SmartUrlRequest>,
) -> Response {
    let Some(link) = detect_research_link(&req.url) else {
        return api_err(
            StatusCode::BAD_REQUEST,
            "未识别为支持的科研链接（支持 arXiv / OpenReview / DOI / GitHub / PDF 直链）",
        )
        .into_response();
    };
    let action = req.action.trim().to_lowercase();
    if action == "detect" {
        return Json(json!({ "ok": true, "detected": link })).into_response();
    }

    if link.kind == "github" || action == "bookmark_github" {
        let http = crate::http_client::public_client(
            std::time::Duration::from_secs(12),
            "ReadX-Rust/2.5",
        );
        let api_url = format!("https://api.github.com/repos/{}", link.identifier);
        let mut repo_card = json!({
            "id": link.identifier,
            "fullName": link.identifier,
            "name": link.identifier.split('/').nth(1).unwrap_or(&link.identifier),
            "owner": link.identifier.split('/').next().unwrap_or(""),
            "url": link.normalized_url,
            "description": "",
            "stars": 0,
            "language": "",
            "savedAt": now_iso(),
        });
        if let Ok(resp) = http.get(&api_url).send().await {
            if let Ok(v) = resp.json::<Value>().await {
                if v.get("full_name").is_some() {
                    repo_card = json!({
                        "id": v.get("id").and_then(|x| x.as_u64()).unwrap_or(0),
                        "fullName": v.get("full_name").and_then(|x| x.as_str()).unwrap_or(&link.identifier),
                        "name": v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                        "owner": v.pointer("/owner/login").and_then(|x| x.as_str()).unwrap_or(""),
                        "avatar": v.pointer("/owner/avatar_url").and_then(|x| x.as_str()).unwrap_or(""),
                        "url": v.get("html_url").and_then(|x| x.as_str()).unwrap_or(&link.normalized_url),
                        "description": v.get("description").and_then(|x| x.as_str()).unwrap_or(""),
                        "stars": v.get("stargazers_count").and_then(|x| x.as_u64()).unwrap_or(0),
                        "forks": v.get("forks_count").and_then(|x| x.as_u64()).unwrap_or(0),
                        "language": v.get("language").and_then(|x| x.as_str()).unwrap_or(""),
                        "topics": v.get("topics").cloned().unwrap_or(json!([])),
                        "savedAt": now_iso(),
                    });
                }
            }
        }
        // 写入 GitHub 探索收藏夹（与前端 github-feed 收藏键 github.feed.saved.v1 完全打通）
        let mut favs: Vec<Value> = state
            .load_app_state_value("github.feed.saved.v1")
            .ok()
            .flatten()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let fn_key = repo_card
            .get("fullName")
            .and_then(|x| x.as_str())
            .unwrap_or(&link.identifier)
            .to_lowercase();
        favs.retain(|item| {
            item.get("fullName")
                .and_then(|x| x.as_str())
                .map(|s| s.to_lowercase() != fn_key)
                .unwrap_or(true)
        });
        favs.insert(0, repo_card.clone());
        let _ = state.save_app_state_value("github.feed.saved.v1", &Value::Array(favs));
        return Json(json!({
            "ok": true,
            "kind": "github",
            "detected": link,
            "repo": repo_card,
            "message": format!("已收藏仓库 {} 到 GitHub 发现流", link.label),
        }))
        .into_response();
    }

    // 论文链接：直接复用现有 import_url_pdf，必要时解析 DOI -> Unpaywall/arXiv PDF
    let mut target_pdf_url = link.pdf_url.clone().unwrap_or_else(|| link.normalized_url.clone());
    let mut paper_title = link.label.clone();
    if link.kind == "doi" {
        let http = crate::http_client::public_client(
            std::time::Duration::from_secs(10),
            "ReadX-Rust/2.5 (mailto:readx@local)",
        );
        if let Ok(resp) = http
            .get(format!("https://api.openalex.org/works/https://doi.org/{}", link.identifier))
            .send()
            .await
        {
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(t) = v.get("title").and_then(|x| x.as_str()) {
                    paper_title = t.to_string();
                }
                if let Some(oa) = v
                    .pointer("/best_oa_location/pdf_url")
                    .or_else(|| v.pointer("/open_access/oa_url"))
                    .and_then(|x| x.as_str())
                {
                    target_pdf_url = oa.to_string();
                }
            }
        }
    }

    // 委托给已有 /v1/import/url 逻辑下载并入库
    let import_resp = crate::routes::external::import_url_pdf(
        State(state.clone()),
        Json(json!({
            "url": target_pdf_url,
            "title": paper_title,
            "doi": if link.kind == "doi" { link.identifier.clone() } else { String::new() },
            "autoTranslate": true,
        })),
    )
    .await;
    import_resp.into_response()
}

// ============================================================================
// #7 Paper-to-Code Audit & Minimal PyTorch Scaffold
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperToCodeRequest {
    pub action: String, // "discover" | "audit" | "scaffold"
    #[serde(default)]
    pub repo_full_name: String,
    #[serde(default)]
    pub focus: String,
}

fn extract_github_repos_from_text(text: &str) -> Vec<String> {
    static RE_GH_INLINE: OnceLock<Regex> = OnceLock::new();
    let re = RE_GH_INLINE.get_or_init(|| {
        Regex::new(r"(?i)github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)").unwrap()
    });
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for cap in re.captures_iter(text) {
        let owner = cap[1].to_string();
        let repo = cap[2]
            .trim_end_matches(|c: char| matches!(c, '.' | ',' | ')' | ']' | ';' | ':'))
            .trim_end_matches(".git")
            .to_string();
        if repo.len() < 2 {
            continue;
        }
        let full = format!("{owner}/{repo}");
        if seen.insert(full.to_lowercase()) {
            out.push(full);
        }
    }
    out
}

/// POST /v1/documents/{key}/paper-to-code
pub async fn document_paper_to_code(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(req): Json<PaperToCodeRequest>,
) -> Response {
    let (title, pages_text): (String, String) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let title: String = conn
            .query_row(
                "SELECT title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or_else(|| key.clone());
        let mut buf = String::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page ASC LIMIT 12",
        ) {
            if let Ok(rows) = stmt.query_map(params![key], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            }) {
                for (p, t) in rows.flatten() {
                    buf.push_str(&format!("\n[Page {p}]\n{t}\n"));
                }
            }
        }
        (title, buf)
    };

    let http = crate::http_client::public_client(
        std::time::Duration::from_secs(15),
        "ReadX-Rust/2.5",
    );

    match req.action.trim().to_lowercase().as_str() {
        "discover" => {
            let inline_repos = extract_github_repos_from_text(&pages_text);
            let mut candidates: Vec<Value> = Vec::new();
            let mut seen = HashSet::new();

            let inline_futs = inline_repos.iter().map(|full| {
                let client = http.clone();
                let url = format!("https://api.github.com/repos/{full}");
                async move {
                    let resp = client.get(url).send().await.ok()?;
                    resp.json::<Value>().await.ok()
                }
            });

            // 再按论文标题关键词在 GitHub 检索社区复现仓库（与内联仓库并发请求）
            let clean_q: String = title
                .replace('$', " ")
                .split_whitespace()
                .filter(|w| w.len() >= 2 && !w.starts_with('\\'))
                .take(7)
                .collect::<Vec<_>>()
                .join(" ");
            let search_fut = {
                let client = http.clone();
                async move {
                    if clean_q.is_empty() {
                        return None;
                    }
                    let mut url =
                        reqwest::Url::parse("https://api.github.com/search/repositories").ok()?;
                    url.query_pairs_mut()
                        .append_pair("q", &clean_q)
                        .append_pair("sort", "stars")
                        .append_pair("per_page", "6");
                    let resp = client.get(url).send().await.ok()?;
                    resp.json::<Value>().await.ok()
                }
            };

            let (inline_results, search_res) =
                tokio::join!(futures_util::future::join_all(inline_futs), search_fut);

            for v in inline_results.into_iter().flatten() {
                if let Some(fn_str) = v.get("full_name").and_then(|x| x.as_str()) {
                    if seen.insert(fn_str.to_lowercase()) {
                        candidates.push(json!({
                            "fullName": fn_str,
                            "url": v.get("html_url").and_then(|x| x.as_str()).unwrap_or(""),
                            "description": v.get("description").and_then(|x| x.as_str()).unwrap_or(""),
                            "stars": v.get("stargazers_count").and_then(|x| x.as_u64()).unwrap_or(0),
                            "language": v.get("language").and_then(|x| x.as_str()).unwrap_or(""),
                            "official": true,
                            "source": "paper_inline",
                        }));
                    }
                }
            }

            if let Some(v) = search_res {
                if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
                    for it in items {
                        let fn_str = it.get("full_name").and_then(|x| x.as_str()).unwrap_or("");
                        if !fn_str.is_empty() && seen.insert(fn_str.to_lowercase()) {
                            candidates.push(json!({
                                "fullName": fn_str,
                                "url": it.get("html_url").and_then(|x| x.as_str()).unwrap_or(""),
                                "description": it.get("description").and_then(|x| x.as_str()).unwrap_or(""),
                                "stars": it.get("stargazers_count").and_then(|x| x.as_u64()).unwrap_or(0),
                                "language": it.get("language").and_then(|x| x.as_str()).unwrap_or(""),
                                "official": false,
                                "source": "github_search",
                            }));
                        }
                    }
                }
            }

            Json(json!({
                "ok": true,
                "documentKey": key,
                "title": title,
                "inlineMentions": inline_repos,
                "repositories": candidates,
            }))
            .into_response()
        }
        "audit" => {
            let repo = req.repo_full_name.trim();
            if repo.is_empty() || !repo.contains('/') {
                return api_err(StatusCode::BAD_REQUEST, "请提供形如 owner/repo 的仓库名").into_response();
            }
            let cfg = load_cfg(&state);
            if !is_config_ready(&cfg) {
                return api_err(StatusCode::CONFLICT, "请先配置 AI 模型或开启本地离线模型").into_response();
            }

            // 并发拉取 README 与仓库核心源码文件列表，再并发读取最多 3 个最核心 .py 文件
            let mut code_bundle = String::new();
            let mut inspected_files: Vec<String> = Vec::new();
            let readme_fut = {
                let client = http.clone();
                let url = format!("https://api.github.com/repos/{repo}/readme");
                async move {
                    let resp = client
                        .get(url)
                        .header("Accept", "application/vnd.github.raw+json")
                        .send()
                        .await
                        .ok()?;
                    resp.text().await.ok()
                }
            };
            let tree_fut = {
                let client = http.clone();
                let url = format!("https://api.github.com/repos/{repo}/git/trees/HEAD?recursive=1");
                async move {
                    let resp = client.get(url).send().await.ok()?;
                    resp.json::<Value>().await.ok()
                }
            };

            let (readme_txt, tree_val) = tokio::join!(readme_fut, tree_fut);

            if let Some(txt) = readme_txt {
                code_bundle.push_str("\n=== README.md ===\n");
                code_bundle.push_str(&truncate_str(&txt, 3000));
                inspected_files.push("README.md".into());
            }
            if let Some(v) = tree_val {
                if let Some(tree) = v.get("tree").and_then(|x| x.as_array()) {
                    let py_paths: Vec<String> = tree
                        .iter()
                        .filter_map(|n| n.get("path").and_then(|x| x.as_str()).map(str::to_string))
                        .filter(|p| p.ends_with(".py") && !p.contains("test"))
                        .collect();
                    // 优先选包含 model / attention / layer / net / main / train 的文件
                    let mut ranked = py_paths.clone();
                    ranked.sort_by_key(|p| {
                        let low = p.to_lowercase();
                        if low.contains("model") || low.contains("arch") || low.contains("attn") || low.contains("block") {
                            0
                        } else if low.contains("train") || low.contains("loss") {
                            1
                        } else {
                            2
                        }
                    });
                    code_bundle.push_str("\n=== REPO TREE ===\n");
                    code_bundle.push_str(&py_paths.iter().take(40).cloned().collect::<Vec<_>>().join("\n"));
                    let py_futs = ranked.into_iter().take(3).map(|fpath| {
                        let client = http.clone();
                        let raw_url = format!("https://raw.githubusercontent.com/{repo}/HEAD/{fpath}");
                        async move {
                            let r2 = client.get(&raw_url).send().await.ok()?;
                            if !r2.status().is_success() {
                                return None;
                            }
                            let src = r2.text().await.ok()?;
                            Some((fpath, src))
                        }
                    });
                    for (fpath, src) in futures_util::future::join_all(py_futs).await.into_iter().flatten() {
                        code_bundle.push_str(&format!("\n=== FILE: {fpath} ===\n"));
                        code_bundle.push_str(&truncate_str(&src, 3500));
                        inspected_files.push(fpath);
                    }
                }
            }

            let messages = vec![
                ChatMessage {
                    role: "system".into(),
                    content: "你是严谨的 Paper-to-Code 复现审计专家。请对比论文公式/方法描述与 GitHub 仓库源码，用清晰 Markdown 输出：\
1) **总体一致性评分（/10）与结论**；\
2) **公式 ↔ 代码逐项映射表**（论文公式/模块 | 对应文件与函数 | 一致性状态）；\
3) **关键实现差异与隐藏 Trick**（归一化位置、初始化、学习率/超参、省略项等）；\
4) **本地复现最小运行清单**。".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: format!(
                        "论文：{title}\n重点关注：{}\n\n【论文正文摘录】\n{}\n\n【GitHub 仓库 {repo} 代码摘录】\n{}",
                        req.focus,
                        truncate_str(&pages_text, 6000),
                        truncate_str(&code_bundle, 8500),
                    ),
                },
            ];
            match state.ai_client.chat(&cfg, &messages).await {
                Ok(reply) => Json(json!({
                    "ok": true,
                    "repo": repo,
                    "inspectedFiles": inspected_files,
                    "auditReport": reply.content,
                    "model": cfg.model,
                }))
                .into_response(),
                Err(e) => api_err(StatusCode::BAD_GATEWAY, format!("代码审计失败: {e}")).into_response(),
            }
        }
        "scaffold" => {
            let cfg = load_cfg(&state);
            if !is_config_ready(&cfg) {
                return api_err(StatusCode::CONFLICT, "请先配置 AI 模型或开启本地离线模型").into_response();
            }
            let messages = vec![
                ChatMessage {
                    role: "system".into(),
                    content: "你是 PyTorch 科研原型架构师。请根据论文的方法与数学公式，输出严格 JSON 对象：\
{\"model_py\": \"完整可运行的 PyTorch nn.Module 核心模型代码，含张量形状注释与单测 __main__\", \
\"train_py\": \"最小可运行合成数据训练脚本\", \
\"readme_md\": \"架构与超参说明\"}\
不要输出 markdown 围栏外的多余文字。".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: format!(
                        "论文：{title}\n补充要求：{}\n\n论文摘录：\n{}",
                        req.focus,
                        truncate_str(&pages_text, 8000)
                    ),
                },
            ];
            match state.ai_client.chat(&cfg, &messages).await {
                Ok(reply) => {
                    let parsed = extract_json_object(&reply.content);
                    let model_py = parsed
                        .as_ref()
                        .and_then(|v| v.get("model_py").and_then(|x| x.as_str()))
                        .unwrap_or(&reply.content)
                        .to_string();
                    let train_py = parsed
                        .as_ref()
                        .and_then(|v| v.get("train_py").and_then(|x| x.as_str()))
                        .unwrap_or("")
                        .to_string();
                    let readme_md = parsed
                        .as_ref()
                        .and_then(|v| v.get("readme_md").and_then(|x| x.as_str()))
                        .unwrap_or("")
                        .to_string();

                    let dir = state
                        .cfg
                        .data_root
                        .join("app")
                        .join("data")
                        .join("v2")
                        .join("scaffolds")
                        .join(&key);
                    let _ = std::fs::create_dir_all(&dir);
                    let _ = std::fs::write(dir.join("model.py"), &model_py);
                    if !train_py.is_empty() {
                        let _ = std::fs::write(dir.join("train_minimal.py"), &train_py);
                    }
                    if !readme_md.is_empty() {
                        let _ = std::fs::write(dir.join("README.md"), &readme_md);
                    }
                    Json(json!({
                        "ok": true,
                        "savedDir": dir.display().to_string(),
                        "files": [
                            { "name": "model.py", "content": model_py },
                            { "name": "train_minimal.py", "content": train_py },
                            { "name": "README.md", "content": readme_md },
                        ],
                        "model": cfg.model,
                    }))
                    .into_response()
                }
                Err(e) => api_err(StatusCode::BAD_GATEWAY, format!("生成脚手架失败: {e}")).into_response(),
            }
        }
        _ => api_err(StatusCode::BAD_REQUEST, "action 必须为 discover / audit / scaffold").into_response(),
    }
}

// ============================================================================
// #8 Simulated Peer Review (LaTeX Studio) & Rebuttal War Room (Mail × Library)
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulateReviewRequest {
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub venue: String,
}

/// POST /v1/latex/projects/{id}/simulate-review
pub async fn latex_simulate_review(
    State(state): State<Arc<AppState>>,
    Path(project_id): Path<String>,
    Json(req): Json<SimulateReviewRequest>,
) -> Response {
    let main_file: String = state
        .db_lock()
        .ok()
        .and_then(|conn| {
            conn.query_row(
                "SELECT main_file FROM latex_projects WHERE id = ?1 LIMIT 1",
                params![project_id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        })
        .unwrap_or_else(|| "main.tex".into());

    let target_rel = if req.file.trim().is_empty() {
        main_file
    } else {
        req.file.trim().to_string()
    };
    if target_rel.contains("..") {
        return api_err(StatusCode::BAD_REQUEST, "非法文件路径").into_response();
    }
    let full = state.cfg.latex_projects_dir().join(&project_id).join(&target_rel);
    let Ok(raw_tex) = std::fs::read_to_string(&full) else {
        return api_err(StatusCode::NOT_FOUND, format!("找不到源码文件 {target_rel}")).into_response();
    };
    let numbered_tex: String = raw_tex
        .lines()
        .enumerate()
        .take(500)
        .map(|(idx, line)| format!("L{:04}: {line}", idx + 1))
        .collect::<Vec<_>>()
        .join("\n");

    let cfg = load_cfg(&state);
    if !is_config_ready(&cfg) {
        return api_err(StatusCode::CONFLICT, "请先配置 AI 模型或开启本地离线模型").into_response();
    }
    let venue = if req.venue.trim().is_empty() {
        "CVPR / MICCAI / NeurIPS"
    } else {
        req.venue.trim()
    };
    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: "你是顶级学术会议（CVPR/NeurIPS/MICCAI）模拟审稿委员会。请同时扮演 3 位不同风格的审稿人：\
1) 方法严谨派（审视理论假设、公式推导、符号一致性）；\
2) 实验挑刺派（审视基线公平性、消融完整性、统计显著性、效率开销）；\
3) 创新与写作派（审视动机清晰度、贡献边界、图表可读性与 LaTeX 表达）。\
严格输出合法 JSON 对象：{\"metaSummary\":\"总结\",\"reviewers\":[{\"name\":\"Reviewer A · 方法严谨派\",\"score\":7,\"confidence\":4,\"strengths\":[\"...\"],\"issues\":[{\"line\":42,\"severity\":\"major\",\"issue\":\"问题描述\",\"suggestion\":\"具体修改建议或可直接替换的 LaTeX 片段\"}]}]}。line 必须对应输入中的真实行号数字。".into(),
        },
        ChatMessage {
            role: "user".into(),
            content: format!(
                "目标投稿会议：{venue}\n文件：{target_rel}\n带行号 LaTeX 源码：\n{}",
                truncate_str(&numbered_tex, 12000)
            ),
        },
    ];
    match state.ai_client.chat(&cfg, &messages).await {
        Ok(reply) => {
            let parsed = extract_json_object(&reply.content).unwrap_or_else(|| {
                json!({
                    "metaSummary": reply.content,
                    "reviewers": []
                })
            });
            Json(json!({
                "ok": true,
                "projectId": project_id,
                "file": target_rel,
                "venue": venue,
                "review": parsed,
                "model": cfg.model,
            }))
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, format!("模拟审稿失败: {e}")).into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuttalGenerateRequest {
    #[serde(default)]
    pub mail_id: String,
    #[serde(default)]
    pub review_text: String,
    #[serde(default)]
    pub venue: String,
    #[serde(default)]
    pub paper_title: String,
}

/// POST /v1/rebuttal/generate
pub async fn rebuttal_generate(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RebuttalGenerateRequest>,
) -> Response {
    let mut review_text = req.review_text.trim().to_string();
    let mut mail_subject = String::new();
    if review_text.is_empty() && !req.mail_id.trim().is_empty() {
        if let Ok(conn) = state.db_lock() {
            if let Ok(Some((subj, body))) = conn
                .query_row(
                    "SELECT COALESCE(subject, ''), COALESCE(body_text, '') FROM mail_messages WHERE id = ?1 LIMIT 1",
                    params![req.mail_id.trim()],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()
            {
                mail_subject = subj;
                review_text = body;
            }
        }
    }
    if review_text.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请提供审稿意见正文或选择审稿邮件").into_response();
    }

    // 自动从本地书库检索可能作为佐证的参考文献（基于关键词匹配）
    let mut supporting_refs: Vec<Value> = Vec::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT key, title, COALESCE(authors, ''), COALESCE(year, 0), COALESCE(venue, '') FROM documents LIMIT 120",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                ))
            }) {
                let mut scored: Vec<(f64, Value)> = Vec::new();
                for (k, t, a, y, v) in rows.flatten() {
                    let s = crate::routes::reader_intelligence::hybrid_text_score(
                        &truncate_str(&review_text, 400),
                        &format!("{t} {a} {v}"),
                    );
                    if s >= 1.2 {
                        scored.push((
                            s,
                            json!({ "key": k, "title": t, "authors": a, "year": y, "venue": v }),
                        ));
                    }
                }
                scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
                supporting_refs = scored.into_iter().take(6).map(|(_, v)| v).collect();
            }
        }
    }

    let cfg = load_cfg(&state);
    if !is_config_ready(&cfg) {
        return api_err(StatusCode::CONFLICT, "请先配置 AI 模型或开启本地离线模型").into_response();
    }
    let refs_json = serde_json::to_string_pretty(&supporting_refs).unwrap_or_default();
    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: "你是资深顶会 Rebuttal 写作顾问。请先把审稿意见逐条拆解为独立 Concern 点（标注 severity: major/minor 与需要补充的实验/论证），再结合用户书库提供的佐证文献，生成礼貌、克制、有说服力的英文 + 中文对照 Rebuttal 草稿。\
输出严格 JSON：{\"points\":[{\"id\":\"W1\",\"reviewer\":\"Reviewer\",\"severity\":\"major\",\"summary\":\"核心质疑\",\"strategy\":\"回应策略\",\"responseEn\":\"礼貌专业的英文逐条回复\",\"citedDocs\":[\"文献标题\"]}], \"fullRebuttalMarkdown\":\"完整汇总 Rebuttal 草稿\"}".into(),
        },
        ChatMessage {
            role: "user".into(),
            content: format!(
                "论文标题：{}\n投稿会议：{}\n邮件主题：{mail_subject}\n\n【审稿意见原文】\n{}\n\n【本地书库相关佐证文献】\n{refs_json}",
                req.paper_title,
                req.venue,
                truncate_str(&review_text, 9000),
            ),
        },
    ];
    match state.ai_client.chat(&cfg, &messages).await {
        Ok(reply) => {
            let parsed = extract_json_object(&reply.content).unwrap_or_else(|| {
                json!({
                    "points": [],
                    "fullRebuttalMarkdown": reply.content
                })
            });
            Json(json!({
                "ok": true,
                "supportingRefs": supporting_refs,
                "rebuttal": parsed,
                "model": cfg.model,
            }))
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, format!("生成 Rebuttal 失败: {e}")).into_response(),
    }
}

// ============================================================================
// #9 Weekly Group-Meeting Report & One-Click PPT Pipeline
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeeklyReportRequest {
    #[serde(default)]
    pub days: Option<i64>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub use_ai: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeeklySummaryData {
    pub period_start: String,
    pub period_end: String,
    pub papers_read: Vec<Value>,
    pub annotations: Vec<Value>,
    pub experiments: Vec<Value>,
    pub completed_todos: Vec<String>,
    pub active_todos: Vec<String>,
}

fn collect_weekly_data(state: &AppState, days: i64) -> WeeklySummaryData {
    let now = Utc::now();
    let since = now - Duration::days(days.clamp(1, 90));
    let since_iso = since.to_rfc3339();
    let period_start = since.format("%Y-%m-%d").to_string();
    let period_end = now.format("%Y-%m-%d").to_string();

    let mut papers_read = Vec::new();
    let mut annotations = Vec::new();
    let mut experiments = Vec::new();
    let mut completed_todos = Vec::new();
    let mut active_todos = Vec::new();

    if let Ok(conn) = state.db_lock() {
        // 本周新增或阅读过的论文
        if let Ok(mut stmt) = conn.prepare(
            "SELECT d.key, d.title, COALESCE(d.translated_title, ''), COALESCE(d.venue, ''), d.updated_at
             FROM documents d
             LEFT JOIN reading_locations rl ON rl.document_id = d.id
             WHERE d.updated_at >= ?1 OR COALESCE(rl.updated_at, '') >= ?1
             ORDER BY COALESCE(rl.updated_at, d.updated_at) DESC LIMIT 20",
        ) {
            if let Ok(rows) = stmt.query_map(params![since_iso], |r| {
                Ok(json!({
                    "key": r.get::<_, String>(0)?,
                    "title": r.get::<_, String>(1)?,
                    "translatedTitle": r.get::<_, String>(2)?,
                    "venue": r.get::<_, String>(3)?,
                    "updatedAt": r.get::<_, String>(4)?,
                }))
            }) {
                papers_read.extend(rows.flatten());
            }
        }
        // 本周高亮批注
        if let Ok(mut stmt) = conn.prepare(
            "SELECT a.document_id, COALESCE(d.title, a.document_id), COALESCE(a.page, 1), a.quote, a.note, a.created_at
             FROM annotations a
             LEFT JOIN documents d ON d.id = a.document_id
             WHERE a.created_at >= ?1 OR a.updated_at >= ?1
             ORDER BY a.created_at DESC LIMIT 30",
        ) {
            if let Ok(rows) = stmt.query_map(params![since_iso], |r| {
                Ok(json!({
                    "documentKey": r.get::<_, String>(0)?,
                    "title": r.get::<_, String>(1)?,
                    "page": r.get::<_, i64>(2)?,
                    "quote": truncate_str(&r.get::<_, String>(3)?, 160),
                    "note": truncate_str(&r.get::<_, String>(4)?, 200),
                    "createdAt": r.get::<_, String>(5)?,
                }))
            }) {
                annotations.extend(rows.flatten());
            }
        }
        // 本周 Lab 实验记录
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, branch, role_tag, command, success, runtime_sec, metrics_json, created_at
             FROM researchbot_experiment_runs WHERE created_at >= ?1 ORDER BY created_at DESC LIMIT 15",
        ) {
            if let Ok(rows) = stmt.query_map(params![since_iso], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "branch": r.get::<_, String>(1)?,
                    "role": r.get::<_, String>(2)?,
                    "command": truncate_str(&r.get::<_, String>(3)?, 100),
                    "success": r.get::<_, i64>(4)? != 0,
                    "runtimeSec": r.get::<_, f64>(5)?,
                    "metrics": r.get::<_, String>(6)?,
                    "createdAt": r.get::<_, String>(7)?,
                }))
            }) {
                experiments.extend(rows.flatten());
            }
        }
    }

    // 工作台待办（与 personal_agent::WORKBENCH_STATE_KEY 保持一致）
    for key in [crate::personal_agent::WORKBENCH_STATE_KEY, "workbench-state", "research-workbench"] {
        if let Ok(Some(v)) = state.load_app_state_value(key) {
            if let Some(todos) = v.get("todos").and_then(|x| x.as_array()) {
                for td in todos {
                    let text = td
                        .get("text")
                        .or_else(|| td.get("title"))
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .trim();
                    if text.is_empty() {
                        continue;
                    }
                    let done = td.get("done").and_then(|x| x.as_bool()).unwrap_or(false);
                    if done {
                        completed_todos.push(text.to_string());
                    } else {
                        active_todos.push(text.to_string());
                    }
                }
                break;
            }
        }
    }

    WeeklySummaryData {
        period_start,
        period_end,
        papers_read,
        annotations,
        experiments,
        completed_todos,
        active_todos,
    }
}

fn build_deterministic_weekly_markdown(title: &str, data: &WeeklySummaryData) -> String {
    let mut md = format!(
        "# {title}\n\n> 统计周期：{} ~ {}\n\n",
        data.period_start, data.period_end
    );
    md.push_str(&format!("## 一、本周文献阅读（{} 篇）\n", data.papers_read.len()));
    if data.papers_read.is_empty() {
        md.push_str("- 本周期暂无新记录文献。\n");
    } else {
        for p in &data.papers_read {
            let t = p.get("title").and_then(|x| x.as_str()).unwrap_or("");
            let tr = p.get("translatedTitle").and_then(|x| x.as_str()).unwrap_or("");
            let venue = p.get("venue").and_then(|x| x.as_str()).unwrap_or("");
            let extra = if !tr.is_empty() { format!("（{tr}）") } else { String::new() };
            let vtag = if !venue.is_empty() { format!(" `{venue}`") } else { String::new() };
            md.push_str(&format!("- **{t}**{extra}{vtag}\n"));
        }
    }
    md.push_str(&format!("\n## 二、重点批注与启发（{} 条）\n", data.annotations.len()));
    for a in data.annotations.iter().take(12) {
        let t = a.get("title").and_then(|x| x.as_str()).unwrap_or("");
        let pg = a.get("page").and_then(|x| x.as_i64()).unwrap_or(1);
        let note = a.get("note").and_then(|x| x.as_str()).unwrap_or("");
        let quote = a.get("quote").and_then(|x| x.as_str()).unwrap_or("");
        let body = if !note.is_empty() { note } else { quote };
        md.push_str(&format!("- *{}* (p.{pg})：{body}\n", truncate_str(t, 40)));
    }
    md.push_str(&format!("\n## 三、实验与复现进展（{} 次运行）\n", data.experiments.len()));
    if data.experiments.is_empty() {
        md.push_str("- 本周期暂无 Lab 自动实验运行记录。\n");
    } else {
        for e in &data.experiments {
            let br = e.get("branch").and_then(|x| x.as_str()).unwrap_or("main");
            let ok = if e.get("success").and_then(|x| x.as_bool()).unwrap_or(false) {
                "成功"
            } else {
                "失败"
            };
            let cmd = e.get("command").and_then(|x| x.as_str()).unwrap_or("");
            md.push_str(&format!("- [{ok}] `{br}`: `{cmd}`\n"));
        }
    }
    md.push_str("\n## 四、待办完成与下周计划\n");
    md.push_str(&format!(
        "- **已完成（{} 项）**：{}\n",
        data.completed_todos.len(),
        if data.completed_todos.is_empty() {
            "无".into()
        } else {
            data.completed_todos.iter().take(8).cloned().collect::<Vec<_>>().join("；")
        }
    ));
    md.push_str(&format!(
        "- **下周推进（{} 项）**：{}\n",
        data.active_todos.len(),
        if data.active_todos.is_empty() {
            "继续推进文献精读与实验验证".into()
        } else {
            data.active_todos.iter().take(8).cloned().collect::<Vec<_>>().join("；")
        }
    ));
    md
}

fn build_slides_from_weekly(title: &str, data: &WeeklySummaryData) -> Vec<Value> {
    let paper_bullets: Vec<String> = data
        .papers_read
        .iter()
        .take(6)
        .map(|p| {
            let t = p.get("title").and_then(|x| x.as_str()).unwrap_or("");
            let tr = p.get("translatedTitle").and_then(|x| x.as_str()).unwrap_or("");
            if tr.is_empty() {
                truncate_str(t, 64)
            } else {
                format!("{} — {}", truncate_str(t, 40), truncate_str(tr, 26))
            }
        })
        .collect();
    let note_bullets: Vec<String> = data
        .annotations
        .iter()
        .take(5)
        .map(|a| {
            let note = a.get("note").and_then(|x| x.as_str()).unwrap_or("");
            let quote = a.get("quote").and_then(|x| x.as_str()).unwrap_or("");
            let pg = a.get("page").and_then(|x| x.as_i64()).unwrap_or(1);
            format!("[p.{pg}] {}", truncate_str(if !note.is_empty() { note } else { quote }, 72))
        })
        .collect();
    let exp_bullets: Vec<String> = data
        .experiments
        .iter()
        .take(5)
        .map(|e| {
            let ok = if e.get("success").and_then(|x| x.as_bool()).unwrap_or(false) { "PASS" } else { "FAIL" };
            let cmd = e.get("command").and_then(|x| x.as_str()).unwrap_or("");
            format!("[{ok}] {}", truncate_str(cmd, 70))
        })
        .collect();
    vec![
        json!({
            "id": "slide-cover",
            "kind": "cover",
            "title": title,
            "subtitle": format!("科研组会周报 · {} 至 {}", data.period_start, data.period_end),
            "bullets": [
                format!("精读文献 {} 篇", data.papers_read.len()),
                format!("关键批注 {} 条", data.annotations.len()),
                format!("实验运行 {} 次", data.experiments.len()),
            ]
        }),
        json!({
            "id": "slide-papers",
            "kind": "content",
            "title": "本周文献阅读概览",
            "bullets": if paper_bullets.is_empty() { vec!["本周期聚焦既有论文深读与实验推进".into()] } else { paper_bullets },
        }),
        json!({
            "id": "slide-notes",
            "kind": "content",
            "title": "核心批注与研究启发",
            "bullets": if note_bullets.is_empty() { vec!["已归档阅读笔记，待下周补充定量对比".into()] } else { note_bullets },
        }),
        json!({
            "id": "slide-experiments",
            "kind": "content",
            "title": "实验与代码复现进展",
            "bullets": if exp_bullets.is_empty() { vec!["当前阶段以方案设计与文献调研为主".into()] } else { exp_bullets },
        }),
        json!({
            "id": "slide-next",
            "kind": "content",
            "title": "下周研究计划",
            "bullets": if data.active_todos.is_empty() {
                vec!["完成核心基线对比实验".into(), "推进论文方法章节 LaTeX 撰写".into()]
            } else {
                data.active_todos.iter().take(6).cloned().collect()
            },
        }),
    ]
}

/// POST /v1/workbench/weekly-report
pub async fn workbench_weekly_report(
    State(state): State<Arc<AppState>>,
    Json(req): Json<WeeklyReportRequest>,
) -> impl IntoResponse {
    let days = req.days.unwrap_or(7).clamp(1, 90);
    let data = collect_weekly_data(&state, days);
    let title = if req.title.trim().is_empty() {
        format!("科研组会周报（{} ~ {}）", data.period_start, data.period_end)
    } else {
        req.title.trim().to_string()
    };

    let mut markdown = build_deterministic_weekly_markdown(&title, &data);
    let mut ai_enhanced = false;
    if req.use_ai.unwrap_or(true) {
        let cfg = load_cfg(&state);
        if is_config_ready(&cfg) {
            let messages = vec![
                ChatMessage {
                    role: "system".into(),
                    content: "你是学术组会周报润色助手。请将原始周报草稿整理为结构清晰、可直接向导师汇报的中文 Markdown 组会周报（包含：本周核心结论 TL;DR、文献阅读精要、关键思考与问题、实验进展、下周行动计划）。不要虚构输入里没有的实验数字。".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: truncate_str(&markdown, 8000),
                },
            ];
            if let Ok(reply) = state.ai_client.chat(&cfg, &messages).await {
                if !reply.content.trim().is_empty() {
                    markdown = reply.content;
                    ai_enhanced = true;
                }
            }
        }
    }

    let slides = build_slides_from_weekly(&title, &data);
    let saved = json!({
        "title": title,
        "markdown": markdown,
        "slides": slides,
        "stats": {
            "papers": data.papers_read.len(),
            "annotations": data.annotations.len(),
            "experiments": data.experiments.len(),
            "completedTodos": data.completed_todos.len(),
            "activeTodos": data.active_todos.len(),
        },
        "aiEnhanced": ai_enhanced,
        "generatedAt": now_iso(),
    });
    let _ = state.save_app_state_value("weekly-report-latest", &saved);
    Json(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_research_link_supports_arxiv_openreview_doi_and_github() {
        let a = detect_research_link("https://arxiv.org/abs/2512.01643v1").unwrap();
        assert_eq!(a.kind, "arxiv");
        assert_eq!(a.pdf_url.as_deref(), Some("https://arxiv.org/pdf/2512.01643v1.pdf"));

        let g = detect_research_link("https://github.com/Leechion/ReadX").unwrap();
        assert_eq!(g.kind, "github");
        assert_eq!(g.identifier, "Leechion/ReadX");

        let o = detect_research_link("https://openreview.net/forum?id=abcDEF123").unwrap();
        assert_eq!(o.kind, "openreview");
        assert_eq!(o.pdf_url.as_deref(), Some("https://openreview.net/pdf?id=abcDEF123"));

        let d = detect_research_link("https://doi.org/10.1109/CVPR.2025.00123").unwrap();
        assert_eq!(d.kind, "doi");

        assert!(detect_research_link("https://github.com/settings/tokens").is_none());
        assert!(detect_research_link("hello world").is_none());
    }

    #[test]
    fn extract_github_repos_finds_unique_inline_links() {
        let text = "Code is at https://github.com/NVlabs/ViT3.git and https://github.com/NVlabs/ViT3.";
        let repos = extract_github_repos_from_text(text);
        assert_eq!(repos, vec!["NVlabs/ViT3".to_string()]);
    }
}
