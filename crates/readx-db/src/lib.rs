use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use readx_core::models::{
    sha256_hex, AiProviderConfig, Annotation, CalendarDayStat, DocumentFormat, DocumentPage,
    DocumentStatus, DocumentSummary, GraphEdge, GraphNode, GraphPaper, KnowledgeGraphData,
    PresentationSlide, QuintetReading, ReproductionTask, SearchHit,
};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredLabMessage {
    pub id: String,
    pub chat_kind: String, // "group" | "bot"
    pub chat_id: String,   // "<group_id>" 或 "<group_id>::<bot_id>"
    pub sender_kind: String,
    pub sender_id: String,
    pub sender_name: String,
    pub thinking: String,
    pub content: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredLabGroup {
    pub id: String,
    pub name: String,
    pub work_dir: PathBuf,
    pub goal: String,
    pub active_stage: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredLatexBuild {
    pub id: String,
    pub project_id: String,
    pub status: String,
    pub engine: String,
    pub main_file: String,
    pub started_at: String,
    pub finished_at: String,
    pub exit_code: i32,
    pub error_count: usize,
    pub warning_count: usize,
    pub pdf_path: String,
    pub message: String,
    pub diagnostics_json: String,
}

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("创建数据库目录失败: {}", parent.display()))?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("打开 SQLite 数据库失败: {}", path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.migrate()?;
        Ok(db)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.migrate()?;
        Ok(db)
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow!("SQLite 连接锁已被异常中断（poisoned）"))
    }

    fn table_columns(conn: &Connection, table: &str) -> Result<HashSet<String>> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({})", table))?;
        let cols = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<std::result::Result<HashSet<_>, _>>()?;
        Ok(cols)
    }

    fn ensure_column(conn: &Connection, table: &str, column: &str, ddl: &str) -> Result<()> {
        let cols = Self::table_columns(conn, table)?;
        if !cols.is_empty() && !cols.contains(column) {
            conn.execute_batch(&format!(
                "ALTER TABLE {} ADD COLUMN {} {};",
                table, column, ddl
            ))?;
        }
        Ok(())
    }

    /// 与原版 `app/data/v2/reader.db` 完全兼容的幂等迁移
    fn migrate(&self) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS documents (
                id               TEXT PRIMARY KEY,
                key              TEXT NOT NULL DEFAULT '',
                title            TEXT NOT NULL DEFAULT '',
                authors          TEXT NOT NULL DEFAULT '[]',
                year             INTEGER,
                venue            TEXT NOT NULL DEFAULT '',
                doi              TEXT NOT NULL DEFAULT '',
                url              TEXT NOT NULL DEFAULT '',
                status           TEXT NOT NULL DEFAULT 'queue',
                pdf_path         TEXT NOT NULL DEFAULT '',
                added_at         TEXT NOT NULL DEFAULT '',
                updated_at       TEXT NOT NULL DEFAULT '',
                raw_json         TEXT NOT NULL DEFAULT '{}',
                format           TEXT NOT NULL DEFAULT 'pdf',
                translated_title TEXT NOT NULL DEFAULT ''
            );
            CREATE UNIQUE INDEX IF NOT EXISTS documents_key_unique ON documents(key) WHERE key <> '';
            CREATE INDEX IF NOT EXISTS documents_status ON documents(status);

            CREATE TABLE IF NOT EXISTS document_pages (
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                page        INTEGER NOT NULL,
                text        TEXT NOT NULL,
                hash        TEXT NOT NULL DEFAULT '',
                updated_at  TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (document_id, page)
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS document_pages_fts USING fts5(
                text,
                content='document_pages',
                content_rowid='rowid',
                tokenize='unicode61'
            );

            CREATE TRIGGER IF NOT EXISTS document_pages_fts_ai AFTER INSERT ON document_pages BEGIN
                INSERT INTO document_pages_fts(rowid, text) VALUES (new.rowid, new.text);
            END;
            CREATE TRIGGER IF NOT EXISTS document_pages_fts_ad AFTER DELETE ON document_pages BEGIN
                INSERT INTO document_pages_fts(document_pages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
            END;
            CREATE TRIGGER IF NOT EXISTS document_pages_fts_au AFTER UPDATE ON document_pages BEGIN
                INSERT INTO document_pages_fts(document_pages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
                INSERT INTO document_pages_fts(rowid, text) VALUES (new.rowid, new.text);
            END;

            CREATE TABLE IF NOT EXISTS readings (
                document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
                value_json  TEXT NOT NULL DEFAULT '{}',
                updated_at  TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS reading_locations (
                document_id   TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
                location_json TEXT NOT NULL DEFAULT '{}',
                updated_at    TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS annotations (
                id           TEXT PRIMARY KEY,
                document_id  TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                page         INTEGER,
                quote        TEXT NOT NULL DEFAULT '',
                note         TEXT NOT NULL DEFAULT '',
                color        TEXT NOT NULL DEFAULT 'amber',
                tags         TEXT NOT NULL DEFAULT '[]',
                created_at   TEXT NOT NULL DEFAULT '',
                updated_at   TEXT NOT NULL DEFAULT '',
                kind         TEXT NOT NULL DEFAULT 'highlight',
                start_offset INTEGER,
                end_offset   INTEGER,
                locator_json TEXT NOT NULL DEFAULT '{}'
            );
            CREATE INDEX IF NOT EXISTS annotations_document ON annotations(document_id);
            CREATE INDEX IF NOT EXISTS annotations_page ON annotations(document_id, page, created_at);

            CREATE TABLE IF NOT EXISTS translations (
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                para_hash   TEXT NOT NULL,
                source      TEXT NOT NULL,
                target      TEXT NOT NULL,
                updated_at  TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (document_id, para_hash)
            );

            CREATE TABLE IF NOT EXISTS app_state (
                key        TEXT PRIMARY KEY,
                value_json TEXT NOT NULL DEFAULT 'null',
                updated_at TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS glossary_terms (
                source     TEXT PRIMARY KEY COLLATE NOCASE,
                target     TEXT NOT NULL,
                level      TEXT NOT NULL DEFAULT 'preferred',
                note       TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT '',
                match_mode TEXT NOT NULL DEFAULT 'exact',
                context    TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS latex_projects (
                id                    TEXT PRIMARY KEY,
                title                 TEXT NOT NULL,
                main_file             TEXT NOT NULL DEFAULT 'main.tex',
                engine                TEXT NOT NULL DEFAULT 'pdflatex',
                auto_compile          INTEGER NOT NULL DEFAULT 0,
                created_at            TEXT NOT NULL DEFAULT '',
                updated_at            TEXT NOT NULL DEFAULT '',
                last_build_id         TEXT NOT NULL DEFAULT '',
                last_success_build_id TEXT NOT NULL DEFAULT '',
                ai_auto_fix           INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS latex_builds (
                id            TEXT PRIMARY KEY,
                project_id    TEXT NOT NULL REFERENCES latex_projects(id) ON DELETE CASCADE,
                revision      TEXT NOT NULL DEFAULT '',
                status        TEXT NOT NULL DEFAULT 'queued',
                reason        TEXT NOT NULL DEFAULT '',
                engine        TEXT NOT NULL DEFAULT '',
                main_file     TEXT NOT NULL DEFAULT '',
                started_at    TEXT NOT NULL DEFAULT '',
                finished_at   TEXT NOT NULL DEFAULT '',
                exit_code     INTEGER NOT NULL DEFAULT 0,
                error_count   INTEGER NOT NULL DEFAULT 0,
                warning_count INTEGER NOT NULL DEFAULT 0,
                log_path      TEXT NOT NULL DEFAULT '',
                pdf_path      TEXT NOT NULL DEFAULT '',
                message       TEXT NOT NULL DEFAULT '',
                diagnostics   TEXT NOT NULL DEFAULT '[]'
            );
            CREATE INDEX IF NOT EXISTS latex_builds_project ON latex_builds(project_id, started_at);

            CREATE TABLE IF NOT EXISTS latex_snapshots (
                id         TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES latex_projects(id) ON DELETE CASCADE,
                note       TEXT NOT NULL DEFAULT '',
                manifest   TEXT NOT NULL DEFAULT '{}',
                file_count INTEGER NOT NULL DEFAULT 0,
                byte_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS latex_snapshots_project ON latex_snapshots(project_id, created_at);

            CREATE TABLE IF NOT EXISTS researchbot_messages (
                id               TEXT PRIMARY KEY,
                seq              INTEGER NOT NULL DEFAULT 0,
                chat_kind        TEXT NOT NULL,
                chat_id          TEXT NOT NULL,
                part_id          TEXT NOT NULL DEFAULT 'part_1',
                sender_kind      TEXT NOT NULL,
                sender_id        TEXT NOT NULL,
                sender_name      TEXT NOT NULL,
                recipient_id     TEXT NOT NULL DEFAULT '',
                work_id          TEXT NOT NULL DEFAULT '',
                reply_to_msg_id  TEXT NOT NULL DEFAULT '',
                thinking         TEXT NOT NULL DEFAULT '',
                content          TEXT NOT NULL DEFAULT '',
                tool_calls_json  TEXT NOT NULL DEFAULT '[]',
                widgets_json     TEXT NOT NULL DEFAULT '[]',
                attachments_json TEXT NOT NULL DEFAULT '[]',
                reactions_json   TEXT NOT NULL DEFAULT '[]',
                usage_json       TEXT NOT NULL DEFAULT 'null',
                status           TEXT NOT NULL DEFAULT 'done',
                duration_ms      INTEGER NOT NULL DEFAULT 0,
                created_at       TEXT NOT NULL
            );
            "#,
        )?;

        // 防御性补齐旧库可能缺失的扩展列
        Self::ensure_column(&conn, "documents", "format", "TEXT NOT NULL DEFAULT 'pdf'")?;
        Self::ensure_column(&conn, "documents", "translated_title", "TEXT NOT NULL DEFAULT ''")?;
        Self::ensure_column(&conn, "annotations", "kind", "TEXT NOT NULL DEFAULT 'highlight'")?;
        Self::ensure_column(&conn, "annotations", "start_offset", "INTEGER")?;
        Self::ensure_column(&conn, "annotations", "end_offset", "INTEGER")?;
        Self::ensure_column(&conn, "annotations", "locator_json", "TEXT NOT NULL DEFAULT '{}'")?;
        Self::ensure_column(&conn, "latex_projects", "ai_auto_fix", "INTEGER NOT NULL DEFAULT 0")?;
        Self::ensure_column(&conn, "latex_builds", "diagnostics", "TEXT NOT NULL DEFAULT '[]'")?;

        // 仅在确认为原版/新版 schema 时建立索引，防止对未知自定义列报 SQL 错误
        let rb_cols = Self::table_columns(&conn, "researchbot_messages")?;
        if rb_cols.contains("chat_kind")
            && rb_cols.contains("chat_id")
            && rb_cols.contains("part_id")
            && rb_cols.contains("seq")
        {
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_researchbot_messages_chat
                 ON researchbot_messages(chat_kind, chat_id, part_id, seq, created_at);",
            )?;
        }

        Ok(())
    }

    pub fn list_documents(&self) -> Result<Vec<DocumentSummary>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT d.id, d.key, d.title, COALESCE(d.translated_title, ''), d.authors, d.year,
                    d.venue, d.doi, d.url, d.status, d.pdf_path, d.added_at, d.updated_at,
                    COALESCE(d.format, ''),
                    (SELECT COUNT(*) FROM document_pages p WHERE p.document_id = d.id) AS page_cnt
             FROM documents d
             ORDER BY d.updated_at DESC, d.added_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            let authors_json: String = row.get(4)?;
            let authors: Vec<String> = serde_json::from_str(&authors_json).unwrap_or_default();
            let status_str: String = row.get(9)?;
            let pdf_path: String = row.get(10)?;
            let format_str: String = row.get(13)?;
            let format = if !format_str.trim().is_empty() {
                DocumentFormat::infer_from_name(&format!("doc.{}", format_str.trim()))
            } else {
                DocumentFormat::infer_from_name(&pdf_path)
            };
            let page_cnt: i64 = row.get(14)?;
            Ok(DocumentSummary {
                id: row.get(0)?,
                key: row.get(1)?,
                title: row.get(2)?,
                translated_title: row.get(3)?,
                authors,
                year: row.get(5)?,
                venue: row.get(6)?,
                doi: row.get(7)?,
                url: row.get(8)?,
                status: DocumentStatus::from_str_lossy(&status_str),
                format,
                pdf_path,
                added_at: row.get(11)?,
                updated_at: row.get(12)?,
                page_count: page_cnt.max(0) as usize,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn update_document_status(&self, doc_id: &str, status: DocumentStatus) -> Result<()> {
        let conn = self.lock_conn()?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE documents SET status = ?1, updated_at = ?2 WHERE id = ?3",
            params![status.as_str(), now, doc_id],
        )?;
        Ok(())
    }

    pub fn delete_document(&self, doc_id: &str) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM documents WHERE id = ?1", params![doc_id])?;
        Ok(())
    }

    pub fn list_pages(&self, doc_id: &str) -> Result<Vec<DocumentPage>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT document_id, page, text, hash, updated_at
             FROM document_pages WHERE document_id = ?1 ORDER BY page ASC",
        )?;
        let rows = stmt.query_map(params![doc_id], |row| {
            Ok(DocumentPage {
                document_id: row.get(0)?,
                page: row.get(1)?,
                text: row.get(2)?,
                hash: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_reading_page(&self, doc_id: &str) -> Result<Option<usize>> {
        let conn = self.lock_conn()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT location_json FROM reading_locations WHERE document_id = ?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(s) = raw {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) {
                if let Some(p) = v.get("page").and_then(|x| x.as_u64()) {
                    return Ok(Some(p as usize));
                }
            }
        }
        Ok(None)
    }

    pub fn save_reading_page(&self, doc_id: &str, page_idx: usize) -> Result<()> {
        let conn = self.lock_conn()?;
        let now = Utc::now().to_rfc3339();
        let json = serde_json::json!({ "page": page_idx }).to_string();
        conn.execute(
            "INSERT INTO reading_locations(document_id, location_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(document_id) DO UPDATE SET location_json = excluded.location_json, updated_at = excluded.updated_at",
            params![doc_id, json, now],
        )?;
        Ok(())
    }

    pub fn get_translation(&self, doc_id: &str, source: &str) -> Result<Option<String>> {
        let conn = self.lock_conn()?;
        let hash = sha256_hex(source);
        let res = conn
            .query_row(
                "SELECT target FROM translations WHERE document_id = ?1 AND para_hash = ?2",
                params![doc_id, hash],
                |row| row.get(0),
            )
            .optional()?;
        Ok(res)
    }

    pub fn save_translation(&self, doc_id: &str, source: &str, target: &str) -> Result<()> {
        let conn = self.lock_conn()?;
        let hash = sha256_hex(source);
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO translations(document_id, para_hash, source, target, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(document_id, para_hash) DO UPDATE SET target = excluded.target, updated_at = excluded.updated_at",
            params![doc_id, hash, source, target, now],
        )?;
        Ok(())
    }

    pub fn list_annotations(&self, doc_id: &str) -> Result<Vec<Annotation>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, document_id, page, COALESCE(kind, 'highlight'), quote, note, color, tags, created_at, updated_at
             FROM annotations WHERE document_id = ?1 ORDER BY COALESCE(page, 0) ASC, created_at DESC",
        )?;
        let rows = stmt.query_map(params![doc_id], |row| {
            let tags_json: String = row.get(7)?;
            let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
            Ok(Annotation {
                id: row.get(0)?,
                document_id: row.get(1)?,
                page: row.get(2)?,
                kind: row.get(3)?,
                quote: row.get(4)?,
                note: row.get(5)?,
                color: row.get(6)?,
                tags,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn create_annotation(
        &self,
        doc_id: &str,
        page: Option<i32>,
        kind: &str,
        quote: &str,
        note: &str,
        color: &str,
    ) -> Result<Annotation> {
        let conn = self.lock_conn()?;
        let id = format!("ann-{}", Uuid::new_v4());
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO annotations(id, document_id, page, kind, quote, note, color, tags, created_at, updated_at, locator_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '[]', ?8, ?8, '{}')",
            params![id, doc_id, page, kind, quote, note, color, now],
        )?;
        Ok(Annotation {
            id,
            document_id: doc_id.to_string(),
            page,
            kind: kind.to_string(),
            quote: quote.to_string(),
            note: note.to_string(),
            color: color.to_string(),
            tags: Vec::new(),
            created_at: now.clone(),
            updated_at: now,
        })
    }

    pub fn update_annotation(&self, id: &str, note: &str, color: &str) -> Result<()> {
        let conn = self.lock_conn()?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE annotations SET note = ?1, color = ?2, updated_at = ?3 WHERE id = ?4",
            params![note, color, now, id],
        )?;
        Ok(())
    }

    pub fn delete_annotation(&self, id: &str) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM annotations WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn get_quintet(&self, doc_id: &str) -> Result<QuintetReading> {
        let conn = self.lock_conn()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM readings WHERE document_id = ?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(json_str) = raw {
            if let Ok(q) = serde_json::from_str::<QuintetReading>(&json_str) {
                return Ok(q);
            }
        }
        Ok(QuintetReading::default())
    }

    pub fn save_quintet(&self, doc_id: &str, quintet: &QuintetReading) -> Result<()> {
        let conn = self.lock_conn()?;
        let now = Utc::now().to_rfc3339();
        let mut to_save = quintet.clone();
        to_save.updated_at = now.clone();
        let json_str = serde_json::to_string(&to_save)?;
        conn.execute(
            "INSERT INTO readings(document_id, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(document_id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![doc_id, json_str, now],
        )?;
        Ok(())
    }

    /// 原子更新单个精读章节，避免并发切换文档时相互覆盖
    pub fn save_quintet_section(
        &self,
        doc_id: &str,
        section: usize,
        content: &str,
    ) -> Result<QuintetReading> {
        let conn = self.lock_conn()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM readings WHERE document_id = ?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()?;
        let mut q = raw
            .and_then(|s| serde_json::from_str::<QuintetReading>(&s).ok())
            .unwrap_or_default();
        match section {
            0 => q.motivation = content.to_string(),
            1 => q.method = content.to_string(),
            2 => q.setup = content.to_string(),
            3 => q.results = content.to_string(),
            _ => q.reproduction = content.to_string(),
        }
        let now = Utc::now().to_rfc3339();
        q.updated_at = now.clone();
        let json_str = serde_json::to_string(&q)?;
        conn.execute(
            "INSERT INTO readings(document_id, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(document_id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![doc_id, json_str, now],
        )?;
        Ok(q)
    }

    /// 优先走 FTS5 `document_pages_fts` 全文索引检索；对 CJK 子串或无命中自动补充 LIKE 回退
    pub fn search_full_text(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock_conn()?;
        let mut out = Vec::new();
        let mut seen = HashSet::new();

        if let Some(fts_query) = build_fts5_query(q) {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT d.id, d.key, d.title, p.page,
                        snippet(document_pages_fts, 0, '[', ']', '…', 24)
                 FROM document_pages_fts f
                 JOIN document_pages p ON p.rowid = f.rowid
                 JOIN documents d ON d.id = p.document_id
                 WHERE document_pages_fts MATCH ?1
                 ORDER BY bm25(document_pages_fts), d.updated_at DESC
                 LIMIT ?2",
            ) {
                if let Ok(rows) = stmt.query_map(params![fts_query, limit as i64], |row| {
                    Ok(SearchHit {
                        document_id: row.get(0)?,
                        document_key: row.get(1)?,
                        title: row.get(2)?,
                        page: row.get(3)?,
                        snippet: row.get(4)?,
                    })
                }) {
                    for r in rows.flatten() {
                        seen.insert((r.document_id.clone(), r.page));
                        out.push(r);
                    }
                }
            }
        }

        // 标题命中或 CJK 子串回退（unicode61 不对连续中文做分词）
        if out.len() < limit {
            let remaining = (limit - out.len()) as i64;
            let like_pattern = format!("%{}%", q);
            let mut stmt = conn.prepare(
                "SELECT d.id, d.key, d.title, p.page, substr(p.text, 1, 240)
                 FROM document_pages p
                 JOIN documents d ON d.id = p.document_id
                 WHERE p.text LIKE ?1 OR d.title LIKE ?1 OR COALESCE(d.translated_title, '') LIKE ?1
                 ORDER BY d.updated_at DESC, p.page ASC
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![like_pattern, remaining * 2], |row| {
                Ok(SearchHit {
                    document_id: row.get(0)?,
                    document_key: row.get(1)?,
                    title: row.get(2)?,
                    page: row.get(3)?,
                    snippet: row.get(4)?,
                })
            })?;
            for r in rows.flatten() {
                if seen.insert((r.document_id.clone(), r.page)) {
                    out.push(r);
                    if out.len() >= limit {
                        break;
                    }
                }
            }
        }

        Ok(out)
    }

    pub fn import_local_file(&self, file_path: &Path) -> Result<DocumentSummary> {
        self.import_local_file_into(file_path, None)
    }

    pub fn import_local_file_into(
        &self,
        file_path: &Path,
        library_dir: Option<&Path>,
    ) -> Result<DocumentSummary> {
        if !file_path.exists() {
            return Err(anyhow!("文件不存在: {}", file_path.display()));
        }
        let file_name = file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string();
        let format = DocumentFormat::infer_from_name(&file_path.to_string_lossy());
        let year = infer_year_from_name(&file_name);

        let pages_text: Vec<String> = match format {
            DocumentFormat::Pdf => extract_pdf_pages(file_path).unwrap_or_else(|e| {
                vec![format!(
                    "已导入 PDF 文件：{}\n（提示：未检测到可提取文本层或解析失败：{}）",
                    file_path.display(),
                    e
                )]
            }),
            DocumentFormat::Epub => extract_epub_pages(file_path)?,
            DocumentFormat::Docx => extract_docx_pages(file_path)?,
            DocumentFormat::Fb2 => extract_xml_text_pages(file_path)?,
            DocumentFormat::Mobi => {
                return Err(anyhow!(
                    "当前版本暂不支持直接解析二进制 MOBI/AZW3，请先转换为 EPUB 或 PDF 后导入。"
                ));
            }
            DocumentFormat::Txt | DocumentFormat::Md => {
                let bytes = std::fs::read(file_path)?;
                let raw = String::from_utf8_lossy(&bytes).to_string();
                paginate_text(&raw, 2200)
            }
        };

        let id = format!("doc-{}", Uuid::new_v4());
        let key = format!("key-{}", &id[4..12]);
        let ext = file_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("pdf")
            .to_lowercase();

        let stored_path = if let Some(lib) = library_dir {
            std::fs::create_dir_all(lib)?;
            let dest = lib.join(format!("{}.{}", key, ext));
            if file_path != dest {
                std::fs::copy(file_path, &dest)
                    .with_context(|| format!("复制文件到书库目录失败: {}", dest.display()))?;
            }
            dest.to_string_lossy().to_string()
        } else {
            file_path.to_string_lossy().to_string()
        };

        let format_str = format.badge().to_lowercase();
        let now = Utc::now().to_rfc3339();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO documents(id, key, title, translated_title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, raw_json, format)
             VALUES (?1, ?2, ?3, '', '[]', ?4, 'Local Import', '', '', 'queue', ?5, ?6, ?6, '{}', ?7)",
            params![id, key, file_name, year, stored_path, now, format_str],
        )?;
        for (idx, text) in pages_text.iter().enumerate() {
            let page_no = (idx + 1) as i32;
            let hash = sha256_hex(text);
            tx.execute(
                "INSERT INTO document_pages(document_id, page, text, hash, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, page_no, text, hash, now],
            )?;
        }
        tx.commit()?;

        Ok(DocumentSummary {
            id,
            key,
            title: file_name,
            translated_title: String::new(),
            authors: Vec::new(),
            year,
            venue: "Local Import".to_string(),
            doi: String::new(),
            url: String::new(),
            status: DocumentStatus::Queue,
            format,
            pdf_path: stored_path,
            added_at: now.clone(),
            updated_at: now,
            page_count: pages_text.len(),
        })
    }

    pub fn load_app_state_json<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Result<Option<T>> {
        let conn = self.lock_conn()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM app_state WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(s) = raw {
            if let Ok(v) = serde_json::from_str::<T>(&s) {
                return Ok(Some(v));
            }
        }
        Ok(None)
    }

    pub fn save_app_state_json<T: Serialize>(&self, key: &str, value: &T) -> Result<()> {
        let conn = self.lock_conn()?;
        let now = Utc::now().to_rfc3339();
        let val = serde_json::to_string(value)?;
        conn.execute(
            "INSERT INTO app_state(key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![key, val, now],
        )?;
        Ok(())
    }

    pub fn load_ai_config(&self) -> Result<AiProviderConfig> {
        Ok(self
            .load_app_state_json::<AiProviderConfig>("readx_rust_ai_config")?
            .unwrap_or_default())
    }

    pub fn save_ai_config(&self, cfg: &AiProviderConfig) -> Result<()> {
        self.save_app_state_json("readx_rust_ai_config", cfg)
    }

    pub fn load_repro_tasks(&self) -> Result<Option<Vec<ReproductionTask>>> {
        self.load_app_state_json("readx_rust_repro_tasks_v1")
    }

    pub fn save_repro_tasks(&self, tasks: &[ReproductionTask]) -> Result<()> {
        self.save_app_state_json("readx_rust_repro_tasks_v1", &tasks)
    }

    pub fn load_slides(&self) -> Result<Option<Vec<PresentationSlide>>> {
        self.load_app_state_json("readx_rust_slides_v1")
    }

    pub fn save_slides(&self, slides: &[PresentationSlide]) -> Result<()> {
        self.save_app_state_json("readx_rust_slides_v1", &slides)
    }

    pub fn load_lab_groups(&self) -> Result<Option<Vec<StoredLabGroup>>> {
        self.load_app_state_json("readx_rust_lab_groups_v1")
    }

    pub fn save_lab_groups(&self, groups: &[StoredLabGroup]) -> Result<()> {
        self.save_app_state_json("readx_rust_lab_groups_v1", &groups)
    }

    pub fn load_graph(&self) -> Result<KnowledgeGraphData> {
        Ok(self
            .load_app_state_json::<KnowledgeGraphData>("readx_rust_graph_v1")?
            .unwrap_or_else(default_demo_graph))
    }

    pub fn save_graph(&self, graph: &KnowledgeGraphData) -> Result<()> {
        self.save_app_state_json("readx_rust_graph_v1", graph)
    }

    /// 持久化 ReadX Lab 会话消息（完全对齐原版 `researchbot_messages` 表结构）
    pub fn load_lab_messages(&self, chat_kind: &str, chat_id: &str) -> Result<Vec<StoredLabMessage>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, chat_kind, chat_id, sender_kind, sender_id, sender_name, thinking, content, created_at
             FROM researchbot_messages
             WHERE chat_kind = ?1 AND chat_id = ?2
             ORDER BY seq ASC, created_at ASC",
        )?;
        let rows = stmt.query_map(params![chat_kind, chat_id], |row| {
            Ok(StoredLabMessage {
                id: row.get(0)?,
                chat_kind: row.get(1)?,
                chat_id: row.get(2)?,
                sender_kind: row.get(3)?,
                sender_id: row.get(4)?,
                sender_name: row.get(5)?,
                thinking: row.get(6)?,
                content: row.get(7)?,
                created_at: row.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn append_lab_message(&self, msg: &StoredLabMessage) -> Result<()> {
        let conn = self.lock_conn()?;
        let next_seq: i64 = conn.query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM researchbot_messages WHERE chat_kind = ?1 AND chat_id = ?2",
            params![msg.chat_kind, msg.chat_id],
            |row| row.get(0),
        )?;
        conn.execute(
            "INSERT INTO researchbot_messages(id, seq, chat_kind, chat_id, part_id, sender_kind, sender_id, sender_name, thinking, content, status, created_at)
             VALUES (?1, ?2, ?3, ?4, 'part_1', ?5, ?6, ?7, ?8, ?9, 'done', ?10)",
            params![
                msg.id,
                next_seq,
                msg.chat_kind,
                msg.chat_id,
                msg.sender_kind,
                msg.sender_id,
                msg.sender_name,
                msg.thinking,
                msg.content,
                msg.created_at
            ],
        )?;
        Ok(())
    }

    pub fn ensure_latex_project_row(
        &self,
        id: &str,
        title: &str,
        main_file: &str,
        engine: &str,
    ) -> Result<()> {
        let conn = self.lock_conn()?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO latex_projects(id, title, main_file, engine, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, main_file = excluded.main_file, engine = excluded.engine, updated_at = excluded.updated_at",
            params![id, title, main_file, engine, now],
        )?;
        Ok(())
    }

    pub fn save_latex_build(&self, build: &StoredLatexBuild) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO latex_builds(id, project_id, status, engine, main_file, started_at, finished_at, exit_code, error_count, warning_count, pdf_path, message, diagnostics)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET status = excluded.status, finished_at = excluded.finished_at, exit_code = excluded.exit_code, error_count = excluded.error_count, warning_count = excluded.warning_count, pdf_path = excluded.pdf_path, message = excluded.message, diagnostics = excluded.diagnostics",
            params![
                build.id,
                build.project_id,
                build.status,
                build.engine,
                build.main_file,
                build.started_at,
                build.finished_at,
                build.exit_code,
                build.error_count as i64,
                build.warning_count as i64,
                build.pdf_path,
                build.message,
                build.diagnostics_json
            ],
        )?;
        let _ = conn.execute(
            "UPDATE latex_projects SET last_build_id = ?1, last_success_build_id = CASE WHEN ?2 = 'success' THEN ?1 ELSE last_success_build_id END, updated_at = ?3 WHERE id = ?4",
            params![build.id, build.status, build.finished_at, build.project_id],
        );
        Ok(())
    }

    pub fn calendar_stats(&self) -> Result<Vec<CalendarDayStat>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT substr(updated_at, 1, 10) AS day, COUNT(*) AS cnt
             FROM (
                SELECT updated_at FROM documents
                UNION ALL
                SELECT updated_at FROM annotations
                UNION ALL
                SELECT updated_at FROM readings
                UNION ALL
                SELECT updated_at FROM translations
             )
             WHERE length(updated_at) >= 10
             GROUP BY day
             ORDER BY day ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(CalendarDayStat {
                date: row.get(0)?,
                count: row.get::<_, i64>(1)?.max(0) as u32,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 当数据库为空时在单个事务内注入 3 篇科研示例文献
    pub fn seed_demo_if_empty(&self) -> Result<()> {
        if !self.list_documents()?.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let now = Utc::now().to_rfc3339();
        let demos = vec![
            (
                "doc-cbct-nerf",
                "cbct-nerf-2024",
                "NAF: Neural Attenuation Fields for Sparse-View CBCT Reconstruction",
                "NAF：面向稀疏视角锥束 CT 重建的神经衰减场",
                r#"["Ruyi Zha", "Yanhao Zhang", "Hongdong Li"]"#,
                2024,
                "MICCAI",
                "10.1007/978-3-031-16446-0_42",
                "reading",
                vec![
                    "Abstract: Cone-beam computed tomography (CBCT) is widely used in image-guided radiation therapy and dental imaging. Sparse-view CBCT reconstruction reduces radiation dose significantly, yet analytical methods such as FDK suffer from severe streak artifacts. We propose Neural Attenuation Fields (NAF), a fast self-supervised implicit neural representation that models continuous 3D X-ray attenuation coefficients directly from 2D projections using hash encoding.",
                    "Method: Following the Beer-Lambert law, X-ray intensity attenuation along a ray r(t) = o + t d is modeled as I = I_0 exp(-integral mu(r(t)) dt). We replace slow positional encoding MLPs with multi-resolution hash grids, achieving 10x faster convergence (under 3 minutes per volume) while improving PSNR by +2.4 dB over FDK and ASD-POCS.",
                    "Experiments: Evaluated on LIDC-IDRI chest CBCT, jaw, and pancreas datasets under 20, 30, and 50 projection views. NAF achieves 34.8 dB PSNR and 0.941 SSIM with 50 views, outperforming NeAT and IntraTomo in both reconstruction fidelity and runtime.",
                ],
            ),
            (
                "doc-cbct-3dgs",
                "r2-gaussian-2024",
                "R2-Gaussian: Rectifying Radiative Gaussian Splatting for Tomographic Reconstruction",
                "R2-Gaussian：面向断层重建的辐射高斯溅射校正",
                r#"["Ruyi Zha", "Tao Jun Lin", "Yuanhao Cai", "Jiwen Cao", "Yanhao Zhang", "Hongdong Li"]"#,
                2024,
                "NeurIPS",
                "10.48550/arXiv.2405.20693",
                "done",
                vec![
                    "Abstract: 3D Gaussian Splatting (3DGS) has revolutionized novel view synthesis, yet directly transferring it to X-ray tomographic reconstruction introduces integration bias due to perspective projection and covariance distortion. R2-Gaussian formulates a rectified radiative Gaussian kernel with exact 3D-to-2D X-ray line integration.",
                    "Method: We derive an analytical Radon transform for anisotropic 3D Gaussians and introduce a voxelizer that converts the learned Gaussian cloud into a standard 3D CBCT volume in milliseconds. Training takes less than 2 minutes on a single RTX 4090.",
                    "Experiments: Across synthetic and real-world cone-beam CT benchmarks, R2-Gaussian delivers +1.8 dB PSNR over NAF and 12x faster inference, demonstrating strong generalization to ultra-sparse 25-view protocols.",
                ],
            ),
            (
                "doc-medsam",
                "medsam-2024",
                "Segment Anything in Medical Images (MedSAM)",
                "MedSAM：面向医学图像的通用分割基础模型",
                r#"["Jun Ma", "Yuting He", "Feifei Li", "Lin Han", "Chenyu You", "Bo Wang"]"#,
                2024,
                "Nature Communications",
                "10.1038/s41467-024-44824-z",
                "queue",
                vec![
                    "Abstract: Deep learning has achieved great success in medical image segmentation, but task-specific models lack generalization across modalities (CT, MRI, CBCT, Ultrasound). We present MedSAM, a foundation model trained on 1,570,263 medical image-mask pairs covering 10 imaging modalities and over 30 cancer types.",
                    "Method: MedSAM adapts the ViT-Base image encoder and bounding-box prompt encoder of SAM, freezing the prompt encoder while fine-tuning both the image encoder and mask decoder with combined Dice + Cross-Entropy loss.",
                    "Experiments: Evaluated on 86 internal and 60 external validation tasks, MedSAM achieves a median Dice Similarity Coefficient (DSC) of 0.896, outperforming specialist U-Net and nnU-Net baselines on zero-shot cross-modality transfer.",
                ],
            ),
        ];

        for (id, key, title, zh_title, authors, year, venue, doi, status, pages) in demos {
            tx.execute(
                "INSERT INTO documents(id, key, title, translated_title, authors, year, venue, doi, url, status, pdf_path, added_at, updated_at, raw_json, format)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '', ?9, ?10, ?11, ?11, '{}', 'pdf')",
                params![
                    id,
                    key,
                    title,
                    zh_title,
                    authors,
                    year,
                    venue,
                    doi,
                    status,
                    format!("{}.pdf", key),
                    now
                ],
            )?;
            for (i, text) in pages.iter().enumerate() {
                let hash = sha256_hex(text);
                tx.execute(
                    "INSERT INTO document_pages(document_id, page, text, hash, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, (i + 1) as i32, text, hash, now],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }
}

fn build_fts5_query(raw: &str) -> Option<String> {
    let tokens: Vec<String> = raw
        .split_whitespace()
        .map(|t| t.trim_matches(|c: char| !c.is_alphanumeric() && c != '_' && c != '-'))
        .filter(|t| t.len() >= 2 && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

fn infer_year_from_name(name: &str) -> Option<i32> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?:^|[^0-9])(199\d|20[0-3]\d)(?:[^0-9]|$)").unwrap());
    re.captures(name)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<i32>().ok())
}

fn paginate_text(raw: &str, max_chars: usize) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return vec!["(空文档)".to_string()];
    }
    trimmed
        .chars()
        .collect::<Vec<_>>()
        .chunks(max_chars.max(200))
        .map(|c| c.iter().collect::<String>())
        .collect()
}

fn strip_markup(input: &str) -> String {
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    let script_re = SCRIPT_RE.get_or_init(|| {
        Regex::new(r"(?is)<(script|style)[^>]*>.*?</(script|style)>").unwrap()
    });
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"(?s)<[^>]+>").unwrap());
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"[ \t\r]+").unwrap());

    let no_scripts = script_re.replace_all(input, " ");
    let with_breaks = no_scripts
        .replace("</p>", "\n")
        .replace("</div>", "\n")
        .replace("<br/>", "\n")
        .replace("<br>", "\n")
        .replace("</w:p>", "\n");
    let no_tags = tag_re.replace_all(&with_breaks, " ");
    let decoded = no_tags
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");
    let collapsed = ws_re.replace_all(&decoded, " ");
    collapsed
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract_epub_pages(path: &Path) -> Result<Vec<String>> {
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).context("无法解析 EPUB ZIP 容器")?;
    let mut names: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            let entry = archive.by_index(i).ok()?;
            let n = entry.name().to_string();
            let lower = n.to_lowercase();
            if lower.ends_with(".xhtml") || lower.ends_with(".html") || lower.ends_with(".htm") {
                Some(n)
            } else {
                None
            }
        })
        .collect();
    names.sort();

    let mut pages = Vec::new();
    for name in names {
        if let Ok(mut entry) = archive.by_name(&name) {
            let mut buf = String::new();
            if entry.read_to_string(&mut buf).is_ok() {
                let text = strip_markup(&buf);
                if !text.trim().is_empty() {
                    pages.extend(paginate_text(&text, 2400));
                }
            }
        }
    }
    if pages.is_empty() {
        pages.push("（EPUB 未提取到可读章节文本）".to_string());
    }
    Ok(pages)
}

fn extract_docx_pages(path: &Path) -> Result<Vec<String>> {
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).context("无法解析 DOCX ZIP 容器")?;
    let mut entry = archive
        .by_name("word/document.xml")
        .context("DOCX 缺少 word/document.xml")?;
    let mut xml = String::new();
    entry.read_to_string(&mut xml)?;
    let text = strip_markup(&xml);
    Ok(paginate_text(&text, 2400))
}

fn extract_xml_text_pages(path: &Path) -> Result<Vec<String>> {
    let bytes = std::fs::read(path)?;
    let raw = String::from_utf8_lossy(&bytes);
    let text = strip_markup(&raw);
    Ok(paginate_text(&text, 2400))
}

fn extract_pdf_pages(path: &Path) -> Result<Vec<String>> {
    let doc = lopdf::Document::load(path)?;
    let pages = doc.get_pages();
    let mut out = Vec::with_capacity(pages.len());
    for page_num in pages.keys() {
        let text = doc.extract_text(&[*page_num]).unwrap_or_default();
        let cleaned = text.trim().to_string();
        if cleaned.is_empty() {
            out.push(format!("（第 {} 页未检测到可提取文本层）", page_num));
        } else {
            out.push(cleaned);
        }
    }
    if out.is_empty() {
        out.push("（未检测到页面内容）".to_string());
    }
    Ok(out)
}

pub fn default_demo_graph() -> KnowledgeGraphData {
    KnowledgeGraphData {
        papers: vec![
            GraphPaper {
                key: "cbct-nerf-2024".into(),
                title: "NAF: Neural Attenuation Fields for Sparse-View CBCT".into(),
            },
            GraphPaper {
                key: "r2-gaussian-2024".into(),
                title: "R2-Gaussian: Radiative Gaussian Splatting for CBCT".into(),
            },
            GraphPaper {
                key: "medsam-2024".into(),
                title: "MedSAM: Segment Anything in Medical Images".into(),
            },
        ],
        nodes: vec![
            GraphNode {
                id: "ent-cbct".into(),
                label: "Sparse-View CBCT".into(),
                kind: "concept".into(),
                docs: vec![
                    "cbct-nerf-2024".into(),
                    "r2-gaussian-2024".into(),
                    "medsam-2024".into(),
                ],
                evidence: vec![
                    "Sparse-view CBCT reconstruction reduces radiation dose significantly.".into()
                ],
            },
            GraphNode {
                id: "ent-beer".into(),
                label: "Beer-Lambert Law".into(),
                kind: "concept".into(),
                docs: vec!["cbct-nerf-2024".into(), "r2-gaussian-2024".into()],
                evidence: vec![
                    "X-ray attenuation along a ray follows the Beer-Lambert integral.".into()
                ],
            },
            GraphNode {
                id: "ent-hash".into(),
                label: "Hash Grid Encoding".into(),
                kind: "method".into(),
                docs: vec!["cbct-nerf-2024".into()],
                evidence: vec![
                    "Multi-resolution hash grids achieve 10x faster convergence.".into()
                ],
            },
            GraphNode {
                id: "ent-3dgs".into(),
                label: "Radiative 3DGS".into(),
                kind: "method".into(),
                docs: vec!["r2-gaussian-2024".into()],
                evidence: vec![
                    "Analytical Radon transform for anisotropic 3D Gaussians.".into()
                ],
            },
            GraphNode {
                id: "ent-vit".into(),
                label: "ViT-Base Prompt Encoder".into(),
                kind: "method".into(),
                docs: vec!["medsam-2024".into()],
                evidence: vec![
                    "Bounding-box prompt encoder adapted for 10 medical modalities.".into()
                ],
            },
            GraphNode {
                id: "ent-psnr".into(),
                label: "+2.4 dB PSNR Gain".into(),
                kind: "conclusion".into(),
                docs: vec!["cbct-nerf-2024".into(), "r2-gaussian-2024".into()],
                evidence: vec![
                    "Significant PSNR and SSIM gain over classical FDK and ASD-POCS.".into()
                ],
            },
            GraphNode {
                id: "ent-dsc".into(),
                label: "0.896 Median DSC".into(),
                kind: "conclusion".into(),
                docs: vec!["medsam-2024".into()],
                evidence: vec![
                    "Outperforms specialist nnU-Net on zero-shot cross-modality transfer.".into()
                ],
            },
            GraphNode {
                id: "ent-fdk".into(),
                label: "FDK Streak Artifacts".into(),
                kind: "concept".into(),
                docs: vec!["cbct-nerf-2024".into(), "r2-gaussian-2024".into()],
                evidence: vec![
                    "Analytical FDK suffers from severe streak artifacts under 50 views.".into()
                ],
            },
        ],
        edges: vec![
            GraphEdge {
                id: "e1".into(),
                from: "ent-hash".into(),
                to: "ent-cbct".into(),
                label: "reconstructs".into(),
                docs: vec!["cbct-nerf-2024".into()],
            },
            GraphEdge {
                id: "e2".into(),
                from: "ent-3dgs".into(),
                to: "ent-cbct".into(),
                label: "accelerates".into(),
                docs: vec!["r2-gaussian-2024".into()],
            },
            GraphEdge {
                id: "e3".into(),
                from: "ent-beer".into(),
                to: "ent-3dgs".into(),
                label: "governs".into(),
                docs: vec!["r2-gaussian-2024".into()],
            },
            GraphEdge {
                id: "e4".into(),
                from: "ent-hash".into(),
                to: "ent-psnr".into(),
                label: "achieves".into(),
                docs: vec!["cbct-nerf-2024".into()],
            },
            GraphEdge {
                id: "e5".into(),
                from: "ent-3dgs".into(),
                to: "ent-psnr".into(),
                label: "surpasses".into(),
                docs: vec!["r2-gaussian-2024".into()],
            },
            GraphEdge {
                id: "e6".into(),
                from: "ent-vit".into(),
                to: "ent-dsc".into(),
                label: "delivers".into(),
                docs: vec!["medsam-2024".into()],
            },
            GraphEdge {
                id: "e7".into(),
                from: "ent-fdk".into(),
                to: "ent-cbct".into(),
                label: "degrades".into(),
                docs: vec!["cbct-nerf-2024".into(), "r2-gaussian-2024".into()],
            },
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn fts5_search_and_cjk_fallback_work() {
        let db = Database::open_in_memory().unwrap();
        db.seed_demo_if_empty().unwrap();

        let hits = db.search_full_text("Beer-Lambert", 10).unwrap();
        assert!(!hits.is_empty());
        assert!(hits.iter().any(|h| h.document_key == "cbct-nerf-2024"));

        // 含特殊符号不应导致 FTS5 语法报错
        let _ = db.search_full_text("PSNR (34.8) \"test\" OR *", 10).unwrap();

        // 中文标题回退命中
        let zh_hits = db.search_full_text("神经衰减场", 10).unwrap();
        assert!(!zh_hits.is_empty());
    }

    #[test]
    fn quintet_section_atomic_update_no_overwrite() {
        let db = Database::open_in_memory().unwrap();
        db.seed_demo_if_empty().unwrap();
        let q1 = db.save_quintet_section("doc-cbct-nerf", 0, "动机内容").unwrap();
        assert_eq!(q1.motivation, "动机内容");
        let q2 = db.save_quintet_section("doc-cbct-nerf", 1, "方法内容").unwrap();
        assert_eq!(q2.motivation, "动机内容");
        assert_eq!(q2.method, "方法内容");
        assert!(!q2.updated_at.is_empty());
    }

    #[test]
    fn compatible_with_mock_original_v2_schema() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("readx-v2-compat-{}.db", nanos));
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE documents (id TEXT PRIMARY KEY, key TEXT, title TEXT, authors TEXT, year INTEGER, venue TEXT, doi TEXT, url TEXT, status TEXT, pdf_path TEXT, added_at TEXT, updated_at TEXT, raw_json TEXT);
                 CREATE TABLE researchbot_messages (id TEXT PRIMARY KEY, seq INT, chat_kind TEXT, chat_id TEXT, part_id TEXT, sender_kind TEXT, sender_id TEXT, sender_name TEXT, thinking TEXT, content TEXT, status TEXT, created_at TEXT);"
            ).unwrap();
        }
        let db = Database::open(&path).unwrap();
        assert!(db.list_documents().unwrap().is_empty());
        db.append_lab_message(&StoredLabMessage {
            id: "m1".into(),
            chat_kind: "group".into(),
            chat_id: "grp-1".into(),
            sender_kind: "user".into(),
            sender_id: "user".into(),
            sender_name: "PI".into(),
            thinking: "".into(),
            content: "hello".into(),
            created_at: Utc::now().to_rfc3339(),
        })
        .unwrap();
        let msgs = db.load_lab_messages("group", "grp-1").unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].content, "hello");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn epub_container_extraction_works() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let epub_path = std::env::temp_dir().join(format!("readx-test-{}.epub", nanos));
        let file = std::fs::File::create(&epub_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file("OEBPS/ch1.xhtml", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"<html><body><p>Hello CBCT World!</p></body></html>")
            .unwrap();
        zip.finish().unwrap();

        let db = Database::open_in_memory().unwrap();
        let doc = db.import_local_file(&epub_path).unwrap();
        assert_eq!(doc.format, DocumentFormat::Epub);
        let pages = db.list_pages(&doc.id).unwrap();
        assert!(pages[0].text.contains("Hello CBCT World!"));
        let _ = std::fs::remove_file(&epub_path);
    }

    #[test]
    fn infer_year_extracts_from_filename() {
        assert_eq!(infer_year_from_name("NAF_MICCAI_2022_paper"), Some(2022));
        assert_eq!(infer_year_from_name("notes_without_year"), None);
    }
}
