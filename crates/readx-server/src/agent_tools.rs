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

pub const DIRECT_SCHEMA_BUDGET_BYTES: usize = 14_000;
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
            summary: "列出课题工作区目录文件",
            guidance: "传入可选 subdir 查看子目录。",
            schema: json!({ "type": "function", "function": { "name": "list_files", "description": "列出课题工作区目录文件", "parameters": { "type": "object", "properties": { "subdir": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "read_file",
            category: "workspace",
            direct: true,
            summary: "读取课题工作区内文本文件",
            guidance: "传入相对路径 path 读取文本内容（自动截断至 10,000 字符）。",
            schema: json!({ "type": "function", "function": { "name": "read_file", "description": "读取课题工作区内文本文件", "parameters": { "type": "object", "required": ["path"], "properties": { "path": { "type": "string" } } } } }),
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
            summary: "在本地工作区或绑定的 SSH 算力节点执行命令",
            guidance: "用于构建、测试、脚本运行。",
            schema: json!({ "type": "function", "function": { "name": "run_terminal", "description": "在本地工作区或绑定的 SSH 算力节点执行命令", "parameters": { "type": "object", "required": ["command"], "properties": { "command": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "search_library",
            category: "library",
            direct: true,
            summary: "检索本地 ReadX 文献库论文片段",
            guidance: "使用 FTS5 全文检索本地论文库。",
            schema: json!({ "type": "function", "function": { "name": "search_library", "description": "检索本地 ReadX 文献库论文片段", "parameters": { "type": "object", "required": ["query"], "properties": { "query": { "type": "string" } } } } }),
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
            summary: "向同群其他专家智能体委派子任务（幂等投递 + 死锁检测）",
            guidance: "单一任务所有者委派子任务时使用，支持可选 idempotencyKey 防重复派发。",
            schema: json!({ "type": "function", "function": { "name": "delegate_work", "description": "向同群其他专家智能体委派子任务并登记 calls/waits（自动 BFS 死锁检测与幂等邮箱投递）", "parameters": { "type": "object", "required": ["calleeBotId", "goal"], "properties": { "calleeBotId": { "type": "string" }, "goal": { "type": "string" }, "idempotencyKey": { "type": "string" } } } } }),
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
            summary: "按关键词检索延迟加载的专业工具（实验、账本、引用、共享SQLite、本地ACP CLI等）",
            guidance: "对前 3 个高匹配工具直接附带完整 Schema，随后用 tool_call 调用。",
            schema: json!({ "type": "function", "function": { "name": "tool_search", "description": "按关键词检索延迟加载的专业工具（如实验、worktree、引用核验、共享数据表、ACP CLI）", "parameters": { "type": "object", "properties": { "query": { "type": "string" }, "queries": { "type": "array", "items": { "type": "string" } }, "limit": { "type": "integer" } } } } }),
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
            summary: "零 Token 执行训练/评测命令（OOM 自动折半 batch 重试并写入不可变账本）",
            guidance: "用于真实训练与评测记录。",
            schema: json!({ "type": "function", "function": { "name": "run_experiment", "description": "零 Token 执行训练/评测命令（自动 OOM 折半 batch 重试、提取指标并写入不可变实验账本）", "parameters": { "type": "object", "required": ["command"], "properties": { "command": { "type": "string" }, "branch": { "type": "string" }, "roleTag": { "type": "string" } } } } }),
        },
        ToolSpec {
            name: "aggregate_experiment_results",
            category: "experiment",
            direct: false,
            summary: "汇总不可变实验账本并生成 booktabs LaTeX 三线表",
            guidance: "剔除否决分支并计算相对基线 Δ。",
            schema: json!({ "type": "function", "function": { "name": "aggregate_experiment_results", "description": "确定性汇总不可变实验账本（剔除否决/异常分支、计算相对基线 Δ 并生成 booktabs LaTeX 三线表）", "parameters": { "type": "object", "properties": {} } } }),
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
