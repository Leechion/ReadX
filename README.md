# ReadX Rust（Rust 后端 + 系统 WebView 原生壳）

ReadX v2.1.3 的 Rust 重构版：用 **Rust 重写桌面外壳与后端服务**，界面继续复用原版的 React 19 + Vite 前端，由系统 WebView 承载。

与原版（Electron 主进程 + Go HTTP 服务 + React 前端）相比：

- 去掉了 Electron 运行时依赖，不再随包分发 Chromium；Node.js 仅在启用原版 LeePDF 排版引擎时必须（找不到引擎/Node 时自动降级到纯 Rust 渲染）；
- 后端由 Go 改为 Rust（axum + rusqlite + reqwest）；
- 译文排版优先调用原版 `rendering-engine`（LeePDF，Node + fontkit + MathJax 直接输出 PDF 叠加层，再经 `render-translated-pdf.cjs` 合并回原 PDF），支持公式排版、中文避头尾断行与字体度量；引擎缺失时降级到 `cjk_pdf.rs` 的纯 Rust 逐框覆盖实现；
- **界面不是原生 GPU 重绘**：没有使用 `eframe` / `egui` / `wgpu`，UI 仍是 `web-dist/` 里的 React 应用，运行在系统 WebView 中（Windows 为 WebView2，由 `wry` 提供）；
- 原 Electron preload 暴露的 8 组全局桥接对象（`window.__CBCT_V2__`、`window.__READX_*` 等）由注入脚本 + Rust IPC 兼容层提供，前端代码无需改动。

```
┌─ readx-app（原生壳，单进程）──────────────────────────────┐
│  tao 事件循环：主窗 / Alt 轮盘 / 桌宠 3 个 WebView 按需创建   │
│  Win32 全局键鼠钩子 · rfd 文件对话框 · 备份 ZIP             │
│      │ 加载 http://127.0.0.1:<port> + 注入 token/IPC 脚本   │
│      ▼                                                     │
│  React 19 + Vite 前端（web-dist/）──HTTP /v1/* + SSE──┐      │
│                                                       ▼      │
│  readx-server（tokio 线程）：axum 233 条路由／285 个 handler │
│      ├─ readx-ai / readx-latex / readx-lab / readx-core     │
│      └─ SQLite（app/data/v2/reader.db, WAL）+ 文件系统       │
└────────────────────────────────────────────────────────────┘
```

## Workspace 架构

| Crate | 职责 | 状态 |
| :--- | :--- | :--- |
| `crates/readx-core` | 领域模型、数据目录解析、路径安全校验、主题 Token、2048 小游戏 | 使用中 |
| `crates/readx-ai` | OpenAI / Anthropic 兼容异步客户端、WorkBuddy 凭证登录与刷新、本机 Magpie 网关探测、SSE 与工具调用解析 | 使用中 |
| `crates/readx-latex` | 安全相对路径校验、LaTeX 工程文件树、本机 TeX 多趟真实编译（引擎白名单）、日志诊断、SyncTeX、快照回滚 | 使用中 |
| `crates/readx-lab` | ReadX Lab 7-Bot 协作流水线、跨课题组 `groupId::botId` 隔离、Git 工作树与 Diff、Shell 执行 | 使用中 |
| `crates/readx-server` | axum HTTP 服务（`/v1/*` 与静态资源）、SQLite 持久化、Bearer/回环 Host 校验、SSE、后台定时调度 | 使用中 |
| `crates/readx-app` | `tao` + `wry` 原生壳、IPC 桥、Win32 钩子、三个 WebView 窗口、备份/恢复 | 使用中 |
| `crates/readx-db` | SQLite schema、FTS5 全文索引等早期存储层实现 | **预留，未被依赖** |
| `crates/readx-graph` | 3D 双环力导向布局算法与轨道相机 | **预留，未被依赖** |

> 已知不足：`readx-db` 中的 FTS5 全文索引尚未接入服务端，`readx-server` 目前的 `/v1/search` 是对 `document_pages` 的 LIKE 扫描；`readx-graph` 也还没有被任何 crate 引用。

## 构建与运行

环境要求：

- Rust 工具链 1.80+（Windows 需要 MSVC Build Tools，即 VS 开发人员命令行环境）；
- Windows 需系统自带的 WebView2 Runtime；
- 可选外部工具：TeX 引擎（`pdflatex` / `xelatex` / `lualatex`、`bibtex` / `biber`）、`git`、`ssh`（远程算力节点）、Node.js ≥ 22.8（原版 LeePDF 排版后端）。

> 仓库不提交本机运行期打包产物 `resources/python/`、`resources/typst/`、`resources/node_modules/`（体积大且含平台二进制），克隆后请从原版 `.retain-runtime` / 发行包复制到 `resources/`，或用 `READX_RESOURCES_DIR`、`CBCT_RENDER_ENGINE_DIR`、`CBCT_TRANSLATED_PDF_FONT_DIR`、`CBCT_NODE_BIN` 等环境变量指向；`resources/rendering-engine`、`resources/fonts`、`resources/vendor/leepdf`、`resources/scripts` 已随仓库提供。

```powershell
cargo run --release -p readx-app
```

前端如需重新构建（产物输出到 `web/apps/web/dist`，再复制为仓库根目录的 `web-dist/`）：

```powershell
npm --prefix web install
npm --prefix web run build
```

### 命令行参数与环境变量

| 参数 / 变量 | 说明 |
| :--- | :--- |
| `--data-root <dir>` / `READX_DATA_ROOT` | 数据根目录 |
| `--static <dir>` / `READX_STATIC_DIR` | 前端静态资源目录（需含 `index.html`） |
| `--port <n>` | 监听端口，默认 `18765`；被占用时自动回退到随机端口 |
| `--token <str>` | 指定认证 token；默认每次启动随机生成并注入 WebView |
| `--server-only` | 只启动后端，就绪后输出一行 `CBCT_V2_READY {...}` JSON |
| `--devtools` | 打开 WebView 开发者工具 |

排版引擎相关环境变量：

| 变量 | 说明 |
| :--- | :--- |
| `CBCT_RENDER_ENGINE_DIR` | LeePDF 引擎目录（需含 `engine/src/lee/run.js`）；未设置时按数据根 `windows/resources/rendering-engine`、`resources/rendering-engine`、可执行文件相邻 `resources/` 等顺序探测 |
| `CBCT_TRANSLATED_PDF_FONT_DIR` | 排版字体目录（需含 `SourceHanSerifSC-Regular.otf`）；默认引擎同级 `fonts/` |
| `CBCT_RENDER_SCRIPT` | `render-translated-pdf.cjs` 路径；默认数据根 `windows/scripts/` 等位置 |
| `CBCT_NODE_BIN` | 指定 Node.js 可执行文件；默认探测常见安装路径或 PATH 中的 `node`（≥ 22.8） |
| `READX_RPR_TIMEOUT_SECS` / `CBCT_RENDER_TIMEOUT_SECS` | 单次排版超时秒数，默认 300 |
| `READX_STATIC_DIR` | 前端静态资源目录（同 `--static`） |

排版后端选择：`/v1/render/status` 的 `render.ready=true`、`mode="rpr-pdf"` 表示已启用 LeePDF；若引擎/字体/脚本/Node 任一缺失，`render.error` 会给出原因，译文生成自动降级为纯 Rust 逐框覆盖（`mode="box-overlay"` / `"pdf-stream-overlay"` / `"flow-fallback"`）。前端单页 `translated-render`、单页 `translated-page` 与整本 `translated-pdf` 共用同一套后端与缓存签名。

数据根目录解析顺序：`--data-root` → `READX_DATA_ROOT` → 当前目录（若本身已是数据根）→ `./readx-data` → 可执行文件同级 `readx-data/` → `%LOCALAPPDATA%/ReadX-Rust`（非 Windows 为 `~/ReadX-Rust`）。

静态资源解析顺序：`--static` → `READX_STATIC_DIR` → 可执行文件同级及上两级 `web-dist/` → 当前目录 `web-dist/` 或 `web/apps/web/dist/`。

若要直接复用原版 ReadX 的 SQLite 数据库，把数据根指向原版目录即可：

```powershell
$env:READX_DATA_ROOT = "D:\path\to\cbct-reading"
cargo run --release -p readx-app
```

## 安全模型

- 服务只监听 `127.0.0.1`，并拒绝非回环 `Host` 请求；
- 除 `/healthz` 外所有 `/v1/*` 接口要求 `Authorization: Bearer <token>`（SSE 兼容 `?token=`），token 每次启动随机生成；
- CORS 仅放行本地来源（`readx://app`、`http://127.0.0.1*`、`http://localhost*`、`http://[::1]*`）；
- 注意：ReadX Lab 的终端、实验命令、技能安装、SSH 节点执行等接口按设计可以执行本机命令，能拿到本地 token 即可执行任意命令。

## 快捷键

- `Ctrl + 1..9`：快速切换 9 大工作区（书库 / 阅读器 / 对照 / 3D 图谱 / 代码复现 / 演示稿 / LaTeX / 日历 / ReadX Lab）
- `Ctrl + K`：打开全局命令面板
- `Ctrl + Shift + M`：切换摸鱼工作区（内置 2048 + 护眼小说阅读）
- `Esc`：从摸鱼模式秒回科研工作区
