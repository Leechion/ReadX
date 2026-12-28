<p align="center">
  <img src="web/apps/web/public/icon-512.png" alt="ReadX icon" width="88" height="88">
</p>

<h1 align="center">ReadX（Rust 版）</h1>

<p align="center">
  <strong>把论文读懂，把科研做完。</strong><br>
  本地优先的科研阅读、自动科研实验室（ReadX Lab）、研究工作台与 LaTeX 写作桌面工作区 · Rust 原生壳重构版
</p>

<p align="center">
  <a href="https://github.com/Leechion/ReadX/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Leechion/ReadX?style=flat-square&color=2f6f59"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-4f8f73?style=flat-square"></a>
  <a href="#架构改动说明"><img alt="Backend" src="https://img.shields.io/badge/backend-Rust%20%2B%20axum-de5c5c?style=flat-square"></a>
  <a href="#架构改动说明"><img alt="Shell" src="https://img.shields.io/badge/shell-tao%20%2B%20wry-4a7fa5?style=flat-square"></a>
</p>

<p align="center">
  <a href="#中文">简体中文</a> ·
  <a href="#架构改动说明">架构改动</a> ·
  <a href="#核心功能巡览">功能巡览</a> ·
  <a href="#构建与本地开发">构建运行</a> ·
  <a href="#english">English</a>
</p>

---

## 中文

**ReadX** 是一套面向科研人员的一体化本地桌面工作区，将 **论文双语精读**、**多智能体自动科研（ReadX Lab）**、**个人科研工作台与灵枢助理**、**LaTeX 实时编译与审稿回复** 以及 **Office / 学术演示稿实时生成预览** 整合在同一桌面环境中。所有论文、笔记、代码仓与实验产物默认保存在本机。

本仓库是 ReadX（当前 workspace 版本 `2.5.6`）的 **Rust 重构版**：用 Rust 重写桌面外壳与后端服务，界面由 React 19 + Vite 前端驱动，由系统 WebView（Windows 为 WebView2、macOS 为 WKWebView）承载。

### 一眼看懂 ReadX

![ReadX 书库：按课题建库、多词匹配全文检索](docs/images/promo/01-library.jpg)

| 模块 | 核心能力 |
| :--- | :--- |
| **ReadX Lab** | 按任务动态组队的科研协作流水线、全域个人助理「灵枢」、`/mcp` 与 `/skill` 斜杠命令、MCP Market、GitHub Skill 商店、Office 实时预览抽屉与课题级会话隔离 |
| **研究工作台** | 独立顶层图标工作台：科研日常与学业看板、多服务器 SSH 实验日志（含原生 `.xlsx` 公式报表）、空间灵感画布、会议截稿倒计时、GitHub Feed Pro、自动化周报与 `.ics` 日历订阅 |
| **文献库与检索** | PDF / EPUB / arXiv / DOI / URL / 学术邮件附件一键入库，OCR → 翻译 → Typst 渲染 → 论文记忆四段流水线，中日韩双流 FTS5 全文检索与全局 Spotlight |
| **双语阅读与引文** | 原文/译文并排同步翻页、双栏公式保真、划词引用追问（`Ctrl+L` / `Ctrl+E`）、跨文献证据矩阵、OpenAlex 引文演进图谱与螺旋阅读日历 |
| **LaTeX Studio** | 本机真实 TeX 多趟编译与 `rtex` 实时预览、审稿回复结构化工作台（Rebuttal Workbench）、`\cite{}` 防幻觉引用守卫、修改确认卡片与 SyncTeX |
| **汇报与效率工具** | 一键生成带原生可编辑 OMML 公式的学术 PPT、本机离线模型（Ollama / llama.cpp / LM Studio）一键切换、`cua-driver` 桌面窗口感知、`Alt` 快捷轮盘与后台常驻提醒 |

![ReadX 工作流：导入论文 → 识别与翻译 → 双语阅读 → AI 精读 → 汇报输出](docs/images/readx-workflow.svg)

---

## 架构改动说明

与原版（Electron 主进程 + Go HTTP 服务 + React 前端）相比，本版本的改动集中在 **桌面容器** 与 **本地后端** 两层：

- **去掉 Electron 运行时依赖**：桌面外壳改为 `tao` + `wry` 单进程原生壳，支持无边框圆角一体化标题栏、系统托盘后台常驻、按需创建多 WebView 窗口（主窗 / 研究工作台独立窗 / Alt 快捷轮盘 / 桌面宠物 / 屏幕顶栏灵动岛 / 右侧灵枢 Dock）以及每 2 小时自动检查 GitHub Releases 更新；
- **后端 Go → Rust**：HTTP 服务改为 axum（`/v1/*` 330+ 条路由按领域注册），持久化改为 rusqlite（SQLite WAL 读写分离）+ 文件系统，内置对外标准 `POST /v1/mcp` 本地知识库服务、持久化 `stdio` MCP 进程池、纯 Rust Office（`.docx`/`.pptx`/`.xlsx`）预览解析器与后台定时调度；
- **译文排版引擎**：默认主引擎为 **Typst**（高清晰度公式与双栏重排），同时兼容 `rendering-engine`（LeePDF，Node + fontkit + MathJax）与 `cjk_pdf.rs` 纯 Rust 逐框覆盖降级实现（lopdf + TrueType Identity-H 字体子集化），并支持接入 PaddleOCR / MinerU 获取真实版面做按块翻译；
- **领域能力拆分为独立 crate**：AI 客户端、LaTeX 编译、Lab 流水线与核心领域模型均为独立 Rust crate。

```
┌─ readx-app（原生壳，单进程）────────────────────────────────┐
│  tao 事件循环：主窗 / 工作台独立窗 / Alt 轮盘 / 桌宠 /      │
│  灵动岛 / 灵枢 Dock 按需创建 · 系统托盘后台常驻             │
│  融合标题栏 & 全局钩子 · 自动更新 · 备份 ZIP                │
│      │ 加载 http://<loopback>:<port> + 注入 token/IPC 脚本    │
│      ▼                                                      │
│  React 19 + Vite 前端（web-dist/）──HTTP /v1/* + SSE──┐       │
│                                                       ▼       │
│  readx-server（tokio 线程）：axum 330+ 条路由注册             │
│      ├─ readx-ai / readx-latex / readx-lab / readx-core      │
│      ├─ CJK FTS5 索引 · 纯 Rust Office 预览 · 本机 MCP 服务  │
│      └─ SQLite（app/data/v2/reader.db, WAL）+ 文件系统        │
└─────────────────────────────────────────────────────────────┘
```

### Workspace 架构

| Crate | 职责 | 状态 |
| :--- | :--- | :--- |
| `crates/readx-core` | 领域模型、数据目录解析、路径安全校验、主题 Token | 使用中 |
| `crates/readx-ai` | OpenAI / Anthropic 兼容异步客户端、凭证登录与刷新、SSE 与工具调用解析 | 使用中 |
| `crates/readx-latex` | LaTeX 工程文件树、本机 TeX 多趟真实编译（引擎白名单）、日志诊断、SyncTeX、快照回滚 | 使用中 |
| `crates/readx-lab` | ReadX Lab 多智能体协作流水线、跨课题组 `groupId::botId` 隔离、Git 工作树与 Diff、Shell 执行 | 使用中 |
| `crates/readx-server` | axum HTTP 服务（`/v1/*`、本机 MCP Server 与静态资源）、SQLite WAL 持久化、CJK FTS5 检索、Office 实时预览、XLSX 引擎、邮件与灵枢守护、Typst 排版管线 | 使用中 |
| `crates/readx-app` | `tao` + `wry` 原生壳、融合标题栏、系统托盘与后台常驻、多 WebView 窗口、自动更新、备份/恢复 | 使用中 |

---

### 核心功能巡览

#### 01 · 文献库、多渠道导入与 CJK 全文检索

![文献库：按课题建库、书架收藏、全文检索与顶会推荐](docs/images/promo/01-library.jpg)

- **按课题建库**：支持全部文档、书架、收藏、阅读状态与阅读计划；提供 MICCAI、CVPR、ICCV、ECCV、NeurIPS、ICLR、AAAI、TMI 等顶会顶刊每日论文推荐。
- **多源灵活导入**：拖拽本地 PDF / EPUB，通过 arXiv 编号、DOI、URL 拉取，或从内置学术邮箱将 arXiv 每日推送与 PDF 附件一键转入书库和工作台待办。
- **双流全文检索与可视流水线**：内置中日韩 Bigram/Unigram 双流 FTS5 索引（支持短语引号与 `-排除词`）及全局 Spotlight；OCR → 翻译 → Typst 渲染 → 论文记忆四段进度逐页可见，支持断点续传与无损重译。

#### 02 · 双语对照阅读、证据矩阵与引文演进图谱

![阅读器：左栏章节目录，保留论文原版版面](docs/images/promo/03-bilingual.jpg)

- **保版面阅读与多步 AI 助教**：双栏论文、数学公式与图表按原版位置呈现；选中段落可高亮、页边批注，或通过 `Ctrl+L` / `Ctrl+E` 唤起带多步工具调用的 AI 助教追问。
- **跨文献证据矩阵与对照**：2–4 篇论文并排实验对照，支持带页码锚点的跨文献证据矩阵抽取并一键推送 LaTeX `booktabs` 三线表。
- **引文演进图谱与螺旋阅读日历**：基于本地精读信号与 OpenAlex 共引网络生成「奠基 → 里程碑 → 前沿」引文演进路径并一键补齐缺失必读文献；螺旋阅读日历直观展示每日阅读目标环、微缩封面与近一年热力图。

![跨文献对照：并排比较实验配置，或一键汇总 SOTA 指标](docs/images/promo/03-compare.jpg)
![阅读日历：近一年每天打开过的论文热力图](docs/images/promo/08-calendar.jpg)

#### 03 · AI 精读五重奏与 4 阶段代码复现

- **精读五重奏**：将论文拆为 **实验动机 → 方法公式 → 实验配置 → 结果分析 → 代码复现** 五个独立章节，结论自动附带 `Page` / `Fig.` / `Sec.` 页码锚点。

![精读五重奏结构图](docs/images/readx-quintet.svg)

- **4 阶段真实复现流水线**：从扫描 GitHub 仓库与基准指标 → 一键部署至远程 SSH 算力节点或本机 → 执行 Demo 脚本 → 自动提取实测指标与论文报告值逐项比对。

![代码复现：按分组整理复现要点与风险](docs/images/promo/05-reproduction.jpg)

#### 04 · LaTeX Studio：实时编译、引用守卫与审稿回复工作台

![LaTeX Studio：本机 TeX 真实编译的磁盘项目列表](docs/images/promo/07-latex.jpg)

- **双模式编译与修改确认**：支持 `rtex` 实时增量预览与本机 MiKTeX / TeX Live 完整编译，双击 SyncTeX 双向回跳；AI 助手支持多文件工具读写、对比确认卡片与编译失败自动回滚。
- **引用防幻觉守卫与审稿回复（Rebuttal Workbench）**：自动交叉核验 `.tex` `\cite{}`、`.bib`、本地书库与 CrossRef，精准拦截未定义或疑似幻觉引用并一键补全；审稿回复工作台支持拆解审稿人 Concern、一键派发补实验任务至 ReadX Lab 课题群，并导出高亮修订版 `response_letter.tex`。

#### 05 · 学术演示稿、Office 实时预览与研究工作台

![论文演示稿：选择书库论文，右侧实时预览幻灯片](docs/images/promo/06-presentation.jpg)

- **PPT Studio & 原生 OMML 公式**：从书库论文或科研周报一键生成可编辑学术幻灯片，导出 `.pptx` 自动将 LaTeX 公式转换为 PowerPoint 原生可编辑 OMML 公式。
- **Office 实时预览与研究工作台**：内置 `genoffice-mcp` 与纯 Rust Office 预览抽屉（`.docx` / `.pptx` / `.xlsx` 实时增量高亮）；独立研究工作台打通科研日常与学业、多服务器实验日志、空间灵感池、会议截稿倒计时、GitHub Feed Pro 与周报自动化。

#### 06 · ReadX Lab：多智能体自动科研与全域助理「灵枢」

![ReadX Lab：科研协作流水线与课题群会话](docs/images/promo/09-research.jpg)

- **按任务组队的科研流水线**：内置 `Chief`、`Scout`、`Architect`、`Engineer`、`Runner (0-TOK)`、`Critic` 与 `Writer` 专业角色，按课题需求动态选配成员并严格执行评审收敛上限（`MaxReviewRejections = 2`），跨课题组按 `groupId::botId` 独立隔离。
- **常驻个人助理「灵枢」与生态接入**：灵枢贯穿邮箱、文献库、工作台待办、SSH 算力服务器与课题群；支持 `/mcp` 与 `/skill` 斜杠命令、对外 `POST /v1/mcp` 服务，以及 DeepSeek、OpenAI、Anthropic、通义千问、智谱 GLM、本地离线 Ollama / llama.cpp / LM Studio 与 Codex / Claude Code / Kimi Code / WorkBuddy CLI 路由。

---

### 构建与本地开发

环境要求：

- Rust 工具链 1.80+（Windows 需要 MSVC Build Tools）；
- 系统自带 WebView 运行时（Windows 为 WebView2，macOS 为 WKWebView）；
- 可选：Typst（默认主排版引擎，内置于运行包 `resources/typst/`）、Node.js ≥ 22.8（内置 `genoffice-mcp` 与备选 LeePDF 排版引擎）、本机 TeX 发行版（LaTeX Studio）、PaddleOCR / MinerU 服务（版面识别）。

```powershell
cargo run --release -p readx-app
```

前端如需重新构建（产物输出到 `web/apps/web/dist`，再同步至仓库根目录 `web-dist/`）：

```powershell
npm --prefix web install
npm --prefix web run build
```

常用参数与环境变量：

| 参数 / 变量 | 说明 |
| :--- | :--- |
| `--data-root <dir>` / `READX_DATA_ROOT` | 数据根目录 |
| `--static <dir>` / `READX_STATIC_DIR` | 前端静态资源目录 |
| `--port <n>` | 监听端口，默认 `18765` |
| `--devtools` | 打开 WebView 开发者工具 |
| `CBCT_RENDER_ENGINE_DIR` / `CBCT_NODE_BIN` | LeePDF 排版引擎目录与 Node 可执行文件 |
| `READX_RPR_TIMEOUT_SECS` | 单次排版超时秒数，默认 300 |

### 安全模型

- 服务只监听本机回环地址（loopback），并拒绝非回环 `Host` 请求；
- 除 `/healthz` 外所有 `/v1/*` 接口要求常量时间校验的 `Authorization: Bearer <token>`（日历 `.ics` 订阅与只读资源流支持等效会话令牌校验），token 每次启动随机生成；
- 外网抓取、会议模板下载、Webhook 推送与远程 HTTP MCP 均经过公网 IP 与重定向跳数安全校验，阻断回环与内网 SSRF；
- 注意：ReadX Lab 的终端、实验命令、SSH 节点执行等接口按设计可执行本机/远端命令，持有本地 token 即具备对应执行权限。

### 快捷键

- `Ctrl + 1..9`：快速切换核心工作区（书库 / 阅读器 / 对照 / 代码复现 / 演示稿 / LaTeX / 阅读日历 / ReadX Lab / 研究工作台）
- `Ctrl + E`：打开学术邮箱工作区（阅读器内选中文本时为侧边追问）
- `Ctrl + L`：阅读器划词引用至 AI 助教
- `Ctrl + K`：打开全局 Spotlight 搜索与命令面板
- `Ctrl + Shift + M` / `Esc`：切换或秒退摸鱼工作区

---

## English

**ReadX (`v2.5.6`, Rust edition)** is a local-first desktop workspace for **bilingual paper reading**, **multi-agent automated research (ReadX Lab)**, **Research Workbench & personal assistant ("Lingshu")**, **local LaTeX writing with Rebuttal Workbench & Citation Guard**, **live Office (`.docx`/`.pptx`/`.xlsx`) preview**, and **academic slide generation with native OMML math**. Built on a `tao` + `wry` native shell with an `axum` + `rusqlite` (SQLite WAL + CJK dual-stream FTS5) backend and **Typst** as the primary translation layout engine.

### Build from Source

```powershell
cargo run --release -p readx-app
```

### License

ReadX is released under the [MIT License](LICENSE). Third-party components retain their respective licenses and attributions.

---

<p align="center"><sub>ReadX · Local-First Research Reading & AutoResearch Workspace · Rust Edition</sub></p>
