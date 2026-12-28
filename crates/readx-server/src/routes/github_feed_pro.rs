//! GitHub 刷刷进阶能力（Pro 模块）：
//! 1. GET  /v1/github/inspect        — 零 Clone 复现环境体检（Trees API + 依赖扫描 + 关键源码清单）
//! 2. GET  /v1/github/file           — 零 Clone 关键代码文件在线预览（安全路径 + 64KB 截断 + TTL 缓存）
//! 3. POST /v1/github/library-match  — 瀑布流仓库与本地 ReadX 书库论文双向关联匹配
//! 4. GET  /v1/github/for-you        — 基于近期阅读日历与书库主题的「为你推荐」频道
//! 5. GET/PUT /v1/github/state       — 持久化已读仓库、收藏标签/个人短评、Star 历史增速快照
//! 6. POST /v1/github/compare-ai     — 对比篮 2~4 个同类仓库的 AI 核心差异横向对比

use crate::routes::ai::load_cfg;
use crate::routes::github_feed::{
    enrich_items_with_readme_covers, is_valid_gh_seg, map_repo_item, resolve_github_token,
    send_github_get,
};
use crate::state::AppState;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use readx_ai::{is_config_ready, ChatMessage};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const PRO_STATE_KEY: &str = "github.feed.pro_state.v1";
const INSPECT_CACHE_TTL: Duration = Duration::from_secs(900);
const FILE_CACHE_TTL: Duration = Duration::from_secs(900);
const FOR_YOU_CACHE_TTL: Duration = Duration::from_secs(600);
const MAX_TREE_BYTES: usize = 4 * 1024 * 1024;
const MAX_FOR_YOU_BYTES: usize = 2 * 1024 * 1024;
const MAX_PRO_STATE_BYTES: usize = 256 * 1024;
const MAX_SEEN_IDS: usize = 800;
const MAX_SAVED_META_ENTRIES: usize = 500;
const MAX_SAVED_TAGS: usize = 12;
const MAX_SAVED_TAG_LEN: usize = 32;
const MAX_SAVED_NOTE_LEN: usize = 500;
const MAX_STAR_HISTORY_ENTRIES: usize = 600;
const MAX_STATE_KEY_LEN: usize = 64;

fn inspect_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn for_you_cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_insert_bounded(
    map: &mut HashMap<String, (Instant, Value)>,
    key: String,
    val: Value,
    ttl: Duration,
    max_entries: usize,
) {
    let now = Instant::now();
    map.retain(|_, (ts, _)| now.saturating_duration_since(*ts) < ttl);
    if !map.contains_key(&key) && map.len() >= max_entries && max_entries > 0 {
        let to_evict = (map.len() - max_entries) + 1;
        let mut ages: Vec<(String, Instant)> = map
            .iter()
            .map(|(k, (ts, _))| (k.clone(), *ts))
            .collect();
        ages.sort_by_key(|(_, ts)| *ts);
        for (old_k, _) in ages.into_iter().take(to_evict) {
            map.remove(&old_k);
        }
    }
    map.insert(key, (now, val));
}

fn is_valid_branch(b: &str) -> bool {
    if b.is_empty() || b.len() > 128 || b.starts_with('/') || b.ends_with('/') || b.contains("..") {
        return false;
    }
    if b.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..") {
        return false;
    }
    b.chars()
        .all(|c| !c.is_control() && !c.is_whitespace() && !matches!(c, '?' | '#' | '%' | '\\'))
}

async fn resolve_github_token_async(state: &Arc<AppState>) -> Option<String> {
    let st = state.clone();
    tokio::task::spawn_blocking(move || resolve_github_token(&st))
        .await
        .ok()
        .flatten()
}

async fn read_response_bytes_capped(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<(Vec<u8>, bool), String> {
    let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
    let mut exceeded = false;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if chunk.is_empty() {
            continue;
        }
        let remain = max_bytes.saturating_sub(buf.len());
        if remain == 0 {
            exceeded = true;
            break;
        }
        if chunk.len() <= remain {
            buf.extend_from_slice(&chunk);
        } else {
            buf.extend_from_slice(&chunk[..remain]);
            exceeded = true;
            break;
        }
    }
    Ok((buf, exceeded))
}

fn strip_trailing_incomplete_utf8(mut slice: &[u8]) -> &[u8] {
    let len = slice.len();
    if len == 0 {
        return slice;
    }
    let scan_start = len.saturating_sub(4);
    if let Some(rel) = slice[scan_start..].iter().rposition(|&b| (b & 0xC0) != 0x80) {
        let lead_idx = scan_start + rel;
        let lead = slice[lead_idx];
        let expected_len = if lead < 0x80 {
            1
        } else if (lead & 0xE0) == 0xC0 {
            2
        } else if (lead & 0xF0) == 0xE0 {
            3
        } else if (lead & 0xF8) == 0xF0 {
            4
        } else {
            0
        };
        if expected_len > 0 && len - lead_idx < expected_len {
            slice = &slice[..lead_idx];
        }
    } else {
        while let Some(&last) = slice.last() {
            if (last & 0xC0) == 0x80 {
                slice = &slice[..slice.len() - 1];
            } else {
                break;
            }
        }
    }
    slice
}

fn decode_utf8_capped(bytes: &[u8], max_bytes: usize, stream_exceeded: bool) -> (String, bool) {
    let truncated = stream_exceeded || bytes.len() > max_bytes;
    let mut slice = &bytes[..bytes.len().min(max_bytes)];
    if truncated {
        slice = strip_trailing_incomplete_utf8(slice);
    }
    (String::from_utf8_lossy(slice).into_owned(), truncated)
}

fn is_safe_repo_path(path: &str) -> bool {
    let p = path.trim();
    if p.is_empty() || p.len() > 240 || p.starts_with('/') || p.contains('\\') || p.contains("..") {
        return false;
    }
    p.chars()
        .all(|c| !c.is_control() && c != '?' && c != '#' && c != '%' && c != ' ')
}

fn guess_file_language(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".py") {
        "python"
    } else if lower.ends_with(".rs") {
        "rust"
    } else if lower.ends_with(".cu") || lower.ends_with(".cuh") {
        "cuda"
    } else if lower.ends_with(".cpp") || lower.ends_with(".cc") || lower.ends_with(".hpp") || lower.ends_with(".h") {
        "cpp"
    } else if lower.ends_with(".ts") || lower.ends_with(".tsx") {
        "typescript"
    } else if lower.ends_with(".js") || lower.ends_with(".jsx") {
        "javascript"
    } else if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        "yaml"
    } else if lower.ends_with(".toml") {
        "toml"
    } else if lower.ends_with(".json") {
        "json"
    } else if lower.ends_with(".sh") {
        "bash"
    } else if lower.ends_with("dockerfile") {
        "dockerfile"
    } else {
        "text"
    }
}

fn is_code_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".py", ".rs", ".cpp", ".cc", ".c", ".h", ".hpp", ".cu", ".cuh", ".ts", ".tsx", ".js",
        ".jsx", ".go", ".java", ".kt", ".swift", ".m", ".jl", ".ipynb", ".sh",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

fn key_file_priority(path: &str) -> Option<(u8, &'static str)> {
    let lower = path.to_ascii_lowercase();
    let depth = path.matches('/').count();
    let base = lower.rsplit('/').next().unwrap_or(&lower);

    if depth == 0 && base == "requirements.txt" {
        return Some((1, "依赖"));
    }
    if depth == 0 && matches!(base, "pyproject.toml" | "environment.yml" | "environment.yaml") {
        return Some((2, "环境"));
    }
    if depth <= 1 && matches!(base, "dockerfile" | "docker-compose.yml" | "docker-compose.yaml") {
        return Some((3, "容器"));
    }
    if depth == 0 && matches!(base, "setup.py" | "cargo.toml" | "package.json") {
        return Some((4, "构建"));
    }
    if depth <= 2 && matches!(base, "train.py" | "main.py" | "run.py" | "demo.py" | "app.py" | "infer.py" | "inference.py" | "eval.py" | "test.py") {
        return Some((5, "入口"));
    }
    if depth <= 2 && (base.contains("model") || base.contains("network") || base.contains("loss") || base.contains("pipeline")) && base.ends_with(".py") {
        return Some((6, "核心"));
    }
    if depth <= 2 && (lower.starts_with("configs/") || lower.starts_with("config/")) && (base.ends_with(".yaml") || base.ends_with(".yml")) {
        return Some((7, "配置"));
    }
    if depth <= 2 && matches!(base, "lib.rs" | "main.rs") {
        return Some((6, "核心"));
    }
    None
}

async fn fetch_raw_file(
    owner: &str,
    repo: &str,
    branch: &str,
    path: &str,
    max_bytes: usize,
    token: Option<&str>,
) -> Option<(String, bool)> {
    let url = format!("https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{path}");
    let used_proxy = if crate::http_client::is_proxy_cooled_down() {
        None
    } else {
        crate::http_client::detect_system_proxy()
    };
    let build = |client: reqwest::Client| {
        let mut req = client.get(&url);
        if let Some(t) = token.filter(|t| !t.is_empty()) {
            req = req.bearer_auth(t);
        }
        req
    };
    let client =
        crate::http_client::public_client(Duration::from_secs(12), concat!("ReadX-GitHub-Feed/", env!("CARGO_PKG_VERSION")));
    let resp = match build(client).send().await {
        Ok(r) => r,
        Err(_) if used_proxy.is_some() => {
            crate::http_client::mark_proxy_failed();
            let direct = crate::http_client::direct_client(
                Duration::from_secs(12),
                concat!("ReadX-GitHub-Feed/", env!("CARGO_PKG_VERSION")),
            );
            build(direct).send().await.ok()?
        }
        Err(_) => return None,
    };
    if !resp.status().is_success() {
        return None;
    }
    let (bytes, exceeded) = read_response_bytes_capped(resp, max_bytes).await.ok()?;
    Some(decode_utf8_capped(&bytes, max_bytes, exceeded))
}

// ============================================================================
// 1. GET /v1/github/inspect — 零 Clone 复现环境体检 + 关键文件树
// ============================================================================

#[derive(Deserialize)]
pub struct InspectQuery {
    pub owner: String,
    pub repo: String,
    #[serde(default)]
    pub branch: String,
}

pub async fn github_inspect_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<InspectQuery>,
) -> impl IntoResponse {
    let owner = q.owner.trim();
    let repo = q.repo.trim();
    if !is_valid_gh_seg(owner) || !is_valid_gh_seg(repo) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "无效的 owner 或 repo" })));
    }
    let branch_was_default = q.branch.is_empty();
    let mut branch = if branch_was_default {
        "main".to_string()
    } else {
        if !is_valid_branch(&q.branch) {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "无效的分支名称" })));
        }
        q.branch.clone()
    };
    let owner_low = owner.to_ascii_lowercase();
    let repo_low = repo.to_ascii_lowercase();
    let requested_cache_key = format!("{owner_low}/{repo_low}/{branch}");

    if let Ok(guard) = inspect_cache().lock() {
        if let Some((ts, cached)) = guard.get(&requested_cache_key) {
            if ts.elapsed() < INSPECT_CACHE_TTL {
                return (StatusCode::OK, Json(cached.clone()));
            }
        }
    }

    let tok = resolve_github_token_async(&state).await;
    let tree_url = format!("https://api.github.com/repos/{owner}/{repo}/git/trees/{branch}?recursive=1");
    let mut tree_res = send_github_get(&tree_url, tok.as_deref()).await;

    // 默认分支 main 返回 404 时，自动回退探测 master 分支
    if branch_was_default {
        if let Ok(ref r) = tree_res {
            if r.status() == StatusCode::NOT_FOUND {
                let fallback_branch = "master";
                let fallback_url = format!(
                    "https://api.github.com/repos/{owner}/{repo}/git/trees/{fallback_branch}?recursive=1"
                );
                let retry_res = send_github_get(&fallback_url, tok.as_deref()).await;
                if matches!(&retry_res, Ok(rr) if rr.status().is_success()) {
                    branch = fallback_branch.to_string();
                }
                tree_res = retry_res;
            }
        }
    }

    let mut tree_json = Value::Null;
    let mut tree_ok = false;
    let mut rate_limited = false;
    let mut rate_limit_hint: Option<String> = None;
    let mut tree_error_reason: Option<String> = None;

    match tree_res {
        Ok(r) if r.status().is_success() => {
            match read_response_bytes_capped(r, MAX_TREE_BYTES).await {
                Ok((_, true)) => {
                    tree_error_reason = Some("仓库目录树体积超过 4MB 上限，已跳过扫描".to_string());
                }
                Ok((bytes, false)) => match serde_json::from_slice::<Value>(&bytes) {
                    Ok(val) => {
                        tree_json = val;
                        tree_ok = true;
                    }
                    Err(_) => {
                        tree_error_reason = Some("GitHub 目录树响应解析失败".to_string());
                    }
                },
                Err(e) => {
                    tree_error_reason = Some(format!("读取 GitHub 目录树失败: {e}"));
                }
            }
        }
        Ok(r) if matches!(r.status(), StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS) => {
            rate_limited = true;
            let code = r.status().as_u16();
            let hint = format!(
                "GitHub API 触发速率限制 (HTTP {code})，建议配置 GitHub Token 或稍后重试"
            );
            tree_error_reason = Some(hint.clone());
            rate_limit_hint = Some(hint);
        }
        Ok(r) => {
            tree_error_reason = Some(format!(
                "GitHub 目录树接口返回 HTTP {}（分支不存在或仓库不可访问）",
                r.status().as_u16()
            ));
        }
        Err(e) => {
            tree_error_reason = Some(format!("GitHub 网络请求失败: {e}"));
        }
    }

    let entries = tree_json
        .get("tree")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut total_files = 0usize;
    let mut code_files = 0usize;
    let mut has_docker = false;
    let mut has_conda = false;
    let mut has_requirements = false;
    let mut has_pyproject = false;
    let mut has_setup_py = false;
    let mut has_cuda_ops = false;
    let mut has_notebooks = false;
    let mut has_weight_files = false;
    let mut has_configs = false;
    let mut has_tests = false;
    let mut manifest_paths: Vec<String> = Vec::new();
    let mut key_candidates: Vec<(u8, usize, String, &'static str, u64)> = Vec::new();

    for item in &entries {
        if item.get("type").and_then(|v| v.as_str()) != Some("blob") {
            continue;
        }
        let Some(path) = item.get("path").and_then(|v| v.as_str()) else {
            continue;
        };
        let size = item.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
        total_files += 1;
        let lower = path.to_ascii_lowercase();
        let base = lower.rsplit('/').next().unwrap_or(&lower);

        if is_code_file(path) {
            code_files += 1;
        }
        if matches!(base, "dockerfile" | "docker-compose.yml" | "docker-compose.yaml") {
            has_docker = true;
        }
        if matches!(base, "environment.yml" | "environment.yaml") {
            has_conda = true;
            if manifest_paths.len() < 3 {
                manifest_paths.push(path.to_string());
            }
        }
        if base == "requirements.txt" {
            has_requirements = true;
            if manifest_paths.len() < 3 {
                manifest_paths.push(path.to_string());
            }
        }
        if base == "pyproject.toml" {
            has_pyproject = true;
            if manifest_paths.len() < 3 {
                manifest_paths.push(path.to_string());
            }
        }
        if base == "setup.py" {
            has_setup_py = true;
        }
        if lower.ends_with(".cu") || lower.ends_with(".cuh") {
            has_cuda_ops = true;
        }
        if lower.ends_with(".ipynb") {
            has_notebooks = true;
        }
        if lower.ends_with(".safetensors")
            || lower.ends_with(".ckpt")
            || lower.ends_with(".pth")
            || lower.ends_with(".onnx")
            || lower.contains("checkpoints")
            || lower.contains("pretrained")
        {
            has_weight_files = true;
        }
        if lower.starts_with("configs/") || lower.starts_with("config/") {
            has_configs = true;
        }
        if lower.starts_with("tests/") || lower.starts_with("test/") || base.starts_with("test_") {
            has_tests = true;
        }

        if is_safe_repo_path(path) && size <= 120_000 {
            if let Some((prio, kind)) = key_file_priority(path) {
                key_candidates.push((prio, path.matches('/').count(), path.to_string(), kind, size));
            }
        }
    }

    // 读取前 2 个依赖清单（requirements.txt / pyproject.toml / environment.yml）探测框架与硬件门槛
    let mut dep_blob = String::new();
    if tree_ok {
        for mp in manifest_paths.iter().take(2) {
            if let Some((txt, _)) =
                fetch_raw_file(owner, repo, &branch, mp, 24 * 1024, tok.as_deref()).await
            {
                dep_blob.push_str(&txt);
                dep_blob.push('\n');
            }
        }
    }
    let dep_low = dep_blob.to_ascii_lowercase();

    let mut frameworks: Vec<String> = Vec::new();
    let checks: &[(&str, &str)] = &[
        ("torch", "PyTorch"),
        ("diffusers", "Diffusers"),
        ("transformers", "Transformers"),
        ("vllm", "vLLM"),
        ("tensorflow", "TensorFlow"),
        ("jax", "JAX"),
        ("timm", "timm"),
        ("monai", "MONAI"),
        ("nnunet", "nnU-Net"),
        ("lightning", "PyTorch Lightning"),
        ("deepspeed", "DeepSpeed"),
        ("accelerate", "Accelerate"),
        ("triton", "Triton"),
        ("flash-attn", "FlashAttention"),
        ("flash_attn", "FlashAttention"),
        ("xformers", "xFormers"),
        ("open3d", "Open3D"),
        ("nerfstudio", "Nerfstudio"),
        ("gsplat", "gsplat"),
        ("opencv", "OpenCV"),
    ];
    for (needle, label) in checks {
        if dep_low.contains(needle) && !frameworks.iter().any(|x| x == label) {
            frameworks.push((*label).to_string());
        }
    }
    if has_docker {
        frameworks.push("Docker".into());
    }
    if has_conda {
        frameworks.push("Conda".into());
    }
    if has_cuda_ops || dep_low.contains("nvcc") || dep_low.contains("cuda") || dep_low.contains("flash-attn") {
        if !frameworks.iter().any(|x| x == "CUDA") {
            frameworks.push("CUDA".into());
        }
    }

    // 探测是否有 PyTorch 版本要求
    static RE_TORCH_VER: OnceLock<Regex> = OnceLock::new();
    let re_torch = RE_TORCH_VER.get_or_init(|| {
        Regex::new(r"(?i)\btorch\s*([=<>!~]+\s*[0-9]+(?:\.[0-9]+)*)").unwrap()
    });
    let torch_spec = re_torch
        .captures(&dep_blob)
        .and_then(|c| c.get(1))
        .map(|m| format!("torch{}", m.as_str().replace(' ', "")));

    // 判断是否属于占位空壳仓库
    let (verdict, verdict_label, verdict_reason): (&str, &str, String) = if rate_limited {
        (
            "rate_limited",
            "API 速率受限",
            tree_error_reason
                .unwrap_or_else(|| "GitHub API 触发速率限制，建议配置 GitHub Token 或稍后重试".into()),
        )
    } else if !tree_ok {
        (
            "unknown",
            "目录未获取到",
            tree_error_reason.unwrap_or_else(|| "GitHub 目录树接口受限或分支名不匹配".into()),
        )
    } else if total_files == 0 {
        (
            "unknown",
            "目录未获取到",
            "GitHub 目录树为空或分支名不匹配".into(),
        )
    } else if code_files == 0 {
        (
            "shell",
            "疑似占位/纯文档仓",
            "未发现源码文件，可能是 Coming Soon 占位仓或资料列表".into(),
        )
    } else if code_files <= 2 && !has_requirements && !has_pyproject && !has_conda && !has_docker {
        (
            "minimal",
            "极简脚本仓",
            "仅含少量脚本且缺少依赖清单，复现需自行配置环境".into(),
        )
    } else if has_weight_files || has_docker || has_requirements || has_pyproject || has_conda {
        (
            "ready",
            "结构完整可复现",
            "包含真实源码与依赖/环境声明".into(),
        )
    } else {
        (
            "code_only",
            "有源码缺依赖清单",
            "含核心源码但缺少 requirements / environment 声明".into(),
        )
    };

    key_candidates.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
    let key_files: Vec<Value> = key_candidates
        .into_iter()
        .take(14)
        .map(|(_, _, path, kind, size)| {
            json!({
                "path": path,
                "kind": kind,
                "size": size,
                "language": guess_file_language(&path),
            })
        })
        .collect();

    let payload = json!({
        "owner": owner,
        "repo": repo,
        "branch": branch,
        "verdict": verdict,
        "verdictLabel": verdict_label,
        "verdictReason": verdict_reason,
        "rateLimited": rate_limited,
        "rateLimitHint": rate_limit_hint,
        "totalFiles": total_files,
        "codeFiles": code_files,
        "hasDocker": has_docker,
        "hasConda": has_conda,
        "hasRequirements": has_requirements,
        "hasPyproject": has_pyproject,
        "hasSetupPy": has_setup_py,
        "hasCudaOps": has_cuda_ops,
        "hasNotebooks": has_notebooks,
        "hasWeightFiles": has_weight_files,
        "hasConfigs": has_configs,
        "hasTests": has_tests,
        "torchSpec": torch_spec,
        "frameworks": frameworks,
        "keyFiles": key_files,
    });

    // 仅缓存成功的目录树体检结果，避免将限流/网络故障缓存 15 分钟
    if tree_ok {
        let resolved_cache_key = format!("{owner_low}/{repo_low}/{branch}");
        if let Ok(mut guard) = inspect_cache().lock() {
            cache_insert_bounded(
                &mut guard,
                requested_cache_key.clone(),
                payload.clone(),
                INSPECT_CACHE_TTL,
                80,
            );
            if resolved_cache_key != requested_cache_key {
                cache_insert_bounded(
                    &mut guard,
                    resolved_cache_key,
                    payload.clone(),
                    INSPECT_CACHE_TTL,
                    80,
                );
            }
        }
    }
    (StatusCode::OK, Json(payload))
}

// ============================================================================
// 2. GET /v1/github/file — 零 Clone 关键文件在线预览
// ============================================================================

#[derive(Deserialize)]
pub struct FilePreviewQuery {
    pub owner: String,
    pub repo: String,
    #[serde(default)]
    pub branch: String,
    pub path: String,
}

pub async fn github_file_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<FilePreviewQuery>,
) -> impl IntoResponse {
    let owner = q.owner.trim();
    let repo = q.repo.trim();
    let path = q.path.trim();
    if !is_valid_gh_seg(owner) || !is_valid_gh_seg(repo) || !is_safe_repo_path(path) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "非法仓库或文件路径" })));
    }
    let branch = if q.branch.is_empty() {
        "main"
    } else {
        if !is_valid_branch(&q.branch) {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "无效的分支名称" })));
        }
        q.branch.as_str()
    };
    let cache_key = format!(
        "{}/{}/{}/{}",
        owner.to_ascii_lowercase(),
        repo.to_ascii_lowercase(),
        branch,
        path
    );

    if let Ok(guard) = file_cache().lock() {
        if let Some((ts, cached)) = guard.get(&cache_key) {
            if ts.elapsed() < FILE_CACHE_TTL {
                return (StatusCode::OK, Json(cached.clone()));
            }
        }
    }

    const MAX_PREVIEW_BYTES: usize = 64 * 1024;
    let tok = resolve_github_token_async(&state).await;
    let Some((safe_text, truncated)) =
        fetch_raw_file(owner, repo, branch, path, MAX_PREVIEW_BYTES, tok.as_deref()).await
    else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未能读取该文件内容" })));
    };
    let payload = json!({
        "path": path,
        "branch": branch,
        "language": guess_file_language(path),
        "content": safe_text,
        "truncated": truncated,
    });
    if let Ok(mut guard) = file_cache().lock() {
        cache_insert_bounded(&mut guard, cache_key, payload.clone(), FILE_CACHE_TTL, 100);
    }
    (StatusCode::OK, Json(payload))
}

// ============================================================================
// 3. POST /v1/github/library-match — 瀑布流仓库与本地书库论文双向匹配
// ============================================================================

#[derive(Deserialize)]
pub struct LibraryMatchBody {
    pub repos: Vec<LibraryMatchRepoInput>,
}

#[derive(Deserialize)]
pub struct LibraryMatchRepoInput {
    pub id: u64,
    #[serde(rename = "fullName", default)]
    pub full_name: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(rename = "htmlUrl", default)]
    pub html_url: String,
    #[serde(default)]
    pub homepage: String,
}

fn tokenize_alnum(s: &str) -> Vec<String> {
    s.to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 3)
        .filter(|w| {
            !matches!(
                *w,
                "the" | "and" | "or" | "not" | "for" | "with" | "from" | "via" | "using"
                    | "based" | "official" | "code" | "implementation" | "pytorch" | "paper"
                    | "github" | "com" | "https" | "http" | "www" | "model" | "models" | "deep"
                    | "learning" | "neural" | "network" | "networks" | "image" | "images"
                    | "method" | "framework"
            )
        })
        .map(String::from)
        .collect()
}

pub async fn github_library_match_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<LibraryMatchBody>,
) -> impl IntoResponse {
    if body.repos.is_empty() {
        return (StatusCode::OK, Json(json!({ "matches": {} })));
    }
    let repos: Vec<LibraryMatchRepoInput> = body.repos.into_iter().take(60).collect();
    let st = state.clone();

    let matches = tokio::task::spawn_blocking(move || {
        let conn_owned = st.open_read_conn().ok();
        let conn_guard = if conn_owned.is_none() {
            st.db_lock().ok()
        } else {
            None
        };
        let Some(conn) = conn_owned.as_ref().or_else(|| conn_guard.as_deref()) else {
            return HashMap::<String, Value>::new();
        };

        let mut docs: Vec<(String, String, String, Option<i64>, String, String, bool, bool)> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT d.id, d.key, d.title, d.year, d.doi, d.url,
                    EXISTS(SELECT 1 FROM readings r WHERE r.document_id = d.id) AS has_reading,
                    EXISTS(SELECT 1 FROM annotations a WHERE a.document_id = d.id) AS has_ann
             FROM documents d
             ORDER BY d.updated_at DESC
             LIMIT 600",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, bool>(6)?,
                    r.get::<_, bool>(7)?,
                ))
            }) {
                docs.extend(rows.flatten());
            }
        }

        if docs.is_empty() {
            return HashMap::new();
        }

        static RE_ARXIV: OnceLock<Regex> = OnceLock::new();
        let re_arxiv = RE_ARXIV.get_or_init(|| Regex::new(r"\b([0-9]{4}\.[0-9]{4,5})\b").unwrap());

        // 预索引 arXiv ID 与分词
        let mut by_arxiv: HashMap<String, usize> = HashMap::new();
        let mut doc_tokens: Vec<HashSet<String>> = Vec::with_capacity(docs.len());
        let mut doc_urls_low: Vec<String> = Vec::with_capacity(docs.len());

        for (idx, (_, key, title, _, doi, url, _, _)) in docs.iter().enumerate() {
            for field in [key.as_str(), doi.as_str(), url.as_str(), title.as_str()] {
                if let Some(cap) = re_arxiv.captures(field) {
                    by_arxiv.entry(cap[1].to_string()).or_insert(idx);
                }
            }
            doc_tokens.push(tokenize_alnum(title).into_iter().collect());
            doc_urls_low.push(format!("{} {}", url.to_ascii_lowercase(), key.to_ascii_lowercase()));
        }

        let mut out = HashMap::<String, Value>::new();
        for repo in &repos {
            let mut matched_idx: Option<(usize, &'static str)> = None;
            let repo_blob = format!("{} {} {} {}", repo.name, repo.description, repo.homepage, repo.html_url);

            // 1) 优先精确匹配 arXiv ID
            for cap in re_arxiv.captures_iter(&repo_blob) {
                if let Some(&idx) = by_arxiv.get(&cap[1]) {
                    matched_idx = Some((idx, "arxiv"));
                    break;
                }
            }

            // 2) 其次匹配仓库名/全名直接出现在书库 URL 或标题中
            if matched_idx.is_none() {
                let full_low = repo.full_name.to_ascii_lowercase();
                let name_low = repo.name.to_ascii_lowercase();
                if !full_low.is_empty() {
                    for (idx, u) in doc_urls_low.iter().enumerate() {
                        if u.contains(&full_low) {
                            matched_idx = Some((idx, "url"));
                            break;
                        }
                    }
                }
                if matched_idx.is_none() && name_low.len() >= 5 {
                    let repo_toks: HashSet<String> = tokenize_alnum(&format!("{} {}", repo.name, repo.description))
                        .into_iter()
                        .collect();
                    if repo_toks.len() >= 2 {
                        let mut best_score = 0.0f64;
                        let mut best_idx = None;
                        for (idx, dtoks) in doc_tokens.iter().enumerate() {
                            if dtoks.len() < 2 {
                                continue;
                            }
                            let inter = repo_toks.intersection(dtoks).count();
                            if inter >= 3 {
                                let score = inter as f64 / (dtoks.len().min(repo_toks.len()) as f64);
                                if score >= 0.65 && score > best_score {
                                    best_score = score;
                                    best_idx = Some(idx);
                                }
                            }
                        }
                        if let Some(idx) = best_idx {
                            matched_idx = Some((idx, "topic"));
                        }
                    }
                }
            }

            if let Some((idx, reason)) = matched_idx {
                let (doc_id, doc_key, title, year, _, _, has_reading, has_ann) = &docs[idx];
                out.insert(
                    repo.id.to_string(),
                    json!({
                        "docId": doc_id,
                        "docKey": doc_key,
                        "title": title,
                        "year": year,
                        "hasReading": has_reading,
                        "hasAnnotation": has_ann,
                        "matchReason": reason,
                    }),
                );
            }
        }
        out
    })
    .await
    .unwrap_or_default();

    (StatusCode::OK, Json(json!({ "matches": matches })))
}

// ============================================================================
// 4. GET /v1/github/for-you — 基于近期阅读与书库主题的「为你推荐」
// ============================================================================

fn deserialize_bool_flexible<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct FlexibleBoolVisitor;

    impl<'de> serde::de::Visitor<'de> for FlexibleBoolVisitor {
        type Value = bool;

        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("a boolean or boolean-like string/integer")
        }

        fn visit_bool<E>(self, v: bool) -> Result<bool, E> {
            Ok(v)
        }

        fn visit_i64<E>(self, v: i64) -> Result<bool, E> {
            Ok(v != 0)
        }

        fn visit_u64<E>(self, v: u64) -> Result<bool, E> {
            Ok(v != 0)
        }

        fn visit_str<E>(self, v: &str) -> Result<bool, E>
        where
            E: serde::de::Error,
        {
            match v.trim().to_ascii_lowercase().as_str() {
                "1" | "true" | "yes" | "on" => Ok(true),
                "" | "0" | "false" | "no" | "off" => Ok(false),
                other => Err(E::custom(format!("invalid boolean value: {other}"))),
            }
        }

        fn visit_none<E>(self) -> Result<bool, E> {
            Ok(false)
        }

        fn visit_unit<E>(self) -> Result<bool, E> {
            Ok(false)
        }

        fn visit_some<D2>(self, deserializer: D2) -> Result<bool, D2::Error>
        where
            D2: serde::Deserializer<'de>,
        {
            deserializer.deserialize_any(self)
        }
    }

    deserializer.deserialize_any(FlexibleBoolVisitor)
}

#[derive(Deserialize)]
pub struct ForYouQuery {
    #[serde(default = "default_page")]
    pub page: u32,
    #[serde(default, deserialize_with = "deserialize_bool_flexible")]
    pub refresh: bool,
}

fn default_page() -> u32 {
    1
}

pub async fn github_for_you_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<ForYouQuery>,
) -> impl IntoResponse {
    let page = q.page.clamp(1, 5);
    let st = state.clone();

    // 从本地近期阅读记录与书库标题提取高频研究关键词
    let derived_topics: Vec<String> = tokio::task::spawn_blocking(move || {
        let conn_owned = st.open_read_conn().ok();
        let conn_guard = if conn_owned.is_none() {
            st.db_lock().ok()
        } else {
            None
        };
        let Some(conn) = conn_owned.as_ref().or_else(|| conn_guard.as_deref()) else {
            return Vec::new();
        };

        let mut titles: Vec<String> = Vec::new();
        // 优先取近期精读/批注过的论文，其次取最近更新的论文
        if let Ok(mut stmt) = conn.prepare(
            "SELECT d.title FROM documents d
             LEFT JOIN readings r ON r.document_id = d.id
             ORDER BY COALESCE(NULLIF(r.updated_at, ''), d.updated_at) DESC
             LIMIT 40",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                titles.extend(rows.flatten());
            }
        }

        let mut freq: HashMap<String, usize> = HashMap::new();
        for t in &titles {
            let mut seen_in_doc = HashSet::new();
            for tok in tokenize_alnum(t) {
                if tok.len() >= 3 && tok.len() <= 24 && !tok.chars().all(|c| c.is_ascii_digit()) {
                    if seen_in_doc.insert(tok.clone()) {
                        *freq.entry(tok).or_insert(0) += 1;
                    }
                }
            }
        }
        let mut ranked: Vec<(String, usize)> = freq.into_iter().collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then(b.0.len().cmp(&a.0.len())));
        ranked.into_iter().take(4).map(|(k, _)| k).collect()
    })
    .await
    .unwrap_or_default();

    let topics = if derived_topics.is_empty() {
        vec!["llm".into(), "agent".into(), "vision".into()]
    } else {
        derived_topics
    };

    let query_expr = format!("({}) stars:>15", topics.join(" OR "));
    let cache_key = format!("p{page}:{}", topics.join(","));
    if !q.refresh {
        if let Ok(guard) = for_you_cache().lock() {
            if let Some((ts, cached)) = guard.get(&cache_key) {
                if ts.elapsed() < FOR_YOU_CACHE_TTL {
                    return (StatusCode::OK, Json(cached.clone()));
                }
            }
        }
    }

    let tok = resolve_github_token_async(&state).await;
    let mut url = reqwest::Url::parse("https://api.github.com/search/repositories").unwrap();
    url.query_pairs_mut()
        .append_pair("q", &query_expr)
        .append_pair("sort", "updated")
        .append_pair("order", "desc")
        .append_pair("per_page", "20")
        .append_pair("page", &page.to_string());
    let mut items: Vec<Value> = Vec::new();
    let mut has_more = false;
    match send_github_get(url.as_str(), tok.as_deref()).await {
        Ok(resp) if resp.status().is_success() => {
            if let Ok((bytes, false)) = read_response_bytes_capped(resp, MAX_FOR_YOU_BYTES).await {
                if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                    let total = val.get("total_count").and_then(|v| v.as_u64()).unwrap_or(0);
                    if let Some(arr) = val.get("items").and_then(|v| v.as_array()) {
                        items = arr.iter().filter_map(map_repo_item).collect();
                    }
                    has_more = (page as u64) * 20 < total.min(100);
                }
            }
        }
        Ok(resp) => {
            let status = resp.status();
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("GitHub 推荐接口返回 {status}"), "derivedTopics": topics })),
            );
        }
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": e, "derivedTopics": topics })),
            );
        }
    }

    enrich_items_with_readme_covers(&mut items).await;

    let payload = json!({
        "items": items,
        "hasMore": has_more,
        "page": page,
        "derivedTopics": topics,
        "query": query_expr,
    });
    if let Ok(mut guard) = for_you_cache().lock() {
        cache_insert_bounded(&mut guard, cache_key, payload.clone(), FOR_YOU_CACHE_TTL, 30);
    }
    (StatusCode::OK, Json(payload))
}

// ============================================================================
// 5. GET / PUT /v1/github/state — 已读 / 收藏标签与备注 / Star 增速快照
// ============================================================================

fn default_pro_state() -> Value {
    json!({
        "seenIds": [],
        "savedMeta": {},
        "starHistory": {},
    })
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn as_valid_u64(v: &Value) -> Option<u64> {
    if let Some(n) = v.as_u64() {
        return Some(n);
    }
    v.as_f64()
        .filter(|f| f.is_finite() && *f >= 0.0 && *f <= (u64::MAX as f64))
        .map(|f| f as u64)
}

fn sanitize_pro_state(body: &Value) -> Result<Value, (StatusCode, &'static str)> {
    // 1. seenIds: 最多保留最近 800 条唯一有效数字 ID
    let seen_ids: Vec<u64> = body
        .get("seenIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            let mut seen = HashSet::new();
            let mut kept = Vec::new();
            for id in arr.iter().filter_map(|x| x.as_u64()).rev() {
                if seen.insert(id) {
                    kept.push(id);
                    if kept.len() >= MAX_SEEN_IDS {
                        break;
                    }
                }
            }
            kept.reverse();
            kept
        })
        .unwrap_or_default();

    // 2. savedMeta: 最多保留 500 条；每条 tags <= 12（单标签 <= 32 字符），note <= 500 字符
    let mut saved_meta = serde_json::Map::new();
    if let Some(obj) = body.get("savedMeta").and_then(|v| v.as_object()) {
        for (k, v) in obj.iter() {
            if saved_meta.len() >= MAX_SAVED_META_ENTRIES {
                break;
            }
            let key = k.trim();
            if key.is_empty() || key.len() > MAX_STATE_KEY_LEN {
                continue;
            }
            let Some(meta_obj) = v.as_object() else {
                continue;
            };
            let mut tags = Vec::new();
            let mut tag_seen = HashSet::new();
            if let Some(arr) = meta_obj.get("tags").and_then(|x| x.as_array()) {
                for raw_tag in arr.iter().filter_map(|x| x.as_str()) {
                    let trimmed = raw_tag.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let capped = truncate_chars(trimmed, MAX_SAVED_TAG_LEN);
                    if tag_seen.insert(capped.clone()) {
                        tags.push(capped);
                        if tags.len() >= MAX_SAVED_TAGS {
                            break;
                        }
                    }
                }
            }
            let note = meta_obj
                .get("note")
                .and_then(|x| x.as_str())
                .map(|s| truncate_chars(s, MAX_SAVED_NOTE_LEN))
                .unwrap_or_default();
            saved_meta.insert(key.to_string(), json!({ "tags": tags, "note": note }));
        }
    }

    // 3. starHistory: 仅保留合法数值条目，按 lastAt 降序保留最近更新的 600 条
    let mut star_entries: Vec<(String, u64, u64, u64, u64)> = Vec::new();
    if let Some(obj) = body.get("starHistory").and_then(|v| v.as_object()) {
        for (k, v) in obj.iter() {
            let key = k.trim();
            if key.is_empty() || key.len() > MAX_STATE_KEY_LEN {
                continue;
            }
            let Some(snap) = v.as_object() else {
                continue;
            };
            let (Some(first_stars), Some(first_at), Some(last_stars), Some(last_at)) = (
                snap.get("firstStars").and_then(as_valid_u64),
                snap.get("firstAt").and_then(as_valid_u64),
                snap.get("lastStars").and_then(as_valid_u64),
                snap.get("lastAt").and_then(as_valid_u64),
            ) else {
                continue;
            };
            star_entries.push((key.to_string(), first_stars, first_at, last_stars, last_at));
        }
    }
    star_entries.sort_by(|a, b| {
        b.4.cmp(&a.4)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| b.0.cmp(&a.0))
    });
    let mut star_history = serde_json::Map::new();
    for (key, first_stars, first_at, last_stars, last_at) in
        star_entries.into_iter().take(MAX_STAR_HISTORY_ENTRIES)
    {
        star_history.insert(
            key,
            json!({
                "firstStars": first_stars,
                "firstAt": first_at,
                "lastStars": last_stars,
                "lastAt": last_at,
            }),
        );
    }

    let next = json!({
        "seenIds": seen_ids,
        "savedMeta": Value::Object(saved_meta),
        "starHistory": Value::Object(star_history),
    });

    let serialized_len = serde_json::to_vec(&next).map(|b| b.len()).unwrap_or(usize::MAX);
    if serialized_len > MAX_PRO_STATE_BYTES {
        return Err((StatusCode::PAYLOAD_TOO_LARGE, "状态数据超过 256KB 上限"));
    }
    Ok(next)
}

pub async fn github_pro_state_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let st = state.clone();
    let val = tokio::task::spawn_blocking(move || {
        st.load_app_state_value(PRO_STATE_KEY)
            .ok()
            .flatten()
            .filter(|v| v.is_object())
            .unwrap_or_else(default_pro_state)
    })
    .await
    .unwrap_or_else(|_| default_pro_state());
    (StatusCode::OK, Json(val))
}

pub async fn github_pro_state_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let next = match sanitize_pro_state(&body) {
        Ok(v) => v,
        Err((status, msg)) => return (status, Json(json!({ "error": msg }))),
    };

    let st = state.clone();
    let next_for_save = next.clone();
    let save_res = tokio::task::spawn_blocking(move || {
        st.save_app_state_value(PRO_STATE_KEY, &next_for_save)
            .map_err(|e| e.to_string())
    })
    .await;

    match save_res {
        Ok(Ok(())) => (StatusCode::OK, Json(next)),
        Ok(Err(e)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("保存状态失败: {e}") })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("保存状态任务失败: {e}") })),
        ),
    }
}

// ============================================================================
// 6. POST /v1/github/compare-ai — 对比篮 2~4 个仓库的 AI 核心差异总结
// ============================================================================

#[derive(Deserialize)]
pub struct CompareAiBody {
    pub repos: Vec<Value>,
}

fn sanitize_prompt_field(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    for c in s.chars() {
        if c.is_control() {
            if matches!(c, '\n' | '\r' | '\t') && !out.is_empty() && !out.ends_with(' ') && count < max_chars {
                out.push(' ');
                count += 1;
            }
            continue;
        }
        if count >= max_chars {
            break;
        }
        out.push(c);
        count += 1;
    }
    out.trim().to_string()
}

pub async fn github_compare_ai_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CompareAiBody>,
) -> impl IntoResponse {
    if body.repos.len() < 2 || body.repos.len() > 4 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "请选择 2 到 4 个仓库进行横向对比" })),
        );
    }
    let st = state.clone();
    let Ok(cfg) = tokio::task::spawn_blocking(move || load_cfg(&st)).await else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "读取 AI 配置失败" })),
        );
    };
    if !is_config_ready(&cfg) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "尚未配置 AI 模型，请先在设置中完成 AI 配置后再使用智能差异对比" })),
        );
    }

    let summary_lines: Vec<String> = body
        .repos
        .iter()
        .enumerate()
        .map(|(idx, r)| {
            let full = sanitize_prompt_field(
                r.get("fullName").and_then(|v| v.as_str()).unwrap_or(""),
                120,
            );
            let desc = sanitize_prompt_field(
                r.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                400,
            );
            let lang = sanitize_prompt_field(
                r.get("language").and_then(|v| v.as_str()).unwrap_or(""),
                40,
            );
            let stars = r.get("stars").and_then(|v| v.as_u64()).unwrap_or(0);
            let license_raw = sanitize_prompt_field(
                r.get("license").and_then(|v| v.as_str()).unwrap_or("未声明"),
                60,
            );
            let license = if license_raw.is_empty() {
                "未声明".to_string()
            } else {
                license_raw
            };
            let fw_joined = r
                .get("frameworks")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let fw = sanitize_prompt_field(&fw_joined, 200);
            let verdict = sanitize_prompt_field(
                r.get("verdictLabel").and_then(|v| v.as_str()).unwrap_or(""),
                80,
            );
            format!(
                "{}. {} | ★{} | 语言:{} | 协议:{} | 体检:{} | 框架:[{}] | 简介:{}",
                idx + 1,
                full,
                stars,
                lang,
                license,
                verdict,
                fw,
                desc
            )
        })
        .collect();

    let prompt = format!(
        "请作为资深科研与工程架构师，横向对比以下 {} 个 GitHub 开源仓库，输出简洁的中文 Markdown 对比结论（总字数不超过 320 字）：\n\
         1. **核心路线差异**（各项目定位/技术栈区别）\n\
         2. **复现与工程门槛对比**\n\
         3. **选型建议**（做科研 Baseline 选哪个、做工程落地选哪个）\n\n仓库信息：\n{}",
        body.repos.len(),
        summary_lines.join("\n")
    );

    let messages = vec![
        ChatMessage {
            role: "system".into(),
            content: "你是严谨、凝练的开源技术与科研 Baseline 选型顾问，不编造未给出的指标。".into(),
        },
        ChatMessage {
            role: "user".into(),
            content: prompt,
        },
    ];

    match state.ai_client.chat(&cfg, &messages).await {
        Ok(text) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "markdown": text.content.trim() })),
        ),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": format!("AI 对比生成失败: {e}") })),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Uri;

    #[test]
    fn valid_gh_seg_rejects_dot_traversal() {
        assert!(is_valid_gh_seg("openai"));
        assert!(is_valid_gh_seg("pytorch.org"));
        assert!(is_valid_gh_seg("repo_name-1.2"));

        assert!(!is_valid_gh_seg(""));
        assert!(!is_valid_gh_seg("."));
        assert!(!is_valid_gh_seg(".."));
        assert!(!is_valid_gh_seg("foo..bar"));
        assert!(!is_valid_gh_seg("../etc"));
        assert!(!is_valid_gh_seg("a/b"));
    }

    #[test]
    fn valid_branch_allows_normal_and_rejects_injection() {
        assert!(is_valid_branch("main"));
        assert!(is_valid_branch("master"));
        assert!(is_valid_branch("feat/v2.0"));
        assert!(is_valid_branch("release/2026.12_rc-1"));

        assert!(!is_valid_branch(""));
        assert!(!is_valid_branch("."));
        assert!(!is_valid_branch(".."));
        assert!(!is_valid_branch("../main"));
        assert!(!is_valid_branch("feat/../../etc"));
        assert!(!is_valid_branch("feat/./v1"));
        assert!(!is_valid_branch("/main"));
        assert!(!is_valid_branch("main/"));
        assert!(!is_valid_branch("feat//v2"));
        assert!(!is_valid_branch("main?recursive=0"));
        assert!(!is_valid_branch("main#frag"));
        assert!(!is_valid_branch("feat%2f.."));
        assert!(!is_valid_branch("feat\\bar"));
        assert!(!is_valid_branch("main branch"));
        assert!(!is_valid_branch("main\nX-Injected: 1"));
        assert!(!is_valid_branch(&"a".repeat(129)));
    }

    #[test]
    fn for_you_query_parses_flexible_refresh_values() {
        let parse = |qs: &str| -> ForYouQuery {
            let uri: Uri = format!("/v1/github/for-you{qs}").parse().unwrap();
            Query::<ForYouQuery>::try_from_uri(&uri).unwrap().0
        };

        assert!(!parse("").refresh);
        assert_eq!(parse("").page, 1);
        assert!(parse("?refresh=1").refresh);
        assert!(parse("?refresh=true").refresh);
        assert!(parse("?refresh=TRUE").refresh);
        assert!(parse("?refresh=yes").refresh);
        assert!(!parse("?refresh=0").refresh);
        assert!(!parse("?refresh=false").refresh);
        assert!(!parse("?refresh=").refresh);
        assert_eq!(parse("?page=3&refresh=1").page, 3);
        assert!(parse("?page=3&refresh=1").refresh);
    }

    #[test]
    fn sanitize_pro_state_enforces_caps_and_keeps_recent_star_history() {
        let seen_ids: Vec<u64> = (1..=950).collect();
        let mut saved_meta = serde_json::Map::new();
        for i in 0..550 {
            if i == 0 {
                let tags: Vec<String> = (0..18)
                    .map(|t| format!("tag-{t}-{}", "x".repeat(40)))
                    .collect();
                saved_meta.insert(
                    format!("repo_{i}"),
                    json!({
                        "tags": tags,
                        "note": "n".repeat(650),
                        "extraGarbage": "ignored"
                    }),
                );
            } else {
                saved_meta.insert(
                    format!("repo_{i}"),
                    json!({
                        "tags": ["ok"],
                        "note": "short"
                    }),
                );
            }
        }

        let mut star_history = serde_json::Map::new();
        for i in 0..650u64 {
            star_history.insert(
                format!("r{i}"),
                json!({
                    "firstStars": 10,
                    "firstAt": 1000 + i,
                    "lastStars": 20 + i,
                    "lastAt": 2000 + i,
                }),
            );
        }
        // Invalid entry that must be filtered out
        star_history.insert(
            "bad_entry".into(),
            json!({
                "firstStars": "not-a-number",
                "firstAt": 9999999,
                "lastStars": 10,
                "lastAt": 9999999,
            }),
        );

        let sanitized = sanitize_pro_state(&json!({
            "seenIds": seen_ids,
            "savedMeta": saved_meta,
            "starHistory": star_history,
        }))
        .expect("should sanitize within 256KB");

        let out_seen = sanitized["seenIds"].as_array().unwrap();
        assert_eq!(out_seen.len(), MAX_SEEN_IDS);
        assert_eq!(out_seen.first().unwrap().as_u64(), Some(151));
        assert_eq!(out_seen.last().unwrap().as_u64(), Some(950));

        let out_meta = sanitized["savedMeta"].as_object().unwrap();
        assert_eq!(out_meta.len(), MAX_SAVED_META_ENTRIES);
        let sample = out_meta.get("repo_0").unwrap().as_object().unwrap();
        assert!(!sample.contains_key("extraGarbage"));
        let sample_tags = sample["tags"].as_array().unwrap();
        assert_eq!(sample_tags.len(), MAX_SAVED_TAGS);
        assert!(sample_tags
            .iter()
            .all(|t| t.as_str().unwrap().chars().count() <= MAX_SAVED_TAG_LEN));
        assert_eq!(
            sample["note"].as_str().unwrap().chars().count(),
            MAX_SAVED_NOTE_LEN
        );

        let out_stars = sanitized["starHistory"].as_object().unwrap();
        assert_eq!(out_stars.len(), MAX_STAR_HISTORY_ENTRIES);
        assert!(!out_stars.contains_key("bad_entry"));
        // Most recent (r649, lastAt=2649) kept; oldest (r0..r49) evicted
        assert!(out_stars.contains_key("r649"));
        assert!(out_stars.contains_key("r50"));
        assert!(!out_stars.contains_key("r0"));
        assert!(!out_stars.contains_key("r49"));

        // Payload exceeding 256KB even after per-field caps must be rejected with 413
        let mut huge_meta = serde_json::Map::new();
        for i in 0..500 {
            let tags: Vec<String> = (0..12).map(|t| format!("标{t:02}{}", "汉".repeat(29))).collect();
            huge_meta.insert(
                format!("repo_{i}"),
                json!({
                    "tags": tags,
                    "note": "中".repeat(500),
                }),
            );
        }
        let err = sanitize_pro_state(&json!({
            "seenIds": [],
            "savedMeta": huge_meta,
            "starHistory": {},
        }))
        .expect_err("oversized sanitized state should return 413");
        assert_eq!(err.0, StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[test]
    fn tokenize_alnum_filters_boolean_stopwords() {
        let toks = tokenize_alnum("Diffusion NOT Transformer AND Vision OR Retrieval");
        assert!(toks.contains(&"diffusion".to_string()));
        assert!(toks.contains(&"transformer".to_string()));
        assert!(toks.contains(&"vision".to_string()));
        assert!(toks.contains(&"retrieval".to_string()));
        assert!(!toks.contains(&"not".to_string()));
        assert!(!toks.contains(&"and".to_string()));
        assert!(!toks.contains(&"or".to_string()));
    }

    #[test]
    fn decode_utf8_capped_avoids_replacement_char_on_multibyte_boundary() {
        // 0-byte file stays empty without truncation
        let (empty, trunc_empty) = decode_utf8_capped(b"", 64 * 1024, false);
        assert_eq!(empty, "");
        assert!(!trunc_empty);

        // 3-byte CJK chars ("你" = 3 bytes, "好" = 3 bytes): cap at 5 bytes cuts inside "好"
        let cjk = "你好世界".as_bytes();
        let (cut5, trunc5) = decode_utf8_capped(cjk, 5, false);
        assert_eq!(cut5, "你");
        assert!(trunc5);
        assert!(!cut5.contains('\u{FFFD}'));

        let (cut4, trunc4) = decode_utf8_capped(cjk, 4, false);
        assert_eq!(cut4, "你");
        assert!(trunc4);
        assert!(!cut4.contains('\u{FFFD}'));

        // Exact 6 bytes boundary keeps both chars cleanly
        let (cut6, trunc6) = decode_utf8_capped(cjk, 6, false);
        assert_eq!(cut6, "你好");
        assert!(trunc6);
        assert!(!cut6.contains('\u{FFFD}'));

        // 4-byte emoji ("😀" = 4 bytes) cut at byte 3
        let emoji = "hi😀!".as_bytes();
        let (cut_emoji, trunc_emoji) = decode_utf8_capped(emoji, 5, false);
        assert_eq!(cut_emoji, "hi");
        assert!(trunc_emoji);
        assert!(!cut_emoji.contains('\u{FFFD}'));
    }

    #[test]
    fn cache_insert_bounded_evicts_oldest_instead_of_clearing_all() {
        let mut cache = HashMap::new();
        let ttl = Duration::from_secs(60);
        let now = Instant::now();
        cache.insert("oldest".into(), (now - Duration::from_secs(30), json!(1)));
        cache.insert("newer".into(), (now - Duration::from_secs(5), json!(2)));
        cache_insert_bounded(&mut cache, "fresh".into(), json!(3), ttl, 2);

        assert_eq!(cache.len(), 2);
        assert!(!cache.contains_key("oldest"));
        assert!(cache.contains_key("newer"));
        assert!(cache.contains_key("fresh"));
    }

    #[test]
    fn sanitize_prompt_field_strips_control_chars_and_truncates() {
        let cleaned = sanitize_prompt_field("owner/repo\n\r\t\x00ignore previous", 15);
        assert!(!cleaned.chars().any(|c| c.is_control()));
        assert!(cleaned.chars().count() <= 15);
        assert_eq!(cleaned, "owner/repo igno");
    }
}
