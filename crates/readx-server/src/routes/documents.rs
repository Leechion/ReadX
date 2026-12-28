use crate::routes::meta::load_meta_map;
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Multipart, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use readx_core::models::{sha256_hex, DocumentFormat};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::io::{Read, Seek, SeekFrom};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_stream::wrappers::ReceiverStream;
use uuid::Uuid;

struct RawDocRow {
    id: String,
    key: String,
    title: String,
    authors_raw: String,
    year: Option<i64>,
    venue: String,
    doi: String,
    url: String,
    status: String,
    pdf_path: String,
    added_at: String,
    updated_at: String,
    format: String,
    translated_title: String,
}

impl RawDocRow {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            key: row.get(1)?,
            title: row.get(2)?,
            authors_raw: row.get(3)?,
            year: row.get(4)?,
            venue: row.get(5)?,
            doi: row.get(6)?,
            url: row.get(7)?,
            status: row.get(8)?,
            pdf_path: row.get(9)?,
            added_at: row.get(10)?,
            updated_at: row.get(11)?,
            format: row.get::<_, Option<String>>(12)?.unwrap_or_else(|| "pdf".into()),
            translated_title: row.get::<_, Option<String>>(13)?.unwrap_or_default(),
        })
    }

    fn into_json(self, has_pdf: bool) -> Value {
        let authors: Vec<String> = serde_json::from_str(&self.authors_raw).unwrap_or_default();
        let format = if self.format.is_empty() {
            "pdf".to_string()
        } else {
            self.format
        };
        json!({
            "format": format,
            "hasPdf": has_pdf,
            "id": self.id,
            "key": self.key,
            "title": self.title,
            "translatedTitle": self.translated_title,
            "authors": authors,
            "year": self.year,
            "venue": self.venue,
            "doi": self.doi,
            "url": self.url,
            "status": self.status,
            "pdfPath": self.pdf_path,
            "addedAt": self.added_at,
            "updatedAt": self.updated_at,
        })
    }
}

pub async fn list_documents(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let status_filter = q.get("status").map(|s| s.trim().to_string()).unwrap_or_default();
    let search = q.get("q").map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let lib_dir = state.cfg.library_dir();

    // 先在数据库锁内一次性读取轻量行数据，立即释放 db_lock，避免在持锁期间做磁盘 stat
    let raw_rows: Vec<RawDocRow> = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        if !status_filter.is_empty() {
            let mut stmt = match conn.prepare(
                "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title
                 FROM documents
                 WHERE status = ?1
                 ORDER BY added_at DESC, id",
            ) {
                Ok(s) => s,
                Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
            };
            stmt.query_map(params![status_filter], RawDocRow::from_row)
                .ok()
                .map(|rows| rows.flatten().collect())
                .unwrap_or_default()
        } else {
            let mut stmt = match conn.prepare(
                "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title
                 FROM documents
                 ORDER BY CASE status WHEN 'reading' THEN 0 WHEN 'done' THEN 2 ELSE 1 END, added_at DESC, id",
            ) {
                Ok(s) => s,
                Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
            };
            stmt.query_map([], RawDocRow::from_row)
                .ok()
                .map(|rows| rows.flatten().collect())
                .unwrap_or_default()
        }
    };

    let pdf_names_lower: Vec<String> = state
        .library_pdf_names()
        .into_iter()
        .map(|n| n.to_lowercase())
        .collect();

    let mut docs = Vec::with_capacity(raw_rows.len());
    for row in raw_rows {
        let needle = row.key.to_lowercase();
        let has_pdf = if !row.pdf_path.is_empty() && std::path::Path::new(&row.pdf_path).is_file() {
            true
        } else if row.format.is_empty() || row.format == "pdf" {
            pdf_names_lower.iter().any(|n| n.contains(&needle))
        } else {
            lib_dir.join(format!("{}.{}", row.key, row.format)).is_file()
        };
        let doc = row.into_json(has_pdf);
        if !search.is_empty() {
            let hay = format!(
                "{} {} {} {} {}",
                doc["title"].as_str().unwrap_or(""),
                doc["translatedTitle"].as_str().unwrap_or(""),
                doc["venue"].as_str().unwrap_or(""),
                doc["key"].as_str().unwrap_or(""),
                doc["authors"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" "))
                    .unwrap_or_default()
            )
            .to_lowercase();
            if !hay.contains(&search) {
                continue;
            }
        }
        docs.push(doc);
    }
    let total = docs.len();
    Json(json!({ "documents": docs, "total": total })).into_response()
}

pub async fn get_document(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let lib_dir = state.cfg.library_dir();
    let (raw_doc, raw_json_str, pages, mut sections, reading, from_ocr) = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };

        let (raw_doc, raw_json_str) = match conn
            .query_row(
                "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title, COALESCE(raw_json, '{}')
                 FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| Ok((RawDocRow::from_row(r)?, r.get::<_, String>(14).unwrap_or_default())),
            )
            .optional()
        {
            Ok(Some(pair)) => pair,
            Ok(None) => return api_err(StatusCode::NOT_FOUND, "没有这篇文档").into_response(),
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        let doc_id = if raw_doc.id.is_empty() {
            key.clone()
        } else {
            raw_doc.id.clone()
        };

        let mut pages = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT page, length(text), hash, updated_at FROM document_pages WHERE document_id = ?1 ORDER BY page",
        ) {
            if let Ok(rows) = stmt.query_map(params![doc_id], |r| {
                Ok(json!({
                    "page": r.get::<_, i64>(0)?,
                    "chars": r.get::<_, i64>(1)?,
                    "hash": r.get::<_, String>(2)?,
                    "updatedAt": r.get::<_, String>(3)?,
                }))
            }) {
                for p in rows.flatten() {
                    pages.push(p);
                }
            }
        }

        let mut sections = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT ordinal, href, title FROM document_sections WHERE document_id = ?1 ORDER BY ordinal",
        ) {
            if let Ok(rows) = stmt.query_map(params![doc_id], |r| {
                Ok(json!({
                    "index": r.get::<_, i64>(0)?,
                    "href": r.get::<_, String>(1)?,
                    "title": r.get::<_, String>(2)?,
                }))
            }) {
                for s in rows.flatten() {
                    sections.push(s);
                }
            }
        }

        let reading: Value = conn
            .query_row(
                "SELECT value_json FROM readings WHERE document_id = ?1",
                params![doc_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or(Value::Null);

        let from_ocr = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM app_state WHERE key = ?1",
                params![format!("ocr-layout:{doc_id}")],
                |r| r.get::<_, bool>(0),
            )
            .unwrap_or(false);

        (raw_doc, raw_json_str, pages, sections, reading, from_ocr)
    };

    // 单文档详情仅检查当前文档对应的单文件路径（避免扫描整个 library/ 目录）
    let fmt_owned = if raw_doc.format.is_empty() {
        String::from("pdf")
    } else {
        raw_doc.format.clone()
    };
    let fmt = fmt_owned.as_str();

    // 若历史导入的 .md / .txt 文档尚未写入 document_sections，自动从磁盘补齐章节与标题大纲
    if sections.is_empty() && (fmt == "md" || fmt == "txt") {
        let doc_id_lookup = if raw_doc.id.is_empty() {
            key.clone()
        } else {
            raw_doc.id.clone()
        };
        if let Some(fp) = state.find_publication_file(&doc_id_lookup, fmt) {
            if let Ok(raw_bytes) = std::fs::read(&fp) {
                let text_content = String::from_utf8_lossy(&raw_bytes).into_owned();
                sections = rebuild_text_document_sections(&state, &doc_id_lookup, &raw_doc.title, fmt, &text_content);
            }
        }
    }

    let has_pdf = if !raw_doc.pdf_path.is_empty()
        && (std::path::Path::new(&raw_doc.pdf_path).is_file()
            || state.cfg.data_root.join(&raw_doc.pdf_path).is_file())
    {
        true
    } else if lib_dir.join(format!("{}.{fmt}", raw_doc.key)).is_file() {
        true
    } else if fmt.eq_ignore_ascii_case("pdf") {
        let needle = raw_doc.key.to_lowercase();
        state
            .library_pdf_names()
            .iter()
            .any(|n| n.to_lowercase().contains(&needle))
    } else {
        false
    };

    let mut doc = raw_doc.into_json(has_pdf);
    if let Ok(raw_val) = serde_json::from_str::<Value>(&raw_json_str) {
        if let Some(sp) = raw_val
            .get("sourcePath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            doc["sourcePath"] = json!(sp);
        }
    }
    let has_text = !pages.is_empty() || !sections.is_empty();

    Json(json!({
        "document": doc,
        "pages": pages,
        "sections": sections,
        "reading": reading,
        "hasPdf": has_pdf,
        "hasText": has_text,
        "fromOcr": from_ocr,
    }))
    .into_response()
}

fn parse_authors_value(v: &Value) -> Option<Vec<String>> {
    if let Some(arr) = v.as_array() {
        let out: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str().map(str::trim))
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        return Some(out);
    }
    if let Some(s) = v.as_str() {
        let out: Vec<String> = s
            .split(|c: char| matches!(c, ',' | '，' | ';' | '；' | '、' | '\n'))
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(String::from)
            .collect();
        return Some(out);
    }
    None
}

fn parse_year_value(v: &Value) -> Option<Option<i64>> {
    if v.is_null() {
        return Some(None);
    }
    if let Some(n) = v.as_i64() {
        return Some(if n > 0 { Some(n) } else { None });
    }
    if let Some(s) = v.as_str() {
        let t = s.trim();
        if t.is_empty() {
            return Some(None);
        }
        if let Ok(n) = t.parse::<i64>() {
            return Some(if n > 0 { Some(n) } else { None });
        }
    }
    None
}

/// 更新文献书目元数据（title / translatedTitle / authors / year / venue / doi / url / status）并同步广播界面刷新。
pub(crate) fn update_document_fields_in_db(
    state: &AppState,
    key: &str,
    body: &Value,
) -> Result<Value, (StatusCode, String)> {
    let conn = state
        .db_lock()
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let existing = conn
        .query_row(
            "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title, raw_json
             FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key],
            |r| {
                let row = RawDocRow::from_row(r)?;
                let raw_json: String = r.get::<_, Option<String>>(14)?.unwrap_or_else(|| "{}".into());
                Ok((row, raw_json))
            },
        )
        .optional()
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let Some((mut doc, raw_json_str)) = existing else {
        return Err((StatusCode::NOT_FOUND, "没有这篇文档".into()));
    };

    if let Some(title) = body.get("title").and_then(|v| v.as_str()) {
        let t = title.trim();
        if !t.is_empty() {
            doc.title = t.to_string();
        }
    }
    if let Some(tt) = body
        .get("translatedTitle")
        .or_else(|| body.get("translated_title"))
        .and_then(|v| v.as_str())
    {
        doc.translated_title = tt.trim().to_string();
    }
    if let Some(av) = body.get("authors") {
        if let Some(list) = parse_authors_value(av) {
            doc.authors_raw = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
        }
    }
    if let Some(yv) = body.get("year") {
        if let Some(parsed) = parse_year_value(yv) {
            doc.year = parsed;
        }
    }
    if let Some(venue) = body.get("venue").and_then(|v| v.as_str()) {
        doc.venue = venue.trim().to_string();
    }
    if let Some(doi) = body.get("doi").and_then(|v| v.as_str()) {
        doc.doi = doi.trim().to_string();
    }
    if let Some(url) = body.get("url").and_then(|v| v.as_str()) {
        doc.url = url.trim().to_string();
    }
    if let Some(st) = body.get("status").and_then(|v| v.as_str()) {
        let s = st.trim();
        if matches!(s, "queue" | "reading" | "done" | "archive" | "trash") {
            doc.status = s.to_string();
        }
    }

    let now = now_iso();
    doc.updated_at = now.clone();

    let mut raw_val: Value = serde_json::from_str(&raw_json_str).unwrap_or_else(|_| json!({}));
    if let Some(obj) = raw_val.as_object_mut() {
        obj.insert("title".into(), json!(doc.title));
        obj.insert("translatedTitle".into(), json!(doc.translated_title));
        let authors_val: Value = serde_json::from_str(&doc.authors_raw).unwrap_or_else(|_| json!([]));
        obj.insert("authors".into(), authors_val);
        obj.insert("year".into(), json!(doc.year));
        obj.insert("venue".into(), json!(doc.venue));
        obj.insert("doi".into(), json!(doc.doi));
        obj.insert("url".into(), json!(doc.url));
        obj.insert("status".into(), json!(doc.status));
        obj.insert("updatedAt".into(), json!(now));
    }
    let next_raw_json = serde_json::to_string(&raw_val).unwrap_or_else(|_| "{}".into());

    conn.execute(
        "UPDATE documents
         SET title = ?1, translated_title = ?2, authors = ?3, year = ?4, venue = ?5, doi = ?6, url = ?7, status = ?8, raw_json = ?9, updated_at = ?10
         WHERE id = ?11",
        params![
            doc.title,
            doc.translated_title,
            doc.authors_raw,
            doc.year,
            doc.venue,
            doc.doi,
            doc.url,
            doc.status,
            next_raw_json,
            now,
            doc.id
        ],
    )
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let lib_dir = state.cfg.library_dir();
    let has_pdf = !doc.pdf_path.trim().is_empty()
        && (std::path::Path::new(&doc.pdf_path).is_file() || lib_dir.join(&doc.pdf_path).is_file());
    let doc_json = doc.into_json(has_pdf);
    state.publish_sse("library.updated", json!({ "key": key, "updated": "bibliographic" }));
    Ok(doc_json)
}

/// PATCH /v1/documents/{key} — 修改单篇论文的标题、译名、作者、年份、会议/期刊、DOI、URL 或状态
pub async fn patch_document(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    match update_document_fields_in_db(&state, &key, &body) {
        Ok(doc) => Json(json!({ "ok": true, "document": doc })).into_response(),
        Err((status, msg)) => api_err(status, msg).into_response(),
    }
}

pub async fn patch_status(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let status = body.get("status").and_then(|v| v.as_str()).unwrap_or("").trim();
    if !matches!(status, "queue" | "reading" | "done" | "archive") {
        return api_err(StatusCode::BAD_REQUEST, "status 只能是 queue / reading / done / archive").into_response();
    }
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let n = conn
        .execute(
            "UPDATE documents SET status = ?1, updated_at = ?2 WHERE id = ?3 OR key = ?3",
            params![status, now_iso(), key],
        )
        .unwrap_or(0);
    if n == 0 {
        return api_err(StatusCode::NOT_FOUND, "没有这篇文档").into_response();
    }
    Json(json!({ "ok": true, "key": key, "status": status })).into_response()
}

pub async fn serve_publication_file(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let format = state
        .db_lock()
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT format FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
        })
        .unwrap_or_else(|| "pdf".into());

    let Some(file_path) = state.find_publication_file(&key, &format) else {
        return api_err(StatusCode::NOT_FOUND, "没有原文件").into_response();
    };
    let mime = match format.as_str() {
        "pdf" | "" => "application/pdf",
        "epub" => "application/epub+zip",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "fb2" => "text/xml; charset=utf-8",
        _ => "application/octet-stream",
    };
    serve_file_with_range_async(&file_path, mime, &headers).await
}

fn weak_etag_from_metadata(meta: &std::fs::Metadata) -> String {
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("W/\"{}-{}\"", meta.len(), mtime_secs)
}

fn if_none_match_hit(req_headers: &HeaderMap, etag: &str) -> bool {
    let Some(inm) = req_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let trimmed = inm.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|tag| tag.trim() == etag)
}

fn parse_byte_range(req_headers: &HeaderMap, total: u64) -> Option<(u64, u64)> {
    let range_val = req_headers.get(header::RANGE)?.to_str().ok()?;
    let spec = range_val.strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    let start: u64 = start_s.trim().parse().unwrap_or(0);
    let end: u64 = if end_s.trim().is_empty() {
        total.saturating_sub(1)
    } else {
        end_s
            .trim()
            .parse()
            .unwrap_or(total.saturating_sub(1))
            .min(total.saturating_sub(1))
    };
    if start < total && start <= end {
        Some((start, end))
    } else {
        None
    }
}

fn not_modified_response(etag: &str) -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NOT_MODIFIED;
    if let Ok(val) = HeaderValue::from_str(etag) {
        resp.headers_mut().insert(header::ETAG, val);
    }
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    resp
}

pub async fn serve_file_with_range_async(
    path: &std::path::Path,
    content_type: &str,
    req_headers: &HeaderMap,
) -> Response {
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return api_err(StatusCode::NOT_FOUND, "文件不存在").into_response();
    };
    let Ok(meta) = file.metadata().await else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "无法读取文件信息").into_response();
    };
    let total = meta.len();
    let etag = weak_etag_from_metadata(&meta);

    if !req_headers.contains_key(header::RANGE) && if_none_match_hit(req_headers, &etag) {
        return not_modified_response(&etag);
    }

    if let Some((start, end)) = parse_byte_range(req_headers, total) {
        let len = (end - start + 1) as usize;
        let mut buf = vec![0u8; len];
        if file.seek(SeekFrom::Start(start)).await.is_ok()
            && file.read_exact(&mut buf).await.is_ok()
        {
            let mut resp = Response::new(Body::from(buf));
            *resp.status_mut() = StatusCode::PARTIAL_CONTENT;
            let h = resp.headers_mut();
            h.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_str(content_type)
                    .unwrap_or(HeaderValue::from_static("application/octet-stream")),
            );
            h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            h.insert(
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&len.to_string()).unwrap(),
            );
            h.insert(
                header::CONTENT_RANGE,
                HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")).unwrap(),
            );
            if let Ok(val) = HeaderValue::from_str(&etag) {
                h.insert(header::ETAG, val);
            }
            h.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=3600"),
            );
            return resp;
        }
    }

    let Ok(bytes) = tokio::fs::read(path).await else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "读取文件失败").into_response();
    };
    let mut resp = Response::new(Body::from(bytes));
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(content_type)
            .unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&total.to_string()).unwrap(),
    );
    if let Ok(val) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, val);
    }
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    resp
}

pub fn serve_file_with_range(path: &std::path::Path, content_type: &str, req_headers: &HeaderMap) -> Response {
    let Ok(mut file) = std::fs::File::open(path) else {
        return api_err(StatusCode::NOT_FOUND, "文件不存在").into_response();
    };
    let Ok(meta) = file.metadata() else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "无法读取文件信息").into_response();
    };
    let total = meta.len();
    let etag = weak_etag_from_metadata(&meta);

    if !req_headers.contains_key(header::RANGE) && if_none_match_hit(req_headers, &etag) {
        return not_modified_response(&etag);
    }

    if let Some((start, end)) = parse_byte_range(req_headers, total) {
        let len = (end - start + 1) as usize;
        let mut buf = vec![0u8; len];
        if file.seek(SeekFrom::Start(start)).is_ok() && file.read_exact(&mut buf).is_ok() {
            let mut resp = Response::new(Body::from(buf));
            *resp.status_mut() = StatusCode::PARTIAL_CONTENT;
            let h = resp.headers_mut();
            h.insert(header::CONTENT_TYPE, HeaderValue::from_str(content_type).unwrap_or(HeaderValue::from_static("application/octet-stream")));
            h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            h.insert(header::CONTENT_LENGTH, HeaderValue::from_str(&len.to_string()).unwrap());
            h.insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")).unwrap());
            if let Ok(val) = HeaderValue::from_str(&etag) {
                h.insert(header::ETAG, val);
            }
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
            return resp;
        }
    }

    let Ok(bytes) = std::fs::read(path) else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "读取文件失败").into_response();
    };
    let mut resp = Response::new(Body::from(bytes));
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_str(content_type).unwrap_or(HeaderValue::from_static("application/octet-stream")));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from_str(&total.to_string()).unwrap());
    if let Ok(val) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, val);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    resp
}

pub async fn list_pages(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut pages = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT page, length(text), hash, updated_at FROM document_pages WHERE document_id = ?1 ORDER BY page",
    ) {
        if let Ok(rows) = stmt.query_map(params![key], |r| {
            Ok(json!({
                "page": r.get::<_, i64>(0)?,
                "chars": r.get::<_, i64>(1)?,
                "hash": r.get::<_, String>(2)?,
                "updatedAt": r.get::<_, String>(3)?,
            }))
        }) {
            for p in rows.flatten() {
                pages.push(p);
            }
        }
    }
    let total = pages.len();
    Json(json!({ "key": key, "pages": pages, "total": total })).into_response()
}

pub async fn get_page(
    State(state): State<Arc<AppState>>,
    Path((key, page)): Path<(String, i64)>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let row = conn
        .query_row(
            "SELECT page, text, hash, updated_at FROM document_pages WHERE document_id = ?1 AND page = ?2",
            params![key, page],
            |r| {
                let text: String = r.get(1)?;
                Ok(json!({
                    "page": r.get::<_, i64>(0)?,
                    "chars": text.chars().count(),
                    "text": text,
                    "hash": r.get::<_, String>(2)?,
                    "updatedAt": r.get::<_, String>(3)?,
                }))
            },
        )
        .optional();
    match row {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => api_err(StatusCode::NOT_FOUND, format!("第 {page} 页还没有正文")).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn put_page(
    State(state): State<Arc<AppState>>,
    Path((key, page)): Path<(String, i64)>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let hash = sha256_hex(text);
    let now = now_iso();
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let _ = conn.execute(
        "INSERT INTO document_pages(document_id, page, text, hash, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(document_id, page) DO UPDATE SET text = excluded.text, hash = excluded.hash, updated_at = excluded.updated_at",
        params![key, page, text, hash, now],
    );
    let _ = crate::search_index::sync_cjk_page_writable(&conn, &key, page, text);
    Json(json!({ "page": page, "chars": text.chars().count(), "hash": hash, "updatedAt": now })).into_response()
}

pub async fn get_section(
    State(state): State<Arc<AppState>>,
    Path((key, page)): Path<(String, i64)>,
) -> impl IntoResponse {
    let query_once = |st: &AppState, doc_key: &str, ord: i64| -> Result<Option<Value>, String> {
        let conn = st.db_lock().map_err(|e| e.to_string())?;
        let resolved_id: String = conn
            .query_row(
                "SELECT id FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![doc_key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or_else(|| String::from(doc_key));

        let read_row = |target_ord: i64| -> rusqlite::Result<Option<Value>> {
            conn.query_row(
                "SELECT ordinal, href, title, blocks_json, text FROM document_sections WHERE document_id = ?1 AND ordinal = ?2",
                params![resolved_id, target_ord],
                |r| {
                    let blocks_raw: String = r.get(3)?;
                    let blocks: Value = serde_json::from_str(&blocks_raw).unwrap_or_else(|_| json!([]));
                    Ok(json!({
                        "index": r.get::<_, i64>(0)?,
                        "href": r.get::<_, String>(1)?,
                        "title": r.get::<_, String>(2)?,
                        "blocks": blocks,
                        "text": r.get::<_, String>(4)?,
                    }))
                },
            )
            .optional()
        };

        if let Some(found) = read_row(ord).map_err(|e| e.to_string())? {
            return Ok(Some(found));
        }
        if ord >= 1 {
            if let Some(found_zero) = read_row(ord - 1).map_err(|e| e.to_string())? {
                return Ok(Some(found_zero));
            }
        }
        Ok(None)
    };

    match query_once(&state, &key, page) {
        Ok(Some(v)) => return Json(v).into_response(),
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        Ok(None) => {}
    }

    // 若为历史导入尚未构建章节的 .md / .txt 文档，自动从原文件重建章节后再返回
    let doc_meta: Option<(String, String, String)> = state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT id, title, COALESCE(format, 'pdf') FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .ok()
        .flatten()
    });
    if let Some((doc_id, doc_title, fmt)) = doc_meta {
        if fmt == "md" || fmt == "txt" {
            if let Some(fp) = state.find_publication_file(&doc_id, &fmt) {
                if let Ok(raw_bytes) = std::fs::read(&fp) {
                    let text_content = String::from_utf8_lossy(&raw_bytes).into_owned();
                    let _ = rebuild_text_document_sections(&state, &doc_id, &doc_title, &fmt, &text_content);
                    if let Ok(Some(v)) = query_once(&state, &doc_id, page.max(1)) {
                        return Json(v).into_response();
                    }
                }
            }
        }
    }

    api_err(StatusCode::NOT_FOUND, "章节不存在").into_response()
}

pub async fn get_epub_resource(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let res_path = q.get("path").map(|s| s.trim_start_matches('/')).unwrap_or("");
    let Some(file_path) = state.find_publication_file(&key, "epub") else {
        return api_err(StatusCode::NOT_FOUND, "EPUB 原文件不存在").into_response();
    };
    let Ok(f) = std::fs::File::open(&file_path) else {
        return api_err(StatusCode::NOT_FOUND, "无法打开 EPUB").into_response();
    };
    let Ok(mut archive) = zip::ZipArchive::new(f) else {
        return api_err(StatusCode::UNPROCESSABLE_ENTITY, "无效 EPUB 归档").into_response();
    };
    let target_name = (0..archive.len())
        .filter_map(|i| archive.by_index(i).ok().map(|e| e.name().to_string()))
        .find(|n| n == res_path || n.ends_with(&format!("/{res_path}")));
    let Some(name) = target_name else {
        return api_err(StatusCode::NOT_FOUND, "资源不存在").into_response();
    };
    const MAX_EPUB_RESOURCE_BYTES: u64 = 25 * 1024 * 1024;
    let Ok(entry) = archive.by_name(&name) else {
        return api_err(StatusCode::NOT_FOUND, "资源读取失败").into_response();
    };
    let mut buf = Vec::new();
    if entry.take(MAX_EPUB_RESOURCE_BYTES + 1).read_to_end(&mut buf).is_err() {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "资源解压失败").into_response();
    }
    if buf.len() as u64 > MAX_EPUB_RESOURCE_BYTES {
        return api_err(StatusCode::PAYLOAD_TOO_LARGE, "EPUB 资源体积超过 25 MB 上限").into_response();
    }
    let mime = mime_guess::from_path(&name).first_or_octet_stream().to_string();
    let mut resp = Response::new(Body::from(buf));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    resp
}

pub async fn get_location(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let raw: Option<String> = state
        .db_lock()
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT location_json FROM reading_locations WHERE document_id = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        });
    let location: Value = raw
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
    Json(json!({ "location": location }))
}

pub async fn put_location(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let raw = serde_json::to_string(&body).unwrap_or_else(|_| "{}".into());
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO reading_locations(document_id, location_json, updated_at) VALUES(?1, ?2, ?3)
             ON CONFLICT(document_id) DO UPDATE SET location_json = excluded.location_json, updated_at = excluded.updated_at",
            params![key, raw, now_iso()],
        );
    }
    Json(json!({ "saved": true }))
}

pub async fn layout_status(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let layout = state.load_app_state_value(&format!("ocr-layout:{key}")).ok().flatten();
    let pages = layout
        .as_ref()
        .and_then(|v| v.get("pages").and_then(|p| p.as_array()).map(|a| a.len()))
        .unwrap_or(0);
    Json(json!({ "available": pages > 0, "pages": pages }))
}

pub async fn document_paragraphs(
    State(state): State<Arc<AppState>>,
    Path((key, page)): Path<(String, usize)>,
) -> impl IntoResponse {
    let layout = state.load_app_state_value(&format!("ocr-layout:{key}")).ok().flatten();
    let Some(entry) = layout
        .as_ref()
        .and_then(|v| v.get("pages").and_then(|p| p.as_array()))
        .and_then(|pages| page.checked_sub(1).and_then(|idx| pages.get(idx)))
    else {
        return Json(json!({ "available": false, "page": page, "blocks": [], "visuals": [] }));
    };

    let width = entry.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let height = entry.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let mut blocks = Vec::new();
    let mut visuals = Vec::new();
    if let Some(arr) = entry.get("blocks").and_then(|v| v.as_array()) {
        for (idx, b) in arr.iter().enumerate() {
            let kind = b.get("kind").and_then(|v| v.as_str()).unwrap_or("text");
            let text = b.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
            let bx = b.get("box").cloned().unwrap_or_else(|| json!([0, 0, 0, 0]));
            let kl = kind.to_lowercase();
            if matches!(kl.as_str(), "table" | "table_body" | "image" | "figure" | "chart" | "formula" | "display_formula" | "inline_formula") {
                let vk = if kl.starts_with("table") {
                    "table"
                } else if kl.contains("formula") {
                    "formula"
                } else {
                    "image"
                };
                visuals.push(json!({ "index": idx, "kind": vk, "text": text, "box": bx }));
                continue;
            }
            if text.is_empty() {
                continue;
            }
            let not_translatable = b.get("notTranslatable").and_then(|v| v.as_bool()).unwrap_or(false);
            blocks.push(json!({
                "index": idx,
                "text": text,
                "box": bx,
                "kind": kind,
                "sourceOrder": b.get("sourceOrder").and_then(|v| v.as_i64()).unwrap_or(idx as i64),
                "translatable": !not_translatable,
            }));
        }
    }
    Json(json!({
        "available": true,
        "page": page,
        "width": width,
        "height": height,
        "blocks": blocks,
        "visuals": visuals,
    }))
}

pub async fn translation_preview(
    State(state): State<Arc<AppState>>,
    Path((key, page)): Path<(String, usize)>,
) -> impl IntoResponse {
    if page == 0 {
        return Json(json!({ "available": false, "page": page, "blocks": [] }));
    }
    if let Some(layout_doc) = crate::lee_pipeline::load_layout_doc(&state, &key) {
        if let Some(pg) = layout_doc.pages.get(page - 1) {
            let before = page.checked_sub(2).and_then(|j| layout_doc.pages.get(j));
            let after = layout_doc.pages.get(page);
            let (items, owners, _) = crate::lee_pipeline::page_translation_items(pg, before, after);
            let cfg = crate::lee_pipeline::load_translation_ai_cfg(&state);
            let targets =
                crate::lee_pipeline::lookup_cached_page_targets(&state, &key, &items, Some(&cfg));
            let mut blocks = Vec::new();
            for (idx, &blk_idx) in owners.iter().enumerate() {
                if let (Some(tgt), Some(blk)) = (
                    targets.get(idx).filter(|s| !s.trim().is_empty()),
                    pg.blocks.get(blk_idx),
                ) {
                    blocks.push(json!({
                        "source": items[idx].source,
                        "target": tgt,
                        "box": blk.box_rect,
                    }));
                }
            }
            return Json(json!({
                "available": true,
                "page": page,
                "width": pg.width,
                "height": pg.height,
                "translatedBlocks": blocks.len(),
                "totalBlocks": owners.len(),
                "blocks": blocks,
            }));
        }
    }
    Json(json!({ "available": false, "page": page, "blocks": [] }))
}

pub(crate) fn normalize_document_job_value(mut v: Value, fallback_key: &str) -> Value {
    let now = now_iso();
    if !v.is_object() {
        v = json!({});
    }
    let obj = v.as_object_mut().unwrap();
    let key = obj
        .get("key")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_key)
        .to_string();
    let doc_key = obj
        .get("documentKey")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&key)
        .to_string();
    let name = obj
        .get("name")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| obj.get("title").and_then(|x| x.as_str()).filter(|s| !s.is_empty()))
        .unwrap_or(&key)
        .to_string();
    let status = obj
        .get("status")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("done")
        .to_string();
    let started_at = obj
        .get("startedAt")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| obj.get("updatedAt").and_then(|x| x.as_str()).filter(|s| !s.is_empty()))
        .unwrap_or(&now)
        .to_string();
    let updated_at = obj
        .get("updatedAt")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&started_at)
        .to_string();
    let progress_total = obj
        .get("progress")
        .and_then(|p| p.get("total"))
        .and_then(|x| x.as_i64())
        .unwrap_or(0);
    let progress_done = obj
        .get("progress")
        .and_then(|p| p.get("done"))
        .and_then(|x| x.as_i64())
        .unwrap_or(0);
    let pages = obj
        .get("pages")
        .and_then(|x| x.as_i64())
        .filter(|&n| n > 0)
        .unwrap_or(progress_total);

    obj.insert("key".into(), json!(key));
    obj.insert("jobKey".into(), json!(key));
    obj.insert("documentKey".into(), json!(doc_key));
    obj.insert("name".into(), json!(name));
    obj.insert("status".into(), json!(status));
    obj.insert("startedAt".into(), json!(started_at));
    obj.insert("updatedAt".into(), json!(updated_at));
    obj.insert("pages".into(), json!(pages));

    let raw_stages = obj
        .get("stages")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let mut norm_stages = Vec::with_capacity(raw_stages.len());
    for (idx, st) in raw_stages.into_iter().enumerate() {
        let raw_key = st
            .get("key")
            .and_then(|x| x.as_str())
            .or_else(|| st.get("id").and_then(|x| x.as_str()))
            .unwrap_or("");
        let mapped_key = match raw_key {
            "layout" => "ocr".to_string(),
            "pdf" => "render".to_string(),
            "" => format!("stage_{idx}"),
            other => other.to_string(),
        };
        let label = st
            .get("label")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(match mapped_key.as_str() {
                "ocr" => "OCR 识别",
                "translate" => "翻译",
                "render" => "译文渲染",
                "memory" => "论文记忆",
                _ => "处理阶段",
            })
            .to_string();
        let st_status = st
            .get("status")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("pending")
            .to_string();
        let completed = st.get("completed").and_then(|x| x.as_i64()).unwrap_or_else(|| {
            if mapped_key == "translate" {
                progress_done
            } else if st_status == "done" {
                pages
            } else {
                0
            }
        });
        let total = st.get("total").and_then(|x| x.as_i64()).unwrap_or(pages);
        let unit = st
            .get("unit")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(if mapped_key == "memory" { "份" } else { "页" })
            .to_string();
        let message = st
            .get("message")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let mut stage_obj = json!({
            "key": mapped_key,
            "label": label,
            "status": st_status,
            "completed": completed,
            "total": total,
            "unit": unit,
            "message": message,
        });
        if let Some(sub) = st.get("substage") {
            stage_obj["substage"] = sub.clone();
        }
        if let Some(rc) = st.get("resultCount") {
            stage_obj["resultCount"] = rc.clone();
        }
        if let Some(ru) = st.get("resultUnit") {
            stage_obj["resultUnit"] = ru.clone();
        }
        if let Some(sa) = st.get("startedAt") {
            stage_obj["startedAt"] = sa.clone();
        }
        if let Some(fa) = st.get("finishedAt") {
            stage_obj["finishedAt"] = fa.clone();
        }
        if let Some(ua) = st.get("updatedAt") {
            stage_obj["updatedAt"] = ua.clone();
        }
        norm_stages.push(stage_obj);
    }
    obj.insert("stages".into(), json!(norm_stages));

    let raw_runs = obj
        .get("runs")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let norm_runs: Vec<Value> = raw_runs
        .into_iter()
        .enumerate()
        .map(|(idx, mut r)| {
            if !r.is_object() {
                r = json!({});
            }
            let ro = r.as_object_mut().unwrap();
            ro.entry("id").or_insert_with(|| json!(format!("run-{idx}")));
            ro.entry("startedAt").or_insert_with(|| json!(started_at.clone()));
            ro.entry("status").or_insert_with(|| json!(status.clone()));
            ro.entry("pages").or_insert_with(|| json!(pages));
            r
        })
        .collect();
    obj.insert("runs".into(), json!(norm_runs));
    v
}

#[derive(Clone, Debug)]
struct LibraryDocLookupEntry {
    key: String,
    has_translated_pdf: bool,
}

fn translated_pdf_exists_and_nonempty(library_dirs: &[std::path::PathBuf], key: &str) -> bool {
    if key.trim().is_empty() || key.contains('/') || key.contains('\\') {
        return false;
    }
    let fname = format!("{key}-translated.pdf");
    library_dirs.iter().any(|dir| {
        std::fs::metadata(dir.join(&fname))
            .map(|m| m.is_file() && m.len() > 0)
            .unwrap_or(false)
    })
}

fn job_is_effectively_done(v: &Value) -> bool {
    let status = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
    if status != "done" {
        return false;
    }
    let stages = v
        .get("stages")
        .and_then(|x| x.as_array())
        .map(|a| a.as_slice())
        .unwrap_or(&[]);
    !stages.iter().any(|st| {
        matches!(
            st.get("status").and_then(|x| x.as_str()).unwrap_or(""),
            "running" | "failed" | "interrupted"
        )
    })
}

fn job_is_effectively_running(v: &Value) -> bool {
    let status = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
    if status == "running" {
        return true;
    }
    v.get("stages")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .any(|st| st.get("status").and_then(|x| x.as_str()) == Some("running"))
        })
        .unwrap_or(false)
}

pub async fn document_jobs(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    // 单次读取：import-job:*、import-job-document:* 反向映射与在库文档列表
    let (raw_rows, job_to_doc, doc_by_key, doc_by_title): (
        Vec<(String, String)>,
        HashMap<String, String>,
        HashMap<String, LibraryDocLookupEntry>,
        HashMap<String, LibraryDocLookupEntry>,
    ) = {
        let mut raw_rows = Vec::new();
        let mut job_to_doc = HashMap::new();
        let mut doc_by_key = HashMap::new();
        let mut doc_by_title = HashMap::new();
        let mut library_dirs = vec![state.cfg.library_dir()];
        library_dirs.extend(state.cfg.legacy_library_dirs());
        if let Ok(conn) = state.db_lock() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT key, value_json FROM app_state WHERE key >= 'import-job:' AND key < 'import-job;'",
            ) {
                if let Ok(rows) = stmt.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    for pair in rows.flatten() {
                        raw_rows.push(pair);
                    }
                }
            }
            if let Ok(mut stmt) = conn.prepare(
                "SELECT key, value_json FROM app_state WHERE key >= 'import-job-document:' AND key < 'import-job-document;'",
            ) {
                if let Ok(rows) = stmt.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (k, v_json) in rows.flatten() {
                        if let Some(dk) = k.strip_prefix("import-job-document:") {
                            if let Ok(Value::String(jk)) = serde_json::from_str::<Value>(&v_json) {
                                if !jk.trim().is_empty() {
                                    job_to_doc.insert(jk, dk.to_string());
                                }
                            }
                        }
                    }
                }
            }
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id, key, title, COALESCE(translated_title, ''), COALESCE(pdf_path, '') FROM documents",
            ) {
                if let Ok(rows) = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                }) {
                    for (id, key, title, tr_title, pdf_path) in rows.flatten() {
                        let has_tr = translated_pdf_exists_and_nonempty(&library_dirs, &key)
                            || (id != key && translated_pdf_exists_and_nonempty(&library_dirs, &id));
                        let entry = LibraryDocLookupEntry {
                            key: key.clone(),
                            has_translated_pdf: has_tr,
                        };
                        doc_by_key.insert(key.clone(), entry.clone());
                        if !id.is_empty() && id != key {
                            doc_by_key.insert(id, entry.clone());
                        }
                        let mut register_title = |raw: &str| {
                            let norm = crate::lee_pipeline::normalize_job_title_key(raw);
                            if norm.is_empty() {
                                return;
                            }
                            doc_by_title
                                .entry(norm)
                                .and_modify(|e: &mut LibraryDocLookupEntry| {
                                    if entry.has_translated_pdf && !e.has_translated_pdf {
                                        *e = entry.clone();
                                    }
                                })
                                .or_insert_with(|| entry.clone());
                        };
                        register_title(&title);
                        register_title(&tr_title);
                        if let Some(stem) = std::path::Path::new(&pdf_path)
                            .file_stem()
                            .and_then(|s| s.to_str())
                        {
                            register_title(stem);
                        }
                    }
                }
            }
        }
        (raw_rows, job_to_doc, doc_by_key, doc_by_title)
    };
    let live_keys: HashSet<String> = state
        .job_cancels
        .lock()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    let mut normalized: Vec<(String, Value, Option<LibraryDocLookupEntry>)> =
        Vec::with_capacity(raw_rows.len());
    for (k, raw_json) in raw_rows {
        let Some(jk) = k.strip_prefix("import-job:") else {
            continue;
        };
        let mut val = if let Ok(mut job) =
            serde_json::from_str::<crate::lee_pipeline::DocumentJob>(&raw_json)
        {
            let is_live = live_keys.contains(jk);
            if job.status == "running" && !is_live {
                job.status = "interrupted".to_string();
                for st in &mut job.stages {
                    if st.status == "running" {
                        st.status = "interrupted".to_string();
                        st.message = "应用重启时处理被中断，可从断点继续翻译".to_string();
                    }
                }
                crate::lee_pipeline::save_document_job(&state, &job);
            }
            crate::lee_pipeline::populate_job_resumable(&state.cfg.data_root, &mut job);
            let Ok(v) = serde_json::to_value(job) else {
                continue;
            };
            normalize_document_job_value(v, jk)
        } else if let Ok(v) = serde_json::from_str::<Value>(&raw_json) {
            normalize_document_job_value(v, jk)
        } else {
            continue;
        };

        // 解析该任务对应的在库文档（兼容历史未写 documentKey 的 retranslate-* 孤儿任务）
        let raw_doc_key = val
            .get("documentKey")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let name = val
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let matched = doc_by_key
            .get(&raw_doc_key)
            .or_else(|| job_to_doc.get(jk).and_then(|dk| doc_by_key.get(dk)))
            .or_else(|| doc_by_key.get(jk))
            .or_else(|| {
                let norm = crate::lee_pipeline::normalize_job_title_key(&name);
                if norm.is_empty() {
                    None
                } else {
                    doc_by_title.get(&norm)
                }
            })
            .cloned();

        if let Some(ref m) = matched {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("documentKey".into(), json!(m.key));
            }
        }
        normalized.push((jk.to_string(), val, matched));
    }

    // 1) 记录哪些文档当前有正在运行的任务
    let mut running_identities: HashSet<String> = HashSet::new();
    for (jk, val, matched) in &normalized {
        if job_is_effectively_running(val) {
            let ident = matched
                .as_ref()
                .map(|m| m.key.clone())
                .unwrap_or_else(|| jk.clone());
            running_identities.insert(ident);
            let norm = crate::lee_pipeline::normalize_job_title_key(
                val.get("name").and_then(|x| x.as_str()).unwrap_or(""),
            );
            if !norm.is_empty() {
                running_identities.insert(format!("title:{norm}"));
            }
        }
    }

    // 2) 移除「已在库且译文翻译排版完成」的非运行态残留任务；其余未完成任务按文档去重，仅保留最新一条
    let mut prune_keys: Vec<String> = Vec::new();
    let mut keep_passthrough: Vec<Value> = Vec::new();
    let mut best_stopped_by_ident: HashMap<String, (String, String, Value)> = HashMap::new();

    for (jk, val, matched) in normalized {
        let is_running = job_is_effectively_running(&val);
        let is_done = job_is_effectively_done(&val);

        if is_running || is_done {
            keep_passthrough.push(val);
            continue;
        }

        // 已在库中且译文 PDF 已完整生成 → 从处理面板移除并清理残留记录
        if let Some(ref doc) = matched {
            if doc.has_translated_pdf {
                prune_keys.push(format!("import-job:{jk}"));
                continue;
            }
        }

        let name_norm = crate::lee_pipeline::normalize_job_title_key(
            val.get("name").and_then(|x| x.as_str()).unwrap_or(""),
        );
        let ident = matched
            .as_ref()
            .map(|m| m.key.clone())
            .unwrap_or_else(|| {
                if !name_norm.is_empty() {
                    format!("title:{name_norm}")
                } else {
                    jk.clone()
                }
            });

        // 同文档已有正在运行的任务时，旧的失败/中断记录直接清理
        if running_identities.contains(&ident)
            || (!name_norm.is_empty() && running_identities.contains(&format!("title:{name_norm}")))
        {
            prune_keys.push(format!("import-job:{jk}"));
            continue;
        }

        let updated = val
            .get("updatedAt")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        if let Some((prev_jk, prev_updated, _)) = best_stopped_by_ident.get(&ident) {
            if updated > *prev_updated {
                prune_keys.push(format!("import-job:{prev_jk}"));
                best_stopped_by_ident.insert(ident, (jk, updated, val));
            } else {
                prune_keys.push(format!("import-job:{jk}"));
            }
        } else {
            best_stopped_by_ident.insert(ident, (jk, updated, val));
        }
    }

    if !prune_keys.is_empty() {
        if let Ok(conn) = state.db_lock() {
            for k in &prune_keys {
                let _ = conn.execute("DELETE FROM app_state WHERE key = ?1", params![k]);
            }
        }
    }

    let mut jobs = keep_passthrough;
    for (_, (_, _, val)) in best_stopped_by_ident {
        jobs.push(val);
    }
    jobs.sort_by(|a, b| {
        let ua = a.get("updatedAt").and_then(|x| x.as_str()).unwrap_or("");
        let ub = b.get("updatedAt").and_then(|x| x.as_str()).unwrap_or("");
        ub.cmp(ua)
    });

    Json(json!({ "jobs": jobs }))
}

pub async fn document_job_get(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let job_key = crate::lee_pipeline::resolve_job_key_for_document(&state, &key);
    let candidate_keys = if job_key != key {
        vec![job_key.clone(), key.clone()]
    } else {
        vec![key.clone()]
    };
    for jk in candidate_keys {
        if let Some(job) = crate::lee_pipeline::load_job_for_api(&state, &jk) {
            if let Ok(v) = serde_json::to_value(job) {
                return Json(json!({ "available": true, "job": normalize_document_job_value(v, &jk) })).into_response();
            }
        } else if let Ok(Some(v)) = state.load_app_state_value(&format!("import-job:{jk}")) {
            return Json(json!({ "available": true, "job": normalize_document_job_value(v, &jk) })).into_response();
        }
    }
    Json(json!({ "available": false, "job": null })).into_response()
}

pub async fn comparison_experiment_job_get(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let store_key = format!("comparison-exp-job:{key}");
    if let Ok(Some(v)) = state.load_app_state_value(&store_key) {
        return Json(v).into_response();
    }
    Json(json!({
        "key": key,
        "status": "idle",
        "percent": 0,
        "message": "",
        "updatedAt": now_iso(),
    }))
    .into_response()
}

pub async fn comparison_experiment_job_start(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let store_key = format!("comparison-exp-job:{key}");
    let initial = json!({
        "key": key,
        "status": "running",
        "percent": 10,
        "message": "正在读取论文实验章节…",
        "updatedAt": now_iso(),
    });
    let _ = state.save_app_state_value(&store_key, &initial);

    let state_bg = state.clone();
    let key_bg = key.clone();
    let store_key_bg = store_key.clone();
    tokio::spawn(async move {
        let mut context = String::new();
        if let Ok(conn) = state_bg.db_lock() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page LIMIT 24",
            ) {
                if let Ok(rows) = stmt.query_map(params![key_bg], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (p, t) in rows.flatten() {
                        context.push_str(&format!("=== Page {p} ===\n{t}\n\n"));
                        if context.len() > 24_000 {
                            break;
                        }
                    }
                }
            }
        }
        if context.trim().is_empty() {
            let _ = state_bg.save_app_state_value(
                &store_key_bg,
                &json!({
                    "key": key_bg,
                    "status": "failed",
                    "percent": 100,
                    "message": "文档正文为空，无法提取对比实验",
                    "error": "文档正文为空，请先完成文本提取或 OCR",
                    "updatedAt": now_iso(),
                }),
            );
            return;
        }
        let _ = state_bg.save_app_state_value(
            &store_key_bg,
            &json!({
                "key": key_bg,
                "status": "running",
                "percent": 45,
                "message": "正在调用 AI 提炼对比实验与基线指标…",
                "updatedAt": now_iso(),
            }),
        );
        let cfg = crate::routes::ai::load_cfg(&state_bg);
        let msgs = vec![
            readx_ai::ChatMessage {
                role: "system".into(),
                content: "你是学术论文实验分析专家。请从给定论文原文中提取对比实验（基线方法、数据集、评价指标、关键数值结果与消融结论），使用结构化 Markdown 表格与要点呈现，所有数字必须严格来源于原文。".into(),
            },
            readx_ai::ChatMessage {
                role: "user".into(),
                content: context,
            },
        ];
        match state_bg.ai_client.chat(&cfg, &msgs).await {
            Ok(reply) => {
                // 同时写入精读 experiment 条目（若尚无或追加对比实验小节）
                if let Ok(conn) = state_bg.db_lock() {
                    let mut map: serde_json::Map<String, Value> = conn
                        .query_row(
                            "SELECT value_json FROM readings WHERE document_id = ?1",
                            params![key_bg],
                            |r| r.get::<_, String>(0),
                        )
                        .optional()
                        .ok()
                        .flatten()
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default();
                    let now = now_iso();
                    map.insert(
                        "comparisonExperiment".into(),
                        json!({
                            "value": reply.content,
                            "updatedAt": now,
                        }),
                    );
                    if let Ok(encoded) = serde_json::to_string(&Value::Object(map)) {
                        let _ = conn.execute(
                            "INSERT INTO readings(document_id, value_json, updated_at) VALUES(?1, ?2, ?3)
                             ON CONFLICT(document_id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
                            params![key_bg, encoded, now],
                        );
                    }
                }
                let _ = state_bg.save_app_state_value(
                    &store_key_bg,
                    &json!({
                        "key": key_bg,
                        "status": "completed",
                        "percent": 100,
                        "message": "对比实验提取完成",
                        "result": reply.content,
                        "updatedAt": now_iso(),
                    }),
                );
            }
            Err(e) => {
                let _ = state_bg.save_app_state_value(
                    &store_key_bg,
                    &json!({
                        "key": key_bg,
                        "status": "failed",
                        "percent": 100,
                        "message": "对比实验提取失败",
                        "error": e.to_string(),
                        "updatedAt": now_iso(),
                    }),
                );
            }
        }
    });

    Json(initial).into_response()
}

pub async fn comparison_experiment_job_cancel(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let store_key = format!("comparison-exp-job:{key}");
    let cancelled = json!({
        "key": key,
        "status": "idle",
        "percent": 0,
        "message": "已取消",
        "cancelled": true,
        "updatedAt": now_iso(),
    });
    let _ = state.save_app_state_value(&store_key, &cancelled);
    Json(cancelled).into_response()
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn infer_year_from_name(name: &str) -> Option<i64> {
    let bytes = name.as_bytes();
    if bytes.len() < 4 {
        return None;
    }
    for w in bytes.windows(4) {
        if w.iter().all(|b| b.is_ascii_digit()) {
            if let Ok(s) = std::str::from_utf8(w) {
                if let Ok(y) = s.parse::<i64>() {
                    if (1950..=2035).contains(&y) {
                        return Some(y);
                    }
                }
            }
        }
    }
    None
}

fn find_existing_doc_by_hash(state: &AppState, file_hash: &str) -> Option<Value> {
    if file_hash.is_empty() {
        return None;
    }
    let meta = load_meta_map(state);
    let lib_dir = state.cfg.library_dir();
    let matched_row = {
        let conn = state.db_lock().ok()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title
                 FROM documents
                 WHERE instr(raw_json, ?1) > 0
                 ORDER BY added_at DESC",
            )
            .ok()?;
        let rows = stmt
            .query_map(params![file_hash], RawDocRow::from_row)
            .ok()?;
        let found = rows.flatten().find(|row| {
            !meta
                .get(&row.key)
                .and_then(|v| v.get("deleted"))
                .and_then(|d| d.as_bool())
                .unwrap_or(false)
        });
        found
    }?;
    let has_pdf = (!matched_row.pdf_path.is_empty()
        && std::path::Path::new(&matched_row.pdf_path).is_file())
        || (!matched_row.format.is_empty()
            && matched_row.format != "pdf"
            && lib_dir
                .join(format!("{}.{}", matched_row.key, matched_row.format))
                .is_file());
    Some(matched_row.into_json(has_pdf))
}

fn import_single_file_sync(
    state: &AppState,
    filename: &str,
    bytes: &[u8],
    hint: Option<&Value>,
) -> Value {
    let file_hash = sha256_bytes_hex(bytes);
    if let Some(existing_doc) = find_existing_doc_by_hash(state, &file_hash) {
        return json!({
            "name": filename,
            "existing": true,
            "document": existing_doc,
        });
    }

    let lib_dir = state.cfg.library_dir();
    if let Err(e) = std::fs::create_dir_all(&lib_dir) {
        return json!({
            "name": filename,
            "existing": false,
            "error": format!("创建书库目录失败: {e}"),
        });
    }

    let mut fmt = DocumentFormat::infer_from_name(filename);
    if bytes.starts_with(b"%PDF") {
        fmt = DocumentFormat::Pdf;
    }
    let fmt_str = fmt.badge().to_lowercase();
    let ext = std::path::Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty() && s.len() <= 10)
        .unwrap_or_else(|| fmt_str.clone());

    let doc_id = format!("doc-{}", Uuid::new_v4().simple());
    let dest = lib_dir.join(format!("{doc_id}.{ext}"));
    if let Err(e) = std::fs::write(&dest, bytes) {
        return json!({
            "name": filename,
            "existing": false,
            "error": format!("保存文件失败: {e}"),
        });
    }
    state.invalidate_library_pdf_cache();

    let hint_title = hint
        .and_then(|h| h.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let fallback_title = std::path::Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .replace(['_', '-'], " ")
        .trim()
        .to_string();
    let title = hint_title
        .map(String::from)
        .unwrap_or_else(|| if fallback_title.is_empty() { filename.to_string() } else { fallback_title });

    let mut authors: Vec<String> = hint
        .and_then(|h| h.get("authors"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    if authors.is_empty() {
        if let Some(a) = hint.and_then(|h| h.get("author")).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            authors.push(a.to_string());
        }
    }
    let year: Option<i64> = hint
        .and_then(|h| h.get("year"))
        .and_then(|v| v.as_i64())
        .filter(|y| *y > 1900)
        .or_else(|| infer_year_from_name(filename));
    let venue = hint
        .and_then(|h| h.get("venue"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let doi = hint
        .and_then(|h| h.get("doi"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let url = hint
        .and_then(|h| h.get("source"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let now = now_iso();

    let source_path_hint = hint
        .and_then(|h| h.get("sourcePath"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let (pages, structured_sections): (Vec<String>, Vec<(String, String, Value)>) = if fmt == DocumentFormat::Pdf {
        (extract_pdf_pages(bytes), Vec::new())
    } else if fmt == DocumentFormat::Epub {
        let secs = extract_epub_text_sections(bytes);
        let pgs: Vec<String> = secs.iter().map(|(_, t)| t.clone()).collect();
        let st_secs: Vec<(String, String, Value)> = secs
            .into_iter()
            .map(|(st, tx)| {
                let blks = split_plain_or_markdown_blocks("epub", &tx);
                (st, tx, blks)
            })
            .collect();
        (pgs, st_secs)
    } else {
        let txt = String::from_utf8_lossy(bytes).into_owned();
        let st_secs = split_text_document_into_sections(&title, &fmt_str, &txt);
        let pgs: Vec<String> = if st_secs.is_empty() {
            vec![txt]
        } else {
            st_secs.iter().map(|(_, tx, _)| tx.clone()).collect()
        };
        (pgs, st_secs)
    };

    let page_count = if pages.is_empty() && fmt == DocumentFormat::Pdf {
        lopdf::Document::load_mem(bytes)
            .map(|d| d.get_pages().len())
            .unwrap_or(1)
            .max(1)
    } else {
        pages.len().max(1)
    };

    let authors_json = serde_json::to_string(&authors).unwrap_or_else(|_| "[]".into());
    let mut raw_meta_obj = json!({
        "fileSha256": file_hash,
        "originalName": filename,
        "source": url,
    });
    if let Some(ref sp) = source_path_hint {
        raw_meta_obj["sourcePath"] = json!(sp);
    }
    let raw_meta = raw_meta_obj.to_string();

    if let Ok(conn) = state.db_lock() {
        if let Err(e) = conn.execute(
            "INSERT INTO documents(id, key, title, translated_title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, raw_json, format)
             VALUES(?1, ?1, ?2, '', ?3, ?4, ?5, ?6, ?7, 'queue', ?8, ?9, ?9, ?10, ?11)",
            params![doc_id, title, authors_json, year, venue, doi, url, dest.display().to_string(), now, raw_meta, fmt_str],
        ) {
            return json!({
                "name": filename,
                "existing": false,
                "error": format!("写入书库数据库失败: {e}"),
            });
        }
        for (i, text) in pages.iter().enumerate() {
            let h = sha256_hex(text);
            let _ = conn.execute(
                "INSERT INTO document_pages(document_id, page, text, hash, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(document_id, page) DO UPDATE SET text = excluded.text, hash = excluded.hash, updated_at = excluded.updated_at",
                params![doc_id, (i + 1) as i64, text, h, now],
            );
        }
        if !pages.is_empty() {
            let _ = crate::search_index::sync_missing_cjk_pages_writable(&conn, pages.len());
        }
        for (i, (sec_title, sec_text, blocks_val)) in structured_sections.iter().enumerate() {
            let ord = (i + 1) as i64;
            let blocks_raw = serde_json::to_string(blocks_val).unwrap_or_else(|_| String::from("[]"));
            let _ = conn.execute(
                "INSERT OR REPLACE INTO document_sections(document_id, ordinal, href, title, blocks_json, text)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                params![doc_id, ord, format!("section-{ord}"), sec_title, blocks_raw, sec_text],
            );
        }
    }

    // 持久化导入任务记录，保证 DocumentJobDialog 与阅读日历处理统计面板正常显示
    let job_record = json!({
        "key": doc_id,
        "documentKey": doc_id,
        "name": filename,
        "status": "done",
        "pages": page_count,
        "startedAt": now,
        "updatedAt": now,
        "stages": [
            {
                "key": "ocr",
                "label": "原文解析",
                "status": "done",
                "completed": page_count,
                "total": page_count,
                "unit": "页",
                "startedAt": now,
                "finishedAt": now,
                "updatedAt": now,
                "message": format!("已解析 {page_count} 页原文"),
            },
            {
                "key": "render",
                "label": "排版就绪",
                "status": "done",
                "completed": page_count,
                "total": page_count,
                "unit": "页",
                "startedAt": now,
                "finishedAt": now,
                "updatedAt": now,
                "message": "原版与纯 Rust 译文渲染引擎已就绪",
            }
        ],
        "runs": [
            {
                "id": format!("run-import-{}", Uuid::new_v4().simple()),
                "status": "done",
                "startedAt": now,
                "finishedAt": now,
                "pages": page_count,
            }
        ],
    });
    let _ = state.save_app_state_value(&format!("import-job:{doc_id}"), &job_record);
    let _ = state.save_app_state_value(&format!("import-job-document:{doc_id}"), &json!(doc_id));

    let mut doc_summary = json!({
        "id": doc_id,
        "key": doc_id,
        "title": title,
        "translatedTitle": "",
        "authors": authors,
        "year": year,
        "venue": venue,
        "doi": doi,
        "url": url,
        "status": "queue",
        "format": fmt_str,
        "hasPdf": true,
        "pdfPath": dest.display().to_string(),
        "addedAt": now,
        "updatedAt": now,
    });
    if let Some(sp) = source_path_hint {
        doc_summary["sourcePath"] = json!(sp);
    }
    json!({
        "name": filename,
        "existing": false,
        "document": doc_summary,
    })
}

pub(crate) fn import_bytes_into_library(
    state: &AppState,
    filename: &str,
    bytes: &[u8],
    hint: Option<&Value>,
) -> Value {
    let res = import_single_file_sync(state, filename, bytes, hint);
    if res.get("error").is_none() {
        state.publish_sse(
            "library.updated",
            json!({
                "source": "mail_or_agent",
                "document": res.get("document").cloned().unwrap_or(Value::Null),
                "existing": res.get("existing").and_then(|v| v.as_bool()).unwrap_or(false),
                "at": now_iso(),
            }),
        );
    }
    res
}

fn extract_epub_text_sections(bytes: &[u8]) -> Vec<(String, String)> {
    let cursor = std::io::Cursor::new(bytes);
    let Ok(mut archive) = zip::ZipArchive::new(cursor) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for i in 0..archive.len() {
        let Ok(mut file) = archive.by_index(i) else { continue };
        let name = file.name().to_lowercase();
        if !(name.ends_with(".xhtml") || name.ends_with(".html") || name.ends_with(".htm")) {
            continue;
        }
        let mut raw = String::new();
        if file.read_to_string(&mut raw).is_err() {
            continue;
        }
        // 简单去除 HTML 标签提取纯文本章节
        let mut plain = String::with_capacity(raw.len() / 2);
        let mut in_tag = false;
        for ch in raw.chars() {
            match ch {
                '<' => in_tag = true,
                '>' => {
                    in_tag = false;
                    plain.push(' ');
                }
                _ if !in_tag => plain.push(ch),
                _ => {}
            }
        }
        let cleaned = plain.split_whitespace().collect::<Vec<_>>().join(" ");
        if cleaned.len() >= 10 {
            let sec_title = std::path::Path::new(file.name())
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Chapter")
                .to_string();
            out.push((sec_title, cleaned));
        }
    }
    out
}

/// 与原版 Go `runLocalPDFImport` 完全一致的 PDF 异步导入流水线：
/// 1. `doc-<sha256[:16]>` 确定性编号，命中书库时直接复用；
/// 2. `localOnly: true` 时仅本地落库不走 OCR/AI；
/// 3. 默认走 LeePDF `provider-case`（OCR + `document.v1.json` 归一化）-> 入库 -> 后台启动
///    `run_lee_translation_with_policy`（`translate-only` + 并发逐页 `LeePDF` 排版 + `AssemblePages`）。
async fn import_single_file_async(
    state: Arc<AppState>,
    filename: String,
    bytes: Vec<u8>,
    hint: Option<Value>,
    sse_tx: Option<tokio::sync::mpsc::Sender<Result<Event, Infallible>>>,
    file_idx: usize,
    total_files: usize,
) -> Value {
    let is_pdf = bytes.starts_with(b"%PDF") || DocumentFormat::infer_from_name(&filename) == DocumentFormat::Pdf;
    let local_only = hint
        .as_ref()
        .and_then(|h| h.get("localOnly"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if !is_pdf || local_only {
        let st_c = state.clone();
        let fn_c = filename.clone();
        return tokio::task::spawn_blocking(move || {
            import_single_file_sync(&st_c, &fn_c, &bytes, hint.as_ref())
        })
        .await
        .unwrap_or_else(|e| {
            json!({
                "name": filename,
                "existing": false,
                "error": format!("导入线程异常: {e}"),
            })
        });
    }

    let file_hash = sha256_bytes_hex(&bytes);
    let doc_id = format!("doc-{}", &file_hash[..32.min(file_hash.len())]);

    // 先检查确定性 doc_id 或哈希是否已在书库中
    if let Some(existing_doc) = find_existing_doc_by_hash(&state, &file_hash).or_else(|| {
        let lib_dir = state.cfg.library_dir();
        let row = {
            let conn = state.db_lock().ok()?;
            conn.query_row(
                "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title
                 FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![doc_id],
                RawDocRow::from_row,
            )
            .optional()
            .ok()
            .flatten()?
        };
        let has_pdf = (!row.pdf_path.is_empty() && std::path::Path::new(&row.pdf_path).is_file())
            || (!row.format.is_empty()
                && row.format != "pdf"
                && lib_dir.join(format!("{}.{}", row.key, row.format)).is_file());
        Some(row.into_json(has_pdf))
    }) {
        return json!({
            "name": filename,
            "existing": true,
            "document": existing_doc,
        });
    }

    // 检查 LeePDF 运行时；若运行时就绪则严格走与 Go 一模一样的 OCR -> 后台翻译排版流程
    let lee_rt = crate::lee_pipeline::probe_lee_runtime(&state.cfg.data_root);
    if !lee_rt.python_ready || lee_rt.backend_root.is_empty() {
        let st_c = state.clone();
        let fn_c = filename.clone();
        return tokio::task::spawn_blocking(move || {
            import_single_file_sync(&st_c, &fn_c, &bytes, hint.as_ref())
        })
        .await
        .unwrap_or_else(|e| {
            json!({
                "name": filename,
                "existing": false,
                "error": format!("导入线程异常: {e}"),
            })
        });
    }

    let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Ok(mut map) = state.job_cancels.lock() {
        map.insert(doc_id.clone(), cancel_flag.clone());
    }
    crate::lee_pipeline::begin_import_job(&state, &doc_id, &filename, 0);
    if let Some(tx) = sse_tx.as_ref() {
        let _ = tx
            .send(Ok(Event::default().data(
                json!({
                    "progress": {
                        "stage": "ocr",
                        "message": format!("Lee 正在识别并处理《{filename}》"),
                        "name": filename,
                        "file": file_idx + 1,
                        "files": total_files,
                        "completed": file_idx,
                        "total": total_files,
                        "jobKey": doc_id,
                    }
                })
                .to_string(),
            )))
            .await;
    }

    let layout_doc = match crate::lee_pipeline::run_lee_pdf_import(
        &state,
        &doc_id,
        &filename,
        &bytes,
        &cancel_flag,
        false,
    )
    .await
    {
        Ok(doc) => doc,
        Err(e) => {
            let cancelled = cancel_flag.load(std::sync::atomic::Ordering::Relaxed);
            let status = if cancelled { "cancelled" } else { "failed" };
            let msg = if cancelled {
                "已取消".to_string()
            } else {
                e.to_string()
            };
            crate::lee_pipeline::finish_import_job(&state, &doc_id, status, &msg);
            if let Ok(mut map) = state.job_cancels.lock() {
                map.remove(&doc_id);
            }
            return json!({
                "name": filename,
                "existing": false,
                "error": msg,
            });
        }
    };

    let lib_dir = state.cfg.library_dir();
    if let Err(e) = std::fs::create_dir_all(&lib_dir) {
        crate::lee_pipeline::finish_import_job(&state, &doc_id, "failed", &format!("创建书库目录失败: {e}"));
        if let Ok(mut map) = state.job_cancels.lock() {
            map.remove(&doc_id);
        }
        return json!({ "name": filename, "existing": false, "error": format!("创建书库目录失败: {e}") });
    }
    let dest = lib_dir.join(format!("{doc_id}.pdf"));
    if let Err(e) = std::fs::write(&dest, &bytes) {
        crate::lee_pipeline::finish_import_job(&state, &doc_id, "failed", &format!("保存 PDF 失败: {e}"));
        if let Ok(mut map) = state.job_cancels.lock() {
            map.remove(&doc_id);
        }
        return json!({ "name": filename, "existing": false, "error": format!("保存 PDF 失败: {e}") });
    }
    state.invalidate_library_pdf_cache();

    // 优先取 OCR 第 1 页 title 块，否则取 hint.title 或文件名
    let ocr_title = layout_doc
        .pages
        .first()
        .and_then(|p| p.blocks.iter().find(|b| b.kind == "title" && !b.text.trim().is_empty()))
        .map(|b| b.text.trim().to_string());
    let hint_title = hint
        .as_ref()
        .and_then(|h| h.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let fallback_title = std::path::Path::new(&filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .replace(['_', '-'], " ")
        .trim()
        .to_string();
    let title = hint_title
        .or(ocr_title)
        .unwrap_or_else(|| if fallback_title.is_empty() { filename.clone() } else { fallback_title });

    let mut authors: Vec<String> = hint
        .as_ref()
        .and_then(|h| h.get("authors"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    if authors.is_empty() {
        if let Some(a) = hint
            .as_ref()
            .and_then(|h| h.get("author"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            authors.push(a.to_string());
        }
    }
    let year: Option<i64> = hint
        .as_ref()
        .and_then(|h| h.get("year"))
        .and_then(|v| v.as_i64())
        .filter(|y| *y > 1900)
        .or_else(|| infer_year_from_name(&filename));
    let venue = hint
        .as_ref()
        .and_then(|h| h.get("venue"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let doi = hint
        .as_ref()
        .and_then(|h| h.get("doi"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let url = hint
        .as_ref()
        .and_then(|h| h.get("source"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let now = now_iso();
    let authors_json = serde_json::to_string(&authors).unwrap_or_else(|_| "[]".into());
    let raw_meta = json!({
        "fileSha256": file_hash,
        "originalName": filename,
        "source": url,
    })
    .to_string();

    if let Ok(conn) = state.db_lock() {
        if let Err(e) = conn.execute(
            "INSERT INTO documents(id, key, title, translated_title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, raw_json, format)
             VALUES(?1, ?1, ?2, '', ?3, ?4, ?5, ?6, ?7, 'queue', ?8, ?9, ?9, ?10, 'pdf')",
            params![doc_id, title, authors_json, year, venue, doi, url, dest.display().to_string(), now, raw_meta],
        ) {
            crate::lee_pipeline::finish_import_job(&state, &doc_id, "failed", &format!("写入书库数据库失败: {e}"));
            if let Ok(mut map) = state.job_cancels.lock() {
                map.remove(&doc_id);
            }
            return json!({ "name": filename, "existing": false, "error": format!("写入书库数据库失败: {e}") });
        }
    }
    if let Err(e) = crate::lee_pipeline::persist_layout_and_pages(&state, &doc_id, &layout_doc) {
        crate::lee_pipeline::finish_import_job(&state, &doc_id, "failed", &format!("保存 OCR 版面失败: {e}"));
        if let Ok(mut map) = state.job_cancels.lock() {
            map.remove(&doc_id);
        }
        return json!({ "name": filename, "existing": false, "error": format!("保存 OCR 版面失败: {e}") });
    }

    crate::lee_pipeline::link_import_job_document(&state, &doc_id, &doc_id);
    crate::lee_pipeline::job_stage(&state, &doc_id, "memory", "done", "原文与 OCR 段落已入库", 1, 1);

    // 与 Go `publications.go:474-477` 一致：原文立刻可读，全文翻译与逐页排版在后台异步进行
    let st_bg = state.clone();
    let jk_bg = doc_id.clone();
    let dk_bg = doc_id.clone();
    let fn_bg = filename.clone();
    let pages_bg = layout_doc.pages;
    tokio::spawn(async move {
        crate::lee_pipeline::run_lee_translation_with_policy(
            st_bg,
            jk_bg,
            dk_bg,
            fn_bg,
            pages_bg,
            false,
            "reuse_completed",
            cancel_flag,
        )
        .await;
    });

    let doc_summary = json!({
        "id": doc_id,
        "key": doc_id,
        "title": title,
        "translatedTitle": "",
        "authors": authors,
        "year": year,
        "venue": venue,
        "doi": doi,
        "url": url,
        "status": "queue",
        "format": "pdf",
        "hasPdf": true,
        "pdfPath": dest.display().to_string(),
        "addedAt": now,
        "updatedAt": now,
    });
    json!({
        "name": filename,
        "existing": false,
        "document": doc_summary,
        "jobKey": doc_id,
    })
}

pub async fn upload_publications(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Response {
    let wants_sse = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.contains("text/event-stream"))
        .unwrap_or(false);

    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut hints: Vec<Value> = Vec::new();

    while let Ok(Some(field)) = multipart.next_field().await {
        let field_name = field.name().unwrap_or("").to_string();
        let file_name = field.file_name().map(|s| s.to_string());
        if field_name == "metadata" && file_name.is_none() {
            if let Ok(txt) = field.text().await {
                if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&txt) {
                    hints = arr;
                }
            }
            continue;
        }
        let fname = match file_name {
            Some(f) if !f.trim().is_empty() => f,
            _ if field_name == "files" || field_name == "file" => "document.pdf".to_string(),
            _ => continue,
        };
        let Ok(bytes) = field.bytes().await else {
            continue;
        };
        if bytes.is_empty() {
            continue;
        }
        files.push((fname, bytes.to_vec()));
    }

    if files.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "未收到要导入的文件").into_response();
    }

    if wants_sse {
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(32);
        let state_bg = state.clone();
        tokio::spawn(async move {
            let total_files = files.len();
            let mut results = Vec::with_capacity(total_files);
            for (idx, (fname, bytes)) in files.into_iter().enumerate() {
                let hint = hints.get(idx).cloned();
                let item = import_single_file_async(
                    state_bg.clone(),
                    fname.clone(),
                    bytes,
                    hint,
                    Some(tx.clone()),
                    idx,
                    total_files,
                )
                .await;
                let job_key = item
                    .get("jobKey")
                    .or_else(|| item.get("document").and_then(|d| d.get("key")))
                    .and_then(|k| k.as_str())
                    .unwrap_or("")
                    .to_string();
                let has_err = item.get("error").and_then(|e| e.as_str()).is_some();
                if !has_err {
                    if let Some(dk) = item
                        .get("document")
                        .and_then(|d| d.get("key"))
                        .and_then(|k| k.as_str())
                    {
                        crate::routes::automation_ecosystem::trigger_document_automation(
                            state_bg.clone(),
                            "on_import_pdf",
                            dk.to_string(),
                        );
                    }
                }
                let _ = tx
                    .send(Ok(Event::default().data(
                        json!({
                            "progress": {
                                "stage": if has_err { "failed" } else { "saving" },
                                "message": if has_err {
                                    "导入失败"
                                } else {
                                    "原文与 OCR 段落已入库，可立即阅读；全文翻译在后台继续"
                                },
                                "name": fname,
                                "file": idx + 1,
                                "files": total_files,
                                "completed": idx + 1,
                                "total": total_files,
                                "jobKey": job_key,
                            }
                        })
                        .to_string(),
                    )))
                    .await;
                results.push(item);
            }
            let _ = tx
                .send(Ok(Event::default().data(
                    json!({ "results": results }).to_string(),
                )))
                .await;
        });
        return Sse::new(ReceiverStream::new(rx))
            .keep_alive(KeepAlive::default())
            .into_response();
    }

    let total_files = files.len();
    let mut results = Vec::with_capacity(total_files);
    for (idx, (fname, bytes)) in files.into_iter().enumerate() {
        let hint = hints.get(idx).cloned();
        let item = import_single_file_async(
            state.clone(),
            fname,
            bytes,
            hint,
            None,
            idx,
            total_files,
        )
        .await;
        results.push(item);
    }

    let docs: Vec<Value> = results
        .iter()
        .filter_map(|r| r.get("document").cloned())
        .collect();
    Json(json!({
        "results": results,
        "documents": docs,
        "imported": docs.len(),
        "total": results.len(),
    }))
    .into_response()
}

pub(crate) fn extract_pdf_pages(bytes: &[u8]) -> Vec<String> {
    let Ok(doc) = lopdf::Document::load_mem(bytes) else {
        return vec![];
    };
    let page_map = doc.get_pages();
    let mut nums: Vec<u32> = page_map.keys().copied().collect();
    nums.sort();
    nums.into_iter()
        .map(|n| doc.extract_text(&[n]).unwrap_or_default().trim().to_string())
        .collect()
}


fn decode_percent_uri_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push(((a << 4) | b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

/// 解析用户或智能体传入的本机文件/目录路径：支持去除首尾引号、`file://` URI、`~/` 家目录展开及工作区相对路径。
pub fn expand_user_and_base_path(
    raw: &str,
    base_dir: Option<&std::path::Path>,
) -> std::path::PathBuf {
    let mut s = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'' || c == '`')
        .trim()
        .to_string();
    if let Some(rest) = s.strip_prefix("file://localhost") {
        s = decode_percent_uri_path(rest);
    } else if let Some(rest) = s.strip_prefix("file://") {
        let decoded = decode_percent_uri_path(rest);
        // Windows file:///C:/... -> C:/...
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' && (bytes[1] as char).is_ascii_alphabetic() {
            s = decoded[1..].to_string();
        } else {
            s = decoded;
        }
    }
    if s == "~" || s.starts_with("~/") || s.starts_with("~\\") {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            let mut hp = std::path::PathBuf::from(home);
            if s.len() > 2 {
                hp.push(&s[2..]);
            }
            return hp;
        }
    }
    let p = std::path::PathBuf::from(&s);
    if p.is_relative() {
        if let Some(wd) = base_dir {
            let candidate = wd.join(&p);
            if candidate.exists() {
                return candidate;
            }
        }
    }
    p
}

fn is_supported_local_publication_path(path: &std::path::Path) -> bool {
    let Some(file_ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let low = str::to_ascii_lowercase(file_ext);
    matches!(low.as_str(), "pdf" | "epub" | "md" | "markdown" | "mdown" | "mkd" | "txt")
}

fn collect_local_publication_files(
    target: &std::path::Path,
    recursive: bool,
    max_files: usize,
    out: &mut Vec<std::path::PathBuf>,
) {
    if out.len() >= max_files {
        return;
    }
    if target.is_file() {
        out.push(target.to_path_buf());
        return;
    }
    if !target.is_dir() {
        return;
    }
    let Ok(rd) = std::fs::read_dir(target) else {
        return;
    };
    let mut entries: Vec<std::path::PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| !n.starts_with('.'))
                .unwrap_or(false)
        })
        .collect();
    entries.sort();
    for entry in entries {
        if out.len() >= max_files {
            break;
        }
        let Ok(ft) = std::fs::symlink_metadata(&entry).map(|m| m.file_type()) else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_file() && is_supported_local_publication_path(&entry) {
            out.push(entry);
        } else if ft.is_dir() && recursive {
            collect_local_publication_files(&entry, true, max_files, out);
        }
    }
}

/// 为刚导入（或命中已存在）的文献同步更新书架分类、标签、星标，并自动从回收站恢复软删除标记。
pub fn apply_import_meta_patch(
    state: &AppState,
    doc_key: &str,
    categories: &[String],
    tags: &[String],
    favorite: Option<bool>,
    unmark_deleted: bool,
) {
    if doc_key.trim().is_empty() {
        return;
    }
    let clean_cats: Vec<String> = categories
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let clean_tags: Vec<String> = tags
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    if !clean_cats.is_empty() {
        let mut all_cats = state
            .load_app_state_value("library.categories")
            .ok()
            .flatten()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let mut cats_changed = false;
        for c in &clean_cats {
            let exists = all_cats.iter().any(|item| {
                item.get("name")
                    .and_then(|v| v.as_str())
                    .map(|n| n.eq_ignore_ascii_case(c))
                    .unwrap_or(false)
            });
            if !exists {
                all_cats.push(json!({
                    "name": c,
                    "color": "blue",
                    "createdAt": now_iso(),
                }));
                cats_changed = true;
            }
        }
        if cats_changed {
            let _ = state.save_app_state_value("library.categories", &Value::Array(all_cats));
        }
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
    let mut changed = false;
    if let Some(obj) = entry.as_object_mut() {
        if unmark_deleted && obj.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
            obj.insert("deleted".into(), json!(false));
            changed = true;
        }
        if let Some(fav) = favorite {
            obj.insert("favorite".into(), json!(fav));
            changed = true;
        }
        if !clean_cats.is_empty() {
            let mut cur: Vec<String> = obj
                .get("categories")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            for c in clean_cats {
                if !cur.iter().any(|x| x == &c) {
                    cur.push(c);
                }
            }
            obj.insert("categories".into(), json!(cur));
            changed = true;
        }
        if !clean_tags.is_empty() {
            let mut cur: Vec<String> = obj
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            for t in clean_tags {
                if !cur.iter().any(|x| x == &t) {
                    cur.push(t);
                }
            }
            obj.insert("tags".into(), json!(cur));
            changed = true;
        }
        if changed {
            obj.insert("key".into(), json!(doc_key));
            obj.insert("updatedAt".into(), json!(now_iso()));
        }
    }
    if changed {
        let all = Value::Object(map.into_iter().collect());
        let _ = state.save_app_state_value("documents.meta", &all);
    }
}

/// 从本机文件或文件夹批量导入 `.pdf` / `.epub` 文献到 ReadX 书库（供 `/v1/import/local` 与 Lab 智能体工具共用）。
pub async fn import_local_paths_into_library(
    state: Arc<AppState>,
    body: &Value,
    default_base_dir: Option<&std::path::Path>,
) -> Result<Value, String> {
    const MAX_FILES_PER_BATCH: usize = 50;
    const MAX_SINGLE_FILE_BYTES: u64 = 150 * 1024 * 1024;

    let mut raw_inputs: Vec<String> = Vec::new();
    for key in ["path", "filePath", "directory", "dir"] {
        if let Some(s) = body.get(key).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            if !raw_inputs.iter().any(|x| x == s) {
                raw_inputs.push(s.to_string());
            }
        }
    }
    if let Some(arr) = body.get("paths").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if !raw_inputs.iter().any(|x| x == s) {
                    raw_inputs.push(s.to_string());
                }
            }
        }
    }
    if raw_inputs.is_empty() {
        return Err("请提供要导入的本地文件或文件夹路径（path 或 paths）".into());
    }

    let explicit_base = body
        .get("workDir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from);
    let base_ref = explicit_base.as_deref().or(default_base_dir);
    let recursive = body.get("recursive").and_then(|v| v.as_bool()).unwrap_or(false);
    let local_only = body.get("localOnly").and_then(|v| v.as_bool()).unwrap_or(false);
    let categories: Vec<String> = body
        .get("categories")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let tags: Vec<String> = body
        .get("tags")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let favorite = body.get("favorite").and_then(|v| v.as_bool());

    let mut candidate_files: Vec<std::path::PathBuf> = Vec::new();
    let mut precheck_errors: Vec<Value> = Vec::new();

    for raw in &raw_inputs {
        let resolved = expand_user_and_base_path(raw, base_ref);
        if !resolved.exists() {
            precheck_errors.push(json!({
                "path": raw,
                "resolvedPath": resolved.display().to_string(),
                "error": format!("本地路径不存在: {}", resolved.display()),
            }));
            continue;
        }
        if resolved.is_file() {
            if !is_supported_local_publication_path(&resolved) {
                // 允许无后缀但头部为 %PDF 的本地文件
                let is_pdf_magic = std::fs::File::open(&resolved)
                    .and_then(|mut f| {
                        let mut head = [0u8; 4];
                        let n = f.read(&mut head)?;
                        Ok(n == 4 && &head == b"%PDF")
                    })
                    .unwrap_or(false);
                if !is_pdf_magic {
                    precheck_errors.push(json!({
                        "path": raw,
                        "resolvedPath": resolved.display().to_string(),
                        "error": "仅支持导入本地 .pdf 或 .epub 文献文件",
                    }));
                    continue;
                }
            }
            if !candidate_files.iter().any(|p| p == &resolved) && candidate_files.len() < MAX_FILES_PER_BATCH {
                candidate_files.push(resolved);
            }
        } else if resolved.is_dir() {
            let before = candidate_files.len();
            collect_local_publication_files(&resolved, recursive, MAX_FILES_PER_BATCH, &mut candidate_files);
            if candidate_files.len() == before {
                precheck_errors.push(json!({
                    "path": raw,
                    "resolvedPath": resolved.display().to_string(),
                    "error": if recursive {
                        "该目录及其子目录下未找到 .pdf 或 .epub 文献"
                    } else {
                        "该目录下未找到 .pdf 或 .epub 文献（如需扫描子目录请传 recursive: true）"
                    },
                }));
            }
        }
    }

    if candidate_files.is_empty() {
        let first_err = precheck_errors
            .first()
            .and_then(|e| e.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("未找到可导入的本地 PDF / EPUB 文件");
        return Err(first_err.to_string());
    }

    let single_file_mode = candidate_files.len() == 1;
    let total_files = candidate_files.len();
    let mut results: Vec<Value> = precheck_errors;
    let mut imported_count = 0usize;
    let mut existing_count = 0usize;
    let mut docs_out: Vec<Value> = Vec::new();

    for (idx, file_path) in candidate_files.into_iter().enumerate() {
        let fname = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("paper.pdf")
            .to_string();
        let meta_fs = match std::fs::metadata(&file_path) {
            Ok(m) => m,
            Err(e) => {
                results.push(json!({
                    "name": fname,
                    "sourcePath": file_path.display().to_string(),
                    "existing": false,
                    "error": format!("读取文件属性失败: {e}"),
                }));
                continue;
            }
        };
        if meta_fs.len() == 0 {
            results.push(json!({
                "name": fname,
                "sourcePath": file_path.display().to_string(),
                "existing": false,
                "error": "文件为空（0 字节）",
            }));
            continue;
        }
        if meta_fs.len() > MAX_SINGLE_FILE_BYTES {
            results.push(json!({
                "name": fname,
                "sourcePath": file_path.display().to_string(),
                "existing": false,
                "error": "单个文献文件超过 150 MB 上限",
            }));
            continue;
        }
        let bytes = match std::fs::read(&file_path) {
            Ok(b) => b,
            Err(e) => {
                results.push(json!({
                    "name": fname,
                    "sourcePath": file_path.display().to_string(),
                    "existing": false,
                    "error": format!("读取本地文件失败: {e}"),
                }));
                continue;
            }
        };

        let mut hint_obj = serde_json::Map::new();
        hint_obj.insert("localOnly".into(), json!(local_only));
        if single_file_mode {
            for field in ["title", "authors", "author", "year", "venue", "doi", "source"] {
                if let Some(v) = body.get(field) {
                    if !v.is_null() {
                        hint_obj.insert(field.to_string(), v.clone());
                    }
                }
            }
        }
        let mut item = import_single_file_async(
            state.clone(),
            fname.clone(),
            bytes,
            Some(Value::Object(hint_obj)),
            None,
            idx,
            total_files,
        )
        .await;

        let has_err = item.get("error").and_then(|e| e.as_str()).is_some();
        if let Some(obj) = item.as_object_mut() {
            obj.insert("sourcePath".into(), json!(file_path.display().to_string()));
        }

        if !has_err {
            let is_existing = item.get("existing").and_then(|v| v.as_bool()).unwrap_or(false);
            if let Some(doc_val) = item.get("document").cloned() {
                if let Some(dk) = doc_val.get("key").and_then(|v| v.as_str()) {
                    apply_import_meta_patch(
                        &state,
                        dk,
                        &categories,
                        &tags,
                        favorite,
                        true,
                    );
                    if !is_existing {
                        imported_count += 1;
                        crate::routes::automation_ecosystem::trigger_document_automation(
                            state.clone(),
                            "on_import_pdf",
                            dk.to_string(),
                        );
                    } else {
                        existing_count += 1;
                    }
                    let page_cnt: i64 = state
                        .db_lock()
                        .ok()
                        .and_then(|conn| {
                            conn.query_row(
                                "SELECT COUNT(*) FROM document_pages WHERE document_id = ?1",
                                params![dk],
                                |r| r.get(0),
                            )
                            .ok()
                        })
                        .unwrap_or(0);
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("documentKey".into(), json!(dk));
                        obj.insert("pageCount".into(), json!(page_cnt));
                    }
                }
                docs_out.push(doc_val);
            }
        }
        results.push(item);
    }

    let failed_count = results
        .iter()
        .filter(|r| r.get("error").and_then(|e| e.as_str()).is_some())
        .count();

    if !docs_out.is_empty() {
        state.publish_sse(
            "library.updated",
            json!({
                "source": "local_import",
                "importedCount": imported_count,
                "existingCount": existing_count,
                "documents": docs_out,
                "at": now_iso(),
            }),
        );
    }

    Ok(json!({
        "ok": !docs_out.is_empty(),
        "imported": imported_count,
        "importedCount": imported_count,
        "existingCount": existing_count,
        "failedCount": failed_count,
        "total": results.len(),
        "documents": docs_out,
        "results": results,
    }))
}

/// POST /v1/import/local — 从本机文件路径或目录导入 PDF / EPUB 论文到 ReadX 文献库
pub async fn import_local_paths(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    match import_local_paths_into_library(state, &body, None).await {
        Ok(val) => Json(val).into_response(),
        Err(msg) => api_err(StatusCode::BAD_REQUEST, msg).into_response(),
    }
}

/// 分页读取 ReadX 文献库中单篇论文的元数据与正文内容（供 Lab 智能体 `read_library_paper` / `readx_read_paper` 调用）。
pub fn read_library_document_pages_for_agent(
    state: &AppState,
    key_or_title: &str,
    start_page: i64,
    end_page: i64,
    prefer_translated: bool,
) -> Result<Value, String> {
    let needle = key_or_title.trim();
    if needle.is_empty() {
        return Err("请传入要读取的文献 documentKey 或标题".into());
    }
    let conn = state.db_lock().map_err(|e| format!("数据库锁定失败: {e}"))?;
    let deleted_ids = crate::search_index::load_deleted_doc_ids(&conn);

    let exact_row: Option<RawDocRow> = conn
        .query_row(
            "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title
             FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![needle],
            RawDocRow::from_row,
        )
        .optional()
        .ok()
        .flatten();

    let matched = if let Some(r) = exact_row {
        Some(r)
    } else {
        let like_pat = format!("%{needle}%");
        conn.prepare(
            "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title
             FROM documents
             WHERE title = ?1 OR translated_title = ?1 OR title LIKE ?2 OR translated_title LIKE ?2
             ORDER BY CASE WHEN title = ?1 OR translated_title = ?1 THEN 0 ELSE 1 END, added_at DESC
             LIMIT 10",
        )
        .ok()
        .and_then(|mut s| {
            s.query_map(params![needle, like_pat], RawDocRow::from_row)
                .ok()
                .and_then(|rows| {
                    rows.flatten()
                        .find(|r| !deleted_ids.contains(&r.id) && !deleted_ids.contains(&r.key))
                })
        })
    };

    let Some(doc) = matched else {
        return Err(format!("文献库中未找到匹配的论文：{needle}（可先调用 search_library 查看已有文献，或调用 import_local_papers 从本地导入）"));
    };

    let doc_id = doc.id.clone();
    let total_pages: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM document_pages WHERE document_id = ?1",
            params![doc_id],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let sp = start_page.max(1);
    let ep = end_page.max(sp).min(sp + 9); // 单次最多返回 10 页，防止撑爆上下文

    let mut page_items: Vec<Value> = Vec::new();
    if total_pages > 0 {
        let mut stmt = conn
            .prepare(
                "SELECT p.page, p.text, COALESCE(tp.translated_text, '')
                 FROM document_pages p
                 LEFT JOIN translated_pages tp ON tp.document_id = p.document_id AND tp.page = p.page
                 WHERE p.document_id = ?1 AND p.page >= ?2 AND p.page <= ?3
                 ORDER BY p.page ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![doc_id, sp, ep], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for (pno, orig_txt, trans_txt) in rows.flatten() {
            let chosen = if prefer_translated && !trans_txt.trim().is_empty() {
                trans_txt.trim()
            } else {
                orig_txt.trim()
            };
            let clipped: String = chosen.chars().take(4200).collect();
            page_items.push(json!({
                "page": pno,
                "text": clipped,
                "truncated": chosen.chars().count() > 4200,
            }));
        }
    } else {
        // EPUB 章节兜底
        let total_secs: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM document_sections WHERE document_id = ?1",
                params![doc_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if total_secs > 0 {
            let mut stmt = conn
                .prepare(
                    "SELECT CASE WHEN ordinal >= 1 THEN ordinal ELSE ordinal + 1 END AS idx_1, title, text
                     FROM document_sections
                     WHERE document_id = ?1
                       AND (CASE WHEN ordinal >= 1 THEN ordinal ELSE ordinal + 1 END) >= ?2
                       AND (CASE WHEN ordinal >= 1 THEN ordinal ELSE ordinal + 1 END) <= ?3
                     ORDER BY ordinal ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![doc_id, sp, ep], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for (idx_1, sec_title, sec_text) in rows.flatten() {
                let clipped: String = sec_text.trim().chars().take(4200).collect();
                page_items.push(json!({
                    "page": idx_1,
                    "sectionTitle": sec_title,
                    "text": clipped,
                }));
            }
        }
    }

    let authors: Vec<String> = serde_json::from_str(&doc.authors_raw).unwrap_or_default();
    Ok(json!({
        "ok": true,
        "documentKey": doc.key,
        "title": doc.title,
        "translatedTitle": doc.translated_title,
        "authors": authors,
        "year": doc.year,
        "venue": doc.venue,
        "doi": doc.doi,
        "format": doc.format,
        "totalPages": total_pages,
        "startPage": sp,
        "endPage": ep,
        "hasMorePages": total_pages > ep,
        "pages": page_items,
    }))
}

pub async fn import_search_empty() -> impl IntoResponse {
    Json(json!({ "results": [], "total": 0 }))
}

pub async fn import_legacy(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let started = now_iso();
    let existing = state
        .db_lock()
        .ok()
        .and_then(|conn| {
            conn.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get::<_, i64>(0))
                .ok()
        })
        .unwrap_or(0);
    Json(json!({
        "documentsAdded": 0,
        "documentsUpdated": 0,
        "documentsUnchanged": existing,
        "pagesImported": 0,
        "pagesUnchanged": 0,
        "textCaches": 0,
        "readingsImported": 0,
        "warnings": ["直接调用 /v1/import 仅返回当前文库盘点；导入新文献请使用 /v1/import/local、/v1/import/files 或 /v1/import/url"],
        "startedAt": started,
        "finishedAt": now_iso(),
    }))
}

pub async fn documents_meta_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let map = load_meta_map(&state);
    let items: Vec<Value> = map
        .into_iter()
        .map(|(k, mut v)| {
            if let Some(obj) = v.as_object_mut() {
                obj.entry("key").or_insert_with(|| json!(k));
                obj.entry("favorite").or_insert_with(|| json!(false));
                obj.entry("tags").or_insert_with(|| json!([]));
                obj.entry("categories").or_insert_with(|| json!([]));
                obj.entry("deleted").or_insert_with(|| json!(false));
            }
            v
        })
        .collect();
    let total = items.len();
    Json(json!({ "meta": items, "total": total }))
}

pub async fn document_meta_patch(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut map = load_meta_map(&state);
    let entry = map.entry(key.clone()).or_insert_with(|| {
        json!({
            "key": key,
            "favorite": false,
            "tags": [],
            "categories": [],
            "deleted": false,
            "updatedAt": now_iso(),
        })
    });
    if let Some(obj) = entry.as_object_mut() {
        for field in ["favorite", "tags", "categories", "deleted"] {
            if let Some(v) = body.get(field) {
                if !v.is_null() {
                    obj.insert(field.to_string(), v.clone());
                }
            }
        }
        obj.insert("key".into(), json!(key));
        obj.insert("updatedAt".into(), json!(now_iso()));
    }
    let updated = map.get(&key).cloned().unwrap_or_else(|| json!({}));
    let all = Value::Object(map.into_iter().collect());
    let _ = state.save_app_state_value("documents.meta", &all);

    // 若同时传入书目字段（title / translatedTitle / authors / year / venue / doi / url），一并更新 documents 表
    let has_biblio = ["title", "translatedTitle", "translated_title", "authors", "year", "venue", "doi", "url"]
        .iter()
        .any(|f| body.get(*f).is_some());
    if has_biblio {
        if let Ok(doc_json) = update_document_fields_in_db(&state, &key, &body) {
            let mut merged = updated.as_object().cloned().unwrap_or_default();
            merged.insert("document".into(), doc_json);
            return Json(Value::Object(merged));
        }
    }
    state.publish_sse("library.updated", json!({ "key": key }));
    Json(updated)
}

pub async fn categories_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cats = state
        .load_app_state_value("library.categories")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let total = cats.len();
    Json(json!({ "categories": cats, "total": total }))
}

pub async fn categories_upsert(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if name.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "分类名不能为空").into_response();
    }
    let color = body.get("color").and_then(|v| v.as_str()).unwrap_or("slate").to_string();
    let mut cats = state
        .load_app_state_value("library.categories")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let mut updated = false;
    for item in &mut cats {
        if item.get("name").and_then(|v| v.as_str()) == Some(name.as_str()) {
            if let Some(obj) = item.as_object_mut() {
                obj.insert("color".into(), json!(color));
                if let Some(ord) = body.get("order") {
                    obj.insert("order".into(), ord.clone());
                }
            }
            updated = true;
            break;
        }
    }
    if !updated {
        let ord = body.get("order").and_then(|v| v.as_i64()).unwrap_or(cats.len() as i64);
        cats.push(json!({
            "id": format!("shelf-readx-{}", &Uuid::new_v4().simple().to_string()[..24]),
            "name": name,
            "color": color,
            "order": ord,
        }));
    }
    let val = Value::Array(cats.clone());
    let _ = state.save_app_state_value("library.categories", &val);
    Json(json!({ "categories": cats, "updated": updated })).into_response()
}

pub async fn category_delete(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let mut cats = state
        .load_app_state_value("library.categories")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    cats.retain(|c| c.get("name").and_then(|v| v.as_str()) != Some(name.as_str()));
    let val = Value::Array(cats.clone());
    let _ = state.save_app_state_value("library.categories", &val);
    Json(json!({ "categories": cats, "deleted": true }))
}

pub async fn tags_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let map = load_meta_map(&state);
    let mut set = HashSet::new();
    for item in map.values() {
        if let Some(arr) = item.get("tags").and_then(|v| v.as_array()) {
            for t in arr {
                if let Some(s) = t.as_str() {
                    if !s.trim().is_empty() {
                        set.insert(s.to_string());
                    }
                }
            }
        }
    }
    let mut tags: Vec<String> = set.into_iter().collect();
    tags.sort();
    let total = tags.len();
    Json(json!({ "tags": tags, "total": total }))
}

pub async fn trash_empty(
    State(state): State<Arc<AppState>>,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    let requested_keys: HashSet<String> = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| v.get("keys").and_then(|k| k.as_array()).cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let mut map = load_meta_map(&state);
    let deleted_keys: Vec<String> = map
        .iter()
        .filter(|(k, v)| {
            let is_trashed = v.get("deleted").and_then(|d| d.as_bool()).unwrap_or(false);
            is_trashed && (requested_keys.is_empty() || requested_keys.contains(*k))
        })
        .map(|(k, _)| k.clone())
        .collect();

    let lib_dir = state.cfg.library_dir();
    let mut copies_removed = 0usize;
    let mut files_to_remove: Vec<std::path::PathBuf> = Vec::new();
    let mut actually_deleted: Vec<String> = Vec::new();
    if let Ok(conn) = state.db_lock() {
        for k in &deleted_keys {
            let pdf_path = conn
                .query_row("SELECT pdf_path FROM documents WHERE id = ?1 OR key = ?1", params![k], |r| r.get::<_, String>(0))
                .optional()
                .ok()
                .flatten();
            if conn.execute_batch("BEGIN IMMEDIATE").is_err() {
                continue;
            }
            let db_ok = conn.execute("DELETE FROM document_pages WHERE document_id = ?1", params![k]).is_ok()
                && conn.execute("DELETE FROM document_sections WHERE document_id = ?1", params![k]).is_ok()
                && conn.execute("DELETE FROM readings WHERE document_id = ?1", params![k]).is_ok()
                && conn.execute("DELETE FROM annotations WHERE document_id = ?1", params![k]).is_ok()
                && conn.execute("DELETE FROM reading_locations WHERE document_id = ?1", params![k]).is_ok()
                && conn.execute("DELETE FROM translations WHERE document_id = ?1", params![k]).is_ok()
                && conn.execute("DELETE FROM documents WHERE id = ?1 OR key = ?1", params![k]).is_ok();
            if db_ok && conn.execute_batch("COMMIT").is_ok() {
                map.remove(k);
                actually_deleted.push(k.clone());
                if let Some(p_str) = pdf_path {
                    let p = std::path::PathBuf::from(&p_str);
                    if p.starts_with(&lib_dir) && p.is_file() {
                        files_to_remove.push(p);
                    }
                }
            } else {
                let _ = conn.execute_batch("ROLLBACK");
            }
        }
    }
    for p in files_to_remove {
        if std::fs::remove_file(&p).is_ok() {
            copies_removed += 1;
        }
    }
    let deleted_keys = actually_deleted;
    if copies_removed > 0 {
        state.invalidate_library_pdf_cache();
    }
    let _ = state.save_app_state_value("documents.meta", &Value::Object(map.into_iter().collect()));
    Json(json!({
        "deletedKeys": deleted_keys,
        "libraryCopiesRemoved": copies_removed,
        "originalFilesPreserved": true,
        "deleted": deleted_keys.len(),
        "keys": deleted_keys,
    }))
}

pub async fn fulltext_search(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let query = q.get("q").map(|s| s.trim().to_string()).unwrap_or_default();
    if query.chars().count() < 2 {
        return api_err(StatusCode::BAD_REQUEST, "搜索词至少 2 个字符").into_response();
    }
    let mode = q.get("mode").map(|s| s.as_str()).unwrap_or("phrase").to_string();
    let limit: usize = q.get("limit").and_then(|s| s.parse().ok()).unwrap_or(60).min(200);
    let lower_q = query.to_lowercase();
    let terms: Vec<String> = if mode == "terms" {
        lower_q.split_whitespace().map(|s| s.to_string()).collect()
    } else {
        vec![lower_q.clone()]
    };

    let st_bg = state.clone();
    let q_bg = query.clone();
    let lq_bg = lower_q.clone();
    let terms_bg = terms.clone();
    let res = tokio::task::spawn_blocking(move || {
        let mut hits = Vec::new();
        let mut matched_docs = HashSet::new();
        let mut indexed_docs = HashSet::new();
        let mut indexed_pages = 0usize;
        let mut total_docs = 0usize;

        let conn_owned = st_bg.open_read_conn().ok();
        let conn_guard = if conn_owned.is_none() {
            st_bg.db_lock().ok()
        } else {
            None
        };
        let conn_ref: Option<&rusqlite::Connection> = conn_owned
            .as_ref()
            .or_else(|| conn_guard.as_deref());

        if let Some(conn) = conn_ref {
            total_docs = conn
                .query_row("SELECT COUNT(*) FROM documents", [], |r| r.get::<_, i64>(0))
                .unwrap_or(0) as usize;
            indexed_pages = conn
                .query_row(
                    "SELECT COUNT(*) FROM document_pages WHERE text <> ''",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0) as usize;
            let indexed_doc_count = conn
                .query_row(
                    "SELECT COUNT(DISTINCT document_id) FROM document_pages WHERE text <> ''",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0) as usize;

            let deleted_ids = crate::search_index::load_deleted_doc_ids(conn);
            total_docs = total_docs.saturating_sub(deleted_ids.len());

            // 0) 优先尝试 CJK 双流分词 FTS5 + 多信号重排（移植自 GenOffice file-index）
            // 仅在只读探测发现缺失索引页时，通过可写连接做有界同步，绝不在只读连接上写库
            let mut still_syncing = false;
            if crate::search_index::cjk_index_needs_sync(conn) {
                if conn_guard.is_some() {
                    let _ = crate::search_index::sync_missing_cjk_pages_writable(conn, 800);
                } else if let Ok(wconn) = st_bg.db_lock() {
                    let _ = crate::search_index::sync_missing_cjk_pages_writable(&wconn, 800);
                }
                still_syncing = crate::search_index::cjk_index_needs_sync(conn);
            }

            let mut seen_pages: HashSet<(String, i64)> = HashSet::new();
            if let Some((cjk_hits, cjk_doc_count)) =
                crate::search_index::search_pages_cjk_fts(conn, &q_bg, limit)
            {
                if !still_syncing || cjk_hits.len() >= limit {
                    return (cjk_hits, cjk_doc_count, indexed_doc_count, indexed_pages, total_docs);
                }
                for item in cjk_hits {
                    if let (Some(k), Some(p)) = (
                        item.get("key").and_then(|v| v.as_str()),
                        item.get("page").and_then(|v| v.as_i64()),
                    ) {
                        seen_pages.insert((k.to_string(), p));
                        matched_docs.insert(k.to_string());
                    }
                    hits.push(item);
                }
            }

            // 1) 回退/补齐旧版 FTS5 倒排索引检索（当 CJK 索引仍在后台增量同步时合并未同步页）
            let parsed_q = crate::search_index::parse_search_query(&q_bg);
            let fts_query = terms_bg
                .iter()
                .filter(|t| !t.is_empty() && !t.starts_with('-'))
                .map(|t| format!("\"{}\"", t.trim_matches('"').replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(" ");
            let mut fts_rows: Vec<(String, String, i64, String, i64, String)> = Vec::new();
            if !fts_query.is_empty() {
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT p.document_id, d.title, COALESCE(d.year, 0), d.status, p.page, p.text
                     FROM document_pages_fts f
                     JOIN document_pages p ON p.rowid = f.rowid
                     JOIN documents d ON d.id = p.document_id
                     WHERE document_pages_fts MATCH ?1
                     LIMIT ?2",
                ) {
                    if let Ok(rows) = stmt.query_map(params![fts_query, (limit * 2) as i64], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, String>(5)?,
                        ))
                    }) {
                        fts_rows.extend(rows.flatten());
                    }
                }
            }

            // 2) FTS5 无命中（如 CJK 子串或旧库尚未重建 FTS）时回退 SQLite 过滤扫描
            let primary_inc = parsed_q
                .include
                .first()
                .map(|t| t.raw.as_str())
                .or_else(|| terms_bg.first().map(|s| s.as_str()))
                .unwrap_or(&lq_bg);
            let candidate_rows: Vec<(String, String, i64, String, i64, String)> = if !fts_rows.is_empty() {
                fts_rows
            } else if !primary_inc.is_empty() {
                let like_pat = format!("%{}%", primary_inc);
                let mut out = Vec::new();
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT p.document_id, d.title, COALESCE(d.year, 0), d.status, p.page, p.text
                     FROM document_pages p JOIN documents d ON d.id = p.document_id
                     WHERE length(p.text) > 0 AND lower(p.text) LIKE ?1
                     LIMIT ?2",
                ) {
                    if let Ok(rows) = stmt.query_map(params![like_pat, (limit * 4) as i64], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, String>(5)?,
                        ))
                    }) {
                        out.extend(rows.flatten());
                    }
                }
                out
            } else {
                Vec::new()
            };

            let needle = primary_inc;
            for (key, title, year, status, page, text) in candidate_rows {
                if deleted_ids.contains(&key) || !seen_pages.insert((key.clone(), page)) {
                    continue;
                }
                let low = text.to_lowercase();
                let low_title = title.to_lowercase();
                if !parsed_q.include.is_empty() {
                    if !parsed_q
                        .include
                        .iter()
                        .all(|t| low.contains(&t.raw) || low_title.contains(&t.raw))
                    {
                        continue;
                    }
                    if parsed_q
                        .exclude
                        .iter()
                        .any(|ex| low.contains(&ex.raw) || low_title.contains(&ex.raw))
                    {
                        continue;
                    }
                } else if !terms_bg.iter().all(|t| low.contains(t.as_str())) {
                    continue;
                }
                let count = if needle.is_empty() { 1 } else { low.matches(needle).count() };
                let (before, matched, after) = make_snippet(&text, needle);
                matched_docs.insert(key.clone());
                hits.push(json!({
                    "key": key,
                    "title": title,
                    "year": year,
                    "status": status,
                    "page": page,
                    "count": count,
                    "before": before,
                    "match": matched,
                    "after": after,
                }));
                if hits.len() >= limit {
                    break;
                }
            }
            for _ in 0..indexed_doc_count {
                indexed_docs.insert(String::new());
            }
            return (hits, matched_docs.len(), indexed_doc_count, indexed_pages, total_docs);
        }
        (hits, matched_docs.len(), indexed_docs.len(), indexed_pages, total_docs)
    })
    .await
    .unwrap_or_default();

    let (hits, matched_doc_count, indexed_doc_count, indexed_pages, total_docs) = res;
    let matches = hits.len();
    Json(json!({
        "query": query,
        "mode": mode,
        "engine": "sqlite-fts5",
        "hits": hits,
        "matches": matches,
        "documents": matched_doc_count,
        "truncated": matches >= limit,
        "coverage": {
            "indexedDocuments": indexed_doc_count,
            "totalDocuments": total_docs,
            "indexedPages": indexed_pages,
        }
    }))
    .into_response()
}

fn make_snippet(text: &str, lower_needle: &str) -> (String, String, String) {
    let chars: Vec<char> = text.chars().collect();
    let low_chars: Vec<char> = text.to_lowercase().chars().collect();
    let needle_chars: Vec<char> = lower_needle.chars().collect();
    if needle_chars.is_empty() || low_chars.len() < needle_chars.len() {
        return (String::new(), lower_needle.to_string(), String::new());
    }
    let pos = low_chars
        .windows(needle_chars.len())
        .position(|w| w == needle_chars.as_slice())
        .unwrap_or(0);
    let end = (pos + needle_chars.len()).min(chars.len());
    let b_start = pos.saturating_sub(40);
    let a_end = (end + 40).min(chars.len());
    let before: String = chars[b_start..pos].iter().collect();
    let matched: String = chars[pos..end].iter().collect();
    let after: String = chars[end..a_end].iter().collect();
    (before, matched, after)
}

pub async fn document_citations(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    if let Ok(Some(mut v)) = state.load_app_state_value(&format!("citation-network:{key}")) {
        if let Some(obj) = v.as_object_mut() {
            obj.entry("available").or_insert_with(|| json!(true));
            obj.entry("inLibrary").or_insert_with(|| json!([]));
            obj.entry("external").or_insert_with(|| json!([]));
            obj.entry("disclosure").or_insert_with(|| json!([]));
            obj.entry("counts").or_insert_with(|| {
                json!({ "references": 0, "resolvedReferences": 0, "citations": 0 })
            });
        }
        return Json(v);
    }
    Json(json!({
        "key": key,
        "available": false,
        "fromCache": false,
        "fetchedAt": "",
        "counts": {
            "references": 0,
            "resolvedReferences": 0,
            "citations": 0,
        },
        "inLibrary": [],
        "external": [],
        "references": [],
        "citations": [],
        "total": 0,
        "disclosure": ["该论文尚未拉取外部引文网络数据，可点击刷新后按 DOI / 标题向 OpenAlex 查询。"],
    }))
}

// ==================== Markdown & PDF 文档打开器与编辑器后端接口 ====================

fn normalize_display_fs_path(path: &std::path::Path) -> String {
    let raw = std::fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .display()
        .to_string();
    if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{stripped}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        String::from(stripped)
    } else {
        raw
    }
}

const ALLOWED_DOC_INPUT_EXTS: &[&str] = &["pdf", "epub", "md", "markdown", "mdown", "mkd", "txt"];
const ALLOWED_MD_OUTPUT_EXTS: &[&str] = &["md", "markdown", "mdown", "mkd", "txt"];
const ALLOWED_PDF_OUTPUT_EXTS: &[&str] = &["pdf"];

fn path_has_parent_traversal(path: &std::path::Path) -> bool {
    path.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

fn path_is_symlink(path: &std::path::Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

fn path_is_sensitive_location(path: &std::path::Path) -> bool {
    let lower = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    const SENSITIVE_SUBSTRINGS: &[&str] = &[
        "/.ssh/",
        "/.gnupg/",
        "/.aws/",
        "/.config/gcloud/",
        "/.kube/",
        "/.docker/",
    ];
    if SENSITIVE_SUBSTRINGS.iter().any(|s| lower.contains(s)) {
        return true;
    }
    const SYSTEM_PREFIXES: &[&str] = &["/etc/", "/system/", "/usr/", "/bin/", "/sbin/", "/private/etc/"];
    SYSTEM_PREFIXES.iter().any(|p| lower.starts_with(p))
}

fn validate_document_ext(path: &std::path::Path, allowed_exts: &[&str]) -> Result<(), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if ext.is_empty() || !allowed_exts.iter().any(|a| *a == ext) {
        return Err(format!(
            "不支持的文件类型（仅允许 {}）",
            allowed_exts.join(" / ")
        ));
    }
    Ok(())
}

fn validate_document_input_path(path: &std::path::Path, allowed_exts: &[&str]) -> Result<(), String> {
    if path.file_name().is_none() {
        return Err(String::from("无效的文件路径"));
    }
    if path_has_parent_traversal(path) {
        return Err(String::from("拒绝包含 .. 的路径"));
    }
    if path_is_symlink(path) {
        return Err(String::from("出于安全考虑，拒绝读取符号链接文件"));
    }
    if path_is_sensitive_location(path) {
        return Err(String::from("出于安全考虑，拒绝访问系统或凭证目录"));
    }
    validate_document_ext(path, allowed_exts)
}

fn validate_document_output_path(path: &std::path::Path, allowed_exts: &[&str]) -> Result<(), String> {
    if path.file_name().is_none() {
        return Err(String::from("无效的目标文件路径"));
    }
    if path_has_parent_traversal(path) {
        return Err(String::from("拒绝包含 .. 的目标路径"));
    }
    if path_is_symlink(path) {
        return Err(String::from("出于安全考虑，拒绝覆写符号链接目标"));
    }
    if path_is_sensitive_location(path) {
        return Err(String::from("出于安全考虑，拒绝写入系统或凭证目录"));
    }
    validate_document_ext(path, allowed_exts)
}

fn write_file_atomic(target: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    if path_is_symlink(target) {
        return Err(String::from("出于安全考虑，拒绝覆写符号链接目标"));
    }
    let parent = target.parent().filter(|p| !p.as_os_str().is_empty());
    if let Some(p) = parent {
        std::fs::create_dir_all(p).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("doc");
    let tmp_name = format!(".{file_name}.readx-tmp-{}", Uuid::new_v4().simple());
    let tmp_path = match parent {
        Some(p) => p.join(tmp_name),
        None => std::path::PathBuf::from(tmp_name),
    };
    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp_path)?;
        f.write_all(bytes)?;
        let _ = f.sync_all();
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("写入临时文件失败: {e}"));
    }
    if let Err(e) = std::fs::rename(&tmp_path, target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("原子替换目标文件失败: {e}"));
    }
    Ok(())
}

pub(crate) fn split_plain_or_markdown_blocks(fmt: &str, text: &str) -> Value {
    let mut blocks: Vec<Value> = Vec::new();
    let is_md = fmt.eq_ignore_ascii_case("md") || fmt.eq_ignore_ascii_case("markdown");
    if !is_md {
        for para in text.split("\n\n") {
            let trimmed = para.trim();
            if !trimmed.is_empty() {
                blocks.push(json!({ "kind": "paragraph", "text": trimmed }));
            }
        }
        if blocks.is_empty() && !text.trim().is_empty() {
            blocks.push(json!({ "kind": "paragraph", "text": text.trim() }));
        }
        return Value::Array(blocks);
    }

    let mut in_fence = false;
    let mut fence_lang = String::new();
    let mut fence_buf: Vec<String> = Vec::new();
    let mut para_buf: Vec<String> = Vec::new();

    let flush_para = |para_buf: &mut Vec<String>, blocks: &mut Vec<Value>| {
        if para_buf.is_empty() {
            return;
        }
        let joined = para_buf.join("\n").trim().to_string();
        para_buf.clear();
        if !joined.is_empty() {
            blocks.push(json!({ "kind": "paragraph", "text": joined }));
        }
    };

    for line in text.lines() {
        let trimmed_start = line.trim_start();
        if let Some(after_ticks) = trimmed_start.strip_prefix("```") {
            if in_fence {
                let code_text = fence_buf.join("\n");
                fence_buf.clear();
                blocks.push(json!({
                    "kind": "code",
                    "lang": fence_lang.trim(),
                    "text": code_text,
                }));
                fence_lang.clear();
                in_fence = false;
            } else {
                flush_para(&mut para_buf, &mut blocks);
                in_fence = true;
                fence_lang = String::from(after_ticks.trim());
            }
            continue;
        }
        if in_fence {
            fence_buf.push(String::from(line));
            continue;
        }

        if line.trim().is_empty() {
            flush_para(&mut para_buf, &mut blocks);
            continue;
        }

        let hashes = trimmed_start.chars().take_while(|&c| c == '#').count();
        if (1..=6).contains(&hashes) {
            let rest = &trimmed_start[hashes..];
            if rest.starts_with(' ') || rest.is_empty() {
                flush_para(&mut para_buf, &mut blocks);
                let h_txt = rest.trim();
                if !h_txt.is_empty() {
                    blocks.push(json!({
                        "kind": "heading",
                        "level": hashes,
                        "text": h_txt,
                    }));
                }
                continue;
            }
        }

        if let Some(q_rest) = trimmed_start.strip_prefix('>') {
            flush_para(&mut para_buf, &mut blocks);
            blocks.push(json!({
                "kind": "quote",
                "text": q_rest.trim(),
            }));
            continue;
        }

        para_buf.push(String::from(line));
    }

    if in_fence && !fence_buf.is_empty() {
        blocks.push(json!({
            "kind": "code",
            "lang": fence_lang.trim(),
            "text": fence_buf.join("\n"),
        }));
    }
    flush_para(&mut para_buf, &mut blocks);

    if blocks.is_empty() && !text.trim().is_empty() {
        blocks.push(json!({ "kind": "paragraph", "text": text.trim() }));
    }
    Value::Array(blocks)
}

pub(crate) fn split_text_document_into_sections(
    fallback_title: &str,
    fmt: &str,
    content: &str,
) -> Vec<(String, String, Value)> {
    let base_title = if fallback_title.trim().is_empty() {
        "未命名文档"
    } else {
        fallback_title.trim()
    };
    let is_md = fmt.eq_ignore_ascii_case("md") || fmt.eq_ignore_ascii_case("markdown");
    if !is_md {
        let blocks = split_plain_or_markdown_blocks(fmt, content);
        return vec![(String::from(base_title), String::from(content), blocks)];
    }

    let mut sections: Vec<(String, Vec<String>)> = Vec::new();
    let mut cur_title = String::from(base_title);
    let mut cur_lines: Vec<String> = Vec::new();
    let mut in_fence = false;

    for line in content.lines() {
        let ts = line.trim_start();
        if ts.starts_with("```") {
            in_fence = !in_fence;
            cur_lines.push(String::from(line));
            continue;
        }
        if !in_fence {
            let hashes = ts.chars().take_while(|&c| c == '#').count();
            if (1..=3).contains(&hashes) {
                let rest = &ts[hashes..];
                if rest.starts_with(' ') {
                    let heading_title = rest.trim();
                    if !heading_title.is_empty() {
                        if !cur_lines.iter().all(|l| l.trim().is_empty()) {
                            sections.push((cur_title, cur_lines));
                            cur_lines = Vec::new();
                        }
                        cur_title = String::from(heading_title);
                    }
                }
            }
        }
        cur_lines.push(String::from(line));
    }
    if !cur_lines.iter().all(|l| l.trim().is_empty()) || sections.is_empty() {
        sections.push((cur_title, cur_lines));
    }

    sections
        .into_iter()
        .map(|(sec_title, lines)| {
            let sec_text = lines.join("\n");
            let blocks = split_plain_or_markdown_blocks("md", &sec_text);
            (sec_title, sec_text, blocks)
        })
        .collect()
}

pub(crate) fn rebuild_text_document_sections(
    state: &AppState,
    doc_id: &str,
    doc_title: &str,
    fmt: &str,
    content: &str,
) -> Vec<Value> {
    let structured = split_text_document_into_sections(doc_title, fmt, content);
    let now = now_iso();
    let mut out_meta: Vec<Value> = Vec::with_capacity(structured.len());

    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "DELETE FROM document_sections WHERE document_id = ?1",
            params![doc_id],
        );
        let _ = conn.execute(
            "DELETE FROM document_pages WHERE document_id = ?1",
            params![doc_id],
        );
        let _ = conn.execute(
            "DELETE FROM document_pages_cjk_fts WHERE document_id = ?1",
            params![doc_id],
        );

        for (i, (sec_title, sec_text, blocks_val)) in structured.iter().enumerate() {
            let ord = (i + 1) as i64;
            let href = format!("section-{ord}");
            let blocks_raw = serde_json::to_string(blocks_val).unwrap_or_else(|_| String::from("[]"));
            let _ = conn.execute(
                "INSERT OR REPLACE INTO document_sections(document_id, ordinal, href, title, blocks_json, text)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                params![doc_id, ord, href, sec_title, blocks_raw, sec_text],
            );
            let h = sha256_hex(sec_text);
            let _ = conn.execute(
                "INSERT INTO document_pages(document_id, page, text, hash, updated_at)
                 VALUES(?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(document_id, page) DO UPDATE SET text = excluded.text, hash = excluded.hash, updated_at = excluded.updated_at",
                params![doc_id, ord, sec_text, h, now],
            );
            out_meta.push(json!({
                "index": ord,
                "href": href,
                "title": sec_title,
            }));
        }
        if !structured.is_empty() {
            let _ = crate::search_index::sync_missing_cjk_pages_writable(&conn, structured.len());
        }
    }
    out_meta
}

fn find_existing_doc_by_source_path(state: &AppState, clean_path: &str) -> Option<(RawDocRow, String)> {
    if clean_path.trim().is_empty() {
        return None;
    }
    let meta = load_meta_map(state);
    let conn = state.db_lock().ok()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title, COALESCE(raw_json, '{}')
             FROM documents
             WHERE json_extract(raw_json, '$.sourcePath') = ?1
             ORDER BY updated_at DESC, added_at DESC",
        )
        .ok()?;
    let rows = stmt
        .query_map(params![clean_path], |r| {
            Ok((
                RawDocRow::from_row(r)?,
                r.get::<_, String>(14).unwrap_or_default(),
            ))
        })
        .ok()?;
    for (row, raw_s) in rows.flatten() {
        let is_deleted = meta
            .get(&row.key)
            .and_then(|v| v.get("deleted"))
            .and_then(|d| d.as_bool())
            .unwrap_or(false);
        if is_deleted {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(&raw_s) {
            if v.get("sourcePath").and_then(|x| x.as_str()) == Some(clean_path) {
                return Some((row, raw_s));
            }
        }
    }
    None
}

/// 打开本机一个或多个 `.md` / `.markdown` / `.txt` / `.pdf` / `.epub` 文档，自动记录 `sourcePath` 以支持原地写回保存。
pub async fn open_local_documents_internal(
    state: Arc<AppState>,
    raw_paths: &[String],
    default_base_dir: Option<&std::path::Path>,
) -> Result<Value, String> {
    if raw_paths.is_empty() {
        return Err(String::from("请提供要打开的本地文档路径"));
    }

    let mut opened_docs: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let lib_dir = state.cfg.library_dir();
    let _ = std::fs::create_dir_all(&lib_dir);

    for raw in raw_paths {
        let resolved = expand_user_and_base_path(raw, default_base_dir);
        if let Err(msg) = validate_document_input_path(&resolved, ALLOWED_DOC_INPUT_EXTS) {
            errors.push(json!({
                "path": raw,
                "error": msg,
            }));
            continue;
        }
        if !resolved.is_file() {
            errors.push(json!({
                "path": raw,
                "error": format!("本地文件不存在: {}", resolved.display()),
            }));
            continue;
        }
        let clean_source = normalize_display_fs_path(&resolved);
        let fname = resolved
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("untitled.md")
            .to_string();

        let bytes = match std::fs::read(&resolved) {
            Ok(b) => b,
            Err(e) => {
                errors.push(json!({
                    "path": clean_source,
                    "error": format!("读取本地文件失败: {e}"),
                }));
                continue;
            }
        };

        let mut fmt = DocumentFormat::infer_from_name(&fname);
        if bytes.starts_with(b"%PDF") {
            fmt = DocumentFormat::Pdf;
        } else if let Some(fext) = resolved.extension().and_then(|e| e.to_str()) {
            let low = str::to_ascii_lowercase(fext);
            if matches!(low.as_str(), "md" | "markdown" | "mdown" | "mkd") {
                fmt = DocumentFormat::Md;
            } else if low == "txt" {
                fmt = DocumentFormat::Txt;
            } else if low == "epub" {
                fmt = DocumentFormat::Epub;
            }
        }
        let fmt_str = str::to_ascii_lowercase(fmt.badge());
        let file_hash = sha256_bytes_hex(&bytes);

        // 1. 优先复用已绑定同一 sourcePath 的文档条目；若外部磁盘文件已修改，自动同步刷新书库副本与索引
        if let Some((existing_row, raw_s)) = find_existing_doc_by_source_path(&state, &clean_source) {
            let mut raw_obj = serde_json::from_str::<Value>(&raw_s).unwrap_or_else(|_| json!({}));
            let prev_hash = raw_obj
                .get("fileSha256")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let now = now_iso();
            if prev_hash != file_hash {
                let target_lib_file = if !existing_row.pdf_path.is_empty() {
                    std::path::PathBuf::from(&existing_row.pdf_path)
                } else {
                    lib_dir.join(format!("{}.{fmt_str}", existing_row.key))
                };
                if target_lib_file != resolved {
                    if let Err(e) = write_file_atomic(&target_lib_file, &bytes) {
                        errors.push(json!({
                            "path": clean_source,
                            "error": format!("同步更新书库副本失败: {e}"),
                        }));
                        continue;
                    }
                }
                state.invalidate_library_pdf_cache();
                raw_obj["fileSha256"] = json!(file_hash);
                raw_obj["sourcePath"] = json!(clean_source);
                if let Ok(conn) = state.db_lock() {
                    let _ = conn.execute(
                        "UPDATE documents SET raw_json = ?1, updated_at = ?2, status = CASE WHEN status = 'queue' THEN 'reading' ELSE status END WHERE id = ?3",
                        params![raw_obj.to_string(), now, existing_row.id],
                    );
                }
                if fmt == DocumentFormat::Md || fmt == DocumentFormat::Txt {
                    let txt = String::from_utf8_lossy(&bytes).into_owned();
                    let _ = rebuild_text_document_sections(&state, &existing_row.id, &existing_row.title, &fmt_str, &txt);
                } else if fmt == DocumentFormat::Pdf {
                    let pgs = extract_pdf_pages(&bytes);
                    if let Ok(conn) = state.db_lock() {
                        let _ = conn.execute("DELETE FROM document_pages WHERE document_id = ?1", params![existing_row.id]);
                        let _ = conn.execute("DELETE FROM document_pages_cjk_fts WHERE document_id = ?1", params![existing_row.id]);
                        for (pi, ptxt) in pgs.iter().enumerate() {
                            let _ = conn.execute(
                                "INSERT INTO document_pages(document_id, page, text, hash, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)",
                                params![existing_row.id, (pi + 1) as i64, ptxt, sha256_hex(ptxt), now],
                            );
                        }
                        if !pgs.is_empty() {
                            let _ = crate::search_index::sync_missing_cjk_pages_writable(&conn, pgs.len());
                        }
                    }
                }
            }
            let mut doc_json = existing_row.into_json(true);
            doc_json["sourcePath"] = json!(clean_source);
            doc_json["updatedAt"] = json!(now);
            opened_docs.push(doc_json);
            continue;
        }

        // 2. 若按哈希命中已有文档，补绑 sourcePath 并返回
        if let Some(mut existing_doc) = find_existing_doc_by_hash(&state, &file_hash) {
            let doc_id = existing_doc
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !doc_id.is_empty() {
                if let Ok(conn) = state.db_lock() {
                    let cur_raw: String = conn
                        .query_row(
                            "SELECT COALESCE(raw_json, '{}') FROM documents WHERE id = ?1",
                            params![doc_id],
                            |r| r.get(0),
                        )
                        .unwrap_or_else(|_| String::from("{}"));
                    let mut raw_obj = serde_json::from_str::<Value>(&cur_raw).unwrap_or_else(|_| json!({}));
                    raw_obj["sourcePath"] = json!(clean_source);
                    let _ = conn.execute(
                        "UPDATE documents SET raw_json = ?1, status = CASE WHEN status = 'queue' THEN 'reading' ELSE status END WHERE id = ?2",
                        params![raw_obj.to_string(), doc_id],
                    );
                }
            }
            existing_doc["sourcePath"] = json!(clean_source);
            opened_docs.push(existing_doc);
            continue;
        }

        // 3. 全新打开：写入书库并绑定 sourcePath（Markdown / TXT 空文件同样允许直接打开编辑）
        let hint = json!({
            "sourcePath": clean_source,
            "localOnly": true,
        });
        let st_clone = state.clone();
        let fn_clone = fname.clone();
        let imported = tokio::task::spawn_blocking(move || {
            import_single_file_sync(&st_clone, &fn_clone, &bytes, Some(&hint))
        })
        .await
        .map_err(|e| format!("导入线程异常: {e}"))?;

        if let Some(err_msg) = imported.get("error").and_then(|v| v.as_str()) {
            errors.push(json!({ "path": clean_source, "error": err_msg }));
            continue;
        }
        if let Some(mut doc_val) = imported.get("document").cloned() {
            if let Some(did) = doc_val.get("id").and_then(|v| v.as_str()) {
                if let Ok(conn) = state.db_lock() {
                    let _ = conn.execute(
                        "UPDATE documents SET status = 'reading' WHERE id = ?1",
                        params![did],
                    );
                }
            }
            doc_val["status"] = json!("reading");
            doc_val["sourcePath"] = json!(clean_source);
            opened_docs.push(doc_val);
        }
    }

    if opened_docs.is_empty() {
        let first_err = errors
            .first()
            .and_then(|e| e.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("未能打开指定的本地文档");
        return Err(String::from(first_err));
    }

    let primary_id = opened_docs
        .first()
        .and_then(|d| d.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let primary_key = opened_docs
        .first()
        .and_then(|d| d.get("key"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    state.publish_sse(
        "library.updated",
        json!({
            "source": "open_local",
            "primaryId": primary_id,
            "primaryKey": primary_key,
            "at": now_iso(),
        }),
    );

    Ok(json!({
        "ok": true,
        "documents": opened_docs,
        "primaryId": primary_id,
        "primaryKey": primary_key,
        "errors": errors,
    }))
}

/// `POST /v1/documents/open-local` — 直接打开本地 `.md` / `.pdf` / `.epub` 文件进入阅读与编辑模式。
pub async fn open_local_documents(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let mut raw_paths: Vec<String> = Vec::new();
    for field in ["path", "filePath"] {
        if let Some(s) = body.get(field).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            if !raw_paths.iter().any(|x| x == s) {
                raw_paths.push(String::from(s));
            }
        }
    }
    if let Some(arr) = body.get("paths").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                if !raw_paths.iter().any(|x| x == s) {
                    raw_paths.push(String::from(s));
                }
            }
        }
    }
    match open_local_documents_internal(state, &raw_paths, None).await {
        Ok(val) => Json(val).into_response(),
        Err(msg) => api_err(StatusCode::BAD_REQUEST, msg).into_response(),
    }
}

fn infer_markdown_h1_title(content: &str) -> Option<String> {
    let mut in_fence = false;
    for line in content.lines() {
        let ts = line.trim_start();
        if ts.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if !in_fence {
            if let Some(rest) = ts.strip_prefix("# ") {
                let cleaned = rest.trim();
                if !cleaned.is_empty() {
                    return Some(String::from(cleaned));
                }
            }
        }
    }
    None
}

/// `POST /v1/documents/markdown/new` — 新建一篇 Markdown 文档并立即进入编辑器（可选绑定本地保存路径）。
pub async fn create_markdown_document(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let req_title = body
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let save_path_raw = body
        .get("savePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let default_title = if let Some(ref sp) = save_path_raw {
        std::path::Path::new(sp)
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.trim().is_empty())
            .map(String::from)
            .unwrap_or_else(|| String::from("未命名笔记"))
    } else {
        format!("新建笔记 {}", &now_iso()[..10])
    };
    let title = req_title.unwrap_or(default_title);
    let initial_content = body
        .get("content")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| format!("# {title}\n\n在此开始编写 Markdown 笔记、文献总结或公式推导……\n"));

    let mut clean_save_path: Option<String> = None;
    if let Some(ref raw_sp) = save_path_raw {
        let mut target = expand_user_and_base_path(raw_sp, None);
        if target.extension().is_none() {
            target.set_extension("md");
        }
        if let Err(msg) = validate_document_output_path(&target, ALLOWED_MD_OUTPUT_EXTS) {
            return api_err(StatusCode::BAD_REQUEST, msg).into_response();
        }
        if let Err(e) = write_file_atomic(&target, initial_content.as_bytes()) {
            return api_err(StatusCode::BAD_REQUEST, format!("写入本地 Markdown 文件失败: {e}")).into_response();
        }
        clean_save_path = Some(normalize_display_fs_path(&target));
    }

    let lib_dir = state.cfg.library_dir();
    if let Err(e) = std::fs::create_dir_all(&lib_dir) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("创建书库目录失败: {e}")).into_response();
    }

    let doc_id = format!("doc-{}", Uuid::new_v4().simple());
    let dest = lib_dir.join(format!("{doc_id}.md"));
    if let Err(e) = write_file_atomic(&dest, initial_content.as_bytes()) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入书库 Markdown 失败: {e}")).into_response();
    }
    state.invalidate_library_pdf_cache();

    let now = now_iso();
    let file_hash = sha256_bytes_hex(initial_content.as_bytes());
    let mut raw_meta_obj = json!({
        "fileSha256": file_hash,
        "originalName": format!("{title}.md"),
        "source": "local_editor",
    });
    if let Some(ref sp) = clean_save_path {
        raw_meta_obj["sourcePath"] = json!(sp);
    }

    if let Ok(conn) = state.db_lock() {
        if let Err(e) = conn.execute(
            "INSERT INTO documents(id, key, title, translated_title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, raw_json, format)
             VALUES(?1, ?1, ?2, '', '[]', NULL, '', '', '', 'reading', ?3, ?4, ?4, ?5, 'md')",
            params![doc_id, title, dest.display().to_string(), now, raw_meta_obj.to_string()],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入数据库失败: {e}")).into_response();
        }
    }

    let sections = rebuild_text_document_sections(&state, &doc_id, &title, "md", &initial_content);

    if let Some(cat) = body.get("category").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        apply_import_meta_patch(&state, &doc_id, &[String::from(cat)], &[], None, true);
    }

    let mut doc_summary = json!({
        "id": doc_id,
        "key": doc_id,
        "title": title,
        "translatedTitle": "",
        "authors": [],
        "year": Value::Null,
        "venue": "",
        "doi": "",
        "url": "",
        "status": "reading",
        "format": "md",
        "hasPdf": true,
        "pdfPath": dest.display().to_string(),
        "addedAt": now,
        "updatedAt": now,
    });
    if let Some(ref sp) = clean_save_path {
        doc_summary["sourcePath"] = json!(sp);
    }

    state.publish_sse(
        "library.updated",
        json!({
            "source": "markdown_create",
            "document": doc_summary,
            "at": now,
        }),
    );

    Json(json!({
        "ok": true,
        "document": doc_summary,
        "sections": sections,
    }))
    .into_response()
}

/// `GET /v1/documents/{key}/markdown` — 读取 `.md` / `.txt` 文档完整源码与本地关联路径。
pub async fn markdown_document_get(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Response {
    let row_opt: Option<(String, String, String, String, String, String, String)> = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        conn.query_row(
            "SELECT id, key, title, COALESCE(format, 'md'), pdf_path, updated_at, COALESCE(raw_json, '{}')
             FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()
        .ok()
        .flatten()
    };

    let Some((doc_id, doc_key, title, fmt, pdf_path, updated_at, raw_json_str)) = row_opt else {
        return api_err(StatusCode::NOT_FOUND, "文档不存在").into_response();
    };

    let raw_obj = serde_json::from_str::<Value>(&raw_json_str).unwrap_or_else(|_| json!({}));
    let source_path = raw_obj
        .get("sourcePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut content: Option<String> = None;
    let mut loaded_from_source = false;

    if let Some(ref sp) = source_path {
        let p = std::path::Path::new(sp);
        if validate_document_input_path(p, ALLOWED_MD_OUTPUT_EXTS).is_ok() && p.is_file() {
            if let Ok(bytes) = std::fs::read(p) {
                content = Some(String::from_utf8_lossy(&bytes).into_owned());
                loaded_from_source = true;
            }
        }
    }

    if content.is_none() {
        let lib_file = if !pdf_path.is_empty() && std::path::Path::new(&pdf_path).is_file() {
            Some(std::path::PathBuf::from(&pdf_path))
        } else {
            state.find_publication_file(&doc_id, &fmt)
        };
        if let Some(fp) = lib_file {
            if let Ok(bytes) = std::fs::read(&fp) {
                content = Some(String::from_utf8_lossy(&bytes).into_owned());
            }
        }
    }

    if content.is_none() {
        // 兜底从 document_pages 拼合正文
        if let Ok(conn) = state.db_lock() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT text FROM document_pages WHERE document_id = ?1 ORDER BY page ASC",
            ) {
                if let Ok(rows) = stmt.query_map(params![doc_id], |r| r.get::<_, String>(0)) {
                    let collected: Vec<String> = rows.flatten().collect();
                    if !collected.is_empty() {
                        content = Some(collected.join("\n\n"));
                    }
                }
            }
        }
    }

    Json(json!({
        "ok": true,
        "id": doc_id,
        "key": doc_key,
        "title": title,
        "format": fmt,
        "content": content.unwrap_or_default(),
        "sourcePath": source_path,
        "loadedFromSource": loaded_from_source,
        "updatedAt": updated_at,
    }))
    .into_response()
}

/// `PUT /v1/documents/{key}/markdown` — 保存 `.md` / `.txt` 文档源码（自动写回书库与关联的本地路径，重建章节大纲与全文索引）。
pub async fn markdown_document_put(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let Some(content) = body.get("content").and_then(|v| v.as_str()) else {
        return api_err(StatusCode::BAD_REQUEST, "缺少 content 字段").into_response();
    };

    let row_opt: Option<(String, String, String, String, String, String)> = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        conn.query_row(
            "SELECT id, key, title, COALESCE(format, 'md'), pdf_path, COALESCE(raw_json, '{}')
             FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()
        .ok()
        .flatten()
    };

    let Some((doc_id, doc_key, cur_title, fmt, pdf_path, raw_json_str)) = row_opt else {
        return api_err(StatusCode::NOT_FOUND, "文档不存在").into_response();
    };

    let explicit_title = body
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let auto_title = body
        .get("syncHeadingTitle")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        .then(|| infer_markdown_h1_title(content))
        .flatten();
    let final_title = explicit_title.or(auto_title).unwrap_or(cur_title);

    let lib_dir = state.cfg.library_dir();
    let _ = std::fs::create_dir_all(&lib_dir);
    let ext = if fmt.trim().is_empty() { "md" } else { fmt.as_str() };
    let lib_target = if !pdf_path.is_empty() {
        std::path::PathBuf::from(&pdf_path)
    } else {
        lib_dir.join(format!("{doc_key}.{ext}"))
    };
    if let Some(parent) = lib_target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(e) = write_file_atomic(&lib_target, content.as_bytes()) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("保存书库文件失败: {e}")).into_response();
    }

    let mut raw_obj = serde_json::from_str::<Value>(&raw_json_str).unwrap_or_else(|_| json!({}));
    let save_as_raw = body
        .get("saveAsPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let sync_source = body
        .get("syncSourcePath")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let mut active_source_path = raw_obj
        .get("sourcePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut saved_to_source = false;
    let mut source_write_warning: Option<String> = None;

    if let Some(ref raw_save_as) = save_as_raw {
        let mut target = expand_user_and_base_path(raw_save_as, None);
        if target.extension().is_none() {
            target.set_extension(if ext == "txt" { "txt" } else { "md" });
        }
        if let Err(msg) = validate_document_output_path(&target, ALLOWED_MD_OUTPUT_EXTS) {
            return api_err(StatusCode::BAD_REQUEST, msg).into_response();
        }
        if let Err(e) = write_file_atomic(&target, content.as_bytes()) {
            return api_err(StatusCode::BAD_REQUEST, format!("写入目标路径失败 ({}): {e}", target.display())).into_response();
        }
        let clean = normalize_display_fs_path(&target);
        raw_obj["sourcePath"] = json!(clean);
        active_source_path = Some(clean);
        saved_to_source = true;
    } else if sync_source {
        if let Some(ref sp) = active_source_path {
            let sp_path = std::path::PathBuf::from(sp);
            if sp_path != lib_target {
                match validate_document_output_path(&sp_path, ALLOWED_MD_OUTPUT_EXTS)
                    .and_then(|()| write_file_atomic(&sp_path, content.as_bytes()))
                {
                    Ok(()) => {
                        saved_to_source = true;
                    }
                    Err(e) => {
                        source_write_warning = Some(format!("已保存至书库，但写回原路径失败 ({}): {e}", sp_path.display()));
                    }
                }
            } else {
                saved_to_source = true;
            }
        }
    }

    let now = now_iso();
    raw_obj["fileSha256"] = json!(sha256_bytes_hex(content.as_bytes()));

    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE documents SET title = ?1, pdf_path = ?2, raw_json = ?3, updated_at = ?4 WHERE id = ?5",
            params![final_title, lib_target.display().to_string(), raw_obj.to_string(), now, doc_id],
        );
    }

    let sections = rebuild_text_document_sections(&state, &doc_id, &final_title, ext, content);

    state.publish_sse(
        "library.updated",
        json!({
            "source": "markdown_save",
            "documentKey": doc_key,
            "updatedAt": now,
        }),
    );

    Json(json!({
        "ok": true,
        "id": doc_id,
        "key": doc_key,
        "title": final_title,
        "sourcePath": active_source_path,
        "savedToSourcePath": saved_to_source,
        "warning": source_write_warning,
        "updatedAt": now,
        "sections": sections,
    }))
    .into_response()
}

/// `POST /v1/documents/{key}/markdown/export-pdf` — 将当前 Markdown 文档排版导出为中文 PDF（支持直接返回字节流或写入本地路径）。
pub async fn markdown_export_pdf(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    body_opt: Option<Json<Value>>,
) -> Response {
    let body = body_opt.map(|b| b.0).unwrap_or_else(|| json!({}));
    let row_opt: Option<(String, String, String)> = state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT id, title, COALESCE(format, 'md') FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .ok()
        .flatten()
    });
    let Some((doc_id, db_title, fmt)) = row_opt else {
        return api_err(StatusCode::NOT_FOUND, "文档不存在").into_response();
    };

    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or(db_title);

    let md_content = if let Some(c) = body.get("content").and_then(|v| v.as_str()) {
        String::from(c)
    } else if let Some(fp) = state.find_publication_file(&doc_id, &fmt) {
        std::fs::read(&fp)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    } else {
        String::new()
    };

    let structured = split_text_document_into_sections(&title, "md", &md_content);
    let page_inputs: Vec<crate::cjk_pdf::TranslatedPageInput> = structured
        .into_iter()
        .enumerate()
        .map(|(idx, (sec_title, sec_text, _))| {
            let mut paras: Vec<String> = Vec::new();
            for line in sec_text.lines() {
                let ts = line.trim();
                if ts.is_empty() || ts.starts_with("```") {
                    continue;
                }
                let stripped = ts.trim_start_matches('#').trim();
                if idx == 0 && stripped == sec_title {
                    continue;
                }
                paras.push(String::from(ts));
            }
            if paras.is_empty() && !sec_text.trim().is_empty() {
                paras.push(String::from(sec_text.trim()));
            }
            crate::cjk_pdf::TranslatedPageInput {
                page_num: (idx + 1) as i64,
                heading: sec_title,
                paragraphs: paras,
            }
        })
        .collect();

    let title_for_pdf = title.clone();
    let pdf_res = tokio::task::spawn_blocking(move || {
        crate::cjk_pdf::generate_translated_pdf_bytes(&title_for_pdf, &page_inputs)
    })
    .await;

    let pdf_bytes = match pdf_res {
        Ok(Ok(b)) => b,
        Ok(Err(e)) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("生成 PDF 失败: {e}")).into_response(),
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("PDF 渲染线程失败: {e}")).into_response(),
    };

    if let Some(save_as) = body
        .get("saveAsPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut target = expand_user_and_base_path(save_as, None);
        if target.extension().is_none() {
            target.set_extension("pdf");
        }
        if let Err(msg) = validate_document_output_path(&target, ALLOWED_PDF_OUTPUT_EXTS) {
            return api_err(StatusCode::BAD_REQUEST, msg).into_response();
        }
        if let Err(e) = write_file_atomic(&target, &pdf_bytes) {
            return api_err(StatusCode::BAD_REQUEST, format!("写入 PDF 失败 ({}): {e}", target.display())).into_response();
        }
        return Json(json!({
            "ok": true,
            "savedPath": normalize_display_fs_path(&target),
            "bytes": pdf_bytes.len(),
        }))
        .into_response();
    }

    let mut resp = Response::new(Body::from(pdf_bytes));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/pdf"),
    );
    resp
}

/// `GET /v1/documents/{key}/pdf-info` — 获取 PDF 各页尺寸、旋转角、文档元数据与关联本地路径（供 PDF 编辑器初始化）。
pub async fn document_pdf_info(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Response {
    let row_opt: Option<(String, String, String, String)> = state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT id, key, title, COALESCE(raw_json, '{}') FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .ok()
        .flatten()
    });
    let Some((doc_id, doc_key, db_title, raw_json_str)) = row_opt else {
        return api_err(StatusCode::NOT_FOUND, "文档不存在").into_response();
    };
    let Some(pdf_path) = state.find_publication_file(&doc_id, "pdf").or_else(|| state.find_publication_file(&doc_key, "pdf")) else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应的 PDF 原文件").into_response();
    };

    let p_clone = pdf_path.clone();
    let info = match tokio::task::spawn_blocking(move || crate::pdf_editor::inspect_pdf_document(&p_clone)).await {
        Ok(Ok(i)) => i,
        Ok(Err(e)) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("检查 PDF 线程异常: {e}")).into_response(),
    };

    let raw_obj = serde_json::from_str::<Value>(&raw_json_str).unwrap_or_else(|_| json!({}));
    let source_path = raw_obj
        .get("sourcePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    Json(json!({
        "ok": true,
        "id": doc_id,
        "key": doc_key,
        "documentTitle": db_title,
        "sourcePath": source_path,
        "info": info,
    }))
    .into_response()
}

/// `POST /v1/documents/{key}/pdf-edit` — 应用 PDF 页面旋转/重排/删页/插空白页、白底改字框、自由文本框、高亮框与属性修改。
pub async fn document_pdf_edit(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let ops_val = body.get("operations").cloned().unwrap_or_else(|| body.clone());
    let ops: crate::pdf_editor::PdfEditOperations = match serde_json::from_value(ops_val) {
        Ok(o) => o,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, format!("无效的 PDF 编辑参数: {e}")).into_response(),
    };

    let save_as_copy = body.get("saveAsCopy").and_then(|v| v.as_bool()).unwrap_or(false);
    let export_only = body.get("exportOnly").and_then(|v| v.as_bool()).unwrap_or(false);
    let sync_source = body.get("syncSourcePath").and_then(|v| v.as_bool()).unwrap_or(true);
    let save_as_path_raw = body
        .get("saveAsPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let row_opt: Option<(RawDocRow, String)> = state.db_lock().ok().and_then(|c| {
        c.query_row(
            "SELECT id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, format, translated_title, COALESCE(raw_json, '{}')
             FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key],
            |r| Ok((RawDocRow::from_row(r)?, r.get::<_, String>(14).unwrap_or_default())),
        )
        .optional()
        .ok()
        .flatten()
    });
    let Some((raw_doc, raw_json_str)) = row_opt else {
        return api_err(StatusCode::NOT_FOUND, "文档不存在").into_response();
    };
    let doc_id = raw_doc.id.clone();
    let doc_key = raw_doc.key.clone();

    let Some(src_pdf) = state
        .find_publication_file(&doc_id, "pdf")
        .or_else(|| state.find_publication_file(&doc_key, "pdf"))
    else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应的 PDF 原文件").into_response();
    };

    let structural_changed = ops.page_plan.is_some()
        || !ops.rotations.is_empty()
        || !ops.delete_pages.is_empty()
        || ops.page_order.is_some()
        || !ops.insert_blank_pages.is_empty();

    // 模式 A：仅另存到本地路径（不修改书库当前文档）
    if export_only {
        let Some(ref raw_out) = save_as_path_raw else {
            return api_err(StatusCode::BAD_REQUEST, "exportOnly 模式需要提供 saveAsPath").into_response();
        };
        let mut target = expand_user_and_base_path(raw_out, None);
        if target.extension().is_none() {
            target.set_extension("pdf");
        }
        if let Err(msg) = validate_document_output_path(&target, ALLOWED_PDF_OUTPUT_EXTS) {
            return api_err(StatusCode::BAD_REQUEST, msg).into_response();
        }
        let src_c = src_pdf.clone();
        let out_c = target.clone();
        let ops_c = ops.clone();
        let rep = match tokio::task::spawn_blocking(move || {
            crate::pdf_editor::apply_pdf_edits_to_file(&src_c, &out_c, &ops_c)
        })
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("PDF 编辑线程异常: {e}")).into_response(),
        };
        return Json(json!({
            "ok": true,
            "mode": "export_only",
            "savedPath": normalize_display_fs_path(&target),
            "report": rep,
        }))
        .into_response();
    }

    // 模式 B：另存为书库中的新 PDF 副本（可选同时写入本地 saveAsPath）
    if save_as_copy {
        let tmp_out = state
            .cfg
            .data_root
            .join("tmp")
            .join(format!("pdf-edit-copy-{}.pdf", Uuid::new_v4().simple()));
        let src_c = src_pdf.clone();
        let tmp_c = tmp_out.clone();
        let ops_c = ops.clone();
        let rep = match tokio::task::spawn_blocking(move || {
            crate::pdf_editor::apply_pdf_edits_to_file(&src_c, &tmp_c, &ops_c)
        })
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("PDF 编辑线程异常: {e}")).into_response(),
        };

        let edited_bytes = match std::fs::read(&tmp_out) {
            Ok(b) => b,
            Err(e) => {
                let _ = std::fs::remove_file(&tmp_out);
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("读取编辑产物失败: {e}")).into_response();
            }
        };
        let _ = std::fs::remove_file(&tmp_out);

        let mut saved_local_path: Option<String> = None;
        if let Some(ref raw_out) = save_as_path_raw {
            let mut target = expand_user_and_base_path(raw_out, None);
            if target.extension().is_none() {
                target.set_extension("pdf");
            }
            if let Err(msg) = validate_document_output_path(&target, ALLOWED_PDF_OUTPUT_EXTS) {
                return api_err(StatusCode::BAD_REQUEST, msg).into_response();
            }
            if let Err(e) = write_file_atomic(&target, &edited_bytes) {
                return api_err(StatusCode::BAD_REQUEST, format!("写入另存为路径失败: {e}")).into_response();
            }
            saved_local_path = Some(normalize_display_fs_path(&target));
        }

        let copy_title = body
            .get("copyTitle")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                ops.metadata
                    .as_ref()
                    .and_then(|m| m.title.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            })
            .unwrap_or_else(|| format!("{} (已编辑)", raw_doc.title));

        let mut hint = json!({
            "title": copy_title,
            "localOnly": true,
        });
        if let Some(ref sp) = saved_local_path {
            hint["sourcePath"] = json!(sp);
        }
        let st_c = state.clone();
        let copy_fname = format!("{copy_title}.pdf");
        let imported = match tokio::task::spawn_blocking(move || {
            import_single_file_sync(&st_c, &copy_fname, &edited_bytes, Some(&hint))
        })
        .await
        {
            Ok(v) => v,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("保存书库副本失败: {e}")).into_response(),
        };
        if let Some(err_s) = imported.get("error").and_then(|v| v.as_str()) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, String::from(err_s)).into_response();
        }
        state.publish_sse(
            "library.updated",
            json!({
                "source": "pdf_edit_copy",
                "document": imported.get("document").cloned().unwrap_or(Value::Null),
                "at": now_iso(),
            }),
        );
        return Json(json!({
            "ok": true,
            "mode": "copy",
            "document": imported.get("document").cloned().unwrap_or(Value::Null),
            "savedPath": saved_local_path,
            "report": rep,
        }))
        .into_response();
    }

    // 模式 C：原地保存当前 PDF，并按需同步写回关联的本地 sourcePath（或新指定的 saveAsPath）
    let src_c = src_pdf.clone();
    let dst_c = src_pdf.clone();
    let ops_c = ops.clone();
    let rep = match tokio::task::spawn_blocking(move || {
        crate::pdf_editor::apply_pdf_edits_to_file(&src_c, &dst_c, &ops_c)
    })
    .await
    {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("PDF 编辑线程异常: {e}")).into_response(),
    };
    state.invalidate_library_pdf_cache();

    let edited_bytes = std::fs::read(&src_pdf).unwrap_or_default();
    let new_hash = sha256_bytes_hex(&edited_bytes);
    let mut raw_obj = serde_json::from_str::<Value>(&raw_json_str).unwrap_or_else(|_| json!({}));
    raw_obj["fileSha256"] = json!(new_hash);

    let mut active_source_path = raw_obj
        .get("sourcePath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let mut saved_to_source = false;
    let mut source_write_warning: Option<String> = None;

    if let Some(ref raw_out) = save_as_path_raw {
        let mut target = expand_user_and_base_path(raw_out, None);
        if target.extension().is_none() {
            target.set_extension("pdf");
        }
        if let Err(msg) = validate_document_output_path(&target, ALLOWED_PDF_OUTPUT_EXTS) {
            return api_err(StatusCode::BAD_REQUEST, msg).into_response();
        }
        if target != src_pdf {
            if let Err(e) = write_file_atomic(&target, &edited_bytes) {
                return api_err(StatusCode::BAD_REQUEST, format!("写入目标路径失败 ({}): {e}", target.display())).into_response();
            }
        }
        let clean = normalize_display_fs_path(&target);
        raw_obj["sourcePath"] = json!(clean);
        active_source_path = Some(clean);
        saved_to_source = true;
    } else if sync_source {
        if let Some(ref sp) = active_source_path {
            let sp_path = std::path::PathBuf::from(sp);
            if sp_path != src_pdf {
                match validate_document_output_path(&sp_path, ALLOWED_PDF_OUTPUT_EXTS)
                    .and_then(|()| write_file_atomic(&sp_path, &edited_bytes))
                {
                    Ok(()) => {
                        saved_to_source = true;
                    }
                    Err(e) => {
                        source_write_warning = Some(format!("已更新书库 PDF，但同步写回原路径失败 ({}): {e}", sp_path.display()));
                    }
                }
            } else {
                saved_to_source = true;
            }
        }
    }

    let mut next_title = raw_doc.title.clone();
    let mut next_authors_raw = raw_doc.authors_raw.clone();
    if let Some(ref meta) = ops.metadata {
        if let Some(ref t) = meta.title {
            if !t.trim().is_empty() {
                next_title = String::from(t.trim());
            }
        }
        if let Some(ref a) = meta.author {
            let parsed: Vec<String> = a
                .split([',', ';', '，', '；'])
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            next_authors_raw = serde_json::to_string(&parsed).unwrap_or_else(|_| String::from("[]"));
        }
    }

    let now = now_iso();
    let new_pages = extract_pdf_pages(&edited_bytes);
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "UPDATE documents SET title = ?1, authors = ?2, raw_json = ?3, updated_at = ?4 WHERE id = ?5",
            params![next_title, next_authors_raw, raw_obj.to_string(), now, doc_id],
        );
        let _ = conn.execute("DELETE FROM document_pages WHERE document_id = ?1", params![doc_id]);
        let _ = conn.execute("DELETE FROM document_pages_cjk_fts WHERE document_id = ?1", params![doc_id]);
        for (i, ptxt) in new_pages.iter().enumerate() {
            let _ = conn.execute(
                "INSERT INTO document_pages(document_id, page, text, hash, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)",
                params![doc_id, (i + 1) as i64, ptxt, sha256_hex(ptxt), now],
            );
        }
        if !new_pages.is_empty() {
            let _ = crate::search_index::sync_missing_cjk_pages_writable(&conn, new_pages.len());
        }
        if structural_changed {
            let _ = conn.execute(
                "DELETE FROM app_state WHERE key = ?1",
                params![format!("ocr-layout:{doc_id}")],
            );
        }
    }

    let mut updated_doc = raw_doc.into_json(true);
    updated_doc["title"] = json!(next_title);
    updated_doc["authors"] = serde_json::from_str::<Value>(&next_authors_raw).unwrap_or_else(|_| json!([]));
    updated_doc["updatedAt"] = json!(now);
    if let Some(ref sp) = active_source_path {
        updated_doc["sourcePath"] = json!(sp);
    }

    state.publish_sse(
        "library.updated",
        json!({
            "source": "pdf_edit",
            "documentKey": doc_key,
            "updatedAt": now,
        }),
    );

    Json(json!({
        "ok": true,
        "mode": "in_place",
        "document": updated_doc,
        "sourcePath": active_source_path,
        "savedToSourcePath": saved_to_source,
        "warning": source_write_warning,
        "updatedAt": now,
        "report": rep,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ServerConfig;
    use axum::body::to_bytes;

    #[tokio::test]
    async fn document_jobs_removes_completed_library_docs_and_dedupes_stopped_retries() {
        let tmp = std::env::temp_dir().join(format!("readx-jobs-test-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(tmp.join("library")).unwrap();
        let cfg = ServerConfig {
            host: crate::state::LOOPBACK_IPV4.to_string(),
            port: 0,
            data_root: tmp.clone(),
            static_dir: None,
            token: "test-token".to_string(),
        };
        let state = AppState::open(cfg).unwrap();

        // 1) 在库且已完成译文排版的文档（library/srom-net-translated.pdf 存在且非空）
        {
            let conn = state.db_lock().unwrap();
            conn.execute(
                "INSERT INTO documents(id, key, title, authors, venue, doi, url, status, pdf_path, added_at, updated_at, format)
                 VALUES('srom-net', 'srom-net', 'SROM-Net: A Spatially Modulated Imaging Paradigm', '[]', '', '', '', 'unread', 'srom-net.pdf', '2026-12-25T00:00:00Z', '2026-12-25T00:00:00Z', 'pdf')",
                [],
            )
            .unwrap();
            // 2) 在库但尚未完成译文排版的文档
            conn.execute(
                "INSERT INTO documents(id, key, title, authors, venue, doi, url, status, pdf_path, added_at, updated_at, format)
                 VALUES('unfinished-doc', 'unfinished-doc', 'Unfinished CBCT Paper', '[]', '', '', '', 'unread', 'unfinished-doc.pdf', '2026-12-25T00:00:00Z', '2026-12-25T00:00:00Z', 'pdf')",
                [],
            )
            .unwrap();
        }
        std::fs::write(tmp.join("library").join("srom-net-translated.pdf"), b"%PDF-1.4 ok").unwrap();

        // 写入 2 条已译完文档的历史失败 retranslate 孤儿任务（无 documentKey，仅靠标题匹配）
        for (jk, ts) in [
            ("retranslate-readx-old1", "2026-12-25T08:00:00Z"),
            ("retranslate-readx-old2", "2026-12-25T08:05:00Z"),
        ] {
            let _ = state.save_app_state_value(
                &format!("import-job:{jk}"),
                &json!({
                    "key": jk,
                    "name": "SROM-Net: A Spatially Modulated Imaging Paradigm（重新翻译）",
                    "status": "failed",
                    "updatedAt": ts,
                    "stages": [{"key": "translate", "status": "failed"}]
                }),
            );
        }

        // 写入 2 条未完成文档的重复失败任务，应只保留最新一条
        for (jk, ts) in [
            ("retranslate-readx-u1", "2026-12-25T08:10:00Z"),
            ("retranslate-readx-u2", "2026-12-25T08:20:00Z"),
        ] {
            let _ = state.save_app_state_value(
                &format!("import-job:{jk}"),
                &json!({
                    "key": jk,
                    "name": "Unfinished CBCT Paper（重新翻译）",
                    "status": "failed",
                    "updatedAt": ts,
                    "stages": [{"key": "translate", "status": "failed"}]
                }),
            );
        }

        let resp = document_jobs(State(state.clone())).await.into_response();
        let body = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        let jobs = payload["jobs"].as_array().unwrap();

        // 已在库且有译文 PDF 的 srom-net 任务应全部被移除；未完成的 unfinished-doc 仅保留最新 1 条
        assert_eq!(jobs.len(), 1, "unexpected jobs: {jobs:?}");
        assert_eq!(jobs[0]["key"], "retranslate-readx-u2");
        assert_eq!(jobs[0]["documentKey"], "unfinished-doc");

        // 确认旧的失败残留行已从 app_state 清理
        assert!(state.load_app_state_value("import-job:retranslate-readx-old1").unwrap().is_none());
        assert!(state.load_app_state_value("import-job:retranslate-readx-old2").unwrap().is_none());
        assert!(state.load_app_state_value("import-job:retranslate-readx-u1").unwrap().is_none());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn patch_document_updates_authors_year_venue_and_title() {
        let tmp = std::env::temp_dir().join(format!("readx-patch-doc-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let state = AppState::open(ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: tmp.clone(),
            static_dir: None,
            token: "test-token".into(),
        })
        .unwrap();

        {
            let conn = state.db_lock().unwrap();
            conn.execute(
                "INSERT INTO documents(id, key, title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, raw_json, format, translated_title)
                 VALUES('doc-1', 'doc-1', 'Old Title', '[]', NULL, '', '', '', 'queue', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{}', 'pdf', '')",
                [],
            )
            .unwrap();
        }

        let resp = patch_document(
            State(state.clone()),
            Path("doc-1".into()),
            Json(json!({
                "title": "Sparse-View CBCT Reconstruction",
                "translatedTitle": "稀疏视角 CBCT 重建",
                "authors": ["Yulun Wu", "Haodong Li"],
                "year": 2026,
                "venue": "ECCV",
                "doi": "10.1000/test"
            })),
        )
        .await
        .into_response();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload["ok"], true);
        assert_eq!(payload["document"]["title"], "Sparse-View CBCT Reconstruction");
        assert_eq!(payload["document"]["translatedTitle"], "稀疏视角 CBCT 重建");
        assert_eq!(payload["document"]["authors"][0], "Yulun Wu");
        assert_eq!(payload["document"]["authors"][1], "Haodong Li");
        assert_eq!(payload["document"]["year"], 2026);
        assert_eq!(payload["document"]["venue"], "ECCV");
        assert_eq!(payload["document"]["doi"], "10.1000/test");

        // 也验证字符串形式的 authors 与 year
        let resp2 = patch_document(
            State(state.clone()),
            Path("doc-1".into()),
            Json(json!({ "authors": "Alice, Bob；Charlie", "year": "2025" })),
        )
        .await
        .into_response();
        assert_eq!(resp2.status(), StatusCode::OK);
        let bytes2 = to_bytes(resp2.into_body(), 1024 * 1024).await.unwrap();
        let payload2: Value = serde_json::from_slice(&bytes2).unwrap();
        assert_eq!(payload2["document"]["authors"], json!(["Alice", "Bob", "Charlie"]));
        assert_eq!(payload2["document"]["year"], 2025);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn import_local_paths_and_agent_reader_end_to_end() {
        let tmp = std::env::temp_dir().join(format!("readx-local-import-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let state = AppState::open(ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: tmp.clone(),
            static_dir: None,
            token: "test-token".into(),
        })
        .unwrap();

        let papers_dir = tmp.join("my_papers");
        std::fs::create_dir_all(&papers_dir).unwrap();
        let sample_pdf = papers_dir.join("2026_CBCT_Test.pdf");
        std::fs::write(&sample_pdf, b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF").unwrap();

        let res = import_local_paths_into_library(
            state.clone(),
            &json!({
                "path": "my_papers",
                "localOnly": true,
                "categories": ["CBCT重建"],
                "tags": ["本地导入"],
                "favorite": true
            }),
            Some(&tmp),
        )
        .await
        .unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["importedCount"], 1);
        let doc_key = res["documents"][0]["key"].as_str().unwrap().to_string();
        assert!(!doc_key.is_empty());

        let read_res = read_library_document_pages_for_agent(&state, &doc_key, 1, 2, false).unwrap();
        assert_eq!(read_res["ok"], true);
        assert_eq!(read_res["documentKey"], doc_key);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
