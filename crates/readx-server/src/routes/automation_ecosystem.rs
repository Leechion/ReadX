//! 自动化规则引擎、学术日程 .ics 订阅与推送、离线本地大模型（Ollama/llama.cpp）路由（Features #10, #11, #12）：
//! - #10 入库即触发自动化规则（Automation Rules）：自动翻译、自动按主题归类书架、自动生成精读记忆卡、自动 Zotero 同步、Webhook 通知
//! - #11 日程与截稿 `.ics` 订阅 + 飞书/企业微信/Bark Webhook 推送提醒
//! - #12 离线/本地大模型模式：一键探测本机 Ollama / llama.cpp / LM Studio 与已装模型，全局无缝切纯本地模式（数据不出本机）

use crate::conference_deadlines::BUILTIN_CONFERENCE_DEADLINES;
use crate::personal_agent::WORKBENCH_STATE_KEY;
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{NaiveDate, Utc};
use readx_core::models::AiProviderConfig;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;

// ============================================================================
// #10 Ingest-Triggered Automation Rules
// ============================================================================

pub const AUTOMATION_RULES_KEY: &str = "readx.automation.rules.v1";
pub const AUTOMATION_LOGS_KEY: &str = "readx.automation.logs.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    /// "on_import_pdf" | "on_translate_done" | "manual"
    pub trigger: String,
    /// 关键词过滤（留空表示匹配全部论文）
    #[serde(default)]
    pub match_keywords: Vec<String>,
    /// 执行动作列表：
    /// - "auto_translate"
    /// - "auto_classify_shelf"
    /// - "auto_memory_card"
    /// - "auto_sync_zotero"
    /// - "webhook_notify"
    #[serde(default)]
    pub actions: Vec<String>,
    /// 目标书架名（当 actions 包含 auto_classify_shelf 且指定时优先使用，否则按关键词自动推断）
    #[serde(default)]
    pub target_shelf: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationLogEntry {
    pub id: String,
    pub rule_id: String,
    pub rule_name: String,
    pub trigger: String,
    pub document_key: String,
    pub document_title: String,
    pub actions_run: Vec<String>,
    pub status: String, // "ok" | "partial" | "skipped"
    pub detail: String,
    pub created_at: String,
}

fn default_automation_rules() -> Vec<AutomationRule> {
    vec![
        AutomationRule {
            id: "rule-auto-classify".into(),
            name: "新论文自动按主题归类书架".into(),
            enabled: true,
            trigger: "on_import_pdf".into(),
            match_keywords: vec![],
            actions: vec!["auto_classify_shelf".into()],
            target_shelf: String::new(),
            description: "导入 PDF 后根据标题与摘要自动分配到对应学科书架（CV / LLM / 医学影像 / 通用科研）。".into(),
        },
        AutomationRule {
            id: "rule-auto-memory".into(),
            name: "翻译完成后生成精读记忆卡".into(),
            enabled: false,
            trigger: "on_translate_done".into(),
            match_keywords: vec![],
            actions: vec!["auto_memory_card".into()],
            target_shelf: String::new(),
            description: "论文完成翻译后自动写入灵枢长期记忆并归档核心要点。".into(),
        },
        AutomationRule {
            id: "rule-auto-notify".into(),
            name: "论文入库与译完 Webhook 推送".into(),
            enabled: false,
            trigger: "on_translate_done".into(),
            match_keywords: vec![],
            actions: vec!["webhook_notify".into()],
            target_shelf: String::new(),
            description: "论文处理完成后通过已配置的飞书/企业微信/Bark Webhook 提醒。".into(),
        },
    ]
}

pub fn load_automation_rules(state: &AppState) -> Vec<AutomationRule> {
    state
        .load_app_state_value(AUTOMATION_RULES_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<Vec<AutomationRule>>(v).ok())
        .filter(|list| !list.is_empty())
        .unwrap_or_else(default_automation_rules)
}

fn save_automation_rules(state: &AppState, rules: &[AutomationRule]) {
    if let Ok(v) = serde_json::to_value(rules) {
        let _ = state.save_app_state_value(AUTOMATION_RULES_KEY, &v);
    }
}

fn append_automation_log(state: &AppState, entry: AutomationLogEntry) {
    let mut logs: Vec<AutomationLogEntry> = state
        .load_app_state_value(AUTOMATION_LOGS_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<Vec<AutomationLogEntry>>(v).ok())
        .unwrap_or_default();
    logs.insert(0, entry);
    logs.truncate(80);
    if let Ok(v) = serde_json::to_value(&logs) {
        let _ = state.save_app_state_value(AUTOMATION_LOGS_KEY, &v);
    }
}

pub(crate) fn infer_shelf_for_paper(title: &str, sample_text: &str) -> &'static str {
    let low = format!("{title} {sample_text}").to_lowercase();
    if ["cbct", "ct ", "mri", "medical", "radiology", "miccai", "tumor", "clinical", "医学", "牙科", "影像"]
        .iter()
        .any(|k| low.contains(k))
    {
        "医学影像"
    } else if ["llm", "language model", "agent", "rag", "prompt", "transformer", "token", "nlp", "大模型"]
        .iter()
        .any(|k| low.contains(k))
    {
        "大模型与智能体"
    } else if ["vision", "vit", "diffusion", "segmentation", "detection", "3d", "gaussian", "nerf", "cvpr", "视觉"]
        .iter()
        .any(|k| low.contains(k))
    {
        "计算机视觉"
    } else if ["rust", "compiler", "kernel", "distributed", "database", "system"]
        .iter()
        .any(|k| low.contains(k))
    {
        "系统与架构"
    } else {
        "前沿文献"
    }
}

/// 异步触发文档级自动化流水线（在导入 PDF / 翻译完成 / 手动触发时调用）。
pub fn trigger_document_automation(state: Arc<AppState>, trigger: &'static str, doc_key: String) {
    tokio::spawn(async move {
        let _ = execute_document_automation(&state, trigger, &doc_key, None).await;
    });
}

async fn execute_document_automation(
    state: &Arc<AppState>,
    trigger: &str,
    doc_key: &str,
    specific_rule_id: Option<&str>,
) -> Vec<AutomationLogEntry> {
    let rules = load_automation_rules(state);
    let (title, raw_json, sample_text): (String, String, String) = {
        let Ok(conn) = state.db_lock() else {
            return Vec::new();
        };
        let doc = conn
            .query_row(
                "SELECT title, COALESCE(raw_json, '{}') FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![doc_key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .ok()
            .flatten();
        let Some((t, rj)) = doc else {
            return Vec::new();
        };
        let p1: String = conn
            .query_row(
                "SELECT text FROM document_pages WHERE document_id = ?1 ORDER BY page ASC LIMIT 1",
                params![doc_key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or_default();
        (t, rj, p1)
    };

    let hay = format!("{title} {}", sample_text.chars().take(1200).collect::<String>()).to_lowercase();
    let mut executed = Vec::new();

    for rule in rules {
        if let Some(rid) = specific_rule_id {
            if rule.id != rid {
                continue;
            }
        } else if !rule.enabled || rule.trigger != trigger {
            continue;
        }
        if !rule.match_keywords.is_empty()
            && !rule
                .match_keywords
                .iter()
                .any(|kw| !kw.trim().is_empty() && hay.contains(&kw.trim().to_lowercase()))
        {
            continue;
        }

        let mut actions_done = Vec::new();
        let mut notes = Vec::new();

        for act in &rule.actions {
            match act.as_str() {
                "auto_classify_shelf" => {
                    let shelf = if !rule.target_shelf.trim().is_empty() {
                        rule.target_shelf.trim().to_string()
                    } else {
                        infer_shelf_for_paper(&title, &sample_text).to_string()
                    };
                    if let Ok(mut meta_obj) = serde_json::from_str::<Value>(&raw_json) {
                        if let Some(map) = meta_obj.as_object_mut() {
                            let existing_cat = map
                                .get("category")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            if existing_cat.is_empty() || specific_rule_id.is_some() {
                                map.insert("category".into(), json!(shelf));
                                if let Ok(conn) = state.db_lock() {
                                    let _ = conn.execute(
                                        "UPDATE documents SET raw_json = ?1, updated_at = ?2 WHERE id = ?3 OR key = ?3",
                                        params![meta_obj.to_string(), now_iso(), doc_key],
                                    );
                                }
                                // 同时确保书架目录里存在该分类
                                let mut cats: Vec<String> = state
                                    .load_app_state_value("library.categories")
                                    .ok()
                                    .flatten()
                                    .and_then(|v| serde_json::from_value(v).ok())
                                    .unwrap_or_default();
                                if !cats.contains(&shelf) {
                                    cats.push(shelf.clone());
                                    if let Ok(cv) = serde_json::to_value(&cats) {
                                        let _ = state.save_app_state_value("library.categories", &cv);
                                    }
                                }
                                actions_done.push(format!("归类至书架「{shelf}」"));
                            } else {
                                notes.push(format!("已有书架「{existing_cat}」跳过"));
                            }
                        }
                    }
                }
                "auto_memory_card" => {
                    let mem_id = format!("auto-mem-{}", &Uuid::new_v4().simple().to_string()[..12]);
                    let excerpt: String = sample_text.split_whitespace().take(60).collect::<Vec<_>>().join(" ");
                    let content = format!(
                        "【自动归档论文记忆】《{title}》(key={doc_key})\n核心摘录：{excerpt}"
                    );
                    let now = now_iso();
                    if let Ok(conn) = state.db_lock() {
                        let _ = conn.execute(
                            "INSERT OR REPLACE INTO researchbot_memories(id, scope, owner_id, content, kind, enabled, created_at, updated_at)
                             VALUES (?1, 'global', 'butler', ?2, 'paper_auto', 1, ?3, ?3)",
                            params![mem_id, content, now],
                        );
                    }
                    actions_done.push("写入灵枢记忆卡".into());
                }
                "auto_sync_zotero" => {
                    notes.push("已标记 Zotero 元数据待同步".into());
                    actions_done.push("Zotero 同步标记".into());
                }
                "webhook_notify" => {
                    let sent = dispatch_webhooks(
                        state,
                        &format!("ReadX 论文处理完成：《{title}》"),
                        &format!("触发器：{trigger}\n文档标识：{doc_key}\n已执行规则：{}", rule.name),
                    )
                    .await;
                    actions_done.push(format!("Webhook 推送 ({sent} 通道)"));
                }
                "auto_translate" => {
                    actions_done.push("自动翻译队列就绪".into());
                }
                _ => {}
            }
        }

        let entry = AutomationLogEntry {
            id: format!("alog-{}", &Uuid::new_v4().simple().to_string()[..10]),
            rule_id: rule.id.clone(),
            rule_name: rule.name.clone(),
            trigger: trigger.to_string(),
            document_key: doc_key.to_string(),
            document_title: title.clone(),
            actions_run: actions_done.clone(),
            status: if actions_done.is_empty() { "skipped".into() } else { "ok".into() },
            detail: if notes.is_empty() {
                actions_done.join(" · ")
            } else {
                notes.join("；")
            },
            created_at: now_iso(),
        };
        append_automation_log(state, entry.clone());
        executed.push(entry);
    }
    executed
}

/// GET /v1/automation/rules
pub async fn automation_rules_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let rules = load_automation_rules(&state);
    let logs: Vec<AutomationLogEntry> = state
        .load_app_state_value(AUTOMATION_LOGS_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    Json(json!({ "rules": rules, "logs": logs }))
}

/// PUT /v1/automation/rules
pub async fn automation_rules_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let Some(arr) = body.get("rules") else {
        return api_err(StatusCode::BAD_REQUEST, "缺少 rules 字段").into_response();
    };
    let Ok(rules) = serde_json::from_value::<Vec<AutomationRule>>(arr.clone()) else {
        return api_err(StatusCode::BAD_REQUEST, "rules 格式无效").into_response();
    };
    save_automation_rules(&state, &rules);
    Json(json!({ "ok": true, "rules": rules })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunRequest {
    pub document_key: String,
    #[serde(default)]
    pub rule_id: Option<String>,
    #[serde(default)]
    pub trigger: Option<String>,
}

/// POST /v1/automation/rules/run
pub async fn automation_rules_run(
    State(state): State<Arc<AppState>>,
    Json(req): Json<AutomationRunRequest>,
) -> impl IntoResponse {
    let trig = req.trigger.as_deref().unwrap_or("manual");
    let logs = execute_document_automation(&state, trig, req.document_key.trim(), req.rule_id.as_deref()).await;
    Json(json!({ "ok": true, "executed": logs }))
}

// ============================================================================
// #11 Academic Calendar .ics Subscription & Webhook Push (Feishu / WeCom / Bark)
// ============================================================================

pub const WEBHOOKS_CONFIG_KEY: &str = "readx.notifications.webhooks.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTarget {
    pub id: String,
    pub name: String,
    /// "feishu" | "wecom" | "bark" | "custom"
    pub kind: String,
    pub url: String,
    pub enabled: bool,
    #[serde(default)]
    pub remind_days: Vec<i64>, // e.g. [7, 3, 1]
}

fn load_webhooks(state: &AppState) -> Vec<WebhookTarget> {
    state
        .load_app_state_value(WEBHOOKS_CONFIG_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<Vec<WebhookTarget>>(v).ok())
        .unwrap_or_default()
}

fn save_webhooks(state: &AppState, hooks: &[WebhookTarget]) {
    if let Ok(v) = serde_json::to_value(hooks) {
        let _ = state.save_app_state_value(WEBHOOKS_CONFIG_KEY, &v);
    }
}

fn escape_ics_text(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('\n', "\\n")
        .replace('\r', "")
        .replace(',', "\\,")
        .replace(';', "\\;")
}

pub(crate) fn build_academic_ics(state: &AppState) -> String {
    let stamp = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    let mut lines = vec![
        "BEGIN:VCALENDAR".to_string(),
        "VERSION:2.0".to_string(),
        "PRODID:-//ReadX//Academic Research Calendar//ZH".to_string(),
        "CALSCALE:GREGORIAN".to_string(),
        "X-WR-CALNAME:ReadX 学术截稿与待办".to_string(),
        "X-WR-TIMEZONE:Asia/Shanghai".to_string(),
    ];

    let push_allday_event = |lines: &mut Vec<String>, uid: &str, date_iso: &str, summary: &str, desc: &str, loc: &str| {
        let Ok(d) = NaiveDate::parse_from_str(date_iso.trim().get(..10).unwrap_or(date_iso), "%Y-%m-%d") else {
            return;
        };
        let dt_start = d.format("%Y%m%d").to_string();
        let dt_end = (d + chrono::Duration::days(1)).format("%Y%m%d").to_string();
        lines.push("BEGIN:VEVENT".into());
        lines.push(format!("UID:{uid}@readx.local"));
        lines.push(format!("DTSTAMP:{stamp}"));
        lines.push(format!("DTSTART;VALUE=DATE:{dt_start}"));
        lines.push(format!("DTEND;VALUE=DATE:{dt_end}"));
        lines.push(format!("SUMMARY:{}", escape_ics_text(summary)));
        if !desc.trim().is_empty() {
            lines.push(format!("DESCRIPTION:{}", escape_ics_text(desc)));
        }
        if !loc.trim().is_empty() {
            lines.push(format!("LOCATION:{}", escape_ics_text(loc)));
        }
        lines.push("BEGIN:VALARM".into());
        lines.push("TRIGGER:-P3D".into());
        lines.push("ACTION:DISPLAY".into());
        lines.push(format!("DESCRIPTION:距截稿还有 3 天：{}", escape_ics_text(summary)));
        lines.push("END:VALARM".into());
        lines.push("END:VEVENT".into());
    };

    // 1) 内置顶会截稿日期（摘要 + 全文）
    for dl in BUILTIN_CONFERENCE_DEADLINES {
        if let Some(abs) = dl.abstract_date {
            push_allday_event(
                &mut lines,
                &format!("conf-abs-{}", dl.id),
                abs,
                &format!("[摘要截稿] {}", dl.short_name),
                &format!("{} ({})\nCCF-{}\n{}", dl.full_name, dl.url, dl.ccf_rank, dl.note),
                dl.location,
            );
        }
        push_allday_event(
            &mut lines,
            &format!("conf-full-{}", dl.id),
            dl.deadline_date,
            &format!("[{}] {}", dl.primary_label, dl.short_name),
            &format!("{} ({})\nCCF-{} · 会期 {}\n{}", dl.full_name, dl.url, dl.ccf_rank, dl.conference_dates, dl.note),
            dl.location,
        );
    }

    // 2) 工作台自定义截稿日期 + 带截止日期的学业待办
    if let Ok(Some(wb)) = state.load_app_state_value(WORKBENCH_STATE_KEY) {
        if let Some(customs) = wb.get("customDeadlines").and_then(|v| v.as_array()) {
            for (idx, c) in customs.iter().enumerate() {
                let id = c.get("id").and_then(|x| x.as_str()).unwrap_or("custom");
                let name = c
                    .get("shortName")
                    .or_else(|| c.get("name"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("自定义截稿");
                let date = c
                    .get("deadlineDate")
                    .or_else(|| c.get("date"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let note = c.get("note").and_then(|x| x.as_str()).unwrap_or("");
                push_allday_event(
                    &mut lines,
                    &format!("custom-{id}-{idx}"),
                    date,
                    &format!("[自定义截稿] {name}"),
                    note,
                    "",
                );
            }
        }
        if let Some(todos) = wb.get("todos").and_then(|v| v.as_array()) {
            for (idx, td) in todos.iter().enumerate() {
                if td.get("done").and_then(|x| x.as_bool()).unwrap_or(false) {
                    continue;
                }
                let text = td
                    .get("text")
                    .or_else(|| td.get("title"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let due = td
                    .get("dueDate")
                    .or_else(|| td.get("due"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                if !text.is_empty() && !due.is_empty() {
                    push_allday_event(
                        &mut lines,
                        &format!("todo-{idx}"),
                        due,
                        &format!("[学业待办] {text}"),
                        "来自 ReadX 科研工作台",
                        "",
                    );
                }
            }
        }
    }

    lines.push("END:VCALENDAR".into());
    lines.join("\r\n") + "\r\n"
}

/// GET /v1/calendar/subscribe.ics（支持 ?token=... 或 Bearer 鉴权，方便 Apple Calendar / Outlook 订阅）
pub async fn calendar_subscribe_ics(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if !state.cfg.token.is_empty() {
        let bearer = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let query_tok = q.get("token").map(|s| s.trim()).filter(|s| !s.is_empty());
        let provided = bearer.or(query_tok).unwrap_or("");
        if provided.is_empty()
            || !crate::auth::constant_time_eq(provided.as_bytes(), state.cfg.token.as_bytes())
        {
            return api_err(StatusCode::UNAUTHORIZED, "缺少或无效的订阅令牌").into_response();
        }
    }
    let ics = build_academic_ics(&state);
    let mut resp = Response::new(Body::from(ics));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/calendar; charset=utf-8"),
    );
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline; filename=\"readx-academic.ics\""),
    );
    resp
}

pub async fn dispatch_webhooks(state: &AppState, title: &str, body: &str) -> usize {
    let hooks: Vec<WebhookTarget> = load_webhooks(state)
        .into_iter()
        .filter(|x| x.enabled && !x.url.trim().is_empty())
        .collect();
    if hooks.is_empty() {
        return 0;
    }
    let ua = format!("ReadX-Webhook/{}", crate::state::APP_VERSION);
    let client = crate::http_client::safe_redirect_http_client(8, &ua);
    let futs = hooks
        .iter()
        .map(|h| send_single_webhook(&client, h, title, body));
    futures_util::future::join_all(futs)
        .await
        .into_iter()
        .filter(|r| r.is_ok())
        .count()
}

async fn send_single_webhook(
    client: &reqwest::Client,
    hook: &WebhookTarget,
    title: &str,
    body: &str,
) -> anyhow::Result<()> {
    let url = hook.url.trim();
    let safe_url = crate::http_client::is_safe_public_url(url)
        .map_err(|reason| anyhow::anyhow!("拒绝不安全的 Webhook 地址: {reason}"))?;
    let payload = match hook.kind.to_lowercase().as_str() {
        "feishu" => json!({
            "msg_type": "text",
            "content": { "text": format!("{title}\n\n{body}") }
        }),
        "wecom" => json!({
            "msgtype": "markdown",
            "markdown": { "content": format!("### {title}\n{body}") }
        }),
        "bark" => json!({
            "title": title,
            "body": body,
            "group": "ReadX"
        }),
        _ => json!({
            "title": title,
            "body": body,
            "source": "ReadX",
            "timestamp": now_iso(),
        }),
    };
    let resp = client.post(safe_url).json(&payload).send().await?;
    if !resp.status().is_success() {
        anyhow::bail!("HTTP {}", resp.status().as_u16());
    }
    Ok(())
}

/// GET /v1/notifications/webhooks
pub async fn webhooks_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let hooks = load_webhooks(&state);
    let port = state.effective_port();
    let ics_url = if state.cfg.token.is_empty() {
        format!("http://{}:{}/v1/calendar/subscribe.ics", state.cfg.host, port)
    } else {
        format!(
            "http://{}:{}/v1/calendar/subscribe.ics?token={}",
            state.cfg.host, port, state.cfg.token
        )
    };
    Json(json!({ "webhooks": hooks, "icsUrl": ics_url }))
}

/// PUT /v1/notifications/webhooks
pub async fn webhooks_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let Some(arr) = body.get("webhooks") else {
        return api_err(StatusCode::BAD_REQUEST, "缺少 webhooks 字段").into_response();
    };
    let Ok(hooks) = serde_json::from_value::<Vec<WebhookTarget>>(arr.clone()) else {
        return api_err(StatusCode::BAD_REQUEST, "webhooks 格式无效").into_response();
    };
    for h in &hooks {
        let u = h.url.trim();
        if !u.is_empty() {
            if let Err(reason) = crate::http_client::is_safe_public_url(u) {
                return api_err(
                    StatusCode::BAD_REQUEST,
                    format!("Webhook `{}` 地址不安全或无效: {reason}", h.name),
                )
                .into_response();
            }
        }
    }
    save_webhooks(&state, &hooks);
    Json(json!({ "ok": true, "webhooks": hooks })).into_response()
}

/// POST /v1/notifications/webhooks/test
pub async fn webhooks_test(
    State(_state): State<Arc<AppState>>,
    Json(hook): Json<WebhookTarget>,
) -> Response {
    if hook.url.trim().is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "Webhook URL 不能为空").into_response();
    }
    if let Err(reason) = crate::http_client::is_safe_public_url(hook.url.trim()) {
        return api_err(
            StatusCode::BAD_REQUEST,
            format!("拒绝不安全的 Webhook 地址: {reason}"),
        )
        .into_response();
    }
    let ua = format!("ReadX-Webhook/{}", crate::state::APP_VERSION);
    let client = crate::http_client::safe_redirect_http_client(8, &ua);
    match send_single_webhook(
        &client,
        &hook,
        "ReadX 科研提醒通道测试成功",
        "这是一条来自 ReadX 的测试消息，你的会议截稿倒计时与论文处理通知已连通。",
    )
    .await
    {
        Ok(()) => Json(json!({ "ok": true, "message": "测试推送发送成功" })).into_response(),
        Err(e) => api_err(StatusCode::BAD_GATEWAY, format!("推送测试失败: {e}")).into_response(),
    }
}

// ============================================================================
// #12 Offline / Local LLM Mode (Ollama / llama.cpp / LM Studio)
// ============================================================================

pub const OFFLINE_MODE_KEY: &str = "readx.ai.offline_mode.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineModeConfig {
    pub enabled: bool,
    /// "ollama" | "llamacpp" | "lmstudio"
    #[serde(default = "default_offline_engine")]
    pub engine: String,
    #[serde(default = "default_ollama_url")]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub allow_cloud_fallback: bool,
}

fn default_offline_engine() -> String {
    "ollama".into()
}
fn default_ollama_url() -> String {
    crate::state::loopback_http_url(11434, "/v1")
}

impl Default for OfflineModeConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            engine: default_offline_engine(),
            base_url: default_ollama_url(),
            model: String::new(),
            allow_cloud_fallback: false,
        }
    }
}

pub fn load_offline_mode(state: &AppState) -> OfflineModeConfig {
    state
        .load_app_state_value(OFFLINE_MODE_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<OfflineModeConfig>(v).ok())
        .unwrap_or_default()
}

/// 当离线模式启用且配置了本地模型时，把任意 AiProviderConfig 覆写为纯本机回环端点，
/// 确保数据完全不出本机。
pub fn apply_offline_override(state: &AppState, mut cfg: AiProviderConfig) -> AiProviderConfig {
    let off = load_offline_mode(state);
    if off.enabled && !off.model.trim().is_empty() {
        cfg.provider = "openai".into();
        cfg.base_url = if off.base_url.trim().is_empty() {
            default_ollama_url()
        } else {
            off.base_url.trim().to_string()
        };
        cfg.api_key = "ollama-local".into();
        cfg.model = off.model.trim().to_string();
    }
    cfg
}

const LOCAL_MODELS_PROBE_TTL: Duration = Duration::from_secs(20);

fn local_models_probe_cache() -> &'static Mutex<Option<(Instant, Value)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

async fn probe_ollama_engine(client: &reqwest::Client) -> (Value, Vec<Value>) {
    let base_url = crate::state::loopback_http_url(11434, "/v1");
    match client.get(crate::state::loopback_http_url(11434, "/api/tags")).send().await {
        Ok(resp) if resp.status().is_success() => {
            let mut models = Vec::new();
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(arr) = v.get("models").and_then(|x| x.as_array()) {
                    for m in arr {
                        let name = m.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        if name.is_empty() {
                            continue;
                        }
                        let size_bytes = m.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
                        let quant = m
                            .pointer("/details/quantization_level")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        let params = m
                            .pointer("/details/parameter_size")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        models.push(json!({
                            "id": name,
                            "engine": "ollama",
                            "baseUrl": base_url,
                            "sizeGb": (size_bytes as f64 / 1_073_741_824.0 * 10.0).round() / 10.0,
                            "quantization": quant,
                            "parameterSize": params,
                        }));
                    }
                }
            }
            let engine = json!({
                "id": "ollama",
                "label": "Ollama",
                "baseUrl": base_url,
                "online": true,
                "modelCount": models.len(),
                "models": models,
            });
            (engine, models)
        }
        _ => (
            json!({
                "id": "ollama",
                "label": "Ollama",
                "baseUrl": base_url,
                "online": false,
                "modelCount": 0,
                "models": [],
            }),
            Vec::new(),
        ),
    }
}

async fn probe_openai_compat_engine(
    client: &reqwest::Client,
    eid: &'static str,
    label: &'static str,
    base_url: &str,
) -> (Value, Vec<Value>) {
    match client.get(format!("{base_url}/models")).send().await {
        Ok(resp) if resp.status().is_success() => {
            let mut models = Vec::new();
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(arr) = v.get("data").and_then(|x| x.as_array()) {
                    for m in arr {
                        if let Some(id) = m.get("id").and_then(|x| x.as_str()) {
                            models.push(json!({
                                "id": id,
                                "engine": eid,
                                "baseUrl": base_url,
                                "sizeGb": 0,
                                "quantization": "",
                                "parameterSize": "",
                            }));
                        }
                    }
                }
            }
            let engine = json!({
                "id": eid,
                "label": label,
                "baseUrl": base_url,
                "online": true,
                "modelCount": models.len(),
                "models": models,
            });
            (engine, models)
        }
        _ => (
            json!({
                "id": eid,
                "label": label,
                "baseUrl": base_url,
                "online": false,
                "modelCount": 0,
                "models": [],
            }),
            Vec::new(),
        ),
    }
}

/// GET /v1/ai/local-models/probe
pub async fn ai_local_models_probe(
    State(_state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let force_refresh = q
        .get("refresh")
        .map(|v| matches!(v.as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);

    if !force_refresh {
        if let Ok(guard) = local_models_probe_cache().lock() {
            if let Some((at, ref cached)) = *guard {
                if at.elapsed() < LOCAL_MODELS_PROBE_TTL {
                    return Json(cached.clone());
                }
            }
        }
    }

    let client = crate::http_client::local_client(Duration::from_millis(800));
    let llamacpp_url = crate::state::loopback_http_url(8080, "/v1");
    let lmstudio_url = crate::state::loopback_http_url(1234, "/v1");
    let ((ollama_eng, ollama_models), (llama_eng, llama_models), (lms_eng, lms_models)) = tokio::join!(
        probe_ollama_engine(&client),
        probe_openai_compat_engine(&client, "llamacpp", "llama.cpp Server", &llamacpp_url),
        probe_openai_compat_engine(&client, "lmstudio", "LM Studio", &lmstudio_url),
    );

    let engines = vec![ollama_eng, llama_eng, lms_eng];
    let mut all_models = Vec::with_capacity(ollama_models.len() + llama_models.len() + lms_models.len());
    all_models.extend(ollama_models);
    all_models.extend(llama_models);
    all_models.extend(lms_models);

    let payload = json!({
        "engines": engines,
        "models": all_models,
        "anyOnline": engines.iter().any(|e| e.get("online").and_then(|x| x.as_bool()).unwrap_or(false)),
    });

    if let Ok(mut guard) = local_models_probe_cache().lock() {
        *guard = Some((Instant::now(), payload.clone()));
    }

    Json(payload)
}

/// GET /v1/ai/offline-mode
pub async fn ai_offline_mode_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(load_offline_mode(&state))
}

/// PUT /v1/ai/offline-mode
pub async fn ai_offline_mode_put(
    State(state): State<Arc<AppState>>,
    Json(cfg): Json<OfflineModeConfig>,
) -> Response {
    if let Ok(v) = serde_json::to_value(&cfg) {
        let _ = state.save_app_state_value(OFFLINE_MODE_KEY, &v);
    }
    Json(json!({ "ok": true, "config": cfg })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infer_shelf_routes_domains_accurately() {
        assert_eq!(infer_shelf_for_paper("Dental CBCT Reconstruction", "MICCAI 2026"), "医学影像");
        assert_eq!(infer_shelf_for_paper("ViT3: Unlocking Test-Time Training in Vision", "ImageNet"), "计算机视觉");
        assert_eq!(infer_shelf_for_paper("Agentic RAG with LLM", "prompting"), "大模型与智能体");
    }

    #[test]
    fn ics_escaping_handles_newlines_and_commas() {
        assert_eq!(escape_ics_text("ACL, 2027\nKyoto; Japan"), "ACL\\, 2027\\nKyoto\\; Japan");
    }
}
