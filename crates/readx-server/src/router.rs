//! ReadX `/v1` API 路由按领域拆分注册，供 `lib.rs::build_router` 统一装配与挂接中间件。

use crate::routes::{
    ai, automation_ecosystem, citation_graph, cua, documents, experiment_logs, external, latex,
    latex_citations, latex_ext, mail as mail_routes, mcp_server, meta, ocr as ocr_routes,
    reader_intelligence, reading, rebuttal_workbench, reproduction, research_workflows,
    researchbot, researchbot_ext, researchbot_lab, researchbot_market, researchbot_mcp,
    researchbot_skills, skydive, translate, voice_zotero,
};
use crate::state::AppState;
use axum::routing::{delete, get, patch, post, put};
use axum::Router;
use std::sync::Arc;

/// 汇总全部 `/v1` 业务路由（保持原有路径与 HTTP 方法 100% 一致）。
pub fn build_api_v1_router() -> Router<Arc<AppState>> {
    Router::new()
        .merge(meta_and_external_routes())
        .merge(library_and_reading_routes())
        .merge(ai_and_media_routes())
        .merge(cua_routes())
        .merge(skydive_routes())
        .merge(latex_routes())
        .merge(researchbot_routes())
        .merge(mail_and_butler_routes())
        .merge(intelligence_and_workflows_routes())
}

/// Meta / Stats / Processing / Render / Sync / Shares / Discovery / Scholar / Zotero / Book Sources
fn meta_and_external_routes() -> Router<Arc<AppState>> {
    Router::new()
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
        .route("/research/conference-template", get(meta::conference_template))
        .route("/trends", get(meta::trends))
        .route("/duplicates", get(meta::duplicates))
        .route("/citations", get(meta::citations_export))
        .route("/citations/preview", get(meta::citations_preview))
        .route("/citations/graph", post(citation_graph::build_citation_graph))
        .route(
            "/citations/graph/import",
            post(citation_graph::import_missing_citation),
        )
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
}

/// Documents / Pages / Translation Pipeline / QA / Reading / Calendar / Annotations / Glossary / Flashcards / Reproduction / Ideas
fn library_and_reading_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/documents", get(documents::list_documents))
        .route("/documents/open-local", post(documents::open_local_documents))
        .route("/documents/markdown/new", post(documents::create_markdown_document))
        .route("/document-jobs", get(documents::document_jobs))
        .route("/import", post(documents::import_legacy))
        .route("/import/files", post(documents::upload_publications))
        .route("/import/local", post(documents::import_local_paths))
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
        .route(
            "/documents/{key}",
            get(documents::get_document).patch(documents::patch_document),
        )
        .route("/documents/{key}/status", patch(documents::patch_status))
        .route(
            "/documents/{key}/meta",
            patch(documents::document_meta_patch),
        )
        .route(
            "/documents/{key}/markdown",
            get(documents::markdown_document_get).put(documents::markdown_document_put),
        )
        .route(
            "/documents/{key}/markdown/export-pdf",
            post(documents::markdown_export_pdf),
        )
        .route("/documents/{key}/pdf-info", get(documents::document_pdf_info))
        .route("/documents/{key}/pdf-edit", post(documents::document_pdf_edit))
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
        // ---- Reading / Calendar / Annotations / Glossary / Flashcards / Reproduction / Ideas ----
        .route("/readings/{key}", get(reading::get_reading))
        .route("/readings/{key}/heartbeat", post(reading::record_reading_heartbeat))
        .route("/readings/{key}/{kind}", put(reading::put_reading))
        .route("/calendar", get(reading::get_calendar))
        .route(
            "/calendar/goals",
            get(reading::get_reading_goals).put(reading::put_reading_goals),
        )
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
        .route("/flashcards/export", get(reading::flashcards_export))
        .route("/reproduction/{key}", get(reading::reproduction_get))
        .route("/reproduction/{key}/analyze", post(reading::reproduction_analyze))
        .route("/reproduction/{key}/task", patch(reading::reproduction_patch))
        .route(
            "/reproduction/{key}/pipeline",
            get(reproduction::pipeline_get).put(reproduction::pipeline_save),
        )
        .route("/reproduction/{key}/scan", post(reproduction::pipeline_scan))
        .route("/reproduction/{key}/deploy", post(reproduction::pipeline_deploy))
        .route("/reproduction/{key}/run-demo", post(reproduction::pipeline_run_demo))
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
}

/// AI / Chat / Workflows / Vision OCR / Voice Studio
fn ai_and_media_routes() -> Router<Arc<AppState>> {
    Router::new()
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
            get(ai::harness_session_get).delete(ai::harness_session_delete),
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
}

/// GitHub `trycua/cua` (`cua-driver`) 桌面科研感知与无焦点后台操控路由
fn cua_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/cua/status", get(cua::cua_status))
        .route("/cua/doctor", get(cua::cua_doctor))
        .route("/cua/install", post(cua::cua_install))
        .route("/cua/stop", post(cua::cua_stop))
        .route("/cua/windows", get(cua::cua_windows))
        .route("/cua/apps", get(cua::cua_apps))
        .route("/cua/capture-research", post(cua::cua_capture_research))
        .route("/cua/call", post(cua::cua_call))
        .route("/cua/captures/{name}", get(cua::cua_capture_image))
}

async fn guard_skydive_disabled(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let enabled = std::env::var("READX_ENABLE_SKYDIVE")
        .ok()
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"));
    if !enabled {
        return axum::response::IntoResponse::into_response((
            axum::http::StatusCode::FORBIDDEN,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": "安全限制：openSkydive 功能已在当前版本屏蔽。"
            })),
        ));
    }
    next.run(req).await
}

fn skydive_routes() -> Router<Arc<AppState>> {
    Router::new()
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
        .route_layer(axum::middleware::from_fn(guard_skydive_disabled))
}

/// LaTeX Studio & Runtime Selfcheck
fn latex_routes() -> Router<Arc<AppState>> {
    Router::new()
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
        .route(
            "/latex/projects/{id}/citations/audit",
            post(latex_citations::citations_audit),
        )
        .route(
            "/latex/projects/{id}/citations/autofill",
            post(latex_citations::citations_autofill),
        )
        .route(
            "/latex/projects/{id}/rebuttal",
            get(rebuttal_workbench::rebuttal_get).put(rebuttal_workbench::rebuttal_put),
        )
        .route(
            "/latex/projects/{id}/rebuttal/parse",
            post(rebuttal_workbench::rebuttal_parse),
        )
        .route(
            "/latex/projects/{id}/rebuttal/dispatch-lab",
            post(rebuttal_workbench::rebuttal_dispatch_lab),
        )
        .route(
            "/latex/projects/{id}/rebuttal/export-tex",
            post(rebuttal_workbench::rebuttal_export_tex),
        )
        .route("/latex/toolchains", get(latex::toolchains))
        .route("/lee/runtime", get(translate::lee_runtime_status))
        .route("/runtime/selfcheck", get(crate::runtime_selfcheck::selfcheck_get))
        .route(
            "/runtime/selfcheck/recheck",
            post(crate::runtime_selfcheck::selfcheck_recheck),
        )
        .route(
            "/runtime/selfcheck/repair",
            post(crate::runtime_selfcheck::selfcheck_repair),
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
}

/// ReadX Lab (ResearchBot Agent Loop, SSH Compute, Schedules, Skills, MCP, ACP & Themes)
fn researchbot_routes() -> Router<Arc<AppState>> {
    Router::new()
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
            "/researchbot/groups/{id}/experiments/push-latex",
            post(researchbot_lab::experiments_push_latex_v2),
        )
        .route(
            "/researchbot/groups/{id}/dispatch-paper",
            post(researchbot_lab::dispatch_paper_to_group_v2),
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
            "/researchbot/compute-nodes/ssh-config",
            get(researchbot_ext::compute_nodes_ssh_config),
        )
        .route(
            "/researchbot/compute-nodes/probe-all",
            post(researchbot_ext::compute_nodes_probe_all),
        )
        .route(
            "/researchbot/compute-nodes/{id}",
            delete(researchbot_ext::compute_nodes_delete),
        )
        .route(
            "/researchbot/compute-nodes/{id}/probe",
            post(researchbot_ext::compute_node_probe),
        )
        .route(
            "/researchbot/compute-nodes/{id}/exec",
            post(researchbot_ext::compute_node_exec),
        )
        .route(
            "/researchbot/compute-nodes/{id}/files",
            get(researchbot_ext::compute_node_files),
        )
        .route(
            "/researchbot/compute-nodes/{id}/file",
            get(researchbot_ext::compute_node_read_file),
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
            "/researchbot/messages/{id}",
            patch(researchbot::messages_edit),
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
            "/researchbot/skills/github/search",
            get(researchbot_market::skills_github_search_handler),
        )
        .route(
            "/researchbot/skills/github/inspect",
            post(researchbot_market::skills_github_inspect_handler),
        )
        .route(
            "/researchbot/skills/github/download",
            post(researchbot_market::skills_github_download_handler),
        )
        .route(
            "/mcp",
            post(mcp_server::mcp_jsonrpc_endpoint),
        )
        .route(
            "/mcp/client-config",
            get(mcp_server::mcp_client_config_get),
        )
        .route(
            "/researchbot/mcp/market",
            get(researchbot_market::mcp_market_handler),
        )
        .route(
            "/researchbot/mcp/servers",
            get(researchbot_mcp::mcp_servers_list).post(researchbot_mcp::mcp_servers_save),
        )
        .route(
            "/researchbot/mcp/servers/{id}",
            delete(researchbot_mcp::mcp_server_delete),
        )
        .route(
            "/researchbot/mcp/servers/{id}/toggle",
            post(researchbot_mcp::mcp_server_toggle),
        )
        .route(
            "/researchbot/mcp/servers/{id}/sync",
            post(researchbot_mcp::mcp_server_sync),
        )
        .route(
            "/researchbot/mcp/servers/{id}/call",
            post(researchbot_mcp::mcp_server_call),
        )
        .route(
            "/researchbot/mcp/servers/{id}/resources",
            get(researchbot_mcp::mcp_server_resources_list),
        )
        .route(
            "/researchbot/mcp/servers/{id}/resources/read",
            post(researchbot_mcp::mcp_server_resource_read),
        )
        .route(
            "/researchbot/context-budget",
            get(crate::agent_tools::context_budget_get),
        )
        .route(
            "/agent/actions",
            get(crate::readx_actions::agent_actions_list_handler),
        )
        .route(
            "/agent/actions/execute",
            post(crate::readx_actions::agent_actions_execute_handler),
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
            "/office/live-preview",
            post(crate::office_preview::office_live_preview_post),
        )
        .route(
            "/office/live-preview/open",
            post(crate::office_preview::office_live_preview_open_post),
        )
        .route("/themes", get(crate::themes::themes_list_get))
}

/// Mail (IMAP+SMTP) + Research Workbench / Personal Butler (灵枢) + GitHub Feed
fn mail_and_butler_routes() -> Router<Arc<AppState>> {
    Router::new()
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
            "/workbench/experiment-logs",
            get(experiment_logs::experiment_logs_list)
                .post(experiment_logs::experiment_logs_create),
        )
        .route(
            "/workbench/experiment-logs/sync-ssh",
            post(experiment_logs::experiment_logs_sync_ssh),
        )
        .route(
            "/workbench/experiment-logs/export.xlsx",
            get(crate::xlsx_engine::experiment_logs_export_xlsx_get),
        )
        .route(
            "/xlsx/parse",
            post(crate::xlsx_engine::xlsx_parse_post),
        )
        .route(
            "/library/search/rebuild-cjk",
            post(crate::search_index::rebuild_cjk_index_post),
        )
        .route(
            "/workbench/experiment-logs/assets/{file}",
            get(experiment_logs::experiment_logs_asset_get),
        )
        .route(
            "/workbench/experiment-logs/{id}",
            get(experiment_logs::experiment_logs_get)
                .put(experiment_logs::experiment_logs_update)
                .delete(experiment_logs::experiment_logs_delete),
        )
        .route(
            "/workbench/experiment-logs/{id}/assets",
            post(experiment_logs::experiment_logs_asset_upload),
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
        .route("/github/inspect", get(crate::routes::github_feed_pro::github_inspect_get))
        .route("/github/file", get(crate::routes::github_feed_pro::github_file_get))
        .route(
            "/github/library-match",
            post(crate::routes::github_feed_pro::github_library_match_post),
        )
        .route("/github/for-you", get(crate::routes::github_feed_pro::github_for_you_get))
        .route(
            "/github/state",
            get(crate::routes::github_feed_pro::github_pro_state_get)
                .put(crate::routes::github_feed_pro::github_pro_state_put),
        )
        .route(
            "/github/compare-ai",
            post(crate::routes::github_feed_pro::github_compare_ai_post),
        )
}

/// Features #1-#12: Reader Intelligence, Matrix, Spotlight, Workflows, Automation, Offline AI
fn intelligence_and_workflows_routes() -> Router<Arc<AppState>> {
    Router::new()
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
            "/workbench/weekly-report/mail-draft",
            post(research_workflows::workbench_weekly_mail_draft),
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
}
