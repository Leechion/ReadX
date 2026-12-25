#![recursion_limit = "256"]

pub mod acp_driver;
pub mod agent_data;
pub mod agent_tools;
pub mod attention_side;
pub mod auth;
pub mod automation;
pub mod boot_recovery;
pub mod channel_coord;
pub mod check_script;
pub mod cjk_pdf;
pub mod compaction;
pub mod conference_deadlines;
pub mod finish_check;
pub mod http_client;
pub mod lab_prompt;
pub mod lee_pipeline;
pub mod mail;
pub mod memory_review;
pub mod ocr;
pub mod personal_agent;
pub mod themes;
pub mod tool_idempotency;
pub mod routes;
pub mod rpr_engine;
pub mod runtime_selfcheck;
pub mod state;

use crate::auth::{require_bearer, security_headers_and_cors};
use crate::routes::{
    ai, automation_ecosystem, documents, external, latex, latex_ext, mail as mail_routes, meta,
    ocr as ocr_routes, reader_intelligence, reading, research_workflows, researchbot,
    researchbot_ext, researchbot_lab, researchbot_skills, skydive, translate, voice_zotero,
};
use crate::state::{AppState, ServerConfig};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, patch, post, put};
use axum::{Json, Router};
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::json;
use std::io::Write as _;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tokio::net::TcpListener;

pub use state::{generate_bearer_token, resolve_data_root, resolve_static_dir};

pub fn build_router(state: Arc<AppState>) -> Router {
    let api_v1 = Router::new()
        // ---- Meta / Stats / Processing / Render / Sync / Shares / Discovery ----
        .route("/meta", get(meta::meta))
        .route("/stats", get(meta::stats))
        .route(
            "/processing/policy",
            get(meta::processing_policy_get).patch(meta::processing_policy_patch),
        )
        .route("/processing/audit", get(meta::processing_audit))
        .route("/processing/approve", post(meta::processing_approve))
        .route("/render/status", get(translate::render_status))
        .route(
            "/ocr/settings",
            get(meta::ocr_settings_get).put(meta::ocr_settings_put),
        )
        .route(
            "/sync/settings",
            get(meta::sync_settings_get).put(meta::sync_settings_put),
        )
        .route("/sync", post(external::sync_now))
        .route("/sync/conflicts", get(meta::sync_conflicts))
        .route("/sync/conflicts/resolve", post(meta::sync_conflict_resolve))
        .route(
            "/capture/inbox",
            get(meta::capture_inbox_get).post(meta::capture_inbox_post),
        )
        .route(
            "/shares/lan",
            get(external::shares_lan_get)
                .post(external::shares_lan_post)
                .delete(external::shares_lan_delete),
        )
        .route("/shares/readonly", post(external::shares_readonly_post))
        .route("/export/markdown-vault", get(external::export_markdown_vault))
        .route("/discovery/daily", get(external::discovery_daily))
        .route("/discovery/feed", get(external::discovery_feed))
        .route("/discovery/translate-title", post(ai::ai_translate_title))
        .route("/research/conference-brief", get(meta::conference_brief))
        .route("/research/conference-template", get(meta::conference_brief))
        .route("/trends", get(meta::trends))
        .route("/duplicates", get(meta::duplicates))
        .route("/citations", get(meta::citations_export))
        .route("/citations/preview", get(meta::citations_preview))
        // ---- Scholar (OpenAlex / CrossRef / PubMed) ----
        .route("/scholar/search", post(external::scholar_search))
        .route("/scholar/history", get(external::scholar_history))
        .route("/scholar/sessions", get(external::scholar_history))
        .route("/scholar/sessions/{id}", get(external::scholar_session_get))
        .route("/scholar/records/{id}", get(external::scholar_queue_get))
        .route(
            "/scholar/queue",
            get(external::scholar_queue_get).post(external::scholar_queue_post),
        )
        .route("/scholar/snowball", post(external::scholar_snowball))
        // ---- Zotero (Local API + Local SQLite Read-Only Fallback + Migrations) ----
        .route("/zotero/authorize", post(voice_zotero::zotero_authorize))
        .route(
            "/zotero/snapshot",
            get(voice_zotero::zotero_snapshot_get).post(voice_zotero::zotero_snapshot_post),
        )
        .route(
            "/zotero/note",
            get(voice_zotero::zotero_note_get).post(voice_zotero::zotero_note_post),
        )
        .route("/zotero/draft", get(voice_zotero::zotero_draft_get))
        .route(
            "/zotero/migrations",
            get(voice_zotero::zotero_migrations_get).post(voice_zotero::zotero_migrations_post),
        )
        .route(
            "/zotero/migrations/{id}/archive",
            get(voice_zotero::zotero_migration_archive),
        )
        .route("/zotero/mirror", patch(voice_zotero::zotero_snapshot_post))
        .route("/zotero/reconcile", post(voice_zotero::zotero_reconcile))
        .route(
            "/zotero/reconcile/apply",
            post(voice_zotero::zotero_reconcile),
        )
        // ---- Book Sources / Z-Library / Web Fetch / Download Tasks ----
        .route("/book-sources", get(external::book_sources_list))
        .route(
            "/book-sources/zlibrary/connection",
            get(external::zlibrary_connection_get)
                .put(external::zlibrary_connection_put)
                .post(external::zlibrary_connection_post)
                .delete(external::zlibrary_connection_delete),
        )
        .route("/book-sources/zlibrary/probe", post(external::zlibrary_probe))
        .route(
            "/book-sources/zlibrary/books/{id}/cover",
            get(meta::book_source_cover_not_found),
        )
        .route(
            "/book-sources/{provider}/search",
            get(external::book_source_search),
        )
        .route(
            "/book-sources/{provider}/books/{id}",
            get(meta::book_source_book_detail),
        )
        .route(
            "/book-sources/{provider}/books/{id}/downloads",
            post(external::book_source_download_start),
        )
        .route(
            "/book-downloads/{task}",
            get(external::book_download_status).delete(external::book_download_cancel),
        )
        .route(
            "/book-downloads/{task}/file",
            get(external::book_download_file),
        )
        .route("/books/search", get(external::import_search))
        .route("/books/download", get(meta::books_download_unsupported))
        .route("/books/fetch-web", get(external::books_fetch_web))
        // ---- Documents / Pages / Pure Rust Translation Pipeline / QA / CJK PDF ----
        .route("/documents", get(documents::list_documents))
        .route("/document-jobs", get(documents::document_jobs))
        .route("/import", post(documents::import_legacy))
        .route("/import/files", post(documents::upload_publications))
        .route("/import/url", post(external::import_url_pdf))
        .route("/import/search", get(external::import_search))
        .route(
            "/import/zotero/collections",
            get(voice_zotero::zotero_collections),
        )
        .route("/import/zotero/items", get(voice_zotero::zotero_items))
        .route(
            "/import/zotero/attachments/{key}/file",
            get(voice_zotero::zotero_attachment_file),
        )
        .route("/documents/{key}", get(documents::get_document))
        .route("/documents/{key}/status", patch(documents::patch_status))
        .route(
            "/documents/{key}/meta",
            patch(documents::document_meta_patch),
        )
        .route(
            "/documents/{key}/file",
            get(documents::serve_publication_file),
        )
        .route(
            "/documents/{key}/pdf",
            get(documents::serve_publication_file),
        )
        .route(
            "/documents/{key}/arxiv-pdf",
            post(external::import_url_pdf),
        )
        .route("/documents/{key}/sections/{page}", get(documents::get_section))
        .route(
            "/documents/{key}/resource",
            get(documents::get_epub_resource),
        )
        .route(
            "/documents/{key}/location",
            get(documents::get_location).put(documents::put_location),
        )
        .route("/documents/{key}/pages", get(documents::list_pages))
        .route(
            "/documents/{key}/pages/{page}",
            get(documents::get_page).put(documents::put_page),
        )
        .route(
            "/documents/{key}/pages/{page}/translated-page",
            post(translate::translated_page_post),
        )
        .route(
            "/documents/{key}/pages/{page}/paragraphs",
            get(documents::document_paragraphs),
        )
        .route(
            "/documents/{key}/pages/{page}/translation-preview",
            get(documents::translation_preview),
        )
        .route(
            "/documents/{key}/pages/{page}/translated-render",
            get(translate::translated_page_render),
        )
        .route("/documents/{key}/layout", get(documents::layout_status))
        .route("/documents/{key}/ocr", post(ocr_routes::document_ocr))
        .route(
            "/documents/{key}/translation-qa",
            get(translate::translation_qa),
        )
        .route(
            "/documents/{key}/translated-pdf",
            get(translate::translated_pdf_get).post(translate::translated_pdf_post),
        )
        .route("/documents/{key}/job", get(documents::document_job_get))
        .route(
            "/documents/{key}/retranslate",
            post(translate::retranslate_document),
        )
        .route(
            "/documents/{key}/translation/resume",
            post(translate::resume_translation),
        )
        .route(
            "/documents/{key}/job/cancel",
            post(translate::cancel_document_job),
        )
        .route(
            "/documents/{key}/citations",
            get(documents::document_citations),
        )
        .route(
            "/documents/{key}/comparison-experiment-job",
            get(documents::comparison_experiment_job_get)
                .post(documents::comparison_experiment_job_start)
                .delete(documents::comparison_experiment_job_cancel),
        )
        .route("/documents-meta", get(documents::documents_meta_list))
        .route("/trash/empty", post(documents::trash_empty))
        .route("/tags", get(documents::tags_list))
        .route(
            "/categories",
            get(documents::categories_list).post(documents::categories_upsert),
        )
        .route("/category/{name}", delete(documents::category_delete))
        .route("/search", get(documents::fulltext_search))
        // ---- Reading / Calendar / Annotations / Glossary / Flashcards / Reproduction / Ideas / Graph ----
        .route("/readings/{key}", get(reading::get_reading))
        .route("/readings/{key}/{kind}", put(reading::put_reading))
        .route("/calendar", get(reading::get_calendar))
        .route(
            "/annotations/{key}",
            get(reading::list_annotations).post(reading::create_annotation),
        )
        .route(
            "/annotations/{key}/export",
            get(reading::export_annotations),
        )
        .route(
            "/annotation/{id}",
            patch(reading::patch_annotation).delete(reading::delete_annotation),
        )
        .route(
            "/glossary",
            get(reading::glossary_get)
                .put(reading::glossary_put)
                .delete(reading::glossary_delete),
        )
        .route("/glossary/import", post(reading::glossary_put))
        .route("/flashcards", get(reading::flashcards_get))
        .route("/flashcards/review", post(reading::flashcards_review))
        .route("/flashcards/export", get(reading::flashcards_get))
        .route("/reproduction/{key}", get(reading::reproduction_get))
        .route("/reproduction/{key}/analyze", post(reading::reproduction_analyze))
        .route("/reproduction/{key}/task", patch(reading::reproduction_patch))
        .route(
            "/reproduction/repo-checks",
            post(reading::reproduction_repo_checks),
        )
        .route(
            "/ideas",
            get(reading::ideas_list).post(reading::ideas_create),
        )
        .route(
            "/idea/{id}",
            patch(reading::idea_patch).delete(reading::idea_delete),
        )
        .route(
            "/idea-canvas",
            get(reading::idea_canvas_get).put(reading::idea_canvas_put),
        )
        // ---- AI / Chat / Workflows / Vision OCR / Voice Studio ----
        .route("/ai/status", get(ai::ai_status))
        .route(
            "/ai/settings",
            get(ai::ai_settings_get).put(ai::ai_settings_put),
        )
        .route("/ai/test", post(ai::ai_test))
        .route("/ai/models", post(ai::ai_models))
        .route(
            "/ai/workbuddy/login",
            get(ai::workbuddy_login_get)
                .post(ai::workbuddy_login_post)
                .delete(ai::workbuddy_login_delete),
        )
        .route("/ai/chat", post(ai::ai_chat_sse))
        .route("/ai/harness/chat", post(ai::ai_chat_sse))
        .route("/ai/harness/approve", post(ai::ai_harness_approve))
        .route("/ai/harness/undo", post(ai::ai_harness_undo))
        .route("/ai/harness/sessions", get(ai::harness_sessions))
        .route(
            "/ai/harness/session",
            get(ai::harness_session_get).delete(ai::harness_session_get),
        )
        .route("/ai/library-chat", post(ai::ai_chat_sse))
        .route("/ai/latex-chat", post(ai::ai_chat_sse))
        .route("/ai/latex-edit", post(ai::ai_latex_edit))
        .route("/ai/latex-fix", post(ai::ai_latex_fix))
        .route("/ai/latex-autofix", post(latex_ext::latex_ai_autofix))
        .route(
            "/ai/latex-settings",
            get(ai::ai_latex_settings_get).put(ai::ai_latex_settings_put),
        )
        .route(
            "/ai/workflows",
            get(ai::ai_workflows_get).put(ai::ai_workflows_put),
        )
        .route("/ai/presentation-theme", post(ai::ai_chat_sse))
        .route("/ai/presentation-plan", post(ai::ai_presentation_plan))
        .route(
            "/ai/presentation-compare-plan",
            post(ai::ai_presentation_compare_plan),
        )
        .route("/ai/ocr-region", post(translate::ocr_region))
        .route("/ai/podcast-script", post(ai::ai_podcast_script))
        .route("/ai/generate", post(ai::ai_generate_reading))
        .route("/ai/paper-page", post(ai::ai_paper_page))
        .route(
            "/voice-studio/voices",
            get(voice_zotero::voice_studio_voices),
        )
        .route(
            "/voice-studio/speech",
            post(voice_zotero::voice_studio_speech),
        )
        .route(
            "/voice-studio/recordings",
            post(voice_zotero::voice_studio_recording),
        )
        // ---- openSkydive (Verbatim ThinkFlowLab/openSkydive v0.3.1 + openJiuwen CUA Engine) ----
        .route("/skydive/status", get(skydive::skydive_status))
        .route("/skydive/doctor", get(skydive::skydive_doctor))
        .route("/skydive/apps", get(skydive::skydive_apps))
        .route(
            "/skydive/sessions/start",
            post(skydive::skydive_session_start),
        )
        .route(
            "/skydive/sessions/active",
            get(skydive::skydive_session_active),
        )
        .route(
            "/skydive/sessions/{id}/follow-up",
            post(skydive::skydive_session_follow_up),
        )
        .route(
            "/skydive/sessions/{id}/pause",
            post(skydive::skydive_session_pause),
        )
        .route(
            "/skydive/sessions/{id}/resume",
            post(skydive::skydive_session_resume),
        )
        .route(
            "/skydive/sessions/{id}/confirm",
            post(skydive::skydive_session_confirm),
        )
        .route(
            "/skydive/sessions/{id}/stop",
            post(skydive::skydive_session_stop),
        )
        .route(
            "/skydive/notes",
            get(skydive::skydive_notes_get)
                .post(skydive::skydive_notes_add)
                .delete(skydive::skydive_notes_delete),
        )
        .route(
            "/skydive/history",
            get(skydive::skydive_history_get).delete(skydive::skydive_history_clear),
        )
        .route(
            "/skydive/open-settings",
            post(skydive::skydive_open_settings),
        )
        .route("/skydive/stt/status", get(skydive::skydive_stt_status))
        .route("/skydive/stt", post(skydive::skydive_stt_transcribe))
        // ---- LaTeX Studio (Full Pure Rust SyncTeX, Realtime SSE, Snapshots, Git, Import/Cite) ----
        .route(
            "/latex/projects",
            get(latex::list_projects).post(latex::create_project),
        )
        .route("/latex/projects/import-url", post(latex_ext::import_url))
        .route(
            "/latex/projects/{id}",
            get(latex::get_project)
                .patch(latex::patch_project)
                .delete(latex::delete_project),
        )
        .route(
            "/latex/projects/{id}/duplicate",
            post(latex_ext::duplicate_project),
        )
        .route("/latex/projects/{id}/tree", get(latex::get_tree))
        .route("/latex/projects/{id}/index", get(latex::get_index))
        .route(
            "/latex/projects/{id}/file",
            get(latex::get_file)
                .put(latex::put_file)
                .delete(latex::delete_file),
        )
        .route(
            "/latex/projects/{id}/asset",
            get(latex::get_asset).post(latex_ext::upload_asset),
        )
        .route("/latex/projects/{id}/file-ops", post(latex::file_ops))
        .route(
            "/latex/projects/{id}/import-zip",
            post(latex_ext::import_zip),
        )
        .route("/latex/projects/{id}/export-zip", get(latex::export_zip))
        .route(
            "/latex/projects/{id}/cite-library",
            post(latex_ext::cite_library),
        )
        .route("/latex/toolchains", get(latex::toolchains))
        .route("/lee/runtime", get(translate::lee_runtime_status))
        .route("/runtime/selfcheck", get(runtime_selfcheck::selfcheck_get))
        .route(
            "/runtime/selfcheck/recheck",
            post(runtime_selfcheck::selfcheck_recheck),
        )
        .route(
            "/runtime/selfcheck/repair",
            post(runtime_selfcheck::selfcheck_repair),
        )
        .route(
            "/latex/realtime/runtime",
            get(latex_ext::realtime_runtime).post(latex_ext::realtime_runtime),
        )
        .route(
            "/latex/projects/{id}/realtime",
            post(latex_ext::realtime_stream),
        )
        .route(
            "/latex/projects/{id}/realtime/edit",
            post(latex_ext::realtime_edit),
        )
        .route(
            "/latex/projects/{id}/builds",
            get(latex::list_builds).post(latex::start_build),
        )
        .route("/latex/builds/{id}", get(latex::get_build))
        .route(
            "/latex/builds/{id}/synctex/forward",
            get(latex_ext::synctex_forward),
        )
        .route(
            "/latex/builds/{id}/synctex/reverse",
            get(latex_ext::synctex_reverse),
        )
        .route(
            "/latex/builds/{id}/{action}",
            get(latex::build_action).post(latex::build_action),
        )
        .route(
            "/latex/projects/{id}/snapshots",
            get(latex::list_snapshots).post(latex::create_snapshot),
        )
        .route(
            "/latex/snapshots/{id}",
            get(latex_ext::snapshot_get)
                .post(latex_ext::snapshot_restore)
                .delete(latex_ext::snapshot_delete),
        )
        .route(
            "/latex/snapshots/{id}/diff",
            get(latex_ext::snapshot_diff),
        )
        .route("/latex/projects/{id}/git/status", get(latex::git_status))
        .route("/latex/projects/{id}/git/init", post(latex_ext::git_init))
        .route(
            "/latex/projects/{id}/git/commit",
            post(latex_ext::git_commit),
        )
        .route(
            "/latex/projects/{id}/git/remote",
            post(latex_ext::git_remote),
        )
        .route("/latex/projects/{id}/git/sync", post(latex_ext::git_sync))
        // ---- ReadX Lab (ResearchBot Agent Loop, SSH Compute, Schedules & Full CRUD) ----
        .route("/autoresearch/hardware", get(researchbot::autoresearch_hardware))
        .route("/researchbot/state", get(researchbot::get_state))
        .route("/researchbot/events", get(researchbot::events_sse))
        .route(
            "/researchbot/bots",
            get(researchbot::bots_get).post(researchbot::bots_post),
        )
        .route(
            "/researchbot/bots/{id}",
            patch(researchbot::bot_patch).delete(researchbot::bot_delete),
        )
        .route("/researchbot/bots/{id}/stop", post(researchbot::bot_stop))
        .route("/researchbot/groups", post(researchbot::groups_post))
        .route(
            "/researchbot/groups/preflight",
            post(researchbot_ext::group_preflight),
        )
        .route(
            "/researchbot/groups/{id}",
            patch(researchbot::group_patch).delete(researchbot::group_delete),
        )
        .route(
            "/researchbot/groups/{id}/todos",
            post(researchbot_ext::group_todos),
        )
        .route(
            "/researchbot/groups/{id}/goal",
            post(researchbot_ext::group_goal),
        )
        .route(
            "/researchbot/groups/{id}/worktrees",
            get(researchbot_lab::group_worktrees_v2),
        )
        .route("/researchbot/groups/{id}/diff", get(researchbot_lab::group_diff_v2))
        .route(
            "/researchbot/groups/{id}/artifact",
            get(researchbot_ext::group_artifact),
        )
        .route(
            "/researchbot/groups/{id}/runs",
            get(researchbot_lab::group_runs_v2),
        )
        .route(
            "/researchbot/groups/{id}/manuscript",
            get(researchbot_lab::group_manuscript_v2),
        )
        .route(
            "/researchbot/groups/{id}/pipeline",
            post(researchbot_lab::group_pipeline_v2),
        )
        .route(
            "/researchbot/groups/{id}/terminal",
            post(researchbot::group_terminal),
        )
        .route(
            "/researchbot/groups/{id}/manuscript/import-latex",
            post(researchbot_ext::group_manuscript_import_latex),
        )
        .route(
            "/researchbot/compute-nodes",
            get(researchbot::compute_nodes_get).post(researchbot_ext::compute_nodes_save),
        )
        .route(
            "/researchbot/compute-nodes/{id}",
            delete(researchbot_ext::compute_nodes_delete),
        )
        .route(
            "/researchbot/compute-nodes/{id}/probe",
            post(researchbot_ext::compute_node_probe),
        )
        .route("/researchbot/sections", post(researchbot_ext::sections_save))
        .route(
            "/researchbot/sections/{id}",
            patch(researchbot_ext::sections_save).delete(researchbot_ext::sections_delete),
        )
        .route(
            "/researchbot/messages",
            get(researchbot::messages_get).post(researchbot::messages_post),
        )
        .route(
            "/researchbot/messages/search",
            get(researchbot_ext::messages_search),
        )
        .route(
            "/researchbot/messages/{id}/reaction",
            post(researchbot_ext::message_reaction),
        )
        .route(
            "/researchbot/messages/{id}/widgets/{widgetId}",
            post(researchbot_lab::answer_widget),
        )
        .route("/researchbot/parts/new", post(researchbot_ext::parts_new))
        .route("/researchbot/works", post(researchbot_lab::works_create_v2))
        .route(
            "/researchbot/works/{workId}/action",
            post(researchbot_lab::works_action_v2),
        )
        .route(
            "/researchbot/providers",
            get(researchbot::providers_get).post(researchbot_ext::providers_save),
        )
        .route(
            "/researchbot/providers/models",
            post(researchbot_ext::providers_models),
        )
        .route(
            "/researchbot/providers/sync-global",
            post(researchbot_ext::providers_sync_global),
        )
        .route(
            "/researchbot/providers/{id}",
            delete(researchbot_ext::providers_delete),
        )
        .route(
            "/researchbot/providers/test",
            post(researchbot_ext::providers_test),
        )
        .route(
            "/researchbot/memories",
            get(researchbot::memories_get).put(researchbot_ext::memories_put),
        )
        .route(
            "/researchbot/memories/{id}",
            patch(researchbot_ext::memory_patch),
        )
        .route(
            "/researchbot/memories/snapshots/{id}/restore",
            post(researchbot_ext::memory_snapshot_restore),
        )
        .route(
            "/researchbot/schedules",
            post(researchbot_ext::schedules_save),
        )
        .route(
            "/researchbot/schedules/{id}",
            delete(researchbot_ext::schedules_delete),
        )
        .route("/researchbot/secrets", post(researchbot_ext::secrets_save))
        .route(
            "/researchbot/secrets/{name}",
            delete(researchbot_ext::secrets_delete),
        )
        .route("/researchbot/usage", get(researchbot::usage_get))
        .route("/researchbot/prefs", put(researchbot::prefs_put))
        .route("/researchbot/files", get(researchbot::files_list))
        .route("/researchbot/files/read", get(researchbot::files_read))
        .route("/researchbot/files/write", post(researchbot::files_write))
        .route(
            "/researchbot/files/mkdir",
            post(researchbot_ext::files_mkdir),
        )
        .route(
            "/researchbot/files/rename",
            post(researchbot_ext::files_rename),
        )
        .route(
            "/researchbot/files/delete",
            post(researchbot_ext::files_delete),
        )
        .route(
            "/researchbot/skills",
            get(researchbot_skills::skills_list_handler),
        )
        .route(
            "/researchbot/skills/read",
            get(researchbot_skills::skills_read_handler),
        )
        .route(
            "/researchbot/skills/install",
            post(researchbot_skills::skills_install_handler),
        )
        .route(
            "/researchbot/skills/toggle",
            post(researchbot_skills::skills_toggle_handler),
        )
        .route(
            "/researchbot/skills/assign",
            post(researchbot_skills::skills_assign_handler),
        )
        .route(
            "/researchbot/skills/auto-assign",
            post(researchbot_skills::skills_auto_assign_handler),
        )
        .route(
            "/researchbot/skills/uninstall",
            post(researchbot_skills::skills_uninstall_handler),
        )
        .route(
            "/researchbot/skills/lock",
            get(researchbot_skills::skills_lock_get_handler),
        )
        .route(
            "/researchbot/skills/lock/verify",
            post(researchbot_skills::skills_lock_verify_handler),
        )
        .route(
            "/researchbot/context-budget",
            get(crate::agent_tools::context_budget_get),
        )
        .route(
            "/researchbot/groups/{id}/task-owner",
            get(crate::channel_coord::group_task_owner_get)
                .put(crate::channel_coord::group_task_owner_put),
        )
        .route(
            "/researchbot/mailbox",
            get(crate::channel_coord::mailbox_list_get),
        )
        .route(
            "/researchbot/providers/detect",
            get(crate::acp_driver::providers_detect_get),
        )
        .route(
            "/researchbot/acp/run",
            post(crate::acp_driver::acp_run_post),
        )
        .route(
            "/researchbot/agent-data/tables",
            get(crate::agent_data::agent_data_tables_get),
        )
        .route(
            "/researchbot/agent-data/query",
            post(crate::agent_data::agent_data_query_post),
        )
        .route(
            "/researchbot/agent-data/exec",
            post(crate::agent_data::agent_data_exec_post),
        )
        .route(
            "/researchbot/agent-data/tables/{name}",
            delete(crate::agent_data::agent_data_table_delete),
        )
        .route(
            "/researchbot/presets/research-team",
            post(researchbot_skills::seed_research_team_handler),
        )
        .route(
            "/researchbot/compaction/status",
            get(crate::compaction::compaction_status_get),
        )
        .route(
            "/researchbot/compaction/trigger",
            post(crate::compaction::compaction_trigger_post),
        )
        .route(
            "/researchbot/memory-review/status",
            get(crate::memory_review::memory_review_status_get),
        )
        .route(
            "/researchbot/memory-review/run",
            post(crate::memory_review::memory_review_run_post),
        )
        .route(
            "/researchbot/finish-check",
            post(crate::finish_check::finish_check_post),
        )
        .route(
            "/researchbot/attention-queue",
            get(crate::attention_side::attention_queue_get),
        )
        .route(
            "/researchbot/side-question",
            post(crate::attention_side::side_question_post),
        )
        .route(
            "/researchbot/automation/status",
            get(crate::automation::automation_status_get),
        )
        .route(
            "/researchbot/bots/{id}/automation",
            put(crate::automation::automation_bot_toggle_put),
        )
        .route(
            "/researchbot/automation/attention",
            get(crate::automation::automation_attention_get),
        )
        .route(
            "/researchbot/automation/bots/{id}/message",
            post(crate::automation::automation_bot_message_post),
        )
        .route(
            "/researchbot/recovery/status",
            get(crate::boot_recovery::recovery_status_get),
        )
        .route(
            "/themes",
            get(crate::themes::themes_list_get),
        )
        // ---- Mail (学校邮箱 / 网易 / Google Gmail / Outlook / 自定义 IMAP+SMTP) ----
        .route("/mail/presets", get(mail_routes::presets_get))
        .route(
            "/mail/accounts",
            get(mail_routes::accounts_list).post(mail_routes::accounts_create),
        )
        .route("/mail/accounts/test", post(mail_routes::accounts_test))
        .route(
            "/mail/accounts/{id}",
            put(mail_routes::accounts_update).delete(mail_routes::accounts_delete),
        )
        .route("/mail/accounts/{id}/sync", post(mail_routes::accounts_sync))
        .route("/mail/messages", get(mail_routes::messages_list))
        .route(
            "/mail/messages/{id}",
            get(mail_routes::messages_get)
                .patch(mail_routes::messages_patch)
                .delete(mail_routes::messages_delete),
        )
        .route("/mail/messages/{id}/insights", get(mail_routes::message_insights_get))
        .route(
            "/mail/messages/{id}/attachments/{idx}",
            get(mail_routes::message_attachment_get),
        )
        .route(
            "/mail/messages/{id}/import-library",
            post(mail_routes::message_import_library_post),
        )
        .route(
            "/mail/messages/{id}/to-workbench",
            post(mail_routes::message_to_workbench_post),
        )
        .route("/mail/send", post(mail_routes::send_message))
        // ---- Research Workbench Sync & Personal Butler Agent (灵枢) ----
        .route(
            "/workbench/state",
            get(crate::personal_agent::workbench_state_get)
                .put(crate::personal_agent::workbench_state_put),
        )
        .route(
            "/workbench/todos",
            post(crate::personal_agent::workbench_todos_post),
        )
        .route(
            "/workbench/promote-idea",
            post(crate::personal_agent::workbench_promote_idea_post),
        )
        .route(
            "/personal-agent/config",
            get(crate::personal_agent::personal_agent_config_get)
                .put(crate::personal_agent::personal_agent_config_put),
        )
        .route(
            "/personal-agent/notifications",
            get(crate::personal_agent::notifications_list_get),
        )
        .route(
            "/personal-agent/notifications/ack",
            post(crate::personal_agent::notifications_ack_post),
        )
        .route(
            "/personal-agent/triage-now",
            post(crate::personal_agent::personal_agent_triage_now_post),
        )
        .route("/desktop/wake", post(crate::personal_agent::desktop_wake_post))
        .route("/desktop/quit", post(crate::personal_agent::desktop_quit_post))
        .route("/github/feed", get(crate::routes::github_feed::github_feed_get))
        .route("/github/readme", get(crate::routes::github_feed::github_readme_get))
        .route(
            "/github/readme/translate",
            post(crate::routes::github_feed_ext::github_readme_translate_post),
        )
        .route(
            "/github/digest",
            post(crate::routes::github_feed_ext::github_digest_post),
        )
        .route(
            "/github/prefs",
            get(crate::routes::github_feed_ext::github_prefs_get)
                .put(crate::routes::github_feed_ext::github_prefs_put),
        )
        .route(
            "/github/similar",
            get(crate::routes::github_feed_ext::github_similar_get),
        )
        .route(
            "/github/social",
            get(crate::routes::github_feed_ext::github_social_get),
        )
        .route(
            "/github/star",
            put(crate::routes::github_feed_ext::github_star_put)
                .delete(crate::routes::github_feed_ext::github_star_delete),
        )
        .route(
            "/github/follow",
            put(crate::routes::github_feed_ext::github_follow_put)
                .delete(crate::routes::github_feed_ext::github_follow_delete),
        )
        .route(
            "/github/health",
            get(crate::routes::github_feed_ext::github_health_get),
        )
        .route(
            "/github/saved",
            get(crate::routes::github_feed::github_saved_get)
                .put(crate::routes::github_feed::github_saved_put),
        )
        .route(
            "/github/auth",
            get(crate::routes::github_feed::github_auth_get)
                .put(crate::routes::github_feed::github_auth_put)
                .delete(crate::routes::github_feed::github_auth_delete),
        )
        .route("/github/user", get(crate::routes::github_feed::github_user_repos_get))
        .route("/github/starred", get(crate::routes::github_feed::github_starred_get))
        // ---- Features #1-#12: Reader Intelligence, Matrix, Spotlight, Workflows, Automation, Offline AI ----
        .route(
            "/documents/{key}/references-index",
            get(reader_intelligence::document_references_index),
        )
        .route(
            "/documents/{key}/region-preview",
            get(reader_intelligence::document_region_preview),
        )
        .route(
            "/documents/{key}/math-index",
            get(reader_intelligence::document_math_index),
        )
        .route(
            "/documents/{key}/math-derive",
            post(reader_intelligence::document_math_derive),
        )
        .route(
            "/evidence-matrix",
            get(reader_intelligence::evidence_matrix_list),
        )
        .route(
            "/evidence-matrix/{id}",
            delete(reader_intelligence::evidence_matrix_delete),
        )
        .route(
            "/evidence-matrix/extract",
            post(reader_intelligence::evidence_matrix_extract),
        )
        .route(
            "/evidence-matrix/export-latex",
            post(reader_intelligence::evidence_matrix_export_latex),
        )
        .route(
            "/search/spotlight",
            get(reader_intelligence::spotlight_search),
        )
        .route(
            "/desktop/snip-analyze",
            post(research_workflows::desktop_snip_analyze),
        )
        .route(
            "/capture/smart-url",
            post(research_workflows::capture_smart_url),
        )
        .route(
            "/documents/{key}/paper-to-code",
            post(research_workflows::document_paper_to_code),
        )
        .route(
            "/latex/projects/{id}/simulate-review",
            post(research_workflows::latex_simulate_review),
        )
        .route(
            "/rebuttal/generate",
            post(research_workflows::rebuttal_generate),
        )
        .route(
            "/workbench/weekly-report",
            post(research_workflows::workbench_weekly_report),
        )
        .route(
            "/automation/rules",
            get(automation_ecosystem::automation_rules_get)
                .put(automation_ecosystem::automation_rules_put),
        )
        .route(
            "/automation/rules/run",
            post(automation_ecosystem::automation_rules_run),
        )
        .route(
            "/notifications/webhooks",
            get(automation_ecosystem::webhooks_get).put(automation_ecosystem::webhooks_put),
        )
        .route(
            "/notifications/webhooks/test",
            post(automation_ecosystem::webhooks_test),
        )
        .route(
            "/ai/local-models/probe",
            get(automation_ecosystem::ai_local_models_probe),
        )
        .route(
            "/ai/offline-mode",
            get(automation_ecosystem::ai_offline_mode_get)
                .put(automation_ecosystem::ai_offline_mode_put),
        )
        .fallback(api_not_found)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_bearer,
        ));

    Router::new()
        .route("/healthz", get(meta::healthz))
        .route(
            "/v1/calendar/subscribe.ics",
            get(automation_ecosystem::calendar_subscribe_ics),
        )
        .nest("/v1", api_v1)
        .fallback(any(serve_static))
        .layer(DefaultBodyLimit::max(256 * 1024 * 1024))
        .layer(middleware::from_fn(gzip_response_middleware))
        .layer(middleware::from_fn(security_headers_and_cors))
        .with_state(state)
}

fn is_compressible_content_type(ct: &str) -> bool {
    let media = ct.split(';').next().unwrap_or("").trim();
    if media.eq_ignore_ascii_case("text/event-stream") {
        return false;
    }
    media.starts_with("text/")
        || media.eq_ignore_ascii_case("application/json")
        || media.eq_ignore_ascii_case("application/javascript")
        || media.eq_ignore_ascii_case("application/wasm")
        || media.eq_ignore_ascii_case("image/svg+xml")
        || media.eq_ignore_ascii_case("application/xml")
}

async fn gzip_response_middleware(req: Request<Body>, next: middleware::Next) -> Response {
    let accepts_gzip = req.method() != Method::HEAD
        && req
            .headers()
            .get(header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_ascii_lowercase().contains("gzip"))
            .unwrap_or(false);

    let resp = next.run(req).await;
    if !accepts_gzip || resp.status() != StatusCode::OK {
        return resp;
    }
    if resp.headers().contains_key(header::CONTENT_ENCODING)
        || resp.headers().contains_key(header::CONTENT_RANGE)
    {
        return resp;
    }
    let compressible = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(is_compressible_content_type)
        .unwrap_or(false);
    if !compressible {
        return resp;
    }
    if let Some(len) = resp
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
    {
        if len < 1024 || len > 64 * 1024 * 1024 {
            return resp;
        }
    }

    let (mut parts, body) = resp.into_parts();
    let Ok(raw) = axum::body::to_bytes(body, 64 * 1024 * 1024).await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "failed to buffer response").into_response();
    };
    if raw.len() < 1024 {
        return Response::from_parts(parts, Body::from(raw));
    }

    let mut encoder = GzEncoder::new(Vec::with_capacity(raw.len() / 3), Compression::fast());
    if encoder.write_all(&raw).is_ok() {
        if let Ok(compressed) = encoder.finish() {
            if compressed.len() < raw.len() {
                parts
                    .headers
                    .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
                parts
                    .headers
                    .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
                if let Ok(val) = HeaderValue::from_str(&compressed.len().to_string()) {
                    parts.headers.insert(header::CONTENT_LENGTH, val);
                }
                return Response::from_parts(parts, Body::from(compressed));
            }
        }
    }
    Response::from_parts(parts, Body::from(raw))
}

async fn api_not_found() -> impl IntoResponse {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "未知接口路径" })))
}

fn content_type_for_path(path: &Path) -> String {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8".into(),
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8".into(),
        Some("css") => "text/css; charset=utf-8".into(),
        Some("json") | Some("map") => "application/json; charset=utf-8".into(),
        Some("svg") => "image/svg+xml".into(),
        Some("wasm") => "application/wasm".into(),
        Some("png") => "image/png".into(),
        Some("jpg") | Some("jpeg") => "image/jpeg".into(),
        Some("webp") => "image/webp".into(),
        Some("gif") => "image/gif".into(),
        Some("ico") => "image/x-icon".into(),
        Some("woff2") => "font/woff2".into(),
        Some("woff") => "font/woff".into(),
        Some("ttf") => "font/ttf".into(),
        Some("pdf") => "application/pdf".into(),
        _ => mime_guess::from_path(path)
            .first_or_octet_stream()
            .as_ref()
            .to_string(),
    }
}

fn safe_join_static(root: &Path, uri_path: &str) -> Option<PathBuf> {
    let trimmed = uri_path.trim_start_matches('/');
    let mut out = root.to_path_buf();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

fn etag_matches(req_headers: &HeaderMap, etag: &str) -> bool {
    let Some(inm) = req_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let trimmed = inm.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|tag| tag.trim() == etag)
}

fn cache_control_for_static_path(path: &Path) -> &'static str {
    let is_index = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case("index.html"))
        .unwrap_or(false);
    if is_index {
        return "no-cache";
    }
    let normalized = path.to_string_lossy().replace('\\', "/");
    if normalized.contains("/assets/") {
        return "public, max-age=31536000, immutable";
    }
    if normalized.contains("/fonts/")
        || normalized.contains("/logos/")
        || normalized.contains("/conference-logos/")
    {
        return "public, max-age=86400";
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("wasm" | "svg" | "png" | "jpg" | "jpeg" | "webp" | "gif" | "ico" | "woff2" | "woff" | "ttf") => {
            "public, max-age=86400"
        }
        _ => "no-cache",
    }
}

async fn serve_static(State(state): State<Arc<AppState>>, req: Request<Body>) -> Response {
    let uri_path = req.uri().path();
    if uri_path.starts_with("/v1/") || uri_path == "/v1" {
        return api_not_found().await.into_response();
    }

    let Some(ref static_dir) = state.cfg.static_dir else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "前端静态资源目录未配置" })),
        )
            .into_response();
    };

    let candidate = if uri_path == "/" || uri_path.is_empty() {
        Some(static_dir.join("index.html"))
    } else {
        safe_join_static(static_dir, uri_path)
    };

    if let Some(path) = candidate {
        if tokio::fs::metadata(&path)
            .await
            .map(|m| m.is_file())
            .unwrap_or(false)
        {
            return read_static_file(&path, req.headers()).await;
        }
    }

    let last_seg = uri_path.rsplit('/').next().unwrap_or("");
    if last_seg.contains('.') && !last_seg.ends_with(".html") {
        return (StatusCode::NOT_FOUND, "Not Found").into_response();
    }

    let index_path = static_dir.join("index.html");
    if tokio::fs::metadata(&index_path)
        .await
        .map(|m| m.is_file())
        .unwrap_or(false)
    {
        return read_static_file(&index_path, req.headers()).await;
    }

    (StatusCode::NOT_FOUND, "index.html not found").into_response()
}

async fn read_static_file(path: &Path, req_headers: &HeaderMap) -> Response {
    let Ok(meta) = tokio::fs::metadata(path).await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "failed to read static asset").into_response();
    };
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = format!("W/\"{}-{}\"", meta.len(), mtime_secs);
    let cache_control = cache_control_for_static_path(path);

    if etag_matches(req_headers, &etag) {
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::NOT_MODIFIED;
        if let Ok(val) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(header::ETAG, val);
        }
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
        return resp;
    }

    match tokio::fs::read(path).await {
        Ok(bytes) => {
            let ct = content_type_for_path(path);
            let len = bytes.len();
            let mut resp = Response::new(Body::from(bytes));
            *resp.status_mut() = StatusCode::OK;
            if let Ok(val) = HeaderValue::from_str(&ct) {
                resp.headers_mut().insert(header::CONTENT_TYPE, val);
            }
            if let Ok(val) = HeaderValue::from_str(&etag) {
                resp.headers_mut().insert(header::ETAG, val);
            }
            if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
                resp.headers_mut().insert(header::CONTENT_LENGTH, val);
            }
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
            resp
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "failed to read static asset").into_response(),
    }
}

/// 在本机回环地址 <port> 启动纯 Rust ReadX 后端服务与后台定时调度器。
pub async fn start_server(
    cfg: ServerConfig,
    port: u16,
) -> anyhow::Result<(SocketAddr, Arc<AppState>, tokio::task::JoinHandle<()>)> {
    let state = AppState::open(cfg)?;
    researchbot_skills::ensure_initial_bot_skill_assignments(&state);
    personal_agent::ensure_personal_agent_bot(&state);
    let _ = boot_recovery::run_boot_recovery(&state);
    boot_recovery::spawn_retention_pruner(state.clone());
    memory_review::spawn_memory_review_idle_watcher(state.clone());
    researchbot_ext::spawn_schedule_runner(state.clone());
    personal_agent::spawn_personal_agent_daemon(state.clone());
    let router = build_router(state.clone());
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, router).await {
            tracing::error!("readx-server stopped with error: {err}");
        }
    });
    Ok((addr, state, handle))
}
