//! 100% 纯 Rust CJK 译文 PDF 生成器（基于 lopdf + TrueType cmap Identity-H 嵌入）
//!
//! 零 Python、零 Typst、零外部进程依赖：直接读取系统 TrueType 中文字体（如 simhei.ttf / Deng.ttf），
//! 解析 cmap Format 4/12 表将 Unicode 映射为真实 Glyph ID，嵌入 CIDFontType2 + ToUnicode CMap，
//! 生成可在 pdf.js / Adobe Reader 中清晰渲染与复制搜索的中文译文 PDF。

use anyhow::{anyhow, Result};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use lopdf::content::Content;
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct TranslatedPageInput {
    pub page_num: i64,
    pub heading: String,
    pub paragraphs: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct OverlayBlock {
    /// 左上角原点坐标 [x0, y0, x1, y1]（与 ocr-layout 一致）
    pub box_rect: [f64; 4],
    pub text: String,
    /// title | heading | abstract | caption | body
    pub role: String,
    /// 覆盖底色 RGB（默认纯白 [1.0, 1.0, 1.0]）
    pub cover_fill: [f64; 3],
    /// 是否跳过铺底遮罩（用于 PDF 编辑器透明自由批注文本框）
    pub transparent_bg: bool,
    /// 可选自定义文字颜色 RGB（0..=1）
    pub text_rgb: Option<[f64; 3]>,
    /// left | center | justify
    pub align: String,
    /// 可选：源块 OCR 行数（0 表示未知）
    pub source_line_count: usize,
    /// 可选：源块 OCR 中位行高（pt，<=0 表示未知）
    pub source_line_height: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct PdfFontSpan {
    /// 左上角原点布局坐标 [x0, y0, x1, y1]
    pub bbox: [f64; 4],
    /// 实际有效字号（pt，已乘 CTM 与文本矩阵缩放）
    pub font_size: f64,
}

#[derive(Debug, Clone)]
pub struct OverlayPage {
    /// 1-based 页码
    pub page_num: u32,
    /// OCR 布局参考宽高（<=0 时直接使用 PDF MediaBox）
    pub layout_width: f64,
    pub layout_height: f64,
    pub blocks: Vec<OverlayBlock>,
    /// 不可覆盖障碍物（插图/表格/独立公式，左上角原点坐标）
    pub obstacles: Vec<[f64; 4]>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxOverlayReport {
    pub pages: usize,
    pub blocks: usize,
    pub skipped: usize,
    pub overflow: usize,
    pub collisions: usize,
    pub failed_math: usize,
    pub bytes: u64,
    pub mode: String,
}

struct ParsedTtf {
    data: Vec<u8>,
    cmap: HashMap<u32, u16>,
    units_per_em: u16,
    advance_widths: Vec<u16>,
    default_width: u16,
    ascent: i16,
    descent: i16,
}

fn read_u16(b: &[u8], off: usize) -> Option<u16> {
    let slice = b.get(off..off + 2)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_i16(b: &[u8], off: usize) -> Option<i16> {
    read_u16(b, off).map(|v| v as i16)
}

fn read_u32(b: &[u8], off: usize) -> Option<u32> {
    let slice = b.get(off..off + 4)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

impl ParsedTtf {
    fn load(path: &Path) -> Result<Self> {
        let data = std::fs::read(path)?;
        if data.len() < 12 {
            return Err(anyhow!("字体文件过短"));
        }
        let num_tables = read_u16(&data, 4).ok_or_else(|| anyhow!("无效 TTF 头"))? as usize;
        let mut tables: HashMap<[u8; 4], (usize, usize)> = HashMap::new();
        for i in 0..num_tables {
            let off = 12 + i * 16;
            if off + 16 > data.len() {
                break;
            }
            let tag = [data[off], data[off + 1], data[off + 2], data[off + 3]];
            let t_off = read_u32(&data, off + 8).unwrap_or(0) as usize;
            let t_len = read_u32(&data, off + 12).unwrap_or(0) as usize;
            if t_off + t_len <= data.len() {
                tables.insert(tag, (t_off, t_len));
            }
        }

        let units_per_em = tables
            .get(b"head")
            .and_then(|&(o, _)| read_u16(&data, o + 18))
            .unwrap_or(1000)
            .max(1);
        let (ascent, descent, num_h_metrics) = tables
            .get(b"hhea")
            .map(|&(o, _)| {
                (
                    read_i16(&data, o + 4).unwrap_or(800),
                    read_i16(&data, o + 6).unwrap_or(-200),
                    read_u16(&data, o + 34).unwrap_or(0) as usize,
                )
            })
            .unwrap_or((800, -200, 0));

        let mut advance_widths = Vec::new();
        if let Some(&(o, len)) = tables.get(b"hmtx") {
            let count = num_h_metrics.min(len / 4);
            advance_widths.reserve(count);
            for i in 0..count {
                advance_widths.push(read_u16(&data, o + i * 4).unwrap_or(units_per_em));
            }
        }
        let default_width = advance_widths.last().copied().unwrap_or(units_per_em);

        let mut cmap = HashMap::new();
        if let Some(&(cmap_off, _)) = tables.get(b"cmap") {
            let num_sub = read_u16(&data, cmap_off + 2).unwrap_or(0) as usize;
            let mut best_f12 = None;
            let mut best_f4 = None;
            for i in 0..num_sub {
                let rec = cmap_off + 4 + i * 8;
                let plat = read_u16(&data, rec).unwrap_or(0);
                let enc = read_u16(&data, rec + 2).unwrap_or(0);
                let sub_rel = read_u32(&data, rec + 4).unwrap_or(0) as usize;
                let sub_off = cmap_off.saturating_add(sub_rel);
                let fmt = read_u16(&data, sub_off).unwrap_or(0);
                if fmt == 12 && (plat == 3 && enc == 10 || plat == 0) {
                    best_f12 = Some(sub_off);
                } else if fmt == 4 && (plat == 3 && enc == 1 || plat == 0) {
                    best_f4 = Some(sub_off);
                }
            }

            if let Some(sub) = best_f12 {
                let n_groups = read_u32(&data, sub + 12).unwrap_or(0) as usize;
                for g in 0..n_groups {
                    let go = sub + 16 + g * 12;
                    let start = read_u32(&data, go).unwrap_or(0);
                    let end = read_u32(&data, go + 4).unwrap_or(0);
                    let gid0 = read_u32(&data, go + 8).unwrap_or(0);
                    if end >= start && (end - start) < 65536 {
                        for cp in start..=end {
                            let gid = gid0 + (cp - start);
                            if gid <= u16::MAX as u32 {
                                cmap.insert(cp, gid as u16);
                            }
                        }
                    }
                }
            } else if let Some(sub) = best_f4 {
                let seg_count = (read_u16(&data, sub + 6).unwrap_or(0) / 2) as usize;
                let end_off = sub + 14;
                let start_off = end_off + seg_count * 2 + 2;
                let delta_off = start_off + seg_count * 2;
                let range_off = delta_off + seg_count * 2;
                for i in 0..seg_count {
                    let end = read_u16(&data, end_off + i * 2).unwrap_or(0xFFFF) as u32;
                    let start = read_u16(&data, start_off + i * 2).unwrap_or(0xFFFF) as u32;
                    if start == 0xFFFF && end == 0xFFFF {
                        break;
                    }
                    let delta = read_i16(&data, delta_off + i * 2).unwrap_or(0) as i32;
                    let ro = read_u16(&data, range_off + i * 2).unwrap_or(0) as usize;
                    for cp in start..=end {
                        let gid = if ro == 0 {
                            ((cp as i32 + delta) & 0xFFFF) as u16
                        } else {
                            let idx_off = range_off + i * 2 + ro + (cp - start) as usize * 2;
                            let raw = read_u16(&data, idx_off).unwrap_or(0);
                            if raw == 0 {
                                0
                            } else {
                                ((raw as i32 + delta) & 0xFFFF) as u16
                            }
                        };
                        if gid != 0 {
                            cmap.insert(cp, gid);
                        }
                    }
                }
            }
        }

        if cmap.is_empty() {
            return Err(anyhow!("未解析到有效 Unicode cmap 表"));
        }
        Ok(Self {
            data,
            cmap,
            units_per_em,
            advance_widths,
            default_width,
            ascent,
            descent,
        })
    }

    fn glyph_id(&self, ch: char) -> u16 {
        self.cmap
            .get(&(ch as u32))
            .copied()
            .or_else(|| self.cmap.get(&('?' as u32)).copied())
            .unwrap_or(0)
    }

    fn width_1000(&self, gid: u16) -> i64 {
        let raw = self
            .advance_widths
            .get(gid as usize)
            .copied()
            .unwrap_or(self.default_width);
        ((raw as i64) * 1000) / (self.units_per_em as i64)
    }
}

pub fn find_system_cjk_ttf() -> Option<PathBuf> {
    let candidates = [
        r"C:\Windows\Fonts\NotoSerifSC-VF.ttf",
        r"C:\Windows\Fonts\simfang.ttf",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\Deng.ttf",
        r"C:\Windows\Fonts\STXIHEI.TTF",
        r"C:\Windows\Fonts\simkai.ttf",
        r"C:\Windows\Fonts\NotoSansSC-VF.ttf",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttf",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        "/Library/Fonts/Arial Unicode.ttf",
        "/System/Library/Fonts/Supplemental/Songti.ttc",
    ];
    candidates.iter().map(PathBuf::from).find(|p| p.is_file())
}

/// 加载可嵌入的中文 TrueType 字体；缺失时返回明确错误，绝不退回 Helvetica 输出 `?`。
fn load_required_cjk_ttf() -> Result<ParsedTtf> {
    let path = find_system_cjk_ttf().ok_or_else(|| {
        anyhow!(
            "未找到可用的系统中文 TrueType 字体（需 simhei.ttf / Deng.ttf / NotoSansCJK 等之一），无法生成中文译文 PDF"
        )
    })?;
    ParsedTtf::load(&path)
        .map_err(|e| anyhow!("加载中文字体 {} 失败: {e}", path.display()))
}

fn compress_zlib(data: &[u8]) -> Vec<u8> {
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    let _ = enc.write_all(data);
    enc.finish().unwrap_or_else(|_| data.to_vec())
}

fn wrap_text_lines(text: &str, max_width_pt: f64, font_size: f64, ttf: Option<&ParsedTtf>) -> Vec<String> {
    let mut out = Vec::new();
    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut cur = String::new();
        let mut cur_w = 0.0f64;
        for ch in trimmed.chars() {
            let cw = if let Some(f) = ttf {
                let gid = f.glyph_id(ch);
                (f.width_1000(gid) as f64 / 1000.0) * font_size
            } else if ch.is_ascii() {
                font_size * 0.55
            } else {
                font_size * 1.0
            };
            if !cur.is_empty() && cur_w + cw > max_width_pt {
                out.push(cur);
                cur = String::new();
                cur_w = 0.0;
            }
            cur.push(ch);
            cur_w += cw;
        }
        if !cur.is_empty() {
            out.push(cur);
        }
    }
    out
}

fn encode_hex_gids(text: &str, ttf: &ParsedTtf, used_gids: &mut BTreeMap<u16, char>) -> String {
    let mut hex = String::with_capacity(text.len() * 4 + 2);
    hex.push('<');
    for ch in text.chars() {
        let gid = ttf.glyph_id(ch);
        used_gids.entry(gid).or_insert(ch);
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:04X}", gid);
    }
    hex.push('>');
    hex
}

fn build_tounicode_cmap(used: &BTreeMap<u16, char>) -> Vec<u8> {
    let mut s = String::from(
        "/CIDInit /ProcSet findresource begin\n\
         12 dict begin\n\
         begincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n\
         /CMapType 2 def\n\
         1 begincodespacerange\n\
         <0000> <FFFF>\n\
         endcodespacerange\n",
    );
    let entries: Vec<(u16, char)> = used.iter().map(|(&g, &c)| (g, c)).collect();
    for chunk in entries.chunks(100) {
        use std::fmt::Write;
        let _ = writeln!(&mut s, "{} beginbfchar", chunk.len());
        for &(gid, ch) in chunk {
            let mut u16_buf = [0u16; 2];
            let enc = ch.encode_utf16(&mut u16_buf);
            let _ = write!(&mut s, "<{:04X}> <", gid);
            for u in enc {
                let _ = write!(&mut s, "{:04X}", u);
            }
            s.push_str(">\n");
        }
        s.push_str("endbfchar\n");
    }
    s.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    s.into_bytes()
}

fn calc_ttf_checksum(data: &[u8]) -> u32 {
    let mut sum = 0u32;
    let mut i = 0;
    while i < data.len() {
        let mut chunk = [0u8; 4];
        let n = (data.len() - i).min(4);
        chunk[..n].copy_from_slice(&data[i..i + n]);
        sum = sum.wrapping_add(u32::from_be_bytes(chunk));
        i += 4;
    }
    sum
}

/// 对 TrueType 字体按「已用字形」做子集化：保持原 GID 编号不变（未用字形置空），
/// 只重建 glyf/loca 表并更新表校验和，避免每个译文 PDF 嵌入整份 CJK 字体（约 9 MB）。
fn subset_ttf_for_gids(font_data: &[u8], used_gids: &BTreeMap<u16, char>) -> Result<Vec<u8>> {
    let num_tables = read_u16(font_data, 4).ok_or_else(|| anyhow!("无效 TTF 头"))? as usize;
    let mut tables: Vec<([u8; 4], Vec<u8>)> = Vec::with_capacity(num_tables);
    let mut table_map: HashMap<[u8; 4], (usize, usize)> = HashMap::new();
    for i in 0..num_tables {
        let rec = 12 + i * 16;
        if rec + 16 > font_data.len() {
            break;
        }
        let tag = [
            font_data[rec],
            font_data[rec + 1],
            font_data[rec + 2],
            font_data[rec + 3],
        ];
        let off = read_u32(font_data, rec + 8).unwrap_or(0) as usize;
        let len = read_u32(font_data, rec + 12).unwrap_or(0) as usize;
        if off + len <= font_data.len() {
            // 可变字体的变体表（gvar 等）在嵌入静态默认实例时不需要，直接丢弃以压缩体积
            let is_variation_table = matches!(
                &tag,
                b"gvar" | b"fvar" | b"avar" | b"HVAR" | b"VVAR" | b"MVAR" | b"STAT" | b"cvar"
            );
            if is_variation_table {
                continue;
            }
            table_map.insert(tag, (off, len));
            tables.push((tag, font_data[off..off + len].to_vec()));
        }
    }
    let need = |tag: &[u8; 4]| -> Result<(usize, usize)> {
        table_map
            .get(tag)
            .copied()
            .ok_or_else(|| anyhow!("字体缺少表 {}", String::from_utf8_lossy(tag)))
    };
    let (head_off, _) = need(b"head")?;
    let (maxp_off, _) = need(b"maxp")?;
    let (loca_off, _) = need(b"loca")?;
    let (glyf_off, glyf_len) = need(b"glyf")?;
    let num_glyphs = read_u16(font_data, maxp_off + 4).unwrap_or(0) as usize;
    if num_glyphs == 0 {
        return Err(anyhow!("字体 numGlyphs 为 0"));
    }
    let loca_format = read_i16(font_data, head_off + 50).unwrap_or(0);
    let mut glyph_offsets: Vec<usize> = Vec::with_capacity(num_glyphs + 1);
    for i in 0..=num_glyphs {
        let val = if loca_format == 0 {
            read_u16(font_data, loca_off + i * 2).unwrap_or(0) as usize * 2
        } else {
            read_u32(font_data, loca_off + i * 4).unwrap_or(0) as usize
        };
        glyph_offsets.push(val.min(glyf_len));
    }

    let mut new_glyf: Vec<u8> = Vec::new();
    let mut new_offsets: Vec<u32> = Vec::with_capacity(num_glyphs + 1);
    new_offsets.push(0);
    for gid in 0..num_glyphs {
        let keep = gid == 0 || used_gids.contains_key(&(gid as u16));
        if keep && glyf_off + glyph_offsets[gid] <= font_data.len() {
            let s = glyph_offsets[gid];
            let e = glyph_offsets.get(gid + 1).copied().unwrap_or(s).max(s);
            if e > s && glyf_off + e <= font_data.len() {
                new_glyf.extend_from_slice(&font_data[glyf_off + s..glyf_off + e]);
                while new_glyf.len() % 4 != 0 {
                    new_glyf.push(0);
                }
            }
        }
        new_offsets.push(new_glyf.len() as u32);
    }
    let short_loca = new_glyf.len() / 2 <= u16::MAX as usize;
    let new_loca: Vec<u8> = if short_loca {
        new_offsets
            .iter()
            .flat_map(|&o| ((o / 2) as u16).to_be_bytes())
            .collect()
    } else {
        new_offsets.iter().flat_map(|&o| o.to_be_bytes()).collect()
    };

    for (tag, data) in tables.iter_mut() {
        match &tag[..] {
            b"glyf" => *data = new_glyf.clone(),
            b"loca" => *data = new_loca.clone(),
            b"head" if data.len() >= 54 => {
                let fmt: u16 = if short_loca { 0 } else { 1 };
                data[50..52].copy_from_slice(&fmt.to_be_bytes());
                data[8..12].copy_from_slice(&[0, 0, 0, 0]);
            }
            _ => {}
        }
    }
    tables.sort_by_key(|(t, _)| *t);
    let n = tables.len();
    let mut entry_selector = 0u16;
    while ((entry_selector + 1) as u32) < 16 && (1u32 << (entry_selector + 1)) <= n as u32 {
        entry_selector += 1;
    }
    let search_range = ((1u32 << entry_selector) * 16) as u16;
    let range_shift = (n as u16) * 16 - search_range;

    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(&font_data[0..4]);
    out.extend_from_slice(&(n as u16).to_be_bytes());
    out.extend_from_slice(&search_range.to_be_bytes());
    out.extend_from_slice(&entry_selector.to_be_bytes());
    out.extend_from_slice(&range_shift.to_be_bytes());
    let mut offset = 12 + n * 16;
    let mut head_out_offset = 0usize;
    for (tag, data) in &tables {
        let checksum = calc_ttf_checksum(data);
        out.extend_from_slice(tag);
        out.extend_from_slice(&checksum.to_be_bytes());
        out.extend_from_slice(&(offset as u32).to_be_bytes());
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        if tag == b"head" {
            head_out_offset = offset;
        }
        offset += (data.len() + 3) & !3;
    }
    for (_, data) in &tables {
        out.extend_from_slice(data);
        while out.len() % 4 != 0 {
            out.push(0);
        }
    }
    let total = calc_ttf_checksum(&out);
    let adjustment = 0xB1B0_AFBAu32.wrapping_sub(total);
    if head_out_offset > 0 && head_out_offset + 12 <= out.len() {
        out[head_out_offset + 8..head_out_offset + 12].copy_from_slice(&adjustment.to_be_bytes());
    }
    Ok(out)
}

/// 将系统 TrueType 中文字体嵌入到任意 lopdf::Document 中，返回 Type0 Font 对象 ID。
/// 调用方必须先通过 `load_required_cjk_ttf()` 确认字体可用，这里不再回退 Helvetica。
fn embed_cjk_font_into_doc(
    doc: &mut Document,
    f: &ParsedTtf,
    used_gids: &BTreeMap<u16, char>,
) -> ObjectId {
    // 仅嵌入本 PDF 实际用到的字形；子集化失败时退回整字体，保证仍能生成有效 PDF
    let subset = subset_ttf_for_gids(&f.data, used_gids).unwrap_or_else(|_| f.data.clone());
    let compressed_font = compress_zlib(&subset);
    let font_file_id = doc.add_object(Stream::new(
        dictionary! {
            "Length1" => subset.len() as i64,
            "Filter" => "FlateDecode",
        },
        compressed_font,
    ));
    let scale = 1000.0 / (f.units_per_em as f64);
    let ascent = (f.ascent as f64 * scale) as i64;
    let descent = (f.descent as f64 * scale) as i64;
    let descriptor_id = doc.add_object(dictionary! {
        "Type" => "FontDescriptor",
        "FontName" => "ReadXCJK",
        "Flags" => 32i64,
        "FontBBox" => vec![(-200).into(), descent.into(), 1200.into(), ascent.into()],
        "ItalicAngle" => 0i64,
        "Ascent" => ascent,
        "Descent" => descent,
        "CapHeight" => ascent,
        "StemV" => 80i64,
        "FontFile2" => font_file_id,
    });
    let mut w_arr: Vec<Object> = Vec::new();
    for &gid in used_gids.keys() {
        w_arr.push((gid as i64).into());
        w_arr.push(Object::Array(vec![f.width_1000(gid).into()]));
    }
    let cid_font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "CIDFontType2",
        "BaseFont" => "ReadXCJK",
        "CIDSystemInfo" => dictionary! {
            "Registry" => Object::string_literal("Adobe"),
            "Ordering" => Object::string_literal("Identity"),
            "Supplement" => 0i64,
        },
        "FontDescriptor" => descriptor_id,
        "DW" => 1000i64,
        "W" => w_arr,
        "CIDToGIDMap" => "Identity",
    });
    let tounicode_bytes = compress_zlib(&build_tounicode_cmap(used_gids));
    let tounicode_id = doc.add_object(Stream::new(
        dictionary! { "Filter" => "FlateDecode" },
        tounicode_bytes,
    ));
    doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type0",
        "BaseFont" => "ReadXCJK",
        "Encoding" => "Identity-H",
        "DescendantFonts" => vec![cid_font_id.into()],
        "ToUnicode" => tounicode_id,
    })
}

fn obj_to_f64(obj: &Object) -> Option<f64> {
    match obj {
        Object::Real(r) => Some(*r as f64),
        Object::Integer(i) => Some(*i as f64),
        _ => None,
    }
}

fn read_rect_from_dict(doc: &Document, dict: &lopdf::Dictionary, key: &[u8]) -> Option<[f64; 4]> {
    let raw = dict.get(key).ok()?;
    let resolved = match raw {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    let arr = resolved.as_array().ok()?;
    if arr.len() < 4 {
        return None;
    }
    Some([
        obj_to_f64(&arr[0])?,
        obj_to_f64(&arr[1])?,
        obj_to_f64(&arr[2])?,
        obj_to_f64(&arr[3])?,
    ])
}

/// 沿 /Parent 继承链读取 PDF 页面真实可见区域（优先 CropBox，其次 MediaBox）。
pub(crate) fn resolve_page_box(doc: &Document, page_id: ObjectId) -> [f64; 4] {
    let mut cur = Some(page_id);
    for _ in 0..8 {
        let Some(id) = cur else { break };
        let Ok(dict) = doc.get_object(id).and_then(|o| o.as_dict()) else {
            break;
        };
        if let Some(r) = read_rect_from_dict(doc, dict, b"CropBox") {
            if r[2] > r[0] && r[3] > r[1] {
                return r;
            }
        }
        if let Some(r) = read_rect_from_dict(doc, dict, b"MediaBox") {
            if r[2] > r[0] && r[3] > r[1] {
                return r;
            }
        }
        cur = dict.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    [0.0, 0.0, 612.0, 792.0]
}

/// 沿 /Parent 继承链读取页面 `/Rotate`（0/90/180/270，顺时针角度）。
pub(crate) fn resolve_page_rotation(doc: &Document, page_id: ObjectId) -> i64 {
    let mut cur = Some(page_id);
    for _ in 0..8 {
        let Some(id) = cur else { break };
        let Ok(dict) = doc.get_object(id).and_then(|o| o.as_dict()) else {
            break;
        };
        if let Ok(rot) = dict.get(b"Rotate").and_then(|o| o.as_i64()) {
            let r = ((rot % 360) + 360) % 360;
            return match r {
                0..=44 => 0,
                45..=134 => 90,
                135..=224 => 180,
                _ => 270,
            };
        }
        cur = dict.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    0
}

/// 读取原 PDF 每一页在显示方向（应用 `/Rotate`）的宽高（pt），按页码升序。
/// 供 LeePDF 后端构造与源 PDF 页数一一对应的输入页。
pub fn pdf_page_display_sizes(source_pdf_path: &Path) -> Result<Vec<(f64, f64)>> {
    let doc = Document::load(source_pdf_path)?;
    let pages = doc.get_pages();
    let mut page_nums: Vec<u32> = pages.keys().copied().collect();
    page_nums.sort_unstable();
    let mut out = Vec::with_capacity(page_nums.len());
    for page_num in page_nums {
        let Some(&page_id) = pages.get(&page_num) else {
            continue;
        };
        let mbox = resolve_page_box(&doc, page_id);
        let geom = PageLayoutGeom::new(mbox, resolve_page_rotation(&doc, page_id));
        out.push((geom.width, geom.height));
    }
    Ok(out)
}

/// 页面几何：把 PDF 用户空间与「按 /Rotate 旋转后的显示页左上原点布局坐标」互相换算。
#[derive(Debug, Clone, Copy)]
pub(crate) struct PageLayoutGeom {
    pub(crate) mbox: [f64; 4],
    pub(crate) rotation: i64,
    /// 显示方向的页面宽高（/Rotate 90/270 时与原 MediaBox 宽高互换）
    pub(crate) width: f64,
    pub(crate) height: f64,
}

impl PageLayoutGeom {
    pub(crate) fn new(mbox: [f64; 4], rotation: i64) -> Self {
        let w = (mbox[2] - mbox[0]).max(1.0);
        let h = (mbox[3] - mbox[1]).max(1.0);
        let (width, height) = if rotation == 90 || rotation == 270 {
            (h, w)
        } else {
            (w, h)
        };
        Self {
            mbox,
            rotation,
            width,
            height,
        }
    }

    /// 用户空间坐标 → 显示页左上原点布局坐标。
    pub(crate) fn user_to_layout(&self, x: f64, y: f64) -> (f64, f64) {
        let u = x - self.mbox[0];
        let v = y - self.mbox[1];
        let w = (self.mbox[2] - self.mbox[0]).max(1.0);
        let h = (self.mbox[3] - self.mbox[1]).max(1.0);
        let (dx, dy) = match self.rotation {
            90 => (v, w - u),
            180 => (w - u, h - v),
            270 => (h - v, u),
            _ => (u, v),
        };
        (dx, self.height - dy)
    }

    /// 显示页左下原点局部坐标 → PDF 用户空间绝对坐标的变换矩阵（与 PDF `cm` 操作符一致）。
    /// 返回值 a b c d e f 满足 x' = a*x + c*y + e, y' = b*x + d*y + f。
    pub(crate) fn layout_to_user_matrix(&self) -> [f64; 6] {
        let [x0, y0, x1, y1] = self.mbox;
        let w = (x1 - x0).max(1.0);
        let h = (y1 - y0).max(1.0);
        match self.rotation {
            90 => [0.0, 1.0, -1.0, 0.0, x0 + w, y0],
            180 => [-1.0, 0.0, 0.0, -1.0, x0 + w, y0 + h],
            270 => [0.0, -1.0, 1.0, 0.0, x0, y0 + h],
            _ => [1.0, 0.0, 0.0, 1.0, x0, y0],
        }
    }
}

pub(crate) fn resolve_inherited_resources(doc: &Document, page_id: ObjectId) -> lopdf::Dictionary {
    let mut cur = Some(page_id);
    for _ in 0..8 {
        let Some(id) = cur else { break };
        let Ok(dict) = doc.get_object(id).and_then(|o| o.as_dict()) else {
            break;
        };
        if let Ok(res_obj) = dict.get(b"Resources") {
            let resolved = match res_obj {
                Object::Reference(rid) => doc.get_object(*rid).ok(),
                other => Some(other),
            };
            if let Some(Ok(res_dict)) = resolved.map(|o| o.as_dict()) {
                return res_dict.clone();
            }
        }
        cur = dict.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    lopdf::Dictionary::new()
}

/// 安全向指定 PDF 页面注入 `/FReadXZH` 字体（浅拷贝 Resources/Font，绝不破坏共享字典）。
fn attach_font_to_page(doc: &mut Document, page_id: ObjectId, font_key: &str, font_id: ObjectId) -> Result<()> {
    let mut res_dict = resolve_inherited_resources(doc, page_id);
    let mut font_dict = match res_dict.get(b"Font") {
        Ok(Object::Reference(fid)) => doc
            .get_object(*fid)
            .ok()
            .and_then(|o| o.as_dict().ok())
            .cloned()
            .unwrap_or_default(),
        Ok(Object::Dictionary(d)) => d.clone(),
        _ => lopdf::Dictionary::new(),
    };
    font_dict.set(font_key, Object::Reference(font_id));
    let new_font_dict_id = doc.add_object(Object::Dictionary(font_dict));
    res_dict.set("Font", Object::Reference(new_font_dict_id));
    let new_res_id = doc.add_object(Object::Dictionary(res_dict));
    if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(|o| o.as_dict_mut()) {
        page_dict.set("Resources", Object::Reference(new_res_id));
    }
    Ok(())
}

/// 用 `q` ... 原内容 ... `Q` + 覆盖流 包裹页面 Contents，确保原页任何未闭合 CTM 变换都不会影响覆盖层坐标。
pub(crate) fn append_isolated_overlay_stream(
    doc: &mut Document,
    page_id: ObjectId,
    q_push_stream_id: ObjectId,
    overlay_ops: &str,
) -> Result<()> {
    let existing_refs: Vec<Object> = {
        let Ok(page_dict) = doc.get_object(page_id).and_then(|o| o.as_dict()) else {
            return Err(anyhow!("无效页面字典"));
        };
        match page_dict.get(b"Contents") {
            Ok(Object::Reference(cid)) => match doc.get_object(*cid) {
                Ok(Object::Array(arr)) => arr.clone(),
                _ => vec![Object::Reference(*cid)],
            },
            Ok(Object::Array(arr)) => arr.clone(),
            _ => Vec::new(),
        }
    };

    let mut full_overlay = String::with_capacity(overlay_ops.len() + 8);
    full_overlay.push_str("\nQ\n");
    full_overlay.push_str(overlay_ops);
    let overlay_id = doc.add_object(Stream::new(
        dictionary! { "Filter" => "FlateDecode" },
        compress_zlib(full_overlay.as_bytes()),
    ));

    let mut new_contents = Vec::with_capacity(existing_refs.len() + 2);
    new_contents.push(Object::Reference(q_push_stream_id));
    new_contents.extend(existing_refs);
    new_contents.push(Object::Reference(overlay_id));

    if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(|o| o.as_dict_mut()) {
        page_dict.set("Contents", Object::Array(new_contents));
    }
    Ok(())
}

fn is_forbidden_line_start(ch: char) -> bool {
    matches!(
        ch,
        '，' | '。' | '、' | '；' | '：' | '！' | '？' | '）' | '》' | '】' | '”' | '’' | ',' | '.' | ';' | ':' | '!' | '?' | ')' | ']'
    )
}

fn wrap_box_lines(text: &str, max_width_pt: f64, font_size: f64, ttf: Option<&ParsedTtf>) -> Vec<(String, f64, bool)> {
    // 返回 (行文本, 实测宽度, 是否段落末行)
    let mut out: Vec<(String, f64, bool)> = Vec::new();
    let max_w = max_width_pt.max(font_size * 1.2);
    for raw_para in text.lines() {
        let trimmed = raw_para.trim();
        if trimmed.is_empty() {
            continue;
        }
        let chars: Vec<char> = trimmed.chars().collect();
        let mut cur = String::new();
        let mut cur_w = 0.0f64;
        for (idx, &ch) in chars.iter().enumerate() {
            let cw = if let Some(f) = ttf {
                let gid = f.glyph_id(ch);
                (f.width_1000(gid) as f64 / 1000.0) * font_size
            } else if ch.is_ascii() {
                font_size * 0.54
            } else {
                font_size
            };
            // 避头标点：稍微宽容半个字宽，避免标点孤立掉到下一行行首
            let limit = if is_forbidden_line_start(ch) {
                max_w + font_size * 0.45
            } else {
                max_w
            };
            if !cur.is_empty() && cur_w + cw > limit {
                out.push((cur, cur_w, false));
                cur = String::new();
                cur_w = 0.0;
                if ch.is_whitespace() {
                    continue;
                }
            }
            cur.push(ch);
            cur_w += cw;
            if idx + 1 == chars.len() && !cur.is_empty() {
                out.push((cur, cur_w, true));
                cur = String::new();
                cur_w = 0.0;
            }
        }
        if !cur.is_empty() {
            out.push((cur, cur_w, true));
        }
    }
    out
}

fn estimate_initial_font_size(role: &str, box_w: f64, box_h: f64, char_count: usize) -> (f64, f64) {
    let base_leading = match role {
        "title" => 1.18,
        "heading" => 1.20,
        "caption" | "note" => 1.24,
        _ => 1.26,
    };
    let max_sz = match role {
        "title" => {
            if box_h <= 28.0 {
                (box_h * 0.78).clamp(11.0, 22.0)
            } else {
                (box_h * 0.42).clamp(13.0, 20.0)
            }
        }
        "heading" => (box_h * 0.72).clamp(9.0, 14.5),
        "caption" | "note" => 8.6f64.min((box_h * 0.65).max(7.2)),
        _ => {
            if box_h < 18.0 {
                (box_h * 0.68).clamp(7.0, 10.5)
            } else {
                // 依据框面积和字符量给出合理初始字号，避免大片段落起手太大浪费迭代
                let area = (box_w * box_h).max(100.0);
                let est = (area / (char_count.max(1) as f64 * 1.15)).sqrt();
                est.clamp(7.6, 10.4)
            }
        }
    };
    (max_sz, base_leading)
}

/// 自适应盒内排版算法：动态收窄字号与行距，确保中文译文稳妥贴合原始 PDF 版面框。
fn fit_text_in_box(
    text: &str,
    role: &str,
    inner_w: f64,
    inner_h: f64,
    ttf: Option<&ParsedTtf>,
) -> (f64, f64, Vec<(String, f64, bool)>, bool) {
    let char_count = text.chars().count();
    let (start_fs, start_lead) = estimate_initial_font_size(role, inner_w, inner_h, char_count);
    let min_fs = match role {
        "title" => 7.0,
        "heading" => 6.2,
        _ => 5.0,
    };

    let lead_steps = [start_lead, (start_lead - 0.08).max(1.10), 1.04];
    for &lead in &lead_steps {
        let mut fs = start_fs;
        while fs >= min_fs - 0.01 {
            let lines = wrap_box_lines(text, inner_w, fs, ttf);
            let total_h = if lines.is_empty() {
                0.0
            } else {
                fs + (lines.len().saturating_sub(1) as f64) * fs * lead
            };
            if total_h <= inner_h + 0.8 {
                return (fs, lead, lines, false);
            }
            fs -= 0.35;
        }
    }
    let lines = wrap_box_lines(text, inner_w, min_fs, ttf);
    (min_fs, 1.04, lines, true)
}

fn rects_overlap(a: [f64; 4], b: [f64; 4]) -> bool {
    a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]
}

fn escape_pdf_literal_ascii(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    out.push('(');
    for b in s.bytes() {
        match b {
            b'(' => out.push_str("\\("),
            b')' => out.push_str("\\)"),
            b'\\' => out.push_str("\\\\"),
            0x20..=0x7E => out.push(b as char),
            _ => out.push('?'),
        }
    }
    out.push(')');
    out
}

/// 100% 纯 Rust 逐框覆盖式（Box-Overlay）保版面译文与 PDF 编辑叠加生成器：
/// 直接加载原始 PDF，保留所有原图、矢量插图、表格、公式与双栏骨架，
/// 在对应坐标框内按需铺底并按自适应字号与裁切路径写入嵌入 TrueType 中文字形。
pub(crate) fn apply_box_overlay(doc: &mut Document, pages: &[OverlayPage]) -> Result<BoxOverlayReport> {
    let all_ascii = pages
        .iter()
        .all(|p| p.blocks.iter().all(|b| b.text.is_ascii()));
    let ttf_opt = match load_required_cjk_ttf() {
        Ok(f) => Some(f),
        Err(e) => {
            if all_ascii {
                None
            } else {
                return Err(e);
            }
        }
    };
    let pdf_pages = doc.get_pages(); // BTreeMap<u32, ObjectId> (1-based page_num -> ObjectId)
    let total_pdf_pages = pdf_pages.len();

    let mut used_gids: BTreeMap<u16, char> = BTreeMap::new();
    let mut page_overlays: Vec<(ObjectId, String)> = Vec::new();
    let mut report = BoxOverlayReport {
        pages: total_pdf_pages,
        mode: "box-overlay".to_string(),
        ..Default::default()
    };

    for pg in pages {
        let Some(&page_id) = pdf_pages.get(&pg.page_num) else {
            continue;
        };
        if pg.blocks.is_empty() {
            continue;
        }
        let geom = PageLayoutGeom::new(resolve_page_box(doc, page_id), resolve_page_rotation(doc, page_id));
        let pw = geom.width;
        let ph = geom.height;
        let sx = if pg.layout_width > 1.0 { pw / pg.layout_width } else { 1.0 };
        let sy = if pg.layout_height > 1.0 { ph / pg.layout_height } else { 1.0 };

        // 预先将障碍框（图片/表格/独立公式）换算到「显示页左下原点」局部坐标，
        // 后续整页 ops 会用 geom.layout_to_user_matrix() 包一层 cm 变换回去。
        let pdf_obstacles: Vec<[f64; 4]> = pg
            .obstacles
            .iter()
            .filter_map(|o| {
                let x0 = o[0] * sx;
                let x1 = o[2] * sx;
                let y_top = ph - o[1] * sy;
                let y_bot = ph - o[3] * sy;
                if x1 > x0 && y_top > y_bot {
                    Some([x0, y_bot, x1, y_top])
                } else {
                    None
                }
            })
            .collect();

        let mut ops = String::new();
        for blk in &pg.blocks {
            let trimmed = blk.text.trim();
            if trimmed.is_empty() {
                report.skipped += 1;
                continue;
            }
            let raw_x0 = (blk.box_rect[0] * sx).clamp(0.0, pw);
            let raw_x1 = (blk.box_rect[2] * sx).clamp(0.0, pw);
            let raw_y_top = (ph - blk.box_rect[1] * sy).clamp(0.0, ph);
            let raw_y_bot = (ph - blk.box_rect[3] * sy).clamp(0.0, ph);
            let box_w = raw_x1 - raw_x0;
            let box_h = raw_y_top - raw_y_bot;
            if box_w < 6.0 || box_h < 5.0 {
                report.skipped += 1;
                continue;
            }

            // 覆盖底框略微外扩 0.8pt 彻底遮盖原文抗锯齿边缘，遇障碍物则收紧避免误抹图表
            let mut pad = 0.8f64;
            let padded = [
                (raw_x0 - pad).max(0.0),
                (raw_y_bot - pad).max(0.0),
                (raw_x1 + pad).min(pw),
                (raw_y_top + pad).min(ph),
            ];
            let hits_obs = pdf_obstacles.iter().any(|&o| rects_overlap(padded, o));
            if hits_obs {
                pad = 0.0;
                if pdf_obstacles.iter().any(|&o| rects_overlap([raw_x0, raw_y_bot, raw_x1, raw_y_top], o)) {
                    report.collisions += 1;
                }
            }
            let cov_x = (raw_x0 - pad).max(0.0);
            let cov_y = (raw_y_bot - pad).max(0.0);
            let cov_w = ((raw_x1 + pad).min(pw) - cov_x).max(1.0);
            let cov_h = ((raw_y_top + pad).min(ph) - cov_y).max(1.0);

            let inset_x = 0.8f64.min(box_w * 0.04);
            let inset_y = 0.5f64.min(box_h * 0.05);
            let inner_w = (box_w - inset_x * 2.0).max(4.0);
            let inner_h = (box_h - inset_y * 2.0).max(4.0);

            let (fs, lead, lines, overflowed) =
                fit_text_in_box(trimmed, &blk.role, inner_w, inner_h, ttf_opt.as_ref());
            if overflowed {
                report.overflow += 1;
            }
            if lines.is_empty() {
                report.skipped += 1;
                continue;
            }

            // 1. 按需绘制铺白遮罩 + 严格盒内裁切路径（保证即使极端超长文本也绝不越界）
            if blk.transparent_bg {
                ops.push_str(&format!(
                    "q\n{raw_x0:.2} {raw_y_bot:.2} {box_w:.2} {box_h:.2} re W n\n"
                ));
            } else {
                let [fr, fg, fb] = blk.cover_fill;
                ops.push_str(&format!(
                    "q\n{fr:.3} {fg:.3} {fb:.3} rg\n{cov_x:.2} {cov_y:.2} {cov_w:.2} {cov_h:.2} re f\n\
                     {raw_x0:.2} {raw_y_bot:.2} {box_w:.2} {box_h:.2} re W n\n"
                ));
            }

            // 2. 逐行绘制文字
            let (tr, tg, tb) = if let Some([cr, cg, cb]) = blk.text_rgb {
                (cr.clamp(0.0, 1.0), cg.clamp(0.0, 1.0), cb.clamp(0.0, 1.0))
            } else {
                match blk.role.as_str() {
                    "title" => (0.04, 0.05, 0.08),
                    "heading" => (0.06, 0.08, 0.13),
                    "caption" | "note" => (0.14, 0.16, 0.21),
                    _ => (0.07, 0.08, 0.10),
                }
            };
            let ascent_ratio = ttf_opt
                .as_ref()
                .map(|f| (f.ascent as f64 / f.units_per_em as f64).clamp(0.75, 0.92))
                .unwrap_or(0.82);
            let mut baseline_y = raw_y_top - inset_y - fs * ascent_ratio;
            let line_step = fs * lead;
            let want_justify = blk.align == "justify" && box_w > pw * 0.22;
            let font_tag = if ttf_opt.is_some() { "FReadXZH" } else { "FReadXLatin" };

            for (line_txt, line_w, is_last_line) in &lines {
                if baseline_y < raw_y_bot - fs * 0.35 {
                    break;
                }
                let x_start = if blk.align == "center" || (blk.role == "title" && lines.len() <= 2 && *line_w < inner_w * 0.92) {
                    raw_x0 + inset_x + ((inner_w - *line_w).max(0.0) * 0.5)
                } else {
                    raw_x0 + inset_x
                };
                let char_cnt = line_txt.chars().count();
                let tc = if want_justify && !*is_last_line && char_cnt > 4 && *line_w > inner_w * 0.72 && *line_w < inner_w {
                    ((inner_w - *line_w) / (char_cnt - 1) as f64).min(fs * 0.22)
                } else {
                    0.0
                };

                ops.push_str(&format!(
                    "BT\n/{font_tag} {fs:.2} Tf\n{tr:.3} {tg:.3} {tb:.3} rg\n{tc:.3} Tc\n{x_start:.2} {baseline_y:.2} Td\n"
                ));
                if let Some(ref ttf) = ttf_opt {
                    ops.push_str(&format!("{} Tj\n0 Tc\nET\n", encode_hex_gids(line_txt, ttf, &mut used_gids)));
                } else {
                    ops.push_str(&format!("{} Tj\n0 Tc\nET\n", escape_pdf_literal_ascii(line_txt)));
                }
                baseline_y -= line_step;
            }
            ops.push_str("Q\n");
            report.blocks += 1;
        }

        if !ops.is_empty() {
            // 统一套一层变换矩阵：op 内坐标全部是显示页左下原点局部坐标，
            // 由 /Rotate 旋转 + MediaBox 原点平移换算回 PDF 用户空间。
            let [a, b, c, d, e, f] = geom.layout_to_user_matrix();
            let wrapped = format!("q\n{a:.6} {b:.6} {c:.6} {d:.6} {e:.3} {f:.3} cm\n{ops}Q\n");
            page_overlays.push((page_id, wrapped));
        }
    }

    if !page_overlays.is_empty() {
        let (font_key, font_id) = if let Some(ref ttf) = ttf_opt {
            ("FReadXZH", embed_cjk_font_into_doc(doc, ttf, &used_gids))
        } else {
            (
                "FReadXLatin",
                doc.add_object(dictionary! {
                    "Type" => "Font",
                    "Subtype" => "Type1",
                    "BaseFont" => "Helvetica",
                }),
            )
        };
        let q_push_id = doc.add_object(Stream::new(dictionary! {}, b"q\n".to_vec()));
        for (page_id, ops) in &page_overlays {
            attach_font_to_page(doc, *page_id, font_key, font_id)?;
            append_isolated_overlay_stream(doc, *page_id, q_push_id, ops)?;
        }
    }

    Ok(report)
}

pub fn generate_box_overlay_pdf(
    source_pdf_path: &Path,
    pages: &[OverlayPage],
    output_path: &Path,
) -> Result<BoxOverlayReport> {
    let mut doc = Document::load(source_pdf_path)
        .map_err(|e| anyhow!("加载原始 PDF 失败 ({}): {e}", source_pdf_path.display()))?;
    let mut report = apply_box_overlay(&mut doc, pages)?;

    if let Some(parent) = output_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp_path = output_path.with_extension("pdf.tmp");
    doc.save(&tmp_path)?;
    std::fs::rename(&tmp_path, output_path)?;
    report.bytes = std::fs::metadata(output_path)?.len();
    Ok(report)
}

fn mul_mat(a: [f64; 6], b: [f64; 6]) -> [f64; 6] {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

/// 判断某字体资源每个字符码占多少字节：Type0 / Identity-* 等 CID 复合字体为 2，简单字体为 1。
/// 旧实现直接用字节长度当字数，Identity-H 字体每个字形被算成 2 个，宽度翻倍后会侵入相邻栏。
fn font_code_bytes(font_dict: &lopdf::Dictionary) -> usize {
    if let Ok(subtype) = font_dict.get(b"Subtype").and_then(|o| o.as_name()) {
        if subtype == b"Type0" {
            return 2;
        }
    }
    if let Ok(enc) = font_dict.get(b"Encoding").and_then(|o| o.as_name()) {
        if enc.starts_with(b"Identity") {
            return 2;
        }
    }
    1
}

fn dictionary_font_code_map(doc: &Document, resources: &lopdf::Dictionary) -> HashMap<Vec<u8>, usize> {
    let mut map = HashMap::new();
    let font_obj = match resources.get(b"Font") {
        Ok(Object::Reference(id)) => doc.get_object(*id).ok(),
        Ok(other) => Some(other),
        Err(_) => None,
    };
    if let Some(fonts) = font_obj.and_then(|o| o.as_dict().ok()) {
        for (name, obj) in fonts.iter() {
            let code_bytes = match obj {
                Object::Reference(id) => doc
                    .get_object(*id)
                    .ok()
                    .and_then(|o| o.as_dict().ok())
                    .map(font_code_bytes)
                    .unwrap_or(1),
                other => other.as_dict().ok().map(font_code_bytes).unwrap_or(1),
            };
            map.insert(name.clone(), code_bytes);
        }
    }
    map
}

fn glyph_count(last: Option<&Object>, code_bytes: usize) -> usize {
    let cb = code_bytes.max(1);
    let codes = |bytes: &[u8]| -> usize {
        if bytes.is_empty() {
            0
        } else {
            (bytes.len() + cb - 1) / cb
        }
    };
    match last {
        Some(Object::String(bytes, _)) => codes(bytes),
        Some(Object::Array(arr)) => arr
            .iter()
            .map(|item| match item {
                Object::String(bytes, _) => codes(bytes),
                _ => 0,
            })
            .sum(),
        _ => 0,
    }
}

struct FormXObject {
    content: Vec<u8>,
    resources: Option<lopdf::Dictionary>,
    matrix: [f64; 6],
}

fn resolve_form_xobject(
    doc: &Document,
    resources: &lopdf::Dictionary,
    xname: &[u8],
) -> Option<FormXObject> {
    let xobjects = match resources.get(b"XObject").ok()? {
        Object::Reference(id) => doc.get_object(*id).ok()?.as_dict().ok()?,
        Object::Dictionary(d) => d,
        _ => return None,
    };
    let xref = xobjects.get(xname).ok()?;
    let xobj = match xref {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    let stream = xobj.as_stream().ok()?;
    let dict = &stream.dict;
    let subtype = dict.get(b"Subtype").ok()?.as_name().ok()?;
    if subtype != b"Form" {
        return None;
    }
    // 未压缩的 Form 流没有 /Filter，decompressed_content() 会报错，需回退到原始 content
    let content = stream
        .decompressed_content()
        .unwrap_or_else(|_| stream.content.clone());
    let nested_resources = match dict.get(b"Resources").ok() {
        Some(Object::Reference(id)) => doc.get_object(*id).ok().and_then(|o| o.as_dict().ok()).cloned(),
        Some(Object::Dictionary(d)) => Some(d.clone()),
        _ => None,
    };
    let matrix = dict
        .get(b"Matrix")
        .ok()
        .and_then(|o| o.as_array().ok())
        .and_then(|arr| {
            if arr.len() < 6 {
                return None;
            }
            Some([
                obj_to_f64(&arr[0])?,
                obj_to_f64(&arr[1])?,
                obj_to_f64(&arr[2])?,
                obj_to_f64(&arr[3])?,
                obj_to_f64(&arr[4])?,
                obj_to_f64(&arr[5])?,
            ])
        })
        .unwrap_or([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    Some(FormXObject {
        content,
        resources: nested_resources,
        matrix,
    })
}

struct ExtractState<'a> {
    doc: &'a Document,
    geom: PageLayoutGeom,
    lines: Vec<([f64; 4], f64)>,
}

impl<'a> ExtractState<'a> {
    fn collect_content(
        &mut self,
        raw: &[u8],
        resources: &lopdf::Dictionary,
        base_ctm: [f64; 6],
        depth: usize,
    ) {
        if depth > 8 {
            return;
        }
        let Ok(content) = Content::decode(raw) else {
            return;
        };
        let font_code_map = dictionary_font_code_map(self.doc, resources);
        let geom = self.geom;
        let mut code_bytes = 1usize;
        let mut ctm_stack: Vec<[f64; 6]> = vec![base_ctm];
        let mut tm = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        let mut tlm = tm;
        let mut font_sz = 10.0f64;
        let mut leading = 12.0f64;

        for op in &content.operations {
            match op.operator.as_str() {
                "q" => {
                    let top = *ctm_stack.last().unwrap_or(&[1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
                    ctm_stack.push(top);
                }
                "Q" => {
                    if ctm_stack.len() > 1 {
                        ctm_stack.pop();
                    }
                }
                "cm" if op.operands.len() >= 6 => {
                    if let (Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)) = (
                        obj_to_f64(&op.operands[0]),
                        obj_to_f64(&op.operands[1]),
                        obj_to_f64(&op.operands[2]),
                        obj_to_f64(&op.operands[3]),
                        obj_to_f64(&op.operands[4]),
                        obj_to_f64(&op.operands[5]),
                    ) {
                        if let Some(top) = ctm_stack.last_mut() {
                            *top = mul_mat([a, b, c, d, e, f], *top);
                        }
                    }
                }
                "BT" => {
                    tm = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
                    tlm = tm;
                }
                "Tf" if op.operands.len() >= 2 => {
                    if let Object::Name(name) = &op.operands[0] {
                        code_bytes = font_code_map.get(name).copied().unwrap_or(1);
                    }
                    if let Some(sz) = obj_to_f64(&op.operands[1]) {
                        font_sz = sz.abs().clamp(4.0, 48.0);
                    }
                }
                "TL" if !op.operands.is_empty() => {
                    if let Some(l) = obj_to_f64(&op.operands[0]) {
                        leading = l.abs().clamp(4.0, 64.0);
                    }
                }
                "Tm" if op.operands.len() >= 6 => {
                    if let (Some(a), Some(b), Some(c), Some(d), Some(e), Some(f)) = (
                        obj_to_f64(&op.operands[0]),
                        obj_to_f64(&op.operands[1]),
                        obj_to_f64(&op.operands[2]),
                        obj_to_f64(&op.operands[3]),
                        obj_to_f64(&op.operands[4]),
                        obj_to_f64(&op.operands[5]),
                    ) {
                        tm = [a, b, c, d, e, f];
                        tlm = tm;
                    }
                }
                "Td" | "TD" if op.operands.len() >= 2 => {
                    if let (Some(tx), Some(ty)) = (obj_to_f64(&op.operands[0]), obj_to_f64(&op.operands[1])) {
                        if op.operator == "TD" {
                            leading = (-ty).abs().max(4.0);
                        }
                        tlm = mul_mat([1.0, 0.0, 0.0, 1.0, tx, ty], tlm);
                        tm = tlm;
                    }
                }
                "T*" => {
                    tlm = mul_mat([1.0, 0.0, 0.0, 1.0, 0.0, -leading], tlm);
                    tm = tlm;
                }
                "Tj" | "TJ" | "'" | "\"" => {
                    let glyphs = glyph_count(op.operands.last(), code_bytes);
                    if glyphs == 0 {
                        continue;
                    }
                    let ctm = *ctm_stack.last().unwrap_or(&[1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
                    let m = mul_mat(tm, ctm);
                    let base_scale = m[0].hypot(m[1]);
                    let up_scale = m[2].hypot(m[3]);
                    if base_scale < 1e-6 || up_scale < 1e-6 {
                        continue;
                    }
                    let eff_fs = (font_sz * up_scale).clamp(5.0, 36.0);
                    let est_w = glyphs as f64 * eff_fs * 0.46;
                    if est_w <= 4.0 {
                        continue;
                    }
                    let (p0x, p0y) = (m[4], m[5]);
                    let base_ly = geom.user_to_layout(p0x, p0y).1;
                    if base_ly <= 18.0 || base_ly >= geom.height - 18.0 {
                        continue;
                    }
                    let ux = m[0] / base_scale;
                    let uy = m[1] / base_scale;
                    let vx = m[2] / up_scale;
                    let vy = m[3] / up_scale;
                    let adv = (ux * est_w, uy * est_w);
                    let up = (vx * eff_fs * 0.9, vy * eff_fs * 0.9);
                    let down = (-vx * eff_fs * 0.25, -vy * eff_fs * 0.25);
                    let corners = [
                        (p0x + up.0, p0y + up.1),
                        (p0x + adv.0 + up.0, p0y + adv.1 + up.1),
                        (p0x + down.0, p0y + down.1),
                        (p0x + adv.0 + down.0, p0y + adv.1 + down.1),
                    ];
                    let mut lx0 = f64::INFINITY;
                    let mut ly0 = f64::INFINITY;
                    let mut lx1 = f64::NEG_INFINITY;
                    let mut ly1 = f64::NEG_INFINITY;
                    for (cx, cy) in corners {
                        let (lx, ly) = geom.user_to_layout(cx, cy);
                        lx0 = lx0.min(lx);
                        lx1 = lx1.max(lx);
                        ly0 = ly0.min(ly);
                        ly1 = ly1.max(ly);
                    }
                    let b = [
                        lx0.clamp(0.0, geom.width),
                        ly0.clamp(0.0, geom.height),
                        lx1.clamp(0.0, geom.width),
                        ly1.clamp(0.0, geom.height),
                    ];
                    if b[2] - b[0] > 6.0 && b[3] - b[1] > 3.0 {
                        self.lines.push((b, eff_fs));
                    }
                }
                "Do" => {
                    if let Some(Object::Name(xname)) = op.operands.first() {
                        if let Some(form) = resolve_form_xobject(self.doc, resources, xname) {
                            let cur_ctm = *ctm_stack.last().unwrap_or(&[1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
                            let new_ctm = mul_mat(form.matrix, cur_ctm);
                            let res = form.resources.as_ref().unwrap_or(resources);
                            self.collect_content(&form.content, res, new_ctm, depth + 1);
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

/// 纯 Rust PDF 内容流文本框提取器：直接解析 PDF 原始文本操作符（支持 Form XObject 递归、
/// `/Rotate` 页面旋转、用户空间旋转文本矩阵、CID 双字节字体宽度），聚类出分栏段落边界框。
pub fn extract_pdf_paragraph_boxes(source_pdf_path: &Path) -> Result<Vec<(u32, f64, f64, Vec<[f64; 4]>)>> {
    let doc = Document::load(source_pdf_path)?;
    let pages = doc.get_pages();
    let mut result = Vec::with_capacity(pages.len());

    for (page_num, page_id) in pages {
        let geom = PageLayoutGeom::new(
            resolve_page_box(&doc, page_id),
            resolve_page_rotation(&doc, page_id),
        );
        let pw = geom.width;
        let ph = geom.height;

        let resources = resolve_inherited_resources(&doc, page_id);
        let mut state = ExtractState {
            doc: &doc,
            geom,
            lines: Vec::new(),
        };
        if let Ok(raw_content) = doc.get_page_content(page_id) {
            state.collect_content(&raw_content, &resources, [1.0, 0.0, 0.0, 1.0, 0.0, 0.0], 0);
        }
        let mut lines = std::mem::take(&mut state.lines);

        // 合并同一水平行片断，再按栏聚类为段落框
        lines.sort_by(|a, b| a.0[1].total_cmp(&b.0[1]).then(a.0[0].total_cmp(&b.0[0])));
        let mut merged_lines: Vec<([f64; 4], f64)> = Vec::new();
        for (b, fs) in lines {
            if let Some((prev, pfs)) = merged_lines.last_mut() {
                let same_y = (b[1] - prev[1]).abs() < (*pfs * 0.55);
                let close_x = b[0] <= prev[2] + (*pfs * 2.2) && b[0] >= prev[0] - 4.0;
                if same_y && close_x {
                    prev[0] = prev[0].min(b[0]);
                    prev[1] = prev[1].min(b[1]);
                    prev[2] = prev[2].max(b[2]);
                    prev[3] = prev[3].max(b[3]);
                    *pfs = (*pfs + fs) * 0.5;
                    continue;
                }
            }
            merged_lines.push((b, fs));
        }

        // 按栏（左栏/右栏/通栏）聚类成段落块
        let mut para_boxes: Vec<([f64; 4], f64)> = Vec::new();
        for (b, fs) in merged_lines {
            let mut merged = false;
            for (pb, pfs) in para_boxes.iter_mut().rev().take(4) {
                let x_aligned = (b[0] - pb[0]).abs() < 28.0 && (b[2] - pb[2]).abs() < pw * 0.35;
                let y_gap = b[1] - pb[3];
                if x_aligned && y_gap >= -(*pfs * 0.5) && y_gap <= (*pfs * 1.45) {
                    pb[0] = pb[0].min(b[0]);
                    pb[2] = pb[2].max(b[2]);
                    pb[3] = pb[3].max(b[3]);
                    merged = true;
                    break;
                }
            }
            if !merged {
                para_boxes.push((b, fs));
            }
        }

        let boxes: Vec<[f64; 4]> = para_boxes
            .into_iter()
            .map(|(b, _)| b)
            .filter(|b| (b[2] - b[0]) > 48.0 && (b[3] - b[1]) > 8.0)
            .collect();
        result.push((page_num, pw, ph, boxes));
    }

    Ok(result)
}

/// 从源 PDF 内容流提取每页文本片断的真实有效字号与布局坐标，供 RPR 引擎估算准确字号。
/// 当 `target_page_num` 为 `Some(p)`（1 起）时仅解析该页，显著降低单页渲染耗时。
pub fn extract_pdf_page_font_spans(
    source_pdf_path: &Path,
    target_page_num: Option<u32>,
) -> Result<HashMap<u32, (f64, f64, Vec<PdfFontSpan>)>> {
    let doc = Document::load(source_pdf_path)?;
    let pages = doc.get_pages();
    let mut out = HashMap::new();
    for (page_num, page_id) in pages {
        if let Some(want) = target_page_num {
            if page_num != want {
                continue;
            }
        }
        let geom = PageLayoutGeom::new(
            resolve_page_box(&doc, page_id),
            resolve_page_rotation(&doc, page_id),
        );
        let pw = geom.width;
        let ph = geom.height;
        let resources = resolve_inherited_resources(&doc, page_id);
        let mut state = ExtractState {
            doc: &doc,
            geom,
            lines: Vec::new(),
        };
        if let Ok(raw_content) = doc.get_page_content(page_id) {
            state.collect_content(&raw_content, &resources, [1.0, 0.0, 0.0, 1.0, 0.0, 0.0], 0);
        }
        let spans = state
            .lines
            .into_iter()
            .filter(|(b, fs)| b.iter().all(|v| v.is_finite()) && fs.is_finite() && *fs >= 4.0)
            .map(|(bbox, font_size)| PdfFontSpan { bbox, font_size })
            .collect();
        out.insert(page_num, (pw, ph, spans));
    }
    Ok(out)
}

/// 递归 XY-Cut：按几何位置把文本框排成自然阅读顺序
/// （双栏：先左栏自上而下，再右栏自上而下；通栏标题先于下文；单栏：自上而下）。
pub fn order_boxes_reading_order(boxes: Vec<[f64; 4]>, _page_width: f64, _page_height: f64) -> Vec<[f64; 4]> {
    fn recurse(boxes: &[[f64; 4]], out: &mut Vec<[f64; 4]>, depth: usize) {
        if boxes.is_empty() {
            return;
        }
        if boxes.len() == 1 {
            out.push(boxes[0]);
            return;
        }
        if depth > 24 {
            let mut fallback = boxes.to_vec();
            fallback.sort_by(|a, b| a[1].total_cmp(&b[1]).then(a[0].total_cmp(&b[0])));
            out.extend(fallback);
            return;
        }

        // 垂直切分（识别栏间隙）：按 x0 排序后找最大「前缀右边界 < 后缀左边界」间隙
        let mut by_x = boxes.to_vec();
        by_x.sort_by(|a, b| a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1])));
        let mut prefix_max = vec![f64::NEG_INFINITY; by_x.len()];
        let mut cur_max = f64::NEG_INFINITY;
        for (i, b) in by_x.iter().enumerate() {
            cur_max = cur_max.max(b[2]);
            prefix_max[i] = cur_max;
        }
        let mut suffix_min = vec![f64::INFINITY; by_x.len()];
        let mut cur_min = f64::INFINITY;
        for i in (0..by_x.len()).rev() {
            cur_min = cur_min.min(by_x[i][0]);
            suffix_min[i] = cur_min;
        }
        let mut best_gap = 0.0f64;
        let mut best_split: Option<usize> = None;
        for i in 0..by_x.len().saturating_sub(1) {
            let gap = suffix_min[i + 1] - prefix_max[i];
            if gap > best_gap {
                best_gap = gap;
                best_split = Some(i + 1);
            }
        }
        if let Some(k) = best_split {
            if best_gap >= 6.0 {
                recurse(&by_x[..k], out, depth + 1);
                recurse(&by_x[k..], out, depth + 1);
                return;
            }
        }

        // 水平切分（段落/标题之间的垂直间距）
        let mut by_y = boxes.to_vec();
        by_y.sort_by(|a, b| a[1].total_cmp(&b[1]).then(a[0].total_cmp(&b[0])));
        let mut prefix_bottom = vec![f64::NEG_INFINITY; by_y.len()];
        let mut cur_bottom = f64::NEG_INFINITY;
        for (i, b) in by_y.iter().enumerate() {
            cur_bottom = cur_bottom.max(b[3]);
            prefix_bottom[i] = cur_bottom;
        }
        let mut suffix_top = vec![f64::INFINITY; by_y.len()];
        let mut cur_top = f64::INFINITY;
        for i in (0..by_y.len()).rev() {
            cur_top = cur_top.min(by_y[i][1]);
            suffix_top[i] = cur_top;
        }
        let mut best_y_gap = 0.0f64;
        let mut best_y_split: Option<usize> = None;
        for i in 0..by_y.len().saturating_sub(1) {
            let gap = suffix_top[i + 1] - prefix_bottom[i];
            if gap > best_y_gap {
                best_y_gap = gap;
                best_y_split = Some(i + 1);
            }
        }
        if let Some(k) = best_y_split {
            if best_y_gap >= 3.0 {
                recurse(&by_y[..k], out, depth + 1);
                recurse(&by_y[k..], out, depth + 1);
                return;
            }
        }
        out.extend(by_y);
    }

    let mut out = Vec::with_capacity(boxes.len());
    recurse(&boxes, &mut out, 0);
    out
}

/// 按句末标点切分句子（保留标点），用于文本框数量与段落数不一致时按几何容量分配。
fn split_sentences(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut cur = String::new();
    for (i, &ch) in chars.iter().enumerate() {
        cur.push(ch);
        let is_cjk_end = matches!(ch, '。' | '！' | '？' | '；');
        let is_ascii_end = matches!(ch, '.' | '!' | '?' | ';');
        let next_break = i + 1 >= chars.len() || chars[i + 1].is_whitespace();
        if is_cjk_end || (is_ascii_end && next_break) {
            let t = cur.trim();
            if !t.is_empty() {
                out.push(t.to_string());
            }
            cur.clear();
        }
    }
    let t = cur.trim();
    if !t.is_empty() {
        out.push(t.to_string());
    }
    out
}

fn concat_units(parts: &[String]) -> String {
    let mut out = String::new();
    for p in parts {
        let p = p.trim();
        if p.is_empty() {
            continue;
        }
        if let (Some(last), Some(first)) = (out.chars().last(), p.chars().next()) {
            if last.is_ascii_alphanumeric() && first.is_ascii_alphanumeric() {
                out.push(' ');
            }
        }
        out.push_str(p);
    }
    out
}

/// 当句子单元数少于文本框数时，继续按标点/中点把最长单元拆细，保证每个框都能分到内容，
/// 避免少量段落只覆盖第一个框、其余框残留英文原文。
fn chunk_units_to_at_least(mut units: Vec<String>, needed: usize) -> Vec<String> {
    while units.len() < needed {
        let Some((idx, _)) = units
            .iter()
            .enumerate()
            .max_by_key(|(_, u)| u.chars().count())
        else {
            break;
        };
        let chars: Vec<char> = units[idx].chars().collect();
        if chars.len() <= 1 {
            break;
        }
        let mid = chars.len() / 2;
        let split_at = (1..chars.len())
            .min_by_key(|&i| {
                (
                    (i as isize - mid as isize).abs(),
                    if matches!(chars[i - 1], '，' | ',' | '、' | '；' | ';' | '：' | ':' | '。' | '.') {
                        0
                    } else {
                        1
                    },
                )
            })
            .unwrap_or(mid);
        let left: String = chars[..split_at].iter().collect();
        let right: String = chars[split_at..].iter().collect();
        if left.trim().is_empty() || right.trim().is_empty() {
            break;
        }
        units[idx] = left;
        units.insert(idx + 1, right);
    }
    units
}

/// 将译文段落按「几何面积 + 阅读顺序」映射到文本框，而不是按索引均分：
/// - 数量一致时一段对一框（最常见且最准确）；
/// - 数量不等时按文本框面积占比切分/合并句子，保持顺序且不丢译文。
/// 返回长度与 `boxes` 相同的文本向量；某框分不到内容时为空串。
pub fn assign_text_to_boxes(
    boxes: &[[f64; 4]],
    paragraphs: &[String],
    _page_width: f64,
    _page_height: f64,
) -> Vec<String> {
    let n = boxes.len();
    if n == 0 {
        return Vec::new();
    }
    let non_empty: Vec<&String> = paragraphs.iter().filter(|p| !p.trim().is_empty()).collect();
    if non_empty.is_empty() {
        return vec![String::new(); n];
    }
    if non_empty.len() == n {
        return non_empty.iter().map(|s| s.trim().to_string()).collect();
    }

    let mut units: Vec<String> = Vec::new();
    for p in &non_empty {
        let sents = split_sentences(p.trim());
        if sents.is_empty() {
            units.push(p.trim().to_string());
        } else {
            units.extend(sents);
        }
    }
    if units.is_empty() {
        return vec![String::new(); n];
    }
    if units.len() < n {
        units = chunk_units_to_at_least(units, n);
    }

    let caps: Vec<f64> = boxes
        .iter()
        .map(|b| {
            let w = (b[2] - b[0]).max(1.0);
            let h = (b[3] - b[1]).max(1.0);
            w * h
        })
        .collect();
    let total_cap: f64 = caps.iter().sum::<f64>().max(1.0);
    let total_chars: usize = units.iter().map(|u| u.chars().count()).sum::<usize>().max(1);

    let mut out = vec![String::new(); n];
    let mut ui = 0usize;
    for bi in 0..n {
        if ui >= units.len() {
            break;
        }
        let parts: Vec<String>;
        if bi + 1 == n {
            // 最后一个框接收全部剩余内容，确保不丢译文
            parts = units[ui..].to_vec();
            ui = units.len();
        } else {
            let remaining_boxes_after = n - bi - 1;
            let desired = total_chars as f64 * caps[bi] / total_cap;
            let mut taken: Vec<String> = Vec::new();
            let mut box_chars = 0usize;
            loop {
                if ui >= units.len() {
                    break;
                }
                let remaining_units = units.len() - ui;
                // 给后续每个框至少预留 1 个句子单元
                if !taken.is_empty() && remaining_units <= remaining_boxes_after {
                    break;
                }
                if !taken.is_empty() && box_chars as f64 >= desired && remaining_units > remaining_boxes_after {
                    break;
                }
                let next = &units[ui];
                taken.push(next.clone());
                box_chars += next.chars().count();
                ui += 1;
            }
            parts = taken;
        }
        out[bi] = concat_units(&parts);
    }
    out
}

/// 生成仅包含单页逐框覆盖译文的 PDF 字节流（供阅读器单页保版面查看/下载）。
pub fn render_single_page_overlay_pdf_with_report(
    source_pdf_path: &Path,
    page: &OverlayPage,
) -> Result<(Vec<u8>, BoxOverlayReport)> {
    let mut doc = Document::load(source_pdf_path)?;
    if !doc.get_pages().contains_key(&page.page_num) {
        return Err(anyhow!("PDF 中不存在第 {} 页", page.page_num));
    }
    // 先在原文档上为目标页叠加覆盖层，再删除其余页面（纯内存，不依赖临时目录）
    let report = apply_box_overlay(&mut doc, std::slice::from_ref(page))?;
    let keep_num = page.page_num;
    let to_delete: Vec<u32> = doc
        .get_pages()
        .keys()
        .copied()
        .filter(|&n| n != keep_num)
        .collect();
    if !to_delete.is_empty() {
        doc.delete_pages(&to_delete);
    }
    let mut buf = Vec::new();
    doc.save_to(&mut buf)?;
    Ok((buf, report))
}

pub fn render_single_page_overlay_pdf_bytes(
    source_pdf_path: &Path,
    page: &OverlayPage,
) -> Result<Vec<u8>> {
    Ok(render_single_page_overlay_pdf_with_report(source_pdf_path, page)?.0)
}

/// 抽取原 PDF 的单页副本（不叠加译文），用于公式/图表页或没有可译正文时原样返回。
pub fn extract_single_page_pdf_bytes(source_pdf_path: &Path, page_num: u32) -> Result<Vec<u8>> {
    let mut doc = Document::load(source_pdf_path)?;
    if !doc.get_pages().contains_key(&page_num) {
        return Err(anyhow!("PDF 中不存在第 {} 页", page_num));
    }
    let to_delete: Vec<u32> = doc
        .get_pages()
        .keys()
        .copied()
        .filter(|&n| n != page_num)
        .collect();
    if !to_delete.is_empty() {
        doc.delete_pages(&to_delete);
    }
    let mut buf = Vec::new();
    doc.save_to(&mut buf)?;
    Ok(buf)
}

fn build_translated_pdf_document(
    title: &str,
    pages: &[TranslatedPageInput],
) -> Result<(Document, usize)> {
    let ttf = load_required_cjk_ttf()?;
    let mut doc = Document::with_version("1.4");
    let pages_id = doc.new_object_id();

    let page_w = 595.28f64;
    let page_h = 841.89f64;
    let margin_x = 50.0f64;
    let margin_top = 56.0f64;
    let margin_bottom = 52.0f64;
    let content_w = page_w - margin_x * 2.0;

    let mut used_gids: BTreeMap<u16, char> = BTreeMap::new();
    let mut page_streams: Vec<String> = Vec::new();

    // 排版所有译文页（自动跨页防溢出）
    let mut cur_stream = String::new();
    let mut cur_y = page_h - margin_top;
    let mut out_page_idx = 1usize;

    let flush_page = |stream: &mut String, idx: usize, page_streams: &mut Vec<String>, used: &mut BTreeMap<u16, char>| {
        // 页脚页码
        let footer = format!("ReadX Rust 译文 · 第 {} 页", idx);
        stream.push_str("BT\n/F1 8.5 Tf\n0.45 0.48 0.54 rg\n");
        stream.push_str(&format!("{:.2} {:.2} Td\n", page_w / 2.0 - 48.0, 26.0));
        stream.push_str(&format!("{} Tj\nET\n", encode_hex_gids(&footer, &ttf, used)));
        page_streams.push(std::mem::take(stream));
    };

    // 首页标题栏
    let title_lines = wrap_text_lines(title, content_w, 16.0, Some(&ttf));
    for line in &title_lines {
        cur_stream.push_str("BT\n/F1 16 Tf\n0.08 0.11 0.18 rg\n");
        cur_stream.push_str(&format!("{:.2} {:.2} Td\n", margin_x, cur_y));
        cur_stream.push_str(&format!("{} Tj\nET\n", encode_hex_gids(line, &ttf, &mut used_gids)));
        cur_y -= 23.0;
    }
    cur_stream.push_str(&format!(
        "0.84 0.87 0.91 RG\n0.6 w\n{:.2} {:.2} m {:.2} {:.2} l S\n",
        margin_x,
        cur_y + 6.0,
        page_w - margin_x,
        cur_y + 6.0
    ));
    cur_y -= 14.0;

    for pg in pages {
        // 原文页分隔眉
        if cur_y < margin_bottom + 42.0 {
            flush_page(&mut cur_stream, out_page_idx, &mut page_streams, &mut used_gids);
            out_page_idx += 1;
            cur_y = page_h - margin_top;
        }
        let hdr = if pg.heading.is_empty() {
            format!("── 原文第 {} 页 ──", pg.page_num)
        } else {
            pg.heading.clone()
        };
        cur_stream.push_str("BT\n/F1 10.5 Tf\n0.16 0.36 0.68 rg\n");
        cur_stream.push_str(&format!("{:.2} {:.2} Td\n", margin_x, cur_y));
        cur_stream.push_str(&format!("{} Tj\nET\n", encode_hex_gids(&hdr, &ttf, &mut used_gids)));
        cur_y -= 19.0;

        for para in &pg.paragraphs {
            let lines = wrap_text_lines(para, content_w, 10.5, Some(&ttf));
            for line in lines {
                if cur_y < margin_bottom + 16.0 {
                    flush_page(&mut cur_stream, out_page_idx, &mut page_streams, &mut used_gids);
                    out_page_idx += 1;
                    cur_y = page_h - margin_top;
                }
                cur_stream.push_str("BT\n/F1 10.5 Tf\n0.11 0.13 0.17 rg\n");
                cur_stream.push_str(&format!("{:.2} {:.2} Td\n", margin_x, cur_y));
                cur_stream.push_str(&format!("{} Tj\nET\n", encode_hex_gids(&line, &ttf, &mut used_gids)));
                cur_y -= 16.5;
            }
            cur_y -= 7.5;
        }
    }

    if !cur_stream.is_empty() || page_streams.is_empty() {
        flush_page(&mut cur_stream, out_page_idx, &mut page_streams, &mut used_gids);
    }

    // 注册字体对象（复用统一 TrueType Identity-H 嵌入逻辑）
    let font_id = embed_cjk_font_into_doc(&mut doc, &ttf, &used_gids);

    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! { "F1" => font_id },
    });

    let mut kids: Vec<Object> = Vec::with_capacity(page_streams.len());
    for raw in &page_streams {
        let compressed = compress_zlib(raw.as_bytes());
        let content_id = doc.add_object(Stream::new(
            dictionary! { "Filter" => "FlateDecode" },
            compressed,
        ));
        let pid = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), page_w.into(), page_h.into()],
            "Resources" => resources_id,
            "Contents" => content_id,
        });
        kids.push(pid.into());
    }

    let total_pages = kids.len();
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => total_pages as i64,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    Ok((doc, total_pages))
}

/// 生成包含中文译文的真实 PDF 文件（流式排版兜底），返回写入字节数和总页数。
pub fn generate_translated_pdf(
    title: &str,
    pages: &[TranslatedPageInput],
    output_path: &Path,
) -> Result<(u64, usize)> {
    let (mut doc, total_pages) = build_translated_pdf_document(title, pages)?;
    if let Some(parent) = output_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp_path = output_path.with_extension("pdf.tmp");
    doc.save(&tmp_path)?;
    std::fs::rename(&tmp_path, output_path)?;
    let size = std::fs::metadata(output_path)?.len();
    Ok((size, total_pages))
}

/// 生成译文 PDF 并直接返回字节流（纯内存，不落盘、不依赖临时目录）。
pub fn generate_translated_pdf_bytes(
    title: &str,
    pages: &[TranslatedPageInput],
) -> Result<Vec<u8>> {
    let (mut doc, _) = build_translated_pdf_document(title, pages)?;
    let mut buf = Vec::new();
    doc.save_to(&mut buf)?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cjk_pdf_generates_valid_pdf_loadable_by_lopdf() {
        let dir = std::env::temp_dir().join("readx_cjk_pdf_test");
        let _ = std::fs::create_dir_all(&dir);
        let out = dir.join("sample_zh.pdf");
        let pages = vec![TranslatedPageInput {
            page_num: 1,
            heading: "第 1 页 · 摘要".into(),
            paragraphs: vec![
                "锥束 CT（CBCT）稀疏视角重建算法结合扩散先验与三维高斯泼溅（3DGS），显著提升 PSNR 与 SSIM 指标。".into(),
                "This bilingual line verifies mixed ASCII and 中文 rendering with Identity-H CIDFontType2.".into(),
            ],
        }];
        let (bytes, count) = generate_translated_pdf("ReadX 纯 Rust 中文译文测试", &pages, &out).unwrap();
        assert!(bytes > 500);
        assert_eq!(count, 1);
        let loaded = lopdf::Document::load(&out).expect("generated PDF should load cleanly");
        assert_eq!(loaded.get_pages().len(), 1);

        // 实时渲染走纯内存生成，不依赖临时文件
        let mem_bytes = generate_translated_pdf_bytes("ReadX 内存译文测试", &pages).unwrap();
        assert!(mem_bytes.starts_with(b"%PDF"));
        let mem_loaded = Document::load_mem(&mem_bytes).expect("in-memory generated PDF should load cleanly");
        assert_eq!(mem_loaded.get_pages().len(), 1);

        let _ = std::fs::remove_file(&out);
    }

    #[test]
    fn box_overlay_preserves_original_pdf_and_extracts_boxes() {
        let dir = std::env::temp_dir().join("readx_box_overlay_test");
        let _ = std::fs::create_dir_all(&dir);
        let src_pdf = dir.join("orig_2col.pdf");
        let out_pdf = dir.join("orig_2col_zh.pdf");

        // 构造一份带双栏文本的真实原始 PDF
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let f1 = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let res_id = doc.add_object(dictionary! {
            "Font" => dictionary! { "F1" => f1 },
        });
        let stream_src = "BT /F1 16 Tf 72 720 Td (Sparse-View CBCT Reconstruction via 3DGS) Tj ET\n\
                          BT /F1 10 Tf 50 640 Td (Left column paragraph line one for CBCT reconstruction.) Tj ET\n\
                          BT /F1 10 Tf 50 626 Td (Left column paragraph line two with exact layout coordinates.) Tj ET\n\
                          BT /F1 10 Tf 320 640 Td (Right column paragraph line one preserving dual columns.) Tj ET\n";
        let cid = doc.add_object(Stream::new(dictionary! {}, stream_src.as_bytes().to_vec()));
        let pid = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => res_id,
            "Contents" => cid,
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![pid.into()],
                "Count" => 1i64,
            }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
        doc.save(&src_pdf).unwrap();

        // 1. 验证纯 Rust PDF 内容流文本框提取器能抽到分栏段落框
        let extracted = extract_pdf_paragraph_boxes(&src_pdf).unwrap();
        assert_eq!(extracted.len(), 1);
        assert!(extracted[0].3.len() >= 2, "应提取出至少 2 个分栏/标题文本框");

        // 2. 验证逐框覆盖式译文 PDF 生成（保留原始流 + 注入 FReadXZH 字体 + 铺白覆盖）
        let overlay_pages = vec![OverlayPage {
            page_num: 1,
            layout_width: 612.0,
            layout_height: 792.0,
            obstacles: vec![[320.0, 400.0, 560.0, 560.0]],
            blocks: vec![
                OverlayBlock {
                    box_rect: [72.0, 54.0, 540.0, 88.0],
                    text: "基于三维高斯泼溅的稀疏视角锥束 CT 重建方法".into(),
                    role: "title".into(),
                    cover_fill: [1.0, 1.0, 1.0],
                    align: "center".into(),
                    ..Default::default()
                },
                OverlayBlock {
                    box_rect: [50.0, 138.0, 290.0, 210.0],
                    text: "左栏正文：在保持原始 PDF 插图、表格与双栏几何结构完全不变的前提下，仅在文本区域精确铺白并写入自适应字号中文译文。".into(),
                    role: "body".into(),
                    cover_fill: [1.0, 1.0, 1.0],
                    align: "justify".into(),
                    ..Default::default()
                },
            ],
        }];
        let report = generate_box_overlay_pdf(&src_pdf, &overlay_pages, &out_pdf).unwrap();
        assert_eq!(report.pages, 1);
        assert_eq!(report.blocks, 2);
        assert_eq!(report.mode, "box-overlay");
        assert!(report.bytes > 1000);

        let loaded = Document::load(&out_pdf).expect("box-overlay PDF should load cleanly");
        assert_eq!(loaded.get_pages().len(), 1);
        let p1 = *loaded.get_pages().get(&1).unwrap();
        let contents_bytes = loaded.get_page_content(p1).unwrap();
        let contents_str = String::from_utf8_lossy(&contents_bytes);
        assert!(contents_str.contains("/FReadXZH"), "覆盖层应引用嵌入的中文字体 /FReadXZH");
        assert!(contents_str.contains("re W n"), "覆盖层应带盒内裁切路径防止串栏");

        // 3. 实时单页路径：纯内存生成，返回可被 pdf.js 解析的单页 PDF
        let single_bytes = render_single_page_overlay_pdf_bytes(&src_pdf, &overlay_pages[0]).unwrap();
        assert!(single_bytes.starts_with(b"%PDF"));
        let single_doc = Document::load_mem(&single_bytes).expect("in-memory single-page overlay PDF should load cleanly");
        assert_eq!(single_doc.get_pages().len(), 1);
        let sp = *single_doc.get_pages().get(&1).unwrap();
        let single_contents = String::from_utf8_lossy(&single_doc.get_page_content(sp).unwrap()).to_string();
        assert!(single_contents.contains("/FReadXZH"));

        let _ = std::fs::remove_file(&src_pdf);
        let _ = std::fs::remove_file(&out_pdf);
    }

    fn finish_single_page_doc(
        doc: &mut Document,
        content: &str,
        resources: lopdf::Dictionary,
        rotate: Option<i64>,
    ) {
        let pages_id = doc.new_object_id();
        let res_id = doc.add_object(resources);
        let cid = doc.add_object(Stream::new(dictionary! {}, content.as_bytes().to_vec()));
        let mut page = dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => res_id,
            "Contents" => cid,
        };
        if let Some(r) = rotate {
            page.set("Rotate", r);
        }
        let pid = doc.add_object(page);
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![pid.into()],
                "Count" => 1i64,
            }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
    }

    #[test]
    fn reading_order_and_geometry_mapping_handle_columns_and_mixed_counts() {
        let title = [50.0, 40.0, 560.0, 70.0];
        let l1 = [50.0, 100.0, 280.0, 130.0];
        let l2 = [50.0, 140.0, 280.0, 170.0];
        let r1 = [320.0, 100.0, 560.0, 130.0];
        let r2 = [320.0, 140.0, 560.0, 170.0];
        let ordered = order_boxes_reading_order(vec![r2, l1, title, r1, l2], 612.0, 792.0);
        assert_eq!(ordered, vec![title, l1, l2, r1, r2]);

        // 文本框面积 3:1，译文 3 段：按几何容量应让大框拿 2 段、小框拿 1 段（而非按索引均分）
        let boxes = vec![[50.0, 100.0, 250.0, 220.0], [50.0, 240.0, 250.0, 280.0]];
        let paras = vec!["一。".to_string(), "二。".to_string(), "三。".to_string()];
        let texts = assign_text_to_boxes(&boxes, &paras, 612.0, 792.0);
        assert_eq!(texts, vec!["一。二。".to_string(), "三。".to_string()]);

        // 数量一致时保持一段一框
        let two = vec!["甲段。".to_string(), "乙段。".to_string()];
        assert_eq!(
            assign_text_to_boxes(&boxes, &two, 612.0, 792.0),
            vec!["甲段。".to_string(), "乙段。".to_string()]
        );

        // 框多段少：长段落按标点/中点拆细铺满所有框，不丢文本
        let three_boxes = vec![
            [50.0, 80.0, 250.0, 120.0],
            [50.0, 140.0, 250.0, 180.0],
            [50.0, 200.0, 250.0, 240.0],
        ];
        let long = "这是一段较长的译文，它需要跨越多个文本框，分别覆盖左栏中的三处位置。".to_string();
        let spread = assign_text_to_boxes(&three_boxes, &[long.clone()], 612.0, 792.0);
        assert!(spread.iter().all(|s| !s.trim().is_empty()), "spread={spread:?}");
        assert_eq!(spread.concat(), long);
    }

    #[test]
    fn extract_boxes_supports_form_xobject_and_rotated_page() {
        let dir = std::env::temp_dir().join("readx_extract_p1_test");
        let _ = std::fs::create_dir_all(&dir);

        // 1) Form XObject 内的文本
        let form_pdf = dir.join("form_xobj.pdf");
        let mut doc = Document::with_version("1.4");
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
        });
        let font_res = dictionary! { "F1" => font_id };
        let form_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "BBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => dictionary! { "Font" => font_res.clone() },
            },
            b"BT /F1 12 Tf 72 700 Td (Hello from form xobject paragraph line) Tj ET".to_vec(),
        ));
        let resources = dictionary! {
            "Font" => font_res,
            "XObject" => dictionary! { "Fm1" => form_id },
        };
        finish_single_page_doc(&mut doc, "q /Fm1 Do Q", resources, None);
        doc.save(&form_pdf).unwrap();
        let extracted = extract_pdf_paragraph_boxes(&form_pdf).unwrap();
        assert_eq!(extracted.len(), 1);
        assert!(!extracted[0].3.is_empty(), "应能从 Form XObject 内提取出文本框");
        let _ = std::fs::remove_file(&form_pdf);

        // 2) /Rotate 90 页面 + 旋转文本矩阵：页面显示宽高互换，文本在显示坐标中保持水平
        let rot_pdf = dir.join("rotated.pdf");
        let mut doc = Document::with_version("1.4");
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
        });
        finish_single_page_doc(
            &mut doc,
            "BT /F1 12 Tf 0 1 -1 0 72 72 Tm (Rotated page content paragraph line) Tj ET",
            dictionary! { "Font" => dictionary! { "F1" => font_id } },
            Some(90),
        );
        doc.save(&rot_pdf).unwrap();
        let extracted = extract_pdf_paragraph_boxes(&rot_pdf).unwrap();
        assert_eq!((extracted[0].1, extracted[0].2), (792.0, 612.0));
        let rot_boxes = &extracted[0].3;
        assert!(!rot_boxes.is_empty(), "旋转页应提取出显示方向为水平的文本框");
        assert!(rot_boxes[0][2] - rot_boxes[0][0] > 48.0);

        // 覆盖层在旋转页上应使用逆旋转 cm 矩阵绘制
        let ov = OverlayPage {
            page_num: 1,
            layout_width: 792.0,
            layout_height: 612.0,
            blocks: vec![OverlayBlock {
                box_rect: rot_boxes[0],
                text: "旋转页译文测试".into(),
                role: "body".into(),
                cover_fill: [1.0, 1.0, 1.0],
                align: "left".into(),
                ..Default::default()
            }],
            obstacles: Vec::new(),
        };
        let bytes = render_single_page_overlay_pdf_bytes(&rot_pdf, &ov).unwrap();
        let loaded = Document::load_mem(&bytes).unwrap();
        let p1 = *loaded.get_pages().get(&1).unwrap();
        let contents = String::from_utf8_lossy(&loaded.get_page_content(p1).unwrap()).to_string();
        assert!(
            contents.contains("0.000000 1.000000 -1.000000 0.000000 612.000 0.000 cm"),
            "旋转页覆盖层应带显示→用户空间旋转矩阵"
        );
        let _ = std::fs::remove_file(&rot_pdf);
    }

    #[test]
    fn font_subsetting_shrinks_glyf_and_page_pdf() {
        let ttf = load_required_cjk_ttf().unwrap();
        let mut used: BTreeMap<u16, char> = BTreeMap::new();
        for ch in ['中', '文', '译', '测', '试'] {
            let gid = ttf.glyph_id(ch);
            used.insert(gid, ch);
        }
        let subset = subset_ttf_for_gids(&ttf.data, &used).unwrap();
        assert!(
            subset.len() < ttf.data.len() / 4,
            "subset {} should be far smaller than full {}",
            subset.len(),
            ttf.data.len()
        );
        let num_tables = read_u16(&subset, 4).unwrap() as usize;
        let mut glyf_len = 0usize;
        let mut loca_len = 0usize;
        for i in 0..num_tables {
            let rec = 12 + i * 16;
            let tag = &subset[rec..rec + 4];
            let len = read_u32(&subset, rec + 12).unwrap() as usize;
            if tag == b"glyf" {
                glyf_len = len;
            } else if tag == b"loca" {
                loca_len = len;
            }
        }
        assert!(glyf_len > 0 && glyf_len < 50_000, "subset glyf too large: {glyf_len}");
        assert!(loca_len > 0);

        let pages = vec![TranslatedPageInput {
            page_num: 1,
            heading: "第 1 页".into(),
            paragraphs: vec!["中文译文测试一次。".into()],
        }];
        let bytes = generate_translated_pdf_bytes("小体积测试", &pages).unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        assert!(
            bytes.len() < 1_000_000,
            "subset font PDF should be well under 1 MB, got {} bytes",
            bytes.len()
        );
    }

    #[test]
    fn extract_boxes_counts_cid_glyphs_not_raw_bytes() {
        let dir = std::env::temp_dir().join("readx_extract_cid_test");
        let _ = std::fs::create_dir_all(&dir);
        let pdf_path = dir.join("cid.pdf");
        let mut doc = Document::with_version("1.4");
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type0",
            "BaseFont" => "TestCID",
            "Encoding" => "Identity-H",
        });
        let hex: String = (1..=30u32).map(|i| format!("{:04X}", i)).collect();
        let content = format!("BT /F1 10 Tf 72 700 Td <{hex}> Tj ET");
        finish_single_page_doc(
            &mut doc,
            &content,
            dictionary! { "Font" => dictionary! { "F1" => font_id } },
            None,
        );
        doc.save(&pdf_path).unwrap();
        let extracted = extract_pdf_paragraph_boxes(&pdf_path).unwrap();
        assert_eq!(extracted[0].3.len(), 1, "boxes={:?}", extracted[0].3);
        let width = extracted[0].3[0][2] - extracted[0].3[0][0];
        // 30 个 Identity-H 字形 × 10pt × 0.46 ≈ 138pt；若误按 60 字节计算会得到 ≈276pt
        assert!(width < 200.0, "CID 字体宽度应按字形数而非字节数估算，实际 {width}");
        assert!(width > 100.0);
        let _ = std::fs::remove_file(&pdf_path);
    }
}
