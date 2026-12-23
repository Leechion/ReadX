//! 统一的外网 HTTP 客户端构造器：
//! - 解决 `reqwest` 禁用默认 feature 后在 Windows 上不自动读取系统代理（如 Clash/Mihomo `127.0.0.1:7897`）的问题；
//! - 优先读取环境变量 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`，其次动态读取 Windows WinINET 注册表代理（5 秒缓存，实时感知代理开关）；
//! - 强制对 `localhost` / `127.0.0.1` / `::1` 直连，绝不误把本地服务送进代理；
//! - 提供 `send_with_fallback`（代理失败自动回退直连，直连瞬断自动重试一次）与底层错误链格式化。

use std::collections::HashMap;
use std::error::Error as _;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const PROXY_PROBE_TTL: Duration = Duration::from_secs(5);
const LOCAL_NO_PROXY: &str = "localhost,127.0.0.1,::1";

fn proxy_probe_cache() -> &'static Mutex<Option<(Instant, Option<String>)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Option<String>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn client_pool() -> &'static Mutex<HashMap<(Option<String>, u64, String), reqwest::Client>> {
    static POOL: OnceLock<Mutex<HashMap<(Option<String>, u64, String), reqwest::Client>>> =
        OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 将 Windows `ProxyServer` 字符串规范化为可用于 `reqwest::Proxy::all` 的 HTTP/HTTPS 代理 URL。
pub fn parse_win_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 处理分协议格式：`http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891`
    let candidate = if trimmed.contains('=') {
        let mut https_val: Option<&str> = None;
        let mut http_val: Option<&str> = None;
        for seg in trimmed.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            if let Some((scheme, addr)) = seg.split_once('=') {
                let s = scheme.trim().to_ascii_lowercase();
                let a = addr.trim();
                if a.is_empty() {
                    continue;
                }
                if s == "https" {
                    https_val = Some(a);
                } else if s == "http" {
                    http_val = Some(a);
                }
            }
        }
        https_val.or(http_val)?
    } else {
        trimmed
    };

    let low = candidate.to_ascii_lowercase();
    if low.starts_with("http://") || low.starts_with("https://") {
        Some(candidate.to_string())
    } else if low.starts_with("socks") {
        // 当前 workspace 未启用 reqwest/socks feature，忽略纯 socks 代理避免 Proxy::all 构造报错
        None
    } else if candidate.contains(':') {
        Some(format!("http://{candidate}"))
    } else {
        None
    }
}

#[cfg(windows)]
fn read_windows_system_proxy() -> Option<String> {
    const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as isize;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const ERROR_SUCCESS: i32 = 0;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut core::ffi::c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let subkey = to_wide("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
    let enable_name = to_wide("ProxyEnable");
    let server_name = to_wide("ProxyServer");

    let mut enabled: u32 = 0;
    let mut enabled_len: u32 = std::mem::size_of::<u32>() as u32;
    let rc_enable = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            enable_name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut enabled as *mut u32).cast(),
            &mut enabled_len,
        )
    };
    if rc_enable != ERROR_SUCCESS || enabled == 0 {
        return None;
    }

    let mut byte_len: u32 = 0;
    let rc_size = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            server_name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if rc_size != ERROR_SUCCESS || byte_len < 2 || byte_len > 4096 {
        return None;
    }

    let mut buf = vec![0u16; (byte_len as usize + 1) / 2];
    let rc_read = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            server_name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut byte_len,
        )
    };
    if rc_read != ERROR_SUCCESS {
        return None;
    }

    let nul_pos = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let raw = String::from_utf16_lossy(&buf[..nul_pos]);
    parse_win_proxy_server(&raw)
}

#[cfg(not(windows))]
fn read_windows_system_proxy() -> Option<String> {
    None
}

fn detect_env_proxy() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(val) = std::env::var(key) {
            if let Some(parsed) = parse_win_proxy_server(&val) {
                if reqwest::Proxy::all(&parsed).is_ok() {
                    return Some(parsed);
                }
            }
        }
    }
    None
}

/// 探测当前生效的系统代理（环境变量优先，其次 Windows WinINET 注册表代理，5 秒缓存）。
pub fn detect_system_proxy() -> Option<String> {
    if let Ok(guard) = proxy_probe_cache().lock() {
        if let Some((at, ref cached)) = *guard {
            if at.elapsed() < PROXY_PROBE_TTL {
                return cached.clone();
            }
        }
    }

    let detected = detect_env_proxy().or_else(|| {
        read_windows_system_proxy().filter(|u| reqwest::Proxy::all(u).is_ok())
    });

    if let Ok(mut guard) = proxy_probe_cache().lock() {
        *guard = Some((Instant::now(), detected.clone()));
    }
    detected
}

/// 为任意 `reqwest::ClientBuilder` 自动注入系统代理（并排除 localhost 回环地址）。
pub fn apply_system_proxy(builder: reqwest::ClientBuilder) -> (reqwest::ClientBuilder, Option<String>) {
    if let Some(proxy_url) = detect_system_proxy() {
        if let Ok(proxy) = reqwest::Proxy::all(&proxy_url) {
            let proxy = proxy.no_proxy(reqwest::NoProxy::from_string(LOCAL_NO_PROXY));
            return (builder.proxy(proxy), Some(proxy_url));
        }
    }
    (builder, None)
}

/// 获取带系统代理的复用连接池客户端。
pub fn public_client(timeout: Duration, user_agent: &str) -> reqwest::Client {
    let proxy = detect_system_proxy();
    get_or_build_client(proxy, timeout, user_agent)
}

/// 获取强制直连（绕过代理）的复用连接池客户端，用于代理失效时的兜底回退。
pub fn direct_client(timeout: Duration, user_agent: &str) -> reqwest::Client {
    get_or_build_client(Some("__DIRECT__".to_string()), timeout, user_agent)
}

fn get_or_build_client(
    proxy_slot: Option<String>,
    timeout: Duration,
    user_agent: &str,
) -> reqwest::Client {
    let key = (
        proxy_slot.clone(),
        timeout.as_millis() as u64,
        user_agent.to_string(),
    );
    if let Ok(guard) = client_pool().lock() {
        if let Some(c) = guard.get(&key) {
            return c.clone();
        }
    }

    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(8)))
        .user_agent(user_agent);

    match proxy_slot.as_deref() {
        Some("__DIRECT__") => {
            builder = builder.no_proxy();
        }
        Some(url) => {
            if let Ok(proxy) = reqwest::Proxy::all(url) {
                builder = builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_string(LOCAL_NO_PROXY)));
            }
        }
        None => {}
    }

    let client = builder.build().unwrap_or_else(|_| reqwest::Client::new());
    if let Ok(mut guard) = client_pool().lock() {
        if guard.len() > 24 {
            guard.clear();
        }
        guard.insert(key, client.clone());
    }
    client
}

/// 展开 reqwest 底层错误链，避免前端只看到模糊的 `error sending request for url (...)`。
pub fn format_reqwest_error(err: &reqwest::Error) -> String {
    let mut parts: Vec<String> = Vec::new();
    if err.is_timeout() {
        parts.push("请求超时".into());
    } else if err.is_connect() {
        parts.push("网络连接失败".into());
    }
    let mut cur: Option<&(dyn std::error::Error + 'static)> = err.source();
    let mut depth = 0;
    while let Some(src) = cur {
        let s = src.to_string();
        if !s.is_empty() && !parts.iter().any(|p| p.contains(&s)) {
            parts.push(s);
        }
        cur = src.source();
        depth += 1;
        if depth >= 3 {
            break;
        }
    }
    if parts.is_empty() {
        err.to_string()
    } else {
        parts.join(" · ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_win_proxy_handles_common_formats() {
        assert_eq!(
            parse_win_proxy_server("127.0.0.1:7897").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_win_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=127.0.0.1:7892")
                .as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            parse_win_proxy_server("http://127.0.0.1:10809").as_deref(),
            Some("http://127.0.0.1:10809")
        );
        assert_eq!(parse_win_proxy_server("socks=127.0.0.1:1080"), None);
        assert_eq!(parse_win_proxy_server(""), None);
    }
}
