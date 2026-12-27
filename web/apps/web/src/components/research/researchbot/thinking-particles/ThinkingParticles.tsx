import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { SHAPE_NAMES } from './ThinkingParticlesEngine';
import { mountThinkingParticlesRuntime, type MotionRuntimeController } from './motion-runtime';

export interface WorkflowStepItem {
  id: string;
  label: string;
  shapeIndex: number; // 0: Magnifier, 1: Rubik's Cube, 2: Bricks, 3: Robot Arm, 4: Gift Box
  status: 'running' | 'done' | 'error';
  detail?: string;
}

export interface ToolTraceLike {
  tool?: string;
  label?: string;
  summary?: string;
  status?: string;
}

/**
 * 将 ReadX Agent 的真实工具名、操作 ID（含 readx_execute_action 的 actionId）与摘要映射到五种 3D 粒子形态：
 * - 0 放大镜 (Magnifier): 检索、查文献、读文件、列出接口/目录/表、查邮件/GitHub、只读查询
 * - 1 魔方 (Rubik's Cube): 深度思考、规划实验、审稿/核验、提出创新点、公式推导/分析
 * - 2 积木 (Bricks): 写入/编辑文件、新建/修改书架/合集/文献元数据/工作台/LaTeX/笔记/批注/画布/术语
 * - 3 机械臂 (Robot Arm): 终端命令、运行训练/实验、调用外部 MCP、桌面操控、翻译/OCR/编译/同步/发信、委派子任务
 * - 4 礼盒 (Gift Box): 生成 PPT/播客/报告、汇总结论、最终收尾交付
 */
export function inferShapeForTool(toolName?: string, label?: string, summary?: string): number {
  const name = (toolName || '').toLowerCase();
  const detail = `${label || ''} ${summary || ''}`.toLowerCase();
  const combined = `${name} ${detail}`;

  // 1) 成品交付与汇总优先识别（PPT / 播客 / 汇报 / 静默完成）
  if (
    /routine_no_update|ppt|presentation|podcast|report|summary|deliver|notify|海报|播客|汇报|总结|交付|成品/.test(
      combined,
    )
  ) {
    return 4; // 礼盒
  }

  // 2) 明确只读工具 或 readx_execute_action 中的查询/列出类操作 -> 放大镜
  if (
    /^(search_library|read_file|list_files|read_skill|tool_search|tool_describe|readx_list_actions|mcp_list_tools|list_agent_tables|query_agent_data|git_diff|github_explore)$/.test(
      name,
    ) ||
    (name === 'cua_driver' && /status|doctor|list_|capture|inspect|windows|apps/.test(detail)) ||
    /(?:^|[./:\s])(list|get|search|read|overview|status|info|health|preview|lookup|fetch|find|query|capture|windows)(?:$|[./:\s])|检索|搜索|查询|读取|查看|列出|查文献|浏览|获取|核查|捕获|感知/.test(
      detail,
    )
  ) {
    return 0; // 放大镜
  }

  // 3) 写入、新建、修改、搭建、组织类工具或操作 -> 积木
  if (
    /^(write_file|exec_agent_data|ensure_worktree|register_verified_citation)$/.test(name) ||
    /(?:^|[./:\s])(create|update|save|upsert|edit|write|add|set|rename|move|tag|patch|categories|shelf|workbench|notes|annotation|glossary|flashcard|canvas)(?:$|[./:\s])|documents\.update|latex\.(?:create|save|write|update)|写入|新建|创建|修改|编辑|保存|更新|书架|合集|整理|搭建|批注|闪卡|术语|工作台/.test(
      detail,
    )
  ) {
    return 2; // 积木
  }

  // 4) 规划、推演、审稿、核验类 -> 魔方
  if (
    /^(update_experiment_plan|propose_innovation_ideas|veto_branch|verify_manuscript_grounding)$/.test(
      name,
    ) ||
    /plan|think|reason|verify|critic|review|analy|rebuttal|formula|思考|规划|推理|分析|审稿|核验|推导|创新点|对比/.test(
      combined,
    )
  ) {
    return 1; // 魔方
  }

  // 5) 终端、实验、MCP、桌面操控、编译/翻译/同步/发信、委派 -> 机械臂
  if (
    /^(run_terminal|run_experiment|mcp_call_tool|delegate_work|acp_run|cua_driver|skydive|freefall)$/.test(
      name,
    ) ||
    /(?:^|[./:\s])(run|exec|compile|translate|ocr|sync|send|export|delete|remove|start|stop|deploy|restart|mcp|cua|desktop|terminal|command)(?:$|[./:\s])|终端|命令|实验|编译|翻译|同步|发送|导出|删除|操控|委派|mcp/.test(
      combined,
    ) ||
    name === 'readx_execute_action'
  ) {
    return 3; // 机械臂
  }

  return 1; // 默认魔方（推理）
}

/** 从一组工具调用记录推断当前工作流阶段的形态（优先取正在运行中的工具，否则取最后一个工具） */
export function inferShapeForTraces(traces?: ToolTraceLike[] | null): number {
  if (!traces || traces.length === 0) return 1;
  const active = [...traces].reverse().find((t) => t.status === 'running');
  const pick = active ?? traces[traces.length - 1];
  if (!pick) return 1;
  return inferShapeForTool(pick.tool, pick.label, pick.summary);
}

/** 根据思考文本语义（优先分析尾部最新思路）与所处阶段映射五种形态 */
export function inferShapeForThinkingText(
  text?: string,
  hasPriorTools = false,
  isFinalBeforeAnswer = false,
): number {
  const raw = (text || '').trim();
  // 流式思考很长时，取尾部 280 字反映当下正在切换的工作流动作
  const focus = raw.length > 280 ? raw.slice(-280).toLowerCase() : raw.toLowerCase();

  if (focus) {
    if (
      /终端|命令|运行|执行|脚本|编译|翻译|部署|重启|实验|操控|委派|调用\s*mcp|run_terminal|run_experiment|mcp_call|compile|deploy|execute/.test(
        focus,
      )
    ) {
      return 3; // 机械臂
    }
    if (
      /写入|修改|编辑|新建|创建|添加|更新|保存|搭建|整理|书架|合集|批注|闪卡|术语|latex|write_file|create|update|edit|build/.test(
        focus,
      )
    ) {
      return 2; // 积木
    }
    if (
      /检索|搜索|查询|查找|读取|查看|查一下|列出|获取|看看|文献库|search|read_file|list_files|lookup|fetch/.test(
        focus,
      )
    ) {
      return 0; // 放大镜
    }
    if (
      /总结|汇总|整理回复|综上|结论|汇报|回答用户|最终答案|交付|完成回复|summar|conclud|deliver|final answer/.test(
        focus,
      )
    ) {
      return 4; // 礼盒
    }
    if (/分析|推理|规划|对比|思路|推导|公式|方案|验证|核验|审稿|plan|analyz|reason|verify|review/.test(focus)) {
      return 1; // 魔方
    }
  }

  // 工具全部跑完后进入最后一段收尾思考 -> 礼盒（准备交付结果）
  if (isFinalBeforeAnswer && hasPriorTools) return 4;
  return 1; // 默认魔方（深度思考）
}

function resolveThemeColors(el: HTMLElement | null, muted = false) {
  let dark = false;
  if (el) {
    const host = el.closest('[data-theme]');
    if (host?.getAttribute('data-theme') === 'dark') {
      dark = true;
    } else if (typeof window !== 'undefined') {
      const bg = window.getComputedStyle(el).color;
      const m = bg.match(/\d+/g);
      if (m && m.length >= 3) {
        const lum = 0.299 * Number(m[0]) + 0.587 * Number(m[1]) + 0.114 * Number(m[2]);
        dark = lum > 155;
      }
    }
  }
  if (muted) {
    return dark
      ? {
          dotColor: '#9898a2',
          ambientColor: 'rgba(152, 152, 162, 0.2)',
          shadowColor: 'rgba(152, 152, 162, 0.16)',
          bgColor: 'transparent',
        }
      : {
          dotColor: '#7c7c85',
          ambientColor: 'rgba(124, 124, 133, 0.2)',
          shadowColor: 'rgba(124, 124, 133, 0.2)',
          bgColor: 'transparent',
        };
  }
  if (dark) {
    return {
      dotColor: '#e4e4e7',
      ambientColor: 'rgba(228, 228, 231, 0.22)',
      shadowColor: 'rgba(228, 228, 231, 0.18)',
      bgColor: 'transparent',
    };
  }
  return {
    dotColor: '#2a2a2e',
    ambientColor: 'rgba(42, 42, 46, 0.22)',
    shadowColor: 'rgba(42, 42, 46, 0.26)',
    bgColor: 'transparent',
  };
}

/**
 * 紧凑行内「五形态 3D Bayer 粒子变形小图标」（直接替换「思考过程」与工具步骤左侧图标）：
 * - 严格按工作流当前任务映射五种 3D 实体形态：
 *   0 放大镜（检索/读取）· 1 魔方（推理/规划）· 2 积木（写入/搭建）· 3 机械臂（执行/操控）· 4 礼盒（汇总/交付）；
 * - 运行中（`active=true`）：任务切换时平滑执行 0.90s 确定性弧线粒子变形，停留时保持微动；
 * - 完成后（`active=false`）：定格在对应任务的清晰聚拢形态，零 RAF 零 CPU 开销。
 */
export const ThinkingParticleIcon = memo(function ThinkingParticleIcon({
  active = false,
  shapeIndex = 1,
  size = 20,
}: {
  active?: boolean;
  shapeIndex?: number;
  size?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctrlRef = useRef<MotionRuntimeController | null>(null);
  const clampedShape = Math.max(0, Math.min(4, Math.round(shapeIndex)));
  const stageMeta = SHAPE_NAMES[clampedShape] ?? SHAPE_NAMES[1];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const colors = resolveThemeColors(canvas, true);
    const ctrl = mountThinkingParticlesRuntime(canvas, {
      shapeIndex: clampedShape,
      skipInitialGather: !active,
      paused: !active,
      mini: true,
      loopAnim: true,
      ...colors,
    });
    ctrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      ctrlRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    ctrlRef.current?.setShape(clampedShape);
  }, [clampedShape]);

  useEffect(() => {
    ctrlRef.current?.setPaused(!active);
  }, [active]);

  return (
    <canvas
      ref={canvasRef}
      className="tp-mini-icon-canvas"
      style={{ width: size, height: size }}
      title={stageMeta ? `${stageMeta.label} (${stageMeta.en})` : undefined}
      aria-hidden="true"
    />
  );
});

/** 3x3 错开呼吸状态方格（每格 5px / 间距 2px，1.1s 周期） */
export const ThinkingGridMark = memo(function ThinkingGridMark({ active = true }: { active?: boolean }) {
  return (
    <span className={`tp-grid-mark${active ? ' is-active' : ''}`} aria-hidden="true">
      {Array.from({ length: 9 }).map((_, i) => (
        <span key={i} className="tp-grid-cell" style={{ animationDelay: `${((i * 130) % 1100)}ms` }} />
      ))}
    </span>
  );
});

/**
 * 嵌入 ReadX Lab 对话流的「五形态 3D 粒子工作流舞台」：
 * - 实时跟随智能体的思考与工具调用步骤，在 放大镜 / 魔方 / 积木 / 机械臂 / 礼盒 间粒子弧线变形；
 * - 支持鼠标拖拽旋转与键盘 ←/→/Home 旋转、点击五个形态标签自由预览切换；
 * - 完成后由外层折叠，仅在展开或运行中占用单条 RAF。
 */
export const LabWorkflowParticleStage = memo(function LabWorkflowParticleStage({
  active,
  steps,
  durationMs,
  thinkingText,
  reducedMotion,
}: {
  active: boolean;
  steps: WorkflowStepItem[];
  durationMs?: number;
  thinkingText?: string;
  reducedMotion?: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctrlRef = useRef<MotionRuntimeController | null>(null);
  const [liveSeconds, setLiveSeconds] = useState<number>(() =>
    durationMs && durationMs > 0 ? durationMs / 1000 : 0,
  );
  const [manualShape, setManualShape] = useState<number | null>(null);
  const [showRawThinking, setShowRawThinking] = useState(false);

  // 当前目标形态：运行中跟随最新步骤，若已手动点选形态则优先展示所选形态，完成后默认停在礼盒(4)
  const autoShapeIndex = useMemo(() => {
    if (!active) return 4; // 礼盒：完成交付
    if (steps.length === 0) return 0; // 放大镜：初始检索/准备
    const latest = steps[steps.length - 1];
    return latest?.shapeIndex ?? 1;
  }, [active, steps]);

  const targetShape = manualShape !== null ? manualShape : autoShapeIndex;

  const activeRef = useRef(active);
  activeRef.current = active;

  // 当新步骤进入且处于运行态时，清除手动预览锁定，恢复跟随工作流自动变形
  useEffect(() => {
    if (active) setManualShape(null);
  }, [active, steps.length]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const colors = resolveThemeColors(wrapRef.current);
    const ctrl = mountThinkingParticlesRuntime(canvas, {
      shapeIndex: targetShape,
      skipInitialGather: !active,
      paused: !active,
      reducedMotion,
      loopAnim: true,
      ...colors,
      onTickElapsed: (sec) => {
        if (activeRef.current) setLiveSeconds(sec);
      },
    });
    ctrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      ctrlRef.current = null;
    };
    // Mount once per visible stage; shape/reducedMotion/colors updated reactively below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    ctrlRef.current?.setPaused(!active);
  }, [active]);

  useEffect(() => {
    ctrlRef.current?.setShape(targetShape);
  }, [targetShape]);

  useEffect(() => {
    ctrlRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    if (!active && durationMs && durationMs > 0) {
      setLiveSeconds(durationMs / 1000);
    }
  }, [active, durationMs]);

  const displaySec =
    !active && durationMs && durationMs > 0
      ? (durationMs / 1000).toFixed(1)
      : liveSeconds.toFixed(1);

  return (
    <div className="tp-workflow-card" ref={wrapRef}>
      <div className="tp-workflow-visual">
        <canvas
          ref={canvasRef}
          className="tp-workflow-canvas"
          tabIndex={0}
          role="img"
          aria-label={`3D thinking workflow particle shape: ${SHAPE_NAMES[targetShape]?.en || 'Thinking'}`}
        />
        <div className="tp-shape-pills" role="tablist" aria-label="工作流形态切换">
          {SHAPE_NAMES.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={targetShape === idx}
              className={`tp-shape-pill${targetShape === idx ? ' is-active' : ''}`}
              onClick={() => setManualShape(idx)}
              title={`${s.label} · ${s.en}`}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      <div className="tp-workflow-right">
        <div className="tp-workflow-head">
          <ThinkingGridMark active={active} />
          <span className="tp-workflow-title">{active ? 'Thinking' : 'Thought'}</span>
          <span className="tp-workflow-sec">{displaySec}s</span>
        </div>

        <ol className="tp-step-list" aria-live="polite" aria-atomic="false">
          {steps.length === 0 ? (
            <li className="tp-step-item is-current">
              <span>理解需求并检索上下文</span>
            </li>
          ) : (
            steps.map((st, idx) => {
              const isCurrent = active && idx === steps.length - 1;
              return (
                <li
                  key={st.id}
                  className={`tp-step-item${isCurrent ? ' is-current' : ' is-past'}${st.status === 'error' ? ' is-err' : ''}`}
                  onClick={() => setManualShape(st.shapeIndex)}
                  title={st.detail || st.label}
                >
                  <span>{st.label}</span>
                </li>
              );
            })
          )}
        </ol>

        {thinkingText && thinkingText.trim().length > 0 ? (
          <div className="tp-raw-think-wrap">
            <button
              type="button"
              className="tp-raw-think-btn"
              onClick={() => setShowRawThinking((v) => !v)}
            >
              {showRawThinking ? '收起思考原文' : '查看思考原文'}
            </button>
            {showRawThinking ? <div className="tp-raw-think-body">{thinkingText}</div> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});

/** 独立可复用 React 入口组件（满足 `<ThinkingParticles />` 直接调用） */
export function ThinkingParticles({
  height,
  reducedMotion,
  shapeIndex = 0,
}: {
  height?: number;
  reducedMotion?: boolean;
  shapeIndex?: number;
}) {
  const [activeIdx, setActiveIdx] = useState(shapeIndex);
  const demoSteps = useMemo<WorkflowStepItem[]>(
    () =>
      SHAPE_NAMES.slice(0, activeIdx + 1).map((s, i) => ({
        id: s.id,
        label: `${s.en} · ${s.label}`,
        shapeIndex: i,
        status: i === activeIdx ? 'running' : 'done',
      })),
    [activeIdx],
  );

  useEffect(() => {
    setActiveIdx(shapeIndex);
  }, [shapeIndex]);

  return (
    <div style={height ? { minHeight: height } : undefined}>
      <LabWorkflowParticleStage
        active
        steps={demoSteps}
        reducedMotion={reducedMotion}
      />
    </div>
  );
}
