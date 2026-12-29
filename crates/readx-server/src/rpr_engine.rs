//! LeePDF（`rendering-engine`）Node/PDF 排版后端封装。
//!
//! 调用关系与原版 Go `internal/render` 一致：
//!   ReadX OCR 页/块 -> `rpr_lee_input_v1` -> `render-translated-pdf.cjs`
//!   -> `rendering-engine`（Node + fontkit + MathJax，直接输出 PDF 叠加层）
//!   -> `pdf-lib` 合并回原 PDF -> 最终译文 PDF。
//!
//! 引擎/字体/脚本/Node 全部按以下顺序探测，不存在时由上层降级到纯 Rust 渲染：
//!   - 引擎：`CBCT_RENDER_ENGINE_DIR` -> `READX_RESOURCES_DIR` -> `READX_WORKSPACE_DIR`
//!     -> 数据根 `windows/resources` 或 `resources` -> 可执行文件相邻 `resources`
//!   - 字体：`CBCT_TRANSLATED_PDF_FONT_DIR` -> 引擎同级 `fonts`
//!   - 脚本：`CBCT_RENDER_SCRIPT` -> 数据根 `windows/scripts` / `scripts` -> 字体上级 `scripts`
//!   - Node：`CBCT_NODE_BIN` -> 常见安装路径 -> PATH 中的 `node`

use crate::cjk_pdf::{
    extract_pdf_page_font_spans, pdf_page_display_sizes, OverlayBlock, OverlayPage, PdfFontSpan,
};
use anyhow::{anyhow, bail, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const ENGINE_NAME: &str = "lee-pdf-rendering";
const INPUT_SCHEMA: &str = "rpr_lee_input_v1";
const FONT_FAMILY: &str = "Source Han Serif SC";
const MIN_BOX_SIZE: f64 = 8.0;
const MIN_FIT_FONT: f64 = 4.8;
const DEFAULT_TIMEOUT_SECS: u64 = 300;

#[derive(Clone, Debug)]
pub struct RprEngine {
    pub engine_dir: PathBuf,
    pub font_dir: PathBuf,
    pub script: PathBuf,
    pub node_modules_dir: PathBuf,
    pub node_bin: String,
    pub typst_bin: Option<PathBuf>,
}

/// 探测结果：保留候选路径/错误信息，供 `/v1/render/status` 与 `/v1/lee/runtime` 诊断。
#[derive(Clone, Debug, Default)]
pub struct RprProbe {
    pub engine: Option<RprEngine>,
    pub engine_dir: String,
    pub font_dir: String,
    pub script: String,
    pub node_modules_dir: String,
    pub node_bin: String,
    pub error: String,
}

impl RprProbe {
    pub fn ready(&self) -> bool {
        self.engine.is_some()
    }
}

#[derive(Clone, Debug, Default)]
pub struct RprReport {
    pub pages: usize,
    pub blocks: usize,
    pub overflow: usize,
    pub collisions: usize,
    pub failed_math: usize,
    pub bytes: u64,
    pub engine_name: String,
    pub engine_version: String,
    pub engine_commit: String,
    pub timings: Value,
}

const PROBE_CACHE_TTL: Duration = Duration::from_secs(60);

fn probe_cache() -> &'static Mutex<HashMap<PathBuf, (Instant, RprProbe)>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (Instant, RprProbe)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

impl RprEngine {
    /// 探测并校验引擎资源（60s TTL 缓存，避免翻页/状态轮询重复 spawn `node --version`）。
    pub fn probe(data_root: &Path) -> RprProbe {
        let key = data_root.to_path_buf();
        if let Ok(map) = probe_cache().lock() {
            if let Some((ts, cached)) = map.get(&key) {
                if ts.elapsed() < PROBE_CACHE_TTL {
                    return cached.clone();
                }
            }
        }
        let fresh = Self::probe_fresh(data_root);
        if let Ok(mut map) = probe_cache().lock() {
            if map.len() > 16 {
                map.clear();
            }
            map.insert(key, (Instant::now(), fresh.clone()));
        }
        fresh
    }

    /// 跳过缓存直接执行引擎探测。
    pub fn probe_fresh(data_root: &Path) -> RprProbe {
        let mut probe = RprProbe::default();
        match resolve_engine(data_root) {
            Ok((engine_dir, font_dir, script, node_modules_dir, node_bin)) => {
                probe.engine_dir = engine_dir.display().to_string();
                probe.font_dir = font_dir.display().to_string();
                probe.script = script.display().to_string();
                probe.node_modules_dir = node_modules_dir.display().to_string();
                probe.node_bin = node_bin.clone();
                let typst_bin = crate::lee_pipeline::resolve_lee_typst(data_root).ok();
                probe.engine = Some(RprEngine {
                    engine_dir,
                    font_dir,
                    script,
                    node_modules_dir,
                    node_bin,
                    typst_bin,
                });
            }
            Err(e) => {
                probe.error = e.to_string();
            }
        }
        probe
    }

    /// 手动清空探测缓存。
    pub fn invalidate_probe_cache() {
        if let Ok(mut map) = probe_cache().lock() {
            map.clear();
        }
    }

    /// 用于缓存键：引擎提交变化后自动失效，避免复用上一版引擎生成的 PDF。
    pub fn id(&self) -> String {
        let commit = fs::read_to_string(self.engine_dir.join("engine").join("COMMIT"))
            .unwrap_or_default();
        let short: String = commit.trim().chars().take(12).collect();
        let suffix = if self.typst_bin.is_some() { "-typst" } else { "-pdf" };
        if short.is_empty() {
            format!("{ENGINE_NAME}{suffix}")
        } else {
            format!("{ENGINE_NAME}-{short}{suffix}")
        }
    }

    /// 整本渲染：输入页必须覆盖原 PDF 全部页（未翻译页传空块，保留原文），
    /// 因为 `render-translated-pdf.cjs` 会逐页把叠加层合并回原 PDF。
    pub fn render_document(
        &self,
        source_pdf: &Path,
        overlays: &[OverlayPage],
        output_path: &Path,
    ) -> Result<RprReport> {
        let sizes = pdf_page_display_sizes(source_pdf)
            .with_context(|| format!("读取原 PDF 页尺寸失败: {}", source_pdf.display()))?;
        if sizes.is_empty() {
            bail!("原 PDF 没有页面");
        }
        let page_spans_map = extract_pdf_page_font_spans(source_pdf, None).unwrap_or_default();
        let doc_body_anchor = compute_doc_body_anchor(overlays, &sizes, &page_spans_map);
        let doc_caption_anchor =
            compute_doc_caption_anchor(overlays, &sizes, &page_spans_map, doc_body_anchor);
        let mut pages = Vec::with_capacity(sizes.len());
        let mut used_ids = BTreeSet::new();
        let mut block_count = 0usize;
        for (index, (pdf_w, pdf_h)) in sizes.iter().enumerate() {
            let page_num = (index + 1) as u32;
            let ov = overlays.iter().find(|o| o.page_num == page_num);
            let (w, h) = match ov {
                Some(o) if o.layout_width > 1.0 && o.layout_height > 1.0 => {
                    (o.layout_width, o.layout_height)
                }
                _ => (*pdf_w, *pdf_h),
            };
            let blocks = ov.map(|o| o.blocks.as_slice()).unwrap_or(&[]);
            let obstacles = ov.map(|o| o.obstacles.as_slice()).unwrap_or(&[]);
            let spans = page_spans_map.get(&page_num);
            pages.push(build_input_page_with_context(
                index,
                w,
                h,
                blocks,
                obstacles,
                spans,
                doc_body_anchor,
                doc_caption_anchor,
                &mut used_ids,
                &mut block_count,
            )?);
        }
        if block_count == 0 {
            bail!("没有可渲染的译文块");
        }
        let payload = json!({
            "schema": INPUT_SCHEMA,
            "font": { "family": FONT_FAMILY },
            "pages": pages,
        });
        self.run(&payload, source_pdf, output_path, None, false)
    }

    /// 单页渲染：输出只含原 PDF 第 `page_num` 页（1 起）并叠加本页译文。
    pub fn render_page(
        &self,
        source_pdf: &Path,
        page_num: u32,
        overlay: &OverlayPage,
        output_path: &Path,
    ) -> Result<RprReport> {
        if page_num == 0 {
            bail!("页码必须从 1 开始");
        }
        let sizes = pdf_page_display_sizes(source_pdf)
            .with_context(|| format!("读取原 PDF 页尺寸失败: {}", source_pdf.display()))?;
        let Some((pdf_w, pdf_h)) = sizes.get(page_num as usize - 1) else {
            bail!("页码 {} 超出原 PDF 页数 {}", page_num, sizes.len());
        };
        let (w, h) = if overlay.layout_width > 1.0 && overlay.layout_height > 1.0 {
            (overlay.layout_width, overlay.layout_height)
        } else {
            (*pdf_w, *pdf_h)
        };
        let page_spans_map =
            extract_pdf_page_font_spans(source_pdf, Some(page_num)).unwrap_or_default();
        let spans = page_spans_map.get(&page_num);
        let mut used_ids = BTreeSet::new();
        let mut block_count = 0usize;
        let page = build_input_page_with_context(
            0,
            w,
            h,
            &overlay.blocks,
            &overlay.obstacles,
            spans,
            None,
            None,
            &mut used_ids,
            &mut block_count,
        )?;
        if block_count == 0 {
            bail!("本页没有可渲染的译文块");
        }
        let payload = json!({
            "schema": INPUT_SCHEMA,
            "font": { "family": FONT_FAMILY },
            "pages": [page],
        });
        self.run(&payload, source_pdf, output_path, Some(page_num), false)
    }

    /// 原样抽出一页（与原版 Go `Renderer.ExtractPage` 一致）：整页没有可译正文时，
    /// 仍交付合法单页 PDF 供阅读器显示「保留原页」。
    pub fn extract_page(
        &self,
        source_pdf: &Path,
        page_num: u32,
        output_path: &Path,
    ) -> Result<RprReport> {
        if page_num == 0 {
            bail!("页码必须从 1 开始");
        }
        let payload = json!({
            "schema": INPUT_SCHEMA,
            "font": { "family": FONT_FAMILY },
            "pages": [],
        });
        self.run(&payload, source_pdf, output_path, Some(page_num), true)
    }

    /// 把已逐页排版好的单页 PDF 按原页顺序合并为整本译文 PDF（与原版 Go `Renderer.AssemblePages` 一致）。
    pub fn assemble_pages(
        &self,
        source_pdf: &Path,
        page_paths: &[Option<PathBuf>],
        output_path: &Path,
    ) -> Result<()> {
        if page_paths.is_empty() {
            bail!("组装译文 PDF 缺少页面");
        }
        let parent = output_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| anyhow!("输出路径没有父目录: {}", output_path.display()))?;
        fs::create_dir_all(parent)
            .with_context(|| format!("创建译文目录失败: {}", parent.display()))?;
        let work_dir = parent.join(format!(
            ".assemble-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir(&work_dir)
            .with_context(|| format!("创建 PDF 组装临时目录失败: {}", work_dir.display()))?;

        let result = (|| -> Result<()> {
            let manifest_path = work_dir.join("pages.json");
            let temp_output = work_dir.join("assembled.pdf");
            let stdout_path = work_dir.join("stdout.log");
            let stderr_path = work_dir.join("stderr.log");
            let manifest_pages: Vec<String> = page_paths
                .iter()
                .map(|p| {
                    p.as_ref()
                        .map(|path| path.display().to_string())
                        .unwrap_or_default()
                })
                .collect();
            fs::write(
                &manifest_path,
                serde_json::to_vec(&json!({ "pages": manifest_pages }))?,
            )?;
            let stdout = fs::File::create(&stdout_path)?;
            let stderr = fs::File::create(&stderr_path)?;

            let mut cmd = Command::new(&self.node_bin);
            cmd.arg(&self.script)
                .arg("--source")
                .arg(source_pdf)
                .arg("--output")
                .arg(&temp_output)
                .arg("--pagesManifest")
                .arg(&manifest_path)
                .arg("--assemble")
                .arg("1")
                .env("NODE_PATH", &self.node_modules_dir)
                .env("LEE_RPR_NODE_MODULES_DIR", &self.node_modules_dir)
                .stdin(Stdio::null())
                .stdout(Stdio::from(stdout))
                .stderr(Stdio::from(stderr));
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            let mut child = cmd.spawn().map_err(|e| anyhow!("启动 PDF 组装进程失败: {e}"))?;
            let timeout = self.timeout();
            let started = Instant::now();
            let status = loop {
                match child.try_wait()? {
                    Some(status) => break status,
                    None => {
                        if started.elapsed() > timeout {
                            let _ = child.kill();
                            let _ = child.wait();
                            bail!("PDF 组装超时（{} 秒）", timeout.as_secs());
                        }
                        std::thread::sleep(Duration::from_millis(40));
                    }
                }
            };
            let stdout_text = fs::read_to_string(&stdout_path).unwrap_or_default();
            let stderr_text = fs::read_to_string(&stderr_path).unwrap_or_default();
            if !status.success() {
                let detail = engine_error(&stderr_text, &stdout_text, status.code());
                bail!("PDF 组装失败: {detail}");
            }
            replace_file(&temp_output, output_path)?;
            Ok(())
        })();

        cleanup_work_dir(&work_dir);
        result
    }

    fn run(
        &self,
        payload: &Value,
        source_pdf: &Path,
        output_path: &Path,
        page: Option<u32>,
        extract: bool,
    ) -> Result<RprReport> {
        let parent = output_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| anyhow!("输出路径没有父目录: {}", output_path.display()))?;
        fs::create_dir_all(parent)
            .with_context(|| format!("创建译文目录失败: {}", parent.display()))?;
        let work_dir = parent.join(format!(
            ".rpr-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir(&work_dir)
            .with_context(|| format!("创建排版临时目录失败: {}", work_dir.display()))?;

        let result = (|| -> Result<RprReport> {
            let input_path = work_dir.join("input.json");
            let target_path = work_dir.join("translated.pdf");
            let report_path = work_dir.join("report.json");
            let stdout_path = work_dir.join("stdout.log");
            let stderr_path = work_dir.join("stderr.log");
            fs::write(&input_path, serde_json::to_vec(payload)?)
                .with_context(|| "写入排版输入失败")?;
            let stdout = fs::File::create(&stdout_path)?;
            let stderr = fs::File::create(&stderr_path)?;

            let mut cmd = Command::new(&self.node_bin);
            cmd.arg(&self.script)
                .arg("--engine")
                .arg(&self.engine_dir)
                .arg("--input")
                .arg(&input_path)
                .arg("--source")
                .arg(source_pdf)
                .arg("--output")
                .arg(&target_path)
                .arg("--fonts")
                .arg(&self.font_dir)
                .arg("--report")
                .arg(&report_path)
                .env("NODE_PATH", &self.node_modules_dir)
                .env("LEE_RPR_NODE_MODULES_DIR", &self.node_modules_dir)
                .stdin(Stdio::null())
                .stdout(Stdio::from(stdout))
                .stderr(Stdio::from(stderr));
            if let Some(ref typst) = self.typst_bin {
                cmd.arg("--typst").arg(typst).env("TYPST_BIN", typst);
            }
            if let Some(page_num) = page {
                cmd.arg("--page").arg(page_num.to_string());
            }
            if extract {
                cmd.arg("--extract").arg("1");
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                // CREATE_NO_WINDOW：GUI 进程调用 Node 时不弹出控制台窗口
                cmd.creation_flags(0x0800_0000);
            }

            let mut child = cmd.spawn().map_err(|e| {
                anyhow!(
                    "启动 Node 排版引擎失败（{}，脚本 {}）: {e}",
                    self.node_bin,
                    self.script.display()
                )
            })?;
            let timeout = self.timeout();
            let started = Instant::now();
            let status = loop {
                match child.try_wait()? {
                    Some(status) => break status,
                    None => {
                        if started.elapsed() > timeout {
                            let _ = child.kill();
                            let _ = child.wait();
                            bail!("排版引擎执行超时（{} 秒）", timeout.as_secs());
                        }
                        std::thread::sleep(Duration::from_millis(40));
                    }
                }
            };

            let stdout_text = fs::read_to_string(&stdout_path).unwrap_or_default();
            let stderr_text = fs::read_to_string(&stderr_path).unwrap_or_default();
            if !status.success() {
                let detail = engine_error(&stderr_text, &stdout_text, status.code());
                // 引擎脚本在 finally 里清理 `.render-*` 临时目录；部分 Windows 环境
                // （杀毒/索引占用、受限令牌）清理失败会让进程返回非零，但 PDF 与报告已完整写出。
                // 只要产物和报告都存在，就以实际产出为准，避免白白降级。
                let artifacts_ready = fs::metadata(&target_path).map(|m| m.len() > 0).unwrap_or(false)
                    && fs::metadata(&report_path).map(|m| m.len() > 0).unwrap_or(false);
                if artifacts_ready {
                    tracing::warn!(
                        target: "readx::render",
                        "LeePDF 已生成产物但进程退出码非零，忽略清理阶段报错: {detail}"
                    );
                } else {
                    bail!("排版引擎失败: {detail}");
                }
            }

            let report_bytes = fs::read(&report_path)
                .map_err(|e| anyhow!("排版引擎没有产出报告: {e}"))?;
            let raw: RawReport = serde_json::from_slice(&report_bytes)
                .map_err(|e| anyhow!("排版报告不是合法 JSON: {e}"))?;

            let bytes = fs::metadata(&target_path)
                .map_err(|e| anyhow!("排版引擎未生成输出 PDF: {e}"))?
                .len();
            if bytes == 0 {
                bail!("排版引擎输出 PDF 为空");
            }
            let mut header = [0u8; 5];
            {
                use std::io::Read;
                let mut f = fs::File::open(&target_path)?;
                f.read_exact(&mut header)
                    .map_err(|e| anyhow!("读取排版引擎输出 PDF 失败: {e}"))?;
            }
            if &header != b"%PDF-" {
                bail!("排版引擎输出不是合法 PDF");
            }
            replace_file(&target_path, output_path)?;
            Ok(raw.into_report(bytes))
        })();

        cleanup_work_dir(&work_dir);
        result
    }

    fn timeout(&self) -> Duration {
        let secs = ["READX_RPR_TIMEOUT_SECS", "CBCT_RENDER_TIMEOUT_SECS"]
            .iter()
            .find_map(|key| {
                env_nonempty(key)
                    .and_then(|v| v.parse::<u64>().ok())
                    .filter(|n| *n > 0)
            })
            .unwrap_or(DEFAULT_TIMEOUT_SECS);
        Duration::from_secs(secs)
    }
}

#[derive(Debug, Default, Deserialize)]
struct RawReport {
    #[serde(default)]
    engine: RawEngine,
    #[serde(default)]
    pages: Vec<Value>,
    #[serde(default)]
    blocks: Vec<RawBlock>,
    #[serde(default)]
    collisions: Vec<Value>,
    #[serde(default)]
    math: RawMath,
    #[serde(default)]
    timings: Value,
}

#[derive(Debug, Default, Deserialize)]
struct RawEngine {
    #[serde(default)]
    name: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    commit: String,
}

#[derive(Debug, Default, Deserialize)]
struct RawBlock {
    #[serde(default)]
    overflow: bool,
}

#[derive(Debug, Default, Deserialize)]
struct RawMath {
    #[serde(default)]
    failed: Vec<Value>,
}

impl RawReport {
    fn into_report(self, bytes: u64) -> RprReport {
        let overflow = self.blocks.iter().filter(|b| b.overflow).count();
        RprReport {
            pages: self.pages.len(),
            blocks: self.blocks.len(),
            overflow,
            collisions: self.collisions.len(),
            failed_math: self.math.failed.len(),
            bytes,
            engine_name: self.engine.name,
            engine_version: self.engine.version,
            engine_commit: self.engine.commit,
            timings: self.timings,
        }
    }
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn absolute(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        path
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(&path))
            .unwrap_or(path)
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    env_nonempty(name).map(|v| absolute(PathBuf::from(v)))
}

fn resolve_engine(data_root: &Path) -> Result<(PathBuf, PathBuf, PathBuf, PathBuf, String)> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let cwd = std::env::current_dir().ok();
    let data_parent = data_root.parent().map(Path::to_path_buf);

    let mut engine_candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = env_path("CBCT_RENDER_ENGINE_DIR") {
        engine_candidates.push(p);
    }
    if let Some(resources) = env_path("READX_RESOURCES_DIR") {
        engine_candidates.push(resources.join("rendering-engine"));
    }
    if let Some(workspace) = env_path("READX_WORKSPACE_DIR") {
        engine_candidates.push(workspace.join("resources").join("rendering-engine"));
        engine_candidates.push(workspace.join("windows").join("resources").join("rendering-engine"));
    }
    if !data_root.as_os_str().is_empty() {
        engine_candidates.push(data_root.join("windows").join("resources").join("rendering-engine"));
        engine_candidates.push(data_root.join("resources").join("rendering-engine"));
    }
    if let Some(parent) = data_parent.as_ref() {
        engine_candidates.push(parent.join("resources").join("rendering-engine"));
    }
    if let Some(base) = exe_dir.as_ref() {
        engine_candidates.push(base.join("resources").join("rendering-engine"));
        engine_candidates.push(base.join("..").join("resources").join("rendering-engine"));
        engine_candidates.push(base.join("..").join("..").join("resources").join("rendering-engine"));
        engine_candidates.push(base.join("windows").join("resources").join("rendering-engine"));
    }
    if let Some(cwd) = cwd.as_ref() {
        engine_candidates.push(cwd.join("resources").join("rendering-engine"));
        engine_candidates.push(cwd.join("windows").join("resources").join("rendering-engine"));
    }
    let engine_dir = engine_candidates
        .into_iter()
        .find(|dir| dir.join("engine").join("src").join("lee").join("run.js").is_file())
        .ok_or_else(|| {
            anyhow!(
                "READX_TRANSLATE_PACK_MISSING: 未找到排版引擎（rendering-engine）。\
                 请设置 CBCT_RENDER_ENGINE_DIR 或安装翻译排版引擎包"
            )
        })?;

    // 字体：默认引擎同级 fonts（windows/resources/fonts 或 resources/fonts）
    let mut font_candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = env_path("CBCT_TRANSLATED_PDF_FONT_DIR") {
        font_candidates.push(p);
    }
    if let Some(p) = env_path("READX_RPR_FONT_DIR") {
        font_candidates.push(p);
    }
    if let Some(parent) = engine_dir.parent() {
        font_candidates.push(parent.join("fonts"));
    }
    if !data_root.as_os_str().is_empty() {
        font_candidates.push(data_root.join("windows").join("resources").join("fonts"));
        font_candidates.push(data_root.join("resources").join("fonts"));
    }
    if let Some(parent) = data_parent.as_ref() {
        font_candidates.push(parent.join("resources").join("fonts"));
    }
    if let Some(resources) = env_path("READX_RESOURCES_DIR") {
        font_candidates.push(resources.join("fonts"));
    }
    if let Some(base) = exe_dir.as_ref() {
        font_candidates.push(base.join("resources").join("fonts"));
        font_candidates.push(base.join("..").join("resources").join("fonts"));
        font_candidates.push(base.join("..").join("..").join("resources").join("fonts"));
    }
    if let Some(cwd) = cwd.as_ref() {
        font_candidates.push(cwd.join("resources").join("fonts"));
    }
    let font_dir = font_candidates
        .into_iter()
        .find(|dir| dir.join("SourceHanSerifSC-Regular.otf").is_file())
        .ok_or_else(|| {
            anyhow!(
                "READX_TRANSLATE_PACK_MISSING: 未找到排版字体（resources/fonts/SourceHanSerifSC-Regular.otf）。\
                 请设置 CBCT_TRANSLATED_PDF_FONT_DIR 或安装翻译排版引擎包"
            )
        })?;

    let mut script_candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = env_path("CBCT_RENDER_SCRIPT") {
        script_candidates.push(p);
    }
    if let Some(p) = env_path("READX_RPR_SCRIPT") {
        script_candidates.push(p);
    }
    if let Some(parent) = engine_dir.parent() {
        script_candidates.push(parent.join("scripts").join("render-translated-pdf.cjs"));
    }
    if !data_root.as_os_str().is_empty() {
        script_candidates.push(data_root.join("windows").join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(data_root.join("resources").join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(data_root.join("scripts").join("render-translated-pdf.cjs"));
    }
    if let Some(parent) = data_parent.as_ref() {
        script_candidates.push(parent.join("resources").join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(parent.join("scripts").join("render-translated-pdf.cjs"));
    }
    if let Some(parent) = font_dir.parent() {
        script_candidates.push(parent.join("scripts").join("render-translated-pdf.cjs"));
        if let Some(grand) = parent.parent() {
            script_candidates.push(grand.join("scripts").join("render-translated-pdf.cjs"));
        }
    }
    if let Some(resources) = env_path("READX_RESOURCES_DIR") {
        script_candidates.push(resources.join("scripts").join("render-translated-pdf.cjs"));
    }
    if let Some(workspace) = env_path("READX_WORKSPACE_DIR") {
        script_candidates.push(workspace.join("resources").join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(workspace.join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(workspace.join("windows").join("scripts").join("render-translated-pdf.cjs"));
    }
    if let Some(base) = exe_dir.as_ref() {
        script_candidates.push(base.join("resources").join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(base.join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(base.join("..").join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(base.join("..").join("..").join("resources").join("scripts").join("render-translated-pdf.cjs"));
    }
    if let Some(cwd) = cwd.as_ref() {
        script_candidates.push(cwd.join("resources").join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(cwd.join("scripts").join("render-translated-pdf.cjs"));
        script_candidates.push(cwd.join("windows").join("scripts").join("render-translated-pdf.cjs"));
    }
    let script = script_candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| {
            anyhow!(
                "READX_TRANSLATE_PACK_MISSING: 未找到渲染脚本 render-translated-pdf.cjs。\
                 请设置 CBCT_RENDER_SCRIPT 或安装翻译排版引擎包"
            )
        })?;

    // 运行时依赖：fontkit / mathjax-full / pdf-lib
    let node_modules_dir = resolve_node_modules_dir(
        &engine_dir,
        &script,
        data_root,
        data_parent.as_deref(),
        exe_dir.as_deref(),
        cwd.as_deref(),
    )?;

    let node_bin = resolve_node()?;
    Ok((engine_dir, font_dir, script, node_modules_dir, node_bin))
}

fn rpr_dep_present(root: &Path, dep: &str) -> bool {
    if dep == "mathjax-full" {
        return root.join("mathjax-full").join("js").join("mathjax.js").is_file();
    }
    root.join(dep).is_dir()
}

fn resolve_node_modules_dir(
    engine_dir: &Path,
    script: &Path,
    data_root: &Path,
    data_parent: Option<&Path>,
    exe_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Result<PathBuf> {
    let mut node_module_roots: Vec<PathBuf> = Vec::new();
    if let Some(configured) = env_path("LEE_RPR_NODE_MODULES_DIR") {
        node_module_roots.push(configured);
    }
    if let Some(node_path) = std::env::var_os("NODE_PATH") {
        for p in std::env::split_paths(&node_path) {
            if !p.as_os_str().is_empty() {
                node_module_roots.push(p);
            }
        }
    }
    node_module_roots.push(engine_dir.join("node_modules"));
    node_module_roots.push(engine_dir.join("engine").join("node_modules"));
    if let Some(parent) = engine_dir.parent() {
        node_module_roots.push(parent.join("node_modules"));
    }
    if let Some(dir) = script.parent() {
        if let Some(parent) = dir.parent() {
            node_module_roots.push(parent.join("node_modules"));
        }
    }
    if let Some(resources) = env_path("READX_RESOURCES_DIR") {
        node_module_roots.push(resources.join("node_modules"));
    }
    if let Some(base) = exe_dir {
        node_module_roots.push(base.join("resources").join("node_modules"));
        node_module_roots.push(base.join("node_modules"));
        node_module_roots.push(base.join("..").join("resources").join("node_modules"));
        node_module_roots.push(base.join("..").join("node_modules"));
        node_module_roots.push(base.join("..").join("..").join("resources").join("node_modules"));
        node_module_roots.push(base.join("..").join("..").join("web").join("node_modules"));
    }
    if !data_root.as_os_str().is_empty() {
        node_module_roots.push(data_root.join("runtime").join("node_modules"));
        node_module_roots.push(data_root.join("resources").join("node_modules"));
        node_module_roots.push(data_root.join("windows").join("node_modules"));
        node_module_roots.push(data_root.join("node_modules"));
        node_module_roots.push(data_root.join("web").join("node_modules"));
    }
    if let Some(parent) = data_parent {
        node_module_roots.push(parent.join("resources").join("node_modules"));
        node_module_roots.push(parent.join("node_modules"));
        node_module_roots.push(parent.join("web").join("node_modules"));
    }
    if let Some(workspace) = env_path("READX_WORKSPACE_DIR") {
        node_module_roots.push(workspace.join("resources").join("node_modules"));
        node_module_roots.push(workspace.join("web").join("node_modules"));
        node_module_roots.push(workspace.join("node_modules"));
        node_module_roots.push(workspace.join("windows").join("node_modules"));
    }
    if let Some(cwd) = cwd {
        node_module_roots.push(cwd.join("resources").join("node_modules"));
        node_module_roots.push(cwd.join("web").join("node_modules"));
        node_module_roots.push(cwd.join("node_modules"));
    }

    let deps = ["fontkit", "mathjax-full", "pdf-lib"];
    if let Some(resolved_nm) = node_module_roots
        .iter()
        .find(|root| deps.iter().all(|dep| rpr_dep_present(root, dep)))
        .cloned()
    {
        return Ok(resolved_nm);
    }

    let missing: Vec<&str> = deps
        .into_iter()
        .filter(|dep| !node_module_roots.iter().any(|root| rpr_dep_present(root, dep)))
        .collect();
    if !missing.is_empty() {
        bail!(
            "渲染引擎缺少依赖 {}：请确认安装包内 resources/node_modules 完整，或在 web 目录运行 npm install",
            missing.join("、")
        );
    }
    bail!(
        "渲染引擎依赖（fontkit、mathjax-full、pdf-lib）分散在不同目录中，未能找到包含全部依赖的 node_modules"
    )
}

fn resolve_node() -> Result<String> {
    for key in ["CBCT_NODE_BIN", "READX_NODE_BIN", "NODE_BIN"] {
        if let Some(configured) = env_nonempty(key) {
            let path = PathBuf::from(&configured);
            if path.is_absolute() || configured.contains('/') || configured.contains('\\') {
                if !path.is_file() {
                    bail!("{key} 指向的文件不存在：{}", path.display());
                }
                return Ok(path.display().to_string());
            }
            if node_version(&configured).is_some() {
                return Ok(configured);
            }
            bail!("{key} 指向的 Node 不可执行：{configured}");
        }
    }

    let mut known: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Some(pf) = env_nonempty("ProgramFiles") {
            known.push(PathBuf::from(pf).join("nodejs").join("node.exe"));
        }
        known.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
        known.push(PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"));
        if let Some(local) = env_nonempty("LOCALAPPDATA") {
            known.push(
                PathBuf::from(local)
                    .join("Programs")
                    .join("nodejs")
                    .join("node.exe"),
            );
        }
    }
    #[cfg(not(windows))]
    {
        known.push(PathBuf::from("/opt/homebrew/bin/node"));
        known.push(PathBuf::from("/usr/local/bin/node"));
        if let Some(home) = env_nonempty("HOME") {
            let h = PathBuf::from(home);
            known.push(h.join(".volta").join("bin").join("node"));
            known.push(h.join(".fnm").join("current").join("bin").join("node"));
            known.push(h.join(".asdf").join("shims").join("node"));
            if let Ok(rd) = fs::read_dir(h.join(".nvm").join("versions").join("node")) {
                let mut nvm_bins: Vec<PathBuf> = rd
                    .flatten()
                    .map(|e| e.path().join("bin").join("node"))
                    .filter(|p| p.is_file())
                    .collect();
                nvm_bins.sort();
                nvm_bins.reverse();
                known.extend(nvm_bins);
            }
        }
    }
    for path in known {
        if path.is_file() {
            let s = path.display().to_string();
            if let Some((major, minor)) = node_version(&s) {
                if major > 22 || (major == 22 && minor >= 8) {
                    return Ok(s);
                }
            }
        }
    }

    match node_version("node") {
        Some((major, minor)) => {
            if major < 22 || (major == 22 && minor < 8) {
                bail!(
                    "Node.js 版本过低（需要 >= 22.8，当前 {}.{}）：请升级 Node 或设置 CBCT_NODE_BIN",
                    major,
                    minor
                );
            }
            Ok("node".to_string())
        }
        None => bail!("找不到 node：请安装 Node.js >= 22.8 或设置 CBCT_NODE_BIN"),
    }
}

/// 探测 `node --version`，返回 (major, minor)。
fn node_version(program: &str) -> Option<(u32, u32)> {
    let mut cmd = Command::new(program);
    cmd.arg("--version").stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let trimmed = text.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u32>().unwrap_or(0);
    Some((major, minor))
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

fn is_title_role(role: &str) -> bool {
    role == "title"
}

fn is_heading_role(role: &str) -> bool {
    matches!(role, "heading" | "subtitle" | "section_heading")
}

fn is_caption_role(role: &str) -> bool {
    matches!(
        role,
        "caption" | "note" | "figure_caption" | "table_caption" | "vision_footnote" | "footnote"
    )
}

fn is_body_role(role: &str) -> bool {
    !is_title_role(role) && !is_heading_role(role) && !is_caption_role(role)
}

fn is_bullet_or_list_text(text: &str) -> bool {
    let t = text.trim_start();
    if t.is_empty() {
        return false;
    }
    let first = t.chars().next().unwrap_or(' ');
    if matches!(first, '•' | '·' | '●' | '▪' | '▫' | '–' | '—' | '⁃' | '◦' | '○') {
        return true;
    }
    if matches!(first, '-' | '*') {
        let rest = t[first.len_utf8()..].trim_start();
        if !rest.is_empty() {
            return true;
        }
    }
    false
}

fn normalize_text_for_dedup(text: &str) -> String {
    let mut trimmed = text.trim();
    loop {
        let next = trimmed.trim_start_matches(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '-' | '–' | '—' | '•' | '·' | '●' | '▪' | '▫' | '*' | '>' | '◦' | '○'
                )
        });
        if next.len() == trimmed.len() {
            break;
        }
        trimmed = next;
    }
    trimmed
        .chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn weighted_median(mut pairs: Vec<(f64, f64)>) -> Option<f64> {
    pairs.retain(|(v, w)| v.is_finite() && *v > 0.0 && w.is_finite() && *w > 0.0);
    if pairs.is_empty() {
        return None;
    }
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total_w: f64 = pairs.iter().map(|(_, w)| *w).sum();
    let half = total_w * 0.5;
    let mut acc = 0.0;
    for (v, w) in &pairs {
        acc += *w;
        if acc >= half {
            return Some(*v);
        }
    }
    pairs.last().map(|(v, _)| *v)
}

fn quantile_f64(mut vals: Vec<f64>, q: f64) -> Option<f64> {
    vals.retain(|v| v.is_finite() && *v > 0.0);
    if vals.is_empty() {
        return None;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let idx = ((vals.len() - 1) as f64 * q.clamp(0.0, 1.0)).floor() as usize;
    vals.get(idx).copied()
}

/// 从源 PDF 文本层 span 中匹配落入 `box_rect`（布局坐标系）内的真实字号（加权中位数）。
fn pdf_span_font_size_for_box(
    box_rect: [f64; 4],
    layout_w: f64,
    layout_h: f64,
    page_spans: Option<&(f64, f64, Vec<PdfFontSpan>)>,
) -> Option<f64> {
    let (pdf_w, pdf_h, spans) = page_spans?;
    if spans.is_empty() || *pdf_w <= 1.0 || *pdf_h <= 1.0 || layout_w <= 1.0 || layout_h <= 1.0 {
        return None;
    }
    let sx = layout_w / *pdf_w;
    let sy = layout_h / *pdf_h;
    let pad = 1.5;
    let mut matched: Vec<(f64, f64)> = Vec::new();
    for sp in spans {
        let bx0 = sp.bbox[0] * sx;
        let by0 = sp.bbox[1] * sy;
        let bx1 = sp.bbox[2] * sx;
        let by1 = sp.bbox[3] * sy;
        let cx = (bx0 + bx1) * 0.5;
        let cy = (by0 + by1) * 0.5;
        if cx >= box_rect[0] - pad
            && cx <= box_rect[2] + pad
            && cy >= box_rect[1] - pad
            && cy <= box_rect[3] + pad
        {
            let w = (bx1 - bx0).max(1.0);
            matched.push((sp.font_size * sy, w));
        }
    }
    weighted_median(matched)
}

/// 估算单块原始种子字号 `(seed_pt, from_pdf)`：
/// 1) 优先源 PDF 真实文本层字号（乘 CJK 光学系数 0.92，对齐 `typography-lee.js`）；
/// 2) 次选 OCR 行几何（`source_line_height` 或 `box_height / source_line_count`）；
/// 3) 最后按角色与行数估算安全字号（绝不把双行英文项目符号放大到 16pt）。
fn estimate_seed_font_size(
    role: &str,
    box_rect: [f64; 4],
    source_line_count: usize,
    source_line_height: f64,
    layout_w: f64,
    layout_h: f64,
    page_spans: Option<&(f64, f64, Vec<PdfFontSpan>)>,
) -> (f64, bool) {
    let height = (box_rect[3] - box_rect[1]).max(MIN_BOX_SIZE);
    let role_low = role.to_lowercase();

    // 1) 源 PDF 真实文本层字号（不受英译中行数缩减影响）
    if let Some(pdf_fs) = pdf_span_font_size_for_box(box_rect, layout_w, layout_h, page_spans) {
        let (scale, lo, hi) = if is_title_role(&role_low) {
            (0.95, 10.0, 28.0)
        } else if is_heading_role(&role_low) {
            (0.94, 8.0, 20.0)
        } else if is_caption_role(&role_low) {
            (0.92, 6.0, 12.0)
        } else {
            (0.92, 6.5, 14.0)
        };
        return ((pdf_fs * scale).clamp(lo, hi), true);
    }

    // 2) OCR 行高 / 行数几何估算
    let (max_size, min_size) = if is_title_role(&role_low) {
        (24.0, 10.0)
    } else if is_heading_role(&role_low) {
        (16.0, 8.5)
    } else if is_caption_role(&role_low) {
        (9.5, 6.0)
    } else {
        (11.0, 6.8)
    };

    if source_line_height.is_finite() && source_line_height > 2.0 {
        let factor = if is_caption_role(&role_low) {
            0.84
        } else {
            0.90
        };
        return ((source_line_height * factor).clamp(min_size, max_size), false);
    }

    if source_line_count >= 1 {
        let pitch = height / (source_line_count as f64);
        let divisor = if source_line_count > 1 { 1.24 } else { 1.20 };
        return ((pitch / divisor).clamp(min_size, max_size), false);
    }

    // 3) 纯框高安全兜底：多行框按行距估算行数，防止双行英文框被当成超大单行字号
    if is_title_role(&role_low) {
        let est_lines = if height > 34.0 {
            (height / 20.0).round().max(2.0)
        } else {
            1.0
        };
        return (((height / est_lines) * 0.74).clamp(10.0, 24.0), false);
    }
    if is_heading_role(&role_low) {
        let est_lines = if height > 24.0 {
            (height / 15.0).round().max(2.0)
        } else {
            1.0
        };
        return (((height / est_lines) * 0.72).clamp(8.5, 16.0), false);
    }
    if is_caption_role(&role_low) {
        let est_lines = if height > 15.0 {
            (height / 11.0).round().max(2.0)
        } else {
            1.0
        };
        return (((height / est_lines) * 0.70).clamp(5.0, 9.5), false);
    }
    // body / list
    if height <= 15.5 {
        ((height * 0.76).clamp(6.8, 11.0), false)
    } else {
        let est_lines = (height / 12.0).round().max(2.0);
        (((height / est_lines) * 0.78).clamp(7.5, 10.8), false)
    }
}

/// 跨整本页面计算统一的正文基准字号，确保多页间正文与列表字号一致。
fn compute_doc_body_anchor(
    overlays: &[OverlayPage],
    sizes: &[(f64, f64)],
    page_spans_map: &HashMap<u32, (f64, f64, Vec<PdfFontSpan>)>,
) -> Option<f64> {
    let mut pdf_seeds = Vec::new();
    let mut all_seeds = Vec::new();
    for ov in overlays {
        let idx = ov.page_num.saturating_sub(1) as usize;
        let (pdf_w, pdf_h) = sizes.get(idx).copied().unwrap_or((612.0, 792.0));
        let (w, h) = if ov.layout_width > 1.0 && ov.layout_height > 1.0 {
            (ov.layout_width, ov.layout_height)
        } else {
            (pdf_w, pdf_h)
        };
        let spans = page_spans_map.get(&ov.page_num);
        for blk in &ov.blocks {
            if blk.text.trim().is_empty() {
                continue;
            }
            let role_low = blk.role.to_lowercase();
            if !is_body_role(&role_low) {
                continue;
            }
            if !blk.box_rect.iter().all(|v| v.is_finite())
                || blk.box_rect[2] <= blk.box_rect[0]
                || blk.box_rect[3] <= blk.box_rect[1]
            {
                continue;
            }
            let clamped = clamp_box(blk.box_rect, w, h);
            let (seed, from_pdf) = estimate_seed_font_size(
                &role_low,
                clamped,
                blk.source_line_count,
                blk.source_line_height,
                w,
                h,
                spans,
            );
            if from_pdf {
                pdf_seeds.push(seed);
            }
            all_seeds.push(seed);
        }
    }
    if pdf_seeds.len() >= 3 {
        quantile_f64(pdf_seeds, 0.25).map(|v| v.clamp(6.8, 13.5))
    } else if all_seeds.len() >= 3 {
        quantile_f64(all_seeds, 0.25).map(|v| v.clamp(7.0, 11.2))
    } else {
        None
    }
}

/// 跨整本页面计算统一的图注/表注基准字号（<= 正文基准的 0.88）。
fn compute_doc_caption_anchor(
    overlays: &[OverlayPage],
    sizes: &[(f64, f64)],
    page_spans_map: &HashMap<u32, (f64, f64, Vec<PdfFontSpan>)>,
    doc_body_anchor: Option<f64>,
) -> Option<f64> {
    let mut seeds = Vec::new();
    for ov in overlays {
        let idx = ov.page_num.saturating_sub(1) as usize;
        let (pdf_w, pdf_h) = sizes.get(idx).copied().unwrap_or((612.0, 792.0));
        let (w, h) = if ov.layout_width > 1.0 && ov.layout_height > 1.0 {
            (ov.layout_width, ov.layout_height)
        } else {
            (pdf_w, pdf_h)
        };
        let spans = page_spans_map.get(&ov.page_num);
        for blk in &ov.blocks {
            if blk.text.trim().is_empty() {
                continue;
            }
            let role_low = blk.role.to_lowercase();
            if !is_caption_role(&role_low) {
                continue;
            }
            if !blk.box_rect.iter().all(|v| v.is_finite())
                || blk.box_rect[2] <= blk.box_rect[0]
                || blk.box_rect[3] <= blk.box_rect[1]
            {
                continue;
            }
            let clamped = clamp_box(blk.box_rect, w, h);
            let (seed, _) = estimate_seed_font_size(
                &role_low,
                clamped,
                blk.source_line_count,
                blk.source_line_height,
                w,
                h,
                spans,
            );
            seeds.push(seed);
        }
    }
    quantile_f64(seeds, 0.25).map(|v| {
        let capped = if let Some(ba) = doc_body_anchor {
            v.min(ba * 0.88)
        } else {
            v
        };
        capped.clamp(6.0, 10.0)
    })
}

/// 估算 Typst 垂直安全内边距（对齐 `typography-lee.js::formulaInsets`，防止上下标与 CJK 降部压到下一行）。
fn vertical_safety_insets(text: &str, font_size: f64, box_height: f64) -> (f64, f64) {
    if !(font_size > 0.0) || box_height <= MIN_BOX_SIZE + 0.5 {
        return (0.0, 0.0);
    }
    let available = (box_height - MIN_BOX_SIZE).max(0.0);
    let cap = (box_height * 0.18).min(available);
    if cap <= 0.05 {
        return (0.0, 0.0);
    }
    let has_math = text.contains('$');
    let (mut top, mut bottom) = if has_math {
        let deep = text.contains('_')
            || text.contains('^')
            || text.contains("\\frac")
            || text.contains("\\dfrac")
            || text.contains("\\tfrac")
            || text.contains("\\sqrt")
            || text.contains("\\sum")
            || text.contains("\\int");
        let t = (font_size * if deep { 0.07 } else { 0.045 }).clamp(0.25, 1.15);
        let b = (font_size * if deep { 0.18 } else { 0.11 }).clamp(0.55, 2.4);
        (t, b)
    } else if box_height >= MIN_BOX_SIZE + 2.0 {
        (0.0, (font_size * 0.08).min(0.9))
    } else {
        (0.0, 0.0)
    };
    let total = top + bottom;
    if total > cap && total > 0.0 {
        let s = cap / total;
        top *= s;
        bottom *= s;
    }
    (round3(top), round3(bottom))
}

struct PreparedBlock {
    orig_index: usize,
    text: String,
    norm_text: String,
    role: String,
    align: String,
    cover_fill: [f64; 3],
    content_box: [f64; 4],
    cover_box: [f64; 4],
    source_line_count: usize,
    source_line_height: f64,
    seed_font: f64,
    from_pdf: bool,
}

/// 去除 OCR 重复/高度重叠且文本一致或包含的块，并保留两者的并集 `cover_box` 以干净遮盖原文。
fn dedupe_overlapping_blocks(items: Vec<PreparedBlock>) -> Vec<PreparedBlock> {
    let mut kept: Vec<PreparedBlock> = Vec::with_capacity(items.len());
    'outer: for cur in items {
        for prev in &mut kept {
            let a = prev.content_box;
            let b = cur.content_box;
            let ix = (a[2].min(b[2]) - a[0].max(b[0])).max(0.0);
            let iy = (a[3].min(b[3]) - a[1].max(b[1])).max(0.0);
            if ix <= 0.0 || iy <= 0.0 {
                continue;
            }
            let wa = (a[2] - a[0]).max(1.0);
            let ha = (a[3] - a[1]).max(1.0);
            let wb = (b[2] - b[0]).max(1.0);
            let hb = (b[3] - b[1]).max(1.0);
            let inter = ix * iy;
            let min_area = (wa * ha).min(wb * hb);
            let overlap_ratio = inter / min_area.max(1e-6);
            let x_ratio = ix / wa.min(wb).max(1e-6);
            let y_ratio = iy / ha.min(hb).max(1e-6);
            if overlap_ratio < 0.35 && !(x_ratio >= 0.55 && y_ratio >= 0.50) {
                continue;
            }
            let text_dup = !prev.norm_text.is_empty()
                && !cur.norm_text.is_empty()
                && (prev.norm_text == cur.norm_text
                    || (prev.norm_text.chars().count() >= 4
                        && cur.norm_text.chars().count() >= 4
                        && (prev.norm_text.contains(&cur.norm_text)
                            || cur.norm_text.contains(&prev.norm_text))));
            if text_dup {
                // 合并遮盖框，保留文字更完整（或面积更大）的条目
                prev.cover_box = [
                    prev.cover_box[0].min(cur.cover_box[0]),
                    prev.cover_box[1].min(cur.cover_box[1]),
                    prev.cover_box[2].max(cur.cover_box[2]),
                    prev.cover_box[3].max(cur.cover_box[3]),
                ];
                let cur_better = cur.norm_text.chars().count() > prev.norm_text.chars().count()
                    || (cur.norm_text.chars().count() == prev.norm_text.chars().count()
                        && (wb * hb) > (wa * ha));
                if cur_better {
                    prev.text = cur.text;
                    prev.norm_text = cur.norm_text;
                    prev.content_box = cur.content_box;
                    prev.source_line_count = cur.source_line_count.max(prev.source_line_count);
                    if cur.source_line_height > 0.0 {
                        prev.source_line_height = cur.source_line_height;
                    }
                    if cur.from_pdf && !prev.from_pdf {
                        prev.seed_font = cur.seed_font;
                        prev.from_pdf = true;
                    }
                }
                continue 'outer;
            }
        }
        kept.push(cur);
    }
    kept
}

/// 分离同栏中垂直相交或紧贴的 `content_box`（`cover_box` 保持完整以遮盖原文），避免不同块文字叠印。
fn separate_overlapping_content_boxes(items: &mut [PreparedBlock], page_height: f64) {
    if items.len() < 2 {
        return;
    }
    const MIN_GAP: f64 = 1.2;
    let mut order: Vec<usize> = (0..items.len()).collect();
    order.sort_by(|&i, &j| {
        items[i].content_box[1]
            .total_cmp(&items[j].content_box[1])
            .then(items[i].content_box[0].total_cmp(&items[j].content_box[0]))
    });

    for pos_a in 0..order.len() {
        let ia = order[pos_a];
        for &ib in &order[(pos_a + 1)..] {
            let a = items[ia].content_box;
            let b = items[ib].content_box;
            if b[1] >= a[3] + MIN_GAP {
                break;
            }
            let wa = (a[2] - a[0]).max(1.0);
            let wb = (b[2] - b[0]).max(1.0);
            let ix = (a[2].min(b[2]) - a[0].max(b[0])).max(0.0);
            if ix < wa.min(wb) * 0.20 {
                continue;
            }
            let gap = b[1] - a[3];
            if gap >= MIN_GAP {
                continue;
            }
            if gap < 0.0 {
                // 真正垂直重叠：优先收缩上方块底边，必要时温和下移下方块顶边
                let desired_a_bottom = b[1] - MIN_GAP;
                if desired_a_bottom - a[1] >= MIN_BOX_SIZE {
                    items[ia].content_box[3] = desired_a_bottom;
                } else {
                    let min_a_bottom = (a[1] + MIN_BOX_SIZE).min(a[3]);
                    items[ia].content_box[3] = min_a_bottom;
                    let target_b_top = (min_a_bottom + MIN_GAP).min(page_height - MIN_BOX_SIZE);
                    if target_b_top > items[ib].content_box[1] {
                        items[ib].content_box[1] = target_b_top;
                        if items[ib].content_box[3] < target_b_top + MIN_BOX_SIZE {
                            items[ib].content_box[3] =
                                (target_b_top + MIN_BOX_SIZE).min(page_height);
                        }
                    }
                }
            } else {
                // 0 <= gap < MIN_GAP（紧贴）：上方块有余量时微调底边留出呼吸间隙
                let trim = MIN_GAP - gap;
                if (a[3] - trim) - a[1] >= MIN_BOX_SIZE + 1.5 {
                    items[ia].content_box[3] = a[3] - trim;
                }
            }
        }
    }
}

fn clamp_box(box_rect: [f64; 4], width: f64, height: f64) -> [f64; 4] {
    let mut b = box_rect;
    b[0] = b[0].max(0.0).min(width - MIN_BOX_SIZE).max(0.0);
    b[1] = b[1].max(0.0).min(height - MIN_BOX_SIZE).max(0.0);
    b[2] = b[2].max(b[0] + MIN_BOX_SIZE).min(width);
    b[3] = b[3].max(b[1] + MIN_BOX_SIZE).min(height);
    b
}

#[cfg(test)]
fn build_input_page(
    page_index: usize,
    width: f64,
    height: f64,
    blocks: &[OverlayBlock],
    obstacles: &[[f64; 4]],
    used_ids: &mut BTreeSet<String>,
    block_count: &mut usize,
) -> Result<Value> {
    build_input_page_with_context(
        page_index,
        width,
        height,
        blocks,
        obstacles,
        None,
        None,
        None,
        used_ids,
        block_count,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_input_page_with_context(
    page_index: usize,
    width: f64,
    height: f64,
    blocks: &[OverlayBlock],
    obstacles: &[[f64; 4]],
    page_spans: Option<&(f64, f64, Vec<PdfFontSpan>)>,
    doc_body_anchor: Option<f64>,
    doc_caption_anchor: Option<f64>,
    used_ids: &mut BTreeSet<String>,
    block_count: &mut usize,
) -> Result<Value> {
    if !(width > 0.0 && height > 0.0 && width.is_finite() && height.is_finite()) {
        bail!("第 {} 页尺寸无效", page_index + 1);
    }

    // 1) 校验、钳制坐标并估算每块种子字号
    let mut prepared: Vec<PreparedBlock> = Vec::with_capacity(blocks.len());
    for (block_index, block) in blocks.iter().enumerate() {
        let text = block.text.trim();
        if text.is_empty() {
            continue;
        }
        let raw_box = block.box_rect;
        if raw_box.iter().any(|v| !v.is_finite()) {
            bail!(
                "第 {} 页第 {} 块：坐标不是有限数值",
                page_index + 1,
                block_index + 1
            );
        }
        if raw_box[2] <= raw_box[0] || raw_box[3] <= raw_box[1] {
            bail!(
                "第 {} 页第 {} 块：坐标框宽高必须为正",
                page_index + 1,
                block_index + 1
            );
        }
        let box_rect = clamp_box(raw_box, width, height);
        let role = block.role.to_lowercase();
        let (seed_font, from_pdf) = estimate_seed_font_size(
            &role,
            box_rect,
            block.source_line_count,
            block.source_line_height,
            width,
            height,
            page_spans,
        );
        let fill = if block.cover_fill == [0.0, 0.0, 0.0] {
            [1.0, 1.0, 1.0]
        } else {
            block.cover_fill
        };
        prepared.push(PreparedBlock {
            orig_index: block_index,
            text: text.to_string(),
            norm_text: normalize_text_for_dedup(text),
            role,
            align: block.align.trim().to_string(),
            cover_fill: fill,
            content_box: box_rect,
            cover_box: box_rect,
            source_line_count: block.source_line_count,
            source_line_height: block.source_line_height,
            seed_font,
            from_pdf,
        });
    }

    // 2) 去重重叠的重复块，再分离同栏垂直相交的 content_box
    let mut prepared = dedupe_overlapping_blocks(prepared);
    separate_overlapping_content_boxes(&mut prepared, height);

    // 3) 页级/全书级角色字号统一（彻底消除同类列表项 7pt vs 16pt 跳变）
    let page_pdf_body: Vec<f64> = prepared
        .iter()
        .filter(|b| is_body_role(&b.role) && b.from_pdf)
        .map(|b| b.seed_font)
        .collect();
    let page_all_body: Vec<f64> = prepared
        .iter()
        .filter(|b| is_body_role(&b.role))
        .map(|b| b.seed_font)
        .collect();
    let page_body_anchor = if page_pdf_body.len() >= 2 {
        quantile_f64(page_pdf_body, 0.25).map(|v| v.clamp(6.8, 13.5))
    } else if page_all_body.len() >= 2 {
        quantile_f64(page_all_body, 0.25).map(|v| v.clamp(7.0, 11.2))
    } else {
        page_all_body.first().copied()
    };
    let body_anchor = doc_body_anchor.or(page_body_anchor);

    let caption_seeds: Vec<f64> = prepared
        .iter()
        .filter(|b| is_caption_role(&b.role))
        .map(|b| b.seed_font)
        .collect();
    let page_caption_anchor = quantile_f64(caption_seeds, 0.25).map(|v| {
        if let Some(ba) = body_anchor {
            v.min(ba * 0.88)
        } else {
            v
        }
    });
    let caption_anchor = doc_caption_anchor
        .map(|v| match body_anchor {
            Some(ba) => v.min(ba * 0.88),
            None => v,
        })
        .or(page_caption_anchor);

    // 4) 输出 rpr_lee_input_v1 块
    let mut out_blocks: Vec<Value> = Vec::with_capacity(prepared.len());
    for item in prepared {
        let box_rect = item.content_box;
        let box_w = (box_rect[2] - box_rect[0]).max(MIN_BOX_SIZE);
        let box_h = (box_rect[3] - box_rect[1]).max(MIN_BOX_SIZE);

        let unified_font = if is_body_role(&item.role) {
            body_anchor.unwrap_or(item.seed_font)
        } else if is_caption_role(&item.role) {
            let base = caption_anchor.unwrap_or(item.seed_font);
            if let Some(ba) = body_anchor {
                base.min(ba * 0.88)
            } else {
                base
            }
        } else if is_heading_role(&item.role) {
            let mut fs = item.seed_font;
            if let Some(ba) = body_anchor {
                fs = fs.max((ba * 1.05).min(box_h * 0.95));
            }
            fs
        } else {
            // title
            item.seed_font
        };

        // 统一正文与图注/表注不再被单个矮框任意缩字；保留 5pt 下限与极小框兜底。
        let strict_role_unify = is_body_role(&item.role) || is_caption_role(&item.role);
        let max_by_box = if strict_role_unify {
            unified_font
        } else if box_h <= 12.0 {
            (box_h * 1.12).min(12.0)
        } else {
            box_h
        };
        let font_size = unified_font.min(max_by_box).max(5.0);

        let mut id = format!("p{}-b{}", page_index + 1, item.orig_index + 1);
        while used_ids.contains(&id) {
            id.push('x');
        }
        used_ids.insert(id.clone());

        let is_short_or_list = is_bullet_or_list_text(&item.text)
            || box_h <= font_size * 1.85
            || item.text.chars().count() < 26;
        let align = if !item.align.is_empty() && !(item.align == "justify" && is_short_or_list) {
            item.align.clone()
        } else if is_body_role(&item.role) && !is_short_or_list && box_w > width * 0.25 {
            "justify".to_string()
        } else {
            "left".to_string()
        };

        let font_weight = if is_title_role(&item.role) || is_heading_role(&item.role) {
            "bold"
        } else {
            "regular"
        };

        // 关键修复：lee-pdf-rendering 使用 Typst `par(leading)`（行间净距，lineHeight = 0.729 + leading_em），
        // 而非 CSS line-height（1.25 会变成 1.98em 双倍行距导致换行稀疏与向下碰撞）。
        let (leading, min_leading) = if is_title_role(&item.role) {
            (0.35, 0.22)
        } else if is_heading_role(&item.role) {
            (0.38, 0.24)
        } else if is_caption_role(&item.role) {
            (0.42, 0.26)
        } else {
            (0.48, 0.28)
        };

        let (inset_top, inset_bottom) = vertical_safety_insets(&item.text, font_size, box_h);

        out_blocks.push(json!({
            "id": id,
            "item_id": id,
            "content_box": box_rect.map(round3),
            "cover_box": item.cover_box.map(round3),
            "cover_fill": [round3(item.cover_fill[0]), round3(item.cover_fill[1]), round3(item.cover_fill[2])],
            "text_color": [0.07, 0.07, 0.07],
            "text": item.text,
            "font_weight": font_weight,
            "align": align,
            "first_line_indent_pt": 0,
            "inset_top_pt": inset_top,
            "inset_bottom_pt": inset_bottom,
            "shift_up_pt": 0,
            "font_size_pt": round3(font_size),
            "leading_em": leading,
            "fit": {
                "mode": "box_overlay",
                "min_font_size_pt": round3(if strict_role_unify {
                    font_size
                } else {
                    (font_size * 0.60).max(MIN_FIT_FONT)
                }),
                "max_font_size_pt": round3(font_size),
                "min_leading_em": min_leading,
                "max_height_pt": round3(box_h),
                "target_width_pt": Value::Null,
                "target_height_pt": Value::Null,
            },
        }));
        *block_count += 1;
    }

    let out_obstacles: Vec<Value> = obstacles
        .iter()
        .enumerate()
        .filter(|(_, b)| b.iter().all(|v| v.is_finite()) && b[2] > b[0] && b[3] > b[1])
        .map(|(idx, b)| {
            let clamped = clamp_box(*b, width, height);
            json!({
                "id": format!("p{}-obs{}", page_index + 1, idx + 1),
                "box": clamped.map(round3),
                "kind": "obstacle",
            })
        })
        .collect();
    let mut page_obj = json!({
        "index": page_index,
        "width": round3(width),
        "height": round3(height),
        "blocks": out_blocks,
    });
    if !out_obstacles.is_empty() {
        page_obj["obstacles"] = Value::Array(out_obstacles);
    }
    Ok(page_obj)
}

fn engine_error(stderr_text: &str, stdout_text: &str, exit_code: Option<i32>) -> String {
    for text in [stderr_text, stdout_text] {
        for line in text.lines().rev() {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                if let Some(err) = value.get("error").and_then(|v| v.as_str()) {
                    if !err.trim().is_empty() {
                        return err.chars().take(800).collect();
                    }
                }
            }
        }
    }
    let last = [stderr_text, stdout_text]
        .into_iter()
        .flat_map(|t| t.lines())
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .last()
        .unwrap_or("");
    if !last.is_empty() {
        return last.chars().take(800).collect();
    }
    match exit_code {
        Some(code) => format!("引擎异常退出（退出码 {code}）"),
        None => "引擎被信号终止".to_string(),
    }
}

fn cleanup_work_dir(dir: &Path) {
    for attempt in 0..3 {
        match fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e) => {
                if attempt == 2 {
                    tracing::warn!(
                        target: "readx::render",
                        "清理排版临时目录失败 {}: {e}",
                        dir.display()
                    );
                } else {
                    std::thread::sleep(Duration::from_millis(80));
                }
            }
        }
    }
}

fn replace_file(source: &Path, target: &Path) -> Result<()> {
    if fs::rename(source, target).is_ok() {
        return Ok(());
    }
    let tmp = target.with_extension("pdf.tmp");
    fs::copy(source, &tmp).with_context(|| format!("保存译文 PDF 失败: {}", target.display()))?;
    fs::rename(&tmp, target).with_context(|| format!("替换译文 PDF 失败: {}", target.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(rect: [f64; 4], text: &str, role: &str, align: &str) -> OverlayBlock {
        OverlayBlock {
            box_rect: rect,
            text: text.to_string(),
            role: role.to_string(),
            cover_fill: [1.0, 1.0, 1.0],
            align: align.to_string(),
            source_line_count: 0,
            source_line_height: 0.0,
            ..Default::default()
        }
    }

    #[test]
    fn build_input_page_emits_rpr_lee_schema_and_clamps_boxes() {
        let blocks = vec![
            block([100.0, 100.0, 500.0, 140.0], " 标题译文 ", "title", "center"),
            block(
                [50.0, 200.0, 560.0, 260.0],
                "这是一段足够长的正文译文，用来验证宽栏多行正文保留两端对齐并采用合理的 Typst 行距。",
                "body",
                "justify",
            ),
            block([0.0, 0.0, 4.0, 4.0], "tiny", "caption", "left"),
            block([10.0, 10.0, 100.0, 40.0], "   ", "body", ""),
        ];
        let mut used = BTreeSet::new();
        let mut count = 0usize;
        let obstacles = vec![[300.0, 400.0, 520.0, 620.0]];
        let page =
            build_input_page(0, 612.0, 792.0, &blocks, &obstacles, &mut used, &mut count).unwrap();
        assert_eq!(count, 3);
        assert_eq!(page["index"], 0);
        assert_eq!(page["width"], 612.0);
        let arr = page["blocks"].as_array().unwrap();
        assert_eq!(arr.len(), 3);
        assert_eq!(arr[0]["id"], "p1-b1");
        assert_eq!(arr[0]["item_id"], "p1-b1");
        assert_eq!(arr[0]["text"], "标题译文");
        assert_eq!(arr[0]["align"], "center");
        assert_eq!(arr[0]["font_weight"], "bold");
        assert_eq!(arr[0]["content_box"], json!([100.0, 100.0, 500.0, 140.0]));
        let title_fs = arr[0]["font_size_pt"].as_f64().unwrap();
        assert!((10.0..=24.0).contains(&title_fs), "title_fs={title_fs}");
        assert_eq!(arr[0]["leading_em"], 0.35);
        assert_eq!(arr[0]["fit"]["mode"], "box_overlay");
        assert_eq!(arr[1]["align"], "justify");
        assert_eq!(arr[1]["font_weight"], "regular");
        assert_eq!(arr[1]["leading_em"], 0.48);
        assert_eq!(arr[1]["fit"]["min_leading_em"], 0.28);
        assert_eq!(arr[1]["text_color"], json!([0.07, 0.07, 0.07]));
        // 小于 minBoxSize 的框被扩展到 8pt，且 caption 字号不超过正文字号的 0.90
        assert_eq!(arr[2]["content_box"], json!([0.0, 0.0, 8.0, 8.0]));
        let cap_fs = arr[2]["font_size_pt"].as_f64().unwrap();
        assert!((5.0..=9.0).contains(&cap_fs), "cap_fs={cap_fs}");
        assert_eq!(page["obstacles"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn build_input_page_unifies_bullet_fonts_dedupes_and_separates_overlaps() {
        // 复现 TI 数据手册双栏「1 特性」场景：
        // - 单行紧框（支持功能安全，h=10pt）
        // - 双行英文框译为单行中文（提供文档以辅助功能安全系统设计，h=22pt）——旧版会暴涨到 16pt
        // - 重复重叠的项目符号（兼容 3.3 V 和 5 V 微控制器）
        // - 垂直相交的相邻项目符号（使用 nSLEEP 和 IN 引脚 与 低电流睡眠模式）
        let blocks = vec![
            block([36.0, 40.0, 280.0, 52.0], "· AEC-Q100 认证，适用于汽车应用", "body", ""),
            block([48.0, 56.0, 270.0, 66.0], "支持功能安全", "body", ""),
            block([48.0, 70.0, 280.0, 92.0], "- 提供文档以辅助功能安全系统设计", "body", ""),
            block([48.0, 110.0, 260.0, 121.0], "– 兼容 3.3 V 和 5 V 微控制器", "body", ""),
            block([44.0, 112.0, 256.0, 123.0], "- 兼容 3.3 V 和 5 V 微控制器", "body", ""),
            block([48.0, 150.0, 260.0, 163.0], "- 使用 nSLEEP 和 IN 引脚", "body", ""),
            block([48.0, 160.0, 240.0, 171.0], "低电流睡眠模式", "body", ""),
        ];
        let mut used = BTreeSet::new();
        let mut count = 0usize;
        let page =
            build_input_page(0, 612.0, 792.0, &blocks, &[], &mut used, &mut count).unwrap();
        let arr = page["blocks"].as_array().unwrap();
        // 重复的「兼容 3.3 V 和 5 V 微控制器」应被去重合并为 1 块
        assert_eq!(arr.len(), 6);
        assert_eq!(count, 6);

        // 所有同类项目符号字号应完全一致，不再出现 7pt vs 16pt 跳变
        let sizes: Vec<f64> = arr
            .iter()
            .map(|b| b["font_size_pt"].as_f64().unwrap())
            .collect();
        let min_s = sizes.iter().copied().fold(f64::INFINITY, f64::min);
        let max_s = sizes.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        assert!(
            max_s - min_s <= 0.5,
            "sibling bullets should share unified font size, got {sizes:?}"
        );
        assert!(
            max_s <= 11.2,
            "2-line bullet box must not blow up to 16pt, got {sizes:?}"
        );

        // 项目符号全部左对齐，不做两端拉伸
        for b in arr {
            assert_eq!(b["align"], "left", "bullet should be left-aligned: {b}");
        }

        // 相邻垂直重叠块（「使用 nSLEEP 和 IN 引脚」与「低电流睡眠模式」）content_box 必须分离
        let b_sleep = &arr[4]["content_box"];
        let b_low = &arr[5]["content_box"];
        assert!(
            b_sleep[3].as_f64().unwrap() <= b_low[1].as_f64().unwrap(),
            "overlapping adjacent blocks must be vertically separated: upper={b_sleep}, lower={b_low}"
        );
    }

    #[test]
    fn build_input_page_rejects_invalid_geometry_and_pages() {
        let mut used = BTreeSet::new();
        let mut count = 0usize;
        let bad_box = vec![block([10.0, 10.0, 5.0, 20.0], "x", "body", "")];
        assert!(build_input_page(0, 612.0, 792.0, &bad_box, &[], &mut used, &mut count).is_err());
        assert!(build_input_page(0, 0.0, 792.0, &[], &[], &mut used, &mut count).is_err());
        let nan_box = vec![block([f64::NAN, 0.0, 10.0, 10.0], "x", "body", "")];
        assert!(build_input_page(0, 612.0, 792.0, &nan_box, &[], &mut used, &mut count).is_err());
    }

    #[test]
    fn raw_report_counts_overflow_collisions_and_failed_math() {
        let raw: RawReport = serde_json::from_value(json!({
            "engine": {"name": "lee-pdf-rendering", "version": "0.1.0", "commit": "abc123"},
            "pages": [{}, {}],
            "blocks": [{"overflow": true}, {"overflow": false}, {"overflow": true}],
            "collisions": [{"id": "a"}],
            "math": {"failed": [{"id": "m1"}]},
            "timings": {"totalMs": 123}
        }))
        .unwrap();
        let rep = raw.into_report(4096);
        assert_eq!(rep.pages, 2);
        assert_eq!(rep.blocks, 3);
        assert_eq!(rep.overflow, 2);
        assert_eq!(rep.collisions, 1);
        assert_eq!(rep.failed_math, 1);
        assert_eq!(rep.bytes, 4096);
        assert_eq!(rep.engine_name, "lee-pdf-rendering");
        assert_eq!(rep.engine_version, "0.1.0");
        assert_eq!(rep.engine_commit, "abc123");
        assert_eq!(rep.timings["totalMs"], 123);
    }

    #[test]
    fn engine_error_reads_json_error_line_before_plain_output() {
        let stderr = "noise\n{\"error\":\"font family not found\"}\n";
        assert_eq!(
            engine_error(stderr, "", Some(1)),
            "font family not found"
        );
        assert_eq!(engine_error("", "last plain line\n", Some(2)), "last plain line");
        assert_eq!(engine_error("", "", Some(3)), "引擎异常退出（退出码 3）");
        assert_eq!(engine_error("", "", None), "引擎被信号终止");
    }

    #[test]
    fn resolve_node_modules_dir_finds_resources_and_web_node_modules() {
        let tmp = std::env::temp_dir().join(format!(
            "readx-rpr-nm-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let engine_dir = tmp.join("resources").join("rendering-engine");
        let script = tmp.join("resources").join("scripts").join("render-translated-pdf.cjs");
        let web_nm = tmp.join("web").join("node_modules");
        fs::create_dir_all(&engine_dir).unwrap();
        fs::create_dir_all(web_nm.join("fontkit")).unwrap();
        fs::create_dir_all(web_nm.join("pdf-lib")).unwrap();
        fs::create_dir_all(web_nm.join("mathjax-full").join("js")).unwrap();
        fs::write(web_nm.join("mathjax-full").join("js").join("mathjax.js"), "").unwrap();

        let resolved = resolve_node_modules_dir(
            &engine_dir,
            &script,
            &tmp,
            None,
            None,
            Some(&tmp),
        )
        .unwrap();
        assert_eq!(resolved, web_nm);

        // If resources/node_modules also has all deps, it takes precedence over web/node_modules.
        let res_nm = tmp.join("resources").join("node_modules");
        fs::create_dir_all(res_nm.join("fontkit")).unwrap();
        fs::create_dir_all(res_nm.join("pdf-lib")).unwrap();
        fs::create_dir_all(res_nm.join("mathjax-full").join("js")).unwrap();
        fs::write(res_nm.join("mathjax-full").join("js").join("mathjax.js"), "").unwrap();

        let resolved2 = resolve_node_modules_dir(
            &engine_dir,
            &script,
            &tmp,
            None,
            None,
            Some(&tmp),
        )
        .unwrap();
        assert_eq!(resolved2, res_nm);

        let _ = fs::remove_dir_all(&tmp);
    }
}
