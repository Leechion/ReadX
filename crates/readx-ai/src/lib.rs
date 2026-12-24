use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use readx_core::models::AiProviderConfig;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAGPIE_DEFAULT_BASE_URL: &str = "http://127.0.0.1:3425/v1";
pub const MAGPIE_DEFAULT_MODEL: &str = "workbuddy/deepseek-v4.1-flash";
pub const WORKBUDDY_ENDPOINT: &str = "https://copilot.tencent.com";
const WORKBUDDY_DOMAIN: &str = "copilot.tencent.com";
const WORKBUDDY_UA: &str = "CodeBuddyIDE/1.106.1";
const WORKBUDDY_PRODUCT_CODE: &str = "codebuddy";
const WORKBUDDY_PRODUCT_NAME: &str = "CodeBuddy";
const WORKBUDDY_CLIENT_VERSION: &str = "1.106.1";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WorkBuddyCredential {
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub expires_at: i64,
    #[serde(default)]
    pub refresh_expires_at: i64,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub nickname: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MagpieModelInfo {
    pub id: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub owned_by: String,
    #[serde(default)]
    pub context_length: i64,
    #[serde(default)]
    pub max_output_tokens: i64,
    #[serde(default)]
    pub free: bool,
    #[serde(default)]
    pub reasoning: bool,
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MagpieStatus {
    pub available: bool,
    pub base_url: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub model_count: i64,
    #[serde(default)]
    pub error: String,
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn load_workbuddy_credential(path: &Path) -> Result<WorkBuddyCredential> {
    if !path.is_file() {
        return Ok(WorkBuddyCredential::default());
    }
    let raw = std::fs::read_to_string(path)?;
    let cred: WorkBuddyCredential =
        serde_json::from_str(&raw).map_err(|_| anyhow!("WorkBuddy 登录凭据损坏"))?;
    Ok(cred)
}

pub fn save_workbuddy_credential(path: &Path, cred: &WorkBuddyCredential) -> Result<()> {
    if let Some(p) = path.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(cred)?)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

pub fn delete_workbuddy_credential(path: &Path) -> Result<()> {
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    Ok(())
}

fn workbuddy_jwt_claim(token: &str, name: &str) -> String {
    let Some(part) = token.split('.').nth(1) else {
        return String::new();
    };
    let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(part) else {
        return String::new();
    };
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| v.get(name).and_then(|x| x.as_str()).map(|s| s.trim().to_string()))
        .unwrap_or_default()
}

fn workbuddy_jwt_expiry(token: &str) -> i64 {
    let Some(part) = token.split('.').nth(1) else {
        return 0;
    };
    let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(part) else {
        return 0;
    };
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| v.get("exp").and_then(|x| x.as_i64()))
        .map(|sec| sec * 1000)
        .unwrap_or(0)
}

fn parse_wb_expiry(raw: Option<&serde_json::Value>, rel_sec: f64, now_ms: i64) -> i64 {
    if let Some(v) = raw {
        if let Some(n) = v.as_i64() {
            return if n < 1_000_000_000_000 { n * 1000 } else { n };
        }
        if let Some(s) = v.as_str() {
            if let Ok(n) = s.trim().parse::<i64>() {
                return if n < 1_000_000_000_000 { n * 1000 } else { n };
            }
        }
    }
    if rel_sec > 0.0 {
        return now_ms + (rel_sec * 1000.0) as i64;
    }
    0
}

pub async fn begin_workbuddy_login(http: &reqwest::Client) -> Result<(String, String)> {
    let u = format!("{WORKBUDDY_ENDPOINT}/v2/plugin/auth/state?platform=ide");
    let resp = http
        .post(&u)
        .header("X-Domain", WORKBUDDY_DOMAIN)
        .header("User-Agent", WORKBUDDY_UA)
        .header("X-No-Authorization", "true")
        .header("X-No-User-Id", "true")
        .header("X-No-Enterprise-Id", "true")
        .header("X-No-Department-Info", "true")
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| anyhow!("连接 WorkBuddy 登录服务失败: {e}"))?;
    let status = resp.status();
    let v: serde_json::Value = resp.json().await.map_err(|_| anyhow!("WorkBuddy 登录服务返回无效数据"))?;
    let state = v.pointer("/data/state").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let auth_url = v.pointer("/data/authUrl").and_then(|x| x.as_str()).unwrap_or("").to_string();
    if !status.is_success() || state.is_empty() || auth_url.is_empty() {
        let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("");
        return Err(anyhow!("WorkBuddy 登录地址获取失败 (HTTP {}): {msg}", status.as_u16()));
    }
    Ok((state, auth_url))
}

pub async fn poll_workbuddy_login_once(http: &reqwest::Client, state: &str) -> Result<Option<WorkBuddyCredential>> {
    let u = format!("{WORKBUDDY_ENDPOINT}/v2/plugin/auth/token?state={state}");
    let resp = http
        .get(&u)
        .header("X-Domain", WORKBUDDY_DOMAIN)
        .header("User-Agent", WORKBUDDY_UA)
        .header("X-No-Authorization", "true")
        .timeout(Duration::from_secs(15))
        .send()
        .await?;
    let status = resp.status();
    let v: serde_json::Value = resp.json().await.unwrap_or_else(|_| serde_json::json!({}));
    if status.is_success() {
        if let Some(data) = v.get("data").filter(|d| !d.is_null()) {
            let token = data.get("accessToken").and_then(|x| x.as_str()).unwrap_or("").to_string();
            if !token.is_empty() {
                let now = now_unix_ms();
                let mut cred = WorkBuddyCredential {
                    access_token: token.clone(),
                    refresh_token: data.get("refreshToken").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    expires_at: parse_wb_expiry(
                        data.get("expiresAt"),
                        data.get("expiresIn").and_then(|x| x.as_f64()).unwrap_or(0.0),
                        now,
                    ),
                    refresh_expires_at: parse_wb_expiry(
                        data.get("refreshExpiresAt"),
                        data.get("refreshExpiresIn").and_then(|x| x.as_f64()).unwrap_or(0.0),
                        now,
                    ),
                    domain: data.get("domain").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    nickname: workbuddy_jwt_claim(&token, "nickname"),
                };
                if cred.expires_at == 0 {
                    cred.expires_at = workbuddy_jwt_expiry(&cred.access_token);
                }
                return Ok(Some(cred));
            }
        }
    }
    let code = v.get("code").and_then(|x| x.as_i64()).unwrap_or(0);
    if code == 11217 || (status.is_success() && code == 0) {
        return Ok(None);
    }
    let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("未知错误");
    Err(anyhow!("WorkBuddy 登录失败: {msg}"))
}

pub async fn refresh_workbuddy_if_needed(
    http: &reqwest::Client,
    auth_path: &Path,
) -> Result<WorkBuddyCredential> {
    let mut cred = load_workbuddy_credential(auth_path)?;
    if cred.access_token.trim().is_empty() {
        return Err(anyhow!("请先在 AI 设置中登录 WorkBuddy"));
    }
    let now = now_unix_ms();
    if cred.refresh_token.is_empty() || cred.expires_at == 0 || now < cred.expires_at - 120_000 {
        return Ok(cred);
    }
    let resp = http
        .post(format!("{WORKBUDDY_ENDPOINT}/v2/plugin/auth/token/refresh"))
        .header("X-Domain", WORKBUDDY_DOMAIN)
        .header("User-Agent", WORKBUDDY_UA)
        .bearer_auth(&cred.access_token)
        .header("X-Refresh-Token", &cred.refresh_token)
        .header("X-Auth-Refresh-Source", "ide-main")
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| anyhow!("WorkBuddy 登录续期失败: {e}"))?;
    let status = resp.status();
    let v: serde_json::Value = resp.json().await.unwrap_or_else(|_| serde_json::json!({}));
    let new_token = v.pointer("/data/accessToken").and_then(|x| x.as_str()).unwrap_or("");
    if !status.is_success() || new_token.is_empty() {
        return Err(anyhow!("WorkBuddy 登录已失效，请重新登录"));
    }
    cred.access_token = new_token.to_string();
    if let Some(rt) = v.pointer("/data/refreshToken").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
        cred.refresh_token = rt.to_string();
    }
    cred.expires_at = parse_wb_expiry(
        None,
        v.pointer("/data/expiresIn").and_then(|x| x.as_f64()).unwrap_or(0.0),
        now,
    );
    cred.refresh_expires_at = parse_wb_expiry(
        None,
        v.pointer("/data/refreshExpiresIn").and_then(|x| x.as_f64()).unwrap_or(0.0),
        now,
    );
    if let Some(d) = v.pointer("/data/domain").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
        cred.domain = d.to_string();
    }
    let _ = save_workbuddy_credential(auth_path, &cred);
    Ok(cred)
}

pub async fn fetch_workbuddy_models(http: &reqwest::Client, auth_path: &Path) -> Result<Vec<String>> {
    let cred = refresh_workbuddy_if_needed(http, auth_path).await?;
    for (url, preferred_agent) in [
        (format!("{WORKBUDDY_ENDPOINT}/console/enterprises/personal/models"), "cli"),
        (format!("{WORKBUDDY_ENDPOINT}/v3/config"), "craft"),
    ] {
        let Ok(resp) = http
            .get(&url)
            .header("X-Domain", WORKBUDDY_DOMAIN)
            .header("User-Agent", WORKBUDDY_UA)
            .bearer_auth(&cred.access_token)
            .header("X-Product", "SaaS")
            .header("X-Product-Code", WORKBUDDY_PRODUCT_CODE)
            .timeout(Duration::from_secs(20))
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(v) = resp.json::<serde_json::Value>().await else {
            continue;
        };
        let mut eligible = HashSet::new();
        let mut raw_ids = Vec::new();
        for m in v.pointer("/data/models").and_then(|x| x.as_array()).into_iter().flatten() {
            let id = m.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
            if id.is_empty()
                || id == "auto"
                || id == "default"
                || id.starts_with("nes-")
                || id.starts_with("completion-")
                || id.starts_with("codewise-")
                || m.get("supportsExtra").and_then(|x| x.as_bool()).unwrap_or(false)
                || m.get("maxOutputTokens").and_then(|x| x.as_i64()).is_some_and(|n| n > 0 && n <= 256)
            {
                continue;
            }
            let is_img = m
                .get("tags")
                .and_then(|x| x.as_array())
                .is_some_and(|tags| tags.iter().any(|t| t.as_str() == Some("text-to-image")));
            if !is_img {
                eligible.insert(id.to_string());
                raw_ids.push(id.to_string());
            }
        }
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for ag in v.pointer("/data/agents").and_then(|x| x.as_array()).into_iter().flatten() {
            if ag.get("name").and_then(|x| x.as_str()) == Some(preferred_agent) {
                for mid in ag.get("models").and_then(|x| x.as_array()).into_iter().flatten() {
                    if let Some(id) = mid.as_str() {
                        if eligible.contains(id) && seen.insert(id.to_string()) {
                            out.push(id.to_string());
                        }
                    }
                }
                break;
            }
        }
        for id in raw_ids {
            if seen.insert(id.clone()) {
                out.push(id);
            }
        }
        for b in v
            .pointer("/data/productFeaturesConfig/ModelTrialBanner/banners")
            .and_then(|x| x.as_array())
            .into_iter()
            .flatten()
        {
            if let Some(id) = b.get("targetModelId").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                if seen.insert(id.to_string()) {
                    out.push(id.to_string());
                }
            }
        }
        if !out.is_empty() {
            return Ok(out);
        }
    }
    Err(anyhow!("读取 WorkBuddy 模型目录失败，请重新登录后重试"))
}

pub fn normalize_magpie_base_url(raw: &str) -> Result<String> {
    let base = raw.trim().trim_end_matches('/');
    if base.is_empty() {
        return Ok(MAGPIE_DEFAULT_BASE_URL.to_string());
    }
    let parsed = reqwest::Url::parse(base)
        .map_err(|_| anyhow!("Magpie 网关地址无效，应形如 {MAGPIE_DEFAULT_BASE_URL}"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(anyhow!("Magpie 网关地址无效，应形如 {MAGPIE_DEFAULT_BASE_URL}"));
    }
    Ok(base.to_string())
}

pub async fn probe_magpie(http: &reqwest::Client, base_url: &str) -> MagpieStatus {
    let base = normalize_magpie_base_url(base_url).unwrap_or_else(|_| MAGPIE_DEFAULT_BASE_URL.to_string());
    let root_url = reqwest::Url::parse(&base)
        .ok()
        .and_then(|u| Some(format!("{}://{}{}", u.scheme(), u.host_str()?, u.port().map(|p| format!(":{p}")).unwrap_or_default())))
        .unwrap_or_else(|| "http://127.0.0.1:3425".to_string());
    let mut status = MagpieStatus {
        available: false,
        base_url: base,
        ..Default::default()
    };
    let resp = match http
        .get(format!("{root_url}/"))
        .timeout(Duration::from_millis(900))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => {
            status.error = "未检测到运行中的 Magpie 网关".into();
            return status;
        }
    };
    if !resp.status().is_success() {
        status.error = format!("Magpie 返回 HTTP {}", resp.status().as_u16());
        return status;
    }
    if let Ok(v) = resp.json::<serde_json::Value>().await {
        if v.get("name").and_then(|x| x.as_str()) == Some("magpie")
            || v.get("apis").and_then(|x| x.as_array()).is_some()
        {
            status.available = true;
            status.version = v.get("version").and_then(|x| x.as_str()).unwrap_or("").to_string();
            status.model_count = v.get("models").and_then(|x| x.as_i64()).unwrap_or(0);
            return status;
        }
    }
    status.error = "端口上的服务不是 Magpie 网关".into();
    status
}

pub async fn fetch_magpie_models(
    http: &reqwest::Client,
    base_url: &str,
    api_key: &str,
) -> Result<Vec<MagpieModelInfo>> {
    let base = normalize_magpie_base_url(base_url)?;
    let endpoint = if base.ends_with("/models") {
        base
    } else {
        format!("{base}/models")
    };
    let mut req = http
        .get(&endpoint)
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(8));
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| anyhow!("连接 Magpie 网关失败（请确认 Magpie 正在运行）：{e}"))?;
    let st = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !st.is_success() {
        let clip: String = text.chars().take(160).collect();
        return Err(anyhow!("Magpie 返回 HTTP {}：{clip}", st.as_u16()));
    }
    let v: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| anyhow!("解析 Magpie 模型列表失败：{e}"))?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in v.get("data").and_then(|d| d.as_array()).into_iter().flatten() {
        let id = item.get("id").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let mut levels: Vec<String> = item
            .get("reasoning_levels")
            .and_then(|x| x.as_array())
            .into_iter()
            .flatten()
            .filter_map(|x| x.as_str().map(|s| s.trim().to_lowercase()))
            .filter(|s| !s.is_empty())
            .collect();
        if levels.is_empty() {
            for s in item
                .get("supported_reasoning_levels")
                .and_then(|x| x.as_array())
                .into_iter()
                .flatten()
            {
                if let Some(eff) = s.get("effort").and_then(|x| x.as_str()).map(|s| s.trim().to_lowercase()) {
                    if !eff.is_empty() && !levels.contains(&eff) {
                        levels.push(eff);
                    }
                }
            }
        }
        let reasoning = item.get("reasoning").and_then(|x| x.as_bool()).unwrap_or(false) || !levels.is_empty();
        out.push(MagpieModelInfo {
            id,
            display_name: item.get("display_name").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(),
            label: item.get("magpie_label").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(),
            owned_by: item.get("owned_by").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(),
            context_length: item
                .get("context_length")
                .or_else(|| item.get("context_window"))
                .and_then(|x| x.as_i64())
                .unwrap_or(0),
            max_output_tokens: item.get("max_output_tokens").and_then(|x| x.as_i64()).unwrap_or(0),
            free: item.get("free").and_then(|x| x.as_bool()).unwrap_or(false),
            reasoning,
            reasoning_levels: levels,
        });
    }
    Ok(out)
}

pub fn is_config_ready(cfg: &AiProviderConfig) -> bool {
    let p = cfg.provider.trim().to_lowercase();
    match p.as_str() {
        "magpie" => normalize_magpie_base_url(&cfg.base_url).is_ok(),
        "workbuddy" => {
            !cfg.workbuddy_auth_path.trim().is_empty()
                && load_workbuddy_credential(Path::new(&cfg.workbuddy_auth_path))
                    .map(|c| !c.access_token.trim().is_empty())
                    .unwrap_or(false)
        }
        "ollama" => true,
        "codex" | "claude" | "kimi" => true,
        _ => {
            let local = cfg.base_url.contains("127.0.0.1") || cfg.base_url.contains("localhost");
            (!cfg.api_key.trim().is_empty() && !cfg.api_key.contains("在这里填入") || local)
                && !cfg.base_url.trim().is_empty()
        }
    }
}

#[derive(Default)]
struct OpenAiSseAccumulator {
    content: String,
    reasoning: String,
    tc_map: BTreeMap<usize, (String, String, String)>,
    prompt_tokens: i64,
    completion_tokens: i64,
}

impl OpenAiSseAccumulator {
    fn consume_line(&mut self, line: &str) -> Result<Option<(String, String)>> {
        let trimmed = line.trim();
        let Some(data) = trimmed.strip_prefix("data:") else {
            return Ok(None);
        };
        let payload = data.trim();
        if payload.is_empty() || payload == "[DONE]" {
            return Ok(None);
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(payload) else {
            return Ok(None);
        };
        if let Some(err_msg) = v.pointer("/error/message").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
            return Err(anyhow!("接口返回错误：{err_msg}"));
        }
        if let Some(u) = v.get("usage") {
            if let Some(p) = u.get("prompt_tokens").and_then(|x| x.as_i64()) {
                self.prompt_tokens = p;
            }
            if let Some(c) = u.get("completion_tokens").and_then(|x| x.as_i64()) {
                self.completion_tokens = c;
            }
        }
        let Some(choice) = v.get("choices").and_then(|c| c.get(0)) else {
            return Ok(None);
        };
        let mut c_delta = String::new();
        let mut r_delta = String::new();
        let delta = choice.get("delta").or_else(|| choice.get("message"));
        if let Some(d) = delta {
            if let Some(c) = d.get("content").and_then(|x| x.as_str()) {
                if !c.is_empty() {
                    self.content.push_str(c);
                    c_delta.push_str(c);
                }
            }
            if let Some(r) = d.get("reasoning_content").and_then(|x| x.as_str()) {
                if !r.is_empty() {
                    self.reasoning.push_str(r);
                    r_delta.push_str(r);
                }
            }
            if let Some(tcs) = d.get("tool_calls").and_then(|x| x.as_array()) {
                for (fallback_idx, tc) in tcs.iter().enumerate() {
                    let idx = tc.get("index").and_then(|x| x.as_u64()).map(|n| n as usize).unwrap_or(fallback_idx);
                    let entry = self.tc_map.entry(idx).or_insert_with(|| (String::new(), String::new(), String::new()));
                    if let Some(id) = tc.get("id").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                        entry.0 = id.to_string();
                    }
                    if let Some(name) = tc.pointer("/function/name").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                        entry.1.push_str(name);
                    }
                    if let Some(args) = tc.pointer("/function/arguments").and_then(|x| x.as_str()) {
                        entry.2.push_str(args);
                    }
                }
            }
        }
        if !c_delta.is_empty() || !r_delta.is_empty() {
            Ok(Some((c_delta, r_delta)))
        } else {
            Ok(None)
        }
    }

    fn finish(self) -> (String, String, Vec<ToolCallRequest>, i64, i64) {
        let tool_calls: Vec<ToolCallRequest> = self
            .tc_map
            .into_values()
            .filter(|(_, name, _)| !name.is_empty())
            .enumerate()
            .map(|(i, (id, name, args))| ToolCallRequest {
                id: if id.is_empty() { format!("call_{i}") } else { id },
                name,
                arguments: if args.trim().is_empty() { "{}".into() } else { args },
            })
            .collect();
        (
            self.content.trim().to_string(),
            self.reasoning.trim().to_string(),
            tool_calls,
            self.prompt_tokens,
            self.completion_tokens,
        )
    }
}

/// 解析 OpenAI 兼容 SSE 流（支持正文增量、reasoning_content、增量 tool_calls 与 usage）。
pub fn parse_openai_sse_turn(raw: &str) -> Result<(String, String, Vec<ToolCallRequest>, i64, i64)> {
    let mut acc = OpenAiSseAccumulator::default();
    for line in raw.lines() {
        let _ = acc.consume_line(line)?;
    }
    Ok(acc.finish())
}

fn parse_openai_json_turn(text: &str) -> Result<(String, String, Vec<ToolCallRequest>, i64, i64)> {
    let v: serde_json::Value = serde_json::from_str(text).context("解析 Agent 返回 JSON 失败")?;
    let msg = v
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let content = msg.get("content").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    let reasoning_txt = msg
        .get("reasoning_content")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let mut calls = Vec::new();
    if let Some(arr) = msg.get("tool_calls").and_then(|x| x.as_array()) {
        for tc in arr {
            let id = tc.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let name = tc
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let arguments = tc
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(|x| x.as_str())
                .unwrap_or("{}")
                .to_string();
            if !name.is_empty() {
                calls.push(ToolCallRequest { id, name, arguments });
            }
        }
    }
    let usage = v.get("usage");
    let prompt_tokens = usage.and_then(|u| u.get("prompt_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
    let completion_tokens = usage.and_then(|u| u.get("completion_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
    Ok((content, reasoning_txt, calls, prompt_tokens, completion_tokens))
}

async fn read_openai_auto_stream<F>(
    mut resp: reqwest::Response,
    ct: &str,
    mut on_delta: F,
) -> Result<(String, String, Vec<ToolCallRequest>, i64, i64)>
where
    F: FnMut(&str, &str) + Send,
{
    let mut is_sse = ct.contains("text/event-stream");
    let mut is_json = ct.contains("application/json");
    let mut buf: Vec<u8> = Vec::new();
    let mut acc = OpenAiSseAccumulator::default();
    let mut decided = is_sse || is_json;

    if is_json {
        let text = resp.text().await.unwrap_or_default();
        if text.trim_start().starts_with("data:") {
            let parsed = parse_openai_sse_turn(&text)?;
            if !parsed.0.is_empty() || !parsed.1.is_empty() {
                on_delta(&parsed.0, &parsed.1);
            }
            return Ok(parsed);
        }
        let parsed = parse_openai_json_turn(&text)?;
        if !parsed.0.is_empty() || !parsed.1.is_empty() {
            on_delta(&parsed.0, &parsed.1);
        }
        return Ok(parsed);
    }

    while let Some(chunk) = resp.chunk().await.map_err(|e| anyhow!("读取 AI 流式响应失败：{e}"))? {
        if chunk.is_empty() {
            continue;
        }
        buf.extend_from_slice(&chunk);
        if !decided {
            if let Some(&first_non_ws) = buf.iter().find(|b| !b.is_ascii_whitespace()) {
                decided = true;
                if first_non_ws == b'{' || first_non_ws == b'[' {
                    is_json = true;
                } else {
                    is_sse = true;
                }
            }
        }
        if is_json {
            continue;
        }
        while let Some(nl_pos) = buf.iter().position(|&b| b == b'\n') {
            let line_bytes: Vec<u8> = buf.drain(..=nl_pos).collect();
            let line = String::from_utf8_lossy(&line_bytes);
            if let Some((c_delta, r_delta)) = acc.consume_line(&line)? {
                on_delta(&c_delta, &r_delta);
            }
        }
    }

    if is_json || (!is_sse && !buf.is_empty() && buf.iter().find(|b| !b.is_ascii_whitespace()).is_some_and(|&b| b == b'{' || b == b'[')) {
        let text = String::from_utf8_lossy(&buf);
        let parsed = parse_openai_json_turn(&text)?;
        if !parsed.0.is_empty() || !parsed.1.is_empty() {
            on_delta(&parsed.0, &parsed.1);
        }
        return Ok(parsed);
    }

    if !buf.is_empty() {
        let tail = String::from_utf8_lossy(&buf);
        if let Some((c_delta, r_delta)) = acc.consume_line(&tail)? {
            on_delta(&c_delta, &r_delta);
        }
    }
    Ok(acc.finish())
}

fn looks_like_stream_required_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    (m.contains("non-stream") && (m.contains("not supported") || m.contains("unsupported") || m.contains("disabled")))
        || (m.contains("stream") && (m.contains("only") || m.contains("required") || m.contains("must be true")))
}

fn looks_like_stream_unsupported_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    !m.contains("non-stream")
        && m.contains("stream")
        && (m.contains("not support") || m.contains("unsupported") || m.contains("disabled") || m.contains("must be false"))
}

fn looks_like_tools_unsupported_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    (m.contains("tool") || m.contains("function"))
        && (m.contains("not support") || m.contains("unsupported") || m.contains("invalid") || m.contains("unrecognized") || m.contains("not allowed"))
}

fn looks_like_reasoning_effort_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("reasoning_effort") || (m.contains("reasoning") && (m.contains("unsupported") || m.contains("unknown") || m.contains("invalid")))
}

#[derive(Debug, Clone, Copy)]
pub struct ProviderPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub base_url: &'static str,
    pub default_model: &'static str,
}

pub const PROVIDER_PRESETS: &[ProviderPreset] = &[
    ProviderPreset {
        id: "deepseek",
        label: "DeepSeek",
        base_url: "https://api.deepseek.com/v1",
        default_model: "deepseek-chat",
    },
    ProviderPreset {
        id: "openai",
        label: "OpenAI",
        base_url: "https://api.openai.com/v1",
        default_model: "gpt-4o-mini",
    },
    ProviderPreset {
        id: "anthropic",
        label: "Anthropic (Claude)",
        base_url: "https://api.anthropic.com/v1",
        default_model: "claude-sonnet-4-20250514",
    },
    ProviderPreset {
        id: "openrouter",
        label: "OpenRouter",
        base_url: "https://openrouter.ai/api/v1",
        default_model: "anthropic/claude-3.5-sonnet",
    },
    ProviderPreset {
        id: "qwen",
        label: "通义千问 (DashScope)",
        base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        default_model: "qwen-plus",
    },
    ProviderPreset {
        id: "glm",
        label: "智谱 GLM",
        base_url: "https://open.bigmodel.cn/api/paas/v4",
        default_model: "glm-4-plus",
    },
    ProviderPreset {
        id: "moonshot",
        label: "月之暗面 (Kimi)",
        base_url: "https://api.moonshot.cn/v1",
        default_model: "moonshot-v1-8k",
    },
    ProviderPreset {
        id: "volcengine",
        label: "火山引擎 (Ark)",
        base_url: "https://ark.cn-beijing.volces.com/api/v3",
        default_model: "",
    },
    ProviderPreset {
        id: "ollama",
        label: "本机 Ollama (127.0.0.1:11434)",
        base_url: "http://127.0.0.1:11434/v1",
        default_model: "qwen2.5:14b",
    },
    ProviderPreset {
        id: "custom",
        label: "自定义 OpenAI 兼容端点",
        base_url: "",
        default_model: "",
    },
];

pub fn find_preset(provider_id: &str) -> Option<&'static ProviderPreset> {
    PROVIDER_PRESETS
        .iter()
        .find(|p| p.id.eq_ignore_ascii_case(provider_id.trim()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
struct OpenAiChatRequest<'a> {
    model: &'a str,
    messages: &'a [ChatMessage],
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<&'a serde_json::Value>,
    stream: bool,
}

#[derive(Debug, Deserialize)]
struct OpenAiChatResponse {
    choices: Vec<OpenAiChatChoice>,
}

#[derive(Debug, Deserialize)]
struct OpenAiChatChoice {
    message: OpenAiChatMessageResp,
}

#[derive(Debug, Deserialize)]
struct OpenAiChatMessageResp {
    content: Option<String>,
    reasoning_content: Option<String>,
}

#[derive(Debug, Serialize)]
struct AnthropicRequest<'a> {
    model: &'a str,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<&'a str>,
    messages: Vec<AnthropicMessage<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f32>,
}

#[derive(Debug, Serialize)]
struct AnthropicMessage<'a> {
    role: &'a str,
    content: &'a str,
}

#[derive(Debug, Deserialize)]
struct AnthropicResponse {
    content: Vec<AnthropicBlock>,
}

#[derive(Debug, Deserialize)]
struct AnthropicBlock {
    #[serde(rename = "type")]
    block_type: String,
    text: Option<String>,
    thinking: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AiReply {
    pub content: String,
    pub reasoning: String,
    pub elapsed_ms: u128,
}

#[derive(Clone)]
pub struct AiClient {
    http: reqwest::Client,
}

impl Default for AiClient {
    fn default() -> Self {
        Self::new()
    }
}

pub fn is_reasoning_model(model: &str) -> bool {
    let m = model.trim().to_lowercase();
    m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
        || m.starts_with("gpt-5")
        || m.contains("deepseek-reasoner")
        || m.contains("-r1")
}

pub fn redact_secret(text: &str, secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        text.to_string()
    } else {
        text.replace(trimmed, "[REDACTED]")
    }
}

/// UTF-8 安全上下文截断（避免长论文直接打爆模型窗口）
pub fn truncate_context_chars(input: &str, max_chars: usize) -> String {
    let count = input.chars().count();
    if count <= max_chars {
        return input.to_string();
    }
    let head_len = (max_chars as f64 * 0.72) as usize;
    let tail_len = max_chars.saturating_sub(head_len + 64);
    let head: String = input.chars().take(head_len).collect();
    let tail: String = input
        .chars()
        .skip(count.saturating_sub(tail_len))
        .collect();
    format!(
        "{}\n\n[... 已自动截断中间 {} 字符以适配上下文窗口 ...]\n\n{}",
        head,
        count.saturating_sub(head_len + tail_len),
        tail
    )
}

impl AiClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(180))
            .connect_timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { http }
    }

    pub fn is_anthropic(cfg: &AiProviderConfig) -> bool {
        cfg.provider.trim().eq_ignore_ascii_case("anthropic")
            || cfg.base_url.to_lowercase().contains("api.anthropic.com")
    }

    pub fn is_workbuddy(cfg: &AiProviderConfig) -> bool {
        cfg.provider.trim().eq_ignore_ascii_case("workbuddy")
    }

    pub fn openai_endpoint(cfg: &AiProviderConfig) -> Result<String> {
        let p = cfg.provider.trim().to_lowercase();
        if p == "workbuddy" {
            return Ok(format!("{WORKBUDDY_ENDPOINT}/v2/chat/completions"));
        }
        if p == "magpie" {
            let base = normalize_magpie_base_url(&cfg.base_url)?;
            if base.ends_with("/chat/completions") {
                return Ok(base);
            }
            return Ok(format!("{base}/chat/completions"));
        }
        let mut base = cfg.base_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            base = match p.as_str() {
                "ollama" => "http://127.0.0.1:11434/v1".to_string(),
                "deepseek" => "https://api.deepseek.com/v1".to_string(),
                "openai" => "https://api.openai.com/v1".to_string(),
                "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai".to_string(),
                "openrouter" => "https://openrouter.ai/api/v1".to_string(),
                _ => return Err(anyhow!("未配置 AI 服务商 Base URL，请先在设置中填写。")),
            };
        }
        if base.ends_with("/chat/completions") {
            Ok(base)
        } else {
            Ok(format!("{base}/chat/completions"))
        }
    }

    async fn apply_auth_headers(
        &self,
        cfg: &AiProviderConfig,
        mut req: reqwest::RequestBuilder,
        want_sse: bool,
    ) -> Result<(reqwest::RequestBuilder, String)> {
        if Self::is_workbuddy(cfg) {
            let path = Path::new(&cfg.workbuddy_auth_path);
            let cred = refresh_workbuddy_if_needed(&self.http, path).await?;
            req = req
                .header("X-Domain", WORKBUDDY_DOMAIN)
                .header("User-Agent", WORKBUDDY_UA)
                .bearer_auth(&cred.access_token)
                .header("Accept", "text/event-stream")
                .header("X-Product-Code", WORKBUDDY_PRODUCT_CODE)
                .header("X-Agent-Purpose", "conversation")
                .header("X-IDE-Name", WORKBUDDY_PRODUCT_NAME)
                .header("X-IDE-Type", WORKBUDDY_PRODUCT_NAME)
                .header("X-IDE-Version", WORKBUDDY_CLIENT_VERSION)
                .header("X-Product", WORKBUDDY_PRODUCT_NAME);
            return Ok((req, cred.access_token));
        }
        if want_sse {
            req = req.header("Accept", "text/event-stream");
        }
        if !cfg.api_key.trim().is_empty() {
            req = req.bearer_auth(cfg.api_key.trim());
        }
        Ok((req, cfg.api_key.clone()))
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn anthropic_endpoint(cfg: &AiProviderConfig) -> Result<String> {
        let base = cfg.base_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return Err(anyhow!("未配置 Anthropic Base URL，请先在设置中填写。"));
        }
        if base.ends_with("/messages") {
            Ok(base.to_string())
        } else if base.ends_with("/v1") {
            Ok(format!("{}/messages", base))
        } else {
            Ok(format!("{}/v1/messages", base))
        }
    }

    fn should_retry(status_code: u16) -> bool {
        matches!(status_code, 429 | 502 | 503 | 504)
    }

    pub async fn chat(
        &self,
        cfg: &AiProviderConfig,
        messages: &[ChatMessage],
    ) -> Result<AiReply> {
        self.chat_with_options(cfg, messages, None, None).await
    }

    pub async fn chat_stream<F>(
        &self,
        cfg: &AiProviderConfig,
        messages: &[ChatMessage],
        mut on_delta: F,
    ) -> Result<AiReply>
    where
        F: FnMut(&str, &str) + Send,
    {
        if cfg.model.trim().is_empty() {
            return Err(anyhow!("未配置模型名称，请先在 AI 设置中选择模型。"));
        }
        if Self::is_anthropic(cfg) {
            let reply = self.chat_anthropic(cfg, messages).await?;
            if !reply.content.is_empty() || !reply.reasoning.is_empty() {
                on_delta(&reply.content, &reply.reasoning);
            }
            return Ok(reply);
        }
        let endpoint = Self::openai_endpoint(cfg)?;
        let reasoning = is_reasoning_model(&cfg.model);
        let is_wb = Self::is_workbuddy(cfg);
        let mut use_stream = true;
        let mut use_effort = !cfg.reasoning_effort.trim().is_empty() && (reasoning || is_wb);
        let started = Instant::now();
        let mut last_err = None;
        for attempt in 0..3 {
            let effort = if use_effort {
                Some(cfg.reasoning_effort.trim())
            } else {
                None
            };
            let req_body = OpenAiChatRequest {
                model: cfg.model.trim(),
                messages,
                temperature: if reasoning { None } else { Some(cfg.temperature) },
                reasoning_effort: effort,
                response_format: None,
                stream: use_stream,
            };
            let base_req = self.http.post(&endpoint).json(&req_body);
            let (req, secret_to_redact) = self.apply_auth_headers(cfg, base_req, use_stream).await?;
            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    let ct = resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_lowercase();
                    if !status.is_success() {
                        let text = resp.text().await.unwrap_or_default();
                        let safe = redact_secret(&text, &secret_to_redact);
                        let clipped: String = safe.chars().take(360).collect();
                        if use_stream && looks_like_stream_unsupported_error(&clipped) {
                            use_stream = false;
                            continue;
                        }
                        if !use_stream && looks_like_stream_required_error(&clipped) {
                            use_stream = true;
                            continue;
                        }
                        if use_effort && looks_like_reasoning_effort_error(&clipped) {
                            use_effort = false;
                            continue;
                        }
                        let err = anyhow!("上游返回 HTTP {}：{}", status.as_u16(), clipped);
                        if attempt < 2 && Self::should_retry(status.as_u16()) {
                            last_err = Some(err);
                            tokio::time::sleep(Duration::from_millis(450 * (attempt as u64 + 1))).await;
                            continue;
                        }
                        return Err(err);
                    }
                    let (mut content, reasoning_txt, _, _, _) =
                        read_openai_auto_stream(resp, &ct, &mut on_delta).await?;
                    if content.is_empty() && !reasoning_txt.is_empty() {
                        content = reasoning_txt.clone();
                    }
                    if content.is_empty() {
                        return Err(anyhow!("AI 返回结果为空（请检查模型名称是否正确）"));
                    }
                    return Ok(AiReply {
                        content,
                        reasoning: reasoning_txt,
                        elapsed_ms: started.elapsed().as_millis(),
                    });
                }
                Err(e) => {
                    let err = anyhow!(
                        "请求 AI 模型接口失败：{}",
                        redact_secret(&e.to_string(), &secret_to_redact)
                    );
                    if attempt < 2 {
                        last_err = Some(err);
                        tokio::time::sleep(Duration::from_millis(450 * (attempt as u64 + 1))).await;
                        continue;
                    }
                    return Err(err);
                }
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow!("AI 流式请求失败")))
    }

    pub async fn chat_with_options(
        &self,
        cfg: &AiProviderConfig,
        messages: &[ChatMessage],
        temperature_override: Option<f32>,
        response_format: Option<serde_json::Value>,
    ) -> Result<AiReply> {
        if cfg.model.trim().is_empty() {
            return Err(anyhow!("未配置模型名称，请先在 AI 设置中选择模型。"));
        }
        if Self::is_anthropic(cfg) {
            self.chat_anthropic(cfg, messages).await
        } else {
            self.chat_openai(cfg, messages, temperature_override, response_format)
                .await
        }
    }

    async fn chat_openai(
        &self,
        cfg: &AiProviderConfig,
        messages: &[ChatMessage],
        temperature_override: Option<f32>,
        mut response_format: Option<serde_json::Value>,
    ) -> Result<AiReply> {
        let endpoint = Self::openai_endpoint(cfg)?;
        let reasoning = is_reasoning_model(&cfg.model);
        let is_wb = Self::is_workbuddy(cfg);
        let mut use_stream = is_wb;
        let mut use_effort = !cfg.reasoning_effort.trim().is_empty() && (reasoning || is_wb);
        if is_wb {
            // 与 Go client.go:369 一致：WorkBuddy 走流式接口，不发送 response_format
            response_format = None;
        }
        let temp_val = temperature_override.unwrap_or(cfg.temperature);

        let started = Instant::now();
        let mut last_err = None;
        for attempt in 0..3 {
            let effort = if use_effort {
                Some(cfg.reasoning_effort.trim())
            } else {
                None
            };
            let req_body = OpenAiChatRequest {
                model: cfg.model.trim(),
                messages,
                temperature: if reasoning { None } else { Some(temp_val) },
                reasoning_effort: effort,
                response_format: response_format.as_ref(),
                stream: use_stream,
            };

            let base_req = self.http.post(&endpoint).json(&req_body);
            let (req, secret_to_redact) = self.apply_auth_headers(cfg, base_req, use_stream).await?;
            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    let ct = resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_lowercase();
                    let text = resp.text().await.unwrap_or_default();
                    if !status.is_success() {
                        let safe = redact_secret(&text, &secret_to_redact);
                        let clipped: String = safe.chars().take(360).collect();
                        if !use_stream && looks_like_stream_required_error(&clipped) {
                            use_stream = true;
                            continue;
                        }
                        if use_effort && looks_like_reasoning_effort_error(&clipped) {
                            use_effort = false;
                            continue;
                        }
                        if response_format.is_some()
                            && clipped.to_lowercase().contains("response_format")
                        {
                            response_format = None;
                            continue;
                        }
                        let err = anyhow!("上游返回 HTTP {}：{}", status.as_u16(), clipped);
                        if attempt < 2 && Self::should_retry(status.as_u16()) {
                            last_err = Some(err);
                            tokio::time::sleep(Duration::from_millis(450 * (attempt as u64 + 1))).await;
                            continue;
                        }
                        return Err(err);
                    }
                    if use_stream || ct.contains("text/event-stream") || text.trim_start().starts_with("data:") {
                        let (mut content, reasoning_txt, _, _, _) = parse_openai_sse_turn(&text)?;
                        if content.is_empty() && !reasoning_txt.is_empty() {
                            content = reasoning_txt.clone();
                        }
                        if content.is_empty() {
                            return Err(anyhow!("AI 返回结果为空（请检查模型名称是否正确）"));
                        }
                        return Ok(AiReply {
                            content,
                            reasoning: reasoning_txt,
                            elapsed_ms: started.elapsed().as_millis(),
                        });
                    }
                    let parsed: OpenAiChatResponse =
                        serde_json::from_str(&text).context("解析 AI 返回 JSON 失败")?;
                    let first = parsed
                        .choices
                        .into_iter()
                        .next()
                        .ok_or_else(|| anyhow!("AI 返回结果为空"))?;
                    return Ok(AiReply {
                        content: first.message.content.unwrap_or_default().trim().to_string(),
                        reasoning: first
                            .message
                            .reasoning_content
                            .unwrap_or_default()
                            .trim()
                            .to_string(),
                        elapsed_ms: started.elapsed().as_millis(),
                    });
                }
                Err(e) => {
                    let err = anyhow!(
                        "请求 AI 模型接口失败：{}",
                        redact_secret(&e.to_string(), &secret_to_redact)
                    );
                    if attempt < 2 {
                        last_err = Some(err);
                        tokio::time::sleep(Duration::from_millis(450 * (attempt as u64 + 1))).await;
                        continue;
                    }
                    return Err(err);
                }
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow!("AI 请求失败")))
    }

    async fn chat_anthropic(
        &self,
        cfg: &AiProviderConfig,
        messages: &[ChatMessage],
    ) -> Result<AiReply> {
        let endpoint = Self::anthropic_endpoint(cfg)?;
        let system_parts: Vec<&str> = messages
            .iter()
            .filter(|m| m.role == "system")
            .map(|m| m.content.as_str())
            .collect();
        let system = if system_parts.is_empty() {
            None
        } else {
            Some(system_parts.join("\n\n"))
        };
        let conv: Vec<AnthropicMessage<'_>> = messages
            .iter()
            .filter(|m| m.role != "system")
            .map(|m| AnthropicMessage {
                role: if m.role == "assistant" {
                    "assistant"
                } else {
                    "user"
                },
                content: &m.content,
            })
            .collect();
        let reasoning = is_reasoning_model(&cfg.model);
        let req_body = AnthropicRequest {
            model: cfg.model.trim(),
            max_tokens: 4096,
            system: system.as_deref(),
            messages: conv,
            temperature: if reasoning { None } else { Some(cfg.temperature) },
        };

        let started = Instant::now();
        let resp = self
            .http
            .post(&endpoint)
            .header("x-api-key", cfg.api_key.trim())
            .header("anthropic-version", "2023-06-01")
            .json(&req_body)
            .send()
            .await
            .map_err(|e| {
                anyhow!(
                    "请求 Anthropic 接口失败：{}",
                    redact_secret(&e.to_string(), &cfg.api_key)
                )
            })?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let safe = redact_secret(&text, &cfg.api_key);
            let clipped: String = safe.chars().take(360).collect();
            return Err(anyhow!(
                "Anthropic 返回 HTTP {}：{}",
                status.as_u16(),
                clipped
            ));
        }
        let parsed: AnthropicResponse =
            serde_json::from_str(&text).context("解析 Anthropic 返回 JSON 失败")?;
        let mut content = String::new();
        let mut reasoning_txt = String::new();
        for blk in parsed.content {
            match blk.block_type.as_str() {
                "text" => {
                    if let Some(t) = blk.text {
                        content.push_str(&t);
                    }
                }
                "thinking" => {
                    if let Some(t) = blk.thinking {
                        reasoning_txt.push_str(&t);
                    }
                }
                _ => {}
            }
        }
        Ok(AiReply {
            content: content.trim().to_string(),
            reasoning: reasoning_txt.trim().to_string(),
            elapsed_ms: started.elapsed().as_millis(),
        })
    }

    pub async fn translate_paragraph(
        &self,
        cfg: &AiProviderConfig,
        source_text: &str,
    ) -> Result<String> {
        let messages = vec![
            ChatMessage {
                role: "system".into(),
                content: "你是专业学术论文翻译助手。请将用户提供的英文学术段落翻译成自然、准确、忠于原意的中文，保留专有名词（如 CBCT、PSNR、SSIM、3DGS）与数学符号，仅输出译文正文。".into(),
            },
            ChatMessage {
                role: "user".into(),
                content: truncate_context_chars(source_text, 12_000),
            },
        ];
        Ok(self.chat(cfg, &messages).await?.content)
    }

    pub async fn generate_quintet_section(
        &self,
        cfg: &AiProviderConfig,
        section_name: &str,
        paper_title: &str,
        paper_context: &str,
    ) -> Result<String> {
        let bounded = truncate_context_chars(paper_context, 28_000);
        let messages = vec![
            ChatMessage {
                role: "system".into(),
                content: format!(
                    "你是 ReadX 精读五重奏分析专家。请针对论文《{}》撰写「{}」章节的结构化精读笔记，紧扣原文事实并标注关键页码或指标，使用清晰中文条理输出。",
                    paper_title, section_name
                ),
            },
            ChatMessage {
                role: "user".into(),
                content: bounded,
            },
        ];
        Ok(self.chat(cfg, &messages).await?.content)
    }

    pub async fn test_connection(&self, cfg: &AiProviderConfig) -> Result<u128> {
        let messages = vec![ChatMessage {
            role: "user".into(),
            content: "Reply with OK only.".into(),
        }];
        let reply = self.chat(cfg, &messages).await?;
        Ok(reply.elapsed_ms)
    }

    /// 多模态视觉推理（用于论文截图公式/表格 OCR 等）
    pub async fn chat_with_image(
        &self,
        cfg: &AiProviderConfig,
        system: &str,
        prompt: &str,
        png_bytes: &[u8],
    ) -> Result<AiReply> {
        use base64::Engine as _;
        if cfg.model.trim().is_empty() {
            return Err(anyhow!("未配置模型名称，请先在 AI 设置中选择支持视觉的模型。"));
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        let started = Instant::now();

        if Self::is_anthropic(cfg) {
            let endpoint = Self::anthropic_endpoint(cfg)?;
            let body = serde_json::json!({
                "model": cfg.model.trim(),
                "max_tokens": 4096,
                "system": system,
                "messages": [{
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/png",
                                "data": b64,
                            }
                        },
                        { "type": "text", "text": prompt }
                    ]
                }]
            });
            let resp = self
                .http
                .post(&endpoint)
                .header("x-api-key", cfg.api_key.trim())
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .send()
                .await
                .map_err(|e| anyhow!("请求 Anthropic 视觉接口失败: {}", redact_secret(&e.to_string(), &cfg.api_key)))?;
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(anyhow!("Anthropic 返回 HTTP {}: {}", status.as_u16(), redact_secret(&text, &cfg.api_key).chars().take(360).collect::<String>()));
            }
            let parsed: AnthropicResponse = serde_json::from_str(&text).context("解析视觉响应失败")?;
            let mut out = String::new();
            for blk in parsed.content {
                if blk.block_type == "text" {
                    if let Some(t) = blk.text {
                        out.push_str(&t);
                    }
                }
            }
            return Ok(AiReply {
                content: out.trim().to_string(),
                reasoning: String::new(),
                elapsed_ms: started.elapsed().as_millis(),
            });
        }

        let endpoint = Self::openai_endpoint(cfg)?;
        let use_stream = Self::is_workbuddy(cfg);
        let data_url = format!("data:image/png;base64,{b64}");
        let body = serde_json::json!({
            "model": cfg.model.trim(),
            "temperature": 0.1,
            "stream": use_stream,
            "messages": [
                { "role": "system", "content": system },
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": prompt },
                        { "type": "image_url", "image_url": { "url": data_url } }
                    ]
                }
            ]
        });
        let base_req = self.http.post(&endpoint).json(&body);
        let (req, secret_to_redact) = self.apply_auth_headers(cfg, base_req, use_stream).await?;
        let resp = req
            .send()
            .await
            .map_err(|e| anyhow!("请求视觉模型失败: {}", redact_secret(&e.to_string(), &secret_to_redact)))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(anyhow!("上游视觉模型返回 HTTP {}: {}", status.as_u16(), redact_secret(&text, &secret_to_redact).chars().take(360).collect::<String>()));
        }
        if use_stream || text.trim_start().starts_with("data:") {
            let (content, reasoning_txt, _, _, _) = parse_openai_sse_turn(&text)?;
            return Ok(AiReply {
                content,
                reasoning: reasoning_txt,
                elapsed_ms: started.elapsed().as_millis(),
            });
        }
        let parsed: OpenAiChatResponse = serde_json::from_str(&text).context("解析视觉模型返回 JSON 失败")?;
        let first = parsed.choices.into_iter().next().ok_or_else(|| anyhow!("视觉模型返回为空"))?;
        Ok(AiReply {
            content: first.message.content.unwrap_or_default().trim().to_string(),
            reasoning: first.message.reasoning_content.unwrap_or_default().trim().to_string(),
            elapsed_ms: started.elapsed().as_millis(),
        })
    }

    /// 带 OpenAI Tools/Function Calling 的单轮对话（供 ReadX Lab 多轮自主 Agent 循环使用）
    pub async fn chat_with_tools(
        &self,
        cfg: &AiProviderConfig,
        messages: &[serde_json::Value],
        tools: &[serde_json::Value],
    ) -> Result<ToolChatTurn> {
        self.chat_with_tools_stream(cfg, messages, tools, |_, _| {}).await
    }

    /// 流式版 OpenAI Tools/Function Calling 单轮对话：边接收 SSE 增量边通过 `on_delta(content_delta, reasoning_delta)` 回调。
    pub async fn chat_with_tools_stream<F>(
        &self,
        cfg: &AiProviderConfig,
        messages: &[serde_json::Value],
        tools: &[serde_json::Value],
        mut on_delta: F,
    ) -> Result<ToolChatTurn>
    where
        F: FnMut(&str, &str) + Send,
    {
        if cfg.model.trim().is_empty() {
            return Err(anyhow!("未配置模型名称"));
        }
        let started = Instant::now();
        if Self::is_anthropic(cfg) {
            // Anthropic 回退为普通文本对话
            let simple: Vec<ChatMessage> = messages
                .iter()
                .filter_map(|m| {
                    let role = m.get("role")?.as_str()?;
                    let content = m.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    if content.is_empty() {
                        return None;
                    }
                    Some(ChatMessage {
                        role: if role == "tool" { "user".into() } else { role.into() },
                        content: content.into(),
                    })
                })
                .collect();
            let reply = self.chat_anthropic(cfg, &simple).await?;
            if !reply.content.is_empty() || !reply.reasoning.is_empty() {
                on_delta(&reply.content, &reply.reasoning);
            }
            return Ok(ToolChatTurn {
                content: reply.content,
                reasoning: reply.reasoning,
                tool_calls: Vec::new(),
                elapsed_ms: reply.elapsed_ms,
                prompt_tokens: 0,
                completion_tokens: 0,
            });
        }

        let endpoint = Self::openai_endpoint(cfg)?;
        let reasoning = is_reasoning_model(&cfg.model);
        let mut use_stream = true;
        let mut include_tools = !tools.is_empty();

        for attempt in 0..3 {
            let mut body = serde_json::json!({
                "model": cfg.model.trim(),
                "messages": messages,
                "stream": use_stream,
            });
            if !reasoning {
                body["temperature"] = serde_json::json!(cfg.temperature);
            }
            if include_tools {
                body["tools"] = serde_json::json!(tools);
                body["tool_choice"] = serde_json::json!("auto");
            }
            let base_req = self.http.post(&endpoint).json(&body);
            let (req, secret_to_redact) = self.apply_auth_headers(cfg, base_req, use_stream).await?;
            let resp = req
                .send()
                .await
                .map_err(|e| anyhow!("Agent 模型请求失败: {}", redact_secret(&e.to_string(), &secret_to_redact)))?;
            let status = resp.status();
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_lowercase();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                let clipped: String = redact_secret(&text, &secret_to_redact).chars().take(360).collect();
                if attempt < 2 && use_stream && looks_like_stream_unsupported_error(&clipped) {
                    use_stream = false;
                    continue;
                }
                if attempt < 2 && !use_stream && looks_like_stream_required_error(&clipped) {
                    use_stream = true;
                    continue;
                }
                if attempt < 2 && include_tools && looks_like_tools_unsupported_error(&clipped) {
                    include_tools = false;
                    continue;
                }
                return Err(anyhow!("Agent 模型返回 HTTP {}: {clipped}", status.as_u16()));
            }
            let (content, reasoning_txt, calls, prompt_tokens, completion_tokens) =
                read_openai_auto_stream(resp, &ct, &mut on_delta).await?;
            return Ok(ToolChatTurn {
                content,
                reasoning: reasoning_txt,
                tool_calls: calls,
                elapsed_ms: started.elapsed().as_millis(),
                prompt_tokens,
                completion_tokens,
            });
        }
        Err(anyhow!("Agent 模型请求多次重试失败"))
    }

    /// Freefall 专用超低延迟流式规划调用（直接对齐 `walidboulanouar/freefall` `providers/deepseek.py`）：
    /// - 关闭默认高强度思考（`thinking: { type: "disabled" }`），将首行命令 TTFT 压至 <1s；
    /// - 限制 `max_tokens = 600`，避免模型冗长输出；
    /// - 每个 SSE delta 实时回调 `on_delta`，支撑 Freefall 逐行流式解析与边生成边执行。
    pub async fn freefall_plan_stream<F>(
        &self,
        cfg: &AiProviderConfig,
        messages: &[serde_json::Value],
        max_tokens: u32,
        disable_thinking: bool,
        mut on_delta: F,
    ) -> Result<ToolChatTurn>
    where
        F: FnMut(&str) + Send,
    {
        if cfg.model.trim().is_empty() {
            return Err(anyhow!("未配置模型名称"));
        }
        let started = Instant::now();
        if Self::is_anthropic(cfg) {
            let reply = self
                .chat_with_tools_stream(cfg, messages, &[], |c, _| {
                    if !c.is_empty() {
                        on_delta(c);
                    }
                })
                .await?;
            return Ok(reply);
        }

        let endpoint = Self::openai_endpoint(cfg)?;
        let mut use_stream = true;
        let mut send_thinking_off = disable_thinking;

        for attempt in 0..3 {
            let mut body = serde_json::json!({
                "model": cfg.model.trim(),
                "messages": messages,
                "stream": use_stream,
                "max_tokens": max_tokens,
                "temperature": 0.1,
            });
            if send_thinking_off {
                body["thinking"] = serde_json::json!({ "type": "disabled" });
                body["enable_thinking"] = serde_json::json!(false);
            }
            let base_req = self.http.post(&endpoint).json(&body);
            let (req, secret_to_redact) = self.apply_auth_headers(cfg, base_req, use_stream).await?;
            let resp = req
                .send()
                .await
                .map_err(|e| anyhow!("Freefall 模型请求失败: {}", redact_secret(&e.to_string(), &secret_to_redact)))?;
            let status = resp.status();
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_lowercase();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                let clipped: String = redact_secret(&text, &secret_to_redact).chars().take(360).collect();
                if attempt < 2
                    && send_thinking_off
                    && (clipped.to_lowercase().contains("thinking")
                        || clipped.to_lowercase().contains("unknown")
                        || clipped.to_lowercase().contains("extra_forbidden"))
                {
                    send_thinking_off = false;
                    continue;
                }
                if attempt < 2 && use_stream && looks_like_stream_unsupported_error(&clipped) {
                    use_stream = false;
                    continue;
                }
                if attempt < 2 && !use_stream && looks_like_stream_required_error(&clipped) {
                    use_stream = true;
                    continue;
                }
                return Err(anyhow!("Freefall 模型返回 HTTP {}: {clipped}", status.as_u16()));
            }
            let (content, reasoning_txt, calls, prompt_tokens, completion_tokens) =
                read_openai_auto_stream(resp, &ct, &mut |c: &str, _: &str| {
                    if !c.is_empty() {
                        on_delta(c);
                    }
                })
                .await?;
            return Ok(ToolChatTurn {
                content,
                reasoning: reasoning_txt,
                tool_calls: calls,
                elapsed_ms: started.elapsed().as_millis(),
                prompt_tokens,
                completion_tokens,
            });
        }
        Err(anyhow!("Freefall 模型请求多次重试失败"))
    }

    /// 原生 Computer Use 单轮工具调用：
    /// - Anthropic 走官方 `computer-use-2025-01-24` Beta 协议（`computer_20250124` + `bash_20250124` + `desktop_helper`）
    /// - OpenAI / Gemini / Qwen / Magpie / WorkBuddy 等走标准多模态 Function Calling（`computer` + `bash` + `clipboard`）
    pub async fn computer_use_turn(
        &self,
        cfg: &AiProviderConfig,
        system: &str,
        user_text: &str,
        png_bytes: Option<&[u8]>,
        display_w: u32,
        display_h: u32,
        enable_bash: bool,
    ) -> Result<ToolChatTurn> {
        use base64::Engine as _;
        if cfg.model.trim().is_empty() {
            return Err(anyhow!("未配置模型名称，请先在 AI 设置中选择模型。"));
        }
        let started = Instant::now();
        let b64 = png_bytes.map(|b| base64::engine::general_purpose::STANDARD.encode(b));

        if Self::is_anthropic(cfg) {
            let endpoint = Self::anthropic_endpoint(cfg)?;
            let mut tools = vec![serde_json::json!({
                "type": "computer_20250124",
                "name": "computer",
                "display_width_px": display_w,
                "display_height_px": display_h,
                "display_number": 1,
            })];
            if enable_bash {
                tools.push(serde_json::json!({
                    "type": "bash_20250124",
                    "name": "bash",
                }));
            }
            tools.push(serde_json::json!({
                "name": "desktop_helper",
                "description": "快捷桌面辅助工具：打开应用、打开网址、按无障碍控件编号点击、读写系统剪贴板、或宣布任务完成。",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["open_app", "open_url", "click_element", "clipboard_read", "clipboard_write", "done"]
                        },
                        "app": { "type": "string" },
                        "url": { "type": "string" },
                        "element_id": { "type": "integer" },
                        "text": { "type": "string" },
                        "message": { "type": "string" },
                        "reason": { "type": "string" }
                    },
                    "required": ["action"]
                }
            }));

            let mut content_blocks = Vec::new();
            if let Some(ref img_b64) = b64 {
                content_blocks.push(serde_json::json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": "image/png",
                        "data": img_b64,
                    }
                }));
            }
            content_blocks.push(serde_json::json!({
                "type": "text",
                "text": user_text,
            }));

            let body = serde_json::json!({
                "model": cfg.model.trim(),
                "max_tokens": 2048,
                "system": system,
                "tools": tools,
                "messages": [{
                    "role": "user",
                    "content": content_blocks,
                }]
            });
            let resp = self
                .http
                .post(&endpoint)
                .header("x-api-key", cfg.api_key.trim())
                .header("anthropic-version", "2023-06-01")
                .header("anthropic-beta", "computer-use-2025-01-24")
                .json(&body)
                .send()
                .await
                .map_err(|e| anyhow!("请求 Anthropic Computer Use 失败: {}", redact_secret(&e.to_string(), &cfg.api_key)))?;
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(anyhow!(
                    "Anthropic Computer Use 返回 HTTP {}: {}",
                    status.as_u16(),
                    redact_secret(&text, &cfg.api_key).chars().take(360).collect::<String>()
                ));
            }
            let val: serde_json::Value = serde_json::from_str(&text).context("解析 Anthropic Computer Use 响应失败")?;
            let mut out_text = String::new();
            let mut calls = Vec::new();
            if let Some(blocks) = val.get("content").and_then(|v| v.as_array()) {
                for blk in blocks {
                    match blk.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                        "text" => {
                            if let Some(t) = blk.get("text").and_then(|v| v.as_str()) {
                                if !out_text.is_empty() {
                                    out_text.push('\n');
                                }
                                out_text.push_str(t);
                            }
                        }
                        "tool_use" => {
                            let id = blk.get("id").and_then(|v| v.as_str()).unwrap_or("cu-call").to_string();
                            let name = blk.get("name").and_then(|v| v.as_str()).unwrap_or("computer").to_string();
                            let input = blk.get("input").cloned().unwrap_or_else(|| serde_json::json!({}));
                            calls.push(ToolCallRequest {
                                id,
                                name,
                                arguments: serde_json::to_string(&input).unwrap_or_else(|_| "{}".into()),
                            });
                        }
                        _ => {}
                    }
                }
            }
            return Ok(ToolChatTurn {
                content: out_text.trim().to_string(),
                reasoning: String::new(),
                tool_calls: calls,
                elapsed_ms: started.elapsed().as_millis(),
                prompt_tokens: 0,
                completion_tokens: 0,
            });
        }

        // OpenAI / Gemini / DeepSeek / Qwen / Magpie / WorkBuddy 通用 Computer Use Tool Calling
        let mut tools = vec![serde_json::json!({
            "type": "function",
            "function": {
                "name": "computer",
                "description": format!(
                    "直接控制用户电脑的鼠标、键盘、屏幕、应用与剪贴板。图像像素坐标系为 {}x{}（左上角 [0,0]，右下角 [{},{}]）。",
                    display_w, display_h, display_w, display_h
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": [
                                "screenshot", "cursor_position",
                                "left_click", "double_click", "triple_click", "right_click", "middle_click",
                                "mouse_move", "left_click_drag", "scroll",
                                "type", "key", "open_app", "open_url", "click_element",
                                "clipboard_read", "clipboard_write", "wait", "done"
                            ]
                        },
                        "coordinate": {
                            "type": "array",
                            "items": { "type": "number" },
                            "description": "目标像素坐标 [x, y]（对应图像像素坐标系）"
                        },
                        "start_coordinate": {
                            "type": "array",
                            "items": { "type": "number" },
                            "description": "拖拽起点 [x, y]（仅 left_click_drag）"
                        },
                        "element_id": {
                            "type": "integer",
                            "description": "无障碍控件树中的控件编号 #id（优先用于精准点击原生按钮/输入框）"
                        },
                        "text": { "type": "string", "description": "要输入的文本、快捷键组合（如 cmd+l / Return）或剪贴板内容" },
                        "submit": { "type": "boolean", "description": "输入文本后是否立即按回车" },
                        "scroll_direction": { "type": "string", "enum": ["up", "down", "left", "right"] },
                        "scroll_amount": { "type": "integer", "description": "滚动格数（默认 5）" },
                        "app": { "type": "string", "description": "应用名称，如 Safari / Finder / Calculator" },
                        "url": { "type": "string", "description": "要打开的 https:// 网址" },
                        "duration": { "type": "number", "description": "等待秒数（仅 wait）" },
                        "reason": { "type": "string", "description": "给用户看的简洁中文操作说明" },
                        "risk": { "type": "string", "enum": ["low", "medium", "high"] }
                    },
                    "required": ["action"]
                }
            }
        })];

        if enable_bash {
            tools.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "bash",
                    "description": "在用户电脑上执行终端命令（macOS zsh / Windows PowerShell），可用于查看文件、统计信息、整理目录、打开特定文件等。危险命令会被安全门禁拦截并请求用户确认。",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "command": { "type": "string", "description": "要执行的单条命令" },
                            "reason": { "type": "string", "description": "执行该命令的目的（中文）" },
                            "risk": { "type": "string", "enum": ["low", "medium", "high"] }
                        },
                        "required": ["command"]
                    }
                }
            }));
        }

        let user_content = if let Some(ref img_b64) = b64 {
            serde_json::json!([
                { "type": "text", "text": user_text },
                { "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{img_b64}") } }
            ])
        } else {
            serde_json::json!(user_text)
        };

        let messages = vec![
            serde_json::json!({ "role": "system", "content": system }),
            serde_json::json!({ "role": "user", "content": user_content }),
        ];

        self.chat_with_tools(cfg, &messages, &tools).await
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallRequest {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone)]
pub struct ToolChatTurn {
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCallRequest>,
    pub elapsed_ms: u128,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_include_anthropic_and_urls() {
        let ant = find_preset("anthropic").expect("missing anthropic preset");
        assert!(ant.base_url.contains("anthropic.com"));
        let ollama = find_preset("ollama").expect("missing ollama preset");
        assert!(ollama.base_url.contains("127.0.0.1:11434"));
    }

    #[test]
    fn endpoint_building_works() {
        let mut cfg = AiProviderConfig::default();
        cfg.base_url = "https://api.openai.com/v1/".into();
        assert_eq!(
            AiClient::openai_endpoint(&cfg).unwrap(),
            "https://api.openai.com/v1/chat/completions"
        );
        cfg.base_url = "https://api.anthropic.com".into();
        assert_eq!(
            AiClient::anthropic_endpoint(&cfg).unwrap(),
            "https://api.anthropic.com/v1/messages"
        );
    }

    #[test]
    fn reasoning_model_and_redaction() {
        assert!(is_reasoning_model("o3-mini"));
        assert!(is_reasoning_model("deepseek-reasoner"));
        assert!(!is_reasoning_model("gpt-4o-mini"));
        assert_eq!(
            redact_secret("bad key sk-secret123 here", "sk-secret123"),
            "bad key [REDACTED] here"
        );
    }

    #[test]
    fn truncate_context_is_utf8_safe() {
        let src = "你好CBCT".repeat(200);
        let out = truncate_context_chars(&src, 180);
        assert!(out.contains("已自动截断"));
        assert!(out.chars().count() < src.chars().count());
    }

    #[test]
    fn magpie_workbuddy_endpoints_and_sse_parsing() {
        let mut cfg = AiProviderConfig::default();
        cfg.provider = "magpie".into();
        cfg.base_url = String::new();
        assert_eq!(AiClient::openai_endpoint(&cfg).unwrap(), "http://127.0.0.1:3425/v1/chat/completions");
        cfg.provider = "workbuddy".into();
        assert_eq!(AiClient::openai_endpoint(&cfg).unwrap(), "https://copilot.tencent.com/v2/chat/completions");

        let sse = "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think\"}}]}\n\
                   data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\
                   data: {\"choices\":[{\"delta\":{\"content\":\"World\",\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"a.md\\\"}\"}}]}}]}\n\
                   data: [DONE]\n";
        let (content, reasoning, tcs, _, _) = parse_openai_sse_turn(sse).unwrap();
        assert_eq!(content, "Hello World");
        assert_eq!(reasoning, "think");
        assert_eq!(tcs.len(), 1);
        assert_eq!(tcs[0].name, "read_file");
    }

    #[test]
    fn sse_accumulator_emits_incremental_utf8_deltas() {
        let mut acc = OpenAiSseAccumulator::default();
        let d1 = acc
            .consume_line("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"先\"}}]}")
            .unwrap();
        assert_eq!(d1, Some(("".into(), "先".into())));
        let d2 = acc
            .consume_line("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"思考\"}}]}")
            .unwrap();
        assert_eq!(d2, Some(("".into(), "思考".into())));
        let d3 = acc
            .consume_line("data: {\"choices\":[{\"delta\":{\"content\":\"你好，\"}}]}")
            .unwrap();
        assert_eq!(d3, Some(("你好，".into(), "".into())));
        let d4 = acc
            .consume_line("data: {\"choices\":[{\"delta\":{\"content\":\"世界！\"}}]}")
            .unwrap();
        assert_eq!(d4, Some(("世界！".into(), "".into())));
        let (content, reasoning, _, _, _) = acc.finish();
        assert_eq!(content, "你好，世界！");
        assert_eq!(reasoning, "先思考");
        assert!(looks_like_stream_unsupported_error("stream is not supported for this model"));
        assert!(!looks_like_stream_unsupported_error("non-stream mode is not supported"));
        assert!(looks_like_stream_required_error("non-stream mode is not supported"));
    }
}
