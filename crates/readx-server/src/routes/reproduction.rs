//! 端到端论文代码复现流水线：
//! 1. 扫描论文 PDF 文本中的 GitHub 仓库并拉取仓库元信息、目录与 README（提取安装与 Demo 命令）；
//! 2. 提取论文报告的基准数值（PSNR / SSIM / Accuracy / mIoU / Dice / FID / F1 等）；
//! 3. 一键部署到已配置的 SSH 算力服务器（或本机工作区）并安装依赖；
//! 4. 在服务器上运行 Demo 命令，自动解析实测数值并与论文报告数值逐项对比给出差值与一致性判定。

use crate::routes::github_feed::{resolve_github_token, send_github_get};
use crate::routes::researchbot_ext::{load_compute_node, run_ssh_command};
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use base64::Engine as _;
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredRepo {
    pub url: String,
    pub owner: String,
    pub repo: String,
    pub page: Option<i64>,
    pub description: String,
    pub language: String,
    pub stars: u64,
    pub default_branch: String,
    pub files: Vec<String>,
    pub has_requirements: bool,
    pub has_env_yml: bool,
    pub has_dockerfile: bool,
    pub readme_excerpt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperMetricClaim {
    pub id: String,
    pub metric: String,
    pub dataset: String,
    pub value: f64,
    pub unit: String,
    pub page: Option<i64>,
    pub higher_is_better: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoSpec {
    pub id: String,
    pub name: String,
    pub command: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasuredMetric {
    pub metric: String,
    pub value: f64,
    pub unit: String,
    pub raw_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricComparison {
    pub metric: String,
    pub dataset: String,
    pub paper_value: Option<f64>,
    pub measured_value: Option<f64>,
    pub unit: String,
    pub page: Option<i64>,
    pub delta: Option<f64>,
    pub rel_delta_pct: Option<f64>,
    /// matched | close | mismatch | pending | extra
    pub verdict: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployState {
    pub status: String, // idle | deployed | failed
    pub node_id: String,
    pub node_name: String,
    pub work_dir: String,
    pub deployed_path: String,
    pub setup_cmd: String,
    pub exit_code: Option<i32>,
    pub elapsed_ms: Option<u64>,
    pub stdout: String,
    pub stderr: String,
    pub deployed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoRunRecord {
    pub id: String,
    pub demo_id: String,
    pub demo_name: String,
    pub command: String,
    pub node_id: String,
    pub node_name: String,
    pub exit_code: i32,
    pub elapsed_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub measured_metrics: Vec<MeasuredMetric>,
    pub comparisons: Vec<MetricComparison>,
    pub ran_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReproductionPipelineState {
    pub key: String,
    pub scanned_at: String,
    pub repos: Vec<DiscoveredRepo>,
    pub selected_repo_url: String,
    pub paper_metrics: Vec<PaperMetricClaim>,
    pub demos: Vec<DemoSpec>,
    pub deploy: DeployState,
    pub runs: Vec<DemoRunRecord>,
    pub updated_at: String,
}

impl ReproductionPipelineState {
    fn empty(key: &str) -> Self {
        Self {
            key: key.to_string(),
            scanned_at: String::new(),
            repos: Vec::new(),
            selected_repo_url: String::new(),
            paper_metrics: Vec::new(),
            demos: Vec::new(),
            deploy: DeployState {
                status: "idle".into(),
                node_id: "local".into(),
                node_name: "本机工作区".into(),
                work_dir: "~/readx-repro".into(),
                deployed_path: String::new(),
                setup_cmd: String::new(),
                exit_code: None,
                elapsed_ms: None,
                stdout: String::new(),
                stderr: String::new(),
                deployed_at: String::new(),
            },
            runs: Vec::new(),
            updated_at: String::new(),
        }
    }
}

fn pipeline_store_key(doc_key: &str) -> String {
    format!("reproduction_v2:{doc_key}")
}

fn load_pipeline(state: &AppState, doc_key: &str) -> ReproductionPipelineState {
    state
        .load_app_state_value(&pipeline_store_key(doc_key))
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value::<ReproductionPipelineState>(v).ok())
        .unwrap_or_else(|| ReproductionPipelineState::empty(doc_key))
}

fn save_pipeline(state: &AppState, pipeline: &ReproductionPipelineState) {
    if let Ok(val) = serde_json::to_value(pipeline) {
        let _ = state.save_app_state_value(&pipeline_store_key(&pipeline.key), &val);
        state.publish_sse("library.updated", json!({ "kind": "reproduction", "key": pipeline.key }));
    }
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(windows)]
fn ps_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// 将 README 提取的 POSIX `&&` / `||` 链式安装命令转为 Windows PowerShell 5.1 合法语句。
#[cfg(windows)]
fn adapt_setup_cmd_for_ps5(cmd: &str) -> String {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = trimmed.split("&&").map(str::trim).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return String::new();
    }
    let translate_or = |seg: &str| -> String {
        let alts: Vec<&str> = seg.split("||").map(str::trim).filter(|s| !s.is_empty()).collect();
        if alts.len() <= 1 {
            seg.to_string()
        } else {
            let mut s = alts[0].to_string();
            for alt in &alts[1..] {
                s.push_str(&format!("; if ($LASTEXITCODE -ne 0) {{ {alt} }}"));
            }
            s
        }
    };
    let mut out = translate_or(parts[0]);
    for p in &parts[1..] {
        let inner = translate_or(p);
        out.push_str(&format!("; if ($LASTEXITCODE -eq 0) {{ {inner} }}"));
    }
    out
}

fn sanitize_github_url(raw: &str) -> Option<(String, String, String)> {
    static GH_RE: OnceLock<Regex> = OnceLock::new();
    let re = GH_RE.get_or_init(|| {
        Regex::new(r"https?://(?:www\.)?github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)").unwrap()
    });
    let caps = re.captures(raw)?;
    let owner = caps.get(1)?.as_str().trim_end_matches('.');
    let mut repo = caps
        .get(2)?
        .as_str()
        .trim_end_matches(|c: char| matches!(c, '.' | ',' | ')' | ']' | '}' | ';' | ':' | '"' | '\''));
    if let Some(stripped) = repo.strip_suffix(".git") {
        repo = stripped;
    }
    let owner_low = owner.to_ascii_lowercase();
    if matches!(
        owner_low.as_str(),
        "topics" | "search" | "settings" | "orgs" | "marketplace" | "features" | "login" | "join" | "about"
    ) || repo.is_empty()
    {
        return None;
    }
    let canonical = format!("https://github.com/{owner}/{repo}");
    Some((canonical, owner.to_string(), repo.to_string()))
}

pub(crate) fn extract_github_repos_from_pages(pages: &[(i64, String)]) -> Vec<(String, String, String, Option<i64>)> {
    static GH_RE: OnceLock<Regex> = OnceLock::new();
    let re = GH_RE.get_or_init(|| {
        Regex::new(r"https?://(?:www\.)?github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+").unwrap()
    });
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (page, text) in pages {
        // 清理 PDF 断行导致的空白（如 "github.com/owner/\nrepo"）
        let normalized = text.replace("github.com/\n", "github.com/").replace("-\n", "-");
        for m in re.find_iter(&normalized) {
            if let Some((url, owner, repo)) = sanitize_github_url(m.as_str()) {
                let key = url.to_ascii_lowercase();
                if seen.insert(key) {
                    out.push((url, owner, repo, Some(*page)));
                }
            }
        }
    }
    out
}

pub(crate) fn parse_readme_commands(readme: &str, files: &[String]) -> (String, Vec<DemoSpec>) {
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    let fence_re = FENCE_RE.get_or_init(|| {
        Regex::new(r"(?s)```(?:bash|sh|shell|zsh|console|text|)?\r?\n(.*?)```").unwrap()
    });
    let mut setup_lines: Vec<String> = Vec::new();
    let mut demos: Vec<DemoSpec> = Vec::new();
    let mut seen_demo = HashSet::new();

    for cap in fence_re.captures_iter(readme) {
        let block = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        for raw_line in block.lines() {
            let line = raw_line.trim().trim_start_matches("$ ").trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
                continue;
            }
            let low = line.to_ascii_lowercase();
            if low.starts_with("pip install")
                || low.starts_with("pip3 install")
                || low.starts_with("uv pip install")
                || low.starts_with("conda create")
                || low.starts_with("conda env create")
                || low.starts_with("mamba create")
                || low.starts_with("poetry install")
            {
                if setup_lines.len() < 3 && !setup_lines.contains(&line.to_string()) {
                    setup_lines.push(line.to_string());
                }
            } else if (low.starts_with("python ")
                || low.starts_with("python3 ")
                || low.starts_with("bash ")
                || low.starts_with("sh ")
                || low.starts_with("torchrun ")
                || low.starts_with("accelerate launch"))
                && (low.contains("demo")
                    || low.contains("infer")
                    || low.contains("eval")
                    || low.contains("test")
                    || low.contains("sample")
                    || low.contains("predict")
                    || low.contains("run")
                    || low.contains("main.py"))
            {
                if seen_demo.insert(line.to_string()) && demos.len() < 6 {
                    let name = if low.contains("demo") {
                        "README Demo"
                    } else if low.contains("eval") {
                        "README 评测脚本"
                    } else if low.contains("test") {
                        "README 测试脚本"
                    } else if low.contains("infer") || low.contains("predict") {
                        "README 推理脚本"
                    } else {
                        "README 运行命令"
                    };
                    demos.push(DemoSpec {
                        id: format!("demo-{}", demos.len() + 1),
                        name: format!("{name} #{}", demos.len() + 1),
                        command: line.to_string(),
                        note: "从仓库 README 自动提取".into(),
                    });
                }
            }
        }
    }

    let setup_cmd = if !setup_lines.is_empty() {
        setup_lines.join(" && ")
    } else if files.iter().any(|f| f.eq_ignore_ascii_case("requirements.txt")) {
        "pip install -r requirements.txt".into()
    } else if files.iter().any(|f| f.eq_ignore_ascii_case("pyproject.toml")) {
        "pip install -e .".into()
    } else if files.iter().any(|f| f.eq_ignore_ascii_case("environment.yml")) {
        "conda env update -f environment.yml || pip install -r requirements.txt".into()
    } else {
        String::new()
    };

    if demos.is_empty() {
        for cand in ["demo.py", "infer.py", "inference.py", "eval.py", "test.py", "main.py"] {
            if files.iter().any(|f| f.eq_ignore_ascii_case(cand)) {
                demos.push(DemoSpec {
                    id: format!("demo-{}", demos.len() + 1),
                    name: format!("运行 {cand}"),
                    command: format!("python {cand}"),
                    note: "按仓库顶层入口脚本自动生成，可按需补充参数".into(),
                });
                if demos.len() >= 3 {
                    break;
                }
            }
        }
    }

    (setup_cmd, demos)
}

fn canonical_metric_key(name: &str) -> String {
    let up = name.trim().to_ascii_uppercase();
    match up.as_str() {
        "ACCURACY" | "ACC" | "TOP-1" | "TOP1" | "TOP-1 ACC" => "ACC".into(),
        "MEAN IOU" | "MIOU" => "MIOU".into(),
        "F1-SCORE" | "F1 SCORE" | "F1" => "F1".into(),
        "DICE" | "DSC" => "DICE".into(),
        "PERPLEXITY" | "PPL" => "PPL".into(),
        other => other.replace([' ', '-', '_'], ""),
    }
}

fn metric_higher_is_better(canonical: &str) -> bool {
    !matches!(canonical, "FID" | "LPIPS" | "RMSE" | "MAE" | "MSE" | "PPL" | "LOSS" | "WER" | "CER" | "LATENCY")
}

pub(crate) fn extract_metrics_from_text_regex(text: &str, page: Option<i64>) -> Vec<MeasuredMetric> {
    static METRIC_RE: OnceLock<Regex> = OnceLock::new();
    let re = METRIC_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(PSNR|SSIM|LPIPS|FID|mIoU|IoU|Dice|DSC|Accuracy|Acc|Top-1|mAP|AP|F1(?:-score)?|Precision|Recall|AUC|RMSE|MAE|MSE|BLEU(?:-\d)?|ROUGE-[12L]|PPL|Perplexity)\b\s*(?:[:=≈~]|of|is|reaches|achieves)?\s*(-?\d+(?:\.\d+)?)\s*(%|dB|ms)?",
        )
        .unwrap()
    });
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for line in text.lines() {
        for cap in re.captures_iter(line) {
            let metric_raw = cap.get(1).map(|m| m.as_str()).unwrap_or("").trim();
            let val_str = cap.get(2).map(|m| m.as_str()).unwrap_or("");
            let unit = cap.get(3).map(|m| m.as_str()).unwrap_or("").trim();
            let Ok(value) = val_str.parse::<f64>() else { continue };
            if !value.is_finite() {
                continue;
            }
            // 过滤明显误匹配的年份或极大编号（如 PSNR 2024）
            let canon = canonical_metric_key(metric_raw);
            if matches!(canon.as_str(), "SSIM" | "LPIPS" | "DICE" | "IOU" | "MIOU" | "F1" | "AUC" | "ACC")
                && (value < 0.0 || value > 100.0)
            {
                continue;
            }
            if canon == "PSNR" && (value < 5.0 || value > 80.0) {
                continue;
            }
            let dedup_key = format!("{canon}:{:.4}:{:?}", value, page);
            if seen.insert(dedup_key) {
                out.push(MeasuredMetric {
                    metric: metric_raw.to_string(),
                    value,
                    unit: if !unit.is_empty() {
                        unit.to_string()
                    } else if canon == "PSNR" {
                        "dB".into()
                    } else {
                        String::new()
                    },
                    raw_line: line.trim().chars().take(180).collect(),
                });
            }
        }
    }
    out
}

pub(crate) fn compare_paper_and_measured(
    paper_metrics: &[PaperMetricClaim],
    measured: &[MeasuredMetric],
) -> Vec<MetricComparison> {
    // 同一指标多次打印（如训练/测试多个 epoch）优先取最后一次实测值
    let mut latest_measured: HashMap<String, &MeasuredMetric> = HashMap::new();
    for m in measured {
        latest_measured.insert(canonical_metric_key(&m.metric), m);
    }

    let mut matched_keys = HashSet::new();
    let mut comparisons = Vec::new();

    for pm in paper_metrics {
        let key = canonical_metric_key(&pm.metric);
        if let Some(mm) = latest_measured.get(&key) {
            matched_keys.insert(key.clone());
            // 自动对齐百分比与 0-1 小数（如论文 92.4% vs 实测 0.924）
            let mut m_val = mm.value;
            if pm.value > 1.0 && pm.value <= 100.0 && m_val > 0.0 && m_val <= 1.0 && (pm.unit == "%" || matches!(key.as_str(), "ACC" | "MIOU" | "DICE" | "F1" | "AP" | "MAP")) {
                m_val *= 100.0;
            } else if pm.value > 0.0 && pm.value <= 1.0 && m_val > 1.0 && m_val <= 100.0 && matches!(key.as_str(), "SSIM" | "DICE" | "IOU" | "MIOU" | "ACC" | "F1") {
                m_val /= 100.0;
            }
            let delta = m_val - pm.value;
            let rel_pct = if pm.value.abs() > 1e-9 {
                (delta / pm.value.abs()) * 100.0
            } else {
                0.0
            };
            let is_unit_scale = pm.value.abs() <= 1.0 && matches!(key.as_str(), "SSIM" | "LPIPS" | "DICE" | "IOU" | "F1" | "AUC");
            let verdict = if (is_unit_scale && delta.abs() <= 0.015) || rel_pct.abs() <= 2.5 {
                "matched"
            } else if (is_unit_scale && delta.abs() <= 0.05) || rel_pct.abs() <= 8.0 {
                "close"
            } else {
                "mismatch"
            };
            comparisons.push(MetricComparison {
                metric: pm.metric.clone(),
                dataset: pm.dataset.clone(),
                paper_value: Some(pm.value),
                measured_value: Some((m_val * 10000.0).round() / 10000.0),
                unit: if !pm.unit.is_empty() { pm.unit.clone() } else { mm.unit.clone() },
                page: pm.page,
                delta: Some((delta * 10000.0).round() / 10000.0),
                rel_delta_pct: Some((rel_pct * 100.0).round() / 100.0),
                verdict: verdict.into(),
            });
        } else {
            comparisons.push(MetricComparison {
                metric: pm.metric.clone(),
                dataset: pm.dataset.clone(),
                paper_value: Some(pm.value),
                measured_value: None,
                unit: pm.unit.clone(),
                page: pm.page,
                delta: None,
                rel_delta_pct: None,
                verdict: "pending".into(),
            });
        }
    }

    for (key, mm) in latest_measured {
        if !matched_keys.contains(&key) {
            comparisons.push(MetricComparison {
                metric: mm.metric.clone(),
                dataset: "实测输出".into(),
                paper_value: None,
                measured_value: Some(mm.value),
                unit: mm.unit.clone(),
                page: None,
                delta: None,
                rel_delta_pct: None,
                verdict: "extra".into(),
            });
        }
    }

    comparisons
}

async fn fetch_github_repo_details(
    state: &AppState,
    url: &str,
    owner: &str,
    repo: &str,
    page: Option<i64>,
) -> DiscoveredRepo {
    let token = resolve_github_token(state);
    let mut info = DiscoveredRepo {
        url: url.to_string(),
        owner: owner.to_string(),
        repo: repo.to_string(),
        page,
        description: String::new(),
        language: String::new(),
        stars: 0,
        default_branch: "main".into(),
        files: Vec::new(),
        has_requirements: false,
        has_env_yml: false,
        has_dockerfile: false,
        readme_excerpt: String::new(),
    };

    let meta_url = format!("https://api.github.com/repos/{owner}/{repo}");
    let contents_url = format!("https://api.github.com/repos/{owner}/{repo}/contents");
    let readme_url = format!("https://api.github.com/repos/{owner}/{repo}/readme");

    let (meta_res, contents_res, readme_res) = tokio::join!(
        send_github_get(&meta_url, token.as_deref()),
        send_github_get(&contents_url, token.as_deref()),
        send_github_get(&readme_url, token.as_deref()),
    );

    if let Ok(resp) = meta_res {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                info.description = v.get("description").and_then(|x| x.as_str()).unwrap_or("").to_string();
                info.language = v.get("language").and_then(|x| x.as_str()).unwrap_or("").to_string();
                info.stars = v.get("stargazers_count").and_then(|x| x.as_u64()).unwrap_or(0);
                if let Some(br) = v.get("default_branch").and_then(|x| x.as_str()) {
                    info.default_branch = br.to_string();
                }
            }
        }
    }

    if let Ok(resp) = contents_res {
        if resp.status().is_success() {
            if let Ok(arr) = resp.json::<Vec<Value>>().await {
                for item in arr.into_iter().take(60) {
                    if let Some(name) = item.get("name").and_then(|x| x.as_str()) {
                        let low = name.to_ascii_lowercase();
                        if low == "requirements.txt" || low == "pyproject.toml" {
                            info.has_requirements = true;
                        } else if low == "environment.yml" || low == "environment.yaml" {
                            info.has_env_yml = true;
                        } else if low == "dockerfile" {
                            info.has_dockerfile = true;
                        }
                        info.files.push(name.to_string());
                    }
                }
            }
        }
    }

    if let Ok(resp) = readme_res {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(b64) = v.get("content").and_then(|x| x.as_str()) {
                    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&clean) {
                        let full = String::from_utf8_lossy(&bytes);
                        info.readme_excerpt = full.chars().take(12_000).collect();
                    }
                }
            }
        }
    }

    info
}

async fn extract_paper_metrics_with_ai(
    state: &AppState,
    pages: &[(i64, String)],
) -> Vec<PaperMetricClaim> {
    let cfg = crate::routes::ai::load_cfg(state);
    if !readx_ai::is_config_ready(&cfg) || pages.is_empty() {
        return Vec::new();
    }
    // 优先抽取含实验数值的页（含 Table / PSNR / SSIM / Accuracy / Results 等）
    let mut picked = String::new();
    for (p, t) in pages {
        let low = t.to_ascii_lowercase();
        if *p <= 2
            || low.contains("table")
            || low.contains("psnr")
            || low.contains("ssim")
            || low.contains("accuracy")
            || low.contains("miou")
            || low.contains("dice")
            || low.contains("fid")
            || low.contains("experiment")
            || low.contains("result")
        {
            picked.push_str(&format!("=== Page {p} ===\n{t}\n\n"));
            if picked.len() > 16_000 {
                break;
            }
        }
    }
    if picked.is_empty() {
        return Vec::new();
    }
    let msgs = vec![
        readx_ai::ChatMessage {
            role: "system".into(),
            content: "你是科研论文实验数值提取器。请从给定论文内容中提取「本文提出方法」最核心的 3-8 项代表性定量实验指标（如 PSNR / SSIM / Accuracy / mIoU / Dice / FID / F1 / RMSE），严格输出 JSON：{\"metrics\":[{\"metric\":\"PSNR\",\"dataset\":\"Dataset名称\",\"value\":34.82,\"unit\":\"dB\",\"page\":7,\"higherIsBetter\":true}]}。只保留论文中明确出现的数字，绝不编造，不要输出额外解释。".into(),
        },
        readx_ai::ChatMessage {
            role: "user".into(),
            content: picked,
        },
    ];
    let Ok(reply) = state.ai_client.chat(&cfg, &msgs).await else {
        return Vec::new();
    };
    let trimmed = reply.content.trim();
    let json_slice = trimmed
        .find('{')
        .and_then(|s| trimmed.rfind('}').map(|e| &trimmed[s..=e]))
        .unwrap_or(trimmed);
    let Ok(parsed) = serde_json::from_str::<Value>(json_slice) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if let Some(arr) = parsed.get("metrics").and_then(|v| v.as_array()) {
        for (idx, item) in arr.iter().take(12).enumerate() {
            let metric = item.get("metric").and_then(|v| v.as_str()).unwrap_or("").trim();
            let Some(val) = item.get("value").and_then(|v| v.as_f64()) else { continue };
            if metric.is_empty() || !val.is_finite() {
                continue;
            }
            let canon = canonical_metric_key(metric);
            out.push(PaperMetricClaim {
                id: format!("pm-{}", idx + 1),
                metric: metric.to_string(),
                dataset: item.get("dataset").and_then(|v| v.as_str()).unwrap_or("主实验").trim().to_string(),
                value: val,
                unit: item.get("unit").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
                page: item.get("page").and_then(|v| v.as_i64()),
                higher_is_better: item
                    .get("higherIsBetter")
                    .and_then(|v| v.as_bool())
                    .unwrap_or_else(|| metric_higher_is_better(&canon)),
            });
        }
    }
    out
}

/// GET /v1/reproduction/{key}/pipeline — 获取当前论文的端到端复现流水线状态
pub async fn pipeline_get(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    let pipeline = load_pipeline(&state, &key);
    Json(json!({ "ok": true, "pipeline": pipeline }))
}

/// PUT /v1/reproduction/{key}/pipeline — 保存用户编辑后的仓库选择、基准指标、Demo 命令或部署配置
pub async fn pipeline_save(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut pipeline = load_pipeline(&state, &key);
    if let Some(u) = body.get("selectedRepoUrl").and_then(|v| v.as_str()) {
        pipeline.selected_repo_url = u.trim().to_string();
    }
    if let Some(pm) = body.get("paperMetrics") {
        if let Ok(parsed) = serde_json::from_value::<Vec<PaperMetricClaim>>(pm.clone()) {
            pipeline.paper_metrics = parsed;
        }
    }
    if let Some(dm) = body.get("demos") {
        if let Ok(parsed) = serde_json::from_value::<Vec<DemoSpec>>(dm.clone()) {
            pipeline.demos = parsed;
        }
    }
    if let Some(dep) = body.get("deploy").and_then(|v| v.as_object()) {
        if let Some(v) = dep.get("nodeId").and_then(|x| x.as_str()) {
            pipeline.deploy.node_id = v.trim().to_string();
        }
        if let Some(v) = dep.get("workDir").and_then(|x| x.as_str()) {
            pipeline.deploy.work_dir = v.trim().to_string();
        }
        if let Some(v) = dep.get("setupCmd").and_then(|x| x.as_str()) {
            pipeline.deploy.setup_cmd = v.trim().to_string();
        }
    }
    // 基准指标更新后，自动重算最近一次运行的数值对比表
    if let Some(last) = pipeline.runs.first_mut() {
        last.comparisons = compare_paper_and_measured(&pipeline.paper_metrics, &last.measured_metrics);
    }
    pipeline.updated_at = now_iso();
    save_pipeline(&state, &pipeline);
    Json(json!({ "ok": true, "pipeline": pipeline }))
}

/// POST /v1/reproduction/{key}/scan — 扫描论文 GitHub 仓库 + 拉取 README/文件 + 提取论文基准指标与 Demo 命令
pub async fn pipeline_scan(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let custom_repo = body
        .get("repoUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let (pages, doc_url) = {
        let mut pages = Vec::new();
        let mut doc_url = String::new();
        if let Ok(conn) = state.db_lock() {
            let mut resolved_doc_id = key.clone();
            if let Ok(Some((id, u))) = conn
                .query_row("SELECT id, url FROM documents WHERE id = ?1 OR key = ?1", params![key], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .optional()
            {
                resolved_doc_id = id;
                doc_url = u;
            }
            if let Ok(mut stmt) = conn.prepare(
                "SELECT page, text FROM document_pages WHERE document_id = ?1 ORDER BY page",
            ) {
                if let Ok(rows) = stmt.query_map(params![resolved_doc_id], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                }) {
                    for row in rows.flatten() {
                        pages.push(row);
                    }
                }
            }
        }
        (pages, doc_url)
    };

    let mut found = extract_github_repos_from_pages(&pages);
    if !doc_url.is_empty() {
        if let Some((url, owner, repo)) = sanitize_github_url(&doc_url) {
            if !found.iter().any(|(u, _, _, _)| u.eq_ignore_ascii_case(&url)) {
                found.insert(0, (url, owner, repo, None));
            }
        }
    }
    if !custom_repo.is_empty() {
        if let Some((url, owner, repo)) = sanitize_github_url(&custom_repo) {
            found.retain(|(u, _, _, _)| !u.eq_ignore_ascii_case(&url));
            found.insert(0, (url, owner, repo, None));
        } else {
            return api_err(StatusCode::BAD_REQUEST, "请输入有效的 GitHub 仓库链接（如 https://github.com/owner/repo）").into_response();
        }
    }

    // 并行拉取前 4 个仓库的 GitHub 详情
    let mut repos = Vec::new();
    for (url, owner, repo, page) in found.into_iter().take(4) {
        repos.push(fetch_github_repo_details(&state, &url, &owner, &repo, page).await);
    }

    // 提取论文基准指标（优先 AI 精准提取，无 AI 时自动回退到正则提取）
    let mut paper_metrics = extract_paper_metrics_with_ai(&state, &pages).await;
    if paper_metrics.is_empty() {
        let mut fallback = Vec::new();
        let mut seen = HashSet::new();
        for (p, t) in &pages {
            for mm in extract_metrics_from_text_regex(t, Some(*p)) {
                let canon = canonical_metric_key(&mm.metric);
                if seen.insert(canon.clone()) {
                    fallback.push(PaperMetricClaim {
                        id: format!("pm-{}", fallback.len() + 1),
                        metric: mm.metric,
                        dataset: "论文正文".into(),
                        value: mm.value,
                        unit: mm.unit,
                        page: Some(*p),
                        higher_is_better: metric_higher_is_better(&canon),
                    });
                    if fallback.len() >= 8 {
                        break;
                    }
                }
            }
            if fallback.len() >= 8 {
                break;
            }
        }
        paper_metrics = fallback;
    }

    let mut pipeline = load_pipeline(&state, &key);
    pipeline.scanned_at = now_iso();
    pipeline.updated_at = pipeline.scanned_at.clone();
    pipeline.repos = repos;
    if !custom_repo.is_empty() {
        if let Some((u, _, _)) = sanitize_github_url(&custom_repo) {
            pipeline.selected_repo_url = u;
        }
    } else if pipeline.selected_repo_url.is_empty()
        || !pipeline.repos.iter().any(|r| r.url.eq_ignore_ascii_case(&pipeline.selected_repo_url))
    {
        pipeline.selected_repo_url = pipeline.repos.first().map(|r| r.url.clone()).unwrap_or_default();
    }

    if let Some(primary) = pipeline
        .repos
        .iter()
        .find(|r| r.url.eq_ignore_ascii_case(&pipeline.selected_repo_url))
        .or_else(|| pipeline.repos.first())
    {
        let (setup_cmd, demos) = parse_readme_commands(&primary.readme_excerpt, &primary.files);
        if !setup_cmd.is_empty() {
            pipeline.deploy.setup_cmd = setup_cmd;
        }
        if !demos.is_empty() || pipeline.demos.is_empty() {
            pipeline.demos = demos;
        }
    }

    if !paper_metrics.is_empty() {
        pipeline.paper_metrics = paper_metrics;
    }

    save_pipeline(&state, &pipeline);
    Json(json!({ "ok": true, "pipeline": pipeline })).into_response()
}

/// POST /v1/reproduction/{key}/deploy — 将选定 GitHub 仓库部署到 SSH 算力服务器（或本机）并安装依赖
pub async fn pipeline_deploy(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut pipeline = load_pipeline(&state, &key);
    let repo_url_raw = body
        .get("repoUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&pipeline.selected_repo_url)
        .to_string();
    let Some((repo_url, _owner, repo_name)) = sanitize_github_url(&repo_url_raw) else {
        return api_err(StatusCode::BAD_REQUEST, "请先选择或填写有效的 GitHub 仓库链接").into_response();
    };
    let node_id = body
        .get("nodeId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&pipeline.deploy.node_id)
        .to_string();
    let work_dir = body
        .get("workDir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("~/readx-repro")
        .to_string();
    let setup_cmd = body
        .get("setupCmd")
        .and_then(|v| v.as_str())
        .unwrap_or(&pipeline.deploy.setup_cmd)
        .trim()
        .to_string();

    if work_dir.contains([';', '|', '&', '`', '$', '\n', '\r']) {
        return api_err(StatusCode::BAD_REQUEST, "部署目录路径包含非法字符").into_response();
    }

    let safe_repo_dir: String = repo_name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
        .collect();

    let node_opt = if node_id == "local" || node_id.is_empty() {
        None
    } else {
        load_compute_node(&state, &node_id)
    };
    if node_id != "local" && !node_id.is_empty() && node_opt.is_none() {
        return api_err(StatusCode::NOT_FOUND, "所选 SSH 算力服务器不存在，请先在算力节点中配置").into_response();
    }

    let (node_name, deployed_path, exec_res) = if let Some(node) = node_opt {
        let base_expr = if let Some(rest) = work_dir.strip_prefix("~/") {
            format!("$HOME/{}", shell_single_quote(rest))
        } else if work_dir == "~" {
            "$HOME".to_string()
        } else {
            shell_single_quote(&work_dir)
        };
        let repo_target = format!("{base_expr}/{}", shell_single_quote(&safe_repo_dir));
        let setup_part = if setup_cmd.is_empty() {
            String::new()
        } else {
            // 用 `{ ...; }` 分组，防止 setup_cmd 内含 `||` / `;` 破坏前置 `&&` 短路语义
            format!(" && {{ {setup_cmd}; }}")
        };
        let remote_script = format!(
            "mkdir -p {base_expr} && if [ -d {repo_target}/.git ]; then cd {repo_target} && git pull --ff-only; else git clone --depth 1 {} {repo_target}; fi && cd {repo_target}{setup_part} && echo READX_DEPLOYED_DIR=$(pwd)",
            shell_single_quote(&repo_url)
        );
        let n_name = node.name.clone();
        let res = match tokio::time::timeout(
            Duration::from_secs(240),
            tokio::task::spawn_blocking(move || run_ssh_command(&node, &remote_script)),
        )
        .await
        {
            Ok(Ok(inner)) => inner,
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("SSH 部署超时（>240s）".into()),
        };
        let default_path = format!("{}/{safe_repo_dir}", work_dir.trim_end_matches('/'));
        (n_name, default_path, res)
    } else {
        // 本机工作区部署（跨平台区分 Windows PowerShell 5.1 与 Unix sh）
        let local_root = state.cfg.data_root.join("repro-workspaces");
        let _ = std::fs::create_dir_all(&local_root);
        let repo_dir = local_root.join(&safe_repo_dir);
        let repo_dir_str = repo_dir.to_string_lossy().to_string();
        let repo_url_c = repo_url.clone();
        let setup_c = setup_cmd.clone();
        let res = tokio::task::spawn_blocking(move || {
            let started = std::time::Instant::now();
            #[cfg(windows)]
            let full_cmd = {
                let dir_q = ps_single_quote(&repo_dir.to_string_lossy());
                let url_q = ps_single_quote(&repo_url_c);
                let clone_cmd = if repo_dir.join(".git").exists() {
                    format!("Set-Location -LiteralPath {dir_q}; git pull --ff-only")
                } else {
                    format!("git clone --depth 1 {url_q} {dir_q}")
                };
                let adapted = adapt_setup_cmd_for_ps5(&setup_c);
                if adapted.is_empty() {
                    clone_cmd
                } else {
                    format!("{clone_cmd}; if ($LASTEXITCODE -eq 0) {{ Set-Location -LiteralPath {dir_q}; {adapted} }}")
                }
            };
            #[cfg(not(windows))]
            let full_cmd = {
                let dir_q = shell_single_quote(&repo_dir.to_string_lossy());
                let url_q = shell_single_quote(&repo_url_c);
                let clone_cmd = if repo_dir.join(".git").exists() {
                    format!("cd {dir_q} && git pull --ff-only")
                } else {
                    format!("git clone --depth 1 {url_q} {dir_q}")
                };
                if setup_c.is_empty() {
                    clone_cmd
                } else {
                    format!("{clone_cmd} && cd {dir_q} && {{ {setup_c}; }}")
                }
            };
            match readx_lab::run_workspace_terminal_with_timeout(&local_root, &full_cmd, Duration::from_secs(240)) {
                Ok(r) => Ok((r.exit_code, r.stdout, r.stderr, started.elapsed().as_millis())),
                Err(e) => Err(e.to_string()),
            }
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
        ("本机工作区".to_string(), repo_dir_str, res)
    };

    pipeline.selected_repo_url = repo_url;
    pipeline.deploy.node_id = if node_id.is_empty() { "local".into() } else { node_id };
    pipeline.deploy.node_name = node_name;
    pipeline.deploy.work_dir = work_dir;
    pipeline.deploy.setup_cmd = setup_cmd;
    pipeline.deploy.deployed_at = now_iso();

    match exec_res {
        Ok((code, stdout, stderr, elapsed_ms)) => {
            let resolved_dir = stdout
                .lines()
                .rev()
                .find_map(|l| l.trim().strip_prefix("READX_DEPLOYED_DIR="))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or(deployed_path);
            pipeline.deploy.status = if code == 0 { "deployed".into() } else { "failed".into() };
            pipeline.deploy.deployed_path = resolved_dir;
            pipeline.deploy.exit_code = Some(code);
            pipeline.deploy.elapsed_ms = Some(elapsed_ms as u64);
            pipeline.deploy.stdout = stdout.chars().take(16_000).collect();
            pipeline.deploy.stderr = stderr.chars().take(8_000).collect();
            pipeline.updated_at = now_iso();
            save_pipeline(&state, &pipeline);
            Json(json!({ "ok": code == 0, "pipeline": pipeline })).into_response()
        }
        Err(err) => {
            pipeline.deploy.status = "failed".into();
            pipeline.deploy.exit_code = Some(-1);
            pipeline.deploy.stderr = err.clone();
            pipeline.updated_at = now_iso();
            save_pipeline(&state, &pipeline);
            Json(json!({ "ok": false, "error": err, "pipeline": pipeline })).into_response()
        }
    }
}

/// POST /v1/reproduction/{key}/run-demo — 在服务器上执行 Demo 命令、抓取实测数值并与论文数值对比
pub async fn pipeline_run_demo(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut pipeline = load_pipeline(&state, &key);
    let demo_id = body
        .get("demoId")
        .and_then(|v| v.as_str())
        .unwrap_or("custom")
        .to_string();
    let demo_name = body
        .get("demoName")
        .and_then(|v| v.as_str())
        .unwrap_or("Demo 运行")
        .trim()
        .to_string();
    let command = body
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if command.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "Demo 运行命令不能为空").into_response();
    }

    let node_id = body
        .get("nodeId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&pipeline.deploy.node_id)
        .to_string();
    let deployed_path = body
        .get("deployedPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&pipeline.deploy.deployed_path)
        .to_string();
    if deployed_path.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请先将仓库部署到服务器或指定部署目录").into_response();
    }

    let timeout_secs = body
        .get("timeoutSecs")
        .and_then(|v| v.as_u64())
        .unwrap_or(180)
        .clamp(15, 600);

    let node_opt = if node_id == "local" || node_id.is_empty() {
        None
    } else {
        load_compute_node(&state, &node_id)
    };
    if node_id != "local" && !node_id.is_empty() && node_opt.is_none() {
        return api_err(StatusCode::NOT_FOUND, "所选 SSH 算力服务器不存在").into_response();
    }

    let (node_name, exec_res) = if let Some(node) = node_opt {
        let dir_expr = if let Some(rest) = deployed_path.strip_prefix("~/") {
            format!("$HOME/{}", shell_single_quote(rest))
        } else if deployed_path == "~" {
            "$HOME".to_string()
        } else {
            shell_single_quote(&deployed_path)
        };
        let remote_script = format!("cd {dir_expr} && {{ {command}; }}");
        let n_name = node.name.clone();
        let res = match tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            tokio::task::spawn_blocking(move || run_ssh_command(&node, &remote_script)),
        )
        .await
        {
            Ok(Ok(inner)) => inner,
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err(format!("SSH Demo 执行超时（>{timeout_secs}s）")),
        };
        (n_name, res)
    } else {
        // 校验本机 deployedPath 必须严格位于 repro-workspaces 目录之下，防止任意目录越权执行
        let local_root = state.cfg.data_root.join("repro-workspaces");
        let _ = std::fs::create_dir_all(&local_root);
        let canon_root = std::fs::canonicalize(&local_root).unwrap_or(local_root);
        let work_path = match std::fs::canonicalize(std::path::PathBuf::from(&deployed_path)) {
            Ok(p) if p.starts_with(&canon_root) => p,
            Ok(_) => {
                return api_err(
                    StatusCode::FORBIDDEN,
                    "安全限制：本机 Demo 工作目录必须位于 ReadX repro-workspaces 目录内",
                )
                .into_response();
            }
            Err(_) => {
                return api_err(StatusCode::BAD_REQUEST, "本机部署目录不存在，请先重新部署").into_response();
            }
        };
        let cmd_c = command.clone();
        let res = tokio::task::spawn_blocking(move || {
            let started = std::time::Instant::now();
            match readx_lab::run_workspace_terminal_with_timeout(&work_path, &cmd_c, Duration::from_secs(timeout_secs)) {
                Ok(r) => Ok((r.exit_code, r.stdout, r.stderr, started.elapsed().as_millis())),
                Err(e) => Err(e.to_string()),
            }
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
        ("本机工作区".to_string(), res)
    };

    let (exit_code, stdout, stderr, elapsed_ms) = match exec_res {
        Ok(t) => t,
        Err(e) => (-1, String::new(), e, 0),
    };

    let combined_log = format!("{stdout}\n{stderr}");
    let measured = extract_metrics_from_text_regex(&combined_log, None);
    let comparisons = compare_paper_and_measured(&pipeline.paper_metrics, &measured);

    let record = DemoRunRecord {
        id: format!("run-{}", &Uuid::new_v4().simple().to_string()[..10]),
        demo_id,
        demo_name,
        command,
        node_id: if node_id.is_empty() { "local".into() } else { node_id },
        node_name,
        exit_code,
        elapsed_ms: elapsed_ms as u64,
        stdout: stdout.chars().take(20_000).collect(),
        stderr: stderr.chars().take(10_000).collect(),
        measured_metrics: measured,
        comparisons,
        ran_at: now_iso(),
    };

    pipeline.runs.insert(0, record.clone());
    pipeline.runs.truncate(20);
    pipeline.updated_at = now_iso();
    save_pipeline(&state, &pipeline);

    Json(json!({ "ok": exit_code == 0, "run": record, "pipeline": pipeline })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_github_repos_dedups_and_skips_non_repo_paths() {
        let pages = vec![
            (1, "Code is available at https://github.com/NVlabs/instant-ngp.git and https://github.com/topics/nerf.".into()),
            (4, "Mirror: https://github.com/NVlabs/instant-ngp, see also https://github.com/facebookresearch/sam2).".into()),
        ];
        let repos = extract_github_repos_from_pages(&pages);
        assert_eq!(repos.len(), 2);
        assert_eq!(repos[0].0, "https://github.com/NVlabs/instant-ngp");
        assert_eq!(repos[0].3, Some(1));
        assert_eq!(repos[1].0, "https://github.com/facebookresearch/sam2");
        assert_eq!(repos[1].3, Some(4));
    }

    #[test]
    fn parse_readme_extracts_setup_and_demo_commands() {
        let readme = r#"
# Demo
```bash
conda create -n demo python=3.10
pip install -r requirements.txt
python demo.py --input assets/sample.png
python eval.py --dataset cbct
```
"#;
        let (setup, demos) = parse_readme_commands(readme, &["requirements.txt".into()]);
        assert!(setup.contains("pip install -r requirements.txt"));
        assert_eq!(demos.len(), 2);
        assert!(demos[0].command.contains("python demo.py"));
        assert!(demos[1].command.contains("python eval.py"));
    }

    #[test]
    fn compare_paper_and_measured_computes_deltas_and_verdicts() {
        let paper = vec![
            PaperMetricClaim {
                id: "1".into(),
                metric: "PSNR".into(),
                dataset: "CBCT".into(),
                value: 34.80,
                unit: "dB".into(),
                page: Some(6),
                higher_is_better: true,
            },
            PaperMetricClaim {
                id: "2".into(),
                metric: "SSIM".into(),
                dataset: "CBCT".into(),
                value: 0.942,
                unit: "".into(),
                page: Some(6),
                higher_is_better: true,
            },
            PaperMetricClaim {
                id: "3".into(),
                metric: "FID".into(),
                dataset: "CBCT".into(),
                value: 12.0,
                unit: "".into(),
                page: Some(7),
                higher_is_better: false,
            },
        ];
        let log = "Eval done -> PSNR: 34.65 dB, SSIM = 0.938, FID: 18.5, LPIPS: 0.091";
        let measured = extract_metrics_from_text_regex(log, None);
        let cmp = compare_paper_and_measured(&paper, &measured);
        assert_eq!(cmp[0].verdict, "matched"); // 34.65 vs 34.80 (-0.43%)
        assert_eq!(cmp[1].verdict, "matched"); // 0.938 vs 0.942 (-0.004)
        assert_eq!(cmp[2].verdict, "mismatch"); // 18.5 vs 12.0 (+54%)
        assert!(cmp.iter().any(|c| c.metric.eq_ignore_ascii_case("LPIPS") && c.verdict == "extra"));
    }
}
