# P2 运行时收敛：取证结论与分期路线（2026-12-12）

P2 目标是移除 Python 运行时（-250 MB）并统一排版栈。对代码取证后，原方案
「typst 与 RPR 二选一」的前提**不成立**，本文记录真实依赖与可执行的分期。

## 取证结论

### 1. typst 是 RPR 引擎的底层，不是并列的第二套引擎

- 生产配置 `engine: "rpr_fit"`（`provider.stage.json`）走 `rpr-fit.js`，其
  `runMeasured` 通过 **typst 编译测量排版指标**（`engine/src/output/typst-runner.js`、
  `fit.js`、`measured.js`）。
- 公式链路：翻译项 `math_mode=direct_typst` → payload 携带 typst 源码 → RPR 用
  typst 渲染公式（`typst-source.js`、`math-store.js`）；Python 侧另有
  `compile_formula_png` 兜底（`png_renderer.py`）也调 typst。
- 因此「删 typst 留 RPR」会直接破坏渲染；「收敛向 Typst」（把 RPR 迁入 Typst
  模板）等价于重写整个布局引擎，与移除 Python 同量级。

### 2. RPR 引擎不能 esbuild 单文件化

`engine/src/fit-model/*.js` 使用动态 `require(file)` 加载数据文件，机械打包会
破坏解析；引擎自带 `node --test test/*.test.js` 套件，任何打包改造必须过它。
P0/P1 已用「裁剪构建产物」拿到 node_modules 大头收益（80→约 24 MB）。

## 分期路线（P2.1 移除 Python）

### Stage A：Go 接管 OCR 归一化（1–2 天）
- Go 已有 `internal/ocr`（paddle/mineru HTTP provider）+ 内嵌
  `ocr/retain_runtime`（normalize.py 的 rescale 逻辑）。
- 把 rescale/归一化剩余逻辑移植为纯 Go（`document.v1` 块归一化 + 页面坐标系
  重映射），`lee_import` 的 `provider-case` 只保留 translate+render 腿。
- 验收：同一 OCR 原始 payload，Go 归一化输出与 Python 逐字段一致（golden test）。

### Stage B：Go 翻译编排对齐（3–5 天）
- Go `internal/translate` 引擎已服务交互路径（translated_page / retranslate /
  publications / continuation）；后台任务的 `translate-only`（术语表/记忆库/
  批次调度/质检修复）是其超集。
- 按批对齐：术语扫描 → 并发批次 → 质检 → 修复，加 feature flag
  （`READX_GO_TRANSLATE=1`），灰度验证与 unit cache 兼容后切换默认，删除
  Python translate 腿。

### Stage C：渲染编排并入 Go（1 周）
- RPR 引擎本身保留（Node + typst 是渲染器本体）；Python `render-only` 只做
  spec 编排 + payload 组装（`render/layout`），把组装移入 Go
  （或退一步：Go 直接驱动 rpr-fit.js 输入 payload——payload 契约
  `rpr_retain_input_v1` 已是 JSON）。
- Python 完全退出后：删除内置 Python + PyMuPDF/pikepdf + vendor backend
  （-250 MB），翻译排版引擎包缩到 typst + 字体 + RPR（约 70 MB）。

### 风险
- 翻译行为对齐（批次调度、缓存命中、进度事件契约 `stage.*.v1`）。
- OCR 归一化的坐标系/列合并边缘用例。
- 回滚路径：feature flag 保留一个版本周期。
