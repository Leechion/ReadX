//! Agent 工具按需发现（`tool_search` / `tool_describe` / `tool_call`）与上下文预算门禁（借鉴 OpenBot `tool-catalog.ts`）。
//!
//! 设计要点：
//! - 将工具分为「直连核心工具（Direct）」与「延迟领域工具（Deferred）」：
//!   每轮只向模型下发核心工具 + 3 个发现工具，大幅降低每轮 Prompt Token 开销；
//! - `tool_search` 按精确名称 > 词匹配 > 描述匹配排序，对最多 3 个高匹配结果直接附带完整 JSON Schema，省去额外一轮 describe；
//! - `tool_describe` 一次最多返回 10 个指定工具的完整 Schema 与使用指引；
//! - `tool_call` 按原名路由到真实执行器（禁止递归调用发现工具）；
//! - `check_agent_context_budget()` 精确统计常驻指令、直连工具 Schema、延迟目录摘要字节数并输出预算状态。

use crate::state::AppState;
use axum::extract::State;
use axum::response::IntoResponse;
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;

pub const DIRECT_SCHEMA_BUDGET_BYTES: usize = 16_000;
pub const DEFERRED_CATALOG_BUDGET_BYTES: usize = 4_000;

#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: &'static str,
    pub category: &'static str,
    pub direct: bool,
    pub summary: &'static str,
    pub guidance: &'static str,
    pub schema: Value,
}

pub fn full_tool_catalog() -> Vec<ToolSpec> {
    vec![
        // ---- Direct Core Tools (always visible) ----
        ToolSpec {
            name: "list_files",
            category: "workspace",
            direct: true,
            summary: "列出课题工作区或远端 SSH 服务器目录文件",
            guidance: "传入可选 subdir；若传入 server（用户已配置的节点名、IP 或 ID）则直接通过 SSH 列出远端服务器目录。",
            schema: json!({ "type": "function", "function": { "name": "list_files", "description": "列出本地课题工作区或远端 SSH 服务器目录文件", "parameters": { "type": "object", "properties": { "subdir": { "type": "string", "description": "本地相对子目录或远端绝对路径" }, "server": { "type": "string", "description": "可选远端服务器节点名、IP 或 ID" } } } } }),
        },
        ToolSpec {
            name: "read_file",
            category: "workspace",
            direct: true,
            summary: "读取本地工作区或远端 SSH 服务器文本文件",
            guidance: "传入 path；若附带 server（已配置的节点名、IP 或 ID）则直接通过 SSH 读取远端文件或训练日志。",
            schema: json!({ "type": "function", "function": { "name": "read_file", "description": "读取本地工作区或远端 SSH 服务器文本/日志文件", "parameters": { "type": "object", "required": ["path"], "properties": { "path": { "type": "string" }, "server": { "type": "string", "description": "可选远端服务器节点名、IP 或 ID" } } } } }),
        },
        ToolSpec {
            name: "write_file",
            category: "workspace",
            direct: true,
            summary: "写入工作区文件（拒绝修改冻结评测区与 Skill 目录）",
            guidance: "禁止写入冻结评测区及 .agents/skills、.claude/skills、skills-lock.json。",
            schema: json!({ "type": "function", "function": { "name": "write_file", "description": "写入工作区文件（拒绝修改冻结评测区与 Skill 目录）", "parameters": { "type": "object", "required": ["path", "content"], "properties": { "path": { "type": "string" }, "content": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "run_terminal",
            category: "workspace",
            direct: true,
            summary: "在本地工作区或指定远端 SSH 服务器执行命令",
            guidance: "传 server（已配置的节点名、IP 或 ID）可直接在对应 GPU 服务器上执行命令（如 nvidia-smi、ps、tail 日志等）。",
            schema: json!({ "type": "function", "function": { "name": "run_terminal", "description": "在本地工作区或指定远端 SSH 服务器执行命令", "parameters": { "type": "object", "required": ["command"], "properties": { "command": { "type": "string" }, "server": { "type": "string", "description": "可选远端服务器节点名、IP 或 ID" }, "cwd": { "type": "string", "description": "可选远端工作目录" } } } } }),
        },
        ToolSpec {
            name: "search_library",
            category: "library",
            direct: true,
            summary: "检索本地 ReadX 文献库论文片段",
            guidance: "全文检索本地 ReadX 文献库并返回 documentKey 与命中页片段。",
            schema: json!({ "type": "function", "function": { "name": "search_library", "description": "全文检索本地 ReadX 文献库论文片段（返回 documentKey、标题与页码摘录）", "parameters": { "type": "object", "required": ["query"], "properties": { "query": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "import_local_papers",
            category: "library",
            direct: true,
            summary: "从本地文件或目录导入 PDF/EPUB/Markdown/TXT 文档到 ReadX 文献库",
            guidance: "传入本机 .pdf/.epub/.md/.txt 文件或目录 path/paths（支持 ~/ 与工作区相对路径），可选 categories/tags。",
            schema: json!({ "type": "function", "function": { "name": "import_local_papers", "description": "从本机文件路径或文件夹将 PDF / EPUB / Markdown / TXT 文档导入 ReadX 文献库（支持 ~/ 展开、目录批量扫描、去重及自动归入指定书架 categories / 标签 tags）", "parameters": { "type": "object", "properties": { "path": { "type": "string", "description": "单个本地 .pdf/.epub/.md/.txt 文件或目录路径" }, "paths": { "type": "array", "items": { "type": "string" }, "description": "多个本地文件或目录路径" }, "recursive": { "type": "boolean", "description": "传入目录时是否递归扫描子目录" }, "categories": { "type": "array", "items": { "type": "string" }, "description": "导入后归入的书架/合集名称（不存在则自动创建）" }, "tags": { "type": "array", "items": { "type": "string" } }, "favorite": { "type": "boolean" }, "title": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "read_library_paper",
            category: "library",
            direct: true,
            summary: "按 documentKey 或标题分页读取 ReadX 文献库论文全文",
            guidance: "传入 documentKey（或标题）及可选 startPage/endPage（单次最多10页）。",
            schema: json!({ "type": "function", "function": { "name": "read_library_paper", "description": "按 documentKey 或论文标题分页读取 ReadX 文献库中已导入论文的书目信息与指定页原文/译文", "parameters": { "type": "object", "required": ["documentKey"], "properties": { "documentKey": { "type": "string", "description": "论文 key（如 doc-...）或标题" }, "startPage": { "type": "integer", "description": "起始页码（从 1 开始，默认 1）" }, "endPage": { "type": "integer", "description": "结束页码（单次最多连续 10 页）" }, "preferTranslated": { "type": "boolean", "description": "存在译文时是否优先返回中文译文" } } } } }),
        },
        ToolSpec {
            name: "read_skill",
            category: "skills",
            direct: true,
            summary: "加载已分配给当前 Bot 的科研 Skill 完整 SKILL.md 工作流",
            guidance: "匹配到科研技能时先调用 read_skill 读取完整规范。",
            schema: json!({ "type": "function", "function": { "name": "read_skill", "description": "加载已分配给当前 Bot 的科研 Skill 完整 SKILL.md 工作流或其 references/scripts 支持文件", "parameters": { "type": "object", "required": ["skill"], "properties": { "skill": { "type": "string" }, "file": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "delegate_work",
            category: "team",
            direct: true,
            summary: "向同群已入群专家智能体委派子任务（未入群成员严禁委派 + 死锁检测）",
            guidance: "仅限向当前群内成员委派子任务，支持可选 idempotencyKey 防重复派发。",
            schema: json!({ "type": "function", "function": { "name": "delegate_work", "description": "向当前课题群已进群的其他专家智能体委派子任务（未入群 Bot 严禁委派，自动 BFS 死锁检测与幂等投递）", "parameters": { "type": "object", "required": ["calleeBotId", "goal"], "properties": { "calleeBotId": { "type": "string" }, "goal": { "type": "string" }, "idempotencyKey": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "update_experiment_plan",
            category: "experiment",
            direct: true,
            summary: "创建或实时更新交互式「实验计划进度卡」（pending / in_progress / completed / error）",
            guidance: "Engineer 依据 plan/experiment_plan.md 拆解 4-7 个具体步骤并在每步开始与完成时调用。",
            schema: json!({
                "type": "function",
                "function": {
                    "name": "update_experiment_plan",
                    "description": "创建或更新会话内的分步实验计划进度卡片（依据 plan/experiment_plan.md 逐步标记 in_progress / completed）",
                    "parameters": {
                        "type": "object",
                        "required": ["steps"],
                        "properties": {
                            "title": { "type": "string", "description": "实验计划标题" },
                            "sourcePath": { "type": "string", "description": "依据的方案路径，如 plan/experiment_plan.md" },
                            "steps": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "required": ["title", "status"],
                                    "properties": {
                                        "id": { "type": "string" },
                                        "title": { "type": "string" },
                                        "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "error"] },
                                        "detail": { "type": "string" }
                                    }
                                }
                            }
                        }
                    }
                }
            }),
        },
        ToolSpec {
            name: "routine_no_update",
            category: "team",
            direct: true,
            summary: "定时巡检或队友同步无新进展时静默结束当前回合",
            guidance: "仅在例行检查/定时任务确认无新变化、无需打扰用户时调用。",
            schema: json!({ "type": "function", "function": { "name": "routine_no_update", "description": "定时巡检或队友同步无新进展时调用，使本回合静默结束（不产生未读噪音与通知）", "parameters": { "type": "object", "properties": { "reason": { "type": "string" } } } } }),
        },
        // ---- Discovery Meta-Tools (always visible) ----
        ToolSpec {
            name: "tool_search",
            category: "discovery",
            direct: true,
            summary: "按关键词检索延迟加载的专业工具（实验、分支、引用、共享SQLite、本地ACP CLI等）",
            guidance: "对前 3 个高匹配工具直接附带完整 Schema，随后用 tool_call 调用。",
            schema: json!({ "type": "function", "function": { "name": "tool_search", "description": "按关键词检索延迟加载的专业工具（如实验执行、worktree、引用核验、共享数据表、ACP CLI）", "parameters": { "type": "object", "properties": { "query": { "type": "string" }, "queries": { "type": "array", "items": { "type": "string" } }, "limit": { "type": "integer" } } } } }),
        },
        ToolSpec {
            name: "tool_describe",
            category: "discovery",
            direct: true,
            summary: "获取最多 10 个专业工具的完整参数 Schema 与使用指引",
            guidance: "传入 names 数组或单个 name。",
            schema: json!({ "type": "function", "function": { "name": "tool_describe", "description": "按工具名获取最多 10 个延迟工具的完整参数 Schema 与指引", "parameters": { "type": "object", "properties": { "name": { "type": "string" }, "names": { "type": "array", "items": { "type": "string" } } } } } }),
        },
        ToolSpec {
            name: "tool_call",
            category: "discovery",
            direct: true,
            summary: "调用通过 tool_search / tool_describe 发现的专业工具",
            guidance: "传入 { name, arguments } 执行目标延迟工具。",
            schema: json!({ "type": "function", "function": { "name": "tool_call", "description": "执行通过 tool_search / tool_describe 发现的专业工具", "parameters": { "type": "object", "required": ["name"], "properties": { "name": { "type": "string" }, "tool": { "type": "string" }, "arguments": { "type": "object" } } } } }),
        },
        ToolSpec {
            name: "readx_list_actions",
            category: "readx",
            direct: true,
            summary: "检索 ReadX 全软件可执行操作接口（书架合集、论文、翻译、批注、术语、闪卡、画布、LaTeX、审稿、工作台、邮箱、GitHub、MCP、Skill、自动化等）",
            guidance: "任何涉及 ReadX 功能或操作的问题，先调用 readx_list_actions 查询对应 actionId 与参数，绝不凭猜测断言无此功能。",
            schema: json!({ "type": "function", "function": { "name": "readx_list_actions", "description": "检索 ReadX 全软件所有可执行操作接口（覆盖书库/书架合集/标签/翻译/OCR、精读批注/术语/闪卡/灵感画布/复现、公式推导/证据矩阵/PPT/播客、LaTeX/模拟审稿/Rebuttal、学术检索/Zotero、工作台/GitHub、邮箱、Lab/Skills/MCP、Cua桌面感知与无焦点操控、自动化规则与设置）。支持中英文关键词、domain 过滤或空查询看全域总览。", "parameters": { "type": "object", "properties": { "query": { "type": "string", "description": "中英文关键词，如 书架、合集、翻译、批注、术语、LaTeX、审稿、MCP、Cua、桌面" }, "domain": { "type": "string", "enum": ["library", "reading", "intelligence", "latex", "scholar", "zotero", "books", "workbench", "github", "mail", "lab", "skills", "mcp", "cua", "automation", "sync", "settings", "system"] }, "limit": { "type": "integer" } } } } }),
        },
        ToolSpec {
            name: "readx_execute_action",
            category: "readx",
            direct: true,
            summary: "执行任意 ReadX 产品功能接口（通过 actionId 或 /v1/* 路径直调真实后端并自动刷新界面）",
            guidance: "传入 actionId（来自 readx_list_actions）或 method+path，附带 pathParams/query/body；删除/外发类操作需用户确认后传 confirm: true。",
            schema: json!({ "type": "function", "function": { "name": "readx_execute_action", "description": "统一执行 ReadX 任意业务操作接口（支持按 actionId 执行，也支持直接传 method + path 调用任意 /v1/* 内部接口），写操作自动实时同步桌面界面。删除、清空回收站、外发邮件等高风险操作需先向用户确认后再传 confirm: true。", "parameters": { "type": "object", "properties": { "actionId": { "type": "string", "description": "动作 ID，如 library.categories.upsert / library.documents.meta.patch" }, "method": { "type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"] }, "path": { "type": "string", "description": "可选，直调 /v1/* 内部路径，如 /categories 或 /documents/{key}/meta" }, "pathParams": { "type": "object", "description": "替换路径中的 {key}/{id}/{name} 参数" }, "query": { "type": "object", "description": "URL 查询参数键值对" }, "body": { "type": "object", "description": "JSON 请求体" }, "confirm": { "type": "boolean", "description": "破坏性/外发类操作需用户同意后设为 true" } } } } }),
        },
        // ---- Deferred Domain Tools (discovered on demand) ----
        ToolSpec {
            name: "git_diff",
            category: "experiment",
            direct: false,
            summary: "查看工作区 Git 变更统计与冻结区 SHA-256 完整性",
            guidance: "核对代码改动和评测基准未被篡改。",
            schema: json!({ "type": "function", "function": { "name": "git_diff", "description": "查看工作区 Git 变更统计与冻结区 SHA-256 完整性", "parameters": { "type": "object", "properties": {} } } }),
        },
        ToolSpec {
            name: "ensure_worktree",
            category: "experiment",
            direct: false,
            summary: "为实验分支创建隔离 Git worktree 并锁定冻结评测区为只读",
            guidance: "新实验分支开始前调用。",
            schema: json!({ "type": "function", "function": { "name": "ensure_worktree", "description": "为实验分支创建隔离 Git worktree 并锁定冻结评测区为只读", "parameters": { "type": "object", "required": ["branch"], "properties": { "branch": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "run_experiment",
            category: "experiment",
            direct: false,
            summary: "零 Token 执行训练/评测命令（OOM 自动折半 batch 重试并提取实测指标）",
            guidance: "用于真实训练与评测记录。",
            schema: json!({ "type": "function", "function": { "name": "run_experiment", "description": "零 Token 执行训练/评测命令（自动 OOM 折半 batch 重试并提取真实性能指标）", "parameters": { "type": "object", "required": ["command"], "properties": { "command": { "type": "string" }, "branch": { "type": "string" }, "roleTag": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "veto_branch",
            category: "experiment",
            direct: false,
            summary: "Critic 审核实验分支（approved / vetoed）",
            guidance: "发现作弊或评测异常时一票否决。",
            schema: json!({ "type": "function", "function": { "name": "veto_branch", "description": "Critic 审核实验分支（approved 通过 / vetoed 一票否决）", "parameters": { "type": "object", "required": ["branch"], "properties": { "branch": { "type": "string" }, "status": { "type": "string" }, "reason": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "propose_innovation_ideas",
            category: "research",
            direct: false,
            summary: "登记或更新候选创新点评分并同步 plan/innovation_candidates.md",
            guidance: "传入 ideas 数组。",
            schema: json!({ "type": "function", "function": { "name": "propose_innovation_ideas", "description": "登记或更新候选创新点评分并同步 plan/innovation_candidates.md", "parameters": { "type": "object", "required": ["ideas"], "properties": { "ideas": { "type": "array", "items": { "type": "object" } } } } } }),
        },
        ToolSpec {
            name: "register_verified_citation",
            category: "research",
            direct: false,
            summary: "登记核验通过的文献引用到白名单与 survey/references.bib",
            guidance: "写论文前先登记已核验的真实 BibTeX 引用。",
            schema: json!({ "type": "function", "function": { "name": "register_verified_citation", "description": "登记核验通过的文献引用到白名单与 survey/references.bib", "parameters": { "type": "object", "required": ["citeKey", "title"], "properties": { "citeKey": { "type": "string" }, "title": { "type": "string" }, "authors": { "type": "string" }, "year": { "type": "integer" }, "venue": { "type": "string" }, "doi": { "type": "string" }, "bibtex": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "verify_manuscript_grounding",
            category: "research",
            direct: false,
            summary: "运行论文初稿防幻觉双闸门核验（引用白名单 + 实测账本数值对齐）",
            guidance: "论文成稿或修改数据后调用。",
            schema: json!({ "type": "function", "function": { "name": "verify_manuscript_grounding", "description": "运行论文初稿防幻觉双闸门核验（引用白名单 + 实测账本数值对齐）", "parameters": { "type": "object", "properties": {} } } }),
        },
        ToolSpec {
            name: "list_agent_tables",
            category: "agent_data",
            direct: false,
            summary: "列出共享 SQLite 数据沙箱（agent-data.db）中的所有表、建表者与行数",
            guidance: "所有 Agent 共享同一个命名空间，可跨表 JOIN。",
            schema: json!({ "type": "function", "function": { "name": "list_agent_tables", "description": "列出共享 SQLite 数据沙箱（agent-data.db）中的全部表、建表者与 DDL", "parameters": { "type": "object", "properties": {} } } }),
        },
        ToolSpec {
            name: "query_agent_data",
            category: "agent_data",
            direct: false,
            summary: "在共享 SQLite 数据沙箱执行只读 SELECT 查询（500行/32KB分页）",
            guidance: "结果截断时保持固定 ORDER BY 并增加 OFFSET 翻页。",
            schema: json!({ "type": "function", "function": { "name": "query_agent_data", "description": "在共享 SQLite 数据沙箱（agent-data.db）中执行只读 SELECT 查询（强制 500 行 / 32KB 分页）", "parameters": { "type": "object", "required": ["sql"], "properties": { "sql": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "exec_agent_data",
            category: "agent_data",
            direct: false,
            summary: "在共享 SQLite 数据沙箱建表、写入或修改自己创建的表",
            guidance: "仅建表者可执行 ALTER/DROP TABLE，适合存放对比实验与文献指标。",
            schema: json!({ "type": "function", "function": { "name": "exec_agent_data", "description": "在共享 SQLite 数据沙箱（agent-data.db）执行 CREATE/INSERT/UPDATE/DELETE/ALTER/DROP（表级所有权保护）", "parameters": { "type": "object", "required": ["sql"], "properties": { "sql": { "type": "string" }, "description": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "acp_run_cli",
            category: "acp",
            direct: false,
            summary: "调用本机已安装的外部 Coding Agent CLI（claude / codex / gemini / opencode）",
            guidance: "在当前工作区执行外部 CLI 并将结果返回当前会话。",
            schema: json!({ "type": "function", "function": { "name": "acp_run_cli", "description": "通过统一 ACP 驱动调用本机已安装的外部 CLI（claude / codex / gemini / opencode / cline / kimi）", "parameters": { "type": "object", "required": ["driver", "prompt"], "properties": { "driver": { "type": "string" }, "prompt": { "type": "string" }, "timeoutSecs": { "type": "integer" } } } } }),
        },
        ToolSpec {
            name: "mail_manage",
            category: "personal",
            direct: false,
            summary: "管理邮箱与学术邮件（同步收件箱、识别arXiv/审稿意见、PDF一键入文献库、一键转工作台待办、起草发信）",
            guidance: "action 支持 list_accounts / sync / list_messages / read_message / import_to_library / to_workbench / mark_read / send_mail。",
            schema: json!({ "type": "function", "function": { "name": "mail_manage", "description": "管理已接入邮箱与学术邮件：同步邮件、筛选检索、读取正文与arXiv/审稿洞察、PDF附件或arXiv一键导入文献库、一键转研究工作台待办、以及确认后发信", "parameters": { "type": "object", "required": ["action"], "properties": { "action": { "type": "string", "enum": ["list_accounts", "sync", "list_messages", "read_message", "import_to_library", "to_workbench", "mark_read", "send_mail"] }, "accountId": { "type": "string" }, "messageId": { "type": "string" }, "unreadOnly": { "type": "boolean" }, "query": { "type": "string" }, "limit": { "type": "integer" }, "attachmentIndex": { "type": "integer" }, "allPdf": { "type": "boolean" }, "arxivIds": { "type": "array", "items": { "type": "string" } }, "urls": { "type": "array", "items": { "type": "string" } }, "customTitle": { "type": "string" }, "priority": { "type": "string" }, "due": { "type": "string" }, "includeDeadline": { "type": "boolean" }, "to": { "type": "array", "items": { "type": "string" } }, "subject": { "type": "string" }, "bodyText": { "type": "string" }, "confirmSend": { "type": "boolean" } } } } }),
        },
        ToolSpec {
            name: "cua_driver",
            category: "personal",
            direct: false,
            summary: "基于 GitHub trycua/cua (cua-driver) 无焦点捕获桌面科研窗口（浏览器/OpenReview/WandB/Zotero/Overleaf/IDE/终端）并在后台静默操控外部应用与浏览器 CDP",
            guidance: "action 支持 status / doctor / install / stop / list_apps / list_windows / research_capture / inspect_window / inspect_desktop / act。科研场景优先调用 list_windows 或 research_capture 无焦点读取窗口 UIA 树与截图；需交互时用 act + tool(click/type_text/set_value/press_key/scroll/launch_app/run_steps/browser_prepare/get_browser_state/browser_cdp/verify_state/clipboard_read/clipboard_write) 与 params，不抢用户鼠键焦点。",
            schema: json!({
                "type": "function",
                "function": {
                    "name": "cua_driver",
                    "description": "调用 GitHub 官方 trycua/cua (cua-driver) 跨平台无焦点桌面驱动：检查状态或一键安装、枚举科研桌面窗口、一键捕获后台浏览器/OpenReview/WandB/Zotero/Overleaf/IDE/终端的 UIA 控件树与截图（research_capture），或通过 element_token / 浏览器 CDP 在后台静默点击、输入、批量执行步骤而不抢占用户鼠标和焦点。",
                    "parameters": {
                        "type": "object",
                        "required": ["action"],
                        "properties": {
                            "action": {
                                "type": "string",
                                "enum": [
                                    "status", "doctor", "install", "stop",
                                    "list_apps", "list_windows", "research_capture",
                                    "inspect_window", "inspect_desktop", "act"
                                ]
                            },
                            "pid": { "type": "integer", "description": "目标窗口进程 PID（可选，research_capture 留空时自动挑选最相关科研窗口）" },
                            "windowId": { "type": "integer", "description": "目标窗口 HWND/window_id（来自 list_windows）" },
                            "query": { "type": "string", "description": "筛选无障碍树控件的关键词（如 Submit / Review / Loss）" },
                            "includeScreenshot": { "type": "boolean", "description": "是否同时保存窗口截图（默认 true）" },
                            "maxElements": { "type": "integer", "description": "返回最大控件数（默认 220）" },
                            "tool": {
                                "type": "string",
                                "description": "action=act 时调用的 cua-driver 工具名（click / type_text / set_value / press_key / scroll / drag / invoke_menu / launch_app / bring_to_front / run_steps / verify_state / browser_prepare / get_browser_state / browser_cdp / clipboard_read / clipboard_write / kill_app）"
                            },
                            "params": {
                                "type": "object",
                                "description": "传给 cua-driver 工具的 JSON 参数对象（如 {\"pid\":123,\"element_token\":\"s1:12\"}）"
                            },
                            "confirm": { "type": "boolean", "description": "高危操作（如 kill_app）需用户确认后传 true" }
                        }
                    }
                }
            }),
        },
        ToolSpec {
            name: "workbench_manage",
            category: "personal",
            direct: false,
            summary: "管理研究工作台全模块（待办、实时番茄钟与周报、学业培养考核与论文档案、顶会置顶与倒排计划、研究想法与空间画布、一键立项建课题群）",
            guidance: "action 支持 get_summary / list_todos / add_todo / complete_todo / update_todo / delete_todo / start_focus / pause_focus / finish_focus / add_log / list_logs / weekly_report / list_papers / upsert_paper / delete_paper / list_requirements / upsert_requirement / complete_requirement / delete_requirement / update_degree_settings / list_deadlines / add_deadline / pin_deadline / delete_deadline / plan_for_deadline / list_ideas / add_idea / update_idea / delete_idea / canvas_add_note / promote_idea_to_lab_group / list_saved_github。",
            schema: json!({
                "type": "function",
                "function": {
                    "name": "workbench_manage",
                    "description": "读写研究工作台全部子模块：研究待办、实时专注计时器(start_focus/pause_focus/finish_focus)与组会周报(weekly_report)、学业培养周期与毕业考核清单(requirementItems)/发表论文、顶会截稿置顶与里程碑倒排(plan_for_deadline)、研究想法与空间画布(idea_canvas)以及一键拉起 ReadX Lab 课题群(promote_idea_to_lab_group)",
                    "parameters": {
                        "type": "object",
                        "required": ["action"],
                        "properties": {
                            "action": {
                                "type": "string",
                                "enum": [
                                    "get_summary", "list_todos", "add_todo", "complete_todo", "update_todo", "delete_todo",
                                    "start_focus", "pause_focus", "finish_focus", "add_log", "list_logs", "weekly_report",
                                    "list_papers", "upsert_paper", "delete_paper",
                                    "list_requirements", "upsert_requirement", "complete_requirement", "delete_requirement", "update_degree_settings",
                                    "list_deadlines", "add_deadline", "pin_deadline", "delete_deadline", "plan_for_deadline",
                                    "list_ideas", "add_idea", "update_idea", "delete_idea", "canvas_add_note", "promote_idea_to_lab_group",
                                    "list_saved_github",
                                    "list_experiments", "get_experiment", "upsert_experiment", "delete_experiment", "sync_experiments"
                                ]
                            },
                            "query": { "type": "string" },
                            "pinnedOnly": { "type": "boolean" },
                            "includePassed": { "type": "boolean" },
                            "todoId": { "type": "string" },
                            "title": { "type": "string" },
                            "newTitle": { "type": "string" },
                            "priority": { "type": "string", "enum": ["high", "medium", "low"] },
                            "due": { "type": "string" },
                            "notes": { "type": "string" },
                            "done": { "type": "boolean" },
                            "includeDone": { "type": "boolean" },
                            "mode": { "type": "string", "enum": ["countdown", "stopwatch"] },
                            "minutes": { "type": "integer" },
                            "markTodoDone": { "type": "boolean" },
                            "days": { "type": "integer" },
                            "text": { "type": "string" },
                            "paperId": { "type": "string" },
                            "venue": { "type": "string" },
                            "year": { "type": "string" },
                            "role": { "type": "string" },
                            "status": { "type": "string" },
                            "requirementId": { "type": "string" },
                            "enrollment": { "type": "string" },
                            "programYears": { "type": "number" },
                            "publicationTarget": { "type": "integer" },
                            "publicationBaseline": { "type": "integer" },
                            "deadlineId": { "type": "string" },
                            "pinned": { "type": "boolean" },
                            "shortName": { "type": "string" },
                            "deadlineDate": { "type": "string" },
                            "primaryLabel": { "type": "string" },
                            "paperTitle": { "type": "string" },
                            "ideaId": { "type": "string" },
                            "question": { "type": "string" },
                            "observation": { "type": "string" },
                            "hypothesis": { "type": "string" },
                            "method": { "type": "string" },
                            "experiment": { "type": "string" },
                            "paperKeys": { "type": "array", "items": { "type": "string" } },
                            "regionTitle": { "type": "string" },
                            "noteContent": { "type": "string" },
                            "color": { "type": "string" },
                            "sourceNodeId": { "type": "string" },
                            "targetNodeId": { "type": "string" },
                            "edgeLabel": { "type": "string" },
                            "members": { "type": "array", "items": { "type": "string" } },
                            "autoStart": { "type": "boolean" },
                            "experimentId": { "type": "string" },
                            "project": { "type": "string" },
                            "server": { "type": "string", "description": "服务器筛选或同步目标：节点名 / IP / all" },
                            "remotePath": { "type": "string" },
                            "summary": { "type": "string" },
                            "bodyMd": { "type": "string" }
                        }
                    }
                }
            }),
        },
        ToolSpec {
            name: "github_explore",
            category: "personal",
            direct: false,
            summary: "探索与深读 GitHub 刷刷开源仓库（按方向/关键词检索榜单、读取仓库 README 全文、收藏仓库、评估并一键转化为研究工作台想法与画布卡片）",
            guidance: "action 支持 search_feed / read_readme / list_saved / save_repo / repo_to_idea。",
            schema: json!({
                "type": "function",
                "function": {
                    "name": "github_explore",
                    "description": "探索 GitHub 刷刷开源项目：检索最新高星/特定方向开源仓库、拉取指定仓库完整 README 进行方法/Baseline 评估、加入工作台收藏夹、或将开源项目一键沉淀为带证据链的研究想法(ResearchIdea)并落入空间画布",
                    "parameters": {
                        "type": "object",
                        "required": ["action"],
                        "properties": {
                            "action": { "type": "string", "enum": ["search_feed", "read_readme", "list_saved", "save_repo", "repo_to_idea"] },
                            "category": { "type": "string", "enum": ["discover", "ai", "cv", "rust", "python", "tools", "skills"] },
                            "query": { "type": "string" },
                            "window": { "type": "string", "enum": ["week", "month", "year", "all"] },
                            "page": { "type": "integer" },
                            "refresh": { "type": "boolean" },
                            "fullName": { "type": "string", "description": "owner/repo 格式，例如 huggingface/transformers" },
                            "owner": { "type": "string" },
                            "repo": { "type": "string" },
                            "branch": { "type": "string" },
                            "description": { "type": "string" },
                            "htmlUrl": { "type": "string" },
                            "language": { "type": "string" },
                            "stars": { "type": "integer" },
                            "topics": { "type": "array", "items": { "type": "string" } },
                            "question": { "type": "string" },
                            "observation": { "type": "string" },
                            "hypothesis": { "type": "string" },
                            "method": { "type": "string" },
                            "experiment": { "type": "string" },
                            "paperKeys": { "type": "array", "items": { "type": "string" } }
                        }
                    }
                }
            }),
        },
        ToolSpec {
            name: "library_manage",
            category: "personal",
            direct: false,
            summary: "管理 ReadX 文献库、书架合集、书目信息与批注（本地PDF/目录导入、arXiv导入、书架增删改、书目修改、检索、批注）",
            guidance: "action 支持 import_local / import_url_or_arxiv / update_document / list_categories / create_category / delete_category / update_document_meta / list_documents / search / get_document / update_status / list_annotations / add_annotation。",
            schema: json!({ "type": "function", "function": { "name": "library_manage", "description": "跨模块管理 ReadX 文献库与书架合集：从本地文件或文件夹导入 PDF/EPUB/Markdown/TXT 文档(import_local)、通过 arXiv ID / PDF URL 导入论文、修改作者/年份/标题/会议/DOI、管理书架分类、加入书架/标签/收藏、全文检索、查看元数据与管理批注", "parameters": { "type": "object", "required": ["action"], "properties": { "action": { "type": "string", "enum": ["import_local", "import_url_or_arxiv", "update_document", "list_categories", "create_category", "delete_category", "update_document_meta", "list_documents", "search", "get_document", "update_status", "list_annotations", "add_annotation"] }, "path": { "type": "string", "description": "import_local 时的本地 .pdf/.epub/.md/.txt 文件或目录路径" }, "paths": { "type": "array", "items": { "type": "string" }, "description": "import_local 时的批量本地路径" }, "recursive": { "type": "boolean" }, "documentKey": { "type": "string" }, "title": { "type": "string" }, "translatedTitle": { "type": "string" }, "authors": { "type": "array", "items": { "type": "string" }, "description": "作者列表" }, "year": { "type": "integer", "description": "发表年份" }, "venue": { "type": "string", "description": "发表会议或期刊" }, "doi": { "type": "string" }, "url": { "type": "string" }, "name": { "type": "string", "description": "书架/合集名称" }, "color": { "type": "string", "description": "书架颜色（slate/blue/emerald/amber/rose/violet）" }, "categories": { "type": "array", "items": { "type": "string" }, "description": "论文所属书架/合集名称列表" }, "tags": { "type": "array", "items": { "type": "string" }, "description": "论文标签列表" }, "favorite": { "type": "boolean" }, "deleted": { "type": "boolean" }, "query": { "type": "string" }, "status": { "type": "string" }, "limit": { "type": "integer" }, "page": { "type": "integer" }, "quote": { "type": "string" }, "note": { "type": "string" }, "input": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "readx_overview",
            category: "personal",
            direct: false,
            summary: "全域总览与定时任务管理（汇总文献/未读邮件/待办/LaTeX项目/科研课题群进度，增删周期性巡检计划）",
            guidance: "action 支持 dashboard / latex_projects / lab_groups / list_schedules / create_schedule / delete_schedule。",
            schema: json!({ "type": "function", "function": { "name": "readx_overview", "description": "获取 ReadX 全域仪表盘、LaTeX 论文编译状态、ReadX Lab 课题群进度，以及创建或删除周期性后台巡检任务", "parameters": { "type": "object", "required": ["action"], "properties": { "action": { "type": "string", "enum": ["dashboard", "latex_projects", "lab_groups", "list_schedules", "create_schedule", "delete_schedule"] }, "title": { "type": "string" }, "prompt": { "type": "string" }, "intervalSec": { "type": "integer" }, "targetKind": { "type": "string" }, "targetId": { "type": "string" }, "scheduleId": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "server_manage",
            category: "personal",
            direct: false,
            summary: "管理并访问用户配置的远程 SSH GPU 服务器（查看/添加/从 ssh config 导入节点、探测 GPU、查进程、读日志、执行命令）",
            guidance: "先调 list_servers 发现用户已配置节点；未配置时可调 import_ssh_config 或 add_server；随后用 probe_all / active_jobs / list_dir / read_file / exec 操控。",
            schema: json!({
                "type": "function",
                "function": {
                    "name": "server_manage",
                    "description": "管理与巡检用户配置的远程 SSH GPU 服务器：列举/添加服务器、从本机 ~/.ssh/config 发现并导入节点、实时采集 GPU/CPU/内存/磁盘状态、查看训练进程、浏览目录、读取日志或执行命令。",
                    "parameters": {
                        "type": "object",
                        "required": ["action"],
                        "properties": {
                            "action": {
                                "type": "string",
                                "enum": ["list_servers", "import_ssh_config", "add_server", "probe", "probe_all", "active_jobs", "list_dir", "read_file", "exec"]
                            },
                            "server": { "type": "string", "description": "节点 ID、名称、IP 或 'all'" },
                            "name": { "type": "string", "description": "add_server 时的节点别名" },
                            "host": { "type": "string", "description": "add_server 时的服务器 IP 或域名" },
                            "port": { "type": "integer", "description": "SSH 端口（默认 22）" },
                            "sshUser": { "type": "string", "description": "SSH 登录用户名" },
                            "authRef": { "type": "string", "description": "可选 SSH 私钥路径（如 ~/.ssh/id_ed25519）" },
                            "proxyJump": { "type": "string", "description": "可选跳板机地址" },
                            "experimentRoots": { "type": "array", "items": { "type": "string" }, "description": "实验扫描根目录列表" },
                            "autoSave": { "type": "boolean", "description": "import_ssh_config 时是否直接导入所有未添加主机" },
                            "path": { "type": "string", "description": "远端目录或文件绝对路径" },
                            "command": { "type": "string", "description": "action=exec 时要执行的 Shell 命令" },
                            "cwd": { "type": "string", "description": "可选工作目录" },
                            "tailLines": { "type": "integer", "description": "读取日志末尾行数" },
                            "maxChars": { "type": "integer" }
                        }
                    }
                }
            }),
        },
        ToolSpec {
            name: "notify_user",
            category: "personal",
            direct: false,
            summary: "发送即时桌面通知与灵动岛提醒，或设置未来指定分钟/时间点的后台定时提醒",
            guidance: "传 message 立即提醒；若附带 delayMinutes 或 remindAt (RFC3339) 则安排后台准点弹窗提醒。",
            schema: json!({ "type": "function", "function": { "name": "notify_user", "description": "向用户发送系统原生通知与桌面灵动岛提醒（即使关闭主窗口在后台驻留也可准点触发）", "parameters": { "type": "object", "required": ["message"], "properties": { "title": { "type": "string" }, "message": { "type": "string" }, "delayMinutes": { "type": "integer" }, "remindAt": { "type": "string" }, "targetScreen": { "type": "string", "enum": ["lab", "mail", "research", "library", "latex"] } } } } }),
        },
        ToolSpec {
            name: "mcp_list_tools",
            category: "mcp",
            direct: false,
            summary: "列出 ReadX Lab 已启用的外部 MCP 服务器及其已发现的工具列表与参数 Schema",
            guidance: "调用外部 MCP 工具前先调用 mcp_list_tools 获取 serverId、tool 名与参数定义。",
            schema: json!({ "type": "function", "function": { "name": "mcp_list_tools", "description": "列出 ReadX Lab 已启用的 MCP 服务器及其提供的工具清单", "parameters": { "type": "object", "properties": { "serverId": { "type": "string", "description": "可选，按服务器 ID 或名称过滤" } } } } }),
        },
        ToolSpec {
            name: "mcp_call_tool",
            category: "mcp",
            direct: false,
            summary: "调用 ReadX Lab 已配置的外部 MCP（Model Context Protocol）服务器上的指定工具",
            guidance: "传入 serverId（或服务器名称）、tool 名称和 arguments JSON 对象执行外部 MCP 工具。",
            schema: json!({ "type": "function", "function": { "name": "mcp_call_tool", "description": "通过 MCP 协议（stdio 或 Streamable HTTP）调用指定 MCP 服务器上的工具", "parameters": { "type": "object", "required": ["serverId", "tool"], "properties": { "serverId": { "type": "string", "description": "MCP 服务器 ID 或名称" }, "tool": { "type": "string", "description": "要调用的工具名称" }, "arguments": { "type": "object", "description": "传给 MCP 工具的参数对象" } } } } }),
        },
        ToolSpec {
            name: "mcp_list_resources",
            category: "mcp",
            direct: false,
            summary: "列出当前角色已授权的外部 MCP 服务器所暴露的文档与数据资源（resources/list）",
            guidance: "需要读取外部 MCP 服务器提供的数据集、文档或上下文资源时先调用 mcp_list_resources 获取 uri。",
            schema: json!({ "type": "function", "function": { "name": "mcp_list_resources", "description": "列出当前角色可访问的外部 MCP Resources 清单", "parameters": { "type": "object", "properties": { "serverId": { "type": "string", "description": "可选，按服务器 ID 或名称过滤" } } } } }),
        },
        ToolSpec {
            name: "mcp_read_resource",
            category: "mcp",
            direct: false,
            summary: "通过 MCP 协议读取指定服务器上的资源内容（resources/read）",
            guidance: "传入 serverId 和 uri 读取外部 MCP 服务器暴露的资源正文。",
            schema: json!({ "type": "function", "function": { "name": "mcp_read_resource", "description": "读取指定 MCP 服务器的资源 URI 内容", "parameters": { "type": "object", "required": ["serverId", "uri"], "properties": { "serverId": { "type": "string", "description": "MCP 服务器 ID 或名称" }, "uri": { "type": "string", "description": "要读取的资源 URI" } } } } }),
        },
    ]
}

/// 返回每轮默认下发给模型的工具定义（仅直连工具 + 3 个发现工具）。
pub fn direct_tool_definitions() -> Vec<Value> {
    full_tool_catalog()
        .into_iter()
        .filter(|t| t.direct)
        .map(|t| t.schema)
        .collect()
}

/// 按精确工具名返回对应工具的 Function Calling Schema（用于斜杠命令等场景按需提前注入）。
pub fn tool_definition_by_name(name: &str) -> Option<Value> {
    full_tool_catalog()
        .into_iter()
        .find(|t| t.name == name)
        .map(|t| t.schema)
}

/// 生成附带在 System Prompt 里的精简延迟工具目录索引（仅名称+一句话，不含 Schema）。
pub fn deferred_catalog_prompt_summary() -> String {
    let mut out = String::from(
        "\n\n[按需工具目录] 以下专业工具默认延迟加载，需要时请调用 `tool_search` / `tool_describe` 后用 `tool_call` 执行：\n",
    );
    for t in full_tool_catalog().into_iter().filter(|t| !t.direct) {
        out.push_str(&format!("- `{}` ({}): {}\n", t.name, t.category, t.summary));
    }
    out
}

pub fn execute_tool_search(args: &Value) -> (bool, String) {
    let mut queries: Vec<String> = Vec::new();
    if let Some(q) = args.get("query").and_then(|v| v.as_str()) {
        if !q.trim().is_empty() {
            queries.push(q.trim().to_ascii_lowercase());
        }
    }
    if let Some(arr) = args.get("queries").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                if !s.trim().is_empty() {
                    queries.push(s.trim().to_ascii_lowercase());
                }
            }
        }
    }
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(5)
        .clamp(1, 10) as usize;

    let catalog: Vec<ToolSpec> = full_tool_catalog()
        .into_iter()
        .filter(|t| !t.direct)
        .collect();

    let mut scored: Vec<(i32, bool, ToolSpec)> = catalog
        .into_iter()
        .filter_map(|t| {
            if queries.is_empty() {
                return Some((1, false, t));
            }
            let name_l = t.name.to_ascii_lowercase();
            let cat_l = t.category.to_ascii_lowercase();
            let sum_l = t.summary.to_ascii_lowercase();
            let mut best = 0i32;
            let mut strong = false;
            for q in &queries {
                if name_l == *q {
                    best = best.max(100);
                    strong = true;
                } else if name_l.contains(q.as_str()) {
                    best = best.max(60);
                    strong = true;
                } else {
                    let words: Vec<&str> = q.split(|c: char| !c.is_alphanumeric() && c != '_').filter(|w| !w.is_empty()).collect();
                    let name_parts: Vec<&str> = name_l.split('_').collect();
                    if !words.is_empty() && name_parts.iter().all(|p| words.iter().any(|w| w.contains(p) || p.contains(w))) {
                        best = best.max(50);
                        strong = true;
                    } else if words.iter().any(|w| name_l.contains(w) || sum_l.contains(w) || cat_l.contains(w)) {
                        best = best.max(20);
                    }
                }
            }
            if best > 0 { Some((best, strong, t)) } else { None }
        })
        .collect();

    scored.sort_by(|a, b| b.0.cmp(&a.0));
    scored.truncate(limit);

    let mut strong_budget = 3usize;
    let items: Vec<Value> = scored
        .into_iter()
        .map(|(_, strong, t)| {
            if strong && strong_budget > 0 {
                strong_budget -= 1;
                json!({
                    "name": t.name,
                    "category": t.category,
                    "summary": t.summary,
                    "guidance": t.guidance,
                    "schema": t.schema,
                    "invoke": format!("使用 tool_call({{\"name\": \"{}\", \"arguments\": {{...}}}})", t.name),
                })
            } else {
                json!({
                    "name": t.name,
                    "category": t.category,
                    "summary": t.summary,
                })
            }
        })
        .collect();

    (
        true,
        serde_json::to_string_pretty(&json!({
            "note": "以上为延迟工具，请使用 tool_call({\"name\": \"...\", \"arguments\": {...}}) 调用。",
            "matches": items,
            "total": items.len(),
        }))
        .unwrap_or_else(|_| "{}".into()),
    )
}

pub fn execute_tool_describe(args: &Value) -> (bool, String) {
    let mut names: Vec<String> = Vec::new();
    if let Some(n) = args.get("name").and_then(|v| v.as_str()) {
        if !n.trim().is_empty() {
            names.push(n.trim().to_string());
        }
    }
    if let Some(arr) = args.get("names").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                if !s.trim().is_empty() {
                    names.push(s.trim().to_string());
                }
            }
        }
    }
    names.truncate(10);
    let catalog = full_tool_catalog();
    let mut found = Vec::new();
    for target in &names {
        if let Some(spec) = catalog.iter().find(|t| t.name.eq_ignore_ascii_case(target)) {
            found.push(json!({
                "name": spec.name,
                "category": spec.category,
                "summary": spec.summary,
                "guidance": spec.guidance,
                "schema": spec.schema,
            }));
        }
    }
    (
        true,
        serde_json::to_string_pretty(&json!({
            "note": "调用延迟工具请使用 tool_call({\"name\": \"...\", \"arguments\": {...}})。",
            "tools": found,
        }))
        .unwrap_or_else(|_| "{}".into()),
    )
}

/// 上下文预算检查（对照 OpenBot `check:agent-context`）。
pub fn check_agent_context_budget() -> Value {
    let direct_defs = direct_tool_definitions();
    let all_defs: Vec<Value> = full_tool_catalog().into_iter().map(|t| t.schema).collect();
    let direct_bytes = serde_json::to_string(&direct_defs).map(|s| s.len()).unwrap_or(0);
    let all_bytes = serde_json::to_string(&all_defs).map(|s| s.len()).unwrap_or(0);
    let catalog_summary = deferred_catalog_prompt_summary();
    let catalog_bytes = catalog_summary.len();
    let saved_bytes = all_bytes.saturating_sub(direct_bytes + catalog_bytes);
    let within_budget =
        direct_bytes <= DIRECT_SCHEMA_BUDGET_BYTES && catalog_bytes <= DEFERRED_CATALOG_BUDGET_BYTES;

    json!({
        "ok": within_budget,
        "withinBudget": within_budget,
        "directToolCount": direct_defs.len(),
        "deferredToolCount": all_defs.len().saturating_sub(direct_defs.len()),
        "directSchemaBytes": direct_bytes,
        "directSchemaBudgetBytes": DIRECT_SCHEMA_BUDGET_BYTES,
        "deferredCatalogBytes": catalog_bytes,
        "deferredCatalogBudgetBytes": DEFERRED_CATALOG_BUDGET_BYTES,
        "fullUnoptimizedSchemaBytes": all_bytes,
        "savedBytesPerTurn": saved_bytes,
    })
}

pub async fn context_budget_get(State(_state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(check_agent_context_budget())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_context_budget_and_server_tools_present() {
        let budget = check_agent_context_budget();
        assert_eq!(
            budget["withinBudget"],
            Value::Bool(true),
            "agent context budget exceeded: {}",
            budget
        );
        let catalog = full_tool_catalog();
        assert!(catalog.iter().any(|t| t.name == "server_manage"));
        assert!(catalog.iter().any(|t| t.name == "workbench_manage"));
        assert!(catalog.iter().any(|t| t.name == "import_local_papers" && t.direct));
        assert!(catalog.iter().any(|t| t.name == "read_library_paper" && t.direct));
        assert!(tool_definition_by_name("mcp_list_tools").is_some());
        assert!(tool_definition_by_name("mcp_call_tool").is_some());
        assert!(tool_definition_by_name("nonexistent_tool_xyz").is_none());
    }
}
