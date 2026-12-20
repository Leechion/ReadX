//! 独立 FinishCheck 完成度核验（借鉴 OpenBot `finish-check.ts`）。
//! 在多步工具任务收尾前以 30s 限时独立判定：
//! `done | continue | user | blocked | waiting` 及缺失项 `missing`。

use crate::state::{api_err, AppState};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

pub const FINISH_CHECK_DEADLINE_SECS: u64 = 30;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FinishCheckResult {
    pub verdict: String, // done | continue | user | blocked | waiting
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing: Option<String>,
}

pub fn parse_finish_check_json(raw: &str) -> FinishCheckResult {
    let trimmed = raw.trim();
    let candidate = if trimmed.starts_with('{') {
        trimmed
    } else if let (Some(s), Some(e)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if e > s { &trimmed[s..=e] } else { trimmed }
    } else {
        trimmed
    };
    if let Ok(v) = serde_json::from_str::<Value>(candidate) {
        let verdict = v
            .get("verdict")
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| matches!(s.as_str(), "done" | "continue" | "user" | "blocked" | "waiting"))
            .unwrap_or_else(|| "done".into());
        let missing = v
            .get("missing")
            .and_then(|x| x.as_str())
            .map(|s| s.trim().chars().take(600).collect::<String>())
            .filter(|s| !s.is_empty());
        return FinishCheckResult { verdict, missing };
    }
    FinishCheckResult {
        verdict: "done".into(),
        missing: None,
    }
}

pub fn build_finish_check_prompt(request: &str, answer: &str, traces: &[Value]) -> String {
    let step_lines: Vec<String> = traces
        .iter()
        .take(40)
        .map(|t| {
            let tool = t.get("tool").and_then(|v| v.as_str()).unwrap_or("tool");
            let status = t.get("status").and_then(|v| v.as_str()).unwrap_or("ok");
            let sum: String = t
                .get("summary")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(180)
                .collect();
            format!("- {tool} [{status}]: {sum}")
        })
        .collect();
    let req_clip: String = request.chars().take(2000).collect();
    let ans_clip: String = answer.chars().take(4000).collect();
    format!(
        "请核验下面智能体回合是否真正完成了用户要求。\n\
只输出一个 JSON 对象：{{\"verdict\":\"done|continue|user|blocked|waiting\",\"missing\":\"若未完成，一句话说明缺什么；已完成填 null\"}}。\n\
判定准则：\n\
- done: 用户要求已实质完成或已给出明确结论\n\
- continue: 仍有可由智能体自行完成但遗漏的明确步骤（如漏编译、漏校验、漏写入文件）\n\
- user: 必须等待用户提供信息/确认/审批\n\
- blocked: 遇外部不可恢复错误或缺少权限\n\
- waiting: 已派发子任务或后台任务等待结果\n\n\
<user_request>\n{req_clip}\n</user_request>\n\
<tool_steps>\n{}\n</tool_steps>\n\
<assistant_answer>\n{ans_clip}\n</assistant_answer>",
        if step_lines.is_empty() {
            "(无工具步骤)".into()
        } else {
            step_lines.join("\n")
        }
    )
}

pub async fn run_finish_check(
    state: &AppState,
    cfg: &readx_core::models::AiProviderConfig,
    request: &str,
    answer: &str,
    traces: &[Value],
) -> FinishCheckResult {
    if !readx_ai::is_config_ready(cfg) {
        return FinishCheckResult {
            verdict: "done".into(),
            missing: None,
        };
    }
    let prompt = build_finish_check_prompt(request, answer, traces);
    let msgs = vec![
        readx_ai::ChatMessage {
            role: "system".into(),
            content: "你是严谨的任务完成度审计员，只输出合法 JSON 对象。".into(),
        },
        readx_ai::ChatMessage {
            role: "user".into(),
            content: prompt,
        },
    ];
    match tokio::time::timeout(
        Duration::from_secs(FINISH_CHECK_DEADLINE_SECS),
        state.ai_client.chat(cfg, &msgs),
    )
    .await
    {
        Ok(Ok(reply)) => parse_finish_check_json(&reply.content),
        _ => FinishCheckResult {
            verdict: "done".into(),
            missing: None,
        },
    }
}

pub async fn finish_check_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let request = body.get("request").and_then(|v| v.as_str()).unwrap_or("").trim();
    let answer = body.get("answer").and_then(|v| v.as_str()).unwrap_or("").trim();
    if request.is_empty() || answer.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "需要提供 request 与 answer").into_response();
    }
    let bot_id = body.get("botId").and_then(|v| v.as_str());
    let traces: Vec<Value> = body
        .get("traces")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let cfg = crate::routes::researchbot::resolve_bot_ai_config_for(&state, bot_id);
    let res = run_finish_check(&state, &cfg, request, answer, &traces).await;
    Json(json!({ "ok": true, "result": res })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_verdict_and_missing_safely() {
        let r = parse_finish_check_json("```json\n{\"verdict\":\"continue\",\"missing\":\"漏掉了 cargo test\"}\n```");
        assert_eq!(r.verdict, "continue");
        assert_eq!(r.missing.as_deref(), Some("漏掉了 cargo test"));

        let fallback = parse_finish_check_json("not json");
        assert_eq!(fallback.verdict, "done");
        assert!(fallback.missing.is_none());

        let bad_v = parse_finish_check_json("{\"verdict\":\"magic\",\"missing\":null}");
        assert_eq!(bad_v.verdict, "done");
    }
}
