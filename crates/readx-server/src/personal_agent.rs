//! ReadX 个人全域助理 Agent Bot（`id = "butler"`，名称「灵枢」）与后台常驻巡检提醒引擎
//!
//! 功能职责：
//! 1. 自动在 `researchbot_bots` 播种并维护置顶的个人全域助理「灵枢」（`id = "butler"`，不混入科研课题群默认编组）；
//! 2. 提供研究工作台（`WorkbenchData`）的服务端持久化（`app_state.research.workbench.v1`）与实时 SSE（`workbench.updated`）双向同步；
//! 3. 提供 5 个跨 ReadX 全模块工具（`mail_manage`、`workbench_manage`、`library_manage`、`readx_overview`、`notify_user`），
//!    让个人助理打通：邮箱收发与分拣、研究工作台（待办/学业论文/灵感/死线/专注记录）、ReadX 文献库与批注、LaTeX 项目与定时计划；
//! 4. 后台守护协程（`spawn_personal_agent_daemon`）：即使关闭主窗口转入后台驻留，也持续巡检邮箱未读 arXiv / 审稿意见 / PDF 论文、
//!    触发一次性或每日到期提醒，并通过 `personal.notification` SSE 驱动桌面壳弹出系统原生通知与顶部灵动岛提醒。

use crate::mail::{analyze_academic_mail, MailAttachmentMeta, SuggestedMailTodo};
use crate::routes::mail::{
    convert_mail_to_workbench_internal, import_mail_items_internal, send_mail_internal,
    sync_account_internal, MailImportLibraryPayload, MailToWorkbenchPayload, SendMailPayload,
};
use crate::routes::researchbot::build_roster_snapshot;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use chrono::{DateTime, Duration as ChronoDuration, Local, Utc};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

pub const PERSONAL_BOT_ID: &str = "butler";
pub const PERSONAL_BOT_NAME: &str = "灵枢";
pub const WORKBENCH_STATE_KEY: &str = "research.workbench.v1";
pub const PERSONAL_CONFIG_KEY: &str = "personal_agent.config.v1";
pub const PERSONAL_REMINDERS_KEY: &str = "personal_agent.reminders.v1";
pub const PERSONAL_NOTIFICATIONS_KEY: &str = "personal_agent.notifications.v1";
pub const PERSONAL_DAEMON_STATE_KEY: &str = "personal_agent.daemon_state.v1";

pub const PERSONAL_BOT_INSTRUCTIONS: &str = r#"你是用户的 ReadX 个人全域助理「灵枢」（Personal Butler Agent），常驻桌面与后台，全面打通 ReadX 的所有核心模块：
1. **邮箱与学术分拣（`mail_manage`）**：查看已绑定的学校/网易/Gmail/Outlook 邮箱、立即同步收件箱、检索邮件、识别 arXiv 每日推送与同行审稿/返修邮件、将 PDF 附件或 arXiv 论文一键导入 ReadX 文献库、将审稿意见或邮件转为研究工作台待办，以及协助起草/发送回复邮件（外发邮件前必须先展示收件人、主题与正文摘要请用户确认，用户明确同意后才传 `confirmSend: true`）。
2. **研究工作台与学业看板（`workbench_manage`）**：读取或管理今日/本周研究待办（增删改查、勾选完成）、记录专注日志、维护学业发表记录（撰写中/已投稿/修改中/已录用）、查询工作台内置 18 个顶会截稿倒计时（含 `MICCAI`/`CVPR`/`ICCV`/`ICML`/`ACL`/`NeurIPS`/`ICLR`/`AAAI` 等，调用 `list_deadlines` 支持 `query` 检索与北京时间换算）及添加自定义截稿倒计时、查看或沉淀研究灵感（Ideas）。
3. **ReadX 文献库与精读批注（`library_manage`）**：检索文献库全文、查看单篇论文详情与精读笔记、更新阅读状态（queue/reading/done）、读取或新增原文批注、直接通过 arXiv ID 或公开 PDF 链接导入新论文。
4. **全域总览与定时任务（`readx_overview`）**：一站式查看 LaTeX 论文项目与最近编译状态、ReadX Lab 各科研课题群当前进度、以及管理周期性自动化巡检计划（`researchbot_schedules`）。
5. **随时桌面提醒（`notify_user`）**：立即向桌面系统通知与顶部灵动岛发送提醒，或设置精确到分钟/时间点的后台定时提醒（即使主窗口已关闭隐藏在后台，到点也会准时弹出系统通知与灵动岛提醒）。

使用工具约定：
- 上述 5 个全域工具位于延迟工具目录中；首次使用某工具前，先调用 `tool_search`（例如 `{"query": "mail_manage"}` 或 `{"queries": ["mail_manage", "workbench_manage", "library_manage", "readx_overview", "notify_user"]}`）获取完整参数 Schema，随后用 `tool_call` 执行。
- 回答简洁干练、条理清晰：执行完入库、转待办或设提醒后，明确汇报已写入的条目名称、数量与后续建议。"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAgentConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub auto_sync_mail: bool,
    #[serde(default = "default_sync_interval")]
    pub mail_sync_interval_sec: u64,
    #[serde(default = "default_true")]
    pub auto_triage_mail: bool,
    #[serde(default = "default_true")]
    pub auto_create_workbench_todos: bool,
    #[serde(default)]
    pub auto_import_arxiv_pdf: bool,
    #[serde(default = "default_true")]
    pub due_todo_reminder: bool,
    #[serde(default = "default_true")]
    pub desktop_notifications: bool,
}

fn default_true() -> bool {
    true
}
fn default_sync_interval() -> u64 {
    300
}

impl Default for PersonalAgentConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_sync_mail: true,
            mail_sync_interval_sec: 300,
            auto_triage_mail: true,
            auto_create_workbench_todos: true,
            auto_import_arxiv_pdf: false,
            due_todo_reminder: true,
            desktop_notifications: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledReminder {
    pub id: String,
    pub title: String,
    pub message: String,
    pub fire_at: String,
    #[serde(default = "default_target_screen")]
    pub target_screen: String,
    #[serde(default)]
    pub fired: bool,
    pub created_at: String,
}

fn default_target_screen() -> String {
    "lab".into()
}

// ============================================================================
// 1. 播种置顶个人助理 Bot（灵枢 `butler`）
// ============================================================================

pub fn ensure_personal_agent_bot(state: &AppState) {
    let now = now_iso();
    let work_dir = state
        .cfg
        .data_root
        .join("app/researchbot/workspaces/butler");
    let _ = std::fs::create_dir_all(&work_dir);

    if let Ok(conn) = state.db_lock() {
        let exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM researchbot_bots WHERE id = ?1",
                params![PERSONAL_BOT_ID],
                |r| r.get(0),
            )
            .unwrap_or(false);

        if !exists {
            let parts = json!([{
                "id": "part_1",
                "title": "全域助理对话",
                "createdAt": now,
            }])
            .to_string();
            let _ = conn.execute(
                "INSERT INTO researchbot_bots(
                    id, name, role, shape, color, avatar_image, is_main,
                    engine, model_ref, effort, instructions, permission_preset,
                    work_dir, extra_dirs_json, private_mode, section_id,
                    pinned, pin_order, hidden, current_part_id, parts_json,
                    created_at, updated_at, presence_status, skill_ids_json
                 ) VALUES(
                    ?1, ?2, '个人全域助理', 'kitty', 'aurora', '', 1,
                    '', '', 'medium', ?3, 'full',
                    ?4, '[]', 0, '',
                    1, -10, 0, 'part_1', ?5,
                    ?6, ?6, 'online', '[]'
                 )",
                params![
                    PERSONAL_BOT_ID,
                    PERSONAL_BOT_NAME,
                    PERSONAL_BOT_INSTRUCTIONS,
                    work_dir.display().to_string(),
                    parts,
                    now
                ],
            );

            let welcome_id = format!("msg_butler_welcome_{}", &Uuid::new_v4().simple().to_string()[..8]);
            let welcome = "你好！我是你的 ReadX 个人全域助理 **灵枢**。\n\n我已与你的 **邮箱、研究工作台（待办 / 学业看板 / 截稿倒计时 / 灵感）、ReadX 文献库、LaTeX Studio 与各科研课题群** 全面打通，即使关闭主窗口也会在后台为你值守：\n- **邮箱代办分拣**：自动识别邮件里的 arXiv 每日推送、审稿/返修通知与 PDF 论文附件，一键转入工作台待办或导入文献库；\n- **全域跨模块调度**：随时让我查文献、记灵感、看课题群进度、查 LaTeX 编译状态或起草回复邮件；\n- **后台随时提醒**：直接告诉我「30 分钟后提醒我看返修稿」或「每天巡检未读邮件」，到点会弹出系统通知与灵动岛提醒。";
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(
                    id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
                    content, status, created_at
                 ) VALUES(?1, 1, 'bot', ?2, 'part_1', 'bot', ?2, ?3, ?4, 'done', ?5)",
                params![welcome_id, PERSONAL_BOT_ID, PERSONAL_BOT_NAME, welcome, now],
            );
        } else {
            // 确保置顶权重与最新全域指令生效（若用户未清空自定义指令则仅在默认空白或旧版时补齐）
            let cur_inst: String = conn
                .query_row(
                    "SELECT instructions FROM researchbot_bots WHERE id = ?1",
                    params![PERSONAL_BOT_ID],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            if cur_inst.trim().is_empty() || !cur_inst.contains("mail_manage") {
                let _ = conn.execute(
                    "UPDATE researchbot_bots SET instructions = ?1, pinned = 1, pin_order = -10, permission_preset = 'full', updated_at = ?2 WHERE id = ?3",
                    params![PERSONAL_BOT_INSTRUCTIONS, now, PERSONAL_BOT_ID],
                );
            }
        }
    }

    // 默认开启 butler 自动化开关（若用户尚未显式设置）
    let mut auto_prefs = state
        .load_app_state_value("automation_prefs")
        .ok()
        .flatten()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if !auto_prefs.contains_key(PERSONAL_BOT_ID) {
        auto_prefs.insert(PERSONAL_BOT_ID.to_string(), json!(true));
        let _ = state.save_app_state_value("automation_prefs", &Value::Object(auto_prefs));
    }
}

// ============================================================================
// 2. 研究工作台（Research Workbench）服务端持久化与合并引擎
// ============================================================================

pub fn default_workbench_value() -> Value {
    json!({
        "todos": [],
        "logs": [],
        "enrollment": "",
        "programYears": 4,
        "publicationTarget": 1,
        "publicationBaseline": 0,
        "papers": [],
        "requirementItems": [],
        "focusSession": null,
        "focusMode": "countdown",
        "savedArticles": [],
        "readArticleIds": [],
        "translations": {},
        "pinnedConferences": [],
        "customDeadlines": [],
        "activeTab": "daily",
        "updatedAt": now_iso(),
    })
}

pub fn normalize_workbench_value(raw: Value) -> Value {
    let mut base = default_workbench_value();
    let Some(dst) = base.as_object_mut() else {
        return raw;
    };
    if let Some(src) = raw.as_object() {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let valid_tab = match dst.get("activeTab").and_then(|v| v.as_str()) {
        Some("ideas") => "ideas",
        Some("deadlines") => "deadlines",
        Some("news") => "news",
        _ => "daily",
    };
    dst.insert("activeTab".into(), json!(valid_tab));
    for arr_key in [
        "todos",
        "logs",
        "papers",
        "requirementItems",
        "savedArticles",
        "readArticleIds",
        "pinnedConferences",
        "customDeadlines",
    ] {
        if !dst.get(arr_key).is_some_and(|v| v.is_array()) {
            dst.insert(arr_key.into(), json!([]));
        }
    }
    if !dst.get("translations").is_some_and(|v| v.is_object()) {
        dst.insert("translations".into(), json!({}));
    }
    base
}

pub fn load_workbench_state(state: &AppState) -> Value {
    match state.load_app_state_value(WORKBENCH_STATE_KEY) {
        Ok(Some(v)) if v.is_object() => normalize_workbench_value(v),
        _ => default_workbench_value(),
    }
}

pub fn has_saved_workbench_state(state: &AppState) -> bool {
    state
        .load_app_state_value(WORKBENCH_STATE_KEY)
        .ok()
        .flatten()
        .is_some_and(|v| v.is_object())
}

pub fn save_workbench_state(state: &AppState, next: Value, source: &str) -> Result<Value, String> {
    let mut normalized = normalize_workbench_value(next);
    let updated_at = now_iso();
    if let Some(obj) = normalized.as_object_mut() {
        obj.insert("updatedAt".into(), json!(updated_at));
    }
    state
        .save_app_state_value(WORKBENCH_STATE_KEY, &normalized)
        .map_err(|e| format!("保存研究工作台状态失败: {e}"))?;
    state.publish_sse(
        "workbench.updated",
        json!({
            "source": source,
            "updatedAt": updated_at,
            "state": normalized,
        }),
    );
    Ok(normalized)
}

fn merge_id_arrays(server_arr: &[Value], client_arr: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    // 以客户端最新编辑为主，同时补齐服务端后台新增而客户端尚未加载的条目
    for item in client_arr {
        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
            if !id.is_empty() {
                seen.insert(id.to_string());
            }
        }
        out.push(item.clone());
    }
    for item in server_arr {
        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
            if !id.is_empty() && !seen.contains(id) {
                seen.insert(id.to_string());
                out.push(item.clone());
            }
        }
    }
    out
}

/// GET /v1/workbench/state — 获取服务端持久化的研究工作台完整状态
pub async fn workbench_state_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let initialized = has_saved_workbench_state(&state);
    let data = load_workbench_state(&state);
    Json(json!({
        "ok": true,
        "initialized": initialized,
        "state": data,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchPutPayload {
    pub state: Value,
    #[serde(default)]
    pub merge: bool,
    #[serde(default)]
    pub source: String,
}

/// PUT /v1/workbench/state — 更新或合并研究工作台状态
pub async fn workbench_state_put(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<WorkbenchPutPayload>,
) -> impl IntoResponse {
    let incoming = normalize_workbench_value(payload.state);
    let final_state = if payload.merge && has_saved_workbench_state(&state) {
        let mut srv = load_workbench_state(&state);
        if let (Some(srv_obj), Some(inc_obj)) = (srv.as_object_mut(), incoming.as_object()) {
            for scalar_key in [
                "enrollment",
                "programYears",
                "publicationTarget",
                "publicationBaseline",
                "focusSession",
                "focusMode",
                "activeTab",
            ] {
                if let Some(v) = inc_obj.get(scalar_key) {
                    if !v.is_null() && v.as_str() != Some("") {
                        srv_obj.insert(scalar_key.into(), v.clone());
                    }
                }
            }
            for arr_key in ["todos", "logs", "papers", "requirementItems", "customDeadlines"] {
                let s_arr = srv_obj
                    .get(arr_key)
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let c_arr = inc_obj
                    .get(arr_key)
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                srv_obj.insert(arr_key.into(), Value::Array(merge_id_arrays(&s_arr, &c_arr)));
            }
        }
        srv
    } else {
        incoming
    };

    let src = if payload.source.trim().is_empty() {
        "web"
    } else {
        payload.source.trim()
    };
    match save_workbench_state(&state, final_state, src) {
        Ok(saved) => Json(json!({ "ok": true, "state": saved })).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchAddTodosPayload {
    pub todos: Vec<SuggestedMailTodo>,
    pub source: Option<String>,
}

/// POST /v1/workbench/todos — 向研究工作台追加待办（自动去重并广播 SSE）
pub async fn workbench_todos_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<WorkbenchAddTodosPayload>,
) -> impl IntoResponse {
    let src = payload.source.as_deref().unwrap_or("api");
    match append_workbench_items_from_mail(&state, &payload.todos, None, src) {
        Ok(res) => Json(res).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub(crate) fn append_workbench_items_from_mail(
    state: &AppState,
    todos: &[SuggestedMailTodo],
    deadline_opt: Option<(String, String, String, String)>,
    source_tag: &str,
) -> Result<Value, String> {
    let mut wb = load_workbench_state(state);
    let now = now_iso();
    let mut added_todos: Vec<Value> = Vec::new();
    let mut added_deadline: Option<Value> = None;

    if let Some(obj) = wb.as_object_mut() {
        let mut existing_todos = obj
            .get("todos")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut seen_ids: HashSet<String> = existing_todos
            .iter()
            .filter_map(|t| t.get("id").and_then(|v| v.as_str()).map(String::from))
            .collect();
        let mut seen_open_titles: HashSet<String> = existing_todos
            .iter()
            .filter(|t| !t.get("done").and_then(|v| v.as_bool()).unwrap_or(false))
            .filter_map(|t| {
                t.get("title")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_lowercase())
            })
            .collect();

        for item in todos {
            let title = item.title.trim();
            if title.is_empty() {
                continue;
            }
            let id = if item.id.trim().is_empty() {
                format!("todo-{}", Uuid::new_v4().simple())
            } else {
                item.id.trim().to_string()
            };
            if seen_ids.contains(&id) || seen_open_titles.contains(&title.to_lowercase()) {
                continue;
            }
            seen_ids.insert(id.clone());
            seen_open_titles.insert(title.to_lowercase());
            let prio = match item.priority.as_str() {
                "high" | "low" => item.priority.as_str(),
                _ => "medium",
            };
            let todo_val = json!({
                "id": id,
                "title": title,
                "priority": prio,
                "due": item.due.trim(),
                "done": false,
                "notes": item.notes.trim(),
                "createdAt": now,
            });
            existing_todos.insert(0, todo_val.clone());
            added_todos.push(todo_val);
        }
        obj.insert("todos".into(), Value::Array(existing_todos));

        if let Some((ddl_id, label, date_iso, primary_label)) = deadline_opt {
            if !date_iso.trim().is_empty() {
                let mut custom_ddls = obj
                    .get("customDeadlines")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let exists = custom_ddls
                    .iter()
                    .any(|d| d.get("id").and_then(|v| v.as_str()) == Some(ddl_id.as_str()));
                if !exists {
                    let short_name: String = label.chars().take(28).collect();
                    let ddl_val = json!({
                        "id": ddl_id,
                        "shortName": short_name,
                        "fullName": label,
                        "track": "ai",
                        "ccfRank": "A",
                        "primaryLabel": primary_label,
                        "deadlineDate": date_iso,
                        "timezone": "UTC+8",
                        "conferenceDates": "邮件关联节点",
                        "location": "线上 / 投稿系统",
                        "url": "",
                        "note": format!("由邮件自动同步 ({source_tag})"),
                    });
                    custom_ddls.insert(0, ddl_val.clone());
                    obj.insert("customDeadlines".into(), Value::Array(custom_ddls));
                    added_deadline = Some(ddl_val);
                }
            }
        }
    }

    let saved = save_workbench_state(state, wb, source_tag)?;
    Ok(json!({
        "ok": true,
        "addedTodoCount": added_todos.len(),
        "addedTodos": added_todos,
        "addedDeadline": added_deadline,
        "state": saved,
    }))
}

// ============================================================================
// 3. 个人助理配置、通知中心与桌面唤醒/退出端点
// ============================================================================

pub fn load_personal_config(state: &AppState) -> PersonalAgentConfig {
    state
        .load_app_state_value(PERSONAL_CONFIG_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

pub fn save_personal_config(state: &AppState, cfg: &PersonalAgentConfig) -> Result<(), String> {
    let val = serde_json::to_value(cfg).map_err(|e| e.to_string())?;
    state
        .save_app_state_value(PERSONAL_CONFIG_KEY, &val)
        .map_err(|e| e.to_string())
}

pub fn load_reminders(state: &AppState) -> Vec<ScheduledReminder> {
    state
        .load_app_state_value(PERSONAL_REMINDERS_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

pub fn save_reminders(state: &AppState, list: &[ScheduledReminder]) {
    if let Ok(val) = serde_json::to_value(list) {
        let _ = state.save_app_state_value(PERSONAL_REMINDERS_KEY, &val);
    }
}

pub fn load_notifications(state: &AppState) -> Vec<Value> {
    state
        .load_app_state_value(PERSONAL_NOTIFICATIONS_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

/// 推送一条个人助理提醒：写入通知中心、可选同步写入「灵枢」会话消息，并通过 SSE 触发桌面原生通知 + 灵动岛弹窗
pub fn push_personal_notification(
    state: &AppState,
    title: &str,
    body: &str,
    category: &str,
    target_screen: &str,
    post_to_butler_chat: bool,
) -> Value {
    let cfg = load_personal_config(state);
    let now = now_iso();
    let notif_id = format!("pnotif-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let mut chat_msg_id = String::new();

    if post_to_butler_chat {
        ensure_personal_agent_bot(state);
        if let Ok(conn) = state.db_lock() {
            let part_id: String = conn
                .query_row(
                    "SELECT current_part_id FROM researchbot_bots WHERE id = ?1",
                    params![PERSONAL_BOT_ID],
                    |r| r.get(0),
                )
                .unwrap_or_else(|_| "part_1".into());
            let next_seq: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind = 'bot' AND chat_id = ?1",
                    params![PERSONAL_BOT_ID],
                    |r| r.get(0),
                )
                .unwrap_or(1);
            chat_msg_id = format!("msg_butler_{}", &Uuid::new_v4().simple().to_string()[..12]);
            let md_content = format!("### {}\n\n{}", title.trim(), body.trim());
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(
                    id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
                    content, status, created_at
                 ) VALUES(?1, ?2, 'bot', ?3, ?4, 'bot', ?3, ?5, ?6, 'done', ?7)",
                params![
                    chat_msg_id,
                    next_seq,
                    PERSONAL_BOT_ID,
                    part_id,
                    PERSONAL_BOT_NAME,
                    md_content,
                    now
                ],
            );
            state.publish_sse(
                "message",
                json!({
                    "id": chat_msg_id,
                    "seq": next_seq,
                    "chatKind": "bot",
                    "chatId": PERSONAL_BOT_ID,
                    "partId": part_id,
                    "senderKind": "bot",
                    "senderId": PERSONAL_BOT_ID,
                    "senderName": PERSONAL_BOT_NAME,
                    "content": md_content,
                    "status": "done",
                    "createdAt": now,
                }),
            );
        }
    }

    let notif = json!({
        "id": notif_id,
        "title": title.trim(),
        "body": body.trim(),
        "category": category,
        "targetScreen": if target_screen.trim().is_empty() { "lab" } else { target_screen.trim() },
        "chatId": PERSONAL_BOT_ID,
        "messageId": chat_msg_id,
        "desktopNotifications": cfg.desktop_notifications,
        "read": false,
        "createdAt": now,
    });

    let mut list = load_notifications(state);
    list.insert(0, notif.clone());
    if list.len() > 80 {
        list.truncate(80);
    }
    let _ = state.save_app_state_value(PERSONAL_NOTIFICATIONS_KEY, &Value::Array(list));

    state.publish_sse("personal.notification", notif.clone());
    notif
}

pub async fn personal_agent_config_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = load_personal_config(&state);
    let reminders = load_reminders(&state);
    Json(json!({
        "ok": true,
        "botId": PERSONAL_BOT_ID,
        "botName": PERSONAL_BOT_NAME,
        "config": cfg,
        "pendingReminders": reminders.into_iter().filter(|r| !r.fired).collect::<Vec<_>>(),
    }))
}

pub async fn personal_agent_config_put(
    State(state): State<Arc<AppState>>,
    Json(cfg): Json<PersonalAgentConfig>,
) -> impl IntoResponse {
    let mut normalized = cfg;
    normalized.mail_sync_interval_sec = normalized.mail_sync_interval_sec.clamp(60, 86_400);
    match save_personal_config(&state, &normalized) {
        Ok(()) => Json(json!({ "ok": true, "config": normalized })).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn notifications_list_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let items = load_notifications(&state);
    let unread = items
        .iter()
        .filter(|n| !n.get("read").and_then(|v| v.as_bool()).unwrap_or(false))
        .count();
    Json(json!({
        "ok": true,
        "unreadCount": unread,
        "notifications": items,
    }))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckPayload {
    pub id: Option<String>,
    pub all: Option<bool>,
}

pub async fn notifications_ack_post(
    State(state): State<Arc<AppState>>,
    body: Option<Json<AckPayload>>,
) -> impl IntoResponse {
    let req = body.map(|b| b.0).unwrap_or_default();
    let mut items = load_notifications(&state);
    for item in &mut items {
        let should_mark = req.all == Some(true)
            || req
                .id
                .as_deref()
                .is_some_and(|target| item.get("id").and_then(|v| v.as_str()) == Some(target));
        if should_mark {
            if let Some(obj) = item.as_object_mut() {
                obj.insert("read".into(), json!(true));
            }
        }
    }
    let _ = state.save_app_state_value(PERSONAL_NOTIFICATIONS_KEY, &Value::Array(items));
    Json(json!({ "ok": true }))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakePayload {
    pub screen: Option<String>,
    pub chat_id: Option<String>,
}

/// POST /v1/desktop/wake — 唤醒隐藏在后台的 ReadX 主窗口（可选跳转指定模块）
pub async fn desktop_wake_post(
    State(state): State<Arc<AppState>>,
    body: Option<Json<WakePayload>>,
) -> impl IntoResponse {
    let req = body.map(|b| b.0).unwrap_or_default();
    state.publish_sse(
        "desktop.wake",
        json!({
            "screen": req.screen.unwrap_or_default(),
            "chatId": req.chat_id.unwrap_or_default(),
            "at": now_iso(),
        }),
    );
    Json(json!({ "ok": true }))
}

/// POST /v1/desktop/quit — 彻底退出 ReadX 后台常驻进程与桌面窗口
pub async fn desktop_quit_post(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.publish_sse("desktop.quit", json!({ "at": now_iso() }));
    Json(json!({ "ok": true }))
}

/// POST /v1/personal-agent/triage-now — 立即由「灵枢」同步所有邮箱、分拣未读学术邮件并汇报结果
pub async fn personal_agent_triage_now_post(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let summary = run_mail_sync_and_triage_cycle(&state, true).await;
    Json(summary)
}

// ============================================================================
// 4. 5 大跨模块工具执行器（供 `butler` 与 ReadX Lab 智能体通过 `tool_call` 调用）
// ============================================================================

pub fn is_personal_agent_tool(name: &str) -> bool {
    matches!(
        name,
        "mail_manage" | "workbench_manage" | "library_manage" | "readx_overview" | "notify_user"
    )
}

pub fn execute_personal_agent_tool(
    state: &AppState,
    _bot_id: &str,
    name: &str,
    args: &Value,
) -> (bool, String) {
    let result: Result<Value, String> = match name {
        "mail_manage" => exec_mail_manage(state, args),
        "workbench_manage" => exec_workbench_manage(state, args),
        "library_manage" => exec_library_manage(state, args),
        "readx_overview" => exec_readx_overview(state, args),
        "notify_user" => exec_notify_user(state, args),
        _ => Err(format!("未知的个人助理工具: {name}")),
    };

    match result {
        Ok(val) => (
            true,
            serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()),
        ),
        Err(err) => (false, err),
    }
}

fn block_on_async<F, T>(fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = T>,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        Ok(handle.block_on(fut))
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("创建临时异步运行时失败: {e}"))?;
        Ok(rt.block_on(fut))
    }
}

fn exec_mail_manage(state: &AppState, args: &Value) -> Result<Value, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("list_messages")
        .trim();

    match action {
        "list_accounts" => {
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT a.id, a.provider, a.display_name, a.email, a.last_synced_at, a.last_error,
                            (SELECT COUNT(*) FROM mail_messages m WHERE m.account_id = a.id AND m.folder_role = 'inbox' AND m.is_read = 0)
                     FROM mail_accounts a ORDER BY a.created_at ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "provider": r.get::<_, String>(1)?,
                        "displayName": r.get::<_, String>(2)?,
                        "email": r.get::<_, String>(3)?,
                        "lastSyncedAt": r.get::<_, String>(4)?,
                        "lastError": r.get::<_, String>(5)?,
                        "unreadCount": r.get::<_, i64>(6)?,
                    }))
                })
                .map_err(|e| e.to_string())?;
            let accounts: Vec<Value> = rows.flatten().collect();
            Ok(json!({ "accounts": accounts, "count": accounts.len() }))
        }
        "sync" => {
            let target_acc = args
                .get("accountId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(25) as usize;
            let acc_ids: Vec<String> = {
                let conn = state.db_lock().map_err(|e| e.to_string())?;
                if !target_acc.is_empty() && target_acc != "all" {
                    vec![target_acc]
                } else {
                    let mut stmt = conn
                        .prepare("SELECT id FROM mail_accounts ORDER BY created_at ASC")
                        .map_err(|e| e.to_string())?;
                    let v = stmt
                        .query_map([], |r| r.get::<_, String>(0))
                        .map_err(|e| e.to_string())?
                        .flatten()
                        .collect();
                    v
                }
            };
            if acc_ids.is_empty() {
                return Ok(json!({ "ok": true, "note": "当前尚未绑定任何邮箱账号，请引导用户在侧栏「邮箱」中添加账号。" }));
            }
            let mut reports = Vec::new();
            for aid in acc_ids {
                let res = block_on_async(sync_account_internal(state, &aid, None, limit))?;
                match res {
                    Ok(v) => reports.push(v),
                    Err((_, Json(err_v))) => reports.push(json!({ "accountId": aid, "error": err_v })),
                }
            }
            Ok(json!({ "ok": true, "syncedAccounts": reports }))
        }
        "list_messages" | "search" => {
            let unread_only = args
                .get("unreadOnly")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let q = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let limit = args
                .get("limit")
                .and_then(|v| v.as_i64())
                .unwrap_or(15)
                .clamp(1, 50);
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut sql = String::from(
                "SELECT m.id, m.account_id, m.subject, m.sender_name, m.sender_email, m.sent_at,
                        m.snippet, m.is_read, m.is_starred, m.has_attachments, m.attachments_json,
                        m.body_text, m.body_html
                 FROM mail_messages m WHERE m.folder_role = 'inbox'",
            );
            if unread_only {
                sql.push_str(" AND m.is_read = 0");
            }
            let pattern = format!("%{q}%");
            if !q.is_empty() {
                sql.push_str(" AND (m.subject LIKE ?1 OR m.sender_name LIKE ?1 OR m.sender_email LIKE ?1 OR m.body_text LIKE ?1)");
            }
            sql.push_str(&format!(" ORDER BY m.sent_at DESC LIMIT {limit}"));
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let mapper = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
                let id: String = r.get(0)?;
                let subject: String = r.get(2)?;
                let sender_name: String = r.get(3)?;
                let sender_email: String = r.get(4)?;
                let att_raw: String = r.get(10)?;
                let body_text: String = r.get(11)?;
                let body_html: String = r.get(12)?;
                let att_metas: Vec<MailAttachmentMeta> =
                    serde_json::from_str(&att_raw).unwrap_or_default();
                let insights = analyze_academic_mail(
                    &id,
                    &subject,
                    &sender_name,
                    &sender_email,
                    &body_text,
                    &body_html,
                    &att_metas,
                );
                Ok(json!({
                    "id": id,
                    "accountId": r.get::<_, String>(1)?,
                    "subject": subject,
                    "senderName": sender_name,
                    "senderEmail": sender_email,
                    "sentAt": r.get::<_, String>(5)?,
                    "snippet": r.get::<_, String>(6)?,
                    "isRead": r.get::<_, i64>(7)? != 0,
                    "isStarred": r.get::<_, i64>(8)? != 0,
                    "hasAttachments": r.get::<_, i64>(9)? != 0,
                    "category": insights.category,
                    "arxivPaperCount": insights.arxiv_papers.len(),
                    "pdfAttachmentCount": insights.pdf_attachments.len(),
                    "inferredDueDate": insights.inferred_due_date,
                }))
            };
            let list: Vec<Value> = if q.is_empty() {
                stmt.query_map([], mapper)
                    .map_err(|e| e.to_string())?
                    .flatten()
                    .collect()
            } else {
                stmt.query_map(params![pattern], mapper)
                    .map_err(|e| e.to_string())?
                    .flatten()
                    .collect()
            };
            Ok(json!({ "messages": list, "count": list.len() }))
        }
        "read_message" => {
            let msg_id = args
                .get("messageId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if msg_id.is_empty() {
                return Err("read_message 需要传入 messageId".into());
            }
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let row = conn
                .query_row(
                    "SELECT id, account_id, subject, sender_name, sender_email, to_addrs, cc_addrs,
                            sent_at, body_text, body_html, is_read, attachments_json, COALESCE(triage_state_json, '{}')
                     FROM mail_messages WHERE id = ?1",
                    params![msg_id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, String>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                            r.get::<_, String>(9)?,
                            r.get::<_, i64>(10)? != 0,
                            r.get::<_, String>(11)?,
                            r.get::<_, String>(12)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("未找到邮件 {msg_id}"))?;

            let att_metas: Vec<MailAttachmentMeta> =
                serde_json::from_str(&row.11).unwrap_or_default();
            let insights = analyze_academic_mail(
                &row.0, &row.2, &row.3, &row.4, &row.8, &row.9, &att_metas,
            );
            let body_preview: String = if !row.8.trim().is_empty() {
                row.8.chars().take(6000).collect()
            } else {
                row.9.chars().take(6000).collect()
            };
            Ok(json!({
                "id": row.0,
                "accountId": row.1,
                "subject": row.2,
                "senderName": row.3,
                "senderEmail": row.4,
                "to": row.5,
                "cc": row.6,
                "sentAt": row.7,
                "isRead": row.10,
                "body": body_preview,
                "attachments": att_metas,
                "insights": insights,
                "triageState": serde_json::from_str::<Value>(&row.12).unwrap_or_else(|_| json!({})),
            }))
        }
        "import_to_library" => {
            let msg_id = args
                .get("messageId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if msg_id.is_empty() {
                return Err("import_to_library 需要传入 messageId".into());
            }
            let payload = MailImportLibraryPayload {
                attachment_index: args
                    .get("attachmentIndex")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize),
                attachment_indices: None,
                all_pdf: args.get("allPdf").and_then(|v| v.as_bool()),
                arxiv_ids: args.get("arxivIds").and_then(|v| v.as_array()).map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                }),
                urls: args.get("urls").and_then(|v| v.as_array()).map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                }),
            };
            let res = block_on_async(import_mail_items_internal(state, msg_id, payload))?;
            res.map_err(|(_, Json(v))| {
                v.get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("导入文献库失败")
                    .to_string()
            })
        }
        "to_workbench" => {
            let msg_id = args
                .get("messageId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if msg_id.is_empty() {
                return Err("to_workbench 需要传入 messageId".into());
            }
            let payload = MailToWorkbenchPayload {
                todos: None,
                include_deadline: args.get("includeDeadline").and_then(|v| v.as_bool()),
                custom_title: args
                    .get("customTitle")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                priority: args
                    .get("priority")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                due: args.get("due").and_then(|v| v.as_str()).map(String::from),
            };
            convert_mail_to_workbench_internal(state, msg_id, payload).map_err(|(_, Json(v))| {
                v.get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("转入研究工作台失败")
                    .to_string()
            })
        }
        "mark_read" => {
            let msg_id = args
                .get("messageId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let is_read = args.get("isRead").and_then(|v| v.as_bool()).unwrap_or(true);
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE mail_messages SET is_read = ?1, updated_at = ?2 WHERE id = ?3",
                params![if is_read { 1 } else { 0 }, now_iso(), msg_id],
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "messageId": msg_id, "isRead": is_read }))
        }
        "send_mail" => {
            let confirm = args
                .get("confirmSend")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let account_id = args
                .get("accountId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let to_list: Vec<String> = args
                .get("to")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .or_else(|| {
                    args.get("to")
                        .and_then(|v| v.as_str())
                        .map(|s| vec![s.to_string()])
                })
                .unwrap_or_default();
            let subject = args
                .get("subject")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let body_text = args
                .get("bodyText")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            if !confirm {
                return Ok(json!({
                    "ok": true,
                    "status": "draft_preview_requires_user_confirmation",
                    "note": "外发邮件属于外部不可逆操作，请先在回复中向用户展示以下收件人、主题与正文草稿；待用户明确回复确认发送后，再传入 confirmSend: true 执行真正发送。",
                    "preview": {
                        "accountId": account_id,
                        "to": to_list,
                        "subject": subject,
                        "bodyText": body_text,
                    }
                }));
            }
            let payload = SendMailPayload {
                account_id,
                to: to_list,
                cc: Vec::new(),
                bcc: Vec::new(),
                subject,
                body_text,
                body_html: None,
                in_reply_to: None,
                references: None,
            };
            let res = block_on_async(send_mail_internal(state, payload))?;
            res.map_err(|(_, Json(v))| {
                v.get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("发送邮件失败")
                    .to_string()
            })
        }
        _ => Err(format!("未知的 mail_manage action: {action}")),
    }
}

fn exec_workbench_manage(state: &AppState, args: &Value) -> Result<Value, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("get_summary")
        .trim();
    let mut wb = load_workbench_state(state);

    match action {
        "get_summary" => {
            let todos = wb.get("todos").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let active_todos: Vec<Value> = todos
                .iter()
                .filter(|t| !t.get("done").and_then(|v| v.as_bool()).unwrap_or(false))
                .cloned()
                .collect();
            let done_count = todos.len().saturating_sub(active_todos.len());
            let papers = wb.get("papers").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let custom_ddls = wb
                .get("customDeadlines")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let pinned_confs = wb
                .get("pinnedConferences")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let upcoming_ddls = crate::conference_deadlines::merged_conference_deadlines(&wb, "", false, false);
            let ideas = state
                .load_app_state_value("ideas")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            Ok(json!({
                "activeTodoCount": active_todos.len(),
                "completedTodoCount": done_count,
                "activeTodos": active_todos.into_iter().take(20).collect::<Vec<_>>(),
                "papers": papers,
                "pinnedConferences": pinned_confs,
                "customDeadlines": custom_ddls,
                "builtinDeadlinesCount": crate::conference_deadlines::BUILTIN_CONFERENCE_DEADLINES.len(),
                "conferenceDeadlines": upcoming_ddls,
                "ideaCount": ideas.len(),
                "recentIdeas": ideas.into_iter().take(8).collect::<Vec<_>>(),
                "enrollment": wb.get("enrollment").cloned().unwrap_or(json!("")),
                "programYears": wb.get("programYears").cloned().unwrap_or(json!(4)),
                "publicationTarget": wb.get("publicationTarget").cloned().unwrap_or(json!(1)),
            }))
        }
        "list_deadlines" => {
            let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let pinned_only = args.get("pinnedOnly").and_then(|v| v.as_bool()).unwrap_or(false);
            let include_passed = args.get("includePassed").and_then(|v| v.as_bool()).unwrap_or(true);
            let list = crate::conference_deadlines::merged_conference_deadlines(
                &wb,
                query,
                pinned_only,
                include_passed,
            );
            Ok(json!({
                "deadlines": list,
                "count": list.len(),
                "builtinDeadlinesCount": crate::conference_deadlines::BUILTIN_CONFERENCE_DEADLINES.len(),
            }))
        }
        "list_todos" => {
            let include_done = args
                .get("includeDone")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let todos = wb
                .get("todos")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|t| include_done || !t.get("done").and_then(|v| v.as_bool()).unwrap_or(false))
                .collect::<Vec<_>>();
            Ok(json!({ "todos": todos, "count": todos.len() }))
        }
        "add_todo" => {
            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if title.is_empty() {
                return Err("add_todo 需要非空 title".into());
            }
            let item = SuggestedMailTodo {
                id: format!("todo-{}", Uuid::new_v4().simple()),
                title: title.to_string(),
                priority: args
                    .get("priority")
                    .and_then(|v| v.as_str())
                    .unwrap_or("medium")
                    .to_string(),
                due: args
                    .get("due")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                notes: args
                    .get("notes")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                kind: "agent".into(),
            };
            append_workbench_items_from_mail(state, &[item], None, "butler")
        }
        "complete_todo" | "update_todo" => {
            let target_id = args
                .get("todoId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let title_match = args
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let mut updated_item = Value::Null;
            if let Some(obj) = wb.as_object_mut() {
                let mut todos = obj
                    .get("todos")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                for t in &mut todos {
                    let id_ok = !target_id.is_empty()
                        && t.get("id").and_then(|v| v.as_str()) == Some(target_id);
                    let title_ok = target_id.is_empty()
                        && !title_match.is_empty()
                        && t.get("title")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| s.contains(title_match));
                    if id_ok || title_ok {
                        if let Some(tobj) = t.as_object_mut() {
                            if action == "complete_todo" {
                                let done = args.get("done").and_then(|v| v.as_bool()).unwrap_or(true);
                                tobj.insert("done".into(), json!(done));
                                if done {
                                    tobj.insert("completedAt".into(), json!(now_iso()));
                                }
                            } else {
                                if let Some(nt) = args.get("newTitle").and_then(|v| v.as_str()) {
                                    tobj.insert("title".into(), json!(nt.trim()));
                                }
                                if let Some(p) = args.get("priority").and_then(|v| v.as_str()) {
                                    tobj.insert("priority".into(), json!(p));
                                }
                                if let Some(d) = args.get("due").and_then(|v| v.as_str()) {
                                    tobj.insert("due".into(), json!(d));
                                }
                                if let Some(n) = args.get("notes").and_then(|v| v.as_str()) {
                                    tobj.insert("notes".into(), json!(n));
                                }
                                if let Some(done) = args.get("done").and_then(|v| v.as_bool()) {
                                    tobj.insert("done".into(), json!(done));
                                }
                            }
                        }
                        updated_item = t.clone();
                        break;
                    }
                }
                obj.insert("todos".into(), Value::Array(todos));
            }
            if updated_item.is_null() {
                return Err("未找到匹配的待办事项".into());
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "todo": updated_item }))
        }
        "delete_todo" => {
            let target_id = args
                .get("todoId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if target_id.is_empty() {
                return Err("delete_todo 需要传入 todoId".into());
            }
            let mut removed = 0usize;
            if let Some(obj) = wb.as_object_mut() {
                let todos = obj
                    .get("todos")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let before = todos.len();
                let kept: Vec<Value> = todos
                    .into_iter()
                    .filter(|t| t.get("id").and_then(|v| v.as_str()) != Some(target_id))
                    .collect();
                removed = before.saturating_sub(kept.len());
                obj.insert("todos".into(), Value::Array(kept));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "removed": removed }))
        }
        "add_log" => {
            let text = args
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let minutes = args.get("minutes").and_then(|v| v.as_i64()).unwrap_or(25).max(1);
            let day = Local::now().format("%Y-%m-%d").to_string();
            let entry = json!({
                "id": format!("log-{}", Uuid::new_v4().simple()),
                "day": day,
                "text": if text.is_empty() { "研究专注记录" } else { text },
                "minutes": minutes,
                "seconds": minutes * 60,
            });
            if let Some(obj) = wb.as_object_mut() {
                let mut logs = obj
                    .get("logs")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                logs.insert(0, entry.clone());
                obj.insert("logs".into(), Value::Array(logs));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "log": entry }))
        }
        "list_papers" => {
            let papers = wb
                .get("papers")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            Ok(json!({ "papers": papers, "count": papers.len() }))
        }
        "upsert_paper" => {
            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if title.is_empty() {
                return Err("upsert_paper 需要论文 title".into());
            }
            let status = match args.get("status").and_then(|v| v.as_str()).unwrap_or("draft") {
                "submitted" | "revision" | "accepted" | "published" => {
                    args.get("status").and_then(|v| v.as_str()).unwrap_or("draft")
                }
                _ => "draft",
            };
            let paper = json!({
                "id": args.get("paperId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| format!("paper-{}", &Uuid::new_v4().simple().to_string()[..10])),
                "title": title,
                "venue": args.get("venue").and_then(|v| v.as_str()).unwrap_or(""),
                "year": args.get("year").and_then(|v| v.as_str()).unwrap_or("2026"),
                "role": args.get("role").and_then(|v| v.as_str()).unwrap_or("一作"),
                "status": status,
            });
            if let Some(obj) = wb.as_object_mut() {
                let mut papers = obj
                    .get("papers")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let pid = paper.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(existing) = papers
                    .iter_mut()
                    .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(pid) || p.get("title").and_then(|v| v.as_str()) == Some(title))
                {
                    *existing = paper.clone();
                } else {
                    papers.insert(0, paper.clone());
                }
                obj.insert("papers".into(), Value::Array(papers));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "paper": paper }))
        }
        "add_deadline" => {
            let short_name = args
                .get("shortName")
                .or_else(|| args.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let date = args
                .get("deadlineDate")
                .or_else(|| args.get("due"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if short_name.is_empty() || date.is_empty() {
                return Err("add_deadline 需要 shortName 與 deadlineDate (YYYY-MM-DD)".into());
            }
            let ddl = (
                format!("ddl-{}", &Uuid::new_v4().simple().to_string()[..10]),
                short_name.to_string(),
                date.to_string(),
                args.get("primaryLabel")
                    .and_then(|v| v.as_str())
                    .unwrap_or("截稿/截止")
                    .to_string(),
            );
            append_workbench_items_from_mail(state, &[], Some(ddl), "butler")
        }
        "list_ideas" => {
            let ideas = state
                .load_app_state_value("ideas")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            Ok(json!({ "ideas": ideas, "count": ideas.len() }))
        }
        "add_idea" => {
            let question = args
                .get("question")
                .or_else(|| args.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if question.is_empty() {
                return Err("add_idea 需要传入 question".into());
            }
            let now = now_iso();
            let idea = json!({
                "id": format!("idea-{}", &Uuid::new_v4().simple().to_string()[..12]),
                "question": question,
                "observation": args.get("observation").and_then(|v| v.as_str()).unwrap_or(""),
                "hypothesis": args.get("hypothesis").and_then(|v| v.as_str()).unwrap_or(""),
                "method": args.get("method").and_then(|v| v.as_str()).unwrap_or(""),
                "experiment": args.get("experiment").and_then(|v| v.as_str()).unwrap_or(""),
                "status": args.get("status").and_then(|v| v.as_str()).unwrap_or("Idea"),
                "evidence": [],
                "createdAt": now,
                "updatedAt": now,
            });
            let mut items = state
                .load_app_state_value("ideas")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            items.insert(0, idea.clone());
            state
                .save_app_state_value("ideas", &Value::Array(items))
                .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "idea": idea }))
        }
        _ => Err(format!("未知的 workbench_manage action: {action}")),
    }
}

fn exec_library_manage(state: &AppState, args: &Value) -> Result<Value, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("list_documents")
        .trim();

    match action {
        "list_documents" => {
            let status_filter = args
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let limit = args
                .get("limit")
                .and_then(|v| v.as_i64())
                .unwrap_or(20)
                .clamp(1, 80);
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut sql = String::from(
                "SELECT id, key, title, authors, COALESCE(year, 0), venue, doi, status, added_at
                 FROM documents WHERE status <> 'trash'",
            );
            if !status_filter.is_empty() {
                sql.push_str(" AND status = ?1");
            }
            sql.push_str(&format!(" ORDER BY added_at DESC LIMIT {limit}"));
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let mapper = |r: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
                let authors_raw: String = r.get(3)?;
                let authors: Value = serde_json::from_str(&authors_raw).unwrap_or_else(|_| json!([]));
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "key": r.get::<_, String>(1)?,
                    "title": r.get::<_, String>(2)?,
                    "authors": authors,
                    "year": r.get::<_, i64>(4)?,
                    "venue": r.get::<_, String>(5)?,
                    "doi": r.get::<_, String>(6)?,
                    "status": r.get::<_, String>(7)?,
                    "addedAt": r.get::<_, String>(8)?,
                }))
            };
            let docs: Vec<Value> = if status_filter.is_empty() {
                stmt.query_map([], mapper)
                    .map_err(|e| e.to_string())?
                    .flatten()
                    .collect()
            } else {
                stmt.query_map(params![status_filter], mapper)
                    .map_err(|e| e.to_string())?
                    .flatten()
                    .collect()
            };
            Ok(json!({ "documents": docs, "count": docs.len() }))
        }
        "search" => {
            let q = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if q.is_empty() {
                return Err("search 需要传入 query".into());
            }
            let pat = format!("%{q}%");
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT d.id, d.title, COALESCE(d.year, 0), d.venue, p.page, substr(p.text, 1, 320)
                     FROM document_pages p
                     JOIN documents d ON d.id = p.document_id
                     WHERE d.status <> 'trash' AND (d.title LIKE ?1 OR p.text LIKE ?1)
                     LIMIT 15",
                )
                .map_err(|e| e.to_string())?;
            let hits: Vec<Value> = stmt
                .query_map(params![pat], |r| {
                    Ok(json!({
                        "key": r.get::<_, String>(0)?,
                        "title": r.get::<_, String>(1)?,
                        "year": r.get::<_, i64>(2)?,
                        "venue": r.get::<_, String>(3)?,
                        "page": r.get::<_, i64>(4)?,
                        "excerpt": r.get::<_, String>(5)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .flatten()
                .collect();
            Ok(json!({ "query": q, "hits": hits, "count": hits.len() }))
        }
        "get_document" => {
            let key = args
                .get("documentKey")
                .or_else(|| args.get("key"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if key.is_empty() {
                return Err("get_document 需要传入 documentKey".into());
            }
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let doc = conn
                .query_row(
                    "SELECT id, title, authors, COALESCE(year, 0), venue, doi, status, added_at
                     FROM documents WHERE id = ?1 OR key = ?1",
                    params![key],
                    |r| {
                        let id: String = r.get(0)?;
                        let authors_raw: String = r.get(2)?;
                        Ok((
                            id.clone(),
                            json!({
                                "id": id,
                                "title": r.get::<_, String>(1)?,
                                "authors": serde_json::from_str::<Value>(&authors_raw).unwrap_or_else(|_| json!([])),
                                "year": r.get::<_, i64>(3)?,
                                "venue": r.get::<_, String>(4)?,
                                "doi": r.get::<_, String>(5)?,
                                "status": r.get::<_, String>(6)?,
                                "addedAt": r.get::<_, String>(7)?,
                            }),
                        ))
                    },
                )
                .optional()
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("未找到文献 {key}"))?;

            let reading_val: Value = conn
                .query_row(
                    "SELECT value_json FROM readings WHERE document_id = ?1",
                    params![doc.0],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}));

            let first_page: String = conn
                .query_row(
                    "SELECT substr(text, 1, 1500) FROM document_pages WHERE document_id = ?1 ORDER BY page ASC LIMIT 1",
                    params![doc.0],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten()
                .unwrap_or_default();

            Ok(json!({
                "document": doc.1,
                "readingNotes": reading_val,
                "openingExcerpt": first_page,
            }))
        }
        "update_status" => {
            let key = args
                .get("documentKey")
                .or_else(|| args.get("key"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let status = args
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("reading")
                .trim();
            if key.is_empty() {
                return Err("update_status 需要传入 documentKey".into());
            }
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let changed = conn
                .execute(
                    "UPDATE documents SET status = ?1, updated_at = ?2 WHERE id = ?3 OR key = ?3",
                    params![status, now_iso(), key],
                )
                .map_err(|e| e.to_string())?;
            state.publish_sse("library.updated", json!({ "key": key, "status": status }));
            Ok(json!({ "ok": changed > 0, "documentKey": key, "status": status }))
        }
        "list_annotations" => {
            let key = args
                .get("documentKey")
                .or_else(|| args.get("key"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT id, document_id, COALESCE(page, 1), quote, note, color, created_at
                     FROM annotations
                     WHERE (?1 = '' OR document_id = ?1)
                     ORDER BY created_at DESC LIMIT 30",
                )
                .map_err(|e| e.to_string())?;
            let anns: Vec<Value> = stmt
                .query_map(params![key], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "documentKey": r.get::<_, String>(1)?,
                        "page": r.get::<_, i64>(2)?,
                        "quote": r.get::<_, String>(3)?,
                        "note": r.get::<_, String>(4)?,
                        "color": r.get::<_, String>(5)?,
                        "createdAt": r.get::<_, String>(6)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .flatten()
                .collect();
            Ok(json!({ "annotations": anns, "count": anns.len() }))
        }
        "add_annotation" => {
            let key = args
                .get("documentKey")
                .or_else(|| args.get("key"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let note = args.get("note").and_then(|v| v.as_str()).unwrap_or("").trim();
            let quote = args.get("quote").and_then(|v| v.as_str()).unwrap_or("").trim();
            let page = args.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
            if key.is_empty() || (note.is_empty() && quote.is_empty()) {
                return Err("add_annotation 需要 documentKey 以及 note 或 quote".into());
            }
            let id = format!("ann-{}", &Uuid::new_v4().simple().to_string()[..12]);
            let now = now_iso();
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO annotations(id, document_id, page, quote, note, color, tags, created_at, updated_at, kind)
                 VALUES(?1, ?2, ?3, ?4, ?5, 'amber', '[]', ?6, ?6, 'note')",
                params![id, key, page, quote, note, now],
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true, "id": id, "documentKey": key, "page": page }))
        }
        "import_url_or_arxiv" => {
            let input = args
                .get("input")
                .or_else(|| args.get("arxivId"))
                .or_else(|| args.get("url"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("");
            if input.is_empty() {
                return Err("import_url_or_arxiv 需要传入 input (arXiv ID 或 PDF URL)".into());
            }
            block_on_async(crate::routes::external::import_url_into_library(
                state,
                input,
                title,
                &[],
            ))?
        }
        _ => Err(format!("未知的 library_manage action: {action}")),
    }
}

fn exec_readx_overview(state: &AppState, args: &Value) -> Result<Value, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("dashboard")
        .trim();

    match action {
        "dashboard" => {
            let (doc_count, unread_mail, latex_count, group_count) = {
                let conn = state.db_lock().map_err(|e| e.to_string())?;
                let doc_count: i64 = conn
                    .query_row("SELECT COUNT(*) FROM documents WHERE status <> 'trash'", [], |r| r.get(0))
                    .unwrap_or(0);
                let unread_mail: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM mail_messages WHERE folder_role = 'inbox' AND is_read = 0",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                let latex_count: i64 = conn
                    .query_row("SELECT COUNT(*) FROM latex_projects", [], |r| r.get(0))
                    .unwrap_or(0);
                let group_count: i64 = conn
                    .query_row("SELECT COUNT(*) FROM researchbot_groups WHERE hidden = 0", [], |r| r.get(0))
                    .unwrap_or(0);
                (doc_count, unread_mail, latex_count, group_count)
            };
            let wb = load_workbench_state(state);
            let active_todos = wb
                .get("todos")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|t| !t.get("done").and_then(|v| v.as_bool()).unwrap_or(false))
                        .count()
                })
                .unwrap_or(0);
            let reminders = load_reminders(state)
                .into_iter()
                .filter(|r| !r.fired)
                .collect::<Vec<_>>();
            Ok(json!({
                "libraryDocuments": doc_count,
                "unreadInboxMails": unread_mail,
                "activeWorkbenchTodos": active_todos,
                "latexProjects": latex_count,
                "researchGroups": group_count,
                "pendingReminders": reminders,
            }))
        }
        "latex_projects" => {
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, p.title, p.main_file, p.engine, p.updated_at,
                            COALESCE(b.status, ''), COALESCE(b.error_count, 0), COALESCE(b.warning_count, 0)
                     FROM latex_projects p
                     LEFT JOIN latex_builds b ON b.id = p.last_build_id
                     ORDER BY p.updated_at DESC LIMIT 20",
                )
                .map_err(|e| e.to_string())?;
            let projects: Vec<Value> = stmt
                .query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "title": r.get::<_, String>(1)?,
                        "mainFile": r.get::<_, String>(2)?,
                        "engine": r.get::<_, String>(3)?,
                        "updatedAt": r.get::<_, String>(4)?,
                        "lastBuildStatus": r.get::<_, String>(5)?,
                        "errorCount": r.get::<_, i64>(6)?,
                        "warningCount": r.get::<_, i64>(7)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .flatten()
                .collect();
            Ok(json!({ "latexProjects": projects, "count": projects.len() }))
        }
        "lab_groups" => {
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, pipeline_stage, goal_stage, auto_pilot, topic_goal, members_json, updated_at
                     FROM researchbot_groups WHERE hidden = 0 ORDER BY updated_at DESC LIMIT 20",
                )
                .map_err(|e| e.to_string())?;
            let groups: Vec<Value> = stmt
                .query_map([], |r| {
                    let mem_raw: String = r.get(6)?;
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "pipelineStage": r.get::<_, String>(2)?,
                        "goalStage": r.get::<_, String>(3)?,
                        "autoPilot": r.get::<_, String>(4)?,
                        "topicGoal": r.get::<_, String>(5)?,
                        "members": serde_json::from_str::<Value>(&mem_raw).unwrap_or_else(|_| json!([])),
                        "updatedAt": r.get::<_, String>(7)?,
                    }))
                })
                .map_err(|e| e.to_string())?
                .flatten()
                .collect();
            Ok(json!({ "groups": groups, "count": groups.len() }))
        }
        "list_schedules" => {
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT id, target_kind, target_id, title, prompt, interval_sec, next_run_at, last_run_at, active
                     FROM researchbot_schedules ORDER BY created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let schedules: Vec<Value> = stmt
                .query_map([], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "targetKind": r.get::<_, String>(1)?,
                        "targetId": r.get::<_, String>(2)?,
                        "title": r.get::<_, String>(3)?,
                        "prompt": r.get::<_, String>(4)?,
                        "intervalSec": r.get::<_, i64>(5)?,
                        "nextRunAt": r.get::<_, String>(6)?,
                        "lastRunAt": r.get::<_, String>(7)?,
                        "active": r.get::<_, i64>(8)? != 0,
                    }))
                })
                .map_err(|e| e.to_string())?
                .flatten()
                .collect();
            Ok(json!({ "schedules": schedules, "count": schedules.len() }))
        }
        "create_schedule" => {
            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("灵枢定时巡检")
                .trim();
            let prompt = args
                .get("prompt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if prompt.is_empty() {
                return Err("create_schedule 需要传入定时执行的指令 prompt".into());
            }
            let interval_sec = args
                .get("intervalSec")
                .and_then(|v| v.as_i64())
                .unwrap_or(3600)
                .clamp(60, 86_400 * 7);
            let target_kind = args
                .get("targetKind")
                .and_then(|v| v.as_str())
                .unwrap_or("bot");
            let target_id = args
                .get("targetId")
                .and_then(|v| v.as_str())
                .unwrap_or(PERSONAL_BOT_ID);
            let id = format!("sched_{}", &Uuid::new_v4().simple().to_string()[..12]);
            let now = now_iso();
            let next_run = (Utc::now() + ChronoDuration::seconds(interval_sec)).to_rfc3339();
            {
                let conn = state.db_lock().map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO researchbot_schedules(
                        id, target_kind, target_id, title, prompt, rrule, interval_sec,
                        next_run_at, last_run_at, last_status, active, created_at, updated_at
                     ) VALUES(?1, ?2, ?3, ?4, ?5, '', ?6, ?7, '', '', 1, ?8, ?8)",
                    params![id, target_kind, target_id, title, prompt, interval_sec, next_run, now],
                )
                .map_err(|e| e.to_string())?;
            }
            state.publish_sse("roster", build_roster_snapshot(state));
            Ok(json!({
                "ok": true,
                "scheduleId": id,
                "title": title,
                "intervalSec": interval_sec,
                "nextRunAt": next_run,
            }))
        }
        "delete_schedule" => {
            let sid = args
                .get("scheduleId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if sid.is_empty() {
                return Err("delete_schedule 需要传入 scheduleId".into());
            }
            {
                let conn = state.db_lock().map_err(|e| e.to_string())?;
                conn.execute("DELETE FROM researchbot_schedules WHERE id = ?1", params![sid])
                    .map_err(|e| e.to_string())?;
            }
            state.publish_sse("roster", build_roster_snapshot(state));
            Ok(json!({ "ok": true, "deletedScheduleId": sid }))
        }
        _ => Err(format!("未知的 readx_overview action: {action}")),
    }
}

fn exec_notify_user(state: &AppState, args: &Value) -> Result<Value, String> {
    let title = args
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("灵枢提醒")
        .trim();
    let message = args
        .get("message")
        .or_else(|| args.get("body"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if message.is_empty() {
        return Err("notify_user 需要传入非空 message".into());
    }
    let target_screen = args
        .get("targetScreen")
        .and_then(|v| v.as_str())
        .unwrap_or("lab");
    let delay_minutes = args.get("delayMinutes").and_then(|v| v.as_i64()).unwrap_or(0);
    let remind_at_raw = args
        .get("remindAt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    if delay_minutes > 0 || !remind_at_raw.is_empty() {
        let fire_dt = if delay_minutes > 0 {
            Utc::now() + ChronoDuration::minutes(delay_minutes.clamp(1, 60 * 24 * 365))
        } else if let Ok(parsed) = DateTime::parse_from_rfc3339(remind_at_raw) {
            parsed.with_timezone(&Utc)
        } else {
            return Err("remindAt 需为合法 ISO8601/RFC3339 时间戳（例如 2026-12-21T16:00:00+08:00），或改用 delayMinutes".into());
        };

        let rem = ScheduledReminder {
            id: format!("rem-{}", &Uuid::new_v4().simple().to_string()[..10]),
            title: title.to_string(),
            message: message.to_string(),
            fire_at: fire_dt.to_rfc3339(),
            target_screen: target_screen.to_string(),
            fired: false,
            created_at: now_iso(),
        };
        let mut list = load_reminders(state);
        list.push(rem.clone());
        save_reminders(state, &list);
        return Ok(json!({
            "ok": true,
            "mode": "scheduled",
            "reminder": rem,
        }));
    }

    // 已经在 butler 对话中由模型直接调用时，不重复向 butler 会话插消息，只触发桌面原生通知 + 灵动岛提醒
    let notif = push_personal_notification(state, title, message, "reminder", target_screen, false);
    Ok(json!({
        "ok": true,
        "mode": "immediate",
        "notification": notif,
    }))
}

// ============================================================================
// 5. 后台常驻巡检与提醒守护协程（即使关闭主窗口也在后台运行）
// ============================================================================

async fn run_mail_sync_and_triage_cycle(state: &Arc<AppState>, force_sync: bool) -> Value {
    let cfg = load_personal_config(state);
    if !cfg.enabled && !force_sync {
        return json!({ "ok": true, "skipped": "disabled" });
    }

    let account_ids: Vec<(String, String)> = {
        let Ok(conn) = state.db_lock() else {
            return json!({ "ok": false, "error": "db_lock failed" });
        };
        let Ok(mut stmt) = conn.prepare("SELECT id, email FROM mail_accounts ORDER BY created_at ASC") else {
            return json!({ "ok": false, "error": "prepare failed" });
        };
        stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map(|it| it.flatten().collect())
            .unwrap_or_default()
    };

    let mut synced_accounts = 0usize;
    let mut newly_inserted = 0usize;
    if cfg.auto_sync_mail || force_sync {
        for (acc_id, _) in &account_ids {
            if let Ok(val) = sync_account_internal(state, acc_id, Some("INBOX"), 20).await {
                synced_accounts += 1;
                newly_inserted += val
                    .get("inserted")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
            }
        }
    }

    if !cfg.auto_triage_mail && !force_sync {
        return json!({
            "ok": true,
            "syncedAccounts": synced_accounts,
            "newlyInserted": newly_inserted,
            "triaged": 0,
        });
    }

    // 扫描收件箱中未读且尚未被自动分拣的邮件
    let candidates: Vec<(String, String, String, String, String, String, String, String)> = {
        let Ok(conn) = state.db_lock() else {
            return json!({ "ok": false });
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, subject, sender_name, sender_email, body_text, body_html, attachments_json, COALESCE(triage_state_json, '{}')
             FROM mail_messages
             WHERE folder_role = 'inbox' AND is_read = 0
             ORDER BY sent_at DESC LIMIT 25",
        ) else {
            return json!({ "ok": false });
        };
        stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
            ))
        })
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
    };

    let mut triaged_academic: Vec<String> = Vec::new();
    let mut auto_todo_total = 0usize;
    let mut auto_imported_total = 0usize;

    for (msg_id, subject, sender_name, sender_email, body_text, body_html, att_raw, triage_raw) in candidates {
        let triage_val: Value = serde_json::from_str(&triage_raw).unwrap_or_else(|_| json!({}));
        if triage_val
            .get("autoTriaged")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            continue;
        }

        let att_metas: Vec<MailAttachmentMeta> =
            serde_json::from_str(&att_raw).unwrap_or_default();
        let insights = analyze_academic_mail(
            &msg_id,
            &subject,
            &sender_name,
            &sender_email,
            &body_text,
            &body_html,
            &att_metas,
        );

        let mut next_triage = triage_val.as_object().cloned().unwrap_or_default();
        next_triage.insert("autoTriaged".into(), json!(true));
        next_triage.insert("triagedAt".into(), json!(now_iso()));
        next_triage.insert("category".into(), json!(insights.category));

        let is_important = matches!(
            insights.category.as_str(),
            "peer_review" | "arxiv_digest" | "academic_pdf" | "deadline_notice"
        );

        if is_important {
            if cfg.auto_create_workbench_todos {
                if let Ok(wb_res) = convert_mail_to_workbench_internal(
                    state,
                    &msg_id,
                    MailToWorkbenchPayload::default(),
                ) {
                    let added = wb_res
                        .get("addedTodoCount")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as usize;
                    auto_todo_total += added;
                    next_triage.insert("convertedToWorkbench".into(), json!(true));
                }
            }
            if cfg.auto_import_arxiv_pdf && !insights.pdf_attachments.is_empty() {
                if let Ok(imp_res) = import_mail_items_internal(
                    state,
                    &msg_id,
                    MailImportLibraryPayload {
                        all_pdf: Some(true),
                        ..Default::default()
                    },
                )
                .await
                {
                    auto_imported_total += imp_res
                        .get("importedCount")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as usize;
                }
            }

            let tag = match insights.category.as_str() {
                "peer_review" => "审稿/返修通知",
                "arxiv_digest" => "arXiv 论文推送",
                "academic_pdf" => "PDF 文献邮件",
                _ => "重要截止邮件",
            };
            triaged_academic.push(format!("• [{tag}] {subject}（来自 {sender_name}）"));
        }

        if let Ok(conn) = state.db_lock() {
            if let Ok(s) = serde_json::to_string(&Value::Object(next_triage)) {
                let _ = conn.execute(
                    "UPDATE mail_messages SET triage_state_json = ?1 WHERE id = ?2",
                    params![s, msg_id],
                );
            }
        }
    }

    if !triaged_academic.is_empty() {
        let mut lines = triaged_academic.clone();
        if auto_todo_total > 0 {
            lines.push(format!("\n已自动为你拆解并转入研究工作台 **{auto_todo_total}** 项待办。"));
        }
        if auto_imported_total > 0 {
            lines.push(format!("已自动将 **{auto_imported_total}** 份邮件 PDF 附件导入 ReadX 文献库。"));
        }
        push_personal_notification(
            state,
            &format!("灵枢发现 {} 封新学术邮件", triaged_academic.len()),
            &lines.join("\n"),
            "mail_triage",
            "mail",
            true,
        );
    }

    json!({
        "ok": true,
        "syncedAccounts": synced_accounts,
        "newlyInserted": newly_inserted,
        "triagedAcademicCount": triaged_academic.len(),
        "triagedAcademic": triaged_academic,
        "autoCreatedTodos": auto_todo_total,
        "autoImportedDocs": auto_imported_total,
    })
}

fn check_and_fire_due_reminders(state: &AppState) {
    let now = Utc::now();
    let mut reminders = load_reminders(state);
    let mut changed = false;

    for rem in &mut reminders {
        if rem.fired {
            continue;
        }
        if let Ok(dt) = DateTime::parse_from_rfc3339(&rem.fire_at) {
            if dt.with_timezone(&Utc) <= now {
                rem.fired = true;
                changed = true;
                push_personal_notification(
                    state,
                    &rem.title,
                    &rem.message,
                    "scheduled_reminder",
                    &rem.target_screen,
                    true,
                );
            }
        }
    }
    if changed {
        // 清理已触发超过 7 天的旧提醒，保持轻量
        if reminders.len() > 50 {
            reminders.retain(|r| !r.fired);
        }
        save_reminders(state, &reminders);
    }

    // 每日一次检查研究工作台今日到期或逾期未完成待办
    let cfg = load_personal_config(state);
    if !cfg.enabled || !cfg.due_todo_reminder {
        return;
    }
    let today = Local::now().format("%Y-%m-%d").to_string();
    let mut daemon_state = state
        .load_app_state_value(PERSONAL_DAEMON_STATE_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if daemon_state.get("lastDueDigestDay").and_then(|v| v.as_str()) == Some(today.as_str()) {
        return;
    }

    let wb = load_workbench_state(state);
    let due_titles: Vec<String> = wb
        .get("todos")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|t| !t.get("done").and_then(|v| v.as_bool()).unwrap_or(false))
                .filter_map(|t| {
                    let due = t.get("due").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let title = t.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !due.is_empty() && due <= today.as_str() && !title.is_empty() {
                        Some(format!("• {}（截止 {}）", title, due))
                    } else {
                        None
                    }
                })
                .take(5)
                .collect()
        })
        .unwrap_or_default();

    daemon_state.insert("lastDueDigestDay".into(), json!(today));
    let _ = state.save_app_state_value(PERSONAL_DAEMON_STATE_KEY, &Value::Object(daemon_state));

    if !due_titles.is_empty() {
        push_personal_notification(
            state,
            &format!("今日有 {} 项研究待办到期", due_titles.len()),
            &due_titles.join("\n"),
            "due_todo",
            "research",
            true,
        );
    }
}

pub fn spawn_personal_agent_daemon(state: Arc<AppState>) {
    tokio::spawn(async move {
        // 启动后稍等 12 秒再开始首轮后台检查，避免阻塞冷启动首屏加载
        tokio::time::sleep(Duration::from_secs(12)).await;
        let mut last_mail_sync = std::time::Instant::now()
            .checked_sub(Duration::from_secs(3600))
            .unwrap_or_else(std::time::Instant::now);

        loop {
            check_and_fire_due_reminders(&state);

            let cfg = load_personal_config(&state);
            let interval = Duration::from_secs(cfg.mail_sync_interval_sec.clamp(60, 86_400));
            if cfg.enabled && cfg.auto_sync_mail && last_mail_sync.elapsed() >= interval {
                let _ = run_mail_sync_and_triage_cycle(&state, false).await;
                last_mail_sync = std::time::Instant::now();
            }

            tokio::time::sleep(Duration::from_secs(20)).await;
        }
    });
}
