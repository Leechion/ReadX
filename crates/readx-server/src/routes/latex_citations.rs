//! LaTeX Citation Grounding Guard & BibTeX Autofill
//!
//! 交叉核对工程内 `.tex` `\cite{}`、`.bib` 条目、ReadX 本地文献库以及 CrossRef/OpenAlex：
//! - 标出未定义引用（`missing_bib`）、疑似 AI 幻觉文献（`suspected_hallucination`）、作者/年份错配（`author_year_mismatch`）、未使用条目（`unused_bib`）；
//! - 支持一键从本地书库或 CrossRef DOI / 标题自动补全并写入标准 BibTeX。

use crate::http_client;
use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use futures_util::stream::{self, StreamExt};
use regex::Regex;
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Component, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use walkdir::WalkDir;

#[derive(Clone, Debug)]
struct CiteOccurrence {
    file: String,
    line: usize,
}

#[derive(Clone, Debug)]
struct BibEntryParsed {
    key: String,
    entry_type: String,
    file: String,
    line: usize,
    start_byte: usize,
    end_byte: usize,
    title: String,
    author: String,
    year: Option<i64>,
    doi: String,
    venue: String,
}

#[derive(Clone, Debug)]
struct LocalDocRecord {
    id: String,
    key: String,
    title: String,
    authors: Vec<String>,
    year: Option<i64>,
    venue: String,
    doi: String,
}

#[derive(Clone, Debug)]
struct CanonicalMeta {
    source: String,
    doc_key: Option<String>,
    title: String,
    authors: Vec<String>,
    year: Option<i64>,
    venue: String,
    doi: String,
}

fn safe_project_src_dir(state: &AppState, id: &str) -> Result<PathBuf, String> {
    if id.is_empty()
        || id.contains('/')
        || id.contains('\\')
        || id.contains("..")
        || id.starts_with('.')
    {
        return Err("非法项目 ID".into());
    }
    Ok(state.cfg.latex_projects_dir().join(id).join("src"))
}

pub(crate) fn safe_join_rel(root: &std::path::Path, rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim().trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err("非法相对路径".into());
    }
    let p = PathBuf::from(trimmed);
    let mut clean = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(seg) => {
                if seg.to_string_lossy().contains(':') {
                    return Err("非法相对路径".into());
                }
                clean.push(seg);
            }
            Component::CurDir => continue,
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("非法相对路径".into());
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("非法相对路径".into());
    }
    let joined = root.join(&clean);
    if !joined.starts_with(root) {
        return Err("非法相对路径".into());
    }
    Ok(joined)
}

/// 按连续反斜杠奇偶性剥离 LaTeX 行内注释：保留转义 `\%`，仅在未转义 `%` 处截断。
fn strip_latex_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'%' {
            let mut backslashes = 0usize;
            let mut j = i;
            while j > 0 && bytes[j - 1] == b'\\' {
                backslashes += 1;
                j -= 1;
            }
            if backslashes % 2 == 0 {
                return &line[..i];
            }
        }
    }
    line
}

/// 扫描 BibTeX 条目闭合 `}` 的独占字节偏移，跳过转义字符（`\{` / `\}` / `\"` / `\\`）及顶层引号内的括号。
fn scan_bib_entry_end(txt: &str, open_pos: usize) -> usize {
    let bytes = txt.as_bytes();
    let mut i = open_pos;
    let mut depth = 0i32;
    let mut in_quotes = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 2;
            continue;
        }
        if b == b'"' && depth == 1 {
            in_quotes = !in_quotes;
            i += 1;
            continue;
        }
        if !in_quotes {
            if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth -= 1;
                if depth == 0 {
                    return i + 1;
                }
            }
        }
        i += 1;
    }
    txt.len()
}

fn bib_project_lock(project_id: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(project_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn normalize_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = false;
    for ch in s.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if !prev_space && !out.is_empty() {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

fn normalize_doi(doi: &str) -> String {
    let low = doi.trim().to_lowercase();
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
    ] {
        if let Some(rest) = low.strip_prefix(prefix) {
            return rest.trim().to_string();
        }
    }
    low
}

fn title_similarity(a: &str, b: &str) -> f64 {
    let na = normalize_text(a);
    let nb = normalize_text(b);
    if na.is_empty() || nb.is_empty() {
        return 0.0;
    }
    if na == nb {
        return 1.0;
    }
    if na.len() >= 16 && nb.len() >= 16 && (na.contains(&nb) || nb.contains(&na)) {
        return 0.92;
    }
    let sa: HashSet<&str> = na.split_whitespace().filter(|w| w.len() > 2).collect();
    let sb: HashSet<&str> = nb.split_whitespace().filter(|w| w.len() > 2).collect();
    if sa.is_empty() || sb.is_empty() {
        return 0.0;
    }
    let inter = sa.intersection(&sb).count() as f64;
    let union = sa.union(&sb).count() as f64;
    if union <= 0.0 { 0.0 } else { inter / union }
}

fn extract_surnames_from_bib_author(author: &str) -> Vec<String> {
    author
        .split(" and ")
        .flat_map(|part| part.split(';'))
        .filter_map(|p| {
            let t = p.trim();
            if t.is_empty() {
                return None;
            }
            let surname = if let Some((last, _)) = t.split_once(',') {
                last.trim()
            } else {
                t.split_whitespace().last().unwrap_or(t)
            };
            let norm = normalize_text(surname);
            if norm.len() >= 2 { Some(norm) } else { None }
        })
        .collect()
}

fn extract_surnames_from_vec(authors: &[String]) -> Vec<String> {
    authors
        .iter()
        .filter_map(|a| {
            let t = a.trim();
            if t.is_empty() {
                return None;
            }
            let surname = if let Some((last, _)) = t.split_once(',') {
                last.trim()
            } else {
                t.split_whitespace().last().unwrap_or(t)
            };
            let norm = normalize_text(surname);
            if norm.len() >= 2 { Some(norm) } else { None }
        })
        .collect()
}

fn extract_bib_field(body: &str, field_names: &[&str]) -> String {
    for field in field_names {
        let pattern = format!(
            r#"(?is)\b{}\s*=\s*(?:\{{((?:[^{{}}]|\{{[^{{}}]*\}})*)\}}|"([^"]*)"|(\d{{4}}))"#,
            regex::escape(field)
        );
        if let Ok(re) = Regex::new(&pattern) {
            if let Some(cap) = re.captures(body) {
                let raw = cap
                    .get(1)
                    .or_else(|| cap.get(2))
                    .or_else(|| cap.get(3))
                    .map(|m| m.as_str())
                    .unwrap_or("");
                let cleaned = raw
                    .replace('{', "")
                    .replace('}', "")
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if !cleaned.is_empty() {
                    return cleaned;
                }
            }
        }
    }
    String::new()
}

fn parse_bib_entries(file_rel: &str, txt: &str) -> Vec<BibEntryParsed> {
    static RE_START: OnceLock<Regex> = OnceLock::new();
    let re_start = RE_START.get_or_init(|| Regex::new(r"@([a-zA-Z]+)\s*\{\s*([^,\s\}]+)\s*,").unwrap());
    let mut entries = Vec::new();
    for cap in re_start.captures_iter(txt) {
        let Some(full) = cap.get(0) else { continue };
        let entry_type = cap[1].to_lowercase();
        if matches!(entry_type.as_str(), "comment" | "preamble" | "string") {
            continue;
        }
        let key = cap[2].trim().to_string();
        let line = txt[..full.start()].bytes().filter(|&b| b == b'\n').count() + 1;

        // Walk matching braces from the opening `{`
        let open_pos = match txt[full.start()..full.end()].find('{') {
            Some(off) => full.start() + off,
            None => continue,
        };
        let end_byte = scan_bib_entry_end(txt, open_pos);
        let body_end = if end_byte > full.end()
            && txt.as_bytes().get(end_byte.saturating_sub(1)) == Some(&b'}')
        {
            end_byte - 1
        } else {
            end_byte.max(full.end()).min(txt.len())
        };
        let body = &txt[full.end()..body_end];
        let title = extract_bib_field(body, &["title"]);
        let author = extract_bib_field(body, &["author"]);
        let year_str = extract_bib_field(body, &["year"]);
        let year = year_str
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect::<String>()
            .get(..4)
            .and_then(|s| s.parse::<i64>().ok());
        let doi = extract_bib_field(body, &["doi"]);
        let venue = extract_bib_field(body, &["journal", "booktitle", "publisher"]);
        entries.push(BibEntryParsed {
            key,
            entry_type,
            file: file_rel.to_string(),
            line,
            start_byte: full.start(),
            end_byte,
            title,
            author,
            year,
            doi,
            venue,
        });
    }
    entries
}

fn load_local_library(state: &AppState) -> Vec<LocalDocRecord> {
    let conn_owned = state.open_read_conn().ok();
    let conn_guard = if conn_owned.is_none() {
        state.db_lock().ok()
    } else {
        None
    };
    let Some(conn) = conn_owned.as_ref().or_else(|| conn_guard.as_deref()) else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, key, title, authors, year, venue, doi FROM documents ORDER BY updated_at DESC",
    ) else {
        return Vec::new();
    };
    stmt.query_map([], |r| {
        let authors_raw: String = r.get(3)?;
        let authors: Vec<String> = serde_json::from_str(&authors_raw).unwrap_or_default();
        Ok(LocalDocRecord {
            id: r.get(0)?,
            key: r.get(1)?,
            title: r.get(2)?,
            authors,
            year: r.get(4)?,
            venue: r.get(5)?,
            doi: r.get(6)?,
        })
    })
    .ok()
    .map(|rows| rows.flatten().collect())
    .unwrap_or_default()
}

fn match_local_for_bib(entry: &BibEntryParsed, docs: &[LocalDocRecord]) -> Option<CanonicalMeta> {
    let norm_doi = normalize_doi(&entry.doi);
    if !norm_doi.is_empty() {
        if let Some(d) = docs.iter().find(|d| normalize_doi(&d.doi) == norm_doi) {
            return Some(CanonicalMeta {
                source: "local".into(),
                doc_key: Some(d.key.clone()),
                title: d.title.clone(),
                authors: d.authors.clone(),
                year: d.year,
                venue: d.venue.clone(),
                doi: d.doi.clone(),
            });
        }
    }
    let mut best: Option<(f64, &LocalDocRecord)> = None;
    for d in docs {
        let sim = title_similarity(&entry.title, &d.title);
        if sim >= 0.65 && best.map(|(bs, _)| sim > bs).unwrap_or(true) {
            best = Some((sim, d));
        }
    }
    best.map(|(_, d)| CanonicalMeta {
        source: "local".into(),
        doc_key: Some(d.key.clone()),
        title: d.title.clone(),
        authors: d.authors.clone(),
        year: d.year,
        venue: d.venue.clone(),
        doi: d.doi.clone(),
    })
}

fn suggest_local_for_missing_key<'a>(cite_key: &str, docs: &'a [LocalDocRecord]) -> Option<&'a LocalDocRecord> {
    let ck_low = cite_key.to_lowercase();
    if let Some(d) = docs.iter().find(|d| d.key.eq_ignore_ascii_case(cite_key)) {
        return Some(d);
    }
    let year_digits: Option<i64> = Regex::new(r"(19|20)\d{2}")
        .ok()
        .and_then(|re| re.find(&ck_low))
        .and_then(|m| m.as_str().parse::<i64>().ok());
    let letters: String = ck_low.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
    if letters.len() >= 3 {
        let mut best: Option<(i32, &LocalDocRecord)> = None;
        for d in docs {
            let mut score = 0;
            let surnames = extract_surnames_from_vec(&d.authors);
            if surnames.iter().any(|s| s == &letters || s.starts_with(&letters)) {
                score += 3;
            }
            if year_digits.is_some() && d.year == year_digits {
                score += 2;
            }
            if normalize_text(&d.title).contains(&letters) {
                score += 1;
            }
            if score >= 3 && best.map(|(bs, _)| score > bs).unwrap_or(true) {
                best = Some((score, d));
            }
        }
        return best.map(|(_, d)| d);
    }
    None
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

async fn lookup_crossref(doi: &str, title: &str) -> Option<CanonicalMeta> {
    let client = http_client::public_client(
        std::time::Duration::from_secs(6),
        "ReadX-CitationGuard/2.5 (mailto:readx@localhost)",
    );
    let norm_doi = normalize_doi(doi);

    if !norm_doi.is_empty() {
        let url = format!(
            "https://api.crossref.org/works/{}",
            percent_encode(&norm_doi)
        );
        if let Ok(resp) = client
            .get(&url)
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(m) = parse_crossref_item(&v["message"]) {
                        return Some(m);
                    }
                }
            }
        }
    }

    if !title.trim().is_empty() {
        let url = format!(
            "https://api.crossref.org/works?query.bibliographic={}&rows=3",
            percent_encode(title.trim())
        );
        if let Ok(resp) = client
            .get(&url)
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(items) = v["message"]["items"].as_array() {
                        let mut best: Option<(f64, CanonicalMeta)> = None;
                        for it in items {
                            if let Some(m) = parse_crossref_item(it) {
                                let sim = title_similarity(title, &m.title);
                                if sim >= 0.68 && best.as_ref().map(|(bs, _)| sim > *bs).unwrap_or(true) {
                                    best = Some((sim, m));
                                }
                            }
                        }
                        if let Some((_, m)) = best {
                            return Some(m);
                        }
                    }
                }
            }
        }
    }

    None
}

async fn lookup_openalex(title: &str) -> Option<CanonicalMeta> {
    if title.trim().is_empty() {
        return None;
    }
    let client = http_client::public_client(
        std::time::Duration::from_secs(6),
        "ReadX-CitationGuard/2.5",
    );
    let url = format!(
        "https://api.openalex.org/works?search={}&per-page=3",
        percent_encode(title.trim())
    );
    let resp = client
        .get(&url)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v = resp.json::<Value>().await.ok()?;
    let results = v["results"].as_array()?;
    let mut best: Option<(f64, CanonicalMeta)> = None;
    for r in results {
        let rtitle = r["title"].as_str().unwrap_or("").trim();
        if rtitle.is_empty() {
            continue;
        }
        let sim = title_similarity(title, rtitle);
        if sim < 0.68 {
            continue;
        }
        let authors: Vec<String> = r["authorships"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| a["author"]["display_name"].as_str().map(str::to_string))
            .collect();
        let year = r["publication_year"].as_i64();
        let doi = normalize_doi(r["doi"].as_str().unwrap_or(""));
        let venue = r["primary_location"]["source"]["display_name"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let m = CanonicalMeta {
            source: "openalex".into(),
            doc_key: None,
            title: rtitle.to_string(),
            authors,
            year,
            venue,
            doi,
        };
        if best.as_ref().map(|(bs, _)| sim > *bs).unwrap_or(true) {
            best = Some((sim, m));
        }
    }
    best.map(|(_, m)| m)
}

fn parse_crossref_item(item: &Value) -> Option<CanonicalMeta> {
    let title = item["title"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if title.is_empty() {
        return None;
    }
    let authors: Vec<String> = item["author"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| {
            let given = a["given"].as_str().unwrap_or("").trim();
            let family = a["family"].as_str().unwrap_or("").trim();
            if family.is_empty() && given.is_empty() {
                None
            } else if given.is_empty() {
                Some(family.to_string())
            } else {
                Some(format!("{given} {family}"))
            }
        })
        .collect();
    let year = item["published"]["date-parts"][0][0]
        .as_i64()
        .or_else(|| item["issued"]["date-parts"][0][0].as_i64())
        .or_else(|| item["created"]["date-parts"][0][0].as_i64());
    let doi = normalize_doi(item["DOI"].as_str().unwrap_or(""));
    let venue = item["container-title"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Some(CanonicalMeta {
        source: "crossref".into(),
        doc_key: None,
        title,
        authors,
        year,
        venue,
        doi,
    })
}

fn check_author_year_issues(entry: &BibEntryParsed, canon: &CanonicalMeta) -> Vec<String> {
    let mut issues = Vec::new();
    if let (Some(ey), Some(cy)) = (entry.year, canon.year) {
        if (ey - cy).abs() >= 1 {
            issues.push(format!("年份不一致：.bib 为 {ey}，权威记录为 {cy}"));
        }
    }
    let bib_surnames = extract_surnames_from_bib_author(&entry.author);
    let canon_surnames = extract_surnames_from_vec(&canon.authors);
    if !bib_surnames.is_empty() && !canon_surnames.is_empty() {
        let any_overlap = bib_surnames
            .iter()
            .any(|bs| canon_surnames.iter().any(|cs| cs == bs || cs.contains(bs) || bs.contains(cs)));
        if !any_overlap {
            issues.push(format!(
                "作者不匹配：.bib 为 `{}`，权威记录为 `{}`",
                entry.author,
                canon.authors.iter().take(3).cloned().collect::<Vec<_>>().join(", ")
            ));
        }
    }
    issues
}

fn sanitize_cite_key(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ':' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "ref".to_string()
    } else {
        cleaned
    }
}

fn escape_bibtex_value(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '{' => out.push_str(r"\{"),
            '}' => out.push_str(r"\}"),
            '%' => out.push_str(r"\%"),
            '&' => out.push_str(r"\&"),
            '#' => out.push_str(r"\#"),
            '\r' | '\n' => out.push(' '),
            other => out.push(other),
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn format_bibtex_entry(cite_key: &str, meta: &CanonicalMeta) -> String {
    let clean_key = sanitize_cite_key(cite_key);
    let yr = meta.year.map(|y| y.to_string()).unwrap_or_default();
    let title = escape_bibtex_value(&meta.title);
    let mut lines = vec![
        format!("@article{{{clean_key},"),
        format!("  title = {{{title}}},"),
    ];
    if !meta.authors.is_empty() {
        let authors = meta
            .authors
            .iter()
            .map(|a| escape_bibtex_value(a))
            .filter(|a| !a.is_empty())
            .collect::<Vec<_>>()
            .join(" and ");
        if !authors.is_empty() {
            lines.push(format!("  author = {{{authors}}},"));
        }
    }
    if !yr.is_empty() {
        lines.push(format!("  year = {{{yr}}},"));
    }
    if !meta.venue.is_empty() {
        let venue = escape_bibtex_value(&meta.venue);
        if !venue.is_empty() {
            lines.push(format!("  journal = {{{venue}}},"));
        }
    }
    if !meta.doi.is_empty() {
        let doi = escape_bibtex_value(&meta.doi);
        if !doi.is_empty() {
            lines.push(format!("  doi = {{{doi}}},"));
        }
    }
    lines.push("}".to_string());
    lines.join("\n")
}

/// POST /v1/latex/projects/{id}/citations/audit — 一键引用防幻觉体检
pub async fn citations_audit(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let check_remote = body
        .get("checkRemote")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let sdir = match safe_project_src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };

    let (cited_map, bib_map, bib_files) = tokio::task::spawn_blocking(move || {
        static RE_CITE: OnceLock<Regex> = OnceLock::new();
        let re_cite = RE_CITE
            .get_or_init(|| Regex::new(r"\\cite[a-zA-Z]*\s*(?:\[[^\]]*\])*\s*\{([^}]+)\}").unwrap());

        let mut cited_map: HashMap<String, Vec<CiteOccurrence>> = HashMap::new();
        let mut bib_map: HashMap<String, BibEntryParsed> = HashMap::new();
        let mut bib_files: Vec<String> = Vec::new();

        if sdir.is_dir() {
            for entry in WalkDir::new(&sdir).into_iter().flatten() {
                if !entry.file_type().is_file() {
                    continue;
                }
                let ext = entry
                    .path()
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if ext != "tex" && ext != "bib" {
                    continue;
                }
                let rel = entry
                    .path()
                    .strip_prefix(&sdir)
                    .ok()
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_default();
                let Ok(txt) = std::fs::read_to_string(entry.path()) else {
                    continue;
                };
                if ext == "bib" {
                    bib_files.push(rel.clone());
                    for parsed in parse_bib_entries(&rel, &txt) {
                        bib_map.entry(parsed.key.clone()).or_insert(parsed);
                    }
                } else {
                    for (idx, line) in txt.lines().enumerate() {
                        let code_part = strip_latex_comment(line);
                        for cap in re_cite.captures_iter(code_part) {
                            for raw_k in cap[1].split(',') {
                                let k = raw_k.trim();
                                if !k.is_empty() {
                                    cited_map.entry(k.to_string()).or_default().push(
                                        CiteOccurrence {
                                            file: rel.clone(),
                                            line: idx + 1,
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        bib_files.sort();
        (cited_map, bib_map, bib_files)
    })
    .await
    .unwrap_or_default();

    let st_lib = state.clone();
    let local_docs = tokio::task::spawn_blocking(move || load_local_library(&st_lib))
        .await
        .unwrap_or_default();
    let mut keys_sorted: Vec<String> = cited_map.keys().cloned().collect();
    keys_sorted.sort();

    // 预匹配本地文献库，并收集最多 12 条需要远端联查的条目做有界并发请求（并发度 4）
    const MAX_REMOTE_CHECKS: usize = 12;
    let mut local_matches: HashMap<String, Option<CanonicalMeta>> = HashMap::new();
    let mut remote_candidates: Vec<(String, String, String)> = Vec::new();
    for key in &keys_sorted {
        if let Some(bib) = bib_map.get(key) {
            let local_hit = match_local_for_bib(bib, &local_docs);
            if local_hit.is_none() && check_remote && remote_candidates.len() < MAX_REMOTE_CHECKS {
                remote_candidates.push((key.clone(), bib.doi.clone(), bib.title.clone()));
            }
            local_matches.insert(key.clone(), local_hit);
        }
    }

    let remote_results: HashMap<String, Option<CanonicalMeta>> = if remote_candidates.is_empty() {
        HashMap::new()
    } else {
        stream::iter(remote_candidates)
            .map(|(key, doi, title)| async move {
                let mut canon = lookup_crossref(&doi, &title).await;
                if canon.is_none() {
                    canon = lookup_openalex(&title).await;
                }
                (key, canon)
            })
            .buffer_unordered(4)
            .collect()
            .await
    };

    let mut items: Vec<Value> = Vec::new();
    let mut verified = 0usize;
    let mut missing_bib = 0usize;
    let mut suspected_hallucination = 0usize;
    let mut mismatch = 0usize;
    let mut unverified = 0usize;

    for key in &keys_sorted {
        let occs = cited_map.get(key).cloned().unwrap_or_default();
        let occ_json: Vec<Value> = occs
            .iter()
            .map(|o| json!({ "file": o.file, "line": o.line }))
            .collect();

        let Some(bib) = bib_map.get(key) else {
            missing_bib += 1;
            let suggested = suggest_local_for_missing_key(key, &local_docs).map(|d| {
                json!({
                    "docKey": d.key,
                    "title": d.title,
                    "authors": d.authors,
                    "year": d.year,
                    "venue": d.venue,
                    "doi": d.doi,
                })
            });
            items.push(json!({
                "citeKey": key,
                "status": "missing_bib",
                "occurrences": occ_json,
                "issues": ["正文中存在 \\cite 引用，但项目 .bib 文件中未定义该条目"],
                "suggestedLocal": suggested,
            }));
            continue;
        };

        let mut canon = local_matches.remove(key).flatten();
        let was_remote_checked = remote_results.contains_key(key);
        if canon.is_none() && was_remote_checked {
            canon = remote_results.get(key).cloned().flatten();
        }

        let (status, issues, canon_json) = match canon {
            Some(c) => {
                let iss = check_author_year_issues(bib, &c);
                let st = if !iss.is_empty() {
                    mismatch += 1;
                    "author_year_mismatch"
                } else if c.source == "local" {
                    verified += 1;
                    "verified_local"
                } else {
                    verified += 1;
                    "verified_remote"
                };
                let cj = json!({
                    "source": c.source,
                    "docKey": c.doc_key,
                    "title": c.title,
                    "authors": c.authors,
                    "year": c.year,
                    "venue": c.venue,
                    "doi": c.doi,
                });
                (st, iss, Some(cj))
            }
            None => {
                if was_remote_checked {
                    suspected_hallucination += 1;
                    (
                        "suspected_hallucination",
                        vec!["在本地文献库、CrossRef 与 OpenAlex 中均未找到匹配文献，疑似 AI 编造引用或标题严重失真".to_string()],
                        None,
                    )
                } else if check_remote {
                    unverified += 1;
                    (
                        "unverified",
                        vec![format!(
                            "未在本地书库命中（超出单次远端联查上限 {MAX_REMOTE_CHECKS} 条，未发起 CrossRef/OpenAlex 核验）"
                        )],
                        None,
                    )
                } else {
                    unverified += 1;
                    (
                        "unverified",
                        vec!["未在本地书库命中（未开启远端 CrossRef/OpenAlex 核验）".to_string()],
                        None,
                    )
                }
            }
        };

        items.push(json!({
            "citeKey": key,
            "status": status,
            "occurrences": occ_json,
            "bib": {
                "file": bib.file,
                "line": bib.line,
                "entryType": bib.entry_type,
                "title": bib.title,
                "author": bib.author,
                "year": bib.year,
                "doi": bib.doi,
                "venue": bib.venue,
            },
            "issues": issues,
            "canonical": canon_json,
        }));
    }

    let mut unused_bib: Vec<Value> = bib_map
        .values()
        .filter(|b| !cited_map.contains_key(&b.key))
        .map(|b| {
            json!({
                "citeKey": b.key,
                "file": b.file,
                "line": b.line,
                "title": b.title,
                "year": b.year,
            })
        })
        .collect();
    unused_bib.sort_by(|a, b| {
        a["citeKey"]
            .as_str()
            .unwrap_or("")
            .cmp(b["citeKey"].as_str().unwrap_or(""))
    });

    Json(json!({
        "summary": {
            "totalCited": keys_sorted.len(),
            "verified": verified,
            "missingBib": missing_bib,
            "suspectedHallucination": suspected_hallucination,
            "mismatch": mismatch,
            "unverified": unverified,
            "unusedBib": unused_bib.len(),
        },
        "bibFiles": bib_files,
        "items": items,
        "unusedBib": unused_bib,
        "checkedAt": now_iso(),
    }))
    .into_response()
}

/// POST /v1/latex/projects/{id}/citations/autofill — 一键从本地书库或 CrossRef/DOI 自动补全或修正 BibTeX
pub async fn citations_autofill(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let sdir = match safe_project_src_dir(&state, &id) {
        Ok(d) => d,
        Err(e) => return api_err(StatusCode::BAD_REQUEST, e).into_response(),
    };
    let cite_key_req = body
        .get("citeKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let doc_key = body
        .get("docKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let doi = body
        .get("doi")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let title = body
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let bib_file_req = body
        .get("bibFile")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let replace_existing = body
        .get("replaceExisting")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // 1. 解析权威元数据（本地书库优先，其次 CrossRef DOI/标题，再其次 OpenAlex）
    let mut meta: Option<CanonicalMeta> = None;
    if !doc_key.is_empty() {
        let st_lib = state.clone();
        let dk_bg = doc_key.clone();
        meta = tokio::task::spawn_blocking(move || {
            let local_docs = load_local_library(&st_lib);
            local_docs
                .into_iter()
                .find(|d| d.key == dk_bg || d.id == dk_bg)
                .map(|d| CanonicalMeta {
                    source: "local".into(),
                    doc_key: Some(d.key),
                    title: d.title,
                    authors: d.authors,
                    year: d.year,
                    venue: d.venue,
                    doi: d.doi,
                })
        })
        .await
        .ok()
        .flatten();
    }
    if meta.is_none() && (!doi.is_empty() || !title.is_empty()) {
        meta = lookup_crossref(&doi, &title).await;
        if meta.is_none() && !title.is_empty() {
            meta = lookup_openalex(&title).await;
        }
    }
    let Some(meta) = meta else {
        return api_err(
            StatusCode::NOT_FOUND,
            "未能在本地书库或 CrossRef/OpenAlex 中找到匹配的文献元数据，请提供有效的 docKey、DOI 或完整标题",
        )
        .into_response();
    };

    let raw_key = if !cite_key_req.is_empty() {
        cite_key_req
    } else if let Some(ref dk) = meta.doc_key {
        dk.clone()
    } else {
        let first_surname = extract_surnames_from_vec(&meta.authors)
            .into_iter()
            .next()
            .unwrap_or_else(|| "ref".into());
        let yr = meta.year.map(|y| y.to_string()).unwrap_or_default();
        format!("{first_surname}{yr}")
    };
    let final_key = sanitize_cite_key(&raw_key);

    // 2. 选择目标 .bib 文件并在单项目互斥锁与后台线程中安全读写
    let bibtex = format_bibtex_entry(&final_key, &meta);
    let st_io = state.clone();
    let proj_id = id.clone();
    let final_key_io = final_key.clone();
    let bibtex_io = bibtex.clone();
    let io_result = tokio::task::spawn_blocking(move || -> Result<String, (StatusCode, String)> {
        let project_lock = bib_project_lock(&proj_id);
        let _guard = project_lock.lock().unwrap_or_else(|e| e.into_inner());

        let bib_rel = if !bib_file_req.is_empty() {
            bib_file_req
        } else {
            WalkDir::new(&sdir)
                .max_depth(3)
                .into_iter()
                .flatten()
                .find(|e| {
                    e.file_type().is_file()
                        && e.path()
                            .extension()
                            .and_then(|x| x.to_str())
                            .is_some_and(|x| x.eq_ignore_ascii_case("bib"))
                })
                .and_then(|e| {
                    e.path()
                        .strip_prefix(&sdir)
                        .ok()
                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                })
                .unwrap_or_else(|| "references.bib".to_string())
        };
        let dest = safe_join_rel(&sdir, &bib_rel).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
        if let Some(parent) = dest.parent() {
            let _ = std::fs::create_dir_all(parent);
        }

        let existing = std::fs::read_to_string(&dest).unwrap_or_default();
        let parsed_entries = parse_bib_entries(&bib_rel, &existing);
        let existing_entry = parsed_entries
            .iter()
            .find(|e| e.key.eq_ignore_ascii_case(&final_key_io));

        let updated_content = match existing_entry {
            Some(ent) if replace_existing => {
                format!(
                    "{}{}{}",
                    &existing[..ent.start_byte],
                    bibtex_io,
                    &existing[ent.end_byte..]
                )
            }
            Some(_) => existing,
            None => {
                if existing.trim().is_empty() {
                    format!("{bibtex_io}\n")
                } else {
                    format!("{}\n\n{bibtex_io}\n", existing.trim_end())
                }
            }
        };

        std::fs::write(&dest, updated_content)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("写入 {bib_rel} 失败: {e}")))?;

        if let Ok(conn) = st_io.db_lock() {
            let _ = conn.execute(
                "UPDATE latex_projects SET updated_at = ?1 WHERE id = ?2",
                params![now_iso(), proj_id],
            );
        }
        Ok(bib_rel)
    })
    .await;

    let bib_rel = match io_result {
        Ok(Ok(rel)) => rel,
        Ok(Err((code, msg))) => return api_err(code, msg).into_response(),
        Err(e) => {
            return api_err(StatusCode::INTERNAL_SERVER_ERROR, format!("后台写入异常: {e}"))
                .into_response()
        }
    };

    Json(json!({
        "ok": true,
        "bibFile": bib_rel,
        "citeKey": final_key,
        "bibtex": bibtex,
        "meta": {
            "source": meta.source,
            "title": meta.title,
            "authors": meta.authors,
            "year": meta.year,
            "venue": meta.venue,
            "doi": meta.doi,
        }
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bib_parser_and_mismatch_detection_work() {
        let sample = r#"
@article{smith2025cbct,
  title = {Sparse-View {CBCT} Reconstruction via Dual-Domain},
  author = {Alice Smith and Bob Lee},
  year = {2024},
  journal = {MICCAI},
  doi = {10.1000/cbct}
}
"#;
        let parsed = parse_bib_entries("references.bib", sample);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].key, "smith2025cbct");
        assert_eq!(parsed[0].year, Some(2024));
        let canon = CanonicalMeta {
            source: "local".into(),
            doc_key: Some("smith2025cbct".into()),
            title: "Sparse-View CBCT Reconstruction via Dual-Domain".into(),
            authors: vec!["Alice Smith".into(), "Bob Lee".into()],
            year: Some(2025),
            venue: "MICCAI".into(),
            doi: "10.1000/cbct".into(),
        };
        let issues = check_author_year_issues(&parsed[0], &canon);
        assert_eq!(issues.len(), 1);
        assert!(issues[0].contains("年份不一致"));
    }

    #[test]
    fn strip_latex_comment_respects_escaped_percent() {
        assert_eq!(
            strip_latex_comment(r"50\% improvement \cite{foo} % trailing comment \cite{bar}"),
            r"50\% improvement \cite{foo} "
        );
        assert_eq!(
            strip_latex_comment(r"line break \\% real comment"),
            r"line break \\"
        );
        assert_eq!(
            strip_latex_comment(r"three \\\% escaped percent \cite{ok}"),
            r"three \\\% escaped percent \cite{ok}"
        );
    }

    #[test]
    fn safe_join_rel_blocks_windows_drive_and_traversal() {
        let root = std::path::Path::new("tmp_src");
        assert!(safe_join_rel(root, "tables/ablation.tex").is_ok());
        assert!(safe_join_rel(root, "C:/Users/evil.tex").is_err());
        assert!(safe_join_rel(root, "D:foo.tex").is_err());
        assert!(safe_join_rel(root, "../escape.tex").is_err());
        assert!(safe_join_rel(root, r"sub\evil.tex").is_err());
    }

    #[test]
    fn bib_parser_handles_escaped_and_quoted_braces_with_exact_offsets() {
        let sample = "@article{ key1 ,\n  title = \"Value \\{a\\} and {unbalanced } inside quotes\",\n  author = {Alice Smith},\n  year = {2025}\n}\n\n@inproceedings{key2,\n  title = {Normal {key1, fake} Title},\n  year = {2024}\n}\n";
        let entries = parse_bib_entries("references.bib", sample);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].key, "key1");
        assert_eq!(entries[1].key, "key2");
        assert!(sample[entries[0].start_byte..entries[0].end_byte].ends_with('}'));
        assert!(sample[entries[1].start_byte..entries[1].end_byte].starts_with("@inproceedings{key2,"));
    }

    #[test]
    fn parse_bib_entries_does_not_panic_on_unclosed_multibyte_utf8() {
        let unclosed = "@article{zh2025,\n  title = {双域稀疏视角锥束CT重建方法";
        let entries = parse_bib_entries("broken.bib", unclosed);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].key, "zh2025");
        assert_eq!(entries[0].end_byte, unclosed.len());
    }

    #[test]
    fn sanitize_cite_key_and_escape_bibtex_value_preserve_valid_bib() {
        assert_eq!(sanitize_cite_key("smith.2024"), "smith_2024");
        assert_eq!(sanitize_cite_key("o'brien2024"), "o_brien2024");
        let meta = CanonicalMeta {
            source: "crossref".into(),
            doc_key: None,
            title: "100% Accuracy: {CT & MRI} #1\nStudy".into(),
            authors: vec!["Alice & Bob".into()],
            year: Some(2025),
            venue: "CVPR {Workshop} %1".into(),
            doi: "10.1000/test".into(),
        };
        let key = sanitize_cite_key("smith.2025");
        let bib = format_bibtex_entry(&key, &meta);
        assert!(bib.starts_with("@article{smith_2025,"));
        assert!(bib.contains(r"100\% Accuracy: \{CT \& MRI\} \#1 Study"));
        let parsed = parse_bib_entries("references.bib", &bib);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].key, key);
        assert_eq!(parsed[0].end_byte, bib.len());
    }
}
