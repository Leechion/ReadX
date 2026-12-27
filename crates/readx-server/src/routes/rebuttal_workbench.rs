//! LaTeX Studio Rebuttal Workbench
//!
//! 审稿回复结构化工作台：
//! - 按项目在 `app_state` (`latex.rebuttal.{project_id}`) 持久化审稿意见与逐条回复进度；
//! - 支持 AI + 确定性规则双轨拆解审稿文本为编号 Concern 卡片并自动分类（补实验/补引用/文字澄清/写作润色）；
//! - 支持将补实验 Concern 一键派发到 ReadX Lab 课题群并唤醒对应成员；
//! - 支持导出可编译的 `response_letter.tex`（含 `\usepackage{xcolor}` 与 `\textcolor{blue}{...}` 修订高亮块）写入项目 `src/`。

use crate::routes::ai::load_cfg;
use crate::routes::reader_intelligence::extract_json_object;
use crate::routes::researchbot::build_roster_snapshot;
use crate::routes::researchbot_lab::{load_group_row, spawn_group_research_relay_with_epoch};
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use readx_ai::{is_config_ready, ChatMessage};
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Component, PathBuf};
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebuttalConcern {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub reviewer: String,
    #[serde(default)]
    pub number: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, alias = "original_comment")]
    pub original_comment: String,
    /// "clarification" | "citation" | "experiment" | "writing"
    #[serde(default)]
    pub category: String,
    /// "major" | "minor"
    #[serde(default)]
    pub severity: String,
    /// "todo" | "in_progress" | "experiment_dispatched" | "done"
    #[serde(default)]
    pub status: String,
    #[serde(default, alias = "response_draft")]
    pub response_draft: String,
    #[serde(default, alias = "tex_revision_block")]
    pub tex_revision_block: String,
    #[serde(default, alias = "target_file")]
    pub target_file: String,
    #[serde(default, alias = "linked_lab_group_id")]
    pub linked_lab_group_id: String,
    #[serde(default, alias = "linked_lab_task_note")]
    pub linked_lab_task_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebuttalWorkspace {
    #[serde(default, alias = "project_id")]
    pub project_id: String,
    #[serde(default)]
    pub venue: String,
    #[serde(default, alias = "raw_review_text")]
    pub raw_review_text: String,
    #[serde(default, alias = "updated_at")]
    pub updated_at: String,
    #[serde(default)]
    pub concerns: Vec<RebuttalConcern>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuttalParseRequest {
    #[serde(default, alias = "raw_review_text")]
    pub raw_review_text: String,
    #[serde(default)]
    pub venue: String,
    #[serde(default = "default_true", alias = "use_ai")]
    pub use_ai: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuttalDispatchLabRequest {
    #[serde(alias = "concern_id")]
    pub concern_id: String,
    #[serde(alias = "group_id")]
    pub group_id: String,
    #[serde(default, alias = "target_role")]
    pub target_role: String,
    #[serde(default, alias = "extra_note")]
    pub extra_note: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuttalExportTexRequest {
    #[serde(default, alias = "file_path")]
    pub file_path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub workspace: Option<RebuttalWorkspace>,
}

fn default_true() -> bool {
    true
}

fn state_key(project_id: &str) -> String {
    format!("latex.rebuttal.{project_id}")
}

fn safe_project_src_dir(state: &AppState, id: &str) -> Result<PathBuf, String> {
    if id.is_empty()
        || id.contains('/')
        || id.contains('\\')
        || id.contains("..")
        || id.starts_with('.')
    {
        return Err("非法项目 ID".into());
    }
    Ok(state.cfg.latex_projects_dir().join(id).join("src"))
}

pub(crate) fn safe_join_rel(root: &std::path::Path, rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim().trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("非法相对路径".into());
    }
    let p = PathBuf::from(trimmed);
    let mut clean = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(seg) => {
                if seg.to_string_lossy().contains(':') {
                    return Err("非法相对路径".into());
                }
                clean.push(seg);
            }
            Component::CurDir => continue,
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("非法相对路径".into());
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("非法相对路径".into());
    }
    let joined = root.join(&clean);
    if !joined.starts_with(root) {
        return Err("非法相对路径".into());
    }
    Ok(joined)
}

pub fn normalize_category(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "experiment" | "experiments" | "exp" | "ablation" | "补实验" => "experiment",
        "citation" | "citations" | "cite" | "reference" | "references" | "补引用" => "citation",
        "writing" | "typo" | "presentation" | "formatting" | "写作润色" | "润色" => "writing",
        _ => "clarification",
    }
}

pub fn normalize_severity(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "minor" | "low" | "nit" | "次要" => "minor",
        _ => "major",
    }
}

pub fn normalize_status(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "in_progress" | "in-progress" | "doing" | "drafting" | "修改中" => "in_progress",
        "experiment_dispatched" | "dispatched" | "lab" | "已派发实验" => "experiment_dispatched",
        "done" | "resolved" | "completed" | "已完成" => "done",
        _ => "todo",
    }
}

fn category_label_zh(cat: &str) -> &'static str {
    match cat {
        "experiment" => "补实验",
        "citation" => "补引用",
        "writing" => "写作润色",
        _ => "文字澄清",
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn make_concern_title(comment: &str) -> String {
    let compact = comment
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let first_clause = compact
        .split(['.', '?', '!', '。', '？', '！', '\n'])
        .map(str::trim)
        .find(|seg| seg.chars().count() >= 6)
        .unwrap_or(compact.as_str());
    let cleaned = first_clause.trim_matches(|c: char| c == '-' || c == '*' || c == ':' || c == ' ');
    if cleaned.is_empty() {
        "审稿意见".into()
    } else {
        truncate_chars(cleaned, 64)
    }
}

fn build_default_response_draft(reviewer: &str, number: &str, category: &str) -> String {
    match category {
        "experiment" => format!(
            "We thank Reviewer {reviewer} for this constructive suggestion ({number}). We have conducted additional experiments and report the updated quantitative results in the revised manuscript."
        ),
        "citation" => format!(
            "We thank Reviewer {reviewer} for pointing out these relevant references ({number}). We have added the suggested citations and expanded our discussion in the Related Work section."
        ),
        "writing" => format!(
            "We thank Reviewer {reviewer} for the careful reading ({number}). We have corrected the notation/phrasing and improved presentation clarity in the revised manuscript."
        ),
        _ => format!(
            "We thank Reviewer {reviewer} for raising this important question ({number}). We have clarified the underlying motivation and details in the revised manuscript."
        ),
    }
}

fn sanitize_label_token(s: &str) -> String {
    let mut out = String::new();
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('_') && !out.is_empty() {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "item".into()
    } else {
        trimmed.to_string()
    }
}

pub fn build_default_tex_revision_block(reviewer: &str, number: &str, category: &str) -> String {
    let tag = sanitize_label_token(&format!("{reviewer}_{number}"));
    match category {
        "experiment" => format!(
            "\\textcolor{{blue}}{{To further validate this point, we conducted an additional experiment (see Table~\\ref{{tab:rebuttal_{tag}}}). The results confirm consistent improvements across the evaluated settings.}}"
        ),
        "citation" => "\\textcolor{blue}{We further discuss closely related prior works~\\cite{missing_ref_key} and clarify the key methodological distinctions in Section~\\ref{sec:related}.}".into(),
        "writing" => "\\textcolor{blue}{We have revised the notation and wording here to make the formulation unambiguous and easier to follow.}".into(),
        _ => "\\textcolor{blue}{To clarify this point, we explicitly explain the underlying assumption and design rationale in the revised manuscript.}".into(),
    }
}

fn ensure_blue_revision_block(raw: &str, reviewer: &str, number: &str, category: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return build_default_tex_revision_block(reviewer, number, category);
    }
    if trimmed.contains("\\textcolor{") || trimmed.contains("\\color{") {
        trimmed.to_string()
    } else {
        format!("\\textcolor{{blue}}{{{trimmed}}}")
    }
}

/// 根据审稿意见内容自动分类（`experiment` | `citation` | `writing` | `clarification`）并判断严重度（`major` | `minor`）。
pub fn classify_concern(text: &str, section_severity_hint: Option<&str>) -> (&'static str, &'static str) {
    let low = text.to_lowercase();

    let exp_kw = [
        "experiment", "experiments", "ablation", "baseline", "baselines", "dataset", "datasets",
        "benchmark", "evaluate", "evaluation", "metric", "metrics", "runtime", "latency",
        "inference time", "memory", "flops", "retrain", "reproduce", "hyperparameter",
        "sensitivity", "generalization", "out-of-distribution", "ood", "error bar",
        "statistical significance", "variance", "multiple seeds", "empirical", "quantitative",
        "实验", "消融", "基线", "数据集", "指标", "耗时", "显存", "泛化", "复现", "重跑", "补实验", "对比实验",
    ];
    let cite_kw = [
        "cite", "citation", "citations", "reference", "references", "related work", "prior work",
        "literature", "missing paper", "bibliography", "bibtex", "et al", "survey",
        "引用", "参考文献", "相关工作", "文献", "漏引", "补引", "前人工作",
    ];
    let writing_kw = [
        "typo", "typos", "grammar", "grammatical", "spelling", "formatting", "proofread",
        "readability", "caption", "font size", "layout", "rephrase", "wording", "notation",
        "symbol", "presentation", "figure quality", "table format",
        "错别字", "语法", "排版", "表述", "符号", "图注", "清晰度", "润色", "笔误", "格式",
    ];
    let clarify_kw = [
        "clarify", "clarification", "explain", "explanation", "motivation", "assumption",
        "limitation", "justification", "intuition", "theoretical", "proof", "why ", "how does",
        "解释", "说明", "澄清", "动机", "假设", "局限", "为什么",
    ];

    let count_hits = |kws: &[&str]| -> usize {
        kws.iter().filter(|kw| low.contains(*kw)).count()
    };

    let exp_hits = count_hits(&exp_kw);
    let cite_hits = count_hits(&cite_kw);
    let writing_hits = count_hits(&writing_kw);
    let clarify_hits = count_hits(&clarify_kw);

    // 显式区分：含明显实验诉求优先判为 experiment；含明显引用且非强实验诉求判为 citation
    let category = if exp_hits > 0 && exp_hits >= cite_hits {
        "experiment"
    } else if cite_hits > 0 && (cite_hits > exp_hits || !low.contains("ablation")) {
        "citation"
    } else if writing_hits > 0 && writing_hits >= clarify_hits {
        "writing"
    } else {
        "clarification"
    };

    let explicit_minor = [
        "minor", "typo", "typos", "nit", "nitpick", "spelling", "formatting", "caption",
        "次要", "笔误", "错别字", "小问题",
    ]
    .iter()
    .any(|kw| low.contains(*kw));

    let explicit_major = [
        "major", "critical", "fatal", "serious", "significant", "fundamental", "weakness",
        "insufficient", "unconvincing", "missing experiment", "ablation", "baseline",
        "主要", "严重", "关键", "核心问题", "重大",
    ]
    .iter()
    .any(|kw| low.contains(*kw));

    let severity = if explicit_major {
        "major"
    } else if let Some(hint) = section_severity_hint {
        normalize_severity(hint)
    } else if explicit_minor || category == "writing" {
        "minor"
    } else if category == "experiment" {
        "major"
    } else {
        "major"
    };

    (category, severity)
}

fn detect_reviewer_header(line: &str) -> Option<(String, String)> {
    static RE_REVIEWER_EN: OnceLock<Regex> = OnceLock::new();
    static RE_REVIEWER_ZH: OnceLock<Regex> = OnceLock::new();
    static RE_META: OnceLock<Regex> = OnceLock::new();
    static RE_SHORT_R: OnceLock<Regex> = OnceLock::new();

    let re_en = RE_REVIEWER_EN.get_or_init(|| {
        Regex::new(r"(?i)^(?:#+\s*|\*\*\s*)?(?:reviewer|review)\s*#?\s*([A-Za-z0-9]+)(?:\s*\*\*)?\s*[:\-—–]?\s*(.*)$")
            .expect("valid regex")
    });
    let re_zh = RE_REVIEWER_ZH.get_or_init(|| {
        Regex::new(r"^(?:#+\s*|\*\*\s*)?(?:审稿人|评审人|审稿意见)\s*#?\s*([A-Za-z0-9一二三四五六七八九十]+)(?:\s*\*\*)?\s*[:：\-—–]?\s*(.*)$")
            .expect("valid regex")
    });
    let re_meta = RE_META.get_or_init(|| {
        Regex::new(r"(?i)^(?:#+\s*|\*\*\s*)?(?:meta[\-\s]?review|area\s+chair|ac|editor)(?:\s*\*\*)?\s*[:：\-—–]?\s*(.*)$")
            .expect("valid regex")
    });
    let re_short = RE_SHORT_R.get_or_init(|| {
        Regex::new(r"(?i)^\[?(R\d+)\]?\s*[:：\-—–]\s*(.*)$").expect("valid regex")
    });

    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(caps) = re_meta.captures(trimmed) {
        let rest = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        return Some(("Meta".into(), rest));
    }
    if let Some(caps) = re_en.captures(trimmed) {
        let token = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("1");
        let rest = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        let norm = if token.to_uppercase().starts_with('R') {
            token.to_uppercase()
        } else {
            format!("R{}", token.to_uppercase())
        };
        return Some((norm, rest));
    }
    if let Some(caps) = re_zh.captures(trimmed) {
        let token = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("1");
        let rest = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        let mapped = match token {
            "一" => "1",
            "二" => "2",
            "三" => "3",
            "四" => "4",
            "五" => "5",
            other => other,
        };
        return Some((format!("R{}", mapped.to_uppercase()), rest));
    }
    if let Some(caps) = re_short.captures(trimmed) {
        let token = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("R1").to_uppercase();
        let rest = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        return Some((token, rest));
    }
    None
}

fn detect_section_severity_line(line: &str) -> Option<&'static str> {
    let low = line
        .trim()
        .trim_matches(|c: char| c == '#' || c == '*' || c == ':' || c == '：' || c == ' ')
        .to_lowercase();
    if low.is_empty() || low.len() > 64 {
        return None;
    }
    if matches!(
        low.as_str(),
        "major"
            | "major comments"
            | "major concerns"
            | "major issues"
            | "weaknesses"
            | "weakness"
            | "concerns"
            | "questions"
            | "主要问题"
            | "主要意见"
            | "不足"
    ) {
        return Some("major");
    }
    if matches!(
        low.as_str(),
        "minor"
            | "minor comments"
            | "minor issues"
            | "minor concerns"
            | "typos"
            | "nits"
            | "次要问题"
            | "次要意见"
            | "细节问题"
    ) {
        return Some("minor");
    }
    None
}

fn detect_item_start(line: &str) -> Option<(Option<String>, String)> {
    static RE_TAGGED: OnceLock<Regex> = OnceLock::new();
    static RE_NUMBERED: OnceLock<Regex> = OnceLock::new();
    static RE_BULLET: OnceLock<Regex> = OnceLock::new();

    // e.g., "Q1:", "W2.", "C1)", "Comment 1:", "Weakness 2:", "Question 1:", "[Q1]"
    let re_tagged = RE_TAGGED.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:\*\*)?\[?(?:(Q|W|C|M|P)\s*(\d+)|(?:comment|concern|weakness|question|point|issue)\s*#?\s*(\d+))\]?(?:\*\*)?\s*[\.\):：\-—–]\s*(.+)$",
        )
        .expect("valid regex")
    });
    // e.g., "1. ...", "2) ...", "(3) ...", "[4] ...", "1、...", "1：..."
    let re_numbered = RE_NUMBERED.get_or_init(|| {
        Regex::new(r"^(?:[\(\[（](\d+)[\)\]）]\s*|(\d+)(?:\.\s+|\)\s*|、\s*|：\s*|:\s+))(.+)$")
            .expect("valid regex")
    });
    // e.g., "- ...", "* ...", "• ..."
    let re_bullet = RE_BULLET.get_or_init(|| {
        Regex::new(r"^(?:[-*•·])\s+(.+)$").expect("valid regex")
    });

    let trimmed = line.trim();
    if let Some(caps) = re_tagged.captures(trimmed) {
        let num = if let (Some(prefix), Some(digit)) = (caps.get(1), caps.get(2)) {
            Some(format!("{}{}", prefix.as_str().to_uppercase(), digit.as_str()))
        } else {
            caps.get(3).map(|d| format!("Q{}", d.as_str()))
        };
        let body = caps.get(4).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        return Some((num, body));
    }
    if let Some(caps) = re_numbered.captures(trimmed) {
        let digit = caps
            .get(1)
            .or_else(|| caps.get(2))
            .map(|m| m.as_str())
            .unwrap_or("1");
        let body = caps.get(3).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        return Some((Some(format!("Q{digit}")), body));
    }
    if let Some(caps) = re_bullet.captures(trimmed) {
        let body = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        return Some((None, body));
    }
    None
}

/// 确定性解析原始审稿意见文本为结构化 Concern 卡片列表。
pub fn parse_reviewer_comments_deterministic(
    raw: &str,
    default_target_file: &str,
) -> Vec<RebuttalConcern> {
    let target_file = if default_target_file.trim().is_empty() {
        "main.tex".to_string()
    } else {
        default_target_file.trim().to_string()
    };

    struct DraftItem {
        reviewer: String,
        explicit_num: Option<String>,
        severity_hint: Option<&'static str>,
        lines: Vec<String>,
    }

    let mut items: Vec<DraftItem> = Vec::new();
    let mut current_reviewer = "R1".to_string();
    let mut current_severity_hint: Option<&'static str> = None;
    let mut current_item: Option<DraftItem> = None;

    let flush_current = |items: &mut Vec<DraftItem>, slot: &mut Option<DraftItem>| {
        if let Some(item) = slot.take() {
            let joined = item.lines.join("\n").trim().to_string();
            if !joined.is_empty() {
                items.push(item);
            }
        }
    };

    for raw_line in raw.replace("\r\n", "\n").lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            // 空行结束当前未编号段落（若下一行是普通段落，形成独立条）
            flush_current(&mut items, &mut current_item);
            continue;
        }
        // 忽略常见分隔线
        if trimmed.chars().all(|c| c == '-' || c == '=' || c == '_' || c == '*') && trimmed.len() >= 3 {
            flush_current(&mut items, &mut current_item);
            continue;
        }

        if let Some((rev, rest)) = detect_reviewer_header(trimmed) {
            flush_current(&mut items, &mut current_item);
            current_reviewer = rev;
            current_severity_hint = None;
            if !rest.is_empty() {
                if let Some(sev) = detect_section_severity_line(&rest) {
                    current_severity_hint = Some(sev);
                } else if let Some((num, body)) = detect_item_start(&rest) {
                    current_item = Some(DraftItem {
                        reviewer: current_reviewer.clone(),
                        explicit_num: num,
                        severity_hint: current_severity_hint,
                        lines: vec![body],
                    });
                } else if rest.chars().count() >= 12 {
                    current_item = Some(DraftItem {
                        reviewer: current_reviewer.clone(),
                        explicit_num: None,
                        severity_hint: current_severity_hint,
                        lines: vec![rest],
                    });
                }
            }
            continue;
        }

        if let Some(sev) = detect_section_severity_line(trimmed) {
            flush_current(&mut items, &mut current_item);
            current_severity_hint = Some(sev);
            continue;
        }

        if let Some((num, body)) = detect_item_start(trimmed) {
            flush_current(&mut items, &mut current_item);
            current_item = Some(DraftItem {
                reviewer: current_reviewer.clone(),
                explicit_num: num,
                severity_hint: current_severity_hint,
                lines: vec![body],
            });
            continue;
        }

        if let Some(ref mut item) = current_item {
            item.lines.push(trimmed.to_string());
        } else {
            current_item = Some(DraftItem {
                reviewer: current_reviewer.clone(),
                explicit_num: None,
                severity_hint: current_severity_hint,
                lines: vec![trimmed.to_string()],
            });
        }
    }
    flush_current(&mut items, &mut current_item);

    let mut per_reviewer_seq: HashMap<String, usize> = HashMap::new();
    let mut concerns = Vec::with_capacity(items.len());
    for item in items {
        let comment = item.lines.join(" ").trim().to_string();
        if comment.is_empty() {
            continue;
        }
        let seq = per_reviewer_seq.entry(item.reviewer.clone()).or_insert(0);
        *seq += 1;
        let number = item
            .explicit_num
            .unwrap_or_else(|| format!("Q{}", *seq));
        let (category, severity) = classify_concern(&comment, item.severity_hint);
        let title = make_concern_title(&comment);
        let id = format!(
            "c_{}_{}",
            sanitize_label_token(&format!("{}_{}", item.reviewer, number)),
            &Uuid::new_v4().simple().to_string()[..6]
        );
        concerns.push(RebuttalConcern {
            id,
            reviewer: item.reviewer.clone(),
            number: number.clone(),
            title,
            original_comment: comment,
            category: category.into(),
            severity: severity.into(),
            status: "todo".into(),
            response_draft: build_default_response_draft(&item.reviewer, &number, category),
            tex_revision_block: build_default_tex_revision_block(&item.reviewer, &number, category),
            target_file: target_file.clone(),
            linked_lab_group_id: String::new(),
            linked_lab_task_note: String::new(),
        });
    }

    concerns
}

fn normalize_workspace(mut ws: RebuttalWorkspace, project_id: &str, default_target_file: &str) -> RebuttalWorkspace {
    ws.project_id = project_id.to_string();
    ws.venue = ws.venue.trim().to_string();
    let mut seq_map: HashMap<String, usize> = HashMap::new();
    for c in &mut ws.concerns {
        if c.reviewer.trim().is_empty() {
            c.reviewer = "R1".into();
        } else {
            c.reviewer = c.reviewer.trim().to_string();
        }
        let seq = seq_map.entry(c.reviewer.clone()).or_insert(0);
        *seq += 1;
        if c.number.trim().is_empty() {
            c.number = format!("Q{}", *seq);
        } else {
            c.number = c.number.trim().to_string();
        }
        if c.id.trim().is_empty() {
            c.id = format!(
                "c_{}_{}",
                sanitize_label_token(&format!("{}_{}", c.reviewer, c.number)),
                &Uuid::new_v4().simple().to_string()[..6]
            );
        }
        c.category = normalize_category(&c.category).into();
        c.severity = normalize_severity(&c.severity).into();
        c.status = normalize_status(&c.status).into();
        if c.title.trim().is_empty() {
            c.title = make_concern_title(&c.original_comment);
        }
        if c.target_file.trim().is_empty() {
            c.target_file = default_target_file.to_string();
        }
        c.tex_revision_block =
            ensure_blue_revision_block(&c.tex_revision_block, &c.reviewer, &c.number, &c.category);
    }
    ws
}

fn project_meta(state: &AppState, project_id: &str) -> (String, String) {
    if let Ok(conn) = state.db_lock() {
        if let Ok(Some((title, main_file))) = conn
            .query_row(
                "SELECT title, main_file FROM latex_projects WHERE id = ?1 LIMIT 1",
                params![project_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
        {
            let mf = if main_file.trim().is_empty() {
                "main.tex".to_string()
            } else {
                main_file
            };
            return (title, mf);
        }
    }
    ("Manuscript".to_string(), "main.tex".to_string())
}

fn load_workspace(state: &AppState, project_id: &str) -> RebuttalWorkspace {
    let key = state_key(project_id);
    if let Ok(Some(val)) = state.load_app_state_value(&key) {
        if let Ok(ws) = serde_json::from_value::<RebuttalWorkspace>(val) {
            let (_, main_file) = project_meta(state, project_id);
            return normalize_workspace(ws, project_id, &main_file);
        }
    }
    RebuttalWorkspace {
        project_id: project_id.to_string(),
        venue: String::new(),
        raw_review_text: String::new(),
        updated_at: String::new(),
        concerns: Vec::new(),
    }
}

fn save_workspace(state: &AppState, ws: &RebuttalWorkspace) -> Result<(), String> {
    let key = state_key(&ws.project_id);
    let val = serde_json::to_value(ws).map_err(|e| format!("序列化失败: {e}"))?;
    state
        .save_app_state_value(&key, &val)
        .map_err(|e| format!("保存工作台失败: {e}"))
}

fn escape_latex_plain(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\textbackslash{}"),
            '{' => out.push_str("\\{"),
            '}' => out.push_str("\\}"),
            '$' => out.push_str("\\$"),
            '&' => out.push_str("\\&"),
            '%' => out.push_str("\\%"),
            '#' => out.push_str("\\#"),
            '_' => out.push_str("\\_"),
            '^' => out.push_str("\\textasciicircum{}"),
            '~' => out.push_str("\\textasciitilde{}"),
            '\r' => {}
            other => out.push(other),
        }
    }
    out
}

/// 生成可直接编译的 `response_letter.tex`（包含 `\usepackage{xcolor}`、按审稿人分组及 `\textcolor{blue}{...}` 修订块）。
pub fn build_response_letter_tex(paper_title: &str, workspace: &RebuttalWorkspace) -> String {
    let safe_title = escape_latex_plain(if paper_title.trim().is_empty() {
        "Manuscript"
    } else {
        paper_title.trim()
    });
    let safe_venue = escape_latex_plain(workspace.venue.trim());

    let mut reviewer_order: Vec<String> = Vec::new();
    let mut grouped: HashMap<String, Vec<&RebuttalConcern>> = HashMap::new();
    for concern in &workspace.concerns {
        let rev = if concern.reviewer.trim().is_empty() {
            "R1".to_string()
        } else {
            concern.reviewer.trim().to_string()
        };
        if !grouped.contains_key(&rev) {
            reviewer_order.push(rev.clone());
        }
        grouped.entry(rev).or_default().push(concern);
    }

    let mut tex = String::new();
    tex.push_str("\\documentclass[11pt,a4paper]{article}\n");
    tex.push_str("\\usepackage[utf8]{inputenc}\n");
    tex.push_str("\\usepackage[T1]{fontenc}\n");
    tex.push_str("\\usepackage[margin=1in]{geometry}\n");
    tex.push_str("\\usepackage{xcolor}\n");
    tex.push_str("\\usepackage{amsmath,amssymb}\n\n");
    tex.push_str("\\definecolor{revgray}{RGB}{72,78,86}\n");
    tex.push_str("\\newcommand{\\revcomment}[1]{%\n");
    tex.push_str("  \\par\\noindent\\textbf{Reviewer Comment:}\\par\\vspace{2pt}%\n");
    tex.push_str("  \\begin{quote}\\color{revgray}\\itshape #1\\end{quote}%\n");
    tex.push_str("}\n");
    tex.push_str("\\newcommand{\\revresponse}[1]{%\n");
    tex.push_str("  \\par\\noindent\\textbf{Response:}\\par\\vspace{2pt}%\n");
    tex.push_str("  #1\\par\\vspace{4pt}%\n");
    tex.push_str("}\n");
    tex.push_str("\\newcommand{\\revrevision}[1]{%\n");
    tex.push_str("  \\par\\noindent\\textbf{Revised Manuscript Excerpt:}\\par\\vspace{2pt}%\n");
    tex.push_str("  \\begin{quote}#1\\end{quote}\\par\\vspace{6pt}%\n");
    tex.push_str("}\n\n");

    tex.push_str(&format!("\\title{{Response to Reviewers\\\\\\large {safe_title}}}\n"));
    if safe_venue.is_empty() {
        tex.push_str("\\author{Authors}\n");
    } else {
        tex.push_str(&format!("\\author{{Authors \\\\ {safe_venue}}}\n"));
    }
    tex.push_str("\\date{\\today}\n\n");
    tex.push_str("\\begin{document}\n");
    tex.push_str("\\maketitle\n\n");
    tex.push_str("We sincerely thank the Area Chair and all reviewers for their thorough and constructive feedback. Below, we address each comment point by point. All major changes in the revised manuscript are highlighted in \\textcolor{blue}{blue}.\n\n");

    if reviewer_order.is_empty() {
        tex.push_str("\\section*{Response to Reviewers}\n");
        tex.push_str("No reviewer concerns have been added yet.\n");
    } else {
        for rev in reviewer_order {
            let safe_rev = escape_latex_plain(&rev);
            let heading = if rev.eq_ignore_ascii_case("Meta") {
                "Response to Meta-Review / Area Chair".to_string()
            } else {
                format!("Response to Reviewer {safe_rev}")
            };
            tex.push_str(&format!("\\section*{{{heading}}}\n\n"));

            if let Some(list) = grouped.get(&rev) {
                for concern in list {
                    let tag = escape_latex_plain(&format!("{}-{}", concern.reviewer, concern.number));
                    let title = escape_latex_plain(&concern.title);
                    let comment = escape_latex_plain(&concern.original_comment);
                    let response = if concern.response_draft.trim().is_empty() {
                        escape_latex_plain(&build_default_response_draft(
                            &concern.reviewer,
                            &concern.number,
                            &concern.category,
                        ))
                    } else {
                        escape_latex_plain(concern.response_draft.trim())
                    };
                    let revision = ensure_blue_revision_block(
                        &concern.tex_revision_block,
                        &concern.reviewer,
                        &concern.number,
                        &concern.category,
                    );

                    tex.push_str(&format!("\\subsection*{{[{tag}] {title}}}\n"));
                    tex.push_str(&format!("\\revcomment{{{comment}}}\n"));
                    tex.push_str(&format!("\\revresponse{{{response}}}\n"));
                    tex.push_str(&format!("\\revrevision{{{revision}}}\n\n"));
                }
            }
        }
    }

    tex.push_str("\\end{document}\n");
    tex
}

// ============================================================================
// HTTP Handlers
// ============================================================================

/// GET /v1/latex/projects/{id}/rebuttal
pub async fn rebuttal_get(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if let Err(e) = safe_project_src_dir(&state, &id) {
        return api_err(StatusCode::BAD_REQUEST, e).into_response();
    }
    let ws = load_workspace(&state, &id);
    Json(ws).into_response()
}

/// PUT /v1/latex/projects/{id}/rebuttal
pub async fn rebuttal_put(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<RebuttalWorkspace>,
) -> impl IntoResponse {
    if let Err(e) = safe_project_src_dir(&state, &id) {
        return api_err(StatusCode::BAD_REQUEST, e).into_response();
    }
    let (_, main_file) = project_meta(&state, &id);
    let mut ws = normalize_workspace(body, &id, &main_file);
    ws.updated_at = now_iso();
    if let Err(e) = save_workspace(&state, &ws) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }
    Json(ws).into_response()
}

/// POST /v1/latex/projects/{id}/rebuttal/parse
pub async fn rebuttal_parse(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<RebuttalParseRequest>,
) -> impl IntoResponse {
    if let Err(e) = safe_project_src_dir(&state, &id) {
        return api_err(StatusCode::BAD_REQUEST, e).into_response();
    }
    let raw = body.raw_review_text.trim().to_string();
    if raw.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请先粘贴审稿意见原文").into_response();
    }
    let (paper_title, main_file) = project_meta(&state, &id);
    let venue = body.venue.trim().to_string();

    let mut concerns: Vec<RebuttalConcern> = Vec::new();
    if body.use_ai {
        let cfg = load_cfg(&state);
        if is_config_ready(&cfg) {
            let messages = vec![
                ChatMessage {
                    role: "system".into(),
                    content: "You are an academic rebuttal structuring assistant. Split raw peer-review text into atomic, numbered reviewer concerns. Output STRICT JSON only:\n{\"concerns\":[{\"reviewer\":\"R1\",\"number\":\"Q1\",\"title\":\"Concise concern title\",\"originalComment\":\"Exact reviewer point\",\"category\":\"experiment|citation|clarification|writing\",\"severity\":\"major|minor\",\"responseDraft\":\"Polite professional response draft\",\"texRevisionBlock\":\"\\\\textcolor{blue}{...}\"}]}\nEvery texRevisionBlock MUST wrap revised LaTeX prose in \\textcolor{blue}{...}.".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: format!(
                        "Paper: {paper_title}\nVenue: {venue}\n\nRaw review text:\n{}",
                        truncate_chars(&raw, 10000)
                    ),
                },
            ];
            if let Ok(reply) = state.ai_client.chat(&cfg, &messages).await {
                if let Some(obj) = extract_json_object(&reply.content) {
                    if let Some(arr) = obj.get("concerns").and_then(|v| v.as_array()) {
                        for item in arr {
                            let original = item
                                .get("originalComment")
                                .or_else(|| item.get("original_comment"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if original.is_empty() {
                                continue;
                            }
                            let reviewer = item
                                .get("reviewer")
                                .and_then(|v| v.as_str())
                                .unwrap_or("R1")
                                .trim()
                                .to_string();
                            let number = item
                                .get("number")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let title = item
                                .get("title")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let category = item
                                .get("category")
                                .and_then(|v| v.as_str())
                                .map(normalize_category)
                                .unwrap_or_else(|| classify_concern(&original, None).0);
                            let severity = item
                                .get("severity")
                                .and_then(|v| v.as_str())
                                .map(normalize_severity)
                                .unwrap_or_else(|| classify_concern(&original, None).1);
                            let response_draft = item
                                .get("responseDraft")
                                .or_else(|| item.get("response_draft"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            let tex_block = item
                                .get("texRevisionBlock")
                                .or_else(|| item.get("tex_revision_block"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            concerns.push(RebuttalConcern {
                                id: String::new(),
                                reviewer,
                                number,
                                title,
                                original_comment: original,
                                category: category.into(),
                                severity: severity.into(),
                                status: "todo".into(),
                                response_draft,
                                tex_revision_block: tex_block,
                                target_file: main_file.clone(),
                                linked_lab_group_id: String::new(),
                                linked_lab_task_note: String::new(),
                            });
                        }
                    }
                }
            }
        }
    }

    if concerns.is_empty() {
        concerns = parse_reviewer_comments_deterministic(&raw, &main_file);
    }

    let ws = normalize_workspace(
        RebuttalWorkspace {
            project_id: id.clone(),
            venue,
            raw_review_text: raw,
            updated_at: now_iso(),
            concerns,
        },
        &id,
        &main_file,
    );
    if let Err(e) = save_workspace(&state, &ws) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }
    Json(ws).into_response()
}

/// POST /v1/latex/projects/{id}/rebuttal/dispatch-lab
pub async fn rebuttal_dispatch_lab(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<RebuttalDispatchLabRequest>,
) -> impl IntoResponse {
    if let Err(e) = safe_project_src_dir(&state, &id) {
        return api_err(StatusCode::BAD_REQUEST, e).into_response();
    }
    let concern_id = body.concern_id.trim().to_string();
    let group_id = body.group_id.trim().to_string();
    if concern_id.is_empty() || group_id.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少 concernId 或 groupId").into_response();
    }

    let mut ws = load_workspace(&state, &id);
    let Some(pos) = ws.concerns.iter().position(|c| c.id == concern_id) else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应的审稿 Concern").into_response();
    };
    let (paper_title, _) = project_meta(&state, &id);

    let group = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "数据库锁定失败").into_response();
        };
        match load_group_row(&conn, &group_id) {
            Some(g) => g,
            None => return api_err(StatusCode::NOT_FOUND, "未找到指定的 ReadX Lab 课题群").into_response(),
        }
    };

    let concern_snapshot = ws.concerns[pos].clone();
    let requested_role = body.target_role.trim();
    let preferred_role = if !requested_role.is_empty() {
        requested_role
    } else if concern_snapshot.category == "experiment" {
        "engineer"
    } else {
        "chief"
    };
    let target_role = if group.members.iter().any(|m| m == preferred_role) {
        preferred_role.to_string()
    } else if group.members.iter().any(|m| m == "engineer") {
        "engineer".to_string()
    } else if group.members.iter().any(|m| m == "chief") {
        "chief".to_string()
    } else {
        group
            .members
            .first()
            .cloned()
            .unwrap_or_else(|| "chief".to_string())
    };

    let _ = state.cancel_group_runs(&group_id, &group.members);
    let epoch = state.current_group_epoch(&group_id);

    let mut lines = vec![
        format!(
            "@{target_role} 【LaTeX 审稿补实验任务 · {}-{}】《{}》",
            concern_snapshot.reviewer, concern_snapshot.number, paper_title
        ),
        format!("- 问题摘要：{}", concern_snapshot.title),
        format!(
            "- 分类与严重度：{} / {}",
            category_label_zh(&concern_snapshot.category),
            concern_snapshot.severity
        ),
        format!(
            "- 审稿原文：> {}",
            truncate_chars(&concern_snapshot.original_comment, 800)
        ),
        format!(
            "- 关联 LaTeX 项目：`{id}`（目标文件：`{}`）",
            concern_snapshot.target_file
        ),
        "- 预期产出：补充对应实验 / 消融对比结果，提供可直接填入 Rebuttal 的 LaTeX 表格与核心结论。".into(),
    ];
    let extra = body.extra_note.trim();
    if !extra.is_empty() {
        lines.push(format!("- 补充要求：{extra}"));
    }
    let dispatch_text = lines.join("\n");

    let now = now_iso();
    let msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
    let seq: i64 = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "数据库锁定失败").into_response();
        };
        let next_seq: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind='group' AND chat_id=?1",
                params![group_id],
                |r| r.get(0),
            )
            .unwrap_or(1);
        if let Err(e) = conn.execute(
            "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
             VALUES(?1,?2,'group',?3,?4,'user','user','用户','','','', '', ?5, '[]', '[]', '[]', '[]', 'null', 'done', 0, ?6)",
            params![msg_id, next_seq, group_id, group.current_part_id, dispatch_text, now],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入课题群消息失败: {e}"))
                .into_response();
        }
        next_seq
    };

    state.publish_sse(
        "message",
        json!({
            "id": msg_id, "seq": seq, "chatKind": "group", "chatId": group_id, "partId": group.current_part_id,
            "senderKind": "user", "senderId": "user", "senderName": "用户",
            "thinking": "", "content": dispatch_text, "toolCalls": [], "widgets": [],
            "attachments": [], "reactions": [], "usage": null, "status": "done",
            "durationMs": 0, "createdAt": now,
        }),
    );
    state.publish_sse("roster", build_roster_snapshot(&state));

    spawn_group_research_relay_with_epoch(
        state.clone(),
        group_id.clone(),
        group.current_part_id.clone(),
        dispatch_text,
        Some(target_role.clone()),
        epoch,
    );

    ws.concerns[pos].status = "experiment_dispatched".into();
    ws.concerns[pos].linked_lab_group_id = group_id.clone();
    ws.concerns[pos].linked_lab_task_note = format!("已派发至 {} (@{})", group.name, target_role);
    ws.updated_at = now;
    if let Err(e) = save_workspace(&state, &ws) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }

    Json(json!({
        "ok": true,
        "concern": ws.concerns[pos],
        "groupId": group_id,
        "groupName": group.name,
        "targetRole": target_role,
        "messageId": msg_id,
    }))
    .into_response()
}

/// POST /v1/latex/projects/{id}/rebuttal/export-tex
pub async fn rebuttal_export_tex(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<RebuttalExportTexRequest>,
) -> impl IntoResponse {
    let sdir = match safe_project_src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let rel_path = if body.file_path.trim().is_empty() {
        "response_letter.tex".to_string()
    } else {
        body.file_path.trim().trim_start_matches('/').to_string()
    };
    let abs_path = match safe_join_rel(&sdir, &rel_path) {
        Ok(p) => p,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };

    let (proj_title, main_file) = project_meta(&state, &id);
    let ws = match body.workspace {
        Some(incoming) => {
            let mut norm = normalize_workspace(incoming, &id, &main_file);
            norm.updated_at = now_iso();
            let _ = save_workspace(&state, &norm);
            norm
        }
        None => load_workspace(&state, &id),
    };

    let paper_title = if body.title.trim().is_empty() {
        proj_title
    } else {
        body.title.trim().to_string()
    };
    let latex = build_response_letter_tex(&paper_title, &ws);

    if let Some(parent) = abs_path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("创建目录失败: {e}"))
                .into_response();
        }
    }
    if let Err(e) = std::fs::write(&abs_path, &latex) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入 response_letter.tex 失败: {e}"))
            .into_response();
    }

    Json(json!({
        "ok": true,
        "filePath": rel_path,
        "latex": latex,
    }))
    .into_response()
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_parser_splits_reviewers_numbers_and_bullets() {
        let raw = r#"
Reviewer #1:
Major Comments:
1. Please conduct an ablation experiment on the attention module and compare against recent SOTA baselines on the CIFAR-100 dataset.
2. Please cite Smith et al. (2024) and discuss related work on sparse adapters.

Minor Comments:
- There is a typo in Section 3 and the caption of Figure 2 needs clearer notation.

Reviewer #2:
Q1: Why does the proposed loss converge faster under noisy labels? Please clarify the theoretical assumption.
"#;

        let concerns = parse_reviewer_comments_deterministic(raw, "main.tex");
        assert_eq!(concerns.len(), 4);

        assert_eq!(concerns[0].reviewer, "R1");
        assert_eq!(concerns[0].number, "Q1");
        assert_eq!(concerns[0].category, "experiment");
        assert_eq!(concerns[0].severity, "major");
        assert!(concerns[0].tex_revision_block.contains("\\textcolor{blue}{"));

        assert_eq!(concerns[1].reviewer, "R1");
        assert_eq!(concerns[1].number, "Q2");
        assert_eq!(concerns[1].category, "citation");
        assert_eq!(concerns[1].severity, "major");

        assert_eq!(concerns[2].reviewer, "R1");
        assert_eq!(concerns[2].number, "Q3");
        assert_eq!(concerns[2].category, "writing");
        assert_eq!(concerns[2].severity, "minor");

        assert_eq!(concerns[3].reviewer, "R2");
        assert_eq!(concerns[3].number, "Q1");
        assert_eq!(concerns[3].category, "clarification");
        assert_eq!(concerns[3].severity, "major");
    }

    #[test]
    fn deterministic_parser_handles_chinese_reviewers_and_short_prefix() {
        let raw = "审稿人 1：\n1、请补充在 OOD 数据集上的消融实验与耗时对比。\n2、相关工作部分漏引了 2024 年的代表性文献。\n\nR2: - 请进一步解释方法的核心假设。";
        let concerns = parse_reviewer_comments_deterministic(raw, "paper.tex");
        assert_eq!(concerns.len(), 3);
        assert_eq!(concerns[0].reviewer, "R1");
        assert_eq!(concerns[0].category, "experiment");
        assert_eq!(concerns[0].target_file, "paper.tex");
        assert_eq!(concerns[1].reviewer, "R1");
        assert_eq!(concerns[1].category, "citation");
        assert_eq!(concerns[2].reviewer, "R2");
        assert_eq!(concerns[2].category, "clarification");
    }

    #[test]
    fn build_response_letter_tex_includes_xcolor_and_blue_revisions() {
        let ws = RebuttalWorkspace {
            project_id: "proj-1".into(),
            venue: "CVPR 2026".into(),
            raw_review_text: String::new(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            concerns: vec![
                RebuttalConcern {
                    id: "c1".into(),
                    reviewer: "R1".into(),
                    number: "Q1".into(),
                    title: "Missing ablation on 50% noise_rate".into(),
                    original_comment: "Please test 50% noise_rate & report F1_score.".into(),
                    category: "experiment".into(),
                    severity: "major".into(),
                    status: "done".into(),
                    response_draft: "We added the requested ablation on 50% noise_rate & observed +2.3% F1_score.".into(),
                    tex_revision_block: "\\textcolor{blue}{Table~\\ref{tab:ablation} reports the 50\\% noise results.}".into(),
                    target_file: "main.tex".into(),
                    linked_lab_group_id: String::new(),
                    linked_lab_task_note: String::new(),
                },
                RebuttalConcern {
                    id: "c2".into(),
                    reviewer: "R2".into(),
                    number: "Q1".into(),
                    title: "Clarify assumption".into(),
                    original_comment: "Why is Assumption 1 valid?".into(),
                    category: "clarification".into(),
                    severity: "minor".into(),
                    status: "in_progress".into(),
                    response_draft: "We clarified Assumption 1 in Section 3.".into(),
                    tex_revision_block: "Plain revision text without explicit color wrapper.".into(),
                    target_file: "main.tex".into(),
                    linked_lab_group_id: String::new(),
                    linked_lab_task_note: String::new(),
                },
            ],
        };

        let tex = build_response_letter_tex("Robust CBCT_Seg & Reconstruction", &ws);
        assert!(tex.contains("\\usepackage{xcolor}"));
        assert!(tex.contains("\\section*{Response to Reviewer R1}"));
        assert!(tex.contains("\\section*{Response to Reviewer R2}"));
        assert!(tex.contains("50\\% noise\\_rate \\& report F1\\_score."));
        assert!(tex.contains("\\textcolor{blue}{Table~\\ref{tab:ablation} reports the 50\\% noise results.}"));
        assert!(tex.contains("\\textcolor{blue}{Plain revision text without explicit color wrapper.}"));
        assert!(tex.contains("\\end{document}"));
    }

    #[test]
    fn safe_join_rel_blocks_path_traversal() {
        let root = std::path::Path::new("/tmp/proj/src");
        assert!(safe_join_rel(root, "response_letter.tex").is_ok());
        assert!(safe_join_rel(root, "rebuttal/response_letter.tex").is_ok());
        assert!(safe_join_rel(root, "../secret.tex").is_err());
        assert!(safe_join_rel(root, "a\\b.tex").is_err());
        assert!(safe_join_rel(root, "C:evil.tex").is_err());
    }
}
