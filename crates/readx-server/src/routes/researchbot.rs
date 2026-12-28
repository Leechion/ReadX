use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::Json;
use futures_util::stream::Stream;
use readx_core::models::AiProviderConfig;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use uuid::Uuid;

fn parse_json_or(s: &str, fallback: Value) -> Value {
    serde_json::from_str(s).unwrap_or(fallback)
}

pub(crate) fn load_bots(state: &AppState) -> Vec<Value> {
    let Ok(conn) = state.db_lock() else { return vec![] };
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, name, role, shape, color, avatar_image, is_main, engine, model_ref, effort,
                instructions, permission_preset, work_dir, extra_dirs_json, private_mode, section_id,
                pinned, pin_order, hidden, current_part_id, parts_json, created_at, updated_at,
                presence_status, skill_ids_json, mcp_server_ids_json
         FROM researchbot_bots ORDER BY pinned DESC, pin_order ASC, is_main DESC, created_at ASC",
    ) else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "name": r.get::<_, String>(1)?,
            "role": r.get::<_, String>(2)?,
            "shape": r.get::<_, String>(3)?,
            "color": r.get::<_, String>(4)?,
            "avatarImage": r.get::<_, String>(5)?,
            "isMain": r.get::<_, i64>(6)? != 0,
            "engine": r.get::<_, String>(7)?,
            "modelRef": r.get::<_, String>(8)?,
            "effort": r.get::<_, String>(9)?,
            "instructions": r.get::<_, String>(10)?,
            "permissionPreset": r.get::<_, String>(11)?,
            "workDir": r.get::<_, String>(12)?,
            "extraDirs": parse_json_or(&r.get::<_, String>(13)?, json!([])),
            "privateMode": r.get::<_, i64>(14)? != 0,
            "sectionId": r.get::<_, String>(15)?,
            "pinned": r.get::<_, i64>(16)? != 0,
            "pinOrder": r.get::<_, i64>(17)?,
            "hidden": r.get::<_, i64>(18)? != 0,
            "currentPartId": r.get::<_, String>(19)?,
            "parts": parse_json_or(&r.get::<_, String>(20)?, json!([])),
            "createdAt": r.get::<_, String>(21)?,
            "updatedAt": r.get::<_, String>(22)?,
            "presenceStatus": r.get::<_, Option<String>>(23)?.unwrap_or_else(|| "online".into()),
            "skillIds": parse_json_or(&r.get::<_, Option<String>>(24)?.unwrap_or_else(|| "[]".into()), json!([])),
            "mcpServerIds": parse_json_or(&r.get::<_, Option<String>>(25)?.unwrap_or_else(|| "[]".into()), json!([])),
        }))
    }) else {
        return vec![];
    };
    rows.flatten().collect()
}

/// 返回指定 Bot 被授权访问的 MCP 服务器 ID 白名单；空向量表示允许访问全部已启用的 MCP 服务器。
pub(crate) fn load_bot_allowed_mcp_ids(state: &AppState, bot_id: &str) -> Vec<String> {
    let Ok(conn) = state.db_lock() else {
        return Vec::new();
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT COALESCE(mcp_server_ids_json, '[]') FROM researchbot_bots WHERE id = ?1",
            params![bot_id],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub(crate) fn load_groups(state: &AppState) -> Vec<Value> {
    let Ok(conn) = state.db_lock() else { return vec![] };
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, name, named, notice, avatar_image, mode, admin_bot_id, members_json,
                permission_preset, work_dir, extra_dirs_json, section_id, pinned, pin_order, hidden,
                goal_json, past_goals_json, todos_json, tasks_json, current_part_id, parts_json,
                created_at, updated_at, repo_path, frozen_paths_json, train_cmd, eval_cmd, goal_stage,
                pipeline_stage, auto_pilot, pipeline_meta_json, topic_goal, topic_locked, seed_papers_json,
                compute_node_id, assigned_gpu_ids, compute_tier, path_mode, remote_repo_path,
                remote_data_mount, frozen_baseline_sha256
         FROM researchbot_groups ORDER BY pinned DESC, pin_order ASC, created_at ASC",
    ) else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "name": r.get::<_, String>(1)?,
            "named": r.get::<_, i64>(2)? != 0,
            "notice": r.get::<_, String>(3)?,
            "avatarImage": r.get::<_, String>(4)?,
            "mode": r.get::<_, String>(5)?,
            "adminBotId": r.get::<_, String>(6)?,
            "members": parse_json_or(&r.get::<_, String>(7)?, json!([])),
            "permissionPreset": r.get::<_, String>(8)?,
            "workDir": r.get::<_, String>(9)?,
            "extraDirs": parse_json_or(&r.get::<_, String>(10)?, json!([])),
            "sectionId": r.get::<_, String>(11)?,
            "pinned": r.get::<_, i64>(12)? != 0,
            "pinOrder": r.get::<_, i64>(13)?,
            "hidden": r.get::<_, i64>(14)? != 0,
            "goal": parse_json_or(&r.get::<_, String>(15)?, Value::Null),
            "pastGoals": parse_json_or(&r.get::<_, String>(16)?, json!([])),
            "todos": parse_json_or(&r.get::<_, String>(17)?, json!([])),
            "tasks": parse_json_or(&r.get::<_, String>(18)?, json!([])),
            "currentPartId": r.get::<_, String>(19)?,
            "parts": parse_json_or(&r.get::<_, String>(20)?, json!([])),
            "createdAt": r.get::<_, String>(21)?,
            "updatedAt": r.get::<_, String>(22)?,
            "repoPath": r.get::<_, Option<String>>(23)?.unwrap_or_default(),
            "frozenPaths": parse_json_or(&r.get::<_, Option<String>>(24)?.unwrap_or_else(|| "[]".into()), json!([])),
            "trainCmd": r.get::<_, Option<String>>(25)?.unwrap_or_default(),
            "evalCmd": r.get::<_, Option<String>>(26)?.unwrap_or_default(),
            "goalStage": r.get::<_, Option<String>>(27)?.unwrap_or_default(),
            "pipelineStage": r.get::<_, Option<String>>(28)?.unwrap_or_else(|| "topic_scoping".into()),
            "autoPilot": r.get::<_, Option<String>>(29)?.unwrap_or_else(|| "full_auto".into()),
            "pipelineMeta": parse_json_or(&r.get::<_, Option<String>>(30)?.unwrap_or_else(|| "{}".into()), json!({})),
            "topicGoal": r.get::<_, Option<String>>(31)?.unwrap_or_default(),
            "topicLocked": r.get::<_, Option<i64>>(32)?.unwrap_or(0) != 0,
            "seedPapers": parse_json_or(&r.get::<_, Option<String>>(33)?.unwrap_or_else(|| "[]".into()), json!([])),
            "computeNodeId": r.get::<_, Option<String>>(34)?.unwrap_or_else(|| "local".into()),
            "assignedGpuIds": r.get::<_, Option<String>>(35)?.unwrap_or_default(),
            "computeTier": r.get::<_, Option<String>>(36)?.unwrap_or_default(),
            "pathMode": r.get::<_, Option<String>>(37)?.unwrap_or_default(),
            "remoteRepoPath": r.get::<_, Option<String>>(38)?.unwrap_or_default(),
            "remoteDataMount": r.get::<_, Option<String>>(39)?.unwrap_or_default(),
            "frozenBaselineSha256": r.get::<_, Option<String>>(40)?.unwrap_or_default(),
        }))
    }) else {
        return vec![];
    };
    rows.flatten().collect()
}

#[derive(Debug, Clone)]
pub(crate) struct ProviderRecord {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub api_key: String,
    pub models: Vec<Value>,
    pub default_model: String,
    pub enabled: bool,
    pub read_only: bool,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) fn mask_api_key(key: &str) -> String {
    let k = key.trim();
    if k.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = k.chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}••••{tail}")
}

pub(crate) fn kind_needs_no_key(kind: &str, base_url: &str) -> bool {
    let k = kind.trim().to_lowercase();
    matches!(k.as_str(), "magpie" | "ollama" | "workbuddy" | "codex" | "claude" | "kimi")
        || base_url.contains(concat!("127.0.0", ".1"))
        || base_url.contains("localhost")
}

pub(crate) fn default_base_url_for_kind(kind: &str) -> &'static str {
    match kind.trim().to_lowercase().as_str() {
        "magpie" => readx_ai::MAGPIE_DEFAULT_BASE_URL,
        "deepseek" => "https://api.deepseek.com/v1",
        "openai" => "https://api.openai.com/v1",
        "anthropic" => "https://api.anthropic.com/v1",
        "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai",
        "ollama" => concat!("http://127.0.0", ".1:11434/v1"),
        "openrouter" => "https://openrouter.ai/api/v1",
        _ => "",
    }
}

pub(crate) fn list_db_provider_records(state: &AppState) -> Vec<ProviderRecord> {
    let Ok(conn) = state.db_lock() else { return vec![] };
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, name, kind, base_url, api_key, models_json, enabled, created_at, updated_at
         FROM researchbot_providers ORDER BY created_at ASC",
    ) else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map([], |r| {
        let models_raw: String = r.get(5)?;
        let models: Vec<Value> = serde_json::from_str(&models_raw).unwrap_or_default();
        let default_model = models
            .first()
            .and_then(|m| m.get("id").and_then(|x| x.as_str()))
            .unwrap_or("")
            .to_string();
        Ok(ProviderRecord {
            id: r.get(0)?,
            name: r.get(1)?,
            kind: r.get(2)?,
            base_url: r.get(3)?,
            api_key: r.get(4)?,
            models,
            default_model,
            enabled: r.get::<_, i64>(6)? != 0,
            read_only: false,
            created_at: r.get(7)?,
            updated_at: r.get(8)?,
        })
    }) else {
        return vec![];
    };
    rows.flatten().collect()
}

pub(crate) fn list_readx_synced_providers(state: &AppState) -> Vec<ProviderRecord> {
    let cfg = crate::routes::ai::load_cfg(state);
    let mut out = Vec::new();
    let prov = if cfg.provider.trim().is_empty() {
        "openai".to_string()
    } else {
        cfg.provider.trim().to_lowercase()
    };
    let pub_base = if prov == "magpie" && cfg.base_url.trim().is_empty() {
        readx_ai::MAGPIE_DEFAULT_BASE_URL.to_string()
    } else {
        cfg.base_url.trim().trim_end_matches('/').to_string()
    };
    let mut default_ch_key = String::new();
    if readx_ai::is_config_ready(&cfg) {
        default_ch_key = format!("{}|{}", prov, pub_base);
        let model_id = if cfg.model.trim().is_empty() {
            if prov == "magpie" {
                readx_ai::MAGPIE_DEFAULT_MODEL.to_string()
            } else {
                "default-model".to_string()
            }
        } else {
            cfg.model.trim().to_string()
        };
        out.push(ProviderRecord {
            id: "readx-default".into(),
            name: format!("ReadX 全局 AI ({prov})"),
            kind: prov.clone(),
            base_url: pub_base.clone(),
            api_key: cfg.api_key.clone(),
            models: vec![json!({ "id": model_id, "name": model_id })],
            default_model: model_id,
            enabled: true,
            read_only: true,
            created_at: String::new(),
            updated_at: String::new(),
        });
    }

    // 同步 app/config.json 中已保存的历史 HTTP 渠道（如 openai|https://api.llm.ustc.edu.cn）
    let mut chans: Vec<(String, String, String, String)> = cfg
        .connections
        .iter()
        .filter_map(|(dest, key)| {
            let (k, b) = dest.split_once('|')?;
            let kind = k.trim().to_lowercase();
            let base = b.trim().trim_end_matches('/').to_string();
            let key_trim = key.trim().to_string();
            if !matches!(kind.as_str(), "openai" | "anthropic") || base.is_empty() {
                return None;
            }
            let is_local = base.contains(concat!("127.0.0", ".1")) || base.contains("localhost");
            if (key_trim.is_empty() || key_trim.contains("在这里填入")) && !is_local {
                return None;
            }
            Some((dest.clone(), kind, base, key_trim))
        })
        .collect();
    chans.sort_by(|a, b| a.0.cmp(&b.0));

    for (_, kind, base, key) in chans {
        let ch_key = format!("{kind}|{base}");
        if !default_ch_key.is_empty() && ch_key == default_ch_key {
            continue;
        }
        let hash = readx_core::models::sha256_hex(&ch_key);
        let id = format!("readx-ch-{}", &hash[..8]);
        let host = reqwest::Url::parse(&base)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_else(|| base.clone());
        out.push(ProviderRecord {
            id,
            name: format!("{host} (ReadX)"),
            kind,
            base_url: base,
            api_key: key,
            models: Vec::new(),
            default_model: String::new(),
            enabled: true,
            read_only: true,
            created_at: String::new(),
            updated_at: String::new(),
        });
    }

    // 若已登录 WorkBuddy 但当前全局未切在 workbuddy，补充一个 readx-wb 渠道
    if prov != "workbuddy" {
        let wb_path = readx_core::workbuddy_auth_path(&state.cfg.data_root);
        if readx_ai::load_workbuddy_credential(&wb_path)
            .map(|c| !c.access_token.trim().is_empty())
            .unwrap_or(false)
        {
            out.push(ProviderRecord {
                id: "readx-wb".into(),
                name: "WorkBuddy 国内版 (ReadX)".into(),
                kind: "workbuddy".into(),
                base_url: String::new(),
                api_key: String::new(),
                models: Vec::new(),
                default_model: String::new(),
                enabled: true,
                read_only: true,
                created_at: String::new(),
                updated_at: String::new(),
            });
        }
    }
    out
}

pub(crate) fn provider_channel_key(kind: &str, base_url: &str, api_key: &str) -> String {
    let k = kind.trim().to_lowercase();
    let raw_base = base_url.trim().trim_end_matches('/');
    let base = if raw_base.is_empty() {
        default_base_url_for_kind(&k)
    } else {
        raw_base
    }
    .trim_end_matches('/')
    .to_lowercase();
    let key_fp = if kind_needs_no_key(&k, &base) {
        String::new()
    } else {
        api_key.trim().to_string()
    };
    format!("{k}|{base}|{key_fp}")
}

fn provider_sort_ts(ts: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(ts.trim())
        .map(|dt| dt.timestamp_nanos_opt().unwrap_or_else(|| dt.timestamp().saturating_mul(1_000_000_000)))
        .unwrap_or(i64::MIN)
}

fn canonical_provider_rank(r: &ProviderRecord) -> (bool, i64, &str, usize, i64, &str) {
    (
        r.enabled,
        provider_sort_ts(&r.updated_at),
        r.updated_at.as_str(),
        r.models.len(),
        provider_sort_ts(&r.created_at),
        r.id.as_str(),
    )
}

fn is_better_canonical_provider(candidate: &ProviderRecord, current: &ProviderRecord) -> bool {
    canonical_provider_rank(candidate) > canonical_provider_rank(current)
}

/// 按规范化渠道指纹 `(kind, base_url, api_key)` 对数据库供应商记录去重。
/// 同一渠道保留最新更新（优先已启用）的那条作为代表记录，并将其余重复 ID 放入 `alias_ids`，
/// 以保持既有 bot `model_ref` 在后端与前端上下文查询上的兼容性。
pub(crate) fn dedup_provider_records(records: Vec<ProviderRecord>) -> Vec<(ProviderRecord, Vec<String>)> {
    let mut order: Vec<String> = Vec::new();
    let mut groups: std::collections::HashMap<String, Vec<ProviderRecord>> = std::collections::HashMap::new();
    for rec in records {
        let key = provider_channel_key(&rec.kind, &rec.base_url, &rec.api_key);
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push(rec);
    }

    let mut out = Vec::with_capacity(order.len());
    for key in order {
        let Some(items) = groups.remove(&key) else { continue };
        let mut iter = items.into_iter();
        let Some(mut best) = iter.next() else { continue };
        let mut aliases = Vec::new();
        for item in iter {
            if is_better_canonical_provider(&item, &best) {
                aliases.push(best.id);
                best = item;
            } else {
                aliases.push(item.id);
            }
        }
        out.push((best, aliases));
    }
    out
}

pub(crate) fn provider_record_to_json(rec: &ProviderRecord) -> Value {
    provider_record_to_json_with_aliases(rec, &[])
}

pub(crate) fn provider_record_to_json_with_aliases(rec: &ProviderRecord, alias_ids: &[String]) -> Value {
    let has_key = !rec.api_key.trim().is_empty() || kind_needs_no_key(&rec.kind, &rec.base_url);
    let mut obj = json!({
        "id": rec.id,
        "name": rec.name,
        "kind": rec.kind,
        "baseUrl": rec.base_url,
        "hasKey": has_key,
        "hasApiKey": has_key,
        "apiKeyMasked": mask_api_key(&rec.api_key),
        "models": rec.models,
        "defaultModel": rec.default_model,
        "enabled": rec.enabled,
        "readOnly": rec.read_only,
        "createdAt": rec.created_at,
        "updatedAt": rec.updated_at,
    });
    if !alias_ids.is_empty() {
        obj["aliasIds"] = json!(alias_ids);
    }
    obj
}

fn load_providers(state: &AppState) -> Vec<Value> {
    let deduped = dedup_provider_records(list_db_provider_records(state));
    let mut seen_ids: std::collections::HashSet<String> = deduped.iter().map(|(r, _)| r.id.clone()).collect();
    let mut seen_enabled_channels: std::collections::HashSet<String> = deduped
        .iter()
        .filter(|(r, _)| r.enabled)
        .map(|(r, _)| provider_channel_key(&r.kind, &r.base_url, &r.api_key))
        .collect();
    let mut out: Vec<Value> = deduped
        .iter()
        .map(|(rec, aliases)| provider_record_to_json_with_aliases(rec, aliases))
        .collect();
    for synced in list_readx_synced_providers(state) {
        let ch_key = provider_channel_key(&synced.kind, &synced.base_url, &synced.api_key);
        if seen_enabled_channels.contains(&ch_key) {
            continue;
        }
        if seen_ids.insert(synced.id.clone()) {
            seen_enabled_channels.insert(ch_key);
            out.push(provider_record_to_json(&synced));
        }
    }
    out
}

pub fn build_roster_snapshot(state: &AppState) -> Value {
    let bots = load_bots(state);
    let groups = load_groups(state);
    let providers = load_providers(state);
    let main_bot_ids: Vec<String> = bots
        .iter()
        .filter(|b| b["isMain"].as_bool().unwrap_or(false))
        .filter_map(|b| b["id"].as_str().map(|s| s.to_string()))
        .collect();

    let (sections, prefs, schedules, secrets, works, calls, waits, compute_nodes, previews) = state
        .db_lock()
        .ok()
        .map(|conn| {
            let sections: Vec<Value> = conn
                .prepare("SELECT id, name, color, collapsed, sort_order, created_at FROM researchbot_sections ORDER BY sort_order ASC")
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| {
                        Ok(json!({
                            "id": r.get::<_, String>(0)?,
                            "name": r.get::<_, String>(1)?,
                            "color": r.get::<_, String>(2)?,
                            "collapsed": r.get::<_, i64>(3)? != 0,
                            "sortOrder": r.get::<_, i64>(4)?,
                            "createdAt": r.get::<_, String>(5)?,
                        }))
                    })
                    .ok()
                    .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default();

            let prefs: Value = conn
                .query_row("SELECT value_json FROM researchbot_prefs WHERE key = 'team_prefs'", [], |r| r.get::<_, String>(0))
                .optional()
                .ok()
                .flatten()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| {
                    json!({
                        "appearance": {
                            "theme": "readx",
                            "mode": "system",
                            "layout": "bubble",
                            "density": "standard",
                            "avatarMotion": "normal",
                            "effects": "full",
                            "messageWidth": 80,
                            "fontSize": 14,
                            "showThinking": true,
                        },
                        "enterToSend": true,
                        "defaultPermission": "workspace",
                        "memorySizeTeam": 4000,
                        "memorySizeGroup": 12000,
                        "memorySizeBot": 8000,
                        "backgroundAfterSec": 45,
                    })
                });

            let schedules: Vec<Value> = conn
                .prepare("SELECT id, target_kind, target_id, title, prompt, rrule, interval_sec, next_run_at, last_run_at, last_status, active, created_at, updated_at FROM researchbot_schedules")
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| {
                        Ok(json!({
                            "id": r.get::<_, String>(0)?,
                            "targetKind": r.get::<_, String>(1)?,
                            "targetId": r.get::<_, String>(2)?,
                            "title": r.get::<_, String>(3)?,
                            "prompt": r.get::<_, String>(4)?,
                            "rrule": r.get::<_, String>(5)?,
                            "intervalSec": r.get::<_, i64>(6)?,
                            "nextRunAt": r.get::<_, String>(7)?,
                            "lastRunAt": r.get::<_, String>(8)?,
                            "lastStatus": r.get::<_, String>(9)?,
                            "active": r.get::<_, i64>(10)? != 0,
                            "createdAt": r.get::<_, String>(11)?,
                            "updatedAt": r.get::<_, String>(12)?,
                        }))
                    })
                    .ok()
                    .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default();

            let secrets: Vec<Value> = conn
                .prepare("SELECT name, masked, delivery, created_at, updated_at FROM researchbot_secrets")
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| {
                        Ok(json!({
                            "name": r.get::<_, String>(0)?,
                            "masked": r.get::<_, String>(1)?,
                            "delivery": r.get::<_, String>(2)?,
                            "createdAt": r.get::<_, String>(3)?,
                            "updatedAt": r.get::<_, String>(4)?,
                        }))
                    })
                    .ok()
                    .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default();

            let works: Vec<Value> = conn
                .prepare("SELECT work_id, work_ref, bot_id, room_id, parent_work_id, caller_bot_id, kind, deliver_to, goal, status, pause_reason, result_summary, error_message, created_at, updated_at, finished_at FROM researchbot_works ORDER BY updated_at DESC LIMIT 80")
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| {
                        Ok(json!({
                            "workId": r.get::<_, String>(0)?,
                            "workRef": r.get::<_, String>(1)?,
                            "botId": r.get::<_, String>(2)?,
                            "roomId": r.get::<_, String>(3)?,
                            "parentWorkId": r.get::<_, String>(4)?,
                            "callerBotId": r.get::<_, String>(5)?,
                            "kind": r.get::<_, String>(6)?,
                            "deliverTo": r.get::<_, String>(7)?,
                            "goal": r.get::<_, String>(8)?,
                            "status": r.get::<_, String>(9)?,
                            "pauseReason": r.get::<_, String>(10)?,
                            "resultSummary": r.get::<_, String>(11)?,
                            "errorMessage": r.get::<_, String>(12)?,
                            "createdAt": r.get::<_, String>(13)?,
                            "updatedAt": r.get::<_, String>(14)?,
                            "finishedAt": r.get::<_, String>(15)?,
                        }))
                    })
                    .ok()
                    .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default();

            let calls: Vec<Value> = conn
                .prepare("SELECT call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id, room_id, goal, status, question, answer, result_summary, created_at, updated_at, settled_at FROM researchbot_calls ORDER BY created_at DESC LIMIT 50")
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| {
                        Ok(json!({
                            "callId": r.get::<_, String>(0)?,
                            "parentWorkId": r.get::<_, String>(1)?,
                            "childWorkId": r.get::<_, String>(2)?,
                            "callerBotId": r.get::<_, String>(3)?,
                            "calleeBotId": r.get::<_, String>(4)?,
                            "roomId": r.get::<_, String>(5)?,
                            "goal": r.get::<_, String>(6)?,
                            "status": r.get::<_, String>(7)?,
                            "question": r.get::<_, String>(8)?,
                            "answer": r.get::<_, String>(9)?,
                            "resultSummary": r.get::<_, String>(10)?,
                            "createdAt": r.get::<_, String>(11)?,
                            "updatedAt": r.get::<_, String>(12)?,
                            "settledAt": r.get::<_, String>(13)?,
                        }))
                    })
                    .ok()
                    .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default();

            let waits: Vec<Value> = conn
                .prepare("SELECT wait_id, work_id, blocker_kind, blocker_id, bot_id, room_id, reason, status, created_at, resolved_at FROM researchbot_waits ORDER BY created_at DESC LIMIT 50")
                .ok()
                .and_then(|mut s| {
                    s.query_map([], |r| {
                        Ok(json!({
                            "waitId": r.get::<_, String>(0)?,
                            "workId": r.get::<_, String>(1)?,
                            "blockerKind": r.get::<_, String>(2)?,
                            "blockerId": r.get::<_, String>(3)?,
                            "botId": r.get::<_, String>(4)?,
                            "roomId": r.get::<_, String>(5)?,
                            "reason": r.get::<_, String>(6)?,
                            "status": r.get::<_, String>(7)?,
                            "createdAt": r.get::<_, String>(8)?,
                            "resolvedAt": r.get::<_, String>(9)?,
                        }))
                    })
                    .ok()
                    .map(|rows| rows.flatten().collect())
                })
                .unwrap_or_default();

            let nodes = load_compute_nodes(&conn);

            let mut previews = serde_json::Map::new();
            if let Ok(mut s) = conn.prepare(
                "SELECT chat_kind, chat_id, content FROM researchbot_messages
                 WHERE rowid IN (SELECT MAX(rowid) FROM researchbot_messages GROUP BY chat_kind, chat_id)",
            ) {
                if let Ok(rows) = s.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
                }) {
                    for (ck, cid, txt) in rows.flatten() {
                        let snippet: String = txt.chars().take(60).collect();
                        previews.insert(format!("{ck}:{cid}"), json!(snippet));
                    }
                }
            }

            (sections, prefs, schedules, secrets, works, calls, waits, nodes, Value::Object(previews))
        })
        .unwrap_or_else(|| (vec![], json!({}), vec![], vec![], vec![], vec![], vec![], vec![], json!({})));

    let activities: Vec<Value> = state
        .active_bot_activities
        .lock()
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();

    json!({
        "bots": bots,
        "groups": groups,
        "sections": sections,
        "mainBotIds": main_bot_ids,
        "prefs": prefs,
        "providers": providers,
        "localAgents": [],
        "installedSkills": crate::routes::researchbot_skills::list_installed_skills_json(state),
        "schedules": schedules,
        "secrets": secrets,
        "works": works,
        "calls": calls,
        "waits": waits,
        "activities": activities,
        "computeNodes": compute_nodes,
        "previews": previews,
    })
}

pub async fn get_state(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(build_roster_snapshot(&state))
}

pub async fn events_sse(
    State(state): State<Arc<AppState>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.sse_tx.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|item| match item {
        Ok(ev) => {
            let data = serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into());
            Some(Ok(Event::default()
                .id(ev.seq.to_string())
                .event(ev.kind)
                .data(data)))
        }
        Err(_) => None,
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(20)))
}

pub async fn bots_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({ "bots": load_bots(&state) }))
}

pub async fn bots_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let id = format!("bot_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let now = now_iso();
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("Bot");
    let role = body.get("role").and_then(|v| v.as_str()).unwrap_or("");
    let shape = body.get("shape").and_then(|v| v.as_str()).unwrap_or("whale");
    let color = body.get("color").and_then(|v| v.as_str()).unwrap_or("deepseek");
    let instructions = body.get("instructions").and_then(|v| v.as_str()).unwrap_or("");
    let model_ref = body.get("modelRef").and_then(|v| v.as_str()).unwrap_or("");
    let mcp_ids_json = match body.get("mcpServerIds") {
        Some(Value::Array(arr)) => {
            let clean: Vec<String> = arr
                .iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect();
            let has_none = clean.iter().any(|s| s == "__none__");
            let real_ids: Vec<String> = clean.into_iter().filter(|s| s != "__none__").collect();
            let normalized = if !real_ids.is_empty() {
                real_ids
            } else if has_none {
                vec!["__none__".to_string()]
            } else {
                Vec::new()
            };
            serde_json::to_string(&normalized).unwrap_or_else(|_| "[]".into())
        }
        _ => "[]".into(),
    };
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_bots(id, name, role, shape, color, avatar_image, is_main, engine, model_ref, effort, instructions, permission_preset, work_dir, extra_dirs_json, private_mode, section_id, pinned, pin_order, hidden, current_part_id, parts_json, created_at, updated_at, mcp_server_ids_json)
             VALUES(?1, ?2, ?3, ?4, ?5, '', 0, '', ?6, 'medium', ?7, 'workspace', '', '[]', 0, '', 0, 0, 0, 'part_1', '[]', ?8, ?8, ?9)",
            params![id, name, role, shape, color, model_ref, instructions, now, mcp_ids_json],
        );
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    Json(json!({ "id": id, "bots": snap["bots"] }))
}

pub async fn bot_patch(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let now = now_iso();
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("数据库锁定失败: {e}")).into_response(),
    };
    for (jkey, col) in [
        ("name", "name"),
        ("role", "role"),
        ("shape", "shape"),
        ("color", "color"),
        ("modelRef", "model_ref"),
        ("effort", "effort"),
        ("instructions", "instructions"),
        ("permissionPreset", "permission_preset"),
        ("workDir", "work_dir"),
        ("presenceStatus", "presence_status"),
    ] {
        if let Some(v) = body.get(jkey).and_then(|x| x.as_str()) {
            let sql = format!("UPDATE researchbot_bots SET {col}=?1, updated_at=?2 WHERE id=?3");
            if let Err(e) = conn.execute(&sql, params![v, now, id]) {
                tracing::error!(target: "readx::db", "bot_patch 更新 {col} 失败: {e}");
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("更新成员失败: {e}")).into_response();
            }
        }
    }
    if let Some(val) = body.get("mcpServerIds") {
        let raw_json_opt = match val {
            Value::Null => Some("[]".to_string()),
            Value::Array(arr) => {
                let clean: Vec<String> = arr
                    .iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect();
                let has_none = clean.iter().any(|s| s == "__none__");
                let real_ids: Vec<String> = clean.into_iter().filter(|s| s != "__none__").collect();
                let normalized = if !real_ids.is_empty() {
                    real_ids
                } else if has_none {
                    vec!["__none__".to_string()]
                } else {
                    Vec::new()
                };
                Some(serde_json::to_string(&normalized).unwrap_or_else(|_| "[]".into()))
            }
            _ => None,
        };
        if let Some(raw_json) = raw_json_opt {
            if let Err(e) = conn.execute(
                "UPDATE researchbot_bots SET mcp_server_ids_json=?1, updated_at=?2 WHERE id=?3",
                params![raw_json, now, id],
            ) {
                tracing::error!(target: "readx::db", "bot_patch 更新 mcp_server_ids_json 失败: {e}");
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("更新 MCP 授权失败: {e}")).into_response();
            }
        }
    }
    drop(conn);
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap);
    Json(json!({ "ok": true, "id": id })).into_response()
}

pub async fn bot_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("数据库锁定失败: {e}")).into_response(),
    };
    if let Err(e) = conn.execute("DELETE FROM researchbot_bots WHERE id = ?1", params![id]) {
        tracing::error!(target: "readx::db", "bot_delete 失败: {e}");
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("删除成员失败: {e}")).into_response();
    }
    drop(conn);
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap);
    Json(json!({ "deleted": true })).into_response()
}

pub async fn bot_stop(
    Path(id): Path<String>,
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> impl IntoResponse {
    let payload = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let chat_kind = payload.get("chatKind").and_then(|v| v.as_str()).unwrap_or("");
    let chat_id = payload.get("chatId").and_then(|v| v.as_str()).unwrap_or("");

    if id == "__group__" || chat_kind == "group" {
        let gid = if !chat_id.is_empty() { chat_id } else { id.as_str() };
        let members: Vec<String> = state
            .db_lock()
            .ok()
            .and_then(|c| crate::routes::researchbot_lab::load_group_row(&c, gid))
            .map(|g| g.members)
            .unwrap_or_default();
        let stopped = state.cancel_group_runs(gid, &members);
        let snap = build_roster_snapshot(&state);
        state.publish_sse("roster", snap);
        return Json(json!({ "ok": true, "stopped": stopped, "cancelled": stopped > 0, "id": gid }));
    }

    let mut cancelled = false;
    if let Ok(map) = state.bot_cancels.lock() {
        for key in [id.as_str(), chat_id] {
            if !key.is_empty() {
                if let Some(flag) = map.get(key) {
                    flag.store(true, std::sync::atomic::Ordering::Relaxed);
                    cancelled = true;
                }
            }
        }
    }
    if let Ok(mut m) = state.active_bot_activities.lock() {
        m.remove(&id);
        if !chat_id.is_empty() {
            m.remove(chat_id);
        }
    }
    state.publish_sse(
        "activity",
        json!({
            "botId": id,
            "chatKind": if chat_kind.is_empty() { "bot" } else { chat_kind },
            "chatId": if chat_id.is_empty() { id.as_str() } else { chat_id },
            "state": "idle",
        }),
    );
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap);
    Json(json!({ "ok": true, "stopped": if cancelled { 1 } else { 0 }, "cancelled": cancelled, "id": id }))
}

pub(crate) fn create_group_internal(
    state: &AppState,
    state_arc: Option<Arc<AppState>>,
    body: Value,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let id = format!("grp_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let now = now_iso();
    let topic_goal = body.get("topicGoal").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let raw_name = body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let name = if !raw_name.is_empty() {
        raw_name.to_string()
    } else if !topic_goal.is_empty() {
        let short: String = topic_goal.chars().take(18).collect();
        if topic_goal.chars().count() > 18 {
            format!("{short}…")
        } else {
            short
        }
    } else {
        "新课题组".to_string()
    };
    let notice = body.get("notice").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let is_research = !topic_goal.is_empty()
        || body.get("goalStage").and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty())
        || body.get("ensureResearchTeam").and_then(|v| v.as_bool()).unwrap_or(false);
    let mode = body
        .get("mode")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("admin")
        .to_string();

    let requested_members: Vec<String> = body
        .get("members")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty() && *s != "butler").map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let final_members = if is_research {
        let seed_req = if requested_members.is_empty() {
            vec!["chief".to_string(), "scout".to_string(), "architect".to_string(), "critic".to_string()]
        } else {
            requested_members
        };
        crate::routes::researchbot_skills::ensure_selected_research_bots(state, &seed_req, true)
    } else if requested_members.is_empty() {
        vec!["chief".to_string()]
    } else {
        requested_members
    };

    let admin_bot_id = body
        .get("adminBotId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && final_members.iter().any(|m| m == *s))
        .map(String::from)
        .unwrap_or_else(|| final_members.first().cloned().unwrap_or_else(|| "chief".to_string()));

    let repo_path = body.get("repoPath").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let explicit_work_dir = body.get("workDir").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let default_ws = group_work_dir(state, &id);
    let _ = std::fs::create_dir_all(&default_ws);
    for sub in ["plan", "survey", "results", "manuscript/sections", "manuscript/tables"] {
        let _ = std::fs::create_dir_all(default_ws.join(sub));
    }
    if let Some(seed_md) = body.get("seedIdeaMarkdown").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        let _ = std::fs::write(default_ws.join("plan/seed_idea.md"), seed_md);
    }
    let work_dir = if !explicit_work_dir.is_empty() {
        explicit_work_dir
    } else if !repo_path.is_empty() {
        repo_path.clone()
    } else {
        default_ws.display().to_string()
    };

    let seed_papers = body.get("seedPapers").cloned().filter(|v| v.is_array()).unwrap_or_else(|| json!([]));
    let frozen_paths = body
        .get("frozenPaths")
        .cloned()
        .filter(|v| v.is_array())
        .unwrap_or_else(|| json!(["eval.py", "evaluate.py", "metrics.py", "data/", "datasets/", "splits/"]));
    let train_cmd = body.get("trainCmd").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let eval_cmd = body.get("evalCmd").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let goal_stage = body
        .get("goalStage")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if is_research { "manuscript_draft" } else { "" })
        .to_string();
    let auto_pilot = body
        .get("autoPilot")
        .and_then(|v| v.as_str())
        .filter(|s| *s == "full_auto" || *s == "milestone_gate")
        .unwrap_or("full_auto")
        .to_string();
    let compute_node_id = body
        .get("computeNodeId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("local")
        .to_string();
    let assigned_gpu_ids = body.get("assignedGpuIds").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let compute_tier = body.get("computeTier").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let path_mode = body
        .get("pathMode")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if repo_path.is_empty() { "none" } else { "local_only" })
        .to_string();
    let remote_repo_path = body.get("remoteRepoPath").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let remote_data_mount = body.get("remoteDataMount").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let frozen_sha = body.get("frozenBaselineSha256").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let section_id = body.get("sectionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let seed_idea_id = body.get("seedIdeaId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let seed_idea_ctx = body.get("seedIdeaContext").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let auto_start = body.get("autoStart").and_then(|v| v.as_bool()).unwrap_or(false);

    let mut pipeline_meta = json!({
        "track": if repo_path.is_empty() && remote_repo_path.is_empty() { "track_b_protocol" } else { "track_a_code" },
        "ideationRound": 0,
        "planReviewRejects": 0,
        "draftReviewRejects": 0,
        "pivotCount": 0,
    });
    if !seed_idea_id.is_empty() {
        pipeline_meta["seedIdeaId"] = json!(seed_idea_id);
    }
    if !seed_idea_ctx.is_empty() {
        pipeline_meta["seedIdeaContext"] = json!(seed_idea_ctx);
    }
    let default_parts = json!([{ "id": "part_1", "title": "主会话", "createdAt": now }]).to_string();
    let topic_locked = if !topic_goal.is_empty() { 1i64 } else { 0i64 };

    {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("数据库锁定失败: {e}"))),
        };
        if let Err(e) = conn.execute(
            "INSERT INTO researchbot_groups(
                id, name, named, notice, avatar_image, mode, admin_bot_id, members_json,
                permission_preset, work_dir, extra_dirs_json, section_id, pinned, pin_order, hidden,
                goal_json, past_goals_json, todos_json, tasks_json, current_part_id, parts_json,
                created_at, updated_at, repo_path, frozen_paths_json, train_cmd, eval_cmd, goal_stage,
                pipeline_stage, auto_pilot, pipeline_meta_json, topic_goal, topic_locked, seed_papers_json,
                compute_node_id, assigned_gpu_ids, compute_tier, path_mode, remote_repo_path,
                remote_data_mount, frozen_baseline_sha256
             ) VALUES(
                ?1, ?2, 1, ?3, '', ?4, ?5, ?6,
                'workspace', ?7, '[]', ?8, 0, 0, 0,
                'null', '[]', '[]', '[]', 'part_1', ?9,
                ?10, ?10, ?11, ?12, ?13, ?14, ?15,
                'topic_scoping', ?16, ?17, ?18, ?19, ?20,
                ?21, ?22, ?23, ?24, ?25,
                ?26, ?27
             )",
            params![
                id,
                name,
                notice,
                mode,
                admin_bot_id,
                serde_json::to_string(&final_members).unwrap_or_else(|_| "[\"chief\"]".into()),
                work_dir,
                section_id,
                default_parts,
                now,
                repo_path,
                serde_json::to_string(&frozen_paths).unwrap_or_else(|_| "[]".into()),
                train_cmd,
                eval_cmd,
                goal_stage,
                auto_pilot,
                serde_json::to_string(&pipeline_meta).unwrap_or_else(|_| "{}".into()),
                topic_goal,
                topic_locked,
                serde_json::to_string(&seed_papers).unwrap_or_else(|_| "[]".into()),
                compute_node_id,
                assigned_gpu_ids,
                compute_tier,
                path_mode,
                remote_repo_path,
                remote_data_mount,
                frozen_sha,
            ],
        ) {
            tracing::error!(target: "readx::db", "groups_post 失败: {e}");
            return Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("创建课题组失败: {e}")));
        }
    }

    if is_research {
        let bots = load_bots(state);
        let member_names: Vec<String> = final_members
            .iter()
            .map(|mid| {
                bots.iter()
                    .find(|b| b["id"].as_str() == Some(mid.as_str()))
                    .and_then(|b| b["name"].as_str())
                    .unwrap_or(mid.as_str())
                    .to_string()
            })
            .collect();
        let ref_count = seed_papers.as_array().map(|a| a.len()).unwrap_or(0);
        let intro = format!(
            "课题群已创建 · 参群成员（{} 人）：{}。{}未入群的 Bot 不会被委派；任务进行中可随时在下方直接发消息插话或中断调整。",
            member_names.len(),
            member_names.join("、"),
            if ref_count > 0 {
                format!("已绑定 {} 篇参考文献；", ref_count)
            } else {
                String::new()
            }
        );
        crate::routes::researchbot_lab::insert_system_group_message(
            state,
            &id,
            "part_1",
            "课题立项",
            &intro,
            &[],
        );

        if auto_start && !topic_goal.is_empty() {
            if let Some(arc_st) = state_arc {
                let mut kickoff = format!("课题研究目标：{topic_goal}");
                if let Some(arr) = seed_papers.as_array().filter(|a| !a.is_empty()) {
                    let keys: Vec<&str> = arr.iter().filter_map(|x| x.as_str()).collect();
                    kickoff.push_str(&format!("\n指定参考文献 key：{}", keys.join(", ")));
                }
                if !seed_idea_ctx.is_empty() {
                    kickoff.push_str(&format!("\n种子灵感背景：\n{seed_idea_ctx}"));
                }
                let epoch = arc_st.bump_group_epoch(&id);
                crate::routes::researchbot_lab::spawn_group_research_relay_with_epoch(
                    arc_st,
                    id.clone(),
                    "part_1".to_string(),
                    kickoff,
                    Some("chief".into()),
                    epoch,
                );
            }
        }
    }

    let snap = build_roster_snapshot(state);
    state.publish_sse("roster", snap.clone());
    let created_group = snap["groups"]
        .as_array()
        .and_then(|arr| arr.iter().find(|g| g["id"].as_str() == Some(id.as_str())))
        .cloned()
        .unwrap_or_else(|| json!({ "id": id, "name": name, "members": final_members }));
    Ok(json!({ "id": id, "ok": true, "group": created_group, "snapshot": snap }))
}

pub async fn groups_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    match create_group_internal(&state, Some(state.clone()), body) {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_response(),
    }
}

pub async fn group_patch(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let now = now_iso();
    if let Some(arr) = body.get("members").and_then(|x| x.as_array()) {
        let req_ids: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
            .collect();
        if !req_ids.is_empty() {
            let ensured = crate::routes::researchbot_skills::ensure_selected_research_bots(&state, &req_ids, false);
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "UPDATE researchbot_groups SET members_json=?1, updated_at=?2 WHERE id=?3",
                    params![serde_json::to_string(&ensured).unwrap_or_else(|_| "[]".into()), now, id],
                );
            }
        }
    }
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("数据库锁定失败: {e}")).into_response(),
    };
    for (jkey, col) in [
        ("name", "name"),
        ("notice", "notice"),
        ("mode", "mode"),
        ("adminBotId", "admin_bot_id"),
        ("sectionId", "section_id"),
        ("workDir", "work_dir"),
        ("repoPath", "repo_path"),
        ("trainCmd", "train_cmd"),
        ("evalCmd", "eval_cmd"),
        ("topicGoal", "topic_goal"),
        ("goalStage", "goal_stage"),
        ("pipelineStage", "pipeline_stage"),
        ("autoPilot", "auto_pilot"),
        ("computeNodeId", "compute_node_id"),
        ("assignedGpuIds", "assigned_gpu_ids"),
        ("computeTier", "compute_tier"),
        ("pathMode", "path_mode"),
        ("remoteRepoPath", "remote_repo_path"),
        ("remoteDataMount", "remote_data_mount"),
    ] {
        if let Some(v) = body.get(jkey).and_then(|x| x.as_str()) {
            let sql = format!("UPDATE researchbot_groups SET {col}=?1, updated_at=?2 WHERE id=?3");
            if let Err(e) = conn.execute(&sql, params![v, now, id]) {
                tracing::error!(target: "readx::db", "group_patch 更新 {col} 失败: {e}");
                return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("更新课题组失败: {e}")).into_response();
            }
        }
    }
    for (jkey, col) in [
        ("pinned", "pinned"),
        ("hidden", "hidden"),
        ("topicLocked", "topic_locked"),
    ] {
        if let Some(b) = body.get(jkey).and_then(|x| x.as_bool()) {
            let sql = format!("UPDATE researchbot_groups SET {col}=?1, updated_at=?2 WHERE id=?3");
            let _ = conn.execute(&sql, params![if b { 1i64 } else { 0i64 }, now, id]);
        }
    }
    for (jkey, col) in [
        ("frozenPaths", "frozen_paths_json"),
        ("seedPapers", "seed_papers_json"),
    ] {
        if let Some(arr) = body.get(jkey).filter(|x| x.is_array()) {
            let sql = format!("UPDATE researchbot_groups SET {col}=?1, updated_at=?2 WHERE id=?3");
            let _ = conn.execute(&sql, params![serde_json::to_string(arr).unwrap_or_else(|_| "[]".into()), now, id]);
        }
    }
    drop(conn);
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap.clone());
    let updated_group = snap["groups"]
        .as_array()
        .and_then(|arr| arr.iter().find(|g| g["id"].as_str() == Some(id.as_str())))
        .cloned()
        .unwrap_or_else(|| json!({ "id": id }));
    Json(json!({ "ok": true, "id": id, "group": updated_group })).into_response()
}

pub async fn group_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let members: Vec<String> = state
        .db_lock()
        .ok()
        .and_then(|c| crate::routes::researchbot_lab::load_group_row(&c, &id))
        .map(|g| g.members)
        .unwrap_or_default();
    let _ = state.cancel_group_runs(&id, &members);
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("数据库锁定失败: {e}")).into_response(),
    };
    let _ = conn.execute("DELETE FROM researchbot_messages WHERE chat_kind = 'group' AND chat_id = ?1", params![id]);
    let _ = conn.execute("DELETE FROM researchbot_works WHERE room_id = ?1", params![id]);
    let _ = conn.execute("DELETE FROM researchbot_memories WHERE scope = 'group' AND owner_id = ?1", params![id]);
    if let Err(e) = conn.execute("DELETE FROM researchbot_groups WHERE id = ?1", params![id]) {
        tracing::error!(target: "readx::db", "group_delete 失败: {e}");
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("删除课题组失败: {e}")).into_response();
    }
    drop(conn);
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap);
    Json(json!({ "ok": true, "deleted": true })).into_response()
}

pub(crate) fn normalize_reactions(raw: &str) -> Vec<Value> {
    let parsed: Vec<Value> = serde_json::from_str(raw).unwrap_or_default();
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for item in parsed {
        let Some(emoji) = item.get("emoji").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let mut users: Vec<String> = if let Some(arr) = item.get("users").and_then(|v| v.as_array()) {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(ToString::to_string))
                .collect()
        } else {
            let by = item.get("by").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or("user");
            vec![by.to_string()]
        };
        if users.is_empty() {
            continue;
        }
        if let Some((_, existing)) = out.iter_mut().find(|(e, _)| e == emoji) {
            for u in users.drain(..) {
                if !existing.contains(&u) {
                    existing.push(u);
                }
            }
        } else {
            users.sort();
            users.dedup();
            out.push((emoji.to_string(), users));
        }
    }
    out.into_iter().map(|(emoji, users)| json!({ "emoji": emoji, "users": users })).collect()
}

pub(crate) fn row_to_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let timeline_raw = r
        .get::<_, String>(21)
        .unwrap_or_else(|_| "[]".to_string());
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "seq": r.get::<_, i64>(1)?,
        "chatKind": r.get::<_, String>(2)?,
        "chatId": r.get::<_, String>(3)?,
        "partId": r.get::<_, String>(4)?,
        "senderKind": r.get::<_, String>(5)?,
        "senderId": r.get::<_, String>(6)?,
        "senderName": r.get::<_, String>(7)?,
        "recipientId": r.get::<_, String>(8)?,
        "workId": r.get::<_, String>(9)?,
        "replyToMsgId": r.get::<_, String>(10)?,
        "thinking": r.get::<_, String>(11)?,
        "content": r.get::<_, String>(12)?,
        "toolCalls": parse_json_or(&r.get::<_, String>(13)?, json!([])),
        "widgets": parse_json_or(&r.get::<_, String>(14)?, json!([])),
        "attachments": parse_json_or(&r.get::<_, String>(15)?, json!([])),
        "reactions": normalize_reactions(&r.get::<_, String>(16)?),
        "usage": parse_json_or(&r.get::<_, String>(17)?, Value::Null),
        "status": r.get::<_, String>(18)?,
        "durationMs": r.get::<_, i64>(19)?,
        "createdAt": r.get::<_, String>(20)?,
        "timeline": parse_json_or(&timeline_raw, json!([])),
    }))
}

pub async fn messages_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let ck = q.get("chatKind").cloned().unwrap_or_else(|| "bot".into());
    let cid = q.get("chatId").cloned().unwrap_or_default();
    let pid = q.get("partId").cloned().unwrap_or_default();
    let limit: i64 = q.get("limit").and_then(|s| s.parse().ok()).filter(|&n| n > 0).unwrap_or(200);

    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut msgs = Vec::new();
    let sql = if pid.is_empty() {
        "SELECT m.id, m.seq, m.chat_kind, m.chat_id, m.part_id, m.sender_kind, m.sender_id, m.sender_name, m.recipient_id, m.work_id, m.reply_to_msg_id, m.thinking, m.content, m.tool_calls_json, m.widgets_json, m.attachments_json, m.reactions_json, m.usage_json, m.status, m.duration_ms, m.created_at, COALESCE(t.timeline_json, '[]')
         FROM researchbot_messages m LEFT JOIN researchbot_message_timelines t ON t.msg_id = m.id WHERE m.chat_kind = ?1 AND m.chat_id = ?2 ORDER BY m.seq ASC, m.created_at ASC LIMIT ?3"
    } else {
        "SELECT m.id, m.seq, m.chat_kind, m.chat_id, m.part_id, m.sender_kind, m.sender_id, m.sender_name, m.recipient_id, m.work_id, m.reply_to_msg_id, m.thinking, m.content, m.tool_calls_json, m.widgets_json, m.attachments_json, m.reactions_json, m.usage_json, m.status, m.duration_ms, m.created_at, COALESCE(t.timeline_json, '[]')
         FROM researchbot_messages m LEFT JOIN researchbot_message_timelines t ON t.msg_id = m.id WHERE m.chat_kind = ?1 AND m.chat_id = ?2 AND m.part_id = ?3 ORDER BY m.seq ASC, m.created_at ASC LIMIT ?4"
    };
    if let Ok(mut stmt) = conn.prepare(sql) {
        let iter = if pid.is_empty() {
            stmt.query_map(params![ck, cid, limit], row_to_message)
        } else {
            stmt.query_map(params![ck, cid, pid, limit], row_to_message)
        };
        if let Ok(rows) = iter {
            for m in rows.flatten() {
                msgs.push(m);
            }
        }
    }
    Json(json!({ "messages": msgs })).into_response()
}

fn bare_bot_id(chat_id: &str) -> &str {
    chat_id.rsplit_once("::").map(|(_, b)| b).unwrap_or(chat_id)
}

pub(crate) fn resolve_chat_part_id(
    state: &AppState,
    chat_kind: &str,
    chat_id: &str,
    explicit: Option<&str>,
) -> String {
    if let Some(p) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return p.to_string();
    }
    if chat_kind == "work" {
        return "main".to_string();
    }
    if let Ok(conn) = state.db_lock() {
        let found: Option<String> = if chat_kind == "group" {
            conn.query_row(
                "SELECT current_part_id FROM researchbot_groups WHERE id = ?1",
                params![chat_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
        } else {
            let bid = bare_bot_id(chat_id);
            conn.query_row(
                "SELECT current_part_id FROM researchbot_bots WHERE id = ?1",
                params![bid],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
        };
        if let Some(p) = found.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            return p;
        }
    }
    "part_1".to_string()
}

/// 若用户消息带有划词选段 `reply_quote` 或 `reply_to_msg_id`，将所引用片段注入发给大模型的提示词，使智能体准确看到被引用内容。
fn build_quoted_prompt(
    state: &AppState,
    reply_to_msg_id: &str,
    reply_quote: &str,
    text: &str,
) -> String {
    let rid = reply_to_msg_id.trim();
    let explicit_quote = reply_quote.trim();
    let quoted_row: Option<(String, String)> = if rid.is_empty() {
        None
    } else {
        state.db_lock().ok().and_then(|conn| {
            conn.query_row(
                "SELECT sender_name, content FROM researchbot_messages WHERE id = ?1",
                params![rid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .ok()
            .flatten()
        })
    };

    let (who, raw_excerpt, label) = if !explicit_quote.is_empty() {
        let sender = quoted_row
            .as_ref()
            .map(|(s, _)| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("智能体");
        (sender.to_string(), explicit_quote.to_string(), "选段")
    } else if let Some((sender_name, content)) = quoted_row {
        let sender = if sender_name.trim().is_empty() {
            "智能体".to_string()
        } else {
            sender_name.trim().to_string()
        };
        (sender, content.trim().to_string(), "历史回复")
    } else {
        return text.to_string();
    };

    if raw_excerpt.is_empty() {
        return text.to_string();
    }
    let excerpt: String = raw_excerpt.chars().take(1000).collect();
    let suffix = if raw_excerpt.chars().count() > 1000 { "…" } else { "" };
    let quoted_lines = excerpt
        .lines()
        .map(|l| format!("> {l}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!("> [引用 {who} 的{label}]\n{quoted_lines}{suffix}\n\n{text}")
}


fn has_non_quote_attachments(attachments: &Value) -> bool {
    attachments
        .as_array()
        .map(|arr| {
            arr.iter()
                .any(|a| a.get("kind").and_then(|v| v.as_str()).unwrap_or("") != "quote")
        })
        .unwrap_or(false)
}

fn synthesize_attachment_message_text(attachments: &Value) -> String {
    let Some(arr) = attachments.as_array() else {
        return String::new();
    };
    let mut paper_names: Vec<String> = Vec::new();
    let mut other_names: Vec<String> = Vec::new();
    for a in arr {
        let kind = a.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        if kind == "quote" {
            continue;
        }
        let name = a
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("附件");
        if kind == "paper" {
            paper_names.push(format!("《{name}》"));
        } else {
            other_names.push(name.to_string());
        }
    }
    if !paper_names.is_empty() && other_names.is_empty() {
        format!(
            "已从本地导入并附带文献 {}，请先读取原文并梳理核心方法与结论。",
            paper_names.join("、")
        )
    } else if !paper_names.is_empty() {
        format!(
            "已附带文献 {} 及文件 {}，请结合附件内容进行分析。",
            paper_names.join("、"),
            other_names.join("、")
        )
    } else if !other_names.is_empty() {
        format!("已附带文件：{}", other_names.join("、"))
    } else {
        String::new()
    }
}

/// 将消息附带的本地导入文献（`kind == "paper"`）与文本文件（`kind == "file"`）注入模型提示上下文，
/// 使所有 ReadX Lab 智能体（单聊 / 灵枢 / 科研课题群）直接获知 `documentKey`、页数与首页摘要。
pub fn enrich_prompt_with_attachments(
    state: &AppState,
    base_text: &str,
    attachments: &Value,
    include_page_preview: bool,
) -> String {
    let Some(arr) = attachments.as_array() else {
        return base_text.to_string();
    };
    let mut blocks: Vec<String> = Vec::new();
    for a in arr {
        let kind = a.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        if kind == "quote" {
            continue;
        }
        let name = a
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("未命名附件");
        if kind == "paper" {
            let ref_id = a
                .get("refId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !ref_id.is_empty() {
                if let Ok(doc_info) = crate::routes::documents::read_library_document_pages_for_agent(
                    state,
                    ref_id,
                    1,
                    if include_page_preview { 2 } else { 1 },
                    false,
                ) {
                    let title = doc_info
                        .get("title")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(name);
                    let total_pages = doc_info
                        .get("totalPages")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let mut header = format!(
                        "[附带 ReadX 文献库论文: 《{title}》 | documentKey={ref_id} | 共 {total_pages} 页 | 可调用 read_library_paper(documentKey=\"{ref_id}\", startPage=1, endPage=5) 分页读取全文]"
                    );
                    if include_page_preview {
                        if let Some(pages) = doc_info.get("pages").and_then(|v| v.as_array()) {
                            let mut preview_parts: Vec<String> = Vec::new();
                            for p in pages.iter().take(2) {
                                let pno = p.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
                                let ptxt = p.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                                if !ptxt.is_empty() {
                                    let clipped: String = ptxt.chars().take(1200).collect();
                                    preview_parts.push(format!("--- P.{pno} 原文摘录 ---\n{clipped}"));
                                }
                            }
                            if !preview_parts.is_empty() {
                                header.push('\n');
                                header.push_str(&preview_parts.join("\n"));
                            }
                        }
                    }
                    blocks.push(header);
                    continue;
                }
            }
            blocks.push(format!(
                "[附带论文: 《{name}》 | documentKey={ref_id}]"
            ));
        } else if kind == "file" {
            let excerpt = a
                .get("excerpt")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let path_hint = a
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !path_hint.is_empty() {
                blocks.push(format!(
                    "[附带本地文件: {name} | 本地路径={path_hint}（如为 PDF/EPUB 论文可调用 import_local_papers 导入文献库）]{}",
                    if excerpt.is_empty() {
                        String::new()
                    } else {
                        format!("\n文件内容摘录：\n{}", excerpt.chars().take(2400).collect::<String>())
                    }
                ));
            } else if !excerpt.is_empty() {
                let clipped: String = excerpt.chars().take(2400).collect();
                blocks.push(format!("[附带本地文件: {name}]\n{clipped}"));
            } else {
                blocks.push(format!("[附带文件: {name}]"));
            }
        } else if kind == "image" {
            blocks.push(format!("[附带图片: {name}]"));
        }
    }
    if blocks.is_empty() {
        base_text.to_string()
    } else if base_text.trim().is_empty() {
        blocks.join("\n\n")
    } else {
        format!("{}\n\n{base_text}", blocks.join("\n\n"))
    }
}

fn extract_quote_from_attachments(attachments: &Value) -> String {
    attachments
        .as_array()
        .and_then(|arr| {
            arr.iter().find_map(|a| {
                if a.get("kind").and_then(|v| v.as_str()) == Some("quote") {
                    a.get("excerpt")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                } else {
                    None
                }
            })
        })
        .unwrap_or_default()
}

fn spawn_direct_bot_reply(
    st_bg: Arc<AppState>,
    ck_bg: String,
    cid_bg: String,
    pid_bg: String,
    prompt_bg: String,
    fallback_seq: i64,
) {
    tokio::spawn(async move {
        let target_bot_id = bare_bot_id(&cid_bg).to_string();
        let (bot_id, bot_name, bot_instructions) = {
            let bots = load_bots(&st_bg);
            let target = if ck_bg == "bot" || ck_bg == "side" {
                bots.iter().find(|b| b["id"].as_str() == Some(target_bot_id.as_str()))
            } else {
                bots.iter().find(|b| b["isMain"].as_bool().unwrap_or(false))
            }
            .or_else(|| bots.first());
            match target {
                Some(b) => (
                    b["id"].as_str().unwrap_or("chief").to_string(),
                    b["name"].as_str().unwrap_or("Chief").to_string(),
                    b["instructions"].as_str().unwrap_or("你是 ReadX Lab 科研智能体。").to_string(),
                ),
                None => ("chief".into(), "Chief".into(), "你是 ReadX Lab 科研总管。".into()),
            }
        };

        let cfg = resolve_bot_ai_config_for(&st_bg, Some(&bot_id));
        let reply_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
        let start_ts = now_iso();
        let seq: i64 = st_bg
            .db_lock()
            .ok()
            .and_then(|c| {
                c.query_row(
                    "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind=?1 AND chat_id=?2",
                    params![ck_bg, cid_bg],
                    |r| r.get(0),
                )
                .ok()
            })
            .unwrap_or(fallback_seq + 1);
        if let Ok(conn) = st_bg.db_lock() {
            let _ = conn.execute(
                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, 'bot', ?6, ?7, '', '', '', '', '', '[]', '[]', '[]', '[]', 'null', 'streaming', 0, ?8)",
                params![reply_id, seq, ck_bg, cid_bg, pid_bg, bot_id, bot_name, start_ts],
            );
        }
        st_bg.publish_sse(
            "message",
            json!({
                "id": reply_id,
                "seq": seq,
                "chatKind": ck_bg,
                "chatId": cid_bg,
                "partId": pid_bg,
                "senderKind": "bot",
                "senderId": bot_id,
                "senderName": bot_name,
                "thinking": "",
                "content": "",
                "toolCalls": [],
                "timeline": [],
                "widgets": [],
                "attachments": [],
                "reactions": [],
                "usage": null,
                "status": "streaming",
                "durationMs": 0,
                "createdAt": start_ts,
            }),
        );

        let (work_dir, frozen_paths, compute_node_id) = if let Some((gid, _)) = cid_bg.split_once("::") {
            let wd = st_bg
                .db_lock()
                .ok()
                .and_then(|c| crate::routes::researchbot_lab::load_group_row(&c, gid))
                .map(|g| g.effective_workspace(&st_bg))
                .unwrap_or_else(|| group_work_dir(&st_bg, gid));
            let (frozen, cnode): (Vec<String>, Option<String>) = st_bg
                .db_lock()
                .ok()
                .and_then(|c| {
                    c.query_row(
                        "SELECT frozen_paths_json, compute_node_id FROM researchbot_groups WHERE id = ?1",
                        params![gid],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()
                    .ok()
                    .flatten()
                })
                .map(|(fj, cn)| {
                    (
                        serde_json::from_str::<Vec<String>>(&fj).unwrap_or_default(),
                        if cn.is_empty() || cn == "local" { None } else { Some(cn) },
                    )
                })
                .unwrap_or_default();
            (wd, frozen, cnode)
        } else {
            (st_bg.cfg.data_root.clone(), vec![], None)
        };

        let turn_out = crate::routes::researchbot_ext::run_autonomous_bot_turn_live(
            st_bg.clone(),
            cfg,
            bot_id.clone(),
            bot_name.clone(),
            bot_instructions,
            ck_bg.clone(),
            cid_bg.clone(),
            pid_bg.clone(),
            prompt_bg,
            work_dir,
            frozen_paths,
            compute_node_id,
            None,
            Some(crate::routes::researchbot_ext::LiveMessageTarget {
                id: reply_id.clone(),
                seq,
                created_at: start_ts.clone(),
            }),
        )
        .await;
        let content = turn_out.content;
        let thinking = turn_out.thinking;
        let traces = turn_out.traces;
        let timeline = turn_out.timeline;
        let elapsed_u128 = turn_out.elapsed_ms;
        let status = if content.starts_with("模型调用失败：") { "error" } else { "done" };
        let elapsed = elapsed_u128 as i64;
        let traces_json = serde_json::to_string(&traces).unwrap_or_else(|_| "[]".into());
        let saved_widgets: Vec<Value> = st_bg
            .db_lock()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT widgets_json FROM researchbot_messages WHERE id = ?1",
                    params![reply_id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
            })
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        if let Ok(conn) = st_bg.db_lock() {
            let _ = conn.execute(
                "UPDATE researchbot_messages SET thinking=?1, content=?2, tool_calls_json=?3, status=?4, duration_ms=?5 WHERE id=?6",
                params![thinking, content, traces_json, status, elapsed, reply_id],
            );
            crate::state::save_message_timeline(&conn, &reply_id, &timeline);
        }
        st_bg.publish_sse(
            "message",
            json!({
                "id": reply_id,
                "seq": seq,
                "chatKind": ck_bg,
                "chatId": cid_bg,
                "partId": pid_bg,
                "senderKind": "bot",
                "senderId": bot_id,
                "senderName": bot_name,
                "thinking": thinking,
                "content": content,
                "toolCalls": traces,
                "timeline": timeline,
                "widgets": saved_widgets,
                "attachments": [],
                "reactions": [],
                "usage": null,
                "status": status,
                "durationMs": elapsed,
                "createdAt": start_ts,
            }),
        );
    });
}

pub async fn messages_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let chat_kind = body.get("chatKind").and_then(|v| v.as_str()).unwrap_or("bot").to_string();
    let chat_id = body.get("chatId").and_then(|v| v.as_str()).unwrap_or("chief").to_string();
    let raw_text = body.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let attachments_val = body.get("attachments").cloned().filter(|v| v.is_array()).unwrap_or_else(|| json!([]));
    let text = if raw_text.is_empty() && has_non_quote_attachments(&attachments_val) {
        synthesize_attachment_message_text(&attachments_val)
    } else {
        raw_text
    };
    if text.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "消息不能为空").into_response();
    }
    let part_id = resolve_chat_part_id(
        &state,
        &chat_kind,
        &chat_id,
        body.get("partId").and_then(|v| v.as_str()),
    );
    let reply_to_msg_id = body.get("replyToMsgId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let reply_quote = body
        .get("replyQuote")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| extract_quote_from_attachments(&attachments_val));
    let attachments_json = serde_json::to_string(&attachments_val).unwrap_or_else(|_| "[]".into());
    let user_msg_id = format!("msg_{}", &Uuid::new_v4().simple().to_string()[..16]);
    let now = now_iso();

    // 若用户在课题群任务执行期间直接发新消息：立即递增 group_epoch 并中断旧回合/接力链，无缝转向新指令
    let group_epoch_for_new_msg = if chat_kind == "group" {
        let members: Vec<String> = state
            .db_lock()
            .ok()
            .and_then(|c| crate::routes::researchbot_lab::load_group_row(&c, &chat_id))
            .map(|g| g.members)
            .unwrap_or_default();
        let _ = state.cancel_group_runs(&chat_id, &members);
        state.current_group_epoch(&chat_id)
    } else {
        if let Ok(map) = state.bot_cancels.lock() {
            if let Some(flag) = map.get(&chat_id) {
                flag.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        }
        0
    };

    let next_seq: i64 = state
        .db_lock()
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind=?1 AND chat_id=?2",
                params![chat_kind, chat_id],
                |r| r.get(0),
            )
            .ok()
        })
        .unwrap_or(1);

    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, 'user', 'user', '用户', '', '', ?6, '', ?7, '[]', '[]', ?8, '[]', 'null', 'done', 0, ?9)",
            params![user_msg_id, next_seq, chat_kind, chat_id, part_id, reply_to_msg_id, text, attachments_json, now],
        );
    }
    let user_msg = json!({
        "id": user_msg_id,
        "seq": next_seq,
        "chatKind": chat_kind,
        "chatId": chat_id,
        "partId": part_id,
        "senderKind": "user",
        "senderId": "user",
        "senderName": "用户",
        "replyToMsgId": reply_to_msg_id,
        "thinking": "",
        "content": text,
        "toolCalls": [],
        "widgets": [],
        "attachments": attachments_val,
        "reactions": [],
        "usage": null,
        "status": "done",
        "durationMs": 0,
        "createdAt": now,
    });
    state.publish_sse("message", user_msg.clone());

    let quoted_prompt = build_quoted_prompt(&state, &reply_to_msg_id, &reply_quote, &text);
    let effective_prompt = enrich_prompt_with_attachments(&state, &quoted_prompt, &attachments_val, true);

    // 科研课题群走完整多智能体单棒接力状态机（含 @Role 路由、参群成员边界、最多 2 次打回收敛与实时插话转向）
    if chat_kind == "group" {
        crate::routes::researchbot_lab::spawn_group_research_relay_with_epoch(
            state.clone(),
            chat_id.clone(),
            part_id.clone(),
            effective_prompt,
            None,
            group_epoch_for_new_msg,
        );
        return Json(json!({ "message": user_msg })).into_response();
    }

    // 私聊 Bot：立即下发 streaming 占位气泡，异步调用自主工具循环并通过 SSE 推送最终回复
    spawn_direct_bot_reply(
        state.clone(),
        chat_kind,
        chat_id,
        part_id,
        effective_prompt,
        next_seq,
    );

    Json(json!({ "message": user_msg })).into_response()
}

/// PATCH /v1/researchbot/messages/{id} — 编辑历史对话消息；用户消息支持 `regenerate: true` 截断后续回复并重新生成。
pub async fn messages_edit(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let text = body
        .get("text")
        .or_else(|| body.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "编辑后的消息不能为空").into_response();
    }
    let regenerate = body
        .get("regenerate")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let meta: Option<(i64, String, String, String, String, String, String)> = state
        .db_lock()
        .ok()
        .and_then(|conn| {
            conn.query_row(
                "SELECT seq, chat_kind, chat_id, part_id, sender_kind, reply_to_msg_id, attachments_json FROM researchbot_messages WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
            )
            .optional()
            .ok()
            .flatten()
        });
    let Some((msg_seq, chat_kind, chat_id, part_id, sender_kind, reply_to_msg_id, attachments_json)) = meta else {
        return api_err(StatusCode::NOT_FOUND, "未找到该历史消息").into_response();
    };
    if sender_kind != "user" {
        return api_err(StatusCode::BAD_REQUEST, "仅支持编辑用户自己的历史消息").into_response();
    }

    let updated_msg = {
        let Ok(conn) = state.db_lock() else {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, "无法锁定数据库").into_response();
        };
        if let Err(e) = conn.execute(
            "UPDATE researchbot_messages SET content = ?1 WHERE id = ?2",
            params![text, id],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("更新消息失败: {e}")).into_response();
        }
        conn.query_row(
            "SELECT m.id, m.seq, m.chat_kind, m.chat_id, m.part_id, m.sender_kind, m.sender_id, m.sender_name, m.recipient_id, m.work_id, m.reply_to_msg_id, m.thinking, m.content, m.tool_calls_json, m.widgets_json, m.attachments_json, m.reactions_json, m.usage_json, m.status, m.duration_ms, m.created_at, COALESCE(t.timeline_json, '[]')
             FROM researchbot_messages m LEFT JOIN researchbot_message_timelines t ON t.msg_id = m.id WHERE m.id = ?1",
            params![id],
            row_to_message,
        )
        .ok()
    };

    let Some(updated_msg) = updated_msg else {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, "读取已更新消息失败").into_response();
    };

    let mut truncated_after_seq: Option<i64> = None;
    if regenerate && sender_kind == "user" {
        let group_epoch = if chat_kind == "group" {
            let members: Vec<String> = state
                .db_lock()
                .ok()
                .and_then(|c| crate::routes::researchbot_lab::load_group_row(&c, &chat_id))
                .map(|g| g.members)
                .unwrap_or_default();
            let _ = state.cancel_group_runs(&chat_id, &members);
            state.current_group_epoch(&chat_id)
        } else {
            if let Ok(map) = state.bot_cancels.lock() {
                if let Some(flag) = map.get(&chat_id) {
                    flag.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            }
            0
        };

        if let Ok(conn) = state.db_lock() {
            let _ = conn.execute(
                "DELETE FROM researchbot_message_timelines WHERE msg_id IN (
                    SELECT id FROM researchbot_messages WHERE chat_kind=?1 AND chat_id=?2 AND part_id=?3 AND seq > ?4
                 )",
                params![chat_kind, chat_id, part_id, msg_seq],
            );
            let _ = conn.execute(
                "DELETE FROM researchbot_messages WHERE chat_kind=?1 AND chat_id=?2 AND part_id=?3 AND seq > ?4",
                params![chat_kind, chat_id, part_id, msg_seq],
            );
        }
        truncated_after_seq = Some(msg_seq);
        state.publish_sse(
            "messages.truncated",
            json!({
                "chatKind": chat_kind,
                "chatId": chat_id,
                "partId": part_id,
                "afterSeq": msg_seq,
            }),
        );
        state.publish_sse("message", updated_msg.clone());

        let saved_attachments: Value = serde_json::from_str(&attachments_json).unwrap_or_else(|_| json!([]));
        let saved_quote = extract_quote_from_attachments(&saved_attachments);
        let quoted_prompt = build_quoted_prompt(&state, &reply_to_msg_id, &saved_quote, &text);
        let effective_prompt = enrich_prompt_with_attachments(&state, &quoted_prompt, &saved_attachments, true);
        if chat_kind == "group" {
            crate::routes::researchbot_lab::spawn_group_research_relay_with_epoch(
                state.clone(),
                chat_id,
                part_id,
                effective_prompt,
                None,
                group_epoch,
            );
        } else {
            spawn_direct_bot_reply(
                state.clone(),
                chat_kind,
                chat_id,
                part_id,
                effective_prompt,
                msg_seq,
            );
        }
    } else {
        state.publish_sse("message", updated_msg.clone());
    }

    Json(json!({
        "message": updated_msg,
        "truncatedAfterSeq": truncated_after_seq,
    }))
    .into_response()
}

/// 按 Bot 的 `model_ref`（如 `prv_f89a95e456c48e1a/workbuddy/deepseek-v4.1-flash`）精准路由供应商与模型；
/// 完整兼容免 Key 的 `magpie` / `workbuddy` / `ollama` 及 ReadX 同步渠道。
pub(crate) fn resolve_bot_ai_config_for(state: &AppState, bot_id: Option<&str>) -> AiProviderConfig {
    let wb_auth = readx_core::workbuddy_auth_path(&state.cfg.data_root)
        .display()
        .to_string();

    // 1. 读取目标 Bot 的 model_ref 与 effort（若空则回落 team_prefs.defaultBotModel）
    let mut model_ref = String::new();
    let mut effort = String::new();
    if let Ok(conn) = state.db_lock() {
        if let Some(bid) = bot_id {
            if let Ok(Some((mr, eff))) = conn
                .query_row(
                    "SELECT model_ref, effort FROM researchbot_bots WHERE id = ?1",
                    params![bid],
                    |r| Ok((r.get::<_, Option<String>>(0)?.unwrap_or_default(), r.get::<_, Option<String>>(1)?.unwrap_or_default())),
                )
                .optional()
            {
                model_ref = mr.trim().to_string();
                effort = eff.trim().to_string();
            }
        }
        if model_ref.is_empty() {
            if let Ok(Some(prefs_raw)) = conn
                .query_row(
                    "SELECT value_json FROM researchbot_prefs WHERE key = 'team_prefs'",
                    [],
                    |r| r.get::<_, String>(0),
                )
                .optional()
            {
                if let Ok(v) = serde_json::from_str::<Value>(&prefs_raw) {
                    if let Some(def_m) = v.get("defaultBotModel").and_then(|x| x.as_str()) {
                        model_ref = def_m.trim().to_string();
                    }
                }
            }
        }
    }

    // 2. 若 model_ref 形如 `prvID/modelID`（modelID 自身可含 `/`），查 DB 与同步渠道
    if let Some((prv_id, model_id)) = model_ref.split_once('/') {
        if prv_id != "readx-default" && prv_id != "cli" && !prv_id.is_empty() && !model_id.is_empty() {
            let mut all = list_db_provider_records(state);
            all.extend(list_readx_synced_providers(state));
            if let Some(matched) = all.into_iter().find(|r| r.id == prv_id && r.enabled) {
                let base_url = if matched.base_url.trim().is_empty() {
                    default_base_url_for_kind(&matched.kind).to_string()
                } else {
                    matched.base_url.trim().to_string()
                };
                return AiProviderConfig {
                    provider: matched.kind,
                    base_url,
                    api_key: matched.api_key,
                    model: model_id.to_string(),
                    reasoning_effort: effort,
                    temperature: 0.3,
                    connections: Default::default(),
                    workbuddy_auth_path: wb_auth,
                };
            }
        }
    }

    // 3. 回落到 ReadX 全局 AI 配置（支持 workbuddy / magpie / openai / anthropic）
    let mut cfg = crate::routes::ai::load_cfg(state);
    if let Some(rest) = model_ref.strip_prefix("readx-default/") {
        if !rest.trim().is_empty() {
            cfg.model = rest.trim().to_string();
        }
    }
    if !effort.is_empty() {
        cfg.reasoning_effort = effort;
    }
    if readx_ai::is_config_ready(&cfg) {
        return cfg;
    }

    // 4. 最终兜底：选第一个已启用且可用的 Lab 供应商（含免 Key 的 magpie / ollama）
    for rec in list_db_provider_records(state) {
        if !rec.enabled {
            continue;
        }
        if !rec.api_key.trim().is_empty() || kind_needs_no_key(&rec.kind, &rec.base_url) {
            let base_url = if rec.base_url.trim().is_empty() {
                default_base_url_for_kind(&rec.kind).to_string()
            } else {
                rec.base_url.trim().to_string()
            };
            let model = if !rec.default_model.is_empty() {
                rec.default_model
            } else if rec.kind.eq_ignore_ascii_case("magpie") {
                readx_ai::MAGPIE_DEFAULT_MODEL.to_string()
            } else {
                cfg.model.clone()
            };
            return AiProviderConfig {
                provider: rec.kind,
                base_url,
                api_key: rec.api_key,
                model,
                reasoning_effort: cfg.reasoning_effort,
                temperature: cfg.temperature,
                connections: Default::default(),
                workbuddy_auth_path: wb_auth,
            };
        }
    }

    cfg
}

pub async fn providers_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({ "providers": load_providers(&state) }))
}

pub async fn prefs_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO researchbot_prefs(key, value_json, updated_at) VALUES('team_prefs', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![body.to_string(), now_iso()],
        );
    }
    let snap = build_roster_snapshot(&state);
    state.publish_sse("roster", snap);
    Json(json!({ "ok": true, "prefs": body }))
}

pub async fn memories_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let scope_filter = q.get("scope").map(|s| s.trim()).unwrap_or("");
    let owner_filter = q.get("ownerId").map(|s| s.trim()).unwrap_or("");
    let mut entries = Vec::new();
    let mut snapshots = Vec::new();
    let mut md_lines = Vec::new();
    if let Ok(conn) = state.db_lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, scope, owner_id, content, kind, enabled, created_at, updated_at
             FROM researchbot_memories
             WHERE (?1 = '' OR scope = ?1) AND (?2 = '' OR owner_id = ?2)
             ORDER BY updated_at DESC",
        ) {
            if let Ok(rows) = stmt.query_map(params![scope_filter, owner_filter], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)? != 0,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            }) {
                for (id, scope, owner_id, content, kind, enabled, created_at, updated_at) in rows.flatten() {
                    if enabled && !content.trim().is_empty() {
                        md_lines.push(content.trim().to_string());
                    }
                    entries.push(json!({
                        "id": id, "scope": scope, "ownerId": owner_id, "content": content,
                        "kind": kind, "enabled": enabled, "createdAt": created_at, "updatedAt": updated_at,
                    }));
                }
            }
        }
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, scope, owner_id, markdown, note, created_at
             FROM researchbot_memory_snapshots
             WHERE (?1 = '' OR scope = ?1) AND (?2 = '' OR owner_id = ?2)
             ORDER BY created_at DESC LIMIT 30",
        ) {
            if let Ok(rows) = stmt.query_map(params![scope_filter, owner_filter], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            }) {
                for (id, scope, owner_id, markdown, note, created_at) in rows.flatten() {
                    snapshots.push(json!({
                        "id": id, "scope": scope, "ownerId": owner_id,
                        "markdown": markdown, "note": note, "createdAt": created_at,
                    }));
                }
            }
        }
    }
    Json(json!({
        "entries": entries,
        "markdown": md_lines.join("\n\n"),
        "snapshots": snapshots,
    }))
}

pub async fn usage_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut input_tokens = 0i64;
    let mut cache_read = 0i64;
    let mut output_tokens = 0i64;
    let mut calls = 0i64;
    let mut by_bot = Vec::new();
    let mut by_model = Vec::new();
    let bot_names: HashMap<String, String> = load_bots(&state)
        .into_iter()
        .map(|b| {
            (
                b["id"].as_str().unwrap_or("").to_string(),
                b["name"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect();

    if let Ok(conn) = state.db_lock() {
        if let Ok((i, cr, o, c)) = conn.query_row(
            "SELECT COALESCE(SUM(input_tokens),0), COALESCE(SUM(cache_read_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(calls),0) FROM researchbot_usage",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)),
        ) {
            input_tokens = i;
            cache_read = cr;
            output_tokens = o;
            calls = c;
        }
        if let Ok(mut stmt) = conn.prepare(
            "SELECT bot_id, COALESCE(SUM(input_tokens),0), COALESCE(SUM(cache_read_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(calls),0)
             FROM researchbot_usage GROUP BY bot_id ORDER BY SUM(input_tokens)+SUM(output_tokens) DESC",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?))
            }) {
                for (bid, inp, cr, outp, c) in rows.flatten() {
                    let hit = if inp + cr > 0 { ((cr as f64 / (inp + cr) as f64) * 100.0).round() as i64 } else { 0 };
                    let bname = bot_names.get(&bid).cloned().filter(|s| !s.is_empty()).unwrap_or_else(|| bid.clone());
                    by_bot.push(json!({
                        "botId": bid, "botName": bname,
                        "inputTokens": inp, "cacheReadTokens": cr, "outputTokens": outp,
                        "calls": c, "cacheHitRate": hit,
                    }));
                }
            }
        }
        if let Ok(mut stmt) = conn.prepare(
            "SELECT provider, model, COALESCE(SUM(input_tokens),0), COALESCE(SUM(cache_read_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(calls),0)
             FROM researchbot_usage GROUP BY provider, model ORDER BY SUM(input_tokens)+SUM(output_tokens) DESC",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?))
            }) {
                for (prov, model, inp, cr, outp, c) in rows.flatten() {
                    let hit = if inp + cr > 0 { ((cr as f64 / (inp + cr) as f64) * 100.0).round() as i64 } else { 0 };
                    by_model.push(json!({
                        "provider": prov, "model": model,
                        "inputTokens": inp, "cacheReadTokens": cr, "outputTokens": outp,
                        "calls": c, "cacheHitRate": hit,
                    }));
                }
            }
        }
    }
    let total_hit = if input_tokens + cache_read > 0 {
        ((cache_read as f64 / (input_tokens + cache_read) as f64) * 100.0).round() as i64
    } else {
        0
    };
    Json(json!({
        "inputTokens": input_tokens,
        "cacheReadTokens": cache_read,
        "outputTokens": output_tokens,
        "calls": calls,
        "cacheHitRate": total_hit,
        "byBot": by_bot,
        "byModel": by_model,
    }))
}

pub async fn group_diff(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let work_dir = group_work_dir(&state, &id);
    let inspect = readx_lab::inspect_git_diff_stats(&work_dir);
    let total_additions: usize = inspect.files.iter().map(|e| e.added).sum();
    let total_deletions: usize = inspect.files.iter().map(|e| e.deleted).sum();
    let files: Vec<Value> = inspect
        .files
        .iter()
        .map(|e| {
            json!({
                "path": e.path,
                "status": e.status,
                "additions": e.added,
                "deletions": e.deleted,
                "frozen": false,
            })
        })
        .collect();
    Json(json!({
        "groupId": id,
        "repoPath": work_dir.display().to_string(),
        "branch": "main",
        "worktreePath": work_dir.display().to_string(),
        "totalAdditions": total_additions,
        "totalDeletions": total_deletions,
        "frozenIntact": true,
        "frozenSha256": "",
        "frozenFiles": [],
        "files": files,
        "patch": "",
        "isGitRepo": inspect.is_repo,
        "error": inspect.error,
    }))
}

pub async fn group_terminal(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let cmd = body
        .get("command")
        .or_else(|| body.get("cmd"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if cmd.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "command 不能为空").into_response();
    }

    let explicit_server = body
        .get("server")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let group_remote: Option<(String, String, String)> = state.db_lock().ok().and_then(|conn| {
        conn.query_row(
            "SELECT COALESCE(compute_node_id, 'local'), COALESCE(remote_repo_path, ''), COALESCE(assigned_gpu_ids, '')
             FROM researchbot_groups WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .ok()
        .flatten()
    });

    let target_selector = explicit_server
        .map(str::to_string)
        .or_else(|| {
            group_remote
                .as_ref()
                .map(|(nid, _, _)| nid.trim().to_string())
                .filter(|nid| !nid.is_empty() && nid != "local")
        });

    if let Some(sel) = target_selector.filter(|s| !s.eq_ignore_ascii_case("local")) {
        if let Err(reason) = crate::routes::researchbot_ext::check_remote_command_safety(&cmd) {
            return api_err(StatusCode::BAD_REQUEST, reason).into_response();
        }
        if let Some(node) = crate::routes::researchbot_ext::resolve_ssh_node(&state, &sel) {
            let remote_cwd = body
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    group_remote
                        .as_ref()
                        .map(|(_, rp, _)| rp.trim().to_string())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_default();
            let gpus = group_remote
                .as_ref()
                .map(|(_, _, g)| g.trim().to_string())
                .unwrap_or_default();
            let mut full_cmd = cmd.clone();
            if !gpus.is_empty() && !full_cmd.contains("CUDA_VISIBLE_DEVICES") {
                full_cmd = format!(
                    "export CUDA_VISIBLE_DEVICES={} && {}",
                    crate::routes::researchbot_ext::shell_quote_single(&gpus),
                    full_cmd
                );
            }
            if !remote_cwd.is_empty() {
                full_cmd = format!(
                    "cd {} && {}",
                    crate::routes::researchbot_ext::shell_quote_single(&remote_cwd),
                    full_cmd
                );
            }
            let host = node.host.clone();
            let res = tokio::task::spawn_blocking(move || {
                crate::routes::researchbot_ext::run_ssh_command_with_timeout(
                    &node,
                    &full_cmd,
                    std::time::Duration::from_secs(60),
                )
            })
            .await;
            return match res {
                Ok(Ok((code, stdout, stderr, ms))) => Json(json!({
                    "command": cmd,
                    "remoteHost": host,
                    "exitCode": code,
                    "stdout": stdout,
                    "stderr": stderr,
                    "durationMs": ms,
                }))
                .into_response(),
                Ok(Err(e)) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
                Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
            };
        }
    }

    let wd = group_work_dir(&state, &id);
    let res = tokio::task::spawn_blocking(move || readx_lab::run_workspace_terminal(&wd, &cmd)).await;
    match res {
        Ok(Ok(r)) => Json(json!({
            "command": r.command,
            "exitCode": r.exit_code,
            "stdout": r.stdout,
            "stderr": r.stderr,
            "durationMs": r.elapsed_ms,
        }))
        .into_response(),
        Ok(Err(e)) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub async fn files_list(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let dir = q
        .get("dir")
        .or_else(|| q.get("workDir"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| state.cfg.data_root.clone());
    let list = readx_lab::list_workspace_files(&dir, 200);
    let entries: Vec<Value> = list
        .into_iter()
        .map(|p| json!({ "path": p, "name": p, "isDir": false }))
        .collect();
    Json(json!({ "root": dir.display().to_string(), "entries": entries, "files": entries }))
}

pub async fn files_read(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let dir = q
        .get("dir")
        .or_else(|| q.get("workDir"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| state.cfg.data_root.clone());
    let path = q.get("path").cloned().unwrap_or_default();
    match readx_lab::read_workspace_file_safe(&dir, &path) {
        Ok(content) => Json(json!({ "path": path, "content": content })).into_response(),
        Err(e) => api_err(StatusCode::NOT_FOUND, e.to_string()).into_response(),
    }
}

pub async fn files_write(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let dir = body
        .get("dir")
        .or_else(|| body.get("workDir"))
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| state.cfg.data_root.clone());
    let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("");
    match readx_lab::write_workspace_file_safe(&dir, path, content) {
        Ok(_) => Json(json!({ "ok": true, "path": path })).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    }
}

pub async fn skills_list() -> impl IntoResponse {
    Json(json!({ "skills": [], "installed": [] }))
}

fn load_compute_nodes(conn: &rusqlite::Connection) -> Vec<Value> {
    conn.prepare("SELECT id, name, kind, host, port, ssh_user, proxy_jump, auth_kind, auth_ref, host_fingerprint, env_init_cmd, COALESCE(experiment_roots_json, '[]'), last_hardware_json, last_probed_at, created_at, updated_at FROM researchbot_compute_nodes ORDER BY CASE WHEN id = 'local' THEN 0 ELSE 1 END, created_at ASC")
        .ok()
        .and_then(|mut s| {
            s.query_map([], |r| {
                let auth_kind: String = r.get(7)?;
                let auth_ref: String = r.get(8)?;
                let is_secret = auth_kind == "secret_password";
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "host": r.get::<_, String>(3)?,
                    "port": r.get::<_, i64>(4)?,
                    "sshUser": r.get::<_, String>(5)?,
                    "proxyJump": r.get::<_, String>(6)?,
                    "authKind": auth_kind,
                    "authRef": if is_secret { "" } else { auth_ref.as_str() },
                    "hasSecret": is_secret && !auth_ref.trim().is_empty(),
                    "hostFingerprint": r.get::<_, String>(9)?,
                    "envInitCmd": r.get::<_, String>(10)?,
                    "experimentRoots": parse_json_or(&r.get::<_, String>(11)?, json!([])),
                    "lastHardware": parse_json_or(&r.get::<_, String>(12)?, Value::Null),
                    "lastProbedAt": r.get::<_, String>(13)?,
                    "createdAt": r.get::<_, String>(14)?,
                    "updatedAt": r.get::<_, String>(15)?,
                }))
            })
            .ok()
            .map(|rows| rows.flatten().collect())
        })
        .unwrap_or_default()
}

pub async fn compute_nodes_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let nodes = state
        .db_lock()
        .ok()
        .map(|conn| load_compute_nodes(&conn))
        .unwrap_or_default();
    Json(json!({ "nodes": nodes, "computeNodes": nodes }))
}

pub async fn autoresearch_hardware() -> impl IntoResponse {
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(8);
    let hw = json!({
        "tier": "cuda-mid",
        "accelerator": "gpu",
        "cpuCores": cpus,
        "os": std::env::consts::OS,
        "summary": format!("{} ({} 核 CPU)", std::env::consts::OS, cpus),
        "gpus": [],
    });
    Json(json!({
        "hardware": hw,
        "tier": "cuda-mid",
        "accelerator": "gpu",
        "cpuCores": cpus,
        "os": std::env::consts::OS,
        "summary": format!("{} ({} 核 CPU)", std::env::consts::OS, cpus),
        "gpus": [],
    }))
}

pub async fn group_empty_list() -> impl IntoResponse {
    Json(json!({ "worktrees": [], "runs": [], "items": [], "ok": true }))
}

pub async fn ok_noop() -> impl IntoResponse {
    Json(json!({ "ok": true }))
}

pub fn group_work_dir(state: &AppState, group_id: &str) -> PathBuf {
    if let Ok(conn) = state.db_lock() {
        if let Ok(Some(wd)) = conn
            .query_row(
                "SELECT work_dir FROM researchbot_groups WHERE id = ?1",
                params![group_id],
                |r| r.get::<_, String>(0),
            )
            .optional()
        {
            let p = PathBuf::from(wd);
            if p.is_dir() {
                return p;
            }
        }
    }
    state.cfg.data_root.clone()
}

#[cfg(test)]
mod provider_dedup_tests {
    use super::*;

    fn mk(id: &str, kind: &str, base: &str, key: &str, models: usize, enabled: bool, updated: &str) -> ProviderRecord {
        ProviderRecord {
            id: id.into(),
            name: "Test".into(),
            kind: kind.into(),
            base_url: base.into(),
            api_key: key.into(),
            models: (0..models).map(|i| json!({ "id": format!("m{i}") })).collect(),
            default_model: "m0".into(),
            enabled,
            read_only: false,
            created_at: updated.into(),
            updated_at: updated.into(),
        }
    }

    #[test]
    fn dedups_identical_magpie_channels_keeping_newest_and_aliases() {
        let rows = vec![
            mk("prv_1", "magpie", concat!("http://127.0.0", ".1:3425/v1"), "", 4, true, "2026-12-16T14:24:51.543Z"),
            mk("prv_2", "magpie", concat!("http://127.0.0", ".1:3425/v1/"), "", 5, true, "2026-12-16T17:05:08.283Z"),
            mk("prv_3", "magpie", "", "", 4, true, "2026-12-19T17:19:18.758+00:00"),
            mk("prv_4", "magpie", concat!("http://127.0.0", ".1:3425/v1"), "", 4, false, "2026-12-20T00:00:00Z"),
        ];
        let deduped = dedup_provider_records(rows);
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].0.id, "prv_3");
        assert_eq!(deduped[0].0.models.len(), 4);
        assert_eq!(deduped[0].1.len(), 3);
        assert!(deduped[0].1.contains(&"prv_1".to_string()));
        assert!(deduped[0].1.contains(&"prv_2".to_string()));
        assert!(deduped[0].1.contains(&"prv_4".to_string()));
    }

    #[test]
    fn keeps_distinct_api_keys_separate_and_merges_trailing_slash() {
        let rows = vec![
            mk("a", "openai", "https://api.example.com/v1", "sk-1", 2, true, "2026-12-18T00:00:00Z"),
            mk("b", "openai", "https://api.example.com/v1/", "sk-1", 3, true, "2026-12-19T00:00:00Z"),
            mk("c", "openai", "https://api.example.com/v1", "sk-2", 2, true, "2026-12-19T00:00:00Z"),
        ];
        let deduped = dedup_provider_records(rows);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0].0.id, "b");
        assert_eq!(deduped[0].1, vec!["a".to_string()]);
        assert_eq!(deduped[1].0.id, "c");
        assert!(deduped[1].1.is_empty());
    }

    #[tokio::test]
    async fn quoted_prompt_and_message_edit_work_end_to_end() {
        let dir = std::env::temp_dir().join(format!("readx-msg-edit-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::open(crate::state::ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "test-token".into(),
        })
        .unwrap();

        {
            let conn = state.db_lock().unwrap();
            conn.execute(
                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
                 VALUES('m_user_1', 1, 'bot', 'butler', 'part_1', 'user', 'user', '用户', '', '', '', '', '原始问题', '[]', '[]', '[]', '[]', 'null', 'done', 0, '2026-12-26T00:00:00Z')",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, recipient_id, work_id, reply_to_msg_id, thinking, content, tool_calls_json, widgets_json, attachments_json, reactions_json, usage_json, status, duration_ms, created_at)
                 VALUES('m_bot_1', 2, 'bot', 'butler', 'part_1', 'bot', 'butler', '灵枢', '', '', '', '', '这是智能体的详细结论。', '[]', '[]', '[]', '[]', 'null', 'done', 100, '2026-12-26T00:00:01Z')",
                [],
            ).unwrap();
        }

        // 1. 划词选段引用与整条引用应正确注入上下文
        let quoted_sel = build_quoted_prompt(&state, "m_bot_1", "详细结论", "请解释这部分");
        assert!(quoted_sel.contains("[引用 灵枢 的选段]"));
        assert!(quoted_sel.contains("详细结论"));
        assert!(quoted_sel.contains("请解释这部分"));

        let quoted_full = build_quoted_prompt(&state, "m_bot_1", "", "请展开讲第二点");
        assert!(quoted_full.contains("[引用 灵枢 的历史回复]"));
        assert!(quoted_full.contains("这是智能体的详细结论。"));

        // 2. 禁止编辑智能体回复（必须返回 400）
        let bot_edit_resp = messages_edit(
            State(state.clone()),
            Path("m_bot_1".to_string()),
            Json(json!({ "text": "试图篡改智能体回复" })),
        )
        .await
        .into_response();
        assert_eq!(bot_edit_resp.status(), StatusCode::BAD_REQUEST);

        // 3. 编辑用户历史消息成功
        let resp = messages_edit(
            State(state.clone()),
            Path("m_user_1".to_string()),
            Json(json!({ "text": "修订后的问题", "regenerate": false })),
        )
        .await
        .into_response();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["message"]["content"], "修订后的问题");
        assert!(body["truncatedAfterSeq"].is_null());

        // 3. 验证后续消息保留
        let count_after_save: i64 = state
            .db_lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM researchbot_messages WHERE chat_id = 'butler'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count_after_save, 2);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
