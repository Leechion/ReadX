//! ReadX Local MCP Server (Streamable HTTP JSON-RPC 2.0)
//!
//! 将 ReadX 本机沉淀的论文库、原页与译文、批注笔记、LaTeX 工程与智能体记忆
//! 通过标准 MCP 协议（`POST /v1/mcp`）暴露给外部 IDE / Agent（Cursor、Claude Code、VS Code 等）。

use crate::state::AppState;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;
use walkdir::WalkDir;

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

fn mcp_tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "search_library",
            "description": "检索 ReadX 本地论文库（匹配标题、中文译题、作者、会议期刊、DOI 与正文页摘录）",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "搜索关键词、作者、DOI 或主题" },
                    "limit": { "type": "integer", "description": "返回最大条数（默认 10，最大 30）" }
                }
            }
        }),
        json!({
            "name": "read_paper_page",
            "description": "按文档 key（或 id）读取指定页码范围的论文原文与已有中文译文",
            "inputSchema": {
                "type": "object",
                "required": ["docKey"],
                "properties": {
                    "docKey": { "type": "string", "description": "文档 key 或 id（可先通过 search_library 获取）" },
                    "page": { "type": "integer", "description": "起始页码（1-based，默认 1）" },
                    "endPage": { "type": "integer", "description": "结束页码（可选，默认读取 2 页）" }
                }
            }
        }),
        json!({
            "name": "get_annotations",
            "description": "获取 ReadX 中指定论文或全库的精读高亮与批注笔记",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "docKey": { "type": "string", "description": "可选：按论文 key 或 id 过滤" },
                    "query": { "type": "string", "description": "可选：按批注或原文摘录关键词过滤" },
                    "limit": { "type": "integer", "description": "返回最大条数（默认 25，最大 100）" }
                }
            }
        }),
        json!({
            "name": "spotlight_search",
            "description": "跨 ReadX 全域联合搜索论文、批注、LaTeX 工程与智能体记忆",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "全局检索关键词" },
                    "limit": { "type": "integer", "description": "每类最大返回条数（默认 6）" }
                }
            }
        }),
        json!({
            "name": "list_latex_projects",
            "description": "列出 ReadX LaTeX Studio 工程列表；传入 projectId 时同时列出其 .tex/.bib 源码文件",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "可选：指定 LaTeX 工程 ID 以查看文件树" }
                }
            }
        }),
        json!({
            "name": "query_memories",
            "description": "检索 ReadX Lab 与灵枢持久化沉淀的研究记忆和偏好记录",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "可选：按记忆内容关键词过滤" },
                    "scope": { "type": "string", "description": "可选：作用域过滤（如 user / bot / group）" },
                    "limit": { "type": "integer", "description": "返回最大条数（默认 20）" }
                }
            }
        }),
    ]
}

fn mcp_resource_definitions() -> Vec<Value> {
    vec![
        json!({
            "uri": "readx://library",
            "name": "ReadX 论文库清单",
            "description": "当前 ReadX 本机文献库的论文元数据索引（JSON）",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "readx://latex-projects",
            "name": "ReadX LaTeX 工程清单",
            "description": "本机 LaTeX Studio 论文写作工程列表（JSON）",
            "mimeType": "application/json"
        }),
        json!({
            "uri": "readx://memories",
            "name": "ReadX 研究记忆",
            "description": "灵枢与课题组成员沉淀的长期研究记忆（JSON）",
            "mimeType": "application/json"
        }),
    ]
}

fn resolve_doc_id(conn: &rusqlite::Connection, doc_key: &str) -> Option<(String, String, String)> {
    conn.query_row(
        "SELECT id, key, title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
        params![doc_key.trim()],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .ok()
}

fn escape_like(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

/// 优先在 WAL 模式下打开独立只读连接，避免只读 MCP 工具与资源查询持有全局写锁
fn with_read_conn<T, F>(state: &AppState, f: F) -> Result<T, String>
where
    F: FnOnce(&rusqlite::Connection) -> Result<T, String>,
{
    if let Ok(conn) = state.open_read_conn() {
        return f(&conn);
    }
    let guard = state.db_lock().map_err(|e| format!("DB error: {e}"))?;
    f(&guard)
}

fn tool_search_library(state: &AppState, args: &Value) -> Result<Value, String> {
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
    if query.is_empty() {
        return Err("search_library 需要非空的 query 参数".into());
    }
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(10)
        .clamp(1, 30);
    let q_low = query.to_lowercase();
    let like = format!("%{}%", escape_like(&q_low));

    with_read_conn(state, |conn| {
    let deleted_ids = crate::search_index::load_deleted_doc_ids(conn);
    // 1) 优先通过 CJK 双流 FTS5 匹配正文页并收集 (document_id -> snippet)，未就绪时回退旧 FTS5
    let mut page_snippets: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let cjk_syncing = crate::search_index::cjk_index_needs_sync(conn);
    if let Some((cjk_hits, _)) =
        crate::search_index::search_pages_cjk_fts(conn, query, (limit * 3) as usize)
    {
        for hit in cjk_hits {
            let Some(doc_id) = hit.get("key").and_then(|v| v.as_str()) else {
                continue;
            };
            if deleted_ids.contains(doc_id) {
                continue;
            }
            let before = hit.get("before").and_then(|v| v.as_str()).unwrap_or("");
            let matched = hit.get("match").and_then(|v| v.as_str()).unwrap_or("");
            let after = hit.get("after").and_then(|v| v.as_str()).unwrap_or("");
            let page = hit.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
            let snip = format!("[p.{page}] {before}{matched}{after}");
            page_snippets.entry(doc_id.to_string()).or_insert(snip);
        }
    }

    if page_snippets.is_empty() || cjk_syncing {
        let fts_query = q_low
            .split_whitespace()
            .filter(|t| !t.is_empty())
            .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" ");
        if !fts_query.is_empty() {
            if let Ok(mut fts_stmt) = conn.prepare(
                "SELECT p.document_id,
                        substr(p.text, max(1, instr(lower(p.text), ?2) - 60), 220) AS snippet
                 FROM document_pages_fts f
                 JOIN document_pages p ON p.rowid = f.rowid
                 WHERE document_pages_fts MATCH ?1
                 LIMIT ?3",
            ) {
                if let Ok(rows) = fts_stmt.query_map(params![fts_query, q_low, limit * 4], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (doc_id, snip) in rows.flatten() {
                        if !deleted_ids.contains(&doc_id) {
                            page_snippets.entry(doc_id).or_insert(snip);
                        }
                    }
                }
            }
        }
    }

    // 2) 元数据精准/模糊匹配（转义 % / _ / \ 通配符）
    let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut rows: Vec<(String, Value)> = Vec::new();
    {
        let mut meta_stmt = conn
            .prepare(
                "SELECT d.id, d.key, d.title, d.translated_title, d.authors, d.year, d.venue, d.doi, d.status, d.updated_at
                 FROM documents d
                 WHERE lower(d.title) LIKE ?1 ESCAPE '\\'
                    OR lower(d.translated_title) LIKE ?1 ESCAPE '\\'
                    OR lower(d.authors) LIKE ?1 ESCAPE '\\'
                    OR lower(d.venue) LIKE ?1 ESCAPE '\\'
                    OR lower(d.doi) LIKE ?1 ESCAPE '\\'
                    OR lower(d.key) LIKE ?1 ESCAPE '\\'
                 ORDER BY d.updated_at DESC
                 LIMIT ?2",
            )
            .map_err(|e| format!("SQL error: {e}"))?;
        let mapped = meta_stmt
            .query_map(params![like, limit * 2], |r| {
                let id: String = r.get(0)?;
                let doc_key: String = r.get(1)?;
                let authors_raw: String = r.get(4)?;
                let authors: Value = serde_json::from_str(&authors_raw).unwrap_or_else(|_| json!([]));
                let updated_at: String = r.get(9)?;
                let snippet = page_snippets.get(&id).cloned().unwrap_or_default();
                Ok((
                    id.clone(),
                    doc_key.clone(),
                    updated_at,
                    json!({
                        "id": id,
                        "docKey": doc_key,
                        "title": r.get::<_, String>(2)?,
                        "translatedTitle": r.get::<_, String>(3)?,
                        "authors": authors,
                        "year": r.get::<_, Option<i64>>(5)?,
                        "venue": r.get::<_, String>(6)?,
                        "doi": r.get::<_, String>(7)?,
                        "status": r.get::<_, String>(8)?,
                        "snippet": snippet,
                    }),
                ))
            })
            .map_err(|e| format!("Query error: {e}"))?;
        for (id, doc_key, updated_at, item) in mapped.flatten() {
            if deleted_ids.contains(&id) || deleted_ids.contains(&doc_key) {
                continue;
            }
            if seen_ids.insert(id) {
                rows.push((updated_at, item));
            }
        }
    }

    // 3) 若 FTS5 无命中（例如旧库尚未建完 CJK FTS），在只读连接上做有界转义 LIKE 降级扫描
    if page_snippets.is_empty() && (rows.len() as i64) < limit {
        if let Ok(mut fb_stmt) = conn.prepare(
            "SELECT p.document_id,
                    substr(p.text, max(1, instr(lower(p.text), ?1) - 60), 220) AS snippet
             FROM document_pages p
             WHERE length(p.text) > 0 AND lower(p.text) LIKE ?2 ESCAPE '\\'
             LIMIT ?3",
        ) {
            if let Ok(fb_rows) = fb_stmt.query_map(params![q_low, like, limit * 3], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for (doc_id, snip) in fb_rows.flatten() {
                    if !deleted_ids.contains(&doc_id) {
                        page_snippets.entry(doc_id).or_insert(snip);
                    }
                }
            }
        }
    }

    // 4) 补全仅正文命中的文档元数据
    if !page_snippets.is_empty() {
        let mut doc_stmt = conn
            .prepare(
                "SELECT id, key, title, translated_title, authors, year, venue, doi, status, updated_at
                 FROM documents WHERE id = ?1 LIMIT 1",
            )
            .map_err(|e| format!("SQL error: {e}"))?;
        for (doc_id, snippet) in page_snippets {
            if deleted_ids.contains(&doc_id) || seen_ids.contains(&doc_id) {
                continue;
            }
            if let Ok((doc_key, updated_at, item)) = doc_stmt.query_row(params![doc_id], |r| {
                let id: String = r.get(0)?;
                let key_val: String = r.get(1)?;
                let authors_raw: String = r.get(4)?;
                let authors: Value = serde_json::from_str(&authors_raw).unwrap_or_else(|_| json!([]));
                let updated_at: String = r.get(9)?;
                Ok((
                    key_val.clone(),
                    updated_at,
                    json!({
                        "id": id,
                        "docKey": key_val,
                        "title": r.get::<_, String>(2)?,
                        "translatedTitle": r.get::<_, String>(3)?,
                        "authors": authors,
                        "year": r.get::<_, Option<i64>>(5)?,
                        "venue": r.get::<_, String>(6)?,
                        "doi": r.get::<_, String>(7)?,
                        "status": r.get::<_, String>(8)?,
                        "snippet": snippet,
                    }),
                ))
            }) {
                if !deleted_ids.contains(&doc_key) && seen_ids.insert(doc_id) {
                    rows.push((updated_at, item));
                }
            }
        }
    }

    rows.sort_by(|a, b| b.0.cmp(&a.0));
    let docs: Vec<Value> = rows.into_iter().take(limit as usize).map(|(_, v)| v).collect();

    Ok(json!({ "query": query, "count": docs.len(), "documents": docs }))
    })
}

fn tool_read_paper_page(state: &AppState, args: &Value) -> Result<Value, String> {
    let doc_key = args
        .get("docKey")
        .or_else(|| args.get("key"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if doc_key.is_empty() {
        return Err("read_paper_page 需要 docKey 参数".into());
    }
    let start_page = args.get("page").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
    let end_page = args
        .get("endPage")
        .and_then(|v| v.as_i64())
        .unwrap_or(start_page + 1)
        .clamp(start_page, start_page + 5);

    with_read_conn(state, |conn| {
    let Some((doc_id, key, title)) = resolve_doc_id(conn, doc_key) else {
        return Err(format!("未在 ReadX 书库中找到论文: {doc_key}"));
    };

    let mut page_stmt = conn
        .prepare(
            "SELECT page, text FROM document_pages
             WHERE document_id = ?1 AND page BETWEEN ?2 AND ?3
             ORDER BY page ASC",
        )
        .map_err(|e| format!("SQL error: {e}"))?;
    let pages: Vec<Value> = page_stmt
        .query_map(params![doc_id, start_page, end_page], |r| {
            let pno: i64 = r.get(0)?;
            let txt: String = r.get(1)?;
            Ok(json!({ "page": pno, "text": txt.chars().take(6000).collect::<String>() }))
        })
        .map_err(|e| format!("Query error: {e}"))?
        .flatten()
        .collect();

    let total_pages: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(page), 0) FROM document_pages WHERE document_id = ?1",
            params![doc_id],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let mut trans_stmt = conn
        .prepare(
            "SELECT source, target FROM translations WHERE document_id = ?1 ORDER BY updated_at DESC LIMIT 20",
        )
        .map_err(|e| format!("SQL error: {e}"))?;
    let translations: Vec<Value> = trans_stmt
        .query_map(params![doc_id], |r| {
            Ok(json!({
                "source": r.get::<_, String>(0)?.chars().take(400).collect::<String>(),
                "target": r.get::<_, String>(1)?.chars().take(400).collect::<String>(),
            }))
        })
        .ok()
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default();

    Ok(json!({
        "docKey": key,
        "title": title,
        "totalPages": total_pages,
        "range": [start_page, end_page],
        "pages": pages,
        "recentTranslations": translations,
    }))
    })
}

fn tool_get_annotations(state: &AppState, args: &Value) -> Result<Value, String> {
    let doc_key = args
        .get("docKey")
        .or_else(|| args.get("key"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(25)
        .clamp(1, 100);

    with_read_conn(state, |conn| {
    let doc_filter = if doc_key.is_empty() {
        None
    } else {
        match resolve_doc_id(conn, doc_key) {
            Some((id, _, _)) => Some(id),
            None => {
                return Ok(json!({
                    "count": 0,
                    "annotations": [],
                    "message": format!("未在 ReadX 书库中找到论文: {doc_key}")
                }));
            }
        }
    };
    let like = format!("%{}%", escape_like(&query.to_lowercase()));

    let mut stmt = conn
        .prepare(
            "SELECT a.id, d.key, d.title, a.page, a.quote, a.note, a.color, a.kind, a.tags, a.updated_at
             FROM annotations a
             JOIN documents d ON d.id = a.document_id
             WHERE (?1 = '' OR a.document_id = ?1)
               AND (?2 = '%%' OR lower(a.quote) LIKE ?2 ESCAPE '\\' OR lower(a.note) LIKE ?2 ESCAPE '\\')
             ORDER BY a.updated_at DESC
             LIMIT ?3",
        )
        .map_err(|e| format!("SQL error: {e}"))?;

    let rows: Vec<Value> = stmt
        .query_map(params![doc_filter.as_deref().unwrap_or(""), like, limit], |r| {
            let tags_raw: String = r.get(8)?;
            let tags: Value = serde_json::from_str(&tags_raw).unwrap_or_else(|_| json!([]));
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "docKey": r.get::<_, String>(1)?,
                "docTitle": r.get::<_, String>(2)?,
                "page": r.get::<_, Option<i64>>(3)?,
                "quote": r.get::<_, String>(4)?,
                "note": r.get::<_, String>(5)?,
                "color": r.get::<_, String>(6)?,
                "kind": r.get::<_, String>(7)?,
                "tags": tags,
                "updatedAt": r.get::<_, String>(9)?,
            }))
        })
        .map_err(|e| format!("Query error: {e}"))?
        .flatten()
        .collect();

    Ok(json!({ "count": rows.len(), "annotations": rows }))
    })
}

fn tool_list_latex_projects(state: &AppState, args: &Value) -> Result<Value, String> {
    let filter_id = args
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let base_dir = state.cfg.latex_projects_dir();
    with_read_conn(state, |conn| {
    let mut stmt = conn
        .prepare(
            "SELECT id, title, main_file, engine, updated_at FROM latex_projects
             WHERE (?1 = '' OR id = ?1)
             ORDER BY updated_at DESC",
        )
        .map_err(|e| format!("SQL error: {e}"))?;
    let projects: Vec<Value> = stmt
        .query_map(params![filter_id], |r| {
            let id: String = r.get(0)?;
            let title: String = r.get(1)?;
            let main_file: String = r.get(2)?;
            let engine: String = r.get(3)?;
            let updated_at: String = r.get(4)?;
            let files: Vec<String> = if !filter_id.is_empty() {
                let sdir = base_dir.join(&id).join("src");
                WalkDir::new(&sdir)
                    .max_depth(4)
                    .into_iter()
                    .flatten()
                    .filter(|e| e.file_type().is_file())
                    .filter_map(|e| {
                        e.path()
                            .strip_prefix(&sdir)
                            .ok()
                            .map(|p| p.to_string_lossy().replace('\\', "/"))
                    })
                    .take(80)
                    .collect()
            } else {
                Vec::new()
            };
            Ok(json!({
                "id": id,
                "title": title,
                "mainFile": main_file,
                "engine": engine,
                "updatedAt": updated_at,
                "files": files,
            }))
        })
        .map_err(|e| format!("Query error: {e}"))?
        .flatten()
        .collect();

    Ok(json!({ "count": projects.len(), "projects": projects }))
    })
}

fn tool_query_memories(state: &AppState, args: &Value) -> Result<Value, String> {
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
    let scope = args.get("scope").and_then(|v| v.as_str()).unwrap_or("").trim();
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(20)
        .clamp(1, 60);
    let like = format!("%{}%", escape_like(&query.to_lowercase()));
    with_read_conn(state, |conn| {
    let mut stmt = conn
        .prepare(
            "SELECT id, scope, owner_id, kind, content, updated_at
             FROM researchbot_memories
             WHERE enabled = 1
               AND (?1 = '' OR scope = ?1)
               AND (?2 = '%%' OR lower(content) LIKE ?2 ESCAPE '\\')
             ORDER BY updated_at DESC
             LIMIT ?3",
        )
        .map_err(|e| format!("SQL error: {e}"))?;
    let rows: Vec<Value> = stmt
        .query_map(params![scope, like, limit], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "scope": r.get::<_, String>(1)?,
                "ownerId": r.get::<_, String>(2)?,
                "kind": r.get::<_, String>(3)?,
                "content": r.get::<_, String>(4)?,
                "updatedAt": r.get::<_, String>(5)?,
            }))
        })
        .map_err(|e| format!("Query error: {e}"))?
        .flatten()
        .collect();
    Ok(json!({ "count": rows.len(), "memories": rows }))
    })
}

fn tool_spotlight_search(state: &AppState, args: &Value) -> Result<Value, String> {
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
    if query.is_empty() {
        return Err("spotlight_search 需要非空的 query 参数".into());
    }
    let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(6).clamp(1, 20);
    let docs = tool_search_library(state, &json!({ "query": query, "limit": limit }))?;
    let anns = tool_get_annotations(state, &json!({ "query": query, "limit": limit }))?;
    let mems = tool_query_memories(state, &json!({ "query": query, "limit": limit }))?;
    let projects_all = tool_list_latex_projects(state, &json!({}))?;
    let q_low = query.to_lowercase();
    let matched_projects: Vec<Value> = projects_all["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| {
            p["title"]
                .as_str()
                .unwrap_or("")
                .to_lowercase()
                .contains(&q_low)
        })
        .take(limit as usize)
        .cloned()
        .collect();

    Ok(json!({
        "query": query,
        "documents": docs["documents"],
        "annotations": anns["annotations"],
        "latexProjects": matched_projects,
        "memories": mems["memories"],
    }))
}

fn dispatch_local_mcp_tool(state: &AppState, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "search_library" => tool_search_library(state, args),
        "read_paper_page" => tool_read_paper_page(state, args),
        "get_annotations" => tool_get_annotations(state, args),
        "spotlight_search" => tool_spotlight_search(state, args),
        "list_latex_projects" => tool_list_latex_projects(state, args),
        "query_memories" => tool_query_memories(state, args),
        other => Err(format!("未知的 ReadX MCP 工具: {other}")),
    }
}

fn read_local_mcp_resource(state: &AppState, uri: &str) -> Result<Value, String> {
    match uri {
        "readx://library" => with_read_conn(state, |conn| {
            let mut stmt = conn
                .prepare("SELECT key, title, authors, year, venue, doi, status FROM documents ORDER BY updated_at DESC LIMIT 200")
                .map_err(|e| format!("SQL error: {e}"))?;
            let rows: Vec<Value> = stmt
                .query_map([], |r| {
                    let authors_raw: String = r.get(2)?;
                    Ok(json!({
                        "docKey": r.get::<_, String>(0)?,
                        "title": r.get::<_, String>(1)?,
                        "authors": serde_json::from_str::<Value>(&authors_raw).unwrap_or_else(|_| json!([])),
                        "year": r.get::<_, Option<i64>>(3)?,
                        "venue": r.get::<_, String>(4)?,
                        "doi": r.get::<_, String>(5)?,
                        "status": r.get::<_, String>(6)?,
                    }))
                })
                .map_err(|e| format!("Query error: {e}"))?
                .flatten()
                .collect();
            Ok(json!({ "count": rows.len(), "documents": rows }))
        }),
        "readx://latex-projects" => tool_list_latex_projects(state, &json!({})),
        "readx://memories" => tool_query_memories(state, &json!({ "limit": 50 })),
        other => Err(format!("未知的 ReadX MCP 资源 URI: {other}")),
    }
}

async fn handle_single_jsonrpc(state: Arc<AppState>, req: Value) -> Option<Value> {
    let Some(obj) = req.as_object() else {
        return Some(json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": { "code": -32600, "message": "Invalid Request: expected JSON-RPC object" }
        }));
    };
    let Some(method) = obj.get("method").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return Some(json!({
            "jsonrpc": "2.0",
            "id": obj.get("id").cloned().unwrap_or(Value::Null),
            "error": { "code": -32600, "message": "Invalid Request: missing method" }
        }));
    };
    let id_opt = obj.get("id").cloned();
    let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

    // JSON-RPC 2.0 规范：Notification（无 id 或 notifications/*）不得返回 JSON-RPC 响应体
    if id_opt.is_none() || method.starts_with("notifications/") || method == "initialized" {
        return None;
    }
    let id = id_opt.unwrap_or(Value::Null);

    let resp = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": {},
                    "resources": {}
                },
                "serverInfo": {
                    "name": "readx-local",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        }),
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": mcp_tool_definitions()
            }
        }),
        "tools/call" => {
            let tool_name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let st = state.clone();
            let result = tokio::task::spawn_blocking(move || {
                dispatch_local_mcp_tool(&st, &tool_name, &args)
            })
            .await
            .unwrap_or_else(|e| Err(format!("执行线程异常: {e}")));

            match result {
                Ok(val) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string())
                        }],
                        "isError": false
                    }
                }),
                Err(msg) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": msg }],
                        "isError": true
                    }
                }),
            }
        }
        "resources/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "resources": mcp_resource_definitions()
            }
        }),
        "resources/read" => {
            let uri = params
                .get("uri")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let st = state.clone();
            let uri_c = uri.clone();
            let res = tokio::task::spawn_blocking(move || read_local_mcp_resource(&st, &uri_c))
                .await
                .unwrap_or_else(|e| Err(format!("读取资源异常: {e}")));
            match res {
                Ok(val) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "contents": [{
                            "uri": uri,
                            "mimeType": "application/json",
                            "text": serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string())
                        }]
                    }
                }),
                Err(msg) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32602, "message": msg }
                }),
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {other}")
            }
        }),
    };
    Some(resp)
}

/// POST /v1/mcp — ReadX 本地 Streamable HTTP MCP JSON-RPC 2.0 端点
pub async fn mcp_jsonrpc_endpoint(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Value>,
) -> impl IntoResponse {
    if let Value::Array(items) = req {
        if items.is_empty() || items.len() > 32 {
            return Json(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Invalid Request: empty or oversized batch" }
            }))
            .into_response();
        }
        let mut responses = Vec::with_capacity(items.len());
        for item in items {
            if let Some(resp) = handle_single_jsonrpc(state.clone(), item).await {
                responses.push(resp);
            }
        }
        if responses.is_empty() {
            return StatusCode::ACCEPTED.into_response();
        }
        return Json(Value::Array(responses)).into_response();
    }

    match handle_single_jsonrpc(state, req).await {
        Some(resp) => Json(resp).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// GET /v1/mcp/client-config — 返回可直接粘贴到 Cursor / Claude Code / VS Code 的 mcpServers 配置
pub async fn mcp_client_config_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let host = if state.cfg.host.trim().is_empty() || state.cfg.host == "0.0.0.0" {
        crate::state::LOOPBACK_IPV4
    } else {
        state.cfg.host.as_str()
    };
    let port = state.effective_port();
    let endpoint = format!("http://{host}:{port}/v1/mcp");
    let auth_header = format!("Bearer {}", state.cfg.token);

    let mcp_servers_snippet = json!({
        "mcpServers": {
            "readx": {
                "url": endpoint,
                "headers": {
                    "Authorization": auth_header
                }
            }
        }
    });
    let vscode_snippet = json!({
        "servers": {
            "readx": {
                "type": "http",
                "url": endpoint,
                "headers": {
                    "Authorization": auth_header
                }
            }
        }
    });

    Json(json!({
        "endpoint": endpoint,
        "protocolVersion": MCP_PROTOCOL_VERSION,
        "tools": mcp_tool_definitions()
            .into_iter()
            .map(|t| json!({ "name": t["name"], "description": t["description"] }))
            .collect::<Vec<_>>(),
        "resources": mcp_resource_definitions(),
        "mcpServersConfig": mcp_servers_snippet,
        "vscodeConfig": vscode_snippet,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ServerConfig;
    use uuid::Uuid;

    #[test]
    fn local_mcp_tools_search_and_read_work() {
        let dir = std::env::temp_dir().join(format!("readx-mcp-srv-{}", Uuid::new_v4().simple()));
        let _ = std::fs::create_dir_all(&dir);
        let state = AppState::open(ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 18765,
            data_root: dir.clone(),
            static_dir: None,
            token: "tok-test".into(),
        })
        .unwrap();
        {
            let conn = state.db_lock().unwrap();
            conn.execute(
                "INSERT INTO documents(id, key, title, authors, year, venue, doi, status, added_at, updated_at)
                 VALUES('d1', 'smith2025cbct', 'Sparse-View CBCT Reconstruction', '[\"Alice Smith\"]', 2025, 'MICCAI', '10.1000/cbct', 'reading', '2026-01-01', '2026-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO document_pages(document_id, page, text, hash, updated_at)
                 VALUES('d1', 1, 'We propose a dual-domain variance stabilizing transform for CBCT.', 'h1', '2026-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO annotations(id, document_id, page, quote, note, color, kind, tags, created_at, updated_at)
                 VALUES('a1', 'd1', 1, 'dual-domain', 'secret note', 'yellow', 'highlight', '[]', '2026-01-01', '2026-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO researchbot_memories(id, scope, owner_id, kind, content, enabled, created_at, updated_at)
                 VALUES('m1', 'user', 'u1', 'fact', 'Prefer PyTorch Lightning for CBCT training', 1, '2026-01-01', '2026-01-01')",
                [],
            )
            .unwrap();
        }
        let search = dispatch_local_mcp_tool(&state, "search_library", &json!({ "query": "CBCT" })).unwrap();
        assert_eq!(search["count"].as_u64(), Some(1));
        let wildcard_search = dispatch_local_mcp_tool(&state, "search_library", &json!({ "query": "%%%" })).unwrap();
        assert_eq!(wildcard_search["count"].as_u64(), Some(0));
        let page = dispatch_local_mcp_tool(&state, "read_paper_page", &json!({ "docKey": "smith2025cbct", "page": 1 })).unwrap();
        assert_eq!(page["pages"].as_array().map(|a| a.len()), Some(1));
        let missing_ann = dispatch_local_mcp_tool(&state, "get_annotations", &json!({ "docKey": "nonexistent-key" })).unwrap();
        assert_eq!(missing_ann["count"].as_u64(), Some(0));
        assert!(missing_ann["message"].as_str().unwrap_or("").contains("未在 ReadX 书库中找到"));
        let all_ann = dispatch_local_mcp_tool(&state, "get_annotations", &json!({})).unwrap();
        assert_eq!(all_ann["count"].as_u64(), Some(1));
        let mem_hit = dispatch_local_mcp_tool(&state, "query_memories", &json!({ "query": "PyTorch" })).unwrap();
        assert_eq!(mem_hit["count"].as_u64(), Some(1));
        let mem_wildcard = dispatch_local_mcp_tool(&state, "query_memories", &json!({ "query": "%%%" })).unwrap();
        assert_eq!(mem_wildcard["count"].as_u64(), Some(0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn jsonrpc_handles_notifications_invalid_and_batch() {
        let dir = std::env::temp_dir().join(format!("readx-mcp-rpc-{}", Uuid::new_v4().simple()));
        let _ = std::fs::create_dir_all(&dir);
        let state = AppState::open(ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "tok-test".into(),
        })
        .unwrap();

        // Notification returns None -> 202 Accepted
        let notif = handle_single_jsonrpc(
            state.clone(),
            json!({ "jsonrpc": "2.0", "method": "notifications/cancelled" }),
        )
        .await;
        assert!(notif.is_none());

        // Invalid object without method returns -32600 (not swallowed as notification)
        let invalid = handle_single_jsonrpc(state.clone(), json!({})).await.unwrap();
        assert_eq!(invalid["error"]["code"].as_i64(), Some(-32600));

        // Batch endpoint returns response array (excluding notifications)
        let batch_resp = mcp_jsonrpc_endpoint(
            State(state.clone()),
            Json(json!([
                { "jsonrpc": "2.0", "id": 1, "method": "ping" },
                { "jsonrpc": "2.0", "method": "notifications/initialized" }
            ])),
        )
        .await
        .into_response();
        assert_eq!(batch_resp.status(), StatusCode::OK);

        // Empty batch returns -32600 instead of 202 Accepted
        let empty_batch = mcp_jsonrpc_endpoint(State(state), Json(json!([])))
            .await
            .into_response();
        assert_eq!(empty_batch.status(), StatusCode::OK);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
