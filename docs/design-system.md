# ReadX 前端设计系统与样式编写约定

所有前端源码修改以 `windows/apps/web/src` 为唯一入口，完成后通过根目录 `node scripts/sync-platforms.mjs` 同步至 `macos/` 并执行 `--check` 校验。

## 一、核心三条边界

1. **视觉 Token 唯一来源（`styles/tokens.css`）**
   - 颜色、圆角、阴影、层级（`z-index`）与动效时长一律使用 `styles/tokens.css` 中的语义变量，禁止在组件样式表中硬编码色值或 `z-index` 魔法数字。
   - 新增或改造组件时不再引入历史别名（`--type-*`、`--shadow-*`、`--color-ink-muted`、`--radius-card`），统一采用现行语义 Token（`--color-*`、`--radius-sm/md/lg/xl/pill`、`--shadow-sm/md/lg`、`--dur-fast/base`）。
   - 换肤采用 `theme × skin` 正交架构：`data-theme`（`light` / `paper` / `dark`）与 `data-skin`（`none` / `naiwa` / `ggbond`）独立叠加，独立样式表（如桌宠、轮盘、批注高亮）必须通过 `var(--color-*)` / `var(--ann-*)` 消费 Token。

2. **通用控件与图标唯一入口（`components/ui/`）**
   - 按钮、输入框、下拉选择、多行文本、复选框、分段器、标签、折叠卡片统一复用 `components/ui/Primitives.tsx`（`Button`、`Segmented`、`Chip`、`Field`、`Select`、`Textarea`、`Checkbox`、`DisclosureCard`、`EmptyState`、`Kbd`、`Skeleton`），避免在业务组件中手写原生控件样式。
   - 图标统一使用 `components/ui/Icon.tsx`（统一 `strokeWidth="1.6"`），禁止新增第二套图标组件。
   - 局部专属样式类名须带模块前缀（如科研工作台 `.rw-*`），禁止覆写全局 `.rx-*` 类名。

3. **样式分层与按需加载**
   - 首屏样式仅保留基础框架与高频通用外壳（`tokens.css` → `base.css` → `ui.css` → `skin.css` → `dialog-base.css`）。
   - 懒加载弹窗与重型工作区的专属样式（如 `ai-settings.css`、`import-dialog.css`、`job-dialog.css`）由对应 `lazy()` 组件自行导入，避免膨胀首屏 CSS 体积。

## 二、尺寸、断点与层级阶梯

| 用途 | Token | 档位 / 取值 |
| --- | --- | --- |
| 间距 | `--space-1/2/3/4/5/6/8` | 4 / 8 / 12 / 16 / 20 / 24 / 32px |
| 圆角 | `--radius-sm/md/lg/xl/pill` | 4 / 8 / 12 / 16 / 999px |
| 顶栏高度 | `--bar-height` | 64px |
| 层级阶梯 | `--z-topbar` / `--z-rail` / `--z-floating` / `--z-drawer` / `--z-toolbar` / `--z-popover` / `--z-overlay` / `--z-toast` | 20 / 30 / 40 / 50 / 55 / 70 / 100 / 120 |

视口断点统一为 **1200、900、760、520px**（与 `@theme` 中的 `--breakpoint-sm/md/lg/xl` 对应）。容器查询按组件自身宽度设置，不属于视口断点。桌面窗口最小宽度为 1100px，900px 以下用于浏览器运行与窄屏抽屉适配。

## 三、工作区保活策略（`App.tsx`）

- **常驻保活（`<Activity>`）**：`LibraryScreen`（保留书库滚动位置、书架展开态与选中项）。
- **单实例按需保活（`<Activity>` + `key={selected?.id}`）**：`ReaderScreen`（切往对照/工作台/LaTeX 时保留 PDF 解码与目录状态，切换文档时自动重建）。
- **首次打开后保活（`<Activity>`）**：`LatexStudio`（保留 Monaco 编辑器多 Tab model、撤销栈与光标位置）。
- **条件卸载**：`KnowledgeGraphSection`、`PresentationWorkspace`、`CompareWorkspace` 等重图形/媒体工作区在离开时正常卸载，主动释放 WebGL 上下文与图片 Blob。
