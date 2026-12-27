//! 原生 Rust Office 文档实时预览引擎（`.docx` / `.pptx` / `.xlsx`）。
//!
//! - 零新增第三方 crate 依赖（复用 workspace 已有 `zip` / `base64` / `serde_json` / `crate::xlsx_engine`）。
//! - 全局路径白名单（最多 128 条规范化路径）+ 每文件递增版本号（revision），仅允许预览 Office MCP 触达的文件。
//! - 严格 Zip Bomb 与资源防护：单 XML 条目 <= 16 MB、归档累计解压 <= 64 MB、最多 60 页幻灯片、最多 32 个工作表、最多 24 张内嵌图片（单张 <= 512 KB）。
//! - 提供 `POST /v1/office/live-preview`（结构化预览 JSON）与 `POST /v1/office/live-preview/open`（宿主系统默认应用打开）。

use crate::state::api_err;
use crate::xlsx_engine::parse_xlsx_bytes;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;
use zip::ZipArchive;

const MAX_ALLOWLIST_ENTRIES: usize = 128;
const MAX_OFFICE_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_OFFICE_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_OFFICE_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DOCX_BLOCKS: usize = 600;
const MAX_PPTX_SLIDES: usize = 60;
const MAX_XLSX_SHEETS: usize = 32;
const MAX_EMBEDDED_IMAGES: usize = 24;
const MAX_EMBEDDED_IMAGE_BYTES: u64 = 512 * 1024;
const EMU_PER_INCH: f64 = 914_400.0;

static OFFICE_ALLOWLIST: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
static OFFICE_ALLOWLIST_ORDER: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();
static OFFICE_REVISIONS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSheetPreview {
    pub name: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub truncated: bool,
    pub total_rows: usize,
    pub total_cols: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficePreviewPayload {
    pub kind: String, // "docx" | "pptx" | "xlsx"
    pub file_path: String,
    pub file_name: String,
    pub file_size_bytes: u64,
    pub modified_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docx: Option<DocxPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pptx: Option<PptxPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub xlsx: Option<XlsxPreview>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxPreview {
    pub blocks: Vec<DocxBlock>,
    pub block_count: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxBlock {
    pub id: String,
    pub kind: String, // "heading" | "paragraph" | "table" | "image"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list_kind: Option<String>,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runs: Option<Vec<DocxRun>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<Vec<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocxRun {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub underline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strike: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ins: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub del: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxPreview {
    pub width_in: f64,
    pub height_in: f64,
    pub slide_count: usize,
    pub slides: Vec<PptxSlide>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxSlide {
    pub index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg_color: Option<String>,
    pub elements: Vec<PptxElement>,
    pub plain_text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxElement {
    pub id: String,
    pub kind: String, // "text" | "shape" | "table" | "image"
    pub x_pct: f64,
    pub y_pct: f64,
    pub w_pct: f64,
    pub h_pct: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub border_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paragraphs: Option<Vec<PptxParagraph>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub table_rows: Option<Vec<Vec<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxParagraph {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bullet: Option<bool>,
    pub runs: Vec<PptxRun>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PptxRun {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size_pt: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxPreview {
    pub sheet_count: usize,
    pub sheets: Vec<XlsxSheetPreview>,
}

// =========================================================================
// 白名单与版本号管理
// =========================================================================

pub fn office_ext_of(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("docx") => Some("docx"),
        Some("pptx") => Some("pptx"),
        Some("xlsx") => Some("xlsx"),
        _ => None,
    }
}

pub fn display_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

fn canonical_allowlist_key(path: &Path) -> String {
    let disp = display_path_string(path);
    #[cfg(windows)]
    {
        disp.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        disp
    }
}

/// 将已存在的 `.docx`/`.pptx`/`.xlsx` 文件规范化后注册到全局预览白名单（上限 128 条）。
pub fn register_office_preview_path(path: &Path) -> Option<PathBuf> {
    office_ext_of(path)?;
    let canonical = std::fs::canonicalize(path).ok()?;
    if !canonical.is_file() {
        return None;
    }
    office_ext_of(&canonical)?;
    let key = canonical_allowlist_key(&canonical);

    let map_lock = OFFICE_ALLOWLIST.get_or_init(|| Mutex::new(HashMap::new()));
    let order_lock = OFFICE_ALLOWLIST_ORDER.get_or_init(|| Mutex::new(VecDeque::new()));
    let mut map = map_lock.lock().unwrap_or_else(|e| e.into_inner());
    let mut order = order_lock.lock().unwrap_or_else(|e| e.into_inner());

    if !map.contains_key(&key) {
        while map.len() >= MAX_ALLOWLIST_ENTRIES {
            if let Some(oldest) = order.pop_front() {
                map.remove(&oldest);
            } else {
                break;
            }
        }
        order.push_back(key.clone());
    }
    map.insert(key, canonical.clone());
    Some(canonical)
}

/// 校验传入路径是否命中全局 Office 预览白名单且后缀合法。
pub fn is_allowlisted_office_path(path: &str) -> Option<PathBuf> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = Path::new(trimmed);
    office_ext_of(p)?;
    let canonical = std::fs::canonicalize(p).ok()?;
    if !canonical.is_file() {
        return None;
    }
    office_ext_of(&canonical)?;
    let key = canonical_allowlist_key(&canonical);
    let map_lock = OFFICE_ALLOWLIST.get_or_init(|| Mutex::new(HashMap::new()));
    let map = map_lock.lock().unwrap_or_else(|e| e.into_inner());
    let stored = map.get(&key)?.clone();
    if stored.is_file() && office_ext_of(&stored).is_some() {
        Some(stored)
    } else {
        None
    }
}

/// 为指定规范化 Office 文件递增并返回修订版本号（从 1 开始）。
pub fn next_office_preview_revision(path: &Path) -> u64 {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let key = canonical_allowlist_key(&canonical);
    let rev_lock = OFFICE_REVISIONS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = rev_lock.lock().unwrap_or_else(|e| e.into_inner());
    let next = map.get(&key).copied().unwrap_or(0).saturating_add(1);
    map.insert(key, next);
    next
}

// =========================================================================
// XML 与 ZIP 底层解析辅助（单遍实体反转义 + 嵌套平衡扫描 + Zip Bomb 防护）
// =========================================================================

fn xml_unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let max_scan = (i + 16).min(bytes.len());
            if let Some(rel_semi) = bytes[i + 1..max_scan].iter().position(|&b| b == b';') {
                let entity = &s[i + 1..i + 1 + rel_semi];
                let decoded: Option<char> = match entity {
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    "amp" => Some('&'),
                    e if e.starts_with("#x") || e.starts_with("#X") => {
                        u32::from_str_radix(&e[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                    }
                    e if e.starts_with('#') => e[1..].parse::<u32>().ok().and_then(char::from_u32),
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += rel_semi + 2;
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn find_tag_end(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    let mut i = start;
    let mut in_quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_quote {
            if b == q {
                in_quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            in_quote = Some(b);
        } else if b == b'>' {
            let mut j = i;
            while j > start && bytes[j - 1].is_ascii_whitespace() {
                j -= 1;
            }
            let is_self_closing = j > start && bytes[j - 1] == b'/';
            return Some((i + 1, is_self_closing));
        }
        i += 1;
    }
    None
}

fn is_tag_boundary(byte: Option<u8>) -> bool {
    matches!(byte, Some(b' ' | b'\t' | b'\n' | b'\r' | b'>' | b'/'))
}

/// 查找带严格标签边界的 XML 开始/自闭合标签，返回 `(start, end_exclusive, is_self_closing)`。
fn find_open_tag(xml: &str, tag: &str) -> Option<(usize, usize, bool)> {
    let bytes = xml.as_bytes();
    let tag_bytes = tag.as_bytes();
    let mut pos = 0;

    while pos < bytes.len() {
        let rel = xml[pos..].find('<')?;
        let start = pos + rel;
        if xml[start..].starts_with("<!--") {
            pos = xml[start + 4..]
                .find("-->")
                .map(|p| start + 4 + p + 3)
                .unwrap_or(bytes.len());
            continue;
        }
        if xml[start..].starts_with("<![CDATA[") {
            pos = xml[start + 9..]
                .find("]]>")
                .map(|p| start + 9 + p + 3)
                .unwrap_or(bytes.len());
            continue;
        }
        let name_start = start + 1;
        let name_end = name_start + tag_bytes.len();
        if name_end <= bytes.len()
            && &bytes[name_start..name_end] == tag_bytes
            && is_tag_boundary(bytes.get(name_end).copied())
        {
            if let Some((end_excl, self_closing)) = find_tag_end(bytes, name_end) {
                return Some((start, end_excl, self_closing));
            }
            return None;
        }
        pos = start + 1;
    }
    None
}

/// 在 XML 片段中从 `open_end` 开始按嵌套深度匹配对应的闭合标签 `</tag>`，返回 `(inner_xml, next_pos)`。
fn extract_balanced_inner<'a>(
    xml: &'a str,
    open_end: usize,
    self_closing: bool,
    tag: &str,
) -> Option<(&'a str, usize)> {
    if self_closing {
        return Some(("", open_end));
    }
    let bytes = xml.as_bytes();
    let tag_bytes = tag.as_bytes();
    let mut pos = open_end;
    let mut depth: usize = 1;

    while pos < bytes.len() {
        let rel = xml[pos..].find('<')?;
        let start = pos + rel;
        if xml[start..].starts_with("<!--") {
            pos = xml[start + 4..]
                .find("-->")
                .map(|p| start + 4 + p + 3)
                .unwrap_or(bytes.len());
            continue;
        }
        if xml[start..].starts_with("<![CDATA[") {
            pos = xml[start + 9..]
                .find("]]>")
                .map(|p| start + 9 + p + 3)
                .unwrap_or(bytes.len());
            continue;
        }
        if start + 2 <= bytes.len() && bytes[start + 1] == b'/' {
            let name_start = start + 2;
            let name_end = name_start + tag_bytes.len();
            if name_end <= bytes.len()
                && &bytes[name_start..name_end] == tag_bytes
                && matches!(
                    bytes.get(name_end).copied(),
                    Some(b' ' | b'\t' | b'\n' | b'\r' | b'>')
                )
            {
                let gt_rel = xml[name_end..].find('>')?;
                let close_end = name_end + gt_rel + 1;
                depth -= 1;
                if depth == 0 {
                    return Some((&xml[open_end..start], close_end));
                }
                pos = close_end;
                continue;
            }
            pos = start + 2;
            continue;
        }
        let name_start = start + 1;
        let name_end = name_start + tag_bytes.len();
        if name_end <= bytes.len()
            && &bytes[name_start..name_end] == tag_bytes
            && is_tag_boundary(bytes.get(name_end).copied())
        {
            if let Some((end_excl, child_self_closing)) = find_tag_end(bytes, name_end) {
                if !child_self_closing {
                    depth += 1;
                }
                pos = end_excl;
                continue;
            }
        }
        pos = start + 1;
    }
    None
}

/// 查找第一个指定标签的完整 `(open_tag, inner_xml, next_pos)`。
fn find_element<'a>(xml: &'a str, tag: &str) -> Option<(&'a str, &'a str, usize)> {
    let (start, end, self_closing) = find_open_tag(xml, tag)?;
    let (inner, next_pos) = extract_balanced_inner(xml, end, self_closing, tag)?;
    Some((&xml[start..end], inner, next_pos))
}

/// 遍历当前 XML 层级的直接子元素，返回 `(tag_name, open_tag, inner_xml, next_pos)`。
fn next_direct_child<'a>(xml: &'a str, mut pos: usize) -> Option<(&'a str, &'a str, &'a str, usize)> {
    let bytes = xml.as_bytes();
    while pos < bytes.len() {
        let rel = xml[pos..].find('<')?;
        let start = pos + rel;
        if xml[start..].starts_with("<!--") {
            pos = xml[start + 4..]
                .find("-->")
                .map(|p| start + 4 + p + 3)
                .unwrap_or(bytes.len());
            continue;
        }
        if xml[start..].starts_with("<![CDATA[") {
            pos = xml[start + 9..]
                .find("]]>")
                .map(|p| start + 9 + p + 3)
                .unwrap_or(bytes.len());
            continue;
        }
        let next_b = bytes.get(start + 1).copied()?;
        if next_b == b'?' || next_b == b'!' || next_b == b'/' {
            let gt_rel = xml[start + 1..].find('>')?;
            pos = start + 1 + gt_rel + 1;
            continue;
        }
        let name_start = start + 1;
        let mut name_end = name_start;
        while name_end < bytes.len()
            && !bytes[name_end].is_ascii_whitespace()
            && bytes[name_end] != b'>'
            && bytes[name_end] != b'/'
        {
            name_end += 1;
        }
        if name_end == name_start {
            pos = start + 1;
            continue;
        }
        let tag_name = &xml[name_start..name_end];
        let (open_end, self_closing) = find_tag_end(bytes, name_end)?;
        let open_tag = &xml[start..open_end];
        let (inner, next_pos) = extract_balanced_inner(xml, open_end, self_closing, tag_name)?;
        return Some((tag_name, open_tag, inner, next_pos));
    }
    None
}

/// 精确按词边界提取 XML 属性值，兼容双引号与单引号。
fn extract_attr<'a>(tag_header: &'a str, attr: &str) -> Option<&'a str> {
    let bytes = tag_header.as_bytes();
    let mut i = 0;
    if bytes.get(i) == Some(&b'<') {
        i += 1;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
    }
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'>' || bytes[i] == b'/' {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let name = &tag_header[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote == b'"' || quote == b'\'' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let val = &tag_header[val_start..i];
            i += 1;
            if name == attr {
                return Some(val);
            }
        } else {
            let val_start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] != b'>'
                && bytes[i] != b'/'
            {
                i += 1;
            }
            if name == attr {
                return Some(&tag_header[val_start..i]);
            }
        }
    }
    None
}

fn normalize_hex_color(raw: &str) -> Option<String> {
    let s = raw.trim().trim_start_matches('#');
    if s.eq_ignore_ascii_case("auto") || s.len() != 6 || !s.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("#{}", s.to_ascii_uppercase()))
}

fn ooxml_bool_flag(xml: &str, tag: &str) -> bool {
    let Some((start, end, _)) = find_open_tag(xml, tag) else {
        return false;
    };
    let open = &xml[start..end];
    match extract_attr(open, "w:val").or_else(|| extract_attr(open, "val")) {
        None => true,
        Some(v) => {
            let low = v.trim().to_ascii_lowercase();
            !matches!(low.as_str(), "0" | "false" | "off" | "none")
        }
    }
}

fn read_zip_entry_text_bounded<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    entry_name: &str,
    cumulative_bytes: &mut u64,
) -> Result<Option<String>, String> {
    let actual_name = match find_zip_entry_name(archive, entry_name) {
        Some(name) => name,
        None => return Ok(None),
    };
    let entry = archive
        .by_name(&actual_name)
        .map_err(|e| format!("读取条目 {actual_name} 失败: {e}"))?;
    let remaining_total = MAX_OFFICE_TOTAL_BYTES.saturating_sub(*cumulative_bytes);
    let cap = MAX_OFFICE_ENTRY_BYTES.min(remaining_total);
    let mut buf = Vec::new();
    entry
        .take(cap.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("解压条目 {actual_name} 失败: {e}"))?;
    let read_len = buf.len() as u64;
    if read_len > MAX_OFFICE_ENTRY_BYTES {
        return Err(format!(
            "条目 {actual_name} 解压体积超过 16 MB 上限，已拒绝解析"
        ));
    }
    if cumulative_bytes.saturating_add(read_len) > MAX_OFFICE_TOTAL_BYTES {
        return Err(format!(
            "归档累计解压体积超过 64 MB 上限（{actual_name}），已拒绝解析"
        ));
    }
    *cumulative_bytes += read_len;
    Ok(Some(String::from_utf8(buf).unwrap_or_else(|e| {
        String::from_utf8_lossy(e.as_bytes()).into_owned()
    })))
}

fn find_zip_entry_name<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    target: &str,
) -> Option<String> {
    if archive.by_name(target).is_ok() {
        return Some(target.to_string());
    }
    let normalized = target.trim_start_matches('/').replace('\\', "/");
    for idx in 0..archive.len() {
        if let Ok(entry) = archive.by_index(idx) {
            let name = entry.name();
            if name.eq_ignore_ascii_case(&normalized) {
                return Some(name.to_string());
            }
        }
    }
    None
}

fn image_mime_for_path(path: &str) -> Option<&'static str> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

fn read_zip_image_data_url<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    entry_path: &str,
    cumulative_bytes: &mut u64,
    images_loaded: &mut usize,
) -> Result<Option<String>, String> {
    if *images_loaded >= MAX_EMBEDDED_IMAGES {
        return Ok(None);
    }
    let Some(mime) = image_mime_for_path(entry_path) else {
        return Ok(None);
    };
    let Some(actual_name) = find_zip_entry_name(archive, entry_path) else {
        return Ok(None);
    };
    let entry = archive
        .by_name(&actual_name)
        .map_err(|e| format!("读取内嵌图片 {actual_name} 失败: {e}"))?;
    let remaining_total = MAX_OFFICE_TOTAL_BYTES.saturating_sub(*cumulative_bytes);
    let cap = MAX_EMBEDDED_IMAGE_BYTES.min(remaining_total);
    let mut buf = Vec::new();
    entry
        .take(cap.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("解压内嵌图片 {actual_name} 失败: {e}"))?;
    let read_len = buf.len() as u64;
    if cumulative_bytes.saturating_add(read_len) > MAX_OFFICE_TOTAL_BYTES {
        return Err(format!(
            "归档累计解压体积超过 64 MB 上限（{actual_name}），已拒绝解析"
        ));
    }
    if read_len == 0 || read_len > MAX_EMBEDDED_IMAGE_BYTES {
        return Ok(None);
    }
    *cumulative_bytes += read_len;
    *images_loaded += 1;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
    Ok(Some(format!("data:{mime};base64,{b64}")))
}

fn resolve_rels_target(base_dir: &str, target: &str) -> String {
    let cleaned = target.trim().replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    if !cleaned.starts_with('/') {
        for seg in base_dir.split('/').filter(|s| !s.is_empty()) {
            parts.push(seg);
        }
    }
    for seg in cleaned.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn parse_rels_map(xml: &str, base_dir: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut rest = xml;
    while let Some((start, end, _)) = find_open_tag(rest, "Relationship") {
        let tag = &rest[start..end];
        if let (Some(id), Some(target)) = (extract_attr(tag, "Id"), extract_attr(tag, "Target")) {
            let target_mode = extract_attr(tag, "TargetMode").unwrap_or("");
            if !target_mode.eq_ignore_ascii_case("External") {
                map.insert(
                    xml_unescape(id),
                    resolve_rels_target(base_dir, &xml_unescape(target)),
                );
            }
        }
        rest = &rest[end..];
    }
    map
}

// =========================================================================
// .docx 原生 OOXML 解析器
// =========================================================================

fn detect_docx_heading_level(ppr_xml: &str) -> Option<u8> {
    if let Some((start, end, _)) = find_open_tag(ppr_xml, "w:pStyle") {
        if let Some(val) = extract_attr(&ppr_xml[start..end], "w:val")
            .or_else(|| extract_attr(&ppr_xml[start..end], "val"))
        {
            let trimmed = val.trim();
            let low = trimmed.to_ascii_lowercase();
            if low == "title" {
                return Some(1);
            }
            if low == "subtitle" {
                return Some(2);
            }
            if let Ok(n) = low.parse::<u8>() {
                if (1..=6).contains(&n) {
                    return Some(n);
                }
            }
            if let Some(rest) = low.strip_prefix("heading") {
                if let Ok(n) = rest.trim().parse::<u8>() {
                    if (1..=6).contains(&n) {
                        return Some(n);
                    }
                }
            }
            if let Some(rest) = trimmed.strip_prefix("标题") {
                if let Ok(n) = rest.trim().parse::<u8>() {
                    if (1..=6).contains(&n) {
                        return Some(n);
                    }
                }
            }
        }
    }
    if let Some((start, end, _)) = find_open_tag(ppr_xml, "w:outlineLvl") {
        if let Some(val) = extract_attr(&ppr_xml[start..end], "w:val")
            .or_else(|| extract_attr(&ppr_xml[start..end], "val"))
        {
            if let Ok(n) = val.trim().parse::<u8>() {
                if n <= 5 {
                    return Some(n + 1);
                }
            }
        }
    }
    None
}

fn parse_docx_align(ppr_xml: &str) -> Option<String> {
    let (start, end, _) = find_open_tag(ppr_xml, "w:jc")?;
    let val = extract_attr(&ppr_xml[start..end], "w:val")
        .or_else(|| extract_attr(&ppr_xml[start..end], "val"))?;
    match val.trim().to_ascii_lowercase().as_str() {
        "left" | "start" => Some("left".into()),
        "center" => Some("center".into()),
        "right" | "end" => Some("right".into()),
        "both" | "distribute" | "justify" => Some("justify".into()),
        _ => None,
    }
}

fn parse_docx_numbering_kinds(numbering_xml: &str) -> HashMap<String, String> {
    // abstractNumId -> "ordered" | "bullet"
    let mut abstract_map: HashMap<String, String> = HashMap::new();
    let mut pos = 0;
    while let Some((tag, open, inner, next_pos)) = next_direct_child(numbering_xml, pos) {
        pos = next_pos;
        if tag == "w:abstractNum" {
            if let Some(aid) = extract_attr(open, "w:abstractNumId") {
                let kind = if let Some((s, e, _)) = find_open_tag(inner, "w:numFmt") {
                    let fmt = extract_attr(&inner[s..e], "w:val").unwrap_or("");
                    if matches!(
                        fmt.to_ascii_lowercase().as_str(),
                        "decimal"
                            | "lowerroman"
                            | "upperroman"
                            | "lowerletter"
                            | "upperletter"
                            | "chinesecounting"
                            | "ideographictaditional"
                    ) {
                        "ordered"
                    } else {
                        "bullet"
                    }
                } else {
                    "bullet"
                };
                abstract_map.insert(aid.to_string(), kind.to_string());
            }
        }
    }
    let mut num_map: HashMap<String, String> = HashMap::new();
    let mut pos2 = 0;
    while let Some((tag, open, inner, next_pos)) = next_direct_child(numbering_xml, pos2) {
        pos2 = next_pos;
        if tag == "w:num" {
            if let Some(nid) = extract_attr(open, "w:numId") {
                let kind = if let Some((s, e, _)) = find_open_tag(inner, "w:abstractNumId") {
                    extract_attr(&inner[s..e], "w:val")
                        .and_then(|aid| abstract_map.get(aid))
                        .cloned()
                        .unwrap_or_else(|| "bullet".to_string())
                } else {
                    "bullet".to_string()
                };
                num_map.insert(nid.to_string(), kind);
            }
        }
    }
    num_map
}

fn extract_docx_run_images(run_xml: &str, out_rids: &mut Vec<String>) {
    let mut rest = run_xml;
    while let Some((start, end, _)) = find_open_tag(rest, "a:blip") {
        let tag = &rest[start..end];
        if let Some(rid) = extract_attr(tag, "r:embed") {
            out_rids.push(xml_unescape(rid));
        }
        rest = &rest[end..];
    }
}

fn parse_docx_run(
    run_xml: &str,
    ins: bool,
    del: bool,
    out_runs: &mut Vec<DocxRun>,
    out_image_rids: &mut Vec<String>,
) {
    extract_docx_run_images(run_xml, out_image_rids);

    let mut bold = false;
    let mut italic = false;
    let mut underline = false;
    let mut strike = false;
    let mut color: Option<String> = None;
    let mut text = String::new();

    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(run_xml, pos) {
        pos = next_pos;
        match tag {
            "w:rPr" => {
                bold = ooxml_bool_flag(inner, "w:b") || ooxml_bool_flag(inner, "w:bCs");
                italic = ooxml_bool_flag(inner, "w:i") || ooxml_bool_flag(inner, "w:iCs");
                underline = ooxml_bool_flag(inner, "w:u");
                strike = ooxml_bool_flag(inner, "w:strike") || ooxml_bool_flag(inner, "w:dstrike");
                if let Some((cs, ce, _)) = find_open_tag(inner, "w:color") {
                    if let Some(val) = extract_attr(&inner[cs..ce], "w:val") {
                        color = normalize_hex_color(val);
                    }
                }
            }
            "w:t" | "w:delText" => {
                text.push_str(&xml_unescape(inner));
            }
            "w:tab" => text.push('\t'),
            "w:br" | "w:cr" => text.push('\n'),
            _ => {}
        }
    }

    if !text.is_empty() {
        out_runs.push(DocxRun {
            text,
            bold: bold.then_some(true),
            italic: italic.then_some(true),
            underline: underline.then_some(true),
            strike: strike.then_some(true),
            color,
            ins: ins.then_some(true),
            del: del.then_some(true),
        });
    }
}

fn collect_docx_paragraph_runs(
    container_xml: &str,
    ins: bool,
    del: bool,
    out_runs: &mut Vec<DocxRun>,
    out_image_rids: &mut Vec<String>,
) {
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(container_xml, pos) {
        pos = next_pos;
        match tag {
            "w:r" => parse_docx_run(inner, ins, del, out_runs, out_image_rids),
            "w:ins" => collect_docx_paragraph_runs(inner, true, del, out_runs, out_image_rids),
            "w:del" => collect_docx_paragraph_runs(inner, ins, true, out_runs, out_image_rids),
            "w:hyperlink" | "w:smartTag" | "w:fldSimple" => {
                collect_docx_paragraph_runs(inner, ins, del, out_runs, out_image_rids);
            }
            "w:sdt" => {
                if let Some((_, content, _)) = find_element(inner, "w:sdtContent") {
                    collect_docx_paragraph_runs(content, ins, del, out_runs, out_image_rids);
                }
            }
            _ => {}
        }
    }
}

fn parse_docx_paragraph_blocks<R: Read + std::io::Seek>(
    p_xml: &str,
    rels: &HashMap<String, String>,
    num_kinds: &HashMap<String, String>,
    archive: &mut ZipArchive<R>,
    cumulative_bytes: &mut u64,
    images_loaded: &mut usize,
    blocks: &mut Vec<DocxBlock>,
    next_id: &mut usize,
) -> Result<(), String> {
    let mut level: Option<u8> = None;
    let mut align: Option<String> = None;
    let mut list_kind: Option<String> = None;

    if let Some((_, ppr_inner, _)) = find_element(p_xml, "w:pPr") {
        level = detect_docx_heading_level(ppr_inner);
        align = parse_docx_align(ppr_inner);
        if let Some((_, numpr_inner, _)) = find_element(ppr_inner, "w:numPr") {
            let num_id = find_open_tag(numpr_inner, "w:numId")
                .and_then(|(s, e, _)| extract_attr(&numpr_inner[s..e], "w:val"));
            let resolved = num_id
                .and_then(|nid| num_kinds.get(nid))
                .cloned()
                .unwrap_or_else(|| "bullet".to_string());
            list_kind = Some(resolved);
        }
    }

    let mut runs = Vec::new();
    let mut image_rids = Vec::new();
    collect_docx_paragraph_runs(p_xml, false, false, &mut runs, &mut image_rids);

    let full_text: String = runs.iter().map(|r| r.text.as_str()).collect();
    if !full_text.trim().is_empty() {
        let id = format!("b{}", *next_id);
        *next_id += 1;
        let kind = if level.is_some() {
            "heading"
        } else {
            "paragraph"
        };
        blocks.push(DocxBlock {
            id,
            kind: kind.to_string(),
            level,
            align,
            list_kind: if level.is_none() { list_kind } else { None },
            text: full_text,
            runs: Some(runs),
            rows: None,
            image_data_url: None,
        });
    }

    for rid in image_rids {
        if let Some(target_path) = rels.get(&rid) {
            if let Some(data_url) =
                read_zip_image_data_url(archive, target_path, cumulative_bytes, images_loaded)?
            {
                let id = format!("b{}", *next_id);
                *next_id += 1;
                let fname = Path::new(target_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("image")
                    .to_string();
                blocks.push(DocxBlock {
                    id,
                    kind: "image".to_string(),
                    level: None,
                    align: None,
                    list_kind: None,
                    text: fname,
                    runs: None,
                    rows: None,
                    image_data_url: Some(data_url),
                });
            }
        }
    }
    Ok(())
}

fn extract_docx_cell_text(tc_xml: &str) -> String {
    let mut lines = Vec::new();
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(tc_xml, pos) {
        pos = next_pos;
        if tag == "w:p" {
            let mut runs = Vec::new();
            let mut rids = Vec::new();
            collect_docx_paragraph_runs(inner, false, false, &mut runs, &mut rids);
            let p_text: String = runs
                .iter()
                .filter(|r| !r.del.unwrap_or(false))
                .map(|r| r.text.as_str())
                .collect();
            if !p_text.is_empty() {
                lines.push(p_text);
            }
        } else if tag == "w:sdt" {
            if let Some((_, content, _)) = find_element(inner, "w:sdtContent") {
                let nested = extract_docx_cell_text(content);
                if !nested.is_empty() {
                    lines.push(nested);
                }
            }
        }
    }
    lines.join("\n").trim().to_string()
}

fn parse_docx_table_block(tbl_xml: &str, next_id: &mut usize) -> Option<DocxBlock> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(tbl_xml, pos) {
        pos = next_pos;
        if tag == "w:tr" {
            let mut row = Vec::new();
            let mut cpos = 0;
            while let Some((ctag, _copen, cinner, cnext)) = next_direct_child(inner, cpos) {
                cpos = cnext;
                if ctag == "w:tc" {
                    row.push(extract_docx_cell_text(cinner));
                }
            }
            if !row.is_empty() {
                rows.push(row);
            }
        }
    }
    if rows.is_empty() {
        return None;
    }
    let summary_text = rows
        .iter()
        .take(8)
        .map(|r| r.join(" | "))
        .collect::<Vec<_>>()
        .join("\n");
    let id = format!("b{}", *next_id);
    *next_id += 1;
    Some(DocxBlock {
        id,
        kind: "table".to_string(),
        level: None,
        align: None,
        list_kind: None,
        text: summary_text,
        runs: None,
        rows: Some(rows),
        image_data_url: None,
    })
}

fn parse_docx_body_children<R: Read + std::io::Seek>(
    body_xml: &str,
    rels: &HashMap<String, String>,
    num_kinds: &HashMap<String, String>,
    archive: &mut ZipArchive<R>,
    cumulative_bytes: &mut u64,
    images_loaded: &mut usize,
    blocks: &mut Vec<DocxBlock>,
    next_id: &mut usize,
    total_blocks: &mut usize,
    truncated: &mut bool,
) -> Result<(), String> {
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(body_xml, pos) {
        pos = next_pos;
        match tag {
            "w:p" => {
                if blocks.len() >= MAX_DOCX_BLOCKS {
                    *total_blocks += 1;
                    *truncated = true;
                    continue;
                }
                let before = blocks.len();
                parse_docx_paragraph_blocks(
                    inner,
                    rels,
                    num_kinds,
                    archive,
                    cumulative_bytes,
                    images_loaded,
                    blocks,
                    next_id,
                )?;
                let added = blocks.len().saturating_sub(before);
                *total_blocks += added;
                if blocks.len() > MAX_DOCX_BLOCKS {
                    blocks.truncate(MAX_DOCX_BLOCKS);
                    *truncated = true;
                }
            }
            "w:tbl" => {
                if let Some(tbl_block) = parse_docx_table_block(inner, next_id) {
                    *total_blocks += 1;
                    if blocks.len() < MAX_DOCX_BLOCKS {
                        blocks.push(tbl_block);
                    } else {
                        *truncated = true;
                    }
                }
            }
            "w:sdt" => {
                if let Some((_, content, _)) = find_element(inner, "w:sdtContent") {
                    parse_docx_body_children(
                        content,
                        rels,
                        num_kinds,
                        archive,
                        cumulative_bytes,
                        images_loaded,
                        blocks,
                        next_id,
                        total_blocks,
                        truncated,
                    )?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

pub fn parse_docx_bytes(bytes: &[u8]) -> Result<DocxPreview, String> {
    let mut archive =
        ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("无法打开 DOCX 压缩包: {e}"))?;
    let mut cumulative_bytes: u64 = 0;
    let mut images_loaded: usize = 0;

    let doc_xml = read_zip_entry_text_bounded(&mut archive, "word/document.xml", &mut cumulative_bytes)?
        .ok_or_else(|| "DOCX 缺少 word/document.xml".to_string())?;
    let rels_xml = read_zip_entry_text_bounded(
        &mut archive,
        "word/_rels/document.xml.rels",
        &mut cumulative_bytes,
    )?;
    let rels = rels_xml
        .as_deref()
        .map(|xml| parse_rels_map(xml, "word"))
        .unwrap_or_default();
    let numbering_xml =
        read_zip_entry_text_bounded(&mut archive, "word/numbering.xml", &mut cumulative_bytes)?;
    let num_kinds = numbering_xml
        .as_deref()
        .map(parse_docx_numbering_kinds)
        .unwrap_or_default();

    let body_xml = find_element(&doc_xml, "w:body")
        .map(|(_, inner, _)| inner)
        .unwrap_or(doc_xml.as_str());

    let mut blocks = Vec::new();
    let mut next_id: usize = 1;
    let mut total_blocks: usize = 0;
    let mut truncated = false;

    parse_docx_body_children(
        body_xml,
        &rels,
        &num_kinds,
        &mut archive,
        &mut cumulative_bytes,
        &mut images_loaded,
        &mut blocks,
        &mut next_id,
        &mut total_blocks,
        &mut truncated,
    )?;

    Ok(DocxPreview {
        block_count: total_blocks.max(blocks.len()),
        blocks,
        truncated,
    })
}

// =========================================================================
// .pptx 原生 OOXML 解析器
// =========================================================================

#[derive(Debug, Clone, Copy)]
struct EmuTransform {
    scale_x: f64,
    scale_y: f64,
    offset_x: f64,
    offset_y: f64,
}

impl EmuTransform {
    fn identity() -> Self {
        Self {
            scale_x: 1.0,
            scale_y: 1.0,
            offset_x: 0.0,
            offset_y: 0.0,
        }
    }

    fn apply_rect(&self, x: f64, y: f64, w: f64, h: f64) -> (f64, f64, f64, f64) {
        (
            self.offset_x + x * self.scale_x,
            self.offset_y + y * self.scale_y,
            w * self.scale_x,
            h * self.scale_y,
        )
    }
}

fn round2_clamp_pct(v: f64) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    ((v.clamp(0.0, 100.0)) * 100.0).round() / 100.0
}

fn extract_xfrm_emu(xml: &str) -> Option<(f64, f64, f64, f64)> {
    let (_, xfrm_inner, _) = find_element(xml, "a:xfrm").or_else(|| find_element(xml, "p:xfrm"))?;
    let (os, oe, _) = find_open_tag(xfrm_inner, "a:off")?;
    let (es, ee, _) = find_open_tag(xfrm_inner, "a:ext")?;
    let x: f64 = extract_attr(&xfrm_inner[os..oe], "x")?.parse().ok()?;
    let y: f64 = extract_attr(&xfrm_inner[os..oe], "y")?.parse().ok()?;
    let cx: f64 = extract_attr(&xfrm_inner[es..ee], "cx")?.parse().ok()?;
    let cy: f64 = extract_attr(&xfrm_inner[es..ee], "cy")?.parse().ok()?;
    Some((x, y, cx, cy))
}

fn extract_srgb_color(xml: &str) -> Option<String> {
    let (s, e, _) = find_open_tag(xml, "a:srgbClr")?;
    let val = extract_attr(&xml[s..e], "val")?;
    normalize_hex_color(val)
}

fn extract_shape_fill_and_border(sppr_xml: &str) -> (Option<String>, Option<String>) {
    let mut fill_color: Option<String> = None;
    let mut border_color: Option<String> = None;
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(sppr_xml, pos) {
        pos = next_pos;
        match tag {
            "a:solidFill" => {
                if fill_color.is_none() {
                    fill_color = extract_srgb_color(inner);
                }
            }
            "a:gradFill" => {
                if fill_color.is_none() {
                    fill_color = extract_srgb_color(inner);
                }
            }
            "a:ln" => {
                if let Some((_, solid_inner, _)) = find_element(inner, "a:solidFill") {
                    border_color = extract_srgb_color(solid_inner);
                }
            }
            _ => {}
        }
    }
    (fill_color, border_color)
}

fn parse_pptx_run(r_xml: &str) -> Option<PptxRun> {
    let mut font_size_pt: Option<f64> = None;
    let mut bold = false;
    let mut italic = false;
    let mut color: Option<String> = None;
    let mut text = String::new();

    let mut pos = 0;
    while let Some((tag, open, inner, next_pos)) = next_direct_child(r_xml, pos) {
        pos = next_pos;
        match tag {
            "a:rPr" => {
                if let Some(sz) = extract_attr(open, "sz").and_then(|s| s.parse::<f64>().ok()) {
                    if sz > 0.0 {
                        font_size_pt = Some((sz / 100.0 * 10.0).round() / 10.0);
                    }
                }
                if let Some(b) = extract_attr(open, "b") {
                    bold = b == "1" || b.eq_ignore_ascii_case("true");
                }
                if let Some(i) = extract_attr(open, "i") {
                    italic = i == "1" || i.eq_ignore_ascii_case("true");
                }
                if let Some((_, solid_inner, _)) = find_element(inner, "a:solidFill") {
                    color = extract_srgb_color(solid_inner);
                }
            }
            "a:t" => text.push_str(&xml_unescape(inner)),
            _ => {}
        }
    }

    if text.is_empty() {
        return None;
    }
    Some(PptxRun {
        text,
        font_size_pt,
        bold: bold.then_some(true),
        italic: italic.then_some(true),
        color,
    })
}

fn parse_pptx_paragraphs(txbody_xml: &str) -> Vec<PptxParagraph> {
    let mut paragraphs = Vec::new();
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(txbody_xml, pos) {
        pos = next_pos;
        if tag != "a:p" {
            continue;
        }
        let mut align: Option<String> = None;
        let mut bullet = false;
        let mut runs = Vec::new();

        let mut ppos = 0;
        while let Some((ptag, popen, pinner, pnext)) = next_direct_child(inner, ppos) {
            ppos = pnext;
            match ptag {
                "a:pPr" => {
                    if let Some(algn) = extract_attr(popen, "algn") {
                        align = match algn.trim().to_ascii_lowercase().as_str() {
                            "l" => Some("left".into()),
                            "ctr" => Some("center".into()),
                            "r" => Some("right".into()),
                            "just" | "dist" => Some("justify".into()),
                            _ => None,
                        };
                    }
                    let has_bu_none = find_open_tag(pinner, "a:buNone").is_some();
                    if !has_bu_none
                        && (find_open_tag(pinner, "a:buChar").is_some()
                            || find_open_tag(pinner, "a:buAutoNum").is_some()
                            || find_open_tag(pinner, "a:buBlip").is_some())
                    {
                        bullet = true;
                    }
                }
                "a:r" | "a:fld" => {
                    if let Some(run) = parse_pptx_run(pinner) {
                        runs.push(run);
                    }
                }
                "a:br" => {
                    runs.push(PptxRun {
                        text: "\n".into(),
                        font_size_pt: None,
                        bold: None,
                        italic: None,
                        color: None,
                    });
                }
                _ => {}
            }
        }

        if !runs.is_empty() {
            paragraphs.push(PptxParagraph {
                align,
                bullet: bullet.then_some(true),
                runs,
            });
        }
    }
    paragraphs
}

fn fallback_placeholder_rect_pct(sp_xml: &str) -> (f64, f64, f64, f64) {
    if let Some((s, e, _)) = find_open_tag(sp_xml, "p:ph") {
        let ph_type = extract_attr(&sp_xml[s..e], "type").unwrap_or("body");
        return match ph_type.to_ascii_lowercase().as_str() {
            "title" | "ctrtitle" => (6.0, 6.0, 88.0, 16.0),
            "subtitle" => (10.0, 26.0, 80.0, 14.0),
            "ftr" | "dt" | "sldnum" => (6.0, 91.0, 88.0, 6.0),
            _ => (6.0, 24.0, 88.0, 66.0),
        };
    }
    (6.0, 12.0, 88.0, 76.0)
}

fn parse_pptx_table_rows(tbl_xml: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(tbl_xml, pos) {
        pos = next_pos;
        if tag != "a:tr" {
            continue;
        }
        let mut row = Vec::new();
        let mut cpos = 0;
        while let Some((ctag, _copen, cinner, cnext)) = next_direct_child(inner, cpos) {
            cpos = cnext;
            if ctag != "a:tc" {
                continue;
            }
            let cell_text = if let Some((_, txbody, _)) = find_element(cinner, "a:txBody") {
                parse_pptx_paragraphs(txbody)
                    .into_iter()
                    .map(|p| {
                        p.runs
                            .into_iter()
                            .map(|r| r.text)
                            .collect::<String>()
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
                    .trim()
                    .to_string()
            } else {
                String::new()
            };
            row.push(cell_text);
        }
        if !row.is_empty() {
            rows.push(row);
        }
    }
    rows
}

fn parse_pptx_sp_tree_children<R: Read + std::io::Seek>(
    tree_xml: &str,
    slide_cx: f64,
    slide_cy: f64,
    transform: EmuTransform,
    slide_rels: &HashMap<String, String>,
    archive: &mut ZipArchive<R>,
    cumulative_bytes: &mut u64,
    images_loaded: &mut usize,
    elements: &mut Vec<PptxElement>,
    plain_lines: &mut Vec<String>,
    next_id: &mut usize,
) -> Result<(), String> {
    let mut pos = 0;
    while let Some((tag, _open, inner, next_pos)) = next_direct_child(tree_xml, pos) {
        pos = next_pos;
        match tag {
            "p:sp" => {
                let sppr_xml = find_element(inner, "p:spPr")
                    .map(|(_, s, _)| s)
                    .unwrap_or("");
                let (fill_color, border_color) = extract_shape_fill_and_border(sppr_xml);
                let paragraphs = find_element(inner, "p:txBody")
                    .map(|(_, tx, _)| parse_pptx_paragraphs(tx))
                    .unwrap_or_default();

                let (x_pct, y_pct, w_pct, h_pct) =
                    if let Some((x, y, cx, cy)) = extract_xfrm_emu(sppr_xml) {
                        let (ax, ay, aw, ah) = transform.apply_rect(x, y, cx, cy);
                        (
                            round2_clamp_pct(ax / slide_cx * 100.0),
                            round2_clamp_pct(ay / slide_cy * 100.0),
                            round2_clamp_pct(aw / slide_cx * 100.0),
                            round2_clamp_pct(ah / slide_cy * 100.0),
                        )
                    } else if !paragraphs.is_empty() {
                        fallback_placeholder_rect_pct(inner)
                    } else {
                        continue;
                    };

                if paragraphs.is_empty() && fill_color.is_none() && border_color.is_none() {
                    continue;
                }

                for p in &paragraphs {
                    let line: String = p.runs.iter().map(|r| r.text.as_str()).collect();
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        plain_lines.push(trimmed.to_string());
                    }
                }

                let kind = if fill_color.is_some() || border_color.is_some() {
                    "shape"
                } else {
                    "text"
                };
                let id = format!("e{}", *next_id);
                *next_id += 1;
                elements.push(PptxElement {
                    id,
                    kind: kind.to_string(),
                    x_pct,
                    y_pct,
                    w_pct,
                    h_pct,
                    fill_color,
                    border_color,
                    paragraphs: (!paragraphs.is_empty()).then_some(paragraphs),
                    table_rows: None,
                    image_data_url: None,
                });
            }
            "p:graphicFrame" => {
                let Some((_, tbl_inner, _)) = find_element(inner, "a:tbl") else {
                    continue;
                };
                let table_rows = parse_pptx_table_rows(tbl_inner);
                if table_rows.is_empty() {
                    continue;
                }
                for row in &table_rows {
                    let joined = row.join(" | ");
                    if !joined.trim().is_empty() {
                        plain_lines.push(joined);
                    }
                }
                let (x_pct, y_pct, w_pct, h_pct) =
                    if let Some((x, y, cx, cy)) = extract_xfrm_emu(inner) {
                        let (ax, ay, aw, ah) = transform.apply_rect(x, y, cx, cy);
                        (
                            round2_clamp_pct(ax / slide_cx * 100.0),
                            round2_clamp_pct(ay / slide_cy * 100.0),
                            round2_clamp_pct(aw / slide_cx * 100.0),
                            round2_clamp_pct(ah / slide_cy * 100.0),
                        )
                    } else {
                        (6.0, 20.0, 88.0, 64.0)
                    };
                let id = format!("e{}", *next_id);
                *next_id += 1;
                elements.push(PptxElement {
                    id,
                    kind: "table".to_string(),
                    x_pct,
                    y_pct,
                    w_pct,
                    h_pct,
                    fill_color: None,
                    border_color: None,
                    paragraphs: None,
                    table_rows: Some(table_rows),
                    image_data_url: None,
                });
            }
            "p:pic" => {
                let sppr_xml = find_element(inner, "p:spPr")
                    .map(|(_, s, _)| s)
                    .unwrap_or("");
                let Some((x, y, cx, cy)) = extract_xfrm_emu(sppr_xml) else {
                    continue;
                };
                let rid = find_open_tag(inner, "a:blip")
                    .and_then(|(s, e, _)| extract_attr(&inner[s..e], "r:embed"))
                    .map(xml_unescape);
                let data_url = if let Some(rid) = rid {
                    if let Some(target_path) = slide_rels.get(&rid) {
                        read_zip_image_data_url(
                            archive,
                            target_path,
                            cumulative_bytes,
                            images_loaded,
                        )?
                    } else {
                        None
                    }
                } else {
                    None
                };
                let Some(data_url) = data_url else {
                    continue;
                };
                let (ax, ay, aw, ah) = transform.apply_rect(x, y, cx, cy);
                let id = format!("e{}", *next_id);
                *next_id += 1;
                elements.push(PptxElement {
                    id,
                    kind: "image".to_string(),
                    x_pct: round2_clamp_pct(ax / slide_cx * 100.0),
                    y_pct: round2_clamp_pct(ay / slide_cy * 100.0),
                    w_pct: round2_clamp_pct(aw / slide_cx * 100.0),
                    h_pct: round2_clamp_pct(ah / slide_cy * 100.0),
                    fill_color: None,
                    border_color: None,
                    paragraphs: None,
                    table_rows: None,
                    image_data_url: Some(data_url),
                });
            }
            "p:grpSp" => {
                let mut child_transform = transform;
                if let Some((_, grp_sppr, _)) = find_element(inner, "p:grpSpPr") {
                    if let Some((_, xfrm_inner, _)) = find_element(grp_sppr, "a:xfrm") {
                        let off = find_open_tag(xfrm_inner, "a:off").and_then(|(s, e, _)| {
                            Some((
                                extract_attr(&xfrm_inner[s..e], "x")?.parse::<f64>().ok()?,
                                extract_attr(&xfrm_inner[s..e], "y")?.parse::<f64>().ok()?,
                            ))
                        });
                        let ext = find_open_tag(xfrm_inner, "a:ext").and_then(|(s, e, _)| {
                            Some((
                                extract_attr(&xfrm_inner[s..e], "cx")?.parse::<f64>().ok()?,
                                extract_attr(&xfrm_inner[s..e], "cy")?.parse::<f64>().ok()?,
                            ))
                        });
                        let ch_off =
                            find_open_tag(xfrm_inner, "a:chOff").and_then(|(s, e, _)| {
                                Some((
                                    extract_attr(&xfrm_inner[s..e], "x")?.parse::<f64>().ok()?,
                                    extract_attr(&xfrm_inner[s..e], "y")?.parse::<f64>().ok()?,
                                ))
                            });
                        let ch_ext =
                            find_open_tag(xfrm_inner, "a:chExt").and_then(|(s, e, _)| {
                                Some((
                                    extract_attr(&xfrm_inner[s..e], "cx")?.parse::<f64>().ok()?,
                                    extract_attr(&xfrm_inner[s..e], "cy")?.parse::<f64>().ok()?,
                                ))
                            });
                        if let (Some((gx, gy)), Some((gcx, gcy)), Some((cx0, cy0)), Some((ccx, ccy))) =
                            (off, ext, ch_off, ch_ext)
                        {
                            if ccx > 0.0 && ccy > 0.0 {
                                let sx = gcx / ccx;
                                let sy = gcy / ccy;
                                child_transform = EmuTransform {
                                    scale_x: transform.scale_x * sx,
                                    scale_y: transform.scale_y * sy,
                                    offset_x: transform.offset_x + (gx - cx0 * sx) * transform.scale_x,
                                    offset_y: transform.offset_y + (gy - cy0 * sy) * transform.scale_y,
                                };
                            }
                        }
                    }
                }
                parse_pptx_sp_tree_children(
                    inner,
                    slide_cx,
                    slide_cy,
                    child_transform,
                    slide_rels,
                    archive,
                    cumulative_bytes,
                    images_loaded,
                    elements,
                    plain_lines,
                    next_id,
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn slide_rels_path_for(slide_path: &str) -> (String, String) {
    let norm = slide_path.trim_start_matches('/').replace('\\', "/");
    if let Some((dir, file)) = norm.rsplit_once('/') {
        (format!("{dir}/_rels/{file}.rels"), dir.to_string())
    } else {
        (format!("_rels/{norm}.rels"), String::new())
    }
}

fn collect_numeric_fallback_slides<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
) -> Vec<String> {
    let mut numbered: Vec<(u32, String)> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            let name = entry.name().replace('\\', "/");
            let lower = name.to_ascii_lowercase();
            if let Some(rest) = lower.strip_prefix("ppt/slides/slide") {
                if let Some(num_str) = rest.strip_suffix(".xml") {
                    if let Ok(n) = num_str.parse::<u32>() {
                        numbered.push((n, name));
                    }
                }
            }
        }
    }
    numbered.sort_by_key(|(n, _)| *n);
    numbered.into_iter().map(|(_, name)| name).collect()
}

pub fn parse_pptx_bytes(bytes: &[u8]) -> Result<PptxPreview, String> {
    let mut archive =
        ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("无法打开 PPTX 压缩包: {e}"))?;
    let mut cumulative_bytes: u64 = 0;
    let mut images_loaded: usize = 0;

    let pres_xml = read_zip_entry_text_bounded(
        &mut archive,
        "ppt/presentation.xml",
        &mut cumulative_bytes,
    )?;
    let pres_rels_xml = read_zip_entry_text_bounded(
        &mut archive,
        "ppt/_rels/presentation.xml.rels",
        &mut cumulative_bytes,
    )?;
    let pres_rels = pres_rels_xml
        .as_deref()
        .map(|xml| parse_rels_map(xml, "ppt"))
        .unwrap_or_default();

    // 默认 16:9 宽屏 (13.333 in x 7.5 in)
    let mut slide_cx: f64 = 12_192_000.0;
    let mut slide_cy: f64 = 6_858_000.0;
    let mut slide_paths: Vec<String> = Vec::new();

    if let Some(ref pxml) = pres_xml {
        if let Some((s, e, _)) = find_open_tag(pxml, "p:sldSz") {
            let tag = &pxml[s..e];
            if let (Some(cx), Some(cy)) = (
                extract_attr(tag, "cx").and_then(|v| v.parse::<f64>().ok()),
                extract_attr(tag, "cy").and_then(|v| v.parse::<f64>().ok()),
            ) {
                if cx > 0.0 && cy > 0.0 {
                    slide_cx = cx;
                    slide_cy = cy;
                }
            }
        }
        let mut rest = pxml.as_str();
        while let Some((s, e, _)) = find_open_tag(rest, "p:sldId") {
            let tag = &rest[s..e];
            if let Some(rid) = extract_attr(tag, "r:id").or_else(|| extract_attr(tag, "id")) {
                if let Some(target) = pres_rels.get(&xml_unescape(rid)) {
                    slide_paths.push(target.clone());
                }
            }
            rest = &rest[e..];
        }
    }

    if slide_paths.is_empty() {
        slide_paths = collect_numeric_fallback_slides(&mut archive);
    }

    let total_slides = slide_paths.len();
    let truncated = total_slides > MAX_PPTX_SLIDES;
    let mut slides = Vec::new();

    for (idx, slide_path) in slide_paths.into_iter().take(MAX_PPTX_SLIDES).enumerate() {
        let Some(slide_xml) =
            read_zip_entry_text_bounded(&mut archive, &slide_path, &mut cumulative_bytes)?
        else {
            continue;
        };
        let (rels_path, base_dir) = slide_rels_path_for(&slide_path);
        let slide_rels_xml =
            read_zip_entry_text_bounded(&mut archive, &rels_path, &mut cumulative_bytes)?;
        let slide_rels = slide_rels_xml
            .as_deref()
            .map(|xml| parse_rels_map(xml, &base_dir))
            .unwrap_or_default();

        let bg_color = find_element(&slide_xml, "p:bg").and_then(|(_, bg_inner, _)| {
            find_element(bg_inner, "a:solidFill")
                .and_then(|(_, sf, _)| extract_srgb_color(sf))
                .or_else(|| extract_srgb_color(bg_inner))
        });

        let mut elements = Vec::new();
        let mut plain_lines = Vec::new();
        let mut next_id: usize = 1;

        if let Some((_, sp_tree, _)) = find_element(&slide_xml, "p:spTree") {
            parse_pptx_sp_tree_children(
                sp_tree,
                slide_cx,
                slide_cy,
                EmuTransform::identity(),
                &slide_rels,
                &mut archive,
                &mut cumulative_bytes,
                &mut images_loaded,
                &mut elements,
                &mut plain_lines,
                &mut next_id,
            )?;
        }

        slides.push(PptxSlide {
            index: idx + 1,
            bg_color,
            elements,
            plain_text: plain_lines.join("\n"),
        });
    }

    let width_in = ((slide_cx / EMU_PER_INCH) * 1000.0).round() / 1000.0;
    let height_in = ((slide_cy / EMU_PER_INCH) * 1000.0).round() / 1000.0;

    Ok(PptxPreview {
        width_in,
        height_in,
        slide_count: total_slides,
        slides,
        truncated,
    })
}

// =========================================================================
// 统一入口与 REST 路由处理器
// =========================================================================

pub fn parse_office_bytes(
    ext: &str,
    bytes: &[u8],
    file_path: String,
    file_name: String,
    modified_ms: u64,
) -> Result<OfficePreviewPayload, String> {
    let kind = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let file_size_bytes = bytes.len() as u64;
    match kind.as_str() {
        "docx" => {
            let docx = parse_docx_bytes(bytes)?;
            Ok(OfficePreviewPayload {
                kind,
                file_path,
                file_name,
                file_size_bytes,
                modified_ms,
                docx: Some(docx),
                pptx: None,
                xlsx: None,
            })
        }
        "pptx" => {
            let pptx = parse_pptx_bytes(bytes)?;
            Ok(OfficePreviewPayload {
                kind,
                file_path,
                file_name,
                file_size_bytes,
                modified_ms,
                docx: None,
                pptx: Some(pptx),
                xlsx: None,
            })
        }
        "xlsx" => {
            let wb = parse_xlsx_bytes(bytes)?;
            if wb.sheets.len() > MAX_XLSX_SHEETS {
                return Err(format!(
                    "工作表数量超过 {MAX_XLSX_SHEETS} 上限，已拒绝解析"
                ));
            }
            let sheets: Vec<XlsxSheetPreview> = wb
                .sheets
                .into_iter()
                .map(|s| {
                    let mut iter = s.rows.into_iter();
                    let headers = iter.next().unwrap_or_default();
                    let rows: Vec<Vec<String>> = iter.collect();
                    XlsxSheetPreview {
                        name: s.name,
                        headers,
                        rows,
                        truncated: s.truncated,
                        total_rows: s.row_count,
                        total_cols: s.col_count,
                    }
                })
                .collect();
            let xlsx = XlsxPreview {
                sheet_count: sheets.len(),
                sheets,
            };
            Ok(OfficePreviewPayload {
                kind,
                file_path,
                file_name,
                file_size_bytes,
                modified_ms,
                docx: None,
                pptx: None,
                xlsx: Some(xlsx),
            })
        }
        _ => Err(format!("不支持的 Office 文档格式: {ext}")),
    }
}

pub fn parse_office_file(path: &Path) -> Result<OfficePreviewPayload, String> {
    let ext = office_ext_of(path).ok_or_else(|| "仅支持 .docx / .pptx / .xlsx 文件".to_string())?;
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取文件元信息: {e}"))?;
    if !meta.is_file() {
        return Err("目标路径不是普通文件".to_string());
    }
    if meta.len() > MAX_OFFICE_FILE_BYTES {
        return Err("Office 文件体积超过 64 MB 上限，已拒绝解析".to_string());
    }
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let bytes = std::fs::read(path).map_err(|e| format!("读取 Office 文件失败: {e}"))?;
    let file_path = display_path_string(path);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("document")
        .to_string();
    parse_office_bytes(ext, &bytes, file_path, file_name, modified_ms)
}

fn open_office_file_in_os(canonical: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let open_path = display_path_string(canonical);
        std::process::Command::new("explorer.exe")
            .arg(&open_path)
            .spawn()
            .map_err(|e| format!("启动系统默认程序打开文件失败: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(canonical)
            .spawn()
            .map_err(|e| format!("启动系统默认程序打开文件失败: {e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(canonical)
            .spawn()
            .map_err(|e| format!("启动系统默认程序打开文件失败: {e}"))?;
        Ok(())
    }
}

fn extract_request_file_path(body: &Value) -> String {
    body.get("filePath")
        .or_else(|| body.get("file_path"))
        .or_else(|| body.get("path"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string()
}

/// `POST /v1/office/live-preview` — 按白名单解析 `.docx` / `.pptx` / `.xlsx` 返回结构化实时预览数据
pub async fn office_live_preview_post(Json(body): Json<Value>) -> Response {
    let file_path = extract_request_file_path(&body);
    if file_path.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请提供文件路径 filePath").into_response();
    }
    let Some(canonical) = is_allowlisted_office_path(&file_path) else {
        return api_err(
            StatusCode::FORBIDDEN,
            "该文件不在 Office 实时预览白名单中或格式不受支持",
        )
        .into_response();
    };
    match tokio::task::spawn_blocking(move || parse_office_file(&canonical)).await {
        Ok(Ok(preview)) => Json(json!({ "ok": true, "preview": preview })).into_response(),
        Ok(Err(msg)) => api_err(StatusCode::BAD_REQUEST, &msg).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response(),
    }
}

/// `POST /v1/office/live-preview/open` — 按白名单使用宿主系统默认应用打开 Office 文件
pub async fn office_live_preview_open_post(Json(body): Json<Value>) -> Response {
    let file_path = extract_request_file_path(&body);
    if file_path.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请提供文件路径 filePath").into_response();
    }
    let Some(canonical) = is_allowlisted_office_path(&file_path) else {
        return api_err(
            StatusCode::FORBIDDEN,
            "该文件不在 Office 实时预览白名单中或格式不受支持",
        )
        .into_response();
    };
    match tokio::task::spawn_blocking(move || open_office_file_in_os(&canonical)).await {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(msg)) => api_err(StatusCode::INTERNAL_SERVER_ERROR, &msg).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::xlsx_engine::{build_xlsx_workbook, XlsxCell, XlsxSheet};
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, data) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(data).unwrap();
            }
            zw.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn parse_synthetic_docx_headings_runs_tracked_changes_table_and_image() {
        let doc_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/><w:jc w:val="center"/></w:pPr>
      <w:r><w:t>CBCT Research &amp; Analysis</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>1. Methods</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r>
        <w:rPr><w:b/><w:i/><w:u w:val="single"/><w:strike/><w:color w:val="1a2b3c"/></w:rPr>
        <w:t>Styled &lt;run&gt;&#x2014;</w:t>
      </w:r>
      <w:ins w:id="1"><w:r><w:t>added</w:t></w:r></w:ins>
      <w:del w:id="2"><w:r><w:delText>removed</w:delText></w:r></w:del>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Model</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>DSC</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Ours</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>0.942</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r>
    </w:p>
  </w:body>
</w:document>"#;

        let rels_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig1.png"/>
</Relationships>"#;

        let fake_png: &[u8] = b"\x89PNG\r\n\x1a\nfake-png-payload";
        let bytes = build_zip(&[
            ("word/document.xml", doc_xml.as_bytes()),
            ("word/_rels/document.xml.rels", rels_xml.as_bytes()),
            ("word/media/fig1.png", fake_png),
        ]);

        let preview = parse_docx_bytes(&bytes).expect("docx should parse");
        assert!(!preview.truncated);
        assert_eq!(preview.blocks.len(), 5);

        assert_eq!(preview.blocks[0].kind, "heading");
        assert_eq!(preview.blocks[0].level, Some(1));
        assert_eq!(preview.blocks[0].align.as_deref(), Some("center"));
        assert_eq!(preview.blocks[0].text, "CBCT Research & Analysis");

        assert_eq!(preview.blocks[1].kind, "heading");
        assert_eq!(preview.blocks[1].level, Some(2));
        assert_eq!(preview.blocks[1].text, "1. Methods");

        assert_eq!(preview.blocks[2].kind, "paragraph");
        assert_eq!(preview.blocks[2].list_kind.as_deref(), Some("bullet"));
        let runs = preview.blocks[2].runs.as_ref().unwrap();
        assert_eq!(runs.len(), 3);
        assert_eq!(runs[0].text, "Styled <run>\u{2014}");
        assert_eq!(runs[0].bold, Some(true));
        assert_eq!(runs[0].italic, Some(true));
        assert_eq!(runs[0].underline, Some(true));
        assert_eq!(runs[0].strike, Some(true));
        assert_eq!(runs[0].color.as_deref(), Some("#1A2B3C"));
        assert_eq!(runs[1].text, "added");
        assert_eq!(runs[1].ins, Some(true));
        assert_eq!(runs[2].text, "removed");
        assert_eq!(runs[2].del, Some(true));

        assert_eq!(preview.blocks[3].kind, "table");
        assert_eq!(
            preview.blocks[3].rows.as_ref().unwrap(),
            &vec![
                vec!["Model".to_string(), "DSC".to_string()],
                vec!["Ours".to_string(), "0.942".to_string()],
            ]
        );

        assert_eq!(preview.blocks[4].kind, "image");
        let url = preview.blocks[4].image_data_url.as_deref().unwrap();
        assert!(url.starts_with("data:image/png;base64,"));
    }

    #[test]
    fn parse_synthetic_pptx_rels_order_geometry_text_table_and_image() {
        let pres_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rIdS2"/>
    <p:sldId id="257" r:id="rIdS1"/>
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>"#;

        let pres_rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdS1" Target="slides/slide1.xml"/>
  <Relationship Id="rIdS2" Target="slides/slide2.xml"/>
</Relationships>"#;

        let slide2_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:sp>
        <p:spPr>
          <a:xfrm><a:off x="1219200" y="685800"/><a:ext cx="9753600" cy="1371600"/></a:xfrm>
          <a:solidFill><a:srgbClr val="1E293B"/></a:solidFill>
          <a:ln><a:solidFill><a:srgbClr val="38BDF8"/></a:solidFill></a:ln>
        </p:spPr>
        <p:txBody>
          <a:p>
            <a:pPr algn="ctr"><a:buChar char="•"/></a:pPr>
            <a:r>
              <a:rPr sz="2400" b="1" i="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr>
              <a:t>First Ordered Slide</a:t>
            </a:r>
          </a:p>
        </p:txBody>
      </p:sp>
      <p:graphicFrame>
        <p:xfrm><a:off x="1219200" y="2743200"/><a:ext cx="6096000" cy="2057400"/></p:xfrm>
        <a:graphic><a:graphicData>
          <a:tbl>
            <a:tr>
              <a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc>
              <a:tc><a:txBody><a:p><a:r><a:t>Score</a:t></a:r></a:p></a:txBody></a:tc>
            </a:tr>
          </a:tbl>
        </a:graphicData></a:graphic>
      </p:graphicFrame>
      <p:pic>
        <p:blipFill><a:blip r:embed="rIdPic1"/></p:blipFill>
        <p:spPr><a:xfrm><a:off x="7924800" y="2743200"/><a:ext cx="3048000" cy="2057400"/></a:xfrm></p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
</p:sld>"#;

        let slide2_rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdPic1" Target="../media/chart.png"/>
</Relationships>"#;

        let slide1_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="1371600"/></a:xfrm></p:spPr>
      <p:txBody><a:p><a:r><a:t>Second Ordered Slide</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>"#;

        let bytes = build_zip(&[
            ("ppt/presentation.xml", pres_xml.as_bytes()),
            ("ppt/_rels/presentation.xml.rels", pres_rels.as_bytes()),
            ("ppt/slides/slide1.xml", slide1_xml.as_bytes()),
            ("ppt/slides/slide2.xml", slide2_xml.as_bytes()),
            ("ppt/slides/_rels/slide2.xml.rels", slide2_rels.as_bytes()),
            ("ppt/media/chart.png", b"\x89PNG\r\n\x1a\nchart"),
        ]);

        let preview = parse_pptx_bytes(&bytes).expect("pptx should parse");
        assert!((preview.width_in - 13.333).abs() < 0.01);
        assert!((preview.height_in - 7.5).abs() < 0.01);
        assert_eq!(preview.slide_count, 2);
        assert!(!preview.truncated);

        // 验证按 presentation.xml 的 sldId 顺序（slide2 在前，slide1 在后）
        let s1 = &preview.slides[0];
        assert_eq!(s1.index, 1);
        assert_eq!(s1.bg_color.as_deref(), Some("#0F172A"));
        assert!(s1.plain_text.contains("First Ordered Slide"));
        assert_eq!(s1.elements.len(), 3);

        let shape = &s1.elements[0];
        assert_eq!(shape.kind, "shape");
        assert!((shape.x_pct - 10.0).abs() < 0.1);
        assert!((shape.y_pct - 10.0).abs() < 0.1);
        assert!((shape.w_pct - 80.0).abs() < 0.1);
        assert!((shape.h_pct - 20.0).abs() < 0.1);
        assert_eq!(shape.fill_color.as_deref(), Some("#1E293B"));
        assert_eq!(shape.border_color.as_deref(), Some("#38BDF8"));
        let p = &shape.paragraphs.as_ref().unwrap()[0];
        assert_eq!(p.align.as_deref(), Some("center"));
        assert_eq!(p.bullet, Some(true));
        assert_eq!(p.runs[0].font_size_pt, Some(24.0));
        assert_eq!(p.runs[0].bold, Some(true));
        assert_eq!(p.runs[0].italic, Some(true));
        assert_eq!(p.runs[0].color.as_deref(), Some("#FFFFFF"));

        assert_eq!(s1.elements[1].kind, "table");
        assert_eq!(
            s1.elements[1].table_rows.as_ref().unwrap(),
            &vec![vec!["Metric".to_string(), "Score".to_string()]]
        );

        assert_eq!(s1.elements[2].kind, "image");
        assert!(s1.elements[2]
            .image_data_url
            .as_deref()
            .unwrap()
            .starts_with("data:image/png;base64,"));

        assert!(preview.slides[1].plain_text.contains("Second Ordered Slide"));
    }

    #[test]
    fn parse_xlsx_preview_roundtrip() {
        let sheets = vec![XlsxSheet {
            name: "Metrics".to_string(),
            headers: vec!["Run".to_string(), "Loss".to_string()],
            rows: vec![
                vec![XlsxCell::Text("exp-1".into()), XlsxCell::Number(0.125)],
                vec![
                    XlsxCell::Text("mean".into()),
                    XlsxCell::Formula {
                        expr: "AVERAGE(B2:B2)".into(),
                        cached: 0.125,
                    },
                ],
            ],
        }];
        let bytes = build_xlsx_workbook(&sheets).expect("build xlsx");
        let payload = parse_office_bytes(
            "xlsx",
            &bytes,
            "E:\\tmp\\metrics.xlsx".into(),
            "metrics.xlsx".into(),
            123456,
        )
        .expect("parse xlsx preview");
        assert_eq!(payload.kind, "xlsx");
        let xlsx = payload.xlsx.expect("xlsx section present");
        assert_eq!(xlsx.sheet_count, 1);
        assert_eq!(xlsx.sheets[0].name, "Metrics");
        assert_eq!(xlsx.sheets[0].headers, vec!["Run", "Loss"]);
        assert_eq!(xlsx.sheets[0].rows[0], vec!["exp-1", "0.125"]);
        assert_eq!(xlsx.sheets[0].total_rows, 3);
        assert_eq!(xlsx.sheets[0].total_cols, 2);
    }

    #[test]
    fn zip_bomb_and_slide_cap_guards_are_enforced() {
        // 1) 单 XML 条目超过 16 MB -> 拒绝
        let huge = vec![b'A'; (MAX_OFFICE_ENTRY_BYTES as usize) + 4096];
        let bomb_docx = build_zip(&[("word/document.xml", &huge)]);
        let err = parse_docx_bytes(&bomb_docx).expect_err("zip bomb must be rejected");
        assert!(err.contains("16 MB"));

        // 2) 超过 60 页 PPT -> 截断至 60 页且标记 truncated
        let slide_body = br#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Hi</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
        let mut owned_names = Vec::new();
        for i in 1..=65 {
            owned_names.push(format!("ppt/slides/slide{i}.xml"));
        }
        let entries: Vec<(&str, &[u8])> = owned_names
            .iter()
            .map(|n| (n.as_str(), slide_body.as_slice()))
            .collect();
        let many_slides_pptx = build_zip(&entries);
        let parsed = parse_pptx_bytes(&many_slides_pptx).expect("pptx should parse with cap");
        assert_eq!(parsed.slide_count, 65);
        assert_eq!(parsed.slides.len(), MAX_PPTX_SLIDES);
        assert!(parsed.truncated);

        // 3) 内嵌图片 > 512 KB -> 安全跳过而不报错
        let big_img = vec![0xFFu8; (MAX_EMBEDDED_IMAGE_BYTES as usize) + 1024];
        let doc_xml = br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body><w:p><w:r><w:t>Keep text</w:t><w:drawing><a:blip r:embed="rIdBig"/></w:drawing></w:r></w:p></w:body></w:document>"#;
        let rels_xml = br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdBig" Target="media/big.png"/></Relationships>"#;
        let big_img_docx = build_zip(&[
            ("word/document.xml", doc_xml),
            ("word/_rels/document.xml.rels", rels_xml),
            ("word/media/big.png", &big_img),
        ]);
        let parsed_doc = parse_docx_bytes(&big_img_docx).expect("oversized image should be skipped");
        assert_eq!(parsed_doc.blocks.len(), 1);
        assert_eq!(parsed_doc.blocks[0].kind, "paragraph");
    }

    #[test]
    fn allowlist_and_revision_counter_enforcement() {
        let dir = std::env::temp_dir().join(format!(
            "readx_office_preview_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let docx_path = dir.join("sample.docx");
        let txt_path = dir.join("note.txt");
        let doc_bytes = build_zip(&[(
            "word/document.xml",
            br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>"#,
        )]);
        std::fs::write(&docx_path, &doc_bytes).unwrap();
        std::fs::write(&txt_path, b"plain text").unwrap();

        // 未注册前禁止访问
        assert!(is_allowlisted_office_path(&docx_path.to_string_lossy()).is_none());
        // 非 Office 后缀拒绝注册
        assert!(register_office_preview_path(&txt_path).is_none());

        // 注册后允许访问并支持版本号递增
        let canon = register_office_preview_path(&docx_path).expect("docx should register");
        assert!(is_allowlisted_office_path(&docx_path.to_string_lossy()).is_some());
        assert!(is_allowlisted_office_path(&display_path_string(&canon)).is_some());
        let r1 = next_office_preview_revision(&canon);
        let r2 = next_office_preview_revision(&canon);
        assert_eq!(r2, r1 + 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
