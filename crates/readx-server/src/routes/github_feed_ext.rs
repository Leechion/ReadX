//! GitHub 刷刷进阶能力扩展模块：
//! - #1 从仓库 README 反抓关联论文（arXiv / OpenReview / DOI / PDF）
//! - #2 README 多语言原生变体探测 + AI 多语言翻译 + 中文种草速读笔记 & 复现标签
//! - #5 自定义频道与屏蔽词偏好持久化
//! - #7 相似项目推荐
//! - #8 真实一键 Star / Unstar 与 Follow / Unfollow 同步 GitHub 账号
//! - #10 项目健康度、最近 Commit、最新 Release 与 12 周提交脉冲

use crate::routes::ai::load_cfg;
use crate::routes::github_feed::{
    cover_http_client, enrich_items_with_readme_covers, is_valid_gh_seg, map_repo_item,
    resolve_github_token, send_github_get, send_github_method,
};
use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use chrono::{DateTime, Utc};
use readx_ai::{is_config_ready, ChatMessage};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const PREFS_KEY: &str = "github.feed.prefs.v1";
const TRANSLATE_CACHE_TTL: Duration = Duration::from_secs(3600);
const DIGEST_CACHE_TTL: Duration = Duration::from_secs(3600);
const SIMILAR_CACHE_TTL: Duration = Duration::from_secs(900);
const HEALTH_CACHE_TTL: Duration = Duration::from_secs(1200);

fn translate_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn digest_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn similar_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn health_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

// ============================================================================
// #1 从仓库 README 反抓原论文链接
// ============================================================================

pub(crate) fn extract_repo_papers(md: &str) -> Vec<Value> {
    static RE_ARXIV_URL: OnceLock<Regex> = OnceLock::new();
    static RE_ARXIV_ID: OnceLock<Regex> = OnceLock::new();
    static RE_OPENREVIEW: OnceLock<Regex> = OnceLock::new();
    static RE_DOI: OnceLock<Regex> = OnceLock::new();
    static RE_PDF_URL: OnceLock<Regex> = OnceLock::new();

    let re_arxiv_url = RE_ARXIV_URL.get_or_init(|| {
        Regex::new(r"(?i)https?://(?:www\.)?arxiv\.org/(?:abs|pdf|html)/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)").unwrap()
    });
    let re_arxiv_id = RE_ARXIV_ID.get_or_init(|| {
        Regex::new(r"(?i)\barXiv\s*[:：]\s*([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)").unwrap()
    });
    let re_openreview = RE_OPENREVIEW.get_or_init(|| {
        Regex::new(r"(?i)https?://openreview\.net/(?:forum|pdf)\?id=([A-Za-z0-9_\-]+)").unwrap()
    });
    let re_doi = RE_DOI.get_or_init(|| {
        Regex::new(r"(?i)https?://(?:dx\.)?doi\.org/(10\.\d{4,9}/[^\s\)\]>'\x22]+)").unwrap()
    });
    let re_pdf_url = RE_PDF_URL.get_or_init(|| {
        Regex::new(r"(?i)https?://(?:openaccess\.thecvf\.com|proceedings\.neurips\.cc|proceedings\.mlr\.press|aclanthology\.org|papers\.miccai\.org|link\.springer\.com)[^\s\)\]>'\x22]+\.pdf").unwrap()
    });

    let mut seen = HashSet::<String>::new();
    let mut out = Vec::<Value>::new();

    for cap in re_arxiv_url.captures_iter(md) {
        let id = cap[1].trim_end_matches(".pdf").to_string();
        let base_id = id.split('v').next().unwrap_or(&id).to_string();
        if seen.insert(format!("arxiv:{base_id}")) {
            out.push(json!({
                "kind": "arxiv",
                "id": id,
                "label": format!("arXiv:{id}"),
                "url": format!("https://arxiv.org/abs/{id}"),
                "pdfUrl": format!("https://arxiv.org/pdf/{id}.pdf"),
            }));
        }
    }
    for cap in re_arxiv_id.captures_iter(md) {
        let id = cap[1].to_string();
        let base_id = id.split('v').next().unwrap_or(&id).to_string();
        if seen.insert(format!("arxiv:{base_id}")) {
            out.push(json!({
                "kind": "arxiv",
                "id": id,
                "label": format!("arXiv:{id}"),
                "url": format!("https://arxiv.org/abs/{id}"),
                "pdfUrl": format!("https://arxiv.org/pdf/{id}.pdf"),
            }));
        }
    }
    for cap in re_openreview.captures_iter(md) {
        let id = cap[1].to_string();
        if seen.insert(format!("openreview:{id}")) {
            out.push(json!({
                "kind": "openreview",
                "id": id,
                "label": format!("OpenReview:{id}"),
                "url": format!("https://openreview.net/forum?id={id}"),
                "pdfUrl": format!("https://openreview.net/pdf?id={id}"),
            }));
        }
    }
    for cap in re_doi.captures_iter(md) {
        let doi = cap[1]
            .trim_end_matches(|c: char| matches!(c, '.' | ',' | ';' | ')' | ']'))
            .to_string();
        // 排除 Zenodo / arXiv 重复 DOI
        let low = doi.to_lowercase();
        if low.starts_with("10.48550/arxiv.") {
            let aid = doi[15..].to_string();
            let base_id = aid.split('v').next().unwrap_or(&aid).to_string();
            if seen.insert(format!("arxiv:{base_id}")) {
                out.push(json!({
                    "kind": "arxiv",
                    "id": aid,
                    "label": format!("arXiv:{aid}"),
                    "url": format!("https://arxiv.org/abs/{aid}"),
                    "pdfUrl": format!("https://arxiv.org/pdf/{aid}.pdf"),
                }));
            }
            continue;
        }
        if low.contains("zenodo") {
            continue;
        }
        if seen.insert(format!("doi:{low}")) {
            out.push(json!({
                "kind": "doi",
                "id": doi,
                "label": format!("DOI:{doi}"),
                "url": format!("https://doi.org/{doi}"),
                "pdfUrl": format!("https://doi.org/{doi}"),
            }));
        }
    }
    for m in re_pdf_url.find_iter(md) {
        let url = m
            .as_str()
            .trim_end_matches(|c: char| matches!(c, '.' | ',' | ';'))
            .to_string();
        if seen.insert(format!("pdf:{}", url.to_lowercase())) {
            let fname = url.rsplit('/').next().unwrap_or("paper.pdf");
            out.push(json!({
                "kind": "pdf",
                "id": fname,
                "label": format!("PDF · {fname}"),
                "url": url,
                "pdfUrl": url,
            }));
        }
    }
    out.truncate(6);
    out
}

// ============================================================================
// #2 README 多语言检测、原生变体发现、AI 多语言翻译 & 中文种草笔记/标签
// ============================================================================

pub(crate) fn detect_readme_lang(md: &str) -> &'static str {
    let sample: String = md.chars().take(4000).collect();
    let mut cjk = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut latin = 0usize;
    for ch in sample.chars() {
        let u = ch as u32;
        if (0x3040..=0x30FF).contains(&u) {
            kana += 1;
        } else if (0xAC00..=0xD7AF).contains(&u) {
            hangul += 1;
        } else if (0x4E00..=0x9FFF).contains(&u) {
            cjk += 1;
        } else if ch.is_ascii_alphabetic() {
            latin += 1;
        }
    }
    if kana >= 12 {
        "ja"
    } else if hangul >= 12 {
        "ko"
    } else if cjk >= 25 && cjk * 5 >= latin {
        "zh"
    } else if latin >= 20 {
        "en"
    } else {
        "other"
    }
}

fn lang_meta_from_hint(hint: &str) -> Option<(&'static str, &'static str)> {
    let low = hint.to_lowercase();
    if low.contains("zh-tw") || low.contains("zh_tw") || low.contains("zh-hk") || low.contains("繁體") || low.contains("繁体") {
        return Some(("zh-TW", "繁體中文"));
    }
    if low.contains("zh")
        || low.contains("_cn")
        || low.contains(".cn")
        || low.contains("-cn")
        || low.contains("chinese")
        || low.contains("中文")
        || low.contains("简体")
    {
        return Some(("zh", "简体中文"));
    }
    if low.contains("_ja")
        || low.contains(".ja")
        || low.contains("-ja")
        || low.contains("_jp")
        || low.contains("japanese")
        || low.contains("日本")
    {
        return Some(("ja", "日本語"));
    }
    if low.contains("_ko")
        || low.contains(".ko")
        || low.contains("-ko")
        || low.contains("_kr")
        || low.contains("korean")
        || low.contains("한국")
    {
        return Some(("ko", "한국어"));
    }
    if low.contains("_fr") || low.contains(".fr") || low.contains("french") || low.contains("français") {
        return Some(("fr", "Français"));
    }
    if low.contains("_de") || low.contains(".de") || low.contains("german") || low.contains("deutsch") {
        return Some(("de", "Deutsch"));
    }
    if low.contains("_es") || low.contains(".es") || low.contains("spanish") || low.contains("español") {
        return Some(("es", "Español"));
    }
    if low.contains("_ru") || low.contains(".ru") || low.contains("russian") || low.contains("русский") {
        return Some(("ru", "Русский"));
    }
    if low.contains("_en") || low.contains(".en") || low.contains("-en") || low.contains("english") {
        return Some(("en", "English"));
    }
    None
}

fn normalize_repo_readme_path(raw: &str, full_name: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '<' | '>'));
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("mailto:") {
        return None;
    }
    let path_str = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let prefix = format!("https://github.com/{full_name}/blob/");
        if let Some(rest) = trimmed
            .strip_prefix(&prefix)
            .or_else(|| trimmed.strip_prefix(&prefix.to_lowercase()))
        {
            rest.split_once('/')?.1
        } else {
            return None;
        }
    } else {
        trimmed
    };
    let clean = path_str
        .split('#')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim_start_matches("./")
        .trim_start_matches('/');
    if clean.is_empty() || clean.contains("..") || clean.len() > 120 {
        return None;
    }
    let low = clean.to_lowercase();
    if !(low.contains("readme") && (low.ends_with(".md") || low.ends_with(".markdown"))) {
        return None;
    }
    if !clean
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
    {
        return None;
    }
    Some(clean.to_string())
}

/// 从主 README 内联语言切换链接 + 常见同级文件探测原生多语言 README 列表。
pub(crate) async fn discover_readme_languages(
    md: &str,
    full_name: &str,
    branch: &str,
    current_file: &str,
) -> Vec<Value> {
    static RE_MD_LINK: OnceLock<Regex> = OnceLock::new();
    static RE_HREF: OnceLock<Regex> = OnceLock::new();
    let re_md_link = RE_MD_LINK
        .get_or_init(|| Regex::new(r"\[([^\]]{1,48})\]\(([^)\s]{4,200})\)").unwrap());
    let re_href = RE_HREF.get_or_init(|| {
        Regex::new(r#"(?i)<a\s+[^>]*href=["']([^"']{4,200})["'][^>]*>([^<]{1,48})</a>"#).unwrap()
    });

    let mut found: Vec<(String, String, String)> = Vec::new(); // (code, label, file)
    let mut seen_files = HashSet::<String>::new();
    let mut seen_codes = HashSet::<String>::new();

    let cur_lang = detect_readme_lang(md);
    let cur_label = match cur_lang {
        "zh" => "简体中文",
        "en" => "English",
        "ja" => "日本語",
        "ko" => "한국어",
        _ => "原文",
    };
    seen_files.insert(current_file.to_lowercase());
    seen_codes.insert(cur_lang.to_string());
    found.push((cur_lang.to_string(), cur_label.to_string(), current_file.to_string()));

    // 1) 从 README 前部扫描语言切换链接（例如 `[中文](README_zh.md)` / `<a href="README_CN.md">简体中文</a>`）
    let head: String = md.chars().take(6000).collect();
    for cap in re_md_link.captures_iter(&head) {
        let label_txt = cap[1].trim();
        let target = cap[2].trim();
        if let Some(rel) = normalize_repo_readme_path(target, full_name) {
            if !seen_files.contains(&rel.to_lowercase()) {
                let (code, nice) = lang_meta_from_hint(&format!("{label_txt} {rel}"))
                    .unwrap_or(("en", "English"));
                if seen_codes.insert(code.to_string()) {
                    seen_files.insert(rel.to_lowercase());
                    found.push((code.to_string(), nice.to_string(), rel));
                }
            }
        }
    }
    for cap in re_href.captures_iter(&head) {
        let target = cap[1].trim();
        let label_txt = cap[2].trim();
        if let Some(rel) = normalize_repo_readme_path(target, full_name) {
            if !seen_files.contains(&rel.to_lowercase()) {
                let (code, nice) = lang_meta_from_hint(&format!("{label_txt} {rel}"))
                    .unwrap_or(("en", "English"));
                if seen_codes.insert(code.to_string()) {
                    seen_files.insert(rel.to_lowercase());
                    found.push((code.to_string(), nice.to_string(), rel));
                }
            }
        }
    }

    // 2) 若内联 README 链接已发现多语言切换，直接跳过 7-HEAD 探测；否则并发轻量 HEAD 探测并将总耗时上限卡死在 600ms
    if found.len() <= 1 {
        use futures_util::stream::{FuturesUnordered, StreamExt};
        let probes: &[(&str, &str, &str)] = &[
            ("zh", "简体中文", "README_zh.md"),
            ("zh", "简体中文", "README_CN.md"),
            ("zh", "简体中文", "README.zh-CN.md"),
            ("zh", "简体中文", "README_zh-CN.md"),
            ("en", "English", "README.md"),
            ("en", "English", "README_en.md"),
            ("ja", "日本語", "README_ja.md"),
            ("ko", "한국어", "README_ko.md"),
        ];
        let client = cover_http_client();
        let mut futs = FuturesUnordered::new();
        for &(code, label, fname) in probes {
            if seen_codes.contains(code) || seen_files.contains(&fname.to_lowercase()) {
                continue;
            }
            let url = format!("https://raw.githubusercontent.com/{full_name}/{branch}/{fname}");
            let cli = client.clone();
            futs.push(async move {
                let ok = cli
                    .head(&url)
                    .timeout(Duration::from_millis(600))
                    .send()
                    .await
                    .map(|r| r.status().is_success())
                    .unwrap_or(false);
                (ok, code, label, fname)
            });
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(600);
        while let Ok(Some((ok, code, label, fname))) =
            tokio::time::timeout_at(deadline, futs.next()).await
        {
            if ok && seen_codes.insert(code.to_string()) {
                seen_files.insert(fname.to_lowercase());
                found.push((code.to_string(), label.to_string(), fname.to_string()));
            }
        }
    }

    found
        .into_iter()
        .map(|(code, label, file)| {
            json!({
                "code": code,
                "label": label,
                "file": file,
                "native": true,
            })
        })
        .collect()
}

/// 规则驱动的即时能力与复现标签（0 延迟，未配置 AI 也能立即显示）。
pub(crate) fn infer_repo_badges(
    md: &str,
    language: &str,
    license: &str,
    stars: u64,
) -> Vec<Value> {
    let low = md.to_lowercase();
    let mut badges: Vec<Value> = Vec::new();
    let mut push = |id: &str, label: &str, tone: &str| {
        if !badges.iter().any(|b| b.get("id").and_then(|v| v.as_str()) == Some(id)) {
            badges.push(json!({ "id": id, "label": label, "tone": tone }));
        }
    };

    if low.contains("arxiv.org") || low.contains("openreview.net") || low.contains("doi.org") || low.contains("@inproceedings") || low.contains("@article") {
        push("paper", "含关联论文", "paper");
    }
    if low.contains("checkpoint")
        || low.contains("pretrained")
        || low.contains("pre-trained")
        || low.contains("weights")
        || low.contains("huggingface.co/")
        || low.contains("modelscope")
    {
        push("weights", "含预训练权重", "good");
    }
    if low.contains("pytorch") || low.contains("torch") || low.contains("cuda") || low.contains("nvidia") {
        push("gpu", if low.contains("a100") || low.contains("h100") || low.contains("80gb") { "需大显存 GPU" } else { "PyTorch / CUDA" }, "tech");
    }
    if low.contains("docker") || low.contains("conda create") || low.contains("uv sync") || low.contains("pip install") {
        push("env", "一键环境配置", "neutral");
    }
    if low.contains("gradio") || low.contains("huggingface.co/spaces") || low.contains("streamlit") || low.contains("colab.research") {
        push("demo", "在线 Demo", "good");
    }
    let lic = license.to_uppercase();
    if lic == "MIT" || lic.starts_with("APACHE") || lic.starts_with("BSD") {
        push("license", &format!("{license} 可商用"), "good");
    }
    if language.eq_ignore_ascii_case("Rust") {
        push("rust", "Rust 原生高性能", "tech");
    }
    if stars >= 10000 {
        push("hot", "万星热门", "neutral");
    }
    badges.truncate(6);
    badges
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateReadmeRequest {
    pub owner: String,
    pub repo: String,
    #[serde(default)]
    pub file: String,
    pub target_lang: String,
    #[serde(default)]
    pub markdown: String,
}

/// POST /v1/github/readme/translate — AI 多语言翻译 README（保留 Markdown、代码块与图片链接）
pub async fn github_readme_translate_post(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TranslateReadmeRequest>,
) -> impl IntoResponse {
    let owner = req.owner.trim();
    let repo = req.repo.trim();
    if !is_valid_gh_seg(owner) || !is_valid_gh_seg(repo) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "仓库名称无效" })));
    }
    let target_code = req.target_lang.trim().to_lowercase();
    let target_name = match target_code.as_str() {
        "zh" | "zh-cn" => "简体中文",
        "zh-tw" => "繁體中文",
        "en" => "English",
        "ja" => "日本語",
        "ko" => "한국어",
        "fr" => "Français",
        "de" => "Deutsch",
        "es" => "Español",
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "不支持的目标语言（支持 zh / zh-TW / en / ja / ko / fr / de / es）" })),
            );
        }
    };
    let source_md = req.markdown.trim();
    if source_md.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "缺少待翻译的 README 内容" })));
    }

    let file_tag = if req.file.trim().is_empty() { "README.md" } else { req.file.trim() };
    let cache_key = format!("{owner}/{repo}|{file_tag}|{target_code}");
    if let Ok(guard) = translate_cache().lock() {
        if let Some((at, val)) = guard.get(&cache_key) {
            if at.elapsed() < TRANSLATE_CACHE_TTL {
                return (StatusCode::OK, Json(val.clone()));
            }
        }
    }

    let cfg = load_cfg(&state);
    if !is_config_ready(&cfg) {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "尚未配置 AI 模型，请先在设置中配置模型或启用本地 Ollama" })),
        );
    }

    let max_chars = 14_000;
    let truncated = source_md.chars().count() > max_chars;
    let clipped: String = source_md.chars().take(max_chars).collect();

    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: format!(
                "You are a technical README translator. Translate the given GitHub README Markdown cleanly and accurately into {target_name}.\n\
Rules:\n\
1. STRICTLY preserve all Markdown syntax (headings, tables, lists, links, blockquotes), all image URLs (`![...](...)` and `<img ...>`), and all fenced/inline code blocks and CLI commands verbatim.\n\
2. Keep repository names, identifiers, API names, and paper titles accurate.\n\
3. Output ONLY the translated Markdown without extra preamble or wrapping fences."
            ),
        },
        ChatMessage {
            role: "user".into(),
            content: format!("Repository: {owner}/{repo}\n\n{clipped}"),
        },
    ];

    match state.ai_client.chat(&cfg, &messages).await {
        Ok(reply) => {
            let mut translated = reply.content.trim().to_string();
            if truncated {
                translated.push_str("\n\n---\n\n*（原文较长，已优先翻译核心前段内容）*");
            }
            let payload = json!({
                "ok": true,
                "owner": owner,
                "repo": repo,
                "targetLang": target_code,
                "targetLabel": target_name,
                "markdown": translated,
                "truncated": truncated,
                "model": cfg.model,
            });
            if let Ok(mut guard) = translate_cache().lock() {
                if guard.len() > 64 {
                    guard.clear();
                }
                guard.insert(cache_key, (Instant::now(), payload.clone()));
            }
            (StatusCode::OK, Json(payload))
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("AI 翻译 README 失败：{err}") })),
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoDigestRequest {
    pub owner: String,
    pub repo: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub stars: u64,
    #[serde(default)]
    pub topics: Vec<String>,
    #[serde(default)]
    pub markdown: String,
    #[serde(default)]
    pub force: bool,
}

/// POST /v1/github/digest — 生成小红书风格中文「种草笔记」速读与复现评估
pub async fn github_digest_post(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RepoDigestRequest>,
) -> impl IntoResponse {
    let owner = req.owner.trim();
    let repo = req.repo.trim();
    if !is_valid_gh_seg(owner) || !is_valid_gh_seg(repo) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "仓库名称无效" })));
    }
    let cache_key = format!("{owner}/{repo}");
    if !req.force {
        if let Ok(guard) = digest_cache().lock() {
            if let Some((at, val)) = guard.get(&cache_key) {
                if at.elapsed() < DIGEST_CACHE_TTL {
                    return (StatusCode::OK, Json(val.clone()));
                }
            }
        }
    }

    let base_badges = infer_repo_badges(&req.markdown, &req.language, &req.license, req.stars);
    let cfg = load_cfg(&state);
    if !is_config_ready(&cfg) {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "尚未配置 AI 模型，请先在设置中配置云端 API 或开启本地 Ollama",
                "badges": base_badges,
            })),
        );
    }

    let excerpt: String = req.markdown.chars().take(7500).collect();
    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: "你是面向科研人员与开发者的 GitHub 开源项目速读编辑。请严格返回一段合法 JSON（不要 markdown 代码块包裹），字段如下：\n\
{\n\
  \"tldr\": \"一句话中文核心总结（<=45字，直击亮点）\",\n\
  \"problem\": \"解决什么痛点（<=70字）\",\n\
  \"approach\": \"核心技术路线或架构亮点（<=90字）\",\n\
  \"fitFor\": \"适合什么科研/开发场景或是否适合做 Baseline（<=70字）\",\n\
  \"reproduceDifficulty\": \"低|中|高\",\n\
  \"reproduceTips\": \"环境/显存/数据或上手建议（<=70字）\",\n\
  \"extraTags\": [\"最多3个中文短标签，例如：单卡可跑、中文友好、即插即用\"]\n\
}".into(),
        },
        ChatMessage {
            role: "user".into(),
            content: format!(
                "仓库：{owner}/{repo}\n简介：{}\n主语言：{} | 协议：{} | Stars：{}\nTopics：{}\n\nREADME 节选：\n{}",
                req.description,
                req.language,
                req.license,
                req.stars,
                req.topics.join(", "),
                excerpt
            ),
        },
    ];

    match state.ai_client.chat(&cfg, &messages).await {
        Ok(reply) => {
            let raw = reply.content.trim();
            let cleaned = raw
                .trim_start_matches("```json")
                .trim_start_matches("```")
                .trim_end_matches("```")
                .trim();
            let parsed: Value = serde_json::from_str(cleaned).unwrap_or_else(|_| {
                json!({
                    "tldr": raw.lines().next().unwrap_or(raw).chars().take(80).collect::<String>(),
                    "problem": "",
                    "approach": raw.chars().take(260).collect::<String>(),
                    "fitFor": "",
                    "reproduceDifficulty": "中",
                    "reproduceTips": "",
                    "extraTags": [],
                })
            });
            let payload = json!({
                "ok": true,
                "owner": owner,
                "repo": repo,
                "digest": parsed,
                "badges": base_badges,
                "model": cfg.model,
            });
            if let Ok(mut guard) = digest_cache().lock() {
                if guard.len() > 80 {
                    guard.clear();
                }
                guard.insert(cache_key, (Instant::now(), payload.clone()));
            }
            (StatusCode::OK, Json(payload))
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("AI 生成速读笔记失败：{err}"), "badges": base_badges })),
        ),
    }
}

// ============================================================================
// #5 自定义频道词 & 屏蔽词持久化
// ============================================================================

fn default_prefs() -> Value {
    json!({
        "customChannels": [],
        "mutedTerms": [],
        "mutedRepos": [],
        "mutedLanguages": [],
    })
}

/// GET /v1/github/prefs
pub async fn github_prefs_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let val = state
        .load_app_state_value(PREFS_KEY)
        .ok()
        .flatten()
        .filter(|v| v.is_object())
        .unwrap_or_else(default_prefs);
    Json(val)
}

/// PUT /v1/github/prefs
pub async fn github_prefs_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let custom_channels: Vec<Value> = body
        .get("customChannels")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let id = item.get("id").and_then(|x| x.as_str())?.trim();
                    let label = item.get("label").and_then(|x| x.as_str())?.trim();
                    let query = item.get("query").and_then(|x| x.as_str())?.trim();
                    if id.is_empty() || label.is_empty() || query.is_empty() {
                        return None;
                    }
                    Some(json!({
                        "id": id.chars().take(48).collect::<String>(),
                        "label": label.chars().take(24).collect::<String>(),
                        "query": query.chars().take(180).collect::<String>(),
                    }))
                })
                .take(20)
                .collect()
        })
        .unwrap_or_default();

    let clean_str_list = |key: &str, max_n: usize| -> Vec<String> {
        let mut seen = HashSet::new();
        body.get(key)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
                    .take(max_n)
                    .collect()
            })
            .unwrap_or_default()
    };

    let payload = json!({
        "customChannels": custom_channels,
        "mutedTerms": clean_str_list("mutedTerms", 50),
        "mutedRepos": clean_str_list("mutedRepos", 200),
        "mutedLanguages": clean_str_list("mutedLanguages", 30),
    });

    match state.save_app_state_value(PREFS_KEY, &payload) {
        Ok(_) => (StatusCode::OK, Json(json!({ "ok": true, "prefs": payload }))),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("保存偏好失败：{err}") })),
        ),
    }
}

// ============================================================================
// #7 详情页底部「相似项目推荐」
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct SimilarQuery {
    pub owner: String,
    pub repo: String,
    #[serde(default)]
    pub topics: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
}

/// GET /v1/github/similar?owner=...&repo=...&topics=a,b&language=Python
pub async fn github_similar_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SimilarQuery>,
) -> impl IntoResponse {
    let owner = q.owner.trim();
    let repo = q.repo.trim();
    if !is_valid_gh_seg(owner) || !is_valid_gh_seg(repo) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "仓库名称无效", "items": [] })));
    }
    let self_full = format!("{owner}/{repo}").to_lowercase();
    let topics: Vec<String> = q
        .topics
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .take(3)
        .collect();
    let lang = q
        .language
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();

    let cache_key = format!("{self_full}|{}|{lang}", topics.join(","));
    if let Ok(guard) = similar_cache().lock() {
        if let Some((at, val)) = guard.get(&cache_key) {
            if at.elapsed() < SIMILAR_CACHE_TTL {
                return (StatusCode::OK, Json(val.clone()));
            }
        }
    }

    let mut query_parts: Vec<String> = Vec::new();
    if !topics.is_empty() {
        if topics.len() == 1 {
            query_parts.push(format!("topic:{}", topics[0]));
        } else {
            let joined = topics
                .iter()
                .take(2)
                .map(|t| format!("topic:{t}"))
                .collect::<Vec<_>>()
                .join(" ");
            query_parts.push(joined);
        }
    } else {
        // 用仓库名拆词召回相似项目
        let kw: Vec<&str> = repo
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|w| w.len() >= 3)
            .take(2)
            .collect();
        if !kw.is_empty() {
            query_parts.push(kw.join(" "));
        }
    }
    if !lang.is_empty() && lang.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '#' | '-' | ' ')) {
        query_parts.push(format!("language:\"{lang}\""));
    }
    query_parts.push("stars:>20".into());
    let search_q = query_parts.join(" ");

    let mut url = reqwest::Url::parse("https://api.github.com/search/repositories").unwrap();
    url.query_pairs_mut()
        .append_pair("q", &search_q)
        .append_pair("sort", "stars")
        .append_pair("order", "desc")
        .append_pair("per_page", "10");

    let gh_token = resolve_github_token(&state);
    let resp = match send_github_get(url.as_str(), gh_token.as_deref()).await {
        Ok(r) => r,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("拉取相似项目失败：{err}"), "items": [] })),
            );
        }
    };
    if !resp.status().is_success() {
        return (StatusCode::OK, Json(json!({ "items": [] })));
    }
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    let mut items: Vec<Value> = body
        .get("items")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(map_repo_item)
                .filter(|item| {
                    item.get("fullName")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_lowercase() != self_full)
                        .unwrap_or(true)
                })
                .take(6)
                .collect()
        })
        .unwrap_or_default();

    enrich_items_with_readme_covers(&mut items).await;
    let payload = json!({ "items": items, "query": search_q });
    if let Ok(mut guard) = similar_cache().lock() {
        if guard.len() > 80 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), payload.clone()));
    }
    (StatusCode::OK, Json(payload))
}

// ============================================================================
// #8 真实一键 Star / Unstar 与 Follow / Unfollow 同步 GitHub 账号
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct SocialQuery {
    pub owner: String,
    #[serde(default)]
    pub repo: Option<String>,
}

/// GET /v1/github/social?owner=...&repo=...
pub async fn github_social_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SocialQuery>,
) -> impl IntoResponse {
    let owner = q.owner.trim();
    if !is_valid_gh_seg(owner) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "用户名无效" })));
    }
    let Some(tok) = resolve_github_token(&state) else {
        return (
            StatusCode::OK,
            Json(json!({ "authorized": false, "starred": false, "following": false })),
        );
    };

    let follow_url = format!("https://api.github.com/user/following/{owner}");
    if let Some(repo) = q.repo.as_deref().map(str::trim).filter(|s| !s.is_empty() && is_valid_gh_seg(s)) {
        let star_url = format!("https://api.github.com/user/starred/{owner}/{repo}");
        let (star_res, follow_res) = tokio::join!(
            send_github_get(&star_url, Some(&tok)),
            send_github_get(&follow_url, Some(&tok)),
        );
        let starred = star_res.map(|r| r.status().as_u16() == 204).unwrap_or(false);
        let following = follow_res.map(|r| r.status().as_u16() == 204).unwrap_or(false);
        (
            StatusCode::OK,
            Json(json!({ "authorized": true, "starred": starred, "following": following })),
        )
    } else {
        let following = send_github_get(&follow_url, Some(&tok))
            .await
            .map(|r| r.status().as_u16() == 204)
            .unwrap_or(false);
        (
            StatusCode::OK,
            Json(json!({ "authorized": true, "starred": false, "following": following })),
        )
    }
}

#[derive(Debug, Deserialize)]
pub struct StarPayload {
    pub owner: String,
    pub repo: String,
}

async fn handle_star_toggle(
    state: Arc<AppState>,
    payload: StarPayload,
    method: reqwest::Method,
) -> impl IntoResponse {
    let owner = payload.owner.trim();
    let repo = payload.repo.trim();
    if !is_valid_gh_seg(owner) || !is_valid_gh_seg(repo) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "仓库名称无效" })));
    }
    let Some(tok) = resolve_github_token(&state) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "请先在右上角授权 GitHub 账号后再操作 Star" })),
        );
    };
    let url = format!("https://api.github.com/user/starred/{owner}/{repo}");
    let want_star = method == reqwest::Method::PUT;
    match send_github_method(method, &url, Some(&tok)).await {
        Ok(r) if r.status().is_success() || r.status().as_u16() == 204 => {
            crate::routes::github_feed::invalidate_starred_cache();
            (
                StatusCode::OK,
                Json(json!({ "ok": true, "starred": want_star })),
            )
        }
        Ok(r) if r.status().as_u16() == 401 || r.status().as_u16() == 403 => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "当前 GitHub Token 缺少 public_repo（或 Starring 写权限），请重新生成勾选 public_repo 的 Token"
            })),
        ),
        Ok(r) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("GitHub Star 操作返回 HTTP {}", r.status().as_u16()) })),
        ),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("连接 GitHub 失败：{err}") })),
        ),
    }
}

/// PUT /v1/github/star
pub async fn github_star_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<StarPayload>,
) -> impl IntoResponse {
    handle_star_toggle(state, body, reqwest::Method::PUT).await
}

/// DELETE /v1/github/star
pub async fn github_star_delete(
    State(state): State<Arc<AppState>>,
    Json(body): Json<StarPayload>,
) -> impl IntoResponse {
    handle_star_toggle(state, body, reqwest::Method::DELETE).await
}

#[derive(Debug, Deserialize)]
pub struct FollowPayload {
    pub username: String,
}

async fn handle_follow_toggle(
    state: Arc<AppState>,
    payload: FollowPayload,
    method: reqwest::Method,
) -> impl IntoResponse {
    let username = payload.username.trim();
    if !is_valid_gh_seg(username) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "用户名无效" })));
    }
    let Some(tok) = resolve_github_token(&state) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "请先在右上角授权 GitHub 账号后再关注作者" })),
        );
    };
    let url = format!("https://api.github.com/user/following/{username}");
    let want_follow = method == reqwest::Method::PUT;
    match send_github_method(method, &url, Some(&tok)).await {
        Ok(r) if r.status().is_success() || r.status().as_u16() == 204 => (
            StatusCode::OK,
            Json(json!({ "ok": true, "following": want_follow })),
        ),
        Ok(r) if r.status().as_u16() == 401 || r.status().as_u16() == 403 => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "当前 GitHub Token 缺少 user:follow 权限，请在右上角更新 Token 并勾选 user:follow"
            })),
        ),
        Ok(r) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("GitHub 关注操作返回 HTTP {}", r.status().as_u16()) })),
        ),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("连接 GitHub 失败：{err}") })),
        ),
    }
}

/// PUT /v1/github/follow
pub async fn github_follow_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<FollowPayload>,
) -> impl IntoResponse {
    handle_follow_toggle(state, body, reqwest::Method::PUT).await
}

/// DELETE /v1/github/follow
pub async fn github_follow_delete(
    State(state): State<Arc<AppState>>,
    Json(body): Json<FollowPayload>,
) -> impl IntoResponse {
    handle_follow_toggle(state, body, reqwest::Method::DELETE).await
}

// ============================================================================
// #10 项目健康度、最近 Commit、最新 Release 与 12 周提交脉冲
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct HealthQuery {
    pub owner: String,
    pub repo: String,
}

pub(crate) fn classify_repo_health(
    archived: bool,
    days_since_push: Option<i64>,
    commits_12w: u64,
) -> (&'static str, &'static str) {
    if archived {
        return ("archived", "已归档只读");
    }
    let days = days_since_push.unwrap_or(999);
    if days <= 21 || commits_12w >= 12 {
        ("active", "活跃维护")
    } else if days <= 90 || commits_12w >= 3 {
        ("steady", "平稳更新")
    } else if days <= 240 {
        ("slow", "低频维护")
    } else {
        ("stale", "长期停更")
    }
}

/// GET /v1/github/health?owner=...&repo=...
pub async fn github_health_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HealthQuery>,
) -> impl IntoResponse {
    let owner = q.owner.trim();
    let repo = q.repo.trim();
    if !is_valid_gh_seg(owner) || !is_valid_gh_seg(repo) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "仓库名称无效" })));
    }
    let cache_key = format!("{owner}/{repo}").to_lowercase();
    if let Ok(guard) = health_cache().lock() {
        if let Some((at, val)) = guard.get(&cache_key) {
            if at.elapsed() < HEALTH_CACHE_TTL {
                return (StatusCode::OK, Json(val.clone()));
            }
        }
    }

    let tok = resolve_github_token(&state);
    let repo_url = format!("https://api.github.com/repos/{owner}/{repo}");
    let commits_url = format!("https://api.github.com/repos/{owner}/{repo}/commits?per_page=5");
    let release_url = format!("https://api.github.com/repos/{owner}/{repo}/releases/latest");
    let pulse_url = format!("https://api.github.com/repos/{owner}/{repo}/stats/participation");

    let (repo_res, commits_res, release_res, pulse_res) = tokio::join!(
        send_github_get(&repo_url, tok.as_deref()),
        send_github_get(&commits_url, tok.as_deref()),
        send_github_get(&release_url, tok.as_deref()),
        send_github_get(&pulse_url, tok.as_deref()),
    );

    let repo_json: Value = match repo_res {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or(Value::Null),
        _ => Value::Null,
    };
    let archived = repo_json.get("archived").and_then(|v| v.as_bool()).unwrap_or(false);
    let pushed_at = repo_json
        .get("pushed_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let open_issues = repo_json
        .get("open_issues_count")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let subscribers = repo_json
        .get("subscribers_count")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let latest_commit: Option<Value> = match commits_res {
        Ok(r) if r.status().is_success() => r
            .json::<Vec<Value>>()
            .await
            .ok()
            .and_then(|arr| arr.into_iter().next())
            .map(|c| {
                let sha = c
                    .get("sha")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .chars()
                    .take(7)
                    .collect::<String>();
                let msg = c
                    .pointer("/commit/message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .lines()
                    .next()
                    .unwrap_or("")
                    .chars()
                    .take(120)
                    .collect::<String>();
                let date = c
                    .pointer("/commit/committer/date")
                    .or_else(|| c.pointer("/commit/author/date"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let author = c
                    .pointer("/author/login")
                    .or_else(|| c.pointer("/commit/author/name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                json!({ "sha": sha, "message": msg, "date": date, "author": author })
            }),
        _ => None,
    };

    let latest_release: Option<Value> = match release_res {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok().map(|rel| {
            let body: String = rel
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .chars()
                .take(420)
                .collect();
            json!({
                "tag": rel.get("tag_name").and_then(|v| v.as_str()).unwrap_or(""),
                "name": rel.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                "publishedAt": rel.get("published_at").and_then(|v| v.as_str()).unwrap_or(""),
                "htmlUrl": rel.get("html_url").and_then(|v| v.as_str()).unwrap_or(""),
                "body": body,
            })
        }),
        _ => None,
    };

    let weekly_pulse: Vec<u64> = match pulse_res {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.get("all").and_then(|a| a.as_array()).cloned())
            .map(|arr| {
                let len = arr.len();
                let start = len.saturating_sub(12);
                arr[start..]
                    .iter()
                    .map(|x| x.as_u64().unwrap_or(0))
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    };

    let commits_12w: u64 = weekly_pulse.iter().sum();
    let ref_date_str = latest_commit
        .as_ref()
        .and_then(|c| c.get("date"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(pushed_at.as_str());
    let days_since = DateTime::parse_from_rfc3339(ref_date_str)
        .ok()
        .map(|dt| (Utc::now() - dt.with_timezone(&Utc)).num_days().max(0));

    let (status, status_label) = classify_repo_health(archived, days_since, commits_12w);

    let payload = json!({
        "owner": owner,
        "repo": repo,
        "status": status,
        "statusLabel": status_label,
        "archived": archived,
        "daysSinceLastCommit": days_since,
        "commitsLast12Weeks": commits_12w,
        "weeklyPulse": weekly_pulse,
        "openIssues": open_issues,
        "subscribers": subscribers,
        "latestCommit": latest_commit,
        "latestRelease": latest_release,
    });
    if let Ok(mut guard) = health_cache().lock() {
        if guard.len() > 80 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), payload.clone()));
    }
    (StatusCode::OK, Json(payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_arxiv_openreview_doi_and_pdf_papers() {
        let md = r#"
# Awesome CBCT Net
Paper: [arXiv:2405.12345](https://arxiv.org/abs/2405.12345) and PDF https://arxiv.org/pdf/2405.12345.pdf
Also accepted at OpenReview: https://openreview.net/forum?id=AbCdEf1234
Published DOI: https://doi.org/10.1109/TMI.2024.1234567.
And Zenodo badge: https://doi.org/10.5281/zenodo.99999
"#;
        let papers = extract_repo_papers(md);
        assert_eq!(papers.len(), 3);
        assert_eq!(papers[0]["kind"], "arxiv");
        assert_eq!(papers[0]["id"], "2405.12345");
        assert_eq!(papers[1]["kind"], "openreview");
        assert_eq!(papers[1]["id"], "AbCdEf1234");
        assert_eq!(papers[2]["kind"], "doi");
    }

    #[test]
    fn detects_readme_language_and_badges() {
        assert_eq!(detect_readme_lang("# 快速开始\n这是一个用于医学图像三维重建的开源框架，支持单卡推理与训练。"), "zh");
        assert_eq!(detect_readme_lang("# Quick Start\nThis is an open-source framework for medical 3D reconstruction."), "en");
        let badges = infer_repo_badges(
            "See https://arxiv.org/abs/2401.00001. Download pretrained weights from huggingface.co/demo. Built with PyTorch and conda create.",
            "Python",
            "MIT",
            12000,
        );
        let ids: Vec<&str> = badges.iter().filter_map(|b| b["id"].as_str()).collect();
        assert!(ids.contains(&"paper"));
        assert!(ids.contains(&"weights"));
        assert!(ids.contains(&"gpu"));
        assert!(ids.contains(&"license"));
    }

    #[test]
    fn classifies_repo_health_properly() {
        assert_eq!(classify_repo_health(true, Some(1), 50).0, "archived");
        assert_eq!(classify_repo_health(false, Some(5), 4).0, "active");
        assert_eq!(classify_repo_health(false, Some(45), 5).0, "steady");
        assert_eq!(classify_repo_health(false, Some(180), 0).0, "slow");
        assert_eq!(classify_repo_health(false, Some(400), 0).0, "stale");
    }
}
