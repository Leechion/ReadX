use crate::routes::meta::load_meta_map;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Datelike, Duration, Local, NaiveDate};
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

// ==================== Calendar & Reading Duration (阅读日历与阅读时长) ====================

fn local_day_key(stamp: &str) -> Option<String> {
    let dt = DateTime::parse_from_rfc3339(stamp.trim()).ok()?;
    Some(dt.with_timezone(&Local).format("%Y-%m-%d").to_string())
}

/// POST /v1/readings/{key}/heartbeat — 记录论文活跃阅读时长（按自然日累加秒数）
pub async fn record_reading_heartbeat(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let delta_sec = body
        .get("deltaSec")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        .clamp(0, 14_400);
    if delta_sec <= 0 {
        return Json(json!({ "ok": true, "durationSec": 0 })).into_response();
    }
    let today = Local::now().format("%Y-%m-%d").to_string();
    let now = now_iso();
    let Ok(conn) = state.db_lock() else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "数据库锁定失败").into_response();
    };
    let doc_id: Option<String> = conn
        .query_row(
            "SELECT id FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
            params![key.trim()],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let Some(doc_id) = doc_id else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应论文").into_response();
    };
    let _ = conn.execute(
        "INSERT INTO reading_sessions(date, document_id, duration_sec, updated_at)
         VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(date, document_id) DO UPDATE SET
           duration_sec = duration_sec + excluded.duration_sec,
           updated_at = excluded.updated_at",
        params![today, doc_id, delta_sec, now],
    );
    let total_today: i64 = conn
        .query_row(
            "SELECT duration_sec FROM reading_sessions WHERE date = ?1 AND document_id = ?2",
            params![today, doc_id],
            |r| r.get(0),
        )
        .unwrap_or(delta_sec);
    Json(json!({
        "ok": true,
        "date": today,
        "durationSec": total_today,
    }))
    .into_response()
}

pub async fn get_calendar(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let meta = load_meta_map(&state);
    let mut by_day: HashMap<String, HashMap<String, Value>> = HashMap::new();
    let mut reading_days: HashSet<String> = HashSet::new();
    let mut ann_days: HashSet<String> = HashSet::new();
    let mut latest_pages: HashMap<String, i64> = HashMap::new();
    let mut total_duration_sec: i64 = 0;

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
        // 1. 先加载所有阅读位置（用于页码 + 兼容历史未采集时长的阅读记录）
        let mut loc_rows_buf: Vec<(String, String, String, String, String, String)> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT l.document_id, d.key, l.location_json, l.updated_at, d.title, d.format
             FROM reading_locations l JOIN documents d ON d.id = l.document_id",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            }) {
                for row in rows.flatten() {
                    let page = serde_json::from_str::<Value>(&row.2)
                        .ok()
                        .filter(|v| v.get("kind").and_then(|k| k.as_str()).unwrap_or("pdf") == "pdf")
                        .and_then(|v| v.get("page").and_then(|p| p.as_i64()))
                        .unwrap_or(0);
                    if page > 0 {
                        latest_pages.insert(row.0.clone(), page);
                    }
                    loc_rows_buf.push(row);
                }
            }
        }

        // 2. 加载真实的每日阅读时长记录（reading_sessions）
        if let Ok(mut stmt) = conn.prepare(
            "SELECT s.date, s.document_id, d.key, s.duration_sec, s.updated_at, d.title, d.format
             FROM reading_sessions s JOIN documents d ON d.id = s.document_id
             WHERE s.duration_sec > 0",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            }) {
                for (day, doc_id, doc_key, dur_sec, updated_at, title, format) in rows.flatten() {
                    let eff_key = if doc_key.is_empty() { doc_id.clone() } else { doc_key };
                    if meta
                        .get(&eff_key)
                        .or_else(|| meta.get(&doc_id))
                        .and_then(|v| v.get("deleted"))
                        .and_then(|d| d.as_bool())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    total_duration_sec += dur_sec.max(0);
                    let day_tag = format!("{doc_id}|{day}");
                    let mut paper = json!({
                        "key": eff_key,
                        "title": title,
                        "format": format,
                        "updatedAt": updated_at,
                        "durationSec": dur_sec.max(0),
                        "hasReading": reading_days.contains(&day_tag),
                        "hasAnnotation": ann_days.contains(&day_tag),
                    });
                    if let Some(&pg) = latest_pages.get(&doc_id) {
                        paper["page"] = json!(pg);
                    }
                    by_day.entry(day).or_default().insert(eff_key, paper);
                }
            }
        }

        // 3. 合并历史上仅有 reading_locations 但尚无 reading_sessions 的记录
        for (doc_id, doc_key, _loc_raw, updated_at, title, format) in loc_rows_buf {
            let eff_key = if doc_key.is_empty() { doc_id.clone() } else { doc_key };
            if meta
                .get(&eff_key)
                .or_else(|| meta.get(&doc_id))
                .and_then(|v| v.get("deleted"))
                .and_then(|d| d.as_bool())
                .unwrap_or(false)
            {
                continue;
            }
            let Some(day) = local_day_key(&updated_at) else {
                continue;
            };
            let day_map = by_day.entry(day.clone()).or_default();
            if day_map.contains_key(&eff_key) {
                continue;
            }
            let day_tag = format!("{doc_id}|{day}");
            let mut paper = json!({
                "key": eff_key,
                "title": title,
                "format": format,
                "updatedAt": updated_at,
                "durationSec": 0,
                "hasReading": reading_days.contains(&day_tag),
                "hasAnnotation": ann_days.contains(&day_tag),
            });
            if let Some(&pg) = latest_pages.get(&doc_id) {
                paper["page"] = json!(pg);
            }
            day_map.insert(eff_key, paper);
        }
    }

    let mut unique_papers: HashSet<String> = HashSet::new();
    let mut days: Vec<Value> = by_day
        .into_iter()
        .map(|(date, paper_map)| {
            let mut papers: Vec<Value> = paper_map.into_values().collect();
            for p in &papers {
                if let Some(k) = p["key"].as_str() {
                    unique_papers.insert(k.to_string());
                }
            }
            papers.sort_by(|a, b| {
                let da = a["durationSec"].as_i64().unwrap_or(0);
                let db = b["durationSec"].as_i64().unwrap_or(0);
                db.cmp(&da)
                    .then_with(|| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()))
            });
            let day_dur: i64 = papers
                .iter()
                .map(|p| p["durationSec"].as_i64().unwrap_or(0))
                .sum();
            let count = papers.len();
            json!({
                "date": date,
                "count": count,
                "totalDurationSec": day_dur,
                "papers": papers,
            })
        })
        .collect();
    days.sort_by(|a, b| a["date"].as_str().cmp(&b["date"].as_str()));

    let mut daily_activity: HashMap<NaiveDate, (i64, usize)> = HashMap::new();
    for day in &days {
        if let Some(date_str) = day["date"].as_str() {
            if let Ok(date) = NaiveDate::parse_from_str(date_str, "%Y-%m-%d") {
                let dur = day["totalDurationSec"].as_i64().unwrap_or(0).max(0);
                let count = day["count"].as_u64().unwrap_or(0) as usize;
                daily_activity.insert(date, (dur, count));
            }
        }
    }
    let today_date = Local::now().date_naive();
    let daily_goal_minutes = load_daily_goal_minutes(&state);
    let goals = compute_reading_goals_summary(&daily_activity, today_date, daily_goal_minutes);

    Json(json!({
        "days": days,
        "totalPapers": unique_papers.len(),
        "totalDurationSec": total_duration_sec,
        "basis": "按自然日统计活跃阅读时长与读过的论文。",
        "goals": {
            "dailyGoalMinutes": goals.daily_goal_minutes,
            "todaySeconds": goals.today_seconds,
            "currentStreakDays": goals.current_streak_days,
            "longestStreakDays": goals.longest_streak_days,
            "thisWeekSeconds": goals.this_week_seconds,
            "lastWeekSeconds": goals.last_week_seconds,
            "weekDeltaPct": goals.week_delta_pct,
        },
    }))
}

const READING_GOALS_KEY: &str = "reading.goals";
const DEFAULT_DAILY_GOAL_MINUTES: u32 = 30;
const MIN_DAILY_GOAL_MINUTES: u32 = 5;
const MAX_DAILY_GOAL_MINUTES: u32 = 480;

fn parse_daily_goal_minutes(val: Option<&Value>) -> Option<u32> {
    let v = val?;
    if let Some(n) = v.as_i64() {
        return Some(
            n.clamp(MIN_DAILY_GOAL_MINUTES as i64, MAX_DAILY_GOAL_MINUTES as i64) as u32,
        );
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() {
            return Some(
                (f.round() as i64)
                    .clamp(MIN_DAILY_GOAL_MINUTES as i64, MAX_DAILY_GOAL_MINUTES as i64)
                    as u32,
            );
        }
    }
    None
}

fn load_daily_goal_minutes(state: &AppState) -> u32 {
    state
        .load_app_state_value(READING_GOALS_KEY)
        .ok()
        .flatten()
        .and_then(|v| parse_daily_goal_minutes(v.get("dailyGoalMinutes")))
        .unwrap_or(DEFAULT_DAILY_GOAL_MINUTES)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReadingGoalsSummary {
    daily_goal_minutes: u32,
    today_seconds: i64,
    current_streak_days: u32,
    longest_streak_days: u32,
    this_week_seconds: i64,
    last_week_seconds: i64,
    week_delta_pct: Option<i64>,
}

fn compute_week_delta_pct(this_week_seconds: i64, last_week_seconds: i64) -> Option<i64> {
    if last_week_seconds <= 0 {
        return if this_week_seconds <= 0 { Some(0) } else { None };
    }
    let delta = (this_week_seconds - last_week_seconds) as f64 / last_week_seconds as f64 * 100.0;
    Some(delta.round() as i64)
}

fn compute_reading_goals_summary(
    daily_activity: &HashMap<NaiveDate, (i64, usize)>,
    today: NaiveDate,
    daily_goal_minutes: u32,
) -> ReadingGoalsSummary {
    let today_seconds = daily_activity
        .get(&today)
        .map(|(sec, _)| (*sec).max(0))
        .unwrap_or(0);

    let mut active_dates: Vec<NaiveDate> = daily_activity
        .iter()
        .filter_map(|(&date, &(sec, count))| {
            if date <= today && (sec > 0 || count > 0) {
                Some(date)
            } else {
                None
            }
        })
        .collect();
    active_dates.sort_unstable();

    let active_set: HashSet<NaiveDate> = active_dates.iter().copied().collect();

    // Current streak: start from today if active, else give yesterday-active grace
    let mut current_streak_days: u32 = 0;
    let start_cursor = if active_set.contains(&today) {
        Some(today)
    } else {
        let yesterday = today - Duration::days(1);
        if active_set.contains(&yesterday) {
            Some(yesterday)
        } else {
            None
        }
    };
    if let Some(mut cursor) = start_cursor {
        while active_set.contains(&cursor) {
            current_streak_days += 1;
            cursor -= Duration::days(1);
        }
    }

    // Longest streak across all active days up to today
    let mut longest_streak_days: u32 = 0;
    let mut run: u32 = 0;
    let mut prev: Option<NaiveDate> = None;
    for date in active_dates {
        if let Some(p) = prev {
            if date == p + Duration::days(1) {
                run += 1;
            } else {
                run = 1;
            }
        } else {
            run = 1;
        }
        if run > longest_streak_days {
            longest_streak_days = run;
        }
        prev = Some(date);
    }

    // Monday-based weekly reading duration comparison
    let days_from_monday = today.weekday().num_days_from_monday() as i64;
    let this_week_start = today - Duration::days(days_from_monday);
    let this_week_end = this_week_start + Duration::days(6);
    let last_week_start = this_week_start - Duration::days(7);
    let last_week_end = this_week_start - Duration::days(1);

    let mut this_week_seconds: i64 = 0;
    let mut last_week_seconds: i64 = 0;
    for (&date, &(sec, _)) in daily_activity {
        let s = sec.max(0);
        if date >= this_week_start && date <= this_week_end && date <= today {
            this_week_seconds += s;
        } else if date >= last_week_start && date <= last_week_end {
            last_week_seconds += s;
        }
    }
    let week_delta_pct = compute_week_delta_pct(this_week_seconds, last_week_seconds);

    ReadingGoalsSummary {
        daily_goal_minutes: daily_goal_minutes.clamp(MIN_DAILY_GOAL_MINUTES, MAX_DAILY_GOAL_MINUTES),
        today_seconds,
        current_streak_days,
        longest_streak_days,
        this_week_seconds,
        last_week_seconds,
        week_delta_pct,
    }
}

/// GET /v1/calendar/goals — 获取每日阅读目标配置
pub async fn get_reading_goals(State(state): State<Arc<AppState>>) -> Response {
    let daily_goal_minutes = load_daily_goal_minutes(&state);
    Json(json!({
        "dailyGoalMinutes": daily_goal_minutes,
    }))
    .into_response()
}

/// PUT /v1/calendar/goals — 保存每日阅读目标配置（5..=480 分钟）
pub async fn put_reading_goals(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let daily_goal_minutes =
        parse_daily_goal_minutes(body.get("dailyGoalMinutes")).unwrap_or(DEFAULT_DAILY_GOAL_MINUTES);
    let payload = json!({ "dailyGoalMinutes": daily_goal_minutes });
    if let Err(e) = state.save_app_state_value(READING_GOALS_KEY, &payload) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response();
    }
    Json(json!({
        "dailyGoalMinutes": daily_goal_minutes,
        "saved": true,
    }))
    .into_response()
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

/// `GET /v1/flashcards/export?format=anki|markdown&key=...`
pub async fn flashcards_export(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let format = q
        .get("format")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "markdown".to_string());
    let key_filter = q
        .get("key")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    let raw_cards = state
        .load_app_state_value("flashcards.items")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();

    let cards: Vec<Value> = raw_cards
        .into_iter()
        .filter(|c| match key_filter {
            Some(k) => c
                .get("documentKey")
                .and_then(|v| v.as_str())
                .map(|dk| dk == k)
                .unwrap_or(false),
            None => true,
        })
        .collect();

    let sanitize_tsv_field = |s: &str| -> String {
        s.replace('\t', " ")
            .replace("\r\n", " / ")
            .replace('\r', " ")
            .replace('\n', " / ")
            .trim()
            .to_string()
    };

    if format == "anki" {
        let mut tsv = String::from("#separator:tab\n#html:false\n#tags column:3\n");
        for c in &cards {
            let front = c.get("front").and_then(|v| v.as_str()).unwrap_or("");
            let back = c.get("back").and_then(|v| v.as_str()).unwrap_or("");
            if front.trim().is_empty() && back.trim().is_empty() {
                continue;
            }
            let tags: Vec<String> = c
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str())
                        .map(|t| t.trim().replace(char::is_whitespace, "_"))
                        .filter(|t| !t.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            tsv.push_str(&sanitize_tsv_field(front));
            tsv.push('\t');
            tsv.push_str(&sanitize_tsv_field(back));
            tsv.push('\t');
            tsv.push_str(&tags.join(" "));
            tsv.push('\n');
        }
        let mut resp = Response::new(axum::body::Body::from(tsv));
        resp.headers_mut().insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/tab-separated-values; charset=utf-8"),
        );
        resp.headers_mut().insert(
            axum::http::header::CONTENT_DISPOSITION,
            axum::http::HeaderValue::from_static(
                "attachment; filename=\"readx-flashcards-anki.tsv\"",
            ),
        );
        resp
    } else {
        let mut md = String::from("# ReadX 闪卡导出\n\n");
        if cards.is_empty() {
            md.push_str("_暂无闪卡记录。_\n");
        }
        for (idx, c) in cards.iter().enumerate() {
            let front = c.get("front").and_then(|v| v.as_str()).unwrap_or("").trim();
            let back = c.get("back").and_then(|v| v.as_str()).unwrap_or("").trim();
            let doc_title = c
                .get("documentTitle")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let page = c.get("page").and_then(|v| v.as_i64());
            let tags: Vec<&str> = c
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str()).collect())
                .unwrap_or_default();

            md.push_str(&format!("## {}. {}\n\n", idx + 1, if front.is_empty() { "（未命名卡片）" } else { front }));
            if !doc_title.is_empty() {
                if let Some(p) = page {
                    md.push_str(&format!("- **来源**：{doc_title}（第 {p} 页）\n"));
                } else {
                    md.push_str(&format!("- **来源**：{doc_title}\n"));
                }
            }
            if !tags.is_empty() {
                md.push_str(&format!("- **标签**：{}\n", tags.join(", ")));
            }
            md.push('\n');
            md.push_str(back);
            md.push_str("\n\n---\n\n");
        }
        let mut resp = Response::new(axum::body::Body::from(md));
        resp.headers_mut().insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/markdown; charset=utf-8"),
        );
        resp.headers_mut().insert(
            axum::http::header::CONTENT_DISPOSITION,
            axum::http::HeaderValue::from_static("attachment; filename=\"readx-flashcards.md\""),
        );
        resp
    }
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

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }

    #[test]
    fn daily_goal_clamps_to_supported_range() {
        assert_eq!(parse_daily_goal_minutes(None), None);
        assert_eq!(parse_daily_goal_minutes(Some(&json!(0))), Some(5));
        assert_eq!(parse_daily_goal_minutes(Some(&json!(-20))), Some(5));
        assert_eq!(parse_daily_goal_minutes(Some(&json!(45))), Some(45));
        assert_eq!(parse_daily_goal_minutes(Some(&json!(999))), Some(480));
        assert_eq!(parse_daily_goal_minutes(Some(&json!(29.6))), Some(30));
    }

    #[test]
    fn streak_counts_consecutive_days_and_yesterday_grace() {
        let today = d(2026, 4, 15); // Wednesday

        // 1. Consecutive days including today (with one paper-only day having 0 sec)
        let mut active = HashMap::new();
        active.insert(d(2026, 4, 13), (600, 1));
        active.insert(d(2026, 4, 14), (0, 2)); // papersCount > 0 still counts
        active.insert(d(2026, 4, 15), (1200, 1));
        let summary = compute_reading_goals_summary(&active, today, 30);
        assert_eq!(summary.current_streak_days, 3);
        assert_eq!(summary.longest_streak_days, 3);
        assert_eq!(summary.today_seconds, 1200);

        // 2. Today has 0 activity, yesterday active -> grace keeps streak alive
        let mut grace = HashMap::new();
        grace.insert(d(2026, 4, 12), (900, 1));
        grace.insert(d(2026, 4, 13), (900, 1));
        grace.insert(d(2026, 4, 14), (900, 1));
        let grace_summary = compute_reading_goals_summary(&grace, today, 30);
        assert_eq!(grace_summary.current_streak_days, 3);
        assert_eq!(grace_summary.longest_streak_days, 3);
        assert_eq!(grace_summary.today_seconds, 0);

        // 3. Gap of 1 day before yesterday breaks current streak, preserves earlier longest streak
        let mut gapped = HashMap::new();
        gapped.insert(d(2026, 4, 1), (300, 1));
        gapped.insert(d(2026, 4, 2), (300, 1));
        gapped.insert(d(2026, 4, 3), (300, 1));
        gapped.insert(d(2026, 4, 4), (300, 1));
        gapped.insert(d(2026, 4, 5), (300, 1));
        // gap
        gapped.insert(d(2026, 4, 12), (600, 1));
        gapped.insert(d(2026, 4, 13), (600, 1));
        let gap_summary = compute_reading_goals_summary(&gapped, today, 30);
        assert_eq!(gap_summary.current_streak_days, 0);
        assert_eq!(gap_summary.longest_streak_days, 5);
    }

    #[test]
    fn weekly_delta_computes_monday_based_weeks_accurately() {
        // 2026-04-15 is Wednesday -> this week starts Mon 2026-04-13, last week is 2026-04-06..=2026-04-12
        let today = d(2026, 4, 15);
        let mut activity = HashMap::new();
        // Earlier week (ignored)
        activity.insert(d(2026, 4, 5), (3600, 2));
        // Last week: 600 + 400 = 1000s
        activity.insert(d(2026, 4, 6), (600, 1));
        activity.insert(d(2026, 4, 12), (400, 1));
        // This week: 700 + 480 = 1180s -> +18%
        activity.insert(d(2026, 4, 13), (700, 1));
        activity.insert(d(2026, 4, 15), (480, 1));

        let summary = compute_reading_goals_summary(&activity, today, 30);
        assert_eq!(summary.this_week_seconds, 1180);
        assert_eq!(summary.last_week_seconds, 1000);
        assert_eq!(summary.week_delta_pct, Some(18));

        // Negative delta: 950 vs 1000 -> -5%
        assert_eq!(compute_week_delta_pct(950, 1000), Some(-5));
        // Flat: equal or both zero -> 0%
        assert_eq!(compute_week_delta_pct(1000, 1000), Some(0));
        assert_eq!(compute_week_delta_pct(0, 0), Some(0));
        // Zero baseline last week with positive reading this week -> None
        assert_eq!(compute_week_delta_pct(600, 0), None);
    }
}
