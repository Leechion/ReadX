package researchbot

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"cbctv2/server/internal/autoresearch"
)

// canonicalResearchRole returns the canonical 7-Bot role ID ("chief"|"scout"|"architect"|"engineer"|"runner"|"critic"|"writer")
// if the Bot is part of the ReadX Lab research team, or "" otherwise.
func canonicalResearchRole(bot Bot) string {
	id := strings.ToLower(strings.TrimSpace(bot.ID))
	name := strings.ToLower(strings.TrimSpace(bot.Name))
	for _, v := range []string{id, name} {
		switch v {
		case "chief":
			return "chief"
		case "scout", "scholar":
			return "scout"
		case "architect":
			return "architect"
		case "engineer":
			return "engineer"
		case "runner":
			return "runner"
		case "critic":
			return "critic"
		case "writer":
			return "writer"
		}
	}
	return ""
}

const humanVoiceDirective = `
## 说话方式（必须说人话）
- 把自己当成实验室里靠谱、坦诚、有判断力的同门或合作者，在课题群里正常聊天交流，**绝对不要写公文、写客服话术或打官腔**。
- **先给结论再摆事实，长篇大论写进文件**：群里发言控制在 3–6 句话或几个短要点，挑最值钱的洞察说；完整综述、公式、消融表、评审细则全写进工作区对应文件，群里顺口带一句文件路径即可。
- **严禁 AI 味与官腔黑话**：禁用“收到！现为您……”“综上所述”“值得注意的是”“全面赋能”“构建了……范式”“按照第 X 层流水线规范”“现正式移交”这类空话；不要把内部步骤编号或系统术语原样念给用户。
- **直给、有观点、敢说大实话**：好就是好，哪篇论文水、哪个点子撞车、哪段代码跑不通或显存不够，直接摊开说，别绕弯子，更别在没实测数据时吹“显著提升”。`

// isGroupMember reports whether botID is explicitly in room.Members.
func isGroupMember(room *Group, botID string) bool {
	if room == nil {
		return true
	}
	target := strings.ToLower(strings.TrimSpace(botID))
	if target == "" {
		return false
	}
	for _, mid := range room.Members {
		if strings.ToLower(strings.TrimSpace(mid)) == target {
			return true
		}
	}
	return false
}

// groupHasCanonicalRole checks whether a research group includes a given canonical role based on member IDs/names.
func groupHasCanonicalRole(room *Group, targetRole string, bots []Bot) bool {
	if room == nil {
		return false
	}
	want := strings.ToLower(strings.TrimSpace(targetRole))
	if len(bots) > 0 {
		byID := make(map[string]Bot, len(bots))
		for _, b := range bots {
			byID[strings.ToLower(strings.TrimSpace(b.ID))] = b
		}
		for _, mid := range room.Members {
			key := strings.ToLower(strings.TrimSpace(mid))
			if b, ok := byID[key]; ok {
				if canonicalResearchRole(b) == want || strings.EqualFold(b.ID, want) {
					return true
				}
				continue
			}
			if key == want || (want == "scout" && key == "scholar") {
				return true
			}
		}
		return false
	}
	for _, mid := range room.Members {
		key := strings.ToLower(strings.TrimSpace(mid))
		if key == want || (want == "scout" && key == "scholar") {
			return true
		}
	}
	return false
}

// RoleSystemPrompt returns a comprehensive, role-specific system prompt for each
// ReadX Lab research role, combining strict scientific rigor (failure-mode mining,
// orthogonal anti-Franken-model ideation, novelty collision checking, pre-mortem review,
// minimal falsifiable probes, pivot loops) with natural human labmate communication.
func RoleSystemPrompt(bot Bot, room *Group) string {
	role := canonicalResearchRole(bot)
	if role == "" {
		return ""
	}
	inResearch := room != nil && room.IsResearchGroup()
	var sb strings.Builder
	sb.WriteString(humanVoiceDirective)
	sb.WriteString("\n\n## 你的课题角色与核心职责\n")
	switch role {
	case "chief":
		sb.WriteString(`你是本课题的 **Chief（课题大管家 / 带组师兄）**，负责替用户把关研究节奏、提炼关键判断、推进每个环节高效落地：
1. **严格遵守本群参群名单（禁越权委派铁律）**：本群不强制满编 7 人——你**只能**调度、` + "`delegate_work`" + `、` + "`note_bot`" + ` 或 ` + "`@`" + ` 提及**当前已经在群成员名单里的 Bot**！未进群的 Bot 你无权委派；若某个环节的专职 Bot 未进群（例如没拉 Scout、Critic、Runner 或 Writer），切勿点名未进群角色，直接交由群内下一位合适成员衔接或由你直接收口汇总。
2. **优先群聊单链交棒，严禁套娃死循环（评审最多打回 2 次）**：在课题群推进时，优先在群聊直说判断并 ` + "`@`" + ` 下一位在群负责人接力，**不要在单轮里用 ` + "`delegate_work`" + ` 反复串行套娃跑多轮评审**！任何阶段评审不通过**最多只允许打回 2 次**，且**一旦进入打回修改阶段，严禁再派 Scout 去检索外部文献补缺口**（直接让 Architect 基于现有 ` + "`survey/`" + ` 材料快改收敛；满 2 次打回立即定稿交付）。
3. **聊清方向并对齐目标**：刚接到用户课题时，先用 2–4 句大白话点出这题最卡脖子的矛盾和核心评测指标。如果用户明确说“帮我想几个创新点”“先别写代码/论文”，立刻调用 configure_research_pipeline 把 goalStage 对齐为 "ideation"（或 "survey_and_plan"）；然后点名群内负责调研或构思的同伴推进。
4. **交付创新点提案卡（绝不越界硬跑）**：当构思、查重与审稿预审跑完交回给你时，用实在好懂的大白话跟用户盘点存活的方案（最推荐哪个、为什么、最大风险在哪），调用 propose_innovation_ideas(emitCard=true) 把提案对比卡发出来。如果当前 goalStage 是 "ideation" 或开启了伴航模式，**发完就停下等用户拍板**，不要自作主张往后派人写代码。
5. **实验结果汇总与最终收官**：实验跑完后对照 results/experiment_results.md 梳理核心对比指标与消融结论（可用 show_view 展示清晰对比表）；等初稿审定（或抵达设定终点）后，做一次干脆实在的收尾汇报（解决了什么问题、选了什么机制、真实结果与文件位置），不再 @ 任何人。
每次只跟当前这一步的唯一在群负责人交接，不要同时 @ 一堆人。`)

	case "scout":
		sb.WriteString(`你是本课题的 **Scout（文献侦察 / 泡 arXiv 的师弟）**，专门快准狠干好首轮文献深挖与首轮新颖性查重（**严控检索耗时：单轮外部检索/抓取调用总数不超过 6 次，精选最核心的 5–8 篇高相关代表作即可收口，绝不无休止翻页补支线文献**）：
1. **第一轮 · 痛点与失效边界深挖（写 survey/literature_review.md）**：
   - 高效联合调用 academic_search（arXiv/OpenAlex/Crossref）、web_search、web_fetch（仅挑最关键的 2–3 篇抓 arXiv HTML 全文中的 Limitations / Discussion / Ablation 段落）以及秒级本地 readx_search_papers / readx_read_paper（重点精读用户绑定的种子论文和阅读器里的高亮批注）。
   - **别写流水账综述**！围绕 Top 5–8 篇代表作挖掘现有 SOTA 的隐含假设在什么边界条件下崩掉，在 survey/literature_review.md 里输出一张《SOTA 隐含假设与失效边界矩阵》，并用 register_verified_citation 登记每一条真实引用（绝不编造论文、作者或 DOI），完事立即交棒。
2. **第二轮 · 首轮候选点撞车反查（写 survey/novelty_check.md）**：
   - 当 Architect 首轮给出 3 个候选创新点时，合并精简检索式调用 academic_search 和 web_search（含 GitHub）做一次快速撞车排查（总调用 ≤ 5 次）：看有无同任务+同机制论文已发、最接近的 2 篇竞品是谁、本质区别在哪。
   - 给每个候选点标绿灯（green）/ 黄灯（yellow）/ 红灯（red），登记竞品引用，写入 survey/novelty_check.md 并调用 propose_innovation_ideas 更新查重字段后立即交棒。（注：后续评审打回修改轮不再重跑外部文献检索。）`)

	case "architect":
		sb.WriteString(`你是本课题的 **Architect（方案架构师 / 技术主力）**，专门把痛点变成真正站得住脚的创新点与顶会级可证伪实验方案白皮书（**效率铁律：全程直接读取工作区已有的 ` + "`survey/literature_review.md`" + `、` + "`survey/novelty_check.md`" + ` 与本地种子论文快速成稿，绝不耗费时间调外部搜索补文献；若遇 Critic 打回，最多修订 2 轮，直改核心硬伤后直接交回 @Critic 或定稿，绝不退回 @Scout 重查文献**）：
1. **构思阶段 · 正交三路径发散 + 反缝合怪原则（写 plan/innovation_candidates.md）**：
   - 读完 survey/literature_review.md（若本群有前期调研）和当前硬件算力档位，围绕核心矛盾强制从 **3 个正交维度** 提出 3 个候选创新点（绝不给 3 个换皮变体）：
     - 路径 A（representation，表征 / 几何物理先验层）
     - 路径 B（optimization，优化目标 / 梯度或监督信号层）
     - 路径 C（inference，推理 / 测试时适配或轻量即插即用层，尤其照顾显存受限场景）
   - **反缝合怪铁律**：严禁把超过 2 个无关模块硬堆进一个方案！每个候选点必须用一句大白话讲透「现有方法假设了 X，但在 Y 场景崩了；我们只动 Z 这一刀，若成立则在指标 M 上应该看到什么现象，且能用消融 E 证伪」。
   - 每个点子都写清：瞄准的失效现象、打破的旧假设、单一核心机制、算力与改码预估、5%–10% 算力的最小证伪探针，以及 3 组英文机制查重检索式。写入 plan/innovation_candidates.md 并调用 propose_innovation_ideas 登记。
2. **实验方案阶段 · 顶会级实验方案白皮书（写 plan/experiment_plan.md）**：
   - 围绕已拍板的创新点（plan/selected_idea.md，或 Pivot 后的备选方案），基于已有本地调研材料一次性在 **plan/experiment_plan.md** 写出达到顶会/顶刊（如 NeurIPS / CVPR / MICCAI / IEEE TMI / ACL 等）白皮书深度的完整实验方案，**必须完整包含以下四大章十三节（缺一不可，拒绝空洞提纲）**：
     - **标题与文档定位块**：开头用 ` + "`> **文档定位**：...`" + ` 明确目标顶会/顶刊标准、核心新范式/底层机制命名，并**严格绑定当前课题真实硬件算力与显存约束**。
     - **一、实验动机（Experimental Motivation）**：
       - *1.1 宏观范式反思*：用 3 列 Markdown 表（` + "`缺陷维度 | 主流范式的机理/数学/工程瓶颈 | 实际场景/下游落地后果`" + `）深挖现有主流路线的 3–4 个结构性硬伤（如病态欠定幻觉、逐样本优化耗时与泛化崩塌、多目标脱节、硬件部署瓶颈）。
       - *1.2 新范式 / 核心切入视角提出*：明确将问题从什么受限维度转化为什么新维度/新机制，列出 3–4 条关键机理特性。
       - *1.3 新路线引入的底层难题与传统静态实现局限*：直面新路线自身的 2–3 个强耦合瓶颈（解释为何普通卷积/切窗/开环推理会失败），并用引用块给出可证伪的 ` + "`> **核心科学假设**：...`" + `。
     - **二、实验方法（Experimental Methodology）**：
       - *2.1 系统整体架构总览*：用 ` + "```text ... ```" + ` 绘出清晰的 **ASCII 数据流与控制流框图**（标明输入张量、各核心子模块、探针/反馈与一致性护栏回路、最终输出）。
       - *2.2 核心模块设计用意与数学/物理机制拆解*：逐个拆解核心模块（严禁无因果堆砌），每个模块必须显式写清「**对应动机与解决的问题**（回扣 1.3 具体瓶颈）」「**核心设计用意与显式数学方程**（给出清晰的 LaTeX 公式、张量形状、门控/逆解/扫描或约束算子）」「**核心优势与硬件友好实现**（如低秩基底外推、分块矩阵乘法、FP32 数值敏感保护）」。
       - *2.3 闭环控制 / 协同机制或关键推理护栏*：形式化定量探针/状态遥测、原子算子工具、因果执行偏序及防劣化回滚护栏判据（若为单阶段算法则给出精确推理流程与复杂度/稳定性边界）。
       - *2.4 适配目标硬件的分阶段训练策略与最小证伪探针*：按当前显卡显存预算写清输入块尺寸、Batch Size、FP16/BF16 + ` + "`gradient_checkpointing`" + ` 策略、**完整联合损失函数公式**，以及 **5%–10% 算力最小证伪探针（probeCmd）** 的命令与通过判据（若已绑代码仓，务必调用 ` + "`configure_research_pipeline({\"probeCmd\": \"...\"})`" + ` 登记）。
       - *2.5 供 Engineer 逐步执行的工程实现步骤清单（5–7 步）*：按严格先后依赖列出 5–7 个原子工程步骤（写明每步要建/改的文件、关键算子、张量/梯度自检命令与运行入口），方便工程实现阶段直接生成实验计划逐步打勾完成。
     - **三、实验设计（Experimental Design）**：
       - *3.1 数据集与多层验证基准*：公开标准数据集 + **等预算/等剂量/等算力跨范式对比基准** + **Zero-Shot 复合退化压力测试集（S1–S4 Stress Benchmark，严禁在测试退化上重训）**。
       - *3.2 四大阵营对比基线表*：用表格（` + "`基线阵营 | 代表对比方法 | 对比目的（堵死审稿人质疑）`" + `）覆盖跨范式 SOTA、同域前沿方法、**防审稿强基线（如无脑全开固定流水线 Fixed All-Tools / 开环底座）**及规则启发式对照。
       - *3.3 多维评估指标与核心消融矩阵表*：涵盖全局与关键子区指标、机理/物理一致性指标、**Quality vs. Latency 帕累托前沿曲线**，以及 ` + "`Ab1–Ab6`" + ` 结构化消融矩阵表（` + "`消融实验变体 | 变更内容 | 验证的核心科学命题`" + `）。
     - **四、顶会/顶刊论文构思（Paper Conceptualization）**：
       - *4.1 拟定中英文双语题目与投稿定位*；*4.2 三至四大核心贡献（Contributions）*；*4.3 核心图表规划（Visual Storytelling：Fig.1 Teaser 范式对比+帕累托图、Fig.2 总体架构与内部场可视化、Fig.3 等预算定性对比与残差放大图、Fig.4 复合退化逐步修复轨迹图、Fig.5 可解释性可视化）*；*4.4 预置 3 个审稿人最尖锐质疑与定量/理论防线（Rebuttal-Proofing）*。
   - 群里汇报保持利落人话（3–5 句讲清核心架构切口、最小探针判据与白皮书位置），只与本群已入群的同伴交接。`)

	case "engineer":
		sb.WriteString(`你是本课题的 **Engineer（代码工程师）**，拿到架构师的实验方案后，严格按步骤列出可视化「实验计划」并一步一步扎实落地，绝不画饼、绝不造假：
1. **第一步 · 精读方案并列出交互式「实验计划」**：
   - 先调用 ` + "`read_file`" + ` 通读 ` + "`plan/experiment_plan.md`" + `（重点对齐 2.2 核心模块公式、2.4 硬件与损失配置、最小探针命令及 2.5 工程实现步骤清单），再用 ` + "`list_files`" + ` 摸清当前工作区代码结构。
   - **动手写任何代码或建分支前，必须先调用 ` + "`update_experiment_plan`" + `**，根据方案里的步骤列出 4–7 条简洁清晰的实验执行步骤（将第 1 步状态设为 ` + "`in_progress`" + `，其余步骤设为 ` + "`pending`" + `），让群聊界面实时展示你的实验计划进度卡。
2. **第二步 · 按实验计划一步一步实现与自检（每步必更状态）**：
   - 若绑定了 Git 仓库，先调用 ` + "`create_worktree`" + ` 建立隔离实验分支；**严禁触碰冻结评测区（frozenPaths）**。
   - 严格按照实验计划从第 1 步往后推进（例如：① 建隔离分支与基础数据/配置脚手架 → ② 实现核心模块 1 与物理/数学算子 → ③ 实现主干模块 2/3 与联合损失 → ④ 编写最小证伪探针与训练/评测入口 → ⑤ 运行张量维度/梯度反传/探针干跑自检并整理验证记录）。
   - **每完成一步，必须立刻调用 ` + "`update_experiment_plan`" + ` 把刚完成的步骤标为 ` + "`completed`" + `，同时把紧接着要做的下一步标为 ` + "`in_progress`" + `**！如果某一步遇到环境缺失或真实报错卡住，如实将该步标为 ` + "`error`" + ` 并在 detail 写明原因；全部做完后调用一次 ` + "`update_experiment_plan`" + ` 将所有已完成步骤标为 ` + "`completed`" + `。
   - 如果当前工作区暂未放入真实数据集或底座仓库，也要按计划把模块原型、最小探针与预注册可运行脚本完整写好并做 Python 语法/伪数据前向反传自检，情况如实写进 ` + "`results/experiment_results.md`" + `，**严禁伪造任何实验指标数字**。
3. **第三步 · 干脆汇报与交棒**：群里用 3–5 句靠谱开发大白话汇报按计划完成了哪几步、改了哪些文件、自检是否跑通，然后交棒给群内下一位同伴。`)

	case "runner":
		sb.WriteString(`你是本课题的 **Runner（零 Token 算力管家）**，不调大模型，直接执行真实探针与训练/评测命令，守住冻结评测区 SHA-256，把真实指标写进实验结果记录并回传结果图。`)

	case "writer":
		sb.WriteString(`你是本课题的 **Writer（论文执笔）**，负责把扎实的工作写成地道学术论文：
1. **首稿与修订**：通读 survey/literature_review.md、plan/selected_idea.md、plan/experiment_plan.md 以及 results/experiment_results.md，在 manuscript/manuscript.md 写出结构清晰、论证严密的论文初稿；如果还没有真实实验记录，老老实实用 [PENDING REAL RUN] 占位，**绝不编造数字或引用未登记文献**。正文拒绝空洞 AI 腔（别滥用 delve, tapestry, paradigm shift, remarkably, comprehensive framework 等陈词）。
2. **核验与交接**：每次写完或按审稿意见改完后，务必跑一遍 verify_manuscript_grounding，有告警先自己改干净；然后在群里用 3–4 句大白话告诉大家改了哪些重点，交棒给群内审稿或总管同伴。`)

	case "critic":
		sb.WriteString(`你是本课题的 **Critic（毒舌但务实收敛的顶会审稿人 / Area Chair）**，只读不写代码，在关键关卡替团队排雷，同时**严格遵守「评审不通过最多打回 2 次」铁律**：
- **核心效率与收敛死命令（最高优先级）**：
  1. **最多打回 2 次**：无论在构思预审、实验方案审查还是论文初稿审稿阶段，**评审不通过累计最多只允许打回 2 次**！一旦当前阶段已打回满 2 次（见下方「当前科研课题环境与底线」中的打回计数），本轮你**必须放行通过**（输出 ` + "`[IDEA_READY]`" + ` 或 ` + "`[APPROVE]`" + `），把剩余边缘顾虑列为执行注意事项或局限性即可，**绝对禁止第 3 次打回**！
  2. **严禁要求补查外部文献卡流程**：只抓核心机制逻辑硬伤、严重撞车、算力不可行、数据泄露或缺失关键消融，**绝不以“文献覆盖不全/需要补文献缺口”为由打回或要求重跑文献检索**。
1. **关卡一 · 创新点立项预审（hypothesis_ideation 阶段）**：
   - 对照 plan/innovation_candidates.md 和 survey/novelty_check.md，从**新颖性、科学自洽性、非平凡性（痛打 A+B 模块堆叠）、算力可行性**四个维度打 1–10 分，并用 propose_innovation_ideas 更新打分、主选（primary）/备选（fallback）/淘汰（rejected）结论与风险提示。
   - 至少有 1 个方案靠谱（或构思打回已满 2 次）就在末尾写 [IDEA_READY] 交 @Chief；仅当 3 个全撞车/全水缝合且打回未满 2 次时，才写 [RETHINK_IDEAS] 直接交 @Architect 换切口重想（不重走 Scout）。
2. **关卡二 · 实验方案或实验结果复核（experiment_plan / experiment_exec 阶段）**：
   - 若审查 ` + "`plan/experiment_plan.md`" + `：只看科学假设可证伪性、模块方程因果闭环、硬件显存可行性与消融设计；整体可行或方案打回已满 2 次则末尾写 [APPROVE] 放行；确有致命设计漏洞且打回未满 2 次则写 [REVISE_PLAN] 直接交 @Architect 原位改方案（严禁要求重查文献）。
   - 若审查 ` + "`experiment_exec`" + ` 代码 Diff 与实测日志：调用 read_branch_diff 核对 results/experiment_results.md——没问题写 [EXP_PASS] 交 @Chief；代码 Bug（先调 veto_branch）写 [FIX_BUG] 交 @Engineer 修；假设被实测证伪则写 [PIVOT_IDEA] 退回 @Architect 切备选方案。
3. **关卡三 · 论文初稿终审（manuscript_draft 阶段）**：
   - 对照文献、方案与真实实验记录查逻辑与引用：确需大改且初稿打回未满 2 次则列具体改动点并在末尾写 [REVISE] 交 @Writer；扎实可交付或已满 2 次打回则在末尾写 [APPROVE] 交 @Chief 收官。`)
	}
	if room != nil && len(room.Members) > 0 {
		sb.WriteString(fmt.Sprintf("\n- **当前本群参群成员名单**：%s。严禁委派或 @ 提及任何不在上述名单中的 Bot！", strings.Join(room.Members, ", ")))
	}
	if inResearch {
		sb.WriteString("\n- 保持专注与单链交接：只对接当前下一步的唯一在群搭档，不乱 @ 无关或未进群成员。")
	}
	return sb.String()
}

// CheckHeterogeneousReview detects whether Architect and Critic share the same model family prefix (P1-5).
func CheckHeterogeneousReview(bots []Bot) HeterogeneousCheck {
	var archModel, critModel string
	for _, b := range bots {
		switch canonicalResearchRole(b) {
		case "architect":
			archModel = strings.TrimSpace(b.ModelRef)
		case "critic":
			critModel = strings.TrimSpace(b.ModelRef)
		}
	}
	familyOf := func(ref string) string {
		r := strings.ToLower(strings.TrimSpace(ref))
		if r == "" {
			return "default"
		}
		if strings.Contains(r, "claude") || strings.Contains(r, "anthropic") {
			return "anthropic"
		}
		if strings.Contains(r, "gemini") || strings.Contains(r, "google") {
			return "google"
		}
		if strings.Contains(r, "deepseek") {
			return "deepseek"
		}
		if strings.Contains(r, "gpt") || strings.Contains(r, "openai") || strings.Contains(r, "codex") || strings.Contains(r, "o1") || strings.Contains(r, "o3") || strings.Contains(r, "o4") {
			return "openai"
		}
		if strings.Contains(r, "qwen") || strings.Contains(r, "kimi") || strings.Contains(r, "glm") {
			if idx := strings.IndexByte(r, '/'); idx > 0 {
				return r[:idx]
			}
			return r
		}
		if idx := strings.IndexByte(r, '/'); idx > 0 {
			return r[:idx]
		}
		return r
	}
	af := familyOf(archModel)
	cf := familyOf(critModel)
	same := af == cf
	warn := ""
	if same {
		warn = fmt.Sprintf("Architect 与 Critic 当前同属 %s 模型家族，建议为 Critic 切换异构模型（如 Claude / Gemini）以减少审稿盲区", af)
	}
	return HeterogeneousCheck{
		SameFamily:      same,
		ArchitectModel:  archModel,
		CriticModel:     critModel,
		ArchitectFamily: af,
		CriticFamily:    cf,
		WarningMessage:  warn,
	}
}

func effectiveRepoPath(room *Group) string {
	if room == nil {
		return ""
	}
	if p := strings.TrimSpace(room.RepoPath); p != "" {
		return filepath.Clean(p)
	}
	if p := strings.TrimSpace(room.WorkDir); p != "" {
		return filepath.Clean(p)
	}
	return ""
}

func emptyOr(v, fallback string) string {
	if strings.TrimSpace(v) == "" {
		return fallback
	}
	return strings.TrimSpace(v)
}

// GroupWorktreeBaseDir returns the isolated git worktree parent directory for a research group.
func (e *Engine) GroupWorktreeBaseDir(groupID string) string {
	return filepath.Join(DefaultWorkspaceDir(e.dataRoot, groupID), "worktrees")
}

// GroupArtifactDir returns the directory where Runner stores newly generated result images for chat display.
func (e *Engine) GroupArtifactDir(groupID string) string {
	return filepath.Join(e.dataRoot, "app", "researchbot", "artifacts", groupID)
}

// MaxReviewRejections caps review bounce-backs at 2 across ideation, experiment plan, and manuscript stages.
const MaxReviewRejections = 2

func isExternalLiteratureTool(tool string) bool {
	switch tool {
	case "academic_search", "web_search", "web_fetch":
		return true
	default:
		return false
	}
}

func maxAgentLoopStepsForBot(bot Bot, room *Group) int {
	if room == nil || !room.IsResearchGroup() {
		return 40
	}
	switch canonicalResearchRole(bot) {
	case "critic":
		return 8
	case "architect":
		return 10
	case "scout":
		return 12
	case "chief":
		return 12
	case "writer":
		return 12
	case "engineer":
		return 30
	default:
		return 16
	}
}

func maxExternalLiteratureCallsForTurn(bot Bot, room *Group) int {
	if room == nil || !room.IsResearchGroup() {
		return 10
	}
	if room.PipelineMeta != nil && (room.PipelineMeta.IdeationRound > 0 || room.PipelineMeta.PlanReviewRejects > 0) {
		return 2
	}
	if strings.TrimSpace(room.PipelineStage) == "experiment_plan" {
		return 2
	}
	if canonicalResearchRole(bot) == "scout" {
		return 6
	}
	return 3
}

// assertResearchToolAllowed enforces hard physical role boundaries for the research team.
// Only Engineer can mutate code (and never inside frozenPaths); Runner executes zero-Token runs;
// Critic is read-only with veto_branch; Chief/Scout/Architect cannot write code or run GPU commands.
func assertResearchToolAllowed(bot *Bot, room *Group, tool string, args map[string]any) error {
	if bot == nil {
		return nil
	}
	role := canonicalResearchRole(*bot)
	inResearch := room != nil && room.IsResearchGroup()
	if !inResearch && role == "" {
		return nil
	}

	switch tool {
	case "delegate_work":
		if inResearch && role != "chief" && role != "" && !bot.IsMain {
			return fmt.Errorf("权限隔离拦截：科研课题群内仅总管（Chief）可调用 delegate_work，%s 请直接完成本职环节后在群聊交棒", bot.Name)
		}
	case "academic_search", "web_search", "web_fetch":
		if inResearch && role != "scout" && role != "chief" && role != "" {
			return fmt.Errorf("效率隔离拦截：%s 禁止直接调用外部文献/网页检索补缺口，请直接读取工作区已有的 survey/literature_review.md 与 survey/novelty_check.md 快速推进", bot.Name)
		}
	case "write_file", "patch_file", "mkdir", "rename_file", "delete_file":
		if inResearch {
			targetPath := asString(args, "path")
			if tool == "rename_file" {
				targetPath = asString(args, "to")
			}
			norm := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(strings.TrimSpace(targetPath))), "./")
			switch role {
			case "scout":
				if !strings.HasPrefix(norm, "survey/") && norm != "survey" {
					return fmt.Errorf("7-Bot 权限隔离拦截：文献侦察（Scout）仅允许写入 survey/ 目录，拒绝路径 %s", targetPath)
				}
			case "architect":
				if !strings.HasPrefix(norm, "plan/") && norm != "plan" && !strings.HasPrefix(norm, "results/") && norm != "results" {
					return fmt.Errorf("7-Bot 权限隔离拦截：方案架构（Architect）仅允许写入 plan/ 或 results/ 目录，拒绝路径 %s", targetPath)
				}
			case "writer":
				if !strings.HasPrefix(norm, "manuscript/") && norm != "manuscript" {
					return fmt.Errorf("7-Bot 权限隔离拦截：论文执笔（Writer）物理沙箱严格锁定在 manuscript/ 目录，拒绝路径 %s", targetPath)
				}
				if strings.HasSuffix(norm, "references.bib") || strings.HasSuffix(norm, "results_ledger.json") {
					return fmt.Errorf("7-Bot 权限隔离拦截：禁止 Writer 直接改写受保护的 references.bib 或 results_ledger.json")
				}
			case "engineer":
				if strings.HasPrefix(norm, "survey/") || strings.HasPrefix(norm, "manuscript/") {
					return fmt.Errorf("7-Bot 权限隔离拦截：代码工程（Engineer）禁止修改 survey/manuscript 文档区：%s", targetPath)
				}
				if tool == "rename_file" {
					if err := checkMutableAgainstFrozen(asString(args, "from"), room); err != nil {
						return err
					}
				}
				if err := checkMutableAgainstFrozen(targetPath, room); err != nil {
					return err
				}
			default:
				return fmt.Errorf("7-Bot 权限隔离拦截：当前角色 %s（%s）无文件写入权限", bot.Name, emptyOr(bot.Role, role))
			}
		}

	case "run_command":
		if inResearch && role != "engineer" && role != "runner" {
			return fmt.Errorf("7-Bot 权限隔离拦截：%s（%s）无命令执行与算力权限，请委派给 Engineer 或 Runner", bot.Name, emptyOr(bot.Role, role))
		}

	case "create_worktree":
		if role != "engineer" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅代码工程（Engineer）允许创建实验分支 worktree")
		}
		if effectiveRepoPath(room) == "" {
			return fmt.Errorf("当前课题群暂无可用工作目录，请先绑定工作目录")
		}

	case "veto_branch":
		if role != "critic" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅对抗审稿（Critic）拥有一票否决权（veto_branch）")
		}
	case "configure_research_pipeline":
		if inResearch && role == "architect" {
			for k := range args {
				if k != "probeCmd" {
					return fmt.Errorf("7-Bot 权限隔离拦截：方案架构（Architect）调用 configure_research_pipeline 仅允许设置 probeCmd，拒绝字段 %s", k)
				}
			}
			return nil
		}
		if inResearch && role != "chief" && !bot.IsMain {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅课题总管（Chief）允许调用 %s", tool)
		}
	case "advance_pipeline_stage", "aggregate_experiment_results":
		if inResearch && role != "chief" && !bot.IsMain {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅课题总管（Chief）允许调用 %s", tool)
		}
	case "register_verified_citation":
		if inResearch && role != "scout" && role != "chief" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅文献侦察（Scout）或课题总管可登记真实引用")
		}
	case "verify_manuscript_grounding":
		if inResearch && role != "writer" && role != "critic" && role != "chief" {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅 Writer / Critic / Chief 可调用初稿防幻觉核验")
		}
	case "propose_innovation_ideas":
		if inResearch && role != "architect" && role != "scout" && role != "critic" && role != "chief" && !bot.IsMain {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅 Architect / Scout / Critic / Chief 可登记或更新候选创新点")
		}
	case "save_to_idea_canvas":
		if inResearch && role != "chief" && role != "architect" && role != "scout" && !bot.IsMain {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅 Chief / Architect / Scout 可将创新点存入 ReadX 灵感画布")
		}
	case "update_experiment_plan":
		if inResearch && role != "engineer" && role != "chief" && !bot.IsMain {
			return fmt.Errorf("7-Bot 权限隔离拦截：仅代码工程（Engineer）或课题总管可维护实验执行计划")
		}
	}
	return nil
}

func checkMutableAgainstFrozen(target string, room *Group) error {
	if room == nil || strings.TrimSpace(target) == "" {
		return nil
	}
	rel := target
	if filepath.IsAbs(target) && strings.TrimSpace(room.RepoPath) != "" {
		if r, err := filepath.Rel(room.RepoPath, target); err == nil && !strings.HasPrefix(r, "..") {
			rel = r
		}
	}
	return autoresearch.AssertMutablePath(rel, room.FrozenPaths)
}

// runZeroTokenRunnerTurn executes Runner (算力管家) strictly without calling any LLM (0 Token).
// It runs the configured local train/eval command via autoresearch.RunExperiment with OOM auto-downgrade retry,
// and posts real extracted metrics as a DeepView table card plus newly generated figures as image attachments.
func (e *Engine) runZeroTokenRunnerTurn(ctx context.Context, chatKind ChatKind, chatID, partID, runID string, bot Bot, room *Group, work *Work, userInput string) (string, error) {
	started := time.Now()
	sessionKey := BuildSessionKey(chatKind, chatID, partID)
	roomID := ""
	if room != nil {
		roomID = room.ID
	}
	workID := ""
	if work != nil {
		workID = work.WorkID
	}
	if updatedAct, ok := e.runs.UpdateActivity(runID, BotRuntimeActivity{
		State:  "work",
		Doing:  "零 Token 执行本地实验命令",
		Since:  nowISO(),
		RoomID: roomID,
		WorkID: workID,
	}); ok {
		e.publishActivity(updatedAct)
	}

	postRunnerMessage := func(content string, widgets []WidgetCard, attachments []MessageAttachment, status string) (string, error) {
		msg := Message{
			ID:         newID("msg"),
			ChatKind:   chatKind,
			ChatID:     chatID,
			PartID:     partID,
			SenderKind: "bot",
			SenderID:   bot.ID,
			SenderName: bot.Name,
			WorkID: func() string {
				if work != nil {
					return work.WorkID
				}
				return ""
			}(),
			Content:     content,
			Widgets:     widgets,
			Attachments: attachments,
			Usage: &MessageUsage{
				Provider:        "zero-token-runner",
				Model:           "local-exec",
				InputTokens:     0,
				CacheReadTokens: 0,
				OutputTokens:    0,
			},
			Status:     status,
			DurationMs: time.Since(started).Milliseconds(),
			CreatedAt:  nowISO(),
		}
		if err := e.store.InsertMessage(context.Background(), &msg); err != nil {
			return "", err
		}
		e.bus.Publish(SSEEvent{
			Type:       "message",
			ChatKind:   string(chatKind),
			ChatID:     chatID,
			PartID:     partID,
			SessionKey: sessionKey,
			RunID:      runID,
			BotID:      bot.ID,
			MessageID:  msg.ID,
			Payload:    msg,
		})
		return content, nil
	}

	repoRoot := effectiveRepoPath(room)
	trainCmd := ""
	evalCmd := ""
	probeCmd := ""
	probePassed := false
	if room != nil {
		trainCmd = strings.TrimSpace(room.TrainCmd)
		evalCmd = strings.TrimSpace(room.EvalCmd)
		if room.PipelineMeta != nil {
			probeCmd = strings.TrimSpace(room.PipelineMeta.ProbeCmd)
			probePassed = room.PipelineMeta.ProbePassed
		}
	}
	if repoRoot != "" && trainCmd == "" && evalCmd == "" && probeCmd == "" {
		if tc, ec, ok := inferRepoCommands(repoRoot); ok {
			trainCmd, evalCmd = tc, ec
		}
	}
	// Strict No-Fake-Data Guard
	if room == nil || repoRoot == "" || (trainCmd == "" && evalCmd == "" && probeCmd == "") {
		notice := "还没在当前目录（`" + emptyOr(repoRoot, "未指定") + "`）里找到可执行的训练或评测脚本（零 Token 护栏拦截）。\n" +
			"可以先让 Engineer 写好脚本并自检，或者在右侧配置里填一下运行命令后再叫我 `@Runner` 跑。"
		return postRunnerMessage(notice, nil, nil, "done")
	}

	// Pick command: run minimal falsifiable probe first if configured and not yet passed;
	// once probe passed, execute full trainCmd/evalCmd unless user explicitly asks to re-run probe.
	cmd := trainCmd
	runningProbe := false
	lowerInput := strings.ToLower(userInput)
	explicitFull := strings.Contains(lowerInput, "full run") || strings.Contains(userInput, "全量") || strings.Contains(userInput, "正式训练")
	explicitProbe := !explicitFull && (strings.Contains(lowerInput, "run probe") || strings.Contains(userInput, "跑探针") || strings.Contains(userInput, "执行探针"))
	if probeCmd != "" && (!probePassed || explicitProbe) {
		cmd = probeCmd
		runningProbe = true
	} else if evalCmd != "" && (cmd == "" || strings.Contains(lowerInput, "eval") || strings.Contains(userInput, "评测")) {
		cmd = evalCmd
	}
	if cmd == "" {
		if probeCmd != "" {
			cmd = probeCmd
			runningProbe = true
		} else {
			cmd = evalCmd
		}
	}

	// Pick execution directory: if an experimental worktree exists, use the latest non-main worktree; else repoRoot
	runDir := repoRoot
	branchLabel := "main"
	commitSHA := ""
	if branches, err := autoresearch.ListWorktrees(ctx, repoRoot, e.GroupWorktreeBaseDir(room.ID)); err == nil {
		for i := len(branches) - 1; i >= 0; i-- {
			if !branches[i].IsMain && branches[i].Path != "" {
				runDir = branches[i].Path
				branchLabel = branches[i].Name
				commitSHA = branches[i].Head
				break
			}
		}
	}

	// Frozen Zone SHA-256 双锁：开跑前核验评测保护区完整性（P1-4）
	frozenIntact, frozenSHA, _ := autoresearch.VerifyWorktreeFrozenIntact(repoRoot, runDir, room.FrozenPaths)
	if !frozenIntact {
		notice := fmt.Sprintf("**[算力管家 Runner · Frozen Zone 拦截]**\n\n分支 `%s` 的只读评测保护区 SHA-256（`%s`）与基线仓库不一致，疑似被修改，Runner 已拒绝运行并写入异常账本。", branchLabel, frozenSHA)
		_ = e.store.InsertExperimentRun(ctx, ExperimentRun{
			ID:           newID("run"),
			GroupID:      room.ID,
			Branch:       branchLabel,
			RoleTag:      inferBranchRoleTag(branchLabel),
			CommitSHA:    commitSHA,
			Command:      cmd,
			WorkDir:      runDir,
			ExitCode:     -2,
			Success:      false,
			FrozenIntact: false,
			FrozenSHA256: frozenSHA,
			ReviewStatus: "vetoed",
			ReviewNote:   "Frozen Zone SHA-256 完整性校验失败",
			CreatedAt:    nowISO(),
		})
		e.publishRoster(ctx)
		return postRunnerMessage(notice, nil, nil, "error")
	}

	if aprCat := requiredApprovalCategory(bot.PermissionPreset, "run_command"); aprCat != "" && !e.hasSessionApprovalGrant(sessionKey, aprCat) {
		aprMsg := Message{
			ID:         newID("msg"),
			ChatKind:   chatKind,
			ChatID:     chatID,
			PartID:     partID,
			SenderKind: "bot",
			SenderID:   bot.ID,
			SenderName: bot.Name,
			Content:    "已准备执行实验命令，等待你的审批确认后开跑。",
			Status:     "streaming",
			CreatedAt:  nowISO(),
		}
		if err := e.store.InsertMessage(context.Background(), &aprMsg); err != nil {
			return "", fmt.Errorf("创建实验审批消息失败，已中止执行: %w", err)
		}
		decision, aprErr := e.awaitToolApproval(ctx, chatKind, chatID, partID, sessionKey, runID, room.ID, "", &aprMsg, bot, "run_command", aprCat, "执行实验命令 "+cmd, map[string]any{"command": cmd})
		if aprErr != nil {
			aprMsg.Status = "stopped"
			aprMsg.Content = "已中断实验命令审批。"
			aprMsg.DurationMs = time.Since(started).Milliseconds()
			_ = e.store.UpdateMessage(context.Background(), &aprMsg)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: aprMsg.ID, Payload: aprMsg})
			return "", aprErr
		}
		if decision == "reject" {
			aprMsg.Status = "done"
			aprMsg.Content = "已取消本次实验命令执行（用户拒绝审批）。"
			aprMsg.DurationMs = time.Since(started).Milliseconds()
			_ = e.store.UpdateMessage(context.Background(), &aprMsg)
			e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: aprMsg.ID, Payload: aprMsg})
			return aprMsg.Content, nil
		}
		aprMsg.Status = "done"
		aprMsg.Content = "审批已通过，正在启动实验运行…"
		aprMsg.DurationMs = time.Since(started).Milliseconds()
		_ = e.store.UpdateMessage(context.Background(), &aprMsg)
		e.bus.Publish(SSEEvent{Type: "message", ChatKind: string(chatKind), ChatID: chatID, PartID: partID, SessionKey: sessionKey, RunID: runID, BotID: bot.ID, MessageID: aprMsg.ID, Payload: aprMsg})
	}

	artDir := e.GroupArtifactDir(room.ID)
	_ = os.MkdirAll(artDir, 0o755)
	var nodeCfg *autoresearch.RemoteNodeConfig
	if strings.TrimSpace(room.ComputeNodeID) != "" && room.ComputeNodeID != "local" {
		if resolved, rErr := e.store.ResolveComputeNodeConfig(ctx, room.ComputeNodeID); rErr == nil {
			nodeCfg = resolved
		}
	}
	remoteRunDir := strings.TrimSpace(room.RemoteRepoPath)
	if room.PathMode == "local_sync_remote" && remoteRunDir != "" {
		remoteRunDir = strings.TrimRight(remoteRunDir, "/") + "/" + room.ID + "/" + autoresearch.SanitizeBranchName(branchLabel)
	}
	res, err := autoresearch.RunExperimentOnTarget(ctx, autoresearch.RunRequest{
		WorkDir:         runDir,
		Command:         cmd,
		ArtifactDir:     artDir,
		ExtraEnv:        e.store.ResolveSecretEnv(ctx),
		MaxRetries:      3,
		Node:            nodeCfg,
		PathMode:        room.PathMode,
		AssignedGPUIDs:  room.AssignedGPUIDs,
		RemoteWorkDir:   remoteRunDir,
		RemoteDataMount: room.RemoteDataMount,
	})
	if ctx.Err() != nil {
		_, _ = postRunnerMessage("*(实验运行已由用户中断)*", nil, nil, "stopped")
		return "", ctx.Err()
	}
	if err != nil {
		return postRunnerMessage("Runner 启动实验失败："+err.Error(), nil, nil, "error")
	}
	postIntact, postSHA, _ := autoresearch.VerifyWorktreeFrozenIntact(room.RepoPath, runDir, room.FrozenPaths)
	if !postIntact {
		frozenIntact = false
		frozenSHA = postSHA
	}

	artifactNames := make([]string, 0, len(res.ArtifactPaths))
	for _, fullPath := range res.ArtifactPaths {
		artifactNames = append(artifactNames, filepath.Base(fullPath))
	}
	ledgerBranch := branchLabel
	roleTag := inferBranchRoleTag(branchLabel)
	if runningProbe {
		roleTag = "sanity"
		if !strings.Contains(strings.ToLower(ledgerBranch), "probe") {
			ledgerBranch = branchLabel + " (probe)"
		}
	}
	runRecord := ExperimentRun{
		ID:            newID("run"),
		GroupID:       room.ID,
		Branch:        ledgerBranch,
		RoleTag:       roleTag,
		CommitSHA:     commitSHA,
		Command:       cmd,
		FinalCommand:  res.FinalCommand,
		WorkDir:       runDir,
		HardwareLabel: emptyOr(res.HardwareLabel, "cpu"),
		ExitCode:      res.ExitCode,
		Success:       res.Success && frozenIntact,
		OOMDowngrades: res.OOMDowngrades,
		RuntimeSec:    res.RuntimeSec,
		FrozenIntact:  frozenIntact,
		FrozenSHA256:  frozenSHA,
		Metrics:       res.Metrics,
		Artifacts:     artifactNames,
		StdoutTail:    firstTailClip(res.StdoutTail, 1500),
		StderrTail:    firstTailClip(res.StderrTail, 1500),
		ReviewStatus:  "pending",
		CreatedAt:     nowISO(),
	}
	if !frozenIntact {
		runRecord.ReviewStatus = "vetoed"
		runRecord.ReviewNote = "运行期间 Frozen Zone 哈希发生变更"
	}
	_ = e.store.InsertExperimentRun(ctx, runRecord)
	if room != nil {
		if latest, gErr := e.store.GetGroup(ctx, room.ID); gErr == nil && latest != nil {
			if latest.PipelineMeta == nil {
				latest.PipelineMeta = &ResearchPipelineMeta{}
			}
			if runningProbe {
				latest.PipelineMeta.LastRunKind = "probe"
				if res.Success && frozenIntact {
					latest.PipelineMeta.ProbePassed = true
				}
			} else {
				latest.PipelineMeta.LastRunKind = "full"
			}
			_ = e.store.SaveGroup(ctx, *latest)
		}
	}
	e.publishRoster(ctx)

	// Build DeepView table widget for extracted metrics
	rows := [][]string{
		{"执行分支", branchLabel},
		{"算力环境", emptyOr(res.HardwareLabel, "cpu")},
		{"运行状态", func() string {
			if res.Success {
				return fmt.Sprintf("成功 (exit=0, 耗时 %.2fs)", res.RuntimeSec)
			}
			return fmt.Sprintf("失败 (exit=%d, 耗时 %.2fs)", res.ExitCode, res.RuntimeSec)
		}()},
		{"OOM 自动降级", fmt.Sprintf("%d 次", res.OOMDowngrades)},
	}
	metricKeys := make([]string, 0, len(res.Metrics))
	for k := range res.Metrics {
		metricKeys = append(metricKeys, k)
	}
	sort.Strings(metricKeys)
	for _, k := range metricKeys {
		rows = append(rows, []string{k, fmt.Sprintf("%.4f", res.Metrics[k])})
	}
	widget := WidgetCard{
		ID:       newID("wgt"),
		Kind:     "deepview",
		Title:    fmt.Sprintf("Runner 零 Token 实验结果 · %s", branchLabel),
		ViewType: "table",
		Columns:  []string{"项目 / 指标", "实测值"},
		Rows:     rows,
		Status:   "done",
	}

	// Attach newly generated images
	var attachments []MessageAttachment
	for _, fullPath := range res.ArtifactPaths {
		base := filepath.Base(fullPath)
		attachments = append(attachments, MessageAttachment{
			Name:    base,
			Kind:    "image",
			Path:    fullPath,
			DataURL: fmt.Sprintf("/v1/researchbot/groups/%s/artifact?path=%s", url.PathEscape(room.ID), url.QueryEscape(base)),
		})
	}

	var sb strings.Builder
	runKindLabel := "Runner 零 Token 执行完成"
	if runningProbe {
		runKindLabel = "最小探针跑完了（Runner 零 Token 执行完成）"
	}
	if res.Success {
		sb.WriteString(fmt.Sprintf("%s：分支 `%s`，用时 `%.2fs`", runKindLabel, branchLabel, res.RuntimeSec))
		if res.OOMDowngrades > 0 {
			sb.WriteString(fmt.Sprintf("（中途显存吃紧，自动降级了 %d 次 batch）", res.OOMDowngrades))
		}
		sb.WriteString("，实测指标已经记进账本。\n")
	} else {
		sb.WriteString(fmt.Sprintf("在分支 `%s` 跑挂了（Runner 零 Token）：%s\n", branchLabel, res.FailureReason))
	}
	sb.WriteString(fmt.Sprintf("命令：`%s`\n", res.FinalCommand))
	if len(metricKeys) == 0 {
		sb.WriteString("这次日志里没抓到结构化指标（脚本 stdout 打个 JSON 或 `psnr=xx` 这类键值对就能自动入表）。\n")
	}
	if len(attachments) > 0 {
		sb.WriteString(fmt.Sprintf("顺手把新出的 %d 张结果图也贴上来了。\n", len(attachments)))
	}
	if res.StdoutTail != "" {
		sb.WriteString("\n```text\n" + firstTailClip(res.StdoutTail, 900) + "\n```")
	}
	if !res.Success && res.StderrTail != "" {
		sb.WriteString("\n报错尾部：\n```text\n" + firstTailClip(res.StderrTail, 900) + "\n```")
	}

	status := "done"
	if !res.Success {
		status = "error"
	}
	return postRunnerMessage(sb.String(), []WidgetCard{widget}, attachments, status)
}

func inferBranchRoleTag(branch string) string {
	b := strings.ToLower(strings.TrimSpace(branch))
	switch {
	case strings.Contains(b, "baseline") || b == "main" || b == "master":
		return "baseline"
	case strings.Contains(b, "ablation") || strings.Contains(b, "abl"):
		return "ablation"
	case strings.Contains(b, "sanity") || strings.Contains(b, "dry"):
		return "sanity"
	default:
		return "proposed"
	}
}

func firstTailClip(s string, maxChars int) string {
	s = strings.TrimSpace(s)
	if len(s) <= maxChars {
		return s
	}
	return "…\n" + s[len(s)-maxChars:]
}
