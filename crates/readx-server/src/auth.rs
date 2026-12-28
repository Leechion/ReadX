use crate::state::AppState;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::json;
use std::net::IpAddr;
use std::sync::Arc;

fn is_loopback_host(host_header: &str) -> bool {
    let trimmed = host_header.trim();
    if trimmed.is_empty() {
        return false;
    }
    let bare = if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((addr, after)) = rest.split_once(']') else {
            return false;
        };
        if !after.is_empty() {
            let Some(port) = after.strip_prefix(':') else {
                return false;
            };
            if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
                return false;
            }
        }
        addr
    } else if let Some((h, port)) = trimmed.rsplit_once(':') {
        if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
        h
    } else {
        trimmed
    };
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return ip.is_loopback();
    }
    bare.eq_ignore_ascii_case("localhost")
}

fn is_allowed_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    if trimmed == "readx://app" {
        return true;
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") {
        return false;
    }
    if rest.contains('/') || rest.contains('?') || rest.contains('#') || rest.contains('@') {
        return false;
    }
    is_loopback_host(rest)
}

fn percent_decode_token(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

fn allows_query_token(req: &Request<Body>) -> bool {
    let path = req.uri().path();
    path.ends_with("/events")
        || path.ends_with("/stream")
        || path.contains("/events/")
        || path.contains("/stream/")
        || (req.method() == Method::GET
            && (path.starts_with("/workbench/experiment-logs/assets/")
                || path.starts_with("/v1/workbench/experiment-logs/assets/")))
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub async fn security_headers_and_cors(req: Request<Body>, next: Next) -> Response {
    if let Some(host) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()) {
        if !is_loopback_host(host) {
            return (
                StatusCode::FORBIDDEN,
                axum::Json(json!({ "error": "拒绝非回环 Host" })),
            )
                .into_response();
        }
    }

    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let is_api = req.uri().path().starts_with("/v1/") || req.uri().path() == "/healthz";

    if req.method() == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        if let Some(ref o) = origin {
            if is_allowed_origin(o) {
                apply_cors_headers(resp.headers_mut(), o);
            }
        }
        return resp;
    }

    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if is_api {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if let Some(ref o) = origin {
        if is_allowed_origin(o) {
            apply_cors_headers(h, o);
        }
    }
    resp
}

fn apply_cors_headers(h: &mut axum::http::HeaderMap, origin: &str) {
    if let Ok(val) = HeaderValue::from_str(origin) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type, Accept, X-ReadX-Processing-Grant"),
    );
    h.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(
            "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, X-Content-SHA256, X-Publication-Name, X-Publication-Source, X-ReadX-Exported, X-ReadX-Skipped",
        ),
    );
}

pub async fn require_bearer(
    State(state): State<Arc<AppState>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let header_token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("");

    // 仅对 SSE / EventSource 路由兼容 ?token= 查询参数，并进行 URL 解码
    let query_token = if header_token.is_empty() && allows_query_token(&req) {
        req.uri().query().and_then(|q| {
            q.split('&')
                .filter_map(|kv| kv.split_once('='))
                .find(|(k, _)| *k == "token")
                .map(|(_, v)| percent_decode_token(v))
        })
    } else {
        None
    };

    let provided = if !header_token.is_empty() {
        header_token
    } else {
        query_token.as_deref().unwrap_or("")
    };

    if provided.is_empty() || !constant_time_eq(provided.as_bytes(), state.cfg.token.as_bytes()) {
        let mut resp = (
            StatusCode::UNAUTHORIZED,
            axum::Json(json!({ "error": "缺少或错误的本地 token" })),
        )
            .into_response();
        resp.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Bearer"),
        );
        return resp;
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_host_handles_ipv4_ipv6_and_ports() {
        let lb = crate::state::LOOPBACK_IPV4;
        assert!(is_loopback_host(lb));
        assert!(is_loopback_host(&format!("{lb}:18765")));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("localhost:5173"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("[::1]:18765"));
        assert!(!is_loopback_host("localhost.invalid"));
        assert!(!is_loopback_host(&format!("{lb}.invalid")));
        assert!(!is_loopback_host("192.168.1.1:18765"));
        assert!(!is_loopback_host("[::1]:abc"));
    }

    #[test]
    fn allowed_origin_blocks_prefix_bypass() {
        let lb = crate::state::LOOPBACK_IPV4;
        let mk = |scheme: &str, host: &str| format!("{scheme}://{host}");
        assert!(is_allowed_origin("readx://app"));
        assert!(is_allowed_origin(&mk("http", "localhost")));
        assert!(is_allowed_origin(&mk("http", "localhost:18765")));
        assert!(is_allowed_origin(&mk("http", &format!("{lb}:18765"))));
        assert!(is_allowed_origin(&mk("http", "[::1]")));
        assert!(is_allowed_origin(&mk("http", "[::1]:18765")));
        assert!(!is_allowed_origin(&mk("http", "localhost.invalid")));
        assert!(!is_allowed_origin(&mk("http", &format!("{lb}.invalid"))));
        assert!(!is_allowed_origin(&mk("http", "localhost:18765/path")));
        assert!(!is_allowed_origin(&mk("http", "localhost@invalid")));
        assert!(!is_allowed_origin(&mk("https", "invalid")));
    }

    #[test]
    fn query_token_allowed_for_experiment_assets_with_or_without_v1_prefix() {
        let r1 = Request::builder()
            .method(Method::GET)
            .uri("/workbench/experiment-logs/assets/srv24_ttt5.webp?token=abc")
            .body(Body::empty())
            .unwrap();
        let r2 = Request::builder()
            .method(Method::GET)
            .uri("/v1/workbench/experiment-logs/assets/srv24_ttt5.webp?token=abc")
            .body(Body::empty())
            .unwrap();
        let r3 = Request::builder()
            .method(Method::POST)
            .uri("/workbench/experiment-logs/assets/srv24_ttt5.webp?token=abc")
            .body(Body::empty())
            .unwrap();
        assert!(allows_query_token(&r1));
        assert!(allows_query_token(&r2));
        assert!(!allows_query_token(&r3));
    }
}
