use crate::routes::meta::load_meta_map;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use chrono::{DateTime, Local};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

// ==================== Readings (精读五重奏) ====================

pub async fn get_reading(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM readings WHERE document_id = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let entries: Value = raw
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    Json(json!({ "key": key, "entries": entries })).into_response()
}

pub async fn put_reading(
    State(state): State<Arc<AppState>>,
    Path((key, kind)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if !matches!(
        kind.as_str(),
        "motivation" | "method" | "experiment" | "results" | "reproduction"
    ) {
        return api_err(StatusCode::BAD_REQUEST, "不支持的精读类型").into_response();
    }
    let val = body.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut map: serde_json::Map<String, Value> = conn
        .query_row(
            "SELECT value_json FROM readings WHERE document_id = ?1",
            params![key],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let now = now_iso();
    map.insert(
        kind.clone(),
        json!({
            "value": val,
            "demoted": [],
            "validationError": null,
            "updatedAt": now,
        }),
    );
    let encoded = serde_json::to_string(&Value::Object(map)).unwrap_or_else(|_| "{}".into());
    let _ = conn.execute(
        "INSERT INTO readings(document_id, value_json, updated_at) VALUES(?1, ?2, ?3)
         ON CONFLICT(document_id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![key, encoded, now],
    );
    Json(json!({
        "saved": true,
        "kind": kind,
        "pruned": false,
        "demoted": [],
        "validationError": null,
    }))
    .into_response()
}

// ==================== Calendar (阅读日历) ====================

fn local_day_key(stamp: &str) -> Option<String> {
    let dt = DateTime::parse_from_rfc3339(stamp.trim()).ok()?;
    Some(dt.with_timezone(&Local).format("%Y-%m-%d").to_string())
}

pub async fn get_calendar(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let meta = load_meta_map(&state);
    let mut by_day: HashMap<String, Vec<Value>> = HashMap::new();
    let mut reading_days: HashSet<String> = HashSet::new();
    let mut ann_days: HashSet<String> = HashSet::new();
    let mut total_papers = 0usize;

    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT document_id, updated_at FROM readings") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (id, ts) in rows.flatten() {
                    if let Some(day) = local_day_key(&ts) {
                        reading_days.insert(format!("{id}|{day}"));
                    }
                }
            }
        }
        if let Ok(mut stmt) = conn.prepare("SELECT document_id, created_at FROM annotations") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (id, ts) in rows.flatten() {
                    if let Some(day) = local_day_key(&ts) {
                        ann_days.insert(format!("{id}|{day}"));
                    }
                }
            }
        }
        if let Ok(mut stmt) = conn.prepare(
            "SELECT l.document_id, l.location_json, l.updated_at, d.title, d.format
             FROM reading_locations l JOIN documents d ON d.id = l.document_id",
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
                for (key, loc_raw, updated_at, title, format) in rows.flatten() {
                    if meta
                        .get(&key)
                        .and_then(|v| v.get("deleted"))
                        .and_then(|d| d.as_bool())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    let Some(day) = local_day_key(&updated_at) else {
                        continue;
                    };
                    total_papers += 1;
                    let page = serde_json::from_str::<Value>(&loc_raw)
                        .ok()
                        .filter(|v| v.get("kind").and_then(|k| k.as_str()).unwrap_or("pdf") == "pdf")
                        .and_then(|v| v.get("page").and_then(|p| p.as_i64()))
                        .unwrap_or(0);
                    let day_tag = format!("{key}|{day}");
                    let mut paper = json!({
                        "key": key,
                        "title": title,
                        "format": format,
                        "updatedAt": updated_at,
                        "hasReading": reading_days.contains(&day_tag),
                        "hasAnnotation": ann_days.contains(&day_tag),
                    });
                    if page > 0 {
                        paper["page"] = json!(page);
                    }
                    by_day.entry(day).or_default().push(paper);
                }
            }
        }
    }

    let mut days: Vec<Value> = by_day
        .into_iter()
        .map(|(date, mut papers)| {
            papers.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
            let count = papers.len();
            json!({ "date": date, "count": count, "papers": papers })
        })
        .collect();
    days.sort_by(|a, b| a["date"].as_str().cmp(&b["date"].as_str()));

    Json(json!({
        "days": days,
        "totalPapers": total_papers,
        "basis": "按每篇论文最近一次阅读的时间归入当天；数据库只保留最新阅读位置，因此不是完整历史。",
    }))
}

// ==================== Annotations (批注) ====================

fn row_to_annotation(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let id: String = r.get(0)?;
    let doc_id: String = r.get(1)?;
    let page: Option<i64> = r.get(2)?;
    let quote: String = r.get(3)?;
    let note: String = r.get(4)?;
    let color: String = r.get(5)?;
    let tags_raw: String = r.get(6)?;
    let created_at: String = r.get(7)?;
    let updated_at: String = r.get(8)?;
    let kind: String = r.get::<_, Option<String>>(9)?.unwrap_or_else(|| "highlight".into());
    let start_offset: Option<i64> = r.get(10)?;
    let end_offset: Option<i64> = r.get(11)?;
    let locator_raw: String = r.get::<_, Option<String>>(12)?.unwrap_or_else(|| "{}".into());

    let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
    let locator: Option<Value> = serde_json::from_str::<Value>(&locator_raw)
        .ok()
        .filter(|v| v.as_object().map(|m| !m.is_empty()).unwrap_or(false));

    let mut obj = json!({
        "id": id,
        "documentId": doc_id,
        "page": page,
        "kind": kind,
        "quote": quote,
        "note": note,
        "color": color,
        "tags": tags,
        "startOffset": start_offset,
        "endOffset": end_offset,
        "createdAt": created_at,
        "updatedAt": updated_at,
    });
    if let Some(loc) = locator {
        obj["locator"] = loc;
    }
    Ok(obj)
}

pub async fn list_annotations(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut items = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, document_id, page, quote, note, color, tags, created_at, updated_at, kind, start_offset, end_offset, locator_json
         FROM annotations WHERE document_id = ?1 ORDER BY COALESCE(page, 0) ASC, created_at ASC",
    ) {
        if let Ok(rows) = stmt.query_map(params![key], row_to_annotation) {
            for a in rows.flatten() {
                items.push(a);
            }
        }
    }
    let total = items.len();
    Json(json!({ "key": key, "annotations": items, "total": total })).into_response()
}

pub async fn create_annotation(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let id = format!("an-{}", &Uuid::new_v4().simple().to_string()[..16]);
    let page = body.get("page").and_then(|v| v.as_i64());
    let kind = body.get("kind").and_then(|v| v.as_str()).unwrap_or("highlight").to_string();
    let quote = body.get("quote").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let note = body.get("note").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let color = body.get("color").and_then(|v| v.as_str()).unwrap_or("amber").to_string();
    let tags = body.get("tags").cloned().unwrap_or_else(|| json!([]));
    let start_offset = body.get("startOffset").and_then(|v| v.as_i64());
    let end_offset = body.get("endOffset").and_then(|v| v.as_i64());
    let locator = body.get("locator").cloned().unwrap_or_else(|| json!({}));
    let now = now_iso();

    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    if let Err(e) = conn.execute(
        "INSERT INTO annotations(id, document_id, page, quote, note, color, tags, created_at, updated_at, kind, start_offset, end_offset, locator_json)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?10, ?11, ?12)",
        params![
            id,
            key,
            page,
            quote,
            note,
            color,
            tags.to_string(),
            now,
            kind,
            start_offset,
            end_offset,
            locator.to_string(),
        ],
    ) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }

    let mut out = json!({
        "id": id,
        "documentId": key,
        "page": page,
        "kind": kind,
        "quote": quote,
        "note": note,
        "color": color,
        "tags": tags,
        "startOffset": start_offset,
        "endOffset": end_offset,
        "createdAt": now,
        "updatedAt": now,
    });
    if locator.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
        out["locator"] = locator;
    }
    (StatusCode::CREATED, Json(out)).into_response()
}

pub async fn patch_annotation(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let now = now_iso();
    if let Some(note) = body.get("note").and_then(|v| v.as_str()) {
        let _ = conn.execute("UPDATE annotations SET note = ?1, updated_at = ?2 WHERE id = ?3", params![note, now, id]);
    }
    if let Some(color) = body.get("color").and_then(|v| v.as_str()) {
        let _ = conn.execute("UPDATE annotations SET color = ?1, updated_at = ?2 WHERE id = ?3", params![color, now, id]);
    }
    if let Some(tags) = body.get("tags") {
        let _ = conn.execute("UPDATE annotations SET tags = ?1, updated_at = ?2 WHERE id = ?3", params![tags.to_string(), now, id]);
    }
    if let Some(loc) = body.get("locator") {
        let _ = conn.execute("UPDATE annotations SET locator_json = ?1, updated_at = ?2 WHERE id = ?3", params![loc.to_string(), now, id]);
    }
    let updated = conn
        .query_row(
            "SELECT id, document_id, page, quote, note, color, tags, created_at, updated_at, kind, start_offset, end_offset, locator_json
             FROM annotations WHERE id = ?1",
            params![id],
            row_to_annotation,
        )
        .optional()
        .ok()
        .flatten();
    match updated {
        Some(v) => Json(v).into_response(),
        None => api_err(StatusCode::NOT_FOUND, "批注不存在").into_response(),
    }
}

pub async fn delete_annotation(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute("DELETE FROM annotations WHERE id = ?1", params![id]);
    }
    Json(json!({ "deleted": true, "id": id }))
}

pub async fn export_annotations(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let mut md = format!("# 批注导出 · {key}\n\n");
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT page, quote, note, color FROM annotations WHERE document_id = ?1 ORDER BY COALESCE(page, 0), created_at",
        ) {
            if let Ok(rows) = stmt.query_map(params![key], |r| {
                Ok((
                    r.get::<_, Option<i64>>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                for (page, quote, note, color) in rows.flatten() {
                    let p = page.map(|n| format!("P.{n}")).unwrap_or_else(|| "全文".into());
                    md.push_str(&format!("### [{p}] ({color})\n"));
                    if !quote.is_empty() {
                        md.push_str(&format!("> {quote}\n\n"));
                    }
                    if !note.is_empty() {
                        md.push_str(&format!("{note}\n\n"));
                    }
                }
            }
        }
    }
    (
        StatusCode::OK,
        [(axum::http::header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
        md,
    )
}

// ==================== Glossary / Flashcards / Repro / Ideas ====================

pub async fn glossary_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut terms = Vec::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT source, target, level, note, updated_at, match_mode, context FROM glossary_terms ORDER BY source",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok(json!({
                    "source": r.get::<_, String>(0)?,
                    "target": r.get::<_, String>(1)?,
                    "level": r.get::<_, String>(2)?,
                    "note": r.get::<_, String>(3)?,
                    "updatedAt": r.get::<_, String>(4)?,
                    "matchMode": r.get::<_, String>(5)?,
                    "context": r.get::<_, String>(6)?,
                }))
            }) {
                for t in rows.flatten() {
                    terms.push(t);
                }
            }
        }
    }
    let total = terms.len();
    Json(json!({ "terms": terms, "total": total }))
}

pub async fn glossary_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let target = body.get("target").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if source.is_empty() || target.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "术语原文与译文不能为空").into_response();
    }
    let level = body.get("level").and_then(|v| v.as_str()).unwrap_or("preferred");
    let note = body.get("note").and_then(|v| v.as_str()).unwrap_or("");
    let match_mode = body.get("matchMode").and_then(|v| v.as_str()).unwrap_or("exact");
    let context = body.get("context").and_then(|v| v.as_str()).unwrap_or("");
    let now = now_iso();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO glossary_terms(source, target, level, note, updated_at, match_mode, context)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(source) DO UPDATE SET target=excluded.target, level=excluded.level, note=excluded.note, updated_at=excluded.updated_at, match_mode=excluded.match_mode, context=excluded.context",
            params![source, target, level, note, now, match_mode, context],
        );
    }
    Json(json!({ "saved": true, "source": source, "target": target })).into_response()
}

pub async fn glossary_delete(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    if let Some(src) = q.get("source") {
        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute("DELETE FROM glossary_terms WHERE source = ?1", params![src]);
        }
    }
    Json(json!({ "deleted": true }))
}

pub async fn flashcards_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cards = state
        .load_app_state_value("flashcards.items")
        .ok()
        .flatten()
        .unwrap_or_else(|| json!([]));
    let total = cards.as_array().map(|a| a.len()).unwrap_or(0);
    let due = cards
        .as_array()
        .map(|a| a.iter().filter(|c| c.get("due").and_then(|v| v.as_bool()).unwrap_or(false)).count())
        .unwrap_or(0);
    Json(json!({ "cards": cards, "due": due, "dueCount": due, "total": total }))
}

pub async fn flashcards_review(Json(body): Json<Value>) -> impl IntoResponse {
    Json(json!({ "ok": true, "card": body }))
}

pub async fn reproduction_get(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let checklist = if let Ok(Some(mut v)) = state.load_app_state_value(&format!("reproduction:{key}")) {
        let mut inner = v
            .get("checklist")
            .filter(|c| c.is_object())
            .cloned()
            .unwrap_or_else(|| v.clone());
        if let Some(obj) = inner.as_object_mut() {
            obj.entry("revisions".to_string()).or_insert_with(|| json!({}));
            obj.entry("analyses".to_string()).or_insert_with(|| json!({}));
            obj.entry("repoChecks".to_string()).or_insert_with(|| json!({}));
            obj.entry("repos".to_string()).or_insert_with(|| json!([]));
            obj.entry("tasks".to_string()).or_insert_with(|| json!([]));
            obj.entry("updatedAt".to_string()).or_insert_with(|| json!(""));
        }
        let _ = &mut v;
        inner
    } else {
        json!({
            "revisions": {},
            "analyses": {},
            "repoChecks": {},
            "plan": null,
            "tasks": [],
            "repos": [],
            "updatedAt": "",
        })
    };
    Json(json!({
        "key": key,
        "checklist": checklist,
        "revisions": checklist["revisions"],
        "analyses": checklist["analyses"],
        "repoChecks": checklist["repoChecks"],
    }))
}

pub async fn reproduction_patch(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let store_key = format!("reproduction:{key}");
    let mut current = state
        .load_app_state_value(&store_key)
        .ok()
        .flatten()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({ "revisions": {}, "analyses": {}, "repoChecks": {}, "tasks": [] }));
    let rev = body.get("revision").and_then(|v| v.as_str()).unwrap_or("default").to_string();
    let item_id = body
        .get("itemId")
        .or_else(|| body.get("id"))
        .or_else(|| body.get("taskId"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let task_obj = json!({
        "id": item_id,
        "status": body.get("status").and_then(|v| v.as_str()).unwrap_or(if body.get("done").and_then(|v| v.as_bool()).unwrap_or(false) { "done" } else { "todo" }),
        "note": body.get("note").and_then(|v| v.as_str()).unwrap_or(""),
        "updatedAt": now_iso(),
    });
    if !item_id.is_empty() {
        if let Some(revs) = current
            .as_object_mut()
            .and_then(|o| o.entry("revisions").or_insert_with(|| json!({})).as_object_mut())
        {
            let rev_map = revs.entry(rev).or_insert_with(|| json!({}));
            if let Some(rm) = rev_map.as_object_mut() {
                rm.insert(item_id, task_obj.clone());
            }
        }
    }
    let _ = state.save_app_state_value(&store_key, &current);
    Json(json!({ "ok": true, "task": task_obj }))
}

pub async fn reproduction_repo_checks(Json(body): Json<Value>) -> impl IntoResponse {
    let mut checks = Vec::new();
    if let Some(files) = body.get("files").and_then(|v| v.as_array()) {
        for f in files {
            if let Some(name) = f.as_str() {
                let low = name.to_lowercase();
                if low.ends_with("requirements.txt")
                    || low.ends_with("pyproject.toml")
                    || low.ends_with("environment.yml")
                    || low.ends_with("dockerfile")
                    || low.ends_with("readme.md")
                    || low.contains("train")
                    || low.contains("eval")
                {
                    checks.push(json!({
                        "file": name,
                        "status": "detected",
                        "label": name,
                    }));
                }
            }
        }
    }
    Json(json!({ "ok": true, "checks": checks, "results": checks }))
}

pub(crate) const IDEA_STORAGE_KEY: &str = "ideas";
const IDEA_LEGACY_STORAGE_KEY: &str = "research.ideas";
pub(crate) const IDEA_CANVAS_STORAGE_KEY: &str = "idea_canvas";
const IDEA_CANVAS_LEGACY_STORAGE_KEY: &str = "research.idea_canvas";
const MAX_CANVAS_BOARDS: usize = 48;
const MAX_CANVAS_NODES_BOARD: usize = 500;
const MAX_CANVAS_EDGES_BOARD: usize = 800;
const MAX_CANVAS_TITLE: usize = 200;
const MAX_CANVAS_DESC: usize = 600;
const MAX_CANVAS_CONTENT: usize = 16000;
const VALID_CANVAS_NODE_KINDS: [&str; 5] = ["status_region", "custom_region", "idea", "note", "paper"];
const VALID_IDEA_STATUSES: [&str; 5] = ["Idea", "Planned", "Running", "Rejected", "Adopted"];

/// 与原版 Go 一致：想法存于 `app_state.ideas`（Rust 重构早期误写为 `research.ideas`，读取时兼容旧键）。
pub(crate) fn load_idea_items(state: &AppState) -> Vec<Value> {
    for key in [IDEA_STORAGE_KEY, IDEA_LEGACY_STORAGE_KEY] {
        if let Ok(Some(v)) = state.load_app_state_value(key) {
            if let Some(arr) = v.as_array() {
                return arr.clone();
            }
        }
    }
    Vec::new()
}

pub(crate) fn save_idea_items_with_source(state: &AppState, items: &[Value], source: &str) {
    let _ = state.save_app_state_value(IDEA_STORAGE_KEY, &Value::Array(items.to_vec()));
    state.publish_sse(
        "ideas.updated",
        json!({
            "source": source,
            "kind": "ideas",
            "count": items.len(),
            "updatedAt": now_iso(),
        }),
    );
}

fn save_idea_items(state: &AppState, items: &[Value]) {
    save_idea_items_with_source(state, items, "web");
}

pub(crate) fn default_idea_canvas_state() -> Value {
    json!({ "version": 1, "activeBoardId": "", "boards": [] })
}

fn is_safe_canvas_id(id: &str) -> bool {
    if id.is_empty() || id.chars().count() > 300 {
        return false;
    }
    if matches!(id, "__proto__" | "constructor" | "prototype") {
        return false;
    }
    if id.contains('\0') || id.contains("..") || id.contains('/') || id.contains('\\') {
        return false;
    }
    let bytes = id.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return false;
    }
    true
}

/// 校验并规范化 `IdeaCanvasState`（`{version, activeBoardId, boards[{..., nodes[], edges[]}]}`），
/// 与原版 `normalizeIdeaCanvasState` 保持同一数据形状；缺失 `boards` 直接拒绝，避免前端拿到
/// 旧版 `{nodes, edges, viewport}` 形状后读取 `boards.length` 崩溃。
pub(crate) fn normalize_idea_canvas_state(body: Value) -> Result<Value, String> {
    let mut obj = match body {
        Value::Object(map) => map,
        _ => return Err("画布数据必须是 JSON 对象".to_string()),
    };
    let version = obj.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
    obj.insert("version".into(), json!(if version <= 0 { 1 } else { version }));
    let active = obj
        .get("activeBoardId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    obj.insert("activeBoardId".into(), json!(active));

    let raw_boards = obj
        .remove("boards")
        .ok_or_else(|| "画布数据缺少 boards 数组".to_string())?;
    let mut boards = match raw_boards {
        Value::Array(arr) => arr,
        Value::Null => Vec::new(),
        _ => return Err("画布数据缺少 boards 数组".to_string()),
    };
    if boards.len() > MAX_CANVAS_BOARDS {
        return Err(format!("画板数量上限 {MAX_CANVAS_BOARDS}"));
    }
    let mut seen_boards: HashSet<String> = HashSet::new();
    for (b_idx, board_val) in boards.iter_mut().enumerate() {
        let board = board_val
            .as_object_mut()
            .ok_or_else(|| format!("第 {} 个画板格式错误", b_idx + 1))?;
        let id = board
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if id.is_empty() {
            return Err(format!("第 {} 个画板缺少 id", b_idx + 1));
        }
        if !is_safe_canvas_id(&id) {
            return Err(format!("第 {} 个画板 id 非法: {id}", b_idx + 1));
        }
        if !seen_boards.insert(id.clone()) {
            return Err(format!("画板 id 重复: {id}"));
        }
        board.insert("id".into(), json!(id));
        let raw_name = board
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let name = if raw_name.is_empty() {
            "未命名画板".to_string()
        } else {
            raw_name
        };
        if name.chars().count() > MAX_CANVAS_TITLE {
            return Err(format!("画板名称过长（上限 {MAX_CANVAS_TITLE} 字）"));
        }
        board.insert("name".into(), json!(name));
        if let Some(desc) = board.get("description").and_then(|v| v.as_str()) {
            if desc.chars().count() > MAX_CANVAS_DESC {
                return Err(format!("画板描述过长（上限 {MAX_CANVAS_DESC} 字）"));
            }
        }

        let raw_nodes = board.remove("nodes").unwrap_or_else(|| Value::Array(Vec::new()));
        let mut nodes = match raw_nodes {
            Value::Array(arr) => arr,
            Value::Null => Vec::new(),
            _ => return Err(format!("画板 {id} 的 nodes 必须是数组")),
        };
        if nodes.len() > MAX_CANVAS_NODES_BOARD {
            return Err(format!("单个画板节点数量上限 {MAX_CANVAS_NODES_BOARD}"));
        }
        for (n_idx, node_val) in nodes.iter_mut().enumerate() {
            let node = node_val
                .as_object_mut()
                .ok_or_else(|| format!("第 {} 个节点格式错误", n_idx + 1))?;
            let nid = node
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if nid.is_empty() {
                return Err(format!("第 {} 个节点缺少 id", n_idx + 1));
            }
            node.insert("id".into(), json!(nid));
            let kind = node
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !VALID_CANVAS_NODE_KINDS.contains(&kind.as_str()) {
                return Err(format!("节点 {nid} 的 kind 非法: {kind}"));
            }
            let width = node.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if !(width > 0.0) {
                node.insert("width".into(), json!(236.0));
            }
            let height = node.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if !(height > 0.0) {
                node.insert("height".into(), json!(138.0));
            }
            let cols = node.get("gridColumns").and_then(|v| v.as_i64()).unwrap_or(0);
            if !(0..=12).contains(&cols) {
                node.insert("gridColumns".into(), json!(0));
            }
            let rows = node.get("gridRows").and_then(|v| v.as_i64()).unwrap_or(0);
            if !(0..=12).contains(&rows) {
                node.insert("gridRows".into(), json!(0));
            }
            if let Some(title) = node.get("title").and_then(|v| v.as_str()) {
                if title.chars().count() > MAX_CANVAS_TITLE {
                    return Err(format!("节点 {nid} 标题过长"));
                }
            }
            if let Some(content) = node.get("content").and_then(|v| v.as_str()) {
                if content.chars().count() > MAX_CANVAS_CONTENT {
                    return Err(format!(
                        "节点 {nid} 正文过长（上限 {MAX_CANVAS_CONTENT} 字）"
                    ));
                }
            }
            if kind == "status_region" {
                if let Some(status) = node.get("status").and_then(|v| v.as_str()) {
                    if !status.is_empty() && !VALID_IDEA_STATUSES.contains(&status) {
                        return Err(format!("节点 {nid} 的 status 非法: {status}"));
                    }
                }
            }
            if let Some(member_ids) = node.get("memberIds") {
                let valid = member_ids
                    .as_array()
                    .is_some_and(|arr| arr.iter().all(|v| v.is_string()));
                if !valid {
                    node.insert("memberIds".into(), Value::Array(Vec::new()));
                }
            }
        }
        board.insert("nodes".into(), Value::Array(nodes));

        let raw_edges = board.remove("edges").unwrap_or_else(|| Value::Array(Vec::new()));
        let mut edges = match raw_edges {
            Value::Array(arr) => arr,
            Value::Null => Vec::new(),
            _ => return Err(format!("画板 {id} 的 edges 必须是数组")),
        };
        if edges.len() > MAX_CANVAS_EDGES_BOARD {
            return Err(format!("单个画板连线数量上限 {MAX_CANVAS_EDGES_BOARD}"));
        }
        for (e_idx, edge_val) in edges.iter_mut().enumerate() {
            let edge = edge_val
                .as_object_mut()
                .ok_or_else(|| format!("第 {} 条连线格式错误", e_idx + 1))?;
            for field in ["id", "source", "target"] {
                let trimmed = edge
                    .get(field)
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if trimmed.is_empty() {
                    return Err(format!("第 {} 条连线缺少端点或 id", e_idx + 1));
                }
                edge.insert(field.into(), json!(trimmed));
            }
            if let Some(label) = edge.get("label").and_then(|v| v.as_str()) {
                if label.chars().count() > MAX_CANVAS_TITLE {
                    return Err(format!("连线标签过长（上限 {MAX_CANVAS_TITLE} 字）"));
                }
            }
        }
        board.insert("edges".into(), Value::Array(edges));
        if board
            .get("updatedAt")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        {
            board.insert("updatedAt".into(), json!(now_iso()));
        }
    }
    obj.insert("boards".into(), Value::Array(boards));
    Ok(Value::Object(obj))
}

/// 读取画布：优先原版键 `idea_canvas`；兼容 Rust 早期误写的 `research.idea_canvas`
///（仅当其中已是多画板结构时采用；旧单画布 `{nodes,edges,viewport}` 视为无数据）。
pub(crate) fn load_idea_canvas_state(state: &AppState) -> Result<Option<Value>, String> {
    if let Ok(Some(value)) = state.load_app_state_value(IDEA_CANVAS_STORAGE_KEY) {
        return normalize_idea_canvas_state(value).map(Some);
    }
    if let Ok(Some(legacy)) = state.load_app_state_value(IDEA_CANVAS_LEGACY_STORAGE_KEY) {
        if legacy.get("boards").and_then(|v| v.as_array()).is_some() {
            if let Ok(normalized) = normalize_idea_canvas_state(legacy) {
                return Ok(Some(normalized));
            }
        }
    }
    Ok(None)
}

pub(crate) fn save_idea_canvas_state_with_source(
    state: &AppState,
    body: Value,
    source: &str,
) -> Result<Value, String> {
    let canvas = normalize_idea_canvas_state(body)?;
    state
        .save_app_state_value(IDEA_CANVAS_STORAGE_KEY, &canvas)
        .map_err(|e| format!("保存画布失败: {e}"))?;
    state.publish_sse(
        "ideas.updated",
        json!({
            "source": source,
            "kind": "canvas",
            "updatedAt": now_iso(),
        }),
    );
    Ok(canvas)
}

pub async fn ideas_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let items = load_idea_items(&state);
    let total = items.len();
    Json(json!({ "ideas": items, "total": total }))
}

pub async fn ideas_create(
    State(state): State<Arc<AppState>>,
    Json(mut body): Json<Value>,
) -> impl IntoResponse {
    let id = format!("idea-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let now = now_iso();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".into(), json!(id));
        obj.entry("createdAt").or_insert_with(|| json!(now));
        obj.insert("updatedAt".into(), json!(now));
    }
    let mut items = load_idea_items(&state);
    items.insert(0, body.clone());
    save_idea_items(&state, &items);
    (StatusCode::CREATED, Json(body))
}

pub async fn idea_patch(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(patch): Json<Value>,
) -> impl IntoResponse {
    let mut items = load_idea_items(&state);
    let mut updated = Value::Null;
    for item in &mut items {
        if item.get("id").and_then(|v| v.as_str()) == Some(id.as_str()) {
            if let (Some(dst), Some(src)) = (item.as_object_mut(), patch.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
                dst.insert("updatedAt".into(), json!(now_iso()));
            }
            updated = item.clone();
            break;
        }
    }
    save_idea_items(&state, &items);
    Json(updated)
}

pub async fn idea_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let mut items = load_idea_items(&state);
    items.retain(|i| i.get("id").and_then(|v| v.as_str()) != Some(id.as_str()));
    save_idea_items(&state, &items);
    Json(json!({ "deleted": true }))
}

pub async fn idea_canvas_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match load_idea_canvas_state(&state) {
        Ok(Some(canvas)) => Json(canvas).into_response(),
        Ok(None) => Json(default_idea_canvas_state()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("画布数据已损坏: {e}")).into_response(),
    }
}

pub async fn idea_canvas_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    match save_idea_canvas_state_with_source(&state, body, "web") {
        Ok(canvas) => Json(canvas).into_response(),
        Err(e) => {
            if e.starts_with("保存画布失败:") {
                api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response()
            } else {
                api_err(StatusCode::BAD_REQUEST, e).into_response()
            }
        }
    }
}

// ==================== Knowledge Graph (跨文献知识图谱，直读原版 knowledge-graph) ====================

pub async fn graph_list(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let category = q.get("category").cloned().unwrap_or_default();
    let meta_map = load_meta_map(&state);

    // 获取在库未删除的文档集合
    let mut allowed_docs: HashSet<String> = HashSet::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT id FROM documents") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for id in rows.flatten() {
                    let deleted = meta_map
                        .get(&id)
                        .and_then(|v| v.get("deleted"))
                        .and_then(|d| d.as_bool())
                        .unwrap_or(false);
                    if deleted {
                        continue;
                    }
                    if !category.is_empty() {
                        let has_cat = meta_map
                            .get(&id)
                            .and_then(|v| v.get("categories"))
                            .and_then(|c| c.as_array())
                            .map(|a| a.iter().any(|x| x.as_str() == Some(category.as_str())))
                            .unwrap_or(false);
                        if !has_cat {
                            continue;
                        }
                    }
                    allowed_docs.insert(id);
                }
            }
        }
    }
    let total_documents = allowed_docs.len();

    let raw_graph = state
        .load_app_state_value("knowledge-graph")
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({ "promptVersion": "v2", "docs": {} }));
    let prompt_version = raw_graph
        .get("promptVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("v2")
        .to_string();
    let docs_obj = raw_graph
        .get("docs")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let mut doc_keys: Vec<String> = docs_obj
        .keys()
        .filter(|k| allowed_docs.contains(*k))
        .cloned()
        .collect();
    doc_keys.sort();
    let mut pending_keys: Vec<String> = allowed_docs
        .iter()
        .filter(|k| !docs_obj.contains_key(*k))
        .cloned()
        .collect();
    pending_keys.sort();

    // 合并跨文献实体与关系（对齐 Go handleGraphList 输出）
    struct NodeAcc {
        id: String,
        label: String,
        kind: String,
        docs: Vec<String>,
        aliases: Vec<String>,
    }
    let mut nodes_map: HashMap<String, NodeAcc> = HashMap::new();
    let mut nodes_order: Vec<String> = Vec::new();
    let mut edges_map: HashMap<String, Value> = HashMap::new();
    let mut edges_order: Vec<String> = Vec::new();
    let mut papers = Vec::new();
    let mut raw_entity_count = 0usize;

    for key in &doc_keys {
        let Some(doc) = docs_obj.get(key) else { continue };
        let title = doc.get("title").and_then(|v| v.as_str()).unwrap_or(key).to_string();
        let extracted_at = doc.get("extractedAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let ents = doc.get("entities").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let rels = doc.get("relations").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        papers.push(json!({
            "key": key,
            "title": title,
            "extractedAt": extracted_at,
            "nodeCount": ents.len(),
            "relationCount": rels.len(),
            "dropped": 0,
            "entities": ents.len(),
            "relations": rels.len(),
        }));

        let mut local_to_global: HashMap<String, String> = HashMap::new();
        for e in &ents {
            raw_entity_count += 1;
            let raw_id = e.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
            let label = e.get("label").and_then(|v| v.as_str()).unwrap_or(raw_id).trim();
            if raw_id.is_empty() && label.is_empty() {
                continue;
            }
            let norm = (if !raw_id.is_empty() { raw_id } else { label }).to_lowercase();
            let kind = e.get("kind").and_then(|v| v.as_str()).unwrap_or("concept").to_string();
            local_to_global.insert(raw_id.to_string(), norm.clone());
            local_to_global.insert(norm.clone(), norm.clone());
            let entry = nodes_map.entry(norm.clone()).or_insert_with(|| {
                nodes_order.push(norm.clone());
                NodeAcc {
                    id: norm.clone(),
                    label: label.to_string(),
                    kind: kind.clone(),
                    docs: Vec::new(),
                    aliases: Vec::new(),
                }
            });
            if !entry.docs.contains(key) {
                entry.docs.push(key.clone());
            }
            if let Some(als) = e.get("aliases").and_then(|v| v.as_array()) {
                for a in als {
                    if let Some(s) = a.as_str() {
                        if !entry.aliases.iter().any(|x| x.eq_ignore_ascii_case(s)) {
                            entry.aliases.push(s.to_string());
                        }
                    }
                }
            }
        }

        for r in &rels {
            let from_raw = r.get("from").and_then(|v| v.as_str()).unwrap_or("").trim();
            let to_raw = r.get("to").and_then(|v| v.as_str()).unwrap_or("").trim();
            let rlabel = r.get("label").and_then(|v| v.as_str()).unwrap_or("").trim();
            let from = local_to_global
                .get(from_raw)
                .cloned()
                .unwrap_or_else(|| from_raw.to_lowercase());
            let to = local_to_global
                .get(to_raw)
                .cloned()
                .unwrap_or_else(|| to_raw.to_lowercase());
            if !nodes_map.contains_key(&from) || !nodes_map.contains_key(&to) {
                continue;
            }
            let eid = format!("{from}→{to}→{rlabel}");
            let edge = edges_map.entry(eid.clone()).or_insert_with(|| {
                edges_order.push(eid.clone());
                json!({
                    "id": eid,
                    "from": from,
                    "to": to,
                    "label": rlabel,
                    "docs": [],
                    "evidence": [],
                })
            });
            if let Some(docs_arr) = edge.get_mut("docs").and_then(|v| v.as_array_mut()) {
                if !docs_arr.iter().any(|x| x.as_str() == Some(key.as_str())) {
                    docs_arr.push(json!(key));
                }
            }
            if let Some(evs) = r.get("evidence").and_then(|v| v.as_array()) {
                if let Some(ev_arr) = edge.get_mut("evidence").and_then(|v| v.as_array_mut()) {
                    for ev in evs.iter().take(4) {
                        ev_arr.push(json!({
                            "paperKey": key,
                            "paperTitle": title,
                            "page": ev.get("page").and_then(|p| p.as_i64()).unwrap_or(1),
                            "excerpt": ev.get("excerpt").and_then(|x| x.as_str()).unwrap_or(""),
                        }));
                    }
                }
            }
        }
    }

    let mut cross_nodes = 0usize;
    let mut conclusions = 0usize;
    let nodes: Vec<Value> = nodes_order
        .iter()
        .filter_map(|id| nodes_map.get(id))
        .map(|n| {
            if n.docs.len() > 1 {
                cross_nodes += 1;
            }
            if n.kind == "conclusion" {
                conclusions += 1;
            }
            json!({
                "id": n.id,
                "label": n.label,
                "kind": n.kind,
                "docs": n.docs,
                "aliases": n.aliases,
            })
        })
        .collect();
    let mut cross_edges = 0usize;
    let edges: Vec<Value> = edges_order
        .iter()
        .filter_map(|id| edges_map.get(id))
        .cloned()
        .map(|e| {
            if e.get("docs").and_then(|d| d.as_array()).map(|a| a.len()).unwrap_or(0) > 1 {
                cross_edges += 1;
            }
            e
        })
        .collect();

    Json(json!({
        "nodes": nodes,
        "edges": edges,
        "papers": papers,
        "pendingKeys": pending_keys,
        "totalDocuments": total_documents,
        "scopeCategory": category,
        "stats": {
            "promptVersion": prompt_version,
            "documents": doc_keys.len(),
            "nodes": nodes.len(),
            "edges": edges.len(),
            "conclusions": conclusions,
            "crossDocumentNodes": cross_nodes,
            "crossDocumentEdges": cross_edges,
            "mergedEntities": raw_entity_count.saturating_sub(nodes.len()),
            "conclusionRatio": 0.0,
        }
    }))
}

pub async fn graph_overrides_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut ov = state
        .load_app_state_value("knowledge-graph.overrides")
        .ok()
        .flatten()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    if let Some(obj) = ov.as_object_mut() {
        obj.entry("renames").or_insert_with(|| json!({}));
        obj.entry("merges").or_insert_with(|| json!([]));
        obj.entry("hidden").or_insert_with(|| json!([]));
    }
    Json(ov)
}

pub async fn graph_overrides_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let _ = state.save_app_state_value("knowledge-graph.overrides", &body);
    Json(body)
}

pub async fn graph_delete_doc(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    if let Ok(Some(mut g)) = state.load_app_state_value("knowledge-graph") {
        if let Some(docs) = g.get_mut("docs").and_then(|v| v.as_object_mut()) {
            docs.remove(&key);
        }
        let _ = state.save_app_state_value("knowledge-graph", &g);
    }
    Json(json!({ "deleted": true, "key": key }))
}

pub async fn reproduction_analyze(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut source_text = body
        .get("value")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if source_text.is_empty() {
        if let Ok(conn) = state.db_lock() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page LIMIT 20",
            ) {
                if let Ok(rows) = stmt.query_map(params![key], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (p, t) in rows.flatten() {
                        source_text.push_str(&format!("=== Page {p} ===\n{t}\n\n"));
                        if source_text.len() > 20_000 {
                            break;
                        }
                    }
                }
            }
        }
    }
    if source_text.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "复现分析输入与文档正文均为空").into_response();
    }

    let cfg = crate::routes::ai::load_cfg(&state);
    let msgs = vec![
        readx_ai::ChatMessage {
            role: "system".into(),
            content: "你是论文复现核查专家。请从给定内容中梳理复现核查分组，输出严格 JSON 对象：{\"groups\": [{\"id\": \"env\", \"label\": \"环境与依赖\", \"items\": [{\"id\": \"env-1\", \"text\": \"...\", \"known\": true}]}]}，分组覆盖环境依赖、数据集、超参数、代码仓库与评估指标。不要输出额外文字。".into(),
        },
        readx_ai::ChatMessage {
            role: "user".into(),
            content: source_text.chars().take(20_000).collect(),
        },
    ];

    let revision = format!("rev-{}", &Uuid::new_v4().simple().to_string()[..10]);
    let raw_groups: Vec<Value> = match state.ai_client.chat(&cfg, &msgs).await {
        Ok(r) => {
            let trimmed = r.content.trim();
            let json_slice = trimmed
                .find('{')
                .and_then(|s| trimmed.rfind('}').map(|e| &trimmed[s..=e]))
                .unwrap_or(trimmed);
            serde_json::from_str::<Value>(json_slice)
                .ok()
                .and_then(|v| v.get("groups").and_then(|g| g.as_array()).cloned())
                .unwrap_or_default()
        }
        Err(e) => return api_err(StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
    };

    let mut summary_groups = Vec::new();
    let mut unknown_count = 0usize;
    for g in &raw_groups {
        let id = g.get("id").and_then(|v| v.as_str()).unwrap_or("group").to_string();
        let label = g.get("label").and_then(|v| v.as_str()).unwrap_or(&id).to_string();
        let items = g.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        for it in &items {
            if it.get("known").and_then(|v| v.as_bool()) == Some(false) {
                unknown_count += 1;
            }
        }
        summary_groups.push(json!({
            "id": id,
            "label": label,
            "count": items.len(),
        }));
    }

    let store_key = format!("reproduction:{key}");
    let mut current = state
        .load_app_state_value(&store_key)
        .ok()
        .flatten()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({ "revisions": {}, "analyses": {}, "repoChecks": {}, "tasks": [] }));
    if let Some(obj) = current.as_object_mut() {
        obj.insert("updatedAt".into(), json!(now_iso()));
        let analyses = obj.entry("analyses".to_string()).or_insert_with(|| json!({}));
        if let Some(am) = analyses.as_object_mut() {
            am.insert(
                revision.clone(),
                json!({
                    "revision": revision,
                    "groups": raw_groups,
                    "unknownCount": unknown_count,
                    "analyzedAt": now_iso(),
                }),
            );
        }
    }
    let _ = state.save_app_state_value(&store_key, &current);

    Json(json!({
        "ok": true,
        "revision": revision,
        "groups": summary_groups,
        "unknownCount": unknown_count,
    }))
    .into_response()
}

fn graph_jobs_registry() -> &'static std::sync::Mutex<HashMap<String, Value>> {
    static REG: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Value>>> = std::sync::OnceLock::new();
    REG.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

async fn extract_single_doc_graph(
    state: &Arc<AppState>,
    key: &str,
    force: bool,
) -> Result<(bool, Value, Value), String> {
    let mut g = state
        .load_app_state_value("knowledge-graph")
        .ok()
        .flatten()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({ "promptVersion": "v2", "docs": {} }));

    if !force {
        if let Some(existing) = g.pointer(&format!("/docs/{key}")) {
            let title = existing.get("title").and_then(|v| v.as_str()).unwrap_or(key).to_string();
            let extracted_at = existing.get("extractedAt").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let ents = existing.get("entities").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
            let rels = existing.get("relations").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
            let paper = json!({
                "key": key,
                "title": title,
                "extractedAt": extracted_at,
                "nodeCount": ents,
                "relationCount": rels,
                "dropped": 0,
            });
            let stats = json!({
                "entities": ents,
                "relations": rels,
                "conclusions": 0,
                "conclusionLinks": 0,
                "conclusionRatio": 0.0,
                "conclusionQuotaMet": true,
                "mergedEntities": 0,
                "dropped": 0,
                "droppedVocabulary": 0,
                "droppedEndpoint": 0,
                "droppedEvidence": 0,
                "droppedOther": 0,
            });
            return Ok((true, paper, stats));
        }
    }

    let mut title = key.to_string();
    let mut excerpt = String::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(Some(t)) = conn
            .query_row("SELECT title FROM documents WHERE id = ?1", params![key], |r| {
                r.get::<_, String>(0)
            })
            .optional()
        {
            if !t.trim().is_empty() {
                title = t;
            }
        }
        if let Ok(mut stmt) = conn.prepare(
            "SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page LIMIT 16",
        ) {
            if let Ok(rows) = stmt.query_map(params![key], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            }) {
                for (p, t) in rows.flatten() {
                    if !t.trim().is_empty() {
                        excerpt.push_str(&format!("=== Page {p} ===\n{t}\n\n"));
                    }
                    if excerpt.len() > 20_000 {
                        break;
                    }
                }
            }
        }
    }
    if excerpt.trim().is_empty() {
        return Err(format!("文档 {key} 正文为空，无法抽取知识图谱"));
    }

    let cfg = crate::routes::ai::load_cfg(state);
    let msgs = vec![
        readx_ai::ChatMessage {
            role: "system".into(),
            content: "你是学术知识图谱抽取器。请从论文节选中抽取关键概念、方法、数据集、指标与结论实体及其关系，严格返回 JSON 对象：{\"entities\": [{\"id\": \"e1\", \"label\": \"名称\", \"kind\": \"method|dataset|metric|concept|conclusion\", \"aliases\": []}], \"relations\": [{\"from\": \"e1\", \"to\": \"e2\", \"label\": \"关系动词\", \"evidence\": [{\"page\": 1, \"quote\": \"原文依据\"}]}]}，不要输出其他文本。".into(),
        },
        readx_ai::ChatMessage {
            role: "user".into(),
            content: format!("论文标题：{title}\n\n{excerpt}"),
        },
    ];
    let reply = state.ai_client.chat(&cfg, &msgs).await.map_err(|e| e.to_string())?;
    let trimmed = reply.content.trim();
    let json_slice = trimmed
        .find('{')
        .and_then(|s| trimmed.rfind('}').map(|e| &trimmed[s..=e]))
        .unwrap_or(trimmed);
    let parsed: Value = serde_json::from_str(json_slice).unwrap_or_else(|_| json!({ "entities": [], "relations": [] }));
    let entities = parsed.get("entities").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let relations = parsed.get("relations").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let conclusions = entities
        .iter()
        .filter(|e| e.get("kind").and_then(|v| v.as_str()) == Some("conclusion"))
        .count();
    let now = now_iso();

    if let Some(obj) = g.as_object_mut() {
        obj.entry("promptVersion".to_string()).or_insert_with(|| json!("v2"));
        let docs = obj.entry("docs".to_string()).or_insert_with(|| json!({}));
        if let Some(dm) = docs.as_object_mut() {
            dm.insert(
                key.to_string(),
                json!({
                    "key": key,
                    "title": title,
                    "extractedAt": now,
                    "entities": entities,
                    "relations": relations,
                }),
            );
        }
    }
    let _ = state.save_app_state_value("knowledge-graph", &g);

    let paper = json!({
        "key": key,
        "title": title,
        "extractedAt": now,
        "nodeCount": entities.len(),
        "relationCount": relations.len(),
        "dropped": 0,
    });
    let ratio = if entities.is_empty() {
        0.0
    } else {
        conclusions as f64 / entities.len() as f64
    };
    let stats = json!({
        "entities": entities.len(),
        "relations": relations.len(),
        "conclusions": conclusions,
        "conclusionLinks": 0,
        "conclusionRatio": ratio,
        "conclusionQuotaMet": conclusions > 0,
        "mergedEntities": 0,
        "dropped": 0,
        "droppedVocabulary": 0,
        "droppedEndpoint": 0,
        "droppedEvidence": 0,
        "droppedOther": 0,
    });
    Ok((false, paper, stats))
}

pub async fn graph_extract(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let key = body
        .get("key")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if key.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少论文 key").into_response();
    }
    let force = body.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
    match extract_single_doc_graph(&state, &key, force).await {
        Ok((skipped, paper, stats)) => Json(json!({
            "skipped": skipped,
            "paper": paper,
            "stats": stats,
        }))
        .into_response(),
        Err(msg) => api_err(StatusCode::BAD_GATEWAY, msg).into_response(),
    }
}

pub async fn graph_jobs_start(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let force = body.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut keys: Vec<String> = body
        .get("keys")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();

    if keys.is_empty() {
        if let Ok(conn) = state.db_lock() {
            if let Ok(mut stmt) = conn.prepare("SELECT id FROM documents ORDER BY created_at DESC LIMIT 200") {
                if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                    keys = rows.flatten().collect();
                }
            }
        }
    }

    let id = format!("graph-job-{}", &Uuid::new_v4().simple().to_string()[..10]);
    let total = keys.len();
    let initial = json!({
        "id": id,
        "kind": "graph_extract",
        "state": if total == 0 { "succeeded" } else { "running" },
        "percent": if total == 0 { 100 } else { 0 },
        "progress": format!("0 / {total}"),
    });
    if let Ok(mut reg) = graph_jobs_registry().lock() {
        reg.insert(id.clone(), initial.clone());
    }

    if total > 0 {
        let state_bg = state.clone();
        let id_bg = id.clone();
        tokio::spawn(async move {
            for (idx, k) in keys.iter().enumerate() {
                let cancelled = graph_jobs_registry()
                    .lock()
                    .ok()
                    .and_then(|reg| reg.get(&id_bg).and_then(|v| v.get("state")).and_then(|s| s.as_str()).map(|s| s == "cancelled"))
                    .unwrap_or(false);
                if cancelled {
                    return;
                }
                let _ = extract_single_doc_graph(&state_bg, k, force).await;
                let done = idx + 1;
                let pct = ((done * 100) / total).min(100);
                if let Ok(mut reg) = graph_jobs_registry().lock() {
                    if let Some(job) = reg.get_mut(&id_bg) {
                        if job.get("state").and_then(|s| s.as_str()) == Some("cancelled") {
                            return;
                        }
                        job["percent"] = json!(pct);
                        job["progress"] = json!(format!("{done} / {total}"));
                        if done >= total {
                            job["state"] = json!("succeeded");
                        }
                    }
                }
            }
        });
    }

    Json(initial).into_response()
}

pub async fn graph_jobs_get(Path(id): Path<String>) -> impl IntoResponse {
    if let Ok(reg) = graph_jobs_registry().lock() {
        if let Some(job) = reg.get(&id) {
            return Json(job.clone()).into_response();
        }
    }
    api_err(StatusCode::NOT_FOUND, "图谱批量任务不存在").into_response()
}

pub async fn graph_jobs_cancel(Path(id): Path<String>) -> impl IntoResponse {
    if let Ok(mut reg) = graph_jobs_registry().lock() {
        if let Some(job) = reg.get_mut(&id) {
            job["state"] = json!("cancelled");
            return Json(job.clone()).into_response();
        }
    }
    Json(json!({
        "id": id,
        "kind": "graph_extract",
        "state": "cancelled",
        "percent": 0,
        "progress": "已取消",
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_canvas_uses_multi_board_shape_expected_by_frontend() {
        let canvas = default_idea_canvas_state();
        assert_eq!(canvas["version"], 1);
        assert_eq!(canvas["activeBoardId"], "");
        assert!(canvas["boards"].as_array().unwrap().is_empty());
        assert!(canvas.get("nodes").is_none());
    }

    #[test]
    fn normalize_canvas_fills_missing_arrays_and_defaults() {
        let raw = json!({
            "boards": [{
                "id": "board-main",
                "name": "  ",
                "nodes": [
                    {"id": " n1 ", "kind": "note", "width": 0, "height": -4, "gridColumns": 99},
                    {"id": "n2", "kind": "custom_region", "memberIds": ["idea-1"]}
                ],
                "edges": [{"id": " e1 ", "source": " n1 ", "target": "n2 "}]
            }]
        });
        let canvas = normalize_idea_canvas_state(raw).unwrap();
        assert_eq!(canvas["version"], 1);
        assert_eq!(canvas["activeBoardId"], "");
        let board = &canvas["boards"][0];
        assert_eq!(board["name"], "未命名画板");
        assert_eq!(board["nodes"][0]["id"], "n1");
        assert_eq!(board["nodes"][0]["width"], 236.0);
        assert_eq!(board["nodes"][0]["height"], 138.0);
        assert_eq!(board["nodes"][0]["gridColumns"], 0);
        assert_eq!(board["nodes"][1]["memberIds"], json!(["idea-1"]));
        assert_eq!(board["edges"][0]["id"], "e1");
        assert_eq!(board["edges"][0]["source"], "n1");
        assert!(board["updatedAt"].as_str().is_some_and(|s| !s.is_empty()));

        let blank = normalize_idea_canvas_state(json!({
            "version": 2,
            "boards": [{"id": "b1", "nodes": null, "edges": null}]
        }))
        .unwrap();
        assert_eq!(blank["version"], 2);
        assert_eq!(blank["boards"][0]["nodes"], json!([]));
        assert_eq!(blank["boards"][0]["edges"], json!([]));
    }

    #[test]
    fn normalize_canvas_rejects_legacy_single_canvas_and_bad_input() {
        assert!(normalize_idea_canvas_state(json!({"nodes": [], "edges": [], "viewport": {}})).is_err());
        assert!(normalize_idea_canvas_state(json!({"boards": "oops"})).is_err());
        assert!(normalize_idea_canvas_state(json!({"boards": [{"id": "a/b"}]})).is_err());
        assert!(normalize_idea_canvas_state(json!({"boards": [{"id": "b1", "nodes": [{"id": "n1", "kind": "weird"}]}]})).is_err());
        assert!(normalize_idea_canvas_state(json!({"boards": [
            {"id": "b1"}, {"id": "b1"}
        ]}))
        .is_err());
        assert!(normalize_idea_canvas_state(json!({"boards": [{"id": "b1", "edges": [{"id": "e1", "source": "a"}]}]})).is_err());
    }
}
