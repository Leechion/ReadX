//! Citation Evolution Graph & Missing Must-Read Paper Discovery
//!
//! 基于本地书库文献、阅读深度信号（精读/批注/阅读时长）与 OpenAlex 共引网络：
//! - `POST /v1/citations/graph`：构建按年份演进的引文图谱，识别高频共引缺失必读文献，并生成「奠基 → 里程碑 → 前沿」推荐阅读路径；
//! - `POST /v1/citations/graph/import`：一键解析并安全下载开放获取 PDF（arXiv / OA / Unpaywall）导入书库，付费墙文献返回可手动打开的 DOI/arXiv 链接。

use crate::http_client;
use crate::routes::meta::load_meta_map;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Duration, Utc};
use futures_util::stream::{self, StreamExt};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

const OPENALEX_CACHE_KEY: &str = "citations.openalex_cache";
const OPENALEX_CACHE_TTL_DAYS: i64 = 14;
const OPENALEX_CACHE_MAX_WORKS: usize = 800;
const MAX_SEEDS: usize = 30;
const DEFAULT_RECENT_SEEDS: usize = 12;
const DEFAULT_MAX_MISSING: usize = 18;
const MAX_PDF_BYTES: usize = 80 * 1024 * 1024;
const OPENALEX_SELECT: &str =
    "id,title,authorships,publication_year,primary_location,best_oa_location,open_access,doi,ids,cited_by_count,referenced_works";
const USER_AGENT: &str = "ReadX-CitationGraph/2.5 (mailto:readx@local)";

#[derive(Clone, Debug)]
struct LocalDoc {
    id: String,
    key: String,
    title: String,
    authors: Vec<String>,
    year: Option<i64>,
    venue: String,
    doi: String,
    url: String,
    updated_at: String,
    added_at: String,
    categories: Vec<String>,
    is_deep_read: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedWork {
    id: String,
    title: String,
    authors: Vec<String>,
    year: Option<i64>,
    venue: String,
    doi: String,
    arxiv_id: String,
    pdf_url: String,
    citation_count: i64,
    referenced_works: Vec<String>,
    fetched_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenAlexCache {
    #[serde(default)]
    by_seed: HashMap<String, SeedCacheEntry>,
    #[serde(default)]
    works: HashMap<String, CachedWork>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedCacheEntry {
    work_id: String,
    fetched_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum NodeStatus {
    DeepRead,
    InLibrary,
    MissingMustRead,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphNode {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub openalex_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_key: Option<String>,
    pub title: String,
    pub authors: Vec<String>,
    pub year: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arxiv_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_url: Option<String>,
    pub citation_count: i64,
    pub co_cited_count: usize,
    pub cited_by_seeds: Vec<String>,
    pub status: NodeStatus,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphEdge {
    pub source: String,
    pub target: String,
    pub kind: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadingPathStep {
    pub node_id: String,
    pub stage: String,
    pub reason: String,
}

// =========================================================================
// Text / DOI / arXiv / Similarity Normalization Helpers
// =========================================================================

fn normalize_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = false;
    for ch in s.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if !prev_space && !out.is_empty() {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

fn normalize_doi(doi: &str) -> String {
    let low = doi.trim().to_lowercase();
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
    ] {
        if let Some(rest) = low.strip_prefix(prefix) {
            return rest.trim().trim_end_matches(['.', ',', ';', ')']).to_string();
        }
    }
    low.trim_end_matches(['.', ',', ';', ')']).to_string()
}

fn title_similarity(a: &str, b: &str) -> f64 {
    let na = normalize_text(a);
    let nb = normalize_text(b);
    if na.is_empty() || nb.is_empty() {
        return 0.0;
    }
    if na == nb {
        return 1.0;
    }
    if na.len() >= 16 && nb.len() >= 16 && (na.contains(&nb) || nb.contains(&na)) {
        return 0.92;
    }
    let sa: HashSet<&str> = na.split_whitespace().filter(|w| w.len() > 2).collect();
    let sb: HashSet<&str> = nb.split_whitespace().filter(|w| w.len() > 2).collect();
    if sa.is_empty() || sb.is_empty() {
        return 0.0;
    }
    let inter = sa.intersection(&sb).count() as f64;
    let union = sa.union(&sb).count() as f64;
    if union <= 0.0 { 0.0 } else { inter / union }
}

fn normalize_openalex_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let tail = trimmed.rsplit('/').next().unwrap_or(trimmed);
    tail.trim().to_uppercase()
}

fn extract_arxiv_id(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    static RE_ARXIV_NEW: OnceLock<Regex> = OnceLock::new();
    let re = RE_ARXIV_NEW.get_or_init(|| {
        Regex::new(r"(?i)(?:arxiv[:./\s]+|arxiv\.org/(?:abs|pdf)/)(\d{4}\.\d{4,5}(?:v\d+)?)")
            .unwrap()
    });
    if let Some(cap) = re.captures(trimmed) {
        return Some(cap[1].to_string());
    }
    static RE_ARXIV_BARE: OnceLock<Regex> = OnceLock::new();
    let re_bare = RE_ARXIV_BARE.get_or_init(|| Regex::new(r"^(\d{4}\.\d{4,5}(?:v\d+)?)$").unwrap());
    re_bare.captures(trimmed).map(|c| c[1].to_string())
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn non_empty_opt(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn is_fresh_stamp(stamp: &str, max_days: i64) -> bool {
    let Ok(dt) = DateTime::parse_from_rfc3339(stamp.trim()) else {
        return false;
    };
    let age = Utc::now().signed_duration_since(dt.with_timezone(&Utc));
    age >= Duration::zero() && age < Duration::days(max_days)
}

/// 共引阈值规则：种子 >= 5 篇时要求 >= 3 篇共引；2..=4 篇时要求 >= 2 篇；单篇时展示高频参考文献（阈值 1）。
pub(crate) fn co_citation_threshold(seed_count: usize) -> usize {
    if seed_count >= 5 {
        3
    } else if seed_count >= 2 {
        2
    } else {
        1
    }
}

// =========================================================================
// Local Library & Reading Signals Loader
// =========================================================================

fn readings_json_has_content(raw: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    for v in obj.values() {
        if let Some(s) = v.as_str() {
            if !s.trim().is_empty() {
                return true;
            }
        } else if let Some(inner) = v.get("value").and_then(|x| x.as_str()) {
            if !inner.trim().is_empty() {
                return true;
            }
        }
    }
    false
}

fn resolve_category_name(state: &AppState, raw_category: &str) -> String {
    let needle = raw_category.trim();
    if needle.is_empty() {
        return String::new();
    }
    if let Ok(Some(Value::Array(cats))) = state.load_app_state_value("library.categories") {
        for c in cats {
            let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
            let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            if (!name.is_empty() && name.eq_ignore_ascii_case(needle))
                || (!id.is_empty() && id.eq_ignore_ascii_case(needle))
            {
                return if !name.is_empty() {
                    name.to_string()
                } else {
                    needle.to_string()
                };
            }
        }
    }
    needle.to_string()
}

fn load_local_docs(state: &AppState) -> Vec<LocalDoc> {
    let meta_map = load_meta_map(state);
    let read_conn_owned = state.open_read_conn().ok();
    let write_conn_guard = if read_conn_owned.is_none() {
        state.db_lock().ok()
    } else {
        None
    };
    let Some(conn) = read_conn_owned
        .as_ref()
        .or_else(|| write_conn_guard.as_deref())
    else {
        return Vec::new();
    };

    // 1. 精读记录（readings 表 + 可选兼容 deep_reading 表）
    let mut deep_read_ids: HashSet<String> = HashSet::new();
    if let Ok(mut stmt) = conn.prepare("SELECT document_id, value_json FROM readings") {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            for (doc_id, raw) in rows.flatten() {
                if readings_json_has_content(&raw) {
                    deep_read_ids.insert(doc_id);
                }
            }
        }
    }
    if let Ok(mut stmt) = conn.prepare("SELECT document_id FROM deep_reading") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            for doc_id in rows.flatten() {
                deep_read_ids.insert(doc_id);
            }
        }
    }

    // 2. 批注数量（annotations 表）
    let mut ann_counts: HashMap<String, i64> = HashMap::new();
    if let Ok(mut stmt) =
        conn.prepare("SELECT document_id, COUNT(*) FROM annotations GROUP BY document_id")
    {
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
            for (doc_id, cnt) in rows.flatten() {
                if cnt > 0 {
                    ann_counts.insert(doc_id, cnt);
                }
            }
        }
    }

    // 3. 累计活跃阅读秒数（reading_sessions 表）
    let mut reading_secs: HashMap<String, i64> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT document_id, COALESCE(SUM(duration_sec), 0) FROM reading_sessions GROUP BY document_id",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
            for (doc_id, secs) in rows.flatten() {
                if secs > 0 {
                    reading_secs.insert(doc_id, secs);
                }
            }
        }
    }

    // 4. 全部未删除本地文献
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, key, title, authors, year, venue, doi, url, added_at, updated_at
         FROM documents
         ORDER BY updated_at DESC, added_at DESC, id",
    ) else {
        return Vec::new();
    };
    let rows = stmt
        .query_map([], |r| {
            let id: String = r.get(0)?;
            let raw_key: String = r.get(1)?;
            let key = if raw_key.trim().is_empty() {
                id.clone()
            } else {
                raw_key
            };
            let title: String = r.get(2)?;
            let authors_raw: String = r.get(3)?;
            let authors: Vec<String> = serde_json::from_str(&authors_raw).unwrap_or_default();
            let year: Option<i64> = r.get(4)?;
            let venue: String = r.get(5)?;
            let doi: String = r.get(6)?;
            let url: String = r.get(7)?;
            let added_at: String = r.get(8)?;
            let updated_at: String = r.get(9)?;
            Ok((id, key, title, authors, year, venue, doi, url, added_at, updated_at))
        })
        .ok()
        .map(|it| it.flatten().collect::<Vec<_>>())
        .unwrap_or_default();

    let mut out = Vec::with_capacity(rows.len());
    for (id, key, title, authors, year, venue, doi, url, added_at, updated_at) in rows {
        let meta = meta_map.get(&key).or_else(|| meta_map.get(&id));
        if meta
            .and_then(|v| v.get("deleted"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            continue;
        }
        let categories: Vec<String> = meta
            .and_then(|v| v.get("categories"))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::trim))
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();

        let has_deep = deep_read_ids.contains(&id) || deep_read_ids.contains(&key);
        let has_ann = ann_counts.get(&id).copied().unwrap_or(0) > 0
            || ann_counts.get(&key).copied().unwrap_or(0) > 0;
        let secs = reading_secs
            .get(&id)
            .copied()
            .unwrap_or(0)
            .max(reading_secs.get(&key).copied().unwrap_or(0));
        let is_deep_read = has_deep || has_ann || secs >= 600;

        out.push(LocalDoc {
            id,
            key,
            title,
            authors,
            year: year.filter(|&y| y > 1800 && y < 2200),
            venue,
            doi,
            url,
            updated_at,
            added_at,
            categories,
            is_deep_read,
        });
    }
    out
}

/// 将外部文献（DOI / 标题 / 年份）匹配到本地书库文献
fn match_local_doc<'a>(
    doi: &str,
    title: &str,
    year: Option<i64>,
    docs: &'a [LocalDoc],
) -> Option<&'a LocalDoc> {
    let norm_doi = normalize_doi(doi);
    if !norm_doi.is_empty() {
        if let Some(found) = docs.iter().find(|d| normalize_doi(&d.doi) == norm_doi) {
            return Some(found);
        }
    }
    if title.trim().is_empty() {
        return None;
    }
    let mut best: Option<(f64, &'a LocalDoc)> = None;
    for d in docs {
        let sim = title_similarity(title, &d.title);
        if sim < 0.78 {
            continue;
        }
        if let (Some(y1), Some(y2)) = (year, d.year) {
            if (y1 - y2).abs() > 2 && sim < 0.94 {
                continue;
            }
        }
        if best.map(|(bs, _)| sim > bs).unwrap_or(true) {
            best = Some((sim, d));
        }
    }
    best.map(|(_, d)| d)
}

// =========================================================================
// OpenAlex API & Persistent Cache
// =========================================================================

fn load_openalex_cache(state: &AppState) -> OpenAlexCache {
    state
        .load_app_state_value(OPENALEX_CACHE_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<OpenAlexCache>(v).ok())
        .unwrap_or_default()
}

fn save_openalex_cache(state: &AppState, cache: &mut OpenAlexCache) {
    if cache.works.len() > OPENALEX_CACHE_MAX_WORKS {
        let mut keys: Vec<(String, String)> = cache
            .works
            .iter()
            .map(|(k, w)| (k.clone(), w.fetched_at.clone()))
            .collect();
        keys.sort_by(|a, b| b.1.cmp(&a.1));
        let keep: HashSet<String> = keys
            .into_iter()
            .take(OPENALEX_CACHE_MAX_WORKS)
            .map(|(k, _)| k)
            .collect();
        cache.works.retain(|k, _| keep.contains(k));
    }
    if let Ok(v) = serde_json::to_value(&*cache) {
        let _ = state.save_app_state_value(OPENALEX_CACHE_KEY, &v);
    }
}

fn parse_openalex_work(item: &Value) -> Option<CachedWork> {
    let raw_id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let id = normalize_openalex_id(raw_id);
    if id.is_empty() {
        return None;
    }
    let title = item
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() {
        return None;
    }
    let authors: Vec<String> = item
        .get("authorships")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| {
                    a.pointer("/author/display_name")
                        .and_then(|s| s.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                })
                .take(8)
                .collect()
        })
        .unwrap_or_default();
    let year = item
        .get("publication_year")
        .and_then(|v| v.as_i64())
        .filter(|&y| y > 1800 && y < 2200);
    let venue = item
        .pointer("/primary_location/source/display_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let doi = normalize_doi(item.get("doi").and_then(|v| v.as_str()).unwrap_or(""));

    let mut arxiv_id = String::new();
    for candidate in [
        item.pointer("/ids/arxiv").and_then(|v| v.as_str()),
        item.get("doi").and_then(|v| v.as_str()),
        item.pointer("/primary_location/landing_page_url")
            .and_then(|v| v.as_str()),
        item.pointer("/best_oa_location/landing_page_url")
            .and_then(|v| v.as_str()),
        item.pointer("/best_oa_location/pdf_url")
            .and_then(|v| v.as_str()),
        item.pointer("/open_access/oa_url").and_then(|v| v.as_str()),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(aid) = extract_arxiv_id(candidate) {
            arxiv_id = aid;
            break;
        }
    }

    let mut pdf_url = item
        .pointer("/best_oa_location/pdf_url")
        .or_else(|| item.pointer("/primary_location/pdf_url"))
        .or_else(|| item.pointer("/open_access/oa_url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if pdf_url.is_empty() && !arxiv_id.is_empty() {
        pdf_url = format!("https://arxiv.org/pdf/{arxiv_id}.pdf");
    }

    let citation_count = item
        .get("cited_by_count")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        .max(0);

    let referenced_works: Vec<String> = item
        .get("referenced_works")
        .and_then(|v| v.as_array())
        .map(|arr| {
            let mut seen = HashSet::new();
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(normalize_openalex_id)
                .filter(|wid| !wid.is_empty() && wid != &id && seen.insert(wid.clone()))
                .collect()
        })
        .unwrap_or_default();

    Some(CachedWork {
        id,
        title,
        authors,
        year,
        venue,
        doi,
        arxiv_id,
        pdf_url,
        citation_count,
        referenced_works,
        fetched_at: now_iso(),
    })
}

fn seed_cache_key(doc: &LocalDoc) -> String {
    let doi = normalize_doi(&doc.doi);
    if !doi.is_empty() {
        return format!("doi:{doi}");
    }
    if let Some(aid) = extract_arxiv_id(&doc.url).or_else(|| extract_arxiv_id(&doc.key)) {
        return format!("arxiv:{}", aid.to_lowercase());
    }
    format!("title:{}", normalize_text(&doc.title))
}

async fn resolve_seed_on_openalex(
    client: &reqwest::Client,
    doc: &LocalDoc,
) -> Result<Option<CachedWork>, String> {
    let doi = normalize_doi(&doc.doi);
    if !doi.is_empty() {
        let url = format!(
            "https://api.openalex.org/works/https://doi.org/{}?select={}",
            percent_encode(&doi),
            OPENALEX_SELECT
        );
        match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(w) = parse_openalex_work(&v) {
                        return Ok(Some(w));
                    }
                }
            }
            Ok(resp) if resp.status() == StatusCode::NOT_FOUND => {}
            Ok(_) => {}
            Err(e) => return Err(http_client::format_reqwest_error(&e)),
        }
    }

    if let Some(aid) = extract_arxiv_id(&doc.url)
        .or_else(|| extract_arxiv_id(&doc.doi))
        .or_else(|| extract_arxiv_id(&doc.key))
    {
        let base_id = aid.split('v').next().unwrap_or(&aid);
        let url = format!(
            "https://api.openalex.org/works/https://doi.org/10.48550/arxiv.{}?select={}",
            percent_encode(base_id),
            OPENALEX_SELECT
        );
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(w) = parse_openalex_work(&v) {
                        return Ok(Some(w));
                    }
                }
            }
        }
    }

    let clean_title = doc.title.trim();
    if clean_title.len() < 6 {
        return Ok(None);
    }
    let url = format!(
        "https://api.openalex.org/works?search={}&per-page=5&select={}",
        percent_encode(clean_title),
        OPENALEX_SELECT
    );
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| http_client::format_reqwest_error(&e))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    let v = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let Some(results) = v.get("results").and_then(|x| x.as_array()) else {
        return Ok(None);
    };
    let mut best: Option<(f64, CachedWork)> = None;
    for item in results {
        let Some(work) = parse_openalex_work(item) else {
            continue;
        };
        let mut sim = title_similarity(clean_title, &work.title);
        if sim < 0.72 {
            continue;
        }
        if let (Some(dy), Some(wy)) = (doc.year, work.year) {
            if (dy - wy).abs() <= 1 {
                sim += 0.04;
            } else if (dy - wy).abs() > 3 && sim < 0.94 {
                continue;
            }
        }
        if best.as_ref().map(|(bs, _)| sim > *bs).unwrap_or(true) {
            best = Some((sim, work));
        }
    }
    Ok(best.map(|(_, w)| w))
}

async fn fetch_openalex_works_batch(
    client: &reqwest::Client,
    work_ids: &[String],
) -> Vec<CachedWork> {
    if work_ids.is_empty() {
        return Vec::new();
    }
    let chunks: Vec<Vec<String>> = work_ids
        .chunks(25)
        .map(|slice| slice.to_vec())
        .collect();

    let fetched: Vec<Vec<CachedWork>> = stream::iter(chunks)
        .map(|chunk| {
            let client = client.clone();
            async move {
                let joined = chunk.join("|");
                let url = format!(
                    "https://api.openalex.org/works?filter=openalex_id:{}&per-page={}&select={}",
                    percent_encode(&joined),
                    chunk.len().min(50),
                    OPENALEX_SELECT
                );
                let Ok(resp) = client.get(&url).send().await else {
                    return Vec::new();
                };
                if !resp.status().is_success() {
                    return Vec::new();
                }
                let Ok(v) = resp.json::<Value>().await else {
                    return Vec::new();
                };
                v.get("results")
                    .and_then(|x| x.as_array())
                    .map(|arr| arr.iter().filter_map(parse_openalex_work).collect())
                    .unwrap_or_default()
            }
        })
        .buffer_unordered(3)
        .collect()
        .await;

    fetched.into_iter().flatten().collect()
}

// =========================================================================
// Offline Local Fallback (Extract Local Cross-Citations from PDF Pages)
// =========================================================================

fn extract_offline_local_citations(
    state: &AppState,
    seeds: &[LocalDoc],
    all_docs: &[LocalDoc],
) -> Vec<(String, String)> {
    let read_conn_owned = state.open_read_conn().ok();
    let write_conn_guard = if read_conn_owned.is_none() {
        state.db_lock().ok()
    } else {
        None
    };
    let Some(conn) = read_conn_owned
        .as_ref()
        .or_else(|| write_conn_guard.as_deref())
    else {
        return Vec::new();
    };

    let targets: Vec<(String, String, String, String)> = all_docs
        .iter()
        .map(|d| {
            let norm_title = normalize_text(&d.title);
            let norm_doi = normalize_doi(&d.doi);
            (d.key.clone(), d.id.clone(), norm_title, norm_doi)
        })
        .collect();

    let mut edges: Vec<(String, String)> = Vec::new();
    for seed in seeds {
        let mut page_texts: Vec<String> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT text FROM document_pages WHERE document_id = ?1 OR document_id = ?2 ORDER BY page ASC",
        ) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![seed.id, seed.key], |r| {
                r.get::<_, String>(0)
            }) {
                page_texts = rows.flatten().collect();
            }
        }
        if page_texts.is_empty() {
            continue;
        }
        // 取后 45% 页面作为参考文献区域（兼容短论文）
        let start = page_texts.len().saturating_mul(55) / 100;
        let tail_raw = page_texts[start..].join("\n");
        let tail_lower = tail_raw.to_lowercase();
        let tail_norm = normalize_text(&tail_raw);

        for (t_key, t_id, t_title, t_doi) in &targets {
            if t_key == &seed.key || t_id == &seed.id {
                continue;
            }
            let matched_doi = !t_doi.is_empty() && tail_lower.contains(t_doi.as_str());
            let matched_title = t_title.len() >= 22 && tail_norm.contains(t_title.as_str());
            if matched_doi || matched_title {
                edges.push((seed.key.clone(), t_key.clone()));
            }
        }
    }
    edges
}

// =========================================================================
// Core Graph Assembly & Chronological Reading Path Engine (Pure & Testable)
// =========================================================================

pub(crate) fn compute_reading_path(
    nodes: &[GraphNode],
    edges: &[GraphEdge],
) -> Vec<ReadingPathStep> {
    if nodes.is_empty() {
        return Vec::new();
    }
    let mut in_deg: HashMap<&str, usize> = HashMap::new();
    let mut out_deg: HashMap<&str, usize> = HashMap::new();
    for e in edges {
        if e.source == e.target {
            continue;
        }
        *out_deg.entry(e.source.as_str()).or_insert(0) += 1;
        *in_deg.entry(e.target.as_str()).or_insert(0) += 1;
    }

    // 挑选最具代表性的阅读主线节点（最多 9 篇，兼顾高共引奠基、桥梁节点与最新前沿）
    let mut ranked: Vec<(&GraphNode, f64)> = nodes
        .iter()
        .map(|n| {
            let ind = *in_deg.get(n.id.as_str()).unwrap_or(&0) as f64;
            let outd = *out_deg.get(n.id.as_str()).unwrap_or(&0) as f64;
            let cite_boost = ((n.citation_count.max(0) as f64) + 1.0).log10() * 14.0;
            let co_boost = (n.co_cited_count as f64) * 38.0;
            let status_boost = match n.status {
                NodeStatus::MissingMustRead => 14.0,
                NodeStatus::DeepRead => 8.0,
                NodeStatus::InLibrary => 6.0,
            };
            let bridge_boost = if ind > 0.0 && outd > 0.0 { 16.0 } else { 0.0 };
            let score = co_boost + ind * 28.0 + outd * 8.0 + cite_boost + status_boost + bridge_boost;
            (n, score)
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.id.cmp(&b.0.id))
    });

    let max_steps = nodes.len().min(9);
    let mut selected: Vec<&GraphNode> = ranked.into_iter().take(max_steps).map(|(n, _)| n).collect();

    // 确保包含最早的高入度奠基文献与最新的前沿文献
    if let Some(newest) = nodes
        .iter()
        .filter(|n| n.year.is_some())
        .max_by_key(|n| (n.year.unwrap_or(0), *out_deg.get(n.id.as_str()).unwrap_or(&0)))
    {
        if !selected.iter().any(|x| x.id == newest.id) {
            if selected.len() >= max_steps && max_steps >= 2 {
                selected.pop();
            }
            selected.push(newest);
        }
    }

    // 按年份升序排列（同年份按入度降序 -> 被引降序）
    selected.sort_by(|a, b| {
        let ya = a.year.unwrap_or(9999);
        let yb = b.year.unwrap_or(9999);
        ya.cmp(&yb)
            .then_with(|| {
                let ia = *in_deg.get(a.id.as_str()).unwrap_or(&0);
                let ib = *in_deg.get(b.id.as_str()).unwrap_or(&0);
                ib.cmp(&ia)
            })
            .then_with(|| b.citation_count.cmp(&a.citation_count))
            .then_with(|| a.id.cmp(&b.id))
    });

    let total = selected.len();
    let years: Vec<i64> = selected.iter().filter_map(|n| n.year).collect();
    let min_year = years.iter().copied().min();
    let max_year = years.iter().copied().max();

    let mut stage_indices: Vec<u8> = Vec::with_capacity(total);
    for (idx, node) in selected.iter().enumerate() {
        let ind = *in_deg.get(node.id.as_str()).unwrap_or(&0);
        let outd = *out_deg.get(node.id.as_str()).unwrap_or(&0);

        let raw_stage: u8 = if total == 1 {
            if ind > 0 && outd == 0 { 0 } else { 2 }
        } else if total == 2 {
            if idx == 0 { 0 } else { 2 }
        } else if idx == 0 {
            0 // foundational
        } else if idx == total - 1 {
            2 // frontier
        } else {
            let ratio_pos = idx as f64 / (total.saturating_sub(1).max(1) as f64);
            let ratio_year = match (min_year, max_year, node.year) {
                (Some(lo), Some(hi), Some(y)) if hi > lo => {
                    (y - lo) as f64 / (hi - lo) as f64
                }
                _ => ratio_pos,
            };
            let blend = 0.45 * ratio_year + 0.55 * ratio_pos;
            if ind > 0 && outd > 0 {
                1 // bridge node => milestone
            } else if blend <= 0.30 && outd == 0 {
                0
            } else if blend >= 0.74 && ind == 0 {
                2
            } else {
                1
            }
        };

        // 保证阅读路径阶段沿时间单调演进：foundational(0) -> milestone(1) -> frontier(2)
        let prev = stage_indices.last().copied().unwrap_or(0);
        let mono = raw_stage.max(prev);
        stage_indices.push(mono);
    }

    if total >= 3 && !stage_indices.contains(&1) {
        let mid = total / 2;
        stage_indices[mid] = 1;
    }

    selected
        .into_iter()
        .zip(stage_indices)
        .map(|(node, st)| {
            let ind = *in_deg.get(node.id.as_str()).unwrap_or(&0);
            let outd = *out_deg.get(node.id.as_str()).unwrap_or(&0);
            let stage = match st {
                0 => "foundational",
                1 => "milestone",
                _ => "frontier",
            }
            .to_string();
            let reason = match st {
                0 => {
                    if node.co_cited_count >= 2 {
                        format!("被 {} 篇书库论文共引", node.co_cited_count)
                    } else if ind > 0 {
                        format!("图中被 {} 篇后续文献引用", ind)
                    } else if node.citation_count > 0 {
                        format!("早期高被引（{} 次）", node.citation_count)
                    } else {
                        "早期奠基文献".to_string()
                    }
                }
                1 => {
                    if ind > 0 && outd > 0 {
                        format!("承上启下 · 引 {} 篇 / 被引 {} 篇", outd, ind)
                    } else if node.co_cited_count >= 2 {
                        format!("关键共引节点（{} 篇）", node.co_cited_count)
                    } else {
                        "演进里程碑".to_string()
                    }
                }
                _ => {
                    if outd > 0 {
                        format!("近期前沿 · 承接 {} 篇前置工作", outd)
                    } else {
                        "最新前沿文献".to_string()
                    }
                }
            };
            ReadingPathStep {
                node_id: node.id.clone(),
                stage,
                reason,
            }
        })
        .collect()
}

/// 归并种子文献、共引计数与解析后的候选元数据，构造完整节点/边/路径。
fn assemble_graph_from_resolved(
    seeds: &[LocalDoc],
    all_docs: &[LocalDoc],
    seed_to_work: &HashMap<String, CachedWork>,
    works_by_id: &HashMap<String, CachedWork>,
    offline_edges: &[(String, String)],
    max_missing: usize,
) -> (usize, Vec<GraphNode>, Vec<GraphEdge>, Vec<ReadingPathStep>) {
    let threshold = co_citation_threshold(seeds.len());
    let mut nodes_by_id: HashMap<String, GraphNode> = HashMap::new();
    let mut oa_to_node_id: HashMap<String, String> = HashMap::new();
    let mut local_key_to_node_id: HashMap<String, String> = HashMap::new();

    // 1. 先注册全部种子论文为节点
    for seed in seeds {
        let work = seed_to_work.get(&seed.key);
        let node_id = seed.key.clone();
        let oa_id = work.map(|w| w.id.clone());
        if let Some(ref wid) = oa_id {
            oa_to_node_id.insert(wid.clone(), node_id.clone());
        }
        local_key_to_node_id.insert(seed.key.clone(), node_id.clone());

        let authors = if !seed.authors.is_empty() {
            seed.authors.clone()
        } else {
            work.map(|w| w.authors.clone()).unwrap_or_default()
        };
        let year = seed.year.or_else(|| work.and_then(|w| w.year));
        let venue = non_empty_opt(&seed.venue)
            .or_else(|| work.and_then(|w| non_empty_opt(&w.venue)));
        let doi = non_empty_opt(&normalize_doi(&seed.doi))
            .or_else(|| work.and_then(|w| non_empty_opt(&w.doi)));
        let arxiv_id = extract_arxiv_id(&seed.url)
            .or_else(|| extract_arxiv_id(&seed.doi))
            .or_else(|| work.and_then(|w| non_empty_opt(&w.arxiv_id)));
        let pdf_url = work
            .and_then(|w| non_empty_opt(&w.pdf_url))
            .or_else(|| non_empty_opt(&seed.url));
        let citation_count = work.map(|w| w.citation_count).unwrap_or(0);

        nodes_by_id.insert(
            node_id.clone(),
            GraphNode {
                id: node_id,
                openalex_id: oa_id,
                doc_key: Some(seed.key.clone()),
                title: if seed.title.trim().is_empty() {
                    work.map(|w| w.title.clone())
                        .unwrap_or_else(|| seed.key.clone())
                } else {
                    seed.title.clone()
                },
                authors,
                year,
                venue,
                doi,
                arxiv_id,
                pdf_url,
                citation_count,
                co_cited_count: 0,
                cited_by_seeds: Vec::new(),
                status: if seed.is_deep_read {
                    NodeStatus::DeepRead
                } else {
                    NodeStatus::InLibrary
                },
            },
        );
    }

    // 2. 统计每个被引 OpenAlex Work 被哪些种子论文引用
    let mut ref_cited_by_seeds: HashMap<String, Vec<String>> = HashMap::new();
    for seed in seeds {
        let Some(work) = seed_to_work.get(&seed.key) else {
            continue;
        };
        for ref_wid in &work.referenced_works {
            let list = ref_cited_by_seeds.entry(ref_wid.clone()).or_default();
            if !list.contains(&seed.key) {
                list.push(seed.key.clone());
            }
        }
    }

    // 3. 将被引作品与本地书库对齐，并筛选高频共引的缺失必读文献
    let mut missing_candidates: Vec<(GraphNode, usize)> = Vec::new();
    for (ref_wid, mut citers) in ref_cited_by_seeds {
        citers.sort();
        // 已是某个种子节点
        if let Some(existing_nid) = oa_to_node_id.get(&ref_wid).cloned() {
            if let Some(node) = nodes_by_id.get_mut(&existing_nid) {
                for c in citers {
                    if c != existing_nid && !node.cited_by_seeds.contains(&c) {
                        node.cited_by_seeds.push(c);
                    }
                }
                node.co_cited_count = node.cited_by_seeds.len();
            }
            continue;
        }

        let Some(work) = works_by_id.get(&ref_wid) else {
            continue;
        };

        // 尝试按 DOI / 标题匹配本地书库中的其他文献
        if let Some(local) = match_local_doc(&work.doi, &work.title, work.year, all_docs) {
            let nid = local_key_to_node_id
                .entry(local.key.clone())
                .or_insert_with(|| local.key.clone())
                .clone();
            oa_to_node_id.insert(ref_wid.clone(), nid.clone());

            let entry = nodes_by_id.entry(nid.clone()).or_insert_with(|| GraphNode {
                id: nid.clone(),
                openalex_id: Some(work.id.clone()),
                doc_key: Some(local.key.clone()),
                title: if local.title.trim().is_empty() {
                    work.title.clone()
                } else {
                    local.title.clone()
                },
                authors: if local.authors.is_empty() {
                    work.authors.clone()
                } else {
                    local.authors.clone()
                },
                year: local.year.or(work.year),
                venue: non_empty_opt(&local.venue).or_else(|| non_empty_opt(&work.venue)),
                doi: non_empty_opt(&normalize_doi(&local.doi))
                    .or_else(|| non_empty_opt(&work.doi)),
                arxiv_id: extract_arxiv_id(&local.url)
                    .or_else(|| extract_arxiv_id(&local.doi))
                    .or_else(|| non_empty_opt(&work.arxiv_id)),
                pdf_url: non_empty_opt(&work.pdf_url).or_else(|| non_empty_opt(&local.url)),
                citation_count: work.citation_count,
                co_cited_count: 0,
                cited_by_seeds: Vec::new(),
                status: if local.is_deep_read {
                    NodeStatus::DeepRead
                } else {
                    NodeStatus::InLibrary
                },
            });
            if entry.openalex_id.is_none() {
                entry.openalex_id = Some(work.id.clone());
            }
            if entry.citation_count == 0 {
                entry.citation_count = work.citation_count;
            }
            for c in citers {
                if c != nid && !entry.cited_by_seeds.contains(&c) {
                    entry.cited_by_seeds.push(c);
                }
            }
            entry.co_cited_count = entry.cited_by_seeds.len();
            continue;
        }

        // 书库缺失：满足共引阈值才进入缺失必读候选
        let co_count = citers.len();
        if co_count < threshold {
            continue;
        }
        let nid = format!("oa:{}", work.id);
        let node = GraphNode {
            id: nid,
            openalex_id: Some(work.id.clone()),
            doc_key: None,
            title: work.title.clone(),
            authors: work.authors.clone(),
            year: work.year,
            venue: non_empty_opt(&work.venue),
            doi: non_empty_opt(&work.doi),
            arxiv_id: non_empty_opt(&work.arxiv_id),
            pdf_url: non_empty_opt(&work.pdf_url),
            citation_count: work.citation_count,
            co_cited_count: co_count,
            cited_by_seeds: citers,
            status: NodeStatus::MissingMustRead,
        };
        missing_candidates.push((node, co_count));
    }

    missing_candidates.sort_by(|(a, ca), (b, cb)| {
        cb.cmp(ca)
            .then_with(|| b.citation_count.cmp(&a.citation_count))
            .then_with(|| a.year.unwrap_or(9999).cmp(&b.year.unwrap_or(9999)))
            .then_with(|| a.id.cmp(&b.id))
    });

    for (node, _) in missing_candidates.into_iter().take(max_missing) {
        if let Some(ref wid) = node.openalex_id {
            oa_to_node_id.insert(wid.clone(), node.id.clone());
        }
        nodes_by_id.insert(node.id.clone(), node);
    }

    // 4. 先补充离线/本地 PDF 参考文献涉及的目标节点，再统一构建有向边
    let local_by_key: HashMap<&str, &LocalDoc> =
        all_docs.iter().map(|d| (d.key.as_str(), d)).collect();
    for (src_key, dst_key) in offline_edges {
        if !nodes_by_id.contains_key(dst_key) {
            if let Some(target_doc) = local_by_key.get(dst_key.as_str()) {
                nodes_by_id.insert(
                    target_doc.key.clone(),
                    GraphNode {
                        id: target_doc.key.clone(),
                        openalex_id: None,
                        doc_key: Some(target_doc.key.clone()),
                        title: target_doc.title.clone(),
                        authors: target_doc.authors.clone(),
                        year: target_doc.year,
                        venue: non_empty_opt(&target_doc.venue),
                        doi: non_empty_opt(&normalize_doi(&target_doc.doi)),
                        arxiv_id: extract_arxiv_id(&target_doc.url),
                        pdf_url: non_empty_opt(&target_doc.url),
                        citation_count: 0,
                        co_cited_count: 0,
                        cited_by_seeds: Vec::new(),
                        status: if target_doc.is_deep_read {
                            NodeStatus::DeepRead
                        } else {
                            NodeStatus::InLibrary
                        },
                    },
                );
            }
        }
        if let Some(dst_node) = nodes_by_id.get_mut(dst_key) {
            if !dst_node.cited_by_seeds.contains(src_key) {
                dst_node.cited_by_seeds.push(src_key.clone());
                dst_node.co_cited_count = dst_node.cited_by_seeds.len();
            }
        }
    }

    // 构造有向引用边（包含种子->参考文献、节点间互引以及离线兜底边）
    let mut edge_set: HashSet<(String, String)> = HashSet::new();
    let mut edges: Vec<GraphEdge> = Vec::new();

    let mut add_edge = |src: String, dst: String| {
        if src == dst {
            return;
        }
        if !nodes_by_id.contains_key(&src) || !nodes_by_id.contains_key(&dst) {
            return;
        }
        if edge_set.insert((src.clone(), dst.clone())) {
            edges.push(GraphEdge {
                source: src,
                target: dst,
                kind: "cites".to_string(),
            });
        }
    };

    // 4a. 来自种子 OpenAlex references 的边
    for seed in seeds {
        if let Some(work) = seed_to_work.get(&seed.key) {
            for ref_wid in &work.referenced_works {
                if let Some(target_nid) = oa_to_node_id.get(ref_wid) {
                    add_edge(seed.key.clone(), target_nid.clone());
                }
            }
        }
    }

    // 4b. 来自缺失节点 / 延伸节点之间互引的边（揭示 奠基 -> 里程碑 -> 前沿 链条）
    let kept_oa_ids: Vec<(String, String)> = nodes_by_id
        .values()
        .filter_map(|n| n.openalex_id.as_ref().map(|wid| (n.id.clone(), wid.clone())))
        .collect();
    for (src_nid, wid) in kept_oa_ids {
        if let Some(work) = works_by_id.get(&wid) {
            for ref_wid in &work.referenced_works {
                if let Some(dst_nid) = oa_to_node_id.get(ref_wid) {
                    add_edge(src_nid.clone(), dst_nid.clone());
                }
            }
        }
    }

    // 4c. 离线/本地 PDF 参考文献兜底边
    for (src_key, dst_key) in offline_edges {
        add_edge(src_key.clone(), dst_key.clone());
    }

    let mut nodes: Vec<GraphNode> = nodes_by_id.into_values().collect();
    nodes.sort_by(|a, b| {
        a.year
            .unwrap_or(9999)
            .cmp(&b.year.unwrap_or(9999))
            .then_with(|| b.co_cited_count.cmp(&a.co_cited_count))
            .then_with(|| b.citation_count.cmp(&a.citation_count))
            .then_with(|| a.id.cmp(&b.id))
    });

    edges.sort_by(|a, b| a.source.cmp(&b.source).then_with(|| a.target.cmp(&b.target)));

    let reading_path = compute_reading_path(&nodes, &edges);
    (threshold, nodes, edges, reading_path)
}

// =========================================================================
// Route 1: POST /v1/citations/graph
// =========================================================================

pub async fn build_citation_graph(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let force_refresh = body
        .get("forceRefresh")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let max_missing = body
        .get("maxMissing")
        .and_then(|v| v.as_u64())
        .map(|n| n.clamp(1, 40) as usize)
        .unwrap_or(DEFAULT_MAX_MISSING);
    let requested_category = body
        .get("category")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let requested_keys: Vec<String> = body
        .get("documentKeys")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    let all_docs = load_local_docs(&state);
    if all_docs.is_empty() {
        return Json(json!({
            "ok": true,
            "scopeLabel": requested_category.unwrap_or_else(|| "书库为空".into()),
            "threshold": 1,
            "offlineFallback": false,
            "stats": {
                "deepReadCount": 0,
                "inLibraryCount": 0,
                "missingCount": 0,
                "edgeCount": 0
            },
            "nodes": [],
            "edges": [],
            "readingPath": []
        }))
        .into_response();
    }

    // 1. 选择种子文献集合
    let (seeds, scope_label): (Vec<LocalDoc>, String) = if !requested_keys.is_empty() {
        let mut seen = HashSet::new();
        let mut picked = Vec::new();
        for rk in &requested_keys {
            if let Some(doc) = all_docs.iter().find(|d| d.key == *rk || d.id == *rk) {
                if seen.insert(doc.key.clone()) {
                    picked.push(doc.clone());
                }
            }
        }
        let label = if picked.len() == 1 {
            picked[0].title.clone()
        } else {
            format!("已选 {} 篇文献", picked.len())
        };
        (picked.into_iter().take(MAX_SEEDS).collect(), label)
    } else if let Some(raw_cat) = requested_category {
        let resolved = resolve_category_name(&state, &raw_cat);
        let mut picked: Vec<LocalDoc> = all_docs
            .iter()
            .filter(|d| {
                d.categories
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case(&resolved) || c.eq_ignore_ascii_case(&raw_cat))
            })
            .cloned()
            .collect();
        // 书架超过上限时优先保留已精读与最近更新
        if picked.len() > MAX_SEEDS {
            picked.sort_by(|a, b| {
                b.is_deep_read
                    .cmp(&a.is_deep_read)
                    .then_with(|| b.updated_at.cmp(&a.updated_at))
                    .then_with(|| b.added_at.cmp(&a.added_at))
            });
            picked.truncate(MAX_SEEDS);
        }
        (picked, resolved)
    } else {
        let picked: Vec<LocalDoc> = all_docs
            .iter()
            .take(DEFAULT_RECENT_SEEDS)
            .cloned()
            .collect();
        let label = format!("近期 {} 篇文献", picked.len());
        (picked, label)
    };

    if seeds.is_empty() {
        return Json(json!({
            "ok": true,
            "scopeLabel": scope_label,
            "threshold": 1,
            "offlineFallback": false,
            "stats": {
                "deepReadCount": 0,
                "inLibraryCount": 0,
                "missingCount": 0,
                "edgeCount": 0
            },
            "nodes": [],
            "edges": [],
            "readingPath": []
        }))
        .into_response();
    }

    // 2. 从持久化缓存加载并解析种子文献的 OpenAlex 元数据与 referenced_works
    let mut cache = load_openalex_cache(&state);
    let mut cache_dirty = false;
    let mut seed_to_work: HashMap<String, CachedWork> = HashMap::new();
    let mut to_resolve: Vec<LocalDoc> = Vec::new();

    for seed in &seeds {
        let ck = seed_cache_key(seed);
        if !force_refresh {
            if let Some(entry) = cache.by_seed.get(&ck) {
                if is_fresh_stamp(&entry.fetched_at, OPENALEX_CACHE_TTL_DAYS) {
                    if let Some(work) = cache.works.get(&entry.work_id) {
                        seed_to_work.insert(seed.key.clone(), work.clone());
                        continue;
                    }
                }
            }
        }
        to_resolve.push(seed.clone());
    }

    let client = http_client::safe_redirect_http_client(12, USER_AGENT);
    let mut network_errors = 0usize;
    let total_lookups = to_resolve.len();
    let mut just_fetched: HashSet<String> = HashSet::new();

    if !to_resolve.is_empty() {
        let resolved_items: Vec<(LocalDoc, Result<Option<CachedWork>, String>)> =
            stream::iter(to_resolve)
                .map(|doc| {
                    let client = client.clone();
                    async move {
                        let res = resolve_seed_on_openalex(&client, &doc).await;
                        (doc, res)
                    }
                })
                .buffer_unordered(4)
                .collect()
                .await;

        for (doc, res) in resolved_items {
            match res {
                Ok(Some(work)) => {
                    let ck = seed_cache_key(&doc);
                    cache.by_seed.insert(
                        ck,
                        SeedCacheEntry {
                            work_id: work.id.clone(),
                            fetched_at: work.fetched_at.clone(),
                        },
                    );
                    just_fetched.insert(work.id.clone());
                    cache.works.insert(work.id.clone(), work.clone());
                    seed_to_work.insert(doc.key.clone(), work);
                    cache_dirty = true;
                }
                Ok(None) => {}
                Err(_) => {
                    network_errors += 1;
                }
            }
        }
    }

    let offline_fallback = total_lookups > 0 && network_errors == total_lookups && seed_to_work.is_empty();

    // 3. 统计高频被引 OpenAlex ID，批量拉取缺失元数据（每批最多 25 个）
    let threshold = co_citation_threshold(seeds.len());
    let mut ref_counts: HashMap<String, usize> = HashMap::new();
    for work in seed_to_work.values() {
        for rid in &work.referenced_works {
            *ref_counts.entry(rid.clone()).or_insert(0) += 1;
        }
    }

    let mut ranked_refs: Vec<(String, usize)> = ref_counts.into_iter().collect();
    ranked_refs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    // 挑选需要拉取详情的候选参考文献：满足共引阈值（单篇时取前 40 篇以覆盖高频基础论文）
    let fetch_budget = if seeds.len() == 1 {
        (max_missing * 2).clamp(25, 50)
    } else {
        (max_missing + 18).clamp(25, 60)
    };
    let mut ids_to_fetch: Vec<String> = Vec::new();
    for (rid, cnt) in ranked_refs.iter().take(fetch_budget * 2) {
        if *cnt < threshold || just_fetched.contains(rid) {
            continue;
        }
        let cached_fresh = !force_refresh
            && cache
                .works
                .get(rid)
                .map(|w| is_fresh_stamp(&w.fetched_at, OPENALEX_CACHE_TTL_DAYS))
                .unwrap_or(false);
        if !cached_fresh {
            ids_to_fetch.push(rid.clone());
            if ids_to_fetch.len() >= fetch_budget {
                break;
            }
        }
    }

    if !ids_to_fetch.is_empty() && !offline_fallback {
        let fetched_works = fetch_openalex_works_batch(&client, &ids_to_fetch).await;
        for w in fetched_works {
            cache.works.insert(w.id.clone(), w);
            cache_dirty = true;
        }
    }

    if cache_dirty {
        save_openalex_cache(&state, &mut cache);
    }

    // 4. 离线或部分种子未命中 OpenAlex 时，补充本地 PDF 参考文献扫描兜底
    let offline_edges = if offline_fallback || seed_to_work.len() < seeds.len() {
        let state_bg = state.clone();
        let seeds_bg = seeds.clone();
        let all_bg = all_docs.clone();
        tokio::task::spawn_blocking(move || {
            extract_offline_local_citations(&state_bg, &seeds_bg, &all_bg)
        })
        .await
        .unwrap_or_default()
    } else {
        Vec::new()
    };

    // 5. 装配图谱节点、有向边与「奠基 → 里程碑 → 前沿」阅读路径
    let (final_threshold, nodes, edges, reading_path) = assemble_graph_from_resolved(
        &seeds,
        &all_docs,
        &seed_to_work,
        &cache.works,
        &offline_edges,
        max_missing,
    );

    let deep_read_count = nodes
        .iter()
        .filter(|n| n.status == NodeStatus::DeepRead)
        .count();
    let in_library_count = nodes
        .iter()
        .filter(|n| n.status == NodeStatus::InLibrary)
        .count();
    let missing_count = nodes
        .iter()
        .filter(|n| n.status == NodeStatus::MissingMustRead)
        .count();

    Json(json!({
        "ok": true,
        "scopeLabel": scope_label,
        "threshold": final_threshold,
        "offlineFallback": offline_fallback,
        "stats": {
            "deepReadCount": deep_read_count,
            "inLibraryCount": in_library_count,
            "missingCount": missing_count,
            "edgeCount": edges.len(),
        },
        "nodes": nodes,
        "edges": edges,
        "readingPath": reading_path,
    }))
    .into_response()
}

// =========================================================================
// Route 2: POST /v1/citations/graph/import
// =========================================================================

fn normalize_pdf_candidate_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(aid) = extract_arxiv_id(trimmed) {
        return Some(format!("https://arxiv.org/pdf/{aid}.pdf"));
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    None
}

async fn read_bytes_capped(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(cl) = resp.content_length() {
        if cl as usize > max_bytes {
            return Err(format!("文件超过 {} MB 上限", max_bytes / (1024 * 1024)));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("读取响应流失败: {e}"))? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("文件超过 {} MB 上限", max_bytes / (1024 * 1024)));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn looks_like_pdf(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return false;
    }
    let head = &bytes[..bytes.len().min(1024)];
    head.windows(5).any(|w| w == b"%PDF-")
}

async fn discover_oa_pdf_urls_by_doi(client: &reqwest::Client, doi: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let norm = normalize_doi(doi);
    if norm.is_empty() {
        return urls;
    }

    // 1. OpenAlex OA locations
    let oa_url = format!(
        "https://api.openalex.org/works/https://doi.org/{}?select=best_oa_location,open_access,locations,ids",
        percent_encode(&norm)
    );
    if let Ok(resp) = client.get(&oa_url).send().await {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                for p in [
                    "/best_oa_location/pdf_url",
                    "/open_access/oa_url",
                    "/ids/arxiv",
                ] {
                    if let Some(s) = v.pointer(p).and_then(|x| x.as_str()) {
                        if let Some(u) = normalize_pdf_candidate_url(s) {
                            urls.push(u);
                        }
                    }
                }
                if let Some(locs) = v.get("locations").and_then(|x| x.as_array()) {
                    for loc in locs {
                        if let Some(s) = loc.get("pdf_url").and_then(|x| x.as_str()) {
                            if let Some(u) = normalize_pdf_candidate_url(s) {
                                urls.push(u);
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Unpaywall fallback
    let upw_url = format!(
        "https://api.unpaywall.org/v2/{}?email=readx@localhost",
        percent_encode(&norm)
    );
    if let Ok(resp) = client.get(&upw_url).send().await {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(s) = v.pointer("/best_oa_location/url_for_pdf").and_then(|x| x.as_str()) {
                    if let Some(u) = normalize_pdf_candidate_url(s) {
                        urls.push(u);
                    }
                }
                if let Some(locs) = v.get("oa_locations").and_then(|x| x.as_array()) {
                    for loc in locs {
                        if let Some(s) = loc.get("url_for_pdf").and_then(|x| x.as_str()) {
                            if let Some(u) = normalize_pdf_candidate_url(s) {
                                urls.push(u);
                            }
                        }
                    }
                }
            }
        }
    }

    urls
}

fn assign_category_to_doc(state: &AppState, doc_key: &str, raw_category: &str) {
    let cat_name = resolve_category_name(state, raw_category);
    if cat_name.is_empty() {
        return;
    }
    let mut map = load_meta_map(state);
    let entry = map.entry(doc_key.to_string()).or_insert_with(|| {
        json!({
            "key": doc_key,
            "favorite": false,
            "tags": [],
            "categories": [],
            "deleted": false,
            "updatedAt": now_iso(),
        })
    });
    if let Some(obj) = entry.as_object_mut() {
        let mut cats: Vec<String> = obj
            .get("categories")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        if !cats.iter().any(|c| c.eq_ignore_ascii_case(&cat_name)) {
            cats.push(cat_name.clone());
        }
        obj.insert("categories".into(), json!(cats));
        obj.insert("key".into(), json!(doc_key));
        obj.insert("updatedAt".into(), json!(now_iso()));
    }
    let all = Value::Object(map.into_iter().collect());
    let _ = state.save_app_state_value("documents.meta", &all);

    // 若书架列表中尚无该分类，同步补齐
    let mut lib_cats = state
        .load_app_state_value("library.categories")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let exists = lib_cats.iter().any(|c| {
        c.get("name")
            .and_then(|v| v.as_str())
            .map(|n| n.eq_ignore_ascii_case(&cat_name))
            .unwrap_or(false)
    });
    if !exists {
        let ord = lib_cats.len() as i64;
        lib_cats.push(json!({
            "id": format!("shelf-readx-{}", &uuid::Uuid::new_v4().simple().to_string()[..24]),
            "name": cat_name,
            "color": "slate",
            "order": ord,
        }));
        let _ = state.save_app_state_value("library.categories", &Value::Array(lib_cats));
    }
    state.publish_sse(
        "library.updated",
        json!({ "source": "citation_graph_import", "key": doc_key, "category": cat_name }),
    );
}

fn sanitize_pdf_filename(title: &str, arxiv_id: &str) -> String {
    let base = if !title.trim().is_empty() {
        title.trim()
    } else if !arxiv_id.trim().is_empty() {
        arxiv_id.trim()
    } else {
        "paper"
    };
    let clean: String = base
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("_");
    let truncated: String = clean.chars().take(72).collect();
    let stem = truncated.trim_matches('_');
    if stem.is_empty() {
        "paper.pdf".to_string()
    } else {
        format!("{stem}.pdf")
    }
}

pub async fn import_missing_citation(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let doi_raw = body
        .get("doi")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let doi = normalize_doi(&doi_raw);
    let arxiv_id = body
        .get("arxivId")
        .and_then(|v| v.as_str())
        .and_then(extract_arxiv_id)
        .or_else(|| extract_arxiv_id(&doi))
        .or_else(|| {
            body.get("pdfUrl")
                .and_then(|v| v.as_str())
                .and_then(extract_arxiv_id)
        })
        .unwrap_or_default();
    let pdf_url_input = body
        .get("pdfUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let category = body
        .get("category")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let authors: Vec<String> = body
        .get("authors")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let year = body.get("year").and_then(|v| v.as_i64());
    let venue = body
        .get("venue")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if title.is_empty() && doi.is_empty() && arxiv_id.is_empty() && pdf_url_input.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请提供文献标题、DOI、arXiv 编号或 PDF 链接")
            .into_response();
    }

    // 1. 先检查本地书库是否已存在（防止重复导入）
    let local_docs = load_local_docs(&state);
    if let Some(existing) = match_local_doc(&doi, &title, year, &local_docs) {
        if let Some(ref cat) = category {
            assign_category_to_doc(&state, &existing.key, cat);
        }
        return Json(json!({
            "ok": true,
            "existing": true,
            "docKey": existing.key,
            "title": existing.title,
        }))
        .into_response();
    }

    // 2. 收集开放获取 PDF 候选链接（优先 arXiv，其次传入 pdfUrl，再通过 OpenAlex / Unpaywall 探测）
    let mut candidate_urls: Vec<String> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut push_url = |u: String| {
        let trimmed = u.trim().to_string();
        if !trimmed.is_empty() && seen_urls.insert(trimmed.clone()) {
            candidate_urls.push(trimmed);
        }
    };

    if !arxiv_id.is_empty() {
        push_url(format!("https://arxiv.org/pdf/{arxiv_id}.pdf"));
    }
    if let Some(norm_u) = normalize_pdf_candidate_url(&pdf_url_input) {
        push_url(norm_u);
    }

    let client = http_client::safe_redirect_http_client(35, USER_AGENT);
    if !doi.is_empty() {
        for u in discover_oa_pdf_urls_by_doi(&client, &doi).await {
            push_url(u);
        }
    }

    // 3. 按顺序安全下载并校验 PDF 魔数（SSRF 校验 + 大小上限）
    let mut downloaded: Option<(String, Vec<u8>)> = None;
    let mut last_reason = String::new();
    for url in candidate_urls {
        if let Err(reason) = http_client::is_safe_public_url(&url) {
            last_reason = reason;
            continue;
        }
        match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => {
                let final_url = resp.url().to_string();
                match read_bytes_capped(resp, MAX_PDF_BYTES).await {
                    Ok(bytes) if looks_like_pdf(&bytes) => {
                        downloaded = Some((final_url, bytes));
                        break;
                    }
                    Ok(_) => {
                        last_reason = "目标链接返回网页而非 PDF（可能需要机构订阅）".to_string();
                    }
                    Err(e) => {
                        last_reason = e;
                    }
                }
            }
            Ok(resp) => {
                last_reason = format!("远程返回 HTTP {}", resp.status().as_u16());
            }
            Err(e) => {
                last_reason = http_client::format_reqwest_error(&e);
            }
        }
    }

    let Some((final_url, pdf_bytes)) = downloaded else {
        let external_url = if !arxiv_id.is_empty() {
            format!("https://arxiv.org/abs/{arxiv_id}")
        } else if !doi.is_empty() {
            format!("https://doi.org/{doi}")
        } else if !pdf_url_input.is_empty() {
            pdf_url_input
        } else {
            format!(
                "https://scholar.google.com/scholar?q={}",
                percent_encode(&title)
            )
        };
        let msg = if last_reason.is_empty() {
            "未找到开放获取 PDF，请通过外部链接手动获取".to_string()
        } else {
            format!("暂无法自动下载开放获取 PDF（{last_reason}）")
        };
        return Json(json!({
            "ok": false,
            "paywalled": true,
            "error": msg,
            "externalUrl": external_url,
            "doi": non_empty_opt(&doi),
            "arxivId": non_empty_opt(&arxiv_id),
        }))
        .into_response();
    };

    // 4. 复用 ReadX 现有入库流水线（documents::import_bytes_into_library）
    let filename = sanitize_pdf_filename(&title, &arxiv_id);
    let hint = json!({
        "title": title,
        "authors": authors,
        "year": year,
        "venue": if venue.is_empty() && !arxiv_id.is_empty() { "arXiv".to_string() } else { venue },
        "doi": doi,
        "source": final_url,
    });
    let state_bg = state.clone();
    let imported = tokio::task::spawn_blocking(move || {
        crate::routes::documents::import_bytes_into_library(
            &state_bg,
            &filename,
            &pdf_bytes,
            Some(&hint),
        )
    })
    .await
    .unwrap_or_else(|e| json!({ "error": format!("导入任务执行失败: {e}") }));

    if let Some(err) = imported.get("error").and_then(|v| v.as_str()) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response();
    }

    let doc_key = imported
        .pointer("/document/key")
        .or_else(|| imported.pointer("/document/id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if !doc_key.is_empty() {
        if let Some(ref cat) = category {
            assign_category_to_doc(&state, &doc_key, cat);
        }
    }

    Json(json!({
        "ok": true,
        "existing": imported.get("existing").and_then(|v| v.as_bool()).unwrap_or(false),
        "docKey": doc_key,
        "document": imported.get("document").cloned().unwrap_or(Value::Null),
        "pdfUrl": final_url,
    }))
    .into_response()
}

// =========================================================================
// Unit Tests
// =========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_local(
        key: &str,
        title: &str,
        year: Option<i64>,
        doi: &str,
        is_deep_read: bool,
    ) -> LocalDoc {
        LocalDoc {
            id: key.to_string(),
            key: key.to_string(),
            title: title.to_string(),
            authors: vec!["Author A".to_string()],
            year,
            venue: "MICCAI".to_string(),
            doi: doi.to_string(),
            url: String::new(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            added_at: "2026-01-01T00:00:00Z".to_string(),
            categories: vec!["CBCT".to_string()],
            is_deep_read,
        }
    }

    fn mk_work(
        id: &str,
        title: &str,
        year: Option<i64>,
        doi: &str,
        citations: i64,
        refs: &[&str],
    ) -> CachedWork {
        CachedWork {
            id: id.to_string(),
            title: title.to_string(),
            authors: vec!["Jane Doe".to_string()],
            year,
            venue: "IEEE TMI".to_string(),
            doi: doi.to_string(),
            arxiv_id: String::new(),
            pdf_url: String::new(),
            citation_count: citations,
            referenced_works: refs.iter().map(|s| s.to_string()).collect(),
            fetched_at: "2026-12-27T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn threshold_follows_seed_count_tiers() {
        assert_eq!(co_citation_threshold(0), 1);
        assert_eq!(co_citation_threshold(1), 1);
        assert_eq!(co_citation_threshold(2), 2);
        assert_eq!(co_citation_threshold(4), 2);
        assert_eq!(co_citation_threshold(5), 3);
        assert_eq!(co_citation_threshold(12), 3);
    }

    #[test]
    fn local_library_matches_by_normalized_doi_and_fuzzy_title() {
        let docs = vec![
            mk_local(
                "fdk1984",
                "Practical cone-beam algorithm",
                Some(1984),
                "10.1364/JOSAA.1.000612",
                true,
            ),
            mk_local(
                "ddpm2020",
                "Denoising Diffusion Probabilistic Models",
                Some(2020),
                "",
                false,
            ),
        ];

        // DOI normalization with https prefix and trailing punctuation
        let by_doi = match_local_doc(
            "https://doi.org/10.1364/josaa.1.000612.",
            "Completely Different Alias",
            Some(1984),
            &docs,
        );
        assert_eq!(by_doi.map(|d| d.key.as_str()), Some("fdk1984"));

        // Fuzzy title match (case + punctuation insensitive)
        let by_title = match_local_doc(
            "",
            "Denoising diffusion probabilistic models!",
            Some(2020),
            &docs,
        );
        assert_eq!(by_title.map(|d| d.key.as_str()), Some("ddpm2020"));

        // Unrelated paper does not falsely match
        let none = match_local_doc("", "Attention Is All You Need", Some(2017), &docs);
        assert!(none.is_none());
    }

    #[test]
    fn co_citation_counting_and_threshold_filtering_work_for_5_seeds_and_3_seeds() {
        // 5 seed papers => threshold = 3
        let seeds: Vec<LocalDoc> = (1..=5)
            .map(|i| {
                mk_local(
                    &format!("seed-{i}"),
                    &format!("Seed Paper {i} on Sparse CBCT Reconstruction"),
                    Some(2021 + (i as i64 % 4)),
                    &format!("10.1000/seed.{i}"),
                    i <= 2,
                )
            })
            .collect();

        // W_MUST cited by 4 seeds (>=3), W_BORDER cited by 2 seeds (<3), W_LOCAL matches local non-seed
        let extra_local = mk_local(
            "local-extra",
            "Total Variation Minimization for CT Reconstruction",
            Some(2008),
            "10.1000/tv.2008",
            false,
        );
        let mut all_docs = seeds.clone();
        all_docs.push(extra_local);

        let mut seed_to_work = HashMap::new();
        for i in 1..=5 {
            let mut refs = vec!["W_LOCAL"];
            if i <= 4 {
                refs.push("W_MUST");
            }
            if i <= 2 {
                refs.push("W_BORDER");
            }
            let w = mk_work(
                &format!("W_SEED_{i}"),
                &format!("Seed Paper {i} on Sparse CBCT Reconstruction"),
                Some(2021 + (i as i64 % 4)),
                &format!("10.1000/seed.{i}"),
                50,
                &refs,
            );
            seed_to_work.insert(format!("seed-{i}"), w);
        }

        let mut works_by_id = HashMap::new();
        works_by_id.insert(
            "W_MUST".to_string(),
            mk_work("W_MUST", "Foundational CBCT Geometry", Some(1984), "10.1000/fdk", 5000, &[]),
        );
        works_by_id.insert(
            "W_BORDER".to_string(),
            mk_work("W_BORDER", "Niche Auxiliary Method", Some(2016), "10.1000/niche", 120, &[]),
        );
        works_by_id.insert(
            "W_LOCAL".to_string(),
            mk_work(
                "W_LOCAL",
                "Total Variation Minimization for CT Reconstruction",
                Some(2008),
                "10.1000/tv.2008",
                1400,
                &["W_MUST"],
            ),
        );

        let (threshold5, nodes5, edges5, _) =
            assemble_graph_from_resolved(&seeds, &all_docs, &seed_to_work, &works_by_id, &[], 10);
        assert_eq!(threshold5, 3);

        // W_MUST is missing_must_read with co_cited_count == 4
        let must_node = nodes5.iter().find(|n| n.openalex_id.as_deref() == Some("W_MUST")).unwrap();
        assert_eq!(must_node.status, NodeStatus::MissingMustRead);
        assert_eq!(must_node.co_cited_count, 4);

        // W_BORDER had only 2 citations (< threshold 3), so excluded
        assert!(nodes5.iter().all(|n| n.openalex_id.as_deref() != Some("W_BORDER")));

        // W_LOCAL matched local non-seed doc -> status InLibrary, with inter-node edge to W_MUST
        let local_node = nodes5.iter().find(|n| n.doc_key.as_deref() == Some("local-extra")).unwrap();
        assert_eq!(local_node.status, NodeStatus::InLibrary);
        assert_eq!(local_node.co_cited_count, 5);
        assert!(edges5.iter().any(|e| e.source == "local-extra" && e.target == "oa:W_MUST"));

        // Now test 3 seeds => threshold = 2, so W_BORDER (cited by 2 seeds) IS included!
        let seeds3 = &seeds[..3];
        let (threshold3, nodes3, _, _) =
            assemble_graph_from_resolved(seeds3, &all_docs, &seed_to_work, &works_by_id, &[], 10);
        assert_eq!(threshold3, 2);
        let border_node = nodes3.iter().find(|n| n.openalex_id.as_deref() == Some("W_BORDER"));
        assert!(border_node.is_some());
        assert_eq!(border_node.unwrap().co_cited_count, 2);
    }

    #[test]
    fn chronological_reading_path_orders_foundational_milestone_frontier() {
        let nodes = vec![
            GraphNode {
                id: "n-2025".into(),
                openalex_id: Some("W2025".into()),
                doc_key: Some("doc-2025".into()),
                title: "2025 Frontier Diffusion CBCT".into(),
                authors: vec!["Lin".into()],
                year: Some(2025),
                venue: Some("CVPR".into()),
                doi: None,
                arxiv_id: None,
                pdf_url: None,
                citation_count: 15,
                co_cited_count: 0,
                cited_by_seeds: vec![],
                status: NodeStatus::InLibrary,
            },
            GraphNode {
                id: "n-1984".into(),
                openalex_id: Some("W1984".into()),
                doc_key: None,
                title: "1984 Foundational FDK Algorithm".into(),
                authors: vec!["Feldkamp".into()],
                year: Some(1984),
                venue: Some("JOSA".into()),
                doi: None,
                arxiv_id: None,
                pdf_url: None,
                citation_count: 8200,
                co_cited_count: 4,
                cited_by_seeds: vec!["n-2018".into(), "n-2021".into(), "n-2024".into(), "n-2025".into()],
                status: NodeStatus::MissingMustRead,
            },
            GraphNode {
                id: "n-2018".into(),
                openalex_id: Some("W2018".into()),
                doc_key: Some("doc-2018".into()),
                title: "2018 Learned Primal-Dual Reconstruction".into(),
                authors: vec!["Adler".into()],
                year: Some(2018),
                venue: Some("IEEE TMI".into()),
                doi: None,
                arxiv_id: None,
                pdf_url: None,
                citation_count: 950,
                co_cited_count: 2,
                cited_by_seeds: vec!["n-2024".into(), "n-2025".into()],
                status: NodeStatus::DeepRead,
            },
            GraphNode {
                id: "n-2021".into(),
                openalex_id: Some("W2021".into()),
                doc_key: Some("doc-2021".into()),
                title: "2021 Score-Based CT Reconstruction".into(),
                authors: vec!["Song".into()],
                year: Some(2021),
                venue: Some("ICLR".into()),
                doi: None,
                arxiv_id: None,
                pdf_url: None,
                citation_count: 680,
                co_cited_count: 1,
                cited_by_seeds: vec!["n-2025".into()],
                status: NodeStatus::DeepRead,
            },
        ];

        let edges = vec![
            GraphEdge { source: "n-2018".into(), target: "n-1984".into(), kind: "cites".into() },
            GraphEdge { source: "n-2021".into(), target: "n-1984".into(), kind: "cites".into() },
            GraphEdge { source: "n-2025".into(), target: "n-2021".into(), kind: "cites".into() },
            GraphEdge { source: "n-2025".into(), target: "n-2018".into(), kind: "cites".into() },
            GraphEdge { source: "n-2025".into(), target: "n-1984".into(), kind: "cites".into() },
        ];

        let path = compute_reading_path(&nodes, &edges);
        assert_eq!(path.len(), 4);
        // Strictly chronological order
        let ordered_ids: Vec<&str> = path.iter().map(|s| s.node_id.as_str()).collect();
        assert_eq!(ordered_ids, vec!["n-1984", "n-2018", "n-2021", "n-2025"]);
        // Stage progression: foundational -> milestone -> frontier
        assert_eq!(path[0].stage, "foundational");
        assert!(path.iter().any(|s| s.stage == "milestone"));
        assert_eq!(path.last().unwrap().stage, "frontier");
    }

    #[test]
    fn extract_arxiv_id_handles_urls_dois_and_prefixed_forms() {
        assert_eq!(
            extract_arxiv_id("https://arxiv.org/abs/2305.12345v2").as_deref(),
            Some("2305.12345v2")
        );
        assert_eq!(
            extract_arxiv_id("10.48550/arXiv.2006.11239").as_deref(),
            Some("2006.11239")
        );
        assert_eq!(
            extract_arxiv_id("arXiv:2401.00001").as_deref(),
            Some("2401.00001")
        );
        assert_eq!(extract_arxiv_id("10.1109/TMI.2020.12345"), None);
    }
}
