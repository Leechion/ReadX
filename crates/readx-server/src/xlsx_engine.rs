//! 原生 Rust `.xlsx` OOXML 读写与科研公式导出引擎。
//! 参考 GenOffice (Apache-2.0) `apps/sheets/native/xlsx-engine` 的架构设计，
//! 零新增第三方 crate 依赖（复用 workspace 已有 `zip` + `serde_json` + `base64`）：
//! - `build_xlsx_workbook`: 生成标准多 Sheet `.xlsx`（含表头样式、列宽、真实 Excel `<f>` 公式与预计算 `<v>` 缓存值）
//! - `parse_xlsx_bytes`: 解析论文 Supplementary `.xlsx` 数据表（sharedStrings + inlineStr + 数值 + 公式缓存）并输出结构化 JSON 与 Markdown
//! - 提供实验日志一键导出 `.xlsx`（`GET /v1/workbench/experiment-logs/export.xlsx`）与通用 `.xlsx` 解析接口（`POST /v1/xlsx/parse`）

use crate::routes::experiment_logs::{list_experiments_internal, ListQuery};
use crate::state::{api_err, AppState};
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{Cursor, Read, Write};
use std::sync::Arc;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const MAX_XLSX_ENTRY_BYTES: u64 = 16 * 1024 * 1024; // 单条目最大解压 16 MB
const MAX_XLSX_TOTAL_BYTES: u64 = 64 * 1024 * 1024; // 归档累计最大解压 64 MB
const MAX_XLSX_SHEETS: usize = 32; // 最大工作表数量
const MAX_XLSX_ROWS: usize = 500;
const MAX_XLSX_COLS: usize = 64;

#[derive(Debug, Clone)]
pub enum XlsxCell {
    Empty,
    Text(String),
    Number(f64),
    /// 真实 Excel 公式（不含前导 `=`）+ 预计算缓存值（保证无需打开 Excel 重算即可直接读取）
    Formula {
        expr: String,
        cached: f64,
    },
}

#[derive(Debug, Clone)]
pub struct XlsxSheet {
    pub name: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<XlsxCell>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedXlsxSheet {
    pub name: String,
    pub rows: Vec<Vec<String>>,
    pub row_count: usize,
    pub col_count: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedXlsxWorkbook {
    pub sheets: Vec<ParsedXlsxSheet>,
    pub markdown: String,
}

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_control() && c != '\n' && c != '\r' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

/// 单遍 XML 实体反转义，支持标准命名实体与十进制/十六进制数值实体（如 `&#10;`、`&#xA;`、`&#160;`）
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

/// 清理单个 Excel 工作表名：剔除非法符号与控制字符、去除首尾单引号与空白，并截断至 31 字符
fn sanitize_sheet_name(raw: &str, fallback: &str) -> String {
    let strip_invalid = |input: &str| -> String {
        let filtered: String = input
            .chars()
            .filter(|c| !c.is_control() && !matches!(c, '\\' | '/' | '?' | '*' | '[' | ']' | ':'))
            .collect();
        let trimmed = filtered.trim_matches(|c: char| c.is_whitespace() || c == '\'');
        let truncated: String = trimmed.chars().take(31).collect();
        truncated
            .trim_matches(|c: char| c.is_whitespace() || c == '\'')
            .to_string()
    };

    let cleaned = strip_invalid(raw);
    if cleaned.is_empty() {
        let fb = strip_invalid(fallback);
        if fb.is_empty() {
            "Sheet".to_string()
        } else {
            fb
        }
    } else {
        cleaned
    }
}

/// 在 31 字符截断后执行大小写不敏感的工作表名去重
fn deduplicate_sheet_name(base: &str, used_lower: &mut HashSet<String>) -> String {
    let base_low = base.to_lowercase();
    if used_lower.insert(base_low) {
        return base.to_string();
    }
    for n in 2usize.. {
        let suffix = format!(" ({n})");
        let suffix_len = suffix.chars().count();
        let max_prefix = 31usize.saturating_sub(suffix_len);
        let prefix: String = base
            .chars()
            .take(max_prefix)
            .collect::<String>()
            .trim_end_matches(|c: char| c.is_whitespace() || c == '\'')
            .to_string();
        let candidate = if prefix.is_empty() {
            format!("Sheet{n}")
        } else {
            format!("{prefix}{suffix}")
        };
        let cand_clean = candidate
            .trim_matches(|c: char| c.is_whitespace() || c == '\'')
            .to_string();
        if used_lower.insert(cand_clean.to_lowercase()) {
            return cand_clean;
        }
    }
    unreachable!()
}

/// 0-indexed 列号转为 Excel 列字母（0 -> A, 25 -> Z, 26 -> AA, 16383 -> XFD）
pub fn col_to_letter(mut col: usize) -> String {
    let mut chars = Vec::new();
    loop {
        chars.push((b'A' + (col % 26) as u8) as char);
        if col < 26 {
            break;
        }
        col = col / 26 - 1;
    }
    chars.into_iter().rev().collect()
}

/// Excel 列字母转为 0-indexed 列号；限制最长 3 个字母（Excel 上限 `XFD` = 16383）并使用 checked 算术防溢出
fn letter_to_col(letters: &str) -> Option<usize> {
    if letters.is_empty() || letters.len() > 3 {
        return None;
    }
    let mut idx = 0usize;
    for b in letters.bytes() {
        let digit = if b.is_ascii_uppercase() {
            (b - b'A' + 1) as usize
        } else if b.is_ascii_lowercase() {
            (b - b'a' + 1) as usize
        } else {
            return None;
        };
        idx = idx.checked_mul(26)?.checked_add(digit)?;
    }
    let col = idx.checked_sub(1)?;
    if col > 16_383 {
        return None;
    }
    Some(col)
}

fn write_inline_t(text: &str) -> String {
    let escaped = xml_escape(text);
    let needs_preserve = text.starts_with(|c: char| c.is_whitespace())
        || text.ends_with(|c: char| c.is_whitespace())
        || text.contains('\n')
        || text.contains('\t');
    if needs_preserve {
        format!(r#"<t xml:space="preserve">{escaped}</t>"#)
    } else {
        format!("<t>{escaped}</t>")
    }
}

fn build_sheet_xml(sheet: &XlsxSheet) -> String {
    let col_count = sheet
        .headers
        .len()
        .max(sheet.rows.iter().map(|r| r.len()).max().unwrap_or(0))
        .max(1);

    let mut col_widths = vec![12.0f64; col_count];
    for (c, h) in sheet.headers.iter().enumerate() {
        let w = (h.chars().count() as f64 * 1.6 + 4.0).clamp(12.0, 42.0);
        if w > col_widths[c] {
            col_widths[c] = w;
        }
    }
    for row in &sheet.rows {
        for (c, cell) in row.iter().enumerate() {
            if c >= col_widths.len() {
                continue;
            }
            let len = match cell {
                XlsxCell::Empty => 0,
                XlsxCell::Text(t) => t.chars().count().min(48),
                XlsxCell::Number(_) | XlsxCell::Formula { .. } => 12,
            };
            let w = (len as f64 * 1.25 + 3.0).clamp(10.0, 48.0);
            if w > col_widths[c] {
                col_widths[c] = w;
            }
        }
    }

    let mut xml = String::with_capacity(4096);
    xml.push_str(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<cols>"#,
    );
    for (idx, w) in col_widths.iter().enumerate() {
        let col_num = idx + 1;
        xml.push_str(&format!(
            r#"<col min="{col_num}" max="{col_num}" width="{w:.1}" customWidth="1"/>"#
        ));
    }
    xml.push_str("</cols><sheetData>");

    // Row 1: Header (style s="1")
    xml.push_str(r#"<row r="1">"#);
    for (c, h) in sheet.headers.iter().enumerate() {
        let cell_ref = format!("{}1", col_to_letter(c));
        xml.push_str(&format!(
            r#"<c r="{cell_ref}" t="inlineStr" s="1"><is>{}</is></c>"#,
            write_inline_t(h)
        ));
    }
    xml.push_str("</row>");

    // Data rows (Row 2+)
    for (r_idx, row) in sheet.rows.iter().enumerate() {
        let row_num = r_idx + 2;
        xml.push_str(&format!(r#"<row r="{row_num}">"#));
        for (c, cell) in row.iter().enumerate() {
            let cell_ref = format!("{}{}", col_to_letter(c), row_num);
            match cell {
                XlsxCell::Empty => {}
                XlsxCell::Text(t) => {
                    xml.push_str(&format!(
                        r#"<c r="{cell_ref}" t="inlineStr"><is>{}</is></c>"#,
                        write_inline_t(t)
                    ));
                }
                XlsxCell::Number(n) => {
                    if n.is_finite() {
                        xml.push_str(&format!(r#"<c r="{cell_ref}"><v>{n}</v></c>"#));
                    }
                }
                XlsxCell::Formula { expr, cached } => {
                    let cached_val = if cached.is_finite() { *cached } else { 0.0 };
                    xml.push_str(&format!(
                        r#"<c r="{cell_ref}" s="2"><f>{}</f><v>{cached_val:.4}</v></c>"#,
                        xml_escape(expr)
                    ));
                }
            }
        }
        xml.push_str("</row>");
    }

    xml.push_str("</sheetData></worksheet>");
    xml
}

/// 生成标准 `.xlsx` 二进制字节流
pub fn build_xlsx_workbook(sheets: &[XlsxSheet]) -> Result<Vec<u8>, String> {
    if sheets.is_empty() {
        return Err("工作簿至少需要 1 个工作表".to_string());
    }
    let mut buf = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        // [Content_Types].xml
        let mut content_types = String::from(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>"#,
        );
        for i in 1..=sheets.len() {
            content_types.push_str(&format!(
                r#"<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>"#
            ));
        }
        content_types.push_str("</Types>");
        zip.start_file("[Content_Types].xml", opts)
            .map_err(|e| e.to_string())?;
        zip.write_all(content_types.as_bytes())
            .map_err(|e| e.to_string())?;

        // _rels/.rels
        let root_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;
        zip.start_file("_rels/.rels", opts)
            .map_err(|e| e.to_string())?;
        zip.write_all(root_rels.as_bytes())
            .map_err(|e| e.to_string())?;

        // xl/styles.xml (s=0 default, s=1 header bold+fill, s=2 formula bold+light fill)
        let styles_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2">
  <font><sz val="11"/><name val="Calibri"/></font>
  <font><b/><sz val="11"/><name val="Calibri"/></font>
</fonts>
<fills count="4">
  <fill><patternFill patternType="none"/></fill>
  <fill><patternFill patternType="gray125"/></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFE8F0EC"/></patternFill></fill>
  <fill><patternFill patternType="solid"><fgColor rgb="FFF4F6FA"/></patternFill></fill>
</fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3">
  <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
  <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
  <xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
</cellXfs>
</styleSheet>"#;
        zip.start_file("xl/styles.xml", opts)
            .map_err(|e| e.to_string())?;
        zip.write_all(styles_xml.as_bytes())
            .map_err(|e| e.to_string())?;

        // xl/workbook.xml & xl/_rels/workbook.xml.rels
        let mut wb_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>"#,
        );
        let mut wb_rels = String::from(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>"#,
        );
        let mut used_names: HashSet<String> = HashSet::new();
        for (idx, sheet) in sheets.iter().enumerate() {
            let id = idx + 1;
            let sanitized = sanitize_sheet_name(&sheet.name, &format!("Sheet{id}"));
            let safe_name = deduplicate_sheet_name(&sanitized, &mut used_names);
            wb_xml.push_str(&format!(
                r#"<sheet name="{}" sheetId="{id}" r:id="rId{id}"/>"#,
                xml_escape(&safe_name)
            ));
            wb_rels.push_str(&format!(
                r#"<Relationship Id="rId{id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{id}.xml"/>"#
            ));
        }
        wb_xml.push_str("</sheets></workbook>");
        wb_rels.push_str("</Relationships>");

        zip.start_file("xl/workbook.xml", opts)
            .map_err(|e| e.to_string())?;
        zip.write_all(wb_xml.as_bytes()).map_err(|e| e.to_string())?;

        zip.start_file("xl/_rels/workbook.xml.rels", opts)
            .map_err(|e| e.to_string())?;
        zip.write_all(wb_rels.as_bytes())
            .map_err(|e| e.to_string())?;

        for (idx, sheet) in sheets.iter().enumerate() {
            let path = format!("xl/worksheets/sheet{}.xml", idx + 1);
            let sheet_xml = build_sheet_xml(sheet);
            zip.start_file(path, opts).map_err(|e| e.to_string())?;
            zip.write_all(sheet_xml.as_bytes())
                .map_err(|e| e.to_string())?;
        }

        zip.finish().map_err(|e| e.to_string())?;
    }
    Ok(buf.into_inner())
}

/// 查找带严格标签边界的 XML 开始/自闭合标签，返回 `(start, end_exclusive, is_self_closing)`
/// 可准确区分 `<row ` / `<row>` / `<row\n` / `<row/>` 与 `<rowBreaks>`，以及 `<c ` / `<c>` 与 `<cols>`
fn find_open_tag(xml: &str, tag: &str) -> Option<(usize, usize, bool)> {
    let bytes = xml.as_bytes();
    let tag_bytes = tag.as_bytes();
    let mut pos = 0;

    while pos < bytes.len() {
        let rel = xml[pos..].find('<')?;
        let start = pos + rel;
        let name_start = start + 1;
        let name_end = name_start + tag_bytes.len();
        if name_end > bytes.len() {
            return None;
        }
        if &bytes[name_start..name_end] == tag_bytes {
            let next_byte = bytes.get(name_end).copied();
            let is_boundary = matches!(
                next_byte,
                Some(b' ' | b'\t' | b'\n' | b'\r' | b'>' | b'/')
            );
            if is_boundary {
                // 扫描到属性引号之外的 '>'
                let mut i = name_end;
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
                        while j > name_end && bytes[j - 1].is_ascii_whitespace() {
                            j -= 1;
                        }
                        let is_self_closing = j > name_end && bytes[j - 1] == b'/';
                        return Some((start, i + 1, is_self_closing));
                    }
                    i += 1;
                }
                return None;
            }
        }
        pos = start + 1;
    }
    None
}

/// 词边界精确提取 XML 属性值，同时支持双引号和单引号，避免 `xr=` / `fmt=` 误匹配 `r` / `t`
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

fn extract_tag_text(xml: &str, tag: &str) -> Option<String> {
    let (_, after_open, self_closing) = find_open_tag(xml, tag)?;
    if self_closing {
        return Some(String::new());
    }
    let close = format!("</{tag}>");
    let end_rel = xml[after_open..].find(&close)?;
    Some(xml_unescape(&xml[after_open..after_open + end_rel]))
}

/// 串联片段中所有 `<t>...</t>` 文本，安全跳过自闭合 `<t/>` 与 `<rPh>...</rPh>` 拼音注音块
fn extract_all_t_text(xml: &str) -> String {
    // 剔除可选的 OOXML 拼音注音块 <rPh ...>...</rPh>
    let cleaned_owned: String;
    let src = if xml.contains("<rPh") {
        let mut buf = String::with_capacity(xml.len());
        let mut r = xml;
        while let Some((start, end, self_closing)) = find_open_tag(r, "rPh") {
            buf.push_str(&r[..start]);
            if self_closing {
                r = &r[end..];
            } else if let Some(close_rel) = r[end..].find("</rPh>") {
                r = &r[end + close_rel + 6..];
            } else {
                r = "";
                break;
            }
        }
        buf.push_str(r);
        cleaned_owned = buf;
        cleaned_owned.as_str()
    } else {
        xml
    };

    let mut combined = String::new();
    let mut rest = src;
    while let Some((_, t_end, self_closing)) = find_open_tag(rest, "t") {
        if self_closing {
            rest = &rest[t_end..];
            continue;
        }
        let Some(close_rel) = rest[t_end..].find("</t>") else {
            break;
        };
        combined.push_str(&xml_unescape(&rest[t_end..t_end + close_rel]));
        rest = &rest[t_end + close_rel + 4..];
    }
    combined
}

fn parse_shared_strings(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some((_, si_open_end, self_closing)) = find_open_tag(rest, "si") {
        if self_closing {
            out.push(String::new());
            rest = &rest[si_open_end..];
            continue;
        }
        let Some(si_end_rel) = rest[si_open_end..].find("</si>") else {
            break;
        };
        let block = &rest[si_open_end..si_open_end + si_end_rel];
        out.push(extract_all_t_text(block));
        rest = &rest[si_open_end + si_end_rel + 5..];
    }
    out
}

fn parse_worksheet_xml(
    xml: &str,
    shared: &[String],
    max_rows: usize,
    max_cols: usize,
) -> (Vec<Vec<String>>, bool) {
    let mut rows_out: Vec<Vec<String>> = Vec::new();
    let mut truncated = false;
    let mut rest = xml;

    while let Some((_, row_open_end, row_self_closing)) = find_open_tag(rest, "row") {
        if row_self_closing {
            rest = &rest[row_open_end..];
            continue;
        }
        let Some(row_end_rel) = rest[row_open_end..].find("</row>") else {
            break;
        };
        let row_block = &rest[row_open_end..row_open_end + row_end_rel];
        rest = &rest[row_open_end + row_end_rel + 6..];

        let mut cells: HashMap<usize, String> = HashMap::new();
        let mut max_col = 0usize;
        let mut c_rest = row_block;
        let mut auto_col = 0usize;

        while let Some((c_start, c_open_end, c_self_closing)) = find_open_tag(c_rest, "c") {
            let header = &c_rest[c_start..c_open_end];
            let parsed_col = if let Some(r_attr) = extract_attr(header, "r") {
                let letters: String = r_attr
                    .chars()
                    .take_while(|ch| ch.is_ascii_alphabetic())
                    .collect();
                if letters.is_empty() {
                    Some(auto_col)
                } else {
                    letter_to_col(&letters)
                }
            } else {
                Some(auto_col)
            };

            if c_self_closing {
                if let Some(col_idx) = parsed_col {
                    auto_col = col_idx.saturating_add(1);
                }
                c_rest = &c_rest[c_open_end..];
                continue;
            }
            let Some(c_end_rel) = c_rest[c_open_end..].find("</c>") else {
                break;
            };
            let cell_body = &c_rest[c_open_end..c_open_end + c_end_rel];
            c_rest = &c_rest[c_open_end + c_end_rel + 4..];

            let Some(col_idx) = parsed_col else {
                truncated = true;
                continue;
            };
            auto_col = col_idx.saturating_add(1);

            if col_idx >= max_cols {
                truncated = true;
                continue;
            }

            let cell_type = extract_attr(header, "t").unwrap_or("");
            let val = if cell_type == "s" {
                extract_tag_text(cell_body, "v")
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .and_then(|idx| shared.get(idx).cloned())
                    .unwrap_or_default()
            } else if cell_type == "inlineStr" {
                if let Some((_, is_open_end, is_self_closing)) = find_open_tag(cell_body, "is") {
                    if is_self_closing {
                        String::new()
                    } else if let Some(is_end_rel) = cell_body[is_open_end..].find("</is>") {
                        extract_all_t_text(&cell_body[is_open_end..is_open_end + is_end_rel])
                    } else {
                        extract_all_t_text(&cell_body[is_open_end..])
                    }
                } else {
                    extract_all_t_text(cell_body)
                }
            } else {
                extract_tag_text(cell_body, "v").unwrap_or_default()
            };

            if col_idx > max_col {
                max_col = col_idx;
            }
            cells.insert(col_idx, val);
        }

        if !cells.is_empty() {
            if rows_out.len() >= max_rows {
                truncated = true;
                break;
            }
            let width = (max_col + 1).min(max_cols);
            let mut row_vec = vec![String::new(); width];
            for (k, v) in cells {
                if k < width {
                    row_vec[k] = v;
                }
            }
            rows_out.push(row_vec);
        }
    }
    (rows_out, truncated)
}

/// 受限解压读取单个 ZIP 条目，防止 Zip Bomb OOM（单条目 <= 16 MB、归档累计 <= 64 MB）
fn read_zip_entry_bounded<R: Read>(
    entry: R,
    entry_name: &str,
    cumulative_bytes: &mut u64,
) -> Result<String, String> {
    let remaining_total = MAX_XLSX_TOTAL_BYTES.saturating_sub(*cumulative_bytes);
    let cap = MAX_XLSX_ENTRY_BYTES.min(remaining_total);
    let mut buf = Vec::new();
    entry
        .take(cap.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取工作簿条目 {entry_name} 失败: {e}"))?;
    let read_len = buf.len() as u64;
    if read_len > MAX_XLSX_ENTRY_BYTES {
        return Err(format!(
            "工作簿条目 {entry_name} 解压体积超过 16 MB 上限，已拒绝解析"
        ));
    }
    if cumulative_bytes.saturating_add(read_len) > MAX_XLSX_TOTAL_BYTES {
        return Err(format!(
            "工作簿累计解压体积超过 64 MB 上限（{entry_name}），已拒绝解析"
        ));
    }
    *cumulative_bytes += read_len;
    Ok(String::from_utf8(buf)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

fn normalize_workbook_rel_target(target: &str) -> String {
    let normalized = target.trim().replace('\\', "/");
    if let Some(stripped) = normalized.strip_prefix('/') {
        return stripped.to_string();
    }
    let mut rel = normalized.as_str();
    while let Some(s) = rel.strip_prefix("./") {
        rel = s;
    }
    if let Some(s) = rel.strip_prefix("../") {
        return s.to_string();
    }
    if rel.starts_with("xl/") {
        rel.to_string()
    } else {
        format!("xl/{rel}")
    }
}

fn parse_workbook_rels(xml: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut rest = xml;
    while let Some((start, end, _)) = find_open_tag(rest, "Relationship") {
        let tag = &rest[start..end];
        if let (Some(id), Some(target)) = (extract_attr(tag, "Id"), extract_attr(tag, "Target")) {
            map.insert(
                xml_unescape(id),
                normalize_workbook_rel_target(&xml_unescape(target)),
            );
        }
        rest = &rest[end..];
    }
    map
}

fn parse_workbook_sheets(xml: &str) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some((start, end, _)) = find_open_tag(rest, "sheet") {
        let tag = &rest[start..end];
        if let Some(name) = extract_attr(tag, "name") {
            let rid = extract_attr(tag, "r:id")
                .or_else(|| extract_attr(tag, "id"))
                .map(xml_unescape);
            out.push((xml_unescape(name), rid));
        }
        rest = &rest[end..];
    }
    out
}

fn sheet_numeric_sort_key(path: &str) -> (u32, String) {
    let file = path.rsplit('/').next().unwrap_or(path);
    let num = file
        .strip_prefix("sheet")
        .and_then(|s| s.strip_suffix(".xml"))
        .and_then(|digits| digits.parse::<u32>().ok())
        .unwrap_or(u32::MAX);
    (num, path.to_string())
}

fn escape_md_cell(s: &str) -> String {
    s.replace('|', "\\|").replace('\r', "").replace('\n', " ")
}

/// 解析任意 `.xlsx` 字节流（用于论文 Supplementary Data 表格抽取）
pub fn parse_xlsx_bytes(bytes: &[u8]) -> Result<ParsedXlsxWorkbook, String> {
    let mut archive =
        ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("无法打开 .xlsx 压缩包: {e}"))?;
    let mut cumulative_bytes: u64 = 0;

    let archive_names: Vec<String> = (0..archive.len())
        .filter_map(|i| archive.by_index(i).ok().map(|f| f.name().to_string()))
        .collect();
    let archive_name_set: HashSet<String> = archive_names.iter().cloned().collect();

    let mut shared_strings = Vec::new();
    if archive_name_set.contains("xl/sharedStrings.xml") {
        let f = archive
            .by_name("xl/sharedStrings.xml")
            .map_err(|e| format!("无法读取 xl/sharedStrings.xml: {e}"))?;
        let s = read_zip_entry_bounded(f, "xl/sharedStrings.xml", &mut cumulative_bytes)?;
        shared_strings = parse_shared_strings(&s);
    }

    let rels_map = if archive_name_set.contains("xl/_rels/workbook.xml.rels") {
        let f = archive
            .by_name("xl/_rels/workbook.xml.rels")
            .map_err(|e| format!("无法读取 xl/_rels/workbook.xml.rels: {e}"))?;
        let s = read_zip_entry_bounded(f, "xl/_rels/workbook.xml.rels", &mut cumulative_bytes)?;
        parse_workbook_rels(&s)
    } else {
        HashMap::new()
    };

    let wb_sheets = if archive_name_set.contains("xl/workbook.xml") {
        let f = archive
            .by_name("xl/workbook.xml")
            .map_err(|e| format!("无法读取 xl/workbook.xml: {e}"))?;
        let s = read_zip_entry_bounded(f, "xl/workbook.xml", &mut cumulative_bytes)?;
        parse_workbook_sheets(&s)
    } else {
        Vec::new()
    };

    // 优先按 xl/workbook.xml + xl/_rels/workbook.xml.rels 的工作簿真实顺序解析；缺失 rels 时按数值序号排序回退
    let mut resolved_sheets: Vec<(String, String)> = Vec::new();
    if !wb_sheets.is_empty() && !rels_map.is_empty() {
        for (name, rid_opt) in &wb_sheets {
            if let Some(rid) = rid_opt {
                if let Some(target_path) = rels_map.get(rid) {
                    if archive_name_set.contains(target_path) {
                        resolved_sheets.push((name.clone(), target_path.clone()));
                    }
                }
            }
        }
    }

    if resolved_sheets.is_empty() {
        let mut sheet_files: Vec<String> = archive_names
            .iter()
            .filter(|n| n.starts_with("xl/worksheets/sheet") && n.ends_with(".xml"))
            .cloned()
            .collect();
        sheet_files.sort_by_key(|p| sheet_numeric_sort_key(p));
        for (idx, path) in sheet_files.into_iter().enumerate() {
            let name = wb_sheets
                .get(idx)
                .map(|(n, _)| n.clone())
                .unwrap_or_else(|| format!("Sheet{}", idx + 1));
            resolved_sheets.push((name, path));
        }
    }

    if resolved_sheets.len() > MAX_XLSX_SHEETS {
        return Err(format!(
            "工作簿包含 {} 个工作表，超过上限 ({MAX_XLSX_SHEETS})",
            resolved_sheets.len()
        ));
    }

    let mut parsed_sheets = Vec::new();
    let mut md_parts = Vec::new();

    for (name, path) in resolved_sheets {
        let f = archive
            .by_name(&path)
            .map_err(|e| format!("无法读取工作表 {path}: {e}"))?;
        let xml = read_zip_entry_bounded(f, &path, &mut cumulative_bytes)?;
        let (rows, truncated) = parse_worksheet_xml(&xml, &shared_strings, MAX_XLSX_ROWS, MAX_XLSX_COLS);
        let col_count = rows.iter().map(|r| r.len()).max().unwrap_or(0);
        let row_count = rows.len();

        if !rows.is_empty() && col_count > 0 {
            let mut md = format!("### {name}\n\n");
            let header = &rows[0];
            md.push_str("| ");
            for c in 0..col_count {
                let h = header
                    .get(c)
                    .map(|s| escape_md_cell(s))
                    .unwrap_or_default();
                md.push_str(&h);
                md.push_str(" | ");
            }
            md.push('\n');
            md.push('|');
            for _ in 0..col_count {
                md.push_str(" --- |");
            }
            md.push('\n');
            for r in rows.iter().skip(1).take(60) {
                md.push_str("| ");
                for c in 0..col_count {
                    let cell = r
                        .get(c)
                        .map(|s| escape_md_cell(s))
                        .unwrap_or_default();
                    md.push_str(&cell);
                    md.push_str(" | ");
                }
                md.push('\n');
            }
            md_parts.push(md);
        }

        parsed_sheets.push(ParsedXlsxSheet {
            name,
            rows,
            row_count,
            col_count,
            truncated,
        });
    }

    Ok(ParsedXlsxWorkbook {
        sheets: parsed_sheets,
        markdown: md_parts.join("\n"),
    })
}

fn parse_numeric_metric(raw: &str) -> Option<f64> {
    let cleaned = raw
        .trim()
        .trim_end_matches('%')
        .trim_end_matches("dB")
        .trim_end_matches("db")
        .trim();
    cleaned.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// `GET /v1/workbench/experiment-logs/export.xlsx`
/// 将实验日志导出为带真实 Excel 公式（AVERAGE / MAX / MIN）的多 Sheet `.xlsx` 工作簿
pub async fn experiment_logs_export_xlsx_get(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ListQuery>,
) -> Response {
    let state_bg = state.clone();
    let res = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let data = list_experiments_internal(&state_bg, &query)?;
        let exps = data
            .get("experiments")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        // 1. 收集所有出现过的指标名（作为动态列）
        let mut metric_names = BTreeSet::new();
        for exp in &exps {
            if let Some(arr) = exp.get("metrics").and_then(Value::as_array) {
                for m in arr {
                    if let Some(k) = m
                        .get("name")
                        .or_else(|| m.get("label"))
                        .or_else(|| m.get("key"))
                        .and_then(Value::as_str)
                    {
                        let clean = k.trim();
                        if !clean.is_empty() {
                            metric_names.insert(clean.to_string());
                        }
                    }
                }
            }
        }
        let metric_cols: Vec<String> = metric_names.into_iter().take(16).collect();

        // Sheet 1: 实验总览与指标（含底部公式汇总行）
        let mut headers = vec![
            "日期".to_string(),
            "项目".to_string(),
            "实验标题".to_string(),
            "状态".to_string(),
            "算力节点".to_string(),
            "摘要".to_string(),
        ];
        let base_cols = headers.len();
        headers.extend(metric_cols.iter().cloned());

        let mut rows: Vec<Vec<XlsxCell>> = Vec::new();
        let mut col_nums: Vec<Vec<f64>> = vec![Vec::new(); metric_cols.len()];

        for exp in &exps {
            let mut row = vec![
                XlsxCell::Text(
                    exp.get("date")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                ),
                XlsxCell::Text(
                    exp.get("project")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                ),
                XlsxCell::Text(
                    exp.get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                ),
                XlsxCell::Text(
                    exp.get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                ),
                XlsxCell::Text(
                    exp.get("serverHost")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                ),
                XlsxCell::Text(
                    exp.get("summary")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                ),
            ];

            let mut map: HashMap<String, String> = HashMap::new();
            if let Some(arr) = exp.get("metrics").and_then(Value::as_array) {
                for m in arr {
                    let k = m
                        .get("name")
                        .or_else(|| m.get("label"))
                        .or_else(|| m.get("key"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    let v = m
                        .get("value")
                        .map(|val| {
                            val.as_str()
                                .map(str::to_string)
                                .unwrap_or_else(|| val.to_string())
                        })
                        .unwrap_or_default();
                    if !k.is_empty() {
                        map.insert(k.to_string(), v);
                    }
                }
            }

            for (i, col_name) in metric_cols.iter().enumerate() {
                if let Some(raw_val) = map.get(col_name) {
                    if let Some(num) = parse_numeric_metric(raw_val) {
                        col_nums[i].push(num);
                        row.push(XlsxCell::Number(num));
                    } else {
                        row.push(XlsxCell::Text(raw_val.clone()));
                    }
                } else {
                    row.push(XlsxCell::Empty);
                }
            }
            rows.push(row);
        }

        // 若有数值指标列，追加 AVERAGE / MAX / MIN 真实 Excel 公式汇总行
        let data_count = rows.len();
        if data_count > 0 && !metric_cols.is_empty() {
            let last_data_row = data_count + 1;
            let summary_specs: [(&str, &str); 3] = [
                ("均值 (AVERAGE)", "AVERAGE"),
                ("最大值 (MAX)", "MAX"),
                ("最小值 (MIN)", "MIN"),
            ];
            for (label, func) in summary_specs {
                let mut srow = vec![
                    XlsxCell::Empty,
                    XlsxCell::Empty,
                    XlsxCell::Text(label.to_string()),
                    XlsxCell::Empty,
                    XlsxCell::Empty,
                    XlsxCell::Empty,
                ];
                for (i, nums) in col_nums.iter().enumerate() {
                    if nums.is_empty() {
                        srow.push(XlsxCell::Empty);
                        continue;
                    }
                    let col_letter = col_to_letter(base_cols + i);
                    let expr = format!("{func}({col_letter}2:{col_letter}{last_data_row})");
                    let cached = match func {
                        "AVERAGE" => nums.iter().sum::<f64>() / nums.len() as f64,
                        "MAX" => nums.iter().copied().fold(f64::NEG_INFINITY, f64::max),
                        "MIN" => nums.iter().copied().fold(f64::INFINITY, f64::min),
                        _ => 0.0,
                    };
                    srow.push(XlsxCell::Formula { expr, cached });
                }
                rows.push(srow);
            }
        }

        // Sheet 2: 消融与对比明细（展开所有实验内置 tables）
        let mut detail_rows: Vec<Vec<XlsxCell>> = Vec::new();
        for exp in &exps {
            let exp_title = exp.get("title").and_then(Value::as_str).unwrap_or("");
            if let Some(tables) = exp.get("tables").and_then(Value::as_array) {
                for tbl in tables {
                    let tbl_name = tbl.get("title").and_then(Value::as_str).unwrap_or("消融表");
                    let cols: Vec<String> = tbl
                        .get("headers")
                        .or_else(|| tbl.get("columns"))
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .map(|v| v.as_str().unwrap_or("").to_string())
                                .collect()
                        })
                        .unwrap_or_default();
                    if let Some(trows) = tbl.get("rows").and_then(Value::as_array) {
                        for tr in trows {
                            if let Some(cells) = tr.as_array() {
                                let mut r = vec![
                                    XlsxCell::Text(exp_title.to_string()),
                                    XlsxCell::Text(tbl_name.to_string()),
                                    XlsxCell::Text(cols.join(" | ")),
                                ];
                                for cell in cells.iter().take(10) {
                                    let text = cell
                                        .as_str()
                                        .map(str::to_string)
                                        .unwrap_or_else(|| cell.to_string());
                                    if let Some(num) = parse_numeric_metric(&text) {
                                        r.push(XlsxCell::Number(num));
                                    } else {
                                        r.push(XlsxCell::Text(text));
                                    }
                                }
                                detail_rows.push(r);
                            }
                        }
                    }
                }
            }
        }

        let mut sheets = vec![XlsxSheet {
            name: "实验总览与指标".to_string(),
            headers,
            rows,
        }];
        if !detail_rows.is_empty() {
            let mut d_headers = vec![
                "所属实验".to_string(),
                "表格名称".to_string(),
                "原表表头".to_string(),
            ];
            for i in 1..=10 {
                d_headers.push(format!("列{i}"));
            }
            sheets.push(XlsxSheet {
                name: "消融与对比明细".to_string(),
                headers: d_headers,
                rows: detail_rows,
            });
        }

        build_xlsx_workbook(&sheets)
    })
    .await;

    let bytes = match res {
        Ok(Ok(b)) => b,
        Ok(Err(e)) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e).into_response(),
        Err(e) => {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response()
        }
    };

    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
    );
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"readx-experiments.xlsx\""),
    );
    resp
}

#[derive(Debug, Deserialize)]
pub struct XlsxParseBody {
    pub base64: String,
    pub filename: Option<String>,
}

/// `POST /v1/xlsx/parse` — 解析上传的 `.xlsx`（如论文 Supplementary Data）返回 JSON 与 Markdown 表格
pub async fn xlsx_parse_post(Json(body): Json<XlsxParseBody>) -> Response {
    let res = tokio::task::spawn_blocking(
        move || -> Result<(String, ParsedXlsxWorkbook), (StatusCode, String)> {
            let raw_b64 = body
                .base64
                .split_once(',')
                .map(|(_, r)| r)
                .unwrap_or(body.base64.as_str())
                .trim();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(raw_b64)
                .map_err(|e| (StatusCode::BAD_REQUEST, format!("Base64 解码失败: {e}")))?;
            if bytes.len() > 25 * 1024 * 1024 {
                return Err((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "xlsx 文件不能超过 25 MB".to_string(),
                ));
            }
            let wb = parse_xlsx_bytes(&bytes).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
            let filename = body.filename.unwrap_or_else(|| "workbook.xlsx".to_string());
            Ok((filename, wb))
        },
    )
    .await;

    match res {
        Ok(Ok((filename, wb))) => Json(json!({
            "filename": filename,
            "sheetCount": wb.sheets.len(),
            "sheets": wb.sheets,
            "markdown": wb.markdown,
        }))
        .into_response(),
        Ok(Err((status, msg))) => api_err(status, &msg).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn col_to_letter_and_letter_to_col_roundtrip_and_overflow_guard() {
        for idx in [0usize, 1, 25, 26, 27, 51, 52, 701, 702, 16_383] {
            let letters = col_to_letter(idx);
            assert_eq!(letter_to_col(&letters), Some(idx), "roundtrip failed for {idx} ({letters})");
        }
        assert_eq!(col_to_letter(0), "A");
        assert_eq!(col_to_letter(25), "Z");
        assert_eq!(col_to_letter(26), "AA");
        assert_eq!(col_to_letter(16_383), "XFD");

        // Malformed / overflow refs must return None and never panic
        assert_eq!(letter_to_col(""), None);
        assert_eq!(letter_to_col("XFE"), None);
        assert_eq!(letter_to_col("AAAA"), None);
        assert_eq!(letter_to_col("AAAAAAAAAAAAAAAAAAAA"), None);
        assert_eq!(letter_to_col("A1"), None);
    }

    #[test]
    fn build_and_parse_roundtrip_special_chars_whitespace_and_sheet_name_dedup() {
        let long_name_a = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // 33 A's
        let long_name_b = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB"; // collides after 31-char truncation
        let sheets = vec![
            XlsxSheet {
                name: "'Quoted\x00Name'".to_string(),
                headers: vec!["Col | 1\nLine2".to_string(), "  Spaced Header  ".to_string()],
                rows: vec![
                    vec![
                        XlsxCell::Text("a < b & c > \"d\" 'e'".to_string()),
                        XlsxCell::Text("  leading & trailing  ".to_string()),
                    ],
                    vec![
                        XlsxCell::Number(42.5),
                        XlsxCell::Formula {
                            expr: "SUM(A2:A2)".to_string(),
                            cached: 42.5,
                        },
                    ],
                ],
            },
            XlsxSheet {
                name: "quotedname".to_string(), // case-insensitive duplicate of QuotedName
                headers: vec!["H".to_string()],
                rows: vec![vec![XlsxCell::Text("v".to_string())]],
            },
            XlsxSheet {
                name: long_name_a.to_string(),
                headers: vec!["X".to_string()],
                rows: vec![vec![XlsxCell::Number(1.0)]],
            },
            XlsxSheet {
                name: long_name_b.to_string(),
                headers: vec!["Y".to_string()],
                rows: vec![vec![XlsxCell::Number(2.0)]],
            },
        ];

        let bytes = build_xlsx_workbook(&sheets).expect("build xlsx");

        // Verify <t xml:space="preserve"> is emitted for whitespace-padded strings
        let mut archive = ZipArchive::new(Cursor::new(&bytes)).unwrap();
        let mut sheet1_xml = String::new();
        archive
            .by_name("xl/worksheets/sheet1.xml")
            .unwrap()
            .read_to_string(&mut sheet1_xml)
            .unwrap();
        assert!(
            sheet1_xml.contains(r#"<t xml:space="preserve">  leading &amp; trailing  </t>"#),
            "expected xml:space=\"preserve\" in sheet XML"
        );

        let parsed = parse_xlsx_bytes(&bytes).expect("parse xlsx");
        assert_eq!(parsed.sheets.len(), 4);

        // Sheet names sanitized & deduplicated case-insensitively within 31 chars
        assert_eq!(parsed.sheets[0].name, "QuotedName");
        assert_eq!(parsed.sheets[1].name, "quotedname (2)");
        assert_eq!(parsed.sheets[2].name.chars().count(), 31);
        assert_eq!(parsed.sheets[3].name.chars().count(), 31);
        assert_ne!(
            parsed.sheets[2].name.to_lowercase(),
            parsed.sheets[3].name.to_lowercase()
        );

        // Cell values round-tripped faithfully
        assert_eq!(parsed.sheets[0].rows[0][0], "Col | 1\nLine2");
        assert_eq!(parsed.sheets[0].rows[0][1], "  Spaced Header  ");
        assert_eq!(parsed.sheets[0].rows[1][0], "a < b & c > \"d\" 'e'");
        assert_eq!(parsed.sheets[0].rows[1][1], "  leading & trailing  ");
        assert_eq!(parsed.sheets[0].rows[2][0], "42.5");
        assert_eq!(parsed.sheets[0].rows[2][1], "42.5000");
        assert!(!parsed.sheets[0].truncated);

        // Markdown header escapes `|` and `\n`
        assert!(
            parsed.markdown.contains("| Col \\| 1 Line2 |"),
            "markdown header must escape pipe and newline: {}",
            parsed.markdown
        );
    }

    #[test]
    fn twelve_plus_sheets_preserve_workbook_and_numeric_fallback_order() {
        // 1. Standard workbook with 12 sheets via workbook.xml + workbook.xml.rels
        let sheets: Vec<XlsxSheet> = (1..=12)
            .map(|i| XlsxSheet {
                name: format!("Tab{i}"),
                headers: vec![format!("H{i}")],
                rows: vec![vec![XlsxCell::Number(i as f64)]],
            })
            .collect();
        let bytes = build_xlsx_workbook(&sheets).expect("build 12 sheets");
        let parsed = parse_xlsx_bytes(&bytes).expect("parse 12 sheets");
        assert_eq!(parsed.sheets.len(), 12);
        for i in 1..=12 {
            assert_eq!(parsed.sheets[i - 1].name, format!("Tab{i}"));
            assert_eq!(parsed.sheets[i - 1].rows[1][0], format!("{i}"));
        }

        // 2. Fallback when workbook.xml.rels is missing: sheet2.xml MUST come before sheet10.xml
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut buf);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            for i in [10, 2, 1, 12, 11, 3, 4, 5, 6, 7, 8, 9] {
                zip.start_file(format!("xl/worksheets/sheet{i}.xml"), opts)
                    .unwrap();
                let xml = format!(
                    r#"<worksheet><sheetData><row r="1"><c r="A1"><v>{i}</v></c></row></sheetData></worksheet>"#
                );
                zip.write_all(xml.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
        }
        let parsed_fb = parse_xlsx_bytes(&buf.into_inner()).expect("parse numeric fallback");
        assert_eq!(parsed_fb.sheets.len(), 12);
        for i in 1..=12 {
            assert_eq!(parsed_fb.sheets[i - 1].rows[0][0], format!("{i}"));
        }
    }

    #[test]
    fn parser_handles_self_closing_tags_rich_text_entities_attrs_and_truncation() {
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet>
  <rowBreaks count="1"><brk id="5"/></rowBreaks>
  <sheetData>
    <row r="1"/>
    <row r="2">
      <c fmt="1" r='A2' t='inlineStr'><is><r><t>Hello</t></r><r><t xml:space="preserve"> &#xA;World&#160;&#10;!</t></r></is></c>
      <c r="B2" t="inlineStr"><is><t/></is></c>
      <c><v>123</v></c>
      <c r="AAAAAAAAAAAAAAAAAAAA2"><v>999</v></c>
    </row>
  </sheetData>
</worksheet>"#;

        let (rows, truncated) = parse_worksheet_xml(sheet_xml, &[], MAX_XLSX_ROWS, MAX_XLSX_COLS);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0][0], "Hello \nWorld\u{00A0}\n!");
        assert_eq!(rows[0][1], "");
        assert_eq!(rows[0][2], "123");
        // Malformed ref AAAAAAAAAAAAAAAAAAAA2 triggered truncation flag without panicking
        assert!(truncated);

        // Verify row truncation flag at >500 rows
        let mut big_xml = String::from("<worksheet><sheetData>");
        for r in 1..=505 {
            big_xml.push_str(&format!(r#"<row r="{r}"><c r="A{r}"><v>{r}</v></c></row>"#));
        }
        big_xml.push_str("</sheetData></worksheet>");
        let (big_rows, big_trunc) = parse_worksheet_xml(&big_xml, &[], MAX_XLSX_ROWS, MAX_XLSX_COLS);
        assert_eq!(big_rows.len(), MAX_XLSX_ROWS);
        assert!(big_trunc);
    }

    #[test]
    fn parse_xlsx_bytes_rejects_zip_bomb_and_excess_sheets() {
        // 1. Oversized single entry (>16 MB highly-compressible zeros)
        let mut bomb_buf = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut bomb_buf);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("xl/worksheets/sheet1.xml", opts).unwrap();
            let chunk = vec![b' '; 1024 * 1024]; // 1 MB of spaces compresses to ~1 KB
            for _ in 0..17 {
                zip.write_all(&chunk).unwrap();
            }
            zip.finish().unwrap();
        }
        let bomb_bytes = bomb_buf.into_inner();
        assert!(bomb_bytes.len() < 200_000, "zip bomb payload should be tiny compressed");
        let err = parse_xlsx_bytes(&bomb_bytes).expect_err("must reject >16 MB entry");
        assert!(err.contains("16 MB"), "unexpected error: {err}");

        // 2. Excess sheets (>32 sheets)
        let mut many_buf = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut many_buf);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            for i in 1..=33 {
                zip.start_file(format!("xl/worksheets/sheet{i}.xml"), opts)
                    .unwrap();
                zip.write_all(b"<worksheet><sheetData/></worksheet>")
                    .unwrap();
            }
            zip.finish().unwrap();
        }
        let err2 = parse_xlsx_bytes(&many_buf.into_inner()).expect_err("must reject >32 sheets");
        assert!(err2.contains("32"), "unexpected error: {err2}");
    }
}
