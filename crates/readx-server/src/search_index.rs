//! CJK 增强本地全文检索引擎（双流 CJK Bigram/Unigram 分词 + SQLite FTS5 + 多信号重排 + 高亮摘要）。
//! 参考 GenOffice (Apache-2.0) `apps/shell/src/main/file-index/`（`tokenize.ts`、`store.ts`、`rerank.ts`、`snippet.ts`）
//! 移植到 ReadX Rust + `rusqlite` 后端，彻底解决 SQLite FTS5 `unicode61` 无法切分中文词组的问题。

use crate::state::{api_err, AppState};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const MAX_QUERY_CHARS: usize = 512;
const MIN_SEARCH_LIMIT: usize = 1;
const MAX_SEARCH_LIMIT: usize = 200;

/// CJK Unicode 区间判定（与 GenOffice `tokenize.ts` 保持一致）
pub fn is_cjk_char(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x2E80..=0x2FDF
            | 0x3005..=0x3007
            | 0x3040..=0x30FF
            | 0x3100..=0x312F
            | 0x3130..=0x318F
            | 0x31A0..=0x31FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xA960..=0xA97F
            | 0xAC00..=0xD7FF
            | 0xF900..=0xFAFF
            | 0xFF66..=0xFF9F
            | 0x1100..=0x11FF
            | 0x20000..=0x323AF
    )
}

/// 全角 ASCII 折叠为半角并转小写
fn fold_char(ch: char) -> char {
    let cp = ch as u32;
    if (0xFF01..=0xFF5E).contains(&cp) {
        if let Some(c) = char::from_u32(cp - 0xFEE0) {
            return c.to_ascii_lowercase();
        }
    }
    if ch.is_ascii() {
        ch.to_ascii_lowercase()
    } else {
        ch
    }
}

/// 将全角 ASCII 折叠为半角并执行 Unicode 小写化，确保 QueryTerm 与正文匹配一致
fn fold_fullwidth_and_lower(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        let folded = fold_char(ch);
        for lc in folded.to_lowercase() {
            out.push(lc);
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct TokenizedText {
    pub bi: Vec<String>,
    pub uni: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RunKind {
    Cjk,
    Word,
}

/// 将任意中英混合文本拆分为 Bigram 流（CJK 两字滑动窗口 + 英文/数字整词）与 Unigram 流（CJK 单字 + 英文整词）
pub fn tokenize_cjk(text: &str) -> TokenizedText {
    let mut bi = Vec::new();
    let mut uni = Vec::new();
    let mut cur_kind: Option<RunKind> = None;
    let mut cur_chars: Vec<char> = Vec::new();

    let flush = |kind: RunKind, chars: &[char], bi: &mut Vec<String>, uni: &mut Vec<String>| {
        if chars.is_empty() {
            return;
        }
        match kind {
            RunKind::Word => {
                let word: String = chars.iter().collect();
                bi.push(word.clone());
                uni.push(word);
            }
            RunKind::Cjk => {
                for &c in chars {
                    uni.push(c.to_string());
                }
                if chars.len() == 1 {
                    bi.push(chars[0].to_string());
                } else {
                    for w in chars.windows(2) {
                        let mut s = String::with_capacity(6);
                        s.push(w[0]);
                        s.push(w[1]);
                        bi.push(s);
                    }
                }
            }
        }
    };

    for raw_ch in text.chars() {
        let ch = fold_char(raw_ch);
        let kind = if is_cjk_char(ch) {
            Some(RunKind::Cjk)
        } else if ch.is_alphanumeric() {
            Some(RunKind::Word)
        } else {
            None
        };
        match (cur_kind, kind) {
            (Some(ck), Some(nk)) if ck == nk => cur_chars.push(ch),
            (Some(ck), next) => {
                flush(ck, &cur_chars, &mut bi, &mut uni);
                cur_chars.clear();
                cur_kind = next;
                if next.is_some() {
                    cur_chars.push(ch);
                }
            }
            (None, Some(nk)) => {
                cur_kind = Some(nk);
                cur_chars.push(ch);
            }
            (None, None) => {}
        }
    }
    if let Some(ck) = cur_kind {
        flush(ck, &cur_chars, &mut bi, &mut uni);
    }
    TokenizedText { bi, uni }
}

#[derive(Debug, Clone)]
pub struct QueryTerm {
    pub raw: String,
    pub tokens: TokenizedText,
    pub bigram_safe: bool,
    pub is_phrase: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ParsedSearchQuery {
    pub include: Vec<QueryTerm>,
    pub exclude: Vec<QueryTerm>,
}

/// 解析高级检索语法：空格 AND、`"引号短语"`、`-排除词`（自动限制最大查询长度并折叠全角 ASCII）
pub fn parse_search_query(input: &str) -> ParsedSearchQuery {
    let mut out = ParsedSearchQuery::default();
    let chars: Vec<char> = input.chars().take(MAX_QUERY_CHARS).collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let mut excluded = false;
        if chars[i] == '-' && i + 1 < chars.len() && !chars[i + 1].is_whitespace() {
            excluded = true;
            i += 1;
        }
        let mut is_phrase = false;
        let term_raw = if chars[i] == '"' {
            is_phrase = true;
            i += 1;
            let start = i;
            while i < chars.len() && chars[i] != '"' {
                i += 1;
            }
            let s: String = chars[start..i].iter().collect();
            if i < chars.len() && chars[i] == '"' {
                i += 1;
            }
            s
        } else {
            let start = i;
            while i < chars.len() && !chars[i].is_whitespace() {
                i += 1;
            }
            chars[start..i].iter().collect()
        };
        let clean = term_raw.trim();
        if clean.is_empty() {
            continue;
        }
        let tokens = tokenize_cjk(clean);
        if tokens.bi.is_empty() && tokens.uni.is_empty() {
            continue;
        }
        // 判断是否存在单字 CJK 串：若全为 >=2 字 CJK 或拉丁词，则走 bigram 列更精准
        let has_single_cjk = tokens
            .bi
            .iter()
            .any(|t| t.chars().count() == 1 && t.chars().all(is_cjk_char));
        let qt = QueryTerm {
            raw: fold_fullwidth_and_lower(clean),
            tokens,
            bigram_safe: !has_single_cjk,
            is_phrase,
        };
        if excluded {
            out.exclude.push(qt);
        } else {
            out.include.push(qt);
        }
    }
    out
}

/// 构造安全的 FTS5 MATCH 表达式（自动选择 `text_bi` 或 `text_uni` 列，并将单 token `-排除词` 下推为 `NOT` 子句）
pub fn build_fts5_match(parsed: &ParsedSearchQuery) -> String {
    let mut clauses = Vec::new();
    for term in &parsed.include {
        let (col, toks) = if term.bigram_safe {
            ("text_bi", &term.tokens.bi)
        } else {
            ("text_uni", &term.tokens.uni)
        };
        if toks.is_empty() {
            continue;
        }
        if toks.len() == 1 {
            let t = toks[0].replace('"', "\"\"");
            clauses.push(format!("{col}:\"{t}\""));
        } else {
            let joined = toks
                .iter()
                .map(|t| t.replace('"', "\"\""))
                .collect::<Vec<_>>()
                .join(" ");
            clauses.push(format!("{col}:\"{joined}\""));
        }
    }
    if clauses.is_empty() {
        return String::new();
    }
    let mut expr = clauses.join(" AND ");
    for ex in &parsed.exclude {
        if ex.is_phrase {
            continue;
        }
        let (col, toks) = if ex.bigram_safe {
            ("text_bi", &ex.tokens.bi)
        } else {
            ("text_uni", &ex.tokens.uni)
        };
        if toks.len() == 1 {
            let t = toks[0].replace('"', "\"\"");
            expr.push_str(&format!(" NOT {col}:\"{t}\""));
        }
    }
    expr
}

/// 读取软删除（回收站 `deleted == true`）的文档 ID/Key 集合；若表不存在或无记录则返回空集。
pub fn load_deleted_doc_ids(conn: &Connection) -> HashSet<String> {
    let mut deleted = HashSet::new();
    let Ok(raw) = conn.query_row(
        "SELECT value_json FROM app_state WHERE key = 'documents.meta'",
        [],
        |r| r.get::<_, String>(0),
    ) else {
        return deleted;
    };
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
        for (k, v) in map {
            if v.get("deleted").and_then(|d| d.as_bool()).unwrap_or(false) {
                deleted.insert(k);
            }
        }
    }
    deleted
}

/// 初始化 CJK 双流 FTS5 虚拟表及 `document_pages` 删除/更新清理触发器（仅在可写连接调用）
pub fn ensure_cjk_fts_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS document_pages_cjk_fts USING fts5(
            document_id UNINDEXED,
            page UNINDEXED,
            text_bi,
            text_uni,
            tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER IF NOT EXISTS document_pages_cjk_ad AFTER DELETE ON document_pages BEGIN
            DELETE FROM document_pages_cjk_fts WHERE rowid = old.rowid;
        END;
        CREATE TRIGGER IF NOT EXISTS document_pages_cjk_au AFTER UPDATE ON document_pages BEGIN
            DELETE FROM document_pages_cjk_fts WHERE rowid = old.rowid;
        END;",
    )
}

/// 只读探测：检查 CJK FTS5 表是否缺失或存在尚未同步的非空正文页（不在只读连接执行写操作）
pub fn cjk_index_needs_sync(conn: &Connection) -> bool {
    let table_exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_pages_cjk_fts')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !table_exists {
        return true;
    }
    conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM document_pages p
            LEFT JOIN document_pages_cjk_fts f ON f.rowid = p.rowid
            WHERE length(p.text) > 0 AND f.rowid IS NULL
        )",
        [],
        |r| r.get(0),
    )
    .unwrap_or(false)
}

/// 同步单页正文到 `document_pages_cjk_fts`（仅在可写连接调用，适用于 `put_page` 等增量写入）
pub fn sync_cjk_page_writable(
    conn: &Connection,
    doc_id: &str,
    page: i64,
    text: &str,
) -> Result<(), String> {
    ensure_cjk_fts_schema(conn).map_err(|e| e.to_string())?;
    let rowid: Option<i64> = conn
        .query_row(
            "SELECT rowid FROM document_pages WHERE document_id = ?1 AND page = ?2",
            params![doc_id, page],
            |r| r.get(0),
        )
        .ok();
    let Some(rowid) = rowid else {
        return Ok(());
    };
    if text.is_empty() {
        conn.execute(
            "DELETE FROM document_pages_cjk_fts WHERE rowid = ?1",
            params![rowid],
        )
        .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let tok = tokenize_cjk(text);
    let bi_str = tok.bi.join(" ");
    let uni_str = tok.uni.join(" ");
    conn.execute(
        "INSERT OR REPLACE INTO document_pages_cjk_fts(rowid, document_id, page, text_bi, text_uni)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![rowid, doc_id, page, bi_str, uni_str],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 在可写连接上增量同步尚未进入 `document_pages_cjk_fts` 的正文页（单批事务包裹，返回本批同步行数）
pub fn sync_missing_cjk_pages_writable(conn: &Connection, max_batch: usize) -> Result<usize, String> {
    if max_batch == 0 {
        return Ok(0);
    }
    ensure_cjk_fts_schema(conn).map_err(|e| e.to_string())?;

    let mut pending: Vec<(i64, String, i64, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT p.rowid, p.document_id, p.page, p.text
                 FROM document_pages p
                 LEFT JOIN document_pages_cjk_fts f ON f.rowid = p.rowid
                 WHERE length(p.text) > 0 AND f.rowid IS NULL
                 LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![max_batch as i64], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            pending.push(row.map_err(|e| e.to_string())?);
        }
    }

    if pending.is_empty() {
        return Ok(0);
    }

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut inserted = 0usize;
    {
        let mut ins = tx
            .prepare(
                "INSERT OR REPLACE INTO document_pages_cjk_fts(rowid, document_id, page, text_bi, text_uni)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .map_err(|e| e.to_string())?;
        for (rowid, doc_id, page, text) in pending {
            let tok = tokenize_cjk(&text);
            let bi_str = tok.bi.join(" ");
            let uni_str = tok.uni.join(" ");
            ins.execute(params![rowid, doc_id, page, bi_str, uni_str])
                .map_err(|e| e.to_string())?;
            inserted += 1;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(inserted)
}

/// 兼容包装器（供可写连接增量同步调用）
pub fn sync_missing_cjk_pages(conn: &Connection, max_batch: usize) -> usize {
    sync_missing_cjk_pages_writable(conn, max_batch).unwrap_or(0)
}

/// 生成带上下文窗口的命中片段 `(before, matched, after)`（安全处理 Unicode 大小写长度变化，如 `'İ'` / `'K'`）
pub fn make_context_snippet(text: &str, needle_low: &str) -> (String, String, String) {
    let needle = fold_fullwidth_and_lower(needle_low);
    if needle.is_empty() {
        let preview: String = text.chars().take(120).collect();
        return (String::new(), String::new(), preview);
    }

    let all: Vec<char> = text.chars().collect();
    let mut low = String::with_capacity(text.len());
    let mut low_char_to_orig: Vec<usize> = Vec::with_capacity(all.len());
    for (orig_idx, &ch) in all.iter().enumerate() {
        for lc in fold_char(ch).to_lowercase() {
            low.push(lc);
            low_char_to_orig.push(orig_idx);
        }
    }

    let Some(byte_pos) = low.find(&needle) else {
        let preview: String = all.iter().take(120).collect();
        return (String::new(), String::new(), preview);
    };

    // 从 folded `low[..byte_pos]` 计算字符偏移并映射回原字符数组，严禁对原始 `text` 按 `byte_pos` 切片
    let low_char_pos = low[..byte_pos].chars().count();
    let needle_chars = needle.chars().count();
    let low_match_end = low_char_pos.saturating_add(needle_chars);

    let char_pos = low_char_to_orig
        .get(low_char_pos)
        .copied()
        .unwrap_or(all.len())
        .min(all.len());
    let mut match_end = if low_match_end == 0 {
        0
    } else if low_match_end >= low_char_to_orig.len() {
        all.len()
    } else {
        low_char_to_orig[low_match_end].min(all.len())
    };
    if match_end <= char_pos && char_pos < all.len() {
        match_end = (char_pos + 1).min(all.len());
    }

    let start = char_pos.saturating_sub(42);
    let end = match_end.saturating_add(78).min(all.len());
    let before: String = all[start..char_pos].iter().collect();
    let matched: String = all[char_pos..match_end].iter().collect();
    let after: String = all[match_end..end].iter().collect();
    (
        if start > 0 { format!("…{before}") } else { before },
        matched,
        if end < all.len() { format!("{after}…") } else { after },
    )
}

/// 纯只读执行 CJK FTS5 检索 + 多信号重排（BM25 + 标题加权 + 短语完整匹配 + 年份近度）
///
/// 返回语义：
/// - `None`: 索引不可用/未建表/尚未填充（或查询无有效包含词），调用方可回退旧检索引擎。
/// - `Some((hits, doc_count))`: 索引已就绪并完成检索；即使 `hits` 为空（例如被 `-exclude` 或短语过滤全部排除）也应视为权威结果。
pub fn search_pages_cjk_fts(
    conn: &Connection,
    raw_query: &str,
    limit: usize,
) -> Option<(Vec<Value>, usize)> {
    let limit = limit.clamp(MIN_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    let parsed = parse_search_query(raw_query);
    if parsed.include.is_empty() {
        return None;
    }
    let fts_match = build_fts5_match(&parsed);
    if fts_match.is_empty() {
        return None;
    }

    // 只读检查表是否存在及是否已填充（绝不在可能为只读的 conn 上做 DDL/INSERT）
    let table_exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_pages_cjk_fts')",
            [],
            |r| r.get(0),
        )
        .ok()?;
    if !table_exists {
        return None;
    }
    let has_cjk_rows: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM document_pages_cjk_fts)",
            [],
            |r| r.get(0),
        )
        .ok()?;
    if !has_cjk_rows {
        let has_pages: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM document_pages WHERE length(text) > 0)",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if has_pages {
            return None;
        }
        return Some((Vec::new(), 0));
    }

    let deleted_ids = load_deleted_doc_ids(conn);
    let needs_wide_window = !parsed.exclude.is_empty()
        || parsed.include.iter().any(|t| t.is_phrase)
        || !deleted_ids.is_empty();
    let candidate_cap = if needs_wide_window {
        (limit * 12).max(240)
    } else {
        limit * 4
    };

    let mut raw_rows: Vec<(String, String, i64, String, i64, String, f64)> = Vec::new();
    let sql = "SELECT p.document_id, d.title, COALESCE(d.year, 0), d.status, p.page, p.text,
                      bm25(document_pages_cjk_fts) AS rank
               FROM document_pages_cjk_fts f
               JOIN document_pages p ON p.rowid = f.rowid
               JOIN documents d ON d.id = p.document_id
               WHERE document_pages_cjk_fts MATCH ?1
               ORDER BY rank
               LIMIT ?2";

    let mut stmt = conn.prepare(sql).ok()?;
    let rows = stmt
        .query_map(params![fts_match, candidate_cap as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, f64>(6).unwrap_or(0.0),
            ))
        })
        .ok()?;
    raw_rows.extend(rows.flatten());

    if raw_rows.is_empty() {
        return Some((Vec::new(), 0));
    }

    let primary_needle = parsed
        .include
        .first()
        .map(|t| t.raw.as_str())
        .unwrap_or("");

    let mut scored: Vec<(f64, String, Value)> = Vec::new();
    let mut doc_hit_counts: HashMap<String, usize> = HashMap::new();

    for (doc_id, title, year, status, page, text, bm25_rank) in raw_rows {
        if deleted_ids.contains(&doc_id) {
            continue;
        }
        let low_text = fold_fullwidth_and_lower(&text);
        let low_title = fold_fullwidth_and_lower(&title);

        // 过滤 `-排除词`
        if parsed
            .exclude
            .iter()
            .any(|ex| low_text.contains(&ex.raw) || low_title.contains(&ex.raw))
        {
            continue;
        }
        // 严格校验短语引号条件
        if parsed
            .include
            .iter()
            .filter(|t| t.is_phrase)
            .any(|ph| !low_text.contains(&ph.raw) && !low_title.contains(&ph.raw))
        {
            continue;
        }

        // BM25 越小越相关，取负转为正向分
        let mut score = -bm25_rank;
        // 标题命中加权
        let title_hits = parsed
            .include
            .iter()
            .filter(|t| low_title.contains(&t.raw))
            .count();
        score += title_hits as f64 * 3.5;

        // 词频加权
        let count = if primary_needle.is_empty() {
            1
        } else {
            low_text.matches(primary_needle).count().max(1)
        };
        score += (count as f64).ln_1p() * 1.2;

        // 年份近度微加权（2020+ 论文轻微优先）
        if year >= 2020 {
            score += ((year - 2019).min(10) as f64) * 0.15;
        }

        // 同文档多样性轻微衰减，避免单篇论文霸占前 20 条
        let seen_doc = doc_hit_counts.entry(doc_id.clone()).or_insert(0);
        *seen_doc += 1;
        score -= (*seen_doc - 1) as f64 * 0.8;

        let (before, matched, after) = make_context_snippet(&text, primary_needle);
        scored.push((
            score,
            doc_id.clone(),
            json!({
                "key": doc_id,
                "title": title,
                "year": year,
                "status": status,
                "page": page,
                "count": count,
                "score": (score * 100.0).round() / 100.0,
                "before": before,
                "match": matched,
                "after": after,
            }),
        ));
    }

    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(limit);

    let mut matched_docs = HashSet::new();
    let mut hits = Vec::with_capacity(scored.len());
    for (_, doc_id, item) in scored {
        matched_docs.insert(doc_id);
        hits.push(item);
    }

    Some((hits, matched_docs.len()))
}

/// 服务启动后在后台低优分批补齐存量 CJK FTS5 索引，避免大文献库首次检索漏检或阻塞主线程。
pub fn spawn_background_cjk_sync(state: Arc<AppState>) {
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        for _ in 0..10_000 {
            let st = state.clone();
            let synced = tokio::task::spawn_blocking(move || -> usize {
                if let Ok(ro) = st.open_read_conn() {
                    if !cjk_index_needs_sync(&ro) {
                        return 0;
                    }
                }
                if let Ok(wconn) = st.db_lock() {
                    sync_missing_cjk_pages_writable(&wconn, 400).unwrap_or(0)
                } else {
                    0
                }
            })
            .await
            .unwrap_or(0);
            if synced == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
    });
}

/// `POST /v1/library/search/rebuild-cjk` — 全量重建 CJK 双流 FTS5 索引（分批事务提交并释放锁）
pub async fn rebuild_cjk_index_post(State(state): State<Arc<AppState>>) -> Response {
    let state_bg = state.clone();
    let res = tokio::task::spawn_blocking(move || -> Result<usize, String> {
        {
            let conn = state_bg.db_lock().map_err(|e| e.to_string())?;
            ensure_cjk_fts_schema(&conn).map_err(|e| e.to_string())?;
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM document_pages_cjk_fts", [])
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
        }
        std::thread::yield_now();

        const BATCH_SIZE: usize = 500;
        const MAX_BATCHES: usize = 10_000;
        let mut total = 0usize;
        for _ in 0..MAX_BATCHES {
            let synced = {
                let conn = state_bg.db_lock().map_err(|e| e.to_string())?;
                sync_missing_cjk_pages_writable(&conn, BATCH_SIZE)?
            };
            if synced == 0 {
                break;
            }
            total += synced;
            std::thread::yield_now();
        }
        Ok(total)
    })
    .await;

    match res {
        Ok(Ok(indexed)) => Json(json!({
            "ok": true,
            "engine": "sqlite-fts5-cjk",
            "indexedPages": indexed,
        }))
        .into_response(),
        Ok(Err(e)) => api_err(StatusCode::INTERNAL_SERVER_ERROR, &e).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::OpenFlags;

    fn setup_mem_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory sqlite");
        conn.execute_batch(
            "CREATE TABLE documents (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                year INTEGER,
                status TEXT NOT NULL DEFAULT 'queue'
            );
            CREATE TABLE document_pages (
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                page INTEGER NOT NULL,
                text TEXT NOT NULL,
                hash TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (document_id, page)
            );",
        )
        .expect("create base tables");
        ensure_cjk_fts_schema(&conn).expect("create cjk fts schema");
        conn
    }

    #[test]
    fn tokenize_cjk_handles_cjk_mixed_and_fullwidth() {
        let tok = tokenize_cjk("深度学习 CBCT ＡＢＣ１２３ 肺");
        assert_eq!(tok.bi, vec!["深度", "度学", "学习", "cbct", "abc123", "肺"]);
        assert_eq!(
            tok.uni,
            vec!["深", "度", "学", "习", "cbct", "abc123", "肺"]
        );
    }

    #[test]
    fn parse_search_query_handles_phrases_excludes_fullwidth_and_cap() {
        let parsed = parse_search_query(r#"深度学习 "锥束 ＣＴ" -伪影 -"低剂量""#);
        assert_eq!(parsed.include.len(), 2);
        assert_eq!(parsed.exclude.len(), 2);

        assert_eq!(parsed.include[0].raw, "深度学习");
        assert!(!parsed.include[0].is_phrase);
        assert!(parsed.include[0].bigram_safe);

        assert_eq!(parsed.include[1].raw, "锥束 ct");
        assert!(parsed.include[1].is_phrase);
        assert!(parsed.include[1].bigram_safe);

        assert_eq!(parsed.exclude[0].raw, "伪影");
        assert_eq!(parsed.exclude[1].raw, "低剂量");
        assert!(parsed.exclude[1].is_phrase);

        // Long query is safely capped to MAX_QUERY_CHARS
        let huge = "a ".repeat(1000);
        let capped = parse_search_query(&huge);
        assert!(capped.include.len() <= MAX_QUERY_CHARS / 2 + 1);
    }

    #[test]
    fn build_fts5_match_selects_columns_and_escapes() {
        let p1 = parse_search_query("深度学习 transformer");
        assert_eq!(
            build_fts5_match(&p1),
            r#"text_bi:"深度 度学 学习" AND text_bi:"transformer""#
        );

        // Single CJK character falls back to text_uni
        let p2 = parse_search_query("肺");
        assert_eq!(build_fts5_match(&p2), r#"text_uni:"肺""#);

        // FTS5 operator words remain safely quoted
        let p3 = parse_search_query("NOT OR NEAR");
        assert_eq!(
            build_fts5_match(&p3),
            r#"text_bi:"not" AND text_bi:"or" AND text_bi:"near""#
        );
    }

    #[test]
    fn make_context_snippet_no_panic_on_unicode_case_folding() {
        // 'İ' (2 bytes, 1 char) -> "i\u{0307}" (3 bytes, 2 chars)
        let (before, matched, after) = make_context_snippet("İstanbul CBCT reconstruction", "cbct");
        assert_eq!(before, "İstanbul ");
        assert_eq!(matched, "CBCT");
        assert_eq!(after, " reconstruction");

        // Match right at the expanded 'İ'
        let (_b2, m2, _a2) = make_context_snippet("İstanbul", "i\u{0307}stanbul");
        assert_eq!(m2, "İstanbul");

        // 'K' Kelvin sign (U+212A, 3 bytes) -> 'k' (1 byte)
        let (b3, m3, a3) = make_context_snippet("Kelvin scale target value", "target");
        assert_eq!(b3, "Kelvin scale ");
        assert_eq!(m3, "target");
        assert_eq!(a3, " value");

        // Full-width ASCII match
        let (_b4, m4, _a4) = make_context_snippet("使用ＡＢＣ算法重建", "abc");
        assert_eq!(m4, "ＡＢＣ");
    }

    #[test]
    fn sqlite_e2e_search_exclude_and_rowid_reuse_after_delete() {
        let conn = setup_mem_db();
        conn.execute(
            "INSERT INTO documents(id, title, year, status) VALUES ('doc1', 'CBCT 伪影校正', 2024, 'reading')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO documents(id, title, year, status) VALUES ('doc2', '深度学习图像重建', 2023, 'done')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO document_pages(document_id, page, text) VALUES ('doc1', 1, '本文提出一种金属伪影抑制方法，提升 CBCT 成像质量。')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO document_pages(document_id, page, text) VALUES ('doc2', 1, '基于深度学习的锥束重建算法具有较高精度。')",
            [],
        )
        .unwrap();

        // Before syncing, CJK index is empty while pages exist -> returns None (unpopulated)
        assert!(search_pages_cjk_fts(&conn, "深度学习", 20).is_none());
        assert!(cjk_index_needs_sync(&conn));

        // Sync on writable connection
        let synced = sync_missing_cjk_pages_writable(&conn, 100).expect("sync");
        assert_eq!(synced, 2);
        assert!(!cjk_index_needs_sync(&conn));

        // CJK search hits expected document
        let (hits, doc_cnt) = search_pages_cjk_fts(&conn, "伪影抑制", 20).expect("hits");
        assert_eq!(doc_cnt, 1);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["key"], "doc1");

        // `-exclude` filtering out all hits returns Some((empty, 0)), NOT None
        let excluded = search_pages_cjk_fts(&conn, "伪影抑制 -金属", 20);
        assert!(excluded.is_some(), "-exclude must return Some(empty), not None");
        let (ex_hits, ex_docs) = excluded.unwrap();
        assert!(ex_hits.is_empty());
        assert_eq!(ex_docs, 0);

        // DELETE row and force SQLite rowid reuse
        let old_rowid: i64 = conn
            .query_row(
                "SELECT rowid FROM document_pages WHERE document_id = 'doc1' AND page = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "DELETE FROM document_pages WHERE document_id = 'doc1' AND page = 1",
            [],
        )
        .unwrap();

        // Deleted row must immediately disappear from CJK FTS via AFTER DELETE trigger
        let (after_del_hits, _) = search_pages_cjk_fts(&conn, "伪影抑制", 20).expect("empty");
        assert!(after_del_hits.is_empty());

        // Insert a brand-new row reusing the exact same rowid
        conn.execute(
            "INSERT INTO document_pages(rowid, document_id, page, text) VALUES (?1, 'doc1', 2, '全新超声成像实验结果')",
            params![old_rowid],
        )
        .unwrap();

        // Old term must NOT match the reused rowid
        let (stale_hits, _) = search_pages_cjk_fts(&conn, "伪影抑制", 20).expect("no stale");
        assert!(stale_hits.is_empty());

        // Re-sync indexes the new row cleanly
        let synced2 = sync_missing_cjk_pages_writable(&conn, 100).expect("sync2");
        assert_eq!(synced2, 1);
        let (new_hits, _) = search_pages_cjk_fts(&conn, "超声成像", 20).expect("new hit");
        assert_eq!(new_hits.len(), 1);
        assert_eq!(new_hits[0]["page"], 2);

        // UPDATE fires AFTER UPDATE trigger so stale text disappears before re-sync
        conn.execute(
            "UPDATE document_pages SET text = '更新后的磁共振重建方法' WHERE document_id = 'doc1' AND page = 2",
            [],
        )
        .unwrap();
        let (post_upd_old, _) = search_pages_cjk_fts(&conn, "超声成像", 20).expect("no old");
        assert!(post_upd_old.is_empty());
        let synced3 = sync_missing_cjk_pages_writable(&conn, 100).expect("sync3");
        assert_eq!(synced3, 1);
        let (post_upd_new, _) = search_pages_cjk_fts(&conn, "磁共振重建", 20).expect("updated");
        assert_eq!(post_upd_new.len(), 1);
    }

    #[test]
    fn search_pages_cjk_fts_works_on_readonly_connection() {
        let dir = std::env::temp_dir().join(format!(
            "readx-cjk-ro-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");

        {
            let wconn = Connection::open(&db_path).unwrap();
            wconn
                .execute_batch(
                    "CREATE TABLE documents (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', year INTEGER, status TEXT NOT NULL DEFAULT 'queue');
                     CREATE TABLE document_pages (document_id TEXT NOT NULL, page INTEGER NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (document_id, page));",
                )
                .unwrap();
            ensure_cjk_fts_schema(&wconn).unwrap();
            wconn
                .execute(
                    "INSERT INTO documents(id, title, year, status) VALUES ('d1', '测试文档', 2025, 'done')",
                    [],
                )
                .unwrap();
            wconn
                .execute(
                    "INSERT INTO document_pages(document_id, page, text) VALUES ('d1', 1, '只读连接上的中文全文检索验证')",
                    [],
                )
                .unwrap();
            sync_missing_cjk_pages_writable(&wconn, 100).unwrap();
        }

        let ro_conn = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .expect("open readonly");
        let (hits, docs) =
            search_pages_cjk_fts(&ro_conn, "中文全文检索", 10).expect("readonly search");
        assert_eq!(docs, 1);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["key"], "d1");

        drop(ro_conn);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
