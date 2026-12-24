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
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use uuid::Uuid;

const VOICE_STUDIO_PROBE_TTL: Duration = Duration::from_secs(20);
const SAPI_VOICES_CACHE_TTL: Duration = Duration::from_secs(300);
const ZOTERO_OFFLINE_TTL: Duration = Duration::from_secs(10);

fn voice_studio_probe_cache() -> &'static Mutex<Option<(Instant, String, Option<String>)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, String, Option<String>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn sapi_voices_cache() -> &'static Mutex<Option<(Instant, Vec<Value>)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Vec<Value>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn zotero_offline_cache() -> &'static Mutex<Option<Instant>> {
    static CACHE: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn is_zotero_api_offline() -> bool {
    if let Ok(guard) = zotero_offline_cache().lock() {
        if let Some(at) = *guard {
            if at.elapsed() < ZOTERO_OFFLINE_TTL {
                return true;
            }
        }
    }
    false
}

fn mark_zotero_api_offline() {
    if let Ok(mut guard) = zotero_offline_cache().lock() {
        *guard = Some(Instant::now());
    }
}

fn clear_zotero_api_offline() {
    if let Ok(mut guard) = zotero_offline_cache().lock() {
        *guard = None;
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ZoteroSnapshotKey {
    source_path: PathBuf,
    db_mtime: Option<SystemTime>,
    db_len: u64,
    wal_mtime: Option<SystemTime>,
    wal_len: u64,
}

fn zotero_snapshot_cache() -> &'static Mutex<Option<(ZoteroSnapshotKey, PathBuf)>> {
    static CACHE: OnceLock<Mutex<Option<(ZoteroSnapshotKey, PathBuf)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn local_http_client(timeout_secs: u64) -> reqwest::Client {
    crate::http_client::local_client(Duration::from_secs(timeout_secs))
}

fn voice_studio_base() -> String {
    let port = std::env::var("READX_VOICESTUDIO_PORT").unwrap_or_else(|_| "3900".into());
    format!("http://127.0.0.1:{}", port.trim())
}

async fn probe_local_voice_studio() -> Option<String> {
    let base = voice_studio_base();
    if let Ok(guard) = voice_studio_probe_cache().lock() {
        if let Some((at, ref cached_base, ref result)) = *guard {
            if cached_base == &base && at.elapsed() < VOICE_STUDIO_PROBE_TTL {
                return result.clone();
            }
        }
    }

    let client = local_http_client(2);
    let probed = match client
        .get(format!("{base}/.well-known/voicestudio-speech"))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(v) if v.get("service").and_then(|x| x.as_str()) == Some("VoiceStudio") => {
                Some(base.clone())
            }
            _ => None,
        },
        _ => None,
    };

    if let Ok(mut guard) = voice_studio_probe_cache().lock() {
        *guard = Some((Instant::now(), base, probed.clone()));
    }
    probed
}

fn get_cached_sapi_voices() -> Option<Vec<Value>> {
    if let Ok(guard) = sapi_voices_cache().lock() {
        if let Some((at, ref voices)) = *guard {
            if at.elapsed() < SAPI_VOICES_CACHE_TTL {
                return Some(voices.clone());
            }
        }
    }
    None
}

fn enumerate_windows_sapi_voices() -> Vec<Value> {
    if let Some(cached) = get_cached_sapi_voices() {
        return cached;
    }

    let mut result: Option<Vec<Value>> = None;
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
                        result = Some(arr.clone());
                    } else if v.is_object() {
                        result = Some(vec![v]);
                    }
                }
            }
        }
    }
    let voices = result.unwrap_or_else(|| {
        vec![json!({
            "id": "default",
            "name": "系统默认语音 (ReadX Rust)",
            "language": "zh-CN",
            "kind": "default",
            "model": "windows-sapi",
            "engine": "Windows SAPI",
        })]
    });

    if let Ok(mut guard) = sapi_voices_cache().lock() {
        *guard = Some((Instant::now(), voices.clone()));
    }
    voices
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
    let sapi = if let Some(cached) = get_cached_sapi_voices() {
        cached
    } else {
        tokio::task::spawn_blocking(enumerate_windows_sapi_voices)
            .await
            .unwrap_or_default()
    };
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

fn is_valid_zotero_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 32 && key.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_pdf_attachment(content_type: &str, name: &str) -> bool {
    content_type.eq_ignore_ascii_case("application/pdf")
        || name.trim().to_ascii_lowercase().ends_with(".pdf")
}

fn extract_year(date_str: &str) -> Option<u32> {
    let bytes = date_str.as_bytes();
    if bytes.len() < 4 {
        return None;
    }
    for i in 0..=bytes.len() - 4 {
        if bytes[i..i + 4].iter().all(|b| b.is_ascii_digit()) {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_digit();
            let next_ok = i + 4 == bytes.len() || !bytes[i + 4].is_ascii_digit();
            if prev_ok && next_ok {
                if let Ok(s) = std::str::from_utf8(&bytes[i..i + 4]) {
                    if let Ok(y) = s.parse::<u32>() {
                        if (1900..=2100).contains(&y) {
                            return Some(y);
                        }
                    }
                }
            }
        }
    }
    None
}

fn find_custom_zotero_dir_from_profiles() -> Option<PathBuf> {
    let mut profile_roots = Vec::new();
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        profile_roots.push(home.join("Library/Application Support/Zotero"));
        profile_roots.push(home.join(".zotero/zotero"));
    }
    if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
        profile_roots.push(appdata.join("Zotero/Zotero"));
    }
    for root in profile_roots {
        let profiles_dir = root.join("Profiles");
        let Ok(rd) = std::fs::read_dir(&profiles_dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let prefs = entry.path().join("prefs.js");
            let Ok(text) = std::fs::read_to_string(&prefs) else {
                continue;
            };
            for line in text.lines() {
                if !line.contains("extensions.zotero.dataDir") {
                    continue;
                }
                if let Some(pos) = line.find("\", \"") {
                    let rest = &line[pos + 4..];
                    if let Some(end) = rest.find("\");") {
                        let raw = rest[..end].replace("\\\\", "\\").replace("\\\"", "\"");
                        let candidate = PathBuf::from(raw);
                        if candidate.join("zotero.sqlite").is_file() {
                            return Some(candidate);
                        }
                    }
                }
            }
        }
    }
    None
}

fn find_local_zotero_dir() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
    {
        let dir = home.join("Zotero");
        if dir.join("zotero.sqlite").is_file() {
            return Some(dir);
        }
    }
    find_custom_zotero_dir_from_profiles()
}

fn build_zotero_snapshot_key(zdir: &std::path::Path) -> Option<ZoteroSnapshotKey> {
    let source_path = zdir.join("zotero.sqlite");
    let db_meta = std::fs::metadata(&source_path).ok()?;
    let wal_path = zdir.join("zotero.sqlite-wal");
    let (wal_mtime, wal_len) = match std::fs::metadata(&wal_path) {
        Ok(m) => (m.modified().ok(), m.len()),
        Err(_) => (None, 0),
    };
    Some(ZoteroSnapshotKey {
        source_path,
        db_mtime: db_meta.modified().ok(),
        db_len: db_meta.len(),
        wal_mtime,
        wal_len,
    })
}

fn remove_zotero_snapshot_files(snap: &std::path::Path) {
    let _ = std::fs::remove_file(snap);
    for suffix in ["-wal", "-shm"] {
        let aux = PathBuf::from(format!("{}{}", snap.display(), suffix));
        let _ = std::fs::remove_file(&aux);
    }
}

fn open_zotero_readonly_copy(zdir: &std::path::Path, tmp_dir: &std::path::Path) -> Option<Connection> {
    let key = build_zotero_snapshot_key(zdir)?;
    let snap_path = {
        let mut guard = zotero_snapshot_cache().lock().ok()?;
        if let Some((ref cached_key, ref cached_path)) = *guard {
            if cached_key == &key && cached_path.is_file() {
                cached_path.clone()
            } else {
                let _ = std::fs::create_dir_all(tmp_dir);
                let new_snap = tmp_dir.join(format!("zotero-ro-{}.sqlite", Uuid::new_v4().simple()));
                std::fs::copy(&key.source_path, &new_snap).ok()?;
                for suffix in ["-wal", "-shm"] {
                    let src = zdir.join(format!("zotero.sqlite{suffix}"));
                    if src.is_file() {
                        let dst = PathBuf::from(format!("{}{}", new_snap.display(), suffix));
                        let _ = std::fs::copy(&src, &dst);
                    }
                }
                let old_snap = cached_path.clone();
                *guard = Some((key, new_snap.clone()));
                remove_zotero_snapshot_files(&old_snap);
                new_snap
            }
        } else {
            let _ = std::fs::create_dir_all(tmp_dir);
            let new_snap = tmp_dir.join(format!("zotero-ro-{}.sqlite", Uuid::new_v4().simple()));
            std::fs::copy(&key.source_path, &new_snap).ok()?;
            for suffix in ["-wal", "-shm"] {
                let src = zdir.join(format!("zotero.sqlite{suffix}"));
                if src.is_file() {
                    let dst = PathBuf::from(format!("{}{}", new_snap.display(), suffix));
                    let _ = std::fs::copy(&src, &dst);
                }
            }
            *guard = Some((key, new_snap.clone()));
            new_snap
        }
    };
    Connection::open_with_flags(
        &snap_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()
}

fn resolve_local_attachment_pdf(zdir: &std::path::Path, key: &str, raw_path: &str) -> Option<PathBuf> {
    if !is_valid_zotero_key(key) {
        return None;
    }
    let storage_dir = zdir.join("storage").join(key);
    if let Some(expected_name) = raw_path.strip_prefix("storage:") {
        let exact = storage_dir.join(expected_name);
        if exact.is_file() && is_pdf_attachment("", expected_name) {
            return Some(exact);
        }
    }
    if let Ok(rd) = std::fs::read_dir(&storage_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("pdf"))
                    .unwrap_or(false)
            {
                return Some(p);
            }
        }
    }
    let trimmed = raw_path.trim();
    if !trimmed.is_empty() && !trimmed.starts_with("storage:") && !trimmed.starts_with("attachments:") {
        let linked = PathBuf::from(trimmed);
        if linked.is_absolute() && linked.is_file() && is_pdf_attachment("", trimmed) {
            return Some(linked);
        }
    }
    None
}

async fn zotero_api_get_with_total(path: &str, query: &[(&str, String)]) -> Result<(Value, Option<usize>), String> {
    if is_zotero_api_offline() {
        return Err("无法连接本机 Zotero，请打开 Zotero 7 或更新版本后重试".to_string());
    }
    let client = local_http_client(12);
    let resp = match client
        .get(format!("http://127.0.0.1:23119/api/users/0/{path}"))
        .header("Zotero-API-Version", "3")
        .header("Accept", "application/json")
        .query(query)
        .send()
        .await
    {
        Ok(r) => {
            clear_zotero_api_offline();
            r
        }
        Err(_) => {
            mark_zotero_api_offline();
            return Err("无法连接本机 Zotero，请打开 Zotero 7 或更新版本后重试".to_string());
        }
    };
    if !resp.status().is_success() {
        return Err(format!("Zotero 返回 HTTP {}", resp.status().as_u16()));
    }
    let total = resp
        .headers()
        .get("total-results")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok());
    let json = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    Ok((json, total))
}

async fn zotero_api_get_json(path: &str, query: &[(&str, String)]) -> Result<Value, String> {
    zotero_api_get_with_total(path, query).await.map(|(v, _)| v)
}

fn extract_pdf_attachment_json(obj: &Value) -> Option<Value> {
    let data = obj.get("data")?;
    let item_type = data.get("itemType").and_then(|v| v.as_str()).unwrap_or("");
    if item_type != "attachment" {
        return None;
    }
    let key = obj
        .get("key")
        .or_else(|| data.get("key"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if key.is_empty() {
        return None;
    }
    let content_type = data.get("contentType").and_then(|v| v.as_str()).unwrap_or("");
    let filename = data.get("filename").and_then(|v| v.as_str()).unwrap_or("");
    let title = data.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let display = if !filename.is_empty() {
        filename
    } else if !title.is_empty() {
        title
    } else {
        ""
    };
    if !is_pdf_attachment(content_type, display) {
        return None;
    }
    let final_name = if display.is_empty() {
        format!("{key}.pdf")
    } else if display.to_ascii_lowercase().ends_with(".pdf") {
        display.to_string()
    } else {
        format!("{display}.pdf")
    };
    Some(json!({ "key": key, "name": final_name }))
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
        return Json(json!({ "collections": collections, "source": "api" })).into_response();
    }

    // 本地 ~/Zotero/zotero.sqlite 只读回退
    if let Some(zdir) = find_local_zotero_dir() {
        let tmp = state.cfg.data_root.join("app").join("data").join("v2").join("tmp");
        let res = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            if let Some(conn) = open_zotero_readonly_copy(&zdir, &tmp) {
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
            }
            out
        })
        .await
        .unwrap_or_default();
        return Json(json!({ "collections": res, "source": "sqlite" })).into_response();
    }

    Json(json!({
        "collections": [],
        "source": "none",
        "notice": "未检测到运行中的 Zotero 7 或本地 ~/Zotero 资料库"
    }))
    .into_response()
}

/// GET /v1/import/zotero/items
pub async fn zotero_items(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    const PAGE_SIZE: usize = 40;
    let search = q.get("q").cloned().unwrap_or_default();
    let collection = q.get("collection").cloned().unwrap_or_default();
    let start: usize = q.get("start").and_then(|s| s.parse().ok()).unwrap_or(0);

    if !collection.is_empty() && !is_valid_zotero_key(&collection) {
        return api_err(StatusCode::BAD_REQUEST, "无效的 Zotero 分类标识").into_response();
    }

    let api_path = if collection.is_empty() {
        "items/top".to_string()
    } else {
        format!("collections/{collection}/items/top")
    };
    let mut qp = vec![("start", start.to_string()), ("limit", PAGE_SIZE.to_string())];
    if !search.trim().is_empty() {
        qp.push(("q", search.clone()));
    }
    if let Ok((Value::Array(arr), total_hdr)) = zotero_api_get_with_total(&api_path, &qp).await {
        use futures_util::stream::{self, StreamExt};
        let raw_count = arr.len();
        let fetched: Vec<Option<Value>> = stream::iter(arr.into_iter().map(|it| async move {
            let item_type = it.pointer("/data/itemType").and_then(|v| v.as_str()).unwrap_or("");
            if item_type == "note" || item_type == "annotation" {
                return None;
            }
            let key = it.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if key.is_empty() {
                return None;
            }
            let title = it
                .pointer("/data/title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| it.pointer("/data/filename").and_then(|v| v.as_str()))
                .unwrap_or(&key)
                .to_string();
            let doi = it.pointer("/data/DOI").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let venue = it
                .pointer("/data/publicationTitle")
                .or_else(|| it.pointer("/data/proceedingsTitle"))
                .or_else(|| it.pointer("/data/conferenceName"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let year = it
                .pointer("/data/date")
                .and_then(|v| v.as_str())
                .and_then(extract_year);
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

            let mut attachments = Vec::new();
            let mut item_error: Option<String> = None;
            if item_type == "attachment" {
                if let Some(att) = extract_pdf_attachment_json(&it) {
                    attachments.push(att);
                } else {
                    return None;
                }
            } else {
                match zotero_api_get_json(&format!("items/{key}/children"), &[]).await {
                    Ok(Value::Array(children)) => {
                        for child in &children {
                            if let Some(att) = extract_pdf_attachment_json(child) {
                                attachments.push(att);
                            }
                        }
                    }
                    Err(e) => {
                        item_error = Some(e);
                    }
                    _ => {}
                }
            }

            let mut obj = json!({
                "key": key,
                "title": title,
                "authors": authors,
                "doi": doi,
                "venue": venue,
                "attachments": attachments,
            });
            if let Some(y) = year {
                obj["year"] = json!(y);
            }
            if let Some(err) = item_error {
                obj["error"] = json!(err);
            }
            Some(obj)
        }))
        .buffered(8)
        .collect()
        .await;

        let items: Vec<Value> = fetched.into_iter().flatten().collect();
        let total = total_hdr.unwrap_or(start + items.len());
        let has_more = total_hdr
            .map(|t| start + raw_count < t)
            .unwrap_or(raw_count >= PAGE_SIZE);
        return Json(json!({ "items": items, "total": total, "start": start, "hasMore": has_more })).into_response();
    }

    // 本地 ~/Zotero/zotero.sqlite 只读回退（支持分类筛选、关键词搜索、分页、作者/年份/DOI、排除已删除条目）
    if let Some(zdir) = find_local_zotero_dir() {
        let tmp = state.cfg.data_root.join("app").join("data").join("v2").join("tmp");
        let needle = search.trim().to_lowercase();
        let coll_key = collection.clone();
        let res = tokio::task::spawn_blocking(move || {
            let mut page_items = Vec::new();
            let mut total = 0usize;
            if let Some(conn) = open_zotero_readonly_copy(&zdir, &tmp) {
                // 若有关键词搜索，仅执行一次汇总查询定位作者命中的 itemID，避免在全库循环中逐条查 itemCreators
                let author_matched_ids: HashSet<i64> = if needle.is_empty() {
                    HashSet::new()
                } else if needle.is_ascii() {
                    let mut set = HashSet::new();
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT DISTINCT ic.itemID
                         FROM itemCreators ic JOIN creators c ON c.creatorID = ic.creatorID
                         WHERE instr(lower(COALESCE(c.firstName, '') || ' ' || COALESCE(c.lastName, '')), ?1) > 0
                            OR instr(lower(COALESCE(c.lastName, '')), ?1) > 0",
                    ) {
                        if let Ok(rows) = stmt.query_map([needle.as_str()], |r| r.get::<_, i64>(0)) {
                            set.extend(rows.flatten());
                        }
                    }
                    set
                } else {
                    let mut set = HashSet::new();
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT ic.itemID, COALESCE(c.firstName, ''), COALESCE(c.lastName, ''), COALESCE(c.fieldMode, 0)
                         FROM itemCreators ic JOIN creators c ON c.creatorID = ic.creatorID",
                    ) {
                        if let Ok(rows) = stmt.query_map([], |r| {
                            Ok((
                                r.get::<_, i64>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, i64>(3)?,
                            ))
                        }) {
                            for (iid, first, last, field_mode) in rows.flatten() {
                                let name = if field_mode == 1 || first.trim().is_empty() {
                                    last.trim().to_string()
                                } else {
                                    format!("{} {}", first.trim(), last.trim()).trim().to_string()
                                };
                                if !name.is_empty() && name.to_lowercase().contains(&needle) {
                                    set.insert(iid);
                                }
                            }
                        }
                    }
                    set
                };

                let mut candidates: Vec<(i64, String, String, String, String, Option<u32>)> = Vec::new();
                let sql_all = "SELECT i.itemID, i.key,
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName = 'title' LIMIT 1), i.key),
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName = 'DOI' LIMIT 1), ''),
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName IN ('publicationTitle', 'proceedingsTitle', 'conferenceName') LIMIT 1), ''),
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName = 'date' LIMIT 1), '')
                           FROM items i
                           WHERE i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypes WHERE typeName IN ('attachment', 'note', 'annotation'))
                             AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
                           ORDER BY i.dateModified DESC";
                let sql_coll = "SELECT i.itemID, i.key,
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName = 'title' LIMIT 1), i.key),
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName = 'DOI' LIMIT 1), ''),
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName IN ('publicationTitle', 'proceedingsTitle', 'conferenceName') LIMIT 1), ''),
                           COALESCE((SELECT v.value FROM itemData id JOIN fields f ON f.fieldID = id.fieldID JOIN itemDataValues v ON v.valueID = id.valueID WHERE id.itemID = i.itemID AND f.fieldName = 'date' LIMIT 1), '')
                           FROM items i
                           JOIN collectionItems ci ON ci.itemID = i.itemID
                           JOIN collections c ON c.collectionID = ci.collectionID
                           WHERE c.key = ?1
                             AND i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypes WHERE typeName IN ('attachment', 'note', 'annotation'))
                             AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
                           ORDER BY i.dateModified DESC";

                let sql = if coll_key.is_empty() { sql_all } else { sql_coll };
                if let Ok(mut stmt) = conn.prepare(sql) {
                    let row_mapper = |r: &rusqlite::Row<'_>| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                        ))
                    };
                    let mapped = if coll_key.is_empty() {
                        stmt.query_map([], row_mapper)
                    } else {
                        stmt.query_map([coll_key.as_str()], row_mapper)
                    };
                    if let Ok(rows) = mapped {
                        for (iid, key, title, doi, venue, date_str) in rows.flatten() {
                            if !needle.is_empty() {
                                let matched = title.to_lowercase().contains(&needle)
                                    || doi.to_lowercase().contains(&needle)
                                    || author_matched_ids.contains(&iid);
                                if !matched {
                                    continue;
                                }
                            }
                            candidates.push((iid, key, title, doi, venue, extract_year(&date_str)));
                        }
                    }
                }

                total = candidates.len();
                let mut creator_stmt = conn
                    .prepare(
                        "SELECT c.firstName, c.lastName, c.fieldMode
                         FROM itemCreators ic JOIN creators c ON c.creatorID = ic.creatorID
                         WHERE ic.itemID = ?1 ORDER BY ic.orderIndex ASC",
                    )
                    .ok();
                let mut att_stmt = conn
                    .prepare(
                        "SELECT i2.key, COALESCE(ia.path, ''), COALESCE(ia.contentType, '')
                         FROM itemAttachments ia
                         JOIN items i2 ON i2.itemID = ia.itemID
                         WHERE ia.parentItemID = ?1
                           AND ia.itemID NOT IN (SELECT itemID FROM deletedItems)",
                    )
                    .ok();

                for (iid, key, title, doi, venue, year) in
                    candidates.into_iter().skip(start).take(PAGE_SIZE)
                {
                    let mut authors = Vec::new();
                    if let Some(ref mut cstmt) = creator_stmt {
                        if let Ok(crows) = cstmt.query_map([iid], |cr| {
                            Ok((
                                cr.get::<_, String>(0).unwrap_or_default(),
                                cr.get::<_, String>(1).unwrap_or_default(),
                                cr.get::<_, i64>(2).unwrap_or(0),
                            ))
                        }) {
                            for (first, last, field_mode) in crows.flatten() {
                                let name = if field_mode == 1 || first.trim().is_empty() {
                                    last.trim().to_string()
                                } else {
                                    format!("{} {}", first.trim(), last.trim()).trim().to_string()
                                };
                                if !name.is_empty() {
                                    authors.push(name);
                                }
                            }
                        }
                    }

                    let mut atts = Vec::new();
                    let mut missing_local_pdf = 0usize;
                    if let Some(ref mut asmt) = att_stmt {
                        if let Ok(arows) = asmt.query_map([iid], |ar| {
                            Ok((
                                ar.get::<_, String>(0)?,
                                ar.get::<_, String>(1)?,
                                ar.get::<_, String>(2)?,
                            ))
                        }) {
                            for (akey, apath, ct) in arows.flatten() {
                                let name = apath
                                    .strip_prefix("storage:")
                                    .or_else(|| apath.rsplit(['/', '\\']).next())
                                    .unwrap_or(&apath)
                                    .to_string();
                                if !is_pdf_attachment(&ct, &name) {
                                    continue;
                                }
                                if let Some(resolved) = resolve_local_attachment_pdf(&zdir, &akey, &apath) {
                                    let display_name = if !name.is_empty() && name.to_ascii_lowercase().ends_with(".pdf") {
                                        name
                                    } else {
                                        resolved
                                            .file_name()
                                            .and_then(|s| s.to_str())
                                            .unwrap_or(&akey)
                                            .to_string()
                                    };
                                    atts.push(json!({ "key": akey, "name": display_name }));
                                } else {
                                    missing_local_pdf += 1;
                                }
                            }
                        }
                    }
                    let mut obj = json!({
                        "key": key,
                        "title": title,
                        "authors": authors,
                        "doi": doi,
                        "venue": venue,
                        "attachments": atts,
                    });
                    if let Some(y) = year {
                        obj["year"] = json!(y);
                    }
                    if obj["attachments"].as_array().map(|a| a.is_empty()).unwrap_or(true) && missing_local_pdf > 0 {
                        obj["error"] = json!("本地未找到 PDF 文件（可能尚未从 Zotero 同步）");
                    }
                    page_items.push(obj);
                }
            }
            (page_items, total)
        })
        .await
        .unwrap_or_default();
        let (items, total) = res;
        let has_more = start + items.len() < total;
        return Json(json!({ "items": items, "total": total, "start": start, "hasMore": has_more })).into_response();
    }

    Json(json!({ "items": [], "total": 0, "start": start, "hasMore": false })).into_response()
}

/// GET /v1/import/zotero/attachments/{key}/file
pub async fn zotero_attachment_file(
    State(state): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> Response {
    if !is_valid_zotero_key(&key) {
        return api_err(StatusCode::BAD_REQUEST, "无效的 Zotero 附件标识").into_response();
    }
    if !is_zotero_api_offline() {
        let client = local_http_client(30);
        match client
            .get(format!("http://127.0.0.1:23119/api/users/0/items/{key}/file"))
            .header("Zotero-API-Version", "3")
            .send()
            .await
        {
            Ok(resp) => {
                clear_zotero_api_offline();
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes().await {
                        let mut out = Response::new(Body::from(bytes));
                        out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
                        return out;
                    }
                }
            }
            Err(_) => {
                mark_zotero_api_offline();
            }
        }
    }
    if let Some(zdir) = find_local_zotero_dir() {
        if let Some(p) = resolve_local_attachment_pdf(&zdir, &key, "") {
            if let Ok(bytes) = std::fs::read(&p) {
                let mut out = Response::new(Body::from(bytes));
                out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
                return out;
            }
        }
        // 兜底查询 zotero.sqlite 中的链接附件路径（linkMode = 2）
        let tmp = state.cfg.data_root.join("app").join("data").join("v2").join("tmp");
        let k = key.clone();
        let linked_path = tokio::task::spawn_blocking(move || {
            let mut found = None;
            if let Some(conn) = open_zotero_readonly_copy(&zdir, &tmp) {
                let raw: Option<String> = conn
                    .query_row(
                        "SELECT COALESCE(ia.path, '') FROM itemAttachments ia JOIN items i ON i.itemID = ia.itemID WHERE i.key = ?1 LIMIT 1",
                        [k.as_str()],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(raw_p) = raw {
                    found = resolve_local_attachment_pdf(&zdir, &k, &raw_p);
                }
            }
            found
        })
        .await
        .ok()
        .flatten();
        if let Some(p) = linked_path {
            if let Ok(bytes) = std::fs::read(&p) {
                let mut out = Response::new(Body::from(bytes));
                out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
                return out;
            }
        }
    }
    api_err(StatusCode::NOT_FOUND, "Zotero 本地 PDF 附件未找到（可能尚未从 Zotero 同步）").into_response()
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
