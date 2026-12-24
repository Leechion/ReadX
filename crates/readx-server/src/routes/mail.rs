//! ReadX 邮箱 REST API 路由（/v1/mail/*）与学术邮件一键转待办 / 导入文献库桥接

use crate::mail::{
    analyze_academic_mail, decrypt_secret, delete_message_remote, encrypt_secret,
    extract_bare_email, fetch_message_attachments_remote, infer_preset_for_email,
    provider_presets, refresh_xoauth2_access_token, send_mail, sync_account_messages,
    sync_message_flag_remote, test_connection, FetchedMailAttachment, MailAccountConfig,
    MailAttachmentMeta, MailFolderInfo, MailOAuthConfig, OutgoingMail, SuggestedMailTodo,
};
use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use uuid::Uuid;

// ============================================================================
// 请求结构体
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct PresetsQuery {
    pub email: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSavePayload {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub display_name: String,
    pub email: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub auth_mode: String,
    #[serde(default)]
    pub secret: String,
    pub imap_host: String,
    pub imap_port: Option<u16>,
    #[serde(default)]
    pub imap_security: String,
    pub smtp_host: String,
    pub smtp_port: Option<u16>,
    #[serde(default)]
    pub smtp_security: String,
    #[serde(default)]
    pub signature: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub oauth_client_id: String,
    #[serde(default)]
    pub oauth_client_secret: String,
    #[serde(default)]
    pub oauth_refresh_token: String,
    #[serde(default)]
    pub oauth_token_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountTestPayload {
    pub account_id: Option<String>,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub display_name: String,
    pub email: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub auth_mode: String,
    #[serde(default)]
    pub secret: String,
    pub imap_host: String,
    pub imap_port: Option<u16>,
    #[serde(default)]
    pub imap_security: String,
    pub smtp_host: String,
    pub smtp_port: Option<u16>,
    #[serde(default)]
    pub smtp_security: String,
    #[serde(default)]
    pub oauth_client_id: String,
    #[serde(default)]
    pub oauth_client_secret: String,
    #[serde(default)]
    pub oauth_refresh_token: String,
    #[serde(default)]
    pub oauth_token_url: String,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncPayload {
    pub folder: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagesQuery {
    pub account_id: Option<String>,
    pub folder_role: Option<String>,
    pub folder: Option<String>,
    pub unread_only: Option<bool>,
    pub starred_only: Option<bool>,
    pub q: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePatchPayload {
    pub is_read: Option<bool>,
    pub is_starred: Option<bool>,
    pub sync_remote: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteMessageQuery {
    pub remote: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMailPayload {
    pub account_id: String,
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
    #[serde(default)]
    pub bcc: Vec<String>,
    pub subject: String,
    #[serde(default)]
    pub body_text: String,
    pub body_html: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailImportLibraryPayload {
    pub attachment_index: Option<usize>,
    pub attachment_indices: Option<Vec<usize>>,
    pub all_pdf: Option<bool>,
    pub arxiv_ids: Option<Vec<String>>,
    pub urls: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailToWorkbenchPayload {
    pub todos: Option<Vec<SuggestedMailTodo>>,
    pub include_deadline: Option<bool>,
    pub custom_title: Option<String>,
    pub priority: Option<String>,
    pub due: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredOAuthRecord {
    #[serde(default)]
    client_id: String,
    #[serde(default)]
    client_secret_enc: String,
    #[serde(default)]
    refresh_token_enc: String,
    #[serde(default)]
    token_url: String,
    #[serde(default)]
    expires_at: i64,
}

// ============================================================================
// 内部辅助函数
// ============================================================================

fn normalize_security(sec: &str, port: u16) -> String {
    match sec.trim().to_ascii_lowercase().as_str() {
        "tls" | "ssl" | "imaps" | "smtps" => "tls".into(),
        "starttls" => "starttls".into(),
        "none" | "plain" => "none".into(),
        _ => {
            if port == 587 || port == 143 || port == 25 {
                "starttls".into()
            } else {
                "tls".into()
            }
        }
    }
}

fn default_color_for_provider(provider: &str) -> String {
    provider_presets()
        .into_iter()
        .find(|p| p.id == provider)
        .map(|p| p.color)
        .unwrap_or_else(|| "#2563eb".into())
}

fn decode_stored_oauth(data_root: &FsPath, raw_json: &str) -> MailOAuthConfig {
    let rec: StoredOAuthRecord = serde_json::from_str(raw_json).unwrap_or_default();
    let client_secret = if rec.client_secret_enc.trim().is_empty() {
        String::new()
    } else {
        decrypt_secret(data_root, &rec.client_secret_enc).unwrap_or_default()
    };
    let refresh_token = if rec.refresh_token_enc.trim().is_empty() {
        String::new()
    } else {
        decrypt_secret(data_root, &rec.refresh_token_enc).unwrap_or_default()
    };
    MailOAuthConfig {
        client_id: rec.client_id,
        client_secret,
        refresh_token,
        token_url: rec.token_url,
        expires_at: rec.expires_at,
    }
}

fn encode_stored_oauth(
    data_root: &FsPath,
    existing_raw: &str,
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
    token_url: &str,
    expires_at_override: Option<i64>,
) -> Result<String, String> {
    let mut rec: StoredOAuthRecord = serde_json::from_str(existing_raw).unwrap_or_default();
    if !client_id.trim().is_empty() {
        rec.client_id = client_id.trim().to_string();
    }
    if !token_url.trim().is_empty() {
        rec.token_url = token_url.trim().to_string();
    }
    if !client_secret.trim().is_empty() {
        rec.client_secret_enc = encrypt_secret(data_root, client_secret.trim())
            .map_err(|e| format!("加密 OAuth2 Client Secret 失败: {e}"))?;
    }
    if !refresh_token.trim().is_empty() {
        rec.refresh_token_enc = encrypt_secret(data_root, refresh_token.trim())
            .map_err(|e| format!("加密 OAuth2 Refresh Token 失败: {e}"))?;
    }
    if let Some(exp) = expires_at_override {
        rec.expires_at = exp;
    }
    serde_json::to_string(&rec).map_err(|e| e.to_string())
}

fn load_account_config_sync(
    state: &AppState,
    account_id: &str,
) -> Result<(MailAccountConfig, String, MailOAuthConfig, String), (StatusCode, Json<Value>)> {
    let conn = state
        .db_lock()
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let row: Option<(
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        i64,
        String,
        String,
        i64,
        String,
        String,
        String,
    )> = conn
        .query_row(
            "SELECT provider, display_name, email, username, auth_mode, secret_enc,
                    imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security,
                    signature, COALESCE(oauth_json, '{}')
             FROM mail_accounts WHERE id = ?1",
            params![account_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                    r.get(12)?,
                    r.get(13)?,
                ))
            },
        )
        .optional()
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("读取邮箱账号失败: {e}")))?;

    let Some((
        provider,
        display_name,
        email,
        username,
        auth_mode,
        secret_enc,
        imap_host,
        imap_port,
        imap_security,
        smtp_host,
        smtp_port,
        smtp_security,
        signature,
        oauth_raw,
    )) = row
    else {
        return Err(api_err(StatusCode::NOT_FOUND, "未找到指定邮箱账号"));
    };

    let secret = if secret_enc.trim().is_empty() {
        String::new()
    } else {
        decrypt_secret(&state.cfg.data_root, &secret_enc)
            .map_err(|e| api_err(StatusCode::BAD_REQUEST, format!("{e:#}")))?
    };
    let oauth = decode_stored_oauth(&state.cfg.data_root, &oauth_raw);

    Ok((
        MailAccountConfig {
            provider,
            display_name,
            email,
            username,
            auth_mode,
            secret,
            imap_host,
            imap_port: imap_port.clamp(1, 65535) as u16,
            imap_security,
            smtp_host,
            smtp_port: smtp_port.clamp(1, 65535) as u16,
            smtp_security,
        },
        signature,
        oauth,
        oauth_raw,
    ))
}

/// 读取邮箱账号配置；若为 XOAUTH2 且配置了 Refresh Token，在令牌缺失或即将过期（5 分钟内）时自动续期并回写数据库
pub(crate) async fn load_ready_account_config(
    state: &AppState,
    account_id: &str,
) -> Result<(MailAccountConfig, String), (StatusCode, Json<Value>)> {
    let (mut cfg, signature, oauth, oauth_raw) = load_account_config_sync(state, account_id)?;
    if cfg.auth_mode.eq_ignore_ascii_case("xoauth2")
        && !oauth.client_id.trim().is_empty()
        && !oauth.refresh_token.trim().is_empty()
    {
        let now_ts = Utc::now().timestamp();
        let needs_refresh =
            cfg.secret.trim().is_empty() || (oauth.expires_at > 0 && now_ts + 300 >= oauth.expires_at);
        if needs_refresh {
            match refresh_xoauth2_access_token(&cfg, &oauth).await {
                Ok((new_token, new_exp)) => {
                    cfg.secret = new_token.clone();
                    if let Ok(new_secret_enc) = encrypt_secret(&state.cfg.data_root, &new_token) {
                        let next_oauth_json = encode_stored_oauth(
                            &state.cfg.data_root,
                            &oauth_raw,
                            "",
                            "",
                            "",
                            "",
                            Some(new_exp),
                        )
                        .unwrap_or(oauth_raw);
                        if let Ok(conn) = state.db_lock() {
                            let _ = conn.execute(
                                "UPDATE mail_accounts SET secret_enc = ?1, oauth_json = ?2, updated_at = ?3 WHERE id = ?4",
                                params![new_secret_enc, next_oauth_json, now_iso(), account_id],
                            );
                        }
                    }
                }
                Err(e) => {
                    if cfg.secret.trim().is_empty() {
                        return Err(api_err(
                            StatusCode::BAD_GATEWAY,
                            format!("XOAUTH2 自动续期失败: {e:#}"),
                        ));
                    }
                }
            }
        }
    }
    Ok((cfg, signature))
}

fn serialize_account_row(state: &AppState, id: &str) -> Result<Option<Value>, (StatusCode, Json<Value>)> {
    let conn = state
        .db_lock()
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let row = conn
        .query_row(
            "SELECT a.id, a.provider, a.display_name, a.email, a.username, a.auth_mode,
                    (a.secret_enc <> '') AS has_secret,
                    a.imap_host, a.imap_port, a.imap_security,
                    a.smtp_host, a.smtp_port, a.smtp_security,
                    a.signature, a.color, a.folders_json, a.last_synced_at, a.last_error,
                    a.created_at, a.updated_at,
                    (SELECT COUNT(*) FROM mail_messages m WHERE m.account_id = a.id AND m.folder_role = 'inbox' AND m.is_read = 0) AS unread_count,
                    (SELECT COUNT(*) FROM mail_messages m WHERE m.account_id = a.id) AS total_count,
                    COALESCE(a.oauth_json, '{}')
             FROM mail_accounts a WHERE a.id = ?1",
            params![id],
            |r| {
                let folders_raw: String = r.get(15)?;
                let folders: Vec<MailFolderInfo> = serde_json::from_str(&folders_raw).unwrap_or_default();
                let oauth_raw: String = r.get(22)?;
                let rec: StoredOAuthRecord = serde_json::from_str(&oauth_raw).unwrap_or_default();
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "provider": r.get::<_, String>(1)?,
                    "displayName": r.get::<_, String>(2)?,
                    "email": r.get::<_, String>(3)?,
                    "username": r.get::<_, String>(4)?,
                    "authMode": r.get::<_, String>(5)?,
                    "hasSecret": r.get::<_, i64>(6)? != 0 || !rec.refresh_token_enc.is_empty(),
                    "hasOauthRefresh": !rec.refresh_token_enc.is_empty() && !rec.client_id.is_empty(),
                    "oauthClientId": rec.client_id,
                    "oauthTokenUrl": rec.token_url,
                    "oauthExpiresAt": rec.expires_at,
                    "imapHost": r.get::<_, String>(7)?,
                    "imapPort": r.get::<_, i64>(8)?,
                    "imapSecurity": r.get::<_, String>(9)?,
                    "smtpHost": r.get::<_, String>(10)?,
                    "smtpPort": r.get::<_, i64>(11)?,
                    "smtpSecurity": r.get::<_, String>(12)?,
                    "signature": r.get::<_, String>(13)?,
                    "color": r.get::<_, String>(14)?,
                    "folders": folders,
                    "lastSyncedAt": r.get::<_, String>(16)?,
                    "lastError": r.get::<_, String>(17)?,
                    "createdAt": r.get::<_, String>(18)?,
                    "updatedAt": r.get::<_, String>(19)?,
                    "unreadCount": r.get::<_, i64>(20)?,
                    "totalCount": r.get::<_, i64>(21)?,
                }))
            },
        )
        .optional()
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("查询邮箱账号失败: {e}")))?;
    Ok(row)
}

fn sanitize_attachment_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ' | '(' | ')') || ('\u{4e00}'..='\u{9fff}').contains(&c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "attachment.bin".into()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn message_attachment_dir_in_root(data_root: &FsPath, msg_id: &str) -> PathBuf {
    data_root
        .join("app/data/v2/mail-attachments")
        .join(msg_id)
}

fn message_attachment_dir(state: &AppState, msg_id: &str) -> PathBuf {
    message_attachment_dir_in_root(&state.cfg.data_root, msg_id)
}

fn save_attachment_blobs_to_cache_in_root(
    data_root: &FsPath,
    msg_id: &str,
    blobs: &[FetchedMailAttachment],
) {
    if blobs.is_empty() {
        return;
    }
    let dir = message_attachment_dir_in_root(data_root, msg_id);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    for (idx, att) in blobs.iter().enumerate() {
        if att.data.is_empty() {
            continue;
        }
        let safe_name = sanitize_attachment_filename(&att.meta.filename);
        let path = dir.join(format!("{idx}_{safe_name}"));
        let _ = std::fs::write(path, &att.data);
    }
}

fn save_attachment_blobs_to_cache(state: &AppState, msg_id: &str, blobs: &[FetchedMailAttachment]) {
    save_attachment_blobs_to_cache_in_root(&state.cfg.data_root, msg_id, blobs);
}

fn find_cached_attachment_path(state: &AppState, msg_id: &str, idx: usize, meta: &MailAttachmentMeta) -> Option<PathBuf> {
    let dir = message_attachment_dir(state, msg_id);
    let safe_name = sanitize_attachment_filename(&meta.filename);
    let exact = dir.join(format!("{idx}_{safe_name}"));
    if exact.is_file() {
        return Some(exact);
    }
    let prefix = format!("{idx}_");
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(fname) = p.file_name().and_then(|s| s.to_str()) {
                    if fname.starts_with(&prefix) {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

async fn ensure_message_attachment_bytes(
    state: &AppState,
    msg_id: &str,
    account_id: &str,
    folder: &str,
    uid: i64,
    attachments: &[MailAttachmentMeta],
    target_idx: usize,
) -> Result<(MailAttachmentMeta, Vec<u8>), (StatusCode, Json<Value>)> {
    let Some(meta) = attachments.get(target_idx).cloned() else {
        return Err(api_err(StatusCode::NOT_FOUND, "未找到指定序号的邮件附件"));
    };

    if let Some(cached_path) = find_cached_attachment_path(state, msg_id, target_idx, &meta) {
        if let Ok(bytes) = std::fs::read(&cached_path) {
            if !bytes.is_empty() {
                return Ok((meta, bytes));
            }
        }
    }

    let (cfg, _) = load_ready_account_config(state, account_id).await?;
    let fetched = fetch_message_attachments_remote(&cfg, folder, uid)
        .await
        .map_err(|e| api_err(StatusCode::BAD_GATEWAY, format!("从 IMAP 服务器拉取附件失败: {e:#}")))?;

    save_attachment_blobs_to_cache(state, msg_id, &fetched);

    if let Some(found) = fetched.get(target_idx) {
        return Ok((found.meta.clone(), found.data.clone()));
    }
    if let Some(by_name) = fetched.into_iter().find(|a| a.meta.filename == meta.filename) {
        return Ok((by_name.meta, by_name.data));
    }
    Err(api_err(StatusCode::NOT_FOUND, "远端邮件中未能解析出对应附件内容"))
}

fn update_message_triage_patch(state: &AppState, msg_id: &str, patch: Value) {
    let Ok(conn) = state.db_lock() else { return };
    let current_raw: String = conn
        .query_row(
            "SELECT COALESCE(triage_state_json, '{}') FROM mail_messages WHERE id = ?1",
            params![msg_id],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .unwrap_or_else(|| "{}".into());
    let mut obj = serde_json::from_str::<Value>(&current_raw)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if let Some(patch_obj) = patch.as_object() {
        for (k, v) in patch_obj {
            obj.insert(k.clone(), v.clone());
        }
    }
    if let Ok(next_raw) = serde_json::to_string(&Value::Object(obj)) {
        let _ = conn.execute(
            "UPDATE mail_messages SET triage_state_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![next_raw, now_iso(), msg_id],
        );
    }
}

// ============================================================================
// HTTP Handlers & Internal Shared Operations
// ============================================================================

/// GET /v1/mail/presets — 返回内置服务商预设，若附带 ?email= 则返回域名智能推测配置
pub async fn presets_get(Query(q): Query<PresetsQuery>) -> impl IntoResponse {
    let inferred = q.email.as_deref().map(infer_preset_for_email);
    Json(json!({
        "presets": provider_presets(),
        "inferred": inferred,
    }))
}

/// GET /v1/mail/accounts — 获取所有已接入邮箱账号（含未读数与文件夹列表，不含明文密码）
pub async fn accounts_list(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let mut stmt = match conn.prepare(
        "SELECT a.id, a.provider, a.display_name, a.email, a.username, a.auth_mode,
                (a.secret_enc <> '') AS has_secret,
                a.imap_host, a.imap_port, a.imap_security,
                a.smtp_host, a.smtp_port, a.smtp_security,
                a.signature, a.color, a.folders_json, a.last_synced_at, a.last_error,
                a.created_at, a.updated_at,
                COALESCE(mc.unread_count, 0) AS unread_count,
                COALESCE(mc.total_count, 0) AS total_count,
                COALESCE(a.oauth_json, '{}')
         FROM mail_accounts a
         LEFT JOIN (
             SELECT account_id,
                    SUM(CASE WHEN folder_role = 'inbox' AND is_read = 0 THEN 1 ELSE 0 END) AS unread_count,
                    COUNT(*) AS total_count
             FROM mail_messages
             GROUP BY account_id
         ) mc ON mc.account_id = a.id
         ORDER BY a.created_at ASC",
    ) {
        Ok(s) => s,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("查询账号列表失败: {e}")).into_response(),
    };

    let rows = match stmt.query_map([], |r| {
        let folders_raw: String = r.get(15)?;
        let folders: Vec<MailFolderInfo> = serde_json::from_str(&folders_raw).unwrap_or_default();
        let oauth_raw: String = r.get(22)?;
        let rec: StoredOAuthRecord = serde_json::from_str(&oauth_raw).unwrap_or_default();
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "provider": r.get::<_, String>(1)?,
            "displayName": r.get::<_, String>(2)?,
            "email": r.get::<_, String>(3)?,
            "username": r.get::<_, String>(4)?,
            "authMode": r.get::<_, String>(5)?,
            "hasSecret": r.get::<_, i64>(6)? != 0 || !rec.refresh_token_enc.is_empty(),
            "hasOauthRefresh": !rec.refresh_token_enc.is_empty() && !rec.client_id.is_empty(),
            "oauthClientId": rec.client_id,
            "oauthTokenUrl": rec.token_url,
            "oauthExpiresAt": rec.expires_at,
            "imapHost": r.get::<_, String>(7)?,
            "imapPort": r.get::<_, i64>(8)?,
            "imapSecurity": r.get::<_, String>(9)?,
            "smtpHost": r.get::<_, String>(10)?,
            "smtpPort": r.get::<_, i64>(11)?,
            "smtpSecurity": r.get::<_, String>(12)?,
            "signature": r.get::<_, String>(13)?,
            "color": r.get::<_, String>(14)?,
            "folders": folders,
            "lastSyncedAt": r.get::<_, String>(16)?,
            "lastError": r.get::<_, String>(17)?,
            "createdAt": r.get::<_, String>(18)?,
            "updatedAt": r.get::<_, String>(19)?,
            "unreadCount": r.get::<_, i64>(20)?,
            "totalCount": r.get::<_, i64>(21)?,
        }))
    }) {
        Ok(r) => r,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("读取账号行失败: {e}")).into_response(),
    };

    let mut accounts = Vec::new();
    for item in rows.flatten() {
        accounts.push(item);
    }
    Json(json!({ "accounts": accounts })).into_response()
}

/// POST /v1/mail/accounts — 新增邮箱账号
pub async fn accounts_create(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<AccountSavePayload>,
) -> impl IntoResponse {
    let email = payload.email.trim().to_string();
    if !email.contains('@') {
        return api_err(StatusCode::BAD_REQUEST, "请输入有效的邮箱地址").into_response();
    }
    let imap_host = payload.imap_host.trim().to_string();
    let smtp_host = payload.smtp_host.trim().to_string();
    if imap_host.is_empty() || smtp_host.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请填写完整的 IMAP 与 SMTP 服务器地址").into_response();
    }
    let has_oauth_refresh =
        !payload.oauth_client_id.trim().is_empty() && !payload.oauth_refresh_token.trim().is_empty();
    if payload.secret.trim().is_empty() && !has_oauth_refresh {
        return api_err(
            StatusCode::BAD_REQUEST,
            "请填写邮箱密码、客户端授权码，或填写 XOAUTH2 Client ID + Refresh Token",
        )
        .into_response();
    }

    let provider = if payload.provider.trim().is_empty() {
        "custom".to_string()
    } else {
        payload.provider.trim().to_string()
    };
    let display_name = if payload.display_name.trim().is_empty() {
        email.split('@').next().unwrap_or(&email).to_string()
    } else {
        payload.display_name.trim().to_string()
    };
    let username = if payload.username.trim().is_empty() {
        email.clone()
    } else {
        payload.username.trim().to_string()
    };
    let auth_mode = if payload.auth_mode.eq_ignore_ascii_case("xoauth2") || has_oauth_refresh {
        "xoauth2".to_string()
    } else {
        "password".to_string()
    };
    let imap_port = payload.imap_port.unwrap_or(993);
    let smtp_port = payload.smtp_port.unwrap_or(465);
    let imap_security = normalize_security(&payload.imap_security, imap_port);
    let smtp_security = normalize_security(&payload.smtp_security, smtp_port);
    let color = if payload.color.trim().is_empty() {
        default_color_for_provider(&provider)
    } else {
        payload.color.trim().to_string()
    };

    let secret_enc = if payload.secret.trim().is_empty() {
        String::new()
    } else {
        match encrypt_secret(&state.cfg.data_root, payload.secret.trim()) {
            Ok(s) => s,
            Err(e) => {
                return api_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("加密邮箱凭据失败: {e}"),
                )
                .into_response()
            }
        }
    };

    let oauth_json = match encode_stored_oauth(
        &state.cfg.data_root,
        "{}",
        &payload.oauth_client_id,
        &payload.oauth_client_secret,
        &payload.oauth_refresh_token,
        &payload.oauth_token_url,
        Some(if payload.secret.trim().is_empty() {
            0
        } else {
            Utc::now().timestamp() + 3300
        }),
    ) {
        Ok(j) => j,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };

    let id = format!("mail-acc-{}", Uuid::new_v4().simple());
    let now = now_iso();
    {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        if let Err(e) = conn.execute(
            "INSERT INTO mail_accounts(
                id, provider, display_name, email, username, auth_mode, secret_enc,
                imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security,
                signature, color, folders_json, last_synced_at, last_error, created_at, updated_at, oauth_json
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, '[]', '', '', ?16, ?16, ?17)",
            params![
                id,
                provider,
                display_name,
                email,
                username,
                auth_mode,
                secret_enc,
                imap_host,
                imap_port as i64,
                imap_security,
                smtp_host,
                smtp_port as i64,
                smtp_security,
                payload.signature.trim(),
                color,
                now,
                oauth_json
            ],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("保存邮箱账号失败: {e}")).into_response();
        }
    }

    match serialize_account_row(&state, &id) {
        Ok(Some(acc)) => (StatusCode::CREATED, Json(json!({ "account": acc }))).into_response(),
        Ok(None) => api_err(StatusCode::INTERNAL_SERVER_ERROR, "新建账号后读取失败").into_response(),
        Err(err) => err.into_response(),
    }
}

/// PUT /v1/mail/accounts/{id} — 更新邮箱账号（若 secret 为空则保留原已加密凭据）
pub async fn accounts_update(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(payload): Json<AccountSavePayload>,
) -> impl IntoResponse {
    let email = payload.email.trim().to_string();
    if !email.contains('@') {
        return api_err(StatusCode::BAD_REQUEST, "请输入有效的邮箱地址").into_response();
    }
    let imap_host = payload.imap_host.trim().to_string();
    let smtp_host = payload.smtp_host.trim().to_string();
    if imap_host.is_empty() || smtp_host.is_empty() {
        return api_err(StatusCode::BAD_REQUEST, "请填写完整的 IMAP 与 SMTP 服务器地址").into_response();
    }

    let provider = if payload.provider.trim().is_empty() {
        "custom".to_string()
    } else {
        payload.provider.trim().to_string()
    };
    let display_name = if payload.display_name.trim().is_empty() {
        email.split('@').next().unwrap_or(&email).to_string()
    } else {
        payload.display_name.trim().to_string()
    };
    let username = if payload.username.trim().is_empty() {
        email.clone()
    } else {
        payload.username.trim().to_string()
    };
    let auth_mode = if payload.auth_mode.eq_ignore_ascii_case("xoauth2") {
        "xoauth2".to_string()
    } else {
        "password".to_string()
    };
    let imap_port = payload.imap_port.unwrap_or(993);
    let smtp_port = payload.smtp_port.unwrap_or(465);
    let imap_security = normalize_security(&payload.imap_security, imap_port);
    let smtp_security = normalize_security(&payload.smtp_security, smtp_port);
    let color = if payload.color.trim().is_empty() {
        default_color_for_provider(&provider)
    } else {
        payload.color.trim().to_string()
    };
    let now = now_iso();

    let new_secret_enc = if !payload.secret.trim().is_empty() {
        match encrypt_secret(&state.cfg.data_root, payload.secret.trim()) {
            Ok(s) => Some(s),
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("加密邮箱凭据失败: {e}")).into_response(),
        }
    } else {
        None
    };

    {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        let existing_oauth: String = conn
            .query_row(
                "SELECT COALESCE(oauth_json, '{}') FROM mail_accounts WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or_else(|| "{}".into());

        let next_oauth_json = match encode_stored_oauth(
            &state.cfg.data_root,
            &existing_oauth,
            &payload.oauth_client_id,
            &payload.oauth_client_secret,
            &payload.oauth_refresh_token,
            &payload.oauth_token_url,
            if new_secret_enc.is_some() {
                Some(Utc::now().timestamp() + 3300)
            } else {
                None
            },
        ) {
            Ok(j) => j,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        };

        let affected = if let Some(secret_enc) = new_secret_enc {
            conn.execute(
                "UPDATE mail_accounts
                 SET provider=?1, display_name=?2, email=?3, username=?4, auth_mode=?5, secret_enc=?6,
                     imap_host=?7, imap_port=?8, imap_security=?9, smtp_host=?10, smtp_port=?11, smtp_security=?12,
                     signature=?13, color=?14, oauth_json=?15, updated_at=?16
                 WHERE id=?17",
                params![
                    provider, display_name, email, username, auth_mode, secret_enc,
                    imap_host, imap_port as i64, imap_security, smtp_host, smtp_port as i64, smtp_security,
                    payload.signature.trim(), color, next_oauth_json, now, id
                ],
            )
        } else {
            conn.execute(
                "UPDATE mail_accounts
                 SET provider=?1, display_name=?2, email=?3, username=?4, auth_mode=?5,
                     imap_host=?6, imap_port=?7, imap_security=?8, smtp_host=?9, smtp_port=?10, smtp_security=?11,
                     signature=?12, color=?13, oauth_json=?14, updated_at=?15
                 WHERE id=?16",
                params![
                    provider, display_name, email, username, auth_mode,
                    imap_host, imap_port as i64, imap_security, smtp_host, smtp_port as i64, smtp_security,
                    payload.signature.trim(), color, next_oauth_json, now, id
                ],
            )
        };
        match affected {
            Ok(0) => return api_err(StatusCode::NOT_FOUND, "未找到指定邮箱账号").into_response(),
            Ok(_) => {}
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("更新邮箱账号失败: {e}")).into_response(),
        }
    }

    match serialize_account_row(&state, &id) {
        Ok(Some(acc)) => Json(json!({ "account": acc })).into_response(),
        Ok(None) => api_err(StatusCode::NOT_FOUND, "未找到指定邮箱账号").into_response(),
        Err(err) => err.into_response(),
    }
}

/// DELETE /v1/mail/accounts/{id} — 删除邮箱账号及其本地缓存邮件
pub async fn accounts_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let _ = conn.execute("DELETE FROM mail_messages WHERE account_id = ?1", params![id]);
    match conn.execute("DELETE FROM mail_accounts WHERE id = ?1", params![id]) {
        Ok(0) => api_err(StatusCode::NOT_FOUND, "未找到指定邮箱账号").into_response(),
        Ok(_) => Json(json!({ "ok": true, "deletedId": id })).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("删除账号失败: {e}")).into_response(),
    }
}

/// POST /v1/mail/accounts/test — 实时测试 IMAP 与 SMTP 连通性及认证（支持 XOAUTH2 Refresh Token 换取令牌）
pub async fn accounts_test(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<AccountTestPayload>,
) -> impl IntoResponse {
    let mut secret = payload.secret.trim().to_string();
    let mut saved_oauth = MailOAuthConfig::default();
    if let Some(ref acc_id) = payload.account_id {
        if let Ok((saved_cfg, _, oauth, _)) = load_account_config_sync(&state, acc_id) {
            if secret.is_empty() {
                secret = saved_cfg.secret;
            }
            saved_oauth = oauth;
        }
    }

    let imap_port = payload.imap_port.unwrap_or(993);
    let smtp_port = payload.smtp_port.unwrap_or(465);
    let mut cfg = MailAccountConfig {
        provider: payload.provider,
        display_name: payload.display_name,
        email: payload.email.trim().to_string(),
        username: if payload.username.trim().is_empty() {
            payload.email.trim().to_string()
        } else {
            payload.username.trim().to_string()
        },
        auth_mode: if payload.auth_mode.eq_ignore_ascii_case("xoauth2")
            || !payload.oauth_refresh_token.trim().is_empty()
            || !saved_oauth.refresh_token.trim().is_empty()
        {
            "xoauth2".into()
        } else {
            "password".into()
        },
        secret,
        imap_host: payload.imap_host.trim().to_string(),
        imap_port,
        imap_security: normalize_security(&payload.imap_security, imap_port),
        smtp_host: payload.smtp_host.trim().to_string(),
        smtp_port,
        smtp_security: normalize_security(&payload.smtp_security, smtp_port),
    };

    if cfg.auth_mode == "xoauth2" && cfg.secret.trim().is_empty() {
        let oauth = MailOAuthConfig {
            client_id: if !payload.oauth_client_id.trim().is_empty() {
                payload.oauth_client_id.trim().to_string()
            } else {
                saved_oauth.client_id
            },
            client_secret: if !payload.oauth_client_secret.trim().is_empty() {
                payload.oauth_client_secret.trim().to_string()
            } else {
                saved_oauth.client_secret
            },
            refresh_token: if !payload.oauth_refresh_token.trim().is_empty() {
                payload.oauth_refresh_token.trim().to_string()
            } else {
                saved_oauth.refresh_token
            },
            token_url: if !payload.oauth_token_url.trim().is_empty() {
                payload.oauth_token_url.trim().to_string()
            } else {
                saved_oauth.token_url
            },
            expires_at: 0,
        };
        if !oauth.client_id.is_empty() && !oauth.refresh_token.is_empty() {
            match refresh_xoauth2_access_token(&cfg, &oauth).await {
                Ok((tok, _)) => cfg.secret = tok,
                Err(e) => {
                    return api_err(
                        StatusCode::BAD_GATEWAY,
                        format!("XOAUTH2 Refresh Token 换取令牌失败: {e:#}"),
                    )
                    .into_response()
                }
            }
        }
    }

    if cfg.secret.is_empty() {
        return api_err(
            StatusCode::BAD_REQUEST,
            "请先填写密码、客户端授权码，或 XOAUTH2 Refresh Token 再测试连接",
        )
        .into_response();
    }

    let result = test_connection(&cfg).await;
    Json(result).into_response()
}

/// 内部可复用：同步指定账号的文件夹与最新邮件，并缓存 <= 8 MB 附件字节
pub(crate) async fn sync_account_internal(
    state: &AppState,
    id: &str,
    folder_filter: Option<&str>,
    limit: usize,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let (cfg, _) = load_ready_account_config(state, id).await?;

    let (existing_uids, mut existing_uid_to_id): (HashMap<String, HashSet<i64>>, HashMap<(String, i64), String>) = {
        let mut uid_map: HashMap<String, HashSet<i64>> = HashMap::new();
        let mut id_map: HashMap<(String, i64), String> = HashMap::new();
        if let Ok(conn) = state.db_lock() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT folder, uid, id FROM mail_messages WHERE account_id = ?1 AND uid > 0",
            ) {
                if let Ok(rows) = stmt.query_map(params![id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
                }) {
                    for (folder, uid, msg_id) in rows.flatten() {
                        uid_map.entry(folder.clone()).or_default().insert(uid);
                        id_map.insert((folder, uid), msg_id);
                    }
                }
            }
        }
        (uid_map, id_map)
    };

    let report = match sync_account_messages(&cfg, folder_filter, limit, &existing_uids).await {
        Ok(r) => r,
        Err(e) => {
            let err_msg = format!("{e:#}");
            if let Ok(conn) = state.db_lock() {
                let _ = conn.execute(
                    "UPDATE mail_accounts SET last_error = ?1, updated_at = ?2 WHERE id = ?3",
                    params![err_msg, now_iso(), id],
                );
            }
            return Err(api_err(
                StatusCode::BAD_GATEWAY,
                format!("同步邮件失败: {err_msg}"),
            ));
        }
    };

    let now = now_iso();
    let mut inserted = 0usize;
    let mut new_message_ids: Vec<String> = Vec::new();
    let mut pending_blobs: Vec<(String, Vec<FetchedMailAttachment>)> = Vec::new();
    let mut updated_flags = 0usize;
    let folders_json = serde_json::to_string(&report.folders).unwrap_or_else(|_| "[]".into());

    {
        let mut conn = state
            .db_lock()
            .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let tx = conn
            .transaction()
            .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("开启同步事务失败: {e}")))?;

        for msg in &report.fetched {
            let candidate_id = format!("mail-msg-{}", Uuid::new_v4().simple());
            let att_json = serde_json::to_string(&msg.attachments).unwrap_or_else(|_| "[]".into());
            let has_att = if msg.attachments.is_empty() { 0 } else { 1 };
            let existed_id: Option<String> = if msg.uid > 0 {
                existing_uid_to_id
                    .get(&(msg.folder.clone(), msg.uid))
                    .cloned()
            } else {
                None
            };

            let res = tx.execute(
                "INSERT INTO mail_messages(
                    id, account_id, folder, folder_role, uid, message_id, subject,
                    sender_name, sender_email, to_addrs, cc_addrs, date_header, sent_at,
                    snippet, body_text, body_html, is_read, is_starred, has_attachments,
                    attachments_json, created_at, updated_at
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?21)
                 ON CONFLICT(account_id, folder, uid) WHERE uid > 0 DO UPDATE SET
                    is_read = excluded.is_read,
                    is_starred = excluded.is_starred,
                    updated_at = excluded.updated_at",
                params![
                    candidate_id,
                    id,
                    msg.folder,
                    msg.folder_role,
                    msg.uid,
                    msg.message_id,
                    msg.subject,
                    msg.sender_name,
                    msg.sender_email,
                    msg.to_addrs,
                    msg.cc_addrs,
                    msg.date_header,
                    msg.sent_at,
                    msg.snippet,
                    msg.body_text,
                    msg.body_html,
                    if msg.is_read { 1 } else { 0 },
                    if msg.is_starred { 1 } else { 0 },
                    has_att,
                    att_json,
                    now
                ],
            );
            if res.is_ok() {
                let effective_id = existed_id.clone().unwrap_or_else(|| candidate_id.clone());
                if existed_id.is_none() {
                    inserted += 1;
                    new_message_ids.push(effective_id.clone());
                    if msg.uid > 0 {
                        existing_uid_to_id
                            .insert((msg.folder.clone(), msg.uid), effective_id.clone());
                    }
                }
                if !msg.attachment_blobs.is_empty() {
                    pending_blobs.push((effective_id, msg.attachment_blobs.clone()));
                }
            }
        }

        for (folder, uid, is_read, is_starred) in &report.flag_updates {
            if tx
                .execute(
                    "UPDATE mail_messages SET is_read = ?1, is_starred = ?2, updated_at = ?3
                     WHERE account_id = ?4 AND folder = ?5 AND uid = ?6",
                    params![
                        if *is_read { 1 } else { 0 },
                        if *is_starred { 1 } else { 0 },
                        now,
                        id,
                        folder,
                        uid
                    ],
                )
                .is_ok()
            {
                updated_flags += 1;
            }
        }

        let _ = tx.execute(
            "UPDATE mail_accounts SET folders_json = ?1, last_synced_at = ?2, last_error = '', updated_at = ?2 WHERE id = ?3",
            params![folders_json, now, id],
        );

        tx.commit()
            .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("提交同步事务失败: {e}")))?;
    }

    if !pending_blobs.is_empty() {
        let data_root = state.cfg.data_root.clone();
        let _ = tokio::task::spawn_blocking(move || {
            for (msg_id, blobs) in &pending_blobs {
                save_attachment_blobs_to_cache_in_root(&data_root, msg_id, blobs);
            }
        })
        .await;
    }

    let account = serialize_account_row(state, id).ok().flatten();
    if inserted > 0 {
        state.publish_sse(
            "mail.synced",
            json!({
                "accountId": id,
                "inserted": inserted,
                "newMessageIds": new_message_ids,
                "syncedAt": now,
            }),
        );
    }
    Ok(json!({
        "ok": true,
        "inserted": inserted,
        "newMessageIds": new_message_ids,
        "updatedFlags": updated_flags,
        "folders": report.folders,
        "syncedAt": now,
        "account": account,
    }))
}

/// POST /v1/mail/accounts/{id}/sync — 同步指定账号的文件夹与最新邮件
pub async fn accounts_sync(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Option<Json<SyncPayload>>,
) -> impl IntoResponse {
    let req = body.map(|b| b.0).unwrap_or_default();
    let limit = req.limit.unwrap_or(30);
    match sync_account_internal(&state, &id, req.folder.as_deref(), limit).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_response(),
    }
}

/// GET /v1/mail/messages — 分页查询本地已同步邮件
pub async fn messages_list(
    State(state): State<Arc<AppState>>,
    Query(q): Query<MessagesQuery>,
) -> impl IntoResponse {
    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };

    let mut clauses: Vec<String> = Vec::new();
    let mut bind_vals: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(ref acc_id) = q.account_id {
        if !acc_id.trim().is_empty() && acc_id != "all" {
            bind_vals.push(rusqlite::types::Value::Text(acc_id.trim().to_string()));
            clauses.push(format!("m.account_id = ?{}", bind_vals.len()));
        }
    }
    if let Some(ref folder) = q.folder {
        if !folder.trim().is_empty() {
            bind_vals.push(rusqlite::types::Value::Text(folder.trim().to_string()));
            clauses.push(format!("m.folder = ?{}", bind_vals.len()));
        }
    } else if let Some(ref role) = q.folder_role {
        let r = role.trim().to_ascii_lowercase();
        if r == "starred" {
            clauses.push("m.is_starred = 1".to_string());
        } else if !r.is_empty() && r != "all" {
            bind_vals.push(rusqlite::types::Value::Text(r));
            clauses.push(format!("m.folder_role = ?{}", bind_vals.len()));
        }
    }
    if q.unread_only == Some(true) {
        clauses.push("m.is_read = 0".to_string());
    }
    if q.starred_only == Some(true) {
        clauses.push("m.is_starred = 1".to_string());
    }
    if let Some(ref kw) = q.q {
        let trimmed = kw.trim();
        if !trimmed.is_empty() {
            let pattern = format!("%{trimmed}%");
            bind_vals.push(rusqlite::types::Value::Text(pattern));
            let idx = bind_vals.len();
            clauses.push(format!(
                "(m.subject LIKE ?{idx} OR m.sender_name LIKE ?{idx} OR m.sender_email LIKE ?{idx} OR m.snippet LIKE ?{idx} OR m.body_text LIKE ?{idx})"
            ));
        }
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let limit = q.limit.unwrap_or(60).clamp(1, 200);
    let offset = q.offset.unwrap_or(0).max(0);

    let sql = format!(
        "SELECT m.id, m.account_id, a.email, a.display_name, a.color, a.provider,
                m.folder, m.folder_role, m.uid, m.message_id, m.subject,
                m.sender_name, m.sender_email, m.to_addrs, m.cc_addrs,
                m.date_header, m.sent_at, m.snippet, m.is_read, m.is_starred,
                m.has_attachments, m.attachments_json, COALESCE(m.triage_state_json, '{{}}')
         FROM mail_messages m
         LEFT JOIN mail_accounts a ON a.id = m.account_id
         {where_sql}
         ORDER BY m.sent_at DESC, m.created_at DESC
         LIMIT {limit} OFFSET {offset}"
    );

    let mut stmt = match conn.prepare(&sql) {
        Ok(s) => s,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("构造邮件查询失败: {e}")).into_response(),
    };

    let rows = match stmt.query_map(rusqlite::params_from_iter(bind_vals.iter()), |r| {
        let att_raw: String = r.get(21)?;
        let attachments: Value = serde_json::from_str(&att_raw).unwrap_or_else(|_| json!([]));
        let triage_raw: String = r.get(22)?;
        let triage_state: Value = serde_json::from_str(&triage_raw).unwrap_or_else(|_| json!({}));
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "accountId": r.get::<_, String>(1)?,
            "accountEmail": r.get::<_, Option<String>>(2)?.unwrap_or_default(),
            "accountName": r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            "accountColor": r.get::<_, Option<String>>(4)?.unwrap_or_else(|| "#2563eb".into()),
            "accountProvider": r.get::<_, Option<String>>(5)?.unwrap_or_else(|| "custom".into()),
            "folder": r.get::<_, String>(6)?,
            "folderRole": r.get::<_, String>(7)?,
            "uid": r.get::<_, i64>(8)?,
            "messageId": r.get::<_, String>(9)?,
            "subject": r.get::<_, String>(10)?,
            "senderName": r.get::<_, String>(11)?,
            "senderEmail": r.get::<_, String>(12)?,
            "toAddrs": r.get::<_, String>(13)?,
            "ccAddrs": r.get::<_, String>(14)?,
            "dateHeader": r.get::<_, String>(15)?,
            "sentAt": r.get::<_, String>(16)?,
            "snippet": r.get::<_, String>(17)?,
            "isRead": r.get::<_, i64>(18)? != 0,
            "isStarred": r.get::<_, i64>(19)? != 0,
            "hasAttachments": r.get::<_, i64>(20)? != 0,
            "attachments": attachments,
            "triageState": triage_state,
        }))
    }) {
        Ok(r) => r,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("读取邮件列表失败: {e}")).into_response(),
    };

    let mut messages = Vec::new();
    for item in rows.flatten() {
        messages.push(item);
    }
    Json(json!({ "messages": messages })).into_response()
}

/// GET /v1/mail/messages/{id} — 获取单封邮件完整详情（含 HTML、纯文本正文及学术智能洞察）
pub async fn messages_get(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let raw_row = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };

        conn.query_row(
            "SELECT m.id, m.account_id, a.email, a.display_name, a.color, a.provider,
                    m.folder, m.folder_role, m.uid, m.message_id, m.subject,
                    m.sender_name, m.sender_email, m.to_addrs, m.cc_addrs,
                    m.date_header, m.sent_at, m.snippet, m.body_text, m.body_html,
                    m.is_read, m.is_starred, m.has_attachments, m.attachments_json,
                    COALESCE(m.triage_state_json, '{}')
             FROM mail_messages m
             LEFT JOIN mail_accounts a ON a.id = m.account_id
             WHERE m.id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(4)?.unwrap_or_else(|| "#2563eb".into()),
                    r.get::<_, Option<String>>(5)?.unwrap_or_else(|| "custom".into()),
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, i64>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, String>(13)?,
                    r.get::<_, String>(14)?,
                    r.get::<_, String>(15)?,
                    r.get::<_, String>(16)?,
                    r.get::<_, String>(17)?,
                    r.get::<_, String>(18)?,
                    r.get::<_, String>(19)?,
                    r.get::<_, i64>(20)? != 0,
                    r.get::<_, i64>(21)? != 0,
                    r.get::<_, i64>(22)? != 0,
                    r.get::<_, String>(23)?,
                    r.get::<_, String>(24)?,
                ))
            },
        )
        .optional()
    };

    match raw_row {
        Ok(Some((
            msg_id,
            account_id,
            account_email,
            account_name,
            account_color,
            account_provider,
            folder,
            folder_role,
            uid,
            message_id,
            subject,
            sender_name,
            sender_email,
            to_addrs,
            cc_addrs,
            date_header,
            sent_at,
            snippet,
            body_text,
            body_html,
            is_read,
            is_starred,
            has_attachments,
            att_raw,
            triage_raw,
        ))) => {
            let att_metas: Vec<MailAttachmentMeta> =
                serde_json::from_str(&att_raw).unwrap_or_default();
            let attachments: Value =
                serde_json::to_value(&att_metas).unwrap_or_else(|_| json!([]));
            let triage_state: Value =
                serde_json::from_str(&triage_raw).unwrap_or_else(|_| json!({}));
            let insights = analyze_academic_mail(
                &msg_id,
                &subject,
                &sender_name,
                &sender_email,
                &body_text,
                &body_html,
                &att_metas,
            );
            Json(json!({
                "message": {
                    "id": msg_id,
                    "accountId": account_id,
                    "accountEmail": account_email,
                    "accountName": account_name,
                    "accountColor": account_color,
                    "accountProvider": account_provider,
                    "folder": folder,
                    "folderRole": folder_role,
                    "uid": uid,
                    "messageId": message_id,
                    "subject": subject,
                    "senderName": sender_name,
                    "senderEmail": sender_email,
                    "toAddrs": to_addrs,
                    "ccAddrs": cc_addrs,
                    "dateHeader": date_header,
                    "sentAt": sent_at,
                    "snippet": snippet,
                    "bodyText": body_text,
                    "bodyHtml": body_html,
                    "isRead": is_read,
                    "isStarred": is_starred,
                    "hasAttachments": has_attachments,
                    "attachments": attachments,
                    "triageState": triage_state,
                    "insights": insights,
                }
            }))
            .into_response()
        }
        Ok(None) => api_err(StatusCode::NOT_FOUND, "未找到该邮件").into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("查询邮件详情失败: {e}")).into_response(),
    }
}

/// GET /v1/mail/messages/{id}/insights — 获取邮件学术识别结果（arXiv 论文列表 / 审稿意见拆解 / PDF 附件 / 建议待办）
pub async fn message_insights_get(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let row = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        conn.query_row(
            "SELECT subject, sender_name, sender_email, body_text, body_html, attachments_json, COALESCE(triage_state_json, '{}')
             FROM mail_messages WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            },
        )
        .optional()
    };

    let (subject, sender_name, sender_email, body_text, body_html, att_raw, triage_raw) = match row {
        Ok(Some(v)) => v,
        Ok(None) => return api_err(StatusCode::NOT_FOUND, "未找到该邮件").into_response(),
        Err(e) => {
            return api_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("读取邮件失败: {e}"),
            )
            .into_response()
        }
    };
    let att_metas: Vec<MailAttachmentMeta> = serde_json::from_str(&att_raw).unwrap_or_default();
    let triage_state: Value = serde_json::from_str(&triage_raw).unwrap_or_else(|_| json!({}));
    let insights = analyze_academic_mail(
        &id,
        &subject,
        &sender_name,
        &sender_email,
        &body_text,
        &body_html,
        &att_metas,
    );
    Json(json!({
        "ok": true,
        "messageId": id,
        "insights": insights,
        "triageState": triage_state,
    }))
    .into_response()
}

/// GET /v1/mail/messages/{id}/attachments/{idx} — 下载或预览邮件附件（优先本地缓存，未缓存则实时走 IMAP 拉取并落盘）
pub async fn message_attachment_get(
    State(state): State<Arc<AppState>>,
    Path((id, idx)): Path<(String, usize)>,
) -> Response {
    let row = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        conn.query_row(
            "SELECT account_id, folder, uid, attachments_json FROM mail_messages WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            },
        )
        .optional()
    };

    let (account_id, folder, uid, att_raw) = match row {
        Ok(Some(v)) => v,
        Ok(None) => return api_err(StatusCode::NOT_FOUND, "未找到该邮件").into_response(),
        Err(e) => {
            return api_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("读取邮件附件元数据失败: {e}"),
            )
            .into_response()
        }
    };
    let att_metas: Vec<MailAttachmentMeta> = serde_json::from_str(&att_raw).unwrap_or_default();

    let (meta, bytes) = match ensure_message_attachment_bytes(
        &state,
        &id,
        &account_id,
        &folder,
        uid,
        &att_metas,
        idx,
    )
    .await
    {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };

    let mut headers = HeaderMap::new();
    let ct = if meta.content_type.trim().is_empty() {
        "application/octet-stream"
    } else {
        meta.content_type.trim()
    };
    if let Ok(hv) = HeaderValue::from_str(ct) {
        headers.insert(header::CONTENT_TYPE, hv);
    }
    let ascii_fallback: String = meta
        .filename
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect();
    let cd = format!(
        "attachment; filename=\"{}\"",
        if ascii_fallback.is_empty() { "attachment.bin" } else { &ascii_fallback }
    );
    if let Ok(hv) = HeaderValue::from_str(&cd) {
        headers.insert(header::CONTENT_DISPOSITION, hv);
    }
    (StatusCode::OK, headers, Body::from(bytes)).into_response()
}

/// 内部可复用：一键把邮件中的 PDF/EPUB 附件或 arXiv 论文链接导入 ReadX 文献库
pub(crate) async fn import_mail_items_internal(
    state: &AppState,
    id: &str,
    req: MailImportLibraryPayload,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let row = {
        let conn = state
            .db_lock()
            .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        conn.query_row(
            "SELECT account_id, folder, uid, subject, sender_name, sender_email, body_text, body_html, attachments_json
             FROM mail_messages WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                ))
            },
        )
        .optional()
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("查询邮件失败: {e}")))?
    };

    let Some((
        account_id,
        folder,
        uid,
        subject,
        sender_name,
        sender_email,
        body_text,
        body_html,
        att_raw,
    )) = row
    else {
        return Err(api_err(StatusCode::NOT_FOUND, "未找到该邮件"));
    };

    let att_metas: Vec<MailAttachmentMeta> = serde_json::from_str(&att_raw).unwrap_or_default();
    let insights = analyze_academic_mail(
        id,
        &subject,
        &sender_name,
        &sender_email,
        &body_text,
        &body_html,
        &att_metas,
    );

    let explicit_filter = req.attachment_index.is_some()
        || req.attachment_indices.as_ref().is_some_and(|v| !v.is_empty())
        || req.all_pdf == Some(true)
        || req.arxiv_ids.as_ref().is_some_and(|v| !v.is_empty())
        || req.urls.as_ref().is_some_and(|v| !v.is_empty());

    let mut target_att_indices: Vec<usize> = Vec::new();
    if let Some(idx) = req.attachment_index {
        target_att_indices.push(idx);
    }
    if let Some(ref list) = req.attachment_indices {
        for &idx in list {
            if !target_att_indices.contains(&idx) {
                target_att_indices.push(idx);
            }
        }
    }
    if req.all_pdf == Some(true) || !explicit_filter {
        for item in &insights.pdf_attachments {
            if let Some(idx) = item.get("index").and_then(|v| v.as_u64()) {
                let u = idx as usize;
                if !target_att_indices.contains(&u) {
                    target_att_indices.push(u);
                }
            }
        }
    }

    let mut imported_docs: Vec<Value> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for idx in target_att_indices {
        match ensure_message_attachment_bytes(
            state,
            id,
            &account_id,
            &folder,
            uid,
            &att_metas,
            idx,
        )
        .await
        {
            Ok((meta, bytes)) => {
                let hint = json!({
                    "source": format!("mail:{id}"),
                    "venue": "",
                });
                let res = crate::routes::documents::import_bytes_into_library(
                    state,
                    &meta.filename,
                    &bytes,
                    Some(&hint),
                );
                if let Some(err) = res.get("error").and_then(|v| v.as_str()) {
                    errors.push(format!("{}: {}", meta.filename, err));
                } else {
                    imported_docs.push(res);
                }
            }
            Err((_, Json(v))) => {
                let msg = v
                    .get("error")
                    .and_then(|e| e.as_str())
                    .unwrap_or("拉取附件失败");
                errors.push(msg.to_string());
            }
        }
    }

    // 导入选定或自动识别出的 arXiv 论文
    let mut arxiv_targets: Vec<(String, String, Vec<String>)> = Vec::new();
    if let Some(ref ids) = req.arxiv_ids {
        for raw_id in ids {
            let trimmed = raw_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            let matched = insights
                .arxiv_papers
                .iter()
                .find(|p| p.arxiv_id.eq_ignore_ascii_case(trimmed) || p.arxiv_id.starts_with(trimmed));
            if let Some(p) = matched {
                arxiv_targets.push((p.arxiv_id.clone(), p.title.clone(), p.authors.clone()));
            } else {
                arxiv_targets.push((trimmed.to_string(), String::new(), Vec::new()));
            }
        }
    } else if !explicit_filter && imported_docs.is_empty() {
        for p in insights.arxiv_papers.iter().take(5) {
            arxiv_targets.push((p.arxiv_id.clone(), p.title.clone(), p.authors.clone()));
        }
    }

    for (aid, title_hint, authors_hint) in arxiv_targets {
        match crate::routes::external::import_url_into_library(state, &aid, &title_hint, &authors_hint).await {
            Ok(doc_val) => imported_docs.push(doc_val),
            Err(e) => errors.push(format!("arXiv:{aid}: {e}")),
        }
    }

    if let Some(ref urls) = req.urls {
        for u in urls {
            let trimmed = u.trim();
            if trimmed.is_empty() {
                continue;
            }
            match crate::routes::external::import_url_into_library(state, trimmed, "", &[]).await {
                Ok(doc_val) => imported_docs.push(doc_val),
                Err(e) => errors.push(format!("{trimmed}: {e}")),
            }
        }
    }

    if imported_docs.is_empty() && !errors.is_empty() {
        return Err(api_err(StatusCode::BAD_GATEWAY, errors.join("；")));
    }
    if imported_docs.is_empty() {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "该邮件中未检测到可导入的 PDF/EPUB 附件或 arXiv 论文链接",
        ));
    }

    update_message_triage_patch(
        state,
        id,
        json!({
            "importedToLibrary": true,
            "importedCount": imported_docs.len(),
            "lastImportedAt": now_iso(),
        }),
    );

    Ok(json!({
        "ok": true,
        "messageId": id,
        "importedCount": imported_docs.len(),
        "imported": imported_docs,
        "errors": errors,
    }))
}

/// POST /v1/mail/messages/{id}/import-library — 一键将邮件 PDF/EPUB 附件或 arXiv 论文导入 ReadX 文献库
pub async fn message_import_library_post(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Option<Json<MailImportLibraryPayload>>,
) -> impl IntoResponse {
    let req = body.map(|b| b.0).unwrap_or_default();
    match import_mail_items_internal(&state, &id, req).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_response(),
    }
}

/// 内部可复用：一键把邮件（arXiv 推送 / 审稿意见 / 普通学术邮件）转为研究工作台待办与截止日
pub(crate) fn convert_mail_to_workbench_internal(
    state: &AppState,
    id: &str,
    req: MailToWorkbenchPayload,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let row = {
        let conn = state
            .db_lock()
            .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        conn.query_row(
            "SELECT subject, sender_name, sender_email, body_text, body_html, attachments_json
             FROM mail_messages WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("查询邮件失败: {e}")))?
    };

    let Some((subject, sender_name, sender_email, body_text, body_html, att_raw)) = row else {
        return Err(api_err(StatusCode::NOT_FOUND, "未找到该邮件"));
    };
    let att_metas: Vec<MailAttachmentMeta> = serde_json::from_str(&att_raw).unwrap_or_default();
    let insights = analyze_academic_mail(
        id,
        &subject,
        &sender_name,
        &sender_email,
        &body_text,
        &body_html,
        &att_metas,
    );

    let todos_to_add: Vec<SuggestedMailTodo> = if let Some(custom_title) = req
        .custom_title
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        vec![SuggestedMailTodo {
            id: format!("mail-todo-{id}-custom-{}", Uuid::new_v4().simple()),
            title: custom_title.to_string(),
            priority: req.priority.clone().unwrap_or_else(|| "medium".into()),
            due: req
                .due
                .clone()
                .unwrap_or_else(|| insights.inferred_due_date.clone()),
            notes: format!("来源邮件：{subject}"),
            kind: insights.category.clone(),
        }]
    } else if let Some(explicit) = req.todos.filter(|v| !v.is_empty()) {
        explicit
    } else {
        insights.suggested_todos.clone()
    };

    let deadline_opt = if req.include_deadline.unwrap_or(true)
        && !insights.inferred_due_date.is_empty()
        && (insights.is_peer_review || insights.category == "deadline_notice")
    {
        let label = if insights.is_peer_review {
            if insights.review_venue.is_empty() {
                format!("审稿返修截止：{subject}")
            } else {
                format!("{} 返修截止：{}", insights.review_venue, subject)
            }
        } else {
            format!("邮件截止：{subject}")
        };
        Some((
            format!("mail-ddl-{id}"),
            label,
            insights.inferred_due_date.clone(),
            if insights.is_peer_review { "审稿返修" } else { "邮件日程" }.to_string(),
        ))
    } else {
        None
    };

    let mut result = crate::personal_agent::append_workbench_items_from_mail(
        state,
        &todos_to_add,
        deadline_opt,
        &format!("mail:{id}"),
    )
    .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, e))?;

    if insights.is_peer_review {
        if let Some(updated_paper) = crate::personal_agent::sync_mail_decision_to_academic_papers(
            state,
            &subject,
            &body_text,
            &insights.review_venue,
        ) {
            if let Some(obj) = result.as_object_mut() {
                obj.insert("updatedAcademicPaper".into(), updated_paper);
            }
        }
    }

    update_message_triage_patch(
        state,
        id,
        json!({
            "convertedToWorkbench": true,
            "convertedTodoCount": todos_to_add.len(),
            "convertedAt": now_iso(),
        }),
    );

    Ok(result)
}

/// POST /v1/mail/messages/{id}/to-workbench — 一键将邮件转入研究工作台待办与截止日倒计时
pub async fn message_to_workbench_post(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    body: Option<Json<MailToWorkbenchPayload>>,
) -> impl IntoResponse {
    let req = body.map(|b| b.0).unwrap_or_default();
    match convert_mail_to_workbench_internal(&state, &id, req) {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_response(),
    }
}

/// PATCH /v1/mail/messages/{id} — 更新已读/星标状态，并尽力同步到远端 IMAP
pub async fn messages_patch(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(payload): Json<MessagePatchPayload>,
) -> impl IntoResponse {
    let meta: Option<(String, String, i64, bool, bool)> = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        conn.query_row(
            "SELECT account_id, folder, uid, is_read, is_starred FROM mail_messages WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)? != 0,
                    r.get::<_, i64>(4)? != 0,
                ))
            },
        )
        .optional()
        .unwrap_or(None)
    };

    let Some((account_id, folder, uid, cur_read, cur_starred)) = meta else {
        return api_err(StatusCode::NOT_FOUND, "未找到该邮件").into_response();
    };

    let next_read = payload.is_read.unwrap_or(cur_read);
    let next_starred = payload.is_starred.unwrap_or(cur_starred);
    let now = now_iso();

    {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        if let Err(e) = conn.execute(
            "UPDATE mail_messages SET is_read = ?1, is_starred = ?2, updated_at = ?3 WHERE id = ?4",
            params![
                if next_read { 1 } else { 0 },
                if next_starred { 1 } else { 0 },
                now,
                id
            ],
        ) {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("更新邮件状态失败: {e}")).into_response();
        }
    }

    let should_sync_remote = payload.sync_remote.unwrap_or(true) && uid > 0;
    if should_sync_remote {
        let st = state.clone();
        let is_read_opt = payload.is_read;
        let is_starred_opt = payload.is_starred;
        tokio::spawn(async move {
            if let Ok((cfg, _)) = load_ready_account_config(&st, &account_id).await {
                let _ = sync_message_flag_remote(&cfg, &folder, uid, is_read_opt, is_starred_opt).await;
            }
        });
    }

    Json(json!({
        "ok": true,
        "id": id,
        "isRead": next_read,
        "isStarred": next_starred,
        "remoteSynced": should_sync_remote,
    }))
    .into_response()
}

/// DELETE /v1/mail/messages/{id} — 删除本地缓存邮件（可选同步删除远端 IMAP 邮件）
pub async fn messages_delete(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<DeleteMessageQuery>,
) -> impl IntoResponse {
    let meta: Option<(String, String, i64)> = {
        let conn = match state.db_lock() {
            Ok(c) => c,
            Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        };
        conn.query_row(
            "SELECT account_id, folder, uid FROM mail_messages WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .unwrap_or(None)
    };

    let Some((account_id, folder, uid)) = meta else {
        return api_err(StatusCode::NOT_FOUND, "未找到该邮件").into_response();
    };

    let mut remote_deleted = false;
    if q.remote == Some(true) && uid > 0 {
        if let Ok((cfg, _)) = load_ready_account_config(&state, &account_id).await {
            if delete_message_remote(&cfg, &folder, uid).await.is_ok() {
                remote_deleted = true;
            }
        }
    }

    let _ = std::fs::remove_dir_all(message_attachment_dir(&state, &id));

    let conn = match state.db_lock() {
        Ok(c) => c,
        Err(e) => return api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let _ = conn.execute("DELETE FROM mail_messages WHERE id = ?1", params![id]);
    Json(json!({
        "ok": true,
        "deletedId": id,
        "remoteDeleted": remote_deleted,
    }))
    .into_response()
}

/// 内部可复用：通过指定邮箱 SMTP 发送邮件并写入本地「已发送」
pub(crate) async fn send_mail_internal(
    state: &AppState,
    payload: SendMailPayload,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let (cfg, signature) = load_ready_account_config(state, &payload.account_id).await?;

    let to_clean: Vec<String> = payload
        .to
        .into_iter()
        .flat_map(|s| s.split([',', ';', '，', '；']).map(|x| x.trim().to_string()).collect::<Vec<_>>())
        .filter(|s| !extract_bare_email(s).is_empty())
        .collect();
    let cc_clean: Vec<String> = payload
        .cc
        .into_iter()
        .flat_map(|s| s.split([',', ';', '，', '；']).map(|x| x.trim().to_string()).collect::<Vec<_>>())
        .filter(|s| !extract_bare_email(s).is_empty())
        .collect();
    let bcc_clean: Vec<String> = payload
        .bcc
        .into_iter()
        .flat_map(|s| s.split([',', ';', '，', '；']).map(|x| x.trim().to_string()).collect::<Vec<_>>())
        .filter(|s| !extract_bare_email(s).is_empty())
        .collect();

    if to_clean.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "请至少填写一位收件人邮箱地址"));
    }

    let mut body_text = payload.body_text;
    if !signature.trim().is_empty() && !body_text.contains(signature.trim()) {
        if !body_text.ends_with('\n') && !body_text.is_empty() {
            body_text.push('\n');
        }
        body_text.push_str("\n-- \n");
        body_text.push_str(signature.trim());
    }

    let outgoing = OutgoingMail {
        from_name: cfg.display_name.clone(),
        from_email: cfg.email.clone(),
        to: to_clean.clone(),
        cc: cc_clean.clone(),
        bcc: bcc_clean,
        subject: if payload.subject.trim().is_empty() {
            "(无主题)".to_string()
        } else {
            payload.subject.trim().to_string()
        },
        body_text: body_text.clone(),
        body_html: payload.body_html.clone(),
        in_reply_to: payload.in_reply_to.clone(),
        references: payload.references.clone(),
    };

    let sent_msg_id = send_mail(&cfg, &outgoing)
        .await
        .map_err(|e| api_err(StatusCode::BAD_GATEWAY, format!("发送邮件失败: {e:#}")))?;

    let local_id = format!("mail-msg-{}", Uuid::new_v4().simple());
    let now = now_iso();
    let snippet: String = body_text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(160)
        .collect();
    if let Ok(conn) = state.db_lock() {
        let _ = conn.execute(
            "INSERT INTO mail_messages(
                id, account_id, folder, folder_role, uid, message_id, subject,
                sender_name, sender_email, to_addrs, cc_addrs, date_header, sent_at,
                snippet, body_text, body_html, is_read, is_starred, has_attachments,
                attachments_json, created_at, updated_at
             ) VALUES(?1, ?2, 'Sent', 'sent', 0, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10, ?11, ?12, 1, 0, 0, '[]', ?9, ?9)",
            params![
                local_id,
                payload.account_id,
                sent_msg_id,
                outgoing.subject,
                cfg.display_name,
                cfg.email,
                to_clean.join(", "),
                cc_clean.join(", "),
                now,
                snippet,
                body_text,
                payload.body_html.unwrap_or_default(),
            ],
        );
    }

    Ok(json!({
        "ok": true,
        "id": local_id,
        "messageId": sent_msg_id,
        "sentAt": now,
    }))
}

/// POST /v1/mail/send — 通过指定邮箱的 SMTP 发送邮件并记入本地「已发送」
pub async fn send_message(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<SendMailPayload>,
) -> impl IntoResponse {
    match send_mail_internal(&state, payload).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => err.into_response(),
    }
}
