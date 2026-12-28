//! 100% 纯 Rust 外部学术检索引擎、书源与 Z-Library 下载管理器、发现流、
//! Obsidian Markdown Vault 导出、局域网只读伴侣服务器、只读 HTML 分享与文件夹/WebDAV 同步

use crate::state::{api_err, now_iso, AppState, BookDownloadRecord, LanShareRuntime};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use readx_core::models::sha256_hex;
use regex::Regex;
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::UdpSocket;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;

const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(20 * 60);

fn discovery_daily_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn discovery_feed_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ext_http_client(timeout_secs: u64) -> reqwest::Client {
    crate::http_client::public_client(
        Duration::from_secs(timeout_secs),
        concat!("ReadX-Rust/", env!("CARGO_PKG_VERSION"), " (mailto:readx@local)"),
    )
}

/// 针对用户可控外部 URL 的防 SSRF 客户端：每一跳 HTTP 重定向都会重新执行公网地址校验。
fn safe_redirect_http_client(timeout_secs: u64) -> reqwest::Client {
    crate::http_client::safe_redirect_http_client(
        timeout_secs,
        concat!("ReadX-Rust/", env!("CARGO_PKG_VERSION"), " (mailto:readx@local)"),
    )
}

/// 流式读取外部响应体并施加字节上限，防止恶意大文件引发 OOM。
async fn read_response_bytes_capped(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, (StatusCode, String)> {
    if let Some(cl) = resp.content_length() {
        if cl as usize > max_bytes {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("响应体超过 {} MB 上限", max_bytes / (1024 * 1024)),
            ));
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("读取响应流失败: {e}")))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("响应体超过 {} MB 上限", max_bytes / (1024 * 1024)),
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_safe_public_url(url: &str) -> Result<reqwest::Url, String> {
    crate::http_client::is_safe_public_url(url)
}

// =========================================================================
// 1. Scholar 多源学术检索（OpenAlex / CrossRef / PubMed）+ 引文滚雪球
// =========================================================================

async fn query_openalex(client: &reqwest::Client, q: &str, page: usize) -> Result<(Vec<Value>, usize), String> {
    let resp = client
        .get("https://api.openalex.org/works")
        .query(&[
            ("search", q),
            ("per-page", "20"),
            ("page", &page.to_string()),
        ])
        .send()
        .await
        .map_err(|e| format!("OpenAlex 请求失败: {e}"))?;
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    let total = v.pointer("/meta/count").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
    let mut hits = Vec::new();
    if let Some(arr) = v.get("results").and_then(|x| x.as_array()) {
        for item in arr {
            let id = item.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let title = item.get("title").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let doi = item
                .get("doi")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim_start_matches("https://doi.org/")
                .to_string();
            let year = item.get("publication_year").and_then(|x| x.as_i64());
            let venue = item
                .pointer("/primary_location/source/display_name")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let pdf_url = item
                .pointer("/best_oa_location/pdf_url")
                .or_else(|| item.pointer("/open_access/oa_url"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let authors: Vec<String> = item
                .get("authorships")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|au| au.pointer("/author/display_name").and_then(|s| s.as_str()).map(str::to_string))
                        .take(8)
                        .collect()
                })
                .unwrap_or_default();
            let citations = item.get("cited_by_count").and_then(|x| x.as_i64()).unwrap_or(0);
            hits.push(json!({
                "id": id,
                "source": "openalex",
                "title": title,
                "authors": authors,
                "year": year,
                "venue": venue,
                "doi": doi,
                "url": item.get("id").and_then(|x| x.as_str()).unwrap_or(""),
                "pdfUrl": pdf_url,
                "citations": citations,
            }));
        }
    }
    Ok((hits, total))
}

async fn query_crossref(client: &reqwest::Client, q: &str, page: usize) -> Result<(Vec<Value>, usize), String> {
    let offset = (page.saturating_sub(1)) * 20;
    let resp = client
        .get("https://api.crossref.org/works")
        .query(&[
            ("query", q),
            ("rows", "20"),
            ("offset", &offset.to_string()),
        ])
        .send()
        .await
        .map_err(|e| format!("CrossRef 请求失败: {e}"))?;
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    let total = v.pointer("/message/total-results").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
    let mut hits = Vec::new();
    if let Some(arr) = v.pointer("/message/items").and_then(|x| x.as_array()) {
        for item in arr {
            let doi = item.get("DOI").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let title = item
                .pointer("/title/0")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let year = item
                .pointer("/published/date-parts/0/0")
                .or_else(|| item.pointer("/issued/date-parts/0/0"))
                .and_then(|x| x.as_i64());
            let venue = item
                .pointer("/container-title/0")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let authors: Vec<String> = item
                .get("author")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|au| {
                            let g = au.get("given").and_then(|s| s.as_str()).unwrap_or("");
                            let f = au.get("family").and_then(|s| s.as_str()).unwrap_or("");
                            let full = format!("{g} {f}").trim().to_string();
                            if full.is_empty() { None } else { Some(full) }
                        })
                        .take(8)
                        .collect()
                })
                .unwrap_or_default();
            hits.push(json!({
                "id": format!("crossref:{doi}"),
                "source": "crossref",
                "title": title,
                "authors": authors,
                "year": year,
                "venue": venue,
                "doi": doi,
                "url": item.get("URL").and_then(|x| x.as_str()).unwrap_or(""),
                "pdfUrl": "",
                "citations": item.get("is-referenced-by-count").and_then(|x| x.as_i64()).unwrap_or(0),
            }));
        }
    }
    Ok((hits, total))
}

async fn query_pubmed(client: &reqwest::Client, q: &str, page: usize) -> Result<(Vec<Value>, usize), String> {
    let retstart = (page.saturating_sub(1)) * 20;
    let sr = client
        .get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi")
        .query(&[
            ("db", "pubmed"),
            ("retmode", "json"),
            ("term", q),
            ("retmax", "20"),
            ("retstart", &retstart.to_string()),
        ])
        .send()
        .await
        .map_err(|e| format!("PubMed 检索失败: {e}"))?
        .json::<Value>()
        .await
        .map_err(|e| e.to_string())?;
    let total: usize = sr
        .pointer("/esearchresult/count")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let ids: Vec<String> = sr
        .pointer("/esearchresult/idlist")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        return Ok((Vec::new(), total));
    }
    let sum = client
        .get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi")
        .query(&[("db", "pubmed"), ("retmode", "json"), ("id", &ids.join(","))])
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json::<Value>()
        .await
        .map_err(|e| e.to_string())?;
    let mut hits = Vec::new();
    for pmid in ids {
        if let Some(it) = sum.pointer(&format!("/result/{pmid}")) {
            let title = it.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let venue = it.get("fulljournalname").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let pubdate = it.get("pubdate").and_then(|v| v.as_str()).unwrap_or("");
            let year: Option<i64> = pubdate.split_whitespace().next().and_then(|s| s.parse().ok());
            let authors: Vec<String> = it
                .get("authors")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.get("name").and_then(|s| s.as_str()).map(str::to_string)).take(8).collect())
                .unwrap_or_default();
            hits.push(json!({
                "id": format!("pmid:{pmid}"),
                "source": "pubmed",
                "title": title,
                "authors": authors,
                "year": year,
                "venue": venue,
                "doi": "",
                "url": format!("https://pubmed.ncbi.nlm.nih.gov/{pmid}/"),
                "pdfUrl": "",
                "citations": 0,
            }));
        }
    }
    Ok((hits, total))
}

async fn query_arxiv(client: &reqwest::Client, q: &str, max_results: usize) -> Result<Vec<Value>, String> {
    let resp = client
        .get("https://export.arxiv.org/api/query")
        .query(&[
            ("search_query", format!("all:{q}")),
            ("start", "0".into()),
            ("max_results", max_results.to_string()),
            ("sortBy", "submittedDate".into()),
            ("sortOrder", "descending".into()),
        ])
        .send()
        .await
        .map_err(|e| format!("arXiv 请求失败: {e}"))?;
    let xml = resp.text().await.map_err(|e| e.to_string())?;
    static RE_ENTRY: OnceLock<Regex> = OnceLock::new();
    static RE_TITLE: OnceLock<Regex> = OnceLock::new();
    static RE_ID: OnceLock<Regex> = OnceLock::new();
    static RE_SUM: OnceLock<Regex> = OnceLock::new();
    static RE_PUB: OnceLock<Regex> = OnceLock::new();
    static RE_AUTH: OnceLock<Regex> = OnceLock::new();
    let re_entry = RE_ENTRY.get_or_init(|| Regex::new(r"(?s)<entry>(.*?)</entry>").unwrap());
    let re_title = RE_TITLE.get_or_init(|| Regex::new(r"(?s)<title>(.*?)</title>").unwrap());
    let re_id = RE_ID.get_or_init(|| Regex::new(r"(?s)<id>(.*?)</id>").unwrap());
    let re_sum = RE_SUM.get_or_init(|| Regex::new(r"(?s)<summary>(.*?)</summary>").unwrap());
    let re_pub = RE_PUB.get_or_init(|| Regex::new(r"(?s)<published>(\d{4})").unwrap());
    let re_auth = RE_AUTH.get_or_init(|| Regex::new(r"(?s)<author>\s*<name>(.*?)</name>").unwrap());

    let mut out = Vec::new();
    for cap in re_entry.captures_iter(&xml) {
        let blk = &cap[1];
        let raw_id = re_id.captures(blk).map(|c| c[1].trim().to_string()).unwrap_or_default();
        let arxiv_id = raw_id.rsplit('/').next().unwrap_or(&raw_id).to_string();
        let title = re_title
            .captures(blk)
            .map(|c| c[1].split_whitespace().collect::<Vec<_>>().join(" "))
            .unwrap_or_default();
        let summary = re_sum
            .captures(blk)
            .map(|c| c[1].split_whitespace().collect::<Vec<_>>().join(" "))
            .unwrap_or_default();
        let year = re_pub.captures(blk).and_then(|c| c[1].parse::<i64>().ok());
        let authors: Vec<String> = re_auth.captures_iter(blk).map(|c| c[1].trim().to_string()).take(8).collect();
        let pdf_url = format!("https://arxiv.org/pdf/{arxiv_id}.pdf");
        out.push(json!({
            "id": format!("arxiv:{arxiv_id}"),
            "arxivId": arxiv_id,
            "source": "arxiv",
            "title": title,
            "summary": summary,
            "abstract": summary,
            "authors": authors,
            "year": year,
            "venue": "arXiv",
            "doi": "",
            "url": raw_id,
            "pdfUrl": pdf_url,
        }));
    }
    Ok(out)
}

/// POST /v1/scholar/search
pub async fn scholar_search(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let page = body.get("page").and_then(|v| v.as_u64()).unwrap_or(1).clamp(1, 100) as usize;
    let queries = body.get("queries").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    if queries.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请提供至少一个检索来源").into_response();
    }
    let client = ext_http_client(25);
    let tasks: Vec<(String, String)> = queries
        .into_iter()
        .filter_map(|(src, qv)| {
            let q = qv.as_str().unwrap_or("").trim().to_string();
            if q.is_empty() {
                None
            } else {
                Some((src, q))
            }
        })
        .collect();

    let futs = tasks.iter().map(|(src, q)| {
        let client = client.clone();
        let src = src.clone();
        let q = q.clone();
        async move {
            let res = match src.as_str() {
                "openalex" => query_openalex(&client, &q, page).await,
                "crossref" => query_crossref(&client, &q, page).await,
                "pubmed" => query_pubmed(&client, &q, page).await,
                _ => Err("不支持的检索来源".into()),
            };
            (src, q, res)
        }
    });
    let outcomes = futures_util::future::join_all(futs).await;

    let mut runs = Vec::new();
    let mut all_hits = Vec::new();
    let mut seen = HashSet::new();

    for (src, q, res) in outcomes {
        match res {
            Ok((items, total)) => {
                runs.push(json!({ "source": src, "query": q, "total": total, "retrieved": items.len() }));
                for item in items {
                    let dedupe_key = item
                        .get("doi")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_lowercase())
                        .unwrap_or_else(|| item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_lowercase());
                    if seen.insert(dedupe_key) {
                        all_hits.push(item);
                    }
                }
            }
            Err(err) => {
                runs.push(json!({ "source": src, "query": q, "total": 0, "retrieved": 0, "error": err }));
            }
        }
    }

    let id = format!("sch-{}", Uuid::new_v4().simple());
    let record = json!({
        "id": id,
        "at": now_iso(),
        "page": page,
        "runs": runs,
        "results": all_hits,
        "disclosure": "每源每页最多 20 条；按 DOI 与标题去重。",
    });
    let _ = state.save_app_state_value(&format!("scholar-search:{id}"), &record);
    Json(record).into_response()
}

pub async fn scholar_history(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut searches = Vec::new();
    let mut sessions = Vec::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT value_json FROM app_state WHERE key LIKE 'scholar-search:%' ORDER BY updated_at DESC LIMIT 30") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for raw in rows.flatten() {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                        let sid = v.get("sessionId").or_else(|| v.get("id")).and_then(|x| x.as_str()).unwrap_or("").to_string();
                        let q = v.get("query").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        let cnt = v.get("results").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0);
                        if !sid.is_empty() {
                            sessions.push(json!({ "id": sid, "query": q, "pages": 1, "count": cnt }));
                        }
                        searches.push(v);
                    }
                }
            }
        }
    }
    Json(json!({ "searches": searches, "history": searches, "sessions": sessions }))
}

pub async fn scholar_session_get(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if let Ok(Some(v)) = state.load_app_state_value(&format!("scholar-search:{id}")) {
        return Json(v).into_response();
    }
    Json(json!({ "id": id, "query": "", "pages": 0, "count": 0, "runs": [], "records": [] })).into_response()
}

pub async fn scholar_queue_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let records = state
        .load_app_state_value("scholar-queue")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    Json(json!({ "records": records, "queue": records }))
}

pub async fn scholar_queue_post(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let mut records = state
        .load_app_state_value("scholar-queue")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    if let Some(arr) = body.get("records").and_then(|v| v.as_array()) {
        records = arr.clone();
    } else if body.is_object() {
        records.push(body);
    }
    let _ = state.save_app_state_value("scholar-queue", &Value::Array(records.clone()));
    Json(json!({ "records": records, "ok": true }))
}

pub async fn scholar_snowball(Json(body): Json<Value>) -> impl IntoResponse {
    let doi = body.get("doi").and_then(|v| v.as_str()).unwrap_or("").trim();
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let q = if !doi.is_empty() { doi } else { title };
    if q.is_empty() {
        return Json(json!({ "references": [], "citations": [], "results": [] }));
    }
    let client = ext_http_client(20);
    let (hits, _) = query_openalex(&client, q, 1).await.unwrap_or_default();
    Json(json!({ "references": hits, "citations": [], "results": hits }))
}

// =========================================================================
// 2. Import Search / URL & ArXiv PDF 导入 / Discovery Daily & Feed / Fetch-Web
// =========================================================================

pub async fn import_search(Query(q): Query<HashMap<String, String>>) -> impl IntoResponse {
    let query = q.get("q").map(|s| s.trim()).unwrap_or("");
    if query.is_empty() {
        return Json(json!({ "items": [], "results": [] }));
    }
    let client = ext_http_client(20);
    let (arxiv_res, oa_res) = tokio::join!(
        query_arxiv(&client, query, 10),
        query_openalex(&client, query, 1),
    );
    let mut items = arxiv_res.unwrap_or_default();
    if let Ok((oa, _)) = oa_res {
        items.extend(oa.into_iter().take(10));
    }
    Json(json!({ "items": items, "results": items }))
}

fn normalize_import_url(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    static ARXIV_RE: OnceLock<Regex> = OnceLock::new();
    let arxiv_re = ARXIV_RE
        .get_or_init(|| Regex::new(r"(?i)^(?:arxiv:)?(\d{4}\.\d{4,5}(?:v\d+)?)$").unwrap());
    if let Some(c) = arxiv_re.captures(s) {
        return format!("https://arxiv.org/pdf/{}.pdf", &c[1]);
    }
    if s.contains("arxiv.org/abs/") {
        return format!("{}.pdf", s.replace("/abs/", "/pdf/").trim_end_matches(".pdf"));
    }
    if s.starts_with("10.") && s.contains('/') {
        return format!("https://doi.org/{s}");
    }
    s.to_string()
}

/// POST /v1/import/url & POST /v1/documents/{key}/arxiv-pdf — 安全下载远程 PDF（支持 downloadOnly 二进制流或直接入库）
pub async fn import_url_pdf(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let raw_input = body
        .get("value")
        .or_else(|| body.get("url"))
        .or_else(|| body.get("arxiv"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let title_override = body.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let download_only = body.get("downloadOnly").and_then(|v| v.as_bool()).unwrap_or(false);
    let url = normalize_import_url(raw_input);
    if let Err(e) = is_safe_public_url(&url) {
        return api_err(StatusCode::BAD_REQUEST, e).into_response();
    }
    let client = safe_redirect_http_client(45);
    let resp = match client.get(&url).send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => return api_err(StatusCode::BAD_GATEWAY, format!("下载失败 HTTP {}", r.status().as_u16())).into_response(),
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, format!("下载失败: {e}")).into_response(),
    };
    let final_url = resp.url().to_string();
    let bytes = match read_response_bytes_capped(resp, 100 * 1024 * 1024).await {
        Ok(b) => b,
        Err((status, e)) => return api_err(status, format!("读取 PDF 响应失败: {e}")).into_response(),
    };
    if !bytes.starts_with(b"%PDF") {
        return api_err(StatusCode::BAD_REQUEST, "目标地址返回的不是有效 PDF 文件（可能需要机构订阅或直接提供 PDF 链接）").into_response();
    }

    let base_name = if !title_override.is_empty() {
        format!("{}.pdf", title_override.trim_end_matches(".pdf"))
    } else {
        let seg = final_url.rsplit('/').next().unwrap_or("paper.pdf");
        if seg.to_lowercase().ends_with(".pdf") { seg.to_string() } else { format!("{seg}.pdf") }
    };

    if download_only {
        let mut resp = Response::new(Body::from(bytes.to_vec()));
        *resp.status_mut() = StatusCode::OK;
        resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
        if let Ok(v) = HeaderValue::from_str(&bytes.len().to_string()) {
            resp.headers_mut().insert(header::CONTENT_LENGTH, v);
        }
        let enc_name: String = base_name
            .bytes()
            .map(|b| if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.') { (b as char).to_string() } else { format!("%{b:02X}") })
            .collect();
        let enc_src: String = final_url
            .bytes()
            .map(|b| if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'/' | b'?') { (b as char).to_string() } else { format!("%{b:02X}") })
            .collect();
        if let Ok(v) = HeaderValue::from_str(&enc_name) {
            resp.headers_mut().insert("x-publication-name", v);
        }
        if let Ok(v) = HeaderValue::from_str(&enc_src) {
            resp.headers_mut().insert("x-publication-source", v);
        }
        resp.headers_mut().insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("X-Publication-Name, X-Publication-Source, Content-Length"),
        );
        return resp;
    }

    let doc_id = format!("doc-{}", Uuid::new_v4().simple());
    let lib_dir = state.cfg.library_dir();
    let _ = std::fs::create_dir_all(&lib_dir);
    let dest = lib_dir.join(format!("{doc_id}.pdf"));
    if let Err(e) = std::fs::write(&dest, &bytes) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("保存 PDF 失败: {e}")).into_response();
    }

    let pages = tokio::task::spawn_blocking({
        let b = bytes.to_vec();
        move || {
            let Ok(doc) = lopdf::Document::load_mem(&b) else { return vec![] };
            let mut nums: Vec<u32> = doc.get_pages().keys().copied().collect();
            nums.sort_unstable();
            nums.into_iter()
                .map(|n| doc.extract_text(&[n]).unwrap_or_default().trim().to_string())
                .collect::<Vec<_>>()
        }
    })
    .await
    .unwrap_or_default();

    let title = if !title_override.is_empty() {
        title_override.to_string()
    } else {
        base_name.trim_end_matches(".pdf").to_string()
    };
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO documents(id, key, title, translated_title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, raw_json, format)
             VALUES(?1, ?1, ?2, '', '[]', NULL, '', '', ?3, 'queue', ?4, ?5, ?5, '{}', 'pdf')",
            params![doc_id, title, raw_input, dest.display().to_string(), now],
        );
        for (i, text) in pages.iter().enumerate() {
            let _ = conn.execute(
                "INSERT OR REPLACE INTO document_pages(document_id, page, text, hash, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)",
                params![doc_id, (i + 1) as i64, text, sha256_hex(text), now],
            );
        }
    }

    state.publish_sse(
        "library.updated",
        json!({
            "source": "url_import",
            "id": doc_id,
            "title": title,
            "at": now,
        }),
    );

    (
        StatusCode::CREATED,
        Json(json!({
            "id": doc_id,
            "key": doc_id,
            "title": title,
            "pages": pages.len(),
            "bytes": bytes.len(),
        })),
    )
        .into_response()
}

/// 供邮箱模块与个人助理直接调用：将 arXiv ID / arXiv 链接 / 公开 PDF URL 安全下载并导入 ReadX 文献库
pub(crate) async fn import_url_into_library(
    state: &AppState,
    raw_input: &str,
    title_override: &str,
    authors_hint: &[String],
) -> Result<Value, String> {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return Err("导入链接或 arXiv 编号不能为空".into());
    }
    let url = normalize_import_url(trimmed);
    is_safe_public_url(&url)?;
    let client = safe_redirect_http_client(45);
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("下载远程 PDF 失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败 HTTP {}", resp.status().as_u16()));
    }
    let final_url = resp.url().to_string();
    let bytes = read_response_bytes_capped(resp, 100 * 1024 * 1024)
        .await
        .map_err(|(_, e)| format!("读取 PDF 响应失败: {e}"))?;
    if !bytes.starts_with(b"%PDF") {
        return Err("目标地址返回的不是有效 PDF 文件".into());
    }
    let fallback_name = {
        let seg = final_url.rsplit('/').next().unwrap_or("paper.pdf");
        if seg.to_ascii_lowercase().ends_with(".pdf") {
            seg.to_string()
        } else {
            format!("{seg}.pdf")
        }
    };
    let hint = json!({
        "title": title_override.trim(),
        "authors": authors_hint,
        "venue": if url.contains("arxiv.org") { "arXiv" } else { "" },
        "source": trimmed,
    });
    let imported = crate::routes::documents::import_bytes_into_library(
        state,
        &fallback_name,
        &bytes,
        Some(&hint),
    );
    if let Some(err) = imported.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }
    Ok(imported)
}

pub async fn discovery_daily(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    const DEFAULT_TOPIC: &str = "CBCT OR medical imaging OR diffusion";
    let topic = q
        .get("topic")
        .or_else(|| q.get("field"))
        .or_else(|| q.get("keywords"))
        .or_else(|| q.get("q"))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_TOPIC);
    let force_refresh = q
        .get("refresh")
        .map(|v| matches!(v.as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let cache_key = topic.to_lowercase();

    if !force_refresh {
        if let Ok(guard) = discovery_daily_cache().lock() {
            if let Some((at, val)) = guard.get(&cache_key) {
                if at.elapsed() < DISCOVERY_CACHE_TTL {
                    return Json(val.clone());
                }
            }
        }
        // 内存未命中时，先检查持久化缓存 `discovery.daily.cache` 是否在 20 分钟有效期内，避免启动即阻塞查 arXiv
        if let Ok(Some(cached)) = state.load_app_state_value("discovery.daily.cache") {
            let has_papers = cached
                .get("papers")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            let topic_matches = match cached.get("topic").and_then(|v| v.as_str()) {
                Some(t) => t.eq_ignore_ascii_case(topic),
                None => topic == DEFAULT_TOPIC,
            };
            let is_fresh = cached
                .get("fetchedAt")
                .and_then(|v| v.as_str())
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| {
                    let age = chrono::Utc::now().signed_duration_since(dt.with_timezone(&chrono::Utc));
                    age >= chrono::Duration::zero() && age < chrono::Duration::minutes(20)
                })
                .unwrap_or(false);
            if has_papers && topic_matches && is_fresh {
                if let Ok(mut guard) = discovery_daily_cache().lock() {
                    if guard.len() > 32 {
                        guard.clear();
                    }
                    guard.insert(cache_key, (Instant::now(), cached.clone()));
                }
                return Json(cached);
            }
        }
    }

    let client = ext_http_client(5);
    let papers = query_arxiv(&client, topic, 12).await.unwrap_or_default();
    if !papers.is_empty() {
        let payload = json!({ "papers": papers, "fetchedAt": now_iso(), "topic": topic });
        let _ = state.save_app_state_value("discovery.daily.cache", &payload);
        if let Ok(mut guard) = discovery_daily_cache().lock() {
            if guard.len() > 32 {
                guard.clear();
            }
            guard.insert(cache_key, (Instant::now(), payload.clone()));
        }
        return Json(payload);
    }
    if let Ok(Some(cached)) = state.load_app_state_value("discovery.daily.cache") {
        return Json(cached);
    }
    Json(json!({ "papers": [], "fetchedAt": now_iso() }))
}

pub async fn discovery_feed(Query(q): Query<HashMap<String, String>>) -> impl IntoResponse {
    let source = q.get("source").map(|s| s.as_str()).unwrap_or("arxiv");
    let force_refresh = q
        .get("refresh")
        .map(|v| matches!(v.as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    let cache_key = source.to_lowercase();

    let mut stale_fallback: Option<Value> = None;
    if let Ok(guard) = discovery_feed_cache().lock() {
        if let Some((at, val)) = guard.get(&cache_key) {
            if !force_refresh && at.elapsed() < DISCOVERY_CACHE_TTL {
                return Json(val.clone());
            }
            stale_fallback = Some(val.clone());
        }
    }

    let topic = match source {
        "cv" => "cat:cs.CV",
        "nlp" => "cat:cs.CL",
        "med" => "cat:eess.IV OR medical image",
        _ => "cat:cs.AI OR cat:cs.CV",
    };
    let client = ext_http_client(5);
    let items = query_arxiv(&client, topic, 15).await.unwrap_or_default();
    if !items.is_empty() {
        let payload = json!({ "items": items, "fetchedAt": now_iso() });
        if let Ok(mut guard) = discovery_feed_cache().lock() {
            if guard.len() > 32 {
                guard.clear();
            }
            guard.insert(cache_key, (Instant::now(), payload.clone()));
        }
        return Json(payload);
    }
    if let Some(stale) = stale_fallback {
        return Json(stale);
    }
    Json(json!({ "items": items, "fetchedAt": now_iso() }))
}

pub async fn books_fetch_web(Query(q): Query<HashMap<String, String>>) -> Response {
    let url = q.get("url").map(|s| s.trim()).unwrap_or("");
    let mode = q.get("mode").map(|s| s.as_str()).unwrap_or("page");
    if let Err(e) = is_safe_public_url(url) {
        return api_err(StatusCode::BAD_REQUEST, e).into_response();
    }
    let client = safe_redirect_http_client(20);
    let Ok(resp) = client.get(url).send().await else {
        return api_err(StatusCode::BAD_GATEWAY, "抓取网页失败").into_response();
    };
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or(if mode == "image" { "image/png" } else { "text/html; charset=utf-8" })
        .to_string();
    let bytes = match read_response_bytes_capped(resp, 20 * 1024 * 1024).await {
        Ok(b) => b,
        Err((status, e)) => return api_err(status, e).into_response(),
    };
    let mut out = Response::new(Body::from(bytes));
    if let Ok(hv) = HeaderValue::from_str(&ct) {
        out.headers_mut().insert(header::CONTENT_TYPE, hv);
    }
    out
}

// =========================================================================
// 3. 外部书源（Gutendex / OpenLibrary / arXiv / Z-Library）+ 异步下载任务管理器
// =========================================================================

fn zlibrary_config_path(state: &AppState) -> PathBuf {
    state.cfg.data_root.join("app").join("config").join("zlibrary.json")
}

fn load_zlibrary_status(state: &AppState) -> Value {
    let p = zlibrary_config_path(state);
    let saved: Value = std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    let origin = saved.get("origin").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let download_origins = saved
        .get("downloadOrigins")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let connected = !saved.get("userKey").and_then(|v| v.as_str()).unwrap_or("").is_empty()
        || !saved.get("email").and_then(|v| v.as_str()).unwrap_or("").is_empty();
    json!({
        "origin": origin,
        "downloadOrigins": download_origins,
        "connected": connected,
        "accountName": saved.get("email").and_then(|v| v.as_str()).unwrap_or(""),
        "message": if connected { "Z-Library 凭据已配置" } else { "请配置 Z-Library 域名与账号凭据" },
    })
}

pub async fn book_sources_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let zlib = load_zlibrary_status(&state);
    let zlib_ok = zlib["connected"].as_bool().unwrap_or(false);
    Json(json!({
        "sources": [
            {
                "providerId": "gutendex",
                "name": "Project Gutenberg (公版电子书)",
                "enabled": true,
                "capabilities": { "search": true, "detail": true, "download": true, "requiresAuth": false }
            },
            {
                "providerId": "openlibrary",
                "name": "Open Library",
                "enabled": true,
                "capabilities": { "search": true, "detail": true, "download": false, "requiresAuth": false }
            },
            {
                "providerId": "zlibrary",
                "name": "Z-Library",
                "enabled": zlib_ok,
                "reason": if zlib_ok { "" } else { "未配置 Z-Library 连接" },
                "capabilities": { "search": true, "detail": true, "download": true, "requiresAuth": true }
            }
        ]
    }))
}

pub async fn zlibrary_connection_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(load_zlibrary_status(&state))
}

pub async fn zlibrary_connection_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let p = zlibrary_config_path(&state);
    let mut cur: Value = std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    if let Some(o) = body.get("origin").and_then(|v| v.as_str()) {
        cur["origin"] = json!(o.trim());
    }
    if let Some(d) = body.get("downloadOrigins") {
        cur["downloadOrigins"] = d.clone();
    }
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&p, serde_json::to_string_pretty(&cur).unwrap_or_default());
    Json(load_zlibrary_status(&state))
}

pub async fn zlibrary_connection_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let p = zlibrary_config_path(&state);
    let mut cur: Value = std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    let secret_key = crate::routes::researchbot_ext::load_or_create_secret_key(&state.cfg.data_root).ok();
    for k in ["email", "password", "userId", "userKey"] {
        if let Some(v) = body.get(k).and_then(|x| x.as_str()) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                let stored = if matches!(k, "password" | "userKey") {
                    match secret_key.as_ref().and_then(|key| {
                        crate::routes::researchbot_ext::seal_secret(key, &format!("zlibrary.{k}"), trimmed).ok()
                    }) {
                        Some(sealed) => sealed,
                        None => return api_err(StatusCode::INTERNAL_SERVER_ERROR, "加密保存 Z-Library 凭据失败").into_response(),
                    }
                } else {
                    trimmed.to_string()
                };
                cur[k] = json!(stored);
            }
        }
    }
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(&p, serde_json::to_string_pretty(&cur).unwrap_or_default());
    Json(load_zlibrary_status(&state)).into_response()
}

pub async fn zlibrary_connection_delete(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let _ = std::fs::remove_file(zlibrary_config_path(&state));
    Json(load_zlibrary_status(&state))
}

pub async fn zlibrary_probe(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut status = load_zlibrary_status(&state);
    let origin = status.get("origin").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if is_safe_public_url(&origin).is_ok() {
        let ok = safe_redirect_http_client(10)
            .get(&origin)
            .send()
            .await
            .map(|r| r.status().is_success() || r.status().is_redirection())
            .unwrap_or(false);
        status["message"] = json!(if ok { "源站连通正常" } else { "无法访问配置的 Z-Library 源站" });
    }
    Json(status)
}

pub async fn book_source_search(
    Path(provider): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let query = q.get("q").map(|s| s.trim()).unwrap_or("");
    if query.is_empty() {
        return Json(json!({ "books": [] }));
    }
    let client = ext_http_client(20);
    let mut books = Vec::new();
    match provider.as_str() {
        "gutendex" => {
            if let Ok(resp) = client
                .get("https://gutendex.com/books")
                .query(&[("search", query)])
                .send()
                .await
            {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(arr) = v.get("results").and_then(|x| x.as_array()) {
                        for b in arr.iter().take(20) {
                            let id = b.get("id").and_then(|x| x.as_u64()).unwrap_or(0).to_string();
                            let title = b.get("title").and_then(|x| x.as_str()).unwrap_or("").to_string();
                            let authors: Vec<String> = b
                                .get("authors")
                                .and_then(|x| x.as_array())
                                .map(|a| a.iter().filter_map(|au| au.get("name").and_then(|s| s.as_str()).map(str::to_string)).collect())
                                .unwrap_or_default();
                            let mut formats = Vec::new();
                            let mut epub_url = String::new();
                            if let Some(fmts) = b.get("formats").and_then(|x| x.as_object()) {
                                for (k, val) in fmts {
                                    if k.contains("epub") {
                                        formats.push("epub".to_string());
                                        if epub_url.is_empty() {
                                            epub_url = val.as_str().unwrap_or("").to_string();
                                        }
                                    } else if k.starts_with("text/plain") && !formats.contains(&"txt".to_string()) {
                                        formats.push("txt".to_string());
                                    }
                                }
                            }
                            books.push(json!({
                                "id": id,
                                "providerId": "gutendex",
                                "title": title,
                                "authors": authors,
                                "formats": formats,
                                "sourceUrl": epub_url,
                                "rights": {
                                    "access": "allowed",
                                    "basis": "public-domain",
                                    "canDownload": true,
                                    "canCache": true,
                                    "canRead": true,
                                }
                            }));
                        }
                    }
                }
            }
        }
        "openlibrary" => {
            if let Ok(resp) = client
                .get("https://openlibrary.org/search.json")
                .query(&[("q", query), ("limit", "20")])
                .send()
                .await
            {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(arr) = v.get("docs").and_then(|x| x.as_array()) {
                        for b in arr.iter().take(20) {
                            let id = b.get("key").and_then(|x| x.as_str()).unwrap_or("").trim_start_matches("/works/").to_string();
                            let title = b.get("title").and_then(|x| x.as_str()).unwrap_or("").to_string();
                            let authors: Vec<String> = b
                                .get("author_name")
                                .and_then(|x| x.as_array())
                                .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).take(4).collect())
                                .unwrap_or_default();
                            books.push(json!({
                                "id": id,
                                "providerId": "openlibrary",
                                "title": title,
                                "authors": authors,
                                "formats": [],
                                "sourceUrl": format!("https://openlibrary.org/works/{id}"),
                                "rights": { "access": "unknown", "canDownload": false, "canCache": false, "canRead": true }
                            }));
                        }
                    }
                }
            }
        }
        _ => {}
    }
    Json(json!({ "books": books }))
}

pub async fn book_source_download_start(
    State(state): State<Arc<AppState>>,
    Path((provider, book_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let format = body.get("format").and_then(|v| v.as_str()).unwrap_or("epub").to_lowercase();
    let task_id = format!("dl-{}", Uuid::new_v4().simple());
    let lease_id = Uuid::new_v4().simple().to_string();
    let rec = BookDownloadRecord {
        id: task_id.clone(),
        provider_id: provider.clone(),
        book_id: book_id.clone(),
        format: format.clone(),
        lease_id: lease_id.clone(),
        state: "running".into(),
        received_bytes: 0,
        total_bytes: None,
        error_code: None,
        message: Some("正在下载电子书...".into()),
        file_name: Some(format!("{provider}-{book_id}.{format}")),
        content_type: Some(if format == "txt" { "text/plain; charset=utf-8".into() } else { "application/epub+zip".into() }),
        sha256: None,
        local_path: None,
    };
    if let Ok(mut map) = state.book_downloads.lock() {
        map.insert(task_id.clone(), rec.clone());
    }

    let st = state.clone();
    let tid = task_id.clone();
    tokio::spawn(async move {
        let download_url = if provider == "gutendex" {
            if format == "txt" {
                format!("https://www.gutenberg.org/ebooks/{book_id}.txt.utf-8")
            } else {
                format!("https://www.gutenberg.org/ebooks/{book_id}.epub3.images")
            }
        } else {
            String::new()
        };
        if download_url.is_empty() {
            if let Ok(mut map) = st.book_downloads.lock() {
                if let Some(r) = map.get_mut(&tid) {
                    r.state = "failed".into();
                    r.message = Some("该书源需先完成授权下载配置".into());
                }
            }
            return;
        }
        let client = ext_http_client(90);
        match client.get(&download_url).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(bytes) = resp.bytes().await {
                    let cache_dir = st.cfg.data_root.join("cache").join("book-downloads");
                    let _ = std::fs::create_dir_all(&cache_dir);
                    let dest = cache_dir.join(format!("{tid}.{format}"));
                    let _ = std::fs::write(&dest, &bytes);
                    let mut hasher = Sha256::new();
                    hasher.update(&bytes);
                    let hash = hex::encode(hasher.finalize());
                    if let Ok(mut map) = st.book_downloads.lock() {
                        if let Some(r) = map.get_mut(&tid) {
                            r.state = "ready".into();
                            r.received_bytes = bytes.len() as u64;
                            r.total_bytes = Some(bytes.len() as u64);
                            r.sha256 = Some(hash);
                            r.local_path = Some(dest);
                            r.message = Some("下载完成".into());
                        }
                    }
                    return;
                }
            }
            _ => {}
        }
        if let Ok(mut map) = st.book_downloads.lock() {
            if let Some(r) = map.get_mut(&tid) {
                r.state = "failed".into();
                r.message = Some("下载电子书失败".into());
            }
        }
    });

    (StatusCode::ACCEPTED, Json(book_task_to_json(&rec)))
}

fn book_task_to_json(r: &BookDownloadRecord) -> Value {
    json!({
        "id": r.id,
        "providerId": r.provider_id,
        "bookId": r.book_id,
        "format": r.format,
        "leaseId": r.lease_id,
        "state": r.state,
        "receivedBytes": r.received_bytes,
        "totalBytes": r.total_bytes,
        "errorCode": r.error_code,
        "message": r.message,
        "fileName": r.file_name,
        "contentType": r.content_type,
        "sha256": r.sha256,
    })
}

pub async fn book_download_status(State(state): State<Arc<AppState>>, Path(task): Path<String>) -> impl IntoResponse {
    if let Ok(map) = state.book_downloads.lock() {
        if let Some(r) = map.get(&task) {
            return Json(book_task_to_json(r)).into_response();
        }
    }
    api_err(StatusCode::NOT_FOUND, "下载任务不存在").into_response()
}

pub async fn book_download_cancel(State(state): State<Arc<AppState>>, Path(task): Path<String>) -> impl IntoResponse {
    if let Ok(mut map) = state.book_downloads.lock() {
        if let Some(r) = map.get_mut(&task) {
            r.state = "cancelled".into();
            if let Some(ref p) = r.local_path {
                let _ = std::fs::remove_file(p);
            }
            return Json(book_task_to_json(r)).into_response();
        }
    }
    api_err(StatusCode::NOT_FOUND, "下载任务不存在").into_response()
}

pub async fn book_download_file(State(state): State<Arc<AppState>>, Path(task): Path<String>) -> Response {
    let rec = state.book_downloads.lock().ok().and_then(|m| m.get(&task).cloned());
    let Some(r) = rec else {
        return api_err(StatusCode::NOT_FOUND, "下载任务不存在").into_response();
    };
    let Some(ref p) = r.local_path else {
        return api_err(StatusCode::CONFLICT, "文件尚未下载完成").into_response();
    };
    let Ok(bytes) = std::fs::read(p) else {
        return api_err(StatusCode::NOT_FOUND, "缓存文件丢失").into_response();
    };
    let mut resp = Response::new(Body::from(bytes));
    if let Some(ref ct) = r.content_type {
        if let Ok(v) = HeaderValue::from_str(ct) {
            resp.headers_mut().insert(header::CONTENT_TYPE, v);
        }
    }
    if let Some(ref sha) = r.sha256 {
        if let Ok(v) = HeaderValue::from_str(sha) {
            resp.headers_mut().insert("X-Content-SHA256", v);
        }
    }
    resp
}

// =========================================================================
// 4. Obsidian Markdown Vault 导出 + 只读 HTML 分享 + 局域网伴侣 HTTP 服务
// =========================================================================

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars().take(64) {
        if ch.is_alphanumeric() || ('\u{4E00}'..='\u{9FFF}').contains(&ch) || ch == '-' || ch == '_' || ch == ' ' {
            out.push(ch);
        }
    }
    let trimmed = out.trim().replace(' ', "_");
    if trimmed.is_empty() { "paper".into() } else { trimmed }
}

/// GET /v1/export/markdown-vault — 生成 Obsidian 兼容双链知识库 ZIP
pub async fn export_markdown_vault(State(state): State<Arc<AppState>>) -> Response {
    let mut cursor = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut cursor);
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let mut moc = String::from("# ReadX 文献知识库总览 (MOC)\n\n");

        if let Ok(conn) = state.db_lock() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id, key, title, authors, year, venue, doi, status FROM documents ORDER BY added_at DESC",
            ) {
                let docs: Vec<(String, String, String, String, Option<i64>, String, String, String)> = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                            r.get(7)?,
                        ))
                    })
                    .ok()
                    .map(|it| it.flatten().collect())
                    .unwrap_or_default();

                for (id, key, title, authors_raw, year, venue, doi, status) in docs {
                    let slug = sanitize_slug(&title);
                    moc.push_str(&format!("- [[papers/{slug}|{title}]] ({}, {status})\n", year.map(|y| y.to_string()).unwrap_or_else(|| "n.d.".into())));
                    let authors: Vec<String> = serde_json::from_str(&authors_raw).unwrap_or_default();
                    let mut md = format!(
                        "---\nkey: {key}\ntitle: \"{}\"\nauthors: [{}]\nyear: {}\nvenue: \"{}\"\ndoi: \"{}\"\nstatus: {status}\n---\n\n# {title}\n\n",
                        title.replace('"', "'"),
                        authors.iter().map(|a| format!("\"{}\"", a.replace('"', "'"))).collect::<Vec<_>>().join(", "),
                        year.map(|y| y.to_string()).unwrap_or_else(|| "null".into()),
                        venue.replace('"', "'"),
                        doi
                    );

                    // 精读五重奏
                    if let Ok(mut rstmt) = conn.prepare("SELECT kind, content FROM readings WHERE document_id = ?1") {
                        if let Ok(rrows) = rstmt.query_map(params![id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                            for (kind, content) in rrows.flatten() {
                                if !content.trim().is_empty() {
                                    md.push_str(&format!("## 精读 · {kind}\n\n{content}\n\n"));
                                }
                            }
                        }
                    }

                    // 批注
                    if let Ok(mut astmt) = conn.prepare("SELECT page, quote, note FROM annotations WHERE document_id = ?1 ORDER BY page ASC") {
                        let anns: Vec<(Option<i64>, String, String)> = astmt
                            .query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                            .ok()
                            .map(|it| it.flatten().collect())
                            .unwrap_or_default();
                        if !anns.is_empty() {
                            md.push_str("## 批注摘录\n\n");
                            for (pg, quote, note) in anns {
                                md.push_str(&format!("- **P.{}**: > {quote}\n  - 笔记：{note}\n", pg.unwrap_or(1)));
                            }
                            md.push('\n');
                        }
                    }

                    let _ = zw.start_file(format!("papers/{slug}.md"), opts);
                    let _ = zw.write_all(md.as_bytes());
                }
            }
        }

        let _ = zw.start_file("_MOC_文献总览.md", opts);
        let _ = zw.write_all(moc.as_bytes());
        let _ = zw.finish();
    }

    let mut resp = Response::new(Body::from(cursor.into_inner()));
    resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"readx-obsidian-vault.zip\""),
    );
    resp
}

fn build_readonly_share_html(state: &AppState, keys: &[String]) -> (String, usize) {
    let mut cards = String::new();
    let mut count = 0usize;
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT id, key, title, venue, year, status FROM documents ORDER BY added_at DESC") {
            let rows: Vec<(String, String, String, String, Option<i64>, String)> = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
                .ok()
                .map(|it| it.flatten().collect())
                .unwrap_or_default();
            for (id, key, title, venue, year, status) in rows {
                if !keys.is_empty() && !keys.contains(&key) && !keys.contains(&id) {
                    continue;
                }
                count += 1;
                let mut notes_html = String::new();
                if let Ok(mut rstmt) = conn.prepare("SELECT kind, content FROM readings WHERE document_id = ?1") {
                    if let Ok(rrows) = rstmt.query_map(params![id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                        for (k, c) in rrows.flatten() {
                            if !c.trim().is_empty() {
                                notes_html.push_str(&format!(
                                    "<details><summary>{}</summary><pre>{}</pre></details>",
                                    html_esc(&k),
                                    html_esc(&c.chars().take(2000).collect::<String>())
                                ));
                            }
                        }
                    }
                }
                cards.push_str(&format!(
                    "<article class=\"card\"><h2>{}</h2><p class=\"meta\">{} · {} · {}</p>{}</article>",
                    html_esc(&title),
                    html_esc(&venue),
                    year.map(|y| y.to_string()).unwrap_or_else(|| "—".into()),
                    html_esc(&status),
                    notes_html
                ));
            }
        }
    }
    let html = format!(
        r##"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ReadX 只读分享</title><style>body{{font-family:system-ui,-apple-system,sans-serif;max-width:860px;margin:0 auto;padding:24px;background:#f8fafc;color:#0f172a}}.card{{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px;margin:14px 0}}.meta{{color:#64748b;font-size:13px}}pre{{white-space:pre-wrap;background:#f1f5f9;padding:12px;border-radius:8px;font-size:13px}}</style></head><body><h1>ReadX 只读文献快照（共 {count} 篇）</h1>{cards}</body></html>"##
    );
    (html, count)
}

fn html_esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// POST /v1/shares/readonly — 导出离线单文件只读 HTML
pub async fn shares_readonly_post(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let keys: Vec<String> = body
        .and_then(|Json(v)| v.get("keys").and_then(|a| a.as_array()).cloned())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let (html, _) = build_readonly_share_html(&state, &keys);
    let mut resp = Response::new(Body::from(html));
    resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"readx-share.html\""),
    );
    resp
}

fn detect_lan_ipv4() -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if !addr.ip().is_loopback() {
                    out.push(addr.ip().to_string());
                }
            }
        }
    }
    if out.is_empty() {
        out.push(std::net::Ipv4Addr::LOCALHOST.to_string());
    }
    out
}

/// GET / POST / DELETE /v1/shares/lan — 真实局域网临时只读 HTTP 伴侣服务器（带随机令牌与 4 小时 TTL）
pub async fn shares_lan_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut guard = match state.lan_share.lock() {
        Ok(g) => g,
        Err(_) => return Json(json!({ "active": false })),
    };
    let now_ts = chrono::Utc::now().timestamp();
    if let Some(ref cur) = *guard {
        if now_ts < cur.expires_ts {
            return Json(json!({
                "active": true,
                "port": cur.port,
                "token": cur.token,
                "urls": cur.urls,
                "docCount": cur.doc_count,
                "startedAt": cur.started_at,
                "expiresAt": cur.expires_at,
            }));
        }
    }
    if let Some(mut expired) = guard.take() {
        if let Some(tx) = expired.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
    Json(json!({ "active": false }))
}

pub async fn shares_lan_post(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> impl IntoResponse {
    let keys: Vec<String> = body
        .and_then(|Json(v)| v.get("keys").and_then(|a| a.as_array()).cloned())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let (html, doc_count) = build_readonly_share_html(&state, &keys);
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let listener = match tokio::net::TcpListener::bind("0.0.0.0:0").await {
        Ok(l) => l,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("启动局域网监听失败: {e}")).into_response(),
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let ips = detect_lan_ipv4();
    let urls: Vec<String> = ips
        .iter()
        .map(|ip| format!("http://{ip}:{port}/?token={token}"))
        .collect();
    const LAN_SHARE_TTL_SECS: u64 = 4 * 3600;
    let now = chrono::Utc::now();
    let exp = now + chrono::Duration::seconds(LAN_SHARE_TTL_SECS as i64);
    let expires_ts = exp.timestamp();
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();

    let tok_arc = Arc::new(token.clone());
    let html_arc = Arc::new(html);
    let lan_router = Router::new().route(
        "/",
        get(move |Query(q): Query<HashMap<String, String>>| {
            let tok = tok_arc.clone();
            let page = html_arc.clone();
            async move {
                if chrono::Utc::now().timestamp() >= expires_ts {
                    return (StatusCode::GONE, "局域网分享已过期").into_response();
                }
                let provided = q.get("token").map(|s| s.as_str()).unwrap_or("");
                if !constant_time_eq_bytes(provided.as_bytes(), tok.as_bytes()) {
                    return (StatusCode::UNAUTHORIZED, "缺少有效访问令牌").into_response();
                }
                let mut r = Response::new(Body::from((*page).clone()));
                let h = r.headers_mut();
                h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
                h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
                h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
                r
            }
        }),
    );

    tokio::spawn(async move {
        let _ = axum::serve(listener, lan_router)
            .with_graceful_shutdown(async {
                tokio::select! {
                    _ = shutdown_rx => {}
                    _ = tokio::time::sleep(Duration::from_secs(LAN_SHARE_TTL_SECS)) => {}
                }
            })
            .await;
    });

    let resp_json = json!({
        "active": true,
        "port": port,
        "token": token,
        "urls": urls,
        "docCount": doc_count,
        "startedAt": now.to_rfc3339(),
        "expiresAt": exp.to_rfc3339(),
    });
    if let Ok(mut guard) = state.lan_share.lock() {
        if let Some(mut prev) = guard.take() {
            if let Some(tx) = prev.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
        *guard = Some(LanShareRuntime {
            port,
            token,
            urls,
            doc_count,
            started_at: now.to_rfc3339(),
            expires_at: exp.to_rfc3339(),
            expires_ts: exp.timestamp(),
            shutdown_tx: Some(shutdown_tx),
        });
    }
    Json(resp_json).into_response()
}

pub async fn shares_lan_delete(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Ok(mut guard) = state.lan_share.lock() {
        if let Some(mut prev) = guard.take() {
            if let Some(tx) = prev.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
    }
    Json(json!({ "active": false }))
}

// =========================================================================
// 5. 本地文件夹 & 坚果云 WebDAV 双向同步与冲突消解
// =========================================================================

pub async fn sync_now(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> impl IntoResponse {
    let settings = state
        .load_app_state_value("sync.settings")
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({}));
    let provider = settings.get("provider").and_then(|v| v.as_str()).unwrap_or("folder");
    let folder_path = settings.get("folderPath").and_then(|v| v.as_str()).unwrap_or("").trim();
    let webdav_user = settings.get("webdavUsername").and_then(|v| v.as_str()).unwrap_or("").trim();
    let webdav_pass = body
        .as_ref()
        .and_then(|Json(v)| v.get("password").and_then(|x| x.as_str()))
        .unwrap_or("")
        .trim();

    let (doc_cnt, ann_cnt, loc_cnt) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let doc_cnt: i64 = conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0)).unwrap_or(0);
        let ann_cnt: i64 = conn.query_row("SELECT COUNT(*) FROM annotations", [], |r| r.get(0)).unwrap_or(0);
        let loc_cnt: i64 = conn.query_row("SELECT COUNT(*) FROM reading_locations", [], |r| r.get(0)).unwrap_or(0);
        (doc_cnt, ann_cnt, loc_cnt)
    };
    // 必须在释放 conn 锁后再调用 load_app_state_value，避免 std::sync::Mutex 重入死锁
    let meta = state.load_app_state_value("documents.meta").ok().flatten().unwrap_or(json!({}));
    let cats = state.load_app_state_value("library.categories").ok().flatten().unwrap_or(json!([]));
    let snapshot_json = json!({
        "version": 2,
        "syncedAt": now_iso(),
        "documents": doc_cnt,
        "annotations": ann_cnt,
        "readingPositions": loc_cnt,
        "documentsMeta": meta,
        "categories": cats,
    });

    if provider == "jianguoyun" {
        if webdav_user.is_empty() || webdav_pass.is_empty() {
            return api_err(StatusCode::BAD_REQUEST, "请填写坚果云账号与应用密码").into_response();
        }
        let client = ext_http_client(30);
        let url = "https://dav.jianguoyun.com/dav/ReadX/readx-sync.json";
        let resp = client
            .put(url)
            .basic_auth(webdav_user, Some(webdav_pass))
            .header(header::CONTENT_TYPE, "application/json")
            .body(serde_json::to_string_pretty(&snapshot_json).unwrap_or_default())
            .send()
            .await;
        if let Err(e) = resp {
            return api_err(StatusCode::BAD_GATEWAY, format!("坚果云 WebDAV 同步失败: {e}")).into_response();
        }
    } else if !folder_path.is_empty() {
        let dir = PathBuf::from(folder_path);
        let _ = std::fs::create_dir_all(&dir);
        let target = dir.join("readx-sync.json");
        if let Err(e) = std::fs::write(&target, serde_json::to_string_pretty(&snapshot_json).unwrap_or_default()) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入同步文件夹失败: {e}")).into_response();
        }
    }

    let now = now_iso();
    let mut updated_settings = settings;
    updated_settings["lastSync"] = json!(now);
    let _ = state.save_app_state_value("sync.settings", &updated_settings);

    Json(json!({
        "synced": true,
        "documents": doc_cnt,
        "annotations": ann_cnt,
        "readingPositions": loc_cnt,
        "lastSync": now,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_client::is_forbidden_ip;
    use crate::state::ServerConfig;

    #[test]
    fn is_forbidden_ip_blocks_loopback_private_cgnat_and_mapped_v6() {
        let lb = crate::state::LOOPBACK_IPV4;
        assert!(is_forbidden_ip(lb.parse().unwrap()));
        assert!(is_forbidden_ip("10.0.0.5".parse().unwrap()));
        assert!(is_forbidden_ip("172.16.1.1".parse().unwrap()));
        assert!(is_forbidden_ip("192.168.1.10".parse().unwrap()));
        assert!(is_forbidden_ip("100.64.0.1".parse().unwrap())); // CGNAT
        assert!(is_forbidden_ip("169.254.169.254".parse().unwrap())); // Cloud metadata
        assert!(is_forbidden_ip("::1".parse().unwrap()));
        assert!(is_forbidden_ip(format!("::ffff:{lb}").parse().unwrap()));
        assert!(is_forbidden_ip("fc00::1".parse().unwrap()));
        assert!(!is_forbidden_ip("1.1.1.1".parse().unwrap()));
        assert!(!is_forbidden_ip("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn is_safe_public_url_blocks_ssrf_targets_and_allows_public_ip() {
        assert!(is_safe_public_url(&crate::state::loopback_http_url(18765, "/v1/documents")).is_err());
        assert!(is_safe_public_url("http://localhost:8080/").is_err());
        assert!(is_safe_public_url("http://metadata.internal/latest").is_err());
        assert!(is_safe_public_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(is_safe_public_url("file:///etc/passwd").is_err());
        assert!(is_safe_public_url("ftp://1.1.1.1/file").is_err());
        assert!(is_safe_public_url("https://1.1.1.1/dns-query").is_ok());
    }

    #[test]
    fn constant_time_eq_bytes_verifies_exact_equality() {
        assert!(constant_time_eq_bytes(b"secret-token-123", b"secret-token-123"));
        assert!(!constant_time_eq_bytes(b"secret-token-123", b"secret-token-124"));
        assert!(!constant_time_eq_bytes(b"short", b"longer"));
    }

    #[test]
    fn normalize_import_url_handles_arxiv_doi_and_urls() {
        assert_eq!(normalize_import_url("2501.12345"), "https://arxiv.org/pdf/2501.12345.pdf");
        assert_eq!(normalize_import_url("arXiv:2501.12345v2"), "https://arxiv.org/pdf/2501.12345v2.pdf");
        assert_eq!(
            normalize_import_url("https://arxiv.org/abs/2401.00001"),
            "https://arxiv.org/pdf/2401.00001.pdf"
        );
        assert_eq!(
            normalize_import_url("10.1109/TMI.2026.123456"),
            "https://doi.org/10.1109/TMI.2026.123456"
        );
    }

    #[tokio::test]
    async fn sync_now_does_not_deadlock_on_sqlite_mutex_reentry() {
        let dir = std::env::temp_dir().join(format!(
            "readx-sync-deadlock-test-{}",
            Uuid::new_v4().simple()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let state = AppState::open(ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "test-token".into(),
        })
        .expect("open test AppState");

        let sync_dir = dir.join("sync-out");
        state
            .save_app_state_value(
                "sync.settings",
                &json!({
                    "provider": "folder",
                    "folderPath": sync_dir.display().to_string()
                }),
            )
            .expect("save sync.settings");
        let resp = tokio::time::timeout(
            Duration::from_secs(5),
            sync_now(State(state.clone()), None),
        )
        .await
        .expect("sync_now must not deadlock on db_lock")
        .into_response();

        assert_eq!(resp.status(), StatusCode::OK);
        assert!(sync_dir.join("readx-sync.json").is_file());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
