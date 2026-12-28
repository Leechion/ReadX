use crate::state::{api_err, now_iso, AppState, APP_VERSION};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub async fn healthz(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let v = state.schema_version();
    Json(json!({ "ok": v > 0, "schemaVersion": v }))
}

pub async fn meta(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let version = state.schema_version();
    let total: i64 = state
        .db_lock()
        .ok()
        .and_then(|c| {
            c.query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0))
                .ok()
        })
        .unwrap_or(0);
    Json(json!({
        "app": "cbct-reading-v2",
        "version": APP_VERSION,
        "dataRoot": state.cfg.data_root.display().to_string(),
        "dbPath": state.cfg.db_path().display().to_string(),
        "schemaVersion": version,
        "startedAt": state.started_at,
        "documentsTotal": total,
        "build": format!("rust-{}", APP_VERSION),
        "pid": std::process::id(),
    }))
}

fn stamp_delta_ms(start: &str, end: &str) -> Option<i64> {
    let from = DateTime::parse_from_rfc3339(start.trim()).ok()?;
    let to = DateTime::parse_from_rfc3339(end.trim()).ok()?;
    let ms = (to - from).num_milliseconds();
    (ms >= 0).then_some(ms)
}

fn median_ms(values: &[i64]) -> i64 {
    if values.is_empty() {
        return 0;
    }
    let mut s = values.to_vec();
    s.sort_unstable();
    let mid = s.len() / 2;
    if s.len() % 2 == 1 {
        s[mid]
    } else {
        (s[mid - 1] + s[mid]) / 2
    }
}

fn top_named_counts(map: HashMap<String, i64>, limit: usize) -> Vec<Value> {
    let mut items: Vec<(String, i64)> = map.into_iter().filter(|(k, _)| !k.trim().is_empty()).collect();
    items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    items
        .into_iter()
        .take(limit)
        .map(|(name, count)| json!({ "name": name, "count": count }))
        .collect()
}

pub async fn stats(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut meta_map: HashMap<String, Value> = HashMap::new();
    let mut shelves_from_state: Option<i64> = None;
    let mut by_status: HashMap<String, i64> = HashMap::new();
    let mut total = 0i64;
    let mut years: HashMap<i64, i64> = HashMap::new();

    let now = Utc::now();
    let week_ago = now - Duration::days(7);
    let month_ago = now - Duration::days(30);

    let mut located = 0i64;
    let mut active_week = 0i64;
    let mut active_month = 0i64;
    let mut annotations = 0i64;
    let mut annotations_month = 0i64;
    let mut reading_notes = 0i64;
    let mut indexed_documents = 0i64;
    let mut indexed_pages = 0i64;

    // 处理任务耗时聚合（与 Go stats.go 一致：同时扫 import-job:* 与 import-job-document:* 并按任务去重）
    let mut seen_jobs: HashSet<String> = HashSet::new();
    let mut job_count = 0usize;
    let mut total_runs = 0i64;
    let mut failed_runs = 0i64;
    let mut total_job_pages = 0i64;
    let mut missing_stage_timing = 0i64;
    let mut run_durations: Vec<i64> = Vec::new();
    let mut per_stage: HashMap<String, Vec<i64>> = HashMap::new();
    let mut stage_labels: HashMap<String, String> = HashMap::new();
    let mut slowest: Vec<(String, String, String, i64)> = Vec::new();

    let read_conn_owned = state.open_read_conn().ok();
    let write_conn_guard = if read_conn_owned.is_none() {
        state.db_lock().ok()
    } else {
        None
    };
    let conn_ref: Option<&rusqlite::Connection> = read_conn_owned
        .as_ref()
        .or_else(|| write_conn_guard.as_deref());

    if let Some(conn) = conn_ref {
        if let Ok(raw) = conn.query_row(
            "SELECT value_json FROM app_state WHERE key = 'documents.meta'",
            [],
            |r| r.get::<_, String>(0),
        ) {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
                meta_map = map.into_iter().collect();
            }
        }
        if let Ok(raw) = conn.query_row(
            "SELECT value_json FROM app_state WHERE key = 'categories'",
            [],
            |r| r.get::<_, String>(0),
        ) {
            if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&raw) {
                shelves_from_state = Some(arr.len() as i64);
            }
        }

        if let Ok(mut stmt) = conn.prepare("SELECT id, status, year FROM documents") {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                ))
            }) {
                for (id, status, year) in rows.flatten() {
                    total += 1;
                    let deleted = meta_map
                        .get(&id)
                        .and_then(|v| v.get("deleted"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if deleted {
                        continue;
                    }
                    *by_status.entry(status).or_insert(0) += 1;
                    if let Some(y) = year.filter(|&y| y > 0) {
                        *years.entry(y).or_insert(0) += 1;
                    }
                }
            }
        }

        if let Ok(mut stmt) = conn.prepare("SELECT document_id, updated_at FROM reading_locations") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (key, updated_at) in rows.flatten() {
                    if meta_map.get(&key).and_then(|v| v.get("deleted")).and_then(|d| d.as_bool()).unwrap_or(false) {
                        continue;
                    }
                    located += 1;
                    if let Ok(dt) = DateTime::parse_from_rfc3339(updated_at.trim()) {
                        let utc = dt.with_timezone(&Utc);
                        if utc > week_ago {
                            active_week += 1;
                        }
                        if utc > month_ago {
                            active_month += 1;
                        }
                    }
                }
            }
        }

        if let Ok(mut stmt) = conn.prepare("SELECT document_id, created_at FROM annotations") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (key, created_at) in rows.flatten() {
                    if meta_map.get(&key).and_then(|v| v.get("deleted")).and_then(|d| d.as_bool()).unwrap_or(false) {
                        continue;
                    }
                    annotations += 1;
                    if let Ok(dt) = DateTime::parse_from_rfc3339(created_at.trim()) {
                        if dt.with_timezone(&Utc) > month_ago {
                            annotations_month += 1;
                        }
                    }
                }
            }
        }

        reading_notes = conn.query_row("SELECT COUNT(*) FROM readings", [], |r| r.get(0)).unwrap_or(0);
        if let Ok((d, p)) = conn.query_row(
            "SELECT COUNT(DISTINCT document_id), COUNT(*) FROM document_pages WHERE text <> ''",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        ) {
            indexed_documents = d;
            indexed_pages = p;
        }

        for (prefix, upper) in [
            ("import-job:", "import-job;"),
            ("import-job-document:", "import-job-document;"),
        ] {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT key, value_json FROM app_state WHERE key >= ?1 AND key < ?2",
            ) {
                if let Ok(rows) = stmt.query_map([prefix, upper], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (k, raw) in rows.flatten() {
                        let Ok(job) = serde_json::from_str::<Value>(&raw) else { continue };
                        let Some(obj) = job.as_object() else { continue };
                        let identity = obj
                            .get("key")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| k.trim_start_matches(prefix))
                            .to_string();
                        if !seen_jobs.insert(identity.clone()) {
                            continue;
                        }
                        job_count += 1;
                        let job_name = obj.get("name").or_else(|| obj.get("title")).and_then(|v| v.as_str()).unwrap_or(&identity).to_string();
                        if let Some(stages_arr) = obj.get("stages").and_then(|v| v.as_array()) {
                            let mut has_missing = false;
                            for st in stages_arr {
                                let sa = st.get("startedAt").and_then(|v| v.as_str()).unwrap_or("");
                                let fa = st.get("finishedAt").and_then(|v| v.as_str()).unwrap_or("");
                                if !sa.is_empty() && fa.is_empty() {
                                    has_missing = true;
                                }
                                if let Some(ms) = stamp_delta_ms(sa, fa) {
                                    let sk = st.get("key").or_else(|| st.get("id")).and_then(|v| v.as_str()).unwrap_or("stage").to_string();
                                    let sl = st.get("label").and_then(|v| v.as_str()).unwrap_or(&sk).to_string();
                                    per_stage.entry(sk.clone()).or_default().push(ms);
                                    stage_labels.insert(sk.clone(), sl);
                                    slowest.push((identity.clone(), job_name.clone(), sk, ms));
                                }
                            }
                            if has_missing {
                                missing_stage_timing += 1;
                            }
                        }
                        if let Some(runs_arr) = obj.get("runs").and_then(|v| v.as_array()) {
                            for run in runs_arr {
                                total_runs += 1;
                                total_job_pages += run.get("pages").and_then(|v| v.as_i64()).unwrap_or(0);
                                if run.get("status").and_then(|v| v.as_str()) == Some("failed") {
                                    failed_runs += 1;
                                }
                                let sa = run.get("startedAt").and_then(|v| v.as_str()).unwrap_or("");
                                let fa = run.get("finishedAt").and_then(|v| v.as_str()).unwrap_or("");
                                if let Some(ms) = stamp_delta_ms(sa, fa) {
                                    run_durations.push(ms);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut favorite = 0i64;
    let mut trashed = 0i64;
    let mut shelf_counts: HashMap<String, i64> = HashMap::new();
    let mut tag_counts: HashMap<String, i64> = HashMap::new();
    for item in meta_map.values() {
        if item.get("deleted").and_then(|x| x.as_bool()).unwrap_or(false) {
            trashed += 1;
            continue;
        }
        if item.get("favorite").and_then(|x| x.as_bool()).unwrap_or(false) {
            favorite += 1;
        }
        if let Some(cats) = item.get("categories").and_then(|x| x.as_array()) {
            for c in cats {
                if let Some(name) = c.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    *shelf_counts.entry(name.to_string()).or_insert(0) += 1;
                }
            }
        }
        if let Some(tags) = item.get("tags").and_then(|x| x.as_array()) {
            for t in tags {
                if let Some(name) = t.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    *tag_counts.entry(name.to_string()).or_insert(0) += 1;
                }
            }
        }
    }

    let shelves_total = shelves_from_state.unwrap_or_else(|| shelf_counts.len() as i64);

    let mut year_list: Vec<Value> = years
        .into_iter()
        .map(|(y, count)| json!({ "name": y.to_string(), "count": count }))
        .collect();
    year_list.sort_by(|a, b| b["name"].as_str().cmp(&a["name"].as_str()));

    let mut stage_keys: Vec<String> = per_stage.keys().cloned().collect();
    stage_keys.sort();
    let stages_out: Vec<Value> = stage_keys
        .into_iter()
        .map(|key| {
            let vals = &per_stage[&key];
            let sum: i64 = vals.iter().sum();
            let max_v = vals.iter().copied().max().unwrap_or(0);
            let mut obj = json!({
                "key": key,
                "label": stage_labels.get(&key).cloned().unwrap_or_else(|| key.clone()),
                "runs": vals.len(),
                "totalMs": sum,
                "medianMs": median_ms(vals),
                "maxMs": max_v,
            });
            if total_job_pages > 0 {
                obj["perPageMs"] = json!(sum / total_job_pages);
            }
            obj
        })
        .collect();

    slowest.sort_by(|a, b| b.3.cmp(&a.3));
    let slowest_out: Vec<Value> = slowest
        .into_iter()
        .take(5)
        .map(|(key, title, stage, ms)| json!({ "key": key, "title": title, "stage": stage, "ms": ms }))
        .collect();
    let total_run_ms: i64 = run_durations.iter().sum();

    Json(json!({
        "library": {
            "total": total,
            "active": (total - trashed).max(0),
            "queue": by_status.get("queue").copied().unwrap_or(0),
            "reading": by_status.get("reading").copied().unwrap_or(0),
            "done": by_status.get("done").copied().unwrap_or(0),
            "archive": by_status.get("archive").copied().unwrap_or(0),
            "favorite": favorite,
            "trashed": trashed,
            "shelves": shelves_total,
        },
        "reading": {
            "located": located,
            "activeWeek": active_week,
            "activeMonth": active_month,
            "annotations": annotations,
            "annotationsMonth": annotations_month,
            "readingNotes": reading_notes,
            "indexedDocuments": indexed_documents,
            "indexedPages": indexed_pages,
        },
        "processing": {
            "jobs": job_count,
            "runs": total_runs,
            "failedRuns": failed_runs,
            "pages": total_job_pages,
            "stages": stages_out,
            "slowest": slowest_out,
            "missingStageTiming": missing_stage_timing,
            "totalRunMs": total_run_ms,
            "medianRunMs": median_ms(&run_durations),
        },
        "distribution": {
            "years": year_list,
            "shelves": top_named_counts(shelf_counts, 12),
            "tags": top_named_counts(tag_counts, 12),
        },
        "basis": [
            "阅读活跃度按每篇论文最近一次阅读位置的时间归入最近 7 天 / 30 天；数据库只保留最新位置，因此是「最近在读」而不是完整阅读流水。",
            "处理耗时来自任务阶段时间戳实时聚合（Rust 原生后端）。",
            "书架与年份分布按书库元数据聚合，样本不足时不作趋势推断。",
        ],
    }))
}

pub async fn processing_policy_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let policy = state
        .load_app_state_value("processing.policy")
        .ok()
        .flatten()
        .unwrap_or_else(|| {
            json!({
                "revision": 1,
                "library": "allow",
                "documents": {},
                "projects": {},
                "shelves": {},
            })
        });
    Json(policy)
}

pub async fn processing_policy_patch(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut policy = state
        .load_app_state_value("processing.policy")
        .ok()
        .flatten()
        .unwrap_or_else(|| {
            json!({
                "revision": 1,
                "library": "allow",
                "documents": {},
                "projects": {},
                "shelves": {},
            })
        });
    let scope = body.get("scope").and_then(|v| v.as_str()).unwrap_or("library");
    let key = body.get("key").and_then(|v| v.as_str()).unwrap_or("");
    let mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("allow");
    if let Some(obj) = policy.as_object_mut() {
        let rev = obj.get("revision").and_then(|v| v.as_i64()).unwrap_or(1) + 1;
        obj.insert("revision".into(), json!(rev));
        match scope {
            "library" => {
                obj.insert("library".into(), json!(mode));
            }
            "document" => {
                let m = obj.entry("documents").or_insert_with(|| json!({}));
                if let Some(map) = m.as_object_mut() {
                    map.insert(key.to_string(), json!(mode));
                }
            }
            "project" => {
                let m = obj.entry("projects").or_insert_with(|| json!({}));
                if let Some(map) = m.as_object_mut() {
                    map.insert(key.to_string(), json!(mode));
                }
            }
            "shelf" => {
                let m = obj.entry("shelves").or_insert_with(|| json!({}));
                if let Some(map) = m.as_object_mut() {
                    map.insert(key.to_string(), json!(mode));
                }
            }
            _ => {}
        }
    }
    let _ = state.save_app_state_value("processing.policy", &policy);
    Json(policy)
}

pub async fn processing_audit() -> impl IntoResponse {
    Json(json!({
        "records": [],
        "disclosure": "仅记录授权决定，不等于接收方已收到或处理成功；不记录正文和密钥。",
    }))
}

pub async fn processing_approve(Json(body): Json<Value>) -> impl IntoResponse {
    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
    Json(json!({ "approved": true, "grant": format!("grant-{id}") }))
}

#[derive(Debug, Clone)]
pub(crate) struct OcrProfile {
    pub(crate) provider: String,
    pub(crate) base_url: String,
    pub(crate) model: String,
    pub(crate) token: String,
}

fn ocr_default_profile(provider: &str) -> OcrProfile {
    if provider == "mineru" {
        OcrProfile {
            provider: "mineru".into(),
            base_url: "https://mineru.net".into(),
            model: "vlm".into(),
            token: String::new(),
        }
    } else {
        OcrProfile {
            provider: "paddle".into(),
            base_url: "https://paddleocr.aistudio-app.com".into(),
            model: "PaddleOCR-VL-1.6".into(),
            token: String::new(),
        }
    }
}

fn ocr_with_env_token(mut p: OcrProfile) -> OcrProfile {
    if p.token.trim().is_empty() {
        if p.provider == "mineru" {
            if let Ok(v) = std::env::var("LEE_MINERU_API_TOKEN")
                .or_else(|_| std::env::var("MINERU_API_TOKEN"))
            {
                if !v.trim().is_empty() {
                    p.token = v.trim().to_string();
                }
            }
        } else if let Ok(v) = std::env::var("LEE_PADDLE_API_TOKEN") {
            if !v.trim().is_empty() {
                p.token = v.trim().to_string();
            }
        }
    }
    p
}

fn parse_ocr_profiles_from_section(section: Option<&Value>) -> (String, HashMap<String, OcrProfile>) {
    let mut profiles = HashMap::new();
    profiles.insert("paddle".into(), ocr_default_profile("paddle"));
    profiles.insert("mineru".into(), ocr_default_profile("mineru"));

    let active_raw = section
        .and_then(|s| s.get("provider"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("paddle");
    let active = if active_raw == "mineru" { "mineru" } else { "paddle" }.to_string();

    let stored = section.and_then(|s| s.get("providers"));
    for provider in ["paddle", "mineru"] {
        let mut prof = profiles.get(provider).cloned().unwrap_or_else(|| ocr_default_profile(provider));
        let src = if provider == active {
            section
        } else {
            stored.and_then(|m| m.get(provider))
        };
        if let Some(obj) = src {
            if let Some(u) = obj.get("baseURL").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                prof.base_url = u.trim_end_matches('/').to_string();
            }
            if let Some(m) = obj.get("model").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                prof.model = m.to_string();
            }
            if let Some(t) = obj.get("token").and_then(|v| v.as_str()) {
                prof.token = t.trim().to_string();
            }
        }
        // 若 active 顶层未填 token，但 providers[active] 有 token，兜底继承
        if provider == active && prof.token.is_empty() {
            if let Some(t) = stored
                .and_then(|m| m.get(provider))
                .and_then(|o| o.get("token"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                prof.token = t.to_string();
            }
        }
        profiles.insert(provider.into(), prof);
    }
    (active, profiles)
}

fn read_ocr_profiles(state: &AppState) -> (String, HashMap<String, OcrProfile>) {
    let cfg_path = readx_core::config_path(&state.cfg.data_root);
    let root: Value = std::fs::read_to_string(&cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    if let Some(ocr_sec) = root.get("ocr").filter(|v| v.is_object()) {
        return parse_ocr_profiles_from_section(Some(ocr_sec));
    }
    // 兼容旧 Rust 版误存在 app_state["ocr.settings"] 的配置
    if let Ok(Some(legacy)) = state.load_app_state_value("ocr.settings") {
        if legacy.is_object() {
            return parse_ocr_profiles_from_section(Some(&legacy));
        }
    }
    parse_ocr_profiles_from_section(None)
}

/// 返回当前激活的 OCR 配置（已合并环境变量令牌），供 OCR 客户端与状态接口复用。
pub(crate) fn active_ocr_profile(state: &AppState) -> OcrProfile {
    let (active, profiles) = read_ocr_profiles(state);
    let cur = profiles
        .get(&active)
        .cloned()
        .unwrap_or_else(|| ocr_default_profile(&active));
    ocr_with_env_token(cur)
}

pub(crate) fn ocr_configured_status(state: &AppState) -> (bool, String) {
    let cur = active_ocr_profile(state);
    let has_token = !cur.token.trim().is_empty();
    let error = if has_token { String::new() } else { "OCR 令牌尚未配置".to_string() };
    (has_token, error)
}

pub async fn render_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (ocr_configured, ocr_error) = ocr_configured_status(&state);
    Json(json!({
        "available": true,
        "error": "",
        "ocrConfigured": ocr_configured,
        "ocrError": ocr_error,
    }))
}

pub async fn ocr_settings_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let (active, profiles) = read_ocr_profiles(&state);
    let cur = ocr_with_env_token(
        profiles
            .get(&active)
            .cloned()
            .unwrap_or_else(|| ocr_default_profile(&active)),
    );
    let mut public_providers = serde_json::Map::new();
    for prov in ["paddle", "mineru"] {
        let p = ocr_with_env_token(
            profiles
                .get(prov)
                .cloned()
                .unwrap_or_else(|| ocr_default_profile(prov)),
        );
        public_providers.insert(
            prov.into(),
            json!({
                "baseURL": p.base_url,
                "model": p.model,
                "configured": !p.token.is_empty(),
            }),
        );
    }
    let configured = !cur.token.is_empty();
    let label = if cur.provider == "mineru" { "MinerU" } else { "PaddleOCR" };
    Json(json!({
        "provider": cur.provider,
        "baseURL": cur.base_url,
        "model": cur.model,
        "configured": configured,
        "tokenConfigured": configured,
        "enabled": configured,
        "providers": Value::Object(public_providers),
        "documentation": format!("{label} 文档解析服务；各服务令牌只保存在本机 app/config.json。"),
    }))
}

pub async fn ocr_settings_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let (prev_active, mut profiles) = read_ocr_profiles(&state);
    let next_provider = body
        .get("provider")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&prev_active);
    if next_provider != "paddle" && next_provider != "mineru" {
        return api_err(StatusCode::BAD_REQUEST, "OCR 服务只支持 PaddleOCR 或 MinerU").into_response();
    }
    let mut cur = profiles
        .get(next_provider)
        .cloned()
        .unwrap_or_else(|| ocr_default_profile(next_provider));
    if let Some(u) = body.get("baseURL").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        cur.base_url = u.trim_end_matches('/').to_string();
    }
    if let Some(m) = body.get("model").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        cur.model = m.to_string();
    }
    let clear_token = body.get("clearToken").and_then(|v| v.as_bool()).unwrap_or(false);
    if clear_token {
        cur.token.clear();
    } else if let Some(t) = body.get("token").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        cur.token = t.to_string();
    }
    if !(cur.base_url.starts_with("http://") || cur.base_url.starts_with("https://")) {
        return api_err(StatusCode::BAD_REQUEST, "OCR 服务地址必须是有效的 HTTP 或 HTTPS 地址").into_response();
    }
    if cur.provider == "mineru" && cur.model != "vlm" && cur.model != "pipeline" {
        return api_err(StatusCode::BAD_REQUEST, "MinerU PDF 模型只支持 vlm 或 pipeline").into_response();
    }
    profiles.insert(cur.provider.clone(), cur.clone());

    let cfg_path = readx_core::config_path(&state.cfg.data_root);
    let mut root: Value = std::fs::read_to_string(&cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    if !root.is_object() {
        root = json!({});
    }
    let mut prov_map = serde_json::Map::new();
    for prov in ["paddle", "mineru"] {
        let p = profiles.get(prov).cloned().unwrap_or_else(|| ocr_default_profile(prov));
        prov_map.insert(
            prov.into(),
            json!({
                "provider": p.provider,
                "baseURL": p.base_url,
                "model": p.model,
                "token": p.token,
            }),
        );
    }
    if let Some(obj) = root.as_object_mut() {
        obj.insert(
            "ocr".into(),
            json!({
                "provider": cur.provider,
                "baseURL": cur.base_url,
                "model": cur.model,
                "token": cur.token,
                "providers": Value::Object(prov_map),
            }),
        );
    }
    if let Some(parent) = cfg_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(pretty) = serde_json::to_string_pretty(&root) {
        let _ = std::fs::write(&cfg_path, pretty);
    }
    ocr_settings_get(State(state)).await.into_response()
}

pub async fn sync_settings_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let raw = state
        .load_app_state_value("sync.local-state")
        .ok()
        .flatten()
        .or_else(|| state.load_app_state_value("sync.settings").ok().flatten())
        .unwrap_or_else(|| json!({}));
    let provider = raw
        .get("provider")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("folder")
        .to_string();
    let folder_path = raw
        .get("folderPath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let webdav_user = raw
        .get("webdavUsername")
        .or_else(|| raw.get("webdavUser"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let last_sync = raw
        .get("lastSync")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Json(json!({
        "enabled": !folder_path.is_empty(),
        "provider": provider,
        "folderPath": folder_path,
        "webdavUsername": webdav_user,
        "lastSync": last_sync,
    }))
}

pub async fn sync_settings_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let provider = body
        .get("provider")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("folder")
        .to_string();
    if provider != "folder" && provider != "jianguoyun" {
        return api_err(StatusCode::BAD_REQUEST, "不支持的同步服务商").into_response();
    }
    let webdav_user = body
        .get("webdavUsername")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let folder_path = if provider == "jianguoyun" {
        if webdav_user.is_empty() {
            return api_err(StatusCode::BAD_REQUEST, "请输入坚果云账号邮箱").into_response();
        }
        let safe_part: String = webdav_user
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let dir = state
            .cfg
            .data_root
            .join("app")
            .join("data")
            .join("sync-cache")
            .join(format!("jianguoyun-{safe_part}"));
        let _ = std::fs::create_dir_all(&dir);
        dir.display().to_string()
    } else {
        body.get("folderPath")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };

    let mut stored = state
        .load_app_state_value("sync.local-state")
        .ok()
        .flatten()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    if let Some(obj) = stored.as_object_mut() {
        obj.insert("provider".into(), json!(provider));
        obj.insert("folderPath".into(), json!(folder_path));
        obj.insert("webdavUsername".into(), json!(webdav_user));
        obj.insert(
            "webdavUrl".into(),
            json!(if provider == "jianguoyun" {
                "https://dav.jianguoyun.com/dav/ReadX/"
            } else {
                ""
            }),
        );
    }
    let _ = state.save_app_state_value("sync.local-state", &stored);
    sync_settings_get(State(state)).await.into_response()
}

pub async fn sync_now() -> impl IntoResponse {
    Json(json!({ "ok": true, "syncedAt": now_iso(), "uploaded": 0, "downloaded": 0, "conflicts": 0 }))
}

pub async fn sync_conflicts() -> impl IntoResponse {
    Json(json!({ "conflicts": [], "total": 0 }))
}

pub async fn sync_conflict_resolve() -> impl IntoResponse {
    Json(json!({ "resolved": true }))
}

pub async fn capture_inbox_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let records = state
        .load_app_state_value("capture.inbox")
        .ok()
        .flatten()
        .filter(|v| v.is_array())
        .unwrap_or_else(|| json!([]));
    let total = records.as_array().map(|a| a.len()).unwrap_or(0);
    Json(json!({ "records": records, "items": records, "total": total }))
}

pub async fn capture_inbox_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut items = state
        .load_app_state_value("capture.inbox")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    items.insert(0, body);
    let val = Value::Array(items);
    let _ = state.save_app_state_value("capture.inbox", &val);
    Json(json!({ "saved": true }))
}

pub async fn shares_lan_get() -> impl IntoResponse {
    Json(json!({ "running": false, "url": "", "urls": [], "pin": "" }))
}

pub async fn shares_readonly_post() -> impl IntoResponse {
    api_err(StatusCode::NOT_IMPLEMENTED, "只读快照分享暂未在 Rust 端启用")
}

pub async fn discovery_daily(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cached = state.load_app_state_value("discovery.daily").ok().flatten();
    if let Some(v) = cached {
        return Json(v);
    }
    Json(json!({
        "items": [],
        "recommendations": [],
        "generatedAt": now_iso(),
        "source": "local",
    }))
}

pub async fn discovery_feed(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cached = state.load_app_state_value("discovery.feed").ok().flatten();
    if let Some(v) = cached {
        return Json(v);
    }
    Json(json!({ "items": [], "papers": [], "updatedAt": now_iso() }))
}

pub async fn conference_brief() -> impl IntoResponse {
    Json(json!({ "conferences": [], "upcoming": [], "links": [], "finalUrl": "", "fetchedAt": now_iso(), "updatedAt": now_iso() }))
}

/// `GET /v1/research/conference-template?url=...&filename=...`
/// 安全代理下载官方会议 LaTeX 模板压缩包（SSRF 防护 + 40 MB 体积上限 + ZIP/GZIP 魔数校验）
pub async fn conference_template(
    Query(q): Query<HashMap<String, String>>,
) -> axum::response::Response {
    const MAX_TEMPLATE_BYTES: usize = 40 * 1024 * 1024;
    let raw_url = q.get("url").map(|s| s.trim()).unwrap_or("");
    if raw_url.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少模板下载地址 url").into_response();
    }
    let safe_url = match crate::http_client::is_safe_public_url(raw_url) {
        Ok(u) => u,
        Err(reason) => {
            return api_err(
                StatusCode::BAD_REQUEST,
                format!("拒绝不安全的模板下载地址: {reason}"),
            )
            .into_response();
        }
    };

    let raw_name = q
        .get("filename")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("conference-template.zip");
    let mut safe_name: String = raw_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    safe_name = safe_name.trim_matches('.').to_string();
    if safe_name.is_empty() {
        safe_name = "conference-template.zip".to_string();
    }
    if !safe_name.to_ascii_lowercase().ends_with(".zip")
        && !safe_name.to_ascii_lowercase().ends_with(".tar.gz")
    {
        safe_name.push_str(".zip");
    }

    let ua = format!("ReadX-Template/{APP_VERSION}");
    let client = crate::http_client::safe_redirect_http_client(45, &ua);
    let mut resp = match client.get(safe_url).send().await {
        Ok(r) => r,
        Err(e) => {
            return api_err(StatusCode::BAD_GATEWAY, format!("拉取会议模板失败: {e}"))
                .into_response();
        }
    };
    if !resp.status().is_success() {
        return api_err(
            StatusCode::BAD_GATEWAY,
            format!("上游模板地址返回 HTTP {}", resp.status().as_u16()),
        )
        .into_response();
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = match resp.chunk().await {
        Ok(c) => c,
        Err(e) => {
            return api_err(StatusCode::BAD_GATEWAY, format!("读取模板数据流失败: {e}"))
                .into_response();
        }
    } {
        if bytes.len().saturating_add(chunk.len()) > MAX_TEMPLATE_BYTES {
            return api_err(StatusCode::PAYLOAD_TOO_LARGE, "模板文件超过 40 MB 安全上限")
                .into_response();
        }
        bytes.extend_from_slice(&chunk);
    }

    let is_zip = bytes.len() >= 4 && &bytes[..4] == b"PK\x03\x04";
    let is_gzip = bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b;
    if !is_zip && !is_gzip {
        return api_err(
            StatusCode::BAD_GATEWAY,
            "上游返回的不是有效的 ZIP / tar.gz 模板压缩包",
        )
        .into_response();
    }

    let content_type = if is_gzip {
        "application/gzip"
    } else {
        "application/zip"
    };
    let disposition = format!("attachment; filename=\"{safe_name}\"");
    let mut out = axum::response::Response::new(axum::body::Body::from(bytes));
    if let Ok(ct) = axum::http::HeaderValue::from_str(content_type) {
        out.headers_mut().insert(axum::http::header::CONTENT_TYPE, ct);
    }
    if let Ok(cd) = axum::http::HeaderValue::from_str(&disposition) {
        out.headers_mut()
            .insert(axum::http::header::CONTENT_DISPOSITION, cd);
    }
    out
}

pub async fn trends(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let status_filter = q.get("status").map(|s| s.trim()).unwrap_or("");
    let meta_map = load_meta_map(&state);
    let mut papers: Vec<String> = Vec::new();
    let mut topic_docs: HashMap<String, Vec<String>> = HashMap::new();
    let mut coverage_counts: HashMap<String, i64> = HashMap::new();

    if let Ok(conn) = state.db_lock() {
        let sql = if status_filter.is_empty() {
            "SELECT id, title, venue FROM documents ORDER BY added_at DESC, id"
        } else {
            "SELECT id, title, venue FROM documents WHERE status = ?1 ORDER BY added_at DESC, id"
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            let map_row = |r: &rusqlite::Row<'_>| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            };
            let collected: Vec<(String, String, String)> = if status_filter.is_empty() {
                stmt.query_map([], map_row)
                    .ok()
                    .map(|rows| rows.flatten().collect())
                    .unwrap_or_default()
            } else {
                stmt.query_map([status_filter], map_row)
                    .ok()
                    .map(|rows| rows.flatten().collect())
                    .unwrap_or_default()
            };
            for (key, title, venue) in collected {
                    if meta_map.get(&key).and_then(|v| v.get("deleted")).and_then(|d| d.as_bool()).unwrap_or(false) {
                        continue;
                    }
                    papers.push(if title.trim().is_empty() { key.clone() } else { title.clone() });
                    let mut doc_topics: Vec<(String, String)> = Vec::new();
                    if let Some(m) = meta_map.get(&key) {
                        for c in m.get("categories").and_then(|v| v.as_array()).into_iter().flatten() {
                            if let Some(s) = c.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                                doc_topics.push(("书架".into(), s.to_string()));
                            }
                        }
                        for t in m.get("tags").and_then(|v| v.as_array()).into_iter().flatten() {
                            if let Some(s) = t.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                                doc_topics.push(("标签".into(), s.to_string()));
                            }
                        }
                    }
                    let v_trim = venue.trim();
                    if !v_trim.is_empty() {
                        doc_topics.push(("期刊/会议".into(), v_trim.to_string()));
                    }
                    let low_title = title.to_lowercase();
                    for (kw, label) in [
                        ("cbct", "CBCT"),
                        ("cone-beam", "CBCT"),
                        ("diffusion", "Diffusion"),
                        ("gaussian", "3DGS"),
                        ("nerf", "NeRF"),
                        ("mri", "MRI"),
                        ("transformer", "Transformer"),
                        ("rag", "RAG"),
                    ] {
                        if low_title.contains(kw) {
                            doc_topics.push(("主题词".into(), label.to_string()));
                        }
                    }
                    let mut seen_t = HashSet::new();
                    for (cat, val) in doc_topics {
                        if seen_t.insert(val.clone()) {
                            topic_docs.entry(val).or_default().push(key.clone());
                            *coverage_counts.entry(cat).or_insert(0) += 1;
                        }
                    }
            }
        }
    }

    const MINIMUM_SAMPLE: usize = 5;
    let mut topic_list: Vec<(String, Vec<String>)> = topic_docs.into_iter().collect();
    topic_list.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

    let mut evidence_map = serde_json::Map::new();
    let findings: Vec<Value> = topic_list
        .into_iter()
        .map(|(topic, doc_keys)| {
            let cnt = doc_keys.len();
            let supported = cnt >= MINIMUM_SAMPLE;
            evidence_map.insert(topic.clone(), json!(doc_keys));
            json!({
                "Topic": topic,
                "Count": cnt,
                "IsSupported": supported,
                "Claim": format!("书库中有 {cnt} 篇论文涉及「{topic}」"),
                "Caveat": if supported {
                    format!("基于当前书库 {} 篇样本的确定计数", papers.len())
                } else {
                    format!("样本量不足 {MINIMUM_SAMPLE} 篇，仅作频次记录")
                },
            })
        })
        .collect();

    let coverage: Vec<Value> = coverage_counts
        .into_iter()
        .map(|(cat, count)| json!({ "Category": cat, "Count": count }))
        .collect();

    Json(json!({
        "sample": { "papers": papers, "count": papers.len() },
        "findings": findings,
        "evidence": Value::Object(evidence_map),
        "coverage": coverage,
        "minimum": MINIMUM_SAMPLE,
    }))
}

pub async fn duplicates(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut by_title: HashMap<String, Vec<String>> = HashMap::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT id, title FROM documents") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (id, title) in rows.flatten() {
                    let norm = title.trim().to_lowercase();
                    if !norm.is_empty() {
                        by_title.entry(norm).or_default().push(id);
                    }
                }
            }
        }
    }
    let groups: Vec<Value> = by_title
        .into_values()
        .filter(|g| g.len() > 1)
        .map(|keys| json!({ "primaryKey": keys[0], "keys": keys }))
        .collect();
    Json(json!({ "groups": groups, "duplicates": groups, "total": groups.len() }))
}

fn infer_citation_kind_and_basis(venue: &str) -> (&'static str, &'static str) {
    let v = venue.trim();
    if v.is_empty() {
        return ("misc", "未填写发表会场，归为 @misc");
    }
    let low = v.to_lowercase();
    if low.contains("arxiv") || low.contains("preprint") || low.contains("biorxiv") || low.contains("medrxiv") {
        return ("misc", "预印本（arXiv / Preprint），归为 @misc");
    }
    for kw in [
        "cvpr", "iccv", "eccv", "neurips", "nips", "icml", "iclr", "acl", "emnlp", "naacl",
        "aaai", "ijcai", "miccai", "siggraph", "isbi", "ipmi", "conference", "proceedings",
        "symposium", "workshop", "congress",
    ] {
        if low.contains(kw) {
            return ("inproceedings", "会场名匹配会议关键词，归为 @inproceedings");
        }
    }
    ("article", "会场名按期刊处理，归为 @article")
}

struct CitationBuildResult {
    format: String,
    text: String,
    items: Vec<Value>,
    bases: Vec<Value>,
    warnings: Vec<String>,
    skipped: usize,
}

fn build_citations_bundle(state: &AppState, q: &HashMap<String, String>) -> CitationBuildResult {
    let format = q
        .get("format")
        .map(|s| s.trim().to_lowercase())
        .filter(|s| s == "ris" || s == "bibtex")
        .unwrap_or_else(|| "bibtex".into());
    let filter_keys: Vec<String> = q
        .get("keys")
        .map(|s| {
            s.split(',')
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let category = q.get("category").map(|s| s.trim()).unwrap_or("");
    let meta_map = load_meta_map(state);

    let mut entries = Vec::new();
    let mut items = Vec::new();
    let mut basis_counts: HashMap<&'static str, usize> = HashMap::new();
    let mut missing_year = 0usize;
    let mut missing_authors = 0usize;
    let mut found_keys: HashSet<String> = HashSet::new();

    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT key, title, authors, year, venue, doi FROM documents ORDER BY added_at DESC",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            }) {
                for (key, title, authors_raw, year, venue, doi) in rows.flatten() {
                    if meta_map
                        .get(&key)
                        .and_then(|v| v.get("deleted"))
                        .and_then(|d| d.as_bool())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    if !filter_keys.is_empty() && !filter_keys.contains(&key) {
                        continue;
                    }
                    if !category.is_empty() {
                        let in_cat = meta_map
                            .get(&key)
                            .and_then(|m| m.get("categories"))
                            .and_then(|c| c.as_array())
                            .map(|arr| arr.iter().any(|x| x.as_str() == Some(category)))
                            .unwrap_or(false);
                        if !in_cat {
                            continue;
                        }
                    }
                    found_keys.insert(key.clone());
                    let authors: Vec<String> =
                        serde_json::from_str(&authors_raw).unwrap_or_default();
                    if authors.is_empty() {
                        missing_authors += 1;
                    }
                    if year.is_none() {
                        missing_year += 1;
                    }
                    let (kind, basis) = infer_citation_kind_and_basis(&venue);
                    *basis_counts.entry(basis).or_insert(0) += 1;

                    let cite_key = key.replace(
                        |c: char| !c.is_alphanumeric() && c != '_' && c != '-',
                        "_",
                    );
                    let yr = year.map(|y| y.to_string()).unwrap_or_default();
                    if format == "ris" {
                        let ty = match kind {
                            "inproceedings" => "CONF",
                            "article" => "JOUR",
                            _ => "GEN",
                        };
                        let mut lines =
                            vec![format!("TY  - {ty}"), format!("TI  - {title}")];
                        for a in &authors {
                            lines.push(format!("AU  - {a}"));
                        }
                        if !yr.is_empty() {
                            lines.push(format!("PY  - {yr}"));
                        }
                        if !venue.is_empty() {
                            lines.push(format!("JO  - {venue}"));
                        }
                        if !doi.is_empty() {
                            lines.push(format!("DO  - {doi}"));
                        }
                        lines.push("ER  - ".to_string());
                        entries.push(lines.join("\n"));
                    } else {
                        let au = authors.join(" and ");
                        let venue_field = if kind == "inproceedings" {
                            "booktitle"
                        } else if kind == "article" {
                            "journal"
                        } else {
                            "howpublished"
                        };
                        entries.push(format!(
                            "@{kind}{{{cite_key},\n  title = {{{title}}},\n  author = {{{au}}},\n  year = {{{yr}}},\n  {venue_field} = {{{venue}}},\n  doi = {{{doi}}}\n}}"
                        ));
                    }
                    items.push(json!({
                        "key": key,
                        "citeKey": cite_key,
                        "kind": kind,
                        "basis": basis,
                        "title": title,
                        "venue": venue,
                        "year": year,
                    }));
                }
            }
        }
    }

    let skipped = filter_keys
        .iter()
        .filter(|k| !found_keys.contains(*k))
        .count();
    let mut warnings = Vec::new();
    if missing_authors > 0 {
        warnings.push(format!("有 {missing_authors} 篇文献缺少作者信息，导出条目中的 author 字段将为空。"));
    }
    if missing_year > 0 {
        warnings.push(format!("有 {missing_year} 篇文献缺少年份信息，导出条目中的 year 字段将为空。"));
    }
    let mut bases_vec: Vec<(&'static str, usize)> = basis_counts.into_iter().collect();
    bases_vec.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    let bases: Vec<Value> = bases_vec
        .into_iter()
        .map(|(basis, count)| json!({ "basis": basis, "count": count }))
        .collect();

    CitationBuildResult {
        format,
        text: entries.join("\n\n"),
        items,
        bases,
        warnings,
        skipped,
    }
}

pub async fn citations_export(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let bundle = build_citations_bundle(&state, &q);
    let ext = if bundle.format == "ris" { "ris" } else { "bib" };
    let filename = format!("readx-citations.{ext}");
    let disposition = format!("attachment; filename=\"{filename}\"");
    (
        StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, "text/plain; charset=utf-8".to_string()),
            (axum::http::header::CONTENT_DISPOSITION, disposition),
            (axum::http::header::HeaderName::from_static("x-readx-exported"), bundle.items.len().to_string()),
            (axum::http::header::HeaderName::from_static("x-readx-skipped"), bundle.skipped.to_string()),
        ],
        bundle.text,
    )
}

pub async fn citations_preview(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let bundle = build_citations_bundle(&state, &q);
    let count = bundle.items.len();
    Json(json!({
        "format": bundle.format,
        "count": count,
        "skipped": bundle.skipped,
        "warnings": bundle.warnings,
        "bases": bundle.bases,
        "items": bundle.items,
        "text": bundle.text,
        "content": bundle.text,
    }))
}

pub async fn scholar_empty() -> impl IntoResponse {
    Json(json!({ "items": [], "records": [], "sessions": [], "queue": [], "history": [], "total": 0 }))
}

pub async fn zotero_empty() -> impl IntoResponse {
    Json(json!({ "connected": false, "collections": [], "items": [], "migrations": [], "total": 0 }))
}

pub async fn book_sources_list() -> impl IntoResponse {
    Json(json!({
        "providers": [
            { "id": "gutenberg", "name": "Project Gutenberg", "enabled": true, "configured": true },
            { "id": "opds", "name": "OPDS 目录", "enabled": false, "configured": false },
            { "id": "zlibrary", "name": "Z-Library", "enabled": false, "configured": false }
        ]
    }))
}

pub async fn zlibrary_connection() -> impl IntoResponse {
    Json(json!({ "connected": false, "configured": false, "email": "", "domain": "" }))
}

pub async fn books_search_empty(
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let query = q.get("q").cloned().unwrap_or_default();
    Json(json!({ "query": query, "books": [], "results": [], "items": [], "total": 0 }))
}

pub async fn book_source_book_detail(
    Path((provider, id)): Path<(String, String)>,
) -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        Json(json!({
            "ok": false,
            "provider": provider,
            "id": id,
            "book": null,
            "error": "当前书源暂不支持直接获取单本详情，请先通过搜索接口定位资源"
        })),
    )
}

pub async fn book_source_cover_not_found(
    Path(_id): Path<String>,
) -> impl IntoResponse {
    StatusCode::NOT_FOUND
}

pub async fn books_download_unsupported() -> impl IntoResponse {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({
            "ok": false,
            "error": "请通过 POST /v1/book-sources/{provider}/books/{id}/downloads 创建下载任务"
        })),
    )
}

pub fn load_meta_map(state: &AppState) -> HashMap<String, Value> {
    state
        .load_app_state_value("documents.meta")
        .ok()
        .flatten()
        .and_then(|v| v.as_object().cloned())
        .map(|m| m.into_iter().collect())
        .unwrap_or_default()
}
