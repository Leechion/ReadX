//! 阅读器智能感知与跨源知识检索路由（Features #1, #2, #3, #6）：
//! - #1 Hover 悬浮预览索引：参考文献 [N]、图表 Fig/Table、公式 Eq、章节 Sec 索引 + PDF 区域高清截图
//! - #2 公式点击交互：全篇公式坐标/LaTeX 索引、符号首次定义溯源、AI 逐步推导
//! - #3 跨论文结构化证据矩阵：批量抽取 + 页码溯源 + LaTeX booktabs 表格直推 LaTeX Studio
//! - #6 全局跨源本地混合搜索（Spotlight）：论文原文 + 中文译文 + 高亮批注 + 灵枢记忆 + 邮件 + LaTeX 工程

use crate::routes::ai::load_cfg;
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::stream::{self, StreamExt};
use readx_ai::{is_config_ready, ChatMessage};
use readx_core::models::sha256_hex;
use readx_core::{resolve_safe_in_dir, validate_rel_path};
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

// ============================================================================
// #1 Hover Citation / Figure / Table / Equation / Section Index + Region Preview
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefBibItem {
    pub num: String,
    pub text: String,
    pub page: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefFigureItem {
    pub kind: String, // "figure" | "table"
    pub num: String,
    pub label: String,
    pub caption: String,
    pub page: i64,
    /// 归一化 [x0, y0, x1, y1] (0..1) 坐标，用于裁剪 PDF 区域预览
    pub norm_box: Option<[f64; 4]>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefEquationItem {
    pub num: String,
    pub latex: String,
    pub page: i64,
    pub norm_box: Option<[f64; 4]>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefSectionItem {
    pub num: String,
    pub title: String,
    pub page: i64,
}

fn load_doc_pages_ordered(state: &AppState, key: &str) -> Vec<(i64, String)> {
    let Ok(conn) = state.db_lock() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page ASC",
    ) {
        if let Ok(rows) = stmt.query_map(params![key], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        }) {
            for r in rows.flatten() {
                out.push(r);
            }
        }
    }
    out
}

pub(crate) fn extract_references_from_text_and_layout(
    pages: &[(i64, String)],
    layout_val: Option<&Value>,
) -> (
    HashMap<String, RefBibItem>,
    Vec<RefFigureItem>,
    Vec<RefEquationItem>,
    Vec<RefSectionItem>,
) {
    static RE_BIB_LINE: OnceLock<Regex> = OnceLock::new();
    static RE_FIG_CAP: OnceLock<Regex> = OnceLock::new();
    static RE_TAB_CAP: OnceLock<Regex> = OnceLock::new();
    static RE_EQ_NUM: OnceLock<Regex> = OnceLock::new();
    static RE_SEC_HEAD: OnceLock<Regex> = OnceLock::new();

    let re_bib = RE_BIB_LINE.get_or_init(|| {
        Regex::new(r"(?m)^\s*\[(\d{1,3})\]\s+(.{12,600})").unwrap()
    });
    let re_fig = RE_FIG_CAP.get_or_init(|| {
        Regex::new(r"(?i)(?:Figure|Fig\.?|图)\s*(\d+[a-z]?)\s*[:.．：]\s*(.{6,500})").unwrap()
    });
    let re_tab = RE_TAB_CAP.get_or_init(|| {
        Regex::new(r"(?i)(?:Table|Tab\.?|表)\s*(\d+[a-z]?)\s*[:.．：]\s*(.{6,500})").unwrap()
    });
    let re_eq = RE_EQ_NUM.get_or_init(|| {
        Regex::new(r"\((\d{1,3})\)\s*$").unwrap()
    });
    let re_sec = RE_SEC_HEAD.get_or_init(|| {
        Regex::new(r"(?m)^(\d+(?:\.\d+){0,2})\.?\s+([A-Z\u4e00-\u9fa5][^\n]{2,90})$").unwrap()
    });

    let mut bib: HashMap<String, RefBibItem> = HashMap::new();
    let mut figures: Vec<RefFigureItem> = Vec::new();
    let mut seen_fig: HashSet<String> = HashSet::new();
    let mut equations: Vec<RefEquationItem> = Vec::new();
    let mut seen_eq: HashSet<String> = HashSet::new();
    let mut sections: Vec<RefSectionItem> = Vec::new();
    let mut seen_sec: HashSet<String> = HashSet::new();

    // 1) 从 ocr-layout 中提取带精确坐标的图表、公式与参考文献块
    if let Some(lv) = layout_val {
        if let Some(lpages) = lv.get("pages").and_then(|v| v.as_array()) {
            for pg in lpages {
                let pnum = pg.get("page").and_then(|v| v.as_i64()).unwrap_or(0);
                let lw = pg.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let lh = pg.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let Some(blocks) = pg.get("blocks").and_then(|v| v.as_array()) else {
                    continue;
                };
                // 收集本页 figure/image/table 区域用于与 caption 关联
                let mut visual_boxes: Vec<(String, [f64; 4])> = Vec::new();
                for blk in blocks {
                    let kind = blk.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                    if matches!(kind.as_str(), "figure" | "image" | "table" | "chart") {
                        if let Some(nb) = normalize_block_box(blk, lw, lh) {
                            visual_boxes.push((kind, nb));
                        }
                    }
                }
                for blk in blocks {
                    let kind = blk.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                    let src = blk.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let tr = blk.get("translated").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let display = if !tr.is_empty() { tr } else { src };
                    let nb = normalize_block_box(blk, lw, lh);

                    if kind.contains("caption") || re_fig.is_match(src) || re_tab.is_match(src) {
                        if let Some(cap) = re_fig.captures(src).or_else(|| re_fig.captures(tr)) {
                            let num = cap[1].to_string();
                            let fk = format!("figure:{num}");
                            if seen_fig.insert(fk) {
                                let crop = find_nearest_visual_box(&visual_boxes, nb, false)
                                    .or(nb);
                                figures.push(RefFigureItem {
                                    kind: "figure".into(),
                                    num: num.clone(),
                                    label: format!("Fig. {num}"),
                                    caption: truncate_chars(display, 380),
                                    page: pnum,
                                    norm_box: crop,
                                });
                            }
                        } else if let Some(cap) = re_tab.captures(src).or_else(|| re_tab.captures(tr)) {
                            let num = cap[1].to_string();
                            let fk = format!("table:{num}");
                            if seen_fig.insert(fk) {
                                let crop = find_nearest_visual_box(&visual_boxes, nb, true)
                                    .or(nb);
                                figures.push(RefFigureItem {
                                    kind: "table".into(),
                                    num: num.clone(),
                                    label: format!("Table {num}"),
                                    caption: truncate_chars(display, 380),
                                    page: pnum,
                                    norm_box: crop,
                                });
                            }
                        }
                    }

                    if matches!(kind.as_str(), "formula" | "equation" | "display_formula") {
                        let num = re_eq
                            .captures(src)
                            .map(|c| c[1].to_string())
                            .unwrap_or_else(|| format!("{}", equations.len() + 1));
                        if seen_eq.insert(num.clone()) {
                            equations.push(RefEquationItem {
                                num,
                                latex: clean_math_delims(src),
                                page: pnum,
                                norm_box: nb,
                            });
                        }
                    }

                    if matches!(kind.as_str(), "heading" | "section_title" | "title") {
                        if let Some(cap) = re_sec.captures(src) {
                            let num = cap[1].to_string();
                            if seen_sec.insert(num.clone()) {
                                sections.push(RefSectionItem {
                                    num,
                                    title: truncate_chars(display, 140),
                                    page: pnum,
                                });
                            }
                        }
                    }

                    // 参考文献块
                    if kind.contains("ref") || src.starts_with('[') {
                        for cap in re_bib.captures_iter(src) {
                            let num = cap[1].to_string();
                            bib.entry(num.clone()).or_insert_with(|| RefBibItem {
                                num,
                                text: collapse_ws(&cap[2]),
                                page: pnum,
                            });
                        }
                    }
                }
            }
        }
    }

    // 2) 从全文补全参考文献（兼容 [1] IEEE/CVPR、1. MICCAI/LNCS/Springer、[CGMM23] AMS/Alpha 三种格式）
    static RE_REF_HEADING: OnceLock<Regex> = OnceLock::new();
    static RE_BIB_ANY: OnceLock<Regex> = OnceLock::new();
    let re_ref_heading = RE_REF_HEADING.get_or_init(|| {
        Regex::new(r"(?im)^\s*(?:\d+(?:\.\d+)?\.?\s+)?(?:references|bibliography|literature cited|参考文献)\s*[:：]?\s*$").unwrap()
    });
    // 匹配：[58] ... / [58]\n... / 58. Author... / [CGMM23] ... / [CGMM23]\n...
    let re_bib_any = RE_BIB_ANY.get_or_init(|| {
        Regex::new(r"^\s*(?:\[(\d{1,4})\]|(\d{1,4})[.)]|\[([A-Za-z][A-Za-z0-9+\-]{1,14})\])(?:\s+(.*)|\s*)$").unwrap()
    });

    // 找到 References 标题所在页及页内字符偏移（支持半页开始 References，如 MICCAI 第 9 页下半页）
    let mut ref_start: Option<(i64, usize)> = None;
    for (pnum, text) in pages {
        if let Some(m) = re_ref_heading.find(text) {
            ref_start = Some((*pnum, m.end()));
            break;
        }
    }
    // 兜底：若未找到显式标题，扫描后半文档
    let fallback_start_page = ((pages.len() * 6) / 10).max(1) as i64;

    let mut cur_key: Option<String> = None;
    let mut cur_page: i64 = 1;
    let mut cur_buf = String::new();
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum BibStyle {
        Unknown,
        Bracket,
        Dotted,
        Alpha,
    }
    let mut detected_style = if !bib.is_empty() {
        BibStyle::Bracket
    } else {
        BibStyle::Unknown
    };
    let mut max_dot_num: u32 = 0;
    let flush_bib = |key_opt: &mut Option<String>,
                     page_val: i64,
                     buf: &mut String,
                     out: &mut HashMap<String, RefBibItem>| {
        if let Some(k) = key_opt.take() {
            let clean = clean_pdf_bib_text(buf);
            if clean.chars().count() >= 12 {
                out.entry(k.clone()).or_insert_with(|| RefBibItem {
                    num: k,
                    text: truncate_chars(&clean, 460),
                    page: page_val,
                });
            }
            buf.clear();
        }
    };

    for (pnum, text) in pages {
        let in_ref_section = match ref_start {
            Some((rp, _)) => *pnum >= rp,
            None => *pnum >= fallback_start_page,
        };
        if in_ref_section {
            let slice = match ref_start {
                Some((rp, off)) if *pnum == rp => text.get(off..).unwrap_or(""),
                _ => text.as_str(),
            };
            let normalized = slice.replace("\r\n", "\n");
            let lines: Vec<&str> = normalized.lines().collect();
            let mut idx = 0usize;
            while idx < lines.len() {
                let line = lines[idx];
                let trimmed = line.trim();
                // 跳过 LNCS / arXiv 常见的页眉页码行（例如单独一行的 "10" / "Feng Yuan et al."）
                if trimmed.is_empty()
                    || (trimmed.len() <= 4 && trimmed.chars().all(|c| c.is_ascii_digit()))
                {
                    idx += 1;
                    continue;
                }
                if trimmed.ends_with(" et al.") && trimmed.len() <= 42 && !trimmed.contains(':') {
                    idx += 1;
                    continue;
                }
                if let Some(cap) = re_bib_any.captures(line) {
                    let bracket_num = cap.get(1).map(|m| m.as_str());
                    let dot_num = cap.get(2).map(|m| m.as_str());
                    let alpha_key = cap.get(3).map(|m| m.as_str());
                    let rest = cap.get(4).map(|m| m.as_str()).unwrap_or("").trim();

                    // 过滤误判：年份 "2023."、跨行页码 "374. Springer (2025)" 及与已识别风格冲突的编号
                    let accept = if let Some(dn) = dot_num {
                        let parsed_n = dn.parse::<u32>().unwrap_or(0);
                        let style_ok = matches!(detected_style, BibStyle::Unknown | BibStyle::Dotted);
                        let seq_ok = parsed_n >= 1
                            && parsed_n <= 400
                            && ((max_dot_num == 0 && parsed_n <= 10)
                                || (max_dot_num > 0
                                    && parsed_n > max_dot_num.saturating_sub(2)
                                    && parsed_n <= max_dot_num + 15));
                        let content_ok = if ref_start.is_some() {
                            rest.len() >= 6
                                || (rest.is_empty()
                                    && idx + 1 < lines.len()
                                    && lines[idx + 1].trim().len() >= 8)
                        } else {
                            rest.len() >= 24 && (rest.contains(',') || rest.contains(':'))
                        };
                        style_ok && seq_ok && content_ok
                    } else if let Some(bn) = bracket_num {
                        let parsed_n = bn.parse::<u32>().unwrap_or(0);
                        parsed_n >= 1 && parsed_n <= 600
                    } else {
                        true
                    };

                    if accept {
                        if let Some(k) = bracket_num.or(dot_num).or(alpha_key) {
                            if bracket_num.is_some() {
                                detected_style = BibStyle::Bracket;
                            } else if alpha_key.is_some() {
                                detected_style = BibStyle::Alpha;
                            } else if let Some(dn) = dot_num {
                                detected_style = BibStyle::Dotted;
                                if let Ok(n) = dn.parse::<u32>() {
                                    if n > max_dot_num {
                                        max_dot_num = n;
                                    }
                                }
                            }
                            flush_bib(&mut cur_key, cur_page, &mut cur_buf, &mut bib);
                            cur_key = Some(k.to_string());
                            cur_page = *pnum;
                            cur_buf = rest.to_string();
                            idx += 1;
                            continue;
                        }
                    }
                }
                if cur_key.is_some() {
                    if cur_buf.len() < 520 {
                        if cur_buf.ends_with('-') && trimmed.chars().next().is_some_and(|c| c.is_ascii_lowercase()) {
                            cur_buf.pop();
                            cur_buf.push_str(trimmed);
                        } else {
                            if !cur_buf.is_empty() {
                                cur_buf.push(' ');
                            }
                            cur_buf.push_str(trimmed);
                        }
                    }
                }
                idx += 1;
            }
        }

        for cap in re_fig.captures_iter(text) {
            let num = cap[1].to_string();
            if seen_fig.insert(format!("figure:{num}")) {
                figures.push(RefFigureItem {
                    kind: "figure".into(),
                    num: num.clone(),
                    label: format!("Fig. {num}"),
                    caption: truncate_chars(&collapse_ws(&cap[0]), 380),
                    page: *pnum,
                    norm_box: None,
                });
            }
        }
        for cap in re_tab.captures_iter(text) {
            let num = cap[1].to_string();
            if seen_fig.insert(format!("table:{num}")) {
                figures.push(RefFigureItem {
                    kind: "table".into(),
                    num: num.clone(),
                    label: format!("Table {num}"),
                    caption: truncate_chars(&collapse_ws(&cap[0]), 380),
                    page: *pnum,
                    norm_box: None,
                });
            }
        }
        for cap in re_sec.captures_iter(text) {
            let num = cap[1].to_string();
            if seen_sec.insert(num.clone()) {
                sections.push(RefSectionItem {
                    num,
                    title: truncate_chars(&collapse_ws(&cap[0]), 140),
                    page: *pnum,
                });
            }
        }
    }
    flush_bib(&mut cur_key, cur_page, &mut cur_buf, &mut bib);

    figures.sort_by_key(|f| (f.page, f.num.clone()));
    equations.sort_by_key(|e| (e.page, e.num.parse::<i64>().unwrap_or(999)));
    sections.sort_by_key(|s| (s.page, s.num.clone()));
    (bib, figures, equations, sections)
}

fn normalize_block_box(blk: &Value, lw: f64, lh: f64) -> Option<[f64; 4]> {
    if lw <= 1.0 || lh <= 1.0 {
        return None;
    }
    let arr = blk
        .get("box")
        .or_else(|| blk.get("bbox"))
        .and_then(|v| v.as_array())?;
    if arr.len() < 4 {
        return None;
    }
    let x0 = (arr[0].as_f64()? / lw).clamp(0.0, 1.0);
    let y0 = (arr[1].as_f64()? / lh).clamp(0.0, 1.0);
    let x1 = (arr[2].as_f64()? / lw).clamp(0.0, 1.0);
    let y1 = (arr[3].as_f64()? / lh).clamp(0.0, 1.0);
    if x1 <= x0 + 0.005 || y1 <= y0 + 0.005 {
        return None;
    }
    Some([x0, y0, x1, y1])
}

fn find_nearest_visual_box(
    visuals: &[(String, [f64; 4])],
    caption_box: Option<[f64; 4]>,
    prefer_table: bool,
) -> Option<[f64; 4]> {
    let cb = caption_box?;
    let mut best: Option<(f64, [f64; 4])> = None;
    for (kind, vb) in visuals {
        if prefer_table && kind != "table" {
            continue;
        }
        if !prefer_table && kind == "table" {
            continue;
        }
        // 水平重叠优先 + 垂直距离最近
        let h_overlap = (vb[2].min(cb[2]) - vb[0].max(cb[0])).max(0.0);
        let v_dist = if vb[3] <= cb[1] {
            cb[1] - vb[3]
        } else if cb[3] <= vb[1] {
            vb[1] - cb[3]
        } else {
            0.0
        };
        if v_dist > 0.35 {
            continue;
        }
        let score = v_dist - h_overlap * 0.2;
        if best.as_ref().map(|(s, _)| score < *s).unwrap_or(true) {
            best = Some((score, *vb));
        }
    }
    best.map(|(_, vb)| {
        // 合并图框与少量边距，让悬停预览更完整
        [
            (vb[0] - 0.015).max(0.0),
            (vb[1] - 0.015).max(0.0),
            (vb[2] + 0.015).min(1.0),
            (vb[3] + 0.015).min(1.0),
        ]
    })
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clean_pdf_bib_text(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| match c {
            '\u{0015}' => '–',
            '\u{001b}' => 'f',
            '\u{001c}' => 'f',
            c if c.is_control() && c != '\n' && c != '\t' => ' ',
            other => other,
        })
        .collect();
    collapse_ws(&cleaned)
}

/// 当 `document_pages` 中有空页（尤其是被跳过翻译的参考文献尾页）时，直接通过本地 PyMuPDF
/// 抽取原始 PDF 文本补齐，按 `(key, pdf_size:mtime)` 内存缓存，避免重复解析。
fn extract_pdf_pages_via_fitz(data_root: &std::path::Path, pdf_path: &std::path::Path) -> Vec<(i64, String)> {
    let Ok((py, site)) = crate::lee_pipeline::resolve_lee_python(data_root) else {
        return Vec::new();
    };
    let script = r#"
import sys, json, fitz
doc = fitz.open(sys.argv[1])
out = [[i + 1, doc[i].get_text("text")] for i in range(len(doc))]
sys.stdout.write(json.dumps(out, ensure_ascii=False))
"#;
    let mut cmd = Command::new(&py);
    cmd.arg("-c").arg(script).arg(pdf_path);
    cmd.env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
    if !site.trim().is_empty() {
        cmd.env("PYTHONPATH", site);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let Ok(output) = cmd.output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    serde_json::from_slice::<Vec<(i64, String)>>(&output.stdout).unwrap_or_default()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn clean_math_delims(s: &str) -> String {
    let t = s.trim();
    let t = t
        .strip_prefix("$$")
        .and_then(|x| x.strip_suffix("$$"))
        .or_else(|| t.strip_prefix("\\[").and_then(|x| x.strip_suffix("\\]")))
        .or_else(|| t.strip_prefix("\\(").and_then(|x| x.strip_suffix("\\)")))
        .or_else(|| t.strip_prefix('$').and_then(|x| x.strip_suffix('$')))
        .unwrap_or(t);
    t.trim().to_string()
}

/// GET /v1/documents/{key}/references-index
pub async fn document_references_index(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    static REF_CACHE: OnceLock<std::sync::Mutex<HashMap<String, Value>>> = OnceLock::new();
    let pdf_opt = state.find_pdf_file(&key);
    let pdf_sig = pdf_opt
        .as_ref()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| {
            let mt = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{}:{}", m.len(), mt)
        })
        .unwrap_or_default();
    let cache_key = format!("v2|{key}|{pdf_sig}");
    let cache = REF_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock() {
        if let Some(hit) = map.get(&cache_key) {
            return Json(hit.clone());
        }
    }

    let mut pages = load_doc_pages_ordered(&state, &key);
    let layout_val = state
        .load_app_state_value(&format!("ocr-layout:{key}"))
        .ok()
        .flatten();
    let (mut bib, mut figures, mut equations, mut sections) =
        extract_references_from_text_and_layout(&pages, layout_val.as_ref());

    // 若库中 document_pages 存在空尾页（如 LeePDF 跳过翻译的 References 页）或未抽出足够参考文献，
    // 直接从原 PDF 抽出真实全页文本补齐（不修改只读原库，仅内存中解析并缓存）。
    let has_empty_tail = pages.iter().rev().take(4).any(|(_, t)| t.trim().is_empty());
    if (bib.len() < 3 || has_empty_tail || pages.is_empty()) && pdf_opt.is_some() {
        let data_root = state.cfg.data_root.clone();
        let pdf_path = pdf_opt.unwrap();
        if let Ok(pdf_pages) = tokio::task::spawn_blocking(move || extract_pdf_pages_via_fitz(&data_root, &pdf_path)).await {
            if !pdf_pages.is_empty() {
                // 优先用原 PDF 文本补全空页或替换参考文献扫描源
                let mut merged: BTreeMap<i64, String> = pages.into_iter().collect();
                for (pnum, txt) in pdf_pages {
                    let existing_len = merged.get(&pnum).map(|s| s.trim().len()).unwrap_or(0);
                    if existing_len < 60 || txt.len() > existing_len + 120 {
                        merged.insert(pnum, txt);
                    }
                }
                pages = merged.into_iter().collect();
                let res2 = extract_references_from_text_and_layout(&pages, layout_val.as_ref());
                bib = res2.0;
                figures = res2.1;
                equations = res2.2;
                sections = res2.3;
            }
        }
    }

    let payload = json!({
        "documentKey": key,
        "bibliography": bib,
        "figures": figures,
        "equations": equations,
        "sections": sections,
    });
    if let Ok(mut map) = cache.lock() {
        if map.len() > 64 {
            map.clear();
        }
        map.insert(cache_key, payload.clone());
    }
    Json(payload)
}

#[derive(Debug, Deserialize)]
pub struct RegionPreviewQuery {
    pub page: i64,
    #[serde(default, rename = "box")]
    pub norm_box: String,
    #[serde(default)]
    pub translated: Option<bool>,
}

/// GET /v1/documents/{key}/region-preview?page=1&box=x0,y0,x1,y1
/// 使用本地 PyMuPDF 按归一化坐标裁剪高清 PNG（带磁盘缓存），供 Hover 图表/公式悬停预览使用。
pub async fn document_region_preview(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Query(q): Query<RegionPreviewQuery>,
) -> Response {
    if q.page < 1 {
        return api_err(StatusCode::BAD_REQUEST, "页码必须 >= 1").into_response();
    }
    let coords: Vec<f64> = q
        .norm_box
        .split(',')
        .filter_map(|s| s.trim().parse::<f64>().ok())
        .collect();
    if coords.len() != 4 {
        return api_err(StatusCode::BAD_REQUEST, "box 需要 4 个归一化坐标 x0,y0,x1,y1").into_response();
    }
    let (x0, y0, x1, y1) = (
        coords[0].clamp(0.0, 1.0),
        coords[1].clamp(0.0, 1.0),
        coords[2].clamp(0.0, 1.0),
        coords[3].clamp(0.0, 1.0),
    );
    if x1 <= x0 + 0.005 || y1 <= y0 + 0.005 {
        return api_err(StatusCode::BAD_REQUEST, "裁剪区域无效").into_response();
    }

    let pdf_path = if q.translated.unwrap_or(false) {
        let tr = state.cfg.library_dir().join(format!("{key}-translated.pdf"));
        if tr.is_file() {
            Some(tr)
        } else {
            state.find_pdf_file(&key)
        }
    } else {
        state.find_pdf_file(&key)
    };
    let Some(pdf_path) = pdf_path else {
        return api_err(StatusCode::NOT_FOUND, "未找到 PDF 文件").into_response();
    };

    let cache_dir = state
        .cfg
        .data_root
        .join("app")
        .join("data")
        .join("v2")
        .join("region-previews")
        .join(&key);
    let _ = std::fs::create_dir_all(&cache_dir);
    let sig = sha256_hex(&format!(
        "{}|{}|{:.4},{:.4},{:.4},{:.4}",
        pdf_path.display(),
        q.page,
        x0,
        y0,
        x1,
        y1
    ));
    let cache_path = cache_dir.join(format!("p{:04}-{}.png", q.page, &sig[..16]));
    if let Ok(bytes) = tokio::fs::read(&cache_path).await {
        if !bytes.is_empty() {
            return png_bytes_response(bytes);
        }
    }

    let data_root = state.cfg.data_root.clone();
    let out_path = cache_path.clone();
    let page_num = q.page;
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u8>> {
        let (py, site) = crate::lee_pipeline::resolve_lee_python(&data_root)?;
        let script = r#"
import sys, fitz
pdf, out_png = sys.argv[1], sys.argv[2]
page_idx = int(sys.argv[3]) - 1
x0, y0, x1, y1 = [float(v) for v in sys.argv[4:8]]
doc = fitz.open(pdf)
if page_idx < 0 or page_idx >= len(doc):
    raise SystemExit("page out of range")
p = doc[page_idx]
r = p.rect
clip = fitz.Rect(r.x0 + x0 * r.width, r.y0 + y0 * r.height, r.x0 + x1 * r.width, r.y0 + y1 * r.height)
pix = p.get_pixmap(clip=clip, dpi=180)
pix.save(out_png)
"#;
        let mut cmd = Command::new(&py);
        cmd.arg("-c")
            .arg(script)
            .arg(&pdf_path)
            .arg(&out_path)
            .arg(page_num.to_string())
            .arg(format!("{x0:.5}"))
            .arg(format!("{y0:.5}"))
            .arg(format!("{x1:.5}"))
            .arg(format!("{y1:.5}"));
        if !site.trim().is_empty() {
            cmd.env("PYTHONPATH", site);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let status = cmd.status()?;
        if !status.success() {
            anyhow::bail!("PyMuPDF 区域截图失败 (exit {:?})", status.code());
        }
        Ok(std::fs::read(&out_path)?)
    })
    .await;

    match res {
        Ok(Ok(bytes)) if !bytes.is_empty() => png_bytes_response(bytes),
        Ok(Err(e)) => api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("预览裁剪失败: {e}")).into_response(),
        _ => api_err(StatusCode::INTERNAL_SERVER_ERROR, "预览裁剪异常").into_response(),
    }
}

fn png_bytes_response(bytes: Vec<u8>) -> Response {
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=3600"),
    );
    resp
}

// ============================================================================
// #2 Click-to-Inspect Math Formula Index + Symbol Origins + AI Derivation
// ============================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MathFormulaEntry {
    pub id: String,
    pub page: i64,
    pub latex: String,
    pub display: bool,
    pub norm_box: Option<[f64; 4]>,
    pub context: String,
    pub symbols: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolOrigin {
    pub symbol: String,
    pub page: i64,
    pub excerpt: String,
}

pub(crate) fn scan_latex_formulas(text: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let n = bytes.len();
    let mut i = 0usize;
    while i < n {
        if bytes[i] == b'\\' && i + 1 < n {
            if bytes[i + 1] == b'(' || bytes[i + 1] == b'[' {
                let display = bytes[i + 1] == b'[';
                let close = if display { "\\]" } else { "\\)" };
                if let Some(rel) = text[i + 2..].find(close) {
                    let body = text[i + 2..i + 2 + rel].trim();
                    if !body.is_empty() {
                        out.push((body.to_string(), display));
                    }
                    i = i + 2 + rel + 2;
                    continue;
                }
            }
            i += 2;
            continue;
        }
        if bytes[i] == b'$' {
            if i + 1 < n && bytes[i + 1] == b'$' {
                if let Some(rel) = text[i + 2..].find("$$") {
                    let body = text[i + 2..i + 2 + rel].trim();
                    if !body.is_empty() {
                        out.push((body.to_string(), true));
                    }
                    i = i + 2 + rel + 2;
                    continue;
                }
            } else if let Some(rel) = text[i + 1..].find('$') {
                let body = text[i + 1..i + 1 + rel].trim();
                if !body.is_empty() && !body.contains('\n') && body.len() <= 600 {
                    out.push((body.to_string(), false));
                    i = i + 1 + rel + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

pub(crate) fn extract_math_symbols(latex: &str) -> Vec<String> {
    static RE_SYM: OnceLock<Regex> = OnceLock::new();
    let re = RE_SYM.get_or_init(|| {
        Regex::new(r"\\(?:mathcal|mathbb|mathbf|boldsymbol|mathrm|tilde|hat|bar)\{[A-Za-z]\}(?:_\{?[A-Za-z0-9]+\}?)?|\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|theta|lambda|mu|sigma|phi|psi|omega|tau|eta|rho|Delta|Sigma|Omega|Phi|Psi|Theta|Lambda)(?:_\{?[A-Za-z0-9]+\}?)?|\b[A-Za-z](?:_\{?[A-Za-z0-9]{1,4}\}?)?\b").unwrap()
    });
    let stop: HashSet<&str> = [
        "in", "to", "top", "cdot", "times", "text", "frac", "sum", "prod", "exp", "log", "sin",
        "cos", "min", "max", "arg", "left", "right", "quad", "qquad", "tag", "label", "rm", "bf",
        "it", "big", "Big", "mathrm", "mathbf", "mathbb", "mathcal", "operatorname", "end", "begin",
        "a", "an", "and", "or", "if", "for", "of", "by", "as",
    ]
    .into_iter()
    .collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for m in re.find_iter(latex) {
        let s = m.as_str().trim();
        if s.is_empty() || stop.contains(s) {
            continue;
        }
        if seen.insert(s.to_string()) {
            out.push(s.to_string());
        }
        if out.len() >= 10 {
            break;
        }
    }
    out
}

fn find_symbol_origins(
    symbols: &HashSet<String>,
    corpus: &[(i64, String)],
) -> HashMap<String, SymbolOrigin> {
    let mut out = HashMap::new();
    let def_markers = [
        "denote", "where ", "let ", "represents", "defined as", "stands for", "is the ", "are the ",
        "表示", "记为", "其中", "定义为", "代表", "是", "为",
    ];
    for sym in symbols {
        let mut fallback: Option<(i64, String)> = None;
        for (page, text) in corpus {
            for sent in text.split(['.', '。', '\n', ';', '；']) {
                let s = sent.trim();
                if s.len() < 8 || !s.contains(sym.as_str()) {
                    continue;
                }
                let low = s.to_lowercase();
                if def_markers.iter().any(|m| low.contains(m)) {
                    out.insert(
                        sym.clone(),
                        SymbolOrigin {
                            symbol: sym.clone(),
                            page: *page,
                            excerpt: truncate_chars(&collapse_ws(s), 220),
                        },
                    );
                    break;
                } else if fallback.is_none() {
                    fallback = Some((*page, truncate_chars(&collapse_ws(s), 220)));
                }
            }
            if out.contains_key(sym) {
                break;
            }
        }
        if !out.contains_key(sym) {
            if let Some((page, excerpt)) = fallback {
                out.insert(
                    sym.clone(),
                    SymbolOrigin {
                        symbol: sym.clone(),
                        page,
                        excerpt,
                    },
                );
            }
        }
    }
    out
}

/// 过滤纯作者单位/脚注上标（如 `^{1}`, `^{1,2,3}`, `^{1,*}`），避免混入公式检视器。
fn is_trivial_affiliation_latex(latex: &str) -> bool {
    static RE_AFFIL: OnceLock<Regex> = OnceLock::new();
    let re = RE_AFFIL.get_or_init(|| {
        Regex::new(r"^\s*\^\{?[\d,\s*†‡§¶]+\}?\s*$").unwrap()
    });
    re.is_match(latex)
}

/// GET /v1/documents/{key}/math-index
pub async fn document_math_index(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    static MATH_CACHE: OnceLock<std::sync::Mutex<HashMap<String, Value>>> = OnceLock::new();
    let pdf_sig = state
        .find_pdf_file(&key)
        .as_ref()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| {
            let mt = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{}:{}", m.len(), mt)
        })
        .unwrap_or_default();
    let db_sig = state
        .db_lock()
        .ok()
        .map(|conn| {
            let layout_ts: String = conn
                .query_row(
                    "SELECT updated_at FROM app_state WHERE key = ?1",
                    params![format!("ocr-layout:{key}")],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            let (pg_cnt, pg_ts): (i64, String) = conn
                .query_row(
                    "SELECT COUNT(*), COALESCE(MAX(updated_at), '') FROM document_pages WHERE document_id = ?1",
                    params![key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap_or((0, String::new()));
            format!("{layout_ts}|{pg_cnt}|{pg_ts}")
        })
        .unwrap_or_default();
    let cache_key = format!("v1|{key}|{pdf_sig}|{db_sig}");
    let cache = MATH_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock() {
        if let Some(hit) = map.get(&cache_key) {
            return Json(hit.clone());
        }
    }

    let pages = load_doc_pages_ordered(&state, &key);
    let layout_val = state
        .load_app_state_value(&format!("ocr-layout:{key}"))
        .ok()
        .flatten();

    let mut formulas: Vec<MathFormulaEntry> = Vec::new();
    let mut corpus: Vec<(i64, String)> = Vec::new();
    let mut all_symbols: HashSet<String> = HashSet::new();
    let mut seq = 0usize;

    if let Some(lv) = layout_val.as_ref() {
        if let Some(lpages) = lv.get("pages").and_then(|v| v.as_array()) {
            for pg in lpages {
                let pnum = pg.get("page").and_then(|v| v.as_i64()).unwrap_or(0);
                let lw = pg.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let lh = pg.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let Some(blocks) = pg.get("blocks").and_then(|v| v.as_array()) else {
                    continue;
                };
                for blk in blocks {
                    let kind = blk.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
                    let src = blk.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let tr = blk.get("translated").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let combined = if !tr.is_empty() { tr } else { src };
                    if !combined.is_empty() {
                        corpus.push((pnum, format!("{tr}\n{src}")));
                    }
                    let nb = normalize_block_box(blk, lw, lh);
                    if matches!(kind.as_str(), "formula" | "equation" | "display_formula") && !src.is_empty() {
                        let latex = clean_math_delims(src);
                        let syms = extract_math_symbols(&latex);
                        for s in &syms {
                            all_symbols.insert(s.clone());
                        }
                        seq += 1;
                        formulas.push(MathFormulaEntry {
                            id: format!("m-{pnum}-{seq}"),
                            page: pnum,
                            latex,
                            display: true,
                            norm_box: nb,
                            context: truncate_chars(combined, 240),
                            symbols: syms,
                        });
                        continue;
                    }
                    let scanned = scan_latex_formulas(combined);
                    let scanned = if scanned.is_empty() {
                        scan_latex_formulas(src)
                    } else {
                        scanned
                    };
                    for (latex, display) in scanned {
                        if latex.len() < 2 || is_trivial_affiliation_latex(&latex) {
                            continue;
                        }
                        let syms = extract_math_symbols(&latex);
                        for s in &syms {
                            all_symbols.insert(s.clone());
                        }
                        seq += 1;
                        formulas.push(MathFormulaEntry {
                            id: format!("m-{pnum}-{seq}"),
                            page: pnum,
                            latex,
                            display,
                            norm_box: nb,
                            context: truncate_chars(combined, 240),
                            symbols: syms,
                        });
                    }
                }
            }
        }
    }

    if corpus.is_empty() {
        corpus = pages.clone();
    }
    if formulas.is_empty() {
        for (pnum, text) in &pages {
            for (latex, display) in scan_latex_formulas(text) {
                if latex.len() < 2 || is_trivial_affiliation_latex(&latex) {
                    continue;
                }
                let syms = extract_math_symbols(&latex);
                for s in &syms {
                    all_symbols.insert(s.clone());
                }
                seq += 1;
                formulas.push(MathFormulaEntry {
                    id: format!("m-{pnum}-{seq}"),
                    page: *pnum,
                    latex,
                    display,
                    norm_box: None,
                    context: truncate_chars(&collapse_ws(text), 200),
                    symbols: syms,
                });
            }
        }
    }

    let symbol_origins = find_symbol_origins(&all_symbols, &corpus);
    let payload = json!({
        "documentKey": key,
        "formulas": formulas,
        "symbolOrigins": symbol_origins,
    });
    if let Ok(mut map) = cache.lock() {
        if map.len() > 64 {
            map.clear();
        }
        map.insert(cache_key, payload.clone());
    }
    Json(payload)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MathDeriveRequest {
    pub latex: String,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub context: String,
    #[serde(default)]
    pub symbol_hints: Vec<Value>,
}

/// POST /v1/documents/{key}/math-derive
pub async fn document_math_derive(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(req): Json<MathDeriveRequest>,
) -> Response {
    let latex = req.latex.trim();
    if latex.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "缺少公式 LaTeX 内容").into_response();
    }
    let title: String = state
        .db_lock()
        .ok()
        .and_then(|conn| {
            conn.query_row(
                "SELECT title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        })
        .unwrap_or_else(|| key.clone());

    let cfg = load_cfg(&state);
    if !is_config_ready(&cfg) {
        return api_err(
            StatusCode::CONFLICT,
            "尚未配置 AI 模型（可在设置中配置云端 API 或开启本地 Ollama 离线模式）",
        )
        .into_response();
    }
    let hints_txt = if req.symbol_hints.is_empty() {
        String::new()
    } else {
        format!(
            "\n\n前文符号首次定义线索：\n{}",
            serde_json::to_string_pretty(&req.symbol_hints).unwrap_or_default()
        )
    };
    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: "你是灵枢科研数学推导助手。请使用清晰、严谨的中文分步解释给定论文公式：\
1) **核心直觉**（一句话说明公式在干什么）；\
2) **符号逐项拆解**（列出每个变量的维度与物理/数学含义）；\
3) **分步推导与关键变形**（用 LaTeX 展示中间步骤）；\
4) **与算法/复杂度的关系**。公式请用 $...$ 或 $$...$$ 包裹。"
                .into(),
        },
        ChatMessage {
            role: "user".into(),
            content: format!(
                "论文：{title}\n页码：第 {} 页\n目标公式：$$\n{latex}\n$$\n上下文：{}\n{hints_txt}",
                req.page.unwrap_or(1),
                truncate_chars(&req.context, 900),
            ),
        },
    ];
    match state.ai_client.chat(&cfg, &messages).await {
        Ok(reply) => Json(json!({
            "ok": true,
            "latex": latex,
            "derivation": reply.content,
            "model": cfg.model,
        }))
        .into_response(),
        Err(e) => api_err(StatusCode::BAD_GATEWAY, format!("公式推导失败: {e}")).into_response(),
    }
}

// ============================================================================
// #3 / #5 Cross-Paper Structured Evidence Matrix + Page-Level Provenance + LaTeX Studio Push
// ============================================================================

const EVIDENCE_MATRICES_KEY: &str = "evidence-matrices-v1";
const DEFAULT_EVIDENCE_COLUMNS: &[&str] = &["数据集", "核心方法 / 公式", "主要指标", "代码链接"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceCell {
    pub value: String,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default)]
    pub excerpt: Option<String>,
    #[serde(default)]
    pub confidence: Option<String>, // "exact" | "inferred" | "missing"
    #[serde(default)]
    pub quote: String,
}

impl EvidenceCell {
    fn normalize(mut self) -> Self {
        self.value = self.value.trim().to_string();
        self.page = self.page.filter(|p| *p >= 1);
        let clean_excerpt = self
            .excerpt
            .as_deref()
            .map(collapse_ws)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                let q = collapse_ws(&self.quote);
                if q.is_empty() {
                    None
                } else {
                    Some(q)
                }
            })
            .map(|s| truncate_chars(&s, 160));
        self.quote = clean_excerpt.clone().unwrap_or_default();
        self.excerpt = clean_excerpt;
        if self.confidence.as_deref().unwrap_or("").trim().is_empty() {
            self.confidence = Some(if is_missing_evidence_value(&self.value) {
                "missing".to_string()
            } else if self.page.is_some() && self.excerpt.is_some() {
                "exact".to_string()
            } else {
                "inferred".to_string()
            });
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceRow {
    pub document_key: String,
    pub title: String,
    #[serde(default)]
    pub year: Option<i64>,
    #[serde(default)]
    pub venue: String,
    pub cells: BTreeMap<String, EvidenceCell>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceMatrix {
    pub id: String,
    pub name: String,
    pub columns: Vec<String>,
    pub rows: Vec<EvidenceRow>,
    pub updated_at: String,
}

fn load_matrices(state: &AppState) -> Vec<EvidenceMatrix> {
    let mut matrices = state
        .load_app_state_value(EVIDENCE_MATRICES_KEY)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<Vec<EvidenceMatrix>>(v).ok())
        .unwrap_or_default();
    for m in &mut matrices {
        for row in &mut m.rows {
            for cell in row.cells.values_mut() {
                *cell = cell.clone().normalize();
            }
        }
    }
    matrices
}

fn save_matrices(state: &AppState, matrices: &[EvidenceMatrix]) {
    if let Ok(v) = serde_json::to_value(matrices) {
        let _ = state.save_app_state_value(EVIDENCE_MATRICES_KEY, &v);
    }
}

/// GET /v1/evidence-matrix
pub async fn evidence_matrix_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let matrices = load_matrices(&state);
    Json(json!({ "matrices": matrices }))
}

/// DELETE /v1/evidence-matrix/{id}
pub async fn evidence_matrix_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let mut matrices = load_matrices(&state);
    let before = matrices.len();
    matrices.retain(|m| m.id != id);
    save_matrices(&state, &matrices);
    Json(json!({ "deleted": before != matrices.len() }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceExtractRequest {
    #[serde(default)]
    pub document_keys: Vec<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub matrix_id: Option<String>,
}

fn resolve_document_keys_for_category(state: &AppState, category: &str) -> Vec<String> {
    let target = category.trim();
    if target.is_empty() {
        return Vec::new();
    }
    let meta_map = state
        .load_app_state_value("documents.meta")
        .ok()
        .flatten()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let mut exact_keys: HashSet<String> = HashSet::new();
    let mut ci_keys: HashSet<String> = HashSet::new();
    let target_low = target.to_lowercase();

    for (k, v) in &meta_map {
        if v.get("deleted").and_then(|d| d.as_bool()).unwrap_or(false) {
            continue;
        }
        let Some(cats) = v.get("categories").and_then(|c| c.as_array()) else {
            continue;
        };
        let key_str = v
            .get("key")
            .and_then(|kv| kv.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(k.as_str())
            .to_string();
        for c in cats {
            if let Some(cs) = c.as_str() {
                let ct = cs.trim();
                if ct == target {
                    exact_keys.insert(key_str.clone());
                } else if ct.to_lowercase() == target_low {
                    ci_keys.insert(key_str.clone());
                }
            }
        }
    }

    let matched = if !exact_keys.is_empty() {
        exact_keys
    } else {
        ci_keys
    };
    if matched.is_empty() {
        return Vec::new();
    }

    // 按文献更新时间降序返回真实存在的文档 key
    let mut ordered = Vec::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, key FROM documents ORDER BY updated_at DESC, added_at DESC",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for (id, key) in rows.flatten() {
                    let canonical = if key.trim().is_empty() { id.clone() } else { key.clone() };
                    if matched.contains(&canonical) || matched.contains(&id) {
                        ordered.push(canonical);
                    }
                }
            }
        }
    }
    if ordered.is_empty() {
        let mut fallback: Vec<String> = matched.into_iter().collect();
        fallback.sort();
        return fallback;
    }
    ordered
}

fn format_page_numbered_context(
    pages: &[(i64, String)],
    max_pages: usize,
    per_page_chars: usize,
    total_char_budget: usize,
) -> String {
    let mut out = String::new();
    for (pnum, text) in pages.iter().filter(|(p, _)| *p >= 1).take(max_pages) {
        let clean = collapse_ws(text);
        if clean.is_empty() {
            continue;
        }
        let chunk = format!(
            "[Page {pnum}]\n{}\n\n",
            truncate_chars(&clean, per_page_chars)
        );
        if out.chars().count() + chunk.chars().count() > total_char_budget && !out.is_empty() {
            break;
        }
        out.push_str(&chunk);
    }
    out
}

/// POST /v1/evidence-matrix/extract
pub async fn evidence_matrix_extract(
    State(state): State<Arc<AppState>>,
    Json(req): Json<EvidenceExtractRequest>,
) -> Response {
    let mut resolved_keys: Vec<String> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    for k in &req.document_keys {
        let kt = k.trim();
        if !kt.is_empty() && seen_keys.insert(kt.to_string()) {
            resolved_keys.push(kt.to_string());
        }
    }
    let category_name = req
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref cat) = category_name {
        for k in resolve_document_keys_for_category(&state, cat) {
            if seen_keys.insert(k.clone()) {
                resolved_keys.push(k);
            }
        }
    }
    if resolved_keys.is_empty() {
        let msg = if category_name.is_some() {
            "该书架分类下暂无论文"
        } else {
            "请至少选择一篇论文"
        };
        return api_err(StatusCode::BAD_REQUEST, msg).into_response();
    }

    let columns: Vec<String> = if req.columns.is_empty() {
        DEFAULT_EVIDENCE_COLUMNS
            .iter()
            .map(|s| (*s).to_string())
            .collect()
    } else {
        let cleaned: Vec<String> = req
            .columns
            .iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .collect();
        if cleaned.is_empty() {
            DEFAULT_EVIDENCE_COLUMNS
                .iter()
                .map(|s| (*s).to_string())
                .collect()
        } else {
            cleaned
        }
    };

    let cfg = Arc::new(load_cfg(&state));
    let ai_ready = is_config_ready(&cfg);
    let columns_arc = Arc::new(columns.clone());

    // 先批量预读取论文元数据与带页码正文，再并发执行独立抽取（并发上限 4，结果严格保序）
    struct ExtractWorkItem {
        idx: usize,
        doc_key: String,
        title: String,
        year: Option<i64>,
        venue: String,
        pages: Vec<(i64, String)>,
        page_context: String,
    }

    let mut work_items = Vec::new();
    for (idx, doc_key) in resolved_keys.iter().take(20).enumerate() {
        let (doc_id, title, year, venue) = state
            .db_lock()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT id, title, year, COALESCE(venue, '') FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                    params![doc_key],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<i64>>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    },
                )
                .optional()
                .ok()
                .flatten()
            })
            .unwrap_or_else(|| (doc_key.clone(), doc_key.clone(), None, String::new()));

        let mut pages = load_doc_pages_ordered(&state, &doc_id);
        if pages.is_empty() && doc_id != *doc_key {
            pages = load_doc_pages_ordered(&state, doc_key);
        }
        let page_context = format_page_numbered_context(&pages, 16, 750, 9500);
        work_items.push(ExtractWorkItem {
            idx,
            doc_key: doc_key.clone(),
            title,
            year,
            venue,
            pages,
            page_context,
        });
    }

    let cols_json_arc = Arc::new(serde_json::to_string(&columns).unwrap_or_default());
    let mut indexed_rows: Vec<(usize, EvidenceRow)> = stream::iter(work_items)
        .map(|item| {
            let st = state.clone();
            let cfg_c = cfg.clone();
            let cols_c = columns_arc.clone();
            let cols_json_c = cols_json_arc.clone();
            async move {
                let mut cells: BTreeMap<String, EvidenceCell> = BTreeMap::new();
                if ai_ready && !item.page_context.trim().is_empty() {
                    let messages = vec![
                        ChatMessage {
                            role: "system".into(),
                            content: "你是学术文献证据矩阵抽取引擎。根据给定的带 [Page N] 标记的论文正文，为每个请求的维度抽取结构化证据。严格输出合法 JSON 对象，键为请求的列名，值为 {\"value\": \"简明结论(<=80字；若全文确实未提及则填未提及)\", \"page\": 整数页码(>=1)或null, \"excerpt\": \"该页原文逐字依据片段(<=160字)\", \"confidence\": \"exact\"|\"inferred\"|\"missing\"}。严禁编造页码或片段，不要输出任何 markdown 代码块或额外解释。".into(),
                        },
                        ChatMessage {
                            role: "user".into(),
                            content: format!(
                                "论文标题：{}\n需要抽取的列：{}\n论文带页码全文摘录：\n{}",
                                item.title,
                                cols_json_c,
                                item.page_context
                            ),
                        },
                    ];
                    if let Ok(reply) = st.ai_client.chat(&cfg_c, &messages).await {
                        if let Some(parsed) = extract_json_object(&reply.content) {
                            for col in cols_c.iter() {
                                if let Some(obj) = parsed.get(col) {
                                    let val = obj
                                        .get("value")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or_else(|| obj.as_str().unwrap_or(""))
                                        .trim()
                                        .to_string();
                                    let ai_page = obj
                                        .get("page")
                                        .and_then(|v| v.as_u64())
                                        .and_then(|p| u32::try_from(p).ok())
                                        .filter(|p| *p >= 1);
                                    let ai_excerpt = obj
                                        .get("excerpt")
                                        .or_else(|| obj.get("quote"))
                                        .and_then(|v| v.as_str())
                                        .map(collapse_ws)
                                        .filter(|s| !s.is_empty());
                                    let ai_conf = obj
                                        .get("confidence")
                                        .and_then(|v| v.as_str())
                                        .map(|s| s.trim().to_lowercase())
                                        .filter(|s| matches!(s.as_str(), "exact" | "inferred" | "missing"));

                                    let verified = verify_and_anchor_cell(
                                        col,
                                        &val,
                                        ai_page,
                                        ai_excerpt.as_deref(),
                                        ai_conf.as_deref(),
                                        &item.pages,
                                    );
                                    cells.insert(col.clone(), verified);
                                }
                            }
                        }
                    }
                }

                // 若无 AI 或个别列未抽出，基于带页码全文启发式精准定位页码与原文摘录
                for col in cols_c.iter() {
                    if cells.contains_key(col) {
                        continue;
                    }
                    cells.insert(col.clone(), heuristic_extract_column(col, &item.pages));
                }

                (
                    item.idx,
                    EvidenceRow {
                        document_key: item.doc_key,
                        title: item.title,
                        year: item.year,
                        venue: item.venue,
                        cells,
                    },
                )
            }
        })
        .buffer_unordered(4)
        .collect()
        .await;

    indexed_rows.sort_by_key(|(idx, _)| *idx);
    let rows: Vec<EvidenceRow> = indexed_rows.into_iter().map(|(_, row)| row).collect();

    let default_name = match category_name {
        Some(ref cat) => format!("{cat} 证据矩阵（{} 篇）", rows.len()),
        None => format!("跨论文证据矩阵（{} 篇）", rows.len()),
    };
    let matrix = EvidenceMatrix {
        id: req
            .matrix_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("mx-{}", &Uuid::new_v4().simple().to_string()[..12])),
        name: if req.name.trim().is_empty() {
            default_name
        } else {
            req.name.trim().to_string()
        },
        columns,
        rows,
        updated_at: now_iso(),
    };

    let mut all = load_matrices(&state);
    all.retain(|m| m.id != matrix.id);
    all.insert(0, matrix.clone());
    all.truncate(30);
    save_matrices(&state, &all);

    Json(json!({ "ok": true, "matrix": matrix })).into_response()
}

fn is_missing_evidence_value(val: &str) -> bool {
    let t = val.trim();
    if t.is_empty() {
        return true;
    }
    let low = t.to_lowercase();
    matches!(
        low.as_str(),
        "—" | "-" | "n/a" | "na" | "none" | "null" | "未提及" | "无" | "暂无" | "not mentioned" | "not specified"
    )
}

fn split_evidence_sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.split('\n') {
        let line_clean = collapse_ws(line);
        if line_clean.is_empty() {
            continue;
        }
        // 避免把 URL 中的点切碎，仅在句末标点后加空格处或中文句号处切分
        let mut buf = String::new();
        let chars: Vec<char> = line_clean.chars().collect();
        for i in 0..chars.len() {
            let ch = chars[i];
            buf.push(ch);
            let is_cn_end = matches!(ch, '。' | '；' | '！' | '？');
            let is_en_end = matches!(ch, '.' | ';' | '!' | '?')
                && chars.get(i + 1).map(|n| n.is_whitespace()).unwrap_or(true)
                && !buf.to_lowercase().ends_with("fig.")
                && !buf.to_lowercase().ends_with("et al.")
                && !buf.to_lowercase().ends_with("e.g.")
                && !buf.to_lowercase().ends_with("i.e.")
                && !buf.to_lowercase().ends_with("vs.");
            if is_cn_end || is_en_end {
                let s = collapse_ws(&buf);
                if s.chars().count() >= 10 {
                    out.push(s);
                }
                buf.clear();
            }
        }
        let rem = collapse_ws(&buf);
        if rem.chars().count() >= 10 {
            out.push(rem);
        }
    }
    out
}

fn extract_search_tokens(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut seen = HashSet::new();
    let mut cur = String::new();
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '%' {
            cur.push(ch.to_ascii_lowercase());
        } else {
            if cur.len() >= 2 && seen.insert(cur.clone()) {
                tokens.push(cur.clone());
            }
            cur.clear();
        }
    }
    if cur.len() >= 2 && seen.insert(cur.clone()) {
        tokens.push(cur);
    }
    // 中文二元组
    let cjk: Vec<char> = text
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect();
    for w in cjk.windows(2) {
        let s: String = w.iter().collect();
        if seen.insert(s.clone()) {
            tokens.push(s);
        }
    }
    tokens
}

fn find_verbatim_anchor_in_page(page_text: &str, needle_terms: &[String], excerpt_hint: Option<&str>) -> Option<(String, bool)> {
    let sentences = split_evidence_sentences(page_text);
    if let Some(hint) = excerpt_hint.map(collapse_ws).filter(|s| s.chars().count() >= 8) {
        let hint_low = hint.to_lowercase();
        let probe: String = hint_low.chars().take(36).collect();
        for sent in &sentences {
            let sl = sent.to_lowercase();
            if sl.contains(&hint_low) || (!probe.is_empty() && sl.contains(&probe)) {
                return Some((truncate_chars(sent, 160), true));
            }
        }
        // 退化检查整页文本包含
        let full_clean = collapse_ws(page_text);
        if full_clean.to_lowercase().contains(&probe) {
            return Some((truncate_chars(&hint, 160), true));
        }
    }
    if needle_terms.is_empty() {
        return None;
    }
    let mut best: Option<(usize, String)> = None;
    for sent in &sentences {
        let sl = sent.to_lowercase();
        let hits = needle_terms.iter().filter(|t| sl.contains(t.as_str())).count();
        if hits > 0 {
            let replace = match &best {
                None => true,
                Some((bh, bs)) => hits > *bh || (hits == *bh && sent.len() < bs.len()),
            };
            if replace {
                best = Some((hits, truncate_chars(sent, 160)));
            }
        }
    }
    best.map(|(hits, s)| (s, hits >= 2))
}

fn verify_and_anchor_cell(
    col: &str,
    ai_value: &str,
    ai_page: Option<u32>,
    ai_excerpt: Option<&str>,
    ai_confidence: Option<&str>,
    pages: &[(i64, String)],
) -> EvidenceCell {
    if is_missing_evidence_value(ai_value) {
        let fallback = heuristic_extract_column(col, pages);
        if fallback.confidence.as_deref() == Some("exact") {
            return fallback;
        }
        return EvidenceCell {
            value: "未提及".into(),
            page: None,
            excerpt: None,
            confidence: Some("missing".into()),
            quote: String::new(),
        };
    }

    let valid_pages: Vec<(u32, &str)> = pages
        .iter()
        .filter_map(|(p, t)| {
            if *p >= 1 {
                u32::try_from(*p).ok().map(|pu| (pu, t.as_str()))
            } else {
                None
            }
        })
        .collect();

    if valid_pages.is_empty() {
        let ex = ai_excerpt.map(|s| truncate_chars(&collapse_ws(s), 160));
        return EvidenceCell {
            value: ai_value.trim().to_string(),
            page: ai_page,
            quote: ex.clone().unwrap_or_default(),
            excerpt: ex,
            confidence: Some(ai_confidence.unwrap_or("inferred").to_string()),
        };
    }

    let mut terms = extract_search_tokens(ai_value);
    if let Some(ex) = ai_excerpt {
        for t in extract_search_tokens(ex) {
            if !terms.contains(&t) {
                terms.push(t);
            }
        }
    }

    // 1) 优先在 AI 给出的页码上核验原文依据
    if let Some(p) = ai_page {
        if let Some((_, ptext)) = valid_pages.iter().find(|(pn, _)| *pn == p) {
            if let Some((verbatim, exact)) = find_verbatim_anchor_in_page(ptext, &terms, ai_excerpt) {
                let conf = if exact || ai_confidence == Some("exact") {
                    "exact"
                } else {
                    "inferred"
                };
                return EvidenceCell {
                    value: ai_value.trim().to_string(),
                    page: Some(p),
                    quote: verbatim.clone(),
                    excerpt: Some(verbatim),
                    confidence: Some(conf.to_string()),
                };
            }
        }
    }

    // 2) 若 AI 未给页码或该页未匹配，跨全部页定位真实依据页与逐字摘录
    let mut best_page: Option<(usize, u32, String, bool)> = None;
    for (pn, ptext) in &valid_pages {
        if let Some((verbatim, exact)) = find_verbatim_anchor_in_page(ptext, &terms, ai_excerpt) {
            let vl = verbatim.to_lowercase();
            let score = terms.iter().filter(|t| vl.contains(t.as_str())).count()
                + if exact { 3 } else { 0 };
            let better = match &best_page {
                None => true,
                Some((bs, _, _, _)) => score > *bs,
            };
            if better {
                best_page = Some((score, *pn, verbatim, exact));
            }
        }
    }
    if let Some((_, pn, verbatim, exact)) = best_page {
        return EvidenceCell {
            value: ai_value.trim().to_string(),
            page: Some(pn),
            quote: verbatim.clone(),
            excerpt: Some(verbatim),
            confidence: Some(if exact { "exact" } else { "inferred" }.to_string()),
        };
    }

    // 3) 退回按列启发式定位页码与摘录，确保非空单元格具备真实页码溯源
    let heur = heuristic_extract_column(col, pages);
    if let (Some(hp), Some(hex)) = (heur.page, heur.excerpt) {
        return EvidenceCell {
            value: ai_value.trim().to_string(),
            page: Some(hp),
            quote: hex.clone(),
            excerpt: Some(hex),
            confidence: Some("inferred".to_string()),
        };
    }

    let (first_p, first_text) = valid_pages[0];
    let first_excerpt = truncate_chars(&collapse_ws(first_text), 160);
    EvidenceCell {
        value: ai_value.trim().to_string(),
        page: Some(first_p),
        quote: first_excerpt.clone(),
        excerpt: if first_excerpt.is_empty() { None } else { Some(first_excerpt) },
        confidence: Some("inferred".to_string()),
    }
}

pub(crate) fn heuristic_extract_column(col: &str, pages: &[(i64, String)]) -> EvidenceCell {
    static RE_CODE_URL: OnceLock<Regex> = OnceLock::new();
    let re_code_url = RE_CODE_URL.get_or_init(|| {
        Regex::new(
            r#"(?i)https?://(?:github\.com|gitlab\.com|huggingface\.co|gitee\.com|bitbucket\.org|[a-z0-9.-]+\.(?:github\.io|org|com|edu|io))/[^\s),;\]"'>]+"#,
        )
        .unwrap()
    });

    let valid_pages: Vec<(u32, &str)> = pages
        .iter()
        .filter_map(|(p, t)| {
            if *p >= 1 {
                u32::try_from(*p).ok().map(|pu| (pu, t.as_str()))
            } else {
                None
            }
        })
        .collect();

    if valid_pages.is_empty() {
        return EvidenceCell {
            value: "未提及".into(),
            page: None,
            excerpt: None,
            confidence: Some("missing".into()),
            quote: String::new(),
        };
    }

    let low_col = col.to_lowercase();
    let is_code_col = low_col.contains("代码")
        || low_col.contains("链接")
        || low_col.contains("开源")
        || low_col.contains("code")
        || low_col.contains("github")
        || low_col.contains("repo")
        || low_col.contains("url");

    // 优先为「代码链接」精确抓取真实 URL 与页码
    if is_code_col {
        for (pnum, text) in &valid_pages {
            for sent in split_evidence_sentences(text) {
                if let Some(m) = re_code_url.find(&sent) {
                    let url = m
                        .as_str()
                        .trim_end_matches(|c: char| matches!(c, '.' | ',' | ';' | ')' | ']' | '}'))
                        .to_string();
                    let excerpt = truncate_chars(&sent, 160);
                    return EvidenceCell {
                        value: url,
                        page: Some(*pnum),
                        quote: excerpt.clone(),
                        excerpt: Some(excerpt),
                        confidence: Some("exact".into()),
                    };
                }
            }
        }
    }

    let is_dataset_col = low_col.contains("数据")
        || low_col.contains("dataset")
        || low_col.contains("benchmark");
    let is_metric_col = low_col.contains("指标")
        || low_col.contains("结果")
        || low_col.contains("metric")
        || low_col.contains("result")
        || low_col.contains("性能");
    let is_method_col = low_col.contains("方法")
        || low_col.contains("公式")
        || low_col.contains("架构")
        || low_col.contains("method")
        || low_col.contains("formula")
        || low_col.contains("architecture");
    let is_cost_col = low_col.contains("复杂")
        || low_col.contains("显存")
        || low_col.contains("速度")
        || low_col.contains("cost")
        || low_col.contains("speed")
        || low_col.contains("flops");
    let is_limit_col = low_col.contains("局限")
        || low_col.contains("不足")
        || low_col.contains("limit")
        || low_col.contains("weakness");

    let kws: Vec<String> = if is_dataset_col {
        vec![
            "dataset", "datasets", "imagenet", "coco", "benchmark", "cifar", "ade20k",
            "brats", "cityscapes", "kitti", "squad", "mnli", "cbct", "lidc", "luna16",
            "数据集", "测试集", "训练集",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    } else if is_metric_col {
        vec![
            "accuracy", "top-1", "psnr", "ssim", "fid", "miou", "dice", "f1", "auc",
            "mae", "rmse", "bleu", "rouge", "outperforms", "achieves", "metric",
            "准确率", "指标", "提升",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    } else if is_code_col {
        vec![
            "github", "gitlab", "huggingface", "source code", "code is available",
            "code will be released", "repository", "open-source", "开源", "代码",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    } else if is_cost_col {
        vec![
            "o(n", "complexity", "flops", "gflops", "throughput", "latency", "memory",
            "gpu", "params", "parameters", "runtime", "复杂度", "显存",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    } else if is_limit_col {
        vec![
            "limitation", "limitations", "future work", "drawback", "shortcoming",
            "bottleneck", "however", "fails to", "局限", "不足",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    } else if is_method_col {
        vec![
            "propose", "introduce", "method", "architecture", "framework", "approach",
            "formula", "equation", "objective", "loss", "attention", "diffusion",
            "提出", "方法", "公式", "架构",
        ]
        .into_iter()
        .map(str::to_string)
        .collect()
    } else {
        let mut custom = extract_search_tokens(col);
        if custom.is_empty() {
            custom.push(low_col.clone());
        }
        custom
    };

    let mut best: Option<(usize, u32, String)> = None;
    for (pnum, text) in &valid_pages {
        for sent in split_evidence_sentences(text) {
            if sent.chars().count() < 16 {
                continue;
            }
            let low = sent.to_lowercase();
            let mut score: usize = 0;
            for kw in &kws {
                if low.contains(kw.as_str()) {
                    score += 2;
                }
            }
            if score == 0 {
                continue;
            }
            if is_metric_col && sent.chars().any(|c| c.is_ascii_digit()) {
                score += 2;
                if sent.contains('%') || low.contains("db") || low.contains("psnr") || low.contains("ssim") {
                    score += 2;
                }
            }
            if is_method_col && (sent.contains('=') || sent.contains('\\') || low.contains("eq.")) {
                score += 2;
            }
            let replace = match &best {
                None => true,
                Some((bs, _, bsent)) => score > *bs || (score == *bs && sent.len() < bsent.len()),
            };
            if replace {
                best = Some((score, *pnum, sent));
            }
        }
    }

    if let Some((score, pnum, sent)) = best {
        let value = truncate_chars(&sent, 100);
        let excerpt = truncate_chars(&sent, 160);
        return EvidenceCell {
            value,
            page: Some(pnum),
            quote: excerpt.clone(),
            excerpt: Some(excerpt),
            confidence: Some(if score >= 2 { "exact" } else { "inferred" }.into()),
        };
    }

    EvidenceCell {
        value: "未提及".into(),
        page: None,
        excerpt: None,
        confidence: Some("missing".into()),
        quote: String::new(),
    }
}

pub(crate) fn extract_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if v.is_object() || v.is_array() {
            return Some(v);
        }
    }
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end > start {
        serde_json::from_str::<Value>(&trimmed[start..=end]).ok()
    } else {
        None
    }
}

fn escape_latex_cell(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\textbackslash{}"),
            '&' => out.push_str("\\&"),
            '%' => out.push_str("\\%"),
            '$' => out.push_str("\\$"),
            '#' => out.push_str("\\#"),
            '_' => out.push_str("\\_"),
            '{' => out.push_str("\\{"),
            '}' => out.push_str("\\}"),
            '^' => out.push_str("\\^{}"),
            '~' => out.push_str("\\~{}"),
            '\n' | '\r' => out.push(' '),
            other => out.push(other),
        }
    }
    collapse_ws(&out)
}

fn sanitize_latex_label(id: &str) -> String {
    let s: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = s.trim_matches('_');
    if trimmed.is_empty() {
        "evidence_matrix".to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn render_matrix_booktabs_latex(matrix: &EvidenceMatrix) -> String {
    let col_count = matrix.columns.len().max(1);
    let col_width = (12.8 / (col_count as f64)).clamp(2.2, 4.0);
    let col_spec = format!(
        "l{}",
        format!("p{{{col_width:.1}cm}}").repeat(matrix.columns.len())
    );
    let mut out = String::new();
    out.push_str("% Generated by ReadX Evidence Matrix (requires \\usepackage{booktabs})\n");
    out.push_str("\\begin{table*}[t]\n\\centering\n\\small\n");
    out.push_str(&format!(
        "\\caption{{{}}}\n\\label{{tab:{}}}\n",
        escape_latex_cell(&matrix.name),
        sanitize_latex_label(&matrix.id)
    ));
    out.push_str(&format!("\\begin{{tabular}}{{{col_spec}}}\n\\toprule\n"));
    out.push_str("\\textbf{Paper}");
    for col in &matrix.columns {
        out.push_str(" & \\textbf{");
        out.push_str(&escape_latex_cell(col));
        out.push('}');
    }
    out.push_str(" \\\\\n\\midrule\n");
    for row in &matrix.rows {
        let short_title = truncate_chars(&row.title, 40);
        let year_sfx = row.year.map(|y| format!(" ({y})")).unwrap_or_default();
        out.push_str(&escape_latex_cell(&format!("{short_title}{year_sfx}")));
        for col in &matrix.columns {
            let cell = row.cells.get(col);
            let txt = cell
                .map(|c| c.value.trim())
                .filter(|v| !v.is_empty())
                .unwrap_or("—");
            out.push_str(" & ");
            out.push_str(&escape_latex_cell(txt));
        }
        out.push_str(" \\\\\n");
    }
    out.push_str("\\bottomrule\n\\end{tabular}\n\\end{table*}\n");
    out
}

pub(crate) fn write_latex_table_to_project_src(
    src_dir: &std::path::Path,
    requested_rel: Option<&str>,
    latex: &str,
) -> Result<(String, String), String> {
    std::fs::create_dir_all(src_dir)
        .map_err(|e| format!("无法初始化 LaTeX 源码目录: {e}"))?;

    let raw_rel = requested_rel
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("tables/evidence_matrix.tex");
    let normalized_rel = raw_rel.replace('\\', "/");
    let rel_with_ext = if normalized_rel.to_lowercase().ends_with(".tex") {
        normalized_rel
    } else {
        format!("{normalized_rel}.tex")
    };

    let clean_path = validate_rel_path(&rel_with_ext)
        .map_err(|e| format!("非法的目标文件路径: {e}"))?;
    let clean_rel = clean_path.to_string_lossy().replace('\\', "/");
    let full = resolve_safe_in_dir(src_dir, &clean_rel)
        .map_err(|e| format!("非法的目标文件路径: {e}"))?;

    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建目标目录失败: {e}"))?;
    }
    std::fs::write(&full, latex).map_err(|e| format!("写入 LaTeX 表格文件失败: {e}"))?;

    let include_snippet = format!("\\input{{{clean_rel}}}");
    Ok((clean_rel, include_snippet))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceExportLatexRequest {
    pub matrix_id: String,
    #[serde(default)]
    pub latex_project_id: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
}

/// POST /v1/evidence-matrix/export-latex
pub async fn evidence_matrix_export_latex(
    State(state): State<Arc<AppState>>,
    Json(req): Json<EvidenceExportLatexRequest>,
) -> Response {
    let matrices = load_matrices(&state);
    let Some(matrix) = matrices.into_iter().find(|m| m.id == req.matrix_id) else {
        return api_err(StatusCode::NOT_FOUND, "未找到对应的证据矩阵").into_response();
    };
    let latex = render_matrix_booktabs_latex(&matrix);
    let mut written_path: Option<String> = None;
    let mut include_snippet: Option<String> = None;

    if let Some(proj_id) = req
        .latex_project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if proj_id.contains('/') || proj_id.contains('\\') || proj_id == "." || proj_id == ".." {
            return api_err(StatusCode::BAD_REQUEST, "非法的 LaTeX 工程编号").into_response();
        }
        let exists: bool = state
            .db_lock()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT 1 FROM latex_projects WHERE id = ?1 LIMIT 1",
                    params![proj_id],
                    |_| Ok(true),
                )
                .optional()
                .ok()
                .flatten()
            })
            .unwrap_or(false);
        if !exists {
            return api_err(StatusCode::NOT_FOUND, "未找到对应的 LaTeX 工程").into_response();
        }
        let sdir = state.cfg.latex_projects_dir().join(proj_id).join("src");
        match write_latex_table_to_project_src(&sdir, req.file_path.as_deref(), &latex) {
            Ok((rel, snippet)) => {
                written_path = Some(rel);
                include_snippet = Some(snippet);
            }
            Err(msg) => {
                return api_err(StatusCode::BAD_REQUEST, msg).into_response();
            }
        }
    }

    Json(json!({
        "ok": true,
        "latex": latex,
        "writtenPath": written_path,
        "includeSnippet": include_snippet,
    }))
    .into_response()
}

// ============================================================================
// #6 Global Cross-Source Local Hybrid Spotlight Search
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct SpotlightQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub sources: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotlightHit {
    pub kind: String, // "paper" | "translation" | "annotation" | "memory" | "mail" | "latex"
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub snippet: String,
    pub score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mail_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
}

fn char_bigrams(s: &str) -> HashSet<String> {
    let chars: Vec<char> = s
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let mut set = HashSet::new();
    if chars.len() == 1 {
        set.insert(chars[0].to_string());
        return set;
    }
    for w in chars.windows(2) {
        set.insert(format!("{}{}", w[0], w[1]));
    }
    set
}

pub(crate) fn hybrid_text_score(query: &str, text: &str) -> f64 {
    let q_low = query.trim().to_lowercase();
    if q_low.is_empty() || text.trim().is_empty() {
        return 0.0;
    }
    let t_low = text.to_lowercase();
    let mut score = 0.0;
    // 1) 精确短语匹配（BM25 主权）
    if t_low.contains(&q_low) {
        score += 5.0;
    }
    // 2) 分词覆盖度
    let tokens: Vec<&str> = q_low
        .split(|c: char| !c.is_alphanumeric() && !('\u{4e00}'..='\u{9fff}').contains(&c))
        .filter(|t| t.chars().count() >= 2)
        .collect();
    if !tokens.is_empty() {
        let mut hits = 0usize;
        for tok in &tokens {
            if t_low.contains(tok) {
                hits += 1;
            }
        }
        score += 3.5 * (hits as f64 / tokens.len() as f64);
    }
    // 3) 字符 2-gram 模糊语义召回（对中文与拼写变体特别有效）
    let q_bg = char_bigrams(&q_low);
    if !q_bg.is_empty() {
        let t_sample = truncate_chars(&t_low, 1600);
        let t_bg = char_bigrams(&t_sample);
        let inter = q_bg.intersection(&t_bg).count() as f64;
        let recall = inter / (q_bg.len() as f64);
        if recall >= 0.45 {
            score += recall * 2.5;
        }
    }
    score
}

fn build_snippet(query: &str, text: &str) -> String {
    let clean = collapse_ws(text);
    let q_low = query.trim().to_lowercase();
    let low = clean.to_lowercase();
    if let Some(pos) = low.find(&q_low) {
        let start = clean.floor_char_boundary(pos.saturating_sub(50));
        let end = clean.ceil_char_boundary((pos + q_low.len() + 130).min(clean.len()));
        let prefix = if start > 0 { "…" } else { "" };
        let suffix = if end < clean.len() { "…" } else { "" };
        format!("{prefix}{}{suffix}", &clean[start..end])
    } else {
        truncate_chars(&clean, 170)
    }
}

/// 提取用于 SQL `instr(lower(col), ?)` 预过滤的安全候选子串，
/// 将无效行的过滤下推到 SQLite C 引擎，避免把上万条非匹配文本拷贝进 Rust 再做 bigram 评分。
fn spotlight_sql_terms(query: &str) -> Vec<String> {
    let q_low = query.trim().to_lowercase();
    if q_low.is_empty() {
        return Vec::new();
    }
    let mut terms: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_term = |t: String| {
        if !t.is_empty() && seen.insert(t.clone()) {
            terms.push(t);
        }
    };

    push_term(q_low.clone());
    for tok in q_low
        .split(|c: char| !c.is_alphanumeric() && !('\u{4e00}'..='\u{9fff}').contains(&c))
        .filter(|t| t.chars().count() >= 2)
    {
        push_term(tok.to_string());
    }
    // 对短查询补充适量 2-gram，保证字符级模糊召回（recall >= 0.45）不被 SQL 预过滤漏掉
    let non_ws: Vec<char> = q_low.chars().filter(|c| !c.is_whitespace()).collect();
    if non_ws.len() >= 2 && non_ws.len() <= 16 {
        let need = ((non_ws.len().saturating_sub(1) as f64) * 0.55).floor() as usize + 1;
        for w in non_ws.windows(2).take(need.min(8)) {
            push_term(format!("{}{}", w[0], w[1]));
        }
    }
    terms.truncate(10);
    terms
}

fn build_instr_or_clause(col_expr: &str, count: usize) -> String {
    (1..=count)
        .map(|i| format!("instr(lower({col_expr}), ?{i}) > 0"))
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// GET /v1/search/spotlight?q=...&limit=30
pub async fn spotlight_search(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SpotlightQuery>,
) -> impl IntoResponse {
    let query = q.q.trim().to_string();
    if query.is_empty() {
        return Json(json!({ "query": "", "hits": [], "counts": {} }));
    }
    let limit = q.limit.unwrap_or(36).clamp(1, 100);
    let allowed: Option<HashSet<String>> = q.sources.as_ref().map(|s| {
        s.split(',')
            .map(|x| x.trim().to_lowercase())
            .filter(|x| !x.is_empty())
            .collect()
    });

    let st_bg = state.clone();
    let q_bg = query.clone();
    let hits = tokio::task::spawn_blocking(move || {
        let want = |k: &str| allowed.as_ref().map(|s| s.contains(k)).unwrap_or(true);
        let sql_terms = spotlight_sql_terms(&q_bg);
        let mut hits: Vec<SpotlightHit> = Vec::new();
        let mut doc_titles: HashMap<String, String> = HashMap::new();
        let mut latex_projects: Vec<(String, String)> = Vec::new();

        // 使用独立 WAL 只读连接，绝不持有全局写锁 `state.db_lock()` 扫描上万行或执行 WalkDir
        {
            let read_conn_owned = st_bg.open_read_conn().ok();
            let write_conn_guard = if read_conn_owned.is_none() {
                st_bg.db_lock().ok()
            } else {
                None
            };
            let conn_ref: Option<&rusqlite::Connection> = read_conn_owned
                .as_ref()
                .or_else(|| write_conn_guard.as_deref());

            if let Some(conn) = conn_ref {
                let deleted_ids = crate::search_index::load_deleted_doc_ids(conn);
                // 先加载文档标题映射（跳过回收站软删除文献）
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT id, key, title, COALESCE(translated_title, ''), COALESCE(authors, ''), COALESCE(venue, '') FROM documents",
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
                        for (doc_id, key, title, tr_title, authors, venue) in rows.flatten() {
                            if deleted_ids.contains(&doc_id) || deleted_ids.contains(&key) {
                                continue;
                            }
                            let display_title = if !tr_title.trim().is_empty() {
                                format!("{title} · {tr_title}")
                            } else {
                                title.clone()
                            };
                            doc_titles.insert(key.clone(), title.clone());
                            doc_titles.insert(doc_id, title.clone());
                            if want("paper") {
                                let s = hybrid_text_score(
                                    &q_bg,
                                    &format!("{display_title} {authors} {venue}"),
                                );
                                if s >= 1.8 {
                                    hits.push(SpotlightHit {
                                        kind: "paper".into(),
                                        id: format!("doc:{key}"),
                                        title,
                                        subtitle: if !venue.is_empty() {
                                            venue
                                        } else {
                                            "书库论文".into()
                                        },
                                        snippet: if !tr_title.is_empty() {
                                            tr_title
                                        } else {
                                            truncate_chars(&authors, 120)
                                        },
                                        score: s + 1.5,
                                        document_key: Some(key),
                                        page: Some(1),
                                        mail_id: None,
                                        project_id: None,
                                        file_path: None,
                                    });
                                }
                            }
                        }
                    }
                }

                // 1) 论文原文页（优先 CJK 双流 FTS5 -> 旧 FTS5 -> SQL 预过滤补充）
                if want("paper") {
                    let mut per_doc: HashMap<String, usize> = HashMap::new();
                    let mut seen_pages: HashSet<(String, i64)> = HashSet::new();
                    let mut fts_hits = 0usize;

                    if let Some((cjk_hits, _)) =
                        crate::search_index::search_pages_cjk_fts(conn, &q_bg, (limit * 3).max(24))
                    {
                        for ch in cjk_hits {
                            let Some(doc_id) = ch.get("key").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            if deleted_ids.contains(doc_id) {
                                continue;
                            }
                            let page = ch.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
                            if !seen_pages.insert((doc_id.to_string(), page)) {
                                continue;
                            }
                            let c = per_doc.entry(doc_id.to_string()).or_insert(0);
                            if *c >= 3 {
                                continue;
                            }
                            *c += 1;
                            fts_hits += 1;
                            let title = ch
                                .get("title")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                                .or_else(|| doc_titles.get(doc_id).cloned())
                                .unwrap_or_else(|| doc_id.to_string());
                            let before = ch.get("before").and_then(|v| v.as_str()).unwrap_or("");
                            let matched = ch.get("match").and_then(|v| v.as_str()).unwrap_or("");
                            let after = ch.get("after").and_then(|v| v.as_str()).unwrap_or("");
                            let raw_score = ch.get("score").and_then(|v| v.as_f64()).unwrap_or(3.0);
                            hits.push(SpotlightHit {
                                kind: "paper".into(),
                                id: format!("page:{doc_id}:{page}"),
                                title,
                                subtitle: format!("论文正文 · 第 {page} 页"),
                                snippet: format!("{before}{matched}{after}"),
                                score: raw_score.clamp(2.4, 12.0),
                                document_key: Some(doc_id.to_string()),
                                page: Some(page),
                                mail_id: None,
                                project_id: None,
                                file_path: None,
                            });
                        }
                    }

                    let fts_tokens: Vec<String> = q_bg
                        .to_lowercase()
                        .split(|c: char| {
                            !c.is_alphanumeric() && !('\u{4e00}'..='\u{9fff}').contains(&c)
                        })
                        .filter(|t| t.chars().count() >= 2)
                        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
                        .collect();
                    if fts_hits < limit && !fts_tokens.is_empty() {
                        let fts_query = fts_tokens.join(" OR ");
                        if let Ok(mut stmt) = conn.prepare(
                            "SELECT p.document_id, p.page, p.text
                             FROM document_pages_fts f
                             JOIN document_pages p ON p.rowid = f.rowid
                             WHERE document_pages_fts MATCH ?1
                             LIMIT 200",
                        ) {
                            if let Ok(rows) = stmt.query_map(params![fts_query], |r| {
                                Ok((
                                    r.get::<_, String>(0)?,
                                    r.get::<_, i64>(1)?,
                                    r.get::<_, String>(2)?,
                                ))
                            }) {
                                for (doc_id, page, text) in rows.flatten() {
                                    if deleted_ids.contains(&doc_id)
                                        || !seen_pages.insert((doc_id.clone(), page))
                                    {
                                        continue;
                                    }
                                    let s = hybrid_text_score(&q_bg, &text);
                                    if s >= 2.2 {
                                        let c = per_doc.entry(doc_id.clone()).or_insert(0);
                                        if *c >= 3 {
                                            continue;
                                        }
                                        *c += 1;
                                        fts_hits += 1;
                                        let title = doc_titles
                                            .get(&doc_id)
                                            .cloned()
                                            .unwrap_or_else(|| doc_id.clone());
                                        hits.push(SpotlightHit {
                                            kind: "paper".into(),
                                            id: format!("page:{doc_id}:{page}"),
                                            title,
                                            subtitle: format!("论文正文 · 第 {page} 页"),
                                            snippet: build_snippet(&q_bg, &text),
                                            score: s,
                                            document_key: Some(doc_id),
                                            page: Some(page),
                                            mail_id: None,
                                            project_id: None,
                                            file_path: None,
                                        });
                                    }
                                }
                            }
                        }
                    }

                    if fts_hits < limit && !sql_terms.is_empty() {
                        let where_clause = build_instr_or_clause("text", sql_terms.len());
                        let sql = format!(
                            "SELECT document_id, page, text FROM document_pages WHERE ({where_clause}) LIMIT 1000"
                        );
                        if let Ok(mut stmt) = conn.prepare(&sql) {
                            let param_refs = rusqlite::params_from_iter(sql_terms.iter());
                            if let Ok(rows) = stmt.query_map(param_refs, |r| {
                                Ok((
                                    r.get::<_, String>(0)?,
                                    r.get::<_, i64>(1)?,
                                    r.get::<_, String>(2)?,
                                ))
                            }) {
                                for (doc_id, page, text) in rows.flatten() {
                                    if deleted_ids.contains(&doc_id)
                                        || !seen_pages.insert((doc_id.clone(), page))
                                    {
                                        continue;
                                    }
                                    let s = hybrid_text_score(&q_bg, &text);
                                    if s >= 2.2 {
                                        let c = per_doc.entry(doc_id.clone()).or_insert(0);
                                        if *c >= 3 {
                                            continue;
                                        }
                                        *c += 1;
                                        let title = doc_titles
                                            .get(&doc_id)
                                            .cloned()
                                            .unwrap_or_else(|| doc_id.clone());
                                        hits.push(SpotlightHit {
                                            kind: "paper".into(),
                                            id: format!("page:{doc_id}:{page}"),
                                            title,
                                            subtitle: format!("论文正文 · 第 {page} 页"),
                                            snippet: build_snippet(&q_bg, &text),
                                            score: s,
                                            document_key: Some(doc_id),
                                            page: Some(page),
                                            mail_id: None,
                                            project_id: None,
                                            file_path: None,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }

                // 2) 中文译文（translations，SQL 预过滤下推）
                if want("translation") && !sql_terms.is_empty() {
                    let where_clause = build_instr_or_clause("target", sql_terms.len());
                    let sql = format!(
                        "SELECT document_id, para_hash, target FROM translations WHERE ({where_clause}) LIMIT 1000"
                    );
                    if let Ok(mut stmt) = conn.prepare(&sql) {
                        let param_refs = rusqlite::params_from_iter(sql_terms.iter());
                        if let Ok(rows) = stmt.query_map(param_refs, |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                            ))
                        }) {
                            let mut per_doc: HashMap<String, usize> = HashMap::new();
                            for (doc_id, ph, target) in rows.flatten() {
                                let s = hybrid_text_score(&q_bg, &target);
                                if s >= 2.4 {
                                    let c = per_doc.entry(doc_id.clone()).or_insert(0);
                                    if *c >= 2 {
                                        continue;
                                    }
                                    *c += 1;
                                    let page = ph
                                        .strip_prefix("page:")
                                        .and_then(|n| n.parse::<i64>().ok())
                                        .unwrap_or(1);
                                    let title = doc_titles
                                        .get(&doc_id)
                                        .cloned()
                                        .unwrap_or_else(|| doc_id.clone());
                                    hits.push(SpotlightHit {
                                        kind: "translation".into(),
                                        id: format!("tr:{doc_id}:{ph}"),
                                        title,
                                        subtitle: format!("中文译文 · 第 {page} 页"),
                                        snippet: build_snippet(&q_bg, &target),
                                        score: s + 0.3,
                                        document_key: Some(doc_id),
                                        page: Some(page),
                                        mail_id: None,
                                        project_id: None,
                                        file_path: None,
                                    });
                                }
                            }
                        }
                    }
                }

                // 3) 高亮批注与笔记（annotations，SQL 预过滤下推）
                if want("annotation") && !sql_terms.is_empty() {
                    let where_clause = build_instr_or_clause(
                        "COALESCE(note, '') || ' ' || COALESCE(quote, '')",
                        sql_terms.len(),
                    );
                    let sql = format!(
                        "SELECT id, document_id, page, COALESCE(quote, ''), COALESCE(note, '') FROM annotations WHERE ({where_clause}) LIMIT 800"
                    );
                    if let Ok(mut stmt) = conn.prepare(&sql) {
                        let param_refs = rusqlite::params_from_iter(sql_terms.iter());
                        if let Ok(rows) = stmt.query_map(param_refs, |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, i64>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                            ))
                        }) {
                            for (id, doc_id, page, quote, note) in rows.flatten() {
                                let combined = format!("{note} {quote}");
                                let s = hybrid_text_score(&q_bg, &combined);
                                if s >= 2.0 {
                                    let title = doc_titles
                                        .get(&doc_id)
                                        .cloned()
                                        .unwrap_or_else(|| doc_id.clone());
                                    hits.push(SpotlightHit {
                                        kind: "annotation".into(),
                                        id: format!("ann:{id}"),
                                        title,
                                        subtitle: format!("高亮批注 · 第 {page} 页"),
                                        snippet: build_snippet(&q_bg, &combined),
                                        score: s + 0.8,
                                        document_key: Some(doc_id),
                                        page: Some(page),
                                        mail_id: None,
                                        project_id: None,
                                        file_path: None,
                                    });
                                }
                            }
                        }
                    }
                }

                // 4) 灵枢长期记忆（researchbot_memories，SQL 预过滤下推）
                if want("memory") && !sql_terms.is_empty() {
                    let where_clause =
                        build_instr_or_clause("COALESCE(content, '')", sql_terms.len());
                    let sql = format!(
                        "SELECT id, COALESCE(scope, ''), COALESCE(kind, ''), COALESCE(content, '') FROM researchbot_memories WHERE enabled = 1 AND ({where_clause}) LIMIT 500"
                    );
                    if let Ok(mut stmt) = conn.prepare(&sql) {
                        let param_refs = rusqlite::params_from_iter(sql_terms.iter());
                        if let Ok(rows) = stmt.query_map(param_refs, |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                            ))
                        }) {
                            for (id, scope, kind, content) in rows.flatten() {
                                let s = hybrid_text_score(&q_bg, &content);
                                if s >= 2.0 {
                                    let first_line = content
                                        .lines()
                                        .map(str::trim)
                                        .find(|l| !l.is_empty())
                                        .unwrap_or("灵枢长期记忆");
                                    hits.push(SpotlightHit {
                                        kind: "memory".into(),
                                        id: format!("mem:{id}"),
                                        title: truncate_chars(first_line, 72),
                                        subtitle: format!("灵枢记忆 · {scope}/{kind}"),
                                        snippet: build_snippet(&q_bg, &content),
                                        score: s + 0.5,
                                        document_key: None,
                                        page: None,
                                        mail_id: None,
                                        project_id: None,
                                        file_path: None,
                                    });
                                }
                            }
                        }
                    }
                }

                // 5) 邮箱邮件（mail_messages，SQL 预过滤下推）
                if want("mail") && !sql_terms.is_empty() {
                    let where_clause = build_instr_or_clause(
                        "COALESCE(subject, '') || ' ' || COALESCE(sender_name, '') || ' ' || COALESCE(sender_email, '') || ' ' || COALESCE(snippet, '') || ' ' || COALESCE(body_text, '')",
                        sql_terms.len(),
                    );
                    let sql = format!(
                        "SELECT id, COALESCE(subject, ''), COALESCE(sender_name, ''), COALESCE(sender_email, ''), COALESCE(snippet, ''), COALESCE(body_text, '') FROM mail_messages WHERE ({where_clause}) ORDER BY sent_at DESC LIMIT 400"
                    );
                    if let Ok(mut stmt) = conn.prepare(&sql) {
                        let param_refs = rusqlite::params_from_iter(sql_terms.iter());
                        if let Ok(rows) = stmt.query_map(param_refs, |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                                r.get::<_, String>(5)?,
                            ))
                        }) {
                            for (id, subject, sname, semail, snip, body) in rows.flatten() {
                                let from = if !sname.trim().is_empty() {
                                    format!("{sname} <{semail}>")
                                } else {
                                    semail
                                };
                                let combined = format!(
                                    "{subject} {from} {snip} {}",
                                    truncate_chars(&body, 800)
                                );
                                let s = hybrid_text_score(&q_bg, &combined);
                                if s >= 2.0 {
                                    hits.push(SpotlightHit {
                                        kind: "mail".into(),
                                        id: format!("mail:{id}"),
                                        title: if subject.trim().is_empty() {
                                            "(无主题邮件)".into()
                                        } else {
                                            subject
                                        },
                                        subtitle: format!("邮件 · {from}"),
                                        snippet: build_snippet(
                                            &q_bg,
                                            if !body.is_empty() { &body } else { &snip },
                                        ),
                                        score: s + 0.4,
                                        document_key: None,
                                        page: None,
                                        mail_id: Some(id),
                                        project_id: None,
                                        file_path: None,
                                    });
                                }
                            }
                        }
                    }
                }

                // 6) 先读取 LaTeX 工程清单，随后立即释放数据库连接再执行磁盘 WalkDir
                if want("latex") {
                    latex_projects = conn
                        .prepare("SELECT id, title FROM latex_projects LIMIT 100")
                        .ok()
                        .and_then(|mut stmt| {
                            stmt.query_map([], |r| {
                                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                            })
                            .ok()
                            .map(|it| it.flatten().collect())
                        })
                        .unwrap_or_default();
                }
            }
        }

        if want("latex") {
            for (pid, pname) in latex_projects {
                let root = st_bg.cfg.latex_projects_dir().join(&pid);
                let s_name = hybrid_text_score(&q_bg, &pname);
                if s_name >= 1.8 {
                    hits.push(SpotlightHit {
                        kind: "latex".into(),
                        id: format!("latex:{pid}"),
                        title: pname.clone(),
                        subtitle: "LaTeX 工程".into(),
                        snippet: root.display().to_string(),
                        score: s_name + 0.8,
                        document_key: None,
                        page: None,
                        mail_id: None,
                        project_id: Some(pid.clone()),
                        file_path: None,
                    });
                }
                if root.is_dir() {
                    for entry in walkdir::WalkDir::new(&root)
                        .max_depth(3)
                        .into_iter()
                        .flatten()
                        .take(80)
                    {
                        if !entry.file_type().is_file() {
                            continue;
                        }
                        let ext = entry
                            .path()
                            .extension()
                            .and_then(|e| e.to_str())
                            .unwrap_or("");
                        if !matches!(ext, "tex" | "bib" | "md") {
                            continue;
                        }
                        let Ok(content) = std::fs::read_to_string(entry.path()) else {
                            continue;
                        };
                        let s = hybrid_text_score(&q_bg, &truncate_chars(&content, 4000));
                        if s >= 2.2 {
                            let rel = entry
                                .path()
                                .strip_prefix(&root)
                                .map(|p| p.display().to_string().replace('\\', "/"))
                                .unwrap_or_default();
                            hits.push(SpotlightHit {
                                kind: "latex".into(),
                                id: format!("latex:{pid}:{rel}"),
                                title: format!("{pname} / {rel}"),
                                subtitle: "LaTeX 源码".into(),
                                snippet: build_snippet(&q_bg, &content),
                                score: s + 0.2,
                                document_key: None,
                                page: None,
                                mail_id: None,
                                project_id: Some(pid.clone()),
                                file_path: Some(rel),
                            });
                        }
                    }
                }
            }
        }

        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        hits.truncate(limit);
        hits
    })
    .await
    .unwrap_or_default();

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for h in &hits {
        *counts.entry(h.kind.clone()).or_insert(0) += 1;
    }

    Json(json!({
        "query": query,
        "hits": hits,
        "counts": counts,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_latex_and_symbol_extraction_handles_padded_math() {
        let s = "应用查询 $ Q \\in \\mathbb{R}^{N \\times d} $ 时带来 $ \\mathcal{O}(N^2) $ 开销，并推广为 $ \\mathcal{F}_W(\\cdot) $。";
        let formulas = scan_latex_formulas(s);
        assert_eq!(formulas.len(), 3);
        assert_eq!(formulas[0].0, r"Q \in \mathbb{R}^{N \times d}");
        let syms = extract_math_symbols(&formulas[0].0);
        assert!(syms.contains(&"Q".to_string()));
        assert!(syms.contains(&r"\mathbb{R}".to_string()));
    }

    #[test]
    fn extract_references_parses_bib_figures_and_sections() {
        let pages = vec![
            (1, "1. Introduction\nFigure 1: Illustration of Softmax attention.\nTable 1: Main results on ImageNet.".into()),
            (10, "References\n[58] Vaswani et al. Attention is all you need. NeurIPS 2017.\n[31] Katharopoulos et al. Transformers are RNNs. ICML 2020.".into()),
        ];
        let (bib, figs, _eqs, secs) = extract_references_from_text_and_layout(&pages, None);
        assert!(bib.contains_key("58"));
        assert!(bib.contains_key("31"));
        assert_eq!(figs.len(), 2);
        assert_eq!(secs.len(), 1);

        // MICCAI / Springer LNCS dotted format + AMS alpha keys
        let lncs_pages = vec![
            (9, "Discussion.\nReferences\n1. Huo, J., Ourselin, S.: SAM-i2i medical translation. arXiv (2024)\n2. Kim, J.: Adaptive latent diffusion model. WACV (2024)".into()),
            (10, "[CGMM23]\nOliver Clarke, Kevin Grace. Matroid stratifications of hypergraph varieties. IMRN 2023.".into()),
        ];
        let (bib2, _, _, _) = extract_references_from_text_and_layout(&lncs_pages, None);
        assert!(bib2.contains_key("1"));
        assert!(bib2.contains_key("2"));
        assert!(bib2.contains_key("CGMM23"));
    }

    #[test]
    fn booktabs_latex_export_escapes_special_chars() {
        let mut cells = BTreeMap::new();
        cells.insert(
            "指标".into(),
            EvidenceCell {
                value: "84.2% Top-1 & O(N) $x_1$ \\alpha".into(),
                page: Some(5),
                excerpt: Some("Achieves 84.2% Top-1 accuracy on ImageNet.".into()),
                confidence: Some("exact".into()),
                quote: "Achieves 84.2% Top-1 accuracy on ImageNet.".into(),
            },
        );
        let mx = EvidenceMatrix {
            id: "mx-test".into(),
            name: "ViT_3 Benchmark".into(),
            columns: vec!["指标".into()],
            rows: vec![EvidenceRow {
                document_key: "doc-1".into(),
                title: "ViT^3".into(),
                year: Some(2025),
                venue: "arXiv".into(),
                cells,
            }],
            updated_at: "2026-01-01".into(),
        };
        let tex = render_matrix_booktabs_latex(&mx);
        assert!(tex.contains("\\begin{table*}[t]"));
        assert!(tex.contains("\\toprule"));
        assert!(tex.contains("\\midrule"));
        assert!(tex.contains("\\bottomrule"));
        assert!(tex.contains("\\end{table*}"));
        assert!(tex.contains("84.2\\% Top-1 \\& O(N) \\$x\\_1\\$ \\textbackslash{}alpha"));
        assert!(tex.contains("ViT\\_3 Benchmark"));
        assert!(!tex.contains("\\textbackslash\\{\\}"));
    }

    #[test]
    fn heuristic_extraction_binds_exact_page_and_verbatim_excerpt() {
        let pages = vec![
            (
                1,
                "Abstract. We propose FastCBCT with a dual-domain loss L = L_img + L_proj. Source code is available at https://github.com/readx-lab/fast-cbct.".to_string(),
            ),
            (
                3,
                "Experiments are conducted on the ImageNet and LUNA16 CBCT benchmark datasets.".to_string(),
            ),
            (
                5,
                "Our model achieves 36.4 dB PSNR and 0.942 SSIM, outperforming prior methods by 1.8 dB.".to_string(),
            ),
            (
                7,
                "Limitations: Our framework still requires paired projections during pretraining.".to_string(),
            ),
        ];

        let code_cell = heuristic_extract_column("代码链接", &pages);
        assert_eq!(code_cell.value, "https://github.com/readx-lab/fast-cbct");
        assert_eq!(code_cell.page, Some(1));
        assert_eq!(code_cell.confidence.as_deref(), Some("exact"));
        assert!(code_cell
            .excerpt
            .as_deref()
            .unwrap_or("")
            .contains("https://github.com/readx-lab/fast-cbct"));
        assert!(code_cell.excerpt.as_deref().unwrap_or("").chars().count() <= 160);

        let ds_cell = heuristic_extract_column("数据集", &pages);
        assert_eq!(ds_cell.page, Some(3));
        assert_eq!(ds_cell.confidence.as_deref(), Some("exact"));
        assert!(ds_cell.excerpt.as_deref().unwrap_or("").contains("LUNA16"));

        let metric_cell = heuristic_extract_column("主要指标", &pages);
        assert_eq!(metric_cell.page, Some(5));
        assert_eq!(metric_cell.confidence.as_deref(), Some("exact"));
        assert!(metric_cell.excerpt.as_deref().unwrap_or("").contains("36.4 dB PSNR"));

        let method_cell = heuristic_extract_column("核心方法 / 公式", &pages);
        assert_eq!(method_cell.page, Some(1));
        assert!(method_cell.excerpt.as_deref().unwrap_or("").contains("FastCBCT"));

        let limit_cell = heuristic_extract_column("局限性", &pages);
        assert_eq!(limit_cell.page, Some(7));
        assert!(limit_cell
            .excerpt
            .as_deref()
            .unwrap_or("")
            .contains("paired projections"));
    }

    #[test]
    fn verify_and_anchor_cell_reanchors_missing_page_and_validates_legacy_deser() {
        let pages = vec![
            (1, "Introduction to sparse-view reconstruction.".to_string()),
            (4, "Evaluated on BraTS 2023 dataset with 91.5% Dice score.".to_string()),
        ];

        let anchored = verify_and_anchor_cell(
            "主要指标",
            "91.5% Dice on BraTS 2023",
            None,
            None,
            None,
            &pages,
        );
        assert_eq!(anchored.page, Some(4));
        assert_eq!(anchored.confidence.as_deref(), Some("exact"));
        assert!(anchored.excerpt.as_deref().unwrap_or("").contains("BraTS 2023"));

        // Backward-compatible deserialization from legacy JSON without excerpt/confidence
        let legacy: EvidenceCell = serde_json::from_value(json!({
            "value": "BraTS 2023",
            "page": 4,
            "quote": "Evaluated on BraTS 2023 dataset."
        }))
        .expect("legacy EvidenceCell must deserialize");
        let norm = legacy.normalize();
        assert_eq!(norm.page, Some(4));
        assert_eq!(norm.excerpt.as_deref(), Some("Evaluated on BraTS 2023 dataset."));
        assert_eq!(norm.confidence.as_deref(), Some("exact"));
    }

    #[test]
    fn write_latex_table_to_project_src_creates_tables_dir_and_rejects_traversal() {
        let tmp_root = std::env::temp_dir().join(format!(
            "readx-evidence-latex-test-{}",
            Uuid::new_v4().simple()
        ));
        let src_dir = tmp_root.join("src");
        let sample_tex = "\\begin{table*}[t]\n\\toprule\nA & B \\\\\n\\bottomrule\n\\end{table*}\n";

        let (written, snippet) =
            write_latex_table_to_project_src(&src_dir, None, sample_tex).expect("default write ok");
        assert_eq!(written, "tables/evidence_matrix.tex");
        assert_eq!(snippet, "\\input{tables/evidence_matrix.tex}");
        assert_eq!(
            std::fs::read_to_string(src_dir.join("tables/evidence_matrix.tex")).unwrap(),
            sample_tex
        );

        // Reject path traversal
        assert!(write_latex_table_to_project_src(&src_dir, Some("../escape.tex"), sample_tex).is_err());
        assert!(write_latex_table_to_project_src(&src_dir, Some("C:\\evil.tex"), sample_tex).is_err());

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn hybrid_score_matches_chinese_and_english_queries() {
        assert!(hybrid_text_score("测试时训练", "本文提出一种视觉测试时训练模块") > 4.0);
        assert!(hybrid_text_score("linear attention", "Softmax and linear attention comparison") > 4.0);
        assert_eq!(hybrid_text_score("quantum chromodynamics", "cat dog bird"), 0.0);
    }
}
