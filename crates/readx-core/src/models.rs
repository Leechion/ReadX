use serde::{Deserialize, Serialize};

/// 文档阅读状态（与原版 packages/shared/src/index.ts 完全一致）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentStatus {
    Queue,
    Reading,
    Done,
    Archive,
}

impl DocumentStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Queue => "queue",
            Self::Reading => "reading",
            Self::Done => "done",
            Self::Archive => "archive",
        }
    }

    pub fn from_str_lossy(s: &str) -> Self {
        match s.trim().to_lowercase().as_str() {
            "reading" => Self::Reading,
            "done" => Self::Done,
            "archive" => Self::Archive,
            _ => Self::Queue,
        }
    }

    pub fn label_zh(&self) -> &'static str {
        match self {
            Self::Queue => "待读",
            Self::Reading => "在读",
            Self::Done => "已精读",
            Self::Archive => "归档",
        }
    }
}

/// 支持的文档格式
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentFormat {
    Pdf,
    Epub,
    Txt,
    Md,
    Docx,
    Fb2,
    Mobi,
}

impl DocumentFormat {
    pub fn infer_from_name(name: &str) -> Self {
        let lower = name.to_lowercase();
        if lower.ends_with(".epub") {
            Self::Epub
        } else if lower.ends_with(".md") || lower.ends_with(".markdown") {
            Self::Md
        } else if lower.ends_with(".txt") {
            Self::Txt
        } else if lower.ends_with(".docx") {
            Self::Docx
        } else if lower.ends_with(".fb2") {
            Self::Fb2
        } else if lower.ends_with(".mobi") || lower.ends_with(".azw3") {
            Self::Mobi
        } else {
            Self::Pdf
        }
    }

    pub fn badge(&self) -> &'static str {
        match self {
            Self::Pdf => "PDF",
            Self::Epub => "EPUB",
            Self::Txt => "TXT",
            Self::Md => "MD",
            Self::Docx => "DOCX",
            Self::Fb2 => "FB2",
            Self::Mobi => "MOBI",
        }
    }
}

/// 文献摘要（对应 SQLite documents 表与 DocumentSummary）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentSummary {
    pub id: String,
    pub key: String,
    pub title: String,
    pub translated_title: String,
    pub authors: Vec<String>,
    pub year: Option<i32>,
    pub venue: String,
    pub doi: String,
    pub url: String,
    pub status: DocumentStatus,
    pub format: DocumentFormat,
    pub pdf_path: String,
    pub added_at: String,
    pub updated_at: String,
    pub page_count: usize,
}

/// 单页原文缓存（对应 document_pages 表）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentPage {
    pub document_id: String,
    pub page: i32,
    pub text: String,
    pub hash: String,
    pub updated_at: String,
}

/// 批注与页边笔记（对应 annotations 表）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Annotation {
    pub id: String,
    pub document_id: String,
    pub page: Option<i32>,
    pub kind: String, // "highlight" | "margin" | "question"
    pub quote: String,
    pub note: String,
    pub color: String, // "amber" | "rose" | "sky" | "green" | "violet"
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// 精读五重奏数据结构（实验动机 → 方法公式 → 实验配置 → 结果分析 → 代码复现）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QuintetReading {
    pub motivation: String,
    pub method: String,
    pub setup: String,
    pub results: String,
    pub reproduction: String,
    pub updated_at: String,
}

/// 全文检索命中结果
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub document_id: String,
    pub document_key: String,
    pub title: String,
    pub page: i32,
    pub snippet: String,
}

/// 知识图谱节点（概念 / 方法 / 结论）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphNode {
    pub id: String,
    pub label: String,
    pub kind: String, // "concept" | "method" | "conclusion"
    pub docs: Vec<String>,
    pub evidence: Vec<String>,
}

/// 知识图谱关系边
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub label: String,
    pub docs: Vec<String>,
}

/// 知识图谱论文壳节点
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphPaper {
    pub key: String,
    pub title: String,
}

/// 知识图谱完整数据
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct KnowledgeGraphData {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub papers: Vec<GraphPaper>,
}

/// AI 模型服务商配置
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiProviderConfig {
    pub provider: String, // "workbuddy" | "magpie" | "openai" | "anthropic" | "deepseek" | "ollama" | "gemini" | "codex" | "claude" | "kimi" | "custom"
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub reasoning_effort: String, // "low" | "medium" | "high"
    pub temperature: f32,
    #[serde(default)]
    pub connections: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub workbuddy_auth_path: String,
}

impl Default for AiProviderConfig {
    fn default() -> Self {
        Self {
            provider: "deepseek".to_string(),
            base_url: "https://api.deepseek.com/v1".to_string(),
            api_key: String::new(),
            model: "deepseek-chat".to_string(),
            reasoning_effort: "medium".to_string(),
            temperature: 0.3,
            connections: std::collections::HashMap::new(),
            workbuddy_auth_path: String::new(),
        }
    }
}

/// 9 大主工作区枚举（对齐 ActivityRail.tsx）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ScreenId {
    Library,
    Reader,
    Compare,
    Graph,
    Reproduction,
    Presentation,
    Latex,
    Calendar,
    Research,
}

impl ScreenId {
    pub const ALL: [ScreenId; 9] = [
        ScreenId::Library,
        ScreenId::Reader,
        ScreenId::Compare,
        ScreenId::Graph,
        ScreenId::Reproduction,
        ScreenId::Presentation,
        ScreenId::Latex,
        ScreenId::Calendar,
        ScreenId::Research,
    ];

    pub fn label(&self) -> &'static str {
        match self {
            Self::Library => "书库",
            Self::Reader => "阅读器",
            Self::Compare => "对照",
            Self::Graph => "知识图谱",
            Self::Reproduction => "代码复现",
            Self::Presentation => "演示稿",
            Self::Latex => "LaTeX Studio",
            Self::Calendar => "阅读日历",
            Self::Research => "ReadX Lab",
        }
    }

    pub fn short_icon(&self) -> &'static str {
        match self {
            Self::Library => "书",
            Self::Reader => "读",
            Self::Compare => "比",
            Self::Graph => "图",
            Self::Reproduction => "复",
            Self::Presentation => "稿",
            Self::Latex => "TeX",
            Self::Calendar => "历",
            Self::Research => "Lab",
        }
    }

    pub fn shortcut(&self) -> &'static str {
        match self {
            Self::Library => "Ctrl+1",
            Self::Reader => "Ctrl+2",
            Self::Compare => "Ctrl+3",
            Self::Graph => "Ctrl+4",
            Self::Reproduction => "Ctrl+5",
            Self::Presentation => "Ctrl+6",
            Self::Latex => "Ctrl+7",
            Self::Calendar => "Ctrl+8",
            Self::Research => "Ctrl+9",
        }
    }
}

/// 每日阅读热力图数据项
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CalendarDayStat {
    pub date: String, // YYYY-MM-DD
    pub count: u32,
}

/// 学术演示稿单页 Slide
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresentationSlide {
    pub index: usize,
    pub title: String,
    pub subtitle: String,
    pub bullets: Vec<String>,
    pub speaker_notes: String,
}

/// 代码复现检查项
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReproductionTask {
    pub id: String,
    pub title: String,
    pub category: String,
    pub done: bool,
    pub notes: String,
}

pub fn sha256_hex(input: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}
