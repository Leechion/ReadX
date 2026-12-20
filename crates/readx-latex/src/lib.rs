//! LaTeX Studio 本地项目与多趟真实编译引擎（移植自 internal/latex）
//!
//! 关键安全与正确性原则：
//! 1. 所有路径一律通过 `readx_core::resolve_safe_in_dir` 校验（拒绝 `..`、绝对路径、盘符、保留设备名、符号链接逃逸）。
//! 2. 每次构建产物落在独立目录 `build/<build_id>`（含毫秒+短 UUID 防同秒碰撞），仅搬入白名单辅助文件，绝不沿用旧 PDF。
//! 3. 支持真实多趟编译（自动按需触发 `bibtex`/`biber` 与 2~3 趟交叉引用收敛）。
//! 4. 支持精确源码快照与回滚（清理快照后新增的多余文件）。

pub mod synctex;

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use readx_core::{resolve_safe_in_dir, validate_rel_path};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use uuid::Uuid;
use walkdir::WalkDir;

const AUX_WHITELIST: &[&str] = &[".aux", ".bbl", ".blg", ".toc", ".lof", ".lot", ".out", ".bcf"];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LatexProjectInfo {
    pub id: String,
    pub title: String,
    pub main_file: String,
    pub engine: String, // "pdflatex" | "xelatex" | "lualatex"
    pub root_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LatexDiagnostic {
    pub severity: String, // "error" | "warning"
    pub file: String,
    pub line: Option<usize>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LatexBuildResult {
    pub build_id: String,
    pub success: bool,
    pub exit_code: i32,
    pub engine_used: String,
    pub pass_count: usize,
    pub error_count: usize,
    pub warning_count: usize,
    pub pdf_path: Option<PathBuf>,
    pub log_excerpt: String,
    pub diagnostics: Vec<LatexDiagnostic>,
    pub elapsed_ms: u128,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ToolchainStatus {
    pub pdflatex: bool,
    pub xelatex: bool,
    pub lualatex: bool,
    pub latexmk: bool,
    pub bibtex: bool,
    pub biber: bool,
}

fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn find_in_path(bin: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    #[cfg(windows)]
    let exts: &[&str] = &[".exe", ".cmd", ".bat", ""];
    #[cfg(not(windows))]
    let exts: &[&str] = &[""];

    for dir in std::env::split_paths(&paths) {
        for ext in exts {
            let candidate = dir.join(format!("{bin}{ext}"));
            if candidate.is_file() {
                return true;
            }
        }
    }
    false
}

pub fn detect_toolchains() -> ToolchainStatus {
    ToolchainStatus {
        pdflatex: find_in_path("pdflatex"),
        xelatex: find_in_path("xelatex"),
        lualatex: find_in_path("lualatex"),
        latexmk: find_in_path("latexmk"),
        bibtex: find_in_path("bibtex"),
        biber: find_in_path("biber"),
    }
}

pub fn escape_latex(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str(r"\textbackslash{}"),
            '{' => out.push_str(r"\{"),
            '}' => out.push_str(r"\}"),
            '$' => out.push_str(r"\$"),
            '&' => out.push_str(r"\&"),
            '#' => out.push_str(r"\#"),
            '_' => out.push_str(r"\_"),
            '%' => out.push_str(r"\%"),
            '~' => out.push_str(r"\textasciitilde{}"),
            '^' => out.push_str(r"\textasciicircum{}"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn validate_snapshot_id(snap_id: &str) -> Result<String> {
    let clean = validate_rel_path(snap_id)?;
    let mut comps = clean.components();
    let first = comps
        .next()
        .ok_or_else(|| anyhow!("快照 ID 不能为空"))?;
    if comps.next().is_some() {
        return Err(anyhow!("非法快照 ID（禁止包含路径分隔符）: {}", snap_id));
    }
    Ok(first.as_os_str().to_string_lossy().to_string())
}

pub struct LatexWorkspace {
    base_dir: PathBuf,
}

impl LatexWorkspace {
    pub fn new(base_dir: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(&base_dir)?;
        Ok(Self { base_dir })
    }

    pub fn list_projects(&self) -> Result<Vec<LatexProjectInfo>> {
        let mut projects = Vec::new();
        if !self.base_dir.exists() {
            return Ok(projects);
        }
        for entry in std::fs::read_dir(&self.base_dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir() && path.join("src").exists() {
                let id = entry.file_name().to_string_lossy().to_string();
                let meta_path = path.join("project.json");
                let info = if let Ok(raw) = std::fs::read_to_string(&meta_path) {
                    serde_json::from_str::<LatexProjectInfo>(&raw).unwrap_or(LatexProjectInfo {
                        id: id.clone(),
                        title: id.clone(),
                        main_file: "main.tex".into(),
                        engine: "pdflatex".into(),
                        root_dir: path.clone(),
                    })
                } else {
                    LatexProjectInfo {
                        id: id.clone(),
                        title: id.clone(),
                        main_file: "main.tex".into(),
                        engine: "pdflatex".into(),
                        root_dir: path.clone(),
                    }
                };
                projects.push(info);
            }
        }
        projects.sort_by(|a, b| a.title.cmp(&b.title));
        Ok(projects)
    }

    pub fn ensure_default_project(&self) -> Result<LatexProjectInfo> {
        let existing = self.list_projects()?;
        if let Some(first) = existing.into_iter().next() {
            return Ok(first);
        }
        self.create_project("CBCT Sparse-View Paper", "pdflatex")
    }

    pub fn create_project(&self, title: &str, engine: &str) -> Result<LatexProjectInfo> {
        let id = format!("proj-{}", &Uuid::new_v4().to_string()[..8]);
        let root_dir = self.base_dir.join(&id);
        let src_dir = root_dir.join("src");
        std::fs::create_dir_all(&src_dir)?;

        let safe_title = escape_latex(title.trim());
        let main_tex = format!(
            r#"\documentclass[11pt,a4paper]{{article}}
\usepackage[utf8]{{inputenc}}
\usepackage{{amsmath,amssymb}}
\usepackage{{graphicx}}

\title{{{}}}
\author{{ReadX Rust Studio}}
\date{{\today}}

\begin{{document}}
\maketitle

\begin{{abstract}}
Sparse-view Cone-Beam Computed Tomography (CBCT) reconstruction aims to recover high-fidelity 3D attenuation volumes from minimal X-ray projections, significantly reducing clinical radiation dose.
\end{{abstract}}

\section{{Introduction}}
Following the Beer--Lambert law, X-ray attenuation along ray $r(t) = o + t d$ satisfies:
\begin{{equation}}
  I(r) = I_0 \exp\left(-\int_{{t_n}}^{{t_f}} \mu(r(t)) \, dt\right).
\end{{equation}}

\section{{Method}}
We leverage native GPU acceleration in Rust to interactively inspect 3D knowledge graphs and compile manuscripts directly on disk.

\end{{document}}
"#,
            safe_title
        );
        std::fs::write(src_dir.join("main.tex"), main_tex)?;

        let norm_engine = normalize_engine(engine).to_string();
        let info = LatexProjectInfo {
            id,
            title: title.trim().to_string(),
            main_file: "main.tex".to_string(),
            engine: norm_engine,
            root_dir: root_dir.clone(),
        };
        std::fs::write(
            root_dir.join("project.json"),
            serde_json::to_string_pretty(&info)?,
        )?;
        Ok(info)
    }

    pub fn set_project_engine(&self, project: &mut LatexProjectInfo, engine: &str) -> Result<()> {
        project.engine = normalize_engine(engine).to_string();
        let meta_path = project.root_dir.join("project.json");
        std::fs::write(meta_path, serde_json::to_string_pretty(project)?)?;
        Ok(())
    }

    pub fn list_source_files(&self, project: &LatexProjectInfo) -> Result<Vec<String>> {
        let src_dir = project.root_dir.join("src");
        let mut files = Vec::new();
        for entry in WalkDir::new(&src_dir).max_depth(8).into_iter().flatten() {
            if entry.file_type().is_file() {
                if let Ok(rel) = entry.path().strip_prefix(&src_dir) {
                    files.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
        files.sort();
        Ok(files)
    }

    pub fn read_file(&self, project: &LatexProjectInfo, rel: &str) -> Result<String> {
        let src_dir = project.root_dir.join("src");
        let full = resolve_safe_in_dir(&src_dir, rel)?;
        std::fs::read_to_string(&full).with_context(|| format!("读取文件失败: {}", full.display()))
    }

    pub fn write_file(&self, project: &LatexProjectInfo, rel: &str, content: &str) -> Result<()> {
        let src_dir = project.root_dir.join("src");
        let full = resolve_safe_in_dir(&src_dir, rel)?;
        if let Some(p) = full.parent() {
            std::fs::create_dir_all(p)?;
        }
        let fname = full
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| anyhow!("无效文件名"))?;
        let tmp = full.with_file_name(format!("{}.readx.tmp", fname));
        std::fs::write(&tmp, content)?;
        std::fs::rename(&tmp, &full)?;
        Ok(())
    }

    pub fn delete_file(&self, project: &LatexProjectInfo, rel: &str) -> Result<()> {
        if rel.trim() == project.main_file {
            return Err(anyhow!("不允许删除主文件 {}", project.main_file));
        }
        let src_dir = project.root_dir.join("src");
        let full = resolve_safe_in_dir(&src_dir, rel)?;
        if full.is_file() {
            std::fs::remove_file(&full)?;
        }
        Ok(())
    }

    /// 创建源码快照并返回唯一快照 ID（毫秒 + 短 UUID 防同秒碰撞）
    pub fn create_snapshot(&self, project: &LatexProjectInfo) -> Result<String> {
        let short = &Uuid::new_v4().to_string()[..6];
        let snap_id = format!("snap-{}-{}", Utc::now().format("%Y%m%d-%H%M%S-%3f"), short);
        let dst = project.root_dir.join("snapshots").join(&snap_id).join("src");
        copy_dir_all(&project.root_dir.join("src"), &dst)?;
        Ok(snap_id)
    }

    pub fn list_snapshots(&self, project: &LatexProjectInfo) -> Result<Vec<String>> {
        let dir = project.root_dir.join("snapshots");
        let mut list = Vec::new();
        if dir.exists() {
            for e in std::fs::read_dir(dir)? {
                let e = e?;
                if e.path().is_dir() {
                    list.push(e.file_name().to_string_lossy().to_string());
                }
            }
        }
        list.sort();
        list.reverse();
        Ok(list)
    }

    /// 精确回滚至指定快照（严格校验 `snap_id` 并清理快照后新增的多余文件）
    pub fn restore_snapshot(&self, project: &LatexProjectInfo, snap_id: &str) -> Result<()> {
        let valid_id = validate_snapshot_id(snap_id)?;
        let snaps_root = project.root_dir.join("snapshots");
        let snap_src = resolve_safe_in_dir(&snaps_root, &format!("{}/src", valid_id))?;
        if !snap_src.is_dir() {
            return Err(anyhow!("快照不存在: {}", valid_id));
        }
        let dst = project.root_dir.join("src");
        if dst.exists() {
            for entry in WalkDir::new(&dst).contents_first(true).into_iter().flatten() {
                if entry.path() == dst {
                    continue;
                }
                let Ok(rel) = entry.path().strip_prefix(&dst) else {
                    continue;
                };
                if !snap_src.join(rel).exists() {
                    if entry.file_type().is_file() {
                        let _ = std::fs::remove_file(entry.path());
                    } else if entry.file_type().is_dir() {
                        let _ = std::fs::remove_dir(entry.path());
                    }
                }
            }
        }
        copy_dir_all(&snap_src, &dst)?;
        Ok(())
    }

    /// 调用本机 TeX 发行版执行多趟真实编译（自动按需运行 bibtex/biber 与交叉引用收敛）
    pub fn compile(&self, project: &LatexProjectInfo) -> Result<LatexBuildResult> {
        let started = std::time::Instant::now();
        let short = &Uuid::new_v4().to_string()[..6];
        let build_id = format!("b-{}-{}", Utc::now().format("%Y%m%d-%H%M%S-%3f"), short);
        let build_dir = project.root_dir.join("build").join(&build_id);
        std::fs::create_dir_all(&build_dir)?;

        let safe_main = validate_rel_path(&project.main_file)?;
        let safe_main_str = safe_main.to_string_lossy().replace('\\', "/");

        // 仅搬入上次构建的白名单辅助文件，绝不沿用旧 PDF
        if let Ok(entries) = std::fs::read_dir(project.root_dir.join("build")) {
            let mut prev_dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir() && p != &build_dir)
                .collect();
            prev_dirs.sort();
            if let Some(last_dir) = prev_dirs.last() {
                if let Ok(files) = std::fs::read_dir(last_dir) {
                    for f in files.flatten() {
                        let p = f.path();
                        let name = f.file_name().to_string_lossy().to_string();
                        if AUX_WHITELIST.iter().any(|ext| name.ends_with(ext)) {
                            let _ = std::fs::copy(&p, build_dir.join(&name));
                        }
                    }
                }
            }
        }

        let engine = normalize_engine(&project.engine);
        let src_dir = project.root_dir.join("src");
        let stem = safe_main
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("main");

        let mut pass_count = 0usize;
        let mut combined_log;
        let mut last_exit_code;

        // Pass 1
        let (ok1, code1, log1) = match run_tex_pass(engine, &src_dir, &build_dir, &safe_main_str) {
            Ok(res) => res,
            Err(err) => {
                return Ok(LatexBuildResult {
                    build_id,
                    success: false,
                    exit_code: -1,
                    engine_used: engine.to_string(),
                    pass_count: 0,
                    error_count: 1,
                    warning_count: 0,
                    pdf_path: None,
                    log_excerpt: format!(
                        "无法启动本机 {}：{}（请确认已安装 MiKTeX 或 TeX Live）",
                        engine, err
                    ),
                    diagnostics: vec![LatexDiagnostic {
                        severity: "error".into(),
                        file: safe_main_str,
                        line: None,
                        message: format!("未检测到可执行编译器 {}", engine),
                    }],
                    elapsed_ms: started.elapsed().as_millis(),
                });
            }
        };
        pass_count += 1;
        last_exit_code = code1;
        combined_log = log1;

        // 检查是否需要运行 bibtex / biber
        let aux_path = build_dir.join(format!("{}.aux", stem));
        let bcf_path = build_dir.join(format!("{}.bcf", stem));
        let mut ran_bib = false;
        if bcf_path.exists() {
            if let Ok(out) = hide_console(&mut Command::new("biber")).current_dir(&build_dir).arg(stem).output() {
                ran_bib = out.status.success();
            }
        } else if let Ok(aux_txt) = std::fs::read_to_string(&aux_path) {
            if aux_txt.contains("\\citation") || aux_txt.contains("\\bibdata") {
                if let Ok(out) = hide_console(&mut Command::new("bibtex"))
                    .current_dir(&build_dir)
                    .arg(stem)
                    .output()
                {
                    ran_bib = out.status.success();
                }
            }
        }

        // Pass 2 & optional Pass 3 for cross-reference / citation convergence
        let mut needs_rerun = ran_bib || log_requests_rerun(&combined_log);
        let mut last_ok = ok1;
        while needs_rerun && pass_count < 3 {
            if let Ok((ok_n, code_n, log_n)) =
                run_tex_pass(engine, &src_dir, &build_dir, &safe_main_str)
            {
                pass_count += 1;
                last_ok = ok_n;
                last_exit_code = code_n;
                combined_log = log_n;
                needs_rerun = log_requests_rerun(&combined_log);
            } else {
                break;
            }
        }

        let diagnostics = parse_latex_diagnostics(&combined_log);
        let error_count = diagnostics.iter().filter(|d| d.severity == "error").count();
        let warning_count = diagnostics.iter().filter(|d| d.severity == "warning").count();
        let pdf = build_dir.join(format!("{}.pdf", stem));
        let success = last_ok && pdf.exists();

        Ok(LatexBuildResult {
            build_id,
            success,
            exit_code: last_exit_code,
            engine_used: engine.to_string(),
            pass_count,
            error_count,
            warning_count,
            pdf_path: if success { Some(pdf) } else { None },
            log_excerpt: combined_log
                .lines()
                .rev()
                .take(45)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n"),
            diagnostics,
            elapsed_ms: started.elapsed().as_millis(),
        })
    }
}

fn normalize_engine(engine: &str) -> &'static str {
    match engine.trim().to_lowercase().as_str() {
        "xelatex" => "xelatex",
        "lualatex" => "lualatex",
        _ => "pdflatex",
    }
}

fn run_tex_pass(
    engine: &str,
    src_dir: &Path,
    build_dir: &Path,
    main_file: &str,
) -> std::io::Result<(bool, i32, String)> {
    let out = hide_console(&mut Command::new(engine))
        .current_dir(src_dir)
        .arg("-interaction=nonstopmode")
        .arg("-file-line-error")
        .arg("-synctex=1")
        .arg(format!("-output-directory={}", build_dir.display()))
        .arg(main_file)
        .output()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    Ok((
        out.status.success(),
        out.status.code().unwrap_or(-1),
        format!("{}\n{}", stdout, stderr),
    ))
}

fn log_requests_rerun(log: &str) -> bool {
    log.contains("Rerun to get cross-references right")
        || log.contains("Rerun to get citations correct")
        || log.contains("Label(s) may have changed")
        || log.contains("Package rerunfilecheck Warning")
}

fn copy_dir_all(src: &Path, dst: &Path) -> Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in WalkDir::new(src).into_iter().flatten() {
        let rel = entry.path().strip_prefix(src)?;
        let target = dst.join(rel);
        if entry.file_type().is_dir() {
            std::fs::create_dir_all(&target)?;
        } else {
            if let Some(p) = target.parent() {
                std::fs::create_dir_all(p)?;
            }
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// 解析真实编译日志中的 `file:line: message`、`! ` 报错与警告
pub fn parse_latex_diagnostics(log: &str) -> Vec<LatexDiagnostic> {
    static FILE_LINE_RE: OnceLock<Regex> = OnceLock::new();
    let re = FILE_LINE_RE.get_or_init(|| Regex::new(r"([^\s:]+\.tex):(\d+):\s*(.+)").unwrap());

    let mut out = Vec::new();
    for line in log.lines() {
        let trimmed = line.trim();
        if let Some(cap) = re.captures(trimmed) {
            out.push(LatexDiagnostic {
                severity: "error".into(),
                file: cap[1].to_string(),
                line: cap[2].parse().ok(),
                message: cap[3].trim().to_string(),
            });
        } else if trimmed.starts_with("! ") {
            out.push(LatexDiagnostic {
                severity: "error".into(),
                file: String::new(),
                line: None,
                message: trimmed.to_string(),
            });
        } else if trimmed.contains("LaTeX Warning:")
            || trimmed.contains("Citation `")
            || trimmed.contains("Reference `")
        {
            out.push(LatexDiagnostic {
                severity: "warning".into(),
                file: String::new(),
                line: None,
                message: trimmed.to_string(),
            });
        } else if trimmed.contains("Undefined control sequence") {
            out.push(LatexDiagnostic {
                severity: "error".into(),
                file: String::new(),
                line: None,
                message: trimmed.to_string(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_ws(label: &str) -> (PathBuf, LatexWorkspace) {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("readx-latex-test-{}-{}", label, nanos));
        let ws = LatexWorkspace::new(dir.clone()).unwrap();
        (dir, ws)
    }

    #[test]
    fn snapshot_rollback_deletes_added_files_and_blocks_traversal() {
        let (dir, ws) = temp_ws("snap");
        let proj = ws.create_project("Test & Paper_1", "xelatex").unwrap();
        let main = ws.read_file(&proj, "main.tex").unwrap();
        assert!(main.contains(r"Test \& Paper\_1"));

        let snap = ws.create_snapshot(&proj).unwrap();
        ws.write_file(&proj, "extra.tex", "should be removed").unwrap();
        ws.write_file(&proj, "main.tex", "modified").unwrap();

        assert!(ws.restore_snapshot(&proj, "../evil").is_err());
        ws.restore_snapshot(&proj, &snap).unwrap();

        let files = ws.list_source_files(&proj).unwrap();
        assert_eq!(files, vec!["main.tex".to_string()]);
        assert!(ws.read_file(&proj, "main.tex").unwrap().contains("documentclass"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn diagnostics_parser_handles_errors_and_warnings() {
        let log = r#"
./main.tex:12: Undefined control sequence.
! Emergency stop.
LaTeX Warning: Reference `eq:foo' on page 1 undefined on input line 20.
"#;
        let diags = parse_latex_diagnostics(log);
        assert_eq!(diags.len(), 3);
        assert_eq!(diags[0].severity, "error");
        assert_eq!(diags[0].line, Some(12));
        assert_eq!(diags[1].severity, "error");
        assert_eq!(diags[2].severity, "warning");
    }

    #[test]
    fn rerun_detection_matches_standard_warnings() {
        assert!(log_requests_rerun("LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right."));
        assert!(!log_requests_rerun("Output written on main.pdf (2 pages)."));
    }
}
