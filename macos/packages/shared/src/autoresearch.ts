/**
 * ReadX 6-Bot 科研协同工作台（AutoResearch Lab OS）前后端共享契约。
 * 与 Go internal/autoresearch/types.go 保持严格 JSON 字段一致。
 */

export type BotRole = 'chief' | 'scout' | 'architect' | 'engineer' | 'runner' | 'critic' | 'human';

export type LabStage = 'intake' | 'kickoff' | 'debate' | 'sanity' | 'run' | 'report';

export type LabProjectStatus =
  | 'idle'
  | 'waiting_intake'
  | 'waiting_config'
  | 'running'
  | 'waiting_approval'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type LabBranchStatus =
  | 'proposed'
  | 'debating'
  | 'approved'
  | 'sanity_pass'
  | 'proxy_run'
  | 'full_run'
  | 'winner'
  | 'pruned'
  | 'vetoed';

export type LabRunTier = 'sanity' | 'proxy' | 'full';

export type LabRunStatus = 'running' | 'completed' | 'failed' | 'early_stopped';

export type BotEnvelopeKind =
  | 'intake'
  | 'brief'
  | 'proposal'
  | 'critique'
  | 'approval'
  | 'sanity'
  | 'metric'
  | 'comparison'
  | 'review'
  | 'veto'
  | 'report'
  | 'steer'
  | 'system';

export interface AutoResearchHardwareProfile {
  tier: 'cuda-high' | 'cuda-mid' | 'apple-mps' | 'cpu-only' | string;
  gpuName?: string;
  vramGb?: number;
  cpuCores: number;
  ramGb: number;
  os: string;
  arch: string;
  accelerator: string;
  pythonPath?: string;
  dockerAvailable: boolean;
  recommendedScale: string;
  maxRecommendedMin: number;
  notes?: string;
}

export interface AutoResearchBackendInfo {
  id: string;
  name: string;
  kind: 'acp-cli' | 'http-api' | string;
  command?: string;
  available: boolean;
  capabilities?: string[];
  detail?: string;
}

export interface BotPermissionSpec {
  role: BotRole;
  displayName: string;
  shortName: string;
  badge: string;
  summary: string;
  allowedTools: string[];
  forbiddenZone: string;
  canWriteCode: boolean;
  canRunGpu: boolean;
  canWriteLedger: boolean;
  canVeto: boolean;
  canCallLlm: boolean;
}

export interface BotRouteConfig {
  role: BotRole;
  backend: string;        // 'http-api' | 'claude' | 'codex' | 'gemini' | 'kimi' | 'none'
  provider?: string;      // e.g. 'openai' | 'anthropic' | 'deepseek' | 'google'
  model?: string;         // e.g. 'gpt-4.1' | 'claude-sonnet-4-5'
  modelFamily?: string;   // 'openai' | 'anthropic' | 'google' | 'deepseek' | 'qwen' | 'glm' | 'kimi' | 'local'
  baseUrl?: string;
}

export interface BotConfigState {
  routes: Record<string, BotRouteConfig>;
  permissions: BotPermissionSpec[];
  crossFamilyOk: boolean;
  crossFamilyWarning?: string;
}

export interface HypothesisProposal {
  id: string;
  title: string;
  motivation: string;
  mechanism: string;
  targetModules: string[];
  expectedGain: string;
  sideEffects: string;
  estimatedGpuMin: number;
  noveltyScore: number;
  feasibilityScore: number;
  citations?: string[];
}

export interface IntakeQuestion {
  id: string;
  label: string;
  prompt: string;
  kind: 'text' | 'textarea' | 'select';
  placeholder?: string;
  options?: string[];
  required: boolean;
}

export interface LabIntake {
  status: 'questions' | 'brief_ready' | 'confirmed' | string;
  goalPain?: string;
  repoPath?: string;
  trainCommand?: string;
  evalCommand?: string;
  mutablePaths?: string[];
  frozenPaths?: string[];
  baselinePapers?: string;
  primaryMetric?: string;
  higherIsBetter?: boolean | null;
  targetStopStage?: string;
  notes?: string;
  briefMarkdown?: string;
  confirmed?: boolean;
  updatedAt?: string;
}

export interface IntakeSubmission {
  goalPain?: string;
  repoPath?: string;
  trainCommand?: string;
  evalCommand?: string;
  mutablePaths?: string[];
  frozenPaths?: string[];
  baselinePapers?: string;
  primaryMetric?: string;
  higherIsBetter?: boolean;
  targetStopStage?: string;
  notes?: string;
}

export interface LabProject {
  id: string;
  title: string;
  goal: string;
  domain: string;
  repoPath: string;
  mutablePaths: string[];
  frozenPaths: string[];
  frozenSha256: string;
  seedDocKeys: string[];
  botRoutes: Record<string, BotRouteConfig>;
  intake: LabIntake;
  stage: LabStage;
  status: LabProjectStatus;
  hardware: AutoResearchHardwareProfile;
  winnerBranchId?: string;
  reportMarkdown?: string;
  latexProjectId?: string;
  canvasBoardId?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LabBranch {
  id: string;
  projectId: string;
  parentBranchId?: string;
  name: string;
  title: string;
  proposal: HypothesisProposal;
  worktreePath?: string;
  gitBranch?: string;
  status: LabBranchStatus;
  debateRounds: number;
  healRounds: number;
  tokenUsed: number;
  criticVerdict?: string;
  criticNotes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LabRun {
  runId: string;
  projectId: string;
  branchId: string;
  branchName?: string;
  tier: LabRunTier;
  status: LabRunStatus;
  hyperparams: Record<string, unknown>;
  metrics: Record<string, number>;
  primaryMetricName: string;
  primaryMetricVal: number;
  baselineVal: number;
  delta: number;
  /** 主指标方向：true = 越高越好，false = 越低越好（MSE/RMSE/Loss/LPIPS/FID 等） */
  higherIsBetter: boolean;
  artifactImages: string[];
  oomDowngrades: number;
  earlyStopReason?: string;
  metricsSha256: string;
  frozenSha256: string;
  runtimeSec: number;
  stdoutTail?: string;
  stderrTail?: string;
  createdAt: string;
}

export interface BotEnvelope {
  id: string;
  projectId: string;
  threadId?: string;
  sender: BotRole;
  recipient: BotRole | 'all';
  kind: BotEnvelopeKind;
  branchId?: string;
  runId?: string;
  artifactPaths?: string[];
  summary: string;
  payload?: Record<string, unknown>;
  approvalStatus?: '' | 'pending' | 'approved' | 'rejected';
  createdAt: string;
}

export interface BotMemoryEntry {
  id: string;
  projectId?: string;
  botRole: BotRole;
  branchId?: string;
  kind: 'memory' | 'negative_result' | 'pitfall' | 'criterion' | string;
  title: string;
  content: string;
  memoryMdPath?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BotMemoryBundle {
  role: BotRole;
  memoryMdPath: string;
  markdown: string;
  entries: BotMemoryEntry[];
  negativeResults: BotMemoryEntry[];
}

export interface LabStageMeta {
  id: LabStage;
  step: number;
  title: string;
  shortTitle: string;
  description: string;
}

export interface LabBotStatus {
  role: BotRole;
  active: boolean;
  activity: string;
  gpuUtilPct?: number;
  updatedAt?: string;
}

export interface LabProjectDetail {
  project: LabProject;
  branches: LabBranch[];
  runs: LabRun[];
  messages: BotEnvelope[];
  botStatuses: LabBotStatus[];
  stageMeta: LabStageMeta[];
  latexTable: string;
  markdownTable: string;
}

export interface LabEvent {
  type: 'ready' | 'message' | 'project_status' | 'branch_update' | 'run_recorded' | 'bot_status';
  projectId: string;
  stage?: LabStage;
  message?: string;
  payload?: unknown;
  timestamp?: string;
}

export interface CreateLabProjectInput {
  title?: string;
  goal: string;
  domain?: string;
  repoPath?: string;
  mutablePaths?: string[];
  frozenPaths?: string[];
  seedDocKeys?: string[];
  botRoutes?: Record<string, BotRouteConfig>;
}

export interface BranchPatchInput {
  title?: string;
  motivation?: string;
  mechanism?: string;
  expectedGain?: string;
  sideEffects?: string;
}

export interface BranchCodeDiff {
  branchId: string;
  branchName: string;
  worktreePath: string;
  frozenSha256: string;
  frozenIntact: boolean;
  mutableFiles: string[];
  frozenFiles: string[];
  diffText: string;
  activeFileName?: string;
  activeFileContent?: string;
}
