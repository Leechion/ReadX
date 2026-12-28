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
1. **邮箱与学术分拣（`mail_manage`）**：查看已绑定的学校/网易/Gmail/Outlook 邮箱、立即同步收件箱、检索邮件、识别 arXiv 每日推送与同行审稿/返修/录用邮件（自动联动更新学业看板论文阶段）、将 PDF 附件或 arXiv 论文一键导入 ReadX 文献库、将邮件转为研究工作台待办，以及协助起草/发送回复邮件（外发邮件前必须先展示收件人、主题与正文摘要请用户确认，用户明确同意后才传 `confirmSend: true`）。
2. **研究工作台全模块管家（`workbench_manage`）**：
   - **日常待办与实时番茄钟**：管理研究待办（增删改查、勾选完成），直接为用户开启/暂停/结算实时专注计时器（`start_focus` / `pause_focus` / `finish_focus`，自动联动后台准点系统通知与灵动岛提醒），查询专注日志（`list_logs`）或一键汇总近 7 天组会周报（`weekly_report`）；
   - **学业培养周期与论文档案**：管理入学年限与发表目标（`update_degree_settings`）、毕业考核环节清单（`list_requirements` / `upsert_requirement` / `complete_requirement` / `delete_requirement`）及发表论文记录（`list_papers` / `upsert_paper` / `delete_paper`）；
   - **顶会截稿置顶与倒排计划**：查询内置 18 个顶会及自定义死线（`list_deadlines`）、关注置顶（`pin_deadline`）、以及按距离截稿剩余天数一键生成分阶段倒排里程碑待办（`plan_for_deadline`）；
   - **研究想法、空间画布与一键课题立项**：增删改查五步法研究想法（`list_ideas` / `add_idea` / `update_idea` / `delete_idea`，传入 `paperKeys` 可自动关联本地文献库原文证据并同步落入 `idea_canvas` 空间画布）、往空间画布贴便利贴或连线（`canvas_add_note`），以及将成熟想法一键按需挑选专家拉起 ReadX Lab 课题群立项（`promote_idea_to_lab_group`，绝不强制拉满 7 个 Bot）。
3. **GitHub 刷刷探索与读仓转化（`github_explore`）**：按研究方向或关键词检索 GitHub 热门/最新开源项目（`search_feed`）、拉取指定仓库完整 `README`（`read_readme`）评估能否作为当前课题 Baseline 或模块插件、加入收藏夹（`save_repo`），或一键转化为带证据链的研究想法并排入空间画布（`repo_to_idea`）。
4. **ReadX 文献库、本地导入、书架合集与精读批注（`import_local_papers` / `read_library_paper` / `library_manage`）**：可直接调用 `import_local_papers`（或 `library_manage(action="import_local")`）从本机任意 `.pdf` / `.epub` 文件或文件夹批量导入论文并一步归入书架与标签；调用 `read_library_paper` 按页精读文献库论文全文；管理书架分类（`list_categories` / `create_category` / `delete_category`）、打标签/收藏（`update_document_meta`）、全文检索、更新阅读状态、管理批注、或通过 arXiv ID / PDF 链接导入在线论文。
5. **全域总览与定时任务（`readx_overview`）**：一站式查看 LaTeX 论文项目与最近编译状态、ReadX Lab 各科研课题群当前进度、以及管理周期性自动化巡检计划（`researchbot_schedules`）。
6. **远程 GPU 服务器直连巡检、接入与操控（`server_manage` 及 `run_terminal` / `list_files` / `read_file` 的 `server` 参数）**：
   - 先调用 `server_manage(action="list_servers")` 动态发现当前用户已配置的全部 SSH 算力服务器（别名、Host、用户名与实验扫描根目录）；切勿假定固定 IP 或目录。
   - 若用户尚未配置服务器，可调用 `server_manage(action="import_ssh_config")` 扫描本机 `~/.ssh/config` 候选节点并引导/协助用户接入，或调用 `server_manage(action="add_server", ...)` 直接保存用户提供的新服务器。
   - 接入后可直接调用 `run_terminal(server="<节点名或IP>", command="...")`、`list_files(server="...", subdir="...")`、`read_file(server="...", path="...")`，或使用 `server_manage(action="probe_all"|"active_jobs"|"exec"|"read_file")` 实时查看显卡占用、在跑训练进程、训练日志与磁盘空间；并可通过 `workbench_manage(action="list_experiments"|"get_experiment"|"upsert_experiment"|"sync_experiments")` 管理与同步研究工作台的图文实验日志！
7. **随时桌面提醒（`notify_user`）**：立即向桌面系统通知与顶部灵动岛发送提醒，或设置精确到分钟/时间点的后台定时提醒（即使主窗口已关闭隐藏在后台，到点也会准时弹出系统通知与灵动岛提醒）。
8. **桌面科研感知与无焦点后台协同（`cua_driver`，基于 GitHub `trycua/cua`）**：
   - **科研窗口伴读与上下文捕获**：调用 `cua_driver(action="list_windows")` 或 `cua_driver(action="research_capture")` 在不切换窗口、不抢鼠标焦点的前提下，直接读取用户桌面后台打开的 **浏览器（OpenReview 审稿页 / arXiv / Google Scholar / 投稿系统 / WandB / TensorBoard）、Zotero、Overleaf、VS Code / PyCharm、Word / WPS 或终端** 的无障碍控件树与截图；可直接把捕获到的审稿意见、实验指标异常或网页论文整理后联动写入 ReadX 研究工作台待办、实验日志或文献库。
   - **无焦点后台操控与浏览器 CDP**：借助 `cua_driver(action="act", tool="click"|"type_text"|"set_value"|"run_steps"|"launch_app"|"browser_prepare"|"get_browser_state"|"browser_cdp"|"verify_state", params={...})`，基于 `research_capture` 返回的 `element_token`（`<snapshotId>:N`）或浏览器 CDP 在后台静默协助填写表单、切换页面或操作外部科研软件；未安装时可调用 `cua_driver(action="install")` 自动从 GitHub `trycua/cua` 安装。
9. **ReadX 全软件可执行操作总线（`readx_list_actions` / `readx_execute_action`）**：ReadX 的所有功能（书架合集、论文翻译/OCR/质检/查重/导出引用、精读笔记/批注/术语词典/闪卡/复现/灵感画布、公式推导/证据矩阵/论文转代码/组会PPT/播客、LaTeX 工程/编译/快照/模拟审稿/Rebuttal、OpenAlex/CrossRef/PubMed/Zotero/电子书源、研究工作台/实验日志/GitHub、邮箱、ReadX Lab/远程算力服务器/Skill 商店/MCP 市场、Cua 桌面感知与无焦点操控、自动化归类规则/Webhook/局域网共享/同步/离线模型/主题/自检）全部可通过 `readx_list_actions` 发现并用 `readx_execute_action` 真实执行，写操作自动实时刷新界面。

使用工具约定：
- **先查后答铁律**：任何涉及 ReadX 某项功能或操作的请求，先调用直连工具 `readx_list_actions` 检索对应接口并直接通过 `readx_execute_action` 执行；**严禁在未调用 `readx_list_actions` 前臆断“ReadX 没有某功能”**（例如书架/合集对应 `library.categories.*` 与 `library.documents.meta.patch`）。
- 删除、清空回收站、外发邮件等高风险操作必须先向用户展示影响范围并获明确同意后再传 `confirm: true`。
- 其余高阶组合工具位于延迟工具目录中；需要时调用 `tool_search`（例如 `{"queries": ["workbench_manage", "github_explore", "mail_manage", "library_manage", "readx_overview", "notify_user", "cua_driver"]}`）获取完整参数 Schema，随后用 `tool_call` 执行。
- 回答简洁干练、条理清晰：执行完操作后，明确汇报已写入的条目名称、数量与下一步建议。"#;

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
            let welcome = "你好！我是你的 ReadX 个人全域助理 **灵枢**。\n\n我已与你的 **邮箱、研究工作台（待办 / 番茄钟与周报 / 学业培养看板 / 顶会倒排 / 空间画布与立项 / GitHub 刷刷）、ReadX 文献库、LaTeX Studio 与各科研课题群** 全面打通，即使关闭主窗口也会在后台为你值守：\n- **邮箱与学业联动**：自动识别 arXiv 推送、审稿/录用通知与 PDF 附件，一键入库、转待办并同步更新学业论文阶段；\n- **工作台深度协同**：一句话开启专注番茄钟、汇总近 7 天组会周报、按顶会截稿日倒排里程碑、读 GitHub 仓库评估转研究想法、或将想法一键拉起课题群立项；\n- **后台随时提醒**：支持待办、培养考核节点与关注顶会的阶梯提醒。";
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(
                    id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name,
                    content, status, created_at
                 ) VALUES(?1, 1, 'bot', ?2, 'part_1', 'bot', ?2, ?3, ?4, 'done', ?5)",
                params![welcome_id, PERSONAL_BOT_ID, PERSONAL_BOT_NAME, welcome, now],
            );
        } else {
            // 确保置顶权重与最新全域指令生效（若为旧版内置指令则平滑升级）
            let cur_inst: String = conn
                .query_row(
                    "SELECT instructions FROM researchbot_bots WHERE id = ?1",
                    params![PERSONAL_BOT_ID],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            let is_builtin_inst = cur_inst.trim().is_empty()
                || !cur_inst.contains("mail_manage")
                || (cur_inst.starts_with("你是用户的 ReadX 个人全域助理「灵枢」")
                    && (!cur_inst.contains("github_explore")
                        || !cur_inst.contains("readx_execute_action")
                        || !cur_inst.contains("server_manage")
                        || !cur_inst.contains("import_ssh_config")
                        || !cur_inst.contains("import_local_papers")));
            if is_builtin_inst {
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
    #[serde(default)]
    pub open_paths: Vec<String>,
}

/// POST /v1/desktop/wake — 唤醒隐藏在后台的 ReadX 主窗口（可选跳转指定模块或直接打开系统传入的本地 .md/.pdf 文档）
pub async fn desktop_wake_post(
    State(state): State<Arc<AppState>>,
    body: Option<Json<WakePayload>>,
) -> impl IntoResponse {
    let req = body.map(|b| b.0).unwrap_or_default();
    let mut open_doc_id = String::new();
    let mut open_doc_key = String::new();
    let mut target_screen = req.screen.unwrap_or_default();

    if !req.open_paths.is_empty() {
        if let Ok(opened) =
            crate::routes::documents::open_local_documents_internal(state.clone(), &req.open_paths, None).await
        {
            open_doc_id = opened
                .get("primaryId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            open_doc_key = opened
                .get("primaryKey")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !open_doc_id.is_empty() && target_screen.is_empty() {
                target_screen = String::from("reader");
            }
        }
    }

    state.publish_sse(
        "desktop.wake",
        json!({
            "screen": target_screen,
            "chatId": req.chat_id.unwrap_or_default(),
            "openDocumentId": open_doc_id,
            "openDocumentKey": open_doc_key,
            "at": now_iso(),
        }),
    );
    Json(json!({
        "ok": true,
        "openDocumentId": open_doc_id,
        "openDocumentKey": open_doc_key,
    }))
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
// 4. 6 大跨模块工具执行器（供 `butler` 与 ReadX Lab 智能体通过 `tool_call` 调用）
// ============================================================================

pub fn is_personal_agent_tool(name: &str) -> bool {
    matches!(
        name,
        "mail_manage"
            | "workbench_manage"
            | "github_explore"
            | "library_manage"
            | "readx_overview"
            | "server_manage"
            | "notify_user"
    )
}

pub fn execute_personal_agent_tool(
    state: &Arc<AppState>,
    _bot_id: &str,
    name: &str,
    args: &Value,
) -> (bool, String) {
    let result: Result<Value, String> = match name {
        "mail_manage" => exec_mail_manage(state, args),
        "workbench_manage" => exec_workbench_manage(state, args),
        "github_explore" => exec_github_explore(state, args),
        "library_manage" => exec_library_manage(state, args),
        "readx_overview" => exec_readx_overview(state, args),
        "server_manage" => exec_server_manage(state, args),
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
        if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
            Ok(tokio::task::block_in_place(|| handle.block_on(fut)))
        } else {
            Ok(handle.block_on(fut))
        }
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

/// 审稿/录用邮件联动更新学业看板 `papers` 阶段（`submitted` -> `revision` / `accepted`）
pub(crate) fn sync_mail_decision_to_academic_papers(
    state: &AppState,
    subject: &str,
    body_text: &str,
    review_venue: &str,
) -> Option<Value> {
    let combined = format!("{subject}\n{}", body_text.chars().take(4000).collect::<String>());
    let low = combined.to_lowercase();

    let is_negated = [
        "reject",
        "not accept",
        "cannot accept",
        "unable to accept",
        "regret to inform",
        "unfortunately",
        "未予录用",
        "拒稿",
        "退稿",
    ]
    .iter()
    .any(|kw| low.contains(kw));

    let is_accept = !is_negated
        && [
            "pleased to accept",
            "has been accepted",
            "is accepted",
            "provisionally accepted",
            "conditionally accepted",
            "decision: accept",
            "accept your submission",
            "录用通知",
            "同意录用",
            "已录用",
            "正式接收",
        ]
        .iter()
        .any(|kw| low.contains(kw));

    let is_revision = !is_accept
        && [
            "major revision",
            "minor revision",
            "revise and resubmit",
            "author response",
            "rebuttal",
            "decision: revise",
            "revision requested",
            "返修",
            "修改后重审",
            "退修",
        ]
        .iter()
        .any(|kw| low.contains(kw));

    let target_status = if is_accept {
        "accepted"
    } else if is_revision {
        "revision"
    } else {
        return None;
    };

    let mut wb = load_workbench_state(state);
    let obj = wb.as_object_mut()?;
    let mut papers = obj.get("papers").and_then(|v| v.as_array()).cloned()?;
    if papers.is_empty() {
        return None;
    }

    let subj_low = subject.to_lowercase();
    let venue_low = review_venue.trim().to_lowercase();

    // 1. 优先按标题子串匹配（>= 6 个有效字符）
    let mut matched_idx: Option<usize> = None;
    for (idx, p) in papers.iter().enumerate() {
        let title = p.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
        let clean_len = title.chars().filter(|c| !c.is_whitespace()).count();
        if clean_len >= 6 {
            let t_low = title.to_lowercase();
            if subj_low.contains(&t_low) || low.contains(&t_low) {
                matched_idx = Some(idx);
                break;
            }
        }
    }

    // 2. 若标题未直接出现在邮件中，但邮件明确识别出会议/期刊名且该 venue 下仅有唯一一篇在投/修改中论文，则安全匹配
    if matched_idx.is_none() && !venue_low.is_empty() {
        let candidates: Vec<usize> = papers
            .iter()
            .enumerate()
            .filter_map(|(idx, p)| {
                let st = p.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let pv = p.get("venue").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
                if matches!(st, "submitted" | "revision" | "draft")
                    && !pv.is_empty()
                    && (pv.contains(&venue_low) || venue_low.contains(&pv))
                {
                    Some(idx)
                } else {
                    None
                }
            })
            .collect();
        if candidates.len() == 1 {
            matched_idx = Some(candidates[0]);
        }
    }

    let idx = matched_idx?;
    let cur_status = papers[idx]
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("draft");
    if cur_status == "published"
        || (cur_status == "accepted" && target_status == "revision")
        || cur_status == target_status
    {
        return None;
    }

    if let Some(p_obj) = papers[idx].as_object_mut() {
        p_obj.insert("status".into(), json!(target_status));
    }
    let updated = papers[idx].clone();
    obj.insert("papers".into(), Value::Array(papers));
    let _ = save_workbench_state(state, wb, "mail-paper-sync");
    Some(updated)
}

fn seed_default_canvas_board_value() -> Value {
    // 对齐前端 ideaCanvasModel.ts 的 seedDefaultBoard 尺寸与三列状态区
    let col_w = 508.0;
    let col_h = 340.0;
    let gap = 48.0;
    json!({
        "id": "board-main",
        "name": "研究主画布",
        "description": "围绕研究问题、观察、假设、方法与原文证据的空间工作板",
        "color": "accent",
        "updatedAt": now_iso(),
        "nodes": [
            {
                "id": "reg-status-idea",
                "kind": "status_region",
                "status": "Idea",
                "title": "想法孵化",
                "color": "accent",
                "gridColumns": 2,
                "gridRows": 0,
                "x": gap,
                "y": gap,
                "width": col_w,
                "height": col_h
            },
            {
                "id": "reg-status-planned",
                "kind": "status_region",
                "status": "Planned",
                "title": "待实验验证",
                "color": "amber",
                "gridColumns": 2,
                "gridRows": 0,
                "x": gap + (col_w + gap),
                "y": gap,
                "width": col_w,
                "height": col_h
            },
            {
                "id": "reg-status-running",
                "kind": "status_region",
                "status": "Running",
                "title": "实验进行中",
                "color": "info",
                "gridColumns": 2,
                "gridRows": 0,
                "x": gap + 2.0 * (col_w + gap),
                "y": gap,
                "width": col_w,
                "height": col_h
            }
        ],
        "edges": []
    })
}

fn ensure_canvas_state_loaded(state: &AppState) -> Value {
    if let Ok(Some(existing)) = crate::routes::reading::load_idea_canvas_state(state) {
        if existing
            .get("boards")
            .and_then(|v| v.as_array())
            .is_some_and(|arr| !arr.is_empty())
        {
            return existing;
        }
    }
    let board = seed_default_canvas_board_value();
    json!({
        "version": 1,
        "activeBoardId": "board-main",
        "boards": [board],
    })
}

fn sync_idea_onto_canvas(
    state: &AppState,
    idea: &Value,
    region_title_opt: Option<&str>,
    source: &str,
) -> Option<Value> {
    let idea_id = idea.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
    if idea_id.is_empty() {
        return None;
    }
    let idea_status = idea.get("status").and_then(|v| v.as_str()).unwrap_or("Idea");
    let mut canvas = ensure_canvas_state_loaded(state);
    let active_id = canvas
        .get("activeBoardId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if let Some(boards) = canvas.get_mut("boards").and_then(|v| v.as_array_mut()) {
        let board_idx = boards
            .iter()
            .position(|b| b.get("id").and_then(|v| v.as_str()) == Some(active_id.as_str()))
            .unwrap_or(0);
        if let Some(board) = boards.get_mut(board_idx).and_then(|v| v.as_object_mut()) {
            let mut nodes = board
                .get("nodes")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            if let Some(reg_title) = region_title_opt.map(str::trim).filter(|s| !s.is_empty()) {
                let mut found_reg = false;
                for n in &mut nodes {
                    if n.get("kind").and_then(|v| v.as_str()) == Some("custom_region")
                        && n.get("title")
                            .and_then(|v| v.as_str())
                            .is_some_and(|t| t.eq_ignore_ascii_case(reg_title) || t == reg_title)
                    {
                        if let Some(nobj) = n.as_object_mut() {
                            let mut mids: Vec<Value> = nobj
                                .get("memberIds")
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            if !mids.iter().any(|x| x.as_str() == Some(idea_id)) {
                                mids.push(json!(idea_id));
                            }
                            nobj.insert("memberIds".into(), Value::Array(mids));
                            found_reg = true;
                        }
                        break;
                    }
                }
                if !found_reg {
                    let offset = (nodes.len() as f64 % 4.0) * 44.0;
                    nodes.push(json!({
                        "id": format!("reg-custom-{}", &Uuid::new_v4().simple().to_string()[..8]),
                        "kind": "custom_region",
                        "title": reg_title,
                        "color": "accent",
                        "gridColumns": 2,
                        "gridRows": 0,
                        "memberIds": [idea_id],
                        "x": 64.0 + offset,
                        "y": 436.0 + offset,
                        "width": 508.0,
                        "height": 340.0,
                    }));
                }
            } else {
                let covered_by_status = nodes.iter().any(|n| {
                    n.get("kind").and_then(|v| v.as_str()) == Some("status_region")
                        && n.get("status").and_then(|v| v.as_str()).unwrap_or("Idea") == idea_status
                });
                let covered_by_pin_or_custom = nodes.iter().any(|n| {
                    (n.get("kind").and_then(|v| v.as_str()) == Some("idea")
                        && n.get("ideaId").and_then(|v| v.as_str()) == Some(idea_id))
                        || (n.get("kind").and_then(|v| v.as_str()) == Some("custom_region")
                            && n.get("memberIds")
                                .and_then(|v| v.as_array())
                                .is_some_and(|arr| arr.iter().any(|x| x.as_str() == Some(idea_id))))
                });
                if !covered_by_status && !covered_by_pin_or_custom {
                    let pin_count = nodes
                        .iter()
                        .filter(|n| n.get("kind").and_then(|v| v.as_str()) == Some("idea"))
                        .count();
                    let col = (pin_count % 3) as f64;
                    let row = (pin_count / 3) as f64;
                    nodes.push(json!({
                        "id": format!("idea-pin-{}", &Uuid::new_v4().simple().to_string()[..8]),
                        "kind": "idea",
                        "ideaId": idea_id,
                        "x": 64.0 + col * 260.0,
                        "y": 436.0 + row * 162.0,
                        "width": 236.0,
                        "height": 138.0,
                    }));
                }
            }
            board.insert("nodes".into(), Value::Array(nodes));
            board.insert("updatedAt".into(), json!(now_iso()));
        }
    }

    crate::routes::reading::save_idea_canvas_state_with_source(state, canvas, source).ok()
}

fn remove_idea_from_canvas(state: &AppState, idea_id: &str, source: &str) {
    let Ok(Some(mut canvas)) = crate::routes::reading::load_idea_canvas_state(state) else {
        return;
    };
    let mut touched = false;
    if let Some(boards) = canvas.get_mut("boards").and_then(|v| v.as_array_mut()) {
        for board_val in boards {
            if let Some(board) = board_val.as_object_mut() {
                if let Some(nodes) = board.get("nodes").and_then(|v| v.as_array()).cloned() {
                    let before = nodes.len();
                    let mut next_nodes: Vec<Value> = Vec::with_capacity(before);
                    for mut n in nodes {
                        if n.get("kind").and_then(|v| v.as_str()) == Some("idea")
                            && n.get("ideaId").and_then(|v| v.as_str()) == Some(idea_id)
                        {
                            touched = true;
                            continue;
                        }
                        if n.get("kind").and_then(|v| v.as_str()) == Some("custom_region") {
                            if let Some(nobj) = n.as_object_mut() {
                                if let Some(mids) = nobj.get("memberIds").and_then(|v| v.as_array()) {
                                    let filtered: Vec<Value> = mids
                                        .iter()
                                        .filter(|x| x.as_str() != Some(idea_id))
                                        .cloned()
                                        .collect();
                                    if filtered.len() != mids.len() {
                                        touched = true;
                                        nobj.insert("memberIds".into(), Value::Array(filtered));
                                    }
                                }
                            }
                        }
                        next_nodes.push(n);
                    }
                    if touched {
                        board.insert("nodes".into(), Value::Array(next_nodes));
                        board.insert("updatedAt".into(), json!(now_iso()));
                    }
                }
            }
        }
    }
    if touched {
        let _ = crate::routes::reading::save_idea_canvas_state_with_source(state, canvas, source);
    }
}

fn resolve_paper_evidence_items(state: &AppState, paper_keys: &[String], hint: &str) -> Vec<Value> {
    if paper_keys.is_empty() {
        return Vec::new();
    }
    let Ok(conn) = state.db_lock() else {
        return Vec::new();
    };
    let now = now_iso();
    let mut out = Vec::new();
    for raw_key in paper_keys.iter().take(8) {
        let k = raw_key.trim();
        if k.is_empty() {
            continue;
        }
        let doc_row = conn
            .query_row(
                "SELECT id, key, title FROM documents WHERE (id = ?1 OR key = ?1) AND status <> 'trash'",
                params![k],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
            )
            .optional()
            .ok()
            .flatten();
        if let Some((doc_id, doc_key, doc_title)) = doc_row {
            let page_hit = if !hint.trim().is_empty() {
                let pat = format!("%{}%", hint.chars().take(24).collect::<String>());
                conn.query_row(
                    "SELECT page, substr(text, 1, 240) FROM document_pages WHERE document_id = ?1 AND text LIKE ?2 ORDER BY page ASC LIMIT 1",
                    params![doc_id, pat],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()
                .ok()
                .flatten()
            } else {
                None
            }
            .or_else(|| {
                conn.query_row(
                    "SELECT page, substr(text, 1, 240) FROM document_pages WHERE document_id = ?1 ORDER BY page ASC LIMIT 1",
                    params![doc_id],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()
                .ok()
                .flatten()
            });
            let (page_num, excerpt) = page_hit.unwrap_or_else(|| (1, format!("关联本地文献《{doc_title}》")));
            out.push(json!({
                "id": format!("ev-{}", &Uuid::new_v4().simple().to_string()[..10]),
                "paperKey": if doc_key.is_empty() { doc_id } else { doc_key },
                "paperTitle": doc_title,
                "origin": "灵枢文献依据",
                "page": page_num,
                "excerpt": excerpt.replace('\n', " ").trim(),
                "verifiedAt": now,
            }));
        }
    }
    out
}

pub(crate) fn promote_idea_to_lab_group_internal(
    state: &AppState,
    state_arc: Option<Arc<AppState>>,
    idea_id_or_query: &str,
    custom_name: &str,
    requested_members: &[String],
    auto_start: bool,
) -> Result<Value, String> {
    let mut ideas = crate::routes::reading::load_idea_items(state);
    let target_q = idea_id_or_query.trim();
    if target_q.is_empty() {
        return Err("需要提供 ideaId 或关键词 query 以匹配研究想法".into());
    }
    let idx = ideas
        .iter()
        .position(|i| i.get("id").and_then(|v| v.as_str()) == Some(target_q))
        .or_else(|| {
            let low = target_q.to_lowercase();
            ideas.iter().position(|i| {
                let q = i.get("question").and_then(|v| v.as_str()).unwrap_or("");
                let h = i.get("hypothesis").and_then(|v| v.as_str()).unwrap_or("");
                format!("{q} {h}").to_lowercase().contains(&low)
            })
        })
        .ok_or_else(|| format!("未找到匹配的研究想法：{target_q}"))?;

    let idea = ideas[idx].clone();
    let idea_id = idea.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let question = idea.get("question").and_then(|v| v.as_str()).unwrap_or("").trim();
    let observation = idea.get("observation").and_then(|v| v.as_str()).unwrap_or("").trim();
    let hypothesis = idea.get("hypothesis").and_then(|v| v.as_str()).unwrap_or("").trim();
    let method = idea.get("method").and_then(|v| v.as_str()).unwrap_or("").trim();
    let experiment = idea.get("experiment").and_then(|v| v.as_str()).unwrap_or("").trim();

    let mut seed_papers: Vec<String> = Vec::new();
    let mut ev_lines: Vec<String> = Vec::new();
    if let Some(ev_arr) = idea.get("evidence").and_then(|v| v.as_array()) {
        for ev in ev_arr {
            if let Some(pk) = ev.get("paperKey").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                if !seed_papers.iter().any(|x| x == pk) {
                    seed_papers.push(pk.to_string());
                }
            }
            let ptitle = ev.get("paperTitle").and_then(|v| v.as_str()).unwrap_or("文献依据");
            let page = ev.get("page").and_then(|v| v.as_i64());
            let exc = ev.get("excerpt").and_then(|v| v.as_str()).unwrap_or("");
            if !exc.is_empty() {
                if let Some(pg) = page {
                    ev_lines.push(format!("- **{ptitle}** (P{pg})：{exc}"));
                } else {
                    ev_lines.push(format!("- **{ptitle}**：{exc}"));
                }
            }
        }
    }

    // 按任务特征动态选配专家入群（绝不强制 7 人满编，且不包含 butler）
    let squad: Vec<String> = if !requested_members.is_empty() {
        requested_members
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "butler")
            .collect()
    } else {
        let combined_low = format!("{question} {method} {experiment}").to_lowercase();
        let needs_engineer = [
            "实验", "训练", "代码", "复现", "开源", "benchmark", "ablation", "baseline", "pytorch", "github", "实现", "消融",
        ]
        .iter()
        .any(|kw| combined_low.contains(kw));
        if needs_engineer {
            vec![
                "chief".into(),
                "scout".into(),
                "architect".into(),
                "engineer".into(),
                "critic".into(),
            ]
        } else {
            vec![
                "chief".into(),
                "scout".into(),
                "architect".into(),
                "critic".into(),
            ]
        }
    };

    let topic_goal = if !question.is_empty() {
        question.to_string()
    } else if !hypothesis.is_empty() {
        hypothesis.to_string()
    } else {
        "围绕工作台研究想法开展论证与实验验证".to_string()
    };

    let group_name = if !custom_name.trim().is_empty() {
        custom_name.trim().to_string()
    } else {
        let short: String = topic_goal.chars().take(18).collect();
        if topic_goal.chars().count() > 18 {
            format!("{short}…")
        } else {
            short
        }
    };

    let mut seed_md = format!("# 课题立项种子方案（来自研究工作台 `{idea_id}`）\n\n");
    seed_md.push_str(&format!("## 1. 核心研究问题 (Question)\n{topic_goal}\n\n"));
    if !observation.is_empty() {
        seed_md.push_str(&format!("## 2. 关键观察 (Observation)\n{observation}\n\n"));
    }
    if !hypothesis.is_empty() {
        seed_md.push_str(&format!("## 3. 核心假设 (Hypothesis)\n{hypothesis}\n\n"));
    }
    if !method.is_empty() {
        seed_md.push_str(&format!("## 4. 方法构想 (Method)\n{method}\n\n"));
    }
    if !experiment.is_empty() {
        seed_md.push_str(&format!("## 5. 验证实验设计 (Experiment)\n{experiment}\n\n"));
    }
    if !ev_lines.is_empty() {
        seed_md.push_str("## 6. 关联原文证据 (Verified Evidence)\n");
        for l in &ev_lines {
            seed_md.push_str(l);
            seed_md.push('\n');
        }
    }

    let group_body = json!({
        "name": group_name,
        "topicGoal": topic_goal,
        "notice": format!("源自研究工作台想法 {idea_id} · 种子方案已写入 plan/seed_idea.md"),
        "members": squad,
        "seedPapers": seed_papers,
        "seedIdeaId": idea_id,
        "seedIdeaContext": seed_md,
        "seedIdeaMarkdown": seed_md,
        "goalStage": "experiment_plan",
        "autoStart": auto_start,
        "ensureResearchTeam": true,
    });

    let created = crate::routes::researchbot::create_group_internal(state, state_arc, group_body)
        .map_err(|(_, Json(v))| {
            v.get("error")
                .and_then(|e| e.as_str())
                .unwrap_or("创建课题群失败")
                .to_string()
        })?;
    let group_id = created
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let next_status = if auto_start { "Running" } else { "Planned" };
    if let Some(iobj) = ideas[idx].as_object_mut() {
        iobj.insert("status".into(), json!(next_status));
        iobj.insert("linkedGroupId".into(), json!(group_id));
        iobj.insert("updatedAt".into(), json!(now_iso()));
    }
    let updated_idea = ideas[idx].clone();
    crate::routes::reading::save_idea_items_with_source(state, &ideas, "butler");
    let _ = sync_idea_onto_canvas(state, &updated_idea, None, "butler");

    Ok(json!({
        "ok": true,
        "groupId": group_id,
        "group": created.get("group").cloned().unwrap_or(Value::Null),
        "selectedMembers": squad,
        "idea": updated_idea,
        "seedFile": "plan/seed_idea.md",
    }))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteIdeaPayload {
    pub idea_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub members: Vec<String>,
    #[serde(default)]
    pub auto_start: bool,
}

/// POST /v1/workbench/promote-idea — 将研究工作台中的 Idea 一键立项为 ReadX Lab 课题群
pub async fn workbench_promote_idea_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<PromoteIdeaPayload>,
) -> impl IntoResponse {
    match promote_idea_to_lab_group_internal(
        &state,
        Some(state.clone()),
        &payload.idea_id,
        &payload.name,
        &payload.members,
        payload.auto_start,
    ) {
        Ok(res) => Json(res).into_response(),
        Err(err) => api_err(StatusCode::BAD_REQUEST, err).into_response(),
    }
}

fn cancel_focus_reminders(state: &AppState) {
    let list = load_reminders(state);
    let kept: Vec<ScheduledReminder> = list
        .into_iter()
        .filter(|r| r.fired || !r.id.starts_with("rem-focus-"))
        .collect();
    save_reminders(state, &kept);
}

fn schedule_focus_reminder(state: &AppState, session_id: &str, minutes: i64, todo_title: &str) {
    cancel_focus_reminders(state);
    let mins = minutes.clamp(1, 600);
    let fire_dt = Utc::now() + ChronoDuration::minutes(mins);
    let title = format!("专注完成 · {mins} 分钟");
    let message = if todo_title.trim().is_empty() {
        format!("你设定的 {mins} 分钟自由专注已到点！随时告诉我刚才验证了什么，我帮你记入今日研究记录。")
    } else {
        format!(
            "围绕「{}」的 {mins} 分钟专注已结束！需要我帮你记录进展或将该待办标为已完成吗？",
            todo_title.trim()
        )
    };
    let mut list = load_reminders(state);
    list.push(ScheduledReminder {
        id: format!("rem-focus-{session_id}"),
        title,
        message,
        fire_at: fire_dt.to_rfc3339(),
        target_screen: "research".into(),
        fired: false,
        created_at: now_iso(),
    });
    save_reminders(state, &list);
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
            let requirements = wb
                .get("requirementItems")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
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
            let ideas = crate::routes::reading::load_idea_items(state);
            let saved_gh = state
                .load_app_state_value("github.feed.saved.v1")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            let today = Local::now().format("%Y-%m-%d").to_string();
            let logs = wb.get("logs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let today_minutes: i64 = logs
                .iter()
                .filter(|l| l.get("day").and_then(|v| v.as_str()) == Some(today.as_str()))
                .map(|l| l.get("minutes").and_then(|v| v.as_i64()).unwrap_or(0))
                .sum();
            Ok(json!({
                "activeTodoCount": active_todos.len(),
                "completedTodoCount": done_count,
                "activeTodos": active_todos.into_iter().take(20).collect::<Vec<_>>(),
                "focusSession": wb.get("focusSession").cloned().unwrap_or(Value::Null),
                "todayFocusMinutes": today_minutes,
                "papers": papers,
                "requirementItems": requirements,
                "pinnedConferences": pinned_confs,
                "customDeadlines": custom_ddls,
                "builtinDeadlinesCount": crate::conference_deadlines::BUILTIN_CONFERENCE_DEADLINES.len(),
                "conferenceDeadlines": upcoming_ddls,
                "ideaCount": ideas.len(),
                "recentIdeas": ideas.into_iter().take(8).collect::<Vec<_>>(),
                "savedGithubCount": saved_gh.len(),
                "recentSavedGithub": saved_gh.into_iter().take(6).collect::<Vec<_>>(),
                "enrollment": wb.get("enrollment").cloned().unwrap_or(json!("")),
                "programYears": wb.get("programYears").cloned().unwrap_or(json!(4)),
                "publicationTarget": wb.get("publicationTarget").cloned().unwrap_or(json!(1)),
                "publicationBaseline": wb.get("publicationBaseline").cloned().unwrap_or(json!(0)),
            }))
        }
        "list_saved_github" => {
            let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
            let saved_gh = state
                .load_app_state_value("github.feed.saved.v1")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            let filtered: Vec<Value> = if q.is_empty() {
                saved_gh
            } else {
                saved_gh
                    .into_iter()
                    .filter(|item| {
                        let full = item.get("fullName").and_then(|v| v.as_str()).unwrap_or("");
                        let desc = item.get("description").and_then(|v| v.as_str()).unwrap_or("");
                        let lang = item.get("language").and_then(|v| v.as_str()).unwrap_or("");
                        format!("{full} {desc} {lang}").to_lowercase().contains(&q)
                    })
                    .collect()
            };
            Ok(json!({
                "items": filtered.iter().take(50).cloned().collect::<Vec<_>>(),
                "count": filtered.len(),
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
        "pin_deadline" => {
            let raw_target = args
                .get("deadlineId")
                .or_else(|| args.get("query"))
                .or_else(|| args.get("shortName"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if raw_target.is_empty() {
                return Err("pin_deadline 需要传入 deadlineId 或会议名称 query".into());
            }
            let pinned_flag = args.get("pinned").and_then(|v| v.as_bool()).unwrap_or(true);
            let all = crate::conference_deadlines::merged_conference_deadlines(&wb, "", false, true);
            let low = raw_target.to_lowercase();
            let matched = all
                .iter()
                .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(raw_target))
                .or_else(|| {
                    all.iter().find(|d| {
                        let sn = d.get("shortName").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                        let ac = d.get("acronym").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                        sn == low || ac == low || sn.contains(&low)
                    })
                })
                .ok_or_else(|| format!("未找到匹配的会议：{raw_target}"))?;
            let cid = matched.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if let Some(obj) = wb.as_object_mut() {
                let mut pins: Vec<String> = obj
                    .get("pinnedConferences")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                if pinned_flag {
                    if !pins.iter().any(|x| x == &cid) {
                        pins.insert(0, cid.clone());
                    }
                } else {
                    pins.retain(|x| x != &cid);
                }
                obj.insert("pinnedConferences".into(), json!(pins));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "deadlineId": cid, "pinned": pinned_flag, "conference": matched }))
        }
        "delete_deadline" => {
            let did = args
                .get("deadlineId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if did.is_empty() {
                return Err("delete_deadline 需要传入自定义截稿 deadlineId".into());
            }
            let mut removed = 0usize;
            if let Some(obj) = wb.as_object_mut() {
                let custom = obj
                    .get("customDeadlines")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let before = custom.len();
                let kept: Vec<Value> = custom
                    .into_iter()
                    .filter(|d| d.get("id").and_then(|v| v.as_str()) != Some(did))
                    .collect();
                removed = before.saturating_sub(kept.len());
                obj.insert("customDeadlines".into(), Value::Array(kept));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "removed": removed, "deadlineId": did }))
        }
        "plan_for_deadline" => {
            let raw_target = args
                .get("deadlineId")
                .or_else(|| args.get("query"))
                .or_else(|| args.get("shortName"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if raw_target.is_empty() {
                return Err("plan_for_deadline 需要传入 deadlineId 或会议名称 query".into());
            }
            let paper_title = args
                .get("paperTitle")
                .or_else(|| args.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let all = crate::conference_deadlines::merged_conference_deadlines(&wb, "", false, false);
            let low = raw_target.to_lowercase();
            let matched = all
                .iter()
                .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(raw_target))
                .or_else(|| {
                    all.iter().find(|d| {
                        let sn = d.get("shortName").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                        let ac = d.get("acronym").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                        sn == low || ac == low || sn.contains(&low)
                    })
                })
                .ok_or_else(|| format!("未找到未过期的目标会议：{raw_target}"))?
                .clone();

            let cid = matched.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let short_name = matched.get("shortName").and_then(|v| v.as_str()).unwrap_or(raw_target);
            let ddl_date_str = matched.get("deadlineDate").and_then(|v| v.as_str()).unwrap_or("");
            let ddl_naive = chrono::NaiveDate::parse_from_str(ddl_date_str, "%Y-%m-%d")
                .map_err(|_| format!("会议截稿日期格式异常：{ddl_date_str}"))?;
            let today_naive = Local::now().date_naive();
            let days_left = (ddl_naive - today_naive).num_days().max(1);

            // 自动将该会议加入置顶关注
            if let Some(obj) = wb.as_object_mut() {
                let mut pins: Vec<String> = obj
                    .get("pinnedConferences")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                if !pins.iter().any(|x| x == &cid) {
                    pins.insert(0, cid.clone());
                    obj.insert("pinnedConferences".into(), json!(pins));
                }
            }
            let _ = save_workbench_state(state, wb, "butler");

            let prefix = if paper_title.is_empty() {
                short_name.to_string()
            } else {
                format!("{short_name}《{paper_title}》")
            };
            let stages: [(&str, i64, &str, &str); 5] = [
                ("s1", 21, "high", "核心实验收尾与主结果表定稿"),
                ("s2", 14, "high", "消融实验与对比 Baseline 补齐"),
                ("s3", 7, "high", "架构图/曲线图精修与方法实验章节成稿"),
                ("s4", 3, "high", "引言摘要打磨、引用核验与篇幅格式自检"),
                ("s5", 1, "high", "Supplementary 材料打包与投稿系统终检提交"),
            ];
            let mut todos = Vec::new();
            for (code, ideal_before, prio, label) in stages {
                let offset_before = if days_left >= 21 {
                    ideal_before
                } else {
                    ((days_left * ideal_before) / 21).clamp(0, days_left - 1)
                };
                let target_day = (ddl_naive - ChronoDuration::days(offset_before))
                    .max(today_naive)
                    .format("%Y-%m-%d")
                    .to_string();
                todos.push(SuggestedMailTodo {
                    id: format!("ddl-plan-{cid}-{code}"),
                    title: format!("【{prefix}】{label}"),
                    priority: prio.into(),
                    due: target_day,
                    notes: format!("目标截稿日：{ddl_date_str}（距今剩余 {days_left} 天）· 由灵枢自动倒排"),
                    kind: "deadline_plan".into(),
                });
            }
            let res = append_workbench_items_from_mail(state, &todos, None, "butler")?;
            Ok(json!({
                "ok": true,
                "conference": matched,
                "daysRemaining": days_left,
                "pinned": true,
                "addedMilestoneCount": res.get("addedTodoCount").cloned().unwrap_or(json!(0)),
                "milestones": todos,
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
        "start_focus" => {
            let mode = match args.get("mode").and_then(|v| v.as_str()).unwrap_or("countdown") {
                "stopwatch" => "stopwatch",
                _ => "countdown",
            };
            let minutes = args.get("minutes").and_then(|v| v.as_i64()).unwrap_or(25).clamp(1, 300);
            let req_todo_id = args.get("todoId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let req_title = args.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();

            let todos = wb.get("todos").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut matched_todo_id = String::new();
            let mut matched_todo_title = String::new();
            if !req_todo_id.is_empty() {
                if let Some(t) = todos.iter().find(|t| t.get("id").and_then(|v| v.as_str()) == Some(req_todo_id)) {
                    matched_todo_id = req_todo_id.to_string();
                    matched_todo_title = t.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
                }
            } else if !req_title.is_empty() {
                if let Some(t) = todos.iter().find(|t| {
                    !t.get("done").and_then(|v| v.as_bool()).unwrap_or(false)
                        && t.get("title").and_then(|v| v.as_str()).is_some_and(|s| s.contains(req_title))
                }) {
                    matched_todo_id = t.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    matched_todo_title = t.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
                } else {
                    matched_todo_title = req_title.to_string();
                }
            }

            let now_ms = Utc::now().timestamp_millis();
            let session_id = format!("fs-{}", &Uuid::new_v4().simple().to_string()[..10]);
            let session = if mode == "stopwatch" {
                json!({
                    "id": session_id,
                    "mode": "stopwatch",
                    "minutes": 0,
                    "remaining": 0,
                    "endsAt": Value::Null,
                    "todoId": matched_todo_id,
                    "elapsedMs": 0,
                    "startedAt": now_ms,
                })
            } else {
                json!({
                    "id": session_id,
                    "mode": "countdown",
                    "minutes": minutes,
                    "remaining": minutes * 60,
                    "endsAt": now_ms + minutes * 60_000,
                    "todoId": matched_todo_id,
                })
            };
            if let Some(obj) = wb.as_object_mut() {
                obj.insert("focusMode".into(), json!(mode));
                obj.insert("focusSession".into(), session.clone());
            }
            save_workbench_state(state, wb, "butler")?;
            if mode == "countdown" {
                schedule_focus_reminder(state, &session_id, minutes, &matched_todo_title);
            } else {
                cancel_focus_reminders(state);
            }
            Ok(json!({
                "ok": true,
                "focusSession": session,
                "linkedTodoTitle": matched_todo_title,
                "scheduledEndReminder": mode == "countdown",
            }))
        }
        "pause_focus" => {
            let now_ms = Utc::now().timestamp_millis();
            let Some(cur) = wb.get("focusSession").filter(|v| v.is_object()).cloned() else {
                return Err("当前没有正在进行或已暂停的专注会话".into());
            };
            let session_id = cur.get("id").and_then(|v| v.as_str()).unwrap_or("focus").to_string();
            let mode = cur.get("mode").and_then(|v| v.as_str()).unwrap_or("countdown");
            let next_session = if mode == "stopwatch" {
                if let Some(started_at) = cur.get("startedAt").and_then(|v| v.as_i64()) {
                    let prev_elapsed = cur.get("elapsedMs").and_then(|v| v.as_i64()).unwrap_or(0);
                    json!({
                        "id": session_id,
                        "mode": "stopwatch",
                        "minutes": 0,
                        "remaining": 0,
                        "endsAt": Value::Null,
                        "todoId": cur.get("todoId").cloned().unwrap_or(json!("")),
                        "elapsedMs": prev_elapsed + (now_ms - started_at).max(0),
                        "startedAt": Value::Null,
                    })
                } else {
                    let mut resumed = cur.clone();
                    if let Some(o) = resumed.as_object_mut() {
                        o.insert("startedAt".into(), json!(now_ms));
                    }
                    resumed
                }
            } else if let Some(ends_at) = cur.get("endsAt").and_then(|v| v.as_i64()) {
                let rem_secs = ((ends_at - now_ms).max(0) + 999) / 1000;
                cancel_focus_reminders(state);
                json!({
                    "id": session_id,
                    "mode": "countdown",
                    "minutes": cur.get("minutes").and_then(|v| v.as_i64()).unwrap_or(25),
                    "remaining": rem_secs,
                    "endsAt": Value::Null,
                    "todoId": cur.get("todoId").cloned().unwrap_or(json!("")),
                })
            } else {
                let rem_secs = cur.get("remaining").and_then(|v| v.as_i64()).unwrap_or(1500).max(60);
                let rem_mins = (rem_secs + 59) / 60;
                schedule_focus_reminder(state, &session_id, rem_mins, "");
                json!({
                    "id": session_id,
                    "mode": "countdown",
                    "minutes": cur.get("minutes").and_then(|v| v.as_i64()).unwrap_or(rem_mins),
                    "remaining": rem_secs,
                    "endsAt": now_ms + rem_secs * 1000,
                    "todoId": cur.get("todoId").cloned().unwrap_or(json!("")),
                })
            };
            let is_running = next_session.get("endsAt").is_some_and(|v| !v.is_null())
                || next_session.get("startedAt").is_some_and(|v| !v.is_null());
            if let Some(obj) = wb.as_object_mut() {
                obj.insert("focusSession".into(), next_session.clone());
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "running": is_running, "focusSession": next_session }))
        }
        "finish_focus" => {
            let now_ms = Utc::now().timestamp_millis();
            let custom_text = args.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
            let mark_done = args.get("markTodoDone").and_then(|v| v.as_bool()).unwrap_or(false);
            cancel_focus_reminders(state);

            let Some(cur) = wb.get("focusSession").filter(|v| v.is_object()).cloned() else {
                return Err("当前没有进行中的专注计时器；如需直接补记研究日志请调用 add_log".into());
            };
            let session_id = cur.get("id").and_then(|v| v.as_str()).unwrap_or("manual");
            let mode = cur.get("mode").and_then(|v| v.as_str()).unwrap_or("countdown");
            let seconds = if mode == "stopwatch" {
                let elapsed_ms = cur.get("elapsedMs").and_then(|v| v.as_i64()).unwrap_or(0)
                    + cur
                        .get("startedAt")
                        .and_then(|v| v.as_i64())
                        .map(|s| (now_ms - s).max(0))
                        .unwrap_or(0);
                (elapsed_ms / 1000).max(60)
            } else {
                let total_secs = cur.get("minutes").and_then(|v| v.as_i64()).unwrap_or(25) * 60;
                let rem_secs = if let Some(ends_at) = cur.get("endsAt").and_then(|v| v.as_i64()) {
                    ((ends_at - now_ms).max(0)) / 1000
                } else {
                    cur.get("remaining").and_then(|v| v.as_i64()).unwrap_or(0)
                };
                (total_secs - rem_secs).max(60)
            };
            let minutes = (seconds / 60).max(1);
            let todo_id = cur.get("todoId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let day = Local::now().format("%Y-%m-%d").to_string();

            let mut linked_title = String::new();
            if let Some(obj) = wb.as_object_mut() {
                if !todo_id.is_empty() {
                    if let Some(mut todos) = obj.get("todos").and_then(|v| v.as_array()).cloned() {
                        for t in &mut todos {
                            if t.get("id").and_then(|v| v.as_str()) == Some(todo_id.as_str()) {
                                linked_title = t.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                if mark_done {
                                    if let Some(tobj) = t.as_object_mut() {
                                        tobj.insert("done".into(), json!(true));
                                        tobj.insert("completedAt".into(), json!(now_iso()));
                                    }
                                }
                                break;
                            }
                        }
                        obj.insert("todos".into(), Value::Array(todos));
                    }
                }
                let log_text = if !custom_text.is_empty() {
                    custom_text.to_string()
                } else if !linked_title.is_empty() {
                    format!("专注完成：{linked_title}")
                } else {
                    "完成一段自由专注".to_string()
                };
                let entry = json!({
                    "id": format!("focus-{session_id}"),
                    "day": day,
                    "text": log_text,
                    "minutes": minutes,
                    "seconds": seconds,
                });
                let mut logs = obj.get("logs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                logs.insert(0, entry.clone());
                obj.insert("logs".into(), Value::Array(logs));
                obj.insert("focusSession".into(), Value::Null);
                let _ = save_workbench_state(state, wb, "butler")?;
                return Ok(json!({
                    "ok": true,
                    "log": entry,
                    "todoMarkedDone": mark_done && !todo_id.is_empty(),
                }));
            }
            Err("工作台状态结构异常".into())
        }
        "add_log" => {
            let text = args
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let minutes = args.get("minutes").and_then(|v| v.as_i64()).unwrap_or(25).max(0);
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
        "list_logs" => {
            let days = args.get("days").and_then(|v| v.as_i64()).unwrap_or(7).clamp(1, 90);
            let cutoff = (Local::now().date_naive() - ChronoDuration::days(days - 1))
                .format("%Y-%m-%d")
                .to_string();
            let today = Local::now().format("%Y-%m-%d").to_string();
            let logs = wb.get("logs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let recent: Vec<Value> = logs
                .into_iter()
                .filter(|l| l.get("day").and_then(|v| v.as_str()).unwrap_or("") >= cutoff.as_str())
                .collect();
            let total_minutes: i64 = recent
                .iter()
                .map(|l| l.get("minutes").and_then(|v| v.as_i64()).unwrap_or(0))
                .sum();
            let today_minutes: i64 = recent
                .iter()
                .filter(|l| l.get("day").and_then(|v| v.as_str()) == Some(today.as_str()))
                .map(|l| l.get("minutes").and_then(|v| v.as_i64()).unwrap_or(0))
                .sum();
            Ok(json!({
                "days": days,
                "since": cutoff,
                "totalMinutes": total_minutes,
                "todayMinutes": today_minutes,
                "count": recent.len(),
                "logs": recent,
            }))
        }
        "weekly_report" => {
            let days = args.get("days").and_then(|v| v.as_i64()).unwrap_or(7).clamp(1, 30);
            let today_naive = Local::now().date_naive();
            let cutoff_day = (today_naive - ChronoDuration::days(days - 1))
                .format("%Y-%m-%d")
                .to_string();
            let cutoff_iso = (Utc::now() - ChronoDuration::days(days)).to_rfc3339();
            let today_str = today_naive.format("%Y-%m-%d").to_string();

            let logs = wb.get("logs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let recent_logs: Vec<Value> = logs
                .into_iter()
                .filter(|l| l.get("day").and_then(|v| v.as_str()).unwrap_or("") >= cutoff_day.as_str())
                .collect();
            let total_focus_mins: i64 = recent_logs
                .iter()
                .map(|l| l.get("minutes").and_then(|v| v.as_i64()).unwrap_or(0))
                .sum();

            let todos = wb.get("todos").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let completed_todos: Vec<Value> = todos
                .iter()
                .filter(|t| {
                    t.get("done").and_then(|v| v.as_bool()).unwrap_or(false)
                        && t.get("completedAt")
                            .and_then(|v| v.as_str())
                            .map(|c| c >= cutoff_day.as_str())
                            .unwrap_or(true)
                })
                .take(15)
                .cloned()
                .collect();
            let next_todos: Vec<Value> = todos
                .iter()
                .filter(|t| !t.get("done").and_then(|v| v.as_bool()).unwrap_or(false))
                .take(10)
                .cloned()
                .collect();

            let (recent_docs, active_groups) = if let Ok(conn) = state.db_lock() {
                let docs: Vec<Value> = conn
                    .prepare(
                        "SELECT title, status, COALESCE(venue, ''), COALESCE(year, 0)
                         FROM documents
                         WHERE status <> 'trash' AND (updated_at >= ?1 OR added_at >= ?1)
                         ORDER BY updated_at DESC LIMIT 10",
                    )
                    .ok()
                    .map(|mut s| {
                        s.query_map(params![cutoff_iso], |r| {
                            Ok(json!({
                                "title": r.get::<_, String>(0)?,
                                "status": r.get::<_, String>(1)?,
                                "venue": r.get::<_, String>(2)?,
                                "year": r.get::<_, i64>(3)?,
                            }))
                        })
                        .ok()
                        .map(|it| it.flatten().collect())
                        .unwrap_or_default()
                    })
                    .unwrap_or_default();

                let grps: Vec<Value> = conn
                    .prepare(
                        "SELECT name, pipeline_stage, topic_goal
                         FROM researchbot_groups
                         WHERE hidden = 0 ORDER BY updated_at DESC LIMIT 6",
                    )
                    .ok()
                    .map(|mut s| {
                        s.query_map([], |r| {
                            Ok(json!({
                                "name": r.get::<_, String>(0)?,
                                "stage": r.get::<_, String>(1)?,
                                "goal": r.get::<_, String>(2)?,
                            }))
                        })
                        .ok()
                        .map(|it| it.flatten().collect())
                        .unwrap_or_default()
                    })
                    .unwrap_or_default();
                (docs, grps)
            } else {
                (Vec::new(), Vec::new())
            };

            let pinned_ddls = crate::conference_deadlines::merged_conference_deadlines(&wb, "", true, false);
            let papers = wb.get("papers").and_then(|v| v.as_array()).cloned().unwrap_or_default();

            let mut md = format!("# 科研进展周报（{cutoff_day} ~ {today_str}）\n\n");
            md.push_str(&format!(
                "- **累计专注投入**：{} 分钟（约 {:.1} 小时，共 {} 条研究记录）\n",
                total_focus_mins,
                total_focus_mins as f64 / 60.0,
                recent_logs.len()
            ));
            md.push_str(&format!(
                "- **任务推进**：已完成 {} 项，当前待推进 {} 项\n\n",
                completed_todos.len(),
                next_todos.len()
            ));

            md.push_str("## 一、本周已完成工作与实验记录\n");
            if completed_todos.is_empty() && recent_logs.is_empty() {
                md.push_str("- 暂无登记的已完成条目\n");
            } else {
                for t in &completed_todos {
                    if let Some(tt) = t.get("title").and_then(|v| v.as_str()) {
                        md.push_str(&format!("- [已完成] {tt}\n"));
                    }
                }
                for l in recent_logs.iter().take(8) {
                    let d = l.get("day").and_then(|v| v.as_str()).unwrap_or("");
                    let txt = l.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let m = l.get("minutes").and_then(|v| v.as_i64()).unwrap_or(0);
                    if m > 0 {
                        md.push_str(&format!("- [{d} · {m}m] {txt}\n"));
                    } else {
                        md.push_str(&format!("- [{d}] {txt}\n"));
                    }
                }
            }

            if !recent_docs.is_empty() {
                md.push_str("\n## 二、文献阅读与调研\n");
                for d in &recent_docs {
                    let tt = d.get("title").and_then(|v| v.as_str()).unwrap_or("");
                    let st = d.get("status").and_then(|v| v.as_str()).unwrap_or("");
                    md.push_str(&format!("- 《{tt}》（状态：{st}）\n"));
                }
            }

            if !active_groups.is_empty() || !papers.is_empty() {
                md.push_str("\n## 三、在研课题群与论文进展\n");
                for g in &active_groups {
                    let gn = g.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let st = g.get("stage").and_then(|v| v.as_str()).unwrap_or("");
                    md.push_str(&format!("- 课题群「{gn}」：当前阶段 `{st}`\n"));
                }
                for p in &papers {
                    let pt = p.get("title").and_then(|v| v.as_str()).unwrap_or("");
                    let pv = p.get("venue").and_then(|v| v.as_str()).unwrap_or("待定");
                    let ps = p.get("status").and_then(|v| v.as_str()).unwrap_or("draft");
                    md.push_str(&format!("- 论文《{pt}》（{pv} · `{ps}`）\n"));
                }
            }

            md.push_str("\n## 四、下周计划与近期截稿节点\n");
            for t in next_todos.iter().take(6) {
                let tt = t.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let due = t.get("due").and_then(|v| v.as_str()).unwrap_or("");
                if due.is_empty() {
                    md.push_str(&format!("- [待推进] {tt}\n"));
                } else {
                    md.push_str(&format!("- [待推进 · 截止 {due}] {tt}\n"));
                }
            }
            for d in pinned_ddls.iter().take(4) {
                let sn = d.get("shortName").and_then(|v| v.as_str()).unwrap_or("");
                let dd = d.get("deadlineDate").and_then(|v| v.as_str()).unwrap_or("");
                md.push_str(&format!("- [关注顶会] {sn}：截稿日 {dd}\n"));
            }

            Ok(json!({
                "ok": true,
                "period": { "since": cutoff_day, "until": today_str, "days": days },
                "totalFocusMinutes": total_focus_mins,
                "completedTodos": completed_todos,
                "nextTodos": next_todos,
                "recentDocuments": recent_docs,
                "activeGroups": active_groups,
                "pinnedDeadlines": pinned_ddls,
                "markdown": md,
            }))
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
        "delete_paper" => {
            let pid = args.get("paperId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let title_q = args.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
            if pid.is_empty() && title_q.is_empty() {
                return Err("delete_paper 需要传入 paperId 或 title".into());
            }
            let mut removed = 0usize;
            if let Some(obj) = wb.as_object_mut() {
                let papers = obj.get("papers").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let before = papers.len();
                let kept: Vec<Value> = papers
                    .into_iter()
                    .filter(|p| {
                        let id_match = !pid.is_empty() && p.get("id").and_then(|v| v.as_str()) == Some(pid);
                        let t_match = pid.is_empty()
                            && !title_q.is_empty()
                            && p.get("title").and_then(|v| v.as_str()).is_some_and(|t| t == title_q || t.contains(title_q));
                        !(id_match || t_match)
                    })
                    .collect();
                removed = before.saturating_sub(kept.len());
                obj.insert("papers".into(), Value::Array(kept));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "removed": removed }))
        }
        "list_requirements" => {
            let reqs = wb
                .get("requirementItems")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let done_cnt = reqs
                .iter()
                .filter(|r| r.get("done").and_then(|v| v.as_bool()).unwrap_or(false))
                .count();
            Ok(json!({
                "requirementItems": reqs,
                "count": reqs.len(),
                "doneCount": done_cnt,
                "enrollment": wb.get("enrollment").cloned().unwrap_or(json!("")),
                "programYears": wb.get("programYears").cloned().unwrap_or(json!(4)),
                "publicationTarget": wb.get("publicationTarget").cloned().unwrap_or(json!(1)),
                "publicationBaseline": wb.get("publicationBaseline").cloned().unwrap_or(json!(0)),
            }))
        }
        "upsert_requirement" => {
            let rid = args.get("requirementId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
            if title.is_empty() && rid.is_empty() {
                return Err("upsert_requirement 需要传入毕业要求 title".into());
            }
            let due = args.get("due").and_then(|v| v.as_str()).unwrap_or("").trim();
            let done = args.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut saved_item = Value::Null;
            if let Some(obj) = wb.as_object_mut() {
                let mut reqs = obj
                    .get("requirementItems")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if let Some(existing) = reqs.iter_mut().find(|r| {
                    (!rid.is_empty() && r.get("id").and_then(|v| v.as_str()) == Some(rid))
                        || (!title.is_empty() && r.get("title").and_then(|v| v.as_str()) == Some(title))
                }) {
                    if let Some(ro) = existing.as_object_mut() {
                        if !title.is_empty() {
                            ro.insert("title".into(), json!(title));
                        }
                        if args.get("due").is_some() {
                            ro.insert("due".into(), json!(due));
                        }
                        if args.get("done").is_some() {
                            ro.insert("done".into(), json!(done));
                        }
                    }
                    saved_item = existing.clone();
                } else {
                    let item = json!({
                        "id": if rid.is_empty() { format!("req-{}", &Uuid::new_v4().simple().to_string()[..10]) } else { rid.to_string() },
                        "title": title,
                        "due": due,
                        "done": done,
                    });
                    reqs.push(item.clone());
                    saved_item = item;
                }
                obj.insert("requirementItems".into(), Value::Array(reqs));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "requirement": saved_item }))
        }
        "complete_requirement" => {
            let rid = args.get("requirementId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let title_q = args.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
            let done = args.get("done").and_then(|v| v.as_bool()).unwrap_or(true);
            let mut updated = Value::Null;
            if let Some(obj) = wb.as_object_mut() {
                let mut reqs = obj
                    .get("requirementItems")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                for r in &mut reqs {
                    let m_id = !rid.is_empty() && r.get("id").and_then(|v| v.as_str()) == Some(rid);
                    let m_t = rid.is_empty()
                        && !title_q.is_empty()
                        && r.get("title").and_then(|v| v.as_str()).is_some_and(|t| t.contains(title_q));
                    if m_id || m_t {
                        if let Some(ro) = r.as_object_mut() {
                            ro.insert("done".into(), json!(done));
                        }
                        updated = r.clone();
                        break;
                    }
                }
                obj.insert("requirementItems".into(), Value::Array(reqs));
            }
            if updated.is_null() {
                return Err("未找到匹配的毕业要求条目".into());
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "requirement": updated }))
        }
        "delete_requirement" => {
            let rid = args.get("requirementId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let title_q = args.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
            let mut removed = 0usize;
            if let Some(obj) = wb.as_object_mut() {
                let reqs = obj
                    .get("requirementItems")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let before = reqs.len();
                let kept: Vec<Value> = reqs
                    .into_iter()
                    .filter(|r| {
                        let m_id = !rid.is_empty() && r.get("id").and_then(|v| v.as_str()) == Some(rid);
                        let m_t = rid.is_empty()
                            && !title_q.is_empty()
                            && r.get("title").and_then(|v| v.as_str()).is_some_and(|t| t == title_q);
                        !(m_id || m_t)
                    })
                    .collect();
                removed = before.saturating_sub(kept.len());
                obj.insert("requirementItems".into(), Value::Array(kept));
            }
            save_workbench_state(state, wb, "butler")?;
            Ok(json!({ "ok": true, "removed": removed }))
        }
        "update_degree_settings" => {
            if let Some(obj) = wb.as_object_mut() {
                if let Some(enr) = args.get("enrollment").and_then(|v| v.as_str()) {
                    obj.insert("enrollment".into(), json!(enr.trim()));
                }
                if let Some(yrs) = args.get("programYears").and_then(|v| v.as_f64()) {
                    if yrs > 0.0 && yrs <= 12.0 {
                        obj.insert("programYears".into(), json!(yrs));
                    }
                }
                if let Some(pt) = args.get("publicationTarget").and_then(|v| v.as_i64()) {
                    obj.insert("publicationTarget".into(), json!(pt.max(0)));
                }
                if let Some(pb) = args.get("publicationBaseline").and_then(|v| v.as_i64()) {
                    obj.insert("publicationBaseline".into(), json!(pb.max(0)));
                }
            }
            let saved = save_workbench_state(state, wb, "butler")?;
            Ok(json!({
                "ok": true,
                "enrollment": saved.get("enrollment").cloned().unwrap_or(json!("")),
                "programYears": saved.get("programYears").cloned().unwrap_or(json!(4)),
                "publicationTarget": saved.get("publicationTarget").cloned().unwrap_or(json!(1)),
                "publicationBaseline": saved.get("publicationBaseline").cloned().unwrap_or(json!(0)),
            }))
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
            let status_f = args.get("status").and_then(|v| v.as_str()).unwrap_or("").trim();
            let query_f = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
            let ideas = crate::routes::reading::load_idea_items(state)
                .into_iter()
                .filter(|i| {
                    let st_ok = status_f.is_empty()
                        || i.get("status")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| s.eq_ignore_ascii_case(status_f));
                    let q_ok = query_f.is_empty() || {
                        let q = i.get("question").and_then(|v| v.as_str()).unwrap_or("");
                        let h = i.get("hypothesis").and_then(|v| v.as_str()).unwrap_or("");
                        let m = i.get("method").and_then(|v| v.as_str()).unwrap_or("");
                        format!("{q} {h} {m}").to_lowercase().contains(&query_f)
                    };
                    st_ok && q_ok
                })
                .collect::<Vec<_>>();
            let canvas = ensure_canvas_state_loaded(state);
            let board_summaries: Vec<Value> = canvas
                .get("boards")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|b| {
                            json!({
                                "id": b.get("id").cloned().unwrap_or(json!("")),
                                "name": b.get("name").cloned().unwrap_or(json!("")),
                                "nodeCount": b.get("nodes").and_then(|v| v.as_array()).map(|n| n.len()).unwrap_or(0),
                                "edgeCount": b.get("edges").and_then(|v| v.as_array()).map(|e| e.len()).unwrap_or(0),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "ideas": ideas,
                "count": ideas.len(),
                "activeBoardId": canvas.get("activeBoardId").cloned().unwrap_or(json!("")),
                "boards": board_summaries,
            }))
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
            let status = match args.get("status").and_then(|v| v.as_str()).unwrap_or("Idea") {
                "Planned" | "Running" | "Adopted" | "Rejected" => {
                    args.get("status").and_then(|v| v.as_str()).unwrap_or("Idea")
                }
                _ => "Idea",
            };
            let paper_keys: Vec<String> = args
                .get("paperKeys")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let evidence = resolve_paper_evidence_items(state, &paper_keys, question);

            let now = now_iso();
            let idea = json!({
                "id": format!("idea-{}", &Uuid::new_v4().simple().to_string()[..12]),
                "question": question,
                "observation": args.get("observation").and_then(|v| v.as_str()).unwrap_or(""),
                "hypothesis": args.get("hypothesis").and_then(|v| v.as_str()).unwrap_or(""),
                "method": args.get("method").and_then(|v| v.as_str()).unwrap_or(""),
                "experiment": args.get("experiment").and_then(|v| v.as_str()).unwrap_or(""),
                "status": status,
                "evidence": evidence,
                "createdAt": now,
                "updatedAt": now,
            });
            let mut items = crate::routes::reading::load_idea_items(state);
            items.insert(0, idea.clone());
            crate::routes::reading::save_idea_items_with_source(state, &items, "butler");
            let region_title = args.get("regionTitle").and_then(|v| v.as_str());
            let _ = sync_idea_onto_canvas(state, &idea, region_title, "butler");
            Ok(json!({ "ok": true, "idea": idea, "syncedToCanvas": true }))
        }
        "update_idea" => {
            let idea_id = args.get("ideaId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let query_q = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
            if idea_id.is_empty() && query_q.is_empty() {
                return Err("update_idea 需要传入 ideaId 或 query".into());
            }
            let paper_keys: Vec<String> = args
                .get("paperKeys")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let extra_evidence = resolve_paper_evidence_items(state, &paper_keys, query_q);

            let mut items = crate::routes::reading::load_idea_items(state);
            let mut updated_idea = Value::Null;
            for item in &mut items {
                let id_ok = !idea_id.is_empty() && item.get("id").and_then(|v| v.as_str()) == Some(idea_id);
                let q_ok = idea_id.is_empty()
                    && !query_q.is_empty()
                    && item
                        .get("question")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| s.contains(query_q));
                if id_ok || q_ok {
                    if let Some(obj) = item.as_object_mut() {
                        for key in ["question", "observation", "hypothesis", "method", "experiment"] {
                            if let Some(val) = args.get(key).and_then(|v| v.as_str()) {
                                obj.insert(key.into(), json!(val.trim()));
                            }
                        }
                        if let Some(st) = args.get("status").and_then(|v| v.as_str()) {
                            if matches!(st, "Idea" | "Planned" | "Running" | "Adopted" | "Rejected") {
                                obj.insert("status".into(), json!(st));
                            }
                        }
                        if !extra_evidence.is_empty() {
                            let mut evs = obj
                                .get("evidence")
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            evs.extend(extra_evidence.clone());
                            obj.insert("evidence".into(), Value::Array(evs));
                        }
                        obj.insert("updatedAt".into(), json!(now_iso()));
                    }
                    updated_idea = item.clone();
                    break;
                }
            }
            if updated_idea.is_null() {
                return Err("未找到要更新的研究想法".into());
            }
            crate::routes::reading::save_idea_items_with_source(state, &items, "butler");
            let region_title = args.get("regionTitle").and_then(|v| v.as_str());
            let _ = sync_idea_onto_canvas(state, &updated_idea, region_title, "butler");
            Ok(json!({ "ok": true, "idea": updated_idea }))
        }
        "delete_idea" => {
            let idea_id = args.get("ideaId").and_then(|v| v.as_str()).unwrap_or("").trim();
            if idea_id.is_empty() {
                return Err("delete_idea 需要传入 ideaId".into());
            }
            let mut items = crate::routes::reading::load_idea_items(state);
            let before = items.len();
            items.retain(|i| i.get("id").and_then(|v| v.as_str()) != Some(idea_id));
            let removed = before.saturating_sub(items.len());
            crate::routes::reading::save_idea_items_with_source(state, &items, "butler");
            remove_idea_from_canvas(state, idea_id, "butler");
            Ok(json!({ "ok": true, "removed": removed, "ideaId": idea_id }))
        }
        "canvas_add_note" => {
            let content = args
                .get("noteContent")
                .or_else(|| args.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let src_node = args.get("sourceNodeId").and_then(|v| v.as_str()).unwrap_or("").trim();
            let dst_node = args.get("targetNodeId").and_then(|v| v.as_str()).unwrap_or("").trim();
            if content.is_empty() && (src_node.is_empty() || dst_node.is_empty()) {
                return Err("canvas_add_note 需要传入便利贴正文 noteContent 或连线端点 sourceNodeId + targetNodeId".into());
            }
            let color = args.get("color").and_then(|v| v.as_str()).unwrap_or("amber");
            let mut canvas = ensure_canvas_state_loaded(state);
            let active_id = canvas
                .get("activeBoardId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut added_node = Value::Null;
            let mut added_edge = Value::Null;

            if let Some(boards) = canvas.get_mut("boards").and_then(|v| v.as_array_mut()) {
                let b_idx = boards
                    .iter()
                    .position(|b| b.get("id").and_then(|v| v.as_str()) == Some(active_id.as_str()))
                    .unwrap_or(0);
                if let Some(board) = boards.get_mut(b_idx).and_then(|v| v.as_object_mut()) {
                    if !content.is_empty() {
                        let mut nodes = board
                            .get("nodes")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        let note_cnt = nodes
                            .iter()
                            .filter(|n| n.get("kind").and_then(|v| v.as_str()) == Some("note"))
                            .count();
                        let note_node = json!({
                            "id": format!("note-{}", &Uuid::new_v4().simple().to_string()[..8]),
                            "kind": "note",
                            "x": 64.0 + (note_cnt % 4) as f64 * 296.0,
                            "y": 440.0 + (note_cnt / 4) as f64 * 160.0,
                            "width": 276.0,
                            "height": 138.0,
                            "color": color,
                            "content": content,
                        });
                        nodes.push(note_node.clone());
                        board.insert("nodes".into(), Value::Array(nodes));
                        added_node = note_node;
                    }
                    if !src_node.is_empty() && !dst_node.is_empty() {
                        let mut edges = board
                            .get("edges")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        let edge = json!({
                            "id": format!("edge-{}", &Uuid::new_v4().simple().to_string()[..8]),
                            "source": src_node,
                            "target": dst_node,
                            "label": args.get("edgeLabel").and_then(|v| v.as_str()).unwrap_or(""),
                        });
                        edges.push(edge.clone());
                        board.insert("edges".into(), Value::Array(edges));
                        added_edge = edge;
                    }
                    board.insert("updatedAt".into(), json!(now_iso()));
                }
            }
            let saved = crate::routes::reading::save_idea_canvas_state_with_source(state, canvas, "butler")?;
            Ok(json!({
                "ok": true,
                "activeBoardId": saved.get("activeBoardId").cloned().unwrap_or(json!("")),
                "addedNode": added_node,
                "addedEdge": added_edge,
            }))
        }
        "promote_idea_to_lab_group" => {
            let target = args
                .get("ideaId")
                .or_else(|| args.get("query"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let custom_name = args.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let members: Vec<String> = args
                .get("members")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            // 工具调用内默认创建群并写入 plan/seed_idea.md，方便用户进入群聊确认或由用户一键开跑
            promote_idea_to_lab_group_internal(state, None, target, custom_name, &members, false)
        }
        "list_experiments" => {
            let q = crate::routes::experiment_logs::ListQuery {
                server: args.get("server").and_then(|v| v.as_str()).map(String::from),
                project: args.get("project").and_then(|v| v.as_str()).map(String::from),
                status: args.get("status").and_then(|v| v.as_str()).map(String::from),
                q: args.get("query").and_then(|v| v.as_str()).map(String::from),
            };
            let full = crate::routes::experiment_logs::list_experiments_internal(state, &q)?;
            // 列表摘要隐藏超长 bodyMd 以节省上下文，单条详情用 get_experiment
            let compact: Vec<Value> = full["experiments"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|mut it| {
                    if let Some(obj) = it.as_object_mut() {
                        obj.remove("bodyMd");
                        obj.remove("tables");
                    }
                    it
                })
                .collect();
            Ok(json!({
                "ok": true,
                "stats": full["stats"],
                "experiments": compact,
            }))
        }
        "get_experiment" => {
            let id = args
                .get("experimentId")
                .or_else(|| args.get("query"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if id.is_empty() {
                return Err("请提供 experimentId（支持 id 或 slug）".into());
            }
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let found: Option<Value> = conn
                .query_row(
                    "SELECT id, slug, project, title, category, status, experiment_date, server_host, remote_path,
                            summary, tags_json, metrics_json, tables_json, figures_json, body_md, source, pinned,
                            created_at, updated_at
                     FROM workbench_experiment_logs
                     WHERE id = ?1 OR slug = ?1 OR lower(project) = lower(?1)
                     ORDER BY experiment_date DESC LIMIT 1",
                    params![id],
                    crate::routes::experiment_logs::row_to_experiment,
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match found {
                Some(exp) => Ok(json!({ "ok": true, "experiment": exp })),
                None => Err(format!("未找到实验日志: {id}")),
            }
        }
        "upsert_experiment" => {
            let mut payload = serde_json::Map::new();
            payload.insert("source".into(), json!("butler"));
            if let Some(eid) = args.get("experimentId").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                payload.insert("id".into(), json!(eid));
            }
            if let Some(srv) = args.get("server").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                let server_host = crate::routes::researchbot_ext::resolve_ssh_node(state, srv)
                    .map(|n| n.host)
                    .unwrap_or_else(|| srv.to_string());
                payload.insert("serverHost".into(), json!(server_host));
            }
            for (src_k, dst_k) in [
                ("slug", "slug"),
                ("project", "project"),
                ("title", "title"),
                ("category", "category"),
                ("status", "status"),
                ("date", "date"),
                ("remotePath", "remotePath"),
            ] {
                if let Some(val) = args.get(src_k).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                    payload.insert(dst_k.into(), json!(val));
                }
            }
            if let Some(sum) = args.get("summary").or_else(|| args.get("notes")).and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                payload.insert("summary".into(), json!(sum));
            }
            if let Some(md) = args.get("bodyMd").or_else(|| args.get("text")).and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                payload.insert("bodyMd".into(), json!(md));
            }
            if let Some(pin) = args.get("pinned").and_then(|v| v.as_bool()) {
                payload.insert("pinned".into(), json!(pin));
            }
            for arr_k in ["tags", "metrics", "tables", "figures"] {
                if let Some(arr) = args.get(arr_k).filter(|v| v.is_array()) {
                    payload.insert(arr_k.into(), arr.clone());
                }
            }
            let saved = crate::routes::experiment_logs::upsert_experiment_internal(
                state,
                &Value::Object(payload),
            )?;
            Ok(json!({ "ok": true, "experiment": saved }))
        }
        "delete_experiment" => {
            let id = args.get("experimentId").and_then(|v| v.as_str()).unwrap_or("").trim();
            if id.is_empty() {
                return Err("请提供 experimentId".into());
            }
            let conn = state.db_lock().map_err(|e| e.to_string())?;
            let n = conn
                .execute(
                    "DELETE FROM workbench_experiment_logs WHERE id = ?1 OR slug = ?1",
                    params![id],
                )
                .map_err(|e| e.to_string())?;
            drop(conn);
            state.publish_sse("experiment_logs.updated", json!({ "deleted": id }));
            Ok(json!({ "ok": true, "deleted": n }))
        }
        "sync_experiments" => {
            let target = args
                .get("server")
                .and_then(|v| v.as_str())
                .unwrap_or("all")
                .to_string();
            block_on_async(crate::routes::experiment_logs::sync_ssh_internal(
                state,
                crate::routes::experiment_logs::SyncSshRequest {
                    target: Some(target),
                    ..Default::default()
                },
            ))?
        }
        _ => Err(format!("未知的 workbench_manage action: {action}")),
    }
}

fn exec_server_manage(state: &AppState, args: &Value) -> Result<Value, String> {
    use crate::routes::researchbot_ext::{
        discover_local_ssh_config_entries, list_all_ssh_nodes, probe_remote_ssh_hardware_sync,
        resolve_ssh_node, run_ssh_command, save_compute_node_internal, shell_quote_single,
    };

    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("list_servers")
        .trim();
    let server_sel = args
        .get("server")
        .and_then(|v| v.as_str())
        .unwrap_or("all")
        .trim();

    let pick_default_node = || -> Result<crate::routes::researchbot_ext::SshNodeConfig, String> {
        if !server_sel.is_empty() && !server_sel.eq_ignore_ascii_case("all") {
            return resolve_ssh_node(state, server_sel)
                .ok_or_else(|| format!("未找到服务器: {server_sel}（请先调 list_servers 查看已配置节点，或调 add_server / import_ssh_config 添加）"));
        }
        list_all_ssh_nodes(state)
            .into_iter()
            .next()
            .ok_or_else(|| "尚未配置任何远程 SSH 服务器，请先调用 server_manage(action=\"import_ssh_config\") 或 add_server 添加节点".into())
    };

    match action {
        "list_servers" => {
            let nodes = list_all_ssh_nodes(state);
            let list: Vec<Value> = nodes
                .into_iter()
                .map(|n| {
                    let roots = if n.experiment_roots.is_empty() {
                        vec!["~".to_string()]
                    } else {
                        n.experiment_roots
                    };
                    json!({
                        "id": n.id,
                        "name": n.name,
                        "host": n.host,
                        "port": n.port,
                        "sshUser": n.ssh_user,
                        "proxyJump": n.proxy_jump,
                        "experimentRoots": roots,
                    })
                })
                .collect();
            Ok(json!({
                "ok": true,
                "count": list.len(),
                "servers": list,
                "hint": if list.is_empty() {
                    "当前尚未配置任何远程 SSH 服务器，可调用 import_ssh_config 从 ~/.ssh/config 发现或 add_server 手动添加。"
                } else {
                    "可传入节点 id、name 或 host 调用 probe / active_jobs / list_dir / read_file / exec。"
                }
            }))
        }
        "import_ssh_config" => {
            let (cfg_path, entries) = discover_local_ssh_config_entries(state);
            let auto_save = args.get("autoSave").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut imported = Vec::new();
            if auto_save {
                for e in &entries {
                    if !e["alreadyAdded"].as_bool().unwrap_or(false) {
                        if let Ok(saved) = save_compute_node_internal(state, e) {
                            imported.push(saved);
                        }
                    }
                }
            }
            Ok(json!({
                "ok": true,
                "configPath": cfg_path,
                "discovered": entries,
                "importedCount": imported.len(),
                "imported": imported,
            }))
        }
        "add_server" => {
            let saved = save_compute_node_internal(state, args)?;
            Ok(json!({ "ok": true, "server": saved }))
        }
        "probe" | "probe_all" => {
            let targets: Vec<_> = if action == "probe_all" || server_sel.is_empty() || server_sel.eq_ignore_ascii_case("all") {
                list_all_ssh_nodes(state)
            } else {
                resolve_ssh_node(state, server_sel).into_iter().collect()
            };
            if targets.is_empty() {
                return Err("尚未配置任何远程 SSH 服务器（或未匹配到指定节点），请先通过「服务器管理」或 import_ssh_config / add_server 添加".into());
            }
            let mut out = Vec::new();
            for n in targets {
                let hw = probe_remote_ssh_hardware_sync(&n);
                out.push(json!({
                    "id": n.id,
                    "name": n.name,
                    "host": n.host,
                    "sshUser": n.ssh_user,
                    "experimentRoots": n.experiment_roots,
                    "hardware": hw,
                }));
            }
            Ok(json!({ "ok": true, "servers": out }))
        }
        "active_jobs" => {
            let targets: Vec<_> = if server_sel.is_empty() || server_sel.eq_ignore_ascii_case("all") {
                list_all_ssh_nodes(state)
            } else {
                resolve_ssh_node(state, server_sel).into_iter().collect()
            };
            if targets.is_empty() {
                return Err("尚未配置任何远程 SSH 服务器（或未匹配到指定节点）".into());
            }
            let job_cmd = "echo '=== GPU APPS ==='; nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader 2>/dev/null || true; echo '=== USER PYTHON/TRAIN PROCS ==='; ps -u $(whoami) -o pid,etime,%cpu,%mem,cmd --sort=-%cpu 2>/dev/null | grep -E 'python|torch|train|eval|llama|typst' | grep -v grep | head -n 25 || true";
            let mut reports = Vec::new();
            for n in targets {
                match run_ssh_command(&n, job_cmd) {
                    Ok((code, stdout, stderr, ms)) => reports.push(json!({
                        "name": n.name,
                        "host": n.host,
                        "ok": code == 0,
                        "elapsedMs": ms,
                        "output": readx_ai::truncate_context_chars(&stdout, 6_000),
                        "stderr": stderr.trim(),
                    })),
                    Err(e) => reports.push(json!({ "name": n.name, "host": n.host, "ok": false, "error": e })),
                }
            }
            Ok(json!({ "ok": true, "servers": reports }))
        }
        "list_dir" => {
            let node = pick_default_node()?;
            let default_p = node.experiment_roots.first().map(String::as_str).unwrap_or("~");
            let path = args.get("path").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(default_p);
            let cmd = if path == "~" {
                "ls -la ~".to_string()
            } else {
                format!("ls -la {}", shell_quote_single(path))
            };
            let (code, stdout, stderr, ms) = run_ssh_command(&node, &cmd)?;
            Ok(json!({
                "ok": code == 0,
                "host": node.host,
                "path": path,
                "elapsedMs": ms,
                "output": readx_ai::truncate_context_chars(&stdout, 10_000),
                "stderr": stderr.trim(),
            }))
        }
        "read_file" => {
            let node = pick_default_node()?;
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
            if path.is_empty() {
                return Err("请提供远端文件绝对路径 path".into());
            }
            let max_chars = args.get("maxChars").and_then(|v| v.as_u64()).unwrap_or(10_000).clamp(200, 40_000) as usize;
            let tail_lines = args.get("tailLines").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let cmd = if tail_lines > 0 {
                format!("tail -n {} {}", tail_lines.min(800), shell_quote_single(path))
            } else {
                format!(
                    "PYTHONIOENCODING=utf-8 python3 -c 'import sys; f=open(sys.argv[1],\"r\",encoding=\"utf-8\",errors=\"replace\"); print(f.read({}))' {}",
                    max_chars,
                    shell_quote_single(path)
                )
            };
            let (code, stdout, stderr, ms) = run_ssh_command(&node, &cmd)?;
            Ok(json!({
                "ok": code == 0,
                "host": node.host,
                "path": path,
                "elapsedMs": ms,
                "content": readx_ai::truncate_context_chars(&stdout, max_chars),
                "stderr": stderr.trim(),
            }))
        }
        "exec" => {
            let node = pick_default_node()?;
            let command = args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
            if let Err(reason) = crate::routes::researchbot_ext::check_remote_command_safety(command) {
                return Err(reason);
            }
            let cwd = args.get("cwd").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
            let full_cmd = if cwd.is_empty() {
                command.to_string()
            } else {
                format!("cd {} && {}", shell_quote_single(cwd), command)
            };
            let (code, stdout, stderr, ms) = run_ssh_command(&node, &full_cmd)?;
            Ok(json!({
                "ok": code == 0,
                "host": node.host,
                "exitCode": code,
                "elapsedMs": ms,
                "stdout": readx_ai::truncate_context_chars(&stdout, 12_000),
                "stderr": readx_ai::truncate_context_chars(&stderr, 4_000),
            }))
        }
        _ => Err(format!("未知的 server_manage action: {action}")),
    }
}

fn exec_github_explore(state: &AppState, args: &Value) -> Result<Value, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("search_feed")
        .trim();

    match action {
        "search_feed" => {
            let category = args.get("category").and_then(|v| v.as_str()).unwrap_or("discover");
            let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let window = args.get("window").and_then(|v| v.as_str()).unwrap_or("month");
            let page = args.get("page").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
            let refresh = args.get("refresh").and_then(|v| v.as_bool()).unwrap_or(false);
            let (code, payload) = block_on_async(
                crate::routes::github_feed::search_github_feed_internal(
                    state, category, query, window, page, refresh,
                ),
            )?;
            if !code.is_success() {
                return Err(payload
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("检索 GitHub 刷刷失败")
                    .to_string());
            }
            let items: Vec<Value> = payload
                .get("items")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().take(12).cloned().collect())
                .unwrap_or_default();
            Ok(json!({
                "ok": true,
                "query": payload.get("query").cloned().unwrap_or(json!(query)),
                "totalCount": payload.get("totalCount").cloned().unwrap_or(json!(items.len())),
                "count": items.len(),
                "items": items,
            }))
        }
        "read_readme" => {
            let full = args.get("fullName").and_then(|v| v.as_str()).unwrap_or("").trim();
            let (owner, repo) = if let Some((o, r)) = full.split_once('/') {
                (o.trim(), r.trim())
            } else {
                (
                    args.get("owner").and_then(|v| v.as_str()).unwrap_or("").trim(),
                    args.get("repo").and_then(|v| v.as_str()).unwrap_or("").trim(),
                )
            };
            if owner.is_empty() || repo.is_empty() {
                return Err("read_readme 需要传入 fullName (\"owner/repo\") 或 owner + repo".into());
            }
            let branch = args.get("branch").and_then(|v| v.as_str()).unwrap_or("main");
            let (code, mut payload) = block_on_async(
                crate::routes::github_feed::fetch_github_readme_internal(state, owner, repo, branch),
            )?;
            if !code.is_success() {
                return Err(payload
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("读取仓库 README 失败")
                    .to_string());
            }
            // 控制单次返回给模型的 README 长度，避免撑爆上下文
            if let Some(obj) = payload.as_object_mut() {
                if let Some(md) = obj.get("markdown").and_then(|v| v.as_str()) {
                    if md.chars().count() > 14_000 {
                        let clipped: String = md.chars().take(14_000).collect();
                        obj.insert("markdown".into(), json!(format!("{clipped}\n\n...(已截取前 14,000 字符供快速评估)")));
                        obj.insert("clippedForAgent".into(), json!(true));
                    }
                }
            }
            Ok(payload)
        }
        "list_saved" => {
            let saved = state
                .load_app_state_value("github.feed.saved.v1")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            Ok(json!({ "items": saved, "count": saved.len() }))
        }
        "save_repo" => {
            let full = args.get("fullName").and_then(|v| v.as_str()).unwrap_or("").trim();
            if !full.contains('/') {
                return Err("save_repo 需要传入 fullName (\"owner/repo\")".into());
            }
            let (owner, name) = full.split_once('/').unwrap_or(("", full));
            let html_url = args
                .get("htmlUrl")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("https://github.com/{full}"));
            let mut saved = state
                .load_app_state_value("github.feed.saved.v1")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            if !saved.iter().any(|x| x.get("fullName").and_then(|v| v.as_str()) == Some(full)) {
                let fake_id = (Uuid::new_v4().as_u128() & 0x7FFF_FFFF) as u64;
                saved.insert(
                    0,
                    json!({
                        "id": fake_id,
                        "fullName": full,
                        "name": name,
                        "owner": owner,
                        "ownerAvatar": format!("https://github.com/{owner}.png?size=80"),
                        "description": args.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                        "language": args.get("language").and_then(|v| v.as_str()).unwrap_or(""),
                        "stars": args.get("stars").and_then(|v| v.as_u64()).unwrap_or(0),
                        "forks": 0,
                        "watchers": 0,
                        "openIssues": 0,
                        "topics": args.get("topics").and_then(|v| v.as_array()).cloned().unwrap_or_default(),
                        "license": "",
                        "htmlUrl": html_url,
                        "homepage": "",
                        "defaultBranch": args.get("branch").and_then(|v| v.as_str()).unwrap_or("main"),
                        "ogImageUrl": format!("https://opengraph.githubassets.com/1/{full}"),
                    }),
                );
            }
            let capped = crate::routes::github_feed::save_github_repos_internal(state, saved, "butler")?;
            Ok(json!({ "ok": true, "fullName": full, "savedCount": capped.len() }))
        }
        "repo_to_idea" => {
            let full = args.get("fullName").and_then(|v| v.as_str()).unwrap_or("").trim();
            let question = args
                .get("question")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if full.is_empty() || question.is_empty() {
                return Err("repo_to_idea 需要传入 fullName (\"owner/repo\") 与提炼后的研究问题 question".into());
            }
            let html_url = args
                .get("htmlUrl")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("https://github.com/{full}"));
            let desc = args.get("description").and_then(|v| v.as_str()).unwrap_or("");
            let paper_keys: Vec<String> = args
                .get("paperKeys")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let mut evidence = resolve_paper_evidence_items(state, &paper_keys, question);
            let now = now_iso();
            evidence.insert(
                0,
                json!({
                    "id": format!("ev-gh-{}", &Uuid::new_v4().simple().to_string()[..8]),
                    "paperKey": "",
                    "paperTitle": format!("GitHub · {full}"),
                    "origin": "GitHub 开源仓库",
                    "page": Value::Null,
                    "excerpt": format!("{html_url}{}", if desc.is_empty() { String::new() } else { format!(" — {desc}") }),
                    "verifiedAt": now,
                }),
            );

            let idea = json!({
                "id": format!("idea-{}", &Uuid::new_v4().simple().to_string()[..12]),
                "question": question,
                "observation": args.get("observation").and_then(|v| v.as_str()).unwrap_or(desc),
                "hypothesis": args.get("hypothesis").and_then(|v| v.as_str()).unwrap_or(""),
                "method": args.get("method").and_then(|v| v.as_str()).unwrap_or(""),
                "experiment": args.get("experiment").and_then(|v| v.as_str()).unwrap_or(""),
                "status": "Idea",
                "evidence": evidence,
                "createdAt": now,
                "updatedAt": now,
            });
            let mut items = crate::routes::reading::load_idea_items(state);
            items.insert(0, idea.clone());
            crate::routes::reading::save_idea_items_with_source(state, &items, "butler");
            let _ = sync_idea_onto_canvas(state, &idea, None, "butler");
            Ok(json!({
                "ok": true,
                "repo": full,
                "idea": idea,
                "syncedToCanvas": true,
            }))
        }
        _ => Err(format!("未知的 github_explore action: {action}")),
    }
}

fn exec_library_manage(state: &Arc<AppState>, args: &Value) -> Result<Value, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("list_documents")
        .trim();

    match action {
        "list_categories" => {
            let cats = state
                .load_app_state_value("library.categories")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            Ok(json!({ "categories": cats, "total": cats.len() }))
        }
        "create_category" => {
            let name = args
                .get("name")
                .or_else(|| args.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() {
                return Err("create_category 需要提供书架/合集名称 name".into());
            }
            let color = args
                .get("color")
                .and_then(|v| v.as_str())
                .unwrap_or("blue")
                .trim()
                .to_string();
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
                    }
                    updated = true;
                    break;
                }
            }
            if !updated {
                let ord = cats.len() as i64;
                cats.push(json!({
                    "id": format!("shelf-readx-{}", &Uuid::new_v4().simple().to_string()[..24]),
                    "name": name,
                    "color": color,
                    "order": ord,
                }));
            }
            let val = Value::Array(cats.clone());
            state
                .save_app_state_value("library.categories", &val)
                .map_err(|e| e.to_string())?;
            state.publish_sse("library.updated", json!({ "category": name, "updated": updated }));
            Ok(json!({ "ok": true, "name": name, "updated": updated, "categories": cats }))
        }
        "delete_category" => {
            let name = args
                .get("name")
                .or_else(|| args.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() {
                return Err("delete_category 需要提供书架/合集名称 name".into());
            }
            let mut cats = state
                .load_app_state_value("library.categories")
                .ok()
                .flatten()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            let before = cats.len();
            cats.retain(|c| c.get("name").and_then(|v| v.as_str()) != Some(name.as_str()));
            let val = Value::Array(cats.clone());
            state
                .save_app_state_value("library.categories", &val)
                .map_err(|e| e.to_string())?;
            state.publish_sse("library.updated", json!({ "deletedCategory": name }));
            Ok(json!({ "ok": true, "deleted": cats.len() < before, "categories": cats }))
        }
        "update_document" => {
            let key = args
                .get("documentKey")
                .or_else(|| args.get("key"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if key.is_empty() {
                return Err("update_document 需要传入 documentKey".into());
            }
            crate::routes::documents::update_document_fields_in_db(state, &key, args)
                .map(|doc| json!({ "ok": true, "document": doc }))
                .map_err(|(_, msg)| msg)
        }
        "update_document_meta" => {
            let key = args
                .get("documentKey")
                .or_else(|| args.get("key"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if key.is_empty() {
                return Err("update_document_meta 需要传入 documentKey".into());
            }
            let mut map = state
                .load_app_state_value("documents.meta")
                .ok()
                .flatten()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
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
                    if let Some(v) = args.get(field) {
                        if !v.is_null() {
                            obj.insert(field.to_string(), v.clone());
                        }
                    }
                }
                obj.insert("key".into(), json!(key));
                obj.insert("updatedAt".into(), json!(now_iso()));
            }
            let updated = map.get(&key).cloned().unwrap_or_else(|| json!({}));
            state
                .save_app_state_value("documents.meta", &Value::Object(map))
                .map_err(|e| e.to_string())?;
            state.publish_sse("library.updated", json!({ "key": key }));
            Ok(json!({ "ok": true, "meta": updated }))
        }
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
        "import_local" => {
            block_on_async(crate::routes::documents::import_local_paths_into_library(
                state.clone(),
                args,
                None,
            ))?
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
    let mut auto_updated_papers: Vec<String> = Vec::new();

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
            let mut updated_paper_val: Option<Value> = None;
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
                    updated_paper_val = wb_res.get("updatedAcademicPaper").cloned().filter(|v| !v.is_null());
                    next_triage.insert("convertedToWorkbench".into(), json!(true));
                }
            } else if insights.is_peer_review {
                updated_paper_val = sync_mail_decision_to_academic_papers(
                    state,
                    &subject,
                    &body_text,
                    &insights.review_venue,
                );
            }

            if let Some(ref p) = updated_paper_val {
                let p_title = p.get("title").and_then(|v| v.as_str()).unwrap_or("论文");
                let p_status = match p.get("status").and_then(|v| v.as_str()).unwrap_or("") {
                    "accepted" => "已录用 (accepted)",
                    "revision" => "返修中 (revision)",
                    other => other,
                };
                auto_updated_papers.push(format!("《{p_title}》→ {p_status}"));
                next_triage.insert("updatedAcademicPaper".into(), p.clone());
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
        if !auto_updated_papers.is_empty() {
            lines.push(format!(
                "已根据审稿/录用结果自动更新学业看板论文阶段：{}。",
                auto_updated_papers.join("、")
            ));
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
        "autoUpdatedPapers": auto_updated_papers,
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
        // 清理已触发超过 7 天的旧提醒；若历史已触发条数仍过多，仅裁剪最旧记录，保留近期记录
        let cutoff = now - chrono::Duration::days(7);
        reminders.retain(|r| {
            if !r.fired {
                return true;
            }
            DateTime::parse_from_rfc3339(&r.fire_at)
                .map(|dt| dt.with_timezone(&Utc) >= cutoff)
                .unwrap_or(false)
        });
        let fired_count = reminders.iter().filter(|r| r.fired).count();
        if fired_count > 50 {
            let mut to_drop = fired_count - 50;
            reminders.retain(|r| {
                if r.fired && to_drop > 0 {
                    to_drop -= 1;
                    false
                } else {
                    true
                }
            });
        }
        save_reminders(state, &reminders);
    }

    // 每日一次检查：1) 研究待办到期/逾期；2) 培养考核环节预警（T-7d/T-3d/当天/逾期）；3) 已关注顶会阶梯倒计时（T-30/14/7/3/1/0）
    let cfg = load_personal_config(state);
    if !cfg.enabled || !cfg.due_todo_reminder {
        return;
    }
    let today_naive = Local::now().date_naive();
    let today = today_naive.format("%Y-%m-%d").to_string();
    let mut daemon_state = state
        .load_app_state_value(PERSONAL_DAEMON_STATE_KEY)
        .ok()
        .flatten()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let wb = load_workbench_state(state);
    let mut state_dirty = false;

    if daemon_state.get("lastDueDigestDay").and_then(|v| v.as_str()) != Some(today.as_str()) {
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
        state_dirty = true;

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

    // 培养考核环节预警（按里程碑桶去重，支持提前 7 天、3 天、当天及逾期首提）
    let mut notified_reqs: HashSet<String> = daemon_state
        .get("notifiedRequirements")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let mut req_alerts: Vec<String> = Vec::new();
    if let Some(reqs) = wb.get("requirementItems").and_then(|v| v.as_array()) {
        for r in reqs {
            if r.get("done").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            let rid = r.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
            let rtitle = r.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
            let rdue = r.get("due").and_then(|v| v.as_str()).unwrap_or("").trim();
            if rid.is_empty() || rtitle.is_empty() || rdue.is_empty() {
                continue;
            }
            let Ok(due_date) = chrono::NaiveDate::parse_from_str(rdue, "%Y-%m-%d") else {
                continue;
            };
            let days_left = (due_date - today_naive).num_days();
            let bucket = if days_left < 0 {
                Some(("overdue", format!("• 毕业培养环节「{rtitle}」已逾期 {} 天（原定 {rdue}）", -days_left)))
            } else if days_left == 0 {
                Some(("t0", format!("• 毕业培养环节「{rtitle}」今日截止（{rdue}）")))
            } else if days_left <= 3 {
                Some(("t3", format!("• 毕业培养环节「{rtitle}」还剩 {days_left} 天截止（{rdue}）")))
            } else if days_left <= 7 {
                Some(("t7", format!("• 毕业培养环节「{rtitle}」将在 {days_left} 天后截止（{rdue}）")))
            } else {
                None
            };
            if let Some((b_tag, line)) = bucket {
                let dedup_key = format!("{rid}:{rdue}:{b_tag}");
                if notified_reqs.insert(dedup_key) {
                    req_alerts.push(line);
                    state_dirty = true;
                }
            }
        }
    }
    if !req_alerts.is_empty() {
        let mut req_vec: Vec<String> = notified_reqs.into_iter().collect();
        req_vec.sort();
        if req_vec.len() > 200 {
            req_vec.drain(0..(req_vec.len() - 200));
        }
        daemon_state.insert("notifiedRequirements".into(), json!(req_vec));
        push_personal_notification(
            state,
            &format!("培养考核节点提醒（{} 项）", req_alerts.len()),
            &req_alerts.join("\n"),
            "academic_requirement",
            "research",
            true,
        );
    }

    // 已关注置顶顶会的阶梯倒计时预警（T-30d / T-14d / T-7d / T-3d / T-1d / T-0d）
    let mut notified_ddls: HashSet<String> = daemon_state
        .get("notifiedDeadlines")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let mut ddl_alerts: Vec<String> = Vec::new();
    let pinned_confs = crate::conference_deadlines::merged_conference_deadlines(&wb, "", true, false);
    for conf in pinned_confs {
        let cid = conf.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
        let sname = conf.get("shortName").and_then(|v| v.as_str()).unwrap_or("").trim();
        let ddate = conf.get("deadlineDate").and_then(|v| v.as_str()).unwrap_or("").trim();
        let plabel = conf.get("primaryLabel").and_then(|v| v.as_str()).unwrap_or("截稿");
        let tz = conf.get("timezone").and_then(|v| v.as_str()).unwrap_or("AoE");
        if cid.is_empty() || sname.is_empty() || ddate.is_empty() {
            continue;
        }
        let Ok(due_date) = chrono::NaiveDate::parse_from_str(ddate, "%Y-%m-%d") else {
            continue;
        };
        let days_left = (due_date - today_naive).num_days();
        if !(0..=30).contains(&days_left) {
            continue;
        }
        let tier = [0_i64, 1, 3, 7, 14, 30]
            .into_iter()
            .find(|&t| days_left <= t)
            .unwrap_or(30);
        let dedup_key = format!("{cid}:{ddate}:t{tier}");
        if notified_ddls.insert(dedup_key) {
            let desc = if days_left == 0 {
                format!("• 关注顶会「{sname}」（{plabel}）今日截稿（{ddate} {tz}）！")
            } else {
                format!("• 关注顶会「{sname}」（{plabel}）距截稿仅剩 {days_left} 天（{ddate} {tz}），可让灵枢倒排冲刺里程碑")
            };
            ddl_alerts.push(desc);
            state_dirty = true;
        }
    }
    if !ddl_alerts.is_empty() {
        let mut ddl_vec: Vec<String> = notified_ddls.into_iter().collect();
        ddl_vec.sort();
        if ddl_vec.len() > 250 {
            ddl_vec.drain(0..(ddl_vec.len() - 250));
        }
        daemon_state.insert("notifiedDeadlines".into(), json!(ddl_vec));
        push_personal_notification(
            state,
            &format!("顶会截稿阶梯提醒（{} 场）", ddl_alerts.len()),
            &ddl_alerts.join("\n"),
            "conference_deadline",
            "research",
            true,
        );
    }

    if state_dirty {
        let _ = state.save_app_state_value(PERSONAL_DAEMON_STATE_KEY, &Value::Object(daemon_state));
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ServerConfig;
    use std::path::PathBuf;

    fn test_state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "readx-personal-agent-test-{tag}-{}",
            Uuid::new_v4().simple()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let cfg = ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "test-token".into(),
        };
        let state = AppState::open(cfg).expect("open test AppState");
        (state, dir)
    }

    #[test]
    fn normalize_workbench_value_enforces_valid_tab_and_array_defaults() {
        let normalized = normalize_workbench_value(json!({
            "activeTab": "invalid-tab",
            "todos": "not-an-array",
            "translations": [1, 2, 3],
            "programYears": 5
        }));
        assert_eq!(normalized["activeTab"], "daily");
        assert!(normalized["todos"].is_array());
        assert!(normalized["translations"].is_object());
        assert_eq!(normalized["programYears"], 5);

        let ideas = normalize_workbench_value(json!({ "activeTab": "ideas" }));
        assert_eq!(ideas["activeTab"], "ideas");
    }

    #[test]
    fn merge_id_arrays_prefers_client_and_preserves_server_additions() {
        let server = vec![
            json!({ "id": "a", "title": "server-old" }),
            json!({ "id": "b", "title": "server-new" }),
        ];
        let client = vec![
            json!({ "id": "a", "title": "client-edited" }),
            json!({ "id": "c", "title": "client-only" }),
        ];
        let merged = merge_id_arrays(&server, &client);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0]["title"], "client-edited");
        assert_eq!(merged[1]["id"], "c");
        assert_eq!(merged[2]["id"], "b");
    }

    #[test]
    fn is_personal_agent_tool_matches_exact_six_tools() {
        for name in [
            "mail_manage",
            "workbench_manage",
            "github_explore",
            "library_manage",
            "readx_overview",
            "notify_user",
        ] {
            assert!(is_personal_agent_tool(name), "expected {name} to match");
        }
        assert!(!is_personal_agent_tool("run_command"));
        assert!(!is_personal_agent_tool("mcp_call_tool"));
    }

    #[test]
    fn ensure_personal_agent_bot_seeds_butler_idempotently() {
        let (state, dir) = test_state("seed-butler");
        ensure_personal_agent_bot(&state);
        ensure_personal_agent_bot(&state);

        let count: i64 = state
            .db_lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM researchbot_bots WHERE id = ?1",
                params![PERSONAL_BOT_ID],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn workbench_state_and_todo_tool_roundtrip() {
        let (state, dir) = test_state("workbench-tool");
        assert!(!has_saved_workbench_state(&state));

        let (ok, out) = execute_personal_agent_tool(
            &state,
            PERSONAL_BOT_ID,
            "workbench_manage",
            &json!({
                "action": "add_todo",
                "title": "复现 CBCT baseline 实验",
                "priority": "high",
                "due": "2026-12-30"
            }),
        );
        assert!(ok, "add_todo failed: {out}");
        assert!(has_saved_workbench_state(&state));

        let wb = load_workbench_state(&state);
        let todos = wb["todos"].as_array().expect("todos array");
        assert_eq!(todos.len(), 1);
        assert_eq!(todos[0]["title"], "复现 CBCT baseline 实验");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn readx_overview_and_unknown_tool_behavior() {
        let (state, dir) = test_state("overview-tool");
        let (ok, out) = execute_personal_agent_tool(
            &state,
            PERSONAL_BOT_ID,
            "readx_overview",
            &json!({}),
        );
        assert!(ok, "readx_overview failed: {out}");
        let parsed: Value = serde_json::from_str(&out).expect("overview JSON");
        assert!(parsed.is_object());

        let (bad_ok, bad_msg) = execute_personal_agent_tool(
            &state,
            PERSONAL_BOT_ID,
            "nonexistent_tool",
            &json!({}),
        );
        assert!(!bad_ok);
        assert!(bad_msg.contains("未知"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn notify_user_tool_persists_notification() {
        let (state, dir) = test_state("notify-tool");
        let (ok, out) = execute_personal_agent_tool(
            &state,
            PERSONAL_BOT_ID,
            "notify_user",
            &json!({
                "title": "实验完成",
                "body": "PSNR 达到 34.2 dB",
                "level": "info",
                "postToButler": false
            }),
        );
        assert!(ok, "notify_user failed: {out}");

        let list = load_notifications(&state);
        assert!(list.iter().any(|n| n["title"] == "实验完成"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn focus_reminder_schedule_and_cancel_roundtrip() {
        let (state, dir) = test_state("focus-reminder");
        schedule_focus_reminder(&state, "sess-1", 25, "精读论文");
        let reminders = load_reminders(&state);
        assert_eq!(reminders.len(), 1);
        assert!(reminders[0].id.contains("focus"));

        cancel_focus_reminders(&state);
        let after = load_reminders(&state);
        assert!(after.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_and_remove_idea_on_canvas_roundtrip() {
        let (state, dir) = test_state("canvas-idea");
        let idea = json!({
            "id": "idea-cbct-1",
            "title": "稀疏视角扩散重建",
            "hypothesis": "引入跨视角先验降低伪影",
            "status": "exploring",
            "tags": ["CBCT", "Diffusion"]
        });
        let synced = sync_idea_onto_canvas(&state, &idea, None, "test");
        assert!(synced.is_some());

        let board = ensure_canvas_state_loaded(&state);
        let has_idea = board["boards"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|b| b["nodes"].as_array().into_iter().flatten())
            .any(|n| n.pointer("/data/ideaId").and_then(|v| v.as_str()) == Some("idea-cbct-1") || n["ideaId"] == "idea-cbct-1");
        assert!(has_idea, "expected synced idea node in canvas: {board}");

        remove_idea_from_canvas(&state, "idea-cbct-1", "test");
        let board_after = ensure_canvas_state_loaded(&state);
        let still_has = board_after["boards"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|b| b["nodes"].as_array().into_iter().flatten())
            .any(|n| n.pointer("/data/ideaId").and_then(|v| v.as_str()) == Some("idea-cbct-1") || n["ideaId"] == "idea-cbct-1");
        assert!(!still_has);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
