//! ReadX 全量 Agent 可执行动作目录（Action Catalog）与进程内统一执行器。
//!
//! 设计目标：
//! 1. **100% 覆盖 ReadX 全部业务操作**：内置覆盖书库/书架合集、精读批注/术语/闪卡/灵感画布/复现、智能阅读/证据矩阵/公式推导、
//!    LaTeX Studio 编译与审稿、学术检索/Zotero/电子书源、研究工作台/GitHub 刷刷、邮箱收发、ReadX Lab/Skills/MCP、
//!    openSkydive 桌面操控、自动化规则/同步/共享/主题与设置的 130+ 结构化动作定义，同时支持按任意 `/v1/*` 路径直调。
//! 2. **零重复业务逻辑**：通过 `tower::ServiceExt::oneshot` 在进程内直调 `crate::router::build_api_v1_router()`，
//!    与前端界面调用完全相同的后端 handler、SQLite 持久化与校验逻辑。
//! 3. **安全护栏与实时界面联动**：拦截路径穿越、自递归、阻塞型 SSE 流及退出进程接口；破坏性/外发动作需 `confirm: true`；
//!    写操作成功后自动广播 `library.updated` / `workbench.updated` / `ideas.updated` / `mail.synced` 等 SSE 事件刷新前端界面。

use crate::state::AppState;
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, Method, Request, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use tower::ServiceExt as _;

const MAX_ACTION_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_ACTION_OUTPUT_CHARS: usize = 16_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadxActionSpec {
    pub id: &'static str,
    pub domain: &'static str,
    pub title: &'static str,
    pub aliases: &'static [&'static str],
    pub method: &'static str,
    pub path: &'static str,
    pub risk: &'static str, // "read" | "write" | "destructive"
    pub summary: &'static str,
    pub params_hint: &'static str,
}

#[allow(clippy::too_many_arguments)]
const fn act(
    id: &'static str,
    domain: &'static str,
    title: &'static str,
    aliases: &'static [&'static str],
    method: &'static str,
    path: &'static str,
    risk: &'static str,
    summary: &'static str,
    params_hint: &'static str,
) -> ReadxActionSpec {
    ReadxActionSpec {
        id,
        domain,
        title,
        aliases,
        method,
        path,
        risk,
        summary,
        params_hint,
    }
}

/// ReadX 全部可执行操作目录（静态缓存，零重复分配）。
pub fn all_readx_actions() -> &'static [ReadxActionSpec] {
    static CATALOG: OnceLock<Vec<ReadxActionSpec>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        vec![
            // ==================== 1. Library（书库 / 书架合集 / 标签 / 导入 / 翻译 / 回收站） ====================
            act(
                "library.categories.list",
                "library",
                "列出所有书架/合集/分类",
                &["书架", "合集", "分类", "文件夹", "分组", "shelf", "collection", "category", "bookshelf"],
                "GET",
                "/categories",
                "read",
                "获取 ReadX 书库中已创建的全部书架/合集分类列表（id、name、color、order）。",
                "无参数",
            ),
            act(
                "library.categories.upsert",
                "library",
                "创建或更新书架/合集/分类",
                &["创建书架", "新建书架", "书架", "合集", "新建合集", "分类", "分组", "shelf", "collection", "category"],
                "POST",
                "/categories",
                "write",
                "在 ReadX 书库中创建新的书架/合集分类，或更新已有书架的颜色与排序。",
                r#"body: {"name": "CBCT重建", "color": "blue", "order": 0}（color 可选 slate/blue/emerald/amber/rose/violet）"#,
            ),
            act(
                "library.categories.delete",
                "library",
                "删除书架/合集/分类",
                &["删除书架", "移除合集", "删除分类", "shelf", "collection", "category"],
                "DELETE",
                "/category/{name}",
                "destructive",
                "按名称删除一个书架/合集分类（不会删除论文文件本身）。",
                r#"pathParams: {"name": "书架名称"}, confirm: true"#,
            ),
            act(
                "library.documents.list",
                "library",
                "列出书库全部文献",
                &["书库", "论文列表", "文献列表", "documents", "papers", "library"],
                "GET",
                "/documents",
                "read",
                "列出书库中全部论文及基础元数据（key、标题、作者、年份、会议、阅读状态等）。",
                "query 可选: status, category, tag, q",
            ),
            act(
                "library.documents.get",
                "library",
                "查看单篇文献详情",
                &["论文详情", "文献信息", "document", "paper"],
                "GET",
                "/documents/{key}",
                "read",
                "获取指定论文的完整元数据、路径、状态、翻译与页数信息。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "library.documents.update",
                "library",
                "修改论文书目信息（作者、年份、标题、译名、会议/期刊、DOI、URL）",
                &["修改作者", "修改年份", "修改标题", "编辑论文", "更新元数据", "补全信息", "作者", "年份", "期刊", "会议", "DOI", "译名", "authors", "year", "title", "venue", "doi", "metadata"],
                "PATCH",
                "/documents/{key}",
                "write",
                "更新单篇论文的标题（title）、中文译名（translatedTitle）、作者列表（authors，支持字符串数组或逗号分隔字符串）、发表年份（year）、会议/期刊（venue）、DOI（doi）、链接（url）与阅读状态（status）。",
                r#"pathParams: {"key": "论文key"}, body: {"authors": ["Yulun Wu", "Haodong Li"], "year": 2026, "venue": "ECCV", "title": "...", "translatedTitle": "...", "doi": "..."}（按需传要修改的字段）"#,
            ),
            act(
                "library.documents.meta.list",
                "library",
                "列出全部论文的书架/标签/收藏元数据",
                &["书架映射", "论文书架", "论文合集", "标签", "收藏", "meta", "categories", "tags"],
                "GET",
                "/documents-meta",
                "read",
                "获取每篇论文所属的书架列表（categories）、标签（tags）、收藏（favorite）与回收站标记（deleted）。",
                "无参数",
            ),
            act(
                "library.documents.meta.patch",
                "library",
                "更新论文所属书架/合集、标签、收藏或软删除",
                &["加入书架", "放入书架", "移入合集", "归类", "书架", "合集", "分类", "打标签", "收藏", "移入回收站", "categories", "tags", "favorite"],
                "PATCH",
                "/documents/{key}/meta",
                "write",
                "把论文加入/移出书架（categories 数组）、设置标签（tags 数组）、星标收藏（favorite）或移入/恢复回收站（deleted）。",
                r#"pathParams: {"key": "论文key"}, body: {"categories": ["CBCT重建"], "tags": ["3D", "扩散模型"], "favorite": true, "deleted": false}（按需传字段；修改 categories/tags 前建议先读 library.documents.meta.list 合并已有项）"#,
            ),
            act(
                "library.documents.status.patch",
                "library",
                "修改论文阅读状态",
                &["阅读状态", "待读", "在读", "已读", "精读", "queue", "reading", "done"],
                "PATCH",
                "/documents/{key}/status",
                "write",
                "更新单篇论文的阅读状态（queue / reading / done / archived / trash）。",
                r#"pathParams: {"key": "论文key"}, body: {"status": "reading"}"#,
            ),
            act(
                "library.tags.list",
                "library",
                "列出书库全部标签",
                &["标签列表", "tags", "tag"],
                "GET",
                "/tags",
                "read",
                "汇总书库所有论文中已使用的全部标签。",
                "无参数",
            ),
            act(
                "library.search",
                "library",
                "全文检索书库论文",
                &["搜索论文", "查文献", "全文检索", "search"],
                "GET",
                "/search",
                "read",
                "在书库标题、作者、摘要与正文页中全文检索。",
                r#"query: {"q": "关键词"}"#,
            ),
            act(
                "library.import.local",
                "library",
                "从本机文件或文件夹导入 PDF / EPUB / Markdown 文档",
                &["本地导入论文", "导入本地论文", "导入本地PDF", "本地文件夹导入", "import local", "local pdf", "epub", "markdown"],
                "POST",
                "/import/local",
                "write",
                "从本机单个/多个 .pdf / .epub / .md 文件路径或文件夹扫描导入文档到 ReadX 文献库，支持 ~/ 路径展开与自动加入书架/标签。",
                r#"body: {"path": "~/Downloads/paper.pdf", "paths": ["..."], "recursive": false, "categories": ["可选书架名"], "tags": ["可选标签"], "favorite": false}"#,
            ),
            act(
                "library.documents.open_local",
                "library",
                "打开本地 Markdown / PDF 文档进入编辑器",
                &["打开本地文档", "打开Markdown", "打开PDF", "open local", "md editor", "pdf editor"],
                "POST",
                "/documents/open-local",
                "write",
                "直接打开本机 .md / .markdown / .pdf / .epub 文件并绑定原磁盘路径（sourcePath），支持原地编辑保存回写。",
                r#"body: {"path": "~/Notes/idea.md"} 或 {"paths": ["..."]}"#,
            ),
            act(
                "library.markdown.create",
                "library",
                "新建 Markdown 文档",
                &["新建Markdown", "创建笔记", "新建文档", "new markdown", "create md"],
                "POST",
                "/documents/markdown/new",
                "write",
                "在 ReadX 中新建一篇 Markdown 文档（可选绑定本地磁盘 savePath）。",
                r##"body: {"title": "实验记录", "content": "# 实验记录\n\n...", "savePath": "可选本地.md路径"}"##,
            ),
            act(
                "library.markdown.get",
                "library",
                "读取 Markdown 文档源码",
                &["读取Markdown", "查看Markdown源码", "read markdown"],
                "GET",
                "/documents/{key}/markdown",
                "read",
                "读取指定 Markdown / 文本类文档的完整源码与关联本地路径。",
                r#"pathParams: {"key": "文档key"}"#,
            ),
            act(
                "library.markdown.save",
                "library",
                "保存 Markdown 文档源码并写回本地文件",
                &["保存Markdown", "编辑Markdown", "修改笔记", "save markdown"],
                "PUT",
                "/documents/{key}/markdown",
                "write",
                "保存修改后的 Markdown 源码至书库并同步写回关联的本地 .md 文件，自动更新标题目录与全文检索索引。",
                r##"pathParams: {"key": "文档key"}, body: {"content": "# 标题\n...", "title": "可选标题", "saveAsPath": "可选另存路径"}"##,
            ),
            act(
                "library.pdf.edit",
                "library",
                "编辑 PDF 页面结构、文字覆盖、高亮标记与元数据",
                &["编辑PDF", "旋转PDF页面", "删除PDF页", "PDF改字", "PDF批注固化", "edit pdf"],
                "POST",
                "/documents/{key}/pdf-edit",
                "write",
                "对 PDF 执行页面旋转/重排/删页/插空白页、白底遮盖改字框、文本框、高亮框与文档属性编辑（支持原地保存回写或另存副本）。",
                r#"pathParams: {"key": "文档key"}, body: {"rotations": {"1": 90}, "deletePages": [], "textBoxes": [{"page": 1, "rect": [0.1, 0.1, 0.5, 0.18], "text": "新文字", "whiteout": true}], "saveAsCopy": false}"#,
            ),
            act(
                "library.import.url",
                "library",
                "通过 arXiv ID 或 PDF 链接导入论文",
                &["导入论文", "下载论文", "arXiv", "import", "pdf"],
                "POST",
                "/import/url",
                "write",
                "通过 arXiv ID（如 2401.12345）或公开 PDF URL 下载并导入到 ReadX 书库。",
                r#"body: {"url": "https://arxiv.org/pdf/2401.12345.pdf", "title": "可选标题"}"#,
            ),
            act(
                "library.import.search",
                "library",
                "在线搜索可导入文献",
                &["在线搜论文", "arXiv搜索", "import search"],
                "GET",
                "/import/search",
                "read",
                "在线检索 arXiv / 外部书源论文。",
                r#"query: {"q": "关键词"}"#,
            ),
            act(
                "library.documents.pages.list",
                "library",
                "列出论文全部页面",
                &["页面列表", "页数", "pages"],
                "GET",
                "/documents/{key}/pages",
                "read",
                "查看论文已解析的全部页码与文本摘要。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "library.documents.page.get",
                "library",
                "读取论文指定页原文",
                &["读论文", "页面内容", "原文", "page"],
                "GET",
                "/documents/{key}/pages/{page}",
                "read",
                "获取论文指定页码的提取文本内容。",
                r#"pathParams: {"key": "论文key", "page": "1"}"#,
            ),
            act(
                "library.documents.paragraphs",
                "library",
                "获取论文指定页段落与双语译文",
                &["段落", "双语", "译文", "paragraphs"],
                "GET",
                "/documents/{key}/pages/{page}/paragraphs",
                "read",
                "读取论文某页分段后的原文与已缓存中文译文。",
                r#"pathParams: {"key": "论文key", "page": "1"}"#,
            ),
            act(
                "library.documents.citations",
                "library",
                "提取单篇论文引文与参考文献",
                &["引文", "参考文献", "citations", "references"],
                "GET",
                "/documents/{key}/citations",
                "read",
                "提取指定论文中的引文信息。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "library.documents.retranslate",
                "library",
                "启动或重新翻译整篇论文",
                &["翻译论文", "重新翻译", "双语PDF", "retranslate", "translate"],
                "POST",
                "/documents/{key}/retranslate",
                "write",
                "触发对指定论文的全文翻译与 Typst 双语排版流水线。",
                r#"pathParams: {"key": "论文key"}, body: {"force": false}"#,
            ),
            act(
                "library.documents.translation.resume",
                "library",
                "继续/恢复中断的论文翻译",
                &["继续翻译", "恢复翻译", "resume"],
                "POST",
                "/documents/{key}/translation/resume",
                "write",
                "从断点恢复指定论文未完成的翻译任务。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "library.documents.translation.cancel",
                "library",
                "取消正在进行的论文翻译任务",
                &["取消翻译", "停止翻译", "cancel job"],
                "POST",
                "/documents/{key}/job/cancel",
                "write",
                "停止指定论文当前正在运行的翻译/处理任务。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "library.documents.translation_qa",
                "library",
                "查看论文翻译质量审计报告",
                &["翻译质检", "翻译质量", "translation qa"],
                "GET",
                "/documents/{key}/translation-qa",
                "read",
                "检查指定论文翻译的完整度、公式保护与排版质量指标。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "library.documents.ocr",
                "library",
                "对扫描版论文执行 OCR 识别",
                &["OCR", "文字识别", "扫描PDF"],
                "POST",
                "/documents/{key}/ocr",
                "write",
                "对指定 PDF 论文执行 OCR 文本提取。",
                r#"pathParams: {"key": "论文key"}, body: {}"#,
            ),
            act(
                "library.jobs.list",
                "library",
                "查看后台翻译与文档处理任务列表",
                &["翻译进度", "任务列表", "jobs"],
                "GET",
                "/document-jobs",
                "read",
                "查看当前全部论文翻译、布局解析与处理任务状态。",
                "无参数",
            ),
            act(
                "library.duplicates",
                "library",
                "检测书库重复论文",
                &["查重", "重复论文", "去重", "duplicates"],
                "GET",
                "/duplicates",
                "read",
                "按 DOI / 标题相似度检测书库中的重复文献。",
                "无参数",
            ),
            act(
                "library.trends",
                "library",
                "查看书库文献年份与方向统计趋势",
                &["趋势", "统计", "书库分析", "trends"],
                "GET",
                "/trends",
                "read",
                "统计书库文献按年份、会议与主题的分布趋势。",
                "无参数",
            ),
            act(
                "library.citations.export",
                "library",
                "批量导出文献引用（BibTeX / RIS / APA）",
                &["导出引用", "BibTeX", "RIS", "APA", "citations"],
                "GET",
                "/citations",
                "read",
                "导出书库或指定论文的 BibTeX/RIS/APA/GB-T 参考文献。",
                r#"query 可选: {"format": "bibtex", "keys": "key1,key2"}"#,
            ),
            act(
                "library.export.markdown_vault",
                "library",
                "导出书库 Markdown 知识库压缩包",
                &["导出Markdown", "Obsidian", "vault"],
                "GET",
                "/export/markdown-vault",
                "read",
                "将书库笔记与文献元数据打包导出为 Markdown Vault。",
                "无参数",
            ),
            act(
                "library.trash.empty",
                "library",
                "清空回收站并彻底删除文献",
                &["清空回收站", "彻底删除", "trash"],
                "POST",
                "/trash/empty",
                "destructive",
                "永久删除回收站中的文献记录与本地文件（不可恢复）。",
                r#"confirm: true"#,
            ),

            // ==================== 2. Reading（精读笔记 / 批注 / 术语 / 闪卡 / 灵感画布 / 复现） ====================
            act(
                "reading.notes.get",
                "reading",
                "读取论文精读笔记与阅读记录",
                &["精读笔记", "笔记", "读后感", "reading notes"],
                "GET",
                "/readings/{key}",
                "read",
                "获取指定论文的结构化精读笔记、要点与摘要。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "reading.notes.put",
                "reading",
                "保存或更新论文精读笔记",
                &["写笔记", "保存笔记", "更新精读", "reading"],
                "PUT",
                "/readings/{key}/{kind}",
                "write",
                "写入论文的精读笔记（kind 如 summary / notes / critique / takeaways）。",
                r#"pathParams: {"key": "论文key", "kind": "notes"}, body: {"content": "..."}"#,
            ),
            act(
                "reading.location.get",
                "reading",
                "查看论文当前阅读进度",
                &["阅读进度", "页码", "location"],
                "GET",
                "/documents/{key}/location",
                "read",
                "读取指定论文上次停留的页码与阅读位置。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "reading.location.put",
                "reading",
                "更新论文阅读进度位置",
                &["保存进度", "跳转页码", "location"],
                "PUT",
                "/documents/{key}/location",
                "write",
                "更新指定论文的当前阅读页码/进度。",
                r#"pathParams: {"key": "论文key"}, body: {"page": 5, "progress": 0.45}"#,
            ),
            act(
                "reading.calendar.get",
                "reading",
                "查看阅读日历与每日记录",
                &["阅读日历", "打卡", "calendar"],
                "GET",
                "/calendar",
                "read",
                "获取每日论文阅读与笔记活动热力图数据。",
                "无参数",
            ),
            act(
                "reading.annotations.list",
                "reading",
                "列出指定论文的全部高亮与批注",
                &["批注", "高亮", "划线", "annotations"],
                "GET",
                "/annotations/{key}",
                "read",
                "获取指定论文的所有批注与高亮条目。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "reading.annotations.create",
                "reading",
                "为论文新增高亮批注",
                &["添加批注", "写批注", "高亮", "annotation"],
                "POST",
                "/annotations/{key}",
                "write",
                "在指定论文的指定页新增一条批注或高亮笔记。",
                r#"pathParams: {"key": "论文key"}, body: {"page": 1, "quote": "原文摘录", "note": "批注想法", "color": "amber"}"#,
            ),
            act(
                "reading.annotations.patch",
                "reading",
                "修改已有批注内容或颜色",
                &["修改批注", "编辑批注", "annotation"],
                "PATCH",
                "/annotation/{id}",
                "write",
                "更新已有批注的文字、颜色或标签。",
                r#"pathParams: {"id": "批注id"}, body: {"note": "新批注", "color": "blue"}"#,
            ),
            act(
                "reading.annotations.delete",
                "reading",
                "删除单条批注",
                &["删除批注", "annotation"],
                "DELETE",
                "/annotation/{id}",
                "destructive",
                "删除指定 ID 的批注记录。",
                r#"pathParams: {"id": "批注id"}, confirm: true"#,
            ),
            act(
                "reading.annotations.export",
                "reading",
                "导出论文全部批注为 Markdown",
                &["导出批注", "annotations export"],
                "GET",
                "/annotations/{key}/export",
                "read",
                "导出指定论文的所有高亮与批注。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "reading.glossary.get",
                "reading",
                "查看专业术语词典",
                &["术语表", "词典", "翻译术语", "glossary"],
                "GET",
                "/glossary",
                "read",
                "获取书库共享的专业术语中英对照词典（用于翻译一致性）。",
                "无参数",
            ),
            act(
                "reading.glossary.put",
                "reading",
                "添加或更新专业术语条目",
                &["添加术语", "术语表", "词汇表", "glossary"],
                "PUT",
                "/glossary",
                "write",
                "新增或更新翻译术语词典条目（源词 -> 译词）。",
                r#"body: {"source": "Cone-Beam CT", "target": "锥束CT", "note": "医学影像缩写"}"#,
            ),
            act(
                "reading.glossary.delete",
                "reading",
                "删除专业术语条目",
                &["删除术语", "glossary"],
                "DELETE",
                "/glossary",
                "destructive",
                "从术语词典中删除指定术语。",
                r#"query: {"source": "术语原文"}, confirm: true"#,
            ),
            act(
                "reading.flashcards.list",
                "reading",
                "列出间隔重复复习闪卡",
                &["闪卡", "记忆卡", "复习", "flashcards"],
                "GET",
                "/flashcards",
                "read",
                "查看全部或待复习的学术闪卡列表。",
                "query 可选: key, dueOnly",
            ),
            act(
                "reading.flashcards.review",
                "reading",
                "提交闪卡复习评分（SM-2 间隔重复）",
                &["复习闪卡", "打卡闪卡", "flashcards review"],
                "POST",
                "/flashcards/review",
                "write",
                "提交某张闪卡的回忆质量评分并更新下次复习时间。",
                r#"body: {"id": "闪卡id", "quality": 4}"#,
            ),
            act(
                "reading.reproduction.get",
                "reading",
                "查看论文代码复现清单与状态",
                &["复现", "代码复现", "reproduction"],
                "GET",
                "/reproduction/{key}",
                "read",
                "获取论文的复现任务清单、仓库链接与完成进度。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "reading.reproduction.analyze",
                "reading",
                "AI 分析论文并生成代码复现计划",
                &["复现分析", "生成复现步骤", "reproduction analyze"],
                "POST",
                "/reproduction/{key}/analyze",
                "write",
                "自动提取论文超参、数据集与复现步骤清单。",
                r#"pathParams: {"key": "论文key"}, body: {}"#,
            ),
            act(
                "reading.reproduction.patch",
                "reading",
                "更新论文复现子任务状态",
                &["更新复现任务", "reproduction task"],
                "PATCH",
                "/reproduction/{key}/task",
                "write",
                "勾选或修改某项论文复现子任务的状态与备注。",
                r#"pathParams: {"key": "论文key"}, body: {"taskId": "...", "done": true}"#,
            ),
            act(
                "reading.ideas.list",
                "reading",
                "列出全部科研灵感卡片",
                &["灵感", "想法", "idea", "ideas"],
                "GET",
                "/ideas",
                "read",
                "获取全部已记录的科研灵感/课题想法列表。",
                "无参数",
            ),
            act(
                "reading.ideas.create",
                "reading",
                "创建新的科研灵感卡片",
                &["新增灵感", "记录想法", "新建idea", "idea"],
                "POST",
                "/ideas",
                "write",
                "记录一条新的科研想法（可关联论文 key 与标签）。",
                r#"body: {"title": "想法标题", "content": "具体思路与假设", "tags": ["CBCT"]}"#,
            ),
            act(
                "reading.ideas.patch",
                "reading",
                "编辑已有科研灵感卡片",
                &["编辑灵感", "更新想法", "idea"],
                "PATCH",
                "/idea/{id}",
                "write",
                "更新灵感卡片的标题、内容、状态或标签。",
                r#"pathParams: {"id": "灵感id"}, body: {"title": "...", "content": "..."}"#,
            ),
            act(
                "reading.ideas.delete",
                "reading",
                "删除科研灵感卡片",
                &["删除灵感", "删除想法", "idea"],
                "DELETE",
                "/idea/{id}",
                "destructive",
                "删除指定 ID 的灵感卡片。",
                r#"pathParams: {"id": "灵感id"}, confirm: true"#,
            ),
            act(
                "reading.canvas.get",
                "reading",
                "读取灵感空间画布（节点与连线）",
                &["空间画布", "白板", "灵感画布", "canvas"],
                "GET",
                "/idea-canvas",
                "read",
                "获取空间画布中的全部节点、便利贴与连线关系。",
                "无参数",
            ),
            act(
                "reading.canvas.put",
                "reading",
                "保存灵感空间画布数据",
                &["更新画布", "保存白板", "canvas"],
                "PUT",
                "/idea-canvas",
                "write",
                "写入完整的空间画布节点与连线 JSON。",
                r#"body: {"nodes": [...], "edges": [...]}"#,
            ),

            // ==================== 3. Intelligence（智能阅读 / 公式推导 / 证据矩阵 / Spotlight / 论文转代码） ====================
            act(
                "intelligence.references_index",
                "intelligence",
                "解析论文参考文献与图表交叉引用索引",
                &["参考文献索引", "交叉引用", "references index"],
                "GET",
                "/documents/{key}/references-index",
                "read",
                "构建论文内 [1]..[n] 参考文献条目、图表与章节锚点索引。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "intelligence.math_index",
                "intelligence",
                "提取论文数学公式索引",
                &["数学公式", "公式列表", "math index"],
                "GET",
                "/documents/{key}/math-index",
                "read",
                "提取论文中的核心数学公式与所在页码。",
                r#"pathParams: {"key": "论文key"}"#,
            ),
            act(
                "intelligence.math_derive",
                "intelligence",
                "AI 逐步推导论文数学公式",
                &["公式推导", "推导", "math derive"],
                "POST",
                "/documents/{key}/math-derive",
                "write",
                "对论文中指定公式进行符号定义解释与逐步推导。",
                r#"pathParams: {"key": "论文key"}, body: {"formula": "LaTeX公式", "page": 3}"#,
            ),
            act(
                "intelligence.evidence_matrix.list",
                "intelligence",
                "列出多论文证据对比矩阵",
                &["证据矩阵", "论文对比表", "文献综述表", "evidence matrix"],
                "GET",
                "/evidence-matrix",
                "read",
                "获取已构建的多论文方法/数据集/指标对比矩阵。",
                "无参数",
            ),
            act(
                "intelligence.evidence_matrix.extract",
                "intelligence",
                "从多篇论文自动抽取证据对比矩阵",
                &["生成对比表", "抽取证据矩阵", "evidence matrix"],
                "POST",
                "/evidence-matrix/extract",
                "write",
                "让 AI 从指定多篇论文中抽取结构化对比维度并存入证据矩阵。",
                r#"body: {"documentKeys": ["key1", "key2"], "columns": ["方法", "数据集", "PSNR", "局限"]}"#,
            ),
            act(
                "intelligence.evidence_matrix.export_latex",
                "intelligence",
                "将证据对比矩阵导出为 LaTeX 表格",
                &["导出LaTeX表格", "对比表LaTeX", "evidence matrix latex"],
                "POST",
                "/evidence-matrix/export-latex",
                "read",
                "把指定证据矩阵渲染为可直接放入论文的 booktabs LaTeX 表格。",
                r#"body: {"id": "矩阵id"}"#,
            ),
            act(
                "intelligence.evidence_matrix.delete",
                "intelligence",
                "删除证据对比矩阵",
                &["删除证据矩阵", "evidence matrix"],
                "DELETE",
                "/evidence-matrix/{id}",
                "destructive",
                "删除指定 ID 的证据矩阵。",
                r#"pathParams: {"id": "矩阵id"}, confirm: true"#,
            ),
            act(
                "intelligence.spotlight.search",
                "intelligence",
                "全局 Spotlight 跨模块秒搜",
                &["全局搜索", "Spotlight", "跨模块搜索"],
                "GET",
                "/search/spotlight",
                "read",
                "一次性跨文献、批注、灵感、LaTeX 工程与工作台待办进行聚合搜索。",
                r#"query: {"q": "关键词"}"#,
            ),
            act(
                "intelligence.paper_to_code",
                "intelligence",
                "论文方法一键转复现代码骨架",
                &["论文转代码", "复现代码", "paper to code"],
                "POST",
                "/documents/{key}/paper-to-code",
                "write",
                "根据论文算法描述生成可运行的 PyTorch/Python 复现代码骨架。",
                r#"pathParams: {"key": "论文key"}, body: {"framework": "pytorch"}"#,
            ),
            act(
                "intelligence.smart_url_capture",
                "intelligence",
                "智能识别链接并抓取入库/摘要",
                &["智能抓取", "剪藏", "网页收藏", "smart url"],
                "POST",
                "/capture/smart-url",
                "write",
                "自动识别 arXiv / OpenReview / DOI / GitHub / 网页链接并生成结构化卡片。",
                r#"body: {"url": "https://..."}"#,
            ),
            act(
                "intelligence.presentation_plan",
                "intelligence",
                "为论文生成组会 PPT 汇报大纲",
                &["做PPT", "幻灯片", "组会汇报", "presentation"],
                "POST",
                "/ai/presentation-plan",
                "write",
                "依据论文内容规划结构化组会 PPT 幻灯片大纲。",
                r#"body: {"documentKey": "论文key", "slideCount": 10}"#,
            ),
            act(
                "intelligence.podcast_script",
                "intelligence",
                "为论文生成学术播客讲稿",
                &["播客", "语音讲稿", "podcast"],
                "POST",
                "/ai/podcast-script",
                "write",
                "将指定论文转换为轻松易懂的双人对话学术播客稿。",
                r#"body: {"documentKey": "论文key"}"#,
            ),

            // ==================== 4. LaTeX Studio（写作 / 编译 / 快照 / Git / 模拟审稿 / Rebuttal） ====================
            act(
                "latex.projects.list",
                "latex",
                "列出全部 LaTeX 论文工程",
                &["LaTeX工程", "论文写作", "latex projects"],
                "GET",
                "/latex/projects",
                "read",
                "列出本地所有 LaTeX 写作工程及编译状态。",
                "无参数",
            ),
            act(
                "latex.projects.create",
                "latex",
                "新建 LaTeX 论文工程",
                &["新建LaTeX", "创建论文工程", "latex create"],
                "POST",
                "/latex/projects",
                "write",
                "创建一个新的 LaTeX 写作工程（支持会议模板）。",
                r#"body: {"title": "工程名", "template": "ieee"}"#,
            ),
            act(
                "latex.projects.get",
                "latex",
                "查看 LaTeX 工程详情",
                &["LaTeX详情", "latex project"],
                "GET",
                "/latex/projects/{id}",
                "read",
                "获取指定 LaTeX 工程配置、主文件与构建信息。",
                r#"pathParams: {"id": "工程id"}"#,
            ),
            act(
                "latex.projects.delete",
                "latex",
                "删除 LaTeX 论文工程",
                &["删除LaTeX工程", "latex delete"],
                "DELETE",
                "/latex/projects/{id}",
                "destructive",
                "永久删除指定 LaTeX 工程及其目录。",
                r#"pathParams: {"id": "工程id"}, confirm: true"#,
            ),
            act(
                "latex.files.tree",
                "latex",
                "查看 LaTeX 工程目录树",
                &["LaTeX文件树", "工程目录", "latex tree"],
                "GET",
                "/latex/projects/{id}/tree",
                "read",
                "列出 LaTeX 工程内全部 .tex / .bib / 图片文件。",
                r#"pathParams: {"id": "工程id"}"#,
            ),
            act(
                "latex.files.get",
                "latex",
                "读取 LaTeX 工程内的文件内容",
                &["读tex", "读LaTeX文件", "latex file"],
                "GET",
                "/latex/projects/{id}/file",
                "read",
                "读取 LaTeX 工程中指定相对路径文件内容。",
                r#"pathParams: {"id": "工程id"}, query: {"path": "main.tex"}"#,
            ),
            act(
                "latex.files.put",
                "latex",
                "写入或修改 LaTeX 工程文件",
                &["写tex", "修改LaTeX", "保存tex", "latex write"],
                "PUT",
                "/latex/projects/{id}/file",
                "write",
                "创建或覆写 LaTeX 工程中的指定文件。",
                r#"pathParams: {"id": "工程id"}, body: {"path": "main.tex", "content": "..."}"#,
            ),
            act(
                "latex.cite_library",
                "latex",
                "将书库论文一键加入 LaTeX 参考文献库",
                &["插入引用", "写入BibTeX", "cite library"],
                "POST",
                "/latex/projects/{id}/cite-library",
                "write",
                "把 ReadX 书库中指定论文的 BibTeX 条目自动写入工程 .bib 文件。",
                r#"pathParams: {"id": "工程id"}, body: {"documentKeys": ["key1"]}"#,
            ),
            act(
                "latex.builds.start",
                "latex",
                "编译 LaTeX 论文工程生成 PDF",
                &["编译LaTeX", "生成PDF", "latex build"],
                "POST",
                "/latex/projects/{id}/builds",
                "write",
                "触发对指定 LaTeX 工程的编译任务。",
                r#"pathParams: {"id": "工程id"}, body: {}"#,
            ),
            act(
                "latex.builds.list",
                "latex",
                "查看 LaTeX 工程编译历史与报错日志",
                &["编译日志", "编译历史", "latex builds"],
                "GET",
                "/latex/projects/{id}/builds",
                "read",
                "列出指定 LaTeX 工程的历史构建记录与状态。",
                r#"pathParams: {"id": "工程id"}"#,
            ),
            act(
                "latex.snapshots.create",
                "latex",
                "创建 LaTeX 工程版本快照",
                &["保存快照", "版本备份", "latex snapshot"],
                "POST",
                "/latex/projects/{id}/snapshots",
                "write",
                "为当前 LaTeX 工程创建一个可回滚的版本快照。",
                r#"pathParams: {"id": "工程id"}, body: {"label": "投稿前定稿"}"#,
            ),
            act(
                "latex.git.status",
                "latex",
                "查看 LaTeX 工程 Git 状态",
                &["LaTeX Git", "git status"],
                "GET",
                "/latex/projects/{id}/git/status",
                "read",
                "查看指定 LaTeX 工程的 Git 变更与分支状态。",
                r#"pathParams: {"id": "工程id"}"#,
            ),
            act(
                "latex.simulate_review",
                "latex",
                "AI 顶会模拟审稿（对 LaTeX 手稿评审打分）",
                &["模拟审稿", "审稿", "peer review", "simulate review"],
                "POST",
                "/latex/projects/{id}/simulate-review",
                "write",
                "以顶会审稿人视角对指定 LaTeX 工程手稿输出审稿意见、优缺点与打分。",
                r#"pathParams: {"id": "工程id"}, body: {"venue": "CVPR"}"#,
            ),
            act(
                "latex.rebuttal.generate",
                "latex",
                "根据审稿意见生成 Rebuttal 回复稿",
                &["Rebuttal", "审稿回复", "反驳意见"],
                "POST",
                "/rebuttal/generate",
                "write",
                "结合论文上下文与审稿人意见自动起草逐条 Rebuttal 回复。",
                r#"body: {"reviews": "审稿人意见全文", "projectId": "可选LaTeX工程id"}"#,
            ),
            act(
                "latex.toolchains",
                "latex",
                "检查本地 LaTeX 与 Typst 编译环境",
                &["工具链", "TeX环境", "Typst", "toolchains"],
                "GET",
                "/latex/toolchains",
                "read",
                "检测本机已安装的 pdflatex / xelatex / tectonic / typst 编译器。",
                "无参数",
            ),

            // ==================== 5. Scholar & Discovery（学术检索 / 滚雪球 / 推荐 / 顶会） ====================
            act(
                "scholar.search",
                "scholar",
                "全网学术文献检索（OpenAlex / CrossRef / PubMed）",
                &["学术搜索", "搜论文", "OpenAlex", "PubMed", "CrossRef", "scholar"],
                "POST",
                "/scholar/search",
                "read",
                "跨 OpenAlex / CrossRef / PubMed 检索公开学术论文、引用数与 PDF 链接。",
                r#"body: {"query": "sparse-view CBCT reconstruction", "limit": 15}"#,
            ),
            act(
                "scholar.snowball",
                "scholar",
                "学术引文滚雪球追踪（前向/后向引用）",
                &["引文追踪", "滚雪球", "相关论文", "snowball"],
                "POST",
                "/scholar/snowball",
                "read",
                "基于某篇种子论文 DOI/ID 追踪其参考文献与被引文献。",
                r#"body: {"doi": "10.1109/...", "direction": "both"}"#,
            ),
            act(
                "scholar.queue.get",
                "scholar",
                "查看学术检索待入库队列",
                &["待入库队列", "scholar queue"],
                "GET",
                "/scholar/queue",
                "read",
                "查看已暂存待导入书库的学术文献队列。",
                "无参数",
            ),
            act(
                "scholar.queue.add",
                "scholar",
                "添加论文到学术待入库队列",
                &["加入待读队列", "scholar queue"],
                "POST",
                "/scholar/queue",
                "write",
                "将检索到的论文加入学术待入库队列。",
                r#"body: {"title": "...", "url": "...", "doi": "..."}"#,
            ),
            act(
                "discovery.daily",
                "scholar",
                "获取今日学术推荐论文",
                &["每日推荐", "学术速递", "discovery daily"],
                "GET",
                "/discovery/daily",
                "read",
                "拉取当日最新学术推荐论文列表。",
                "无参数",
            ),
            act(
                "conference.brief",
                "scholar",
                "查看顶会截稿与投稿格式指南",
                &["顶会", "截稿日期", "会议模板", "conference"],
                "GET",
                "/research/conference-brief",
                "read",
                "获取顶会投稿模板与截稿简要信息。",
                "query 可选: venue",
            ),

            // ==================== 6. Zotero & Books（Zotero 同步 / 电子书源） ====================
            act(
                "zotero.snapshot.get",
                "zotero",
                "获取本地 Zotero 文献库快照",
                &["Zotero", "文献同步", "zotero snapshot"],
                "GET",
                "/zotero/snapshot",
                "read",
                "读取本地 Zotero 客户端或 SQLite 数据库的文献集合快照。",
                "无参数",
            ),
            act(
                "zotero.collections",
                "zotero",
                "列出 Zotero 文件夹/合集",
                &["Zotero合集", "Zotero文件夹", "zotero collections"],
                "GET",
                "/import/zotero/collections",
                "read",
                "列出本地 Zotero 中的所有分类合集。",
                "无参数",
            ),
            act(
                "zotero.items",
                "zotero",
                "列出 Zotero 条目",
                &["Zotero论文", "zotero items"],
                "GET",
                "/import/zotero/items",
                "read",
                "列出本地 Zotero 中可导入的文献条目。",
                "query 可选: collection, q",
            ),
            act(
                "books.sources.list",
                "books",
                "列出已配置的电子书源",
                &["书源", "电子书", "Z-Library", "book sources"],
                "GET",
                "/book-sources",
                "read",
                "查看当前可用的电子书搜索源状态。",
                "无参数",
            ),
            act(
                "books.fetch_web",
                "books",
                "抓取公开网页正文并转为文本",
                &["抓网页", "读网页", "fetch web"],
                "GET",
                "/books/fetch-web",
                "read",
                "抓取指定公开网页 URL 的正文内容（内置防 SSRF 校验）。",
                r#"query: {"url": "https://..."}"#,
            ),

            // ==================== 7. Workbench & GitHub（工作台 / 待办 / 周报 / GitHub 刷刷） ====================
            act(
                "workbench.state.get",
                "workbench",
                "获取研究工作台完整状态",
                &["工作台", "待办", "番茄钟", "学业看板", "顶会截稿", "workbench"],
                "GET",
                "/workbench/state",
                "read",
                "读取研究工作台的全部待办、专注日志、培养要求、已发论文、关注顶会与设置。",
                "无参数",
            ),
            act(
                "workbench.todos.add",
                "workbench",
                "向研究工作台新增一条待办任务",
                &["新增待办", "加待办", "todo", "任务"],
                "POST",
                "/workbench/todos",
                "write",
                "在研究工作台新增一条待办事项（支持截止日期、优先级与标签）。",
                r#"body: {"title": "完成实验对比表", "dueDate": "2026-12-30", "priority": "high"}"#,
            ),
            act(
                "workbench.weekly_report",
                "workbench",
                "一键生成科研组会周报",
                &["周报", "组会总结", "weekly report"],
                "POST",
                "/workbench/weekly-report",
                "write",
                "自动汇总近 7 天的文献阅读、专注记录、待办完成情况与课题进展生成周报。",
                r#"body: {"days": 7}"#,
            ),
            act(
                "workbench.experiment_logs.list",
                "workbench",
                "列出研究工作台实验日志（含 59 / 24 服务器实验档案）",
                &["实验日志", "实验记录", "59服务器", "24服务器", "experiment logs"],
                "GET",
                "/workbench/experiment-logs",
                "read",
                "按服务器（59/24/all）、项目名、状态或关键词检索图文并茂实验日志与统计信息。",
                r#"query 可选: {"server": "59|24|all", "project": "maskCBCT", "status": "running", "q": "PSNR"}"#,
            ),
            act(
                "workbench.experiment_logs.get",
                "workbench",
                "查看单条实验日志完整指标、表格与正文",
                &["实验详情", "看实验日志", "experiment detail"],
                "GET",
                "/workbench/experiment-logs/{id}",
                "read",
                "按 ID 或 slug 获取单条实验日志的完整指标卡片、对比表格、配图清单与 Markdown 正文。",
                r#"pathParams: {"id": "exp-id 或 slug"}"#,
            ),
            act(
                "workbench.experiment_logs.create",
                "workbench",
                "新建或更新实验日志条目",
                &["新建实验日志", "记录实验", "create experiment log"],
                "POST",
                "/workbench/experiment-logs",
                "write",
                "向研究工作台实验日志写入或按 slug 更新一条实验档案。",
                r#"body: {"project": "...", "title": "...", "serverHost": "192.168.1.10", "remotePath": "/home/user/project", "status": "running", "summary": "...", "bodyMd": "..."}"#,
            ),
            act(
                "workbench.experiment_logs.update",
                "workbench",
                "修改指定实验日志内容或置顶状态",
                &["编辑实验日志", "更新实验日志", "update experiment log"],
                "PUT",
                "/workbench/experiment-logs/{id}",
                "write",
                "更新已有实验日志的标题、状态、摘要、指标、表格、正文或置顶标记。",
                r#"pathParams: {"id": "exp-id"}, body: {"status": "completed", "summary": "..."}"#,
            ),
            act(
                "workbench.experiment_logs.delete",
                "workbench",
                "删除指定实验日志",
                &["删除实验日志", "delete experiment log"],
                "DELETE",
                "/workbench/experiment-logs/{id}",
                "destructive",
                "从本地实验日志库删除指定条目。",
                r#"pathParams: {"id": "exp-id"}, confirm: true"#,
            ),
            act(
                "workbench.experiment_logs.sync_ssh",
                "workbench",
                "通过 SSH 从已配置服务器增量同步最新实验与配图",
                &["同步实验", "同步服务器", "sync experiments ssh"],
                "POST",
                "/workbench/experiment-logs/sync-ssh",
                "write",
                "连接用户已配置的远程 SSH 服务器增量扫描实验目录、状态与最新配图。",
                r#"body 可选: {"target": "all 或节点名/ID"}"#,
            ),
            act(
                "personal_agent.notifications.list",
                "workbench",
                "查看灵枢通知中心列表",
                &["通知", "提醒列表", "notifications"],
                "GET",
                "/personal-agent/notifications",
                "read",
                "查看灵枢推送的历史提醒与未读通知。",
                "无参数",
            ),
            act(
                "personal_agent.triage_now",
                "workbench",
                "立即触发灵枢同步邮箱并分拣学术邮件",
                &["分拣邮件", "立即巡检", "triage"],
                "POST",
                "/personal-agent/triage-now",
                "write",
                "立即同步所有绑定邮箱并自动分拣新学术邮件。",
                "body: {}",
            ),
            act(
                "github.feed.get",
                "github",
                "浏览/搜索 GitHub 刷刷开源项目流",
                &["GitHub", "开源项目", "刷GitHub", "github feed"],
                "GET",
                "/github/feed",
                "read",
                "按分类/关键词/时间窗口获取 GitHub 热门与新锐开源项目卡片流。",
                r#"query 可选: {"category": "ai", "q": "cbct", "window": "month", "page": "1"}"#,
            ),
            act(
                "github.readme.get",
                "github",
                "读取指定 GitHub 仓库完整 README",
                &["读README", "看仓库", "github readme"],
                "GET",
                "/github/readme",
                "read",
                "获取指定 owner/repo 仓库的 README Markdown 原文与目录结构。",
                r#"query: {"owner": "huggingface", "repo": "transformers"}"#,
            ),
            act(
                "github.readme.translate",
                "github",
                "AI 翻译 GitHub 仓库 README 为中文",
                &["翻译README", "github translate"],
                "POST",
                "/github/readme/translate",
                "write",
                "将指定 GitHub 仓库 README 翻译为目标语言。",
                r#"body: {"owner": "...", "repo": "...", "targetLang": "zh"}"#,
            ),
            act(
                "github.saved.get",
                "github",
                "查看 GitHub 刷刷本地收藏夹",
                &["GitHub收藏", "收藏仓库", "github saved"],
                "GET",
                "/github/saved",
                "read",
                "列出在 ReadX GitHub 刷刷中本地收藏的开源项目。",
                "无参数",
            ),
            act(
                "github.star.put",
                "github",
                "在 GitHub 上给指定仓库点 Star",
                &["点Star", "标星", "github star"],
                "PUT",
                "/github/star",
                "write",
                "使用已授权的 GitHub 账号为指定仓库加星。",
                r#"body: {"owner": "...", "repo": "..."}"#,
            ),
            act(
                "github.similar",
                "github",
                "查找相似开源项目推荐",
                &["相似仓库", "同类项目", "github similar"],
                "GET",
                "/github/similar",
                "read",
                "基于指定仓库的主题与语言推荐相似开源项目。",
                r#"query: {"owner": "...", "repo": "..."}"#,
            ),

            // ==================== 8. Mail（邮箱收发 / 学术邮件入库 / 转待办） ====================
            act(
                "mail.accounts.list",
                "mail",
                "列出已绑定的邮箱账号",
                &["邮箱账号", "邮箱列表", "mail accounts"],
                "GET",
                "/mail/accounts",
                "read",
                "查看已绑定的学校邮箱、Gmail、Outlook、网易等账号列表。",
                "无参数",
            ),
            act(
                "mail.accounts.sync",
                "mail",
                "立即同步指定邮箱收件箱",
                &["同步邮件", "收邮件", "mail sync"],
                "POST",
                "/mail/accounts/{id}/sync",
                "write",
                "触发指定邮箱账号拉取最新邮件。",
                r#"pathParams: {"id": "邮箱账号id"}"#,
            ),
            act(
                "mail.messages.list",
                "mail",
                "列出或搜索邮件列表",
                &["查邮件", "收件箱", "邮件列表", "mail messages"],
                "GET",
                "/mail/messages",
                "read",
                "按账号、文件夹、未读状态或关键词查询本地同步的邮件。",
                r#"query 可选: {"q": "关键词", "unreadOnly": "true", "limit": "20"}"#,
            ),
            act(
                "mail.messages.get",
                "mail",
                "查看单封邮件完整正文与附件",
                &["读邮件", "邮件详情", "mail detail"],
                "GET",
                "/mail/messages/{id}",
                "read",
                "读取指定邮件的完整正文、发件人与附件列表。",
                r#"pathParams: {"id": "邮件id"}"#,
            ),
            act(
                "mail.messages.patch",
                "mail",
                "标记邮件已读/未读或星标",
                &["标已读", "邮件星标", "mail patch"],
                "PATCH",
                "/mail/messages/{id}",
                "write",
                "修改指定邮件的已读/未读或星标状态。",
                r#"pathParams: {"id": "邮件id"}, body: {"unread": false, "starred": true}"#,
            ),
            act(
                "mail.messages.import_library",
                "mail",
                "将邮件中的 PDF 附件或 arXiv 链接一键导入书库",
                &["邮件入库", "附件导入论文", "mail import"],
                "POST",
                "/mail/messages/{id}/import-library",
                "write",
                "把指定学术邮件中的 PDF 附件或论文链接导入 ReadX 文献库。",
                r#"pathParams: {"id": "邮件id"}, body: {}"#,
            ),
            act(
                "mail.messages.to_workbench",
                "mail",
                "将邮件一键转为研究工作台待办",
                &["邮件转待办", "mail to workbench"],
                "POST",
                "/mail/messages/{id}/to-workbench",
                "write",
                "把指定邮件转化为研究工作台待办事项。",
                r#"pathParams: {"id": "邮件id"}, body: {}"#,
            ),
            act(
                "mail.send",
                "mail",
                "发送电子邮件（外发需用户明确确认）",
                &["发邮件", "回复邮件", "send mail"],
                "POST",
                "/mail/send",
                "destructive",
                "通过已配置 SMTP 账号发送邮件（外发前必须向用户展示收件人/主题/正文摘要并取得明确同意后再传 confirm: true）。",
                r#"body: {"accountId": "...", "to": "a@b.com", "subject": "...", "body": "..."}, confirm: true"#,
            ),

            // ==================== 9. ReadX Lab / Skills / MCP（课题群 / 智能体 / 记忆 / 技能商店 / MCP 市场） ====================
            act(
                "lab.state.get",
                "lab",
                "获取 ReadX Lab 全部 Bot、课题群与配置快照",
                &["课题群", "智能体列表", "Lab状态", "researchbot state"],
                "GET",
                "/researchbot/state",
                "read",
                "获取所有智能体、科研课题群、记忆、定时任务与已安装技能状态。",
                "无参数",
            ),
            act(
                "lab.groups.create",
                "lab",
                "创建新的 ReadX Lab 科研课题群",
                &["建群", "新建课题群", "立项", "create group"],
                "POST",
                "/researchbot/groups",
                "write",
                "创建一个新的科研课题群并按需指定参与专家 Bot。",
                r#"body: {"name": "CBCT 稀疏重建课题", "botIds": ["chief", "scout", "engineer"]}"#,
            ),
            act(
                "lab.groups.delete",
                "lab",
                "删除 ReadX Lab 课题群",
                &["删除课题群", "delete group"],
                "DELETE",
                "/researchbot/groups/{id}",
                "destructive",
                "删除指定 ID 的科研课题群。",
                r#"pathParams: {"id": "课题群id"}, confirm: true"#,
            ),
            act(
                "lab.groups.goal",
                "lab",
                "更新课题群研究目标",
                &["课题目标", "group goal"],
                "POST",
                "/researchbot/groups/{id}/goal",
                "write",
                "设置或更新指定课题群的阶段研究目标。",
                r#"pathParams: {"id": "课题群id"}, body: {"goal": "..."}"#,
            ),
            act(
                "lab.groups.todos",
                "lab",
                "更新课题群任务清单",
                &["课题待办", "group todos"],
                "POST",
                "/researchbot/groups/{id}/todos",
                "write",
                "更新指定课题群的任务项列表。",
                r#"pathParams: {"id": "课题群id"}, body: {"todos": [...]}"#,
            ),
            act(
                "lab.memories.list",
                "lab",
                "查看智能体长期记忆列表",
                &["长期记忆", "记忆", "memories"],
                "GET",
                "/researchbot/memories",
                "read",
                "查看 ReadX Lab 各智能体保存的长期记忆条目。",
                "无参数",
            ),
            act(
                "lab.schedules.save",
                "lab",
                "创建或更新定时巡检任务",
                &["定时任务", "巡检", "schedule"],
                "POST",
                "/researchbot/schedules",
                "write",
                "新建或更新周期性后台智能体巡检计划。",
                r#"body: {"title": "每日arXiv速递", "prompt": "...", "intervalSec": 86400}"#,
            ),
            act(
                "lab.schedules.delete",
                "lab",
                "删除定时巡检任务",
                &["删除定时任务", "delete schedule"],
                "DELETE",
                "/researchbot/schedules/{id}",
                "destructive",
                "删除指定 ID 的后台定时巡检任务。",
                r#"pathParams: {"id": "任务id"}, confirm: true"#,
            ),
            act(
                "lab.compute_nodes.list",
                "lab",
                "列出已配置的远程 SSH 算力节点",
                &["算力节点", "GPU服务器", "SSH", "59服务器", "24服务器", "compute nodes"],
                "GET",
                "/researchbot/compute-nodes",
                "read",
                "查看所有已绑定的远程 GPU/SSH 算力服务器列表（含 59 / 24 服务器）。",
                "无参数",
            ),
            act(
                "lab.compute_nodes.save",
                "lab",
                "新增或更新远程 SSH 算力服务器节点",
                &["添加服务器", "配置SSH节点", "save compute node"],
                "POST",
                "/researchbot/compute-nodes",
                "write",
                "保存或更新一台远程 SSH 算力服务器配置（含实验扫描目录 experimentRoots）。",
                r#"body: {"name": "lab-gpu", "host": "192.168.1.10", "port": 22, "sshUser": "user", "authKind": "key_path", "authRef": "~/.ssh/id_ed25519", "experimentRoots": ["/home/user/projects"]}"#,
            ),
            act(
                "lab.compute_nodes.ssh_config",
                "lab",
                "扫描本机 ~/.ssh/config 候选服务器列表",
                &["导入SSH配置", "扫描ssh config", "import ssh config"],
                "GET",
                "/researchbot/compute-nodes/ssh-config",
                "read",
                "解析用户本机 ~/.ssh/config 中的远程主机条目，便于一键导入到 ReadX 算力节点。",
                "无参数",
            ),
            act(
                "lab.compute_nodes.probe",
                "lab",
                "实时探测指定远程服务器的 GPU / CPU / 内存 / 磁盘状态",
                &["探测服务器", "查GPU", "看显卡", "probe server"],
                "POST",
                "/researchbot/compute-nodes/{id}/probe",
                "read",
                "通过 SSH 实时采集指定服务器的 nvidia-smi 显卡占用、内存与磁盘空间。",
                r#"pathParams: {"id": "节点ID、别名或IP"}"#,
            ),
            act(
                "lab.compute_nodes.probe_all",
                "lab",
                "并发探测全部已配置远程服务器的实时 GPU 与磁盘状态",
                &["巡检所有服务器", "全部GPU状态", "probe all servers"],
                "POST",
                "/researchbot/compute-nodes/probe-all",
                "read",
                "一键并发连接用户已配置的全部远程 SSH 服务器，返回实时 GPU 显存/利用率、内存与磁盘余量。",
                "body: {}",
            ),
            act(
                "lab.compute_nodes.exec",
                "lab",
                "在指定远程服务器上执行 Shell 命令",
                &["远程执行", "SSH命令", "查服务器进程", "remote exec"],
                "POST",
                "/researchbot/compute-nodes/{id}/exec",
                "write",
                "通过 SSH 在指定远程服务器上执行命令并返回 stdout / stderr。",
                r#"pathParams: {"id": "节点ID或别名"}, body: {"command": "nvidia-smi", "cwd": "/home/user/project"}"#,
            ),
            act(
                "lab.compute_nodes.files",
                "lab",
                "列出远程服务器指定目录下的文件清单",
                &["远程目录", "看服务器文件", "remote files"],
                "GET",
                "/researchbot/compute-nodes/{id}/files",
                "read",
                "查看指定远程服务器路径下的文件与子目录列表（默认该节点实验目录或 ~）。",
                r#"pathParams: {"id": "节点ID或别名"}, query: {"path": "~"}"#,
            ),
            act(
                "lab.compute_nodes.read_file",
                "lab",
                "读取远程服务器上的文本或训练日志文件",
                &["读远程文件", "看训练日志", "remote log"],
                "GET",
                "/researchbot/compute-nodes/{id}/file",
                "read",
                "读取指定远程服务器上的 README、配置、指标 JSON 或训练日志尾部（支持 tailLines）。",
                r#"pathParams: {"id": "节点ID或别名"}, query: {"path": "/home/user/project/train.log", "tailLines": "100"}"#,
            ),
            act(
                "lab.hardware",
                "lab",
                "检测本机 CPU / GPU 硬件算力信息",
                &["硬件检测", "显卡", "GPU", "hardware"],
                "GET",
                "/autoresearch/hardware",
                "read",
                "查看本机操作系统、内存与 GPU 硬件配置。",
                "无参数",
            ),
            act(
                "skills.list",
                "skills",
                "列出本地已安装的科研 Skills 技能包",
                &["技能列表", "已装技能", "skills"],
                "GET",
                "/researchbot/skills",
                "read",
                "列出所有已安装的本地 SKILL.md 技能及其启停/分配状态。",
                "无参数",
            ),
            act(
                "skills.toggle",
                "skills",
                "启用或停用指定 Skill 技能",
                &["开关技能", "启用技能", "skills toggle"],
                "POST",
                "/researchbot/skills/toggle",
                "write",
                "开启或关闭某个已安装 Skill。",
                r#"body: {"id": "skill_id", "enabled": true}"#,
            ),
            act(
                "skills.auto_assign",
                "skills",
                "按角色自动为各专家 Bot 分配科研 Skills",
                &["自动分配技能", "auto assign skills"],
                "POST",
                "/researchbot/skills/auto-assign",
                "write",
                "根据 Bot 角色自动匹配并分配合适的科研 Skill。",
                "body: {}",
            ),
            act(
                "skills.github.search",
                "skills",
                "搜索 GitHub 科研 Skill 技能商店",
                &["技能商店", "搜技能", "GitHub Skill", "skills market"],
                "GET",
                "/researchbot/skills/github/search",
                "read",
                "按分类（featured/live/academic/coding/writing/agent）或关键词检索 GitHub Skill 仓库。",
                r#"query 可选: {"category": "featured", "q": "nature"}"#,
            ),
            act(
                "skills.github.inspect",
                "skills",
                "免克隆预览 GitHub 仓库内全部 SKILL.md",
                &["预览技能仓库", "inspect skill repo"],
                "POST",
                "/researchbot/skills/github/inspect",
                "read",
                "通过 GitHub Trees API 快速查看指定仓库内的全部技能清单。",
                r#"body: {"repo": "anthropics/skills"}"#,
            ),
            act(
                "skills.github.download",
                "skills",
                "从 GitHub 零 git 依赖一键下载安装 Skill 技能包",
                &["安装技能", "下载Skill", "skills download"],
                "POST",
                "/researchbot/skills/github/download",
                "write",
                "从 GitHub 下载安装整个仓库或指定子目录的 Skills 到本地。",
                r#"body: {"repo": "anthropics/skills", "selectedPaths": [], "autoAssign": true}"#,
            ),
            act(
                "mcp.market.search",
                "mcp",
                "搜索 ReadX MCP Market 市场（53 精选 + 官方 Registry + GitHub）",
                &["MCP市场", "找MCP", "MCP商店", "mcp market"],
                "GET",
                "/researchbot/mcp/market",
                "read",
                "按来源（curated/registry/github/all）、分类或关键词搜索可一键安装的 MCP 服务器。",
                r#"query 可选: {"source": "curated", "category": "all", "q": "arxiv"}"#,
            ),
            act(
                "mcp.servers.list",
                "mcp",
                "列出已安装的 MCP 服务器与已同步工具",
                &["已装MCP", "MCP列表", "mcp servers"],
                "GET",
                "/researchbot/mcp/servers",
                "read",
                "查看已配置的 stdio/HTTP MCP 服务器及工具数量。",
                "无参数",
            ),
            act(
                "mcp.servers.save",
                "mcp",
                "安装或更新一个 MCP 服务器配置",
                &["安装MCP", "添加MCP", "配置MCP", "mcp save"],
                "POST",
                "/researchbot/mcp/servers",
                "destructive",
                "新增或更新 stdio / Streamable HTTP MCP 服务器（敏感环境变量自动加密落盘，需用户确认）。",
                r#"body: {"name": "fetch", "transport": "stdio", "command": "uvx", "args": ["mcp-server-fetch"], "enabled": true}, confirm: true"#,
            ),
            act(
                "mcp.servers.sync",
                "mcp",
                "探测并同步指定 MCP 服务器的工具列表",
                &["同步MCP", "探测MCP", "mcp sync"],
                "POST",
                "/researchbot/mcp/servers/{id}/sync",
                "destructive",
                "连接并启动指定 MCP 服务器执行 tools/list 缓存工具（需用户确认）。",
                r#"pathParams: {"id": "mcp_server_id"}, confirm: true"#,
            ),
            act(
                "mcp.servers.delete",
                "mcp",
                "删除已安装的 MCP 服务器",
                &["删除MCP", "卸载MCP", "mcp delete"],
                "DELETE",
                "/researchbot/mcp/servers/{id}",
                "destructive",
                "卸载并移除指定 ID 的 MCP 服务器配置。",
                r#"pathParams: {"id": "mcp_server_id"}, confirm: true"#,
            ),

            // ==================== 10. Cua Driver（桌面科研感知与无焦点操控） ====================
            act(
                "cua.status",
                "cua",
                "查看 Cua Driver (trycua/cua) 安装与后台服务状态",
                &["桌面控制", "Cua Driver", "CUA", "cua status", "桌面感知"],
                "GET",
                "/cua/status",
                "read",
                "查看 GitHub trycua/cua 本地驱动版本、安装路径及嵌入式守护进程状态。",
                "无参数",
            ),
            act(
                "cua.doctor",
                "cua",
                "运行 Cua Driver 环境自检（UIA 与窗口可达性）",
                &["Cua 自检", "cua doctor", "桌面权限"],
                "GET",
                "/cua/doctor",
                "read",
                "执行 cua-driver doctor --json 检测本机 UI Automation 与桌面窗口枚举能力。",
                "无参数",
            ),
            act(
                "cua.install",
                "cua",
                "一键从 GitHub trycua/cua 下载安装 Cua Driver",
                &["安装 Cua", "下载 Cua Driver", "cua install"],
                "POST",
                "/cua/install",
                "write",
                "从 GitHub Releases 自动下载适配当前系统与架构的 cua-driver 单文件二进制。",
                "无参数",
            ),
            act(
                "cua.windows",
                "cua",
                "列出桌面窗口并自动识别科研相关窗口（浏览器/IDE/Zotero/实验看板）",
                &["运行窗口", "科研窗口", "应用列表", "cua windows"],
                "GET",
                "/cua/windows",
                "read",
                "枚举当前桌面外部窗口，并标注实验监控、文献阅读、论文写作、IDE、终端与浏览器分类。",
                "无参数",
            ),
            act(
                "cua.capture_research",
                "cua",
                "无焦点捕获桌面科研窗口上下文（UIA 无障碍文本 + 截图）",
                &["捕获桌面", "看屏幕", "读取浏览器", "抓取实验看板", "科研窗口上下文"],
                "POST",
                "/cua/capture-research",
                "read",
                "不抢占焦点读取指定或最相关科研窗口的 UIA 控件树与截图，供灵枢分析 OpenReview/WandB/Zotero/Overleaf/IDE 内容。",
                r#"body: {"pid": 1234, "windowId": 5678, "query": "可选筛选词", "includeScreenshot": true}"#,
            ),
            act(
                "cua.call",
                "cua",
                "通过 Cua Driver 在后台无焦点执行桌面或浏览器 CDP 操作",
                &["操控电脑", "后台点击", "输入文本", "浏览器CDP", "cua call"],
                "POST",
                "/cua/call",
                "destructive",
                "调用 cua-driver 后台操控指定窗口或浏览器标签页（支持 click/type_text/set_value/press_key/run_steps/launch_app/browser_cdp 等，需用户确认）。",
                r#"body: {"tool": "click", "params": {"pid": 1234, "element_token": "s1:10"}}, confirm: true"#,
            ),

            // ==================== 11. Automation / Sync / Shares / Settings / System ====================
            act(
                "automation.rules.get",
                "automation",
                "查看书库自动化归类与处理规则",
                &["自动化规则", "自动归类", "自动分书架", "automation rules"],
                "GET",
                "/automation/rules",
                "read",
                "获取已配置的文献自动归类（自动分书架/打标签/触发翻译）规则。",
                "无参数",
            ),
            act(
                "automation.rules.put",
                "automation",
                "保存书库自动化规则",
                &["保存自动化规则", "配置自动归类", "automation rules"],
                "PUT",
                "/automation/rules",
                "write",
                "写入或更新文献自动归类与处理规则列表。",
                r#"body: {"rules": [...]}"#,
            ),
            act(
                "automation.rules.run",
                "automation",
                "立即执行全部书库自动化归类规则",
                &["运行自动化规则", "一键自动分类", "automation run"],
                "POST",
                "/automation/rules/run",
                "write",
                "立即按当前规则扫描书库文献并自动归入对应书架或打标签。",
                "body: {}",
            ),
            act(
                "webhooks.get",
                "automation",
                "查看外部通知 Webhook 配置",
                &["Webhook", "飞书通知", "钉钉通知", "webhooks"],
                "GET",
                "/notifications/webhooks",
                "read",
                "读取已配置的 Webhook 通知地址列表。",
                "无参数",
            ),
            act(
                "sync.now",
                "sync",
                "立即触发数据备份与同步",
                &["同步", "备份", "sync"],
                "POST",
                "/sync",
                "write",
                "立即执行一次书库数据库与元数据备份同步。",
                "body: {}",
            ),
            act(
                "shares.lan.get",
                "sync",
                "查看局域网临时共享状态",
                &["局域网共享", "LAN共享", "shares lan"],
                "GET",
                "/shares/lan",
                "read",
                "检查当前是否开启了局域网只读访问链接。",
                "无参数",
            ),
            act(
                "shares.lan.start",
                "sync",
                "开启 4 小时局域网只读共享服务",
                &["开启局域网共享", "分享书库", "shares lan"],
                "POST",
                "/shares/lan",
                "write",
                "在局域网启动带临时令牌的 4 小时只读共享链接。",
                "body: {}",
            ),
            act(
                "shares.lan.stop",
                "sync",
                "关闭局域网共享服务",
                &["关闭局域网共享", "停止共享", "shares lan stop"],
                "DELETE",
                "/shares/lan",
                "write",
                "立即停止局域网临时共享 HTTP 服务。",
                "无参数",
            ),
            act(
                "capture.inbox.get",
                "workbench",
                "查看快速收集箱（Capture Inbox）",
                &["收集箱", "剪藏箱", "inbox", "capture"],
                "GET",
                "/capture/inbox",
                "read",
                "列出快速收集箱中暂存的灵感、链接与片段。",
                "无参数",
            ),
            act(
                "capture.inbox.add",
                "workbench",
                "向快速收集箱添加一条记录",
                &["加入收集箱", "速记", "capture inbox"],
                "POST",
                "/capture/inbox",
                "write",
                "将一段文字或链接快速存入收集箱。",
                r#"body: {"title": "...", "url": "...", "note": "..."}"#,
            ),
            act(
                "settings.ai.status",
                "settings",
                "查看当前 AI 模型供应商就绪状态",
                &["AI状态", "模型状态", "ai status"],
                "GET",
                "/ai/status",
                "read",
                "检查当前全局 AI 供应商、模型与连通状态。",
                "无参数",
            ),
            act(
                "settings.offline_mode.get",
                "settings",
                "查看离线本地模型模式配置",
                &["离线模式", "本地模型", "Ollama", "offline mode"],
                "GET",
                "/ai/offline-mode",
                "read",
                "读取是否启用纯本地离线 AI 模式配置。",
                "无参数",
            ),
            act(
                "settings.offline_mode.put",
                "settings",
                "切换离线本地模型模式",
                &["开启离线模式", "关闭离线模式", "offline mode"],
                "PUT",
                "/ai/offline-mode",
                "write",
                "开启或关闭纯本地离线模型模式。",
                r#"body: {"enabled": true}"#,
            ),
            act(
                "settings.local_models.probe",
                "settings",
                "探测本机 Ollama / LM Studio 可用本地模型",
                &["探测本地模型", "Ollama模型", "local models"],
                "GET",
                "/ai/local-models/probe",
                "read",
                "扫描本机正在运行的 Ollama / LM Studio 模型列表。",
                "无参数",
            ),
            act(
                "themes.list",
                "settings",
                "列出全部内置界面主题",
                &["主题", "皮肤", "配色", "themes"],
                "GET",
                "/themes",
                "read",
                "获取 ReadX 支持的全部明暗/学术界面主题。",
                "无参数",
            ),
            act(
                "system.meta",
                "system",
                "获取 ReadX 后端版本与运行环境元信息",
                &["系统信息", "版本", "meta"],
                "GET",
                "/meta",
                "read",
                "返回 ReadX 版本、数据目录、支持能力列表等元信息。",
                "无参数",
            ),
            act(
                "system.stats",
                "system",
                "获取书库与阅读核心统计指标",
                &["统计数据", "书库概览", "stats"],
                "GET",
                "/stats",
                "read",
                "返回文献总数、阅读状态分布、批注数、闪卡数等汇总统计。",
                "无参数",
            ),
            act(
                "system.selfcheck.get",
                "system",
                "查看运行时自检结果（Typst / Python / 书库映射）",
                &["自检", "环境检查", "selfcheck"],
                "GET",
                "/runtime/selfcheck",
                "read",
                "查看 Typst 排版引擎、Python 翻译环境与书库资源自检结果。",
                "无参数",
            ),
            act(
                "system.selfcheck.recheck",
                "system",
                "重新运行环境自检",
                &["重新自检", "recheck"],
                "POST",
                "/runtime/selfcheck/recheck",
                "write",
                "重新扫描 Typst、Python 与内置资源健康状态。",
                "body: {}",
            ),
        ]
    })
}

/// 按关键词、领域或风险级别检索 ReadX 全量可执行接口。
pub fn search_readx_actions(args: &Value) -> Value {
    let query_raw = args
        .get("query")
        .or_else(|| args.get("q"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let domain_filter = args
        .get("domain")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let risk_filter = args
        .get("risk")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(15)
        .clamp(1, 50) as usize;

    let catalog = all_readx_actions();

    // 空检索且无 domain 过滤：返回全应用领域总览 + 高频入口，帮助 Agent 秒懂 ReadX 全部能力
    if query_raw.is_empty() && domain_filter.is_empty() && risk_filter.is_empty() {
        let mut domain_counts: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for a in catalog {
            domain_counts.entry(a.domain).or_default().push(a.id);
        }
        let domains: Vec<Value> = domain_counts
            .into_iter()
            .map(|(dom, ids)| {
                json!({
                    "domain": dom,
                    "count": ids.len(),
                    "sampleActions": ids.into_iter().take(6).collect::<Vec<_>>(),
                })
            })
            .collect();
        return json!({
            "totalCuratedActions": catalog.len(),
            "supportsRawV1Routes": true,
            "note": "传入 query（支持中英文，如 书架/合集/翻译/批注/LaTeX/审稿/邮件/MCP/自动化）或 domain 过滤具体接口；亦可在 readx_execute_action 中直接传 method + path 执行任意 /v1/* 路由。",
            "domains": domains,
        });
    }

    let q_lower = query_raw.to_ascii_lowercase();
    let tokens: Vec<String> = q_lower
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | '、' | '/' | '|' | ';'))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();

    let mut scored: Vec<(i32, &ReadxActionSpec)> = Vec::new();
    for a in catalog {
        if !domain_filter.is_empty() && a.domain != domain_filter {
            continue;
        }
        if !risk_filter.is_empty() && a.risk != risk_filter {
            continue;
        }
        if tokens.is_empty() {
            scored.push((10, a));
            continue;
        }

        let id_l = a.id.to_ascii_lowercase();
        let title_l = a.title.to_ascii_lowercase();
        let path_l = a.path.to_ascii_lowercase();
        let sum_l = a.summary.to_ascii_lowercase();
        let aliases_l: Vec<String> = a.aliases.iter().map(|s| s.to_ascii_lowercase()).collect();

        let mut score = 0i32;
        if id_l == q_lower {
            score += 200;
        }
        for tok in &tokens {
            if id_l.contains(tok) {
                score += 60;
            }
            if aliases_l.iter().any(|al| al == tok) {
                score += 90;
            } else if aliases_l.iter().any(|al| al.contains(tok) || tok.contains(al.as_str())) {
                score += 55;
            }
            if title_l.contains(tok) {
                score += 45;
            }
            if path_l.contains(tok) {
                score += 35;
            }
            if sum_l.contains(tok) {
                score += 20;
            }
            if a.domain == tok {
                score += 30;
            }
        }
        if score > 0 {
            scored.push((score, a));
        }
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(b.1.id)));
    let total_matched = scored.len();
    let items: Vec<Value> = scored
        .into_iter()
        .take(limit)
        .map(|(_, a)| {
            json!({
                "actionId": a.id,
                "domain": a.domain,
                "title": a.title,
                "method": a.method,
                "path": a.path,
                "risk": a.risk,
                "summary": a.summary,
                "paramsHint": a.params_hint,
                "aliases": a.aliases,
            })
        })
        .collect();

    json!({
        "query": query_raw,
        "domain": domain_filter,
        "totalMatched": total_matched,
        "returned": items.len(),
        "actions": items,
        "invokeTip": "调用 readx_execute_action({\"actionId\": \"...\", \"pathParams\": {...}, \"query\": {...}, \"body\": {...}}) 执行；删除/外发邮件类需先经用户确认后传 confirm: true。",
    })
}

/// 供 Agent 工具层直接调用的 `readx_list_actions` 入口。
pub fn execute_readx_list_actions_tool(args: &Value) -> (bool, String) {
    let val = search_readx_actions(args);
    (
        true,
        serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()),
    )
}

fn encode_uri_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        let safe = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if safe {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn normalize_v1_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path 不能为空".into());
    }
    if trimmed.contains("://") || trimmed.starts_with("//") {
        return Err("仅允许调用 ReadX 本机内部 /v1/* 相对路径，禁止外部 URL".into());
    }
    if trimmed.contains("..") || trimmed.contains('\\') || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("非法路径字符（禁止路径穿越或换行符）".into());
    }
    let no_v1 = trimmed
        .strip_prefix("/v1/")
        .map(|s| format!("/{s}"))
        .or_else(|| if trimmed == "/v1" { Some("/".into()) } else { None })
        .unwrap_or_else(|| {
            if trimmed.starts_with('/') {
                trimmed.to_string()
            } else {
                format!("/{trimmed}")
            }
        });
    Ok(no_v1)
}

fn is_blocked_internal_path(path_only: &str) -> Option<&'static str> {
    let lower = path_only.to_ascii_lowercase();
    if lower == "/desktop/quit" {
        return Some("安全限制：禁止智能体直接退出 ReadX 桌面主进程。");
    }
    if lower.starts_with("/skydive") {
        return Some("安全限制：openSkydive 功能已在当前版本屏蔽。");
    }
    if lower.starts_with("/agent/actions/execute") {
        return Some("安全限制：禁止递归调用 /agent/actions/execute。");
    }
    if lower == "/researchbot/events"
        || lower == "/ai/chat"
        || lower == "/ai/harness/chat"
        || lower == "/ai/library-chat"
        || lower == "/ai/latex-chat"
        || lower == "/ai/presentation-theme"
        || lower.ends_with("/realtime")
    {
        return Some("该接口为持久 SSE 流式通道，不可通过一次性动作接口调用；请直接回复用户或使用对应非流式动作接口。");
    }
    None
}

fn is_destructive_route(method: &Method, _path_only: &str, spec: Option<&ReadxActionSpec>) -> bool {
    if let Some(s) = spec {
        return s.risk == "destructive";
    }
    // 未走目录登记的原始 method+path 模式：所有非只读请求（POST/PUT/PATCH/DELETE）一律要求显式 confirm: true，
    // 防止绕过目录中的风险标注调用删除/清空/外发等高危写接口。
    !matches!(*method, Method::GET | Method::HEAD)
}

/// 写操作成功后按路径自动广播前端 SSE 刷新事件，保证桌面界面实时联动。
fn emit_ui_sync_sse(state: &AppState, method: &Method, path_only: &str, action_id: &str) {
    if *method == Method::GET || *method == Method::HEAD {
        return;
    }
    let payload = json!({
        "actionId": action_id,
        "method": method.as_str(),
        "path": path_only,
    });
    if path_only.starts_with("/categories")
        || path_only.starts_with("/category/")
        || path_only.starts_with("/documents")
        || path_only.starts_with("/import")
        || path_only.starts_with("/trash")
        || path_only.starts_with("/readings")
        || path_only.starts_with("/annotations")
        || path_only.starts_with("/annotation/")
        || path_only.starts_with("/glossary")
        || path_only.starts_with("/flashcards")
        || path_only.starts_with("/reproduction")
        || path_only.starts_with("/evidence-matrix")
        || path_only.starts_with("/automation/rules/run")
    {
        state.publish_sse("library.updated", payload.clone());
    } else if path_only.starts_with("/ideas") || path_only.starts_with("/idea/") || path_only.starts_with("/idea-canvas") {
        state.publish_sse("ideas.updated", payload.clone());
    } else if path_only.starts_with("/github/saved") {
        state.publish_sse("github.saved.updated", payload.clone());
    } else if path_only.starts_with("/mail/") {
        state.publish_sse("mail.synced", payload.clone());
    } else if path_only.starts_with("/workbench/experiment-logs") {
        state.publish_sse("experiment_logs.updated", payload.clone());
    } else if path_only.starts_with("/workbench/") {
        if let Ok(Some(wb)) = state.load_app_state_value("research_workbench.v1") {
            state.publish_sse(
                "workbench.updated",
                json!({ "state": wb, "source": "agent" }),
            );
        }
    } else if path_only.starts_with("/latex/") {
        state.publish_sse("latex.updated", payload.clone());
    } else if path_only.starts_with("/researchbot/") {
        let snap = crate::routes::researchbot::build_roster_snapshot(state);
        state.publish_sse("roster", snap);
    }
    state.publish_sse("app.action", payload);
}

/// 在进程内执行任意 ReadX `/v1/*` 动作接口（与前端调用完全相同的后端 Router 与业务逻辑）。
pub async fn execute_readx_action_async(
    state: Arc<AppState>,
    args: &Value,
) -> Result<Value, String> {
    let action_id = args
        .get("actionId")
        .or_else(|| args.get("action_id"))
        .or_else(|| args.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let spec = if !action_id.is_empty() {
        let found = all_readx_actions()
            .iter()
            .find(|a| a.id.eq_ignore_ascii_case(action_id));
        if found.is_none() {
            return Err(format!(
                "未找到 actionId `{action_id}`；请先调用 readx_list_actions 查询准确 actionId，或直接传 method + path。"
            ));
        }
        found
    } else {
        None
    };

    let method_str = spec
        .map(|s| s.method)
        .or_else(|| args.get("method").and_then(|v| v.as_str()))
        .unwrap_or("GET")
        .trim()
        .to_ascii_uppercase();
    let method = Method::from_bytes(method_str.as_bytes())
        .map_err(|_| format!("不支持的 HTTP 方法: {method_str}"))?;
    if !matches!(
        method,
        Method::GET | Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    ) {
        return Err(format!("不允许的 HTTP 方法: {method_str}"));
    }

    let mut path_tpl = spec
        .map(|s| s.path.to_string())
        .or_else(|| args.get("path").and_then(|v| v.as_str()).map(String::from))
        .ok_or_else(|| "需要提供 actionId 或 path（如 /categories）".to_string())?;

    // 替换路径模板参数 `{key}` / `{name}` / `{id}` 等
    let path_params = args
        .get("pathParams")
        .or_else(|| args.get("path_params"))
        .and_then(|v| v.as_object());
    while let Some(open) = path_tpl.find('{') {
        let Some(rel_close) = path_tpl[open + 1..].find('}') else {
            return Err(format!("路径模板语法错误: {path_tpl}"));
        };
        let close = open + 1 + rel_close;
        let param_name = &path_tpl[open + 1..close];
        let raw_val = path_params
            .and_then(|m| m.get(param_name))
            .or_else(|| args.get(param_name))
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Bool(b) => Some(b.to_string()),
                _ => None,
            })
            .ok_or_else(|| format!("缺少必需路径参数 pathParams.{param_name}（路径模板: {path_tpl}）"))?;
        let trimmed = raw_val.trim();
        if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..") {
            return Err(format!("路径参数 `{param_name}` 值非法: {raw_val}"));
        }
        let encoded = encode_uri_component(trimmed);
        path_tpl.replace_range(open..=close, &encoded);
    }

    let normalized = normalize_v1_path(&path_tpl)?;
    let (path_only, existing_qs) = match normalized.split_once('?') {
        Some((p, q)) => (p.to_string(), Some(q.to_string())),
        None => (normalized, None),
    };

    if let Some(reason) = is_blocked_internal_path(&path_only) {
        return Err(reason.to_string());
    }

    let confirm = args
        .get("confirm")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if is_destructive_route(&method, &path_only, spec) && !confirm {
        return Ok(json!({
            "ok": false,
            "requiresConfirmation": true,
            "actionId": spec.map(|s| s.id).unwrap_or("raw"),
            "method": method.as_str(),
            "path": format!("/v1{path_only}"),
            "warning": "该操作属于删除/不可逆/外发类高风险操作，请先向用户说明具体影响并获得明确同意后，再传入 confirm: true 执行。",
        }));
    }

    // 拼接 query 参数
    let mut qs_pairs: Vec<String> = Vec::new();
    if let Some(eq) = existing_qs {
        if !eq.is_empty() {
            qs_pairs.push(eq);
        }
    }
    if let Some(qobj) = args.get("query").and_then(|v| v.as_object()) {
        for (k, v) in qobj {
            if v.is_null() {
                continue;
            }
            let v_str = match v {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                other => other.to_string(),
            };
            qs_pairs.push(format!(
                "{}={}",
                encode_uri_component(k),
                encode_uri_component(&v_str)
            ));
        }
    }
    let full_uri = if qs_pairs.is_empty() {
        path_only.clone()
    } else {
        format!("{path_only}?{}", qs_pairs.join("&"))
    };

    // 构造进程内请求
    let has_body_method = matches!(method, Method::POST | Method::PUT | Method::PATCH);
    let req_body = if let Some(b) = args.get("body") {
        if b.is_null() && !has_body_method {
            Body::empty()
        } else {
            let bytes = serde_json::to_vec(b).map_err(|e| format!("序列化 body 失败: {e}"))?;
            Body::from(bytes)
        }
    } else if has_body_method {
        Body::from(b"{}".to_vec())
    } else {
        Body::empty()
    };

    let mut req_builder = Request::builder()
        .method(method.clone())
        .uri(&full_uri)
        .header(header::ACCEPT, "application/json");
    if has_body_method || args.get("body").is_some() {
        req_builder = req_builder.header(header::CONTENT_TYPE, "application/json");
    }
    let req = req_builder
        .body(req_body)
        .map_err(|e| format!("构造内部请求失败: {e}"))?;

    let router = crate::router::build_api_v1_router().with_state(state.clone());
    let resp = router
        .oneshot(req)
        .await
        .map_err(|e| format!("进程内路由派发失败: {e}"))?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let body_bytes = axum::body::to_bytes(resp.into_body(), MAX_ACTION_RESPONSE_BYTES)
        .await
        .map_err(|e| format!("读取响应体失败或超过 2 MB 上限: {e}"))?;

    let is_binary = content_type.starts_with("application/pdf")
        || content_type.starts_with("application/zip")
        || content_type.starts_with("application/octet-stream")
        || content_type.starts_with("image/")
        || content_type.starts_with("audio/");

    let parsed_data = if is_binary {
        json!({
            "binary": true,
            "contentType": content_type,
            "bytes": body_bytes.len(),
            "note": "该接口返回二进制文件流，已省略原始字节。"
        })
    } else if body_bytes.is_empty() {
        json!({})
    } else if let Ok(v) = serde_json::from_slice::<Value>(&body_bytes) {
        let serialized = serde_json::to_string(&v).unwrap_or_default();
        if serialized.chars().count() > MAX_ACTION_OUTPUT_CHARS {
            let clipped: String = serialized.chars().take(MAX_ACTION_OUTPUT_CHARS).collect();
            json!({
                "truncated": true,
                "totalChars": serialized.chars().count(),
                "preview": clipped,
            })
        } else {
            v
        }
    } else {
        let text = String::from_utf8_lossy(&body_bytes);
        if text.chars().count() > MAX_ACTION_OUTPUT_CHARS {
            let clipped: String = text.chars().take(MAX_ACTION_OUTPUT_CHARS).collect();
            json!({ "text": clipped, "truncated": true })
        } else {
            json!({ "text": text.to_string() })
        }
    };

    let resolved_id = spec.map(|s| s.id).unwrap_or("raw");
    if status.is_success() {
        emit_ui_sync_sse(&state, &method, &path_only, resolved_id);
    }

    Ok(json!({
        "ok": status.is_success(),
        "status": status.as_u16(),
        "actionId": resolved_id,
        "method": method.as_str(),
        "path": format!("/v1{full_uri}"),
        "data": parsed_data,
    }))
}

/// 同步桥接入口，供 `researchbot_ext::execute_agent_tool` 在 `spawn_blocking` 中调用；
/// 兼容直接运行于 Tokio MultiThread（`block_in_place`）或 CurrentThread（独立线程）上下文，避免 `block_on` panic。
pub fn execute_readx_action_tool(state: &Arc<AppState>, args: &Value) -> (bool, String) {
    let st = state.clone();
    let args_owned = args.clone();
    let res = match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(|| {
                handle.block_on(execute_readx_action_async(st, &args_owned))
            })
        }
        Ok(_) => std::thread::spawn(move || {
            match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt.block_on(execute_readx_action_async(st, &args_owned)),
                Err(e) => Err(format!("创建临时异步运行时失败: {e}")),
            }
        })
        .join()
        .unwrap_or_else(|_| Err("同步执行动作线程异常中断".into())),
        Err(_) => match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => rt.block_on(execute_readx_action_async(st, &args_owned)),
            Err(e) => Err(format!("创建临时异步运行时失败: {e}")),
        },
    };

    match res {
        Ok(val) => {
            let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            (
                ok,
                serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()),
            )
        }
        Err(err) => (false, err),
    }
}

// ==================== HTTP 端点：/v1/agent/actions & /v1/agent/actions/execute ====================

#[derive(Debug, Deserialize)]
pub struct AgentActionsQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub risk: String,
    #[serde(default)]
    pub limit: Option<u64>,
}

/// GET /v1/agent/actions — 列出或检索 ReadX 全部 Agent 可执行接口目录
pub async fn agent_actions_list_handler(
    Query(q): Query<AgentActionsQuery>,
) -> impl IntoResponse {
    let args = json!({
        "query": q.q,
        "domain": q.domain,
        "risk": q.risk,
        "limit": q.limit.unwrap_or(50),
    });
    Json(search_readx_actions(&args))
}

/// POST /v1/agent/actions/execute — 统一通过 HTTP 执行任意 ReadX 动作接口
pub async fn agent_actions_execute_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    match execute_readx_action_async(state, &body).await {
        Ok(val) => (StatusCode::OK, Json(val)),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": msg })),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ServerConfig;
    use std::collections::HashSet;
    use uuid::Uuid;

    fn test_state() -> (Arc<AppState>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("readx-actions-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = AppState::open(ServerConfig {
            host: crate::state::LOOPBACK_IPV4.into(),
            port: 0,
            data_root: dir.clone(),
            static_dir: None,
            token: "test-token".into(),
        })
        .expect("open test AppState");
        (st, dir)
    }

    #[test]
    fn catalog_has_unique_ids_and_discovers_bookshelf_aliases() {
        let all = all_readx_actions();
        assert!(all.len() >= 90, "expected rich action catalog, got {}", all.len());
        let mut seen = HashSet::new();
        for a in all {
            assert!(seen.insert(a.id), "duplicate action id: {}", a.id);
            assert!(a.path.starts_with('/'), "path must start with /: {}", a.path);
        }

        let res = search_readx_actions(&json!({ "query": "书架 合集" }));
        let actions = res["actions"].as_array().unwrap();
        assert!(actions.iter().any(|a| a["actionId"] == "library.categories.list"));
        assert!(actions.iter().any(|a| a["actionId"] == "library.categories.upsert"));
        assert!(actions.iter().any(|a| a["actionId"] == "library.documents.meta.patch"));
    }

    #[tokio::test]
    async fn execute_bookshelf_crud_and_document_meta_end_to_end() {
        let (state, dir) = test_state();

        // 1. 创建书架
        let created = execute_readx_action_async(
            state.clone(),
            &json!({
                "actionId": "library.categories.upsert",
                "body": { "name": "CBCT重建", "color": "blue" }
            }),
        )
        .await
        .unwrap();
        assert_eq!(created["ok"], true);
        assert_eq!(created["status"], 200);

        // 2. 查询书架列表
        let listed = execute_readx_action_async(
            state.clone(),
            &json!({ "actionId": "library.categories.list" }),
        )
        .await
        .unwrap();
        assert_eq!(listed["ok"], true);
        let cats = listed["data"]["categories"].as_array().unwrap();
        assert_eq!(cats.len(), 1);
        assert_eq!(cats[0]["name"], "CBCT重建");

        // 3. 把论文加入该书架并打标签+星标
        let patched = execute_readx_action_async(
            state.clone(),
            &json!({
                "actionId": "library.documents.meta.patch",
                "pathParams": { "key": "doc-cbct-001" },
                "body": { "categories": ["CBCT重建"], "tags": ["Sparse-View"], "favorite": true }
            }),
        )
        .await
        .unwrap();
        assert_eq!(patched["ok"], true);
        assert_eq!(patched["data"]["categories"][0], "CBCT重建");
        assert_eq!(patched["data"]["favorite"], true);

        // 4. 删除书架未传 confirm 时被拦截提示确认
        let blocked = execute_readx_action_async(
            state.clone(),
            &json!({
                "actionId": "library.categories.delete",
                "pathParams": { "name": "CBCT重建" }
            }),
        )
        .await
        .unwrap();
        assert_eq!(blocked["ok"], false);
        assert_eq!(blocked["requiresConfirmation"], true);

        // 5. 传入 confirm: true 后成功删除
        let deleted = execute_readx_action_async(
            state.clone(),
            &json!({
                "actionId": "library.categories.delete",
                "pathParams": { "name": "CBCT重建" },
                "confirm": true
            }),
        )
        .await
        .unwrap();
        assert_eq!(deleted["ok"], true);
        assert_eq!(deleted["data"]["categories"].as_array().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn execute_blocks_quit_sse_recursion_and_traversal() {
        let (state, dir) = test_state();

        assert!(execute_readx_action_async(
            state.clone(),
            &json!({ "method": "POST", "path": "/v1/desktop/quit" })
        )
        .await
        .is_err());

        assert!(execute_readx_action_async(
            state.clone(),
            &json!({ "method": "GET", "path": "/v1/researchbot/events" })
        )
        .await
        .is_err());

        assert!(execute_readx_action_async(
            state.clone(),
            &json!({ "method": "POST", "path": "/v1/agent/actions/execute" })
        )
        .await
        .is_err());

        assert!(execute_readx_action_async(
            state.clone(),
            &json!({ "method": "GET", "path": "/v1/../secret" })
        )
        .await
        .is_err());

        // 原始 /v1/themes 路径直调（GET）应正常工作
        let raw_ok = execute_readx_action_async(
            state.clone(),
            &json!({ "method": "GET", "path": "/v1/themes" }),
        )
        .await
        .unwrap();
        assert_eq!(raw_ok["ok"], true);

        // 无 spec 的原始非 GET 请求必须要求 confirm: true，防止绕过目录风险标注
        let raw_post_blocked = execute_readx_action_async(
            state.clone(),
            &json!({ "method": "POST", "path": "/v1/categories", "body": { "name": "TestShelf" } }),
        )
        .await
        .unwrap();
        assert_eq!(raw_post_blocked["ok"], false);
        assert_eq!(raw_post_blocked["requiresConfirmation"], true);

        // 在 CurrentThread tokio::test 上下文中直接调用同步入口不会 panic
        let (sync_ok, sync_out) = execute_readx_action_tool(
            &state,
            &json!({ "method": "GET", "path": "/v1/themes" }),
        );
        assert!(sync_ok, "sync bridge failed: {sync_out}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
