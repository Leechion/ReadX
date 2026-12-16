---
name: scout-web-search
description: Full-web and academic literature search workflow for Scout (arXiv, OpenAlex, Crossref, GitHub baselines, and ReadX local library) with verified citation registration.
---

# Scout 全网学术与开源基线检索工作流

当执行文献调研、SOTA 梳理、寻找开源基线或补充最新顶会/顶刊论文时，**禁止只查 ReadX 本地书库**，必须执行以下全网联合检索闭环：

## 1. 多源并行检索（本地 + 学术库 + 全网）
1. **本地 ReadX 书库**：调用 `readx_search_papers` 检索用户已收藏的核心种子论文，并用 `readx_read_paper` 精读关键章节与公式。
2. **全网学术文献库**：调用 `academic_search`（默认 `source="all"` 并行查 **arXiv + OpenAlex + Crossref**），构造 2–3 组中英文关键词/专业术语变体（如方法名 + 任务名 + 近 3 年 `yearFrom`），获取真实论文标题、作者、年份、会议/期刊、DOI、arXiv ID、引用数与摘要。
3. **开源基线与项目页**：调用 `web_search` 检索 GitHub 官方代码仓库、PapersWithCode 榜单、数据集基准与技术博客；对高价值页面（如 arXiv 详情页、GitHub README、基准榜单）调用 `web_fetch` 提取真实实验设置与指标。

## 2. 真实引用登记与防幻觉规则
- 每一篇准备写入综述的论文，**必须**调用 `register_verified_citation` 登记其真实 `citeKey`、`title`、`authors`、`year`、`venue`、`doi` / `arxivId`。
- 严禁凭记忆编造论文标题、作者、年份、DOI 或实验数字；检索失败时如实汇报失败来源并换词重试。

## 3. 结构化落盘与主动交接
- 将调研结论写入 `survey/literature_review.md`，按「核心 SOTA 方法对比表（方法/年份/核心思想/开源链接/局限）」「公开数据集与评测指标」「3 个可验证研究空白」组织。
- 完成后在群聊用简明要点汇报结果，并明确 `@Architect` 与 `@Chief` 推进下一阶段方案设计。
