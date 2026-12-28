//! 纯 Rust OCR、版面抽取、翻译流水线、翻译质检（QA）与译文 PDF 渲染路由

use crate::cjk_pdf::{
    assign_text_to_boxes, extract_pdf_paragraph_boxes, extract_single_page_pdf_bytes,
    find_system_cjk_ttf, generate_box_overlay_pdf, generate_translated_pdf,
    generate_translated_pdf_bytes, order_boxes_reading_order, render_single_page_overlay_pdf_bytes,
    render_single_page_overlay_pdf_with_report, BoxOverlayReport, OverlayBlock, OverlayPage,
    TranslatedPageInput,
};
use crate::rpr_engine::{RprEngine, ENGINE_NAME};
use crate::routes::documents::serve_file_with_range_async;
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use readx_ai::ChatMessage;
use readx_core::models::{sha256_hex, AiProviderConfig};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

const PNG_MAGIC: &[u8] = &[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];

fn load_ai_cfg(state: &AppState) -> AiProviderConfig {
    crate::routes::ai::load_cfg(state)
}

fn load_translation_cfg(state: &AppState) -> AiProviderConfig {
    crate::routes::ai::load_cfg_for_workflow(state, "translation")
}

/// 读取术语库（与原版 `translationGlossary` 一致：直接读 `glossary_terms` 表，
/// 长术语优先匹配，避免把 `glossary` 的旧 `app_state` 占位值当成术语表）。
fn load_glossary_rules_from_conn(conn: &rusqlite::Connection) -> Vec<(String, String, String)> {
    let mut rules = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT source, target, level FROM glossary_terms ORDER BY length(source) DESC, source COLLATE NOCASE",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for (src, tgt, lvl) in rows.flatten() {
                let src = src.trim();
                let tgt = tgt.trim();
                if !src.is_empty() && !tgt.is_empty() {
                    let lvl = if lvl.trim().is_empty() { "preferred" } else { lvl.trim() };
                    rules.push((src.to_string(), tgt.to_string(), lvl.to_string()));
                }
            }
        }
    }
    rules
}

fn load_glossary_rules(state: &AppState) -> Vec<(String, String, String)> {
    let Ok(conn) = state.db_lock() else {
        return Vec::new();
    };
    load_glossary_rules_from_conn(&conn)
}

fn build_translation_system_prompt(glossary: &[(String, String, String)]) -> String {
    let mut prompt = String::from(
        "你是 ReadX 专业学术论文翻译引擎。请将英文学术段落忠实、流畅地译为简体中文，严格保留数学公式（$...$ / $$...$$）、引用标记（[1]）、专有名词与数字，仅输出中文译文，不要附加解释。",
    );
    if !glossary.is_empty() {
        prompt.push_str("\n\n必须遵守以下术语表：\n");
        for (src, tgt, lvl) in glossary.iter().take(40) {
            prompt.push_str(&format!("- {src} => {tgt} ({lvl})\n"));
        }
    }
    prompt
}

fn split_paragraphs(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            if !cur.trim().is_empty() {
                out.push(cur.trim().to_string());
                cur.clear();
            }
        } else {
            if !cur.is_empty() {
                cur.push(' ');
            }
            cur.push_str(t);
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur.trim().to_string());
    }
    if out.is_empty() && !text.trim().is_empty() {
        out.push(text.trim().to_string());
    }
    out
}

/// POST /v1/ai/ocr-region — 纯 Rust 多模态视觉公式/表格截图识别
pub async fn ocr_region(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let target = body
        .get("target")
        .and_then(|v| v.as_str())
        .unwrap_or("auto")
        .trim()
        .to_lowercase();
    let target = if matches!(target.as_str(), "auto" | "formula" | "table") {
        target
    } else {
        "auto".to_string()
    };

    let raw_b64 = body
        .get("imageBase64")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let pure_b64 = raw_b64
        .split_once("base64,")
        .map(|(_, r)| r)
        .unwrap_or(raw_b64);
    let Ok(png_bytes) = base64::engine::general_purpose::STANDARD.decode(pure_b64) else {
        return api_err(StatusCode::BAD_REQUEST, "请提供有效的 Base64 PNG 截图数据").into_response();
    };
    if png_bytes.len() < 16 || png_bytes.len() > 4 * 1024 * 1024 || !png_bytes.starts_with(PNG_MAGIC) {
        return api_err(StatusCode::BAD_REQUEST, "截图必须是有效的 PNG 图片且不超过 4 MiB").into_response();
    }

    let cfg = load_ai_cfg(&state);
    if !readx_ai::is_config_ready(&cfg) {
        return api_err(StatusCode::SERVICE_UNAVAILABLE, "尚未配置可用的 AI 服务商").into_response();
    }

    let system = "你是学术论文公式与表格识别引擎。请严格按图片中的真实内容转写为可编译的 LaTeX 与 Markdown，不要补写图片里没有的符号或数字。只返回单个 JSON 对象：{\"detectedKind\":\"formula|table|text\",\"latex\":\"...\",\"markdown\":\"...\"}，不要输出 Markdown 代码围栏或额外说明。";
    let prompt = match target.as_str() {
        "formula" => "这是数学公式区域。请在 latex 字段给出干净的数学公式（如 $$...$$ 或多行 align 环境），在 markdown 字段给出对应表达式。",
        "table" => "这是论文表格区域。请在 latex 字段给出完整可编译的 LaTeX table/tabular（优先 booktabs 三线表），在 markdown 字段给出等价的 Markdown 表格。",
        _ => "自动判断属于公式、表格还是文本段落：若为公式则在 latex/markdown 均输出 LaTeX 公式；若为表格则在 latex 输出 tabular/booktabs、markdown 输出 Markdown 表格；若为文字则保留行内公式。",
    };

    match state.ai_client.chat_with_image(&cfg, system, prompt, &png_bytes).await {
        Ok(reply) => {
            let trimmed = reply.content.trim();
            if let (Some(s), Some(e)) = (trimmed.find('{'), trimmed.rfind('}')) {
                if e > s {
                    if let Ok(mut parsed) = serde_json::from_str::<Value>(&trimmed[s..=e]) {
                        if parsed.get("detectedKind").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                            parsed["detectedKind"] = json!(target);
                        }
                        return Json(parsed).into_response();
                    }
                }
            }
            Json(json!({
                "detectedKind": target,
                "latex": trimmed,
                "markdown": trimmed,
            }))
            .into_response()
        }
        Err(e) => api_err(StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
    }
}

fn pdf_page_response(
    bytes: Vec<u8>,
    blocks: usize,
    overflow: usize,
    cached: bool,
    extracted: bool,
) -> Response {
    let mut resp = Response::new(Body::from(bytes));
    let headers = resp.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        "x-cbct-page-blocks",
        HeaderValue::from_str(&blocks.to_string()).unwrap_or_else(|_| HeaderValue::from_static("0")),
    );
    headers.insert(
        "x-cbct-page-overflow",
        HeaderValue::from_str(&overflow.to_string()).unwrap_or_else(|_| HeaderValue::from_static("0")),
    );
    headers.insert(
        "x-cbct-page-cached",
        HeaderValue::from_static(if cached { "true" } else { "false" }),
    );
    headers.insert(
        "x-cbct-page-extracted",
        HeaderValue::from_static(if extracted { "true" } else { "false" }),
    );
    resp
}

async fn original_page_pdf_response(src_pdf: PathBuf, page: i64) -> Response {
    let res = tokio::task::spawn_blocking(move || extract_single_page_pdf_bytes(&src_pdf, page as u32)).await;
    match res {
        Ok(Ok(bytes)) => pdf_page_response(bytes, 0, 0, false, true),
        Ok(Err(e)) => api_err(StatusCode::BAD_GATEWAY, format!("抽取原页失败: {e}")).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /v1/documents/{key}/pages/{page}/translated-page
/// 与原版契约一致：请求体 `{width, height, force?}`，返回单页译文 PDF（原页 + 译文覆盖层）。
pub async fn translated_page_post(
    State(state): State<Arc<AppState>>,
    Path((key, page)): Path<(String, i64)>,
    Json(body): Json<Value>,
) -> Response {
    if page < 1 {
        return api_err(StatusCode::BAD_REQUEST, "页码必须是从 1 开始的整数").into_response();
    }
    let width = body.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let height = body.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
    if width <= 0.0 || height <= 0.0 {
        return api_err(StatusCode::BAD_REQUEST, "缺少页面尺寸（width/height）").into_response();
    }
    let force = body.get("force").and_then(|v| v.as_bool()).unwrap_or(false);

    let (doc_id, page_src): (String, String) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let found: Option<(String, String)> = conn
            .query_row(
                "SELECT id, title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .ok()
            .flatten();
        let Some((doc_id, _title)) = found else {
            return api_err(StatusCode::NOT_FOUND, "没有这篇文档").into_response();
        };
        let src: String = conn
            .query_row(
                "SELECT text FROM document_pages WHERE document_id = ?1 AND page = ?2",
                params![doc_id, page],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or_default();
        (doc_id, src)
    };

    let Some(src_pdf) = state.find_pdf_file(&key).or_else(|| state.find_pdf_file(&doc_id)) else {
        return api_err(StatusCode::NOT_FOUND, "没有原 PDF 文件").into_response();
    };

    // 页面文本为空时从源 PDF 抽取该页文本兜底
    let mut page_src = page_src;
    if page_src.trim().is_empty() {
        if let Ok(bytes) = std::fs::read(&src_pdf) {
            if let Some(text) = crate::routes::documents::extract_pdf_pages(&bytes).get((page - 1) as usize) {
                page_src = text.clone();
            }
        }
    }

    struct PageSlot {
        rect: [f64; 4],
        source: String,
        translated: String,
        kind: String,
        not_translatable: bool,
        source_line_count: usize,
        source_line_height: f64,
    }

    let mut layout_w = width;
    let mut layout_h = height;
    let mut slots: Vec<PageSlot> = Vec::new();

    // 1) 优先使用已保存的 ocr-layout 页（带真实坐标框）
    let layout_val = state
        .load_app_state_value(&format!("ocr-layout:{key}"))
        .ok()
        .flatten()
        .or_else(|| {
            if doc_id != key {
                state.load_app_state_value(&format!("ocr-layout:{doc_id}")).ok().flatten()
            } else {
                None
            }
        });
    if let Some(entry) = layout_val.as_ref().and_then(|v| {
        let pages = v.get("pages")?.as_array()?;
        pages
            .iter()
            .find(|p| p.get("page").and_then(|x| x.as_i64()) == Some(page))
            .or_else(|| pages.get((page - 1) as usize))
    }) {
        let w = entry.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let h = entry.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if w > 1.0 {
            layout_w = w;
        }
        if h > 1.0 {
            layout_h = h;
        }
        if let Some(blocks) = entry.get("blocks").and_then(|v| v.as_array()) {
            for blk in blocks {
                let Some(arr) = blk.get("box").and_then(|v| v.as_array()) else {
                    continue;
                };
                if arr.len() < 4 {
                    continue;
                }
                let rect = [
                    arr[0].as_f64().unwrap_or(0.0),
                    arr[1].as_f64().unwrap_or(0.0),
                    arr[2].as_f64().unwrap_or(0.0),
                    arr[3].as_f64().unwrap_or(0.0),
                ];
                if rect[2] <= rect[0] + 2.0 || rect[3] <= rect[1] + 2.0 {
                    continue;
                }
                let (source_line_count, source_line_height) = json_block_line_metrics(blk);
                slots.push(PageSlot {
                    rect,
                    source: blk.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    translated: blk.get("translated").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    kind: blk.get("kind").and_then(|v| v.as_str()).unwrap_or("paragraph").to_string(),
                    not_translatable: blk
                        .get("notTranslatable")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    source_line_count,
                    source_line_height,
                });
            }
        }
    }

    // 2) 无 ocr-layout 时，从原 PDF 内容流提取文本框并按几何映射段落
    if slots.is_empty() {
        let pdf_path = src_pdf.clone();
        let extracted = tokio::task::spawn_blocking(move || extract_pdf_paragraph_boxes(&pdf_path)).await;
        if let Ok(Ok(pages)) = extracted {
            if let Some((_, pw, ph, raw_boxes)) = pages.into_iter().find(|(p, _, _, _)| *p == page as u32) {
                let ordered = order_boxes_reading_order(raw_boxes, pw, ph);
                if !ordered.is_empty() && pw > 1.0 && ph > 1.0 {
                    let src_paras = split_paragraphs(&page_src);
                    let src_texts = assign_text_to_boxes(&ordered, &src_paras, layout_w, layout_h);
                    for (idx, rect) in ordered.into_iter().enumerate() {
                        let source = src_texts.get(idx).cloned().unwrap_or_default();
                        let kind = if page == 1 && idx == 0 { "title" } else { "paragraph" };
                        slots.push(PageSlot {
                            rect,
                            source,
                            translated: String::new(),
                            kind: kind.to_string(),
                            not_translatable: false,
                            source_line_count: 0,
                            source_line_height: 0.0,
                        });
                    }
                }
            }
        }
    }

    if slots.is_empty() {
        return original_page_pdf_response(src_pdf, page).await;
    }

    // 3) 解析块级/整页译文；缺失或 force 时调用 AI 并写回 translations
    let (by_hash, by_norm_source) = state
        .db_lock()
        .ok()
        .map(|conn| load_doc_translation_index(&conn, &doc_id))
        .unwrap_or_default();
    let mut block_tr: Vec<Option<String>> = slots
        .iter()
        .map(|s| {
            if force || s.source.trim().is_empty() {
                return None;
            }
            if !s.translated.trim().is_empty() {
                return Some(s.translated.clone());
            }
            resolve_block_translation(&s.source, &by_hash, &by_norm_source)
        })
        .collect();

    let mut page_translation = String::new();
    if !force {
        if let Ok(conn) = state.db_lock() {
            page_translation = resolve_page_translation(&conn, &doc_id, page, &page_src);
        }
    }

    if force || (page_translation.trim().is_empty() && block_tr.iter().all(|t| t.is_none())) {
        let full_source = if !page_src.trim().is_empty() {
            page_src.clone()
        } else {
            slots
                .iter()
                .map(|s| s.source.trim())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n")
        };
        if full_source.trim().is_empty() {
            return original_page_pdf_response(src_pdf, page).await;
        }
        let cfg = load_translation_cfg(&state);
        if !readx_ai::is_config_ready(&cfg) {
            return api_err(StatusCode::SERVICE_UNAVAILABLE, "未配置可用的 AI 服务商，无法执行翻译").into_response();
        }
        let glossary = load_glossary_rules(&state);
        let sys = build_translation_system_prompt(&glossary);
        let msgs = vec![
            ChatMessage { role: "system".into(), content: sys },
            ChatMessage { role: "user".into(), content: readx_ai::truncate_context_chars(&full_source, 12_000) },
        ];
        match state.ai_client.chat(&cfg, &msgs).await {
            Ok(reply) => {
                let now = now_iso();
                let h = legacy_para_hash(&full_source);
                if let Ok(conn) = state.db_lock() {
                    if let Ok(tx) = conn.unchecked_transaction() {
                        let _ = tx.execute(
                            "INSERT OR REPLACE INTO translations(document_id, para_hash, source, target, updated_at)
                             VALUES(?1, ?2, ?3, ?4, ?5)",
                            params![doc_id, format!("page:{page}"), full_source, reply.content, now],
                        );
                        let _ = tx.execute(
                            "INSERT OR REPLACE INTO translations(document_id, para_hash, source, target, updated_at)
                             VALUES(?1, ?2, ?3, ?4, ?5)",
                            params![doc_id, h, full_source, reply.content, now],
                        );
                        let _ = tx.commit();
                    }
                }
                page_translation = reply.content;
                block_tr = vec![None; slots.len()];
            }
            Err(e) => return api_err(StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
        }
    }

    if !page_translation.trim().is_empty() {
        let tr_paras = split_paragraphs(&page_translation);
        let rects: Vec<[f64; 4]> = slots.iter().map(|s| s.rect).collect();
        let mapped = assign_text_to_boxes(&rects, &tr_paras, layout_w, layout_h);
        for idx in 0..slots.len() {
            if force || block_tr[idx].is_none() {
                if let Some(text) = mapped.get(idx).filter(|t| !t.trim().is_empty()) {
                    block_tr[idx] = Some(text.clone());
                }
            }
        }
    }

    // 4) 组装覆盖层（保留图表/公式框作为障碍物），生成单页译文 PDF
    let mut blocks = Vec::new();
    let mut obstacles = Vec::new();
    for (idx, slot) in slots.iter().enumerate() {
        let tr = block_tr.get(idx).cloned().flatten().unwrap_or_default();
        if keep_original_ocr_block(&slot.kind, slot.not_translatable, &slot.source)
            || crate::lee_pipeline::keep_original_ocr_text(
                &slot.source,
                (page - 1).max(0) as usize,
                slot.rect[1],
                layout_h,
                true,
            )
        {
            if matches!(
                slot.kind.to_lowercase().as_str(),
                "figure" | "image" | "table" | "formula" | "equation" | "chart"
            ) {
                obstacles.push(slot.rect);
            }
            continue;
        }
        if tr.trim().is_empty() {
            continue;
        }
        let role = role_for_layout_kind(&slot.kind).to_string();
        let align = if role == "body" && layout_w > 0.0 && (slot.rect[2] - slot.rect[0]) > layout_w * 0.25 {
            "justify"
        } else {
            "left"
        }
        .to_string();
        blocks.push(OverlayBlock {
            box_rect: slot.rect,
            text: tr,
            role,
            cover_fill: [1.0, 1.0, 1.0],
            align,
            source_line_count: slot.source_line_count,
            source_line_height: slot.source_line_height,
            ..Default::default()
        });
    }

    if blocks.is_empty() {
        return original_page_pdf_response(src_pdf, page).await;
    }

    let overlay_page = OverlayPage {
        page_num: page as u32,
        layout_width: layout_w,
        layout_height: layout_h,
        blocks,
        obstacles,
    };

    // 4a) 优先 LeePDF（Node + fontkit + MathJax）引擎单页排版
    let rpr_probe = RprEngine::probe(&state.cfg.data_root);
    if let Some(engine) = rpr_probe.engine {
        let cache_dir = state
            .cfg
            .data_root
            .join("app")
            .join("data")
            .join("v2")
            .join("translated-pages")
            .join(&doc_id);
        let src_for_rpr = src_pdf.clone();
        let ov_for_rpr = overlay_page.clone();
        let page_num = page as u32;
        let res = tokio::task::spawn_blocking(
            move || -> anyhow::Result<(Vec<u8>, crate::rpr_engine::RprReport)> {
                std::fs::create_dir_all(&cache_dir)?;
                let tmp = cache_dir.join(format!(".rpr-post-{}.pdf", Uuid::new_v4().simple()));
                let rep = engine.render_page(&src_for_rpr, page_num, &ov_for_rpr, &tmp)?;
                let bytes = std::fs::read(&tmp)?;
                let _ = std::fs::remove_file(&tmp);
                Ok((bytes, rep))
            },
        )
        .await;
        match res {
            Ok(Ok((bytes, rep))) => {
                return pdf_page_response(bytes, rep.blocks, rep.overflow, false, false);
            }
            Ok(Err(e)) => {
                tracing::warn!(target: "readx::render", "LeePDF 单页 POST 渲染失败，降级纯 Rust 渲染: {e}");
            }
            Err(e) => {
                tracing::warn!(target: "readx::render", "LeePDF 单页 POST 任务异常，降级纯 Rust 渲染: {e}");
            }
        }
    }

    // 4b) 纯 Rust 逐框覆盖兜底
    let pdf_path = src_pdf.clone();
    let res = tokio::task::spawn_blocking(move || {
        render_single_page_overlay_pdf_with_report(&pdf_path, &overlay_page)
    })
    .await;
    match res {
        Ok(Ok((bytes, report))) => pdf_page_response(bytes, report.blocks, report.overflow, false, false),
        Ok(Err(e)) => api_err(StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// 与原版 `paraHash` 完全一致的段落指纹：去首尾空白后取 SHA-256 前 16 字节（32 位十六进制）。
fn legacy_para_hash(source: &str) -> String {
    let full = sha256_hex(source.trim());
    full[..full.len().min(32)].to_string()
}

/// 解析某页译文（按优先级）：
/// 1) Rust 流水线写入的按页键 `page:<n>`；
/// 2) 整页原文指纹（32 位原版 paraHash / 64 位 SHA-256，原文与空白规范化两种形态）；
/// 3) 逐段精确匹配原版段落级缓存（哈希或规范化原文全等），按段落顺序拼接。
///
/// 不再用「前 48 字符子串命中 → 拼接所有命中译文」的启发式，避免把同文档其他段落的译文错拼进本页。
fn resolve_page_translation(
    conn: &rusqlite::Connection,
    key: &str,
    page: i64,
    page_src: &str,
) -> String {
    // 1) 按页缓存键
    if let Ok(Some(hit)) = conn
        .query_row(
            "SELECT target FROM translations WHERE document_id = ?1 AND para_hash = ?2 ORDER BY updated_at DESC LIMIT 1",
            params![key, format!("page:{page}")],
            |r| r.get::<_, String>(0),
        )
        .optional()
    {
        if !hit.trim().is_empty() {
            return hit;
        }
    }

    let trimmed = page_src.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    // 2) 整页原文指纹
    let norm_page = normalize_ws(trimmed);
    let mut page_hashes = vec![
        legacy_para_hash(trimmed),
        sha256_hex(trimmed),
        legacy_para_hash(&norm_page),
        sha256_hex(&norm_page),
    ];
    page_hashes.sort();
    page_hashes.dedup();
    for h in &page_hashes {
        if let Ok(Some(hit)) = conn
            .query_row(
                "SELECT target FROM translations WHERE document_id = ?1 AND para_hash = ?2 ORDER BY updated_at DESC LIMIT 1",
                params![key, h],
                |r| r.get::<_, String>(0),
            )
            .optional()
        {
            if !hit.trim().is_empty() {
                return hit;
            }
        }
    }

    // 3) 段落级精确匹配
    let mut by_hash: HashMap<String, String> = HashMap::new();
    let mut by_source: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT para_hash, source, target FROM translations WHERE document_id = ?1 AND trim(target) <> '' ORDER BY updated_at ASC",
    ) {
        if let Ok(rows) = stmt.query_map(params![key], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for (h, src, tgt) in rows.flatten() {
                if h.starts_with("page:") {
                    continue;
                }
                by_hash.entry(h).or_insert_with(|| tgt.clone());
                let s = src.trim();
                if !s.is_empty() {
                    let full = sha256_hex(s);
                    by_hash.entry(full[..full.len().min(32)].to_string()).or_insert_with(|| tgt.clone());
                    by_hash.entry(full).or_insert_with(|| tgt.clone());
                    let norm = normalize_ws(s).to_lowercase();
                    if !norm.is_empty() {
                        by_source.entry(norm).or_insert_with(|| tgt.clone());
                    }
                }
            }
        }
    }

    let mut matched = Vec::new();
    for para in split_paragraphs(page_src) {
        let s = para.trim();
        if s.is_empty() {
            continue;
        }
        let norm = normalize_ws(s).to_lowercase();
        let full = sha256_hex(s);
        let short = full[..full.len().min(32)].to_string();
        if let Some(t) = by_source
            .get(&norm)
            .or_else(|| by_hash.get(&short))
            .or_else(|| by_hash.get(&full))
        {
            if !t.trim().is_empty() {
                matched.push(t.clone());
            }
        }
    }
    matched.join("\n\n")
}

fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn keep_original_ocr_block(kind: &str, not_translatable: bool, text: &str) -> bool {
    if not_translatable {
        return true;
    }
    let k = kind.to_lowercase();
    if matches!(
        k.as_str(),
        "metadata"
            | "figure"
            | "image"
            | "table"
            | "formula"
            | "equation"
            | "chart"
            | "header"
            | "footer"
            | "page_number"
            | "reference"
            | "references"
            | "bibliography"
            | "author"
            | "affiliation"
    ) {
        return true;
    }
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() <= 2 {
        return true;
    }
    let low = trimmed.to_lowercase();
    if trimmed.contains('@')
        || low.contains("doi.org")
        || low.starts_with("doi:")
        || low.starts_with("http://")
        || low.starts_with("https://")
        || low.starts_with("arxiv:")
        || trimmed.starts_with('[') && trimmed.chars().nth(1).is_some_and(|c| c.is_ascii_digit())
    {
        return true;
    }
    false
}

fn role_for_layout_kind(kind: &str) -> &'static str {
    match kind.to_lowercase().as_str() {
        "title" => "title",
        "heading" | "section_heading" | "subtitle" => "heading",
        "abstract" => "abstract",
        "figure_caption" | "table_caption" | "caption" | "vision_footnote" | "footnote" => "caption",
        _ => "body",
    }
}

/// 整篇文档一次性加载的译文查找索引，消除按页循环时的 O(P×T) SQL 与重复 SHA-256 开销。
struct DocTranslationLookup {
    latest_by_hash: HashMap<String, String>,
    para_by_hash: HashMap<String, String>,
    para_by_source: HashMap<String, String>,
}

impl DocTranslationLookup {
    fn load(conn: &rusqlite::Connection, key: &str) -> Self {
        let mut latest_by_hash: HashMap<String, String> = HashMap::new();
        let mut para_by_hash: HashMap<String, String> = HashMap::new();
        let mut para_by_source: HashMap<String, String> = HashMap::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT para_hash, source, target FROM translations WHERE document_id = ?1 AND trim(target) <> '' ORDER BY updated_at ASC",
        ) {
            if let Ok(rows) = stmt.query_map(params![key], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            }) {
                for (h, src, tgt) in rows.flatten() {
                    latest_by_hash.insert(h.clone(), tgt.clone());
                    if h.starts_with("page:") {
                        continue;
                    }
                    para_by_hash.entry(h).or_insert_with(|| tgt.clone());
                    let s = src.trim();
                    if !s.is_empty() {
                        let full = sha256_hex(s);
                        para_by_hash
                            .entry(full[..full.len().min(32)].to_string())
                            .or_insert_with(|| tgt.clone());
                        para_by_hash.entry(full).or_insert_with(|| tgt.clone());
                        let norm = normalize_ws(s).to_lowercase();
                        if !norm.is_empty() {
                            para_by_source.entry(norm).or_insert_with(|| tgt.clone());
                        }
                    }
                }
            }
        }
        Self {
            latest_by_hash,
            para_by_hash,
            para_by_source,
        }
    }

    fn resolve_page(&self, page: i64, page_src: &str) -> String {
        // 1) 按页缓存键
        if let Some(hit) = self.latest_by_hash.get(&format!("page:{page}")) {
            if !hit.trim().is_empty() {
                return hit.clone();
            }
        }

        let trimmed = page_src.trim();
        if trimmed.is_empty() {
            return String::new();
        }

        // 2) 整页原文指纹
        let norm_page = normalize_ws(trimmed);
        let mut page_hashes = vec![
            legacy_para_hash(trimmed),
            sha256_hex(trimmed),
            legacy_para_hash(&norm_page),
            sha256_hex(&norm_page),
        ];
        page_hashes.sort();
        page_hashes.dedup();
        for h in &page_hashes {
            if let Some(hit) = self.latest_by_hash.get(h) {
                if !hit.trim().is_empty() {
                    return hit.clone();
                }
            }
        }

        // 3) 段落级精确匹配
        let mut matched = Vec::new();
        for para in split_paragraphs(page_src) {
            let s = para.trim();
            if s.is_empty() {
                continue;
            }
            let norm = normalize_ws(s).to_lowercase();
            let full = sha256_hex(s);
            let short = &full[..full.len().min(32)];
            if let Some(t) = self
                .para_by_source
                .get(&norm)
                .or_else(|| self.para_by_hash.get(short))
                .or_else(|| self.para_by_hash.get(&full))
            {
                if !t.trim().is_empty() {
                    matched.push(t.clone());
                }
            }
        }
        matched.join("\n\n")
    }
}

fn load_doc_translation_index(
    conn: &rusqlite::Connection,
    key: &str,
) -> (HashMap<String, String>, HashMap<String, String>) {
    let mut by_hash = HashMap::new();
    let mut by_norm_source = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT para_hash, source, target FROM translations WHERE document_id = ?1 ORDER BY updated_at ASC",
    ) {
        if let Ok(rows) = stmt.query_map(params![key], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for (h, src, tgt) in rows.flatten() {
                if tgt.trim().is_empty() {
                    continue;
                }
                by_hash.insert(h.clone(), tgt.clone());
                let norm = normalize_ws(&src);
                if !norm.is_empty() {
                    let fh = sha256_hex(&norm);
                    by_hash.entry(fh[..32].to_string()).or_insert_with(|| tgt.clone());
                    by_hash.entry(fh).or_insert_with(|| tgt.clone());
                    by_norm_source.entry(norm.to_lowercase()).or_insert(tgt);
                }
            }
        }
    }
    (by_hash, by_norm_source)
}

fn resolve_block_translation(
    block_text: &str,
    by_hash: &HashMap<String, String>,
    by_norm_source: &HashMap<String, String>,
) -> Option<String> {
    let trimmed = block_text.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 1. 直接按原文 / 规范化空白 SHA-256（64位与32位）精确匹配
    for cand in [trimmed.to_string(), normalize_ws(trimmed)] {
        let fh = sha256_hex(&cand);
        if let Some(t) = by_hash.get(&fh).or_else(|| by_hash.get(&fh[..32])) {
            return Some(t.clone());
        }
    }
    // 2. 处理常见前缀（例如 OCR 块含 "Abstract. " 而翻译表只存正文）
    let norm_low = normalize_ws(trimmed).to_lowercase();
    for prefix in ["abstract. ", "abstract: ", "abstract ", "keywords: ", "keywords. "] {
        if let Some(rest) = norm_low.strip_prefix(prefix) {
            if let Some(tgt) = by_norm_source.get(rest) {
                let cn_pre = if prefix.starts_with("abstract") {
                    "摘要："
                } else {
                    "关键词："
                };
                return Some(format!("{cn_pre}{tgt}"));
            }
        }
    }
    // 精确规范化文本 O(1) 哈希匹配（不再用子串前缀探测拼段，避免把相邻段落译文混入当前块）
    if let Some(tgt) = by_norm_source.get(&norm_low) {
        return Some(tgt.clone());
    }
    None
}

/// 从 `ocr-layout` 块 JSON 中提取行几何信息 `(source_line_count, median_line_height)`。
fn json_block_line_metrics(blk: &Value) -> (usize, f64) {
    let mut heights = Vec::new();
    if let Some(lines) = blk.get("lines").and_then(|v| v.as_array()) {
        for l in lines {
            let box_arr = l.get("box").or_else(|| l.get("bbox")).and_then(|v| v.as_array());
            if let Some(arr) = box_arr {
                if arr.len() >= 4 {
                    if let (Some(y0), Some(y1)) = (arr[1].as_f64(), arr[3].as_f64()) {
                        let h = y1 - y0;
                        if h.is_finite() && h > 2.0 {
                            heights.push(h);
                        }
                    }
                }
            }
        }
    }
    heights.sort_by(|a, b| a.total_cmp(b));
    let med_h = if heights.is_empty() {
        0.0
    } else {
        heights[heights.len() / 2]
    };
    let line_texts_len = blk
        .get("lineTexts")
        .or_else(|| blk.get("line_texts"))
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    (heights.len().max(line_texts_len), med_h)
}

/// 从 `app_state` 的 `ocr-layout:<key>` 与 `translations` 表组装逐框覆盖页列表。
fn build_overlay_pages_from_layout(state: &AppState, key: &str) -> Vec<OverlayPage> {
    let Ok(Some(layout_val)) = state.load_app_state_value(&format!("ocr-layout:{key}")) else {
        return Vec::new();
    };
    let Some(pages_arr) = layout_val.get("pages").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let Ok(conn) = state.db_lock() else {
        return Vec::new();
    };
    let (by_hash, by_norm_source) = load_doc_translation_index(&conn, key);

    let mut out = Vec::new();
    for pg in pages_arr {
        let page_num = pg.get("page").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        if page_num == 0 {
            continue;
        }
        let lw = pg.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let lh = pg.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let Some(blocks_arr) = pg.get("blocks").and_then(|v| v.as_array()) else {
            continue;
        };

        let mut blocks = Vec::new();
        let mut obstacles = Vec::new();
        for blk in blocks_arr {
            let Some(b_arr) = blk.get("box").and_then(|v| v.as_array()) else {
                continue;
            };
            if b_arr.len() < 4 {
                continue;
            }
            let rect = [
                b_arr[0].as_f64().unwrap_or(0.0),
                b_arr[1].as_f64().unwrap_or(0.0),
                b_arr[2].as_f64().unwrap_or(0.0),
                b_arr[3].as_f64().unwrap_or(0.0),
            ];
            if rect[2] <= rect[0] + 2.0 || rect[3] <= rect[1] + 2.0 {
                continue;
            }
            let kind = blk.get("kind").and_then(|v| v.as_str()).unwrap_or("body");
            let not_tr = blk
                .get("notTranslatable")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let src_text = blk.get("text").and_then(|v| v.as_str()).unwrap_or("");

            if keep_original_ocr_block(kind, not_tr, src_text)
                || crate::lee_pipeline::keep_original_ocr_text(
                    src_text,
                    page_num.saturating_sub(1) as usize,
                    rect[1],
                    lh,
                    blk.get("continuationGroup")
                        .and_then(|v| v.as_str())
                        .map(|s| s.is_empty())
                        .unwrap_or(true),
                )
            {
                if matches!(
                    kind.to_lowercase().as_str(),
                    "figure" | "image" | "table" | "formula" | "equation" | "chart"
                ) {
                    obstacles.push(rect);
                }
                continue;
            }

            let translated = blk
                .get("translated")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string())
                .or_else(|| resolve_block_translation(src_text, &by_hash, &by_norm_source));

            let Some(tr_text) = translated else {
                continue;
            };
            let role = role_for_layout_kind(kind).to_string();
            let align = if role == "body" && lw > 0.0 && (rect[2] - rect[0]) > lw * 0.25 {
                "justify"
            } else {
                "left"
            }
            .to_string();

            let (source_line_count, source_line_height) = json_block_line_metrics(blk);
            blocks.push(OverlayBlock {
                box_rect: rect,
                text: tr_text,
                role,
                cover_fill: [1.0, 1.0, 1.0],
                align,
                source_line_count,
                source_line_height,
                ..Default::default()
            });
        }
        if !blocks.is_empty() {
            out.push(OverlayPage {
                page_num,
                layout_width: lw,
                layout_height: lh,
                blocks,
                obstacles,
            });
        }
    }
    out
}

/// 统一纯 Rust 译文 PDF 渲染入口：
/// 1) 优先用原始 PDF + `ocr-layout` 逐框覆盖式保版面渲染（保留原图/表格/双栏公式）；
/// 2) 若无 `ocr-layout` 但有原始 PDF，直接解析 PDF 内容流抽出分栏文本框覆盖渲染；
/// 3) 若无原始 PDF（如 EPUB），平滑降级为纯 Rust 流式中文 PDF。
fn render_document_pdf_sync(
    source_pdf: Option<PathBuf>,
    overlay_pages: Vec<OverlayPage>,
    fallback_title: String,
    fallback_pages: Vec<TranslatedPageInput>,
    output_path: PathBuf,
    rpr_engine: Option<RprEngine>,
) -> anyhow::Result<BoxOverlayReport> {
    if let Some(ref src) = source_pdf {
        if src.is_file() {
            // 0) 优先使用 LeePDF（Node + fontkit + MathJax）排版引擎
            if let Some(engine) = rpr_engine.as_ref() {
                if overlay_pages.iter().any(|p| !p.blocks.is_empty()) {
                    match engine.render_document(src, &overlay_pages, &output_path) {
                        Ok(rep) => {
                            return Ok(BoxOverlayReport {
                                pages: rep.pages,
                                blocks: rep.blocks,
                                skipped: 0,
                                overflow: rep.overflow,
                                collisions: rep.collisions,
                                failed_math: rep.failed_math,
                                bytes: rep.bytes,
                                mode: "rpr-pdf".to_string(),
                            });
                        }
                        Err(e) => {
                            tracing::warn!(target: "readx::render", "LeePDF 引擎渲染失败，降级纯 Rust 渲染: {e}");
                        }
                    }
                }
            }
            if !overlay_pages.is_empty() {
                if let Ok(rep) = generate_box_overlay_pdf(src, &overlay_pages, &output_path) {
                    return Ok(rep);
                }
            }
            // 无 OCR 版式缓存时，使用纯 Rust PDF 内容流文本框提取器生成逐框覆盖译文
            if let Ok(extracted) = extract_pdf_paragraph_boxes(src) {
                let mut stream_pages = Vec::new();
                for (pnum, pw, ph, raw_boxes) in extracted {
                    let Some(page_in) = fallback_pages.iter().find(|p| p.page_num == pnum as i64) else {
                        continue;
                    };
                    if raw_boxes.is_empty() || page_in.paragraphs.is_empty() {
                        continue;
                    }
                    // 按几何位置（先双栏/多栏阅读顺序）映射译文，按框面积分配而非按索引均分段落
                    let boxes = order_boxes_reading_order(raw_boxes, pw, ph);
                    let texts = assign_text_to_boxes(&boxes, &page_in.paragraphs, pw, ph);
                    let mut blocks = Vec::new();
                    for (bi, (rect, text)) in boxes.into_iter().zip(texts).enumerate() {
                        if text.trim().is_empty() {
                            continue;
                        }
                        let role = if bi == 0 && pnum == 1 { "title" } else { "body" }.to_string();
                        blocks.push(OverlayBlock {
                            box_rect: rect,
                            text,
                            role,
                            cover_fill: [1.0, 1.0, 1.0],
                            align: "justify".to_string(),
                            ..Default::default()
                        });
                    }
                    if !blocks.is_empty() {
                        stream_pages.push(OverlayPage {
                            page_num: pnum,
                            layout_width: pw,
                            layout_height: ph,
                            blocks,
                            obstacles: Vec::new(),
                        });
                    }
                }
                if !stream_pages.is_empty() {
                    if let Ok(mut rep) = generate_box_overlay_pdf(src, &stream_pages, &output_path) {
                        rep.mode = "pdf-stream-overlay".to_string();
                        return Ok(rep);
                    }
                }
            }
        }
    }

    let (bytes, pages) = generate_translated_pdf(&fallback_title, &fallback_pages, &output_path)?;
    let blocks: usize = fallback_pages.iter().map(|p| p.paragraphs.len()).sum();
    Ok(BoxOverlayReport {
        pages,
        blocks,
        skipped: 0,
        overflow: 0,
        collisions: 0,
        failed_math: 0,
        bytes,
        mode: "flow-fallback".to_string(),
    })
}

fn pdf_bytes_response(bytes: Vec<u8>) -> Response {
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn file_signature(path: &std::path::Path) -> String {
    match std::fs::metadata(path) {
        Ok(m) => {
            let modified = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{}:{}", m.len(), modified)
        }
        Err(_) => String::new(),
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

/// 检测已落盘译文 PDF 是否为旧版纯 Rust `cjk_pdf` 兜底产物（不含 MathJax/Typst 公式渲染）。
/// 纯 Rust 兜底固定写入未压缩字体字典 `/BaseFont/ReadXCJK`；LeePDF/RPR 渲染产物使用
/// `SourceHanSerifSC` 或 Typst 嵌入字体，绝不会包含该标记。
/// 按 `(路径, 文件长度+mtime)` 缓存判定结果，避免 PDF.js Range 请求重复扫盘。
fn is_rust_fallback_pdf(path: &std::path::Path) -> bool {
    let sig = file_signature(path);
    if sig.is_empty() {
        return false;
    }
    let cache_key = format!("{}|{sig}", path.display());
    static CACHE: OnceLock<std::sync::Mutex<HashMap<String, bool>>> = OnceLock::new();
    let cache_mutex = CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(map) = cache_mutex.lock() {
        if let Some(&cached) = map.get(&cache_key) {
            return cached;
        }
    }
    let is_fallback = match std::fs::read(path) {
        Ok(bytes) => {
            contains_subslice(&bytes, b"/BaseFont/ReadXCJK")
                || contains_subslice(&bytes, b"/BaseFont /ReadXCJK")
        }
        Err(_) => false,
    };
    if let Ok(mut map) = cache_mutex.lock() {
        if map.len() > 512 {
            map.clear();
        }
        map.insert(cache_key, is_fallback);
    }
    is_fallback
}

fn is_document_job_running(state: &AppState, key: &str) -> bool {
    let resolved = crate::lee_pipeline::resolve_job_key_for_document(state, key);
    let in_memory = state
        .job_cancels
        .lock()
        .map(|m| m.contains_key(key) || (!resolved.is_empty() && m.contains_key(&resolved)))
        .unwrap_or(false);
    if in_memory {
        return true;
    }
    crate::lee_pipeline::load_job_for_api(state, &resolved)
        .is_some_and(|job| job.status == "running")
}

fn pdf_upgrade_lock(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let map_mutex = LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut map = map_mutex.lock().unwrap_or_else(|e| e.into_inner());
    map.entry(key.to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// 当磁盘上的整本译文 PDF 是纯 Rust 兜底产物（`/BaseFont/ReadXCJK`，无法渲染数学公式），
/// 且当前 LeePDF / `RprEngine`（MathJax + fontkit）已经就绪时，自动在原地原子升级为公式排版成品。
async fn upgrade_fallback_translated_pdf_if_ready(
    state: &Arc<AppState>,
    key: &str,
    output_path: &std::path::Path,
) -> bool {
    if !output_path.is_file() || !is_rust_fallback_pdf(output_path) || is_document_job_running(state, key) {
        return false;
    }
    let lock = pdf_upgrade_lock(key);
    let _guard = lock.lock().await;
    if !output_path.is_file() || !is_rust_fallback_pdf(output_path) || is_document_job_running(state, key) {
        return false;
    }

    // 1) 若存在完整 Lee 任务落盘文件，优先跑 Python render-only（Typst + rpr_fit + 原文清理）
    if let Ok(Some((target_path, _))) = crate::lee_pipeline::rerender_lee_document(state, key).await {
        if target_path.is_file() && !is_rust_fallback_pdf(&target_path) {
            tracing::info!(
                target: "readx::render",
                "已自动将纯 Rust 兜底译文 PDF 升级为 Lee render-only 成品: {key}"
            );
            return true;
        }
    }

    // 2) 否则使用 RprEngine（Node + fontkit + MathJax）基于已有 ocr-layout 逐框升级渲染
    let Some(engine) = RprEngine::probe(&state.cfg.data_root).engine else {
        return false;
    };
    let Some(src_pdf) = state.find_pdf_file(key) else {
        return false;
    };
    let overlay_pages = build_overlay_pages_from_layout(state, key);
    if !overlay_pages.iter().any(|p| !p.blocks.is_empty()) {
        return false;
    }
    let out_buf = output_path.to_path_buf();
    let res = tokio::task::spawn_blocking(move || engine.render_document(&src_pdf, &overlay_pages, &out_buf))
        .await;
    match res {
        Ok(Ok(rep)) => {
            let meta = json!({
                "pages": rep.pages,
                "blocks": rep.blocks,
                "skipped": 0,
                "overflow": rep.overflow,
                "collisions": rep.collisions,
                "failedMath": rep.failed_math,
                "bytes": rep.bytes,
                "mode": "rpr-pdf",
                "engine": ENGINE_NAME,
            });
            let _ = state.save_app_state_value(&format!("translated-pdf-meta:{key}"), &meta);
            tracing::info!(
                target: "readx::render",
                "已自动将纯 Rust 兜底译文 PDF 升级为 LeePDF(MathJax) 排版: {key} (pages={}, blocks={}, failed_math={})",
                rep.pages,
                rep.blocks,
                rep.failed_math
            );
            true
        }
        Ok(Err(e)) => {
            tracing::warn!(
                target: "readx::render",
                "自动升级纯 Rust 兜底译文 PDF 失败，继续提供现有文件 ({key}): {e}"
            );
            false
        }
        Err(e) => {
            tracing::warn!(
                target: "readx::render",
                "自动升级纯 Rust 兜底译文 PDF 任务异常 ({key}): {e}"
            );
            false
        }
    }
}

fn overlay_signature(key: &str, page: i64, src_sig: &str, ov: &OverlayPage, backend: &str) -> String {
    use std::fmt::Write as _;
    let mut s = format!(
        "v3|{backend}|overlay|{key}|{page}|{src_sig}|{:.2}x{:.2}",
        ov.layout_width, ov.layout_height
    );
    for b in &ov.blocks {
        let _ = write!(s, "|{:?}|{}|{}|{}|{:?}", b.box_rect, b.role, b.align, b.text, b.cover_fill);
    }
    for ob in &ov.obstacles {
        let _ = write!(s, "|o{ob:?}");
    }
    sha256_hex(&s)[..24].to_string()
}

fn flow_page_signature(key: &str, page: i64, title: &str, translated: &str) -> String {
    let s = format!("v1|flow|{key}|{page}|{title}|{translated}");
    sha256_hex(&s)[..24].to_string()
}

fn write_page_pdf_cache(
    cache_dir: &std::path::Path,
    page: i64,
    sig: &str,
    bytes: &[u8],
) -> Option<std::path::PathBuf> {
    std::fs::create_dir_all(cache_dir).ok()?;
    let path = cache_dir.join(format!("page-{page:04}-{sig}.pdf"));
    let tmp = cache_dir.join(format!(".page-{page:04}-{sig}.pdf.tmp"));
    std::fs::write(&tmp, bytes).ok()?;
    if std::fs::rename(&tmp, &path).is_ok() {
        Some(path)
    } else {
        let _ = std::fs::remove_file(&tmp);
        None
    }
}

fn document_render_signature(
    key: &str,
    title: &str,
    inputs: &[TranslatedPageInput],
    src_pdf: Option<&PathBuf>,
    overlay: &[OverlayPage],
    backend: &str,
) -> String {
    use std::fmt::Write as _;
    let mut s = format!("v3|{backend}|{key}|{title}");
    if let Some(p) = src_pdf {
        s.push_str("|src:");
        s.push_str(&file_signature(p));
    }
    for p in inputs {
        let _ = write!(s, "|p{}:{}", p.page_num, p.paragraphs.join("\n"));
    }
    for ov in overlay {
        let _ = write!(s, "|ov{}:{:.2}x{:.2}", ov.page_num, ov.layout_width, ov.layout_height);
        for b in &ov.blocks {
            let _ = write!(s, "|{:?}:{}:{}", b.box_rect, b.role, b.text);
        }
    }
    sha256_hex(&s)
}

/// 生成单页译文 PDF：
/// 1) 复用磁盘上已有的单页渲染缓存（`lee/jobs/.../rendered/pages` 或 v2 缓存）；
/// 2) 有原 PDF 且有 OCR 版面框时逐框覆盖生成（保留原图/表格/公式）；
/// 3) 否则按已落库译文流式生成单页 PDF（无 OCR 框或 EPUB 也能显示）。
async fn render_translated_page_pdf(
    state: &Arc<AppState>,
    key: &str,
    page: i64,
    overlay_page: Option<OverlayPage>,
) -> Response {
    let data_dir = state.cfg.data_root.join("app").join("data");

    let cache_dir = data_dir.join("v2").join("translated-pages").join(key);

    // 1) 原版/后台 Lee 逐页渲染产物（含 retranslate-* 任务键映射）
    if page > 0 {
        if let Some(lee_path) = crate::lee_pipeline::find_lee_rendered_page(state, key, page as usize) {
            if let Ok(bytes) = tokio::fs::read(&lee_path).await {
                if !bytes.is_empty() {
                    return pdf_bytes_response(bytes);
                }
            }
        }
    }
    let mut cached_paths = Vec::new();
    let exact_names = [
        format!("page-{page:04}.pdf"),
        format!("page-{page:05}.pdf"),
        format!("page-{page}.pdf"),
        format!("{page}.pdf"),
    ];
    if let Ok(rd) = std::fs::read_dir(&cache_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".pdf") && exact_names.iter().any(|n| *n == name) {
                cached_paths.push(entry.path());
            }
        }
    }
    for path in cached_paths {
        if path.is_file() {
            if let Ok(bytes) = tokio::fs::read(&path).await {
                if !bytes.is_empty() {
                    return pdf_bytes_response(bytes);
                }
            }
        }
    }

    // 2) 原 PDF + OCR 版面框 → 单页保版面译文 PDF（按输入签名缓存复用）
    if let Some(src_pdf) = state.find_pdf_file(key) {
        if let Some(ov) = overlay_page.clone() {
            let src_sig = file_signature(&src_pdf);

            // 2a) 优先 LeePDF（Node + fontkit + MathJax）引擎
            let rpr_probe = RprEngine::probe(&state.cfg.data_root);
            if let Some(engine) = rpr_probe.engine {
                let backend = format!("rpr:{}", engine.id());
                let sig = overlay_signature(key, page, &src_sig, &ov, &backend);
                let cache_path = cache_dir.join(format!("page-{page:04}-{sig}.pdf"));
                if let Ok(bytes) = tokio::fs::read(&cache_path).await {
                    if !bytes.is_empty() {
                        return pdf_bytes_response(bytes);
                    }
                }
                let src_for_rpr = src_pdf.clone();
                let ov_for_rpr = ov.clone();
                let cache_for_rpr = cache_path.clone();
                let page_num = page as u32;
                let res = tokio::task::spawn_blocking(move || {
                    engine.render_page(&src_for_rpr, page_num, &ov_for_rpr, &cache_for_rpr)
                })
                .await;
                match res {
                    Ok(Ok(_rep)) => {
                        if let Ok(bytes) = tokio::fs::read(&cache_path).await {
                            if !bytes.is_empty() {
                                return pdf_bytes_response(bytes);
                            }
                        }
                    }
                    Ok(Err(e)) => {
                        tracing::warn!(target: "readx::render", "LeePDF 单页渲染失败，降级纯 Rust 渲染: {e}");
                    }
                    Err(e) => {
                        tracing::warn!(target: "readx::render", "LeePDF 单页任务异常，降级纯 Rust 渲染: {e}");
                    }
                }
            }

            // 2b) 纯 Rust 逐框覆盖兜底
            let sig = overlay_signature(key, page, &src_sig, &ov, "rust-box-overlay");
            let cache_path = cache_dir.join(format!("page-{page:04}-{sig}.pdf"));
            if let Ok(bytes) = tokio::fs::read(&cache_path).await {
                if !bytes.is_empty() {
                    return pdf_bytes_response(bytes);
                }
            }
            let res = tokio::task::spawn_blocking(move || {
                render_single_page_overlay_pdf_bytes(&src_pdf, &ov)
            })
            .await;
            if let Ok(Ok(bytes)) = res {
                let _ = write_page_pdf_cache(&cache_dir, page, &sig, &bytes);
                return pdf_bytes_response(bytes);
            }
        }
    }

    // 3) 流式兜底：按已落库译文生成单页 PDF
    let (title, translated) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let title: String = conn
            .query_row("SELECT title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1", params![key], |r| r.get(0))
            .unwrap_or_else(|_| key.to_string());
        let translated = match &overlay_page {
            Some(ov) if !ov.blocks.is_empty() => ov
                .blocks
                .iter()
                .map(|b| b.text.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n"),
            _ => {
                let page_src: String = conn
                    .query_row(
                        "SELECT text FROM document_pages WHERE document_id = ?1 AND page = ?2",
                        params![key, page],
                        |r| r.get(0),
                    )
                    .unwrap_or_default();
                resolve_page_translation(&conn, key, page, &page_src)
            }
        };
        (title, translated)
    };

    if translated.trim().is_empty() {
        return api_err(StatusCode::NOT_FOUND, "该页尚未生成译文").into_response();
    }

    // 3) 流式兜底：按已落库译文生成单页 PDF（按标题+译文签名缓存复用）
    let flow_sig = flow_page_signature(key, page, &title, &translated);
    let flow_cache_path = cache_dir.join(format!("page-{page:04}-{flow_sig}.pdf"));
    if let Ok(bytes) = tokio::fs::read(&flow_cache_path).await {
        if !bytes.is_empty() {
            return pdf_bytes_response(bytes);
        }
    }
    let input = TranslatedPageInput {
        page_num: 1,
        heading: format!("第 {page} 页"),
        paragraphs: split_paragraphs(&translated),
    };
    let res = tokio::task::spawn_blocking(move || generate_translated_pdf_bytes(&title, &[input])).await;
    match res {
        Ok(Ok(bytes)) => {
            let _ = write_page_pdf_cache(&cache_dir, page, &flow_sig, &bytes);
            pdf_bytes_response(bytes)
        }
        Ok(Err(e)) => {
            api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("单页译文 PDF 生成失败: {e}")).into_response()
        }
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// GET /v1/documents/{key}/pages/{page}/translated-render — 默认返回该页的单页译文 PDF
/// （与前端 pdf.js 约定一致）；显式 `?format=svg` 时返回轻量 SVG 预览。
pub async fn translated_page_render(
    State(state): State<Arc<AppState>>,
    Path((key, page)): Path<(String, i64)>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let want_svg = q
        .get("format")
        .map(|s| s.eq_ignore_ascii_case("svg"))
        .unwrap_or(false);

    // 延迟加载 ocr-layout，缓存命中路径完全跳过数 MB JSON 解析
    let mut overlay_loaded: Option<Option<OverlayPage>> = None;
    let load_overlay_page = |slot: &mut Option<Option<OverlayPage>>| -> Option<OverlayPage> {
        if let Some(ref existing) = slot {
            return existing.clone();
        }
        let found = build_overlay_pages_from_layout(&state, &key)
            .into_iter()
            .find(|p| p.page_num == page as u32);
        *slot = Some(found.clone());
        found
    };

    if !want_svg {
        // 1) 若最终精排整本译文 PDF 已就绪且无正在运行的重译任务，直接抽取精排成品对应页，
        // 避免返回翻译中途遗留的临时预览页；若现有整本 PDF 是旧版纯 Rust 兜底产物且 RPR
        // 引擎现已就绪，则跳过旧兜底文件，交给下方单页 RPR(MathJax) 现场渲染。
        if page > 0 {
            let final_pdf = state.cfg.library_dir().join(format!("{key}-translated.pdf"));
            let job_running = is_document_job_running(&state, &key);
            if final_pdf.is_file() && !job_running {
                if let Some(rpr) = RprEngine::probe(&state.cfg.data_root).engine {
                    let skip_fallback = is_rust_fallback_pdf(&final_pdf)
                        && load_overlay_page(&mut overlay_loaded).is_some();
                    if !skip_fallback {
                        let sig = file_signature(&final_pdf);
                        let cache_dir = state
                            .cfg
                            .data_root
                            .join("app")
                            .join("data")
                            .join("v2")
                            .join("translated-pages")
                            .join(&key);
                        let _ = std::fs::create_dir_all(&cache_dir);
                        let page_cache = cache_dir.join(format!("final-p{page:04}-{}.pdf", &sha256_hex(&sig)[..16]));
                        if !page_cache.is_file() {
                            let pc_b = page_cache.clone();
                            let fp_b = final_pdf.clone();
                            let _ = tokio::task::spawn_blocking(move || rpr.extract_page(&fp_b, page as u32, &pc_b)).await;
                        }
                        if let Ok(bytes) = tokio::fs::read(&page_cache).await {
                            if !bytes.is_empty() {
                                return pdf_bytes_response(bytes);
                            }
                        }
                    }
                }
            }
            // 2) 否则优先直接返回后台 Lee 逐页实时排版产物（与 Go handleTranslatedPageRender 一致）
            if let Some(lee_path) = crate::lee_pipeline::find_lee_rendered_page(&state, &key, page as usize) {
                if let Ok(bytes) = tokio::fs::read(&lee_path).await {
                    if !bytes.is_empty() {
                        return pdf_bytes_response(bytes);
                    }
                }
            }
            // 3) 若后台 Lee 任务正在运行且本页尚未排完，与 Go 一致返回 404，
            //    让前端继续展示实时译文预览并在 1.2s 后重拉，绝不返回旧缓存或未译完的降级页锁死轮询。
            if job_running {
                return api_err(StatusCode::NOT_FOUND, "该页译文尚未排版完成").into_response();
            }
        }
        let overlay_page = load_overlay_page(&mut overlay_loaded);
        return render_translated_page_pdf(&state, &key, page, overlay_page).await;
    }

    let overlay_page = load_overlay_page(&mut overlay_loaded);

    // 显式请求 SVG 预览时保留矢量输出（仅用于调试/降级查看）
    if let Some(ov) = overlay_page {
        let w = if ov.layout_width > 1.0 { ov.layout_width } else { 612.0 };
        let h = if ov.layout_height > 1.0 { ov.layout_height } else { 792.0 };
        let mut svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="{w:.0}" height="{h:.0}" viewBox="0 0 {w:.1} {h:.1}">
<rect width="{w:.1}" height="{h:.1}" fill="#fcfcfa"/>
"##
        );
        for obs in &ov.obstacles {
            let ow = (obs[2] - obs[0]).max(1.0);
            let oh = (obs[3] - obs[1]).max(1.0);
            svg.push_str(&format!(
                "<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" fill=\"#f1f5f9\" stroke=\"#cbd5e1\" stroke-dasharray=\"4 2\" rx=\"3\"/>\n",
                obs[0], obs[1], ow, oh
            ));
        }
        for (idx, blk) in ov.blocks.iter().enumerate() {
            let bx = blk.box_rect[0];
            let by = blk.box_rect[1];
            let bw = (blk.box_rect[2] - blk.box_rect[0]).max(10.0);
            let bh = (blk.box_rect[3] - blk.box_rect[1]).max(8.0);
            let fs = match blk.role.as_str() {
                "title" => 13.0f64.min((bh * 0.45).max(10.0)),
                "heading" => 10.5f64.min((bh * 0.65).max(8.5)),
                "caption" => 8.2,
                _ => 9.0,
            };
            let chars_per_line = ((bw / fs).floor() as usize).max(6);
            let clip_id = format!("cb{idx}");
            svg.push_str(&format!(
                "<clipPath id=\"{clip_id}\"><rect x=\"{bx:.1}\" y=\"{by:.1}\" width=\"{bw:.1}\" height=\"{bh:.1}\"/></clipPath>\n\
                 <g clip-path=\"url(#{clip_id})\">\n"
            ));
            let mut cy = by + fs * 1.05;
            for line in wrap_chars(&blk.text, chars_per_line) {
                if cy > by + bh + fs * 0.3 {
                    break;
                }
                svg.push_str(&format!(
                    "<text x=\"{:.1}\" y=\"{:.1}\" font-family=\"Microsoft YaHei, SimHei, sans-serif\" font-size=\"{:.1}\" fill=\"#0f172a\">{}</text>\n",
                    bx + 1.0,
                    cy,
                    fs,
                    xml_escape(&line)
                ));
                cy += fs * 1.24;
            }
            svg.push_str("</g>\n");
        }
        svg.push_str("</svg>");
        let mut resp = Response::new(Body::from(svg));
        resp.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/svg+xml; charset=utf-8"));
        return resp;
    }

    let (title, translated) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let title: String = conn
            .query_row("SELECT title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1", params![key], |r| r.get(0))
            .unwrap_or_else(|_| key.clone());
        let page_src: String = conn
            .query_row("SELECT text FROM document_pages WHERE document_id = ?1 AND page = ?2", params![key, page], |r| r.get(0))
            .unwrap_or_default();
        let tr = resolve_page_translation(&conn, &key, page, &page_src);
        (title, tr)
    };

    if translated.trim().is_empty() {
        return api_err(StatusCode::NOT_FOUND, "该页尚未生成译文").into_response();
    }

    let paras = split_paragraphs(&translated);
    let mut y = 84;
    let mut svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1132" viewBox="0 0 800 1132">
<rect width="800" height="1132" fill="#fcfcfa"/>
<text x="48" y="42" font-family="Microsoft YaHei, SimHei, sans-serif" font-size="13" fill="#475569">{} · 第 {} 页译文</text>
<line x1="48" y1="54" x2="752" y2="54" stroke="#e2e8f0" stroke-width="1"/>
"##,
        xml_escape(&title.chars().take(54).collect::<String>()),
        page
    );
    for p in paras {
        for chunk in wrap_chars(&p, 38) {
            if y > 1090 {
                break;
            }
            svg.push_str(&format!(
                "<text x=\"48\" y=\"{y}\" font-family=\"Microsoft YaHei, SimHei, sans-serif\" font-size=\"15.5\" fill=\"#0f172a\">{}</text>\n",
                xml_escape(&chunk)
            ));
            y += 24;
        }
        y += 12;
    }
    svg.push_str("</svg>");
    let mut resp = Response::new(Body::from(svg));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/svg+xml; charset=utf-8"));
    resp
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn wrap_chars(s: &str, width: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut units = 0usize;
    for ch in s.chars() {
        let w = if ch.is_ascii() { 1 } else { 2 };
        if units + w > width * 2 && !cur.is_empty() {
            out.push(cur);
            cur = String::new();
            units = 0;
        }
        cur.push(ch);
        units += w;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn build_translation_job(
    doc_key: &str,
    title: &str,
    status: &str,
    started_at: &str,
    updated_at: &str,
    total_pages: usize,
    done_pages: usize,
    translate_status: &str,
    translate_msg: String,
    render_status: &str,
    render_completed: usize,
    render_msg: String,
    prev_runs: &[Value],
    run_id: &str,
    run_finished_at: Option<&str>,
    error_msg: Option<&str>,
) -> Value {
    let mut runs = prev_runs.to_vec();
    let mut cur_run = json!({
        "id": run_id,
        "startedAt": started_at,
        "status": status,
        "pages": total_pages,
    });
    if let Some(fin) = run_finished_at {
        cur_run["finishedAt"] = json!(fin);
    }
    if let Some(err) = error_msg.filter(|s| !s.is_empty()) {
        cur_run["error"] = json!(err);
    }
    runs.push(cur_run);

    let mut job = json!({
        "key": doc_key,
        "jobKey": doc_key,
        "documentKey": doc_key,
        "name": title,
        "title": title,
        "status": status,
        "startedAt": started_at,
        "updatedAt": updated_at,
        "pages": total_pages,
        "progress": { "done": done_pages, "total": total_pages },
        "stages": [
            {
                "key": "ocr",
                "label": "OCR 识别",
                "status": "done",
                "completed": total_pages,
                "total": total_pages,
                "unit": "页",
                "startedAt": started_at,
                "finishedAt": started_at,
                "updatedAt": updated_at,
                "message": format!("共 {} 页原文就绪", total_pages),
            },
            {
                "key": "translate",
                "label": "翻译",
                "status": translate_status,
                "completed": done_pages,
                "total": total_pages,
                "unit": "页",
                "startedAt": started_at,
                "updatedAt": updated_at,
                "message": translate_msg,
            },
            {
                "key": "render",
                "label": "译文渲染",
                "status": render_status,
                "completed": render_completed,
                "total": total_pages,
                "unit": "页",
                "updatedAt": updated_at,
                "message": render_msg,
            },
            {
                "key": "memory",
                "label": "论文记忆",
                "status": if status == "done" { "done" } else { "pending" },
                "completed": if status == "done" { 1 } else { 0 },
                "total": 1,
                "unit": "份",
                "updatedAt": updated_at,
                "message": if status == "done" { "译文与版面已同步入库" } else { "等待译文完成" },
            }
        ],
        "runs": runs,
    });
    if let Some(err) = error_msg.filter(|s| !s.is_empty()) {
        job["error"] = json!(err);
    }
    job
}

fn layout_is_usable(v: &Value) -> bool {
    // 旧版 Rust 兜底版面是从 PDF 内容流粗略抽框，质量太差，视为不可用以便用 OCR 重建
    if v.get("engine").and_then(|e| e.as_str()) == Some("readx-rust-box-overlay") {
        return false;
    }
    v.get("pages").and_then(|p| p.as_array()).is_some_and(|pages| {
        !pages.is_empty()
            && pages.iter().any(|p| {
                p.get("blocks")
                    .and_then(|b| b.as_array())
                    .is_some_and(|bs| bs.iter().any(|b| b.get("box").is_some()))
            })
    })
}

fn layout_block_needs_translation(blk: &Value) -> bool {
    let kind = blk.get("kind").and_then(|v| v.as_str()).unwrap_or("body");
    let not_tr = blk.get("notTranslatable").and_then(|v| v.as_bool()).unwrap_or(false)
        || blk
            .get("translatable")
            .and_then(|v| v.as_bool())
            .map(|b| !b)
            .unwrap_or(false);
    let text = blk.get("text").and_then(|v| v.as_str()).unwrap_or("");
    !keep_original_ocr_block(kind, not_tr, text)
}

/// 一页内按块翻译：先让模型按 JSON 数组逐条返回译文，缺失/解析失败的块再逐块补译，
/// 保证「哪段原文 → 哪个块」严格一一对应，彻底避免整页译文按面积乱塞。
async fn translate_page_blocks(
    state: &Arc<AppState>,
    cfg: &AiProviderConfig,
    base_sys: &str,
    items: &[(String, String)],
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if items.is_empty() {
        return out;
    }
    let blocks: Vec<Value> = items
        .iter()
        .map(|(id, text)| json!({"id": id, "text": text}))
        .collect();
    let batch_sys = format!(
        "{base_sys}\n\n本次输入是一个 JSON 对象 {{\"blocks\":[{{\"id\":\"...\",\"text\":\"...\"}}]}}。请逐条翻译每个块的 text，并严格返回单个 JSON 对象：{{\"blocks\":[{{\"id\":\"原 id\",\"target\":\"中文译文\"}}]}}。必须完整保留全部 id，不得遗漏、合并、拆分或新增条目；只输出 JSON，不要 Markdown 代码围栏或额外说明。"
    );
    let user = serde_json::to_string(&json!({"blocks": blocks})).unwrap_or_default();
    let msgs = vec![
        ChatMessage { role: "system".into(), content: batch_sys },
        ChatMessage { role: "user".into(), content: readx_ai::truncate_context_chars(&user, 12_000) },
    ];
    if let Ok(reply) = state.ai_client.chat(cfg, &msgs).await {
        let text = reply.content.trim();
        if let (Some(s), Some(e)) = (text.find('{'), text.rfind('}')) {
            if e > s {
                if let Ok(parsed) = serde_json::from_str::<Value>(&text[s..=e]) {
                    if let Some(arr) = parsed.get("blocks").and_then(|v| v.as_array()) {
                        for item in arr {
                            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                            let target = item.get("target").and_then(|v| v.as_str()).unwrap_or("").trim();
                            if !id.is_empty() && !target.is_empty() {
                                out.insert(id.to_string(), target.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    // 缺失条目逐块补译，确保每个块都有对应译文
    for (id, text) in items {
        if out.contains_key(id) {
            continue;
        }
        let msgs = vec![
            ChatMessage { role: "system".into(), content: base_sys.to_string() },
            ChatMessage { role: "user".into(), content: readx_ai::truncate_context_chars(text, 12_000) },
        ];
        if let Ok(reply) = state.ai_client.chat(cfg, &msgs).await {
            let target = reply.content.trim();
            if !target.is_empty() {
                out.insert(id.clone(), target.to_string());
            }
        }
    }
    out
}

/// 启动或恢复整篇论文的纯 Rust 异步翻译 + 译文 PDF 流水线
async fn spawn_translation_pipeline(state: Arc<AppState>, key: String, resume_only: bool) -> Response {
    let (title, mut pages): (String, Vec<(i64, String)>) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let title = match conn
            .query_row("SELECT title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1", params![key], |r| r.get::<_, String>(0))
            .optional()
        {
            Ok(Some(t)) => t,
            _ => return api_err(StatusCode::NOT_FOUND, "文档不存在").into_response(),
        };
        let mut pages = Vec::new();
        if let Ok(mut stmt) = conn.prepare("SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page ASC") {
            if let Ok(rows) = stmt.query_map(params![key], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))) {
                for row in rows.flatten() {
                    pages.push(row);
                }
            }
        }
        (title, pages)
    };

    let src_pdf_path = state.find_pdf_file(&key);
    // 优先使用真实 OCR 版面：没有可用版面（或只有旧版 Rust 粗略兜底）时调用 PaddleOCR 重建
    let stored_layout = state.load_app_state_value(&format!("ocr-layout:{key}")).ok().flatten();
    if stored_layout
        .as_ref()
        .and_then(|v| v.get("engine").and_then(|e| e.as_str()))
        == Some("readx-rust-box-overlay")
    {
        // 清掉旧版粗糙兜底版面，避免降级为流式后单页渲染仍读取旧坏版面
        let _ = state.save_app_state_value(&format!("ocr-layout:{key}"), &Value::Null);
    }
    let mut layout: Option<Value> = stored_layout.filter(layout_is_usable);
    let mut ocr_error: Option<String> = None;
    if layout.is_none() {
        if let Some(pdf_path) = src_pdf_path.as_ref() {
            match std::fs::read(pdf_path) {
                Ok(bytes) => {
                    let filename = pdf_path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("document.pdf")
                        .to_string();
                    match crate::ocr::extract_pdf_with_paddle(&state, &bytes, &filename).await {
                        Ok(ocr_pages) if !ocr_pages.is_empty() => {
                            let value = json!({
                                "engine": "paddleocr",
                                "updatedAt": now_iso(),
                                "pages": crate::ocr::layout_pages_json(&ocr_pages),
                            });
                            let _ = state.save_app_state_value(&format!("ocr-layout:{key}"), &value);
                            layout = Some(value);
                        }
                        Ok(_) => ocr_error = Some("PaddleOCR 没有返回任何页面".to_string()),
                        Err(e) => ocr_error = Some(e.to_string()),
                    }
                }
                Err(e) => ocr_error = Some(format!("读取原 PDF 失败: {e}")),
            }
        }
    }

    if pages.is_empty() {
        if let Some(pdf_path) = src_pdf_path.as_ref() {
            if let Ok(bytes) = std::fs::read(pdf_path) {
                let extracted = crate::routes::documents::extract_pdf_pages(&bytes);
                if !extracted.is_empty() {
                    if let Ok(conn) = state.db_lock() {
                        if let Ok(tx) = conn.unchecked_transaction() {
                            if let Ok(mut stmt) = tx.prepare(
                                "INSERT OR REPLACE INTO document_pages(document_id, page, text) VALUES(?1, ?2, ?3)",
                            ) {
                                for (idx, text) in extracted.iter().enumerate() {
                                    let pnum = (idx + 1) as i64;
                                    let _ = stmt.execute(params![key, pnum, text]);
                                    pages.push((pnum, text.clone()));
                                }
                            }
                            let _ = tx.commit();
                        }
                    }
                }
            }
        }
    }

    if pages.is_empty() && layout.is_none() {
        let detail = ocr_error.unwrap_or_else(|| "该文档没有 PDF 文本层，且未配置可用的 PaddleOCR".to_string());
        let status = if detail.contains("令牌") || detail.contains("仅支持 PaddleOCR") {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::CONFLICT
        };
        return api_err(status, format!("该文档需要 OCR 才能翻译：{detail}")).into_response();
    }

    let cfg = load_translation_cfg(&state);
    if !readx_ai::is_config_ready(&cfg) {
        return api_err(StatusCode::SERVICE_UNAVAILABLE, "尚未配置可用的 AI 服务商，无法启动整本翻译").into_response();
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.job_cancels.lock() {
        if let Some(prev) = map.insert(key.clone(), cancel_flag.clone()) {
            prev.store(true, Ordering::Relaxed);
        }
    }

    let layout_pages_count = layout
        .as_ref()
        .and_then(|v| v.get("pages").and_then(|p| p.as_array()).map(|a| a.len()))
        .unwrap_or(0);
    let total_pages = if layout.is_some() { layout_pages_count } else { pages.len() };
    let started = now_iso();
    let run_id = format!("run-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let prev_runs: Vec<Value> = state
        .load_app_state_value(&format!("import-job:{key}"))
        .ok()
        .flatten()
        .and_then(|v| v.get("runs").and_then(|r| r.as_array()).cloned())
        .unwrap_or_default();
    let job_key = format!("import-job:{key}");
    let init_job = build_translation_job(
        &key,
        &title,
        "running",
        &started,
        &started,
        total_pages,
        0,
        "running",
        format!("准备翻译 0 / {} 页", total_pages),
        "pending",
        0,
        "等待翻译完成".into(),
        &prev_runs,
        &run_id,
        None,
        None,
    );
    let _ = state.save_app_state_value(&job_key, &init_job);
    let _ = state.save_app_state_value(&format!("import-job-document:{key}"), &json!(key));

    let st = state.clone();
    let doc_key = key.clone();
    let started_bg = started.clone();
    let run_id_bg = run_id.clone();
    let prev_runs_bg = prev_runs.clone();
    tokio::spawn(async move {
        let glossary = load_glossary_rules(&st);
        let sys = build_translation_system_prompt(&glossary);

        // ===== 主路径：有真实 OCR 版面（原版 LeePDF OCR 或 PaddleOCR），按块翻译 =====
        if let Some(layout_val) = layout {
            let layout_pages_arr = layout_val
                .get("pages")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let mut updated_pages = Vec::with_capacity(layout_pages_arr.len());
            let mut translated_inputs: Vec<TranslatedPageInput> = Vec::new();
            let mut done_cnt = 0usize;
            let mut failed_cnt = 0usize;
            let (mut by_hash, mut by_norm_source) = st
                .db_lock()
                .ok()
                .map(|c| load_doc_translation_index(&c, &doc_key))
                .unwrap_or_default();

            for (idx, pg) in layout_pages_arr.iter().enumerate() {
                if cancel_flag.load(Ordering::Relaxed) {
                    let now = now_iso();
                    let cancelled = build_translation_job(
                        &doc_key,
                        &title,
                        "cancelled",
                        &started_bg,
                        &now,
                        total_pages,
                        done_cnt,
                        "cancelled",
                        format!("已取消（完成 {done_cnt}/{total_pages} 页）"),
                        "cancelled",
                        0,
                        "任务已取消".into(),
                        &prev_runs_bg,
                        &run_id_bg,
                        Some(&now),
                        None,
                    );
                    let _ = st.save_app_state_value(&format!("import-job:{doc_key}"), &cancelled);
                    return;
                }
                let pnum = pg
                    .get("page")
                    .and_then(|v| v.as_i64())
                    .unwrap_or((idx + 1) as i64);
                let mut blocks = pg
                    .get("blocks")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut to_translate: Vec<(String, String, usize)> = Vec::new();
                for (bi, blk) in blocks.iter_mut().enumerate() {
                    if !layout_block_needs_translation(blk) {
                        continue;
                    }
                    let id = blk
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("p{pnum}-b{}", bi + 1));
                    let text = blk
                        .get("text")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if text.is_empty() {
                        continue;
                    }
                    let cached = if resume_only {
                        blk.get("translated")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .map(str::to_string)
                            .or_else(|| resolve_block_translation(&text, &by_hash, &by_norm_source))
                    } else {
                        None
                    };
                    if let Some(t) = cached {
                        blk["translated"] = json!(t);
                        continue;
                    }
                    if let Some(obj) = blk.as_object_mut() {
                        obj.remove("translated");
                    }
                    to_translate.push((id, text, bi));
                }

                if !to_translate.is_empty() {
                    let items: Vec<(String, String)> = to_translate
                        .iter()
                        .map(|(id, text, _)| (id.clone(), text.clone()))
                        .collect();
                    let result = translate_page_blocks(&st, &cfg, &sys, &items).await;
                    let now = now_iso();
                    let mut db_rows: Vec<(String, String, String)> = Vec::new();
                    for (id, text, bi) in &to_translate {
                        if let Some(target) = result.get(id).cloned().filter(|t| !t.trim().is_empty()) {
                            blocks[*bi]["translated"] = json!(target);
                            let h = legacy_para_hash(text);
                            db_rows.push((h.clone(), text.clone(), target.clone()));
                            by_hash.insert(h, target.clone());
                            by_norm_source.insert(normalize_ws(text).to_lowercase(), target);
                        } else {
                            failed_cnt += 1;
                        }
                    }
                    if !db_rows.is_empty() {
                        if let Ok(conn) = st.db_lock() {
                            if let Ok(tx) = conn.unchecked_transaction() {
                                if let Ok(mut stmt) = tx.prepare(
                                    "INSERT OR REPLACE INTO translations(document_id, para_hash, source, target, updated_at)
                                     VALUES(?1, ?2, ?3, ?4, ?5)",
                                ) {
                                    for (h, text, target) in &db_rows {
                                        let _ = stmt.execute(params![doc_key, h, text, target, now]);
                                    }
                                }
                                let _ = tx.commit();
                            }
                        }
                    }
                }

                let mut page_paragraphs: Vec<String> = blocks
                    .iter()
                    .filter_map(|blk| {
                        blk.get("translated")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .collect();
                if page_paragraphs.is_empty() {
                    page_paragraphs = blocks
                        .iter()
                        .filter(|blk| layout_block_needs_translation(blk))
                        .filter_map(|blk| {
                            blk.get("text")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                        })
                        .collect();
                }
                translated_inputs.push(TranslatedPageInput {
                    page_num: pnum,
                    heading: format!("原文第 {pnum} 页"),
                    paragraphs: page_paragraphs,
                });
                let mut updated = pg.clone();
                if let Some(obj) = updated.as_object_mut() {
                    obj.insert("blocks".into(), Value::Array(blocks));
                }
                updated_pages.push(updated);

                done_cnt += 1;
                let now = now_iso();
                let prog = build_translation_job(
                    &doc_key,
                    &title,
                    "running",
                    &started_bg,
                    &now,
                    total_pages,
                    done_cnt,
                    "running",
                    format!("已翻译 {} / {} 页", done_cnt, total_pages),
                    "pending",
                    0,
                    "等待翻译完成".into(),
                    &prev_runs_bg,
                    &run_id_bg,
                    None,
                    None,
                );
                let _ = st.save_app_state_value(&format!("import-job:{doc_key}"), &prog);
            }

            let mut new_layout = layout_val.clone();
            if let Some(obj) = new_layout.as_object_mut() {
                obj.insert("pages".into(), Value::Array(updated_pages));
                obj.insert("updatedAt".into(), json!(now_iso()));
            }
            let _ = st.save_app_state_value(&format!("ocr-layout:{doc_key}"), &new_layout);

            let out_pdf = st.cfg.library_dir().join(format!("{doc_key}-translated.pdf"));
            let src_pdf = st.find_pdf_file(&doc_key);
            let overlay_pages = build_overlay_pages_from_layout(&st, &doc_key);
            let rpr_engine = RprEngine::probe(&st.cfg.data_root).engine;
            let pdf_res = tokio::task::spawn_blocking({
                let t = title.clone();
                let p = out_pdf.clone();
                move || {
                    render_document_pdf_sync(
                        src_pdf,
                        overlay_pages,
                        t,
                        translated_inputs,
                        p,
                        rpr_engine,
                    )
                }
            })
            .await;
            let (pdf_status, pdf_msg) = match pdf_res {
                Ok(Ok(rep)) => (
                    "done",
                    format!(
                        "已生成 {} 页 / {} 块（{}，{} KB）",
                        rep.pages,
                        rep.blocks,
                        rep.mode,
                        rep.bytes / 1024
                    ),
                ),
                Ok(Err(e)) => ("failed", format!("PDF 生成失败: {e}")),
                Err(e) => ("failed", format!("任务异常: {e}")),
            };
            let final_status = if pdf_status == "done" && failed_cnt == 0 {
                "done"
            } else if done_cnt > failed_cnt {
                "done"
            } else {
                "failed"
            };
            let done_ts = now_iso();
            let err_opt = if final_status == "failed" {
                Some(format!("翻译失败 {failed_cnt}/{total_pages} 页 · {pdf_msg}"))
            } else {
                None
            };
            let done_job = build_translation_job(
                &doc_key,
                &title,
                final_status,
                &started_bg,
                &done_ts,
                total_pages,
                done_cnt,
                if failed_cnt >= total_pages { "failed" } else { "done" },
                format!("完成 {}/{} 页（失败 {}）", done_cnt.saturating_sub(failed_cnt), total_pages, failed_cnt),
                pdf_status,
                if pdf_status == "done" { total_pages } else { 0 },
                pdf_msg,
                &prev_runs_bg,
                &run_id_bg,
                Some(&done_ts),
                err_opt.as_deref(),
            );
            let _ = st.save_app_state_value(&format!("import-job:{doc_key}"), &done_job);
            if let Ok(mut map) = st.job_cancels.lock() {
                map.remove(&doc_key);
            }
            return;
        }

        // ===== 兜底路径：没有可用 OCR 版面（无 Paddle 令牌或 OCR 不可用），纯文本流式翻译 =====
        // 预先从原 PDF 内容流抽文本框（支持 Form XObject / Rotate / CID 双字节修正），
        // 供兜底 ocr-layout 写入真实 box/width/height，使逐框覆盖主路径可用。
        let layout_geometry: HashMap<i64, (f64, f64, Vec<[f64; 4]>)> = match st.find_pdf_file(&doc_key) {
            Some(src) => {
                let extracted = tokio::task::spawn_blocking(move || extract_pdf_paragraph_boxes(&src)).await;
                match extracted {
                    Ok(Ok(pages)) => pages
                        .into_iter()
                        .map(|(pnum, pw, ph, boxes)| (pnum as i64, (pw, ph, boxes)))
                        .collect(),
                    _ => HashMap::new(),
                }
            }
            None => HashMap::new(),
        };
        let mut layout_pages = Vec::new();
        let mut translated_inputs = Vec::new();
        let mut done_cnt = 0usize;
        let mut failed_cnt = 0usize;

        for (pnum, text) in &pages {
            if cancel_flag.load(Ordering::Relaxed) {
                let now = now_iso();
                let cancelled = build_translation_job(
                    &doc_key,
                    &title,
                    "cancelled",
                    &started_bg,
                    &now,
                    total_pages,
                    done_cnt,
                    "cancelled",
                    format!("已取消（完成 {done_cnt}/{total_pages} 页）"),
                    "cancelled",
                    0,
                    "任务已取消".into(),
                    &prev_runs_bg,
                    &run_id_bg,
                    Some(&now),
                    None,
                );
                let _ = st.save_app_state_value(&format!("import-job:{doc_key}"), &cancelled);
                return;
            }

            let existing = if resume_only {
                let page_hash = legacy_para_hash(text);
                st.db_lock().ok().and_then(|c| {
                    c.query_row(
                        "SELECT target FROM translations WHERE document_id = ?1 AND (para_hash = ?2 OR para_hash = ?3 OR para_hash = ?4) ORDER BY updated_at DESC LIMIT 1",
                        params![doc_key, format!("page:{pnum}"), page_hash, sha256_hex(text.trim())],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                })
            } else {
                None
            };

            let translated_text = if let Some(hit) = existing.filter(|s| !s.trim().is_empty()) {
                hit
            } else if text.trim().is_empty() {
                String::new()
            } else {
                let msgs = vec![
                    ChatMessage { role: "system".into(), content: sys.clone() },
                    ChatMessage { role: "user".into(), content: readx_ai::truncate_context_chars(text, 10_000) },
                ];
                match st.ai_client.chat(&cfg, &msgs).await {
                    Ok(reply) => {
                        let now = now_iso();
                        let h = legacy_para_hash(text);
                        if let Ok(conn) = st.db_lock() {
                            if let Ok(tx) = conn.unchecked_transaction() {
                                let _ = tx.execute(
                                    "INSERT OR REPLACE INTO translations(document_id, para_hash, source, target, updated_at)
                                     VALUES(?1, ?2, ?3, ?4, ?5)",
                                    params![doc_key, format!("page:{pnum}"), text, reply.content, now],
                                );
                                let _ = tx.execute(
                                    "INSERT OR REPLACE INTO translations(document_id, para_hash, source, target, updated_at)
                                     VALUES(?1, ?2, ?3, ?4, ?5)",
                                    params![doc_key, h, text, reply.content, now],
                                );
                                let _ = tx.commit();
                            }
                        }
                        reply.content
                    }
                    Err(_) => {
                        failed_cnt += 1;
                        text.clone()
                    }
                }
            };

            let src_paras = split_paragraphs(text);
            let tr_paras = split_paragraphs(&translated_text);
            let (page_w, page_h, blocks): (f64, f64, Vec<Value>) = match layout_geometry.get(pnum) {
                Some((pw, ph, raw_boxes)) if !raw_boxes.is_empty() => {
                    let ordered = order_boxes_reading_order(raw_boxes.clone(), *pw, *ph);
                    let src_texts = assign_text_to_boxes(&ordered, &src_paras, *pw, *ph);
                    let tr_texts = assign_text_to_boxes(&ordered, &tr_paras, *pw, *ph);
                    let blocks = ordered
                        .iter()
                        .enumerate()
                        .filter_map(|(idx, rect)| {
                            let translated = tr_texts.get(idx).cloned().unwrap_or_default();
                            let source = src_texts.get(idx).cloned().unwrap_or_default();
                            if translated.trim().is_empty() && source.trim().is_empty() {
                                return None;
                            }
                            let text_for_block = if source.trim().is_empty() {
                                translated.clone()
                            } else {
                                source
                            };
                            Some(json!({
                                "id": format!("p{pnum}-b{}", idx + 1),
                                "kind": if idx == 0 && *pnum == 1 { "title" } else { "paragraph" },
                                "translatable": true,
                                "box": rect,
                                "text": text_for_block,
                                "translated": translated,
                            }))
                        })
                        .collect::<Vec<_>>();
                    (*pw, *ph, blocks)
                }
                Some((pw, ph, _)) => {
                    let blocks = src_paras
                        .iter()
                        .enumerate()
                        .map(|(idx, sp)| {
                            json!({
                                "id": format!("p{pnum}-b{}", idx + 1),
                                "kind": if idx == 0 { "heading" } else { "paragraph" },
                                "translatable": true,
                                "text": sp,
                                "translated": tr_paras.get(idx).cloned().unwrap_or_default(),
                            })
                        })
                        .collect::<Vec<_>>();
                    (*pw, *ph, blocks)
                }
                None => {
                    let blocks = src_paras
                        .iter()
                        .enumerate()
                        .map(|(idx, sp)| {
                            json!({
                                "id": format!("p{pnum}-b{}", idx + 1),
                                "kind": if idx == 0 { "heading" } else { "paragraph" },
                                "translatable": true,
                                "text": sp,
                                "translated": tr_paras.get(idx).cloned().unwrap_or_default(),
                            })
                        })
                        .collect::<Vec<_>>();
                    (0.0, 0.0, blocks)
                }
            };
            layout_pages.push(json!({
                "page": pnum,
                "width": page_w,
                "height": page_h,
                "blocks": blocks,
            }));
            translated_inputs.push(TranslatedPageInput {
                page_num: *pnum,
                heading: format!("原文第 {} 页", pnum),
                paragraphs: if tr_paras.is_empty() { src_paras } else { tr_paras },
            });

            done_cnt += 1;
            let now = now_iso();
            let prog = build_translation_job(
                &doc_key,
                &title,
                "running",
                &started_bg,
                &now,
                total_pages,
                done_cnt,
                "running",
                format!("已翻译 {} / {} 页", done_cnt, total_pages),
                "pending",
                0,
                "等待翻译完成".into(),
                &prev_runs_bg,
                &run_id_bg,
                None,
                None,
            );
            let _ = st.save_app_state_value(&format!("import-job:{doc_key}"), &prog);
        }

        // 生成纯 Rust 逐框覆盖式保版面译文 PDF（有原 PDF + OCR 框自动逐框覆盖，无则流式兜底）
        let out_pdf = st.cfg.library_dir().join(format!("{doc_key}-translated.pdf"));
        let src_pdf = st.find_pdf_file(&doc_key);
        let overlay_pages = build_overlay_pages_from_layout(&st, &doc_key);
        let rpr_engine = RprEngine::probe(&st.cfg.data_root).engine;
        let pdf_res = tokio::task::spawn_blocking({
            let t = title.clone();
            let p = out_pdf.clone();
            move || {
                render_document_pdf_sync(
                    src_pdf,
                    overlay_pages,
                    t,
                    translated_inputs,
                    p,
                    rpr_engine,
                )
            }
        })
        .await;

        let (pdf_status, pdf_msg) = match pdf_res {
            Ok(Ok(rep)) => (
                "done",
                format!(
                    "已生成 {} 页 / {} 块（{}，{} KB）",
                    rep.pages,
                    rep.blocks,
                    rep.mode,
                    rep.bytes / 1024
                ),
            ),
            Ok(Err(e)) => ("failed", format!("PDF 生成失败: {e}")),
            Err(e) => ("failed", format!("任务异常: {e}")),
        };
        let final_status = if pdf_status == "done" && failed_cnt == 0 {
            "done"
        } else if done_cnt > failed_cnt {
            "done"
        } else {
            "failed"
        };
        let done_ts = now_iso();
        let err_opt = if final_status == "failed" {
            Some(format!("翻译失败 {failed_cnt}/{total_pages} 页 · {pdf_msg}"))
        } else {
            None
        };
        let done_job = build_translation_job(
            &doc_key,
            &title,
            final_status,
            &started_bg,
            &done_ts,
            total_pages,
            done_cnt,
            if failed_cnt >= total_pages { "failed" } else { "done" },
            format!("完成 {}/{} 页（失败 {}）", done_cnt.saturating_sub(failed_cnt), total_pages, failed_cnt),
            pdf_status,
            if pdf_status == "done" { total_pages } else { 0 },
            pdf_msg,
            &prev_runs_bg,
            &run_id_bg,
            Some(&done_ts),
            err_opt.as_deref(),
        );
        let _ = st.save_app_state_value(&format!("import-job:{doc_key}"), &done_job);
        if let Ok(mut map) = st.job_cancels.lock() {
            map.remove(&doc_key);
        }
    });

    (StatusCode::ACCEPTED, Json(init_job)).into_response()
}

/// POST /v1/documents/{key}/retranslate — 与原版 Go `handleRetranslate` 完全一致：
/// - `{"mode":"resume"}` 转交给 `resume_translation` 原地断点续译；
/// - 有可复用 `ocr-layout` + `document.v1.json` 时复用 OCR，新建 `retranslate-readx-*` 任务，
///   备份并清空旧译文缓存/旧译文 PDF，调用 Python `translate-only` + 并发逐页 `RprEngine` 排版
///   + `AssemblePages`（缺页降级 `render-only`）；
/// - 无可复用 OCR 时先跑 `provider-case` 重新识别再翻译（失败自动回滚备份）。
pub async fn retranslate_document(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    body: Option<Json<Value>>,
) -> Response {
    if let Some(Json(ref v)) = body {
        if v.get("mode")
            .and_then(|m| m.as_str())
            .map(|s| s.trim().eq_ignore_ascii_case("resume"))
            .unwrap_or(false)
        {
            return resume_translation(State(state), Path(key)).await;
        }
    }

    let (title, format): (String, String) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let found: Option<(String, String)> = conn
            .query_row(
                "SELECT title, COALESCE(format, 'pdf') FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .ok()
            .flatten();
        match found {
            Some(v) => v,
            None => return api_err(StatusCode::NOT_FOUND, "书库中没有这篇论文").into_response(),
        }
    };
    if !format.eq_ignore_ascii_case("pdf") {
        return api_err(StatusCode::CONFLICT, "只有已入库的 PDF 可以重新翻译").into_response();
    }
    let Some(pdf_path) = state.find_pdf_file(&key) else {
        return api_err(StatusCode::CONFLICT, "书库里找不到这篇论文的 PDF 文件，无法重新翻译").into_response();
    };
    let linked_job_key = crate::lee_pipeline::resolve_job_key_for_document(&state, &key);
    if let Some(prior) = crate::lee_pipeline::load_job_for_api(&state, &linked_job_key) {
        if prior.status == "running" {
            return api_err(StatusCode::CONFLICT, "这篇论文已有处理任务正在运行").into_response();
        }
    }

    // 检查原版 LeePDF 管线是否就绪；就绪时严格走 Go 一模一样的流程
    let lee_rt = crate::lee_pipeline::probe_lee_runtime(&state.cfg.data_root);
    if !lee_rt.python_ready || lee_rt.backend_root.is_empty() {
        return spawn_translation_pipeline(state, key, false).await;
    }

    let ai_cfg = crate::lee_pipeline::load_translation_ai_cfg(&state);
    if !readx_ai::is_config_ready(&ai_cfg) {
        return api_err(
            StatusCode::CONFLICT,
            "需要先配置 AI 助手的 API Key 或登录 WorkBuddy",
        )
        .into_response();
    }

    let layout_doc = crate::lee_pipeline::load_layout_doc(&state, &key);
    let reusable_doc_v1 = crate::lee_pipeline::resumable_job_key(&state, &key);
    let reuse_ocr = layout_doc.is_some() && reusable_doc_v1.is_some();
    if !reuse_ocr {
        let ocr = crate::routes::meta::active_ocr_profile(&state);
        if ocr.token.trim().is_empty() {
            let label = if ocr.provider == "mineru" { "MinerU" } else { "PaddleOCR" };
            return api_err(
                StatusCode::CONFLICT,
                format!("这篇论文没有可复用的 OCR 结果，需要重新识别：请先配置 {label} 令牌"),
            )
            .into_response();
        }
    }

    let pdf_bytes = match std::fs::read(&pdf_path) {
        Ok(b) if !b.is_empty() => b,
        Ok(_) => return api_err(StatusCode::CONFLICT, "书库 PDF 文件为空").into_response(),
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("读取书库 PDF 失败: {e}")).into_response(),
    };

    let job_key = format!("retranslate-readx-{}", &Uuid::new_v4().simple().to_string()[..24]);
    let job_root = crate::lee_pipeline::lee_job_root(&state.cfg.data_root, &job_key);
    for sub in [
        "source",
        "ocr/normalized",
        "translated",
        "rendered/typst",
        "artifacts",
        "logs",
    ] {
        if let Err(e) = std::fs::create_dir_all(job_root.join(sub)) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("创建重新翻译任务目录失败: {e}")).into_response();
        }
    }
    let safe_title: String = title
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
        .take(80)
        .collect();
    let source_name = if safe_title.trim().is_empty() {
        "source.pdf".to_string()
    } else {
        format!("{}.pdf", safe_title.trim())
    };
    if let Err(e) = std::fs::write(job_root.join("source").join(&source_name), &pdf_bytes) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("复制重新翻译输入 PDF 失败: {e}")).into_response();
    }
    if let Some((_, ref doc_v1_bytes)) = reusable_doc_v1 {
        if reuse_ocr {
            if let Err(e) = std::fs::write(
                job_root.join("ocr").join("normalized").join("document.v1.json"),
                doc_v1_bytes,
            ) {
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("复制 Lee OCR 结果失败: {e}")).into_response();
            }
        }
    }

    let backup_path = job_root.join("retranslate-backup.json");
    if let Err(e) = crate::lee_pipeline::backup_and_clear_translations(&state, &key, &backup_path) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("准备全新翻译缓存失败: {e}")).into_response();
    }
    let current_pdf = state.cfg.library_dir().join(format!("{key}-translated.pdf"));
    let previous_pdf = job_root.join("previous-translated.pdf");
    if current_pdf.is_file() {
        if std::fs::rename(&current_pdf, &previous_pdf).is_err() {
            if let Err(e) = std::fs::copy(&current_pdf, &previous_pdf) {
                crate::lee_pipeline::restore_retranslate_backup(&state, &key, &backup_path);
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("暂存旧译文 PDF 失败: {e}")).into_response();
            }
            let _ = std::fs::remove_file(&current_pdf);
        }
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.job_cancels.lock() {
        map.insert(job_key.clone(), cancel_flag.clone());
    }
    let job_title = if reuse_ocr {
        format!("{title}（重新翻译）")
    } else {
        format!("{title}（重新识别并翻译）")
    };
    let page_count = layout_doc.as_ref().map(|d| d.pages.len() as i64).unwrap_or(0);
    crate::lee_pipeline::begin_import_job(&state, &job_key, &job_title, page_count);
    crate::lee_pipeline::job_stage(&state, &job_key, "memory", "skipped", "复用书库中已有论文记忆", -1, -1);
    crate::lee_pipeline::link_import_job_document(&state, &job_key, &key);

    if reuse_ocr {
        let pages = layout_doc.unwrap().pages;
        let n_pages = pages.len() as i64;
        let units = crate::lee_pipeline::count_lee_translation_units(&pages) as i64;
        crate::lee_pipeline::job_stage(&state, &job_key, "ocr", "done", "复用已有 Lee OCR 与段落结构", n_pages, n_pages);
        crate::lee_pipeline::job_stage(&state, &job_key, "translate", "running", "正在重新翻译全文（忽略旧译文缓存）", 0, units);
        let st = state.clone();
        let jk = job_key.clone();
        let dk = key.clone();
        let sn = source_name.clone();
        tokio::spawn(async move {
            crate::lee_pipeline::run_lee_translation_with_policy(
                st, jk, dk, sn, pages, true, "strict", cancel_flag,
            )
            .await;
        });
        return (
            StatusCode::ACCEPTED,
            Json(json!({ "jobKey": job_key, "status": "running", "ocr": "reused" })),
        )
            .into_response();
    }

    crate::lee_pipeline::job_stage(&state, &job_key, "ocr", "running", "没有可复用的 OCR 结果，正在重新识别", 0, -1);
    crate::lee_pipeline::job_stage(&state, &job_key, "translate", "pending", "等待重新识别完成", 0, -1);
    let st = state.clone();
    let jk = job_key.clone();
    let dk = key.clone();
    let sn = source_name.clone();
    let jr = job_root.clone();
    tokio::spawn(async move {
        let abort_reidentify = |st: &AppState, err_msg: String, cancelled: bool| {
            let (status, msg) = if cancelled {
                ("cancelled", "已取消".to_string())
            } else {
                ("failed", err_msg)
            };
            let stage_key = if crate::lee_pipeline::load_document_job_raw(st, &jk)
                .and_then(|j| j.stage("ocr").map(|s| s.status == "done" || s.status == "skipped"))
                .unwrap_or(false)
            {
                "translate"
            } else {
                "ocr"
            };
            crate::lee_pipeline::job_stage(st, &jk, stage_key, status, &msg, -1, -1);
            crate::lee_pipeline::restore_retranslate_backup(st, &dk, &jr.join("retranslate-backup.json"));
            crate::lee_pipeline::restore_retranslate_pdf(st, &dk, &jr.join("previous-translated.pdf"));
            crate::lee_pipeline::finish_import_job(st, &jk, status, &msg);
            if let Ok(mut map) = st.job_cancels.lock() {
                map.remove(&jk);
            }
        };
        let layout = match crate::lee_pipeline::run_lee_pdf_import(
            &st, &jk, &sn, &pdf_bytes, &cancel_flag, true,
        )
        .await
        {
            Ok(l) => l,
            Err(e) => {
                abort_reidentify(&st, e.to_string(), cancel_flag.load(Ordering::Relaxed));
                return;
            }
        };
        if let Err(e) = crate::lee_pipeline::persist_layout_and_pages(&st, &dk, &layout) {
            abort_reidentify(&st, format!("保存重新识别结果失败: {e}"), false);
            return;
        }
        crate::lee_pipeline::run_lee_translation_with_policy(
            st, jk, dk, sn, layout.pages, true, "strict", cancel_flag,
        )
        .await;
    });
    (
        StatusCode::ACCEPTED,
        Json(json!({ "jobKey": job_key, "status": "running", "ocr": "rerun" })),
    )
        .into_response()
}

/// POST /v1/documents/{key}/translation/resume — 与原版 Go `handleResumeTranslation` 一致：
/// 原地复用原 jobKey 目录里的 OCR、已译页面 JSON、checkpoint、已排版单页 PDF 与 SQLite 缓存。
pub async fn resume_translation(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Response {
    let (title, format): (String, String) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let found: Option<(String, String)> = conn
            .query_row(
                "SELECT title, COALESCE(format, 'pdf') FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .ok()
            .flatten();
        match found {
            Some(v) => v,
            None => return api_err(StatusCode::NOT_FOUND, "书库中没有这篇论文").into_response(),
        }
    };
    if !format.eq_ignore_ascii_case("pdf") {
        return api_err(StatusCode::CONFLICT, "只有已入库的 PDF 可以继续翻译").into_response();
    }
    let linked = crate::lee_pipeline::resolve_job_key_for_document(&state, &key);
    if let Some(prior) = crate::lee_pipeline::load_job_for_api(&state, &linked) {
        if prior.status == "running" {
            return api_err(StatusCode::CONFLICT, "这篇论文已有处理任务正在运行").into_response();
        }
    }

    let lee_rt = crate::lee_pipeline::probe_lee_runtime(&state.cfg.data_root);
    let Some((prior_job_key, normalized)) = crate::lee_pipeline::resumable_job_key(&state, &key)
    else {
        if !lee_rt.python_ready || lee_rt.backend_root.is_empty() {
            return spawn_translation_pipeline(state, key, true).await;
        }
        return api_err(
            StatusCode::CONFLICT,
            "没有找到可继续的翻译断点或 OCR 产物，请点击重新处理",
        )
        .into_response();
    };
    if !lee_rt.python_ready || lee_rt.backend_root.is_empty() {
        return spawn_translation_pipeline(state, key, true).await;
    }

    let job_root = crate::lee_pipeline::lee_job_root(&state.cfg.data_root, &prior_job_key);
    for sub in [
        "source",
        "translated",
        "rendered/pages",
        "rendered/typst",
        "artifacts",
        "logs",
    ] {
        if let Err(e) = std::fs::create_dir_all(job_root.join(sub)) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("准备续译任务目录失败: {e}")).into_response();
        }
    }
    let _ = std::fs::remove_file(job_root.join(".cancel-requested"));

    let safe_title: String = title
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
        .take(80)
        .collect();
    let source_name = if safe_title.trim().is_empty() {
        "source.pdf".to_string()
    } else {
        format!("{}.pdf", safe_title.trim())
    };
    let source_path = job_root.join("source").join(&source_name);
    if !source_path.is_file() && !job_root.join("source").join("source.pdf").is_file() {
        let Some(lib_pdf) = state.find_pdf_file(&key) else {
            return api_err(StatusCode::CONFLICT, "书库里找不到这篇论文的 PDF 文件，无法继续翻译").into_response();
        };
        if let Err(e) = std::fs::copy(&lib_pdf, &source_path) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("恢复续译输入 PDF 失败: {e}")).into_response();
        }
    }

    let pages = if let Some(layout) = crate::lee_pipeline::load_layout_doc(&state, &key) {
        layout.pages
    } else {
        match crate::lee_pipeline::project_normalized_document(&normalized) {
            Ok(doc) if !doc.pages.is_empty() => doc.pages,
            _ => return api_err(StatusCode::INTERNAL_SERVER_ERROR, "读取已有 OCR 段落结构失败").into_response(),
        }
    };

    let cancel_flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.job_cancels.lock() {
        map.insert(prior_job_key.clone(), cancel_flag.clone());
    }
    let n_pages = pages.len() as i64;
    let units = crate::lee_pipeline::count_lee_translation_units(&pages) as i64;
    crate::lee_pipeline::begin_import_job(
        &state,
        &prior_job_key,
        &format!("{title}（断点续译）"),
        n_pages,
    );
    crate::lee_pipeline::job_stage(&state, &prior_job_key, "memory", "skipped", "复用书库中已有论文记忆", -1, -1);
    crate::lee_pipeline::job_stage(&state, &prior_job_key, "ocr", "done", "复用已有 Lee OCR 与断点进度", n_pages, n_pages);
    crate::lee_pipeline::job_stage(&state, &prior_job_key, "translate", "running", "正在从上次断点继续翻译剩余段落", 0, units);
    crate::lee_pipeline::link_import_job_document(&state, &prior_job_key, &key);

    let st = state.clone();
    let jk = prior_job_key.clone();
    let dk = key.clone();
    tokio::spawn(async move {
        crate::lee_pipeline::run_lee_translation_with_policy(
            st,
            jk,
            dk,
            source_name,
            pages,
            false,
            "reuse_completed",
            cancel_flag,
        )
        .await;
    });
    (
        StatusCode::ACCEPTED,
        Json(json!({
            "jobKey": prior_job_key,
            "status": "running",
            "ocr": "reused",
            "resumed": true,
        })),
    )
        .into_response()
}

pub async fn cancel_document_job(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let cancelled = crate::lee_pipeline::cancel_lee_job(&state, &key);
    Json(json!({ "ok": true, "cancelled": cancelled, "key": key }))
}

/// GET /v1/documents/{key}/translation-qa — 纯 Rust 翻译质量检查（缺页/漏译/公式配对/术语一致性）
pub async fn translation_qa(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let glossary = load_glossary_rules(&state);
    let mut pages_report = Vec::new();
    let mut issues = Vec::new();
    let mut total_pages = 0usize;
    let mut translated_pages = 0usize;

    if let Ok(conn) = state.db_lock() {
        let lookup = DocTranslationLookup::load(&conn, &key);
        if let Ok(mut stmt) = conn.prepare("SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page ASC") {
            let rows: Vec<(i64, String)> = stmt
                .query_map(params![key], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
                .ok()
                .map(|it| it.flatten().collect())
                .unwrap_or_default();
            total_pages = rows.len();
            for (pnum, src) in rows {
                let tr = lookup.resolve_page(pnum, &src);
                let has_tr = !tr.trim().is_empty();
                if has_tr {
                    translated_pages += 1;
                } else if src.trim().len() > 40 {
                    issues.push(json!({
                        "page": pnum,
                        "severity": "warning",
                        "kind": "missing_translation",
                        "message": format!("第 {pnum} 页尚未翻译"),
                    }));
                }

                // 检查行内公式 $ 配对
                let src_dollars = src.matches('$').count();
                let tr_dollars = tr.matches('$').count();
                if has_tr && src_dollars > 0 && tr_dollars % 2 != 0 {
                    issues.push(json!({
                        "page": pnum,
                        "severity": "error",
                        "kind": "unbalanced_math",
                        "message": format!("第 {pnum} 页译文数学公式 $ 符号不成对（{tr_dollars} 个）"),
                    }));
                }

                // 术语一致性抽查
                if has_tr {
                    let src_low = src.to_lowercase();
                    for (term_src, term_tgt, _) in &glossary {
                        if src_low.contains(&term_src.to_lowercase()) && !tr.contains(term_tgt) && !tr.contains(term_src) {
                            issues.push(json!({
                                "page": pnum,
                                "severity": "info",
                                "kind": "glossary_mismatch",
                                "message": format!("第 {pnum} 页含术语「{term_src}」，建议译作「{term_tgt}」"),
                            }));
                        }
                    }
                }

                let cjk_chars = tr.chars().filter(|c| ('\u{4E00}'..='\u{9FFF}').contains(c)).count();
                pages_report.push(json!({
                    "page": pnum,
                    "sourceChars": src.chars().count(),
                    "translatedChars": tr.chars().count(),
                    "cjkChars": cjk_chars,
                    "translated": has_tr,
                }));
            }
        }
    }

    let score = if total_pages == 0 {
        100
    } else {
        let base = (translated_pages * 100) / total_pages;
        let penalty = issues.iter().filter(|i| i["severity"] == "error").count() * 8;
        base.saturating_sub(penalty)
    };

    Json(json!({
        "key": key,
        "score": score,
        "issues": issues,
        "pages": pages_report,
        "summary": {
            "total": total_pages,
            "translated": translated_pages,
            "missing": total_pages.saturating_sub(translated_pages),
            "issueCount": issues.len(),
        }
    }))
}

/// GET / POST /v1/documents/{key}/translated-pdf — 优先提供已有译文 PDF，POST 时按需纯 Rust 现场生成
pub async fn translated_pdf_post(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    body: Option<Json<Value>>,
) -> Response {
    let force = body
        .as_ref()
        .and_then(|Json(v)| v.get("force").and_then(|x| x.as_bool()))
        .unwrap_or(false);
    let output_path = state.cfg.library_dir().join(format!("{key}-translated.pdf"));

    let fallback_upgradeable = output_path.is_file()
        && is_rust_fallback_pdf(&output_path)
        && (!crate::lee_pipeline::probe_lee_runtime(&state.cfg.data_root)
            .typst
            .is_empty()
            || RprEngine::probe(&state.cfg.data_root).ready());

    // 若后台 LeePDF 已生成整本译文 PDF 且非强制重排（且非待升级的纯 Rust 兜底文件），直接交付
    if !force && !fallback_upgradeable && output_path.is_file() {
        if let Some(layout_doc) = crate::lee_pipeline::load_layout_doc(&state, &key) {
            let bytes = std::fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);
            if bytes > 0 {
                let block_count: usize = layout_doc
                    .pages
                    .iter()
                    .map(|p| p.blocks.iter().filter(|b| !b.not_translatable).count())
                    .sum();
                return Json(json!({
                    "key": key,
                    "pages": layout_doc.pages.len(),
                    "blocks": block_count,
                    "skipped": 0,
                    "overflow": 0,
                    "collisions": 0,
                    "failedMath": 0,
                    "bytes": bytes,
                    "download": format!("/v1/documents/{key}/translated-pdf"),
                    "engine": ENGINE_NAME,
                    "mode": "rpr-pdf",
                    "cached": true,
                }))
                .into_response();
            }
        }
    }

    // 若存在已落盘的 Lee OCR + 译文清单且需要重新排版/尚未产出成品，优先本地跑 Python `render-only`
    // （rpr_fit + role_min + pikepdf_text_strip + Typst，与 Go 终排 100% 一致，且不消耗 AI Token）
    if force || fallback_upgradeable || !output_path.is_file() {
        match crate::lee_pipeline::rerender_lee_document(&state, &key).await {
            Ok(Some((target_path, page_count))) => {
                let bytes = std::fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
                let block_count: usize = crate::lee_pipeline::load_layout_doc(&state, &key)
                    .map(|l| {
                        l.pages
                            .iter()
                            .map(|p| p.blocks.iter().filter(|b| !b.not_translatable).count())
                            .sum()
                    })
                    .unwrap_or(0);
                return Json(json!({
                    "key": key,
                    "pages": page_count,
                    "blocks": block_count,
                    "skipped": 0,
                    "overflow": 0,
                    "collisions": 0,
                    "failedMath": 0,
                    "bytes": bytes,
                    "download": format!("/v1/documents/{key}/translated-pdf"),
                    "engine": "typst",
                    "mode": "lee-render-only",
                    "cached": false,
                }))
                .into_response();
            }
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(target: "readx::lee", "POST /translated-pdf 尝试 Lee render-only 失败，回退常规渲染: {e}");
            }
        }
    }

    // 收集全部已翻译页（缺翻译的页回退原文段落）
    let (title, inputs): (String, Vec<TranslatedPageInput>) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let title: String = match conn
            .query_row("SELECT title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1", params![key], |r| r.get(0))
            .optional()
        {
            Ok(Some(t)) => t,
            _ => return api_err(StatusCode::NOT_FOUND, "文档不存在").into_response(),
        };
        let lookup = DocTranslationLookup::load(&conn, &key);
        let mut inputs = Vec::new();
        if let Ok(mut stmt) = conn.prepare("SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page ASC") {
            let rows: Vec<(i64, String)> = stmt
                .query_map(params![key], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
                .ok()
                .map(|it| it.flatten().collect())
                .unwrap_or_default();
            for (pnum, src) in rows {
                let tr = lookup.resolve_page(pnum, &src);
                let content = if tr.trim().is_empty() { src } else { tr };
                inputs.push(TranslatedPageInput {
                    page_num: pnum,
                    heading: format!("原文第 {pnum} 页"),
                    paragraphs: split_paragraphs(&content),
                });
            }
        }
        (title, inputs)
    };

    if inputs.is_empty() {
        return api_err(StatusCode::CONFLICT, "文档没有可用于生成译文 PDF 的页面内容").into_response();
    }

    let src_pdf = state.find_pdf_file(&key);
    let overlay_pages = build_overlay_pages_from_layout(&state, &key);
    let rpr_probe = RprEngine::probe(&state.cfg.data_root);
    let backend_tag = match rpr_probe.engine.as_ref() {
        Some(engine) => format!("rpr:{}", engine.id()),
        None => "rust-box-overlay".to_string(),
    };
    let rpr_engine = rpr_probe.engine;
    let sig = document_render_signature(
        &key,
        &title,
        &inputs,
        src_pdf.as_ref(),
        &overlay_pages,
        &backend_tag,
    );
    let meta_key = format!("translated-pdf-meta:{key}");

    // 命中缓存：输出文件存在且输入签名（源 PDF + 全部页面译文 + OCR 布局）未变化
    if !force && !fallback_upgradeable && output_path.is_file() {
        if let Ok(Some(meta)) = state.load_app_state_value(&meta_key) {
            if meta.get("signature").and_then(|v| v.as_str()) == Some(sig.as_str()) {
                let bytes = std::fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);
                return Json(json!({
                    "key": key,
                    "pages": meta.get("pages").cloned().unwrap_or(json!(0)),
                    "blocks": meta.get("blocks").cloned().unwrap_or(json!(0)),
                    "skipped": meta.get("skipped").cloned().unwrap_or(json!(0)),
                    "overflow": meta.get("overflow").cloned().unwrap_or(json!(0)),
                    "collisions": meta.get("collisions").cloned().unwrap_or(json!(0)),
                    "failedMath": meta.get("failedMath").cloned().unwrap_or(json!(0)),
                    "bytes": bytes,
                    "download": format!("/v1/documents/{key}/translated-pdf"),
                    "engine": meta.get("engine").cloned().unwrap_or(json!("readx-rust-box-overlay")),
                    "mode": meta.get("mode").cloned().unwrap_or(json!("box-overlay")),
                    "cached": true,
                }))
                .into_response();
            }
        }
    }

    let out_clone = output_path.clone();
    let title_for_render = title.clone();
    let res = tokio::task::spawn_blocking(move || {
        render_document_pdf_sync(
            src_pdf,
            overlay_pages,
            title_for_render,
            inputs,
            out_clone,
            rpr_engine,
        )
    })
    .await;
    match res {
        Ok(Ok(rep)) => {
            let engine_name = if rep.mode == "rpr-pdf" {
                ENGINE_NAME
            } else {
                "readx-rust-box-overlay"
            };
            let meta = json!({
                "signature": sig,
                "pages": rep.pages,
                "blocks": rep.blocks,
                "skipped": rep.skipped,
                "overflow": rep.overflow,
                "collisions": rep.collisions,
                "failedMath": rep.failed_math,
                "bytes": rep.bytes,
                "mode": rep.mode.clone(),
                "engine": engine_name,
            });
            let _ = state.save_app_state_value(&meta_key, &meta);
            Json(json!({
                "key": key,
                "pages": rep.pages,
                "blocks": rep.blocks,
                "skipped": rep.skipped,
                "overflow": rep.overflow,
                "collisions": rep.collisions,
                "failedMath": rep.failed_math,
                "bytes": rep.bytes,
                "download": format!("/v1/documents/{key}/translated-pdf"),
                "engine": engine_name,
                "mode": rep.mode.clone(),
                "cached": false,
                "report": rep,
            }))
            .into_response()
        }
        Ok(Err(e)) => api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("纯 Rust 逐框覆盖译文 PDF 生成失败: {e}")).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn translated_pdf_get(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let primary = state.cfg.library_dir().join(format!("{key}-translated.pdf"));
    if primary.is_file() {
        if is_rust_fallback_pdf(&primary) {
            let _ = upgrade_fallback_translated_pdf_if_ready(&state, &key, &primary).await;
        }
        return serve_file_with_range_async(&primary, "application/pdf", &headers).await;
    }
    let legacy = state
        .cfg
        .data_root
        .join("app")
        .join("data")
        .join("v2")
        .join("translated-pdfs")
        .join(format!("{key}.pdf"));
    if legacy.is_file() {
        return serve_file_with_range_async(&legacy, "application/pdf", &headers).await;
    }
    for legacy_lib in state.cfg.legacy_library_dirs() {
        let candidate = legacy_lib.join(format!("{key}-translated.pdf"));
        if candidate.is_file() {
            return serve_file_with_range_async(&candidate, "application/pdf", &headers).await;
        }
    }
    api_err(StatusCode::NOT_FOUND, "尚未导出整本译文 PDF").into_response()
}

/// GET /v1/lee/runtime — 与原版 Go `handleLeeRuntime` 字段完全一致，
/// 如实报告 Python LeePDF pipeline、Typst、LeePDF 渲染引擎、字体与脚本的就绪情况。
pub async fn lee_runtime_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let rt = crate::lee_pipeline::probe_lee_runtime(&state.cfg.data_root);
    let (ocr_configured, ocr_error) = crate::routes::meta::ocr_configured_status(&state);
    Json(json!({
        "ready": rt.ready,
        "available": rt.ready || rt.render_ready,
        "resourcesRoot": rt.resources_root,
        "python": rt.python,
        "pythonError": rt.python_error,
        "pythonReady": rt.python_ready,
        "pythonProbe": rt.python_probe,
        "sitePackages": rt.site_packages,
        "backendRoot": rt.backend_root,
        "typst": rt.typst,
        "typstError": rt.typst_error,
        "renderingEngine": rt.rendering_engine,
        "fonts": rt.fonts,
        "renderScript": rt.render_script,
        "ocrConfigured": ocr_configured,
        "ocrError": ocr_error,
        "render": {
            "ready": rt.render_ready,
            "engineDir": rt.rendering_engine,
            "fontDir": rt.fonts,
            "script": rt.render_script,
            "node": rt.node_bin,
            "error": rt.render_error,
        }
    }))
}

/// GET /v1/render/status — 报告排版后端就绪情况（与 Go `handleRenderStatus` 一致）。
pub async fn render_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let font = find_system_cjk_ttf();
    let rust_ready = font.is_some();
    let probe = RprEngine::probe(&state.cfg.data_root);
    let rpr_ready = probe.ready();
    let lee_rt = crate::lee_pipeline::probe_lee_runtime(&state.cfg.data_root);
    let typst_ready = !lee_rt.typst.is_empty();
    let any_ready = typst_ready || rpr_ready || rust_ready;
    let (ocr_configured, ocr_error) = crate::routes::meta::ocr_configured_status(&state);
    let rendering_engine = if typst_ready {
        "Typst（Source Han Serif SC + 原文清理）".to_string()
    } else if rpr_ready {
        match probe.engine.as_ref() {
            Some(engine) => format!("{}（Node.js + fontkit）", engine.id()),
            None => ENGINE_NAME.to_string(),
        }
    } else {
        "lopdf + TrueType Identity-H Box-Overlay".to_string()
    };
    let font_display = if !lee_rt.fonts.is_empty() {
        lee_rt.fonts.clone()
    } else if rpr_ready {
        probe.font_dir.clone()
    } else {
        font.as_ref().map(|p| p.display().to_string()).unwrap_or_default()
    };
    let message = if any_ready {
        String::new()
    } else {
        format!(
            "未找到可用的排版引擎；Typst: {}；纯 Rust 兜底: 未找到系统中文 TrueType 字体",
            lee_rt.typst_error
        )
    };
    Json(json!({
        "available": any_ready,
        "ready": lee_rt.ready || any_ready,
        "engine": if typst_ready { "typst" } else if rpr_ready { ENGINE_NAME } else { "readx-rust-box-overlay" },
        "mode": if typst_ready { "typst" } else if rpr_ready { "rpr-pdf" } else if rust_ready { "box-overlay" } else { "font-missing" },
        "backend": if typst_ready { "typst" } else if rpr_ready { "rpr" } else { "rust" },
        "ocrConfigured": ocr_configured,
        "ocrError": ocr_error,
        "python": lee_rt.python,
        "pythonReady": lee_rt.python_ready,
        "pythonError": lee_rt.python_error,
        "typst": lee_rt.typst,
        "fonts": font_display,
        "message": message,
        "renderingEngine": rendering_engine,
        "render": {
            "ready": typst_ready || rpr_ready,
            "engineDir": probe.engine_dir,
            "fontDir": probe.font_dir,
            "script": probe.script,
            "node": probe.node_bin,
            "error": probe.error,
            "fallbackReady": rust_ready,
            "fallbackEngine": "readx-rust-box-overlay"
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{params, Connection};

    fn setup_translations() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE translations (
                document_id TEXT NOT NULL,
                para_hash TEXT NOT NULL,
                source TEXT NOT NULL,
                target TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (document_id, para_hash)
            );",
        )
        .unwrap();
        conn
    }

    #[test]
    fn legacy_para_hash_matches_original_32_hex_trimmed_sha256() {
        let h = legacy_para_hash("  hello world \n");
        assert_eq!(h, "b94d27b9934d3e08a52e52d7da7dabfa");
    }

    #[test]
    fn resolve_page_translation_matches_exact_paragraphs_only() {
        let conn = setup_translations();
        let page = "Alpha paragraph one.\n\nBeta paragraph two.";
        conn.execute(
            "INSERT INTO translations(document_id, para_hash, source, target, updated_at) VALUES(?1,?2,?3,?4,?5)",
            params![
                "doc1",
                legacy_para_hash("Alpha paragraph one."),
                "Alpha paragraph one.",
                "第一段译文。",
                "2026-01-01"
            ],
        )
        .unwrap();
        // 仅前缀重合的短段落：旧的 48 字符前缀探测会错误把它拼进本页
        conn.execute(
            "INSERT INTO translations(document_id, para_hash, source, target, updated_at) VALUES(?1,?2,?3,?4,?5)",
            params!["doc1", "deadbeefdeadbeefdeadbeefdeadbeef", "Alpha paragraph", "不应混入。", "2026-01-02"],
        )
        .unwrap();
        assert_eq!(resolve_page_translation(&conn, "doc1", 1, page), "第一段译文。");
    }

    #[test]
    fn load_glossary_reads_glossary_terms_table_and_sorts_longest_first() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE glossary_terms (
                source TEXT PRIMARY KEY, target TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'preferred',
                note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
                match_mode TEXT NOT NULL DEFAULT 'exact', context TEXT NOT NULL DEFAULT ''
            );
            INSERT INTO glossary_terms(source, target, level) VALUES ('CBCT', '锥束 CT', 'canonical');
            INSERT INTO glossary_terms(source, target, level) VALUES ('cone-beam CT', '锥束 CT', 'preferred');
            INSERT INTO glossary_terms(source, target, level) VALUES ('  ', '空', 'preferred');",
        )
        .unwrap();
        let rules = load_glossary_rules_from_conn(&conn);
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].0, "cone-beam CT");
        assert_eq!(rules[1], ("CBCT".into(), "锥束 CT".into(), "canonical".into()));
    }

    #[test]
    fn resolve_page_translation_prefers_page_key_and_preserves_paragraph_order() {
        let conn = setup_translations();
        conn.execute(
            "INSERT INTO translations(document_id, para_hash, source, target, updated_at) VALUES(?1,?2,?3,?4,?5)",
            params!["doc1", "page:2", "whole page", "整页译文。", "2026-01-03"],
        )
        .unwrap();
        assert_eq!(resolve_page_translation(&conn, "doc1", 2, "Whole page."), "整页译文。");

        let page = "Second paragraph.\n\nFirst paragraph.";
        for (src, tgt) in [("First paragraph.", "甲。"), ("Second paragraph.", "乙。")] {
            conn.execute(
                "INSERT INTO translations(document_id, para_hash, source, target, updated_at) VALUES(?1,?2,?3,?4,?5)",
                params!["doc1", legacy_para_hash(src), src, tgt, "2026-01-04"],
            )
            .unwrap();
        }
        assert_eq!(resolve_page_translation(&conn, "doc1", 3, page), "乙。\n\n甲。");
    }

    #[test]
    fn rust_fallback_pdf_detection_identifies_readxcjk_only() {
        let dir = std::env::temp_dir().join(format!("readx-fallback-test-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let fallback = dir.join("fallback.pdf");
        let rpr = dir.join("rpr.pdf");
        std::fs::write(&fallback, b"%PDF-1.7\n<< /Type /Font /BaseFont/ReadXCJK >>\n%%EOF").unwrap();
        std::fs::write(
            &rpr,
            b"%PDF-1.7\n<< /Type /Font /BaseFont/HOUQHK+SourceHanSerifSC-Regular >>\n%%EOF",
        )
        .unwrap();
        assert!(is_rust_fallback_pdf(&fallback));
        assert!(!is_rust_fallback_pdf(&rpr));
        assert!(!is_rust_fallback_pdf(&dir.join("missing.pdf")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
