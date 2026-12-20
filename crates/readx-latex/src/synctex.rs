//! 100% 纯 Rust SyncTeX 双向跳转引擎（直接解析 .synctex.gz / .synctex，无需外部 synctex 二进制）

use anyhow::{anyhow, Result};
use flate2::read::GzDecoder;
use readx_core::validate_rel_path;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

const MAX_SYNCTEX_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncTeXBox {
    pub page: i32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncTeXForwardResult {
    pub file: String,
    pub line: i32,
    pub page: i32,
    pub exact: bool,
    pub boxes: Vec<SyncTeXBox>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncTeXLocation {
    pub file: String,
    pub line: i32,
    pub column: i32,
    pub page: i32,
}

#[derive(Debug, Clone)]
struct SyncTeXNode {
    kind: u8,
    file: String,
    line: i32,
    column: i32,
    page: i32,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, Copy)]
struct BoxFrame {
    kind: u8,
    y: f64,
    height: f64,
}

pub struct SyncTeXData {
    nodes: Vec<SyncTeXNode>,
}

pub fn find_synctex_file(build_dir: &Path, main_file: &str) -> Option<PathBuf> {
    let stem = Path::new(main_file)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("main");
    for name in [format!("{stem}.synctex.gz"), format!("{stem}.synctex")] {
        let p = build_dir.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    // 兜底扫目录中的首个 .synctex.gz
    if let Ok(rd) = std::fs::read_dir(build_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            let n = entry.file_name().to_string_lossy().to_lowercase();
            if p.is_file() && (n.ends_with(".synctex.gz") || n.ends_with(".synctex")) {
                return Some(p);
            }
        }
    }
    None
}

pub fn parse_synctex_file(sync_path: &Path, src_dir: &Path) -> Result<SyncTeXData> {
    let file = File::open(sync_path)?;
    if sync_path
        .to_string_lossy()
        .to_lowercase()
        .ends_with(".gz")
    {
        let gz = GzDecoder::new(file).take(MAX_SYNCTEX_BYTES);
        parse_synctex_reader(BufReader::new(gz), src_dir)
    } else {
        parse_synctex_reader(BufReader::new(file.take(MAX_SYNCTEX_BYTES)), src_dir)
    }
}

fn normalize_rel(raw: &str) -> Option<String> {
    let cleaned = raw.trim().replace('\\', "/");
    let stripped = cleaned.trim_start_matches("./");
    let valid = validate_rel_path(stripped).ok()?;
    Some(valid.to_string_lossy().replace('\\', "/"))
}

fn map_input_path(abs_src: &str, raw_path: &str, src_dir: &Path) -> String {
    let cleaned = raw_path.trim();
    if cleaned.is_empty() {
        return String::new();
    }
    let is_abs = Path::new(cleaned).is_absolute()
        || cleaned.starts_with('/')
        || (cleaned.len() >= 2 && cleaned.as_bytes()[1] == b':');
    if is_abs && !abs_src.is_empty() {
        let norm_target = std::fs::canonicalize(cleaned)
            .unwrap_or_else(|_| PathBuf::from(cleaned))
            .to_string_lossy()
            .replace('\\', "/");
        let norm_target = norm_target.strip_prefix("//?/").unwrap_or(&norm_target);
        let norm_src = abs_src.strip_prefix("//?/").unwrap_or(abs_src);
        let low_t = norm_target.to_lowercase();
        let low_s = norm_src.to_lowercase();
        let prefix = if low_s.ends_with('/') {
            low_s
        } else {
            format!("{low_s}/")
        };
        if low_t.starts_with(&prefix) {
            let rel = &norm_target[prefix.len()..];
            if let Some(n) = normalize_rel(rel) {
                return n;
            }
        }
        return String::new();
    }
    if let Some(n) = normalize_rel(cleaned) {
        if src_dir.join(&n).is_file() || abs_src.is_empty() {
            return n;
        }
    }
    String::new()
}

pub fn parse_synctex_reader<R: BufRead>(reader: R, src_dir: &Path) -> Result<SyncTeXData> {
    let mut inputs: HashMap<i32, String> = HashMap::new();
    let mut unit: i64 = 1;
    let mut magnification: i64 = 1000;
    let mut x_offset: i64 = 0;
    let mut y_offset: i64 = 0;

    let abs_src = std::fs::canonicalize(src_dir)
        .unwrap_or_else(|_| src_dir.to_path_buf())
        .to_string_lossy()
        .replace('\\', "/");

    let mut in_content = false;
    let mut current_page = 0i32;
    let mut stack: Vec<BoxFrame> = Vec::new();
    let mut nodes: Vec<SyncTeXNode> = Vec::with_capacity(512);

    for line_res in reader.lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !in_content {
            if let Some(rest) = line.strip_prefix("Input:") {
                if let Some((tag_s, raw_path)) = rest.split_once(':') {
                    if let Ok(tag) = tag_s.parse::<i32>() {
                        let mapped = map_input_path(&abs_src, raw_path, src_dir);
                        if !mapped.is_empty() {
                            inputs.insert(tag, mapped);
                        }
                    }
                }
            } else if let Some(rest) = line.strip_prefix("Unit:") {
                if let Ok(v) = rest.trim().parse::<i64>() {
                    if v > 0 {
                        unit = v;
                    }
                }
            } else if let Some(rest) = line.strip_prefix("Magnification:") {
                if let Ok(v) = rest.trim().parse::<i64>() {
                    if v > 0 {
                        magnification = v;
                    }
                }
            } else if let Some(rest) = line.strip_prefix("X Offset:") {
                if let Ok(v) = rest.trim().parse::<i64>() {
                    x_offset = v;
                }
            } else if let Some(rest) = line.strip_prefix("Y Offset:") {
                if let Ok(v) = rest.trim().parse::<i64>() {
                    y_offset = v;
                }
            } else if line == "Content:" {
                in_content = true;
            }
            continue;
        }

        if line.starts_with("Postamble:") {
            break;
        }
        let b0 = line.as_bytes()[0];
        if b0 == b'{' {
            if let Ok(pg) = line[1..].parse::<i32>() {
                if pg > 0 {
                    current_page = pg;
                    stack.clear();
                }
            }
            continue;
        }
        if b0 == b'}' {
            current_page = 0;
            stack.clear();
            continue;
        }
        if current_page == 0 {
            continue;
        }
        if b0 == b']' || b0 == b')' {
            stack.pop();
            continue;
        }
        if !matches!(b0, b'[' | b'(' | b'h' | b'v' | b'x' | b'k' | b'g' | b'$') {
            continue;
        }
        let factor = (unit as f64 * magnification as f64 / 1000.0) * 72.0 / (65536.0 * 72.27);
        let x_off = x_offset as f64 * factor;
        let y_off = y_offset as f64 * factor;

        let parsed = parse_record(b0, &line[1..], current_page, &inputs, factor, x_off, y_off, &stack);
        if b0 == b'[' || b0 == b'(' {
            if let Some(ref n) = parsed {
                stack.push(BoxFrame { kind: b0, y: n.y, height: n.height });
            } else {
                stack.push(BoxFrame { kind: b0, y: 0.0, height: 0.0 });
            }
        }
        if let Some(n) = parsed {
            if !n.file.is_empty() && n.line > 0 {
                nodes.push(n);
            }
        }
    }

    Ok(SyncTeXData { nodes })
}

#[allow(clippy::too_many_arguments)]
fn parse_record(
    kind: u8,
    body: &str,
    page: i32,
    inputs: &HashMap<i32, String>,
    f: f64,
    x_off: f64,
    y_off: f64,
    stack: &[BoxFrame],
) -> Option<SyncTeXNode> {
    let mut parts = body.split(':');
    let p0 = parts.next()?;
    let p1 = parts.next()?;
    let p2 = parts.next();

    let mut tlc = p0.split(',');
    let tag: i32 = tlc.next()?.parse().ok()?;
    let line_num: i32 = tlc.next()?.parse().ok()?;
    let col_num: i32 = tlc.next().and_then(|s| s.parse().ok()).unwrap_or(0).max(0);

    let mut coords = p1.split(',');
    let h_raw: i64 = coords.next()?.parse().ok()?;
    let v_raw: i64 = coords.next()?.parse().ok()?;
    let x_pt = h_raw as f64 * f + x_off;
    let v_pt = v_raw as f64 * f + y_off;

    let (mut w_pt, mut h_pt, mut d_pt) = (0.0f64, 0.0f64, 0.0f64);
    if let Some(dims_s) = p2 {
        let mut dims = dims_s.split(',');
        if let Some(w_raw) = dims.next().and_then(|s| s.parse::<i64>().ok()) {
            w_pt = (w_raw as f64 * f).max(0.0);
        }
        if let Some(h_raw) = dims.next().and_then(|s| s.parse::<i64>().ok()) {
            h_pt = (h_raw as f64 * f).max(0.0);
        }
        if let Some(d_raw) = dims.next().and_then(|s| s.parse::<i64>().ok()) {
            d_pt = (d_raw as f64 * f).max(0.0);
        }
    }

    let mut top_pt = v_pt - h_pt;
    let mut total_h = h_pt + d_pt;
    if !matches!(kind, b'[' | b'(' | b'h' | b'v') {
        if total_h <= 0.0 {
            for frame in stack.iter().rev() {
                if frame.kind == b'(' && frame.height > 0.0 {
                    top_pt = frame.y;
                    total_h = frame.height;
                    break;
                }
            }
        }
        if total_h <= 0.0 {
            total_h = 11.0;
            top_pt = v_pt - 9.0;
        }
        if w_pt <= 0.0 {
            w_pt = 18.0;
        }
    }

    Some(SyncTeXNode {
        kind,
        file: inputs.get(&tag).cloned().unwrap_or_default(),
        line: line_num,
        column: col_num,
        page,
        x: x_pt,
        y: top_pt,
        width: w_pt,
        height: total_h,
    })
}

impl SyncTeXData {
    pub fn forward_sync(&self, file: &str, line: i32) -> Result<SyncTeXForwardResult> {
        let norm_file = normalize_rel(file).ok_or_else(|| anyhow!("文件路径非法"))?;
        let line = line.max(1);
        let file_nodes: Vec<&SyncTeXNode> = self
            .nodes
            .iter()
            .filter(|n| n.file.eq_ignore_ascii_case(&norm_file))
            .collect();
        if file_nodes.is_empty() {
            return Err(anyhow!("SyncTeX 记录中没有包含「{}」", norm_file));
        }

        let mut best_line = -1i32;
        let mut best_diff = i32::MAX;
        for n in &file_nodes {
            let diff = (n.line - line).abs();
            if diff < best_diff || (diff == best_diff && n.line > line && best_line < line) {
                best_diff = diff;
                best_line = n.line;
            }
        }

        let matched: Vec<&SyncTeXNode> = file_nodes.into_iter().filter(|n| n.line == best_line).collect();
        let mut page_score: HashMap<i32, i32> = HashMap::new();
        for n in &matched {
            let w = if n.kind == b'(' || n.kind == b'h' { 3 } else { 1 };
            *page_score.entry(n.page).or_insert(0) += w;
        }
        let mut target_page = matched[0].page;
        let mut best_score = -1;
        for (p, s) in page_score {
            if s > best_score || (s == best_score && p < target_page) {
                best_score = s;
                target_page = p;
            }
        }

        let mut boxes = Vec::new();
        let mut fallback = Vec::new();
        for n in &matched {
            if n.page != target_page {
                continue;
            }
            let b = SyncTeXBox {
                page: n.page,
                x: n.x,
                y: n.y,
                width: n.width.max(14.0),
                height: n.height.max(9.0),
            };
            if n.kind == b'(' || n.kind == b'h' {
                boxes.push(b);
            } else if n.kind != b'[' {
                fallback.push(b);
            }
        }
        if boxes.is_empty() {
            boxes = fallback;
        }
        if boxes.is_empty() {
            if let Some(n) = matched.iter().find(|n| n.page == target_page) {
                boxes.push(SyncTeXBox {
                    page: n.page,
                    x: n.x,
                    y: n.y,
                    width: n.width.max(40.0),
                    height: n.height.max(12.0),
                });
            }
        }
        boxes = merge_boxes(boxes);
        Ok(SyncTeXForwardResult {
            file: norm_file,
            line: best_line,
            page: target_page,
            exact: best_line == line,
            boxes,
        })
    }

    pub fn reverse_sync(&self, page: i32, x: f64, y: f64) -> Result<SyncTeXLocation> {
        if page < 1 {
            return Err(anyhow!("页码必须大于等于 1"));
        }
        let mut best: Option<&SyncTeXNode> = None;
        let mut best_dist = f64::MAX;
        let mut best_area = f64::MAX;
        let mut best_rank = 99;

        for n in &self.nodes {
            if n.page != page || n.file.is_empty() || n.line <= 0 {
                continue;
            }
            let dist = point_box_dist(x, y, n.x, n.y, n.width, n.height);
            let area = (n.width * n.height).max(1.0);
            let rank = node_rank(n.kind);
            let better = match best {
                None => true,
                Some(prev) => {
                    if dist + 1.5 < best_dist {
                        true
                    } else if (dist - best_dist).abs() <= 1.5 {
                        if dist == 0.0 {
                            if rank != best_rank && (n.kind == b'[' || prev.kind == b'[') {
                                rank < best_rank
                            } else if area + 1.0 < best_area {
                                true
                            } else {
                                (area - best_area).abs() <= 1.0 && rank < best_rank
                            }
                        } else {
                            rank < best_rank || (rank == best_rank && area < best_area)
                        }
                    } else {
                        false
                    }
                }
            };
            if better {
                best = Some(n);
                best_dist = dist;
                best_area = area;
                best_rank = rank;
            }
        }

        let n = best.ok_or_else(|| anyhow!("第 {} 页没有找到对应的项目源码位置", page))?;
        Ok(SyncTeXLocation {
            file: n.file.clone(),
            line: n.line,
            column: n.column,
            page,
        })
    }
}

fn node_rank(kind: u8) -> i32 {
    match kind {
        b'x' | b'$' | b'k' | b'g' => 1,
        b'h' | b'(' => 2,
        b'v' => 3,
        _ => 4,
    }
}

fn point_box_dist(px: f64, py: f64, bx: f64, by: f64, bw: f64, bh: f64) -> f64 {
    let dx = if px < bx {
        bx - px
    } else if px > bx + bw {
        px - (bx + bw)
    } else {
        0.0
    };
    let dy = if py < by {
        by - py
    } else if py > by + bh {
        py - (by + bh)
    } else {
        0.0
    };
    dx.hypot(dy)
}

fn merge_boxes(mut boxes: Vec<SyncTeXBox>) -> Vec<SyncTeXBox> {
    if boxes.len() <= 1 {
        return boxes;
    }
    boxes.sort_by(|a, b| {
        if (a.y - b.y).abs() > 4.0 {
            a.y.total_cmp(&b.y)
        } else {
            a.x.total_cmp(&b.x)
        }
    });
    let mut merged = vec![boxes[0].clone()];
    for b in boxes.into_iter().skip(1) {
        let last = merged.last_mut().unwrap();
        let same_band = (b.y - last.y).abs() <= 5.0
            && ((b.y + b.height) - (last.y + last.height)).abs() <= 6.0;
        let close_x = b.x <= last.x + last.width + 14.0 && last.x <= b.x + b.width + 14.0;
        if same_band && close_x {
            let min_x = last.x.min(b.x);
            let min_y = last.y.min(b.y);
            let max_x = (last.x + last.width).max(b.x + b.width);
            let max_y = (last.y + last.height).max(b.y + b.height);
            last.x = min_x;
            last.y = min_y;
            last.width = max_x - min_x;
            last.height = max_y - min_y;
        } else {
            merged.push(b);
        }
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synctex_forward_and_reverse_roundtrip() {
        let sample = "\
SyncTeX Version:1
Input:1:main.tex
Unit:1
Magnification:1000
X Offset:0
Y Offset:0
Content:
{1
(1,12:4718592,6553600:13107200,786432,196608
x1,12:4718592,6553600
)
}1
Postamble:
";
        let data = parse_synctex_reader(std::io::Cursor::new(sample.as_bytes()), Path::new("")).unwrap();
        let fwd = data.forward_sync("main.tex", 12).unwrap();
        assert_eq!(fwd.page, 1);
        assert!(fwd.exact);
        assert!(!fwd.boxes.is_empty());
        let b = &fwd.boxes[0];
        let rev = data.reverse_sync(1, b.x + 2.0, b.y + 2.0).unwrap();
        assert_eq!(rev.file, "main.tex");
        assert_eq!(rev.line, 12);
    }
}
