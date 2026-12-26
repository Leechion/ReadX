<p align="center">
  <img src="web/apps/web/public/icon-512.png" alt="ReadX icon" width="88" height="88">
</p>

<h1 align="center">ReadX（Rust 版）</h1>

<p align="center">
  <strong>把论文读懂，把科研做完。</strong><br>
  本地优先的科研阅读、自动科研实验室（ReadX Lab）与 LaTeX 写作桌面工作区 · Rust 原生壳重构版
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

**ReadX** 是一套面向科研人员的一体化本地桌面工作区，将 **论文双语精读**、**多智能体自动科研（ReadX Lab）**、**3D 跨文献知识图谱**、**LaTeX 实时编译写作** 与 **学术演示稿生成** 整合在同一窗口内。所有论文、笔记、代码仓与实验产物默认保存在本机。

本仓库是 ReadX（当前 workspace 版本 `2.5.5`）的 **Rust 重构版**：用 Rust 重写桌面外壳与后端服务，界面由 React 19 + Vite 前端驱动，由系统 WebView（Windows 为 WebView2）承载。

### 一眼看懂 ReadX

![ReadX 书库：按课题建库、多词匹配全文检索](docs/images/promo/01-library.jpg)

| 模块 | 核心能力 |
| :--- | :--- |
| **ReadX Lab** | 7-Bot 科研协作流水线、全域个人助理「灵枢」、三档工具审批、MCP Market（精选 50+ 主流 MCP + 官方 Registry / GitHub 实时发现）、GitHub Skill 商店一键下载、课题级会话隔离 |
| **文献库与翻译** | PDF / EPUB / arXiv / DOI / URL 导入，OCR → 翻译 → 渲染 → 论文记忆四段可视流水线，断点续传与智能重译 |
| **双语阅读与批注** | 原文/译文并排同步翻页、保留双栏版面与公式、高亮翻译、手写页边笔记、VoiceStudio 语音速听与跨设备同步 |
| **AI 精读与图谱** | 带页码出处的论文问答、五步精读五重奏、跨文献 7 维实验对照、3D 双环知识图谱点云与 OpenAlex 引用网络 |
| **LaTeX Studio** | 本机真实项目编辑（Monaco）、实时编译与多趟完整编译双模式、对话修改确认卡片、编译自动修复回滚与 SyncTeX |
| **汇报与效率工具** | 一键生成可编辑学术 PPT、按流程独立路由模型与 CLI（Codex / Claude Code / Kimi Code / WorkBuddy）、`Alt` 双层快捷轮盘、摸鱼工作区 |

![ReadX 工作流：导入论文 → 识别与翻译 → 双语阅读 → AI 精读 → 汇报输出](docs/images/readx-workflow.svg)

---

## 架构改动说明

与原版（Electron 主进程 + Go HTTP 服务 + React 前端）相比，本版本的改动集中在 **桌面容器** 与 **本地后端** 两层，前端与产品功能保持一致：

- **去掉 Electron 运行时依赖**：桌面外壳改为 `tao` + `wry` 单进程原生壳，支持 Windows 11 无边框圆角一体化标题栏、按需创建 6 个 WebView 窗口（主窗 / Alt 快捷轮盘 / 桌面宠物 / 屏幕顶栏灵动岛 / 右侧灵枢 Dock / openSkydive 悬浮控制条）以及每 2 小时自动检查 GitHub Releases 更新；
- **后端 Go → Rust**：HTTP 服务改为 axum（`/v1/*` 330+ 条路由注册），持久化改为 rusqlite（SQLite WAL）+ 文件系统，SSE 实时事件流、Bearer/回环 Host 校验与后台定时调度全部保留；
- **译文排版引擎**：默认主引擎为 **Typst**（高清晰度公式与双栏重排），同时兼容 `rendering-engine`（LeePDF，Node + fontkit + MathJax）与 `cjk_pdf.rs` 纯 Rust 逐框覆盖降级实现（lopdf + TrueType Identity-H 字体子集化），并支持接入 PaddleOCR 服务获取真实版面做按块翻译；
- **领域能力拆分为独立 crate**：AI 客户端、LaTeX 编译、Lab 流水线、openSkydive 桌面操控引擎均为独立 Rust 实现。

```
┌─ readx-app（原生壳，单进程）────────────────────────────────┐
│  tao 事件循环：主窗 / Alt 轮盘 / 桌宠 / 灵动岛 / 灵枢 Dock / │
│  openSkydive HUD 共 6 个 WebView 按需创建                    │
│  Win32 融合标题栏 & 全局钩子 · 自动更新 · 备份 ZIP           │
│      │ 加载 http://127.0.0.1:<port> + 注入 token/IPC 脚本    │
│      ▼                                                      │
│  React 19 + Vite 前端（web-dist/）──HTTP /v1/* + SSE──┐       │
│                                                       ▼       │
│  readx-server（tokio 线程）：axum 330+ 条路由注册             │
│      ├─ readx-ai / readx-latex / readx-lab / readx-core      │
│      ├─ openskydive-core（Computer Use 桌面操控核心）         │
│      └─ SQLite（app/data/v2/reader.db, WAL）+ 文件系统        │
└─────────────────────────────────────────────────────────────┘
```

### Workspace 架构

| Crate | 职责 | 状态 |
| :--- | :--- | :--- |
| `crates/readx-core` | 领域模型、数据目录解析、路径安全校验、主题 Token | 使用中 |
| `crates/readx-ai` | OpenAI / Anthropic 兼容异步客户端、凭证登录与刷新、SSE 与工具调用解析 | 使用中 |
| `crates/readx-latex` | LaTeX 工程文件树、本机 TeX 多趟真实编译（引擎白名单）、日志诊断、SyncTeX、快照回滚 | 使用中 |
| `crates/readx-lab` | ReadX Lab 7-Bot 协作流水线、跨课题组 `groupId::botId` 隔离、Git 工作树与 Diff、Shell 执行 | 使用中 |
| `crates/openskydive-core` | 移植自 ThinkFlowLab/openSkydive 的桌面操控（Computer Use）核心引擎（backend / tracker / Esc×2 急停） | 使用中 |
| `crates/readx-server` | axum HTTP 服务（`/v1/*` 与静态资源）、SQLite 持久化、SSE、MCP Market、GitHub Skill 商店、后台定时调度、OCR / 翻译 / Typst 排版管线 | 使用中 |
| `crates/readx-app` | `tao` + `wry` 原生壳、Win11 融合标题栏、IPC 桥、Win32 钩子、6 个 WebView 窗口、自动更新、备份/恢复 | 使用中 |

---

### 核心功能巡览

#### 01 · 文献库与多渠道导入

![文献库：按课题建库、书架收藏、全文检索与顶会推荐](docs/images/promo/01-library.jpg)

- **按课题建库**：支持全部文档、书架、收藏、阅读状态与阅读计划；提供 MICCAI、CVPR、ICCV、ECCV、NeurIPS、ICLR、AAAI、TMI 等顶会顶刊每日论文推荐。
- **灵活导入**：拖拽本地 PDF / EPUB，或通过 arXiv 编号、DOI、URL 直接拉取入库。
- **可视处理流水线**：OCR → 翻译 → 渲染 → 论文记忆四段进度逐页可见，支持断点续传、一键重新处理与复用已有识别结果的无损重译。

#### 02 · 双语对照阅读与批注

![阅读器：左栏章节目录，保留论文原版版面](docs/images/promo/03-bilingual.jpg)

- **保版面阅读**：双栏论文、数学公式与图表按原版位置呈现，支持双语 / 仅原文 / 仅译文切换、章节目录直达与带批注 PDF 导出。
- **高亮、翻译与页边笔记**：选中段落或公式即可高亮、整段翻译、创建可拖拽页边笔记，或一键送入右侧 AI 助教继续追问。
- **跨文献对照**：2–4 篇论文的 7 维实验配置并排对照，一键汇总书架全部论文的 SOTA 指标并导出 LaTeX booktabs 三线表。

![跨文献对照：并排比较实验配置，或一键汇总 SOTA 指标](docs/images/promo/03-compare.jpg)

#### 03 · AI 精读与代码复现

- **带出处的上下文问答**：回答自动标注 `Page` / `Fig.` / `Sec.` 线索，点击直跳原文对应页。
- **精读五重奏**：将论文拆为 **实验动机 → 方法公式 → 实验配置 → 结果分析 → 代码复现** 五个独立章节，可单独生成、保存与导出。

![精读五重奏结构图](docs/images/readx-quintet.svg)

- **代码复现清单**：从精读五重奏生成环境、依赖、资源成本、关键缺失与风险分组的复现清单，支持粘贴 AI 产出的复现分析 JSON。

![代码复现：按分组整理复现要点与风险](docs/images/promo/05-reproduction.jpg)

#### 04 · 3D 知识图谱与阅读统计

![知识图谱：跨文献实体点云与关系网络](docs/images/promo/04-graph.jpg)

- **跨文献实体点云**：呈现跨文献实体与关系，点击节点可查带页码的逐字原文依据并回跳阅读器，保留矩阵对照视图。
- **书目导出与引用统计**：支持 BibTeX / RIS 导出、OpenAlex 引用网络查询与阅读日历热力图统计。

![阅读日历：近一年每天打开过的论文热力图](docs/images/promo/08-calendar.jpg)

#### 05 · LaTeX Studio：本地写作与实时编译

![LaTeX Studio：本机 TeX 真实编译的磁盘项目列表](docs/images/promo/07-latex.jpg)

- **真实磁盘项目**：内置可编译模板，支持 Overleaf ZIP 导入/导出；Monaco 编辑器提供 LaTeX 高亮、`\cite`/`\ref` 真实补全与未定义引用波浪线提示。
- **双模式编译**：**实时编译**（`rtex` 增量排版）与 **完整编译**（本机 MiKTeX / TeX Live 多趟收敛至行号准确），内置 HiDPI PDF 预览器与双击 SyncTeX 回跳源码。
- **对话修改确认卡片 & 自动修复**：AI 修改通过对比确认卡片审核后才写入；自动修复严格按「源码快照 → 写入 → 真实编译 → 错误未降自动回滚」执行。

#### 06 · 学术演示稿 & 多模型/CLI 路由

![论文演示稿：选择书库论文，右侧实时预览幻灯片](docs/images/promo/06-presentation.jpg)

- **PPT Studio**：从书库选定论文一键生成可编辑学术幻灯片，边生成边预览，支持自定义模板。
- **灵活模型路由**：内置 DeepSeek、OpenAI、Anthropic、OpenRouter、通义千问、智谱 GLM、月之暗面、火山引擎等预设，支持 **Codex / Claude Code / Kimi Code / WorkBuddy** CLI 直连，可按流程（翻译 / 问答 / 精读 / LaTeX / Lab）独立配置模型与推理强度。

#### 07 · ReadX Lab：多智能体自动科研实验室

![ReadX Lab：7-Bot 科研流水线与课题群会话](docs/images/promo/09-research.jpg)

- **7-Bot 科研协作流水线**：内置 `Chief`（总管统筹）、`Scout`（全网学术检索）、`Architect`（实验方案架构）、`Engineer`（代码实验）、`Runner (0-TOK)`（零 Token 算力命令执行）、`Critic`（审稿质检）与 `Writer`（论文执笔），按接力棒顺序推进，每一步自动向课题群汇报。
- **跨课题组严格隔离**：每个课题群绑定独立工作区与代码仓路径，成员私聊会话按 `groupId::botId` 隔离，切换课题即可独立查看进度。
- **独立右侧工作台**：Review（逐行 Diff 与行数统计）、Files（在线编辑）、Terminal（真实命令执行）、Browser（本地端口预览）与 Tasks（后台任务）。
- **三档工具审批**：可配置工具权限审批与执行方案确认卡片，思考过程与工具调用支持折叠聚合。

---

### 构建与本地开发

环境要求：

- Rust 工具链 1.80+（Windows 需要 MSVC Build Tools）；
- Windows 需系统自带的 WebView2 Runtime；
- 可选：Typst（默认主排版引擎，内置于运行包 `resources/typst/`）、Node.js ≥ 22.8（备选 LeePDF 排版引擎）、本机 TeX 发行版（LaTeX Studio）、PaddleOCR 服务（真实版面识别）。

```powershell
cargo run --release -p readx-app
```

前端如需重新构建（产物输出到 `web/apps/web/dist`，再复制为仓库根目录的 `web-dist/`）：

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

> 仓库不提交本机运行期打包产物 `resources/python/`、`resources/typst/`、`resources/node_modules/`，克隆后请从原版发行包复制到 `resources/`，或用 `READX_RESOURCES_DIR`、`CBCT_RENDER_ENGINE_DIR` 等环境变量指向。

### 安全模型

- 服务只监听 `127.0.0.1`，并拒绝非回环 `Host` 请求；
- 除 `/healthz` 外所有 `/v1/*` 接口要求 `Authorization: Bearer <token>`，token 每次启动随机生成；
- CORS 仅放行本地来源；
- 注意：ReadX Lab 的终端、实验命令、SSH 节点执行等接口按设计可以执行本机命令，能拿到本地 token 即可执行任意命令。

### 快捷键

- `Ctrl + 1..9`：快速切换 9 大工作区（书库 / 阅读器 / 对照 / 3D 图谱 / 代码复现 / 演示稿 / LaTeX / 日历 / ReadX Lab）
- `Ctrl + K`：打开全局命令面板
- `Ctrl + Shift + M`：切换摸鱼工作区（内置 2048 + 护眼小说阅读）
- `Esc`：从摸鱼模式秒回科研工作区

### 隐私说明

论文文件、高亮批注、阅读进度、LaTeX 项目与研究数据均默认保存在本机。仅在你主动调用 AI 翻译、问答、LaTeX 辅助或 ReadX Lab 时，相关上下文会发送至你自行配置的模型服务。API 密钥仅保存在本机，请勿提交到代码仓库。

---

## English

**ReadX (Rust edition)** is a Rust rewrite of the ReadX desktop workspace for **bilingual paper reading**, **multi-agent automated research (ReadX Lab)**, **3D knowledge graphs**, **local LaTeX writing**, **MCP Market & GitHub Skill Store**, and **academic slide generation**. The React 19 front-end is hosted by the system WebView via a `tao` + `wry` native shell, with the backend powered by an axum + rusqlite Rust server. Translation rendering uses **Typst** as the primary layout engine, with fallback support for LeePDF (Node + MathJax) and a pure-Rust overlay renderer built on lopdf with subsetted CJK TrueType fonts.

### Build from Source

```powershell
cargo run --release -p readx-app
```

Requirements: Rust 1.80+ with MSVC Build Tools (Windows), WebView2 Runtime, and optionally Typst / Node.js ≥ 22.8 for alternative translation rendering backends.

### License

ReadX is released under the [MIT License](LICENSE). Third-party components retain their respective licenses and attributions.

---

<p align="center"><sub>ReadX · Local-First Research Reading & AutoResearch Workspace · Rust Edition</sub></p>
