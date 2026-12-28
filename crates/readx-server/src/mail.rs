//! ReadX 纯 Rust 异步邮件引擎（IMAP4rev1 + SMTP + TLS/STARTTLS + XOAUTH2 + MIME/中文解码）
//!
//! 支持接入：
//! - 学校邮箱 / 高校邮箱（.edu / .edu.cn / Coremail / 腾讯·网易·阿里企业邮 / Microsoft 365 EDU / Google Workspace EDU）
//! - 网易邮箱（163 / 126 / yeah.net / 网易企业邮；自动发送 RFC 2971 IMAP ID 避免 Unsafe Login）
//! - Google Gmail（应用专用密码 / XOAUTH2）
//! - Microsoft Outlook / Hotmail / Office 365（STARTTLS 587 + 应用密码 / XOAUTH2）
//! - QQ 邮箱 / 腾讯企业邮 / 阿里企业邮 / Zoho / 自定义 IMAP+SMTP

use anyhow::{anyhow, Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chrono::{DateTime, Utc};
use encoding_rs::Encoding;
use regex::Regex;
use ring::rand::{SecureRandom, SystemRandom};
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;
use uuid::Uuid;

const NET_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_FULL_FETCH_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMAP_LITERAL_BYTES: usize = 48 * 1024 * 1024;

// ============================================================================
// 数据模型与服务商预设
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailOAuthConfig {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub client_secret: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub token_url: String,
    #[serde(default)]
    pub expires_at: i64,
}

#[derive(Debug, Clone)]
pub struct FetchedMailAttachment {
    pub meta: MailAttachmentMeta,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedArxivPaper {
    pub arxiv_id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub summary: String,
    pub abs_url: String,
    pub pdf_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedMailTodo {
    pub id: String,
    pub title: String,
    pub priority: String, // "high" | "medium" | "low"
    pub due: String,
    pub notes: String,
    pub kind: String, // "arxiv" | "review" | "deadline" | "mail"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAcademicInsights {
    pub category: String, // "arxiv_digest" | "peer_review" | "deadline_notice" | "academic_pdf" | "general"
    pub is_arxiv_digest: bool,
    pub is_peer_review: bool,
    pub review_venue: String,
    pub inferred_due_date: String,
    pub arxiv_papers: Vec<ExtractedArxivPaper>,
    pub review_action_items: Vec<String>,
    pub pdf_attachments: Vec<serde_json::Value>,
    pub suggested_todos: Vec<SuggestedMailTodo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailProviderPreset {
    pub id: String,
    pub name: String,
    pub category: String, // "university" | "work" | "personal" | "custom"
    pub badge: String,
    pub color: String,
    pub domains: Vec<String>,
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_security: String, // "tls" | "starttls" | "none"
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_security: String, // "tls" | "starttls" | "none"
    pub recommended_auth: String, // "password" | "xoauth2"
    pub supports_xoauth2: bool,
    pub needs_imap_id: bool,
    pub auth_guide: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailFolderInfo {
    pub name: String,
    pub display_name: String,
    pub role: String, // "inbox" | "sent" | "drafts" | "trash" | "junk" | "archive" | "other"
    pub delimiter: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAttachmentMeta {
    pub filename: String,
    pub content_type: String,
    pub size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAccountConfig {
    pub provider: String,
    pub display_name: String,
    pub email: String,
    pub username: String,
    pub auth_mode: String, // "password" | "xoauth2"
    pub secret: String,
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_security: String,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_security: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailTestResult {
    pub ok: bool,
    pub imap_ok: bool,
    pub imap_message: String,
    pub smtp_ok: bool,
    pub smtp_message: String,
    pub folders: Vec<MailFolderInfo>,
    pub latency_ms: u64,
}

#[derive(Debug, Clone)]
pub struct FetchedMailMessage {
    pub folder: String,
    pub folder_role: String,
    pub uid: i64,
    pub message_id: String,
    pub subject: String,
    pub sender_name: String,
    pub sender_email: String,
    pub to_addrs: String,
    pub cc_addrs: String,
    pub date_header: String,
    pub sent_at: String,
    pub snippet: String,
    pub body_text: String,
    pub body_html: String,
    pub is_read: bool,
    pub is_starred: bool,
    pub attachments: Vec<MailAttachmentMeta>,
    pub attachment_blobs: Vec<FetchedMailAttachment>,
}

#[derive(Debug, Clone)]
pub struct OutgoingMail {
    pub from_name: String,
    pub from_email: String,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub body_text: String,
    pub body_html: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
}

pub fn provider_presets() -> Vec<MailProviderPreset> {
    vec![
        MailProviderPreset {
            id: "university".into(),
            name: "学校邮箱 / 高校邮箱".into(),
            category: "university".into(),
            badge: "EDU".into(),
            color: "#2563eb".into(),
            domains: vec![".edu".into(), ".edu.cn".into(), ".ac.uk".into(), ".edu.hk".into(), ".edu.sg".into()],
            imap_host: String::new(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: String::new(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: true,
            needs_imap_id: true,
            auth_guide: "输入完整学校邮箱后会自动推测服务器。若学校使用 Coremail/自建邮局，常见为 mail.<域名> 或 imap.<域名>；若由腾讯企业邮/网易企业邮/Microsoft 365/Google 教育版托管，可在下方一键切换对应托管模板。部分高校需在网页邮箱设置中开启「客户端授权密码」。".into(),
        },
        MailProviderPreset {
            id: "netease_163".into(),
            name: "网易 163 邮箱".into(),
            category: "personal".into(),
            badge: "163".into(),
            color: "#dc2626".into(),
            domains: vec!["163.com".into()],
            imap_host: "imap.163.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.163.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: true,
            auth_guide: "登录网页版 163 邮箱 → 设置 → POP3/SMTP/IMAP → 开启「IMAP/SMTP 服务」并生成客户端授权码（请填写授权码，不要填网页登录密码）。ReadX 已内置网易 RFC 2971 IMAP ID 握手，自动避免 Unsafe Login 拦截。".into(),
        },
        MailProviderPreset {
            id: "netease_126".into(),
            name: "网易 126 邮箱".into(),
            category: "personal".into(),
            badge: "126".into(),
            color: "#16a34a".into(),
            domains: vec!["126.com".into()],
            imap_host: "imap.126.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.126.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: true,
            auth_guide: "登录网页版 126 邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务并填入生成的客户端授权码。ReadX 已内置网易 IMAP ID 握手。".into(),
        },
        MailProviderPreset {
            id: "netease_yeah".into(),
            name: "网易 yeah.net 邮箱".into(),
            category: "personal".into(),
            badge: "YEAH".into(),
            color: "#ca8a04".into(),
            domains: vec!["yeah.net".into()],
            imap_host: "imap.yeah.net".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.yeah.net".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: true,
            auth_guide: "在网页版 yeah.net 邮箱开启 IMAP/SMTP 服务并使用客户端授权码登录。".into(),
        },
        MailProviderPreset {
            id: "netease_qiye".into(),
            name: "网易企业邮箱".into(),
            category: "work".into(),
            badge: "网易企邮".into(),
            color: "#b91c1c".into(),
            domains: vec!["qiye.163.com".into()],
            imap_host: "imaphz.qiye.163.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtphz.qiye.163.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: true,
            auth_guide: "网易企业邮（含大量高校/机构托管域名）：华东节点为 imaphz.qiye.163.com / smtphz.qiye.163.com（或 imap.qiye.163.com / smtp.qiye.163.com）。若管理员启用了安全锁，请在「设置 → 客户端设置」生成客户端专用密码。".into(),
        },
        MailProviderPreset {
            id: "gmail".into(),
            name: "Google Gmail".into(),
            category: "work".into(),
            badge: "Gmail".into(),
            color: "#ea4335".into(),
            domains: vec!["gmail.com".into(), "googlemail.com".into()],
            imap_host: "imap.gmail.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.gmail.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: true,
            needs_imap_id: false,
            auth_guide: "请先在 Google 账号开启「两步验证」，再在 Google 账号「安全性 → 应用专用密码」页面生成 16 位「应用专用密码 (App Password)」填入（去掉空格即可）；也可切换为 XOAUTH2 令牌认证。适用于个人 Gmail 与 Google Workspace 学校/工作邮箱。".into(),
        },
        MailProviderPreset {
            id: "outlook".into(),
            name: "Microsoft Outlook / Office 365".into(),
            category: "work".into(),
            badge: "Outlook".into(),
            color: "#0078d4".into(),
            domains: vec!["outlook.com".into(), "hotmail.com".into(), "live.com".into(), "msn.com".into(), "outlook.cn".into()],
            imap_host: "outlook.office365.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.office365.com".into(),
            smtp_port: 587,
            smtp_security: "starttls".into(),
            recommended_auth: "xoauth2".into(),
            supports_xoauth2: true,
            needs_imap_id: false,
            auth_guide: "适用于 Outlook.com、Hotmail、Microsoft 365 工作与高校教育邮箱。微软已逐步停用基本密码登录：若学校/企业允许 SMTP AUTH 与应用密码可直接填应用密码；否则请将认证方式切换为「XOAUTH2 访问令牌」并填入有效的 OAuth2 Access Token。".into(),
        },
        MailProviderPreset {
            id: "qq".into(),
            name: "QQ 邮箱 / Foxmail".into(),
            category: "personal".into(),
            badge: "QQ".into(),
            color: "#0284c7".into(),
            domains: vec!["qq.com".into(), "foxmail.com".into(), "vip.qq.com".into()],
            imap_host: "imap.qq.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.qq.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: false,
            auth_guide: "登录网页版 QQ 邮箱 → 设置 → 账号 → POP3/IMAP/SMTP 服务 → 开启 IMAP/SMTP 并生成 16 位授权码填入。".into(),
        },
        MailProviderPreset {
            id: "qq_exmail".into(),
            name: "腾讯企业邮箱（工作 / 高校）".into(),
            category: "work".into(),
            badge: "腾讯企邮".into(),
            color: "#0369a1".into(),
            domains: vec!["exmail.qq.com".into()],
            imap_host: "imap.exmail.qq.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.exmail.qq.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: false,
            auth_guide: "腾讯企业邮与企业微信邮箱（常用于高校及科研院所）：在网页端「设置 → 微信绑定/客户端专用密码」开启安全登录后生成客户端专用密码填入。".into(),
        },
        MailProviderPreset {
            id: "aliyun_qiye".into(),
            name: "阿里企业邮箱".into(),
            category: "work".into(),
            badge: "阿里企邮".into(),
            color: "#ea580c".into(),
            domains: vec!["qiye.aliyun.com".into(), "aliyun.com".into()],
            imap_host: "imap.qiye.aliyun.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.qiye.aliyun.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: false,
            auth_guide: "阿里企业邮箱用户使用完整邮箱地址登录；若开启了三方客户端安全密码，请填入对应的客户端专用密码。".into(),
        },
        MailProviderPreset {
            id: "zoho".into(),
            name: "Zoho Mail".into(),
            category: "work".into(),
            badge: "Zoho".into(),
            color: "#7c3aed".into(),
            domains: vec!["zoho.com".into(), "zohomail.com".into(), "zoho.com.cn".into()],
            imap_host: "imap.zoho.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "smtp.zoho.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: false,
            needs_imap_id: false,
            auth_guide: "在 Zoho Mail 设置中启用 IMAP 访问；如开启双因素认证，请在 Zoho Accounts → 安全 → 应用专用密码生成密码填入（中国区请改用 imap.zoho.com.cn / smtp.zoho.com.cn）。".into(),
        },
        MailProviderPreset {
            id: "custom".into(),
            name: "自定义 IMAP / SMTP".into(),
            category: "custom".into(),
            badge: "IMAP".into(),
            color: "#475569".into(),
            domains: vec![],
            imap_host: String::new(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: String::new(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            recommended_auth: "password".into(),
            supports_xoauth2: true,
            needs_imap_id: true,
            auth_guide: "适用于任意支持标准 IMAP/SMTP 协议的自建邮局、机构服务器或实验室邮箱。请填写邮件管理员提供的 IMAP/SMTP 服务器地址与加密端口。".into(),
        },
    ]
}

/// 根据输入的邮箱地址智能推测服务商与 IMAP/SMTP 默认参数
pub fn infer_preset_for_email(email: &str) -> serde_json::Value {
    let trimmed = email.trim().to_ascii_lowercase();
    let domain = trimmed.split('@').nth(1).unwrap_or("").trim();
    if domain.is_empty() {
        return serde_json::json!({
            "provider": "custom",
            "imapHost": "",
            "imapPort": 993,
            "imapSecurity": "tls",
            "smtpHost": "",
            "smtpPort": 465,
            "smtpSecurity": "tls",
            "authMode": "password",
            "hint": "请输入完整邮箱地址以自动识别服务器配置",
        });
    }

    // 1. 精确匹配常见主流服务商
    for p in provider_presets() {
        if p.domains.iter().any(|d| !d.starts_with('.') && d == domain) {
            let (imap_host, smtp_host) = if domain == "zoho.com.cn" {
                ("imap.zoho.com.cn".to_string(), "smtp.zoho.com.cn".to_string())
            } else if domain == "aliyun.com" {
                ("imap.aliyun.com".to_string(), "smtp.aliyun.com".to_string())
            } else {
                (p.imap_host.clone(), p.smtp_host.clone())
            };
            return serde_json::json!({
                "provider": p.id,
                "imapHost": imap_host,
                "imapPort": p.imap_port,
                "imapSecurity": p.imap_security,
                "smtpHost": smtp_host,
                "smtpPort": p.smtp_port,
                "smtpSecurity": p.smtp_security,
                "authMode": p.recommended_auth,
                "hint": p.auth_guide,
            });
        }
    }

    // 2. 高校/学术邮箱域名检测（.edu / .edu.cn / .ac.* / .edu.*）
    let is_edu = domain.ends_with(".edu")
        || domain.ends_with(".edu.cn")
        || domain.ends_with(".ac.cn")
        || domain.ends_with(".ac.uk")
        || domain.ends_with(".ac.jp")
        || domain.ends_with(".edu.hk")
        || domain.ends_with(".edu.sg")
        || domain.ends_with(".edu.au")
        || domain.ends_with(".edu.tw");

    if is_edu {
        // 常见使用 mail.<domain> 的国内高校 Coremail 邮局（例如 mails.tsinghua.edu.cn / pku.edu.cn / fudan.edu.cn / zju.edu.cn / ustc.edu.cn）
        let (imap_host, smtp_host, hint) = if domain == "mails.tsinghua.edu.cn" || domain == "tsinghua.edu.cn" {
            ("imap.tsinghua.edu.cn".into(), "smtp.tsinghua.edu.cn".into(), "已识别清华大学邮箱，请使用邮箱密码或客户端授权码。".into())
        } else if domain == "pku.edu.cn" || domain == "stu.pku.edu.cn" {
            ("mail.pku.edu.cn".into(), "mail.pku.edu.cn".into(), "已识别北京大学邮箱（Coremail），如提示认证失败请在网页邮箱生成客户端授权码。".into())
        } else if domain == "sjtu.edu.cn" {
            ("mail.sjtu.edu.cn".into(), "mail.sjtu.edu.cn".into(), "已识别上海交通大学邮箱，通常需在网页设置开启 IMAP/SMTP 客户端密码。".into())
        } else if domain == "fudan.edu.cn" || domain == "m.fudan.edu.cn" {
            ("imap.fudan.edu.cn".into(), "smtp.fudan.edu.cn".into(), "已识别复旦大学邮箱，部分师生账号由企业邮托管，如连接失败可切换托管模板。".into())
        } else if domain == "zju.edu.cn" {
            ("imap.zju.edu.cn".into(), "smtp.zju.edu.cn".into(), "已识别浙江大学邮箱，建议开启安全客户端密码。".into())
        } else if domain == "ustc.edu.cn" || domain == "mail.ustc.edu.cn" {
            ("mail.ustc.edu.cn".into(), "mail.ustc.edu.cn".into(), "已识别中国科学技术大学邮箱（mail.ustc.edu.cn）。".into())
        } else if domain.starts_with("mail.") || domain.starts_with("mails.") {
            let stripped = domain.trim_start_matches("mails.").trim_start_matches("mail.");
            (
                format!("mail.{stripped}"),
                format!("mail.{stripped}"),
                format!("已识别高校邮箱（{domain}），默认推测 mail.{stripped}；若学校由腾讯企业邮/网易企业邮/Microsoft 365/Google 托管，请点选下方对应托管模板。"),
            )
        } else if domain.ends_with(".edu.cn") || domain.ends_with(".ac.cn") {
            (
                format!("mail.{domain}"),
                format!("mail.{domain}"),
                format!("已识别国内高校/科研院所邮箱（{domain}），默认推测 mail.{domain}（也可尝试 imap.{domain} / smtp.{domain}，或直接切换腾讯/网易/阿里企业邮托管模板）。"),
            )
        } else {
            (
                format!("imap.{domain}"),
                format!("smtp.{domain}"),
                format!("已识别海外高校邮箱（{domain}），若学校托管在 Microsoft 365 或 Google Workspace，请点选下方对应教育版托管模板。"),
            )
        };

        return serde_json::json!({
            "provider": "university",
            "imapHost": imap_host,
            "imapPort": 993,
            "imapSecurity": "tls",
            "smtpHost": smtp_host,
            "smtpPort": 465,
            "smtpSecurity": "tls",
            "authMode": "password",
            "hint": hint,
        });
    }

    // 3. 其他企业/自定义域名
    serde_json::json!({
        "provider": "custom",
        "imapHost": format!("imap.{domain}"),
        "imapPort": 993,
        "imapSecurity": "tls",
        "smtpHost": format!("smtp.{domain}"),
        "smtpPort": 465,
        "smtpSecurity": "tls",
        "authMode": "password",
        "hint": format!("已按域名 {domain} 推测默认 IMAP/SMTP 地址；若企业使用腾讯/网易/阿里/微软/Google 企业邮托管，请切换对应服务商预设。"),
    })
}

// ============================================================================
// 本地凭据加密（ring AES-256-GCM）
// ============================================================================

fn load_or_create_mail_key(data_root: &Path) -> [u8; 32] {
    let key_path = data_root.join("app").join("data").join("v2").join(".mail_key");
    if let Ok(bytes) = std::fs::read(&key_path) {
        if bytes.len() == 32 {
            let mut out = [0u8; 32];
            out.copy_from_slice(&bytes);
            return out;
        }
    }
    let mut key = [0u8; 32];
    let rng = SystemRandom::new();
    if rng.fill(&mut key).is_err() {
        let mut hasher = Sha256::new();
        hasher.update(data_root.to_string_lossy().as_bytes());
        hasher.update(b"::readx-mail-key-v1");
        key.copy_from_slice(&hasher.finalize());
    }
    if let Some(parent) = key_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::write(&key_path, &key).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
        }
    }
    key
}

pub fn encrypt_secret(data_root: &Path, plain: &str) -> Result<String> {
    if plain.is_empty() {
        return Ok(String::new());
    }
    let raw_key = load_or_create_mail_key(data_root);
    crate::crypto::seal_aes_gcm(&raw_key, b"", plain).map_err(|e| anyhow!(e))
}

pub fn decrypt_secret(data_root: &Path, stored: &str) -> Result<String> {
    if stored.is_empty() {
        return Ok(String::new());
    }
    let raw_key = load_or_create_mail_key(data_root);
    crate::crypto::open_aes_gcm(&raw_key, b"", stored)
        .map_err(|e| anyhow!("邮箱凭据解密失败，请重新输入授权码或密码: {e}"))
}

// ============================================================================
// 异步 TLS / STARTTLS 传输层封装
// ============================================================================

fn build_tls_connector() -> Result<TlsConnector> {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| anyhow!("构建 TLS 协议版本失败: {e}"))?
        .with_root_certificates(root_store)
        .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

enum MailConn {
    Plain(BufReader<TcpStream>),
    Tls(BufReader<TlsStream<TcpStream>>),
}

impl MailConn {
    async fn connect(host: &str, port: u16, security: &str) -> Result<Self> {
        let addr = format!("{}:{}", host.trim(), port);
        let tcp = timeout(NET_TIMEOUT, TcpStream::connect(&addr))
            .await
            .map_err(|_| anyhow!("连接 {addr} 超时（请检查网络、防火墙或服务器地址/端口）"))?
            .with_context(|| format!("无法连接到邮件服务器 {addr}"))?;

        if security.eq_ignore_ascii_case("tls") || security.eq_ignore_ascii_case("ssl") {
            let connector = build_tls_connector()?;
            let server_name = ServerName::try_from(host.trim().to_string())
                .map_err(|_| anyhow!("无效的 TLS 服务器域名: {host}"))?;
            let tls = timeout(NET_TIMEOUT, connector.connect(server_name, tcp))
                .await
                .map_err(|_| anyhow!("与 {addr} 进行 TLS 握手超时"))?
                .with_context(|| format!("与 {addr} 建立 TLS 加密连接失败"))?;
            Ok(Self::Tls(BufReader::new(tls)))
        } else {
            Ok(Self::Plain(BufReader::new(tcp)))
        }
    }

    async fn upgrade_starttls(self, host: &str) -> Result<Self> {
        match self {
            Self::Tls(r) => Ok(Self::Tls(r)),
            Self::Plain(reader) => {
                let tcp = reader.into_inner();
                let connector = build_tls_connector()?;
                let server_name = ServerName::try_from(host.trim().to_string())
                    .map_err(|_| anyhow!("无效的 STARTTLS 域名: {host}"))?;
                let tls = timeout(NET_TIMEOUT, connector.connect(server_name, tcp))
                    .await
                    .map_err(|_| anyhow!("STARTTLS 握手超时 ({host})"))?
                    .with_context(|| format!("STARTTLS 加密升级失败 ({host})"))?;
                Ok(Self::Tls(BufReader::new(tls)))
            }
        }
    }

    async fn read_line_bytes(&mut self) -> Result<Vec<u8>> {
        let mut buf = Vec::with_capacity(256);
        let n = match self {
            Self::Plain(r) => timeout(NET_TIMEOUT, r.read_until(b'\n', &mut buf)).await,
            Self::Tls(r) => timeout(NET_TIMEOUT, r.read_until(b'\n', &mut buf)).await,
        }
        .map_err(|_| anyhow!("读取邮件服务器响应超时"))?
        .context("读取邮件服务器响应失败")?;
        if n == 0 {
            return Err(anyhow!("邮件服务器已关闭连接"));
        }
        Ok(buf)
    }

    async fn read_exact_bytes(&mut self, len: usize) -> Result<Vec<u8>> {
        let mut buf = vec![0u8; len];
        match self {
            Self::Plain(r) => timeout(Duration::from_secs(45), r.read_exact(&mut buf)).await,
            Self::Tls(r) => timeout(Duration::from_secs(45), r.read_exact(&mut buf)).await,
        }
        .map_err(|_| anyhow!("读取邮件正文数据超时"))?
        .context("读取邮件正文数据失败")?;
        Ok(buf)
    }

    async fn write_all_flush(&mut self, data: &[u8]) -> Result<()> {
        match self {
            Self::Plain(r) => {
                timeout(NET_TIMEOUT, r.get_mut().write_all(data))
                    .await
                    .map_err(|_| anyhow!("发送数据到邮件服务器超时"))??;
                timeout(NET_TIMEOUT, r.get_mut().flush())
                    .await
                    .map_err(|_| anyhow!("刷新邮件连接缓冲区超时"))??;
            }
            Self::Tls(r) => {
                timeout(NET_TIMEOUT, r.get_mut().write_all(data))
                    .await
                    .map_err(|_| anyhow!("发送 TLS 数据到邮件服务器超时"))??;
                timeout(NET_TIMEOUT, r.get_mut().flush())
                    .await
                    .map_err(|_| anyhow!("刷新 TLS 缓冲区超时"))??;
            }
        }
        Ok(())
    }
}

// ============================================================================
// IMAP4rev1 客户端
// ============================================================================

struct ImapClient {
    conn: MailConn,
    tag_seq: u32,
}

struct ImapResponse {
    ok: bool,
    status_line: String,
    untagged_lines: Vec<String>,
    literals: Vec<Vec<u8>>,
}

fn imap_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        if ch == '\\' || ch == '"' {
            out.push('\\');
        }
        if ch != '\r' && ch != '\n' {
            out.push(ch);
        }
    }
    out.push('"');
    out
}

fn parse_trailing_literal_len(line: &[u8]) -> Option<usize> {
    let trimmed = std::str::from_utf8(line).ok()?.trim_end_matches(&['\r', '\n'][..]);
    if !trimmed.ends_with('}') {
        return None;
    }
    let open = trimmed.rfind('{')?;
    let num_str = &trimmed[open + 1..trimmed.len() - 1];
    let num_str = num_str.trim_end_matches('+');
    num_str.parse::<usize>().ok()
}

impl ImapClient {
    async fn connect_and_login(cfg: &MailAccountConfig) -> Result<Self> {
        let conn = MailConn::connect(&cfg.imap_host, cfg.imap_port, &cfg.imap_security).await?;
        let mut client = Self { conn, tag_seq: 0 };

        // 读取服务器欢迎行 (* OK ...)
        let greeting = client.conn.read_line_bytes().await?;
        let greeting_str = String::from_utf8_lossy(&greeting);
        if greeting_str.trim_start().starts_with("* BYE") {
            return Err(anyhow!("IMAP 服务器拒绝连接: {}", greeting_str.trim()));
        }

        // 若配置为 STARTTLS，先升级为加密通道
        if cfg.imap_security.eq_ignore_ascii_case("starttls") {
            let resp = client.command("STARTTLS").await?;
            if !resp.ok {
                return Err(anyhow!("IMAP STARTTLS 失败: {}", resp.status_line));
            }
            client.conn = client.conn.upgrade_starttls(&cfg.imap_host).await?;
        }

        // 登录认证（支持普通密码/授权码 与 XOAUTH2）
        let login_user = if cfg.username.trim().is_empty() {
            cfg.email.trim()
        } else {
            cfg.username.trim()
        };

        if cfg.auth_mode.eq_ignore_ascii_case("xoauth2") {
            let xoauth_raw = format!("user={login_user}\x01auth=Bearer {}\x01\x01", cfg.secret.trim());
            let xoauth_b64 = B64.encode(xoauth_raw.as_bytes());
            let resp = client
                .command(&format!("AUTHENTICATE XOAUTH2 {xoauth_b64}"))
                .await?;
            if !resp.ok {
                return Err(anyhow!("IMAP XOAUTH2 认证失败: {}", resp.status_line));
            }
        } else {
            let resp = client
                .command(&format!("LOGIN {} {}", imap_quote(login_user), imap_quote(&cfg.secret)))
                .await?;
            if !resp.ok {
                return Err(anyhow!(
                    "IMAP 登录认证失败（请检查账号与授权码/应用专用密码）: {}",
                    resp.status_line
                ));
            }
        }

        // RFC 2971 IMAP ID：网易 163/126/yeah 必须在 SELECT 前发送，否则报 Unsafe Login；其他服务器若不支持则忽略
        let _ = client
            .command(concat!(r#"ID ("name" "ReadX" "version" ""#, env!("CARGO_PKG_VERSION"), r#"" "vendor" "ReadX" "support-email" "readx@local")"#))
            .await;

        Ok(client)
    }

    async fn command(&mut self, cmd: &str) -> Result<ImapResponse> {
        self.tag_seq += 1;
        let tag = format!("A{:04}", self.tag_seq);
        let wire = format!("{tag} {cmd}\r\n");
        self.conn.write_all_flush(wire.as_bytes()).await?;

        let mut untagged_lines = Vec::new();
        let mut literals = Vec::new();
        let tag_prefix = format!("{tag} ");

        loop {
            let line_bytes = self.conn.read_line_bytes().await?;
            let line_str = String::from_utf8_lossy(&line_bytes).trim_end_matches(&['\r', '\n'][..]).to_string();

            // 处理 XOAUTH2 错误质询 (+ <base64>)：发送空行取消以接收 tagged NO
            if line_str.starts_with("+ ") || line_str == "+" {
                let _ = self.conn.write_all_flush(b"\r\n").await;
                continue;
            }

            if line_str.starts_with(&tag_prefix) {
                let rest = line_str[tag_prefix.len()..].trim();
                let ok = rest.to_ascii_uppercase().starts_with("OK");
                return Ok(ImapResponse {
                    ok,
                    status_line: rest.to_string(),
                    untagged_lines,
                    literals,
                });
            }

            // 检查行尾是否有 IMAP literal `{N}`
            if let Some(lit_len) = parse_trailing_literal_len(&line_bytes) {
                untagged_lines.push(line_str);
                if lit_len <= MAX_IMAP_LITERAL_BYTES {
                    let lit = self.conn.read_exact_bytes(lit_len).await?;
                    literals.push(lit);
                } else {
                    return Err(anyhow!("单封邮件体积过大（{lit_len} 字节），已跳过完整下载"));
                }
            } else {
                untagged_lines.push(line_str);
            }
        }
    }

    async fn list_folders(&mut self) -> Result<Vec<MailFolderInfo>> {
        let resp = self.command(r#"LIST "" "*""#).await?;
        if !resp.ok {
            return Ok(vec![MailFolderInfo {
                name: "INBOX".into(),
                display_name: "收件箱".into(),
                role: "inbox".into(),
                delimiter: "/".into(),
            }]);
        }
        let mut folders = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for line in &resp.untagged_lines {
            if let Some(info) = parse_imap_list_line(line) {
                if seen.insert(info.name.clone()) {
                    folders.push(info);
                }
            }
        }
        if !folders.iter().any(|f| f.role == "inbox") {
            folders.insert(
                0,
                MailFolderInfo {
                    name: "INBOX".into(),
                    display_name: "收件箱".into(),
                    role: "inbox".into(),
                    delimiter: "/".into(),
                },
            );
        }
        Ok(folders)
    }

    async fn select_folder(&mut self, folder: &str) -> Result<()> {
        let resp = self.command(&format!("SELECT {}", imap_quote(folder))).await?;
        if !resp.ok {
            return Err(anyhow!("无法打开文件夹 {folder}: {}", resp.status_line));
        }
        Ok(())
    }

    async fn search_all_uids(&mut self) -> Result<Vec<i64>> {
        let resp = self.command("UID SEARCH ALL").await?;
        if !resp.ok {
            return Err(anyhow!("检索邮件 UID 失败: {}", resp.status_line));
        }
        let mut uids = Vec::new();
        for line in &resp.untagged_lines {
            if let Some(rest) = line.strip_prefix("* SEARCH") {
                for tok in rest.split_whitespace() {
                    if let Ok(u) = tok.parse::<i64>() {
                        if u > 0 {
                            uids.push(u);
                        }
                    }
                }
            }
        }
        uids.sort_unstable();
        Ok(uids)
    }

    async fn fetch_uid_flags_and_sizes(&mut self, uids: &[i64]) -> Result<HashMap<i64, (bool, bool, usize)>> {
        if uids.is_empty() {
            return Ok(HashMap::new());
        }
        let list = uids.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
        let resp = self
            .command(&format!("UID FETCH {list} (UID FLAGS RFC822.SIZE)"))
            .await?;
        let mut map = HashMap::new();
        if !resp.ok {
            return Ok(map);
        }
        static RE_UID: OnceLock<Regex> = OnceLock::new();
        static RE_SIZE: OnceLock<Regex> = OnceLock::new();
        static RE_FLAGS: OnceLock<Regex> = OnceLock::new();
        let re_uid = RE_UID.get_or_init(|| Regex::new(r"(?i)\bUID\s+(\d+)").unwrap());
        let re_size = RE_SIZE.get_or_init(|| Regex::new(r"(?i)\bRFC822\.SIZE\s+(\d+)").unwrap());
        let re_flags = RE_FLAGS.get_or_init(|| Regex::new(r"(?i)\bFLAGS\s*\(([^)]*)\)").unwrap());

        for line in &resp.untagged_lines {
            if !line.contains("FETCH") {
                continue;
            }
            let Some(uid) = re_uid.captures(line).and_then(|c| c.get(1)).and_then(|m| m.as_str().parse::<i64>().ok()) else {
                continue;
            };
            let size = re_size
                .captures(line)
                .and_then(|c| c.get(1))
                .and_then(|m| m.as_str().parse::<usize>().ok())
                .unwrap_or(0);
            let flags_str = re_flags
                .captures(line)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str())
                .unwrap_or("");
            let is_read = flags_str.to_ascii_lowercase().contains("\\seen");
            let is_starred = flags_str.to_ascii_lowercase().contains("\\flagged");
            map.insert(uid, (is_read, is_starred, size));
        }
        Ok(map)
    }

    async fn fetch_single_message(
        &mut self,
        folder: &str,
        folder_role: &str,
        uid: i64,
        is_read: bool,
        is_starred: bool,
        size_hint: usize,
    ) -> Result<FetchedMailMessage> {
        let query = if size_hint > MAX_FULL_FETCH_BYTES {
            format!("UID FETCH {uid} (UID FLAGS BODY.PEEK[HEADER] BODY.PEEK[TEXT]<0.262144>)")
        } else {
            format!("UID FETCH {uid} (UID FLAGS BODY.PEEK[])")
        };
        let resp = self.command(&query).await?;
        if !resp.ok {
            return Err(anyhow!("拉取邮件 UID={uid} 失败: {}", resp.status_line));
        }

        let raw_bytes: Vec<u8> = if size_hint > MAX_FULL_FETCH_BYTES && resp.literals.len() >= 2 {
            let mut combined = Vec::with_capacity(resp.literals[0].len() + resp.literals[1].len() + 4);
            combined.extend_from_slice(&resp.literals[0]);
            if !combined.ends_with(b"\r\n\r\n") && !combined.ends_with(b"\n\n") {
                combined.extend_from_slice(b"\r\n");
            }
            combined.extend_from_slice(&resp.literals[1]);
            combined
        } else if let Some(first) = resp.literals.into_iter().max_by_key(|v| v.len()) {
            first
        } else {
            Vec::new()
        };

        let mut parsed = parse_rfc822_message(&raw_bytes, folder, folder_role, uid);
        parsed.is_read = is_read;
        parsed.is_starred = is_starred;
        Ok(parsed)
    }

    async fn store_flag(&mut self, folder: &str, uid: i64, add: bool, flag: &str) -> Result<()> {
        self.select_folder(folder).await?;
        let op = if add { "+FLAGS.SILENT" } else { "-FLAGS.SILENT" };
        let resp = self
            .command(&format!("UID STORE {uid} {op} ({flag})"))
            .await?;
        if !resp.ok {
            return Err(anyhow!("同步邮件状态失败: {}", resp.status_line));
        }
        Ok(())
    }

    async fn delete_uid(&mut self, folder: &str, uid: i64) -> Result<()> {
        self.store_flag(folder, uid, true, "\\Deleted").await?;
        let _ = self.command("EXPUNGE").await;
        Ok(())
    }

    async fn logout(mut self) {
        let _ = self.command("LOGOUT").await;
    }
}

/// 解析 IMAP `LIST` 行并解码 Modified UTF-7 文件夹名
fn parse_imap_list_line(line: &str) -> Option<MailFolderInfo> {
    let rest = line.strip_prefix("* LIST ")?;
    let attr_start = rest.find('(')?;
    let attr_end = rest[attr_start..].find(')')? + attr_start;
    let attrs = rest[attr_start + 1..attr_end].to_ascii_lowercase();
    if attrs.contains("\\noselect") {
        return None;
    }

    let after_attrs = rest[attr_end + 1..].trim_start();
    let (delimiter, after_delim) = if let Some(s) = after_attrs.strip_prefix("NIL") {
        ("/".to_string(), s.trim_start())
    } else if after_attrs.starts_with('"') {
        let end_q = after_attrs[1..].find('"')? + 1;
        (after_attrs[1..end_q].to_string(), after_attrs[end_q + 1..].trim_start())
    } else {
        let sp = after_attrs.find(' ')?;
        (after_attrs[..sp].to_string(), after_attrs[sp + 1..].trim_start())
    };

    let raw_name = if after_delim.starts_with('"') && after_delim.ends_with('"') && after_delim.len() >= 2 {
        after_delim[1..after_delim.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    } else {
        after_delim.trim().to_string()
    };

    if raw_name.is_empty() {
        return None;
    }

    let decoded = decode_imap_utf7(&raw_name);
    let lower = decoded.to_ascii_lowercase();
    let role = if lower == "inbox" || raw_name.eq_ignore_ascii_case("INBOX") {
        "inbox"
    } else if attrs.contains("\\sent")
        || lower.contains("sent")
        || decoded.contains("已发送")
        || decoded.contains("寄件")
    {
        "sent"
    } else if attrs.contains("\\drafts")
        || lower.contains("draft")
        || decoded.contains("草稿")
    {
        "drafts"
    } else if attrs.contains("\\trash")
        || lower.contains("trash")
        || lower.contains("deleted")
        || decoded.contains("已删除")
        || decoded.contains("废纸篓")
    {
        "trash"
    } else if attrs.contains("\\junk")
        || lower.contains("junk")
        || lower.contains("spam")
        || decoded.contains("垃圾")
        || decoded.contains("广告")
    {
        "junk"
    } else if attrs.contains("\\archive")
        || attrs.contains("\\all")
        || lower.contains("archive")
        || decoded.contains("归档")
        || decoded.contains("所有邮件")
    {
        "archive"
    } else {
        "other"
    };

    let display_name = match role {
        "inbox" => "收件箱".to_string(),
        "sent" if decoded.eq_ignore_ascii_case("Sent") || decoded.eq_ignore_ascii_case("Sent Messages") || decoded.eq_ignore_ascii_case("Sent Items") => "已发送".to_string(),
        "drafts" if decoded.eq_ignore_ascii_case("Drafts") => "草稿箱".to_string(),
        "trash" if decoded.eq_ignore_ascii_case("Trash") || decoded.eq_ignore_ascii_case("Deleted") || decoded.eq_ignore_ascii_case("Deleted Messages") => "已删除".to_string(),
        "junk" if decoded.eq_ignore_ascii_case("Junk") || decoded.eq_ignore_ascii_case("Spam") => "垃圾邮件".to_string(),
        _ => decoded,
    };

    Some(MailFolderInfo {
        name: raw_name,
        display_name,
        role: role.to_string(),
        delimiter,
    })
}

/// RFC 3501 §5.1.3 IMAP Modified UTF-7 解码（将 `&UXZO1mWHTvZZOQ-` 还原为中文文件夹名）
pub fn decode_imap_utf7(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'-' {
                out.push('&');
                i += 2;
                continue;
            }
            if let Some(rel_end) = bytes[i + 1..].iter().position(|&b| b == b'-') {
                let b64_slice = &input[i + 1..i + 1 + rel_end];
                let mut std_b64 = b64_slice.replace(',', "/");
                while std_b64.len() % 4 != 0 {
                    std_b64.push('=');
                }
                if let Ok(raw_utf16) = B64.decode(std_b64.as_bytes()) {
                    let units: Vec<u16> = raw_utf16
                        .chunks_exact(2)
                        .map(|c| u16::from_be_bytes([c[0], c[1]]))
                        .collect();
                    if let Ok(decoded) = String::from_utf16(&units) {
                        out.push_str(&decoded);
                        i += rel_end + 2;
                        continue;
                    }
                }
            }
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

// ============================================================================
// SMTP 客户端
// ============================================================================

struct SmtpClient {
    conn: MailConn,
}

impl SmtpClient {
    async fn read_reply(&mut self) -> Result<(u16, String)> {
        let mut full = String::new();
        let mut code = 0u16;
        loop {
            let bytes = self.conn.read_line_bytes().await?;
            let line = String::from_utf8_lossy(&bytes).trim_end_matches(&['\r', '\n'][..]).to_string();
            if line.len() >= 3 {
                if let Ok(c) = line[..3].parse::<u16>() {
                    code = c;
                }
            }
            if !full.is_empty() {
                full.push('\n');
            }
            full.push_str(&line);
            if line.len() < 4 || line.as_bytes()[3] != b'-' {
                break;
            }
        }
        Ok((code, full))
    }

    async fn cmd(&mut self, line: &str) -> Result<(u16, String)> {
        let wire = format!("{line}\r\n");
        self.conn.write_all_flush(wire.as_bytes()).await?;
        self.read_reply().await
    }

    async fn connect_and_auth(cfg: &MailAccountConfig) -> Result<Self> {
        let conn = MailConn::connect(&cfg.smtp_host, cfg.smtp_port, &cfg.smtp_security).await?;
        let mut client = Self { conn };

        let (code, msg) = client.read_reply().await?;
        if code != 220 {
            return Err(anyhow!("SMTP 欢迎握手异常 ({code}): {msg}"));
        }

        let (ehlo_code, mut ehlo_msg) = client.cmd("EHLO readx.local").await?;
        if ehlo_code != 250 {
            let (helo_code, helo_msg) = client.cmd("HELO readx.local").await?;
            if helo_code != 250 {
                return Err(anyhow!("SMTP EHLO/HELO 失败 ({helo_code}): {helo_msg}"));
            }
        }

        if cfg.smtp_security.eq_ignore_ascii_case("starttls") {
            let (st_code, st_msg) = client.cmd("STARTTLS").await?;
            if st_code != 220 {
                return Err(anyhow!("SMTP STARTTLS 升级失败 ({st_code}): {st_msg}"));
            }
            client.conn = client.conn.upgrade_starttls(&cfg.smtp_host).await?;
            let (c2, m2) = client.cmd("EHLO readx.local").await?;
            if c2 != 250 {
                return Err(anyhow!("STARTTLS 后 EHLO 失败 ({c2}): {m2}"));
            }
            ehlo_msg = m2;
        }

        let login_user = if cfg.username.trim().is_empty() {
            cfg.email.trim()
        } else {
            cfg.username.trim()
        };

        if cfg.auth_mode.eq_ignore_ascii_case("xoauth2") {
            let raw = format!("user={login_user}\x01auth=Bearer {}\x01\x01", cfg.secret.trim());
            let (c, m) = client.cmd(&format!("AUTH XOAUTH2 {}", B64.encode(raw.as_bytes()))).await?;
            if c != 235 {
                if c == 334 {
                    let _ = client.cmd("").await;
                }
                return Err(anyhow!("SMTP XOAUTH2 认证失败 ({c}): {m}"));
            }
        } else {
            let ehlo_upper = ehlo_msg.to_ascii_uppercase();
            let try_login_first = ehlo_upper.contains("LOGIN") || !ehlo_upper.contains("PLAIN");
            if try_login_first {
                let (c1, m1) = client.cmd("AUTH LOGIN").await?;
                if c1 == 334 {
                    let (c2, m2) = client.cmd(&B64.encode(login_user.as_bytes())).await?;
                    if c2 != 334 {
                        return Err(anyhow!("SMTP 用户名认证失败 ({c2}): {m2}"));
                    }
                    let (c3, m3) = client.cmd(&B64.encode(cfg.secret.as_bytes())).await?;
                    if c3 != 235 {
                        return Err(anyhow!("SMTP 密码/授权码认证失败 ({c3}): {m3}"));
                    }
                } else {
                    // 回退 AUTH PLAIN
                    let plain = format!("\0{login_user}\0{}", cfg.secret);
                    let (cp, mp) = client.cmd(&format!("AUTH PLAIN {}", B64.encode(plain.as_bytes()))).await?;
                    if cp != 235 {
                        return Err(anyhow!("SMTP 登录认证失败 ({c1}/{cp}): {m1} | {mp}"));
                    }
                }
            } else {
                let plain = format!("\0{login_user}\0{}", cfg.secret);
                let (cp, mp) = client.cmd(&format!("AUTH PLAIN {}", B64.encode(plain.as_bytes()))).await?;
                if cp != 235 {
                    return Err(anyhow!("SMTP PLAIN 认证失败 ({cp}): {mp}"));
                }
            }
        }

        Ok(client)
    }

    async fn send_message(&mut self, mail: &OutgoingMail) -> Result<String> {
        let from_addr = extract_bare_email(&mail.from_email);
        if from_addr.is_empty() {
            return Err(anyhow!("发件人邮箱地址为空"));
        }
        let mut all_rcpts = Vec::new();
        for addr in mail.to.iter().chain(mail.cc.iter()).chain(mail.bcc.iter()) {
            let bare = extract_bare_email(addr);
            if !bare.is_empty() && !all_rcpts.contains(&bare) {
                all_rcpts.push(bare);
            }
        }
        if all_rcpts.is_empty() {
            return Err(anyhow!("请至少填写一位有效收件人"));
        }

        let (c_from, m_from) = self.cmd(&format!("MAIL FROM:<{from_addr}>")).await?;
        if c_from != 250 {
            return Err(anyhow!("SMTP MAIL FROM 被拒绝 ({c_from}): {m_from}"));
        }

        for rcpt in &all_rcpts {
            let (c_r, m_r) = self.cmd(&format!("RCPT TO:<{rcpt}>")).await?;
            if c_r != 250 && c_r != 251 {
                return Err(anyhow!("收件人 {rcpt} 被拒绝 ({c_r}): {m_r}"));
            }
        }

        let (c_data, m_data) = self.cmd("DATA").await?;
        if c_data != 354 {
            return Err(anyhow!("SMTP DATA 阶段失败 ({c_data}): {m_data}"));
        }

        let domain = from_addr.split('@').nth(1).unwrap_or("readx.local");
        let msg_id = format!("<readx-{}@{domain}>", Uuid::new_v4().simple());
        let rfc5322 = build_rfc5322_message(mail, &msg_id);
        let stuffed = dot_stuff_smtp(&rfc5322);

        self.conn.write_all_flush(stuffed.as_bytes()).await?;
        self.conn.write_all_flush(b"\r\n.\r\n").await?;
        let (c_end, m_end) = self.read_reply().await?;
        if c_end != 250 {
            return Err(anyhow!("邮件提交失败 ({c_end}): {m_end}"));
        }
        Ok(msg_id)
    }

    async fn quit(mut self) {
        let _ = self.cmd("QUIT").await;
    }
}

fn sanitize_header_line(raw: &str) -> String {
    raw.chars()
        .filter(|&c| c != '\r' && c != '\n' && c != '\0')
        .collect::<String>()
        .trim()
        .to_string()
}

fn encode_rfc2047_if_needed(text: &str) -> String {
    let clean = sanitize_header_line(text);
    if clean.is_ascii() {
        return clean;
    }
    format!("=?UTF-8?B?{}?=", B64.encode(clean.as_bytes()))
}

fn format_mailbox_header(name: &str, email: &str) -> String {
    let bare = sanitize_header_line(&extract_bare_email(email));
    let trimmed_name = sanitize_header_line(name);
    if trimmed_name.is_empty() || trimmed_name.eq_ignore_ascii_case(&bare) {
        format!("<{bare}>")
    } else {
        format!("{} <{bare}>", encode_rfc2047_if_needed(&trimmed_name))
    }
}

fn format_single_recipient_header(addr: &str) -> Option<String> {
    let clean = sanitize_header_line(addr);
    if clean.is_empty() {
        return None;
    }
    let (name, bare) = parse_sender_header(&clean);
    let bare_clean = sanitize_header_line(&bare);
    if bare_clean.is_empty() || !bare_clean.contains('@') {
        return None;
    }
    let name_clean = sanitize_header_line(&name);
    if name_clean.is_empty() || name_clean.eq_ignore_ascii_case(&bare_clean) {
        Some(format!("<{bare_clean}>"))
    } else {
        Some(format!("{} <{bare_clean}>", encode_rfc2047_if_needed(&name_clean)))
    }
}

fn format_address_list_header(addrs: &[String]) -> String {
    addrs
        .iter()
        .filter_map(|a| format_single_recipient_header(a))
        .collect::<Vec<_>>()
        .join(", ")
}

fn build_rfc5322_message(mail: &OutgoingMail, message_id: &str) -> String {
    let mut out = String::new();
    let date_str = Utc::now().to_rfc2822();
    let msg_id_clean = sanitize_header_line(message_id);
    out.push_str(&format!("Date: {date_str}\r\n"));
    out.push_str(&format!("Message-ID: {msg_id_clean}\r\n"));
    out.push_str(&format!(
        "From: {}\r\n",
        format_mailbox_header(&mail.from_name, &mail.from_email)
    ));
    let to_formatted = format_address_list_header(&mail.to);
    if !to_formatted.is_empty() {
        out.push_str(&format!("To: {to_formatted}\r\n"));
    }
    let cc_formatted = format_address_list_header(&mail.cc);
    if !cc_formatted.is_empty() {
        out.push_str(&format!("Cc: {cc_formatted}\r\n"));
    }
    out.push_str(&format!(
        "Subject: {}\r\n",
        encode_rfc2047_if_needed(&mail.subject)
    ));
    if let Some(ref irt) = mail.in_reply_to {
        let clean_irt = sanitize_header_line(irt);
        if !clean_irt.is_empty() {
            out.push_str(&format!("In-Reply-To: {clean_irt}\r\n"));
        }
    }
    if let Some(ref refs) = mail.references {
        let clean_refs = sanitize_header_line(refs);
        if !clean_refs.is_empty() {
            out.push_str(&format!("References: {clean_refs}\r\n"));
        }
    }
    out.push_str("MIME-Version: 1.0\r\n");
    out.push_str(concat!("X-Mailer: ReadX Mail ", env!("CARGO_PKG_VERSION"), "\r\n"));

    if let Some(ref html) = mail.body_html {
        if !html.trim().is_empty() {
            let boundary = format!("readx_alt_{}", Uuid::new_v4().simple());
            out.push_str(&format!(
                "Content-Type: multipart/alternative; boundary=\"{boundary}\"\r\n\r\n"
            ));
            out.push_str(&format!("--{boundary}\r\n"));
            out.push_str("Content-Type: text/plain; charset=UTF-8\r\n");
            out.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
            out.push_str(&wrap_base64(mail.body_text.as_bytes()));
            out.push_str(&format!("\r\n--{boundary}\r\n"));
            out.push_str("Content-Type: text/html; charset=UTF-8\r\n");
            out.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
            out.push_str(&wrap_base64(html.as_bytes()));
            out.push_str(&format!("\r\n--{boundary}--\r\n"));
            return out;
        }
    }

    out.push_str("Content-Type: text/plain; charset=UTF-8\r\n");
    out.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
    out.push_str(&wrap_base64(mail.body_text.as_bytes()));
    out
}

fn wrap_base64(data: &[u8]) -> String {
    let encoded = B64.encode(data);
    let mut out = String::with_capacity(encoded.len() + encoded.len() / 38);
    for (idx, chunk) in encoded.as_bytes().chunks(76).enumerate() {
        if idx > 0 {
            out.push_str("\r\n");
        }
        if let Ok(s) = std::str::from_utf8(chunk) {
            out.push_str(s);
        }
    }
    out
}

fn dot_stuff_smtp(msg: &str) -> String {
    let normalized = msg.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(normalized.len() + 64);
    for (i, line) in normalized.split('\n').enumerate() {
        if i > 0 {
            out.push_str("\r\n");
        }
        if line.starts_with('.') {
            out.push('.');
        }
        out.push_str(line);
    }
    out
}

// ============================================================================
// 高层操作：测试连接 / 同步文件夹与邮件 / 发信 / 状态同步
// ============================================================================

pub async fn test_connection(cfg: &MailAccountConfig) -> MailTestResult {
    let started = std::time::Instant::now();
    let (imap_res, smtp_res) = tokio::join!(
        async {
            match ImapClient::connect_and_login(cfg).await {
                Ok(mut client) => {
                    let folders = client.list_folders().await.unwrap_or_default();
                    let count = folders.len();
                    client.logout().await;
                    (true, format!("IMAP 登录成功，发现 {count} 个邮箱文件夹"), folders)
                }
                Err(e) => (false, format!("{e:#}"), Vec::new()),
            }
        },
        async {
            match SmtpClient::connect_and_auth(cfg).await {
                Ok(client) => {
                    client.quit().await;
                    (true, "SMTP 认证成功，可正常发信".to_string())
                }
                Err(e) => (false, format!("{e:#}")),
            }
        }
    );

    let (imap_ok, imap_message, folders) = imap_res;
    let (smtp_ok, smtp_message) = smtp_res;
    MailTestResult {
        ok: imap_ok && smtp_ok,
        imap_ok,
        imap_message,
        smtp_ok,
        smtp_message,
        folders,
        latency_ms: started.elapsed().as_millis() as u64,
    }
}

pub struct SyncReport {
    pub folders: Vec<MailFolderInfo>,
    pub fetched: Vec<FetchedMailMessage>,
    pub flag_updates: Vec<(String, i64, bool, bool)>,
}

pub async fn sync_account_messages(
    cfg: &MailAccountConfig,
    folder_filter: Option<&str>,
    limit: usize,
    existing_uids_by_folder: &HashMap<String, std::collections::HashSet<i64>>,
) -> Result<SyncReport> {
    let mut client = ImapClient::connect_and_login(cfg).await?;
    let folders = client.list_folders().await?;

    // 决定本次同步哪些文件夹（默认同步收件箱 + 已发送）
    let mut targets: Vec<MailFolderInfo> = Vec::new();
    if let Some(req_folder) = folder_filter.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if let Some(found) = folders
            .iter()
            .find(|f| f.name.eq_ignore_ascii_case(req_folder) || f.role.eq_ignore_ascii_case(req_folder))
        {
            targets.push(found.clone());
        } else {
            targets.push(MailFolderInfo {
                name: req_folder.to_string(),
                display_name: req_folder.to_string(),
                role: if req_folder.eq_ignore_ascii_case("INBOX") { "inbox" } else { "other" }.to_string(),
                delimiter: "/".to_string(),
            });
        }
    } else {
        if let Some(inbox) = folders.iter().find(|f| f.role == "inbox") {
            targets.push(inbox.clone());
        }
        if let Some(sent) = folders.iter().find(|f| f.role == "sent") {
            targets.push(sent.clone());
        }
    }

    let mut fetched = Vec::new();
    let mut flag_updates = Vec::new();
    let per_folder_limit = limit.clamp(5, 80);

    for target in &targets {
        if client.select_folder(&target.name).await.is_err() {
            continue;
        }
        let all_uids = match client.search_all_uids().await {
            Ok(u) => u,
            Err(_) => continue,
        };
        if all_uids.is_empty() {
            continue;
        }
        // 取最新 N 封（按 UID 降序）
        let cap = if target.role == "sent" && folder_filter.is_none() {
            per_folder_limit.min(15)
        } else {
            per_folder_limit
        };
        let recent_uids: Vec<i64> = all_uids.into_iter().rev().take(cap).collect();
        let meta_map = client
            .fetch_uid_flags_and_sizes(&recent_uids)
            .await
            .unwrap_or_default();

        let existing = existing_uids_by_folder.get(&target.name);
        for uid in recent_uids {
            let (is_read, is_starred, size_hint) = meta_map.get(&uid).copied().unwrap_or((false, false, 0));
            if existing.is_some_and(|set| set.contains(&uid)) {
                flag_updates.push((target.name.clone(), uid, is_read, is_starred));
                continue;
            }
            if let Ok(msg) = client
                .fetch_single_message(&target.name, &target.role, uid, is_read, is_starred, size_hint)
                .await
            {
                fetched.push(msg);
            }
        }
    }

    client.logout().await;
    Ok(SyncReport {
        folders,
        fetched,
        flag_updates,
    })
}

pub async fn send_mail(cfg: &MailAccountConfig, mail: &OutgoingMail) -> Result<String> {
    let mut client = SmtpClient::connect_and_auth(cfg).await?;
    let msg_id = client.send_message(mail).await?;
    client.quit().await;
    Ok(msg_id)
}

pub async fn sync_message_flag_remote(
    cfg: &MailAccountConfig,
    folder: &str,
    uid: i64,
    set_read: Option<bool>,
    set_starred: Option<bool>,
) -> Result<()> {
    if uid <= 0 {
        return Ok(());
    }
    let mut client = ImapClient::connect_and_login(cfg).await?;
    if let Some(read) = set_read {
        client.store_flag(folder, uid, read, "\\Seen").await?;
    }
    if let Some(starred) = set_starred {
        client.store_flag(folder, uid, starred, "\\Flagged").await?;
    }
    client.logout().await;
    Ok(())
}

pub async fn delete_message_remote(cfg: &MailAccountConfig, folder: &str, uid: i64) -> Result<()> {
    if uid <= 0 {
        return Ok(());
    }
    let mut client = ImapClient::connect_and_login(cfg).await?;
    client.delete_uid(folder, uid).await?;
    client.logout().await;
    Ok(())
}

fn url_encode_form_val(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

pub fn infer_oauth2_token_url(provider: &str, email: &str, imap_host: &str) -> String {
    let p = provider.trim().to_ascii_lowercase();
    let e = email.trim().to_ascii_lowercase();
    let h = imap_host.trim().to_ascii_lowercase();
    if p == "gmail" || e.ends_with("@gmail.com") || e.ends_with("@googlemail.com") || h.contains("gmail.com") {
        concat!("https://oauth2.google", "apis.com/token").to_string()
    } else if p == "outlook"
        || h.contains("office365.com")
        || h.contains("outlook.com")
        || e.ends_with("@outlook.com")
        || e.ends_with("@hotmail.com")
        || e.ends_with("@live.com")
    {
        concat!("https://login.microsoft", "online.com/common/oauth2/v2.0/token").to_string()
    } else {
        String::new()
    }
}

/// 使用 OAuth2 `refresh_token` 自动换取最新 Bearer Access Token 与过期时间戳（Unix 秒）
pub async fn refresh_xoauth2_access_token(
    cfg: &MailAccountConfig,
    oauth: &MailOAuthConfig,
) -> Result<(String, i64)> {
    let refresh_tok = oauth.refresh_token.trim();
    let client_id = oauth.client_id.trim();
    if refresh_tok.is_empty() || client_id.is_empty() {
        return Err(anyhow!("未配置 OAuth2 Client ID 或 Refresh Token"));
    }
    let token_url = if !oauth.token_url.trim().is_empty() {
        oauth.token_url.trim().to_string()
    } else {
        infer_oauth2_token_url(&cfg.provider, &cfg.email, &cfg.imap_host)
    };
    if token_url.is_empty() {
        return Err(anyhow!("无法推断该邮箱的 OAuth2 Token Endpoint，请手动填写 Token URL"));
    }

    let mut form_pairs = vec![
        ("grant_type", "refresh_token".to_string()),
        ("client_id", client_id.to_string()),
        ("refresh_token", refresh_tok.to_string()),
    ];
    if !oauth.client_secret.trim().is_empty() {
        form_pairs.push(("client_secret", oauth.client_secret.trim().to_string()));
    }
    let body_encoded = form_pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={}", url_encode_form_val(&v)))
        .collect::<Vec<_>>()
        .join("&");

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .context("构建 OAuth2 HTTP 客户端失败")?;
    let resp = client
        .post(&token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .body(body_encoded)
        .send()
        .await
        .with_context(|| format!("请求 OAuth2 Token 端点失败 ({token_url})"))?;

    let status = resp.status();
    let json_val: serde_json::Value = resp
        .json()
        .await
        .context("解析 OAuth2 Token 响应 JSON 失败")?;

    if !status.is_success() {
        let err_desc = json_val
            .get("error_description")
            .or_else(|| json_val.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("OAuth2 令牌刷新被拒绝");
        return Err(anyhow!("OAuth2 自动续期失败 (HTTP {}): {}", status.as_u16(), err_desc));
    }

    let access_token = json_val
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("OAuth2 响应缺少 access_token"))?
        .to_string();
    let expires_in = json_val
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600)
        .clamp(60, 86400 * 30);
    let expires_at = Utc::now().timestamp() + expires_in;
    Ok((access_token, expires_at))
}

/// 按需从远端 IMAP 服务器完整拉取指定 UID 邮件的所有二进制附件（支持最大 48 MB 学术论文附件）
pub async fn fetch_message_attachments_remote(
    cfg: &MailAccountConfig,
    folder: &str,
    uid: i64,
) -> Result<Vec<FetchedMailAttachment>> {
    if uid <= 0 {
        return Err(anyhow!("该邮件无有效远端 UID，无法从 IMAP 重新拉取附件"));
    }
    let mut client = ImapClient::connect_and_login(cfg).await?;
    client.select_folder(folder).await?;
    let resp = client
        .command(&format!("UID FETCH {uid} (UID BODY.PEEK[])"))
        .await?;
    client.logout().await;
    if !resp.ok {
        return Err(anyhow!("从服务器拉取邮件附件失败: {}", resp.status_line));
    }
    let raw_bytes = resp
        .literals
        .into_iter()
        .max_by_key(|v| v.len())
        .ok_or_else(|| anyhow!("服务器未返回完整邮件体"))?;
    let parsed = parse_rfc822_message(&raw_bytes, folder, "inbox", uid);
    Ok(parsed.attachment_blobs)
}

// ============================================================================
// RFC 5322 / MIME / RFC 2047 / 中文字符集解析引擎
// ============================================================================

fn parse_rfc822_message(raw: &[u8], folder: &str, folder_role: &str, uid: i64) -> FetchedMailMessage {
    let (header_bytes, body_bytes) = split_headers_and_body(raw);
    let headers = parse_headers_map(header_bytes);

    let message_id = headers.get("message-id").cloned().unwrap_or_default().trim().to_string();
    let subject = decode_rfc2047_words(headers.get("subject").map(|s| s.as_str()).unwrap_or("(无主题)"));
    let from_raw = decode_rfc2047_words(headers.get("from").map(|s| s.as_str()).unwrap_or(""));
    let (sender_name, sender_email) = parse_sender_header(&from_raw);
    let to_addrs = decode_rfc2047_words(headers.get("to").map(|s| s.as_str()).unwrap_or(""));
    let cc_addrs = decode_rfc2047_words(headers.get("cc").map(|s| s.as_str()).unwrap_or(""));
    let date_header = headers.get("date").cloned().unwrap_or_default();
    let sent_at = parse_email_date_iso(&date_header);

    let mut acc = MimeCollector::default();
    extract_mime_part(&headers, body_bytes, &mut acc, 0);

    let body_text = acc.plain_parts.join("\n\n").trim().to_string();
    let body_html = acc.html_parts.join("\n").trim().to_string();
    let snippet = build_snippet(&body_text, &body_html);

    FetchedMailMessage {
        folder: folder.to_string(),
        folder_role: folder_role.to_string(),
        uid,
        message_id,
        subject: if subject.trim().is_empty() { "(无主题)".into() } else { subject },
        sender_name,
        sender_email,
        to_addrs,
        cc_addrs,
        date_header,
        sent_at,
        snippet,
        body_text,
        body_html,
        is_read: false,
        is_starred: false,
        attachments: acc.attachments,
        attachment_blobs: acc.attachment_blobs,
    }
}

#[derive(Default)]
struct MimeCollector {
    plain_parts: Vec<String>,
    html_parts: Vec<String>,
    attachments: Vec<MailAttachmentMeta>,
    attachment_blobs: Vec<FetchedMailAttachment>,
}

fn split_headers_and_body(raw: &[u8]) -> (&[u8], &[u8]) {
    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
        return (&raw[..pos], &raw[pos + 4..]);
    }
    if let Some(pos) = raw.windows(2).position(|w| w == b"\n\n") {
        return (&raw[..pos], &raw[pos + 2..]);
    }
    (raw, &[])
}

fn parse_headers_map(header_bytes: &[u8]) -> HashMap<String, String> {
    let raw_str = String::from_utf8_lossy(header_bytes);
    let mut map: HashMap<String, String> = HashMap::new();
    let mut current_key: Option<String> = None;

    for line in raw_str.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            if let Some(ref k) = current_key {
                if let Some(val) = map.get_mut(k) {
                    val.push(' ');
                    val.push_str(line.trim());
                }
            }
        } else if let Some(colon) = line.find(':') {
            let key = line[..colon].trim().to_ascii_lowercase();
            let val = line[colon + 1..].trim().to_string();
            current_key = Some(key.clone());
            map.entry(key)
                .and_modify(|e| {
                    e.push_str(", ");
                    e.push_str(&val);
                })
                .or_insert(val);
        }
    }
    map
}

fn extract_mime_part(
    headers: &HashMap<String, String>,
    body: &[u8],
    acc: &mut MimeCollector,
    depth: usize,
) {
    if depth > 8 {
        return;
    }
    let ct_raw = headers
        .get("content-type")
        .map(|s| s.as_str())
        .unwrap_or("text/plain; charset=utf-8");
    let ct_lower = ct_raw.to_ascii_lowercase();
    let mime_type = ct_lower
        .split(';')
        .next()
        .unwrap_or("text/plain")
        .trim()
        .to_string();
    let cte = headers
        .get("content-transfer-encoding")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let cd = headers
        .get("content-disposition")
        .map(|s| s.as_str())
        .unwrap_or("");

    if mime_type.starts_with("multipart/") {
        if let Some(boundary) = extract_header_param(ct_raw, "boundary") {
            let marker = format!("--{boundary}");
            let parts = split_multipart_body(body, marker.as_bytes());
            for part in parts {
                let (p_hdr_bytes, p_body) = split_headers_and_body(part);
                let p_headers = parse_headers_map(p_hdr_bytes);
                extract_mime_part(&p_headers, p_body, acc, depth + 1);
            }
            return;
        }
    }

    let decoded_bytes = decode_transfer_encoding(body, &cte);

    let filename = extract_header_param(cd, "filename")
        .or_else(|| extract_header_param(ct_raw, "name"))
        .map(|f| decode_rfc2047_words(&f));
    let is_attachment = cd.to_ascii_lowercase().starts_with("attachment")
        || (filename.is_some() && !mime_type.starts_with("text/"))
        || mime_type == "application/pdf"
        || mime_type == "application/epub+zip";

    if is_attachment {
        let fallback_ext = if mime_type == "application/pdf" {
            "paper.pdf"
        } else if mime_type == "application/epub+zip" {
            "book.epub"
        } else {
            "attachment.bin"
        };
        let meta = MailAttachmentMeta {
            filename: filename.unwrap_or_else(|| fallback_ext.into()),
            content_type: mime_type,
            size: decoded_bytes.len(),
        };
        acc.attachments.push(meta.clone());
        acc.attachment_blobs.push(FetchedMailAttachment {
            meta,
            data: decoded_bytes,
        });
        return;
    }

    let charset = extract_header_param(ct_raw, "charset").unwrap_or_else(|| "utf-8".into());
    if mime_type == "text/html" {
        let txt = decode_charset_bytes(&decoded_bytes, &charset);
        if !txt.trim().is_empty() {
            acc.html_parts.push(txt);
        }
    } else if mime_type == "text/plain" || mime_type.starts_with("text/") {
        let txt = decode_charset_bytes(&decoded_bytes, &charset);
        if !txt.trim().is_empty() {
            acc.plain_parts.push(txt);
        }
    } else if let Some(fname) = filename {
        let meta = MailAttachmentMeta {
            filename: fname,
            content_type: mime_type,
            size: decoded_bytes.len(),
        };
        acc.attachments.push(meta.clone());
        acc.attachment_blobs.push(FetchedMailAttachment {
            meta,
            data: decoded_bytes,
        });
    }
}

fn split_multipart_body<'a>(body: &'a [u8], marker: &[u8]) -> Vec<&'a [u8]> {
    let mut parts = Vec::new();
    if marker.is_empty() || body.len() < marker.len() {
        return parts;
    }
    let mut positions = Vec::new();
    let mut i = 0;
    while i + marker.len() <= body.len() {
        if &body[i..i + marker.len()] == marker {
            positions.push(i);
            i += marker.len();
        } else {
            i += 1;
        }
    }
    for w in positions.windows(2) {
        let mut start = w[0] + marker.len();
        if start + 2 <= body.len() && &body[start..start + 2] == b"--" {
            break;
        }
        if start + 2 <= body.len() && &body[start..start + 2] == b"\r\n" {
            start += 2;
        } else if start < body.len() && body[start] == b'\n' {
            start += 1;
        }
        let mut end = w[1];
        while end > start && (body[end - 1] == b'\n' || body[end - 1] == b'\r') {
            end -= 1;
        }
        if start < end {
            parts.push(&body[start..end]);
        }
    }
    parts
}

fn extract_header_param(header_val: &str, param_name: &str) -> Option<String> {
    let target = param_name.to_ascii_lowercase();
    for seg in header_val.split(';').skip(1) {
        let trimmed = seg.trim();
        let Some(eq) = trimmed.find('=') else { continue };
        let k = trimmed[..eq].trim().to_ascii_lowercase();
        let k_clean = k.trim_end_matches('*');
        if k == target || k_clean == target {
            let mut v = trimmed[eq + 1..].trim().to_string();
            if v.starts_with('"') && v.ends_with('"') && v.len() >= 2 {
                v = v[1..v.len() - 1].to_string();
            }
            // 处理 RFC 2231 `UTF-8''%E4%B8%AD%E6%96%87.pdf`
            if k.ends_with('*') {
                if let Some(idx) = v.find("''") {
                    let pct = &v[idx + 2..];
                    v = percent_decode_utf8(pct);
                }
            }
            return Some(v);
        }
    }
    None
}

fn percent_decode_utf8(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn decode_transfer_encoding(body: &[u8], cte: &str) -> Vec<u8> {
    if cte == "base64" {
        let cleaned: Vec<u8> = body
            .iter()
            .copied()
            .filter(|b| !b.is_ascii_whitespace())
            .collect();
        if let Ok(decoded) = B64.decode(&cleaned) {
            return decoded;
        }
    } else if cte == "quoted-printable" {
        return decode_quoted_printable(body, false);
    }
    body.to_vec()
}

fn decode_quoted_printable(input: &[u8], underscore_to_space: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'=' {
            if i + 2 < input.len() && input[i + 1] == b'\r' && input[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < input.len() && input[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < input.len() {
                if let Ok(hex_s) = std::str::from_utf8(&input[i + 1..i + 3]) {
                    if let Ok(val) = u8::from_str_radix(hex_s, 16) {
                        out.push(val);
                        i += 3;
                        continue;
                    }
                }
            }
        } else if underscore_to_space && input[i] == b'_' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(input[i]);
        i += 1;
    }
    out
}

fn decode_charset_bytes(bytes: &[u8], charset: &str) -> String {
    let label = charset.trim().trim_matches('"').to_ascii_lowercase();
    let mapped = match label.as_str() {
        "" | "utf-8" | "utf8" => "utf-8",
        "gb2312" | "gbk" | "gb_2312-80" | "x-gbk" => "gb18030",
        "latin1" | "iso-8859-1" => "windows-1252",
        other => other,
    };
    if let Some(enc) = Encoding::for_label(mapped.as_bytes()) {
        let (cow, _, _) = enc.decode(bytes);
        cow.into_owned()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// 解码 RFC 2047 编码词（如 `=?UTF-8?B?...?=` / `=?GBK?Q?...?=`），并合并相邻编码词
pub fn decode_rfc2047_words(input: &str) -> String {
    static RE_BETWEEN: OnceLock<Regex> = OnceLock::new();
    static RE_WORD: OnceLock<Regex> = OnceLock::new();
    let re_between = RE_BETWEEN.get_or_init(|| Regex::new(r"\?=\s+=\?").unwrap());
    let re_word = RE_WORD.get_or_init(|| Regex::new(r"=\?([^?]+)\?([BbQq])\?([^?]*)\?=").unwrap());

    let collapsed = re_between.replace_all(input, "?==?");
    let result = re_word.replace_all(&collapsed, |caps: &regex::Captures| {
        let charset = &caps[1];
        let enc = &caps[2];
        let payload = &caps[3];
        let raw_bytes = if enc.eq_ignore_ascii_case("B") {
            B64.decode(payload.as_bytes()).unwrap_or_else(|_| payload.as_bytes().to_vec())
        } else {
            decode_quoted_printable(payload.as_bytes(), true)
        };
        decode_charset_bytes(&raw_bytes, charset)
    });
    result.trim().to_string()
}

pub fn extract_bare_email(input: &str) -> String {
    let trimmed = input.trim();
    if let (Some(l), Some(r)) = (trimmed.find('<'), trimmed.rfind('>')) {
        if r > l + 1 {
            return trimmed[l + 1..r].trim().to_string();
        }
    }
    trimmed.trim_matches('"').trim().to_string()
}

fn parse_sender_header(from_decoded: &str) -> (String, String) {
    let trimmed = from_decoded.trim();
    if let (Some(l), Some(r)) = (trimmed.find('<'), trimmed.rfind('>')) {
        if r > l + 1 {
            let email = trimmed[l + 1..r].trim().to_string();
            let name = trimmed[..l].trim().trim_matches('"').trim().to_string();
            return (
                if name.is_empty() { email.clone() } else { name },
                email,
            );
        }
    }
    let email = trimmed.trim_matches('"').to_string();
    (email.clone(), email)
}

fn parse_email_date_iso(date_header: &str) -> String {
    let trimmed = date_header.trim();
    if trimmed.is_empty() {
        return Utc::now().to_rfc3339();
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
        return dt.with_timezone(&Utc).to_rfc3339();
    }
    // 清理尾部括号时区注释，如 `Mon, 21 Dec 2026 09:00:00 +0800 (CST)`
    let stripped = if let Some(idx) = trimmed.rfind('(') {
        trimmed[..idx].trim()
    } else {
        trimmed
    };
    if let Ok(dt) = DateTime::parse_from_rfc2822(stripped) {
        return dt.with_timezone(&Utc).to_rfc3339();
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(stripped) {
        return dt.with_timezone(&Utc).to_rfc3339();
    }
    Utc::now().to_rfc3339()
}

fn build_snippet(plain: &str, html: &str) -> String {
    let base = if !plain.trim().is_empty() {
        plain.to_string()
    } else {
        strip_html_tags(html)
    };
    let collapsed: String = base.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(160).collect()
}

fn strip_html_tags(html: &str) -> String {
    static RE_STYLE: OnceLock<Regex> = OnceLock::new();
    static RE_SCRIPT: OnceLock<Regex> = OnceLock::new();
    static RE_TAG: OnceLock<Regex> = OnceLock::new();
    let re_style = RE_STYLE.get_or_init(|| Regex::new(r"(?is)<style[^>]*>.*?</style>").unwrap());
    let re_script = RE_SCRIPT.get_or_init(|| Regex::new(r"(?is)<script[^>]*>.*?</script>").unwrap());
    let re_tag = RE_TAG.get_or_init(|| Regex::new(r"<[^>]+>").unwrap());

    let s = re_style.replace_all(html, " ");
    let s = re_script.replace_all(&s, " ");
    let s = re_tag.replace_all(&s, " ");
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

// ============================================================================
// 学术邮件智能识别（arXiv 每日推送 / 审稿与返修通知 / PDF 论文附件 / 待办建议）
// ============================================================================

fn extract_html_hrefs(html: &str) -> String {
    static RE_HREF: OnceLock<Regex> = OnceLock::new();
    let re = RE_HREF.get_or_init(|| Regex::new(r#"(?i)href\s*=\s*["']([^"']+)["']"#).unwrap());
    let mut urls = Vec::new();
    for caps in re.captures_iter(html) {
        urls.push(caps[1].to_string());
    }
    urls.join("\n")
}

fn normalize_arxiv_base_id(raw: &str) -> String {
    static RE_VER: OnceLock<Regex> = OnceLock::new();
    let re_ver = RE_VER.get_or_init(|| Regex::new(r"(?i)v\d+$").unwrap());
    re_ver.replace(raw.trim(), "").to_string()
}

fn extract_arxiv_papers_from_mail(subject: &str, full_text: &str) -> Vec<ExtractedArxivPaper> {
    static RE_ID: OnceLock<Regex> = OnceLock::new();
    static RE_URL: OnceLock<Regex> = OnceLock::new();
    let re_id = RE_ID.get_or_init(|| {
        Regex::new(r"(?i)\barXiv\s*:\s*(\d{4}\.\d{4,5}(?:v\d+)?)\b").unwrap()
    });
    let re_url = RE_URL.get_or_init(|| {
        Regex::new(r"(?i)arxiv\.org/(?:abs|pdf)/(\d{4}\.\d{4,5}(?:v\d+)?)").unwrap()
    });

    let mut papers: Vec<ExtractedArxivPaper> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    // 1. 解析 arXiv 官方每日推送分块（通常以 `\\\\` 或 `---` 分隔，含 arXiv:XXXX.XXXXX + Title: + Authors:）
    for block in full_text.split("------------------------------------------------------------------------------") {
        for sub in block.split("\\\\") {
            let Some(caps) = re_id.captures(sub) else { continue };
            let raw_id = caps[1].trim().to_string();
            let base_id = normalize_arxiv_base_id(&raw_id);
            if seen.contains(&base_id) {
                continue;
            }
            let mut title = String::new();
            let mut authors_raw = String::new();
            let mut summary_lines: Vec<String> = Vec::new();
            let mut mode = "";

            for line in sub.lines() {
                let t = line.trim();
                if let Some(rest) = t.strip_prefix("Title:") {
                    title = rest.trim().to_string();
                    mode = "title";
                } else if let Some(rest) = t.strip_prefix("Authors:") {
                    authors_raw = rest.trim().to_string();
                    mode = "authors";
                } else if t.starts_with("Categories:")
                    || t.starts_with("Comments:")
                    || t.starts_with("Journal-ref:")
                    || t.starts_with("DOI:")
                    || t.starts_with("Subj-class:")
                    || t.starts_with("MSC-class:")
                    || t.starts_with("ACM-class:")
                {
                    mode = "meta";
                } else if t.is_empty() {
                    if mode == "title" || mode == "authors" || mode == "meta" {
                        mode = "body";
                    }
                } else if mode == "title" && !t.contains(':') {
                    title.push(' ');
                    title.push_str(t);
                } else if mode == "authors" && !t.contains(':') {
                    authors_raw.push(' ');
                    authors_raw.push_str(t);
                } else if mode == "body" && !t.starts_with("http") && summary_lines.len() < 5 {
                    summary_lines.push(t.to_string());
                }
            }

            if !title.is_empty() {
                seen.insert(base_id.clone());
                let authors: Vec<String> = authors_raw
                    .split([',', ';'])
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .take(8)
                    .collect();
                let summary: String = summary_lines.join(" ").chars().take(280).collect();
                papers.push(ExtractedArxivPaper {
                    arxiv_id: raw_id.clone(),
                    title: title.split_whitespace().collect::<Vec<_>>().join(" "),
                    authors,
                    summary,
                    abs_url: format!("https://arxiv.org/abs/{raw_id}"),
                    pdf_url: format!("https://arxiv.org/pdf/{raw_id}.pdf"),
                });
            }
            if papers.len() >= 25 {
                return papers;
            }
        }
    }

    // 2. 补充提取行内 arXiv:XXXX.XXXXX 或 arxiv.org/abs|pdf/XXXX.XXXXX 链接
    let combined = format!("{subject}\n{full_text}");
    let mut inline_ids: Vec<(String, usize)> = Vec::new();
    for m in re_id.captures_iter(&combined) {
        if let Some(g) = m.get(1) {
            inline_ids.push((g.as_str().to_string(), g.start()));
        }
    }
    for m in re_url.captures_iter(&combined) {
        if let Some(g) = m.get(1) {
            inline_ids.push((g.as_str().to_string(), g.start()));
        }
    }
    for (raw_id, byte_pos) in inline_ids {
        let base_id = normalize_arxiv_base_id(&raw_id);
        if seen.contains(&base_id) {
            continue;
        }
        seen.insert(base_id.clone());
        // 取附近非空行猜测标题
        let prefix = &combined[..byte_pos.min(combined.len())];
        let suffix = &combined[byte_pos.min(combined.len())..];
        let prev_line = prefix
            .lines()
            .rev()
            .map(str::trim)
            .find(|l| l.len() > 8 && !l.to_ascii_lowercase().starts_with("http"))
            .unwrap_or("");
        let cur_line = suffix
            .lines()
            .next()
            .map(str::trim)
            .unwrap_or("");
        let guessed_title = if !prev_line.is_empty() && prev_line.chars().count() <= 160 {
            prev_line.to_string()
        } else if cur_line.len() > 16 && !cur_line.starts_with("arXiv") {
            cur_line.chars().take(140).collect()
        } else if !subject.trim().is_empty() && !subject.to_ascii_lowercase().contains("daily") {
            format!("{} (arXiv:{})", subject.trim(), raw_id)
        } else {
            format!("arXiv 论文 {raw_id}")
        };
        papers.push(ExtractedArxivPaper {
            arxiv_id: raw_id.clone(),
            title: guessed_title,
            authors: Vec::new(),
            summary: String::new(),
            abs_url: format!("https://arxiv.org/abs/{raw_id}"),
            pdf_url: format!("https://arxiv.org/pdf/{raw_id}.pdf"),
        });
        if papers.len() >= 25 {
            break;
        }
    }

    papers
}

fn infer_due_date_iso(text: &str) -> String {
    static RE_ISO: OnceLock<Regex> = OnceLock::new();
    static RE_CN: OnceLock<Regex> = OnceLock::new();
    let re_iso = RE_ISO.get_or_init(|| {
        Regex::new(r"\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b").unwrap()
    });
    let re_cn = RE_CN.get_or_init(|| {
        Regex::new(r"(20\d{2})\s*年\s*(0?[1-9]|1[0-2])\s*月\s*(0?[1-9]|[12]\d|3[01])\s*日").unwrap()
    });

    // 优先匹配带有截止语义的行
    let cue_words = [
        "deadline", "due", "before", "by ", "rebuttal", "revision", "response",
        "截止", "到期", "前提交", "修回", "返修", "回复",
    ];
    for line in text.lines() {
        let low = line.to_ascii_lowercase();
        if cue_words.iter().any(|w| low.contains(w) || line.contains(w)) {
            if let Some(c) = re_iso.captures(line) {
                let y: u32 = c[1].parse().unwrap_or(2026);
                let m: u32 = c[2].parse().unwrap_or(1);
                let d: u32 = c[3].parse().unwrap_or(1);
                return format!("{y:04}-{m:02}-{d:02}");
            }
            if let Some(c) = re_cn.captures(line) {
                let y: u32 = c[1].parse().unwrap_or(2026);
                let m: u32 = c[2].parse().unwrap_or(1);
                let d: u32 = c[3].parse().unwrap_or(1);
                return format!("{y:04}-{m:02}-{d:02}");
            }
        }
    }
    if let Some(c) = re_cn.captures(text) {
        let y: u32 = c[1].parse().unwrap_or(2026);
        let m: u32 = c[2].parse().unwrap_or(1);
        let d: u32 = c[3].parse().unwrap_or(1);
        return format!("{y:04}-{m:02}-{d:02}");
    }
    if let Some(c) = re_iso.captures(text) {
        let y: u32 = c[1].parse().unwrap_or(2026);
        let m: u32 = c[2].parse().unwrap_or(1);
        let d: u32 = c[3].parse().unwrap_or(1);
        return format!("{y:04}-{m:02}-{d:02}");
    }
    String::new()
}

fn detect_review_venue_and_flag(subject: &str, sender_name: &str, sender_email: &str, text: &str) -> (bool, String) {
    let hay = format!("{subject} {sender_name} {sender_email}\n{}", text.chars().take(3000).collect::<String>());
    let low = hay.to_ascii_lowercase();

    let platforms = [
        ("openreview", "OpenReview"),
        ("cmt3.research.microsoft.com", "Microsoft CMT"),
        ("scholarone", "ScholarOne"),
        ("manuscriptcentral", "ScholarOne"),
        ("editorialmanager", "Editorial Manager"),
        ("ees.elsevier", "Elsevier"),
        ("elsevier", "Elsevier"),
        ("springer", "Springer Nature"),
        ("nature.com", "Nature"),
        ("ieee", "IEEE"),
        ("acm.org", "ACM"),
        ("miccai", "MICCAI"),
        ("cvpr", "CVPR"),
        ("iccv", "ICCV"),
        ("eccv", "ECCV"),
        ("neurips", "NeurIPS"),
        ("icml", "ICML"),
        ("iclr", "ICLR"),
        ("aaai", "AAAI"),
        ("tmi", "IEEE TMI"),
    ];
    let mut venue = String::new();
    for (needle, label) in platforms {
        if low.contains(needle) {
            venue = label.to_string();
            break;
        }
    }

    let review_keywords = [
        "reviewer",
        "peer review",
        "review comment",
        "reviews are available",
        "rebuttal",
        "author response",
        "major revision",
        "minor revision",
        "decision on your",
        "manuscript decision",
        "editorial decision",
        "审稿意见",
        "评审意见",
        "同行评审",
        "返修",
        "修改意见",
        "修回",
        "退修",
        "作者回复",
        "稿件处理",
    ];
    let is_review = review_keywords.iter().any(|k| low.contains(k) || hay.contains(k))
        || (!venue.is_empty()
            && (low.contains("submission")
                || low.contains("manuscript")
                || low.contains("review")
                || low.contains("decision")
                || hay.contains("稿件")));
    (is_review, venue)
}

fn extract_review_action_items(text: &str) -> Vec<String> {
    static RE_BULLET: OnceLock<Regex> = OnceLock::new();
    static RE_REVIEWER: OnceLock<Regex> = OnceLock::new();
    let re_bullet = RE_BULLET.get_or_init(|| {
        Regex::new(r"^(?:[-*•]|(?:\(?\d{1,2}[.)、])|(?:[QqWwCc]\d{1,2}[:.：]))\s*(.+)$").unwrap()
    });
    let re_reviewer = RE_REVIEWER.get_or_init(|| {
        Regex::new(r"(?i)^(?:reviewer\s*#?\s*\d+|审稿人\s*[一二三四五1-9#]+)\s*[:：-]?\s*(.*)$").unwrap()
    });

    let mut items: Vec<String> = Vec::new();
    let mut current_reviewer = String::new();

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(caps) = re_reviewer.captures(line) {
            let tag = line.split([':', '：', '-']).next().unwrap_or("Reviewer").trim();
            current_reviewer = tag.to_string();
            let rest = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
            if rest.chars().count() >= 10 {
                let text_item: String = format!("[{current_reviewer}] {rest}").chars().take(160).collect();
                if !items.contains(&text_item) {
                    items.push(text_item);
                }
            }
            continue;
        }
        if let Some(caps) = re_bullet.captures(line) {
            let body = caps[1].trim();
            if body.chars().count() >= 8
                && !body.to_ascii_lowercase().starts_with("http")
                && !body.to_ascii_lowercase().contains("unsubscribe")
            {
                let formatted = if current_reviewer.is_empty() {
                    body.chars().take(160).collect::<String>()
                } else {
                    format!("[{current_reviewer}] {body}").chars().take(160).collect::<String>()
                };
                if !items.contains(&formatted) {
                    items.push(formatted);
                }
            }
        }
        if items.len() >= 8 {
            break;
        }
    }
    items
}

/// 分析单封邮件的学术属性：识别 arXiv 每日推送/链接、审稿/返修通知、PDF/EPUB 附件及推荐转入工作台的待办项
pub fn analyze_academic_mail(
    msg_id: &str,
    subject: &str,
    sender_name: &str,
    sender_email: &str,
    body_text: &str,
    body_html: &str,
    attachments: &[MailAttachmentMeta],
) -> MailAcademicInsights {
    let stripped_html = if body_html.trim().is_empty() {
        String::new()
    } else {
        format!("{}\n{}", strip_html_tags(body_html), extract_html_hrefs(body_html))
    };
    let full_text = if body_text.trim().is_empty() {
        stripped_html
    } else if stripped_html.is_empty() {
        body_text.to_string()
    } else {
        format!("{body_text}\n{stripped_html}")
    };

    let arxiv_papers = extract_arxiv_papers_from_mail(subject, &full_text);
    let sender_low = sender_email.to_ascii_lowercase();
    let subj_low = subject.to_ascii_lowercase();
    let is_arxiv_digest = sender_low.contains("arxiv.org")
        || (subj_low.contains("arxiv") && !arxiv_papers.is_empty())
        || arxiv_papers.len() >= 2;

    let (is_peer_review, review_venue) =
        detect_review_venue_and_flag(subject, sender_name, sender_email, &full_text);
    let inferred_due_date = infer_due_date_iso(&format!("{subject}\n{full_text}"));
    let review_action_items = if is_peer_review {
        extract_review_action_items(&full_text)
    } else {
        Vec::new()
    };

    let mut pdf_attachments = Vec::new();
    for (idx, att) in attachments.iter().enumerate() {
        let low_name = att.filename.to_ascii_lowercase();
        let low_ct = att.content_type.to_ascii_lowercase();
        if low_name.ends_with(".pdf")
            || low_name.ends_with(".epub")
            || low_ct.contains("application/pdf")
            || low_ct.contains("application/epub")
        {
            pdf_attachments.push(serde_json::json!({
                "index": idx,
                "filename": att.filename,
                "contentType": att.content_type,
                "size": att.size,
            }));
        }
    }

    let category = if is_peer_review {
        "peer_review"
    } else if is_arxiv_digest || !arxiv_papers.is_empty() {
        "arxiv_digest"
    } else if !pdf_attachments.is_empty() {
        "academic_pdf"
    } else if !inferred_due_date.is_empty() {
        "deadline_notice"
    } else {
        "general"
    }
    .to_string();

    let mut suggested_todos: Vec<SuggestedMailTodo> = Vec::new();
    let clean_subj = if subject.trim().is_empty() {
        "未命名邮件"
    } else {
        subject.trim()
    };

    if is_peer_review {
        let venue_prefix = if review_venue.is_empty() {
            "审稿返修".to_string()
        } else {
            format!("{review_venue} 审稿返修")
        };
        suggested_todos.push(SuggestedMailTodo {
            id: format!("mail-todo-{msg_id}-rebuttal"),
            title: format!("[{venue_prefix}] 完成作者回复与修改稿：{clean_subj}"),
            priority: "high".into(),
            due: inferred_due_date.clone(),
            notes: format!("来源邮件：{sender_name} <{sender_email}>"),
            kind: "review".into(),
        });
        for (i, item) in review_action_items.iter().take(5).enumerate() {
            suggested_todos.push(SuggestedMailTodo {
                id: format!("mail-todo-{msg_id}-rev-{i}"),
                title: format!("[审稿意见 #{}] {}", i + 1, item),
                priority: "high".into(),
                due: inferred_due_date.clone(),
                notes: format!("关联稿件邮件：{clean_subj}"),
                kind: "review".into(),
            });
        }
    }

    if !arxiv_papers.is_empty() {
        if arxiv_papers.len() <= 6 {
            for p in &arxiv_papers {
                suggested_todos.push(SuggestedMailTodo {
                    id: format!("mail-todo-{msg_id}-arxiv-{}", normalize_arxiv_base_id(&p.arxiv_id)),
                    title: format!("[arXiv精读] {} (arXiv:{})", p.title, p.arxiv_id),
                    priority: "medium".into(),
                    due: String::new(),
                    notes: p.abs_url.clone(),
                    kind: "arxiv".into(),
                });
            }
        } else {
            suggested_todos.push(SuggestedMailTodo {
                id: format!("mail-todo-{msg_id}-arxiv-digest"),
                title: format!(
                    "[arXiv每日筛选] 浏览并挑选重点论文（共 {} 篇）：{}",
                    arxiv_papers.len(),
                    clean_subj
                ),
                priority: "medium".into(),
                due: String::new(),
                notes: arxiv_papers
                    .iter()
                    .take(5)
                    .map(|p| format!("• {} ({})", p.title, p.arxiv_id))
                    .collect::<Vec<_>>()
                    .join("\n"),
                kind: "arxiv".into(),
            });
            for p in arxiv_papers.iter().take(3) {
                suggested_todos.push(SuggestedMailTodo {
                    id: format!("mail-todo-{msg_id}-arxiv-{}", normalize_arxiv_base_id(&p.arxiv_id)),
                    title: format!("[arXiv候选] {} (arXiv:{})", p.title, p.arxiv_id),
                    priority: "low".into(),
                    due: String::new(),
                    notes: p.abs_url.clone(),
                    kind: "arxiv".into(),
                });
            }
        }
    }

    if suggested_todos.is_empty() && !pdf_attachments.is_empty() {
        for att in pdf_attachments.iter().take(4) {
            let fname = att.get("filename").and_then(|v| v.as_str()).unwrap_or("附件.pdf");
            suggested_todos.push(SuggestedMailTodo {
                id: format!("mail-todo-{msg_id}-pdf-{fname}"),
                title: format!("[邮件文献] 阅读并整理附件《{fname}》"),
                priority: "medium".into(),
                due: inferred_due_date.clone(),
                notes: format!("来自邮件：{clean_subj} ({sender_email})"),
                kind: "mail".into(),
            });
        }
    }

    if suggested_todos.is_empty() {
        suggested_todos.push(SuggestedMailTodo {
            id: format!("mail-todo-{msg_id}-main"),
            title: format!("[邮件跟进] {clean_subj}"),
            priority: if !inferred_due_date.is_empty() {
                "high".into()
            } else {
                "medium".into()
            },
            due: inferred_due_date.clone(),
            notes: format!("发件人：{sender_name} <{sender_email}>"),
            kind: "mail".into(),
        });
    }

    MailAcademicInsights {
        category,
        is_arxiv_digest,
        is_peer_review,
        review_venue,
        inferred_due_date,
        arxiv_papers,
        review_action_items,
        pdf_attachments,
        suggested_todos,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypt_and_decrypt_secret_roundtrip_and_tamper_rejection() {
        let dir = std::env::temp_dir().join(format!("readx-mail-crypto-{}", Uuid::new_v4().simple()));
        let _ = std::fs::create_dir_all(&dir);

        assert_eq!(encrypt_secret(&dir, "").unwrap(), "");
        assert_eq!(decrypt_secret(&dir, "").unwrap(), "");
        // Legacy plaintext compatibility
        assert_eq!(decrypt_secret(&dir, "legacy-plain-pass").unwrap(), "legacy-plain-pass");

        let enc = encrypt_secret(&dir, "super-secret-auth-code-123").unwrap();
        assert!(enc.starts_with("enc:v1:"));
        assert_ne!(enc, "super-secret-auth-code-123");
        assert_eq!(decrypt_secret(&dir, &enc).unwrap(), "super-secret-auth-code-123");

        // Tampered ciphertext must fail AEAD authentication
        let mut tampered = enc.clone();
        let last = tampered.pop().unwrap();
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        assert!(decrypt_secret(&dir, &tampered).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn infer_preset_for_email_matches_major_providers() {
        let qq = infer_preset_for_email("alice@qq.com");
        assert_eq!(qq["imapHost"], "imap.qq.com");
        let gmail = infer_preset_for_email("researcher@gmail.com");
        assert_eq!(gmail["imapHost"], "imap.gmail.com");
        let netease = infer_preset_for_email("bob@163.com");
        assert_eq!(netease["imapHost"], "imap.163.com");
    }

    #[test]
    fn decode_imap_utf7_handles_chinese_and_escaped_ampersand() {
        assert_eq!(decode_imap_utf7("INBOX"), "INBOX");
        assert_eq!(decode_imap_utf7("R&-D"), "R&D");
        // "&UXZO1mWHTvZZOQ-" is standard IMAP UTF-7 for "已发送邮件" or similar CJK; verify roundtrip non-empty CJK
        let decoded = decode_imap_utf7("&XfJT0ZAB-");
        assert_eq!(decoded, "已发送");
    }

    #[test]
    fn parse_imap_list_line_detects_roles_and_skips_noselect() {
        assert!(parse_imap_list_line(r#"* LIST (\Noselect \HasChildren) "/" "[Gmail]""#).is_none());

        let inbox = parse_imap_list_line(r#"* LIST (\HasNoChildren) "/" "INBOX""#).unwrap();
        assert_eq!(inbox.role, "inbox");
        assert_eq!(inbox.display_name, "收件箱");

        let sent = parse_imap_list_line(r#"* LIST (\Sent) "/" "Sent Messages""#).unwrap();
        assert_eq!(sent.role, "sent");
        assert_eq!(sent.display_name, "已发送");
    }

    #[test]
    fn sanitize_header_line_strips_crlf_injection() {
        let malicious = "Normal Subject\r\nBcc: attacker@evil.com\nX-Injected: 1\0";
        let clean = sanitize_header_line(malicious);
        assert!(!clean.contains('\r'));
        assert!(!clean.contains('\n'));
        assert!(!clean.contains('\0'));
        assert_eq!(clean, "Normal SubjectBcc: attacker@evil.comX-Injected: 1");
    }

    #[test]
    fn dot_stuff_smtp_escapes_leading_dots_and_normalizes_crlf() {
        let input = "hello\n.leading\r\n..double\nnormal";
        let stuffed = dot_stuff_smtp(input);
        assert_eq!(stuffed, "hello\r\n..leading\r\n...double\r\nnormal");
    }

    #[test]
    fn build_rfc5322_and_parse_rfc822_roundtrip() {
        let outgoing = OutgoingMail {
            from_name: "科研助手".into(),
            from_email: "alice@example.edu".into(),
            to: vec!["审稿人 <reviewer@conf.org>".into()],
            cc: vec![],
            bcc: vec![],
            subject: "论文返修说明".into(),
            body_text: "您好，附件为修订版本。".into(),
            body_html: Some("<p>您好，附件为修订版本。</p>".into()),
            in_reply_to: Some("<orig-1@conf.org>".into()),
            references: None,
        };
        let raw = build_rfc5322_message(&outgoing, "<msg-1@example.edu>");
        assert!(raw.contains("MIME-Version: 1.0"));
        assert!(raw.contains("multipart/alternative"));

        let parsed = parse_rfc822_message(raw.as_bytes(), "INBOX", "inbox", 42);
        assert_eq!(parsed.subject, "论文返修说明");
        assert_eq!(parsed.sender_email, "alice@example.edu");
        assert!(parsed.body_text.contains("附件为修订版本"));
        assert!(parsed.body_html.contains("<p>您好"));
    }

    #[test]
    fn decode_quoted_printable_handles_soft_breaks_and_utf8() {
        let input = b"Hello =\r\nWorld =E4=B8=AD=E6=96=87";
        let decoded = decode_quoted_printable(input, false);
        assert_eq!(String::from_utf8(decoded).unwrap(), "Hello World 中文");
    }

    #[test]
    fn analyze_academic_mail_extracts_arxiv_digest_and_pdf_attachments() {
        let body = "New submissions:\n1. Sparse-View CBCT Reconstruction https://arxiv.org/abs/2501.12345v2\n2. Diffusion Priors for CT arXiv:2502.00456";
        let atts = vec![MailAttachmentMeta {
            filename: "paper.pdf".into(),
            content_type: "application/pdf".into(),
            size: 102400,
        }];
        let insights = analyze_academic_mail(
            "m1",
            "cs.CV daily mailing from arXiv",
            "arXiv",
            "no-reply@arxiv.org",
            body,
            "",
            &atts,
        );
        assert!(insights.is_arxiv_digest);
        assert!(insights.arxiv_papers.len() >= 2);
        assert_eq!(insights.pdf_attachments.len(), 1);
    }

    #[test]
    fn analyze_academic_mail_detects_peer_review_and_due_date() {
        let body = "Dear Author, your CVPR 2026 submission requires a Major Revision. Please submit your rebuttal before 2026-05-15.\n1. Add ablation study on view count.\n2. Compare against FBP baseline.";
        let insights = analyze_academic_mail(
            "m2",
            "[CVPR 2026] Decision Notification: Major Revision",
            "OpenReview",
            "noreply@openreview.net",
            body,
            "",
            &[],
        );
        assert!(insights.is_peer_review);
        assert_eq!(insights.inferred_due_date, "2026-05-15");
        assert!(!insights.suggested_todos.is_empty());
    }

    #[test]
    fn extract_bare_email_and_parse_sender_header_edge_cases() {
        let (name, email) = parse_sender_header("\"Dr. Lin\" <LIN@Example.EDU>");
        assert_eq!(name, "Dr. Lin");
        assert_eq!(email, "LIN@Example.EDU");
        assert_eq!(extract_bare_email("plain@test.org"), "plain@test.org");
    }
}

