// Shared TypeScript contracts for ReadX's 1:1 DS-Bot backend replication.

export type DSChatKind = 'bot' | 'group' | 'side';

export interface DSChatPart {
  id: string;
  title?: string;
  summary?: string;
  createdAt: string;
}

export interface DSBot {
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
  kind: 'ask_user' | 'secret' | 'deepview' | 'confirm' | string;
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
}

export interface DSProvider {
  id: string;
  name: string;
  kind: 'openai' | 'deepseek' | 'anthropic' | 'gemini' | 'ollama' | 'custom' | string;
  baseUrl: string;
  apiKeyMasked: string;
  hasKey: boolean;
  models: DSProviderModel[];
  enabled: boolean;
  readOnly?: boolean;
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

export interface DSBotUsageSummary {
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
  byBot: DSBotUsageSummary[];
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
  disabledSkillIds?: string[];
  pinnedSkillIds?: string[];
}

export interface DSBotActivity {
  botId: string;
  chatId: string;
  state: 'idle' | 'work' | 'ask' | string;
  doing?: string;
  since?: string;
  workId?: string;
  roomId?: string;
}

export interface DSRosterSnapshot {
  bots: DSBot[];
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
  activities: DSBotActivity[];
}

export interface DSSSEEvent {
  seq: number;
  bootId?: string;
  type: 'hello' | 'resync_required' | 'roster' | 'message' | 'stream_delta' | 'stream_thinking' | 'tool_call' | 'work' | 'memory_updated' | 'activity' | 'usage' | string;
  chatKind?: string;
  chatId?: string;
  botId?: string;
  messageId?: string;
  payload?: unknown;
  timestamp: string;
}
