//! ReadX 纯 Rust PDF 文档编辑引擎（基于 `lopdf` + `cjk_pdf`）
//!
//! 支持在单次原子提交中完成：
//! 1. **页面结构编辑**：旋转指定页（±90° / 180° / 270°）、删除页、拖拽重排页序、插入空白页（自动匹配邻页或 A4 尺寸）。
//! 2. **页面可视化内容编辑**：
//!    - **白底遮盖改字框**（遮盖原 PDF 区域并嵌入系统 CJK / Latin TrueType 字形写入新文本）；
//!    - **自由透明批注文本框**（不遮挡底图，自适应字号换行与颜色）；
//!    - **高亮与线框标记**（`/ExtGState` `/Multiply` 半透明荧光笔高亮、彩色矩形线框、纯白橡皮擦遮罩）。
//! 3. **PDF 文档属性编辑**：读写 `/Info` 字典中的 `Title`、`Author`、`Subject`、`Keywords`（兼容 UTF-16BE BOM 与 UTF-8）。

use crate::cjk_pdf::{
    append_isolated_overlay_stream, apply_box_overlay, resolve_inherited_resources,
    resolve_page_box, resolve_page_rotation, OverlayBlock, OverlayPage, PageLayoutGeom,
};
use anyhow::{anyhow, Result};
use lopdf::{dictionary, Document, Object, ObjectId, Stream, StringFormat};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPageInfo {
    pub page: u32,
    pub width: f64,
    pub height: f64,
    pub rotation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfDocInfo {
    pub page_count: usize,
    pub pages: Vec<PdfPageInfo>,
    pub title: String,
    pub author: String,
    pub subject: String,
    pub keywords: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPagePlanItem {
    /// `"existing"` | `"blank"`
    #[serde(default = "default_existing_kind")]
    pub kind: String,
    /// `kind == "existing"` 时指向源 PDF 的 1-based 页码
    #[serde(default)]
    pub source_page: u32,
    /// 附加顺时针旋转角度（可为 -90 / 90 / 180 / 270）
    #[serde(default)]
    pub rotate_delta: i64,
    /// `kind == "blank"` 时可选页面宽高（pt，默认继承相邻页或 A4 595.28x841.89）
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
}

fn default_existing_kind() -> String {
    String::from("existing")
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfBlankPageInsert {
    /// 0 表示插在第 1 页前，k 表示插在原第 k 页后
    #[serde(default)]
    pub after_page: u32,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfTextBoxEdit {
    /// 目标页码（编辑后结果页序中的 1-based 页码）
    pub page: u32,
    /// 左上角显示坐标 `[x0, y0, x1, y1]`；支持 `0.0..=1.0` 归一化比例或 pt 绝对值
    pub rect: [f64; 4],
    /// 显式声明 `rect` 是否为 `0.0..=1.0` 归一化坐标（缺省时自动按范围推断）
    #[serde(default)]
    pub normalized: Option<bool>,
    pub text: String,
    /// `true` = 铺底遮盖原字后写入新字；`false` = 透明背景自由批注文本框
    #[serde(default)]
    pub whiteout: bool,
    #[serde(default)]
    pub bg_color: Option<[f64; 3]>,
    #[serde(default)]
    pub text_color: Option<[f64; 3]>,
    /// `"title"` | `"heading"` | `"body"` | `"note"`
    #[serde(default)]
    pub role: Option<String>,
    /// `"left"` | `"center"` | `"justify"`
    #[serde(default)]
    pub align: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfRectMarkupEdit {
    /// 目标页码（编辑后结果页序中的 1-based 页码）
    pub page: u32,
    /// 左上角显示坐标 `[x0, y0, x1, y1]`；支持 `0.0..=1.0` 归一化比例或 pt 绝对值
    pub rect: [f64; 4],
    /// 显式声明 `rect` 是否为 `0.0..=1.0` 归一化坐标（缺省时自动按范围推断）
    #[serde(default)]
    pub normalized: Option<bool>,
    /// `"highlight"` | `"box"` | `"whiteout"`
    #[serde(default = "default_highlight_kind")]
    pub kind: String,
    #[serde(default)]
    pub color: Option<[f64; 3]>,
    #[serde(default)]
    pub opacity: Option<f64>,
    #[serde(default)]
    pub stroke_width: Option<f64>,
}

fn default_highlight_kind() -> String {
    String::from("highlight")
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfMetadataPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub keywords: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfEditOperations {
    /// 前端可视化页面编排计划（优先级高于下方快捷字段）
    #[serde(default)]
    pub page_plan: Option<Vec<PdfPagePlanItem>>,
    /// 快捷字段：按原 1-based 页码顺时针旋转（如 `{"1": 90, "2": -90}`）
    #[serde(default)]
    pub rotations: HashMap<u32, i64>,
    /// 快捷字段：要删除的原 1-based 页码
    #[serde(default)]
    pub delete_pages: Vec<u32>,
    /// 快捷字段：重排后的原 1-based 页码数组
    #[serde(default)]
    pub page_order: Option<Vec<u32>>,
    /// 快捷字段：插入空白页列表
    #[serde(default)]
    pub insert_blank_pages: Vec<PdfBlankPageInsert>,
    /// 页面文字新增与白底遮盖改字
    #[serde(default)]
    pub text_boxes: Vec<PdfTextBoxEdit>,
    /// 高亮、线框与纯白擦除框
    #[serde(default)]
    pub markups: Vec<PdfRectMarkupEdit>,
    /// PDF 元数据修改
    #[serde(default)]
    pub metadata: Option<PdfMetadataPatch>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfEditReport {
    pub page_count: usize,
    pub text_boxes_applied: usize,
    pub markups_applied: usize,
    pub metadata_updated: bool,
    pub bytes: u64,
}

fn decode_pdf_string_bytes(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let mut u16s = Vec::with_capacity((bytes.len() - 2) / 2);
        let mut i = 2;
        while i + 1 < bytes.len() {
            u16s.push(u16::from_be_bytes([bytes[i], bytes[i + 1]]));
            i += 2;
        }
        return String::from_utf16_lossy(&u16s).trim_matches('\0').trim().to_string();
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let mut u16s = Vec::with_capacity((bytes.len() - 2) / 2);
        let mut i = 2;
        while i + 1 < bytes.len() {
            u16s.push(u16::from_le_bytes([bytes[i], bytes[i + 1]]));
            i += 2;
        }
        return String::from_utf16_lossy(&u16s).trim_matches('\0').trim().to_string();
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.trim_matches('\0').trim().to_string(),
        Err(_) => bytes.iter().map(|&b| b as char).collect::<String>().trim().to_string(),
    }
}

fn encode_pdf_info_string(val: &str) -> Object {
    let trimmed = val.trim();
    if trimmed.is_ascii() {
        Object::String(trimmed.as_bytes().to_vec(), StringFormat::Literal)
    } else {
        let mut bytes = Vec::with_capacity(2 + trimmed.len() * 2);
        bytes.push(0xFE);
        bytes.push(0xFF);
        for u in trimmed.encode_utf16() {
            bytes.extend_from_slice(&u.to_be_bytes());
        }
        Object::String(bytes, StringFormat::Hexadecimal)
    }
}

fn read_info_field(doc: &Document, info_dict: &lopdf::Dictionary, key: &[u8]) -> String {
    let Ok(obj) = info_dict.get(key) else {
        return String::new();
    };
    let resolved = match obj {
        Object::Reference(rid) => doc.get_object(*rid).ok(),
        other => Some(other),
    };
    match resolved {
        Some(Object::String(bytes, _)) => decode_pdf_string_bytes(bytes),
        Some(Object::Name(bytes)) => decode_pdf_string_bytes(bytes),
        _ => String::new(),
    }
}

pub fn inspect_pdf_document(pdf_path: &Path) -> Result<PdfDocInfo> {
    let doc = Document::load(pdf_path)
        .map_err(|e| anyhow!("读取 PDF 失败 ({}): {e}", pdf_path.display()))?;
    inspect_loaded_pdf(&doc)
}

pub fn inspect_loaded_pdf(doc: &Document) -> Result<PdfDocInfo> {
    let page_map = doc.get_pages();
    let mut pages = Vec::with_capacity(page_map.len());
    for (&pnum, &pid) in &page_map {
        let mbox = resolve_page_box(doc, pid);
        let rot = resolve_page_rotation(doc, pid);
        let geom = PageLayoutGeom::new(mbox, rot);
        pages.push(PdfPageInfo {
            page: pnum,
            width: (geom.width * 100.0).round() / 100.0,
            height: (geom.height * 100.0).round() / 100.0,
            rotation: rot,
        });
    }

    let mut title = String::new();
    let mut author = String::new();
    let mut subject = String::new();
    let mut keywords = String::new();
    if let Ok(info_obj) = doc.trailer.get(b"Info") {
        let info_dict = match info_obj {
            Object::Reference(rid) => doc.get_object(*rid).ok().and_then(|o| o.as_dict().ok()),
            Object::Dictionary(d) => Some(d),
            _ => None,
        };
        if let Some(d) = info_dict {
            title = read_info_field(doc, d, b"Title");
            author = read_info_field(doc, d, b"Author");
            subject = read_info_field(doc, d, b"Subject");
            keywords = read_info_field(doc, d, b"Keywords");
        }
    }

    Ok(PdfDocInfo {
        page_count: pages.len(),
        pages,
        title,
        author,
        subject,
        keywords,
    })
}

fn normalize_rotation_deg(deg: i64) -> i64 {
    let r = ((deg % 360) + 360) % 360;
    match r {
        45..=134 => 90,
        135..=224 => 180,
        225..=314 => 270,
        _ => 0,
    }
}

fn root_pages_object_id(doc: &Document) -> Result<ObjectId> {
    let catalog_id = doc
        .trailer
        .get(b"Root")
        .and_then(|o| o.as_reference())
        .map_err(|_| anyhow!("PDF 缺少 Catalog Root 引用"))?;
    let catalog = doc
        .get_object(catalog_id)
        .and_then(|o| o.as_dict())
        .map_err(|_| anyhow!("PDF Catalog 不是有效字典"))?;
    catalog
        .get(b"Pages")
        .and_then(|o| o.as_reference())
        .map_err(|_| anyhow!("PDF Catalog 缺少 Pages 引用"))
}

/// 将页面从多级 `/Parent` 节点继承来的 `Resources`、`MediaBox` 与 `Rotate` 固化到页面字典自身，
/// 确保后续扁平化重建 `/Pages -> /Kids` 时不会丢失任何字体、图片或尺寸资源。
fn materialize_inherited_page_props(doc: &mut Document, page_id: ObjectId) {
    let mbox = resolve_page_box(doc, page_id);
    let rot = resolve_page_rotation(doc, page_id);
    let has_direct_res = doc
        .get_object(page_id)
        .and_then(|o| o.as_dict())
        .map(|d| d.has(b"Resources"))
        .unwrap_or(false);
    let inherited_res = if has_direct_res {
        None
    } else {
        Some(resolve_inherited_resources(doc, page_id))
    };
    let res_id_opt = inherited_res.map(|r| doc.add_object(Object::Dictionary(r)));

    if let Ok(dict) = doc.get_object_mut(page_id).and_then(|o| o.as_dict_mut()) {
        if !dict.has(b"MediaBox") {
            dict.set(
                "MediaBox",
                vec![
                    Object::Real(mbox[0] as f32),
                    Object::Real(mbox[1] as f32),
                    Object::Real(mbox[2] as f32),
                    Object::Real(mbox[3] as f32),
                ],
            );
        }
        if rot != 0 && !dict.has(b"Rotate") {
            dict.set("Rotate", rot);
        }
        if let Some(rid) = res_id_opt {
            dict.set("Resources", Object::Reference(rid));
        }
    }
}

fn build_effective_page_plan(
    orig_pages: &BTreeMap<u32, ObjectId>,
    ops: &PdfEditOperations,
) -> Option<Vec<PdfPagePlanItem>> {
    if let Some(ref plan) = ops.page_plan {
        return Some(plan.clone());
    }
    if ops.rotations.is_empty()
        && ops.delete_pages.is_empty()
        && ops.page_order.is_none()
        && ops.insert_blank_pages.is_empty()
    {
        return None;
    }

    let base_order: Vec<u32> = if let Some(ref custom) = ops.page_order {
        custom
            .iter()
            .copied()
            .filter(|p| orig_pages.contains_key(p))
            .collect()
    } else {
        orig_pages.keys().copied().collect()
    };

    let mut plan: Vec<PdfPagePlanItem> = Vec::new();
    for b in ops.insert_blank_pages.iter().filter(|b| b.after_page == 0) {
        plan.push(PdfPagePlanItem {
            kind: String::from("blank"),
            source_page: 0,
            rotate_delta: 0,
            width: b.width,
            height: b.height,
        });
    }

    for src_p in base_order {
        if !ops.delete_pages.contains(&src_p) {
            let delta = ops.rotations.get(&src_p).copied().unwrap_or(0);
            plan.push(PdfPagePlanItem {
                kind: String::from("existing"),
                source_page: src_p,
                rotate_delta: delta,
                width: None,
                height: None,
            });
        }
        for b in ops.insert_blank_pages.iter().filter(|b| b.after_page == src_p) {
            plan.push(PdfPagePlanItem {
                kind: String::from("blank"),
                source_page: 0,
                rotate_delta: 0,
                width: b.width,
                height: b.height,
            });
        }
    }

    Some(plan)
}

fn to_display_pt_rect(rect: [f64; 4], pw: f64, ph: f64, normalized: Option<bool>) -> Option<[f64; 4]> {
    let is_normalized = normalized.unwrap_or_else(|| {
        rect.iter().all(|v| *v >= -0.05 && *v <= 1.05) && (rect[2] <= 1.05 && rect[3] <= 1.05)
    });
    let (mut x0, mut y0, mut x1, mut y1) = if is_normalized {
        (rect[0] * pw, rect[1] * ph, rect[2] * pw, rect[3] * ph)
    } else {
        (rect[0], rect[1], rect[2], rect[3])
    };
    if x1 < x0 {
        std::mem::swap(&mut x0, &mut x1);
    }
    if y1 < y0 {
        std::mem::swap(&mut y0, &mut y1);
    }
    x0 = x0.clamp(0.0, pw);
    x1 = x1.clamp(0.0, pw);
    y0 = y0.clamp(0.0, ph);
    y1 = y1.clamp(0.0, ph);
    if x1 - x0 < 2.0 || y1 - y0 < 2.0 {
        None
    } else {
        Some([x0, y0, x1, y1])
    }
}

fn attach_ext_gstate_to_page(
    doc: &mut Document,
    page_id: ObjectId,
    gs_entries: &[(String, ObjectId)],
) {
    if gs_entries.is_empty() {
        return;
    }
    let mut res_dict = resolve_inherited_resources(doc, page_id);
    let mut gs_dict = match res_dict.get(b"ExtGState") {
        Ok(Object::Reference(gid)) => doc
            .get_object(*gid)
            .ok()
            .and_then(|o| o.as_dict().ok())
            .cloned()
            .unwrap_or_default(),
        Ok(Object::Dictionary(d)) => d.clone(),
        _ => lopdf::Dictionary::new(),
    };
    for (name, oid) in gs_entries {
        gs_dict.set(name.as_str(), Object::Reference(*oid));
    }
    let new_gs_id = doc.add_object(Object::Dictionary(gs_dict));
    res_dict.set("ExtGState", Object::Reference(new_gs_id));
    let new_res_id = doc.add_object(Object::Dictionary(res_dict));
    if let Ok(page_dict) = doc.get_object_mut(page_id).and_then(|o| o.as_dict_mut()) {
        page_dict.set("Resources", Object::Reference(new_res_id));
    }
}

pub fn apply_pdf_edits_in_memory(
    doc: &mut Document,
    ops: &PdfEditOperations,
) -> Result<PdfEditReport> {
    let orig_pages = doc.get_pages();
    if orig_pages.is_empty() {
        return Err(anyhow!("PDF 文档不包含任何页面"));
    }

    // 默认页面宽高参考第 1 页（用于插入空白页默认尺寸）
    let (default_w, default_h) = orig_pages
        .values()
        .next()
        .map(|&pid| {
            let mbox = resolve_page_box(doc, pid);
            let rot = resolve_page_rotation(doc, pid);
            let g = PageLayoutGeom::new(mbox, rot);
            (g.width, g.height)
        })
        .unwrap_or((595.28, 841.89));

    // 1. 页面结构重排 / 旋转 / 插空白页 / 删页
    if let Some(plan) = build_effective_page_plan(&orig_pages, ops) {
        if plan.is_empty() {
            return Err(anyhow!("编辑后的 PDF 至少需要保留 1 页，不能删除全部页面"));
        }
        let root_pages_id = root_pages_object_id(doc)?;
        for &pid in orig_pages.values() {
            materialize_inherited_page_props(doc, pid);
        }

        let mut used_source_ids: HashMap<ObjectId, usize> = HashMap::new();
        let mut final_kids: Vec<Object> = Vec::with_capacity(plan.len());

        for item in &plan {
            if item.kind == "blank" {
                let bw = item.width.unwrap_or(default_w).clamp(72.0, 5000.0);
                let bh = item.height.unwrap_or(default_h).clamp(72.0, 5000.0);
                let rot = normalize_rotation_deg(item.rotate_delta);
                let empty_stream = doc.add_object(Stream::new(dictionary! {}, Vec::new()));
                let mut page_dict = dictionary! {
                    "Type" => "Page",
                    "Parent" => root_pages_id,
                    "MediaBox" => vec![
                        Object::Real(0.0),
                        Object::Real(0.0),
                        Object::Real(bw as f32),
                        Object::Real(bh as f32),
                    ],
                    "Resources" => dictionary! {},
                    "Contents" => empty_stream,
                };
                if rot != 0 {
                    page_dict.set("Rotate", rot);
                }
                let new_pid = doc.add_object(page_dict);
                final_kids.push(Object::Reference(new_pid));
            } else {
                let Some(&src_pid) = orig_pages.get(&item.source_page) else {
                    return Err(anyhow!("源 PDF 不存在第 {} 页", item.source_page));
                };
                let count_seen = used_source_ids.entry(src_pid).or_insert(0);
                let target_pid = if *count_seen == 0 {
                    src_pid
                } else {
                    let cloned_dict = doc
                        .get_object(src_pid)
                        .and_then(|o| o.as_dict())
                        .cloned()
                        .map_err(|_| anyhow!("复制页面对象失败"))?;
                    doc.add_object(Object::Dictionary(cloned_dict))
                };
                *count_seen += 1;

                let base_rot = resolve_page_rotation(doc, target_pid);
                let next_rot = normalize_rotation_deg(base_rot + item.rotate_delta);
                if let Ok(pdict) = doc.get_object_mut(target_pid).and_then(|o| o.as_dict_mut()) {
                    pdict.set("Parent", Object::Reference(root_pages_id));
                    pdict.set("Rotate", next_rot);
                }
                final_kids.push(Object::Reference(target_pid));
            }
        }

        let new_count = final_kids.len() as i64;
        if let Ok(root_pages_dict) = doc.get_object_mut(root_pages_id).and_then(|o| o.as_dict_mut()) {
            root_pages_dict.set("Kids", Object::Array(final_kids));
            root_pages_dict.set("Count", new_count);
            root_pages_dict.remove(b"Rotate");
        }
    }

    // 重新读取结构变更后的当前页序
    let current_pages = doc.get_pages();
    let mut markups_applied = 0usize;

    // 2. 绘制高亮、线框与纯白擦除框（使用独立隔离流 + ExtGState 叠底透明）
    if !ops.markups.is_empty() {
        let mut by_page: BTreeMap<u32, Vec<&PdfRectMarkupEdit>> = BTreeMap::new();
        for m in &ops.markups {
            if current_pages.contains_key(&m.page) {
                by_page.entry(m.page).or_default().push(m);
            }
        }
        if !by_page.is_empty() {
            let q_push_id = doc.add_object(Stream::new(dictionary! {}, b"q\n".to_vec()));
            let hl_gs_id = doc.add_object(dictionary! {
                "Type" => "ExtGState",
                "ca" => 0.36f32,
                "CA" => 0.85f32,
                "BM" => "Multiply",
            });
            let solid_gs_id = doc.add_object(dictionary! {
                "Type" => "ExtGState",
                "ca" => 1.0f32,
                "CA" => 1.0f32,
                "BM" => "Normal",
            });

            for (pnum, list) in by_page {
                let Some(&pid) = current_pages.get(&pnum) else {
                    continue;
                };
                let geom = PageLayoutGeom::new(
                    resolve_page_box(doc, pid),
                    resolve_page_rotation(doc, pid),
                );
                let pw = geom.width;
                let ph = geom.height;
                let mut page_ops = String::new();

                for m in list {
                    let Some([x0, y0, x1, y1]) = to_display_pt_rect(m.rect, pw, ph, m.normalized) else {
                        continue;
                    };
                    let rx = x0;
                    let ry = ph - y1;
                    let rw = x1 - x0;
                    let rh = y1 - y0;
                    match m.kind.as_str() {
                        "whiteout" => {
                            let [cr, cg, cb] = m.color.unwrap_or([1.0, 1.0, 1.0]);
                            page_ops.push_str(&format!(
                                "q\n/GSRxSolid gs\n{:.3} {:.3} {:.3} rg\n{rx:.2} {ry:.2} {rw:.2} {rh:.2} re f\nQ\n",
                                cr.clamp(0.0, 1.0),
                                cg.clamp(0.0, 1.0),
                                cb.clamp(0.0, 1.0),
                            ));
                        }
                        "box" => {
                            let [cr, cg, cb] = m.color.unwrap_or([0.94, 0.27, 0.37]);
                            let sw = m.stroke_width.unwrap_or(1.6).clamp(0.5, 10.0);
                            page_ops.push_str(&format!(
                                "q\n/GSRxSolid gs\n{sw:.2} w\n{:.3} {:.3} {:.3} RG\n{rx:.2} {ry:.2} {rw:.2} {rh:.2} re S\nQ\n",
                                cr.clamp(0.0, 1.0),
                                cg.clamp(0.0, 1.0),
                                cb.clamp(0.0, 1.0),
                            ));
                        }
                        _ => {
                            let [cr, cg, cb] = m.color.unwrap_or([1.0, 0.91, 0.24]);
                            page_ops.push_str(&format!(
                                "q\n/GSRxHL gs\n{:.3} {:.3} {:.3} rg\n{rx:.2} {ry:.2} {rw:.2} {rh:.2} re f\nQ\n",
                                cr.clamp(0.0, 1.0),
                                cg.clamp(0.0, 1.0),
                                cb.clamp(0.0, 1.0),
                            ));
                        }
                    }
                    markups_applied += 1;
                }

                if !page_ops.is_empty() {
                    attach_ext_gstate_to_page(
                        doc,
                        pid,
                        &[
                            (String::from("GSRxHL"), hl_gs_id),
                            (String::from("GSRxSolid"), solid_gs_id),
                        ],
                    );
                    let [a, b, c, d, e, f] = geom.layout_to_user_matrix();
                    let wrapped = format!("q\n{a:.6} {b:.6} {c:.6} {d:.6} {e:.3} {f:.3} cm\n{page_ops}Q\n");
                    append_isolated_overlay_stream(doc, pid, q_push_id, &wrapped)?;
                }
            }
        }
    }

    // 3. 绘制文本框与白底遮盖改字框（复用 cjk_pdf TrueType 子集与自适应排版）
    let mut text_boxes_applied = 0usize;
    if !ops.text_boxes.is_empty() {
        let mut by_page: BTreeMap<u32, Vec<&PdfTextBoxEdit>> = BTreeMap::new();
        for tb in &ops.text_boxes {
            if !tb.text.trim().is_empty() && current_pages.contains_key(&tb.page) {
                by_page.entry(tb.page).or_default().push(tb);
            }
        }
        let mut overlay_pages: Vec<OverlayPage> = Vec::new();
        for (pnum, list) in by_page {
            let Some(&pid) = current_pages.get(&pnum) else {
                continue;
            };
            let geom = PageLayoutGeom::new(
                resolve_page_box(doc, pid),
                resolve_page_rotation(doc, pid),
            );
            let pw = geom.width;
            let ph = geom.height;
            let mut blocks = Vec::new();
            for tb in list {
                let Some(pt_rect) = to_display_pt_rect(tb.rect, pw, ph, tb.normalized) else {
                    continue;
                };
                blocks.push(OverlayBlock {
                    box_rect: pt_rect,
                    text: tb.text.clone(),
                    role: tb
                        .role
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("body")
                        .to_string(),
                    cover_fill: tb.bg_color.unwrap_or([1.0, 1.0, 1.0]),
                    transparent_bg: !tb.whiteout,
                    text_rgb: tb.text_color,
                    align: tb
                        .align
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or("left")
                        .to_string(),
                    ..Default::default()
                });
            }
            if !blocks.is_empty() {
                overlay_pages.push(OverlayPage {
                    page_num: pnum,
                    layout_width: pw,
                    layout_height: ph,
                    blocks,
                    obstacles: Vec::new(),
                });
            }
        }
        if !overlay_pages.is_empty() {
            let rep = apply_box_overlay(doc, &overlay_pages)?;
            text_boxes_applied = rep.blocks;
        }
    }

    // 4. 更新 PDF Info 元数据字典
    let mut metadata_updated = false;
    if let Some(ref meta) = ops.metadata {
        if meta.title.is_some()
            || meta.author.is_some()
            || meta.subject.is_some()
            || meta.keywords.is_some()
        {
            let info_id = match doc.trailer.get(b"Info") {
                Ok(Object::Reference(rid)) => {
                    let exists_dict = doc.get_object(*rid).and_then(|o| o.as_dict()).is_ok();
                    if exists_dict {
                        *rid
                    } else {
                        let id = doc.add_object(dictionary! {});
                        doc.trailer.set("Info", Object::Reference(id));
                        id
                    }
                }
                Ok(Object::Dictionary(d)) => {
                    let id = doc.add_object(Object::Dictionary(d.clone()));
                    doc.trailer.set("Info", Object::Reference(id));
                    id
                }
                _ => {
                    let id = doc.add_object(dictionary! {});
                    doc.trailer.set("Info", Object::Reference(id));
                    id
                }
            };
            if let Ok(info_dict) = doc.get_object_mut(info_id).and_then(|o| o.as_dict_mut()) {
                if let Some(ref t) = meta.title {
                    info_dict.set("Title", encode_pdf_info_string(t));
                }
                if let Some(ref a) = meta.author {
                    info_dict.set("Author", encode_pdf_info_string(a));
                }
                if let Some(ref s) = meta.subject {
                    info_dict.set("Subject", encode_pdf_info_string(s));
                }
                if let Some(ref k) = meta.keywords {
                    info_dict.set("Keywords", encode_pdf_info_string(k));
                }
                info_dict.set(
                    "Producer",
                    Object::String(b"ReadX Document Editor".to_vec(), StringFormat::Literal),
                );
                metadata_updated = true;
            }
        }
    }

    Ok(PdfEditReport {
        page_count: doc.get_pages().len(),
        text_boxes_applied,
        markups_applied,
        metadata_updated,
        bytes: 0,
    })
}

pub fn apply_pdf_edits_to_file(
    source_pdf: &Path,
    output_pdf: &Path,
    ops: &PdfEditOperations,
) -> Result<PdfEditReport> {
    let mut doc = Document::load(source_pdf)
        .map_err(|e| anyhow!("打开原始 PDF 失败 ({}): {e}", source_pdf.display()))?;
    let mut report = apply_pdf_edits_in_memory(&mut doc, ops)?;

    if let Some(parent) = output_pdf.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".{}.readx-edit.tmp",
        output_pdf
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("output.pdf")
    );
    let tmp_path = output_pdf.with_file_name(tmp_name);
    doc.save(&tmp_path)
        .map_err(|e| anyhow!("保存编辑后的 PDF 失败: {e}"))?;
    if let Err(rename_err) = std::fs::rename(&tmp_path, output_pdf) {
        std::fs::copy(&tmp_path, output_pdf)
            .map_err(|_| anyhow!("写入目标 PDF 失败 ({}): {rename_err}", output_pdf.display()))?;
        let _ = std::fs::remove_file(&tmp_path);
    }
    report.bytes = std::fs::metadata(output_pdf).map(|m| m.len()).unwrap_or(0);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_two_page_sample_pdf() -> Document {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let res_id = doc.add_object(dictionary! {
            "Font" => dictionary! { "F1" => font_id },
        });
        let c1 = doc.add_object(Stream::new(
            dictionary! {},
            b"BT /F1 14 Tf 72 720 Td (Original Page One) Tj ET".to_vec(),
        ));
        let c2 = doc.add_object(Stream::new(
            dictionary! {},
            b"BT /F1 14 Tf 72 720 Td (Original Page Two) Tj ET".to_vec(),
        ));
        let p1 = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => c1,
        });
        let p2 = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => c2,
        });
        // 故意将 MediaBox 与 Resources 放在父节点，验证重排后继承属性不会丢失
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => res_id,
                "Kids" => vec![p1.into(), p2.into()],
                "Count" => 2i64,
            }),
        );
        let cat_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", cat_id);
        doc
    }

    #[test]
    fn pdf_editor_reorders_rotates_inserts_marks_and_updates_metadata() {
        let mut doc = make_two_page_sample_pdf();
        let ops = PdfEditOperations {
            page_plan: Some(vec![
                PdfPagePlanItem {
                    kind: String::from("existing"),
                    source_page: 2,
                    rotate_delta: 90,
                    width: None,
                    height: None,
                },
                PdfPagePlanItem {
                    kind: String::from("blank"),
                    source_page: 0,
                    rotate_delta: 0,
                    width: Some(595.0),
                    height: Some(842.0),
                },
            ]),
            markups: vec![PdfRectMarkupEdit {
                page: 1,
                rect: [0.1, 0.1, 0.5, 0.2],
                normalized: None,
                kind: String::from("highlight"),
                color: Some([1.0, 0.9, 0.2]),
                opacity: Some(0.35),
                stroke_width: None,
            }],
            metadata: Some(PdfMetadataPatch {
                title: Some(String::from("测试中文标题 ReadX PDF Editor")),
                author: Some(String::from("ReadX Lab")),
                subject: Some(String::from("CBCT Reconstruction")),
                keywords: Some(String::from("PDF, Markdown, Editor")),
            }),
            ..Default::default()
        };

        let rep = apply_pdf_edits_in_memory(&mut doc, &ops).expect("edits should succeed");
        assert_eq!(rep.page_count, 2);
        assert_eq!(rep.markups_applied, 1);
        assert!(rep.metadata_updated);

        let info = inspect_loaded_pdf(&doc).expect("inspect should succeed");
        assert_eq!(info.page_count, 2);
        assert_eq!(info.pages[0].rotation, 90);
        // 旋转 90° 后显示宽高互换（792 x 612）
        assert_eq!((info.pages[0].width, info.pages[0].height), (792.0, 612.0));
        assert_eq!((info.pages[1].width, info.pages[1].height), (595.0, 842.0));
        assert_eq!(info.title, "测试中文标题 ReadX PDF Editor");
        assert_eq!(info.author, "ReadX Lab");
    }
}
