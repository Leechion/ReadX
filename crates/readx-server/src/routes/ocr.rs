//! 文档级 OCR 路由：调用 Rust PaddleOCR 客户端识别整份 PDF，
//! 写入 `ocr-layout:{doc}`，并把可翻译文本回填到 `document_pages`。

use crate::ocr::{extract_pdf_with_paddle, layout_pages_json, PADDLE_MAX_PDF_BYTES};
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use readx_core::models::sha256_hex;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;

/// POST /v1/documents/{key}/ocr
/// 用 PaddleOCR 识别该文档的原始 PDF；成功返回页数、块数与可翻译块数。
pub async fn document_ocr(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Response {
    let (doc_id, title): (String, String) = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "DB 锁失败").into_response();
        };
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT id, title FROM documents WHERE id = ?1 OR key = ?1 LIMIT 1",
                params![key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .ok()
            .flatten();
        match row {
            Some(v) => v,
            None => return api_err(StatusCode::NOT_FOUND, "没有这篇文档").into_response(),
        }
    };

    let Some(pdf_path) = state.find_pdf_file(&key).or_else(|| state.find_pdf_file(&doc_id)) else {
        return api_err(StatusCode::NOT_FOUND, "没有原 PDF 文件").into_response();
    };
    let pdf_bytes = match std::fs::read(&pdf_path) {
        Ok(b) => b,
        Err(e) => {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("读取原 PDF 失败: {e}")).into_response();
        }
    };
    if pdf_bytes.len() > PADDLE_MAX_PDF_BYTES {
        return api_err(StatusCode::BAD_REQUEST, "PDF 超过 PaddleOCR 本地上传上限 50 MB").into_response();
    }
    let filename = pdf_path
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{title}.pdf"));

    let pages = match extract_pdf_with_paddle(&state, &pdf_bytes, &filename).await {
        Ok(pages) if !pages.is_empty() => pages,
        Ok(_) => return api_err(StatusCode::BAD_GATEWAY, "PaddleOCR 没有返回任何页面").into_response(),
        Err(e) => {
            let msg = e.to_string();
            let status = if msg.contains("令牌") || msg.contains("仅支持 PaddleOCR") {
                StatusCode::SERVICE_UNAVAILABLE
            } else if msg.contains("50 MB") || msg.contains("PDF 为空") {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::BAD_GATEWAY
            };
            return api_err(status, format!("PaddleOCR 识别失败: {msg}")).into_response();
        }
    };

    let total_blocks: usize = pages.iter().map(|p| p.blocks.len()).sum();
    let translatable_blocks: usize = pages
        .iter()
        .map(|p| p.blocks.iter().filter(|b| b.translatable).count())
        .sum();
    let layout: Value = json!({
        "engine": "paddleocr",
        "updatedAt": now_iso(),
        "pages": layout_pages_json(&pages),
    });
    let _ = state.save_app_state_value(&format!("ocr-layout:{doc_id}"), &layout);
    if doc_id != key {
        let _ = state.save_app_state_value(&format!("ocr-layout:{key}"), &layout);
    }

    // 回填文档页文本，让后续翻译流水线可直接消费 OCR 结果
    if let Ok(conn) = state.db_lock() {
        let now = now_iso();
        for page in &pages {
            let text = page.plain_text();
            if text.trim().is_empty() {
                continue;
            }
            let pnum = (page.index + 1) as i64;
            let _ = conn.execute(
                "INSERT INTO document_pages(document_id, page, text, hash, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(document_id, page) DO UPDATE SET text = excluded.text, hash = excluded.hash, updated_at = excluded.updated_at",
                params![doc_id, pnum, text, sha256_hex(&text), now],
            );
        }
    }

    Json(json!({
        "key": doc_id,
        "title": title,
        "engine": "paddleocr",
        "pages": pages.len(),
        "blocks": total_blocks,
        "translatableBlocks": translatable_blocks,
        "layoutSaved": true,
    }))
    .into_response()
}
