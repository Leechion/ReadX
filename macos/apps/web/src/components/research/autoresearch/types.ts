import type {
  AutoResearchHardwareProfile,
  BotRole,
  LabBranchStatus,
  LabProjectStatus,
  LabRunTier,
  LabStage,
  LabStageMeta,
} from '@cbct/shared';

export type DrawerTab = 'ledger' | 'canvas' | 'code' | 'bots';

export interface BotDisplayMeta {
  role: BotRole;
  displayName: string;
  shortName: string;
  handle: string;
  avatarText: string;
  accentVar: string;
  tagline: string;
  permissionSummary: string;
  zeroToken?: boolean;
}

export const BOT_ROLES_ORDER: BotRole[] = [
  'chief',
  'scout',
  'architect',
  'engineer',
  'runner',
  'critic',
];

export const BOT_META: Record<BotRole, BotDisplayMeta> = {
  chief: {
    role: 'chief',
    displayName: '课题总管（Chief）',
    shortName: '总管',
    handle: '@总管',
    avatarText: '总',
    accentVar: 'var(--color-accent)',
    tagline: '调度推进、审批汇总与战报交付',
    permissionSummary: '仅读写任务树与审批卡；禁写业务代码、禁调显卡',
  },
  scout: {
    role: 'scout',
    displayName: '文献侦察（Scout）',
    shortName: '侦察',
    handle: '@侦察',
    avatarText: '侦',
    accentVar: 'var(--color-info)',
    tagline: '检索 ReadX 书库与外部论文，整理方法卡',
    permissionSummary: '只读文献与检索；禁写代码、禁调显卡',
  },
  architect: {
    role: 'architect',
    displayName: '方案架构（Architect）',
    shortName: '架构',
    handle: '@架构',
    avatarText: '架',
    accentVar: 'var(--color-entity-4)',
    tagline: '结合踩坑账本提出创新方案与分支 DAG',
    permissionSummary: '只读账本与文献；禁写业务代码、禁调显卡',
  },
  engineer: {
    role: 'engineer',
    displayName: '代码工程（Engineer）',
    shortName: '工程',
    handle: '@工程',
    avatarText: '工',
    accentVar: 'var(--color-warn)',
    tagline: '唯一写码者，仅在独立分支可变区实现与自检',
    permissionSummary: '仅可写 worktree 可变区；冻结区物理只读，禁改账本',
  },
  runner: {
    role: 'runner',
    displayName: '算力管家（Runner）',
    shortName: '算力',
    handle: '@算力',
    avatarText: '算',
    accentVar: 'var(--color-good)',
    tagline: '零模型消耗守护：锁死冻结区、阶梯烧卡与真实记账',
    permissionSummary: '零 LLM 调用；唯一可写不可篡改 SQLite 实验账本',
    zeroToken: true,
  },
  critic: {
    role: 'critic',
    displayName: '对抗审稿（Critic）',
    shortName: '审稿',
    handle: '@审稿',
    avatarText: '审',
    accentVar: 'var(--color-bad)',
    tagline: '跨模型家族独立审查 Diff、账本与视觉对比，握有一票否决权',
    permissionSummary: '只读代码 Diff、SQLite 账本与定性对比图；可一票否决',
  },
  human: {
    role: 'human',
    displayName: '研究者（你）',
    shortName: '你',
    handle: '@我',
    avatarText: '我',
    accentVar: 'var(--color-ink)',
    tagline: '最终决策者与审批人',
    permissionSummary: '全权审批与随时 @ 任意助手',
  },
};

export const LAB_STAGES: LabStageMeta[] = [
  { id: 'intake', step: 1, title: '1. 立项访谈', shortTitle: '访谈', description: 'Chief 提出结构化澄清问题，人类补充真实仓库、训练/评测命令、核心指标与方向后确认立项简报' },
  { id: 'kickoff', step: 2, title: '2. 调研与派单', shortTitle: '调研', description: 'Scout 真实检索 ReadX 本地书库与 arXiv/OpenAlex，Architect 结合真实文献与仓库文件树生成提案' },
  { id: 'debate', step: 3, title: '3. 对抗与审批', shortTitle: '对抗', description: 'Critic 真实对抗评审，人类审阅分支动机、拟改文件、风险意见与预期开销后逐项批准' },
  { id: 'sanity', step: 4, title: '4. 自检', shortTitle: '自检', description: '真实仓库隔离工作区、Engineer 改码并真实执行训练命令自检' },
  { id: 'run', step: 5, title: '5. 实测', shortTitle: '实测', description: 'Runner 真实执行训练/评测命令并记录不可变账本' },
  { id: 'report', step: 6, title: '6. 战报', shortTitle: '战报', description: 'Critic 基于真实 Diff 与账本验收，Chief 输出战报与 LaTeX 表格' },
];

export function stageIndexOf(stage?: LabStage | string): number {
  const idx = LAB_STAGES.findIndex((s) => s.id === stage);
  return idx >= 0 ? idx : 0;
}

export function formatProjectStatus(status?: LabProjectStatus | string): { label: string; tone: 'good' | 'warn' | 'bad' | 'info' | 'neutral' } {
  switch (status) {
    case 'running':
      return { label: '协作推进中', tone: 'info' };
    case 'waiting_intake':
      return { label: '等待立项访谈', tone: 'warn' };
    case 'waiting_config':
      return { label: '等待绑定仓库与命令', tone: 'warn' };
    case 'waiting_approval':
      return { label: '等待你的确认', tone: 'warn' };
    case 'paused':
      return { label: '已暂停', tone: 'neutral' };
    case 'completed':
      return { label: '战报已就绪', tone: 'good' };
    case 'failed':
      return { label: '遇到异常', tone: 'bad' };
    case 'cancelled':
      return { label: '已终止', tone: 'neutral' };
    default:
      return { label: '待启动', tone: 'neutral' };
  }
}

export function formatBranchStatus(status?: LabBranchStatus | string): { label: string; tone: 'good' | 'warn' | 'bad' | 'info' | 'neutral' } {
  switch (status) {
    case 'proposed':
      return { label: '已提案', tone: 'neutral' };
    case 'debating':
      return { label: '对抗评审中', tone: 'info' };
    case 'approved':
      return { label: '已批准', tone: 'info' };
    case 'sanity_pass':
      return { label: '自检通过', tone: 'good' };
    case 'proxy_run':
      return { label: '小样快跑', tone: 'info' };
    case 'full_run':
      return { label: '全量实测', tone: 'info' };
    case 'winner':
      return { label: '优胜分支', tone: 'good' };
    case 'pruned':
      return { label: '已剪枝', tone: 'neutral' };
    case 'vetoed':
      return { label: '审稿否决', tone: 'bad' };
    default:
      return { label: status || '待定', tone: 'neutral' };
  }
}

export function formatRunTier(tier?: LabRunTier | string): string {
  switch (tier) {
    case 'sanity':
      return '自检';
    case 'proxy':
      return '小样';
    case 'full':
      return '全量';
    default:
      return tier || '实测';
  }
}

export function formatHardwareSummary(hw?: AutoResearchHardwareProfile): { label: string; tooltip: string } {
  if (!hw) {
    return { label: '算力探测中', tooltip: '正在探测本机 GPU / MPS / CPU 环境' };
  }
  const acc = (hw.accelerator || hw.tier || '').toLowerCase();
  const vram = hw.vramGb ? `${hw.vramGb}GB` : `${hw.ramGb}GB 内存`;
  let label = `CPU 模式 · ${hw.cpuCores}核`;
  if (acc.includes('cuda') || hw.tier?.startsWith('cuda')) {
    label = `显卡加速 · ${vram}`;
  } else if (acc.includes('mps') || hw.tier === 'apple-mps') {
    label = `Apple 芯片加速 · ${vram}`;
  }
  const tooltip = [
    hw.gpuName ? `设备: ${hw.gpuName}` : '',
    `加速类型: ${hw.accelerator || hw.tier}`,
    `CPU/内存: ${hw.cpuCores} 核 / ${hw.ramGb}GB`,
    `容器支持: ${hw.dockerAvailable ? '可用' : '未检测到'}`,
    hw.pythonPath ? `Python: ${hw.pythonPath}` : '',
    hw.notes || '',
  ].filter(Boolean).join('\n');
  return { label, tooltip };
}

export function shortSha(sha?: string): string {
  if (!sha) return '—';
  return sha.length > 10 ? sha.slice(0, 10) : sha;
}

export function formatTimeShort(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}
