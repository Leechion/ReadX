//! 隔离于主库 `reader.db` 的 Agent 共享 SQLite 数据沙箱（借鉴 OpenBot `agent-data.db` 设计）。
//!
//! 特性：
//! - 独立数据库文件：`<data_root>/app/researchbot/shared/agent-data.db`（`PRAGMA user_version = 1`）。
//! - 表级所有权：通过 `readx_agent_tables` 记录建表者 `owner_bot_id`；所有 Agent 均可跨表 `SELECT` / `INSERT` / `UPDATE`，
//!   但仅建表者（或管理员用户通过 HTTP API）可执行 `ALTER TABLE` / `DROP TABLE`。
//! - 严禁 Agent 篡改系统元数据表 `readx_agent_tables` 或执行 `ATTACH`/`PRAGMA`/`VACUUM` 等越权指令。
//! - `query_agent_data` 强制 500 行 / 32,000 UTF-8 字节分页，防止大表撑爆模型上下文。

use crate::state::{api_err, now_iso, AppState};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use regex::Regex;
use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::path::{Path as StdPath, PathBuf};
use std::sync::{Arc, OnceLock};

pub const MAX_QUERY_ROWS: usize = 500;
pub const MAX_QUERY_BYTES: usize = 32_000;
const META_TABLE: &str = "readx_agent_tables";
const SCHEMA_VERSION: i64 = 1;

pub fn agent_data_db_path(data_root: &StdPath) -> PathBuf {
    data_root
        .join("app")
        .join("researchbot")
        .join("shared")
        .join("agent-data.db")
}

pub fn open_agent_data_db(data_root: &StdPath) -> Result<Connection, String> {
    let path = agent_data_db_path(data_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建共享数据目录失败: {e}"))?;
    }
    let conn = Connection::open(&path).map_err(|e| format!("打开 agent-data.db 失败: {e}"))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| format!("初始化 agent-data.db PRAGMA 失败: {e}"))?;

    let ver: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);
    if ver > SCHEMA_VERSION {
        return Err(format!(
            "agent-data.db 版本过新 (v{ver} > v{SCHEMA_VERSION})，已拒绝打开以保护数据"
        ));
    }

    conn.execute_batch(&format!(
        "CREATE TABLE IF NOT EXISTS {META_TABLE} (
            table_name TEXT PRIMARY KEY,
            owner_bot_id TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        PRAGMA user_version = {SCHEMA_VERSION};"
    ))
    .map_err(|e| format!("初始化 {META_TABLE} 失败: {e}"))?;

    Ok(conn)
}

/// 有限状态机 SQL 语句扫描器（借鉴 OpenBot `agent-database-rules.ts`）。
/// 精确识别单/双引号与转义、`--`/`/* */` 注释、`EXPLAIN`、`CREATE [TEMP] TRIGGER ... BEGIN ...; END`、
/// 尾随多语句注入以及未闭合引号/注释。
#[derive(Debug, Clone, PartialEq, Eq)]
struct ScannedStatement {
    first_word: String,
    has_trailing_statement: bool,
    unterminated: bool,
    clean_sql: String,
}

fn scan_sql_statement(sql: &str) -> ScannedStatement {
    const S_INIT: u8 = 0;
    const S_END: u8 = 1;
    const S_STMT: u8 = 2;
    const S_EXPLAIN: u8 = 3;
    const S_CREATE: u8 = 4;
    const S_TRIGGER: u8 = 5;
    const S_TRIGGER_BODY: u8 = 6;
    const S_TRIGGER_END_SEMI: u8 = 7;

    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0usize;
    let mut clean = String::with_capacity(sql.len());
    let mut state = S_INIT;
    let mut ended = false;
    let mut has_trailing = false;
    let mut unterminated = false;
    let mut first_word = String::new();

    let transition = |st: u8, word: &str, ended_flag: &mut bool, trailing: &mut bool| -> u8 {
        if *ended_flag {
            *trailing = true;
        }
        let next = match (st, word) {
            (S_INIT, "EXPLAIN") => S_EXPLAIN,
            (S_INIT, "CREATE") | (S_EXPLAIN, "CREATE") => S_CREATE,
            (S_CREATE, "TEMP") | (S_CREATE, "TEMPORARY") => S_CREATE,
            (S_CREATE, "TRIGGER") => S_TRIGGER,
            (S_TRIGGER, "BEGIN") => S_TRIGGER_BODY,
            (S_TRIGGER_BODY, "END") | (S_TRIGGER_END_SEMI, "END") => {
                *ended_flag = true;
                S_END
            }
            (S_TRIGGER, _) | (S_TRIGGER_BODY, _) | (S_TRIGGER_END_SEMI, _) => st,
            _ => S_STMT,
        };
        next
    };

    while i < chars.len() {
        let c = chars[i];
        // Line comment --
        if c == '-' && i + 1 < chars.len() && chars[i + 1] == '-' {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            clean.push(' ');
            continue;
        }
        // Block comment /* ... */
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            i += 2;
            let mut closed = false;
            while i + 1 < chars.len() {
                if chars[i] == '*' && chars[i + 1] == '/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                unterminated = true;
                break;
            }
            clean.push(' ');
            continue;
        }
        // Single-quoted string literal (handles '' escape)
        if c == '\'' {
            if ended {
                has_trailing = true;
            }
            clean.push(c);
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                clean.push(chars[i]);
                if chars[i] == '\'' {
                    if i + 1 < chars.len() && chars[i + 1] == '\'' {
                        clean.push(chars[i + 1]);
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                unterminated = true;
                break;
            }
            continue;
        }
        // Double-quoted identifier (handles "" escape)
        if c == '"' {
            if ended {
                has_trailing = true;
            }
            clean.push(c);
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                clean.push(chars[i]);
                if chars[i] == '"' {
                    if i + 1 < chars.len() && chars[i + 1] == '"' {
                        clean.push(chars[i + 1]);
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                unterminated = true;
                break;
            }
            continue;
        }
        // Semicolon boundary
        if c == ';' {
            clean.push(c);
            if state == S_TRIGGER_BODY || state == S_TRIGGER_END_SEMI {
                state = S_TRIGGER_END_SEMI;
            } else {
                ended = true;
                state = S_END;
            }
            i += 1;
            continue;
        }
        if c.is_ascii_whitespace() {
            clean.push(c);
            i += 1;
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                clean.push(chars[i]);
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let upper = word.to_ascii_uppercase();
            if first_word.is_empty() {
                first_word = upper.clone();
            }
            state = transition(state, &upper, &mut ended, &mut has_trailing);
            continue;
        }
        if ended {
            has_trailing = true;
        }
        clean.push(c);
        i += 1;
    }

    ScannedStatement {
        first_word,
        has_trailing_statement: has_trailing,
        unterminated,
        clean_sql: clean,
    }
}

#[cfg(test)]
fn strip_sql_comments(sql: &str) -> String {
    scan_sql_statement(sql).clean_sql
}

#[cfg(test)]
fn has_multiple_statements(clean_sql: &str) -> bool {
    scan_sql_statement(clean_sql).has_trailing_statement
}

fn normalize_ident(raw: &str) -> String {
    raw.trim()
        .trim_matches('"')
        .trim_matches('`')
        .trim_matches('[')
        .trim_matches(']')
        .to_ascii_lowercase()
}

fn extract_ddl_target(clean_sql: &str) -> Option<(&'static str, String)> {
    static CREATE_RE: OnceLock<Regex> = OnceLock::new();
    static ALTER_RE: OnceLock<Regex> = OnceLock::new();
    static DROP_RE: OnceLock<Regex> = OnceLock::new();

    let create_re = CREATE_RE.get_or_init(|| {
        Regex::new(r#"(?is)^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_"`\[\]]+)"#).unwrap()
    });
    if let Some(cap) = create_re.captures(clean_sql) {
        return Some(("create", normalize_ident(&cap[1])));
    }
    let alter_re = ALTER_RE.get_or_init(|| {
        Regex::new(r#"(?is)^\s*ALTER\s+TABLE\s+([A-Za-z0-9_"`\[\]]+)"#).unwrap()
    });
    if let Some(cap) = alter_re.captures(clean_sql) {
        return Some(("alter", normalize_ident(&cap[1])));
    }
    let drop_re = DROP_RE.get_or_init(|| {
        Regex::new(r#"(?is)^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_"`\[\]]+)"#).unwrap()
    });
    if let Some(cap) = drop_re.captures(clean_sql) {
        return Some(("drop", normalize_ident(&cap[1])));
    }
    None
}

fn sql_ref_to_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(b) => json!(String::from_utf8_lossy(b)),
        ValueRef::Blob(b) => json!(format!("<blob {} bytes>", b.len())),
    }
}

pub fn list_agent_tables(data_root: &StdPath) -> Result<Value, String> {
    let conn = open_agent_data_db(data_root)?;
    let mut stmt = conn
        .prepare(
            "SELECT m.name, m.sql, COALESCE(t.owner_bot_id, 'unknown'), COALESCE(t.description, ''), COALESCE(t.updated_at, '')
             FROM sqlite_master m
             LEFT JOIN readx_agent_tables t ON lower(t.table_name) = lower(m.name)
             WHERE m.type = 'table'
               AND m.name NOT LIKE 'sqlite_%'
               AND lower(m.name) != 'readx_agent_tables'
             ORDER BY m.name ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut tables = Vec::new();
    for (name, ddl, owner, desc, updated_at) in rows.flatten() {
        let count_sql = format!("SELECT COUNT(*) FROM \"{}\"", name.replace('"', "\"\""));
        let row_count: i64 = conn.query_row(&count_sql, [], |r| r.get(0)).unwrap_or(0);
        tables.push(json!({
            "name": name,
            "ownerBotId": owner,
            "description": desc,
            "rowCount": row_count,
            "ddl": ddl,
            "updatedAt": updated_at,
        }));
    }
    Ok(json!({
        "ok": true,
        "dbPath": agent_data_db_path(data_root).display().to_string(),
        "tables": tables,
        "total": tables.len(),
    }))
}

pub fn query_agent_data(data_root: &StdPath, sql: &str) -> Result<Value, String> {
    let scanned = scan_sql_statement(sql);
    if scanned.unterminated {
        return Err("SQL 存在未闭合的引号或注释".into());
    }
    if scanned.has_trailing_statement {
        return Err("query_agent_data 每次只允许执行单条只读 SQL".into());
    }
    let trimmed = scanned.clean_sql.trim();
    if trimmed.is_empty() {
        return Err("SQL 查询不能为空".into());
    }
    let upper = trimmed.to_ascii_uppercase();
    if !(upper.starts_with("SELECT ")
        || upper.starts_with("SELECT\n")
        || upper.starts_with("WITH ")
        || upper.starts_with("WITH\n")
        || upper.starts_with("PRAGMA TABLE_INFO"))
    {
        return Err("query_agent_data 仅允许 SELECT / WITH / PRAGMA table_info 只读查询；写操作请使用 exec_agent_data".into());
    }
    if upper.contains("ATTACH ") || upper.contains("DETACH ") {
        return Err("禁止在共享数据沙箱中使用 ATTACH / DETACH".into());
    }

    let conn = open_agent_data_db(data_root)?;
    let mut stmt = conn.prepare(trimmed).map_err(|e| format!("SQL 语法或表错误: {e}"))?;
    let col_names: Vec<String> = stmt.column_names().into_iter().map(String::from).collect();
    let mut rows_iter = stmt.query([]).map_err(|e| format!("执行查询失败: {e}"))?;

    let mut rows_out: Vec<Value> = Vec::new();
    let mut total_bytes: usize = 2; // "[]"
    let mut truncated = false;

    while let Some(row) = rows_iter.next().map_err(|e| format!("读取行失败: {e}"))? {
        if rows_out.len() >= MAX_QUERY_ROWS {
            truncated = true;
            break;
        }
        let mut obj = Map::with_capacity(col_names.len());
        for (idx, col) in col_names.iter().enumerate() {
            let val = row
                .get_ref(idx)
                .map(sql_ref_to_json)
                .unwrap_or(Value::Null);
            obj.insert(col.clone(), val);
        }
        let row_val = Value::Object(obj);
        let row_bytes = serde_json::to_string(&row_val).map(|s| s.len()).unwrap_or(0) + 1;
        if !rows_out.is_empty() && total_bytes + row_bytes > MAX_QUERY_BYTES {
            truncated = true;
            break;
        }
        total_bytes += row_bytes;
        rows_out.push(row_val);
    }

    let returned = rows_out.len();
    let hint = if truncated {
        format!("结果已按 {MAX_QUERY_ROWS} 行 / {MAX_QUERY_BYTES} 字节上限截断，请保持固定 ORDER BY 并追加 OFFSET {returned} 继续分页读取。")
    } else {
        String::new()
    };

    Ok(json!({
        "ok": true,
        "columns": col_names,
        "rows": rows_out,
        "returnedRows": returned,
        "byteCount": total_bytes,
        "truncated": truncated,
        "hint": hint,
    }))
}

pub fn exec_agent_data(
    data_root: &StdPath,
    bot_id: &str,
    sql: &str,
    description: Option<&str>,
    is_admin: bool,
) -> Result<Value, String> {
    let scanned = scan_sql_statement(sql);
    if scanned.unterminated {
        return Err("SQL 存在未闭合的引号或注释".into());
    }
    if scanned.has_trailing_statement {
        return Err("exec_agent_data 每次只允许执行单条 SQL 语句".into());
    }
    let trimmed = scanned.clean_sql.trim();
    if trimmed.is_empty() {
        return Err("SQL 语句不能为空".into());
    }
    let upper = trimmed.to_ascii_uppercase();
    for forbidden in ["ATTACH ", "DETACH ", "PRAGMA ", "VACUUM", "REINDEX"] {
        if upper.contains(forbidden) {
            return Err(format!("禁止在共享数据沙箱中执行 {forbidden}"));
        }
    }
    if upper.contains("READX_AGENT_TABLES") {
        return Err("禁止直接修改系统元数据表 readx_agent_tables".into());
    }

    let conn = open_agent_data_db(data_root)?;
    let ddl = extract_ddl_target(trimmed);

    if let Some((kind, ref table_name)) = ddl {
        if table_name == META_TABLE || table_name.starts_with("sqlite_") {
            return Err(format!("禁止操作保留表 {table_name}"));
        }
        let existing_owner: Option<String> = conn
            .query_row(
                "SELECT owner_bot_id FROM readx_agent_tables WHERE lower(table_name) = lower(?1)",
                params![table_name],
                |r| r.get(0),
            )
            .optional()
            .unwrap_or(None);

        match kind {
            "alter" | "drop" => {
                if !is_admin {
                    match existing_owner.as_deref() {
                        Some(owner) if owner == bot_id => {}
                        Some(owner) => {
                            return Err(format!(
                                "权限拒绝：表 `{table_name}` 由 `{owner}` 创建，仅建表者可执行 {kind} 操作"
                            ));
                        }
                        None => {
                            return Err(format!(
                                "权限拒绝：表 `{table_name}` 未登记建表者，禁止 Agent 执行 {kind}"
                            ));
                        }
                    }
                }
            }
            "create" => {
                if let Some(owner) = existing_owner.as_deref() {
                    if owner != bot_id && !is_admin && !upper.contains("IF NOT EXISTS") {
                        return Err(format!("表 `{table_name}` 已由 `{owner}` 创建"));
                    }
                }
            }
            _ => {}
        }
    }

    let changed = conn
        .execute(trimmed, [])
        .map_err(|e| format!("执行 SQL 失败: {e}"))?;

    let now = now_iso();
    if let Some((kind, table_name)) = ddl {
        match kind {
            "create" => {
                let _ = conn.execute(
                    "INSERT INTO readx_agent_tables(table_name, owner_bot_id, description, created_at, updated_at)
                     VALUES(?1, ?2, ?3, ?4, ?4)
                     ON CONFLICT(table_name) DO UPDATE SET updated_at = excluded.updated_at",
                    params![table_name, bot_id, description.unwrap_or(""), now],
                );
            }
            "alter" => {
                let _ = conn.execute(
                    "UPDATE readx_agent_tables SET updated_at = ?1 WHERE lower(table_name) = lower(?2)",
                    params![now, table_name],
                );
            }
            "drop" => {
                let _ = conn.execute(
                    "DELETE FROM readx_agent_tables WHERE lower(table_name) = lower(?1)",
                    params![table_name],
                );
            }
            _ => {}
        }
    }

    Ok(json!({
        "ok": true,
        "rowsAffected": changed,
        "ownerBotId": bot_id,
    }))
}

// ==================== HTTP Routes ====================

pub async fn agent_data_tables_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match list_agent_tables(&state.cfg.data_root) {
        Ok(v) => Json(v).into_response(),
        Err(e) => api_err(StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub async fn agent_data_query_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let sql = body.get("sql").and_then(|v| v.as_str()).unwrap_or("");
    match query_agent_data(&state.cfg.data_root, sql) {
        Ok(v) => Json(v).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

pub async fn agent_data_exec_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let sql = body.get("sql").and_then(|v| v.as_str()).unwrap_or("");
    let bot_id = body
        .get("botId")
        .and_then(|v| v.as_str())
        .unwrap_or("admin")
        .trim();
    let desc = body.get("description").and_then(|v| v.as_str());
    let is_admin = bot_id == "admin" || body.get("asAdmin").and_then(|v| v.as_bool()).unwrap_or(false);
    match exec_agent_data(&state.cfg.data_root, bot_id, sql, desc, is_admin) {
        Ok(v) => Json(v).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

pub async fn agent_data_table_delete(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let clean = normalize_ident(&name);
    if clean.is_empty() || clean == META_TABLE || !clean.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return api_err(StatusCode::BAD_REQUEST, "非法表名").into_response();
    }
    let sql = format!("DROP TABLE IF EXISTS \"{clean}\"");
    match exec_agent_data(&state.cfg.data_root, "admin", &sql, None, true) {
        Ok(v) => Json(v).into_response(),
        Err(e) => api_err(StatusCode::BAD_REQUEST, e).into_response(),
    }
}

#[cfg(test)]
mod sql_fsm_tests {
    use super::*;

    #[test]
    fn fsm_rejects_trailing_statements_and_allows_quoted_semicolons() {
        assert!(!has_multiple_statements("SELECT 'a;b' FROM t"));
        assert!(!has_multiple_statements("SELECT \"a;b\" FROM t;"));
        assert!(!has_multiple_statements("SELECT 'it''s;fine' FROM t"));
        assert!(!has_multiple_statements("SELECT 1 -- trailing;comment"));
        assert!(!has_multiple_statements("SELECT 1 /* block;comment */"));
        assert!(has_multiple_statements("SELECT 1; DROP TABLE t"));
        assert!(has_multiple_statements("SELECT 1; SELECT 2"));
        assert!(has_multiple_statements("SELECT 1 -- ok\n; INSERT INTO t VALUES(1)"));
    }

    #[test]
    fn fsm_strips_comments_and_detects_unterminated() {
        let stripped = strip_sql_comments("SELECT /* secret */ 1 -- end\nFROM t");
        assert!(!stripped.contains("secret"));
        assert!(!stripped.contains("end"));
        assert!(stripped.contains("SELECT"));
        assert!(stripped.contains("FROM t"));

        assert!(scan_sql_statement("SELECT 'unterminated").unterminated);
        assert!(scan_sql_statement("SELECT \"unterminated").unterminated);
        assert!(scan_sql_statement("SELECT 1 /* unclosed").unterminated);
    }

    #[test]
    fn fsm_handles_trigger_begin_end_and_explain() {
        let trigger_sql = "CREATE TEMP TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); UPDATE t SET ok = 1; END;";
        let scanned = scan_sql_statement(trigger_sql);
        assert!(!scanned.unterminated);
        assert!(!scanned.has_trailing_statement);
        assert_eq!(scanned.first_word, "CREATE");

        let trigger_injected = "CREATE TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1); END; DROP TABLE t";
        let scanned2 = scan_sql_statement(trigger_injected);
        assert!(scanned2.has_trailing_statement);

        let explain = scan_sql_statement("EXPLAIN SELECT 1");
        assert!(!explain.has_trailing_statement);
        assert_eq!(explain.first_word, "EXPLAIN");
    }
}
