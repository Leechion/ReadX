//! 内置学术顶会截稿倒计时目录（与前端 `web/apps/web/src/lib/conferenceDeadlines.ts` 保持一致）。
//! 供个人助理「灵枢」与 ReadX Lab 工具 `workbench_manage` 实时读取与检索。

use chrono::{DateTime, FixedOffset, NaiveDate, Utc};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, Copy)]
pub struct BuiltinDeadline {
    pub id: &'static str,
    pub acronym: &'static str,
    pub year: i32,
    pub short_name: &'static str,
    pub full_name: &'static str,
    pub track: &'static str,
    pub ccf_rank: &'static str,
    pub confidence: &'static str,
    pub primary_label: &'static str,
    pub abstract_date: Option<&'static str>,
    pub deadline_date: &'static str,
    pub timezone: &'static str,
    pub conference_dates: &'static str,
    pub location: &'static str,
    pub url: &'static str,
    pub note: &'static str,
}

pub const BUILTIN_CONFERENCE_DEADLINES: &[BuiltinDeadline] = &[
    BuiltinDeadline {
        id: "naacl-2027-commit",
        acronym: "NAACL",
        year: 2027,
        short_name: "NAACL 2027 (Commitment)",
        full_name: "Annual Conference of the Nations of the Americas Chapter of the ACL",
        track: "llm",
        ccf_rank: "B",
        confidence: "official",
        primary_label: "Commitment 截稿",
        abstract_date: None,
        deadline_date: "2026-12-23",
        timezone: "AoE",
        conference_dates: "2027 年春（预计）",
        location: "Americas (TBA)",
        url: "https://aclrollingreview.org/",
        note: "ARR 2026 年 10 月投稿周期已截止，当前面向已完成 ARR 审稿的论文开放 Commitment 提交。",
    },
    BuiltinDeadline {
        id: "acl-2027",
        acronym: "ACL",
        year: 2027,
        short_name: "ACL 2027 (ARR Jan)",
        full_name: "Annual Meeting of the Association for Computational Linguistics",
        track: "llm",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "ARR 全文截稿",
        abstract_date: None,
        deadline_date: "2027-01-04",
        timezone: "AoE",
        conference_dates: "2027-08-17 ~ 08-22",
        location: "Kyoto, Japan",
        url: "https://2027.aclweb.org/",
        note: "须通过 ACL Rolling Review (ARR) 2027 年 1 月周期投稿；本届 Theme Track 聚焦 LLM 同质化与知识坍塌。",
    },
    BuiltinDeadline {
        id: "ijcai-2027",
        acronym: "IJCAI",
        year: 2027,
        short_name: "IJCAI 2027",
        full_name: "International Joint Conference on Artificial Intelligence",
        track: "ai",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: Some("2027-01-04"),
        deadline_date: "2027-01-11",
        timezone: "AoE",
        conference_dates: "2027-08-07 ~ 08-13",
        location: "Kyoto, Japan（含横琴卫星会场）",
        url: "https://2027.ijcai.org/",
        note: "摘要截稿早于全文 1 周；主会京都（08-07~13），横琴卫星会场（08-15~17），录用通知 2027-04-21。",
    },
    BuiltinDeadline {
        id: "sigir-2027",
        acronym: "SIGIR",
        year: 2027,
        short_name: "SIGIR 2027",
        full_name: "ACM SIGIR Conference on Research and Development in Information Retrieval",
        track: "ir",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: Some("2027-01-14"),
        deadline_date: "2027-01-21",
        timezone: "AoE",
        conference_dates: "2027 年 7 月",
        location: "TBA",
        url: "https://sigir.org/",
        note: "覆盖检索增强生成（RAG）、大模型搜索与推荐系统；需先于 2027-01-14 完成摘要注册。",
    },
    BuiltinDeadline {
        id: "icml-2027",
        acronym: "ICML",
        year: 2027,
        short_name: "ICML 2027",
        full_name: "International Conference on Machine Learning",
        track: "ml",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: Some("2027-01-14"),
        deadline_date: "2027-01-22",
        timezone: "AoE",
        conference_dates: "2027-07-31 ~ 08-06",
        location: "Rio de Janeiro, Brazil",
        url: "https://icml.cc/",
        note: "OpenReview 账号创建截止 2026-12-31 (AoE)；摘要 01-14，全文 01-22，首轮筛选 02-23，终审结果 05-03。",
    },
    BuiltinDeadline {
        id: "colt-2027",
        acronym: "COLT",
        year: 2027,
        short_name: "COLT 2027",
        full_name: "Conference on Learning Theory",
        track: "ml",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: None,
        deadline_date: "2027-01-29",
        timezone: "AoE",
        conference_dates: "2027 年夏",
        location: "TBA",
        url: "https://learningtheory.org/",
        note: "机器学习基础理论顶级会议，关注泛化边界、优化理论与大模型机理分析。",
    },
    BuiltinDeadline {
        id: "kdd-2027-c2",
        acronym: "KDD",
        year: 2027,
        short_name: "KDD 2027 (Cycle 2)",
        full_name: "ACM SIGKDD Conference on Knowledge Discovery and Data Mining",
        track: "ir",
        ccf_rank: "A",
        confidence: "projected",
        primary_label: "Cycle 2 截稿（预计）",
        abstract_date: Some("2027-01-29"),
        deadline_date: "2027-02-05",
        timezone: "AoE",
        conference_dates: "2027 年 8 月",
        location: "TBA",
        url: "https://kdd.org/",
        note: "Cycle 1 已于 2026-07 截止；Cycle 2 预计 2027 年 2 月初截稿（具体以 SIGKDD 官网公布为准）。",
    },
    BuiltinDeadline {
        id: "miccai-2027",
        acronym: "MICCAI",
        year: 2027,
        short_name: "MICCAI 2027",
        full_name: "International Conference on Medical Image Computing and Computer Assisted Intervention",
        track: "cv",
        ccf_rank: "B",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: Some("2027-02-11"),
        deadline_date: "2027-02-25",
        timezone: "PST",
        conference_dates: "2027-09-27 ~ 10-01",
        location: "Auckland, New Zealand",
        url: "https://conferences.miccai.org/2027/",
        note: "医学影像与手术导航顶级会议，30 周年届次；意向注册 2027-02-11 (PST)，全文与补充材料 2027-02-25 (PST)，录用通知 2027-06-11 (PST)。",
    },
    BuiltinDeadline {
        id: "uai-2027",
        acronym: "UAI",
        year: 2027,
        short_name: "UAI 2027",
        full_name: "Conference on Uncertainty in Artificial Intelligence",
        track: "ai",
        ccf_rank: "B",
        confidence: "projected",
        primary_label: "全文截稿（预计）",
        abstract_date: None,
        deadline_date: "2027-02-25",
        timezone: "AoE",
        conference_dates: "2027 年 7-8 月",
        location: "TBA",
        url: "https://www.auai.org/",
        note: "概率推理、因果学习与不确定性建模主流国际会议，按往年周期预计 2 月下旬截稿。",
    },
    BuiltinDeadline {
        id: "iccv-2027",
        acronym: "ICCV",
        year: 2027,
        short_name: "ICCV 2027",
        full_name: "IEEE/CVF International Conference on Computer Vision",
        track: "cv",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: None,
        deadline_date: "2027-03-05",
        timezone: "AoE",
        conference_dates: "2027 年秋",
        location: "TBA",
        url: "https://iccv.thecvf.com/",
        note: "两年一届计算机视觉顶会，覆盖多模态大模型、视频理解与 3D 视觉。",
    },
    BuiltinDeadline {
        id: "colm-2027",
        acronym: "COLM",
        year: 2027,
        short_name: "COLM 2027",
        full_name: "Conference on Language Modeling",
        track: "llm",
        ccf_rank: "Top",
        confidence: "projected",
        primary_label: "全文截稿（预计）",
        abstract_date: None,
        deadline_date: "2027-03-31",
        timezone: "AoE",
        conference_dates: "2027 年 10 月（预计）",
        location: "TBA",
        url: "https://colmweb.org/",
        note: "专注语言模型科学与工程的旗舰专会，按往年规律预计 3 月底截稿（待 colmweb.org 确认）。",
    },
    BuiltinDeadline {
        id: "neurips-2027",
        acronym: "NeurIPS",
        year: 2027,
        short_name: "NeurIPS 2027",
        full_name: "Conference on Neural Information Processing Systems",
        track: "ml",
        ccf_rank: "A",
        confidence: "projected",
        primary_label: "全文截稿（预计）",
        abstract_date: Some("2027-05-14"),
        deadline_date: "2027-05-21",
        timezone: "AoE",
        conference_dates: "2027 年 12 月（预计）",
        location: "Europe (TBA)",
        url: "https://neurips.cc/",
        note: "摘要预计 2027-05-14 (AoE)、全文预计 2027-05-21 (AoE)；2027 主会将移师欧洲举办，请留意官方 CFP。",
    },
    BuiltinDeadline {
        id: "emnlp-2027",
        acronym: "EMNLP",
        year: 2027,
        short_name: "EMNLP 2027 (ARR May)",
        full_name: "Conference on Empirical Methods in Natural Language Processing",
        track: "llm",
        ccf_rank: "B",
        confidence: "projected",
        primary_label: "ARR 全文截稿（预计）",
        abstract_date: None,
        deadline_date: "2027-05-28",
        timezone: "AoE",
        conference_dates: "2027 年 11 月（预计）",
        location: "TBA",
        url: "https://aclrollingreview.org/",
        note: "通常关联 ARR 5 月下旬投稿周期（预计 5 月 25–28 日 AoE），最终日期以 ARR 与 EMNLP 官网为准。",
    },
    BuiltinDeadline {
        id: "iclr-2028",
        acronym: "ICLR",
        year: 2028,
        short_name: "ICLR 2028",
        full_name: "International Conference on Learning Representations",
        track: "ml",
        ccf_rank: "Top",
        confidence: "projected",
        primary_label: "全文截稿（预计）",
        abstract_date: Some("2027-09-17"),
        deadline_date: "2027-09-24",
        timezone: "AoE",
        conference_dates: "2028 年春（预计）",
        location: "TBA",
        url: "https://iclr.cc/",
        note: "ICLR 2027 已于 2026-09 截稿；下一届 ICLR 2028 按惯例预计于 2027 年 9 月中下旬开放提交。",
    },
    BuiltinDeadline {
        id: "cvpr-2027",
        acronym: "CVPR",
        year: 2027,
        short_name: "CVPR 2027",
        full_name: "IEEE/CVF Conference on Computer Vision and Pattern Recognition",
        track: "cv",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: None,
        deadline_date: "2026-11-16",
        timezone: "AoE",
        conference_dates: "2027-06-20 ~ 06-24",
        location: "Seattle, WA, USA",
        url: "https://cvpr.thecvf.com/",
        note: "全文已于 2026-11-16 (AoE) 截稿；Rebuttal 阶段 2027-01-25 ~ 02-01，最终通知 2027-02-25。",
    },
    BuiltinDeadline {
        id: "www-2027",
        acronym: "WWW",
        year: 2027,
        short_name: "TheWebConf (WWW) 2027",
        full_name: "ACM Web Conference",
        track: "ir",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "Short 全文截稿",
        abstract_date: None,
        deadline_date: "2026-11-16",
        timezone: "AoE",
        conference_dates: "2027 年春",
        location: "TBA",
        url: "https://thewebconf.org/",
        note: "Long Paper 已于 2026-10-25 截稿，Short Paper 已于 2026-11-16 (AoE) 截稿。",
    },
    BuiltinDeadline {
        id: "iclr-2027",
        acronym: "ICLR",
        year: 2027,
        short_name: "ICLR 2027",
        full_name: "International Conference on Learning Representations",
        track: "ml",
        ccf_rank: "Top",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: Some("2026-09-18"),
        deadline_date: "2026-09-25",
        timezone: "AoE",
        conference_dates: "2027-04-26 ~ 04-28",
        location: "TBA",
        url: "https://iclr.cc/",
        note: "本轮已截稿（摘要 2026-09-18、全文 2026-09-25 AoE）；下轮可关注 ICLR 2028 预计窗口。",
    },
    BuiltinDeadline {
        id: "aaai-2027",
        acronym: "AAAI",
        year: 2027,
        short_name: "AAAI 2027",
        full_name: "AAAI Conference on Artificial Intelligence",
        track: "ai",
        ccf_rank: "A",
        confidence: "official",
        primary_label: "全文截稿",
        abstract_date: Some("2026-07-22"),
        deadline_date: "2026-07-29",
        timezone: "AoE",
        conference_dates: "2027-02-16 ~ 02-23",
        location: "Montréal, Canada",
        url: "https://aaai.org/conference/aaai/aaai-27/",
        note: "AAAI 2027 已于 2026-07 截稿；AAAI 2028 按往年周期预计于 2027 年 7 月下旬开放摘要与全文投稿。",
    },
];

fn parse_numeric_utc_offset(raw: &str) -> Option<i32> {
    let rest = raw
        .strip_prefix("UTC")
        .or_else(|| raw.strip_prefix("GMT"))
        .unwrap_or(raw)
        .trim();
    if rest.is_empty() {
        return Some(0);
    }
    let (sign, body) = if let Some(r) = rest.strip_prefix('+') {
        (1i32, r.trim())
    } else if let Some(r) = rest.strip_prefix('-') {
        (-1i32, r.trim())
    } else {
        return None;
    };
    let (h_str, m_str) = body.split_once(':').unwrap_or((body, "0"));
    let hours = h_str.parse::<i32>().ok()?;
    let mins = m_str.parse::<i32>().ok()?;
    if hours > 14 || mins >= 60 {
        return None;
    }
    Some(sign * (hours * 3600 + mins * 60))
}

pub fn tz_offset_secs(tz: &str) -> i32 {
    let up = tz.trim().to_ascii_uppercase();
    match up.as_str() {
        "AOE" | "UTC-12" => -12 * 3600,
        "HST" | "PACIFIC/HONOLULU" => -10 * 3600,
        "AKST" => -9 * 3600,
        "PST" | "AKDT" | "PT" | "AMERICA/LOS_ANGELES" | "AMERICA/VANCOUVER" => -8 * 3600,
        "PDT" | "MST" | "AMERICA/DENVER" => -7 * 3600,
        "MDT" | "CST-US" | "AMERICA/CHICAGO" => -6 * 3600,
        "EST" | "CDT" | "ET" | "AMERICA/NEW_YORK" | "AMERICA/TORONTO" | "AMERICA/MONTREAL" => -5 * 3600,
        "EDT" | "AST" => -4 * 3600,
        "BRT" | "AMERICA/SAO_PAULO" => -3 * 3600,
        "UTC" | "GMT" | "Z" | "WET" => 0,
        "BST" | "CET" | "WEST" | "EUROPE/LONDON" | "EUROPE/PARIS" | "EUROPE/BERLIN" | "EUROPE/ZURICH" => 3600,
        "CEST" | "EET" | "EUROPE/VIENNA" => 2 * 3600,
        "EEST" | "MSK" => 3 * 3600,
        "GST" => 4 * 3600,
        "IST" | "ASIA/KOLKATA" => 5 * 3600 + 1800,
        "ICT" | "ASIA/BANGKOK" => 7 * 3600,
        "UTC+8" | "BJT" | "CST" | "HKT" | "SGT" | "AWST" | "ASIA/SHANGHAI" | "ASIA/BEIJING" | "ASIA/HONG_KONG" | "ASIA/SINGAPORE" | "ASIA/TAIPEI" => 8 * 3600,
        "JST" | "KST" | "ASIA/TOKYO" | "ASIA/SEOUL" => 9 * 3600,
        "AEST" | "AUSTRALIA/SYDNEY" => 10 * 3600,
        "AEDT" => 11 * 3600,
        "NZST" | "PACIFIC/AUCKLAND" => 12 * 3600,
        "NZDT" => 13 * 3600,
        _ => parse_numeric_utc_offset(&up).unwrap_or(-12 * 3600),
    }
}

fn parse_deadline_utc(date: &str, tz: &str) -> Option<DateTime<Utc>> {
    let naive = NaiveDate::parse_from_str(date.trim(), "%Y-%m-%d").ok()?;
    let ndt = naive.and_hms_opt(23, 59, 59)?;
    let offset = FixedOffset::east_opt(tz_offset_secs(tz))?;
    let dt = ndt.and_local_timezone(offset).single()?;
    Some(dt.with_timezone(&Utc))
}

fn format_beijing(date: &str, tz: &str) -> Option<String> {
    let utc = parse_deadline_utc(date, tz)?;
    let cst = FixedOffset::east_opt(8 * 3600)?;
    Some(utc.with_timezone(&cst).format("%Y-%m-%d %H:%M UTC+8").to_string())
}

fn days_remaining(date: &str, tz: &str, now: DateTime<Utc>) -> Option<i64> {
    let utc = parse_deadline_utc(date, tz)?;
    let secs = (utc - now).num_seconds();
    if secs <= 0 {
        Some(secs / 86_400) // <= 0 means passed
    } else {
        Some((secs + 86_399) / 86_400)
    }
}

/// 合并工作台自定义截稿日期 + 18 个内置顶会截稿日期（标注置顶状态与北京时间换算）。
pub fn merged_conference_deadlines(
    wb: &Value,
    query: &str,
    pinned_only: bool,
    include_passed: bool,
) -> Vec<Value> {
    let now = Utc::now();
    let q = query.trim().to_lowercase();
    let pinned_set: HashSet<String> = wb
        .get("pinnedConferences")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let mut out: Vec<(bool, String, Value)> = Vec::new();

    if let Some(customs) = wb.get("customDeadlines").and_then(|v| v.as_array()) {
        for c in customs {
            let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let short_name = c.get("shortName").and_then(|v| v.as_str()).unwrap_or("");
            let full_name = c.get("fullName").and_then(|v| v.as_str()).unwrap_or("");
            let date = c.get("deadlineDate").and_then(|v| v.as_str()).unwrap_or("");
            let abs_date = c.get("abstractDate").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let tz = c.get("timezone").and_then(|v| v.as_str()).unwrap_or("AoE");
            let note = c.get("note").and_then(|v| v.as_str()).unwrap_or("");
            let is_pinned = pinned_set.contains(&id);
            let rem = days_remaining(date, tz, now);
            let passed = parse_deadline_utc(date, tz).is_some_and(|dt| dt <= now);

            if pinned_only && !is_pinned {
                continue;
            }
            if !include_passed && passed {
                continue;
            }
            if !q.is_empty() {
                let hay = format!("{id} {short_name} {full_name} {note}").to_lowercase();
                if !hay.contains(&q) {
                    continue;
                }
            }
            out.push((
                passed,
                date.to_string(),
                json!({
                    "id": id,
                    "shortName": short_name,
                    "fullName": full_name,
                    "track": c.get("track").and_then(|v| v.as_str()).unwrap_or("ai"),
                    "ccfRank": c.get("ccfRank").and_then(|v| v.as_str()).unwrap_or("A"),
                    "primaryLabel": c.get("primaryLabel").and_then(|v| v.as_str()).unwrap_or("全文截稿"),
                    "abstractDate": abs_date,
                    "abstractDeadlineBeijing": abs_date.and_then(|d| format_beijing(d, tz)),
                    "deadlineDate": date,
                    "timezone": tz,
                    "deadlineBeijing": format_beijing(date, tz),
                    "daysRemaining": rem,
                    "passed": passed,
                    "pinned": is_pinned,
                    "isCustom": true,
                    "conferenceDates": c.get("conferenceDates").and_then(|v| v.as_str()).unwrap_or("TBA"),
                    "location": c.get("location").and_then(|v| v.as_str()).unwrap_or("TBA"),
                    "url": c.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                    "note": note,
                }),
            ));
        }
    }

    for b in BUILTIN_CONFERENCE_DEADLINES {
        let is_pinned = pinned_set.contains(b.id);
        let rem = days_remaining(b.deadline_date, b.timezone, now);
        let passed = parse_deadline_utc(b.deadline_date, b.timezone).is_some_and(|dt| dt <= now);

        if pinned_only && !is_pinned {
            continue;
        }
        if !include_passed && passed {
            continue;
        }
        if !q.is_empty() {
            let hay = format!("{} {} {} {} {} {}", b.id, b.acronym, b.short_name, b.full_name, b.track, b.note).to_lowercase();
            if !hay.contains(&q) {
                continue;
            }
        }
        out.push((
            passed,
            b.deadline_date.to_string(),
            json!({
                "id": b.id,
                "acronym": b.acronym,
                "year": b.year,
                "shortName": b.short_name,
                "fullName": b.full_name,
                "track": b.track,
                "ccfRank": b.ccf_rank,
                "confidence": b.confidence,
                "primaryLabel": b.primary_label,
                "abstractDate": b.abstract_date,
                "abstractDeadlineBeijing": b.abstract_date.and_then(|d| format_beijing(d, b.timezone)),
                "deadlineDate": b.deadline_date,
                "timezone": b.timezone,
                "deadlineBeijing": format_beijing(b.deadline_date, b.timezone),
                "daysRemaining": rem,
                "passed": passed,
                "pinned": is_pinned,
                "isCustom": false,
                "conferenceDates": b.conference_dates,
                "location": b.location,
                "url": b.url,
                "note": b.note,
            }),
        ));
    }

    out.sort_by(|a, b| match (a.0, b.0) {
        (false, true) => std::cmp::Ordering::Less,
        (true, false) => std::cmp::Ordering::Greater,
        (false, false) => a.1.cmp(&b.1),
        (true, true) => b.1.cmp(&a.1),
    });
    out.into_iter().map(|(_, _, v)| v).collect()
}
