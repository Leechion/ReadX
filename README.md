<p align="center">
  <img src="windows/apps/web/public/icon-512.png" alt="ReadX icon" width="88" height="88">
</p>

<h1 align="center">ReadX</h1>

<p align="center">
  <strong>把论文读懂，把科研做完。</strong><br>
  本地优先的科研阅读、自动科研实验室（ReadX Lab）与 LaTeX 写作桌面工作区 · Windows / macOS
</p>

<p align="center">
  <a href="https://github.com/Leechion/ReadX/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Leechion/ReadX?style=flat-square&color=2f6f59"></a>
  <a href="https://github.com/Leechion/ReadX/actions/workflows/release-windows.yml"><img alt="Windows build" src="https://img.shields.io/github/actions/workflow/status/Leechion/ReadX/release-windows.yml?branch=main&label=Windows&style=flat-square"></a>
  <a href="https://github.com/Leechion/ReadX/actions/workflows/build-macos.yml"><img alt="macOS build" src="https://img.shields.io/github/actions/workflow/status/Leechion/ReadX/build-macos.yml?branch=main&label=macOS&style=flat-square"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-4f8f73?style=flat-square"></a>
</p>

<p align="center">
  <a href="#中文">简体中文</a> ·
  <a href="#readx-lab多智能体自动科研实验室">ReadX Lab</a> ·
  <a href="#核心功能巡览">功能巡览</a> ·
  <a href="#下载与开始使用">下载安装</a> ·
  <a href="#english">English</a> ·
  <a href="windows/README.md">开发文档</a>
</p>

---

## 宣传视频

https://github.com/user-attachments/assets/1b377a2a-c36d-4e51-9923-feb28d1912d2

<p align="center"><a href="docs/media/ReadX.mp4">下载原始高清 MP4</a> · <a href="docs/media/ReadX-宣传片-绿色版.mp4">下载绿色版 MP4</a></p>

---

## 中文

**ReadX** 是一套面向科研人员的一体化本地桌面工作区，将 **论文双语精读**、**多智能体自动科研（ReadX Lab）**、**3D 跨文献知识图谱**、**LaTeX 实时编译写作** 与 **学术演示稿生成** 整合在同一窗口内。所有论文、笔记、代码仓与实验产物默认保存在本机。

> **最新版本 [`v2.1.3`](https://github.com/Leechion/ReadX/releases/tag/v2.1.3)**：全新上线 **ReadX Lab 7-Bot 科研流水线**、**独立右侧工作台 `WorkbenchPanel`**（Review / Files / Terminal / Browser / Tasks）、**LeiBox 动效组件体系**、**官方文件类型图标**、**全站 Google Sans 字体**、**跨课题组成员会话严格隔离**与**多 Bot 并发性能优化**。完整变更见 [`v2.1.3 发布说明`](windows/release-notes/v2.1.3.md)。

### 一眼看懂 ReadX

![ReadX 封面：读论文、做标注、写想法，也都在一处](docs/images/promo/01-cover.jpg)

| 模块 | 核心能力 |
| :--- | :--- |
| **ReadX Lab** | 7-Bot 科研协作流水线、三档工具审批、独立右侧工作台（Diff / Files / Terminal / Browser / Tasks）、科研 Skill 分配、课题级会话隔离 |
| **文献库与翻译** | PDF / EPUB / arXiv / DOI / URL 导入，OCR → 翻译 → 渲染 → 论文记忆四段可视流水线，断点续传与智能重译 |
| **双语阅读与批注** | 原文/译文并排同步翻页、保留双栏版面与公式、高亮翻译、手写页边笔记、VoiceStudio 语音速听与跨设备同步 |
| **AI 精读与图谱** | 带页码出处的论文问答、五步精读五重奏、跨文献 7 维实验对照、3D 双环知识图谱点云与 OpenAlex 引用网络 |
| **LaTeX Studio** | 本机真实项目编辑（Monaco）、`rtex` 实时编译与多趟完整编译双模式、对话修改确认卡片、编译自动修复回滚、Google PDF 风格预览与 SyncTeX |
| **汇报与效率工具** | 一键生成可编辑学术 PPT、按流程独立路由模型与 CLI（Codex / Claude Code / Kimi Code / WorkBuddy）、`Alt` 双层快捷轮盘、桌面伴侣与摸鱼书架 |

![ReadX 工作流：导入论文 → 识别与翻译 → 双语阅读 → AI 精读 → 汇报输出](docs/images/readx-workflow.svg)

---

### ReadX Lab：多智能体自动科研实验室

在 ReadX 内部直接把“读论文”延伸到“做研究”：

- **7-Bot 科研协作流水线**：内置 `Chief`（总管统筹）、`Scout`（全网学术检索与文献侦察）、`Architect`（实验方案架构）、`Engineer`（代码实验）、`Runner (0-TOK)`（零 Token 算力命令执行）、`Critic`（审稿质检）与 `Writer`（论文执笔），按单接力棒顺序推进，每一步都有清晰交付物并自动向课题群汇报。
- **跨课题组严格隔离**：每个课题群绑定独立工作区与代码仓路径，各课题组内的成员私聊会话按 `groupId::botId` 严格隔离，切换课题即可独立查看进度或 1v1 纠偏，互不串线。
- **独立右侧工作台 `WorkbenchPanel` & `Overview` 菜单**：
  - **Review**：逐行变更文件清单，展示官方文件类型图标（Go / React / TS / Python / Markdown / LaTeX / BibTeX / JSON 等）与真实 `+新增 / -删除` 行数统计，支持切换变更 Diff 与只读源码、校验冻结评测区完整性。
  - **Files**：工作区目录浏览、文件在线编辑与 `Ctrl/Cmd+S` 直接保存。
  - **Terminal**：在课题群工作目录内执行真实命令（Windows PowerShell / Unix `sh`），展示退出码、耗时、`stdout`/`stderr` 与 `↑`/`↓` 历史命令。
  - **Browser**：内置地址栏、前进/后退/刷新、外链打开与本地常用端口（`3000` / `5173` / `8000`）快捷预览。
  - **Tasks**：集中查看当前课题群后台任务（支持恢复/取消）、实验记录与定时计划。
- **三档工具审批与嵌入式轨迹**：支持可配置工具权限审批与执行方案确认卡片；思考过程与工具调用采用无边框背景嵌入样式，支持折叠聚合与多 Bot 并发防抖优化。
- **科研 Skill 与模型集中管理**：内置 Nature / CCFA / ReadX Research 等科研 Skill 包并支持按 Bot 灵活分配；供应商与自选模型统一管理，支持按 Bot 指定不同模型与推理强度。

---

### 核心功能巡览

#### 01 · 文献库与多渠道导入

![导入论文：拖拽 PDF / EPUB 或按 arXiv 编号、DOI、URL 导入](docs/images/promo/03-import.jpg)

- **按课题建库**：支持全部文档、书架、收藏、阅读状态与阅读计划；右侧提供 MICCAI、CVPR、ICCV、ECCV、NeurIPS、ICLR、AAAI、TMI 等顶会顶刊每日论文推荐。
- **灵活导入**：拖拽本地 PDF（最大 512 MB）/ EPUB（最大 100 MB），或通过 arXiv 编号、DOI、URL 直接拉取入库。
- **可视处理流水线**：OCR → 翻译 → 渲染 → 论文记忆四段进度逐页可见，支持断点续传、一键重新处理与复用已有识别结果的无损重译。

![处理进度：OCR、翻译、渲染与论文记忆四段流水线](docs/images/promo/04-processing.jpg)

#### 02 · 双语对照阅读、批注与语音速听

![双语阅读：左栏章节目录，中间原文页，右侧译文页](docs/images/promo/05-bilingual-reading.jpg)

- **保版面并排阅读**：双栏论文、数学公式与图表按原版位置对照呈现，支持双语 / 仅原文 / 仅译文切换、章节目录直达与带批注 PDF 导出。
- **高亮、翻译与页边手写笔记**：选中段落或公式即可高亮、整段翻译、创建可拖拽页边笔记，或一键送入右侧 AI 助教继续追问。
- **语音速听**：支持系统音色及本机 VoiceStudio 音色（默认 `127.0.0.1:3900`，可通过 `READX_VOICESTUDIO_PORT` 自定义）朗读本页原文、译文或选中片段，并支持录制声音克隆。
- **跨设备同步**：支持坚果云 WebDAV（本机加密存储密码）或 OneDrive 本地同步目录合并书库、阅读进度与笔记。

![高亮与批注：选中段落高亮、整段翻译并送入 AI 助教](docs/images/promo/06-highlights.jpg)

#### 03 · AI 助教、精读五重奏与全库对照

![AI 助教：回答附带 Page / Fig / Sec 页码线索](docs/images/promo/07-ai-assistant.jpg)

- **带出处的上下文问答**：回答自动标注 `Page` / `Fig.` / `Sec.` 线索，点击直跳原文对应页。
- **精读五重奏**：将论文拆为 **实验动机 → 方法公式 → 实验配置 → 结果分析 → 代码复现** 五个独立章节，右侧固定 5 步轨道，可单独生成、保存与导出。
- **全文检索与跨文献对照**：支持 `Ctrl+K` 全局命令面板、`Ctrl/Cmd+F` 页内查找、全库逐页全文检索，以及 2–4 篇论文的 7 维实验配置并排对照。

![精读五重奏：实验动机、方法公式、实验配置、结果分析、代码复现五个独立章节](docs/images/promo/08-deep-reading.jpg)

![精读五重奏结构图](docs/images/readx-quintet.svg)

#### 04 · 3D 知识图谱与引用网络

![知识图谱：双环同心点云，内环是跨文献共享的实体，外圈是单篇实体，最外层是论文](docs/images/promo/11-knowledge-cloud.png)

- **双环同心点云**：基于 Three.js（WebGL 懒加载）呈现跨文献实体与关系——内环为多篇共享共识，外圈为单篇实体，最外层为论文节点；点击节点可查带页码的逐字原文依据并回跳阅读器。保留矩阵对照视图。
- **书目导出与引用统计**：支持 BibTeX / RIS 导出、OpenAlex 引用网络查询（7 天缓存）与阅读日历热力图统计。

#### 05 · LaTeX Studio：本地写作与实时编译

![LaTeX Studio：左侧项目文件树、中间 Monaco 编辑器、右上编译状态与诊断、右下是本机 TeX 编译出的真实 PDF](docs/images/promo/12-latex-studio.png)

- **真实磁盘项目**：内置可编译模板，支持 Overleaf ZIP 导入/导出；Monaco 编辑器提供 LaTeX 高亮、`\cite`/`\ref` 真实补全与未定义引用波浪线提示。
- **双模式编译与 Google PDF 风格预览**：支持 **实时编译**（`rtex` + LuaLaTeX 增量排版）与 **完整编译**（本机 MiKTeX / TeX Live 多趟收敛至行号准确）；内置 HiDPI PDF 预览器支持文本拖选、引用跳转与回退历史（`Alt+←`）、目录缩略图与双击 SyncTeX 回跳源码。
- **对话修改确认卡片 & 自动修复**：AI 修改通过对比确认卡片审核后才写入；开启自动修复时严格按「源码快照 → 写入 → 真实编译 → 错误未降自动回滚」执行，且支持为 LaTeX 单独指定模型。

![示例：发送修改要求后，对话中出现目标文件、修改说明和「确认修改／取消修改」卡片](docs/images/promo/16-latex-chat-approval.png)

![自动修复：写入前自动快照、写后编译验证；支持一键回滚](docs/images/promo/13-latex-ai-autofix.png)

#### 06 · 学术演示稿 & 多模型/CLI 路由

![论文演示稿：选择书库论文，右侧实时预览幻灯片](docs/images/promo/09-ppt-studio.jpg)

![AI 助手设置：多模型服务商预设、模型与推理强度配置](docs/images/promo/10-ai-settings.jpg)

- **PPT Studio**：从书库选定论文一键生成可编辑学术幻灯片，边生成边预览，支持自定义模板。
- **灵活模型路由**：内置 DeepSeek、OpenAI、Anthropic、OpenRouter、通义千问、智谱 GLM、月之暗面、火山引擎等预设，支持自定义 HTTP 端点测速及 **Codex / Claude Code / Kimi Code / WorkBuddy** CLI 直连，可按流程（翻译 / 问答 / 精读 / LaTeX / Lab）独立配置模型与推理强度。

#### 07 · Alt 快捷轮盘、桌面伴侣与摸鱼工作区

- **Alt 双层快捷轮盘**：桌面端按住 `Alt`（macOS 为 `Option`）约 0.26 秒在鼠标旁呼出双层轮盘，快速切换书库、工作台、PPT、LaTeX 与摸鱼模式；关闭主窗口自动最小化至托盘保留后台任务。
- **摸鱼工作区与拉绳挂件**：点击顶部可拖拽挂件（或 `Ctrl+Shift+M`）以淡绿色漫画窗帘动画切换至本地小说/漫画书架（支持 TXT / EPUB / CBZ、Project Gutenberg / Legado 书源、摸鱼周报、2048 与下班倒计时），按 `Esc` 秒回科研界面。

<p align="center">
  <img src="docs/images/promo/17-leisure-curtain.png" alt="淡绿色漫画窗帘合拢转场" width="48%">
  <img src="docs/images/promo/18-leisure-shelf.png" alt="摸鱼书架与拉绳挂件" width="48%">
</p>

<details>
<summary>挂件来源与致谢</summary>

- **设计参考**：顶部悬挂角色与拉绳切换入口借鉴自 [elysia395/dsh-wallpaper-engine](https://github.com/elysia395/dsh-wallpaper-engine)（DSH Wallpaper Engine）。
- **素材署名**：Qwen 挂件取自上游 `ROPE_IMG_QWEN`（保存于 `windows/apps/web/public/slack/qwen.png`），角色二创基础来自 B 站 UP 主 [ZipZipPipe](https://space.bilibili.com/4168597)，见[上游素材说明](https://github.com/elysia395/dsh-wallpaper-engine/blob/main/assets/readme/SOURCES.md)。角色与图片权利归各自权利人所有。

</details>

---

### 下载与开始使用

1. 前往 [**GitHub Releases**](https://github.com/Leechion/ReadX/releases/latest) 下载最新安装包：
   - **Windows x64**：[`ReadX-Setup-2.1.3.exe`](https://github.com/Leechion/ReadX/releases/download/v2.1.3/ReadX-Setup-2.1.3.exe)（`.blockmap` 与 `latest.yml` 仅用于应用内自动更新）
   - **macOS**：下载对应 `.dmg` 安装包
2. 启动后在 **AI 助手设置** 中配置模型服务商或直连本地 CLI（Codex / Claude Code / Kimi Code / WorkBuddy）。

#### macOS 首次启动说明

将 `ReadX.app` 拖入「应用程序」后，若被 Gatekeeper 拦截，可在终端中执行：

```sh
xattr -cr /Applications/ReadX.app
```

（若仍提示未签名开发者，可临时执行 `sudo spctl --master-disable`，首次打开后再用 `sudo spctl --master-enable` 恢复。）

### 技术栈与本地开发

| 层次 | 技术实现 |
| :--- | :--- |
| **前端应用** | React 19 + TypeScript + Vite 8 + Tailwind CSS + Monaco Editor + Three.js + PDF.js + LeiBox UI |
| **本地后端** | Go 1.27 + SQLite（WAL）+ SSE 实时事件流 + 原生工具调用循环 |
| **桌面容器** | Electron 44（固定 `readx://app` Origin + 自动更新 + 托盘常驻 + Alt 轮盘） |
| **排版与翻译** | Python 3.12（PyMuPDF / pikepdf）+ Typst + `rtex` + 本机 TeX 发行版 |

Windows 本地开发（需 Node.js 22.8+ 与 Go 1.27+）：

```powershell
cd windows
npm ci
npm run dev
```

更多构建、打包与测试说明见 [`windows/README.md`](windows/README.md) 与 [`macos/README.md`](macos/README.md)。

### 隐私说明

论文文件、高亮批注、阅读进度、LaTeX 项目与研究数据均默认保存在本机。仅在你主动调用 AI 翻译、问答、LaTeX 辅助或 ReadX Lab 时，相关上下文会发送至你自行配置的模型服务。API 密钥仅保存在本机，请勿提交到代码仓库。

---

## English

**ReadX** is a local-first desktop workspace for **bilingual paper reading**, **multi-agent automated research (ReadX Lab)**, **3D knowledge graphs**, **local LaTeX writing**, and **academic slide generation** on Windows and macOS.

> **Latest Release [`v2.1.3`](https://github.com/Leechion/ReadX/releases/tag/v2.1.3)**: Introduces the **ReadX Lab 7-Bot AutoResearch pipeline**, standalone right **WorkbenchPanel** (`Review` / `Files` / `Terminal` / `Browser` / `Tasks`) powered by **LeiBox UI**, per-file diff line stats with **official file-type SVG icons**, unified **Google Sans** typography, **per-group isolated member sessions**, and multi-bot streaming performance optimizations.

### Highlights

- **ReadX Lab (7-Bot AutoResearch)** — Structured `Chief → Scout → Architect → Engineer → Runner (0-TOK) → Critic ↔ Writer` research workflow with 3-tier tool approval, execution plan cards, per-group isolated member chats (`groupId::botId`), web academic search, assignable research skill packs (Nature / CCFA / ReadX), and Antigravity-style background-embedded thinking & tool traces.
- **Right WorkbenchPanel & Overview Menu** — Elastic-resizable LeiBox side workbench with **Review** (per-file git diff list with `+add / -del` counts, official file-type icons, Monaco diff/source viewer, frozen eval-zone integrity check), **Files** (browse/edit/save), **Terminal** (real workspace shell execution with exit codes, timing & command history), **Browser** (live iframe preview + localhost port shortcuts), and **Tasks** (background works, experiment runs & schedules).
- **Library, Import & Visible Pipeline** — Project-based shelves, daily conference/journal recommendations, drag-and-drop PDF/EPUB or arXiv/DOI/URL import, and a resumable `OCR → Translate → Render → Paper Memory` pipeline.
- **Bilingual Reader & Annotations** — Side-by-side original and translated pages preserving two-column layouts and equations, highlights, draggable margin notes, VoiceStudio TTS / voice cloning, and WebDAV / OneDrive folder sync.
- **AI Assistant, Deep-Reading Quintet & Cross-Paper Compare** — Page/figure-cited Q&A, 5-step deep-reading rail (Motivation, Methods, Setup, Results, Reproduction), library-wide full-text search, and 7-dimension cross-paper comparison tables.
- **3D Knowledge Graph & Citations** — Lazy-loaded Three.js dual-ring entity point cloud with page-anchored verbatim evidence, matrix view, BibTeX/RIS export, OpenAlex citation network, and reading calendar stats.
- **LaTeX Studio** — Real on-disk `.tex`/`.bib` editing in Monaco, dual-mode **Live Compile** (`rtex` + LuaLaTeX) & **Compile** (multipass MiKTeX / TeX Live), chat edit-approval cards, snapshot-backed compile autofix with rollback, and a Chrome-style HiDPI PDF viewer with SyncTeX.
- **PPT Studio, Multi-Provider Routing & Leisure Mode** — One-click editable slide decks, per-workflow model & CLI routing (Codex, Claude Code, Kimi Code, WorkBuddy), `Alt` / `Option` radial launcher wheel, and a pale-green comic-curtain toggle to a local novel/comic shelf (`Ctrl+Shift+M`).

### Download & Build from Source

Download the latest Windows or macOS installer from [GitHub Releases](https://github.com/Leechion/ReadX/releases/latest).

Windows local development requires **Node.js 22.8+** and **Go 1.27+**:

```powershell
cd windows
npm ci
npm run dev
```

For macOS setup and packaging, see [`macos/README.md`](macos/README.md).

### License

ReadX is released under the [MIT License](LICENSE). Third-party components and character assets retain their respective licenses and attributions.

---

<p align="center"><sub>ReadX · Local-First Research Reading & AutoResearch Workspace · Windows & macOS</sub></p>
