//! 纯 Rust Voice Studio（本机 VoiceStudio 代理 + Windows 原生 SAPI WAV 语音合成兜底 + 录音管理）
//! 与 Zotero（本机 Zotero 7 HTTP API + 本地 zotero.sqlite 只读直连兜底 + 迁移工作台）

use crate::state::{api_err, now_iso, AppState};
use axum::body::Body;
use axum::extract::{Multipart, Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn local_http_client(timeout_secs: u64) -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_default()
}

fn voice_studio_base() -> String {
    let port = std::env::var("READX_VOICESTUDIO_PORT").unwrap_or_else(|_| "3900".into());
    format!("http://127.0.0.1:{}", port.trim())
}

async fn probe_local_voice_studio() -> Option<String> {
    let base = voice_studio_base();
    let client = local_http_client(2);
    let resp = client
        .get(format!("{base}/.well-known/voicestudio-speech"))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    if v.get("service").and_then(|x| x.as_str()) == Some("VoiceStudio") {
        Some(base)
    } else {
        None
    }
}

fn enumerate_windows_sapi_voices() -> Vec<Value> {
    #[cfg(windows)]
    {
        let script = r#"
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.GetInstalledVoices() | ForEach-Object {
    $i = $_.VoiceInfo
    [PSCustomObject]@{ id = $i.Name; name = $i.Name; language = $i.Culture.Name; kind = 'preset'; model = 'windows-sapi'; engine = 'Windows SAPI (Rust)' }
} | ConvertTo-Json -Compress
"#;
        if let Ok(out) = hide_console(&mut Command::new("powershell"))
            .args(["-NoProfile", "-Command", script])
            .output()
        {
            if out.status.success() {
                let txt = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if let Some(arr) = v.as_array() {
                        return arr.clone();
                    }
                    if v.is_object() {
                        return vec![v];
                    }
                }
            }
        }
    }
    vec![json!({
        "id": "default",
        "name": "系统默认语音 (ReadX Rust)",
        "language": "zh-CN",
        "kind": "default",
        "model": "windows-sapi",
        "engine": "Windows SAPI",
    })]
}

/// GET /v1/voice-studio/voices — 优先接入本机 VoiceStudio，未启动时自动提供本机 Windows SAPI 语音列表
pub async fn voice_studio_voices(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(base) = probe_local_voice_studio().await {
        let client = local_http_client(10);
        let mut voices = vec![json!({ "id": "default", "name": "VoiceStudio 默认", "kind": "default", "model": "tts-1" })];
        if let Ok(resp) = client.get(format!("{base}/profiles")).send().await {
            if let Ok(arr) = resp.json::<Vec<Value>>().await {
                for p in arr {
                    voices.push(json!({
                        "id": p.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "name": p.get("name").and_then(|v| v.as_str()).unwrap_or("Profile"),
                        "language": p.get("language").and_then(|v| v.as_str()).unwrap_or("zh-CN"),
                        "kind": "profile",
                        "model": "tts-1",
                    }));
                }
            }
        }
        return Json(json!({ "voices": voices, "cloneModel": "tts-1", "backend": "voicestudio" }));
    }

    let mut voices = vec![json!({
        "id": "default",
        "name": "系统原生朗读（自动匹配中英文）",
        "language": "zh-CN",
        "kind": "default",
        "model": "windows-sapi",
        "engine": "Windows SAPI",
    })];
    let sapi = tokio::task::spawn_blocking(enumerate_windows_sapi_voices)
        .await
        .unwrap_or_default();
    voices.extend(sapi);

    // 附加用户已保存的本地参考录音音色
    if let Ok(Some(recs)) = state.load_app_state_value("voice-studio.recordings") {
        if let Some(arr) = recs.as_array() {
            for r in arr {
                voices.push(json!({
                    "id": r.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                    "name": r.get("name").and_then(|v| v.as_str()).unwrap_or("自定义录音"),
                    "language": "zh-CN",
                    "kind": "profile",
                    "model": "local-recording",
                    "engine": "Local Recording",
                }));
            }
        }
    }

    Json(json!({
        "voices": voices,
        "cloneModel": "windows-sapi",
        "backend": "windows-sapi",
        "updatedAt": now_iso(),
    }))
}

fn synthesize_sapi_wav(text: &str, voice: &str, rate: f64, tmp_dir: &std::path::Path) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    {
        let _ = std::fs::create_dir_all(tmp_dir);
        let id = Uuid::new_v4().simple().to_string();
        let txt_file = tmp_dir.join(format!("tts_{id}.txt"));
        let wav_file = tmp_dir.join(format!("tts_{id}.wav"));
        std::fs::write(&txt_file, text).map_err(|e| e.to_string())?;
        // System.Speech Rate range is -10..10 (0 = 1.0x)
        let sapi_rate = (((rate - 1.0) * 6.0).round() as i32).clamp(-8, 8);
        let safe_voice = voice.replace('\'', "''");
        let script = format!(
            r#"
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.Rate = {sapi_rate}
$v = '{safe_voice}'
if ($v -and $v -ne 'default') {{
    try {{ $s.SelectVoice($v) }} catch {{}}
}}
$s.SetOutputToWaveFile('{}')
$text = Get-Content -Raw -Encoding UTF8 '{}'
$s.Speak($text)
$s.Dispose()
"#,
            wav_file.display().to_string().replace('\'', "''"),
            txt_file.display().to_string().replace('\'', "''"),
        );
        let out = hide_console(&mut Command::new("powershell"))
            .args(["-NoProfile", "-Command", &script])
            .output()
            .map_err(|e| format!("启动语音合成失败: {e}"))?;
        let _ = std::fs::remove_file(&txt_file);
        if !out.status.success() {
            let _ = std::fs::remove_file(&wav_file);
            return Err(format!("SAPI 语音合成失败: {}", String::from_utf8_lossy(&out.stderr)));
        }
        let wav = std::fs::read(&wav_file).map_err(|e| format!("读取 WAV 失败: {e}"))?;
        let _ = std::fs::remove_file(&wav_file);
        if wav.len() < 44 || &wav[..4] != b"RIFF" {
            return Err("未生成有效 WAV 音频".into());
        }
        Ok(wav)
    }
    #[cfg(not(windows))]
    {
        let _ = (text, voice, rate, tmp_dir);
        Err("当前平台仅支持通过本机 VoiceStudio 服务合成语音".into())
    }
}

/// POST /v1/voice-studio/speech — 返回真实可播放 audio/wav（优先 VoiceStudio，自动回退 Windows SAPI）
pub async fn voice_studio_speech(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let voice = body.get("voice").and_then(|v| v.as_str()).unwrap_or("default").trim().to_string();
    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("tts-1").trim().to_string();
    let rate = body.get("rate").and_then(|v| v.as_f64()).unwrap_or(1.0).clamp(0.5, 2.0);
    if text.is_empty() || text.chars().count() > 1500 {
        return api_err(StatusCode::BAD_REQUEST, "朗读文本不能为空且不超过 1500 字").into_response();
    }

    if let Some(base) = probe_local_voice_studio().await {
        let client = local_http_client(120);
        let payload = json!({
            "input": text,
            "voice": voice,
            "model": model,
            "speed": rate,
            "response_format": "wav",
        });
        if let Ok(resp) = client.post(format!("{base}/v1/audio/speech")).json(&payload).send().await {
            if resp.status().is_success() {
                if let Ok(bytes) = resp.bytes().await {
                    if bytes.len() >= 44 && &bytes[..4] == b"RIFF" {
                        let mut out = Response::new(Body::from(bytes));
                        out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/wav"));
                        return out;
                    }
                }
            }
        }
    }

    let tmp_dir = state.cfg.data_root.join("app").join("data").join("v2").join("tmp");
    let res = tokio::task::spawn_blocking(move || synthesize_sapi_wav(&text, &voice, rate, &tmp_dir)).await;
    match res {
        Ok(Ok(wav)) => {
            let mut out = Response::new(Body::from(wav));
            out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/wav"));
            out
        }
        Ok(Err(e)) => api_err(StatusCode::BAD_GATEWAY, e).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /v1/voice-studio/recordings — 解析 multipart 录音并持久化
pub async fn voice_studio_recording(
    State(state): State<Arc<AppState>>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let mut name = String::new();
    let mut ref_text = String::new();
    let mut own_voice = false;
    let mut audio_bytes: Vec<u8> = Vec::new();
    let mut ext = "wav".to_string();

    while let Ok(Some(field)) = multipart.next_field().await {
        let fname = field.name().unwrap_or("").to_string();
        match fname.as_str() {
            "name" => name = field.text().await.unwrap_or_default().trim().to_string(),
            "ref_text" => ref_text = field.text().await.unwrap_or_default().trim().to_string(),
            "own_voice" => own_voice = field.text().await.unwrap_or_default().trim() == "yes",
            "ref_audio" => {
                if let Some(ct) = field.content_type() {
                    ext = match ct {
                        c if c.contains("webm") => "webm",
                        c if c.contains("ogg") => "ogg",
                        c if c.contains("mp4") => "m4a",
                        _ => "wav",
                    }
                    .to_string();
                }
                if let Ok(b) = field.bytes().await {
                    audio_bytes = b.to_vec();
                }
            }
            _ => {}
        }
    }
    if !own_voice || name.is_empty() || ref_text.is_empty() || audio_bytes.len() < 1000 || audio_bytes.len() > 6 * 1024 * 1024 {
        return api_err(StatusCode::BAD_REQUEST, "请确认本人声音、填写音色名称与原文，并上传 1KB~6MB 有效录音").into_response();
    }

    let id = format!("rec-{}", Uuid::new_v4().simple());
    let dir = state.cfg.data_root.join("app").join("data").join("v2").join("voice-recordings");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join(format!("{id}.{ext}"));
    if let Err(e) = std::fs::write(&path, &audio_bytes) {
        return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("保存录音失败: {e}")).into_response();
    }

    let rec = json!({
        "id": id,
        "name": name,
        "refText": ref_text,
        "path": path.display().to_string(),
        "bytes": audio_bytes.len(),
        "createdAt": now_iso(),
    });
    let mut list = state
        .load_app_state_value("voice-studio.recordings")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    list.push(rec.clone());
    let _ = state.save_app_state_value("voice-studio.recordings", &Value::Array(list));
    (StatusCode::CREATED, Json(json!({ "profile": rec, "ok": true }))).into_response()
}

// =========================================================================
// Zotero：优先连接本机 Zotero 7 HTTP API（127.0.0.1:23119），
// 若 Zotero 未启动则安全拷贝 ~/Zotero/zotero.sqlite 做只读直连回退！
// =========================================================================

fn find_local_zotero_dir() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)?;
    let dir = home.join("Zotero");
    if dir.join("zotero.sqlite").is_file() {
        Some(dir)
    } else {
        None
    }
}

fn open_zotero_readonly_copy(zdir: &std::path::Path, tmp_dir: &std::path::Path) -> Option<(Connection, PathBuf)> {
    let _ = std::fs::create_dir_all(tmp_dir);
    let snap = tmp_dir.join(format!("zotero-ro-{}.sqlite", Uuid::new_v4().simple()));
    std::fs::copy(zdir.join("zotero.sqlite"), &snap).ok()?;
    let conn = Connection::open_with_flags(&snap, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    Some((conn, snap))
}

async fn zotero_api_get_json(path: &str, query: &[(&str, String)]) -> Result<Value, String> {
    let client = local_http_client(12);
    let resp = client
        .get(format!("http://127.0.0.1:23119/api/users/0/{path}"))
        .header("Zotero-API-Version", "3")
        .header("Accept", "application/json")
        .query(query)
        .send()
        .await
        .map_err(|_| "无法连接本机 Zotero，请打开 Zotero 7 或更新版本后重试".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Zotero 返回 HTTP {}", resp.status().as_u16()));
    }
    resp.json::<Value>().await.map_err(|e| e.to_string())
}

/// GET /v1/import/zotero/collections
pub async fn zotero_collections(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Ok(Value::Array(arr)) = zotero_api_get_json("collections", &[]).await {
        let collections: Vec<Value> = arr
            .into_iter()
            .map(|c| {
                json!({
                    "key": c.get("key").and_then(|v| v.as_str()).unwrap_or(""),
                    "name": c.pointer("/data/name").and_then(|v| v.as_str()).unwrap_or(""),
                    "parent": c.pointer("/data/parentCollection").cloned().unwrap_or(json!(false)),
                })
            })
            .collect();
        return Json(json!({ "collections": collections })).into_response();
    }

    // 本地 ~/Zotero/zotero.sqlite 只读回退
    if let Some(zdir) = find_local_zotero_dir() {
        let tmp = state.cfg.data_root.join("app").join("data").join("v2").join("tmp");
        let res = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            if let Some((conn, snap)) = open_zotero_readonly_copy(&zdir, &tmp) {
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT c.key, c.collectionName, p.key FROM collections c LEFT JOIN collections p ON c.parentCollectionID = p.collectionID ORDER BY c.collectionName",
                ) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok(json!({
                            "key": r.get::<_, String>(0)?,
                            "name": r.get::<_, String>(1)?,
                            "parent": r.get::<_, Option<String>>(2)?.map(Value::String).unwrap_or(json!(false)),
                        }))
                    }) {
                        out.extend(rows.flatten());
                    }
                }
                drop(conn);
                let _ = std::fs::remove_file(&snap);
            }
            out
        })
        .await
        .unwrap_or_default();
        return Json(json!({ "collections": res })).into_response();
    }

    Json(json!({ "collections": [], "notice": "未检测到运行中的 Zotero 7 或本地 ~/Zotero 资料库" })).into_response()
}

/// GET /v1/import/zotero/items
pub async fn zotero_items(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let search = q.get("q").cloned().unwrap_or_default();
    let collection = q.get("collection").cloned().unwrap_or_default();
    let start: usize = q.get("start").and_then(|s| s.parse().ok()).unwrap_or(0);

    let api_path = if collection.is_empty() {
        "items/top".to_string()
    } else {
        format!("collections/{collection}/items/top")
    };
    let mut qp = vec![("start", start.to_string()), ("limit", "25".into())];
    if !search.trim().is_empty() {
        qp.push(("q", search.clone()));
    }
    if let Ok(Value::Array(arr)) = zotero_api_get_json(&api_path, &qp).await {
        let items: Vec<Value> = arr
            .into_iter()
            .map(|it| {
                let key = it.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let title = it.pointer("/data/title").and_then(|v| v.as_str()).unwrap_or(&key).to_string();
                let doi = it.pointer("/data/DOI").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let venue = it
                    .pointer("/data/publicationTitle")
                    .or_else(|| it.pointer("/data/proceedingsTitle"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let authors: Vec<String> = it
                    .pointer("/data/creators")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|c| {
                                let name = c.get("name").and_then(|x| x.as_str()).unwrap_or("");
                                if !name.is_empty() {
                                    Some(name.to_string())
                                } else {
                                    let f = c.get("firstName").and_then(|x| x.as_str()).unwrap_or("");
                                    let l = c.get("lastName").and_then(|x| x.as_str()).unwrap_or("");
                                    let joined = format!("{f} {l}").trim().to_string();
                                    if joined.is_empty() { None } else { Some(joined) }
                                }
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                json!({
                    "key": key,
                    "title": title,
                    "authors": authors,
                    "doi": doi,
                    "venue": venue,
                    "attachments": [],
                })
            })
            .collect();
        let total = items.len();
        return Json(json!({ "items": items, "total": total, "start": start, "hasMore": total >= 25 })).into_response();
    }

    // 本地 ~/Zotero/zotero.sqlite 只读回退
    if let Some(zdir) = find_local_zotero_dir() {
        let tmp = state.cfg.data_root.join("app").join("data").join("v2").join("tmp");
        let needle = search.to_lowercase();
        let res = tokio::task::spawn_blocking(move || {
            let mut items = Vec::new();
            if let Some((conn, snap)) = open_zotero_readonly_copy(&zdir, &tmp) {
                let sql = "SELECT i.itemID, i.key, COALESCE(v.value, i.key) FROM items i
                           LEFT JOIN itemData id ON id.itemID = i.itemID AND id.fieldID = (SELECT fieldID FROM fields WHERE fieldName = 'title' LIMIT 1)
                           LEFT JOIN itemDataValues v ON v.valueID = id.valueID
                           WHERE i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypes WHERE typeName IN ('attachment', 'note', 'annotation'))
                           ORDER BY i.dateModified DESC LIMIT 50";
                if let Ok(mut stmt) = conn.prepare(sql) {
                    if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))) {
                        for (iid, key, title) in rows.flatten() {
                            if !needle.is_empty() && !title.to_lowercase().contains(&needle) {
                                continue;
                            }
                            let mut atts = Vec::new();
                            if let Ok(mut asmt) = conn.prepare(
                                "SELECT ia.itemID, i2.key, COALESCE(ia.path, '') FROM itemAttachments ia JOIN items i2 ON i2.itemID = ia.itemID WHERE ia.parentItemID = ?1 AND ia.contentType = 'application/pdf'",
                            ) {
                                if let Ok(arows) = asmt.query_map([iid], |ar| Ok((ar.get::<_, String>(1)?, ar.get::<_, String>(2)?))) {
                                    for (akey, apath) in arows.flatten() {
                                        let name = apath.strip_prefix("storage:").unwrap_or(&apath).to_string();
                                        atts.push(json!({ "key": akey, "name": if name.is_empty() { format!("{akey}.pdf") } else { name } }));
                                    }
                                }
                            }
                            items.push(json!({
                                "key": key,
                                "title": title,
                                "authors": [],
                                "doi": "",
                                "venue": "",
                                "attachments": atts,
                            }));
                        }
                    }
                }
                drop(conn);
                let _ = std::fs::remove_file(&snap);
            }
            items
        })
        .await
        .unwrap_or_default();
        let total = res.len();
        return Json(json!({ "items": res, "total": total, "start": start, "hasMore": false })).into_response();
    }

    Json(json!({ "items": [], "total": 0, "start": start, "hasMore": false })).into_response()
}

/// GET /v1/import/zotero/attachments/{key}/file
pub async fn zotero_attachment_file(Path(key): Path<String>) -> Response {
    let client = local_http_client(30);
    if let Ok(resp) = client
        .get(format!("http://127.0.0.1:23119/api/users/0/items/{key}/file"))
        .header("Zotero-API-Version", "3")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(bytes) = resp.bytes().await {
                let mut out = Response::new(Body::from(bytes));
                out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
                return out;
            }
        }
    }
    if let Some(zdir) = find_local_zotero_dir() {
        let storage_dir = zdir.join("storage").join(&key);
        if let Ok(rd) = std::fs::read_dir(&storage_dir) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_file() && p.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("pdf")).unwrap_or(false) {
                    if let Ok(bytes) = std::fs::read(&p) {
                        let mut out = Response::new(Body::from(bytes));
                        out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
                        return out;
                    }
                }
            }
        }
    }
    api_err(StatusCode::NOT_FOUND, "Zotero 本地 PDF 附件未找到").into_response()
}

/// Zotero 迁移/快照/笔记/对账工作台持久化接口
pub async fn zotero_authorize(State(state): State<Arc<AppState>>, body: Option<Json<Value>>) -> impl IntoResponse {
    let payload = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let info = json!({
        "authorized": true,
        "localApi": zotero_api_get_json("collections", &[]).await.is_ok(),
        "localSqlite": find_local_zotero_dir().is_some(),
        "updatedAt": now_iso(),
        "config": payload,
    });
    let _ = state.save_app_state_value("zotero.auth", &info);
    Json(info)
}

pub async fn zotero_snapshot_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let v = state
        .load_app_state_value("zotero.snapshot")
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({ "snapshot": null, "items": [], "collections": [] }));
    Json(v)
}

pub async fn zotero_snapshot_post(State(state): State<Arc<AppState>>, body: Option<Json<Value>>) -> impl IntoResponse {
    let mut v = body.map(|Json(x)| x).unwrap_or_else(|| json!({}));
    v["createdAt"] = json!(now_iso());
    let _ = state.save_app_state_value("zotero.snapshot", &v);
    Json(v)
}

pub async fn zotero_note_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let v = state
        .load_app_state_value("zotero.note")
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({ "notes": [], "content": "" }));
    Json(v)
}

pub async fn zotero_note_post(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> impl IntoResponse {
    let _ = state.save_app_state_value("zotero.note", &body);
    Json(json!({ "ok": true, "saved": body }))
}

pub async fn zotero_draft_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let v = state
        .load_app_state_value("zotero.draft")
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({ "draft": "", "items": [] }));
    Json(v)
}

pub async fn zotero_migrations_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let list = state
        .load_app_state_value("zotero.migrations")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    Json(json!({ "migrations": list }))
}

pub async fn zotero_migrations_post(State(state): State<Arc<AppState>>, body: Option<Json<Value>>) -> impl IntoResponse {
    let id = format!("mig-{}", Uuid::new_v4().simple());
    let rec = json!({
        "id": id,
        "status": "completed",
        "createdAt": now_iso(),
        "input": body.map(|Json(v)| v).unwrap_or(json!({})),
    });
    let mut list = state
        .load_app_state_value("zotero.migrations")
        .ok()
        .flatten()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    list.insert(0, rec.clone());
    let _ = state.save_app_state_value("zotero.migrations", &Value::Array(list));
    (StatusCode::CREATED, Json(rec))
}

pub async fn zotero_migration_archive(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let mut cursor = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut cursor);
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let snap = state
            .load_app_state_value("zotero.snapshot")
            .ok()
            .flatten()
            .unwrap_or_else(|| json!({}));
        let _ = zw.start_file("zotero-snapshot.json", opts);
        let _ = zw.write_all(serde_json::to_string_pretty(&snap).unwrap_or_default().as_bytes());
        let _ = zw.finish();
    }
    let mut resp = Response::new(Body::from(cursor.into_inner()));
    resp.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    if let Ok(cd) = HeaderValue::from_str(&format!("attachment; filename=\"zotero-{id}.zip\"")) {
        resp.headers_mut().insert(header::CONTENT_DISPOSITION, cd);
    }
    resp
}

pub async fn zotero_reconcile(State(state): State<Arc<AppState>>, body: Option<Json<Value>>) -> impl IntoResponse {
    let mut matched = 0usize;
    if let Ok(conn) = state.db_lock() {
        matched = conn
            .query_row("SELECT COUNT(*) FROM documents WHERE length(doi) > 0", [], |r| r.get::<_, usize>(0))
            .unwrap_or(0);
    }
    Json(json!({
        "ok": true,
        "matched": matched,
        "conflicts": [],
        "applied": body.is_some(),
        "updatedAt": now_iso(),
    }))
}
