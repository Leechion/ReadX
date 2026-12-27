// Shared TypeScript contracts for ReadX's 1:1 DS-Bot backend replication.

export type DSChatKind = 'bot' | 'group' | 'side' | 'work';

export function buildSessionKey(kind: DSChatKind, chatId: string, partId?: string): string {
  const pid = partId && partId.trim() ? partId.trim() : kind === 'work' ? 'main' : 'part_1';
  return `${kind}:${chatId}:${pid}`;
}

export interface DSChatPart {
  id: string;
  title?: string;
  summary?: string;
  createdAt: string;
}

export interface ResearchBot {
  id: string;
  name: string;
  role: string;
  shape: string;
  color: string;
  avatarImage?: string;
  isMain: boolean;
  engine?: string;
  modelRef?: string;
  effort?: 'low' | 'medium' | 'high' | string;
  presenceStatus?: 'online' | 'focus' | 'dnd';
  instructions?: string;
  permissionPreset: string;
  workDir?: string;
  extraDirs?: string[];
  skillIds?: string[];
  mcpServerIds?: string[];
  privateMode: boolean;
  sectionId?: string;
  pinned: boolean;
  pinOrder: number;
  hidden: boolean;
  currentPartId: string;
  parts: DSChatPart[];
  createdAt: string;
  updatedAt: string;
}

export interface DSGroupTodo {
  id: string;
  text: string;
  done: boolean;
  createdBy?: string;
  createdAt: string;
}

export interface DSGroupTask {
  id: string;
  botId: string;
  goal: string;
  status: 'active' | 'review' | 'blocked' | 'done' | 'cancelled' | string;
  progress?: string;
  result?: string;
  reason?: string;
  startedAt: string;
  updatedAt: string;
}

export interface DSGoalStageTask {
  id: string;
  botId: string;
  task: string;
  status: string;
  report?: string;
  evidence?: string;
}

export interface DSGoalStage {
  id: string;
  title: string;
  acceptance: string;
  status: string;
  reworks?: number;
  tasks: DSGoalStageTask[];
}

export interface DSGoal {
  id: string;
  revision: number;
  status: 'drafting' | 'running' | 'paused' | 'completed' | 'cancelled' | string;
  title: string;
  brief?: string;
  objective?: string;
  acceptance?: string;
  constraints?: string[];
  stages?: DSGoalStage[];
  current: number;
  summary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DSGroup {
  id: string;
  name: string;
  named: boolean;
  notice?: string;
  avatarImage?: string;
  mode: 'admin' | 'everyone';
  adminBotId: string;
  members: string[];
  permissionPreset: string;
  workDir?: string;
  extraDirs?: string[];
  repoPath?: string;
  frozenPaths?: string[];
  trainCmd?: string;
  evalCmd?: string;
  goalStage?: string;
  pipelineStage?: DSResearchPipelineStage;
  autoPilot?: DSAutoPilotMode;
  pipelineMeta?: DSResearchPipelineMeta;
  topicGoal?: string;
  topicLocked?: boolean;
  seedPapers?: string[];
  computeNodeId?: string;
  assignedGpuIds?: string;
  computeTier?: string;
  pathMode?: DSPathMode;
  remoteRepoPath?: string;
  remoteDataMount?: string;
  frozenBaselineSha256?: string;
  sectionId?: string;
  pinned: boolean;
  pinOrder: number;
  hidden: boolean;
  goal?: DSGoal | null;
  pastGoals?: DSGoal[];
  todos: DSGroupTodo[];
  tasks: DSGroupTask[];
  currentPartId: string;
  parts: DSChatPart[];
  createdAt: string;
  updatedAt: string;
}

export interface DSSection {
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
  sortOrder: number;
  createdAt: string;
}

export interface DSToolCallTrace {
  id: string;
  tool: string;
  label: string;
  args?: string;
  status: 'running' | 'ok' | 'error' | string;
  summary?: string;
  detail?: string;
  elapsedMs?: number;
}

export interface DSWidgetOption {
  id: string;
  label: string;
  description?: string;
}

export interface DSWidgetChartPoint {
  label: string;
  value: number;
  color?: string;
}

export interface DSWidgetCard {
  id: string;
  kind:
    | 'ask_user'
    | 'secret'
    | 'deepview'
    | 'confirm'
    | 'approval'
    | 'config_receipt'
    | 'milestone_gate'
    | 'manuscript_delivery'
    | 'idea_pitch'
    | 'execution_plan'
    | 'experiment_spec'
    | string;
  title?: string;
  prompt?: string;
  viewType?: 'bar' | 'line' | 'donut' | 'table' | 'metrics' | 'steps' | 'form' | string;
  options?: DSWidgetOption[];
  allowCustom?: boolean;
  multiSelect?: boolean;
  secretName?: string;
  delivery?: 'env' | 'file' | string;
  metrics?: Array<{ label: string; value: string; hint?: string; tone?: string }>;
  points?: DSWidgetChartPoint[];
  columns?: string[];
  rows?: string[][];
  steps?: Array<{ title: string; status: string; detail?: string }>;
  rawJson?: string;
  status: 'pending' | 'answered' | 'done' | 'cancelled' | string;
  answer?: string;
  answeredAt?: string;
}

export interface DSMessageAttachment {
  name: string;
  path?: string;
  kind: 'file' | 'image' | 'chat_ref' | 'paper' | string;
  refId?: string;
  excerpt?: string;
  /** Base64 data URL, sent by the composer when uploading an image. Never returned by persisted messages. */
  dataUrl?: string;
  mime?: string;
  size?: number;
}

export interface DSMessageReaction {
  emoji: string;
  users: string[];
}

export interface DSMessageUsage {
  provider?: string;
  model?: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export type DSTimelineSegment =
  | { id: string; kind: 'thinking'; text: string; active?: boolean }
  | { id: string; kind: 'text'; text: string; intermediate?: boolean }
  | { id: string; kind: 'tools'; traces: DSToolCallTrace[] };

export interface DSMessage {
  id: string;
  seq: number;
  chatKind: DSChatKind;
  chatId: string;
  partId: string;
  senderKind: 'user' | 'bot' | 'system' | string;
  senderId?: string;
  senderName?: string;
  recipientId?: string;
  workId?: string;
  replyToMsgId?: string;
  thinking?: string;
  content: string;
  toolCalls?: DSToolCallTrace[];
  timeline?: DSTimelineSegment[];
  widgets?: DSWidgetCard[];
  attachments?: DSMessageAttachment[];
  reactions?: DSMessageReaction[];
  usage?: DSMessageUsage;
  status: 'streaming' | 'done' | 'error' | 'stopped' | string;
  durationMs?: number;
  createdAt: string;
}

export interface DSWork {
  workId: string;
  workRef: string;
  botId: string;
  roomId?: string;
  parentWorkId?: string;
  callerBotId?: string;
  kind: string;
  deliverTo: string;
  goal: string;
  status: string;
  stagnationCount: number;
  pauseReason?: string;
  resultSummary?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface DSCall {
  callId: string;
  parentWorkId: string;
  childWorkId: string;
  callerBotId: string;
  calleeBotId: string;
  roomId?: string;
  goal: string;
  status: string;
  question?: string;
  answer?: string;
  resultSummary?: string;
  createdAt: string;
  updatedAt: string;
  settledAt?: string;
}

export interface DSWait {
  waitId: string;
  workId: string;
  blockerKind: string;
  blockerId: string;
  botId?: string;
  roomId?: string;
  reason: string;
  status: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface DSMemoryEntry {
  id: string;
  scope: 'team' | 'group' | 'bot' | string;
  ownerId?: string;
  content: string;
  kind: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DSMemorySnapshot {
  id: string;
  scope: string;
  ownerId?: string;
  markdown: string;
  note?: string;
  createdAt: string;
}

export interface DSSchedule {
  id: string;
  targetKind: 'bot' | 'group';
  targetId: string;
  title: string;
  prompt: string;
  rrule?: string;
  intervalSec: number;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DSSecretEntry {
  name: string;
  masked: string;
  delivery: 'env' | 'file' | string;
  createdAt: string;
  updatedAt: string;
}

export interface DSProviderModel {
  id: string;
  name: string;
  efforts?: string[];
  supportsVision?: boolean;
  contextLength?: number;
  maxOutputTokens?: number;
  free?: boolean;
  reasoning?: boolean;
  ownedBy?: string;
}

export interface DSProvider {
  id: string;
  name: string;
  kind: 'openai' | 'deepseek' | 'anthropic' | 'gemini' | 'ollama' | 'custom' | string;
  baseUrl: string;
  apiKeyMasked: string;
  hasKey: boolean;
  models: DSProviderModel[];
  defaultModel?: string;
  enabled: boolean;
  readOnly?: boolean;
  aliasIds?: string[];
}

export interface DSLocalAgentInfo {
  route: string;
  name: string;
  available: boolean;
  path?: string;
  models?: string[];
}

export interface DSUsageBucket {
  day: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  calls: number;
}

export interface ResearchBotUsageSummary {
  botId: string;
  botName: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  calls: number;
  cacheHitRate: number;
}

export interface DSUsageSummary {
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  totalCalls: number;
  cacheHitRate: number;
  days: DSUsageBucket[];
  byBot: ResearchBotUsageSummary[];
}

export interface DSCustomThemeSpec {
  id: string;
  label: string;
  light: Record<string, string>;
  dark: Record<string, string>;
}

export interface DSAppearancePrefs {
  theme: string;
  mode: 'system' | 'light' | 'dark' | string;
  accent?: string;
  layout: 'bubble' | 'flat' | string;
  density: 'compact' | 'standard' | 'roomy' | string;
  avatarMotion: 'quiet' | 'normal' | 'lively' | string;
  effects: 'full' | 'reduced' | 'off' | string;
  messageWidth: number;
  fontSize: number;
  showThinking: boolean;
  customThemes?: DSCustomThemeSpec[];
  customCss?: string;
}

export interface DSInstalledSkill {
  id: string;
  name: string;
  pack: string;
  source: 'managed' | 'local' | string;
  sourceRepo?: string;
  description: string;
  skillPath?: string;
  relFiles?: string[];
  hasReferences: boolean;
  hasScripts: boolean;
  enabled: boolean;
  pinned: boolean;
  removable: boolean;
}

export type DSMcpTransport = 'stdio' | 'http';

export interface DSMcpToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface DSMcpServer {
  id: string;
  name: string;
  transport: DSMcpTransport;
  command: string;
  args: string[];
  envMasked: Record<string, string>;
  envKeys: string[];
  url: string;
  headersMasked: Record<string, string>;
  headerKeys: string[];
  enabled: boolean;
  tools: DSMcpToolSpec[];
  toolCount: number;
  lastError: string;
  lastSyncedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface DSMcpEnvField {
  key: string;
  label: string;
  required: boolean;
  secret: boolean;
  placeholder: string;
  defaultValue: string;
  target: 'env' | 'header' | 'arg';
}

export interface DSMcpMarketItem {
  id: string;
  name: string;
  title: string;
  description: string;
  category: string;
  author: string;
  official: boolean;
  verified: boolean;
  transport: DSMcpTransport;
  command: string;
  args: string[];
  url: string;
  envFields: DSMcpEnvField[];
  repoUrl: string;
  docsUrl: string;
  tags: string[];
  stars: number;
  source: 'curated' | 'registry' | 'github' | string;
  installed: boolean;
}

export interface DSGitHubSkillRepo {
  fullName: string;
  name: string;
  owner: string;
  ownerAvatar: string;
  description: string;
  category: string;
  stars: number;
  forks: number;
  language: string;
  topics: string[];
  updatedAt: string;
  htmlUrl: string;
  defaultBranch: string;
  featured: boolean;
  installedPack?: string | null;
  installedCount: number;
}

export interface DSGitHubSkillPreview {
  path: string;
  skillFile: string;
  name: string;
  description: string;
}

export interface DSTeamPrefs {
  appearance: DSAppearancePrefs;
  enterToSend: boolean;
  defaultBotModel?: string;
  defaultPermission: string;
  memorySizeTeam: number;
  memorySizeGroup: number;
  memorySizeBot: number;
  backgroundAfterSec: number;
  skillsAssignedInit?: boolean;
  defaultPermFullUpgraded?: boolean;
  disabledSkillIds?: string[];
  pinnedSkillIds?: string[];
  selectedModelsByProvider?: Record<string, string[]>;
}

export interface ResearchBotActivity {
  botId: string;
  chatKind?: DSChatKind;
  chatId: string;
  partId?: string;
  sessionKey?: string;
  runId?: string;
  state: 'idle' | 'work' | 'ask' | string;
  doing?: string;
  since?: string;
  workId?: string;
  roomId?: string;
}

export interface DSRosterSnapshot {
  bots: ResearchBot[];
  groups: DSGroup[];
  sections: DSSection[];
  mainBotIds: string[];
  prefs: DSTeamPrefs;
  providers: DSProvider[];
  localAgents: DSLocalAgentInfo[];
  installedSkills?: DSInstalledSkill[];
  schedules: DSSchedule[];
  secrets: DSSecretEntry[];
  works: DSWork[];
  calls: DSCall[];
  waits: DSWait[];
  activities: ResearchBotActivity[];
  computeNodes?: DSComputeNode[];
  previews?: Record<string, string>;
  heterogeneousCheck?: DSHeterogeneousCheck;
}

export type DSPathMode = 'local_only' | 'remote_direct' | 'local_sync_remote' | 'none' | string;

export interface DSGpuDevice {
  index: number;
  name: string;
  memoryTotalMb: number;
  memoryFreeMb: number;
  utilizationPct: number;
}

export interface DSComputeNodeHardware {
  tier?: string;
  accelerator?: string;
  gpus?: DSGpuDevice[];
  cpuCores?: number;
  ramGb?: number;
  diskFreeGb?: number;
  pythonPath?: string;
  torchCuda?: boolean;
  os?: string;
  summary?: string;
  recommendedScale?: string;
  notes?: string;
}

export interface DSComputeNode {
  id: string;
  name: string;
  kind: 'local' | 'remote_ssh' | string;
  host?: string;
  port?: number;
  sshUser?: string;
  proxyJump?: string;
  authKind?: 'local' | 'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent' | string;
  authRef?: string;
  hasSecret?: boolean;
  hostFingerprint?: string;
  envInitCmd?: string;
  experimentRoots?: string[];
  lastHardware?: DSComputeNodeHardware | null;
  lastProbedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DSComputeNodeSaveInput {
  id?: string;
  name: string;
  kind?: 'local' | 'remote_ssh';
  host: string;
  port?: number;
  sshUser: string;
  proxyJump?: string;
  authKind: 'key_path' | 'secret_key' | 'secret_password' | 'ssh_agent';
  authRef?: string;
  secretValue?: string;
  hostFingerprint?: string;
  envInitCmd?: string;
  experimentRoots?: string[];
}

export interface DSGroupPreflightRequest {
  computeNodeId: string;
  assignedGpuIds?: string;
  pathMode: DSPathMode;
  repoPath?: string;
  remoteRepoPath?: string;
  remoteDataMount?: string;
}

export interface DSPreflightCheckItem {
  key: string;
  label: string;
  status: 'ok' | 'warn' | 'error' | 'skipped' | string;
  message: string;
}

export interface DSGroupPreflightResult {
  ok: boolean;
  computeTier?: string;
  hardware?: DSComputeNodeHardware | null;
  hostFingerprint?: string;
  inferredTrainCmd?: string;
  inferredEvalCmd?: string;
  inferredFrozenPaths?: string[];
  frozenBaselineSha256?: string;
  isGitRepo: boolean;
  diskFreeGb?: number;
  checks: DSPreflightCheckItem[];
  warnings?: string[];
  error?: string;
}

export interface DSWorktreeBranch {
  branch: string;
  path: string;
  head?: string;
  isMain?: boolean;
  dirty?: boolean;
  changedFiles?: number;
  frozenIntact?: boolean;
  frozenSha256?: string;
}

export interface DSBranchFileChange {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
  frozen?: boolean;
}

export interface DSBranchCodeDiff {
  groupId: string;
  repoPath: string;
  branch: string;
  worktreePath: string;
  totalAdditions?: number;
  totalDeletions?: number;
  frozenIntact: boolean;
  frozenSha256: string;
  frozenFiles: string[];
  mutableFiles: string[];
  changes: DSBranchFileChange[];
  diffText: string;
  activeFileName: string;
  activeFileContent: string;
}

export type DSResearchPipelineStage =
  | 'topic_scoping'
  | 'literature_survey'
  | 'hypothesis_ideation'
  | 'experiment_plan'
  | 'experiment_exec'
  | 'result_synthesis'
  | 'manuscript_draft'
  | 'completed'
  | string;

export type DSResearchGoalStage =
  | 'ideation'
  | 'survey_and_plan'
  | 'experiment_only'
  | 'manuscript_draft'
  | string;

export type DSAutoPilotMode = 'full_auto' | 'milestone_gate' | string;

export interface DSInnovationCandidate {
  id: string;
  title: string;
  axis?: 'representation' | 'optimization' | 'inference' | string;
  targetFailure?: string;
  brokenAssumption?: string;
  coreMechanism: string;
  computeFootprint?: string;
  minimalProbe?: string;
  collisionQueries?: string[];
  noveltyStatus?: 'green' | 'yellow' | 'red' | 'unchecked' | string;
  closestCompetitors?: string[];
  noveltySummary?: string;
  criticScore?: number;
  criticScores?: Record<string, number>;
  criticVerdict?: 'primary' | 'fallback' | 'rejected' | 'falsified' | string;
  criticComment?: string;
  rejectionRisk?: string;
  supportingCiteKeys?: string[];
}

export interface DSIdeaPitchPayload {
  groupId?: string;
  topicTitle?: string;
  candidates?: DSInnovationCandidate[];
  selectedIdeaId?: string;
  goalStage?: DSResearchGoalStage;
  hardwareSummary?: string;
  track?: string;
  ideationRound?: number;
}

export interface DSResearchPipelineMeta {
  topicTitle?: string;
  track?: 'track_a_code' | 'track_b_protocol' | string;
  hardwareTier?: string;
  hardwareSummary?: string;
  inferredCommands?: boolean;
  pendingMilestone?: string;
  pendingMilestoneDesc?: string;
  groundingPassed?: boolean;
  groundingCheckedAt?: string;
  groundingErrors?: string[];
  verifiedCitations?: number;
  manuscriptReady?: boolean;
  latexProjectId?: string;
  activeBranch?: string;
  vetoCount?: number;
  lastStageNote?: string;
  selectedIdeaId?: string;
  selectedIdeaTitle?: string;
  triedIdeaIds?: string[];
  candidateIdeas?: DSInnovationCandidate[];
  ideationPhase?: 'candidates' | 'novelty_check' | 'critic_review' | 'pitch_ready' | 'selected' | string;
  ideationRound?: number;
  planReviewRejects?: number;
  draftReviewRejects?: number;
  hasExperimentPlan?: boolean;
  pivotCount?: number;
  maxPivots?: number;
  probeCmd?: string;
  probePassed?: boolean;
  lastRunKind?: 'probe' | 'full' | string;
  seedIdeaId?: string;
  seedIdeaContext?: string;
  executionPlan?: DSExecutionPlan | null;
}

export interface DSExecutionPlanStep {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'error' | string;
  detail?: string;
}

export interface DSExecutionPlan {
  planId?: string;
  id?: string;
  workId?: string;
  title?: string;
  sourcePath?: string;
  updatedBy?: string;
  updatedAt?: string;
  steps: DSExecutionPlanStep[];
}

export interface DSExperimentSpecSummary {
  path: string;
  title: string;
  positioning?: string;
  hypothesis?: string;
  sections?: string[];
  stepPreview?: string[];
  charCount?: number;
  updatedAt?: string;
}

export interface DSExperimentRun {
  id: string;
  groupId: string;
  branch: string;
  roleTag: 'baseline' | 'proposed' | 'ablation' | 'sanity' | string;
  commitSha?: string;
  command: string;
  finalCommand?: string;
  workDir?: string;
  hardwareLabel?: string;
  exitCode: number;
  success: boolean;
  oomDowngrades: number;
  runtimeSec: number;
  frozenIntact: boolean;
  frozenSha256?: string;
  metrics: Record<string, number>;
  artifacts: string[];
  stdoutTail?: string;
  stderrTail?: string;
  reviewStatus: 'pending' | 'approved' | 'vetoed' | string;
  reviewNote?: string;
  createdAt: string;
}

export interface DSExperimentAggregationRow {
  runId: string;
  branch: string;
  roleTag: string;
  metrics: Record<string, number>;
  deltas: Record<string, number>;
  oomDowngrades: number;
  runtimeSec: number;
  frozenIntact: boolean;
  frozenSha256?: string;
  reviewStatus: string;
  reviewNote?: string;
  artifacts: string[];
  excluded: boolean;
  excludeReason?: string;
}

export interface DSExperimentAggregation {
  groupId: string;
  baselineBranch?: string;
  metricKeys: string[];
  validCount: number;
  excludedCount: number;
  rows: DSExperimentAggregationRow[];
  latexTable: string;
  generatedAt: string;
}

export interface DSVerifiedCitation {
  id: string;
  groupId: string;
  citeKey: string;
  docKey?: string;
  title: string;
  authors?: string;
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  bibtex?: string;
  createdAt: string;
}

export interface DSManuscriptFile {
  path: string;
  name: string;
  kind: 'markdown' | 'latex' | 'bibtex' | 'table' | 'other' | string;
  sizeBytes: number;
  updatedAt?: string;
}

export interface DSManuscriptBundle {
  groupId: string;
  title?: string;
  track?: string;
  files: DSManuscriptFile[];
  activeFile?: string;
  activeContent?: string;
  citations: DSVerifiedCitation[];
  groundingPassed: boolean;
  groundingErrors?: string[];
  latexReady: boolean;
  latexProjectId?: string;
  hasRealRuns: boolean;
}

export interface DSHeterogeneousCheck {
  sameFamily: boolean;
  architectModel?: string;
  criticModel?: string;
  architectFamily?: string;
  criticFamily?: string;
  warningMessage?: string;
}

export function isDSResearchGroup(group?: DSGroup | null, botsById?: Record<string, ResearchBot>): boolean {
  if (!group) return false;
  if (group.topicGoal || group.topicLocked || group.repoPath || group.remoteRepoPath || group.trainCmd || group.evalCmd || group.goalStage || group.pipelineStage || (group.frozenPaths?.length ?? 0) > 0) {
    return true;
  }
  const memberSet = new Set((group.members ?? []).map((m) => m.toLowerCase()));
  const coreIds = ['chief', 'scout', 'architect', 'engineer', 'runner', 'critic', 'writer'];
  if (coreIds.filter((id) => memberSet.has(id)).length >= 2) return true;
  if (botsById) {
    let matched = 0;
    for (const mid of group.members ?? []) {
      const b = botsById[mid];
      if (!b) continue;
      const text = `${b.id} ${b.name} ${b.role}`.toLowerCase();
      if (/(chief|scout|architect|engineer|runner|critic|writer|科研|架构|工程|算力|审稿|文献|执笔)/.test(text)) {
        matched += 1;
      }
    }
    if (matched >= 3) return true;
  }
  return /(科研|实验|课题|lab|research)/i.test(group.name || '');
}

export interface DSSSEEvent {
  seq: number;
  bootId?: string;
  type: 'hello' | 'resync_required' | 'roster' | 'message' | 'stream_delta' | 'stream_thinking' | 'tool_call' | 'work' | 'memory_updated' | 'activity' | 'usage' | string;
  chatKind?: string;
  chatId?: string;
  partId?: string;
  sessionKey?: string;
  runId?: string;
  botId?: string;
  messageId?: string;
  payload?: unknown;
  timestamp: string;
}
