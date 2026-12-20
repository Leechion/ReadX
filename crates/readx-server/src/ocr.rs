//! Rust PaddleOCR 客户端：提交 PDF 作业、轮询状态、下载 JSONL layoutParsingResults，
//! 并把原始版面结果映射成 ReadX 的「页 + 文本块 + 坐标」模型。
//!
//! 协议与原版 Go `internal/ocr/paddle.go` 一致（纯 Rust 直连，不再依赖 Python 归一化）：
//! - `POST {base}/api/v2/ocr/jobs`：multipart 上传 `model`、`optionalPayload`、`file`
//! - `GET  {base}/api/v2/ocr/jobs/{jobId}`：轮询任务状态（携带 bearer token）
//! - `GET  {jsonUrl}`：下载 JSONL 结果（结果存储地址不携带 Paddle token）

use crate::state::AppState;
use anyhow::{anyhow, bail, Context, Result};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

pub const PADDLE_DEFAULT_BASE_URL: &str = "https://paddleocr.aistudio-app.com";
pub const PADDLE_DEFAULT_MODEL: &str = "PaddleOCR-VL-1.6";
/// PaddleOCR 本地上传规格：最大 50 MB / 1000 页
pub const PADDLE_MAX_PDF_BYTES: usize = 50 << 20;
pub const PADDLE_MAX_PDF_PAGES: usize = 1000;
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(3);
pub const DEFAULT_POLL_TIMEOUT: Duration = Duration::from_secs(1800);

const SUBMIT_PATH: &str = "/api/v2/ocr/jobs";

/// PDF 页面实际尺寸（pt），用于把 OCR 像素坐标换算到 PDF 点坐标。
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct PageSize {
    pub width: f64,
    pub height: f64,
}

/// OCR 结果中的一个文本/版面块。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrBlock {
    /// 块 ID（优先用 Paddle 的 block_id，缺失时生成 pXXX-bYYYY）
    pub id: String,
    /// Paddle 原始 block_id 字符串（数字 ID 也保留为字符串）
    pub provider_block_id: String,
    /// 阅读顺序（页内 0-based）
    pub order: usize,
    /// Paddle 原始标签，如 text / doc_title / display_formula
    pub label: String,
    /// 归一后的 ReadX 块类型：body/heading/title/abstract/toc/figure_caption/...
    pub kind: String,
    pub text: String,
    /// 左上原点坐标 [x0, y0, x1, y1]（已换算到 PDF pt）
    pub bbox: [f64; 4],
    /// 是否应翻译（公式、表格、图片、页眉页脚、参考文献等为 false）
    pub translatable: bool,
}

/// 一页 OCR 结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrPage {
    /// 0-based 页序号（与原版 OCR Page.Index 一致）
    pub index: usize,
    pub width: f64,
    pub height: f64,
    pub blocks: Vec<OcrBlock>,
}

impl OcrPage {
    /// 转成 `ocr-layout:<key>` 的单个 page 条目（1-based page，含 box 与 translated 占位）
    pub fn to_layout_entry(&self) -> Value {
        let blocks: Vec<Value> = self
            .blocks
            .iter()
            .map(|b| {
                json!({
                    "id": b.id,
                    "kind": b.kind,
                    "box": b.bbox,
                    "translatable": b.translatable,
                    "notTranslatable": !b.translatable,
                    "text": b.text,
                    "translated": "",
                    "providerBlockId": b.provider_block_id,
                    "label": b.label,
                    "order": b.order,
                })
            })
            .collect();
        json!({
            "page": self.index + 1,
            "width": self.width,
            "height": self.height,
            "blocks": blocks,
        })
    }

    /// 页内可翻译文本（用于写入 `document_pages` 作为翻译源）
    pub fn plain_text(&self) -> String {
        self.blocks
            .iter()
            .filter(|b| b.translatable)
            .map(|b| b.text.trim())
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

/// 把 OCR 页列表转成 `ocr-layout` 的 `pages` 数组。
pub fn layout_pages_json(pages: &[OcrPage]) -> Vec<Value> {
    pages.iter().map(OcrPage::to_layout_entry).collect()
}

/// 把 Paddle 原始标签映射为 ReadX 块类型（对齐原版 `KindForLabel`）。
pub fn kind_for_label(label: &str) -> &'static str {
    match label.trim().to_lowercase().as_str() {
        "text" | "vertical_text" => "body",
        "paragraph_title" => "heading",
        "doc_title" => "title",
        "abstract" => "abstract",
        "content" => "toc",
        "figure_title" => "figure_caption",
        "table_title" | "table_caption" => "table_caption",
        "vision_footnote" | "table_footnote" | "image_footnote" => "vision_footnote",
        "footnote" => "footnote",
        "reference" | "reference_content" => "reference_entry",
        "header" | "footer" | "number" | "metadata" => "metadata",
        "formula_number" => "formula_number",
        "display_formula" | "inline_formula" | "formula" => "formula",
        "table" => "table",
        "image" | "figure" | "chart" | "seal" | "header_image" | "footer_image" => "image",
        "algorithm" => "code",
        _ => "",
    }
}

/// 原版翻译策略：只翻译正文、标题、摘要、目录、图注/表注与 vision footnote；
/// 公式、表格、图片、页眉页脚、页码、脚注、参考文献保留原样。
pub fn is_translatable_label(label: &str) -> bool {
    matches!(
        kind_for_label(label),
        "body" | "heading" | "title" | "abstract" | "toc" | "figure_caption" | "table_caption" | "vision_footnote"
    )
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum FlexInt {
    Number(i64),
    Text(String),
    Null,
}

impl Default for FlexInt {
    fn default() -> Self {
        FlexInt::Number(0)
    }
}

impl FlexInt {
    fn as_i64(&self) -> i64 {
        match self {
            FlexInt::Number(n) => *n,
            FlexInt::Text(s) => s.trim().parse().unwrap_or(0),
            FlexInt::Null => 0,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResultUrl {
    #[serde(default)]
    json_url: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeData {
    #[serde(default)]
    job_id: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    error_msg: String,
    #[serde(default)]
    result_url: ResultUrl,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    #[serde(default)]
    error_code: FlexInt,
    #[serde(default)]
    error_msg: String,
    #[serde(default)]
    data: EnvelopeData,
}

/// PaddleOCR 远程客户端（PaddleOCR-VL，官方 AI Studio 文档解析服务）。
#[derive(Debug, Clone)]
pub struct PaddleOcrClient {
    base_url: String,
    token: String,
    model: String,
    http: reqwest::Client,
    poll_interval: Duration,
    poll_timeout: Duration,
}

impl PaddleOcrClient {
    pub fn new(base_url: &str, token: &str, model: &str) -> Result<Self> {
        let base = base_url.trim().trim_end_matches('/');
        let base = if base.is_empty() { PADDLE_DEFAULT_BASE_URL } else { base };
        let model = if model.trim().is_empty() { PADDLE_DEFAULT_MODEL } else { model.trim() };
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(300))
            .build()
            .context("创建 PaddleOCR HTTP 客户端失败")?;
        Ok(Self {
            base_url: base.to_string(),
            token: token.trim().to_string(),
            model: model.to_string(),
            http,
            poll_interval: DEFAULT_POLL_INTERVAL,
            poll_timeout: DEFAULT_POLL_TIMEOUT,
        })
    }

    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = interval;
        self
    }

    pub fn with_poll_timeout(mut self, timeout: Duration) -> Self {
        self.poll_timeout = timeout;
        self
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    /// 上传整份 PDF、轮询到完成并下载原始 `layoutParsingResults` 数组。
    pub async fn layouts(&self, pdf: &[u8], filename: &str) -> Result<Vec<Value>> {
        if pdf.is_empty() {
            bail!("PDF 为空");
        }
        if pdf.len() > PADDLE_MAX_PDF_BYTES {
            bail!("PDF 超过 PaddleOCR 本地上传上限 50 MB");
        }
        if self.token.trim().is_empty() {
            bail!("尚未配置 PaddleOCR 令牌");
        }
        let job_id = self.submit(pdf, filename).await?;
        let json_url = self.poll(&job_id).await?;
        self.download(&json_url).await
    }

    /// 上传并映射为带 PDF 点坐标的页/块结构。
    pub async fn extract(&self, pdf: &[u8], filename: &str, sizes: &[PageSize]) -> Result<Vec<OcrPage>> {
        let layouts = self.layouts(pdf, filename).await?;
        Self::map_layouts(&layouts, sizes)
    }

    async fn submit(&self, pdf: &[u8], filename: &str) -> Result<String> {
        if self.token.trim().is_empty() {
            bail!("尚未配置 PaddleOCR 令牌");
        }
        let filename = if filename.trim().is_empty() { "document.pdf" } else { filename };
        let (content_type, body) = build_multipart_body(pdf, filename, &self.model)?;
        let response = self
            .http
            .post(format!("{}{}", self.base_url, SUBMIT_PATH))
            .header(CONTENT_TYPE, content_type)
            .header(ACCEPT, "application/json")
            .header(AUTHORIZATION, format!("bearer {}", self.token))
            .body(body)
            .send()
            .await
            .context("提交 OCR 任务失败")?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            bail!("OCR 服务返回 {}：{}", status.as_u16(), trim_detail(&text));
        }
        let decoded: Envelope =
            serde_json::from_str(&text).map_err(|e| anyhow!("OCR 服务返回的不是合法 JSON: {e}"))?;
        let code = decoded.error_code.as_i64();
        if code != 0 {
            bail!("提交 OCR 任务失败（{code}）：{}", decoded.error_msg);
        }
        let job_id = decoded.data.job_id.trim().to_string();
        if job_id.is_empty() {
            bail!("OCR 服务没有返回 jobId");
        }
        Ok(job_id)
    }

    async fn poll(&self, job_id: &str) -> Result<String> {
        let started = tokio::time::Instant::now();
        loop {
            if started.elapsed() > self.poll_timeout {
                bail!("等待 OCR 任务超时（{} 秒）", self.poll_timeout.as_secs().max(1));
            }
            let url = format!("{}{}/{}", self.base_url, SUBMIT_PATH, job_id);
            match self
                .http
                .get(&url)
                .header(ACCEPT, "application/json")
                .header(AUTHORIZATION, format!("bearer {}", self.token))
                .send()
                .await
            {
                Ok(response) => {
                    let status = response.status();
                    let text = response.text().await.unwrap_or_default();
                    if !status.is_success() {
                        // 单次网络/服务抖动不结束任务，继续轮询直到超时
                    } else if let Ok(decoded) = serde_json::from_str::<Envelope>(&text) {
                        let code = decoded.error_code.as_i64();
                        if code != 0 {
                            bail!("查询 OCR 任务失败（{code}）：{}", decoded.error_msg);
                        }
                        let state = decoded.data.state.trim().to_lowercase();
                        match state.as_str() {
                            "done" | "finished" | "succeeded" | "success" => {
                                let url = decoded.data.result_url.json_url.trim().to_string();
                                if url.is_empty() {
                                    bail!("OCR 任务完成但没有结果地址");
                                }
                                return Ok(url);
                            }
                            "failed" | "error" | "cancelled" | "canceled" => {
                                let message = if decoded.data.error_msg.trim().is_empty() {
                                    "未知错误"
                                } else {
                                    decoded.data.error_msg.trim()
                                };
                                bail!("OCR 任务失败：{message}");
                            }
                            _ => {}
                        }
                    }
                }
                Err(_) => {
                    // 网络抖动：继续轮询，由 poll_timeout 兜底
                }
            }
            tokio::time::sleep(self.poll_interval).await;
        }
    }

    async fn download(&self, raw_url: &str) -> Result<Vec<Value>> {
        let parsed = reqwest::Url::parse(raw_url).map_err(|_| anyhow!("OCR 结果地址无效"))?;
        if !matches!(parsed.scheme(), "http" | "https")
            || parsed.host_str().map(|h| h.is_empty()).unwrap_or(true)
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            bail!("OCR 结果地址无效");
        }
        let response = self
            .http
            .get(parsed)
            .header(ACCEPT, "application/json")
            .send()
            .await
            .context("下载 OCR 结果失败")?;
        let status = response.status();
        if !status.is_success() {
            let detail = response.text().await.unwrap_or_default();
            bail!("下载 OCR 结果失败（{}）：{}", status.as_u16(), trim_detail(&detail));
        }
        let text = response.text().await.context("读取 OCR 结果失败")?;
        parse_jsonl_layouts(&text)
    }

    /// 把原始 `layoutParsingResults` 映射为页/块，并把像素坐标换算为 PDF 点坐标。
    pub fn map_layouts(raw: &[Value], sizes: &[PageSize]) -> Result<Vec<OcrPage>> {
        if !sizes.is_empty() && raw.len() != sizes.len() {
            bail!(
                "OCR 返回 {} 页，原 PDF 有 {} 页，无法可靠对齐页面；请检查 PDF 后重试",
                raw.len(),
                sizes.len()
            );
        }
        let mut pages = Vec::with_capacity(raw.len());
        for (page_idx, item) in raw.iter().enumerate() {
            let pruned = item.get("prunedResult").unwrap_or(item);
            let source_w = pruned.get("width").and_then(Value::as_f64).unwrap_or(0.0);
            let source_h = pruned.get("height").and_then(Value::as_f64).unwrap_or(0.0);
            let target = sizes.get(page_idx).copied().filter(|s| s.width > 0.0 && s.height > 0.0);
            let (width, height) = match target {
                Some(s) => (s.width, s.height),
                None => (source_w, source_h),
            };
            if width <= 0.0 || height <= 0.0 {
                bail!("OCR 第 {} 页缺少有效尺寸", page_idx + 1);
            }
            let (sx, sy) = if source_w > 0.0 && source_h > 0.0 {
                (width / source_w, height / source_h)
            } else {
                (1.0, 1.0)
            };

            let mut blocks = Vec::new();
            let list = pruned
                .get("parsing_res_list")
                .or_else(|| pruned.get("parsingResList"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for (order, raw_block) in list.iter().enumerate() {
                let label = raw_block
                    .get("block_label")
                    .or_else(|| raw_block.get("label"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_lowercase();
                let text = raw_block
                    .get("block_content")
                    .or_else(|| raw_block.get("content"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let raw_bbox = raw_block
                    .get("block_bbox")
                    .or_else(|| raw_block.get("bbox"))
                    .and_then(Value::as_array);
                let Some(arr) = raw_bbox else {
                    continue;
                };
                if arr.len() < 4 {
                    continue;
                }
                let Some(raw_bbox) = arr
                    .iter()
                    .take(4)
                    .map(Value::as_f64)
                    .collect::<Option<Vec<f64>>>()
                    .and_then(|v| {
                        if v.len() == 4 {
                            Some([v[0], v[1], v[2], v[3]])
                        } else {
                            None
                        }
                    })
                else {
                    continue;
                };
                let bbox = scale_bbox_outward(raw_bbox, sx, sy);
                if bbox[2] <= bbox[0] || bbox[3] <= bbox[1] {
                    continue;
                }
                let provider_block_id = raw_block
                    .get("block_id")
                    .map(json_id_to_string)
                    .unwrap_or_default();
                let id = if provider_block_id.is_empty() {
                    format!("p{:03}-b{:04}", page_idx + 1, order + 1)
                } else {
                    provider_block_id.clone()
                };
                let mut kind = kind_for_label(&label).to_string();
                let mut translatable = is_translatable_label(&label);
                // 首页上半部的正文标签通常是作者、单位、邮箱等前置信息；
                // 与 Go 版 LeePDF 归一化一致，按 metadata 保留原文，不参与翻译覆盖。
                let lower_text = text.to_lowercase();
                let front_matter = page_idx == 0
                    && kind == "body"
                    && (bbox[3] - bbox[1]) < 32.0
                    && bbox[3] < height * 0.40
                    && !lower_text.starts_with("abstract")
                    && !text.starts_with("摘要");
                if front_matter || text.contains('@') {
                    kind = "metadata".to_string();
                    translatable = false;
                }
                blocks.push(OcrBlock {
                    id,
                    provider_block_id,
                    order,
                    label,
                    kind,
                    text,
                    bbox,
                    translatable,
                });
            }

            pages.push(OcrPage {
                index: page_idx,
                width,
                height,
                blocks,
            });
        }
        Ok(pages)
    }
}

fn trim_detail(text: &str) -> String {
    let cleaned = text.trim();
    cleaned.chars().take(2048).collect()
}

fn json_id_to_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// 像素坐标 → PDF 点坐标，向外取整 3 位小数，保持嵌套框的包含关系。
fn scale_bbox_outward(bbox: [f64; 4], sx: f64, sy: f64) -> [f64; 4] {
    let floor3 = |v: f64| (v * 1000.0).floor() / 1000.0;
    let ceil3 = |v: f64| (v * 1000.0).ceil() / 1000.0;
    [
        floor3(bbox[0] * sx),
        floor3(bbox[1] * sy),
        ceil3(bbox[2] * sx),
        ceil3(bbox[3] * sy),
    ]
}

fn parse_jsonl_layouts(text: &str) -> Result<Vec<Value>> {
    let mut layouts = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(payload) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(arr) = payload
            .get("result")
            .and_then(|r| r.get("layoutParsingResults"))
            .and_then(Value::as_array)
        {
            layouts.extend(arr.iter().cloned());
        }
    }
    if layouts.is_empty() {
        bail!("OCR 结果里没有页面");
    }
    Ok(layouts)
}

/// 构造 PaddleOCR 上传的 multipart body（无需 reqwest multipart feature）。
fn build_multipart_body(pdf: &[u8], filename: &str, model: &str) -> Result<(String, Vec<u8>)> {
    let boundary = format!("----ReadXPaddleBoundary{}", Uuid::new_v4().simple());
    let payload = serde_json::to_string(&json!({
        "max_num_input_imgs": 999,
        "mergeLayoutBlocks": false,
        "markdownIgnoreLabels": ["header", "header_image", "footer", "footer_image", "number", "footnote", "aside_text"],
        "useDocOrientationClassify": false,
        "useDocUnwarping": false,
        "useLayoutDetection": true,
        "useChartRecognition": false,
        "useSealRecognition": true,
        "useOcrForImageBlock": false,
        "mergeTables": true,
        "relevelTitles": true,
        "layoutShapeMode": "auto",
        "promptLabel": "ocr",
        "repetitionPenalty": 1,
        "temperature": 0,
        "topP": 1,
        "minPixels": 147384,
        "maxPixels": 2822400,
        "layoutNms": true,
        "restructurePages": true,
        "visualize": false
    }))?;
    let safe_name = filename
        .replace('"', "_")
        .replace(['\r', '\n'], " ")
        .trim()
        .to_string();
    let safe_name = if safe_name.is_empty() { "document.pdf".to_string() } else { safe_name };

    let mut body = Vec::with_capacity(pdf.len() + payload.len() + 1024);
    // RFC 7578 multipart 必须使用 CRLF 分隔
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"optionalPayload\"\r\n\r\n{payload}\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\nContent-Type: application/pdf\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(pdf);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let content_type = format!("multipart/form-data; boundary={boundary}");
    Ok((content_type, body))
}

/// 读取 `AppState` 中当前 OCR 配置并创建 Paddle 客户端。
pub fn client_from_state(state: &AppState) -> Result<PaddleOcrClient> {
    let profile = crate::routes::meta::active_ocr_profile(state);
    if profile.provider != "paddle" {
        bail!(
            "当前 OCR 配置为 {}，Rust PaddleOCR 客户端仅支持 PaddleOCR",
            profile.provider
        );
    }
    if profile.token.trim().is_empty() {
        bail!("尚未配置 PaddleOCR 令牌：请在“AI 助手设置”中填写，或设置 LEE_PADDLE_API_TOKEN");
    }
    PaddleOcrClient::new(&profile.base_url, &profile.token, &profile.model)
}

/// 用 PaddleOCR 识别整份 PDF，并把坐标换算到 PDF 页尺寸（pt）。
pub async fn extract_pdf_with_paddle(state: &AppState, pdf: &[u8], filename: &str) -> Result<Vec<OcrPage>> {
    let client = client_from_state(state)?;
    let sizes = pdf_page_sizes(pdf);
    let layouts = client.layouts(pdf, filename).await?;
    PaddleOcrClient::map_layouts(&layouts, &sizes)
}

/// 从 PDF 字节解析每页显示尺寸（pt，已按 /Rotate 交换宽高）。
pub fn pdf_page_sizes(bytes: &[u8]) -> Vec<PageSize> {
    let Ok(doc) = lopdf::Document::load_mem(bytes) else {
        return Vec::new();
    };
    let map = doc.get_pages();
    let mut nums: Vec<u32> = map.keys().copied().collect();
    nums.sort_unstable();
    let mut sizes = Vec::with_capacity(nums.len());
    for n in nums {
        let Some(id) = map.get(&n) else {
            continue;
        };
        let Ok(dict) = doc.get_object(*id).and_then(|o| o.as_dict()) else {
            sizes.push(PageSize::default());
            continue;
        };
        let rect = inherited_rect(&doc, dict, b"CropBox")
            .or_else(|| inherited_rect(&doc, dict, b"MediaBox"))
            .unwrap_or([0.0, 0.0, 612.0, 792.0]);
        let mut w = (rect[2] - rect[0]).max(1.0);
        let mut h = (rect[3] - rect[1]).max(1.0);
        let rot = inherited_rotation(&doc, dict);
        if rot == 90 || rot == 270 {
            std::mem::swap(&mut w, &mut h);
        }
        sizes.push(PageSize { width: w, height: h });
    }
    sizes
}

fn inherited_rect(
    doc: &lopdf::Document,
    start: &lopdf::Dictionary,
    key: &[u8],
) -> Option<[f64; 4]> {
    let mut current: Option<&lopdf::Dictionary> = Some(start);
    for _ in 0..8 {
        let dict = current?;
        if let Ok(raw) = dict.get(key) {
            let resolved = match raw {
                lopdf::Object::Reference(id) => doc.get_object(*id).ok(),
                other => Some(other),
            };
            if let Some(lopdf::Object::Array(arr)) = resolved {
                if arr.len() >= 4 {
                    let vals: Option<Vec<f64>> = arr
                        .iter()
                        .take(4)
                        .map(|o| match o {
                            lopdf::Object::Integer(i) => Some(*i as f64),
                            lopdf::Object::Real(r) => Some(*r as f64),
                            _ => None,
                        })
                        .collect();
                    if let Some(v) = vals {
                        if v.len() == 4 && v[2] > v[0] && v[3] > v[1] {
                            return Some([v[0], v[1], v[2], v[3]]);
                        }
                    }
                }
            }
        }
        current = dict
            .get(b"Parent")
            .ok()
            .and_then(|o| o.as_reference().ok())
            .and_then(|id| doc.get_object(id).ok())
            .and_then(|o| o.as_dict().ok());
    }
    None
}

fn inherited_rotation(doc: &lopdf::Document, start: &lopdf::Dictionary) -> i64 {
    let mut current: Option<&lopdf::Dictionary> = Some(start);
    for _ in 0..8 {
        let Some(dict) = current else { break };
        if let Ok(rot) = dict.get(b"Rotate").and_then(|o| o.as_i64()) {
            let r = ((rot % 360) + 360) % 360;
            return match r {
                0..=44 => 0,
                45..=134 => 90,
                135..=224 => 180,
                _ => 270,
            };
        }
        current = dict
            .get(b"Parent")
            .ok()
            .and_then(|o| o.as_reference().ok())
            .and_then(|id| doc.get_object(id).ok())
            .and_then(|o| o.as_dict().ok());
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::extract::{Path, State as AxumState};
    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    struct Mock {
        base: String,
        submitted: AtomicBool,
        download_auth: AtomicBool,
    }

    async fn submit_handler(
        AxumState(mock): AxumState<Arc<Mock>>,
        headers: HeaderMap,
        body: Bytes,
    ) -> impl IntoResponse {
        assert_eq!(
            headers.get("authorization").and_then(|v| v.to_str().ok()),
            Some("bearer token-1")
        );
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"model\""), "missing model multipart field");
        assert!(text.contains("name=\"optionalPayload\""), "missing optionalPayload field");
        assert!(text.contains("PaddleOCR-VL-1.6"));
        assert!(text.contains("name=\"file\"; filename=\"paper.pdf\""));
        assert!(text.contains("%PDF-1.4"));
        mock.submitted.store(true, Ordering::SeqCst);
        Json(json!({"errorCode": 0, "data": {"jobId": "job-1"}}))
    }

    async fn poll_handler(
        AxumState(mock): AxumState<Arc<Mock>>,
        Path(job_id): Path<String>,
        headers: HeaderMap,
    ) -> impl IntoResponse {
        assert_eq!(job_id, "job-1");
        assert_eq!(
            headers.get("authorization").and_then(|v| v.to_str().ok()),
            Some("bearer token-1")
        );
        Json(json!({
            "errorCode": 0,
            "data": {
                "state": "done",
                "resultUrl": { "jsonUrl": format!("{}/result.jsonl", mock.base) }
            }
        }))
    }

    async fn result_handler(
        AxumState(mock): AxumState<Arc<Mock>>,
        headers: HeaderMap,
    ) -> impl IntoResponse {
        if headers.get("authorization").is_some() {
            mock.download_auth.store(true, Ordering::SeqCst);
        }
        let line = r#"{"result":{"layoutParsingResults":[{"prunedResult":{"width":1200,"height":1600,"parsing_res_list":[{"block_label":"doc_title","block_content":"Paper title","block_bbox":[80,40,1120,120]},{"block_id":37,"block_label":"text","block_content":"正文段落。","block_bbox":[80,220,550,390]},{"block_label":"display_formula","block_content":"E=mc^2","block_bbox":[80,400,550,460]}]}}]}}"#;
        ([("content-type", "application/jsonl")], line)
    }

    #[tokio::test]
    async fn paddle_client_submits_polls_downloads_and_scales_coordinates() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mock = Arc::new(Mock {
            base: format!("http://{addr}"),
            submitted: AtomicBool::new(false),
            download_auth: AtomicBool::new(false),
        });
        let app = Router::new()
            .route("/api/v2/ocr/jobs", post(submit_handler))
            .route("/api/v2/ocr/jobs/{job_id}", get(poll_handler))
            .route("/result.jsonl", get(result_handler))
            .with_state(mock.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let client = PaddleOcrClient::new(&mock.base, "token-1", "PaddleOCR-VL-1.6")
            .unwrap()
            .with_poll_interval(Duration::from_millis(1));
        let pages = client
            .extract(b"%PDF-1.4\n", "paper.pdf", &[PageSize { width: 595.0, height: 842.0 }])
            .await
            .unwrap();

        assert!(mock.submitted.load(Ordering::SeqCst), "应提交 OCR 任务");
        assert!(!mock.download_auth.load(Ordering::SeqCst), "结果下载地址不应携带 Paddle token");
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].width, 595.0);
        assert_eq!(pages[0].height, 842.0);
        assert_eq!(pages[0].blocks.len(), 3);

        let body = &pages[0].blocks[1];
        assert!(body.translatable);
        assert_eq!(body.text, "正文段落。");
        assert_eq!(body.kind, "body");
        assert_eq!(body.provider_block_id, "37");
        // 1200x1600 → 595x842：x 缩放 0.49583，80→39.667，550→272.708
        assert!((body.bbox[0] - 39.66).abs() < 0.05, "bbox={:?}", body.bbox);
        assert!((body.bbox[2] - 272.71).abs() < 0.05, "bbox={:?}", body.bbox);
        assert!(!pages[0].blocks[2].translatable, "公式块不应翻译");
        assert_eq!(pages[0].blocks[2].kind, "formula");

        let entry = pages[0].to_layout_entry();
        assert_eq!(entry["page"], 1);
        assert_eq!(entry["blocks"][1]["box"][0], body.bbox[0]);
        assert_eq!(entry["blocks"][2]["notTranslatable"], true);
        assert!(pages[0].plain_text().contains("正文段落。"));

        server.abort();
    }

    #[test]
    fn map_layouts_rejects_page_count_mismatch_and_preserves_ids() {
        let raw = vec![json!({"prunedResult": {"width": 600, "height": 800, "parsing_res_list": [
            {"block_id": 37, "block_label": "text", "block_content": "numeric id", "block_bbox": [10, 10, 200, 50]},
            {"block_id": "block-a", "block_label": "text", "block_content": "string id", "block_bbox": [10, 60, 200, 100]}
        ]}})];
        let sizes = vec![PageSize { width: 595.0, height: 842.0 }, PageSize { width: 595.0, height: 842.0 }];
        let err = PaddleOcrClient::map_layouts(&raw, &sizes).unwrap_err().to_string();
        assert!(err.contains("无法可靠对齐页面"), "err={err}");

        let pages = PaddleOcrClient::map_layouts(&raw, &[]).unwrap();
        assert_eq!(pages[0].blocks.len(), 2);
        assert_eq!(pages[0].blocks[0].provider_block_id, "37");
        assert_eq!(pages[0].blocks[1].provider_block_id, "block-a");
        assert_eq!(pages[0].width, 600.0);
    }

    #[tokio::test]
    async fn expensive_rejections_happen_before_any_request() {
        let client = PaddleOcrClient::new("http://127.0.0.1:1", "token", "").unwrap();
        let oversized = vec![0u8; PADDLE_MAX_PDF_BYTES + 1];
        let err = client.layouts(&oversized, "big.pdf").await.unwrap_err().to_string();
        assert!(err.contains("50 MB"), "err={err}");

        let empty_err = client.layouts(&[], "empty.pdf").await.unwrap_err().to_string();
        assert!(empty_err.contains("PDF 为空"), "err={empty_err}");

        let no_token = PaddleOcrClient::new("http://127.0.0.1:1", "", "").unwrap();
        let token_err = no_token.layouts(b"%PDF-1.4", "x.pdf").await.unwrap_err().to_string();
        assert!(token_err.contains("尚未配置 PaddleOCR 令牌"), "err={token_err}");
    }

    #[test]
    fn envelope_accepts_numeric_and_string_error_codes() {
        let numeric: Envelope = serde_json::from_str(r#"{"errorCode":1001,"errorMsg":"bad token"}"#).unwrap();
        assert_eq!(numeric.error_code.as_i64(), 1001);
        let text: Envelope = serde_json::from_str(r#"{"errorCode":"1002","errorMsg":"quota"}"#).unwrap();
        assert_eq!(text.error_code.as_i64(), 1002);
    }

    #[test]
    fn label_policy_matches_original() {
        assert_eq!(kind_for_label("doc_title"), "title");
        assert_eq!(kind_for_label("paragraph_title"), "heading");
        assert_eq!(kind_for_label("display_formula"), "formula");
        assert_eq!(kind_for_label("table"), "table");
        assert!(is_translatable_label("text"));
        assert!(is_translatable_label("figure_title"));
        assert!(!is_translatable_label("reference_content"));
        assert!(!is_translatable_label("header"));
    }
}
