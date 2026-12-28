import type {
  ApiFailure,
  AutoResearchHardwareProfile,
  BootstrapInfo,
  ResearchBot,
  DSBranchCodeDiff,
  DSChatKind,
  DSComputeNode,
  DSComputeNodeSaveInput,
  DSExperimentAggregation,
  DSExperimentRun,
  DSGroup,
  DSGroupPreflightRequest,
  DSGroupPreflightResult,
  DSPathMode,
  DSManuscriptBundle,
  DSMemoryEntry,
  DSMemorySnapshot,
  DSMessage,
  DSMessageAttachment,
  DSProvider,
  DSProviderModel,
  DSRosterSnapshot,
  DSSchedule,
  DSSection,
  DSSSEEvent,
  DSTeamPrefs,
  DSUsageSummary,
  DSWorktreeBranch,
  DocumentDetail,
  DocumentsResponse,
  LatexEngine,
  LatexBuild,
  LatexAutoFixEvent,
  LatexBuildsResponse,
  LatexCiteLibraryResult,
  LatexDiagnostic,
  LatexFileContent,
  LatexFileOp,
  LatexImportReport,
  LatexIndexResponse,
  LatexProject,
  LatexProjectsResponse,
  LatexRestoreReport,
  LatexSaveResponse,
  LatexSnapshot,
  LatexSnapshotsResponse,
  LatexToolchainReport,
  LatexTreeResponse,
  MetaResponse,
  PageListResponse,
  PageText,
  SyncTeXForwardResult,
  SyncTeXLocation,
  WireStatus,
} from '@cbct/shared';
import { isApiFailure } from '@cbct/shared';
import { downloadBlob } from '../lib/download';
import { processingFetch, approveProcessingChallenge, type ProcessingChallenge } from './processingConsent';
import type { RealtimeEvent } from '../lib/rtex/wire';

/**
 * API 客户端。
 *
 * token 来源只有一条路径：Electron preload 经 contextBridge 注入。纯浏览器 dev 模式下
 * 没有 token，此时 /v1 请求由 Vite dev proxy 在服务端补上 Authorization——凭据不落渲染进程。
 */
function bootstrap(): BootstrapInfo {
  const injected =
    typeof window === 'undefined' ? undefined : window.__CBCT_V2__;
  return {
    apiBase: injected?.getApiBase?.() ?? injected?.apiBase ?? '',
    token: injected?.getToken?.() ?? injected?.token ?? '',
  };
}

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** 本地服务不可达（server 未启动 / 崩溃）与业务错误的文案要分开，否则用户看不懂该重启还是重试。 */
export function isTransportFailure(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof ApiError && error.status === 0)
  );
}

const TRANSLATE_PACK_MARKER = 'READX_TRANSLATE_PACK_MISSING';

/**
 * server 侧缺失翻译排版引擎时，错误文案带稳定标记；这里转成全局事件，
 * 由 TranslatePackGate 弹出安装对话框，业务调用方无需各自处理。
 */
function notifyTranslatePackMissing(message: string): void {
  if (typeof window === 'undefined' || !message.includes(TRANSLATE_PACK_MARKER)) return;
  window.dispatchEvent(new CustomEvent('readx:translate-pack-missing'));
}

export async function request<T>(
  path: string,
  init?: { signal?: AbortSignal; method?: string; body?: unknown },
): Promise<T> {
  const { apiBase, token } = bootstrap();
  const headers = new Headers({ Accept: 'application/json' });
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init?.body !== undefined) headers.set('Content-Type', 'application/json');

  let response: Response;
  try {
    response = await processingFetch(apiBase + path, {
      headers,
      signal: init?.signal,
      method: init?.method ?? 'GET',
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: 'omit',
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError')
      throw error;
    throw new ApiError('本地服务未响应，请确认 server 已启动', 0);
  }

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const message = isApiFailure(payload)
      ? (payload as ApiFailure).error
      : `HTTP ${response.status}`;
    notifyTranslatePackMissing(message);
    throw new ApiError(message, response.status);
  }
  if (payload === null)
    throw new ApiError(`${path} 返回空响应`, response.status);
  return payload as T;
}

function query(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value && value.trim()) search.set(key, value.trim());
  }
  const rendered = search.toString();
  return rendered ? `?${rendered}` : '';
}

/** 书目导出的查询串：keys 与 category 互斥，由服务端兜底校验。 */
function citationQuery(params: {
  format: CitationFormat;
  keys?: string[];
  category?: string;
}): string {
  return query({
    format: params.format,
    keys: params.keys?.length ? params.keys.join(',') : undefined,
    category: params.category,
  });
}

export type ExperimentStatus = 'completed' | 'running' | 'planned' | 'archived' | 'failed';

export interface ExperimentMetric {
  label: string;
  value: string;
  unit?: string;
  delta?: string;
  highlight?: boolean;
}

export interface ExperimentTable {
  title: string;
  headers: string[];
  rows: string[][];
  highlightRows?: number[];
}

export interface ExperimentFigure {
  id: string;
  file: string;
  caption: string;
  category?: string;
  remotePath?: string;
}

export interface ExperimentLogItem {
  id: string;
  slug: string;
  project: string;
  title: string;
  category: string;
  status: ExperimentStatus;
  date: string;
  serverHost: string;
  remotePath: string;
  summary: string;
  tags: string[];
  metrics: ExperimentMetric[];
  tables: ExperimentTable[];
  figures: ExperimentFigure[];
  bodyMd: string;
  source: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export function experimentLogAssetUrl(file: string): string {
  const { apiBase, token } = bootstrap();
  const base = `${apiBase}/v1/workbench/experiment-logs/assets/${encodeURIComponent(file)}`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

export async function downloadExperimentLogsXlsx(params?: {
  project?: string;
  status?: string;
  server?: string;
  q?: string;
}): Promise<string> {
  const qs = new URLSearchParams();
  if (params?.project && params.project !== 'all') qs.set('project', params.project);
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.server && params.server !== 'all') qs.set('server', params.server);
  if (params?.q?.trim()) qs.set('q', params.q.trim());
  const queryStr = qs.toString();
  const response = await authenticatedFetch(
    `/v1/workbench/experiment-logs/export.xlsx${queryStr ? `?${queryStr}` : ''}`,
  );
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition);
  const plainMatch = /filename="?([^";]+)"?/i.exec(disposition);
  let filename = 'experiment-logs.xlsx';
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1]);
    } catch {
      filename = utf8Match[1];
    }
  } else if (plainMatch?.[1]) {
    filename = plainMatch[1].trim();
  }
  const blob = await response.blob();
  downloadBlob(blob, filename);
  return filename;
}

export interface CuaStatus {
  engine: string;
  repo?: string;
  installed: boolean;
  binaryPath?: string | null;
  version?: string | null;
  daemonRunning?: boolean;
  socket?: string;
  platform?: string;
  arch?: string;
}

export interface CuaWindowInfo {
  pid: number;
  windowId: number;
  appName: string;
  title: string;
  minimized?: boolean;
  isOnScreen?: boolean;
  researchCategory?: 'experiment' | 'paper' | 'writing' | 'ide' | 'terminal' | 'browser' | null;
  isResearchRelevant?: boolean;
}

export interface CuaWindowsResponse {
  ok: boolean;
  totalCount: number;
  researchCount: number;
  researchWindows: CuaWindowInfo[];
  windows: CuaWindowInfo[];
  error?: string;
}

export interface CuaCaptureResponse {
  ok: boolean;
  engine?: string;
  window?: {
    pid: number;
    windowId: number;
    appName: string;
    title: string;
    researchCategory?: string | null;
  };
  snapshotId?: string | null;
  captureId?: string | null;
  screenshotUrl?: string | null;
  screenshotPath?: string | null;
  treeExcerpt?: string;
  error?: string;
}

export interface RuntimeSelfCheckItem {
  id: string;
  label: string;
  required: boolean;
  status: 'ok' | 'missing' | 'installing' | 'error' | 'optional_missing';
  detail: string;
  path: string;
  canAutoInstall: boolean;
}

export interface RuntimeSelfCheckSnapshot {
  phase: 'idle' | 'checking' | 'installing' | 'ready' | 'error';
  ready: boolean;
  autoInstallable: boolean;
  progress: number;
  currentStep: string;
  checkedAt: string;
  dataRoot: string;
  libraryDir: string;
  mappedLegacyLibraries: string[];
  items: RuntimeSelfCheckItem[];
  logs: string[];
  error: string;
}

export interface AIStatus {
  provider?: string;
  configured: boolean;
  model?: string;
  reasoningEffort?: string;
  host?: string;
  error?: string;
}

export interface ReadingEntry {
  value: string;
  demoted: string[];
  validationError: string | null;
  updatedAt: string;
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  visuals?: ReadingVisualAnalysis[];
  visualSourceHash?: string;
  narrative?: string;
  narrativeSections?: { title: string; body: string; status: 'ready' | 'partial' | 'reviewing' }[];
  readerStatus?: 'ready' | 'partial' | 'reviewing';
  readerIssues?: string[];
}

export interface ReadingGenerationInput {
  visuals: ReadingVisualReference[];
  workflow: 'paper-reader';
  fingerprint?: string;
  pageCount?: number;
  unavailableVisuals?: string[];
  repositoryURL?: string;
}

export interface ReadingVisualAnalysis {
  id: string;
  revision: string;
  kind: 'figure' | 'table';
  page: number;
  caption: string;
  step: 'motivation' | 'method' | 'experiment' | 'results' | 'reproduction';
  section: string;
  observation: string;
  analysis: string;
  limitations: string;
  evidence: { k: string; v: string; page: number; excerpt: string } | null;
}

export interface ReadingVisualReference {
  id: string;
  kind: 'figure' | 'table';
  page: number;
  caption: string;
  suggestedStep: 'motivation' | 'method' | 'experiment' | 'results' | 'reproduction';
  revision: string;
  imagePNG: string;
}

export interface ReadingsResponse {
  key: string;
  entries: Record<string, unknown>;
}

export interface GenerateResponse {
  saved: boolean;
  kind: string;
  skipped?: boolean;
  message?: string;
  pruned: boolean;
  demoted: string[];
  validationError: string | null;
  attempts: number;
}

export interface GenerateProgress {
  percent: number;
  message: string;
}

export interface ComparisonExperimentJob {
  key: string;
  status: 'idle' | 'running' | 'completed' | 'failed';
  percent: number;
  message: string;
  error?: string;
  updatedAt: string;
}

export interface LatexAIEditProposal {
  summary: string;
  filePath: string;
  original: string;
  content: string;
}

export interface AgentTaskStep {
  id: string;
  title: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | string;
  agent?: string;
  description?: string;
}

export interface AgentToolTrace {
  id: string;
  toolName: string;
  label: string;
  status: 'running' | 'completed' | 'failed' | string;
  inputPreview?: string;
  outputPreview?: string;
  locations?: string[];
  isError?: boolean;
}

export type AgentExecutionMode = 'agent' | 'review' | 'readonly';
export type HarnessMode = 'ask' | 'auto' | 'readonly';

export interface HarnessApprovalRequest {
  id: string;
  toolCallId: string;
  toolName: string;
  category?: string;
  kind: 'edit' | 'write' | 'command' | string;
  sessionId?: string;
  workspaceRoot: string;
  path?: string;
  summary?: string;
  original?: string;
  content?: string;
  diff?: string;
  command?: string;
  cwd?: string;
}

export interface HarnessUndoResult {
  undone: boolean;
  path: string;
  summary: string;
  removed?: boolean;
  remaining: number;
}

export interface HarnessSessionSummary {
  sessionId: string;
  workspaceRoot: string;
  workspaceLabel?: string;
  projectId?: string;
  paperKey?: string;
  mode: HarnessMode;
  alwaysAllow?: Record<string, boolean>;
  turnCount: number;
  updatedAt: string;
}

export interface ChatChunk {
  meta?: { sessionId?: string; included: number; total: number; scope: string; unit?: string; provider?: string; model?: string; reasoningEffort?: string; workspaceRoot?: string; workspaceLabel?: string };
  sessionId?: string;
  alwaysAllow?: Record<string, boolean>;
  progress?: string;
  reasoning?: string;
  step?: number;
  stepBoundary?: boolean;
  delta?: string;
  done?: boolean;
  text?: string;
  error?: string;
  partial?: string;
  edit?: LatexAIEditProposal | null;
  edits?: LatexAIEditProposal[];
  autoApplied?: boolean;
  snapshotId?: string;
  agentMode?: AgentExecutionMode | string;
  agentRole?: string;
  thinking?: string;
  taskPlan?: AgentTaskStep[];
  toolCall?: AgentToolTrace;
  tool_call?: { id: string; step?: number; toolName: string; inputPreview?: string; arguments?: string };
  tool_output?: { id: string; toolName: string; output: string };
  tool_result?: { id: string; toolName: string; status: string; outputPreview?: string; locations?: string[]; isError?: boolean; mutated?: boolean };
  approval_request?: HarnessApprovalRequest;
  workspaceRoot?: string;
  undoAvailable?: number;
  mutated?: boolean;
}

/**
 * 流式对话：SSE 逐块回调。
 *
 * 服务端在流里既会发 delta 也会发 error（例如上游 finish_reason 不是 stop）——
 * 那种情况下已吐出的半句必须保留在界面上但标明「未保存」，不能假装成功。
 */
/**
 * 唯一的 SSE 传输与解析实现。原先 6 份同构的 reader+decoder+buffer+split('\n')
 * 循环（streamChat / streamLatexAutoFix / streamPresentationTheme /
 * streamPresentationPlan / attachArxivPDF / generate）收敛于此；线上协议不变，
 * 各端点只保留事件分发与终止条件。uploadPublications 是 XHR 上传（进度语义不同）
 * 与未使用的 importRemotePublication 暂不迁移，待 client.ts 按资源拆分时处理。
 */

/** 鉴权发起一个 SSE POST。fetch 层错误原样抛出（调用方按需包装）。 */
async function fetchSSE(endpoint: string, requestBody: unknown, signal?: AbortSignal): Promise<Response> {
  const { apiBase, token } = bootstrap();
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' });
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await processingFetch(`${apiBase}${endpoint}`, {
    method: 'POST', headers, body: JSON.stringify(requestBody), signal, credentials: 'omit',
  });
  if (!response.ok) {
    const text = await response.text();
    let message = `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text) as ApiFailure;
      if (isApiFailure(parsed)) message = parsed.error;
    } catch {
      if (text) message = text.slice(0, 200);
    }
    notifyTranslatePackMissing(message);
    throw new ApiError(message, response.status);
  }
  return response;
}

/**
 * 消费 SSE 流：逐行解析 data: 帧，JSON.parse 成功后交给 onEvent；
 * onEvent 返回 true 表示该帧为终止帧（done/error/result 等，各端点自行判定）。
 * 单帧解析失败跳过（缺终止帧会在收束处统一报 502，与原实现一致）。
 */
async function consumeSSE<T>(
  response: Response,
  emptyBodyMessage: string,
  onEvent: (event: T) => boolean,
  noTerminalMessage: string,
): Promise<void> {
  if (!response.body) throw new ApiError(emptyBodyMessage, response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal = false;
  const processLine = (raw: string) => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let event: T;
    try { event = JSON.parse(payload) as T; }
    catch { return; /* 仅跳过损坏的 JSON；业务回调异常必须传给调用方。 */ }
    terminal = onEvent(event);
  };
  try {
    while (!terminal) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) { processLine(line); if (terminal) break; }
    }
    if (!terminal) processLine(buffer + decoder.decode());
    if (!terminal) throw new ApiError(noTerminalMessage, 502);
  } finally {
    try { await reader.cancel(); } catch { /* Preserve the original callback/stream error. */ }
    reader.releaseLock();
  }
}

export async function streamChat(
  request: {
    key: string;
    sessionId?: string;
    paperKey?: string;
    mode?: string;
    question: string;
    regenerate?: boolean;
    scope?: string;
    history?: Array<{ role: string; text: string }>;
    images?: string[];
    projectId?: string;
    projectTitle?: string;
    filePath?: string;
    source?: string;
    agentMode?: string;
    workspaceDir?: string;
    referenceKeys?: string[];
  },
  onChunk: (chunk: ChatChunk) => void,
  signal?: AbortSignal,
  endpoint = '/v1/ai/chat',
): Promise<void> {
  const response = await fetchSSE(endpoint, request, signal);
  await consumeSSE<ChatChunk>(response, '接口没有返回流式内容。', (chunk) => {
    const terminal = Boolean(chunk.done || chunk.error);
    onChunk(chunk);
    return terminal;
  }, '连接中断，回答未完成，未保存。');
}

export function streamHarnessChat(
  requestBody: {
    sessionId?: string;
    key?: string;
    paperKey?: string;
    projectId?: string;
    workspaceDir?: string;
    filePath?: string;
    source?: string;
    referenceKeys?: string[];
    mode: HarnessMode;
    question: string;
    regenerate?: boolean;
    scope?: string;
    history?: Array<{ role: string; text: string }>;
  },
  onChunk: (chunk: ChatChunk) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamChat(
    { ...requestBody, key: requestBody.paperKey || requestBody.key || 'harness:workspace' },
    onChunk,
    signal,
    '/v1/ai/harness/chat',
  );
}

export async function streamLatexRealtime(
  projectId: string,
  onEvent: (event: RealtimeEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetchSSE(`/v1/latex/projects/${encodeURIComponent(projectId)}/realtime`, {}, signal);
  await consumeSSE<RealtimeEvent>(response, '实时预览没有返回数据', event => {
    onEvent(event);
    return 'event' in event && (event.event === 'ReadXStopped' || event.event === 'ReadXError');
  }, '实时预览连接已中断，请重试。');
}

export function streamLatexChat(
  request: { key: string; projectId: string; projectTitle: string; filePath: string; source: string; question: string; agentMode?: string; referenceKeys?: string[]; history?: Array<{ role: string; text: string }> },
  onChunk: (chunk: ChatChunk) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamChat(request, onChunk, signal, '/v1/ai/latex-chat');
}

export function latexAIEdit(requestBody: {
  projectId: string;
  projectTitle: string;
  filePath: string;
  source: string;
  question: string;
}): Promise<{ summary: string; filePath: string; original: string; content: string }> {
  return request('/v1/ai/latex-edit', { method: 'POST', body: requestBody });
}

export function latexAIFix(requestBody: {
  projectId: string;
  projectTitle: string;
  filePath: string;
  source: string;
  diagnostics: LatexDiagnostic[];
  buildLog: string;
}): Promise<{ summary: string; content: string }> {
  return request('/v1/ai/latex-fix', { method: 'POST', body: requestBody });
}

/**
 * AI 直接写盘（会改源码）。
 *
 * 服务端会先打快照、写入、强制重新编译，再按「错误有没有减少」决定保留还是回滚；
 * 阶段变化与最终结果都通过 SSE 回来，界面据此逐步显示，而不是转圈等一个黑盒结果。
 * 编译日志在服务端脱敏后才发给模型（客户端无从绕过）。
 */
export async function streamLatexAutoFix(
  requestBody: { projectId: string; projectTitle: string; filePath: string; question?: string },
  onEvent: (event: LatexAutoFixEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchSSE('/v1/ai/latex-autofix', requestBody, signal);
  await consumeSSE<LatexAutoFixEvent>(response, '自动修复服务没有返回流式内容。', (event) => {
    const terminal = Boolean(event.done || event.error);
    onEvent(event);
    return terminal;
  }, '自动修复连接中断，未确认结果。');
}

/** 使用已配置的助教模型分析 PPT 模板摘要，不附带论文正文。 */
export async function streamPresentationTheme(summary: string, onChunk: (chunk: ChatChunk) => void, signal?: AbortSignal): Promise<void> {
  const response = await fetchSSE('/v1/ai/presentation-theme', { summary }, signal);
  await consumeSSE<ChatChunk>(response, '模板分析服务没有返回流式内容。', (chunk) => {
    const terminal = Boolean(chunk.done || chunk.error);
    onChunk(chunk);
    return terminal;
  }, '模板分析连接中断。');
}

export interface PresentationPlanInput {
  paperKey: string;
  title: string;
  authors: string[];
  sections: { kind: 'motivation' | 'method' | 'experiment' | 'results' | 'reproduction'; label: string; content: string }[];
  visuals: { id: string; kind: string; page: number; caption: string; section: string; insight?: string }[];
  templateContext?: string;
}

/** Run the bundled baoyu-slide-deck skill through the configured AI provider. */
export async function streamPresentationPlan(input: PresentationPlanInput, onChunk: (chunk: ChatChunk) => void, signal?: AbortSignal): Promise<void> {
  const response = await fetchSSE('/v1/ai/presentation-plan', input, signal);
  await consumeSSE<ChatChunk>(response, 'baoyu-slide-deck 没有返回页面规划。', (chunk) => {
    const terminal = Boolean(chunk.done || chunk.error);
    onChunk(chunk);
    return terminal;
  }, 'baoyu-slide-deck 页面规划连接中断。');
}

export async function streamPresentationComparePlan(
  paperKeys: string[],
  templateContext: string | undefined,
  onChunk: (chunk: ChatChunk) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchSSE('/v1/ai/presentation-compare-plan', { paperKeys, templateContext }, signal);
  await consumeSSE<ChatChunk>(response, '多篇对比 PPT 没有返回页面规划。', (chunk) => {
    const terminal = Boolean(chunk.done || chunk.error);
    onChunk(chunk);
    return terminal;
  }, '多篇对比 PPT 页面规划连接中断。');
}

export interface LibraryChatSource {
  key: string;
  title: string;
  year?: number;
  pages: number[];
}

export interface LibraryChatChunk {
  meta?: {
    scope: string;
    sources: LibraryChatSource[];
    coverage: SearchCoverage;
    provider?: string;
    model?: string;
    reasoningEffort?: string;
  };
  delta?: string;
  done?: boolean;
  text?: string;
  sources?: LibraryChatSource[];
  error?: string;
  partial?: string;
}

export async function streamLibraryChat(
  requestBody: {
    question: string;
    scope?: 'all' | 'category' | 'keys';
    category?: string;
    keys?: string[];
    history?: Array<{ role: string; text: string }>;
  },
  onChunk: (chunk: LibraryChatChunk) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchSSE('/v1/ai/library-chat', requestBody, signal);
  await consumeSSE<LibraryChatChunk>(response, '跨文献问答没有返回数据。', (chunk) => {
    const terminal = Boolean(chunk.done || chunk.error);
    onChunk(chunk);
    return terminal;
  }, '跨文献问答连接中断。');
}

export interface Annotation {
  locator?: AnnotationLocator;
  id: string;
  documentId: string;
  page: number | null;
  kind: 'highlight' | 'underline' | 'question' | string;
  quote: string;
  note: string;
  color: string;
  tags: string[];
  startOffset: number | null;
  endOffset: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface AnnotationListResponse {
  key: string;
  annotations: Annotation[];
  total: number;
}

export interface LeeParagraph {
  index: number;
  text: string;
  box: [number, number, number, number];
  kind: string;
  role?: string;
  sourceOrder?: number;
  translatable: boolean;
}

export interface LeeVisualBlock {
  index: number;
  kind: 'table' | 'image' | 'formula';
  text: string;
  box: [number, number, number, number];
}

export interface LeeParagraphs {
  available: boolean;
  page: number;
  width: number;
  height: number;
  blocks: LeeParagraph[];
  visuals: LeeVisualBlock[];
}

export interface TranslatedPDFResponse {
  key: string;
  pages: number;
  blocks: number;
  skipped: number;
  overflow: number;
  collisions: number;
  failedMath: number;
  bytes: number;
  download: string;
}

export interface TranslationPreview {
  available: boolean;
  page: number;
  width?: number;
  height?: number;
  translatedBlocks?: number;
  totalBlocks?: number;
  blocks: { source: string; target: string; box: [number, number, number, number] }[];
}

export interface RenderStatus {
  available: boolean;
  error: string;
  ocrConfigured: boolean;
  ocrError: string;
}

export interface OCRSettings {
  provider: string;
  baseURL: string;
  model: string;
  configured: boolean;
  documentation?: string;
  providers?: Record<'paddle' | 'mineru', { baseURL: string; model: string; configured: boolean }>;
}

/** 导入任务的一个阶段（OCR / 翻译 / 渲染）。 */
export interface JobStage {
  key: 'ocr' | 'translate' | 'render' | string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped' | string;
  message: string;
  substage?: string;
  completed: number;
  total: number;
  unit?: string;
  resultCount?: number;
  resultUnit?: string;
}

export interface JobRun {
  id: string;
  startedAt: string;
  finishedAt?: string;
  status: string;
  pages: number;
  error?: string;
}

export interface JobResumeInfo {
  available: boolean;
  jobKey?: string;
  completedItems: number;
  totalItems: number;
  completedPages: number;
  totalPages: number;
  renderedPages: number;
  phase?: string;
}

export interface DocumentJob {
  key: string;
  name: string;
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted' | string;
  startedAt: string;
  updatedAt: string;
  error?: string;
  pages: number;
  stages: JobStage[];
  runs: JobRun[];
  resumable?: JobResumeInfo;
}

export interface DocumentProcessingJob extends DocumentJob {
  documentKey?: string;
}

export interface DocumentMeta {
  key: string;
  favorite: boolean;
  tags: string[];
  categories: string[];
  deleted: boolean;
  updatedAt: string;
}

export interface DocumentMetaResponse {
  meta: DocumentMeta[];
  total: number;
}

export interface Category {
  id?: string;
  name: string;
  color: string;
  order: number;
}

export interface CategoryListResponse {
  categories: Category[];
  total: number;
}

export interface ReproductionTask {
  status: 'todo' | 'verified' | 'blocked' | string;
  note: string;
  updatedAt: string;
}

export interface ReproductionItem {
  finding: {
    k: string;
    v: string;
    page: number | null;
    excerpt: string | null;
  };
  assessment: string;
  action: string;
}

export interface ReproductionChecklist {
  key: string;
  revisions: Record<string, Record<string, ReproductionTask>>;
  analyses: Record<
    string,
    {
      resources: ReproductionItem[];
      environment: ReproductionItem[];
      cost: ReproductionItem[];
      missing: ReproductionItem[];
      risks: ReproductionItem[];
    }
  >;
  repoChecks: Record<string, ReproductionTask>;
}

export interface DiscoveredRepo {
  url: string;
  owner: string;
  repo: string;
  page: number | null;
  description: string;
  language: string;
  stars: number;
  defaultBranch: string;
  files: string[];
  hasRequirements: boolean;
  hasEnvYml: boolean;
  hasDockerfile: boolean;
  readmeExcerpt: string;
}

export interface PaperMetricClaim {
  id: string;
  metric: string;
  dataset: string;
  value: number;
  unit: string;
  page: number | null;
  higherIsBetter: boolean;
}

export interface DemoSpec {
  id: string;
  name: string;
  command: string;
  note: string;
}

export interface MeasuredMetric {
  metric: string;
  value: number;
  unit: string;
  rawLine: string;
}

export interface MetricComparison {
  metric: string;
  dataset: string;
  paperValue: number | null;
  measuredValue: number | null;
  unit: string;
  page: number | null;
  delta: number | null;
  relDeltaPct: number | null;
  verdict: 'matched' | 'close' | 'mismatch' | 'pending' | 'extra' | string;
}

export interface DeployState {
  status: 'idle' | 'deployed' | 'failed' | string;
  nodeId: string;
  nodeName: string;
  workDir: string;
  deployedPath: string;
  setupCmd: string;
  exitCode: number | null;
  elapsedMs: number | null;
  stdout: string;
  stderr: string;
  deployedAt: string;
}

export interface DemoRunRecord {
  id: string;
  demoId: string;
  demoName: string;
  command: string;
  nodeId: string;
  nodeName: string;
  exitCode: number;
  elapsedMs: number;
  stdout: string;
  stderr: string;
  measuredMetrics: MeasuredMetric[];
  comparisons: MetricComparison[];
  ranAt: string;
}

export interface ReproductionPipelineState {
  key: string;
  scannedAt: string;
  repos: DiscoveredRepo[];
  selectedRepoUrl: string;
  paperMetrics: PaperMetricClaim[];
  demos: DemoSpec[];
  deploy: DeployState;
  runs: DemoRunRecord[];
  updatedAt: string;
}

export interface RepoCheck {
  path: string;
  kind: string;
  detail: string;
  line: number | null;
  id: string;
}

export interface TagListResponse {
  tags: string[];
  total: number;
}

/** 阅读日历：某天里的一篇论文（落在它最近一次被阅读的那天）。 */
export interface CalendarPaper {
  key: string;
  title: string;
  format: string;
  page?: number;
  updatedAt: string;
  durationSec?: number;
  hasReading?: boolean;
  hasAnnotation?: boolean;
}

export interface CalendarDay {
  date: string;
  count: number;
  totalDurationSec?: number;
  papers: CalendarPaper[];
}

export interface CalendarResponse {
  days: CalendarDay[];
  totalPapers: number;
  totalDurationSec?: number;
  /** 数据口径说明，直接展示给用户，避免误解为完整阅读历史。 */
  basis: string;
}

export interface AnnotationRect { x: number; y: number; width: number; height: number }
export interface AnnotationPoint { x: number; y: number }
export interface AnnotationStroke { points: AnnotationPoint[]; width?: number }
export interface AnnotationLocator {
  kind: 'pdf' | 'epub';
  href?: string;
  blockStart?: number;
  blockEnd?: number;
  startOffset?: number;
  endOffset?: number;
  rects?: AnnotationRect[];
  noteRect?: AnnotationRect;
  strokes?: AnnotationStroke[];
}

export interface FlashcardSchedule {
  repetitions: number;
  intervalDays: number;
  easeFactor: number;
  dueAt: string;
  lastReviewedAt: string;
}

export interface Flashcard {
  id: string;
  source: 'glossary' | 'reading' | 'annotation';
  documentKey?: string;
  documentTitle?: string;
  page?: number;
  front: string;
  back: string;
  tags: string[];
  due: boolean;
  schedule?: FlashcardSchedule;
}

export interface FlashcardsResponse {
  cards: Flashcard[];
  total: number;
  dueCount: number;
}

export type GlossaryLevel = 'preferred' | 'canonical' | 'preserve';
export type GlossaryMatchMode = 'exact' | 'case_insensitive' | 'regex';

export interface GlossaryTerm {
  source: string;
  target: string;
  level: GlossaryLevel;
  matchMode: GlossaryMatchMode;
  context: string;
  note: string;
  updatedAt: string;
}

export type IdeaStatus = 'Idea' | 'Planned' | 'Running' | 'Rejected' | 'Adopted';
export type IdeaEvidenceOrigin = '论文原文' | 'AI 解释' | '研究建议' | '个人笔记';

export interface IdeaEvidence {
  id: string;
  paperKey: string;
  paperTitle: string;
  origin: IdeaEvidenceOrigin;
  page?: number | null;
  excerpt: string;
  verifiedAt?: string | null;
}

export interface ResearchIdea {
  id: string;
  question: string;
  observation: string;
  hypothesis: string;
  method: string;
  experiment: string;
  status: IdeaStatus;
  evidence: IdeaEvidence[];
  createdAt: string;
  updatedAt: string;
}

export type IdeaCanvasNodeKind =
  | 'status_region'
  | 'custom_region'
  | 'idea'
  | 'note'
  | 'paper';

export interface IdeaCanvasNode {
  id: string;
  kind: IdeaCanvasNodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  title?: string;
  collapsed?: boolean;
  gridColumns?: number;
  gridRows?: number;
  status?: IdeaStatus;
  memberIds?: string[];
  ideaId?: string;
  content?: string;
  paperKey?: string;
}

export interface IdeaCanvasEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
  kind?: 'inspires' | 'supports' | 'derives' | 'contrasts';
}

export interface IdeaCanvasBoard {
  id: string;
  name: string;
  description?: string;
  color?: string;
  updatedAt: string;
  nodes: IdeaCanvasNode[];
  edges: IdeaCanvasEdge[];
}

export interface IdeaCanvasState {
  version: number;
  activeBoardId: string;
  boards: IdeaCanvasBoard[];
}

export interface OCRRegionResult {
  detectedKind: 'formula' | 'table' | 'text' | string;
  latex: string;
  markdown: string;
}

export interface PodcastSegment {
  heading: string;
  text: string;
}

export interface PodcastScriptResponse {
  key: string;
  title: string;
  segments: PodcastSegment[];
}

export interface LatexSnapshotFileDiff {
  path: string;
  status: 'modified' | 'added' | 'deleted';
  before?: string;
  after?: string;
  binary?: boolean;
  tooBig?: boolean;
}

export interface LatexSnapshotDiffResult {
  snapshot: LatexSnapshot;
  files: LatexSnapshotFileDiff[];
}

export interface LatexGitFileChange {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  summary: string;
}

export interface LatexGitStatus {
  available: boolean;
  initialized: boolean;
  branch: string;
  remoteUrl: string;
  clean: boolean;
  ahead: number;
  behind: number;
  lastCommit: string;
  changes: LatexGitFileChange[];
  message?: string;
}

export interface LatexGitSyncResult {
  committed: boolean;
  pulled: boolean;
  pushed: boolean;
  branch: string;
  output: string;
  status: LatexGitStatus;
}

export interface SyncConflictNoteSnapshot {
  id: string;
  documentKey: string;
  page: number | null;
  kind: string;
  quote: string;
  note: string;
  color: string;
  tags: string;
  createdAt: string;
  updatedAt: string;
}

export interface SyncConflictPair {
  conflictId: string;
  originalId: string;
  documentKey: string;
  documentTitle: string;
  conflict: SyncConflictNoteSnapshot;
  original: SyncConflictNoteSnapshot | null;
}

export interface LANShareStatus {
  active: boolean;
  port?: number;
  token?: string;
  urls?: string[];
  docCount?: number;
  startedAt?: string;
  expiresAt?: string;
}
export interface EPUBSection {
  index: number;
  href: string;
  title: string;
  text: string;
  blocks: { kind: string; text?: string; src?: string; id?: string }[];
}
/**
 * LaTeX 工作区自己的模型渠道。
 *
 * 独立于全局设置：全局可能是一个只适合阅读/翻译的渠道（例如 Codex 桥），
 * 而 LaTeX 的写作助手需要在后台服务里真正可用。密钥仍然按「渠道|地址」隔离保存，
 * 这里只回状态，永远不回 Key。
 */
export interface LatexAISettings {
  followGlobal: boolean;
  provider: string;
  baseURL: string;
  model: string;
  reasoningEffort: string;
  keyConfigured: boolean;
  status: AIStatus;
}

export type WorkflowKind = 'translation' | 'qa' | 'reading';

export interface WorkflowAISetting {
  followGlobal: boolean;
  provider: string;
  baseURL: string;
  model: string;
  reasoningEffort?: string;
  keyConfigured: boolean;
  status: AIStatus;
}

export interface WorkflowAISettingInput {
  followGlobal: boolean;
  provider?: string;
  baseURL?: string;
  model?: string;
  apiKey?: string;
  reasoningEffort?: string;
}

export interface SavedChannelView {
  provider: string;
  baseURL: string;
  host?: string;
  keyConfigured: boolean;
}

export interface AISettings {
  provider: string;
  baseURL: string;
  model: string;
  reasoningEffort?: string;
  codexFastMode?: boolean;
  translationPreparation?: 'off' | 'artifacts_only' | 'terms' | 'terms+style' | 'editorial';
  translationWorkers?: number;
  recommendedWorkers?: number;
  keyConfigured: boolean;
  status: AIStatus;
  /** LaTeX 工作区的模型渠道状态（与全局分开）。 */
  latex?: LatexAISettings;
  /** 按流程指定的独立模型配置（翻译 / 论文问答 / 精读五重奏）。 */
  workflows?: Record<WorkflowKind, WorkflowAISetting>;
  savedChannels?: SavedChannelView[];
  cli: Record<string, boolean>;
  codex?: { available: boolean; authenticated: boolean; source: string; message: string };
  workbuddy?: { authenticated: boolean; nickname?: string; expiresAt?: number; login?: { state?: string; url?: string; pending: boolean; error?: string } };
  magpie?: { available: boolean; baseURL: string; version?: string; modelCount?: number; error?: string };
}
export interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  serviceTiers?: { id: string; name: string; description: string }[];
  isDefault: boolean;
}
export interface ImportedDocument {
  document?: import('@cbct/shared').DocumentSummary;
  name: string;
  existing: boolean;
  error?: string;
  warning?: string;
}
export interface DailyRecommendation {
  id: string;
  arxiv?: string;
  title: string;
  authors: string[];
  venue: string;
  year: number;
  published: string;
  doi: string;
  url: string;
  pdfUrl: string;
  abstract: string;
}
export interface DailyRecommendationRules {
  field: string;
  keywords: string[];
  exclude: string[];
  venues: string[];
  years: number;
}
export interface ResearchFeedItem { id: string; title: string; url: string; published: string; summary: string; source: string }
export interface ImportProgress {
  stage: string;
  message: string;
  name?: string;
  file?: number;
  files?: number;
  completed: number;
  total: number;
  /** 服务端为这次导入创建的任务键：前端据此轮询任务面板。 */
  jobKey?: string;
}
export interface ImportStreamEvent {
  progress?: ImportProgress;
  heartbeat?: boolean;
}

export interface ImportMetadataHint {
  localOnly?: boolean;
  title: string;
  author: string;
  authors?: string[];
  venue?: string;
  year?: number;
  doi: string;
  arxiv: string;
  firstPage: string;
  source?: string;
}

function uploadPublications(files: File[], signal?: AbortSignal, metadata?: ImportMetadataHint[], onProgress?: (event: ImportStreamEvent) => void, processingGrant?: string): Promise<{ results: ImportedDocument[] }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const { apiBase, token } = bootstrap();
    const data = new FormData();
    files.forEach(file => data.append('files', file));
    if (metadata) data.set('metadata', JSON.stringify(metadata));
    const xhr = new XMLHttpRequest();
    let offset = 0, buffer = '', settled = false;
    let result: { results: ImportedDocument[] } | undefined;
    const abort = () => xhr.abort();
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else if (result) resolve(result);
      else reject(new ApiError('导入连接中断，未确认结果，请刷新书库查看。', 502));
    };
    const notifyResultErrors = (items?: ImportedDocument[]) => {
      if (!items) return;
      for (const item of items) {
        if (item.error) notifyTranslatePackMissing(item.error);
      }
    };
    const processLine = (line: string) => {
      if (!line.startsWith('data:')) return;
      const event = JSON.parse(line.slice(5).trim()) as ImportStreamEvent & { results?: ImportedDocument[]; error?: string };
      if (event.error) {
        notifyTranslatePackMissing(event.error);
        throw new ApiError(event.error, 502);
      }
      if (event.results) {
        notifyResultErrors(event.results);
        result = { results: event.results };
      }
      onProgress?.(event);
    };
    const read = (last = false) => {
      if (!xhr.getResponseHeader('Content-Type')?.includes('text/event-stream')) return;
      buffer += xhr.responseText.slice(offset);
      offset = xhr.responseText.length;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      lines.forEach(processLine);
      if (last && buffer.trim()) { processLine(buffer); buffer = ''; }
    };
    xhr.open('POST', apiBase + '/v1/import/files');
    xhr.setRequestHeader('Accept', 'text/event-stream');
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    if (processingGrant) xhr.setRequestHeader('X-ReadX-Processing-Grant', processingGrant);
    xhr.upload.onprogress = event => onProgress?.({ progress: { stage: 'upload', message: '正在上传文件与排版数据到本地服务', completed: event.loaded, total: event.lengthComputable ? event.total : 0 } });
    xhr.upload.onload = () => onProgress?.({ progress: { stage: 'upload', message: '上传已完成，等待本地服务检查文件', completed: 0, total: 0 } });
    xhr.onprogress = () => { try { read(); } catch (error) { finish(error); xhr.abort(); } };
    xhr.onload = () => {
      if (xhr.status === 428 && !processingGrant) {
        let challenge: ProcessingChallenge;
        try { challenge = JSON.parse(xhr.responseText) as ProcessingChallenge; } catch (error) { finish(error); return; }
        const headers = new Headers(); if (token) headers.set('Authorization', `Bearer ${token}`);
        void approveProcessingChallenge(challenge, apiBase, headers, signal).then(grant => {
          settled = true; signal?.removeEventListener('abort', abort);
          resolve(uploadPublications(files, signal, metadata, onProgress, grant));
        }).catch(finish);
        return;
      }
      try {
        if (xhr.status < 200 || xhr.status >= 300) {
          let message = `HTTP ${xhr.status}`;
          try { message = (JSON.parse(xhr.responseText) as ApiFailure).error || message; } catch { /* Preserve HTTP status. */ }
          notifyTranslatePackMissing(message);
          throw new ApiError(message, xhr.status);
        }
        read(true);
        if (!xhr.getResponseHeader('Content-Type')?.includes('text/event-stream')) {
          result = JSON.parse(xhr.responseText) as typeof result;
          notifyResultErrors(result?.results);
        }
        finish();
      } catch (error) { finish(error); }
    };
    xhr.onerror = () => finish(new ApiError('本地服务连接中断，请刷新书库确认已导入的文件。', 0));
    xhr.onabort = () => finish(new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', abort, { once: true });
    xhr.send(data);
  });
}
export interface ImportCandidate {
  title: string;
  doi: string;
  url: string;
  arxiv?: string;
  authors: string[];
  venue?: string;
  year?: number;
}
export interface ReadingLocation {
  kind: 'pdf' | 'epub';
  page?: number;
  href?: string;
  index?: number;
}

export interface ArxivDownloadProgress {
  message: string;
  received: number;
  total: number;
}

export async function authenticatedFetch(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const { apiBase, token } = bootstrap();
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await processingFetch(apiBase + path, {
    ...init,
    headers,
    credentials: 'omit',
  });
  if (!response.ok) {
    const payload = (await response
      .json()
      .catch(() => null)) as ApiFailure | null;
    const message = payload?.error ?? `HTTP ${response.status}`;
    notifyTranslatePackMissing(message);
    throw new ApiError(message, response.status);
  }
  return response;
}
export interface NewAnnotation {
  page: number | null;
  locator?: AnnotationLocator;
  kind: string;
  quote: string;
  note?: string;
  color?: string;
  tags?: string[];
}


export type CitationFormat = 'bibtex' | 'ris';

/** 一篇论文的条目类型判定结果（kind/field/basis 由服务端按会场名推断）。 */
export interface CitationPreviewItem {
  key: string;
  title: string;
  citeKey: string;
  kind: string;
  field: string;
  value: string;
  basis: string;
}

/** 导出前的预览：把「会写成什么」和「哪些字段是空的」在下载之前摊开。 */
export interface CitationPreview {
  format: string;
  count: number;
  skipped: number;
  items: CitationPreviewItem[];
  bases: { basis: string; count: number }[];
  warnings: string[];
}

export interface CitationExportResult {
  filename: string;
  exported: number;
  skipped: number;
}

/** 一条命中：片段拆成 before/match/after，界面只负责把 match 标黄，不需要解析标记。 */
export interface SearchHit {
  key: string;
  title: string;
  year: number;
  status: string;
  page: number;
  count: number;
  before: string;
  match: string;
  after: string;
}

/**
 * 索引覆盖度。检索语料只有「导入过 OCR 正文」和「在阅读器里打开过并提取过正文」的页，
 * 所以未索引的论文数必须显示出来，不能让用户把「搜不到」当成「不存在」。
 */
export interface SearchCoverage {
  documents: number;
  indexedDocuments: number;
  unindexedDocuments: number;
  indexedPages: number;
  trashedDocuments: number;
}

export interface SearchResponse {
  query: string;
  mode?: 'phrase' | 'terms';
  engine?: 'fts5' | 'exact';
  hits: SearchHit[];
  matches: number;
  documents: number;
  truncated: boolean;
  coverage: SearchCoverage;
}

/** 一个阶段的耗时汇总。PerPageMs 只在有页数可摊时给出，缺省表示无法摊派。 */
export interface StageStats {
  key: string;
  label: string;
  runs: number;
  totalMs: number;
  medianMs: number;
  maxMs: number;
  perPageMs?: number;
}

export interface NamedCount {
  name: string;
  count: number;
}

/**
 * 书库与阅读统计。
 *
 * 这里没有「读了多久」：页面停留时长需要前台心跳，当前没有采集。
 * 处理耗时来自任务阶段自己盖的时间戳，老任务缺时间戳的会单独计数（missingStageTiming）。
 */
export interface StatsResponse {
  library: {
    total: number;
    active: number;
    queue: number;
    reading: number;
    done: number;
    archive: number;
    favorite: number;
    trashed: number;
    shelves: number;
  };
  reading: {
    located: number;
    activeWeek: number;
    activeMonth: number;
    annotations: number;
    annotationsMonth: number;
    readingNotes: number;
    indexedDocuments: number;
    indexedPages: number;
  };
  processing: {
    jobs: number;
    runs: number;
    failedRuns: number;
    pages: number;
    stages: StageStats[];
    slowest: { key: string; title: string; stage: string; ms: number }[];
    missingStageTiming: number;
    totalRunMs: number;
    medianRunMs: number;
  };
  distribution: {
    years: NamedCount[];
    shelves: NamedCount[];
    tags: NamedCount[];
  };
  basis: string[];
}

/** /v1/trends 的条目：字段名沿用后端 Go 字段（该结构没有 JSON tag）。 */
export interface TrendFinding {
  Topic: string;
  Count: number;
  IsSupported: boolean;
  Claim: string;
  Caveat: string;
  Evidence?: { category: string; value: string; evidence?: string }[];
}

export interface TrendsResponse {
  sample: { papers: string[]; count: number };
  findings: TrendFinding[];
  coverage: { Category: string; Count: number }[];
  minimum: number;
}

/** 库内引用关系的一条边。relation：reference = 本文引用了它，citation = 它引用了本文。 */
export interface CitationEdge {
  key: string;
  title: string;
  year: number;
  doi: string;
  relation: 'reference' | 'citation';
}

export interface CitationNetworkResponse {
  key: string;
  title: string;
  doi: string;
  available: boolean;
  openAlexId?: string;
  fetchedAt?: string;
  fromCache: boolean;
  inLibrary: CitationEdge[];
  external: { title: string; year: number; doi: string }[];
  counts: {
    references: number;
    citations: number;
    resolvedReferences: number;
    inLibraryReferences: number;
    inLibraryCitations: number;
  };
  disclosure: string[];
}

export const api = {
  syncSettings: (signal?: AbortSignal) =>
    request<{ enabled: boolean; provider: 'folder' | 'jianguoyun'; folderPath: string; webdavUsername: string; lastSync: string }>('/v1/sync/settings', { signal }),
  saveSyncSettings: (settings: { provider: 'folder' | 'jianguoyun'; folderPath?: string; webdavUsername?: string }) =>
    request<{ enabled: boolean; provider: 'folder' | 'jianguoyun'; folderPath: string; webdavUsername: string; lastSync: string }>('/v1/sync/settings', {
      method: 'PUT', body: settings,
    }),
  syncNow: (credentials: { password?: string } = {}) =>
    request<{ synced: boolean; documents: number; annotations: number; readingPositions: number; lastSync: string }>('/v1/sync', { method: 'POST', body: credentials }),
  /** Legado 书源页面经本地 Go 服务抓取并校验公网 HTTPS 地址。 */
  fetchWebSourcePage: async (url: string, signal?: AbortSignal) => {
    const response = await authenticatedFetch(
      `/v1/books/fetch-web?mode=page&url=${encodeURIComponent(url)}`,
      { signal },
    );
    return {
      bytes: await response.arrayBuffer(),
      contentType: response.headers.get('content-type') ?? '',
    };
  },
  fetchWebSourceImage: async (url: string, signal?: AbortSignal) => {
    const response = await authenticatedFetch(
      `/v1/books/fetch-web?mode=image&url=${encodeURIComponent(url)}`,
      { signal },
    );
    return response.blob();
  },
  settings: () => request<AISettings>('/v1/ai/settings'),
  saveSettings: (body: {
    provider: string;
    baseURL: string;
    model: string;
    reasoningEffort?: string;
    codexFastMode?: boolean;
    translationPreparation?: 'off' | 'artifacts_only' | 'terms' | 'terms+style' | 'editorial';
    translationWorkers?: number;
    apiKey?: string;
    clearKey?: boolean;
    workflows?: Partial<Record<WorkflowKind, WorkflowAISettingInput>>;
  }) => request<AISettings>('/v1/ai/settings', { method: 'PUT', body }),
  /** 按流程指定配置（翻译 / 论文问答 / 精读五重奏）。 */
  workflowSettings: () =>
    request<{ workflows: Record<WorkflowKind, WorkflowAISetting>; savedChannels: SavedChannelView[] }>('/v1/ai/workflows'),
  saveWorkflowSettings: (body: {
    workflows: Partial<Record<WorkflowKind, WorkflowAISettingInput>>;
  }) => request<{ workflows: Record<WorkflowKind, WorkflowAISetting>; savedChannels: SavedChannelView[] }>('/v1/ai/workflows', { method: 'PUT', body }),
  /** LaTeX 工作区的模型渠道（与全局分开；followGlobal=true 表示跟随全局）。 */
  latexAISettings: () => request<LatexAISettings>('/v1/ai/latex-settings'),
  saveLatexAISettings: (body: {
    followGlobal: boolean;
    provider?: string;
    baseURL?: string;
    model?: string;
    reasoningEffort?: string;
    apiKey?: string;
  }) => request<LatexAISettings>('/v1/ai/latex-settings', { method: 'PUT', body }),
  testAI: () =>
    request<{ ok: boolean; answer: string; latencyMs?: number; provider?: string; model?: string }>('/v1/ai/test', {
      method: 'POST',
      body: {},
    }),
  /** 读取当前地址可用的模型列表：Key 可传刚输入的（未保存也能先看），否则用该地址已保存的。 */
  listModels: (body: { provider: string; baseURL: string; apiKey?: string; refresh?: boolean }) =>
    request<{ models: string[]; catalog?: CodexModel[]; modelCatalog?: import('../modelCatalog').ModelCatalogEntry[]; source?: string; notice?: string }>('/v1/ai/models', { method: 'POST', body }),
  workbuddyLogin: () => request<{ state: string; url: string; pending: boolean }>('/v1/ai/workbuddy/login', { method: 'POST', body: {} }),
  workbuddyLoginStatus: (signal?: AbortSignal) => request<NonNullable<AISettings['workbuddy']>>('/v1/ai/workbuddy/login', { signal }),
  workbuddyLogout: () => request<{ authenticated: boolean }>('/v1/ai/workbuddy/login', { method: 'DELETE' }),
  upload: uploadPublications,
  dailyRecommendations: (rules: DailyRecommendationRules, signal?: AbortSignal) => {
    const query = new URLSearchParams({
      field: rules.field,
      keywords: rules.keywords.join('\n'),
      exclude: rules.exclude.join('\n'),
      venues: rules.venues.join('\n'),
      years: String(rules.years),
    });
    return request<{ papers: DailyRecommendation[]; fetchedAt: string }>(`/v1/discovery/daily?${query}`, { signal });
  },
  researchFeed: (source: 'arxiv' | 'journals' | 'weekly', signal?: AbortSignal) =>
    request<{ items: ResearchFeedItem[]; fetchedAt: string }>(`/v1/discovery/feed?source=${source}`, { signal }),
  translateResearchTitle: (title: string, signal?: AbortSignal) =>
    request<{ translation: string }>('/v1/discovery/translate-title', { method: 'POST', body: { title }, signal }),
  downloadPublication: async (value: string, title: string | undefined, signal?: AbortSignal, onProgress?: (received: number, total: number) => void) => {
    const response = await authenticatedFetch('/v1/import/url', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value, title, downloadOnly: true }), signal,
    });
    const decode = (header: string) => decodeURIComponent((response.headers.get(header) ?? '').replace(/\+/g, ' '));
    const chunks: BlobPart[] = [];
    const total = Number(response.headers.get('Content-Length')) || 0;
    let received = 0;
    const reader = response.body?.getReader();
    if (!reader) throw new ApiError('下载服务未返回论文文件', 502);
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      chunks.push(chunk as BlobPart);
      received += chunk.byteLength;
      onProgress?.(received, total);
    }
    return { file: new File(chunks, decode('X-Publication-Name') || 'paper.pdf'), source: decode('X-Publication-Source') };
  },
  searchImport: (q: string, signal?: AbortSignal) =>
    request<{ results: ImportCandidate[] }>(
      `/v1/import/search?q=${encodeURIComponent(q)}`,
      { signal },
    ),
  attachArxivPDF: async (key: string, arxiv: string, signal?: AbortSignal, onProgress?: (progress: ArxivDownloadProgress) => void) => {
    const response = await authenticatedFetch(`/v1/documents/${encodeURIComponent(key)}/arxiv-pdf`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ arxiv }), signal,
    });
    let result: ImportedDocument | undefined;
    let streamError = '';
    await consumeSSE<{ progress?: ArxivDownloadProgress; result?: ImportedDocument; error?: string }>(
      response,
      'arXiv 下载服务没有返回进度流',
      (event) => {
        if (event.progress) onProgress?.(event.progress);
        if (event.result) result = event.result;
        if (event.error) streamError = event.error;
        return Boolean(event.result || event.error);
      },
      'arXiv 下载连接中断，未确认 PDF 已关联。',
    );
    if (streamError) throw new ApiError(streamError, 502);
    if (!result) throw new ApiError('arXiv 下载连接中断，未确认 PDF 已关联。', 502);
    return result;
  },
  file: async (key: string, signal?: AbortSignal, cacheBust?: string | number) =>
    (
      await authenticatedFetch(
        `/v1/documents/${encodeURIComponent(key)}/file${cacheBust !== undefined && cacheBust !== '' ? `?v=${encodeURIComponent(String(cacheBust))}` : ''}`,
        { signal },
      )
    ).arrayBuffer(),
  translatedFile: async (key: string, signal?: AbortSignal) =>
    (
      await authenticatedFetch(
        `/v1/documents/${encodeURIComponent(key)}/translated-pdf`,
        { signal },
      )
    ).arrayBuffer(),
  translatedRenderFile: async (key: string, page: number, signal?: AbortSignal) =>
    (
      await authenticatedFetch(
        `/v1/documents/${encodeURIComponent(key)}/pages/${page}/translated-render`,
        { signal },
      )
    ).arrayBuffer(),
  paragraphs: (key: string, page: number, signal?: AbortSignal) =>
    request<LeeParagraphs>(
      `/v1/documents/${encodeURIComponent(key)}/pages/${page}/paragraphs`,
      { signal },
    ),
  translationPreview: (key: string, page: number, signal?: AbortSignal) =>
    request<TranslationPreview>(
      `/v1/documents/${encodeURIComponent(key)}/pages/${page}/translation-preview`,
      { signal },
    ),
  retranslate: (key: string, signal?: AbortSignal) =>
    request<{ jobKey: string; status: string }>(
      `/v1/documents/${encodeURIComponent(key)}/retranslate`,
      { method: 'POST', signal },
    ),
  resumeTranslation: (key: string, signal?: AbortSignal) =>
    request<{ jobKey: string; status: string; ocr?: string; resumed?: boolean }>(
      `/v1/documents/${encodeURIComponent(key)}/translation/resume`,
      { method: 'POST', signal },
    ),
  section: (key: string, index: number, signal?: AbortSignal) =>
    request<EPUBSection>(
      `/v1/documents/${encodeURIComponent(key)}/sections/${index}`,
      { signal },
    ),
  resource: async (key: string, path: string, signal?: AbortSignal) =>
    (
      await authenticatedFetch(
        `/v1/documents/${encodeURIComponent(key)}/resource?path=${encodeURIComponent(path)}`,
        { signal },
      )
    ).blob(),
  location: (key: string) =>
    request<{ location: ReadingLocation | null }>(
      `/v1/documents/${encodeURIComponent(key)}/location`,
    ),
  saveLocation: (key: string, location: ReadingLocation) =>
    request<{ saved: boolean }>(
      `/v1/documents/${encodeURIComponent(key)}/location`,
      { method: 'PUT', body: location },
    ),
  meta: (signal?: AbortSignal) => request<MetaResponse>('/v1/meta', { signal }),
  annotations: (key: string, signal?: AbortSignal) =>
    request<AnnotationListResponse>(
      `/v1/annotations/${encodeURIComponent(key)}`,
      { signal },
    ),
  createAnnotation: (key: string, body: NewAnnotation) =>
    request<Annotation>(`/v1/annotations/${encodeURIComponent(key)}`, {
      method: 'POST',
      body,
    }),
  patchAnnotation: (
    id: string,
    body: { note?: string; color?: string; kind?: string; tags?: string[]; noteRect?: AnnotationRect },
  ) =>
    request<{ id: string; updated: boolean }>(
      `/v1/annotation/${encodeURIComponent(id)}`,
      { method: 'PATCH', body },
    ),
  deleteAnnotation: (id: string) =>
    request<{ id: string; deleted: boolean }>(
      `/v1/annotation/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  /** 批注导出为 Markdown：走带 token 的 authenticatedFetch 拿 blob，再由渲染进程触发下载（直链拿不到 token）。 */
  exportAnnotations: async (key: string): Promise<string> => {
    const response = await authenticatedFetch(
      `/v1/annotations/${encodeURIComponent(key)}/export`,
    );
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const filename =
      /filename="([^"]+)"/.exec(disposition)?.[1] ?? `${key}-annotations.md`;
    const blob = await response.blob();
    downloadBlob(blob, filename);
    return filename;
  },
  readings: (key: string, signal?: AbortSignal) =>
    request<ReadingsResponse>(`/v1/readings/${encodeURIComponent(key)}`, {
      signal,
    }),
  /** 书目导出预览：条目类型是按会场名推断的，所以先让用户看清依据再下载。 */
  citationPreview: (
    params: { format: CitationFormat; keys?: string[]; category?: string },
    signal?: AbortSignal,
  ) =>
    request<CitationPreview>(
      `/v1/citations/preview${citationQuery(params)}`,
      { signal },
    ),
  /** 全库全文检索：支持短语/多词模式与按书架过滤，覆盖度随结果一起返回。 */
  search: (query: string, signal?: AbortSignal, options?: { mode?: 'phrase' | 'terms'; category?: string }) => {
    const params = new URLSearchParams({ q: query });
    if (options?.mode) params.set('mode', options.mode);
    if (options?.category) params.set('category', options.category);
    return request<SearchResponse>(`/v1/search?${params.toString()}`, {
      signal,
    });
  },
  /** 下载书目文件（BibTeX / RIS）。跳过与导出的篇数从响应头读，界面如实提示。 */
  exportCitations: async (params: {
    format: CitationFormat;
    keys?: string[];
    category?: string;
  }): Promise<CitationExportResult> => {
    const response = await authenticatedFetch(`/v1/citations${citationQuery(params)}`);
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const filename =
      /filename="([^"]+)"/.exec(disposition)?.[1] ??
      `readx-citations.${params.format === 'ris' ? 'ris' : 'bib'}`;
    const blob = await response.blob();
    downloadBlob(blob, filename);
    return {
      filename,
      exported: Number(response.headers.get('X-ReadX-Exported') ?? '0'),
      skipped: Number(response.headers.get('X-ReadX-Skipped') ?? '0'),
    };
  },
  /** 校验并返回 LeePDF 导入阶段生成的排版译文 PDF 信息。 */
  translatedPDF: (key: string, body: { pageCount: number }, signal?: AbortSignal) =>
    request<TranslatedPDFResponse>(`/v1/documents/${encodeURIComponent(key)}/translated-pdf`, {
      method: 'POST',
      body,
      signal,
    }),
  downloadTranslatedPDF: async (key: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await authenticatedFetch(
      `/v1/documents/${encodeURIComponent(key)}/translated-pdf`,
      { signal },
    );
    return response.blob();
  },
  /** 全部文档的处理任务，包含尚未入库的上传任务。 */
  documentJobs: (signal?: AbortSignal) =>
    request<{ jobs: DocumentProcessingJob[] }>('/v1/document-jobs', { signal }),
  /** 这篇文档最近一次导入任务（OCR → 翻译 → 渲染），供任务进度面板轮询。 */
  documentJob: (key: string, signal?: AbortSignal) =>
    request<{ available: boolean; job?: DocumentJob }>(
      `/v1/documents/${encodeURIComponent(key)}/job`,
      { signal },
    ),
  cancelDocumentJob: (key: string, signal?: AbortSignal) =>
    request<{ cancelled: boolean }>(
      `/v1/documents/${encodeURIComponent(key)}/job/cancel`,
      { method: 'POST', signal },
    ),
  ocrSettings: (signal?: AbortSignal) => request<OCRSettings>('/v1/ocr/settings', { signal }),
  saveOCRSettings: (body: { provider?: 'paddle' | 'mineru'; token?: string; clearToken?: boolean; baseURL?: string; model?: string }, signal?: AbortSignal) =>
    request<OCRSettings>('/v1/ocr/settings', { method: 'PUT', body, signal }),
  comparisonExperimentJob: (key: string, signal?: AbortSignal) =>
    request<ComparisonExperimentJob>(`/v1/documents/${encodeURIComponent(key)}/comparison-experiment-job`, { signal }),
  startComparisonExperiment: (key: string) =>
    request<ComparisonExperimentJob>(`/v1/documents/${encodeURIComponent(key)}/comparison-experiment-job`, { method: 'POST' }),
  generate: async (
    key: string,
    kind: 'motivation' | 'method' | 'experiment' | 'results' | 'reproduction' | 'visuals',
    visuals: ReadingVisualReference[] = [],
    onProgress?: (progress: GenerateProgress) => void,
    signal?: AbortSignal,
    onEntry?: (kind: string, entry: ReadingEntry) => void,
    paper?: Omit<ReadingGenerationInput, 'visuals'>,
  ): Promise<GenerateResponse> => {
    // fetch 层的包装（abort 透传、本地服务未响应映射为 status 0）是该端点专属行为，保留；
    // 帧解析收敛进 consumeSSE。
    let response: Response;
    try {
      response = await fetchSSE('/v1/ai/generate', { key, kind, visuals, ...paper }, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof ApiError) throw error;
      throw new ApiError(error instanceof Error ? error.message : '本地服务未响应', 0);
    }
    let result: GenerateResponse | null = null;
    let streamError = '';
    await consumeSSE<{ progress?: GenerateProgress; result?: GenerateResponse; error?: string; entry?: ReadingEntry; kind?: string }>(
      response,
      '精读生成没有返回进度流。',
      (event) => {
        if (event.progress) onProgress?.(event.progress);
        if (event.entry && event.kind) onEntry?.(event.kind, event.entry);
        if (event.result) result = event.result;
        if (event.error) streamError = event.error;
        return Boolean(event.result || event.error);
      },
      '生成连接中断，精读结果未确认保存。',
    );
    if (streamError) throw new ApiError(streamError, 502);
    if (!result) throw new ApiError('生成连接中断，精读结果未确认保存。', 502);
    return result;
  },
  documents: (
    signal?: AbortSignal,
    filters?: { status?: string; q?: string },
  ) =>
    request<DocumentsResponse>(`/v1/documents${query(filters ?? {})}`, {
      signal,
    }),
  document: (key: string, signal?: AbortSignal) =>
    request<DocumentDetail>(`/v1/documents/${encodeURIComponent(key)}`, {
      signal,
    }),
  pages: (key: string, signal?: AbortSignal) =>
    request<PageListResponse>(
      `/v1/documents/${encodeURIComponent(key)}/pages`,
      { signal },
    ),
  page: (key: string, page: number, signal?: AbortSignal) =>
    request<PageText>(
      `/v1/documents/${encodeURIComponent(key)}/pages/${page}`,
      { signal },
    ),
  putPage: (key: string, page: number, text: string, signal?: AbortSignal) =>
    request<{ page: number; hash: string; chars: number }>(
      `/v1/documents/${encodeURIComponent(key)}/pages/${page}`,
      {
        method: 'PUT',
        body: { text },
        signal,
      },
    ),
  setStatus: (key: string, status: WireStatus) =>
    request<{ key: string; status: string }>(
      `/v1/documents/${encodeURIComponent(key)}/status`,
      {
        method: 'PATCH',
        body: { status },
      },
    ),
  documentsMeta: (signal?: AbortSignal) =>
    request<DocumentMetaResponse>('/v1/documents-meta', { signal }),
  emptyTrash: (keys: string[]) =>
    request<{ deletedKeys: string[]; libraryCopiesRemoved: number; originalFilesPreserved: boolean }>('/v1/trash/empty', {
      method: 'POST',
      body: { keys },
    }),
  patchDocumentMeta: (
    key: string,
    body: {
      favorite?: boolean;
      tags?: string[];
      categories?: string[];
      deleted?: boolean;
    },
  ) =>
    request<DocumentMeta>(`/v1/documents/${encodeURIComponent(key)}/meta`, {
      method: 'PATCH',
      body,
    }),
  categories: (signal?: AbortSignal) =>
    request<CategoryListResponse>('/v1/categories', { signal }),
  upsertCategory: (body: { name: string; color: string; order?: number }) =>
    request<{ categories: Category[]; updated: boolean }>('/v1/categories', {
      method: 'POST',
      body,
    }),
  deleteCategory: (name: string) =>
    request<{ categories: Category[]; deleted: boolean }>(
      `/v1/category/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    ),
  reproduction: (key: string, signal?: AbortSignal) =>
    request<{ key: string; checklist: ReproductionChecklist }>(
      `/v1/reproduction/${encodeURIComponent(key)}`,
      { signal },
    ),
  reproductionPipeline: (key: string, signal?: AbortSignal) =>
    request<{ ok: boolean; pipeline: ReproductionPipelineState }>(
      `/v1/reproduction/${encodeURIComponent(key)}/pipeline`,
      { signal },
    ),
  saveReproductionPipeline: (
    key: string,
    body: Partial<{
      selectedRepoUrl: string;
      paperMetrics: PaperMetricClaim[];
      demos: DemoSpec[];
      deploy: Partial<{ nodeId: string; workDir: string; setupCmd: string }>;
    }>,
  ) =>
    request<{ ok: boolean; pipeline: ReproductionPipelineState }>(
      `/v1/reproduction/${encodeURIComponent(key)}/pipeline`,
      { method: 'PUT', body },
    ),
  scanReproductionPipeline: (key: string, repoUrl?: string) =>
    request<{ ok: boolean; pipeline: ReproductionPipelineState }>(
      `/v1/reproduction/${encodeURIComponent(key)}/scan`,
      { method: 'POST', body: repoUrl ? { repoUrl } : {} },
    ),
  deployReproductionRepo: (
    key: string,
    body: { repoUrl?: string; nodeId?: string; workDir?: string; setupCmd?: string },
  ) =>
    request<{ ok: boolean; error?: string; pipeline: ReproductionPipelineState }>(
      `/v1/reproduction/${encodeURIComponent(key)}/deploy`,
      { method: 'POST', body },
    ),
  runReproductionDemo: (
    key: string,
    body: {
      demoId?: string;
      demoName: string;
      command: string;
      nodeId?: string;
      deployedPath?: string;
      timeoutSecs?: number;
    },
  ) =>
    request<{ ok: boolean; run: DemoRunRecord; pipeline: ReproductionPipelineState }>(
      `/v1/reproduction/${encodeURIComponent(key)}/run-demo`,
      { method: 'POST', body },
    ),
  analyzeReproduction: (key: string, value: string) =>
    request<{
      ok: boolean;
      revision: string;
      groups: { id: string; label: string; count: number }[];
      unknownCount: number;
    }>(`/v1/reproduction/${encodeURIComponent(key)}/analyze`, {
      method: 'POST',
      body: { value },
    }),
  setReproductionTask: (
    key: string,
    body: { revision: string; itemId: string; status?: string; note?: string },
  ) =>
    request<{ ok: boolean; task: ReproductionTask }>(
      `/v1/reproduction/${encodeURIComponent(key)}/task`,
      { method: 'PATCH', body },
    ),
  repoChecks: (files: { path: string; lines: string[] }[]) =>
    request<{ ok: boolean; checks: RepoCheck[] }>(
      '/v1/reproduction/repo-checks',
      { method: 'POST', body: { files } },
    ),
  tags: (signal?: AbortSignal) =>
    request<TagListResponse>('/v1/tags', { signal }),
  duplicates: (signal?: AbortSignal) =>
    request<{
      groups: { primaryKey: string; keys: string[] }[];
      total: number;
    }>('/v1/duplicates', { signal }),
  /** 阅读日历：按"每篇最近一次阅读"聚合，覆盖面见 basis。 */
  calendar: (signal?: AbortSignal) =>
    request<CalendarResponse>('/v1/calendar', { signal }),
  recordReadingHeartbeat: (key: string, deltaSec: number) =>
    request<{ ok: boolean; date?: string; durationSec: number }>(
      `/v1/readings/${encodeURIComponent(key)}/heartbeat`,
      { method: 'POST', body: { deltaSec } },
    ),
  /** 书库与阅读统计（口径随响应一起返回，界面照实展示）。 */
  stats: (signal?: AbortSignal) =>
    request<StatsResponse>('/v1/stats', { signal }),
  /** 主题分布：按题录关键词聚合，样本不足时后端只报计数、不下判断。 */
  trends: (signal?: AbortSignal) =>
    request<TrendsResponse>('/v1/trends', { signal }),
  /** 库内引用关系（OpenAlex 元数据，缓存 7 天；refresh=true 强制重取）。 */
  citationNetwork: (key: string, refresh = false, signal?: AbortSignal) =>
    request<CitationNetworkResponse>(
      `/v1/documents/${encodeURIComponent(key)}/citations${refresh ? '?refresh=1' : ''}`,
      { signal },
    ),
  // ---- LaTeX Studio：独立命名空间，与阅读/翻译接口互不影响 ----

  latexProjects: (signal?: AbortSignal) =>
    request<LatexProjectsResponse>('/v1/latex/projects', { signal }),
  latexCreateProject: (body: { title: string; engine: LatexEngine; mainFile?: string }) =>
    request<LatexProject>('/v1/latex/projects', { method: 'POST', body }),
  latexProject: (id: string, signal?: AbortSignal) =>
    request<LatexProject>(`/v1/latex/projects/${encodeURIComponent(id)}`, { signal }),
  latexUpdateProject: (
    id: string,
    patch: { title?: string; mainFile?: string; engine?: LatexEngine; autoCompile?: boolean },
  ) =>
    request<LatexProject>(`/v1/latex/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch,
    }),
  latexDeleteProject: (id: string) =>
    request<{ deleted: boolean }>(`/v1/latex/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  latexDuplicateProject: (id: string) =>
    request<LatexProject>(`/v1/latex/projects/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }),
  latexTree: (id: string, signal?: AbortSignal) =>
    request<LatexTreeResponse>(`/v1/latex/projects/${encodeURIComponent(id)}/tree`, { signal }),
  /** 项目索引：补全用的引用键/标签，以及「用了但没定义」的键。 */
  latexIndex: (id: string, signal?: AbortSignal) =>
    request<LatexIndexResponse>(`/v1/latex/projects/${encodeURIComponent(id)}/index`, { signal }),
  /** 读文本文件；二进制资源通过独立的 asset API 预览或下载。 */
  latexFile: (id: string, path: string, signal?: AbortSignal) =>
    request<LatexFileContent>(
      `/v1/latex/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      { signal },
    ),
  latexAsset: async (id: string, path: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await authenticatedFetch(
      `/v1/latex/projects/${encodeURIComponent(id)}/asset?path=${encodeURIComponent(path)}`,
      { signal },
    );
    return response.blob();
  },
  latexUploadAsset: async (id: string, path: string, file: File): Promise<void> => {
    await authenticatedFetch(
      `/v1/latex/projects/${encodeURIComponent(id)}/asset?path=${encodeURIComponent(path)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      },
    );
  },
  latexSaveFile: (id: string, path: string, content: string, revision: string) =>
    request<LatexSaveResponse>(
      `/v1/latex/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      { method: 'PUT', body: { content, revision } },
    ),
  latexDeleteFile: (id: string, path: string) =>
    request<{ deleted: boolean }>(
      `/v1/latex/projects/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      { method: 'DELETE' },
    ),
  latexFileOp: (id: string, op: LatexFileOp) =>
    request<{ ok: boolean }>(`/v1/latex/projects/${encodeURIComponent(id)}/file-ops`, {
      method: 'POST',
      body: op,
    }),
  /** 导入 ZIP：整个压缩包就是请求体（服务端自己卡条目数、体积、Zip Slip）。 */
  latexImportZip: async (id: string, file: File): Promise<LatexImportReport> => {
    const response = await authenticatedFetch(
      `/v1/latex/projects/${encodeURIComponent(id)}/import-zip`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: file,
      },
    );
    return (await response.json()) as LatexImportReport;
  },
  /** 从官方模板 ZIP URL 下载并直接创建导入 LaTeX Studio 项目。 */
  latexImportFromUrl: (body: {
    title: string;
    engine?: LatexEngine;
    url: string;
    mainFile?: string;
  }) =>
    request<{ project: LatexProject; report: LatexImportReport; sourceUrl: string }>(
      '/v1/latex/projects/import-url',
      { method: 'POST', body },
    ),
  /** 拉取会议官网 / CFP 页面实时资讯摘要与官方附件链接。 */
  conferenceBrief: (url: string, signal?: AbortSignal) =>
    request<{
      title: string;
      description: string;
      highlights: string[];
      links: Array<{ label: string; url: string }>;
      finalUrl: string;
      fetchedAt: string;
    }>(`/v1/research/conference-brief?url=${encodeURIComponent(url)}`, { signal }),
  /** 代理下载官方 LaTeX 模板 ZIP，绕过跨域并带标准文件名。 */
  downloadConferenceTemplate: async (url: string, filename: string): Promise<string> => {
    const params = new URLSearchParams({ url, filename });
    const response = await authenticatedFetch(
      `/v1/research/conference-template?${params.toString()}`,
    );
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const resolved = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `${filename.replace(/\.zip$/i, '')}.zip`;
    const blob = await response.blob();
    downloadBlob(blob, resolved);
    return resolved;
  },
  /** 导出源码 ZIP（排除编译副产物），直接触发浏览器下载。 */
  latexExportZip: async (id: string): Promise<string> => {
    const response = await authenticatedFetch(
      `/v1/latex/projects/${encodeURIComponent(id)}/export-zip`,
    );
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'readx-latex-project.zip';
    const blob = await response.blob();
    downloadBlob(blob, filename);
    return filename;
  },

  // ---- 编译（PR3）----

  /** 本机 TeX 工具链的真实状态；refresh=true 重新探测（装完 TeX 后不必重启应用）。 */
  latexToolchains: (refresh = false, signal?: AbortSignal) =>
    request<LatexToolchainReport>(`/v1/latex/toolchains${refresh ? '?refresh=1' : ''}`, { signal }),
  /** 发起一次编译；服务端异步执行，返回可轮询的记录。 */
  latexStartBuild: (id: string, body: { engine?: string; timeoutSeconds?: number } = {}) =>
    request<LatexBuild>(`/v1/latex/projects/${encodeURIComponent(id)}/builds`, {
      method: 'POST',
      body,
    }),
  latexBuilds: (id: string, signal?: AbortSignal) =>
    request<LatexBuildsResponse>(`/v1/latex/projects/${encodeURIComponent(id)}/builds`, { signal }),
  latexBuild: (buildId: string, signal?: AbortSignal) =>
    request<LatexBuild>(`/v1/latex/builds/${encodeURIComponent(buildId)}`, { signal }),
  latexBuildLog: (buildId: string) =>
    request<{ log: string }>(`/v1/latex/builds/${encodeURIComponent(buildId)}/log`),
  latexCancelBuild: (buildId: string) =>
    request<{ cancelled: boolean }>(`/v1/latex/builds/${encodeURIComponent(buildId)}/cancel`, {
      method: 'POST',
    }),
  /** 取编译产物的字节流：PDF.js 要数据，普通 URL 带不上 token。 */
  latexBuildPdf: async (buildId: string, signal?: AbortSignal): Promise<ArrayBuffer> => {
    const response = await authenticatedFetch(
      `/v1/latex/builds/${encodeURIComponent(buildId)}/pdf`,
      { signal },
    );
    return response.arrayBuffer();
  },

  // ---- 源码快照（AI 直接写盘的安全网）----

  latexSnapshots: (projectId: string, signal?: AbortSignal) =>
    request<LatexSnapshotsResponse>(
      `/v1/latex/projects/${encodeURIComponent(projectId)}/snapshots`,
      { signal },
    ),
  /** 手动打一份快照（AI 写盘前后端也会自动打）。 */
  latexCreateSnapshot: (projectId: string, note: string) =>
    request<LatexSnapshot>(`/v1/latex/projects/${encodeURIComponent(projectId)}/snapshots`, {
      method: 'POST',
      body: { note },
    }),
  /** 回滚：会把源码恢复到快照状态，之后新增的文件会被移除（报告里逐条列出）。 */
  latexRestoreSnapshot: (snapshotId: string) =>
    request<LatexRestoreReport>(`/v1/latex/snapshots/${encodeURIComponent(snapshotId)}`, {
      method: 'POST',
    }),
  /** 下载 PDF 到本地。 */
  latexDownloadPdf: async (buildId: string, filename: string): Promise<void> => {
    const response = await authenticatedFetch(
      `/v1/latex/builds/${encodeURIComponent(buildId)}/pdf?download=1`,
    );
    const blob = await response.blob();
    downloadBlob(blob, filename);
  },

  /** 从书库文献生成 BibTeX 并写入项目 .bib 文件。 */
  latexCiteLibrary: (projectId: string, keys: string[], bibFile?: string) =>
    request<LatexCiteLibraryResult>(`/v1/latex/projects/${encodeURIComponent(projectId)}/cite-library`, {
      method: 'POST',
      body: bibFile ? { keys, bibFile } : { keys },
    }),
  latexCitationsAudit: (projectId: string, payload: { checkRemote?: boolean } = {}) =>
    request<import('../components/latex/LatexCitationGuardDialog').CitationAuditReport>(
      `/v1/latex/projects/${encodeURIComponent(projectId)}/citations/audit`,
      { method: 'POST', body: payload },
    ),
  latexCitationsAutofill: (
    projectId: string,
    payload: {
      citeKey?: string;
      docKey?: string;
      doi?: string;
      title?: string;
      bibFile?: string;
      replaceExisting?: boolean;
    },
  ) =>
    request<{
      ok: boolean;
      bibFile: string;
      citeKey: string;
      bibtex: string;
      meta: Record<string, unknown>;
    }>(`/v1/latex/projects/${encodeURIComponent(projectId)}/citations/autofill`, {
      method: 'POST',
      body: payload,
    }),

  /** SyncTeX 正向跳转：源码 file:line -> PDF 页与高亮矩形框。 */
  latexSyncTeXForward: (buildId: string, file: string, line: number) =>
    request<SyncTeXForwardResult>(
      `/v1/latex/builds/${encodeURIComponent(buildId)}/synctex/forward?file=${encodeURIComponent(file)}&line=${encodeURIComponent(String(line))}`,
    ),

  /** SyncTeX 反向跳转：PDF 页与坐标 -> 源码 file:line。 */
  latexSyncTeXReverse: (buildId: string, page: number, x: number, y: number) =>
    request<SyncTeXLocation>(
      `/v1/latex/builds/${encodeURIComponent(buildId)}/synctex/reverse?page=${encodeURIComponent(String(page))}&x=${encodeURIComponent(x.toFixed(2))}&y=${encodeURIComponent(y.toFixed(2))}`,
    ),

  /** PDF 截图局部区域识别为 LaTeX 公式 / 表格 / Markdown。 */
  ocrRegion: (imageBase64: string, target: 'auto' | 'formula' | 'table' = 'auto') =>
    request<OCRRegionResult>('/v1/ai/ocr-region', {
      method: 'POST',
      body: { imageBase64, target },
    }),

  /** 记忆闪卡列表（术语表 + 精读 + 批注）。 */
  flashcards: (scope: 'all' | 'due' = 'all', key?: string) => {
    const params = new URLSearchParams({ scope });
    if (key) params.set('key', key);
    return request<FlashcardsResponse>(`/v1/flashcards?${params.toString()}`);
  },

  /** 提交一次闪卡复习评分（SM-2）。 */
  reviewFlashcard: (cardId: string, quality: 0 | 1 | 2 | 3) =>
    request<{ cardId: string; schedule: FlashcardSchedule }>('/v1/flashcards/review', {
      method: 'POST',
      body: { cardId, quality },
    }),

  /** 导出 Anki TSV 或 Markdown 闪卡文件。 */
  exportFlashcards: async (format: 'anki' | 'markdown', key?: string): Promise<void> => {
    const params = new URLSearchParams({ format });
    if (key) params.set('key', key);
    const response = await authenticatedFetch(`/v1/flashcards/export?${params.toString()}`);
    const blob = await response.blob();
    downloadBlob(blob, format === 'anki' ? 'readx-flashcards-anki.tsv' : 'readx-flashcards.md');
  },

  /** 生成 2 分钟口语化论文速听播客讲稿。 */
  podcastScript: (key: string) =>
    request<PodcastScriptResponse>('/v1/ai/podcast-script', {
      method: 'POST',
      body: { key },
    }),

  /** 对比 LaTeX 快照与当前工作区源码差异。 */
  latexSnapshotDiff: (snapshotId: string) =>
    request<LatexSnapshotDiffResult>(`/v1/latex/snapshots/${encodeURIComponent(snapshotId)}/diff`),

  /** LaTeX 项目 Git 版本管理。 */
  latexGitStatus: (projectId: string) =>
    request<LatexGitStatus>(`/v1/latex/projects/${encodeURIComponent(projectId)}/git/status`),
  latexGitInit: (projectId: string, branch = 'main') =>
    request<LatexGitStatus>(`/v1/latex/projects/${encodeURIComponent(projectId)}/git/init`, {
      method: 'POST',
      body: { branch },
    }),
  latexGitCommit: (projectId: string, message: string) =>
    request<LatexGitStatus>(`/v1/latex/projects/${encodeURIComponent(projectId)}/git/commit`, {
      method: 'POST',
      body: { message },
    }),
  latexGitSetRemote: (projectId: string, remoteUrl: string) =>
    request<LatexGitStatus>(`/v1/latex/projects/${encodeURIComponent(projectId)}/git/remote`, {
      method: 'POST',
      body: { remoteUrl },
    }),
  latexGitSync: (projectId: string, mode: 'pull' | 'push' | 'both' = 'both', commitMessage?: string) =>
    request<LatexGitSyncResult>(`/v1/latex/projects/${encodeURIComponent(projectId)}/git/sync`, {
      method: 'POST',
      body: { mode, commitMessage: commitMessage || '' },
    }),

  /** 导出 Obsidian / Notion 兼容的双向链接 Markdown 知识库 ZIP。 */
  exportMarkdownVault: async (opts?: { keys?: string[]; category?: string }): Promise<void> => {
    const params = new URLSearchParams();
    if (opts?.keys?.length) params.set('keys', opts.keys.join(','));
    else if (opts?.category) params.set('category', opts.category);
    const qs = params.toString();
    const response = await authenticatedFetch(`/v1/export/markdown-vault${qs ? `?${qs}` : ''}`);
    const blob = await response.blob();
    downloadBlob(blob, opts?.category ? `ReadX-${opts.category}-vault.zip` : 'ReadX-obsidian-vault.zip');
  },

  /** 列出并解决跨设备同步产生的批注冲突。 */
  syncConflicts: () => request<{ conflicts: SyncConflictPair[]; total: number }>('/v1/sync/conflicts'),
  resolveSyncConflict: (payload: {
    conflictId: string;
    originalId: string;
    decision: 'keep_original' | 'keep_conflict' | 'keep_both' | 'custom';
    mergedNote?: string;
    mergedColor?: string;
  }) =>
    request<{ resolved: boolean; decision: string }>('/v1/sync/conflicts/resolve', {
      method: 'POST',
      body: payload,
    }),

  /** 局域网平板/手机伴侣只读服务控制。 */
  lanShareStatus: () => request<LANShareStatus>('/v1/shares/lan'),
  startLANShare: (payload: {
    keys: string[];
    includeOriginal: boolean;
    includeNotes: boolean;
    includeReadings: boolean;
    includeIdeas: boolean;
    includeComparisons: boolean;
  }) =>
    request<LANShareStatus>('/v1/shares/lan', {
      method: 'POST',
      body: payload,
    }),
  stopLANShare: () => request<LANShareStatus>('/v1/shares/lan', { method: 'DELETE' }),

  /** 学科术语库（翻译保护与统一词表）。 */
  glossary: (params?: { q?: string; level?: string }, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (params?.q?.trim()) query.set('q', params.q.trim());
    if (params?.level?.trim()) query.set('level', params.level.trim());
    const qs = query.toString();
    return request<{ terms: GlossaryTerm[]; total: number }>(`/v1/glossary${qs ? `?${qs}` : ''}`, { signal });
  },
  saveGlossaryTerm: (term: Omit<GlossaryTerm, 'updatedAt'>) =>
    request<GlossaryTerm>('/v1/glossary', { method: 'PUT', body: term }),
  deleteGlossaryTerm: (source: string) =>
    request<{ deleted: boolean; source: string }>(`/v1/glossary?source=${encodeURIComponent(source)}`, { method: 'DELETE' }),
  importGlossaryTerms: (terms: Omit<GlossaryTerm, 'updatedAt'>[], replace = false) =>
    request<{ imported: number; replace: boolean }>('/v1/glossary/import', { method: 'POST', body: { terms, replace } }),

  /** 研究想法（S6 Ideas 工作流 + 原文证据核验）。 */
  ideas: (signal?: AbortSignal) =>
    request<{ ideas: ResearchIdea[]; total: number }>('/v1/ideas', { signal }),
  createIdea: (body: {
    question: string;
    observation?: string;
    hypothesis?: string;
    method?: string;
    experiment?: string;
    status?: IdeaStatus;
    evidence?: IdeaEvidence[];
  }) => request<ResearchIdea>('/v1/ideas', { method: 'POST', body }),
  updateIdea: (
    id: string,
    patch: Partial<{
      question: string;
      observation: string;
      hypothesis: string;
      method: string;
      experiment: string;
      status: IdeaStatus;
      evidence: IdeaEvidence[];
    }>,
  ) => request<ResearchIdea>(`/v1/idea/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  deleteIdea: (id: string) =>
    request<{ id: string; deleted: boolean }>(`/v1/idea/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  ideaCanvas: (signal?: AbortSignal) =>
    request<IdeaCanvasState>('/v1/idea-canvas', { signal }),
  saveIdeaCanvas: (state: IdeaCanvasState) =>
    request<IdeaCanvasState>('/v1/idea-canvas', { method: 'PUT', body: state }),
  promoteIdeaToGroup: (body: {
    ideaId: string;
    autoStart?: boolean;
    members?: string[];
    name?: string;
  }) =>
    request<{
      ok: boolean;
      groupId: string;
      group: { id: string; name: string; members?: string[] };
      idea: ResearchIdea;
    }>('/v1/workbench/promote-idea', { method: 'POST', body }),

  /** AI Harness 交互式审批（含 Always Allow）、30 步撤销与会话持久化管理。 */
  harnessApprove: (body: { approvalId: string; approved: boolean; scope?: 'once' | 'session'; reason?: string }) =>
    request<{ ok: boolean; approvalId: string; approved: boolean; scope?: string; alwaysAllow?: Record<string, boolean> }>('/v1/ai/harness/approve', { method: 'POST', body }),
  harnessUndo: (body: { projectId?: string; workspaceDir?: string }) =>
    request<HarnessUndoResult>('/v1/ai/harness/undo', { method: 'POST', body }),
  harnessSessions: (signal?: AbortSignal) =>
    request<{ sessions: HarnessSessionSummary[] }>('/v1/ai/harness/sessions', { signal }),
  deleteHarnessSession: (sessionId: string) =>
    request<{ deleted: boolean; sessionId: string }>(`/v1/ai/harness/session?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),

  /** 本机硬件算力探测（CUDA / MPS / CPU） */
  labHardware: (signal?: AbortSignal) =>
    request<{ hardware: AutoResearchHardwareProfile }>('/v1/autoresearch/hardware', { signal }),
  // ---- ReadX Lab（DS-Bot 科研团队统一工作台）接口 ----
  researchbotState: (signal?: AbortSignal) =>
    request<DSRosterSnapshot>('/v1/researchbot/state', { signal }),
  researchbotCreateBot: (body: Partial<ResearchBot> & { name: string }) =>
    request<{ bot: ResearchBot }>('/v1/researchbot/bots', { method: 'POST', body }),
  researchbotUpdateBot: (id: string, patch: Partial<ResearchBot>) =>
    request<{ bot: ResearchBot }>(`/v1/researchbot/bots/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  researchbotDeleteBot: (id: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/bots/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  researchbotStopBot: (
    id: string,
    scope?: { chatKind?: DSChatKind; chatId?: string; partId?: string; runId?: string },
  ) =>
    request<{ ok: boolean; stopped?: number }>(`/v1/researchbot/bots/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
      body: scope ?? {},
    }),
  researchbotComputeNodes: (signal?: AbortSignal) =>
    request<{ nodes: DSComputeNode[] }>('/v1/researchbot/compute-nodes', { signal }),
  researchbotSaveComputeNode: (body: DSComputeNodeSaveInput) =>
    request<{ node: DSComputeNode }>('/v1/researchbot/compute-nodes', { method: 'POST', body }),
  researchbotDeleteComputeNode: (id: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/compute-nodes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  researchbotProbeComputeNode: (id: string) =>
    request<{ node: DSComputeNode }>(`/v1/researchbot/compute-nodes/${encodeURIComponent(id)}/probe`, { method: 'POST', body: {} }),
  researchbotSshConfig: () =>
    request<{
      ok: boolean;
      configPath: string;
      entries: Array<{
        alias: string;
        name: string;
        host: string;
        port: number;
        sshUser: string;
        authKind: string;
        authRef: string;
        proxyJump: string;
        alreadyAdded: boolean;
      }>;
    }>('/v1/researchbot/compute-nodes/ssh-config'),
  researchbotProbeAllComputeNodes: () =>
    request<{
      ok: boolean;
      probedAt: string;
      servers: Array<{
        id: string;
        name: string;
        host: string;
        port?: number;
        sshUser: string;
        experimentRoots?: string[];
        probedAt: string;
        ok: boolean;
        hardware: {
          ok?: boolean;
          hostname?: string;
          summary?: string;
          cpuCores?: number;
          ramMb?: number;
          ramTotalMb?: number;
          ramGb?: number;
          ramAvailMb?: number;
          ramAvailableMb?: number;
          disks?: unknown[];
          error?: string;
          gpus?: Array<{
            index: number;
            name: string;
            memoryTotalMb: number;
            memoryFreeMb: number;
            utilizationPct: number;
          }>;
        };
      }>;
    }>('/v1/researchbot/compute-nodes/probe-all', { method: 'POST', body: {} }),
  researchbotExecComputeNode: (id: string, body: { command: string; cwd?: string }) =>
    request<{
      ok: boolean;
      nodeId: string;
      name: string;
      host: string;
      exitCode: number;
      stdout: string;
      stderr: string;
      elapsedMs: number;
    }>(`/v1/researchbot/compute-nodes/${encodeURIComponent(id)}/exec`, { method: 'POST', body }),
  researchbotListComputeNodeFiles: (id: string, path?: string) =>
    request<{
      ok: boolean;
      host: string;
      name: string;
      data: { path: string; entries?: Array<{ name: string; kind: string; size: number; mtime: string }> };
    }>(`/v1/researchbot/compute-nodes/${encodeURIComponent(id)}/files${query({ path })}`),
  researchbotReadComputeNodeFile: (id: string, path: string, tailLines?: number) =>
    request<{ ok: boolean; host: string; path: string; content: string }>(
      `/v1/researchbot/compute-nodes/${encodeURIComponent(id)}/file${query({ path, tailLines: tailLines ? String(tailLines) : undefined })}`,
    ),
  researchbotGroupPreflight: (body: DSGroupPreflightRequest) =>
    request<DSGroupPreflightResult>('/v1/researchbot/groups/preflight', { method: 'POST', body }),
  researchbotCreateGroup: (body: {
    name?: string;
    notice?: string;
    mode?: 'admin' | 'everyone';
    adminBotId?: string;
    members: string[];
    workDir?: string;
    sectionId?: string;
    topicGoal?: string;
    seedPapers?: string[];
    seedIdeaId?: string;
    seedIdeaContext?: string;
    computeNodeId?: string;
    assignedGpuIds?: string;
    computeTier?: string;
    pathMode?: DSPathMode;
    repoPath?: string;
    remoteRepoPath?: string;
    remoteDataMount?: string;
    frozenPaths?: string[];
    frozenBaselineSha256?: string;
    trainCmd?: string;
    evalCmd?: string;
    goalStage?: string;
    autoPilot?: string;
    ensureResearchTeam?: boolean;
    autoStart?: boolean;
  }) => request<{ group: DSGroup }>('/v1/researchbot/groups', { method: 'POST', body }),
  researchbotGroupWorktrees: (id: string, signal?: AbortSignal) =>
    request<{ groupId: string; repoPath: string; branches: DSWorktreeBranch[] }>(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/worktrees`,
      { signal },
    ),
  researchbotGroupDiff: (id: string, branch?: string, file?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (branch) params.set('branch', branch);
    if (file) params.set('file', file);
    const qs = params.toString();
    return request<DSBranchCodeDiff>(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/diff${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },
  researchbotGroupArtifactBlob: async (id: string, path: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await authenticatedFetch(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/artifact?path=${encodeURIComponent(path)}`,
      { signal },
    );
    return response.blob();
  },
  researchbotGroupRuns: (id: string, signal?: AbortSignal) =>
    request<{ groupId: string; runs: DSExperimentRun[]; aggregation: DSExperimentAggregation }>(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/runs`,
      { signal },
    ),
  researchbotPushExperimentsLatex: (
    groupId: string,
    payload: { projectId: string; filePath?: string; caption?: string; label?: string },
  ) =>
    request<{
      ok: boolean;
      projectId: string;
      filePath: string;
      validCount: number;
      latexTable: string;
    }>(`/v1/researchbot/groups/${encodeURIComponent(groupId)}/experiments/push-latex`, {
      method: 'POST',
      body: payload,
    }),
  researchbotDispatchPaper: (
    groupId: string,
    payload: {
      docKey: string;
      title: string;
      authors?: string[];
      year?: number | null;
      venue?: string;
      doi?: string;
      page?: number;
      excerpt?: string;
      formulaLatex?: string;
      annotationText?: string;
      repoUrl?: string;
      taskKind?: 'reproduce' | 'baseline_compare' | 'deep_analysis';
      targetRole?: string;
      customNote?: string;
      groupName?: string;
    },
  ) =>
    request<{
      ok: boolean;
      groupId: string;
      groupName: string;
      partId: string;
      targetRole: string;
      messageId: string;
    }>(`/v1/researchbot/groups/${encodeURIComponent(groupId)}/dispatch-paper`, {
      method: 'POST',
      body: payload,
    }),
  researchbotGroupTerminal: (id: string, body: { command: string; cwd?: string }) =>
    request<{ stdout: string; stderr: string; exitCode: number; cwd: string; durationMs: number }>(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/terminal`,
      { method: 'POST', body },
    ),
  researchbotGroupManuscript: (id: string, file?: string, signal?: AbortSignal) => {
    const qs = file ? `?file=${encodeURIComponent(file)}` : '';
    return request<DSManuscriptBundle>(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/manuscript${qs}`,
      { signal },
    );
  },
  researchbotGroupPipeline: (
    id: string,
    body: {
      action:
        | 'set_autopilot'
        | 'advance_stage'
        | 'confirm_milestone'
        | 'configure'
        | 'post_intake_form'
        | 'verify_grounding'
        | 'aggregate'
        | 'select_idea'
        | 'save_idea_to_canvas';
      autoPilot?: 'full_auto' | 'milestone_gate';
      stage?: string;
      summary?: string;
      config?: Record<string, unknown>;
      ideaId?: string;
      nextGoalStage?: string;
      note?: string;
      idea?: {
        question: string;
        observation?: string;
        hypothesis?: string;
        method?: string;
        experiment?: string;
        status?: string;
      };
    },
  ) =>
    request<{
      message?: string;
      group?: DSGroup;
      snapshot?: DSRosterSnapshot;
      passed?: boolean;
      issues?: string[];
      aggregation?: DSExperimentAggregation;
      saved?: { id: string; question: string; status: string };
    }>(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/pipeline`,
      { method: 'POST', body },
    ),
  researchbotGroupImportLatex: (id: string) =>
    request<{ project: LatexProject; copiedFiles: number; snapshot?: DSRosterSnapshot }>(
      `/v1/researchbot/groups/${encodeURIComponent(id)}/manuscript/import-latex`,
      { method: 'POST', body: {} },
    ),
  researchbotUpdateGroup: (id: string, patch: Partial<DSGroup>) =>
    request<{ group: DSGroup }>(`/v1/researchbot/groups/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  researchbotDeleteGroup: (id: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  researchbotGroupTodo: (id: string, body: { action: 'add' | 'toggle' | 'remove'; text?: string; todoId?: string }) =>
    request<{ group: DSGroup }>(`/v1/researchbot/groups/${encodeURIComponent(id)}/todos`, { method: 'POST', body }),
  researchbotGroupGoal: (id: string, body: { action: 'start' | 'pause' | 'resume' | 'complete' | 'cancel'; title?: string; objective?: string; acceptance?: string }) =>
    request<{ group: DSGroup }>(`/v1/researchbot/groups/${encodeURIComponent(id)}/goal`, { method: 'POST', body }),
  researchbotSaveSection: (sec: Partial<DSSection> & { name: string }) =>
    request<{ sections: DSSection[] }>('/v1/researchbot/sections', { method: 'POST', body: sec }),
  researchbotDeleteSection: (id: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/sections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  researchbotMessages: (chatKind: DSChatKind, chatId: string, partId = '', signal?: AbortSignal) => {
    const qs = new URLSearchParams({ chatKind, chatId });
    if (partId) qs.set('partId', partId);
    return request<{ messages: DSMessage[] }>(`/v1/researchbot/messages?${qs.toString()}`, { signal });
  },
  researchbotSendMessage: (body: { chatKind: DSChatKind; chatId: string; partId?: string; text: string; replyToMsgId?: string; replyQuote?: string; attachments?: DSMessageAttachment[]; model?: string; effort?: string; permissionPreset?: string }) =>
    request<{ message: DSMessage }>('/v1/researchbot/messages', { method: 'POST', body }),
  researchbotEditMessage: (msgId: string, body: { text: string; regenerate?: boolean }) =>
    request<{ message: DSMessage; truncatedAfterSeq?: number | null }>(`/v1/researchbot/messages/${encodeURIComponent(msgId)}`, { method: 'PATCH', body }),
  researchbotSearchMessages: (q: string, chatKind?: DSChatKind, chatId?: string, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ q });
    if (chatKind) qs.set('chatKind', chatKind);
    if (chatId) qs.set('chatId', chatId);
    return request<{ messages: DSMessage[] }>(`/v1/researchbot/messages/search?${qs.toString()}`, { signal });
  },
  researchbotReaction: (msgId: string, emoji: string) =>
    request<{ message: DSMessage }>(`/v1/researchbot/messages/${encodeURIComponent(msgId)}/reaction`, { method: 'POST', body: { emoji } }),
  researchbotAnswerWidget: (msgId: string, widgetId: string, answer: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/messages/${encodeURIComponent(msgId)}/widgets/${encodeURIComponent(widgetId)}`, { method: 'POST', body: { answer } }),
  researchbotNewPart: (chatKind: DSChatKind, chatId: string, title = '') =>
    request<{ ok?: boolean; part?: { id: string; title: string; createdAt: string }; message?: DSMessage; snapshot?: DSRosterSnapshot }>('/v1/researchbot/parts/new', { method: 'POST', body: { chatKind, chatId, title } }),
  researchbotDispatchWork: (body: { botId: string; roomId?: string; goal: string; deliverTo?: 'user' | 'silent' }) =>
    request<{ work: DSRosterSnapshot['works'][number]; snapshot: DSRosterSnapshot }>('/v1/researchbot/works', { method: 'POST', body }),
  researchbotWorkAction: (workId: string, action: 'resume' | 'cancel' | 'drop_wait', waitId = '') =>
    request<DSRosterSnapshot>(`/v1/researchbot/works/${encodeURIComponent(workId)}/action`, { method: 'POST', body: { action, waitId } }),
  researchbotSaveProvider: (body: { id?: string; name: string; kind: string; baseUrl: string; apiKey?: string; models: DSProviderModel[]; enabled?: boolean }) =>
    request<{ provider: DSProvider }>('/v1/researchbot/providers', { method: 'POST', body }),
  researchbotDeleteProvider: (id: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  researchbotTestProvider: (body: { providerId?: string; kind: string; baseUrl?: string; apiKey?: string; model: string }) =>
    request<{ ok: boolean; reply?: string; error?: string }>('/v1/researchbot/providers/test', { method: 'POST', body }),
  researchbotFetchProviderModels: (body: { providerId?: string; kind: string; baseUrl?: string; apiKey?: string; refresh?: boolean; saveModels?: boolean }) =>
    request<{ models: string[]; modelCatalog?: import('../modelCatalog').ModelCatalogEntry[]; snapshot: DSRosterSnapshot }>('/v1/researchbot/providers/models', { method: 'POST', body }),
  researchbotSyncReadXProviders: () =>
    request<{ syncedCount: number; snapshot: DSRosterSnapshot }>('/v1/researchbot/providers/sync-global', { method: 'POST', body: {} }),
  researchbotMemories: (scope: 'team' | 'group' | 'bot', ownerId = '', signal?: AbortSignal) =>
    request<{ entries: DSMemoryEntry[]; markdown: string; snapshots: DSMemorySnapshot[] }>(
      `/v1/researchbot/memories?scope=${encodeURIComponent(scope)}&ownerId=${encodeURIComponent(ownerId)}`,
      { signal },
    ),
  researchbotSaveMemories: (scope: 'team' | 'group' | 'bot', ownerId: string, markdown: string) =>
    request<{ ok: boolean }>('/v1/researchbot/memories', { method: 'PUT', body: { scope, ownerId, markdown } }),
  researchbotToggleMemory: (id: string, body: { enabled?: boolean; delete?: boolean }) =>
    request<{ ok: boolean }>(`/v1/researchbot/memories/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  researchbotRestoreMemorySnapshot: (id: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/memories/snapshots/${encodeURIComponent(id)}/restore`, { method: 'POST', body: {} }),
  researchbotSaveSchedule: (sc: Partial<DSSchedule> & { targetKind: 'bot' | 'group'; targetId: string; title: string; prompt: string }) =>
    request<{ schedule: DSSchedule }>('/v1/researchbot/schedules', { method: 'POST', body: sc }),
  researchbotDeleteSchedule: (id: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  researchbotSaveSecret: (name: string, value: string, delivery: 'env' | 'file' = 'env') =>
    request<{ ok: boolean }>('/v1/researchbot/secrets', { method: 'POST', body: { name, value, delivery } }),
  researchbotDeleteSecret: (name: string) =>
    request<{ ok: boolean }>(`/v1/researchbot/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  researchbotUsage: (days = 7, signal?: AbortSignal) =>
    request<DSUsageSummary>(`/v1/researchbot/usage?days=${days}`, { signal }),
  researchbotSavePrefs: (prefs: DSTeamPrefs) =>
    request<{ prefs: DSTeamPrefs }>('/v1/researchbot/prefs', { method: 'PUT', body: prefs }),
  researchbotListFiles: (ownerId: string, path = '.', signal?: AbortSignal) =>
    request<{ root: string; path: string; files: Array<{ name: string; relPath?: string; isDir: boolean; size: number }> }>(
      `/v1/researchbot/files?ownerId=${encodeURIComponent(ownerId)}&path=${encodeURIComponent(path)}`,
      { signal },
    ),
  researchbotReadFile: (ownerId: string, path: string, signal?: AbortSignal) =>
    request<{ path: string; content: string }>(
      `/v1/researchbot/files/read?ownerId=${encodeURIComponent(ownerId)}&path=${encodeURIComponent(path)}`,
      { signal },
    ),
  researchbotWriteFile: (ownerId: string, path: string, content: string) =>
    request<{ ok: boolean; path: string }>('/v1/researchbot/files/write', { method: 'POST', body: { ownerId, path, content } }),
  researchbotMkdir: (ownerId: string, path: string) =>
    request<{ ok: boolean; path: string }>('/v1/researchbot/files/mkdir', { method: 'POST', body: { ownerId, path } }),
  researchbotRenameFile: (ownerId: string, from: string, to: string) =>
    request<{ ok: boolean }>('/v1/researchbot/files/rename', { method: 'POST', body: { ownerId, from, to } }),
  researchbotDeleteFile: (ownerId: string, path: string) =>
    request<{ ok: boolean }>('/v1/researchbot/files/delete', { method: 'POST', body: { ownerId, path } }),
  researchbotSeedResearchTeam: () =>
    request<{ group: DSGroup; snapshot: DSRosterSnapshot }>('/v1/researchbot/presets/research-team', { method: 'POST', body: {} }),
  researchbotSkills: (signal?: AbortSignal) =>
    request<{ skills: import('@cbct/shared').DSInstalledSkill[] }>('/v1/researchbot/skills', { signal }),
  researchbotReadSkill: (id: string, file = 'SKILL.md', signal?: AbortSignal) =>
    request<{ skill: import('@cbct/shared').DSInstalledSkill; file: string; content: string }>(
      `/v1/researchbot/skills/read?id=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`,
      { signal },
    ),
  researchbotInstallSkillRepo: (repo: string) =>
    request<{ pack: string; installedCount: number; skills: import('@cbct/shared').DSInstalledSkill[] }>(
      '/v1/researchbot/skills/install',
      { method: 'POST', body: { repo } },
    ),
  researchbotToggleSkill: (id: string, patch: { enabled?: boolean; pinned?: boolean }) =>
    request<{ skills: import('@cbct/shared').DSInstalledSkill[] }>(
      '/v1/researchbot/skills/toggle',
      { method: 'POST', body: { id, ...patch } },
    ),
  researchbotUninstallSkillPack: (pack: string) =>
    request<{ skills: import('@cbct/shared').DSInstalledSkill[] }>(
      '/v1/researchbot/skills/uninstall',
      { method: 'POST', body: { pack } },
    ),
  researchbotAssignBotSkills: (botId: string, skillIds: string[]) =>
    request<{ bot: ResearchBot; snapshot: DSRosterSnapshot }>(
      '/v1/researchbot/skills/assign',
      { method: 'POST', body: { botId, skillIds } },
    ),
  researchbotToggleBotSkill: (botId: string, skillId: string, assigned: boolean) =>
    request<{ bot: ResearchBot; snapshot: DSRosterSnapshot }>(
      '/v1/researchbot/skills/assign',
      { method: 'POST', body: { botId, skillId, assigned } },
    ),
  researchbotAutoAssignSkills: () =>
    request<{ assignments: Record<string, string[]>; snapshot: DSRosterSnapshot }>(
      '/v1/researchbot/skills/auto-assign',
      { method: 'POST', body: {} },
    ),
  researchbotGitHubSkillsSearch: (
    params: { q?: string; category?: string; page?: number } = {},
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.category) sp.set('category', params.category);
    if (params.page) sp.set('page', String(params.page));
    const qs = sp.toString();
    return request<{
      category: string;
      total: number;
      hasGitHubToken: boolean;
      items: import('@cbct/shared').DSGitHubSkillRepo[];
      remoteNotice?: string;
    }>(`/v1/researchbot/skills/github/search${qs ? `?${qs}` : ''}`, { signal });
  },
  researchbotGitHubSkillsInspect: (repo: string) =>
    request<{
      repo: string;
      branch: string;
      description: string;
      stars: number;
      total?: number;
      skills: import('@cbct/shared').DSGitHubSkillPreview[];
      message?: string;
    }>('/v1/researchbot/skills/github/inspect', { method: 'POST', body: { repo } }),
  researchbotGitHubSkillsDownload: (payload: {
    repo: string;
    branch?: string;
    selectedPaths?: string[];
    autoAssign?: boolean;
  }) =>
    request<{
      ok: boolean;
      pack: string;
      repo: string;
      installedCount: number;
      skills: import('@cbct/shared').DSInstalledSkill[];
    }>('/v1/researchbot/skills/github/download', { method: 'POST', body: payload }),
  researchbotMcpMarket: (
    params: { q?: string; category?: string; source?: string; page?: number } = {},
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.category) sp.set('category', params.category);
    if (params.source) sp.set('source', params.source);
    if (params.page) sp.set('page', String(params.page));
    const qs = sp.toString();
    return request<{
      source: string;
      total: number;
      categories: Array<{ id: string; label: string }>;
      items: import('@cbct/shared').DSMcpMarketItem[];
      remoteNotice?: string;
    }>(`/v1/researchbot/mcp/market${qs ? `?${qs}` : ''}`, { signal });
  },
  researchbotMcpServers: (signal?: AbortSignal) =>
    request<{ servers: import('@cbct/shared').DSMcpServer[] }>('/v1/researchbot/mcp/servers', { signal }),
  researchbotSaveMcpServer: (payload: {
    id?: string;
    name: string;
    transport: 'stdio' | 'http';
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    enabled?: boolean;
  }) =>
    request<{
      ok: boolean;
      id: string;
      server?: import('@cbct/shared').DSMcpServer;
      servers: import('@cbct/shared').DSMcpServer[];
    }>('/v1/researchbot/mcp/servers', { method: 'POST', body: payload }),
  researchbotImportMcpJson: (mcpServers: Record<string, unknown>) =>
    request<{
      ok: boolean;
      importedIds: string[];
      servers: import('@cbct/shared').DSMcpServer[];
    }>('/v1/researchbot/mcp/servers', { method: 'POST', body: { mcpServers } }),
  researchbotToggleMcpServer: (id: string, enabled: boolean) =>
    request<{ ok: boolean; servers: import('@cbct/shared').DSMcpServer[] }>(
      `/v1/researchbot/mcp/servers/${encodeURIComponent(id)}/toggle`,
      { method: 'POST', body: { enabled } },
    ),
  researchbotSyncMcpServer: (id: string) =>
    request<{
      ok: boolean;
      elapsedMs: number;
      tools: import('@cbct/shared').DSMcpToolSpec[];
      server?: import('@cbct/shared').DSMcpServer;
      servers: import('@cbct/shared').DSMcpServer[];
      error?: string;
    }>(`/v1/researchbot/mcp/servers/${encodeURIComponent(id)}/sync`, { method: 'POST', body: {} }),
  researchbotCallMcpTool: (id: string, tool: string, argsObj: Record<string, unknown> = {}) =>
    request<{
      ok: boolean;
      isError: boolean;
      elapsedMs: number;
      content: string;
      raw: unknown;
    }>(`/v1/researchbot/mcp/servers/${encodeURIComponent(id)}/call`, {
      method: 'POST',
      body: { tool, arguments: argsObj },
    }),
  researchbotDeleteMcpServer: (id: string) =>
    request<{ ok: boolean; servers: import('@cbct/shared').DSMcpServer[] }>(
      `/v1/researchbot/mcp/servers/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  researchbotMcpServerResources: (id: string) =>
    request<{
      ok: boolean;
      serverId: string;
      name: string;
      resources: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
    }>(`/v1/researchbot/mcp/servers/${encodeURIComponent(id)}/resources`),
  researchbotMcpReadResource: (id: string, uri: string) =>
    request<{
      ok: boolean;
      serverId: string;
      uri: string;
      contents: unknown;
      raw: unknown;
    }>(`/v1/researchbot/mcp/servers/${encodeURIComponent(id)}/resources/read`, {
      method: 'POST',
      body: { uri },
    }),
  localMcpClientConfig: () =>
    request<{
      endpoint: string;
      protocolVersion: string;
      tools: Array<{ name: string; description: string }>;
      resources: Array<{ uri: string; name: string; description?: string }>;
      mcpServersConfig: Record<string, unknown>;
      vscodeConfig: Record<string, unknown>;
    }>('/v1/mcp/client-config'),
  researchbotAttentionQueue: (signal?: AbortSignal) =>
    request<{
      count: number;
      pendingApprovalCount: number;
      items: Array<{
        id: string;
        kind: 'approval' | 'ask_user' | 'wait' | 'error' | string;
        priority: number;
        ownerOnly: boolean;
        messageId?: string;
        widgetId?: string;
        waitId?: string;
        workId?: string;
        chatKind: DSChatKind;
        chatId: string;
        partId: string;
        chatLabel: string;
        senderId: string;
        senderName: string;
        title: string;
        summary: string;
        createdAt: string;
      }>;
    }>('/v1/researchbot/attention-queue', { signal }),
  researchbotSideQuestion: (body: {
    question: string;
    chatKind: DSChatKind;
    chatId: string;
    partId?: string;
    botId?: string;
    quotedText?: string;
    earlier?: Array<{ question: string; answer: string }>;
  }) =>
    request<{ ok: boolean; answer: string; elapsedMs: number; snapshotChars: number; persisted: boolean }>(
      '/v1/researchbot/side-question',
      { method: 'POST', body },
    ),
  researchbotCompactionStatus: (chatKind?: DSChatKind, chatId?: string, partId = 'main', signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (chatKind) qs.set('chatKind', chatKind);
    if (chatId) qs.set('chatId', chatId);
    if (partId) qs.set('partId', partId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<Record<string, unknown>>(`/v1/researchbot/compaction/status${suffix}`, { signal });
  },
  researchbotTriggerCompaction: (body: { chatKind: DSChatKind; chatId: string; partId?: string; reason?: string }) =>
    request<Record<string, unknown>>('/v1/researchbot/compaction/trigger', { method: 'POST', body }),
  researchbotMemoryReviewStatus: (signal?: AbortSignal) =>
    request<Record<string, unknown>>('/v1/researchbot/memory-review/status', { signal }),
  researchbotMemoryReviewRun: (body: { chatKind?: DSChatKind; chatId?: string; partId?: string; botId?: string }) =>
    request<Record<string, unknown>>('/v1/researchbot/memory-review/run', { method: 'POST', body }),
  researchbotAutomationStatus: (signal?: AbortSignal) =>
    request<Record<string, unknown>>('/v1/researchbot/automation/status', { signal }),
  researchbotToggleAutomation: (botId: string, allowAutomation: boolean) =>
    request<Record<string, unknown>>(`/v1/researchbot/bots/${encodeURIComponent(botId)}/automation`, {
      method: 'PUT',
      body: { allowAutomation },
    }),
  researchbotRecoveryStatus: (signal?: AbortSignal) =>
    request<Record<string, unknown>>('/v1/researchbot/recovery/status', { signal }),
  listExternalThemes: (signal?: AbortSignal) =>
    request<{
      themesDir: string;
      themes: Array<{ id: string; name: string; appearance: 'light' | 'dark'; colors: Record<string, string> }>;
    }>('/v1/themes', { signal }),
  // ---- Features #1-#12 Superpowers API ----
  referencesIndex: (key: string, signal?: AbortSignal) =>
    request<{
      documentKey: string;
      bibliography: Record<string, { num: string; text: string; page: number }>;
      figures: Array<{ kind: 'figure' | 'table'; num: string; label: string; caption: string; page: number; normBox?: [number, number, number, number] | null }>;
      equations: Array<{ num: string; latex: string; page: number; normBox?: [number, number, number, number] | null }>;
      sections: Array<{ num: string; title: string; page: number }>;
    }>(`/v1/documents/${encodeURIComponent(key)}/references-index`, { signal }),
  regionPreviewUrl: (key: string, page: number, box: [number, number, number, number], translated = false) => {
    const { apiBase, token } = bootstrap();
    const qs = new URLSearchParams({
      page: String(page),
      box: box.map((v) => v.toFixed(4)).join(','),
      translated: translated ? 'true' : 'false',
    });
    if (token) qs.set('token', token);
    return `${apiBase}/v1/documents/${encodeURIComponent(key)}/region-preview?${qs.toString()}`;
  },
  regionPreviewBlobUrl: async (key: string, page: number, box: [number, number, number, number], translated = false, signal?: AbortSignal) => {
    const qs = new URLSearchParams({
      page: String(page),
      box: box.map((v) => v.toFixed(4)).join(','),
      translated: translated ? 'true' : 'false',
    });
    const res = await authenticatedFetch(
      `/v1/documents/${encodeURIComponent(key)}/region-preview?${qs.toString()}`,
      { signal },
    );
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  },
  mathIndex: (key: string, signal?: AbortSignal) =>
    request<{
      documentKey: string;
      formulas: Array<{
        id: string;
        page: number;
        latex: string;
        display: boolean;
        normBox?: [number, number, number, number] | null;
        context: string;
        symbols: string[];
      }>;
      symbolOrigins: Record<string, { symbol: string; page: number; excerpt: string }>;
    }>(`/v1/documents/${encodeURIComponent(key)}/math-index`, { signal }),
  mathDerive: (key: string, body: { latex: string; page?: number; context?: string; symbolHints?: unknown[] }) =>
    request<{ ok: boolean; latex: string; derivation: string; model: string }>(
      `/v1/documents/${encodeURIComponent(key)}/math-derive`,
      { method: 'POST', body },
    ),
  evidenceMatrices: (signal?: AbortSignal) =>
    request<{
      matrices: Array<{
        id: string;
        name: string;
        columns: string[];
        rows: Array<{
          documentKey: string;
          title: string;
          year?: number | null;
          venue?: string;
          cells: Record<string, { value: string; page?: number | null; quote?: string }>;
        }>;
        updatedAt: string;
      }>;
    }>('/v1/evidence-matrix', { signal }),
  evidenceMatrixExtract: (body: {
    documentKeys?: string[];
    category?: string;
    columns?: string[];
    name?: string;
    matrixId?: string;
  }) =>
    request<{ ok: boolean; matrix: {
      id: string;
      name: string;
      columns: string[];
      rows: Array<{
        documentKey: string;
        title: string;
        year?: number | null;
        venue?: string;
        cells: Record<string, {
          value: string;
          page?: number | null;
          excerpt?: string | null;
          confidence?: string | null;
          quote?: string;
        }>;
      }>;
      updatedAt: string;
    } }>('/v1/evidence-matrix/extract', { method: 'POST', body }),
  evidenceMatrixDelete: (id: string) =>
    request<{ deleted: boolean }>(`/v1/evidence-matrix/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  evidenceMatrixExportLatex: (body: { matrixId: string; latexProjectId?: string; filePath?: string }) =>
    request<{ ok: boolean; latex: string; writtenPath?: string | null; includeSnippet?: string | null }>('/v1/evidence-matrix/export-latex', {
      method: 'POST',
      body,
    }),
  spotlightSearch: (q: string, limit = 30, sources?: string, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    if (sources) qs.set('sources', sources);
    return request<{
      query: string;
      counts: Record<string, number>;
      hits: Array<{
        kind: 'paper' | 'translation' | 'annotation' | 'memory' | 'mail' | 'latex';
        id: string;
        title: string;
        subtitle: string;
        snippet: string;
        score: number;
        documentKey?: string;
        page?: number;
        mailId?: string;
        projectId?: string;
        filePath?: string;
      }>;
    }>(`/v1/search/spotlight?${qs.toString()}`, { signal });
  },
  desktopSnipAnalyze: (body: { imageBase64: string; mode: 'formula' | 'chart' | 'error' | 'general'; prompt?: string; sendToLingshu?: boolean; botId?: string }) =>
    request<{ ok: boolean; mode: string; modeLabel: string; content: string; model: string; postedMessageId?: string | null }>(
      '/v1/desktop/snip-analyze',
      { method: 'POST', body },
    ),
  captureSmartUrl: (body: { url: string; action?: 'detect' | 'import_translate' | 'bookmark_github' }) =>
    request<Record<string, unknown>>('/v1/capture/smart-url', { method: 'POST', body }),
  paperToCode: (key: string, body: { action: 'discover' | 'audit' | 'scaffold'; repoFullName?: string; focus?: string }) =>
    request<{
      ok: boolean;
      inlineMentions?: string[];
      repositories?: Array<{ fullName: string; url: string; description: string; stars: number; language: string; official: boolean; source: string }>;
      repo?: string;
      inspectedFiles?: string[];
      auditReport?: string;
      savedDir?: string;
      files?: Array<{ name: string; content: string }>;
      model?: string;
    }>(`/v1/documents/${encodeURIComponent(key)}/paper-to-code`, { method: 'POST', body }),
  latexSimulateReview: (projectId: string, body: { file?: string; venue?: string }) =>
    request<{
      ok: boolean;
      projectId: string;
      file: string;
      venue: string;
      review: {
        metaSummary?: string;
        reviewers?: Array<{
          name: string;
          score: number;
          confidence: number;
          strengths: string[];
          issues: Array<{ line: number; severity: string; issue: string; suggestion: string }>;
        }>;
      };
      model: string;
    }>(`/v1/latex/projects/${encodeURIComponent(projectId)}/simulate-review`, { method: 'POST', body }),
  rebuttalGenerate: (body: { mailId?: string; reviewText?: string; venue?: string; paperTitle?: string }) =>
    request<{
      ok: boolean;
      supportingRefs: Array<{ key: string; title: string; authors: string; year: number; venue: string }>;
      rebuttal: {
        points?: Array<{ id: string; reviewer: string; severity: string; summary: string; strategy: string; responseEn: string; citedDocs?: string[] }>;
        fullRebuttalMarkdown?: string;
      };
      model: string;
    }>('/v1/rebuttal/generate', { method: 'POST', body }),
  workbenchWeeklyReport: (body: {
    days?: number;
    fromDate?: string;
    toDate?: string;
    groupId?: string;
    includeExperiments?: boolean;
    includeAnnotations?: boolean;
    title?: string;
    useAi?: boolean;
  }) =>
    request<{
      title: string;
      markdown: string;
      slides: Array<{ id: string; kind: string; title: string; subtitle?: string; bullets: string[] }>;
      slidesOutline?: unknown;
      mailDraft?: { subject: string; body: string };
      stats: {
        papers: number;
        annotations: number;
        experiments: number;
        completedTodos: number;
        activeTodos: number;
        totalSeconds?: number;
        paperCount?: number;
        annotationCount?: number;
        experimentRunCount?: number;
      };
      aiEnhanced: boolean;
      generatedAt: string;
    }>('/v1/workbench/weekly-report', { method: 'POST', body }),
  experimentLogsList: (params?: { project?: string; status?: string; server?: string; q?: string }) =>
    request<{
      ok: boolean;
      experiments: ExperimentLogItem[];
      stats: {
        total: number;
        completed: number;
        running: number;
        figures: number;
        projects: string[];
        servers?: Array<{ host: string; count: number }>;
      };
    }>(
      `/v1/workbench/experiment-logs${query({
        project: params?.project,
        status: params?.status,
        server: params?.server,
        q: params?.q,
      })}`,
    ),
  experimentLogsGet: (id: string) =>
    request<{ ok: boolean; experiment: ExperimentLogItem }>(
      `/v1/workbench/experiment-logs/${encodeURIComponent(id)}`,
    ),
  experimentLogsCreate: (body: Partial<ExperimentLogItem> & { title: string }) =>
    request<{ ok: boolean; experiment: ExperimentLogItem }>('/v1/workbench/experiment-logs', {
      method: 'POST',
      body,
    }),
  experimentLogsUpdate: (id: string, body: Partial<ExperimentLogItem>) =>
    request<{ ok: boolean; experiment: ExperimentLogItem }>(
      `/v1/workbench/experiment-logs/${encodeURIComponent(id)}`,
      { method: 'PUT', body },
    ),
  experimentLogsDelete: (id: string) =>
    request<{ ok: boolean; deleted: number }>(
      `/v1/workbench/experiment-logs/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  experimentLogsUploadAsset: (
    id: string,
    body: { fileName: string; dataUrl: string; caption?: string; category?: string },
  ) =>
    request<{ ok: boolean; figure: ExperimentFigure }>(
      `/v1/workbench/experiment-logs/${encodeURIComponent(id)}/assets`,
      { method: 'POST', body },
    ),
  experimentLogsSyncSsh: (body?: {
    target?: string;
    host?: string;
    user?: string;
    port?: number;
    remoteDir?: string;
    remoteDirs?: string[];
    keyPath?: string;
  }) =>
    request<{
      ok: boolean;
      host: string;
      remoteDir: string;
      scannedProjects: number;
      created: number;
      updated: number;
      syncedImages: number;
      warnings?: string[];
      syncedAt: string;
    }>('/v1/workbench/experiment-logs/sync-ssh', { method: 'POST', body: body ?? {} }),
  automationRulesGet: (signal?: AbortSignal) =>
    request<{
      rules: Array<{
        id: string;
        name: string;
        enabled: boolean;
        trigger: 'on_import_pdf' | 'on_translate_done' | 'manual';
        matchKeywords: string[];
        actions: string[];
        targetShelf: string;
        description: string;
      }>;
      logs: Array<{
        id: string;
        ruleId: string;
        ruleName: string;
        trigger: string;
        documentKey: string;
        documentTitle: string;
        actionsRun: string[];
        status: string;
        detail: string;
        createdAt: string;
      }>;
    }>('/v1/automation/rules', { signal }),
  automationRulesPut: (rules: unknown[]) =>
    request<{ ok: boolean; rules: unknown[] }>('/v1/automation/rules', { method: 'PUT', body: { rules } }),
  automationRulesRun: (body: { documentKey: string; ruleId?: string; trigger?: string }) =>
    request<{ ok: boolean; executed: unknown[] }>('/v1/automation/rules/run', { method: 'POST', body }),
  webhooksGet: (signal?: AbortSignal) =>
    request<{
      webhooks: Array<{ id: string; name: string; kind: 'feishu' | 'wecom' | 'bark' | 'custom'; url: string; enabled: boolean; remindDays: number[] }>;
      icsUrl: string;
    }>('/v1/notifications/webhooks', { signal }),
  webhooksPut: (webhooks: unknown[]) =>
    request<{ ok: boolean; webhooks: unknown[] }>('/v1/notifications/webhooks', { method: 'PUT', body: { webhooks } }),
  webhooksTest: (hook: { id: string; name: string; kind: string; url: string; enabled: boolean; remindDays: number[] }) =>
    request<{ ok: boolean; message: string }>('/v1/notifications/webhooks/test', { method: 'POST', body: hook }),
  localModelsProbe: (signal?: AbortSignal) =>
    request<{
      anyOnline: boolean;
      engines: Array<{ id: string; label: string; baseUrl: string; online: boolean; modelCount: number; models: Array<{ id: string; engine: string; baseUrl: string; sizeGb: number; quantization: string; parameterSize: string }> }>;
      models: Array<{ id: string; engine: string; baseUrl: string; sizeGb: number; quantization: string; parameterSize: string }>;
    }>('/v1/ai/local-models/probe', { signal }),
  offlineModeGet: (signal?: AbortSignal) =>
    request<{ enabled: boolean; engine: string; baseUrl: string; model: string; allowCloudFallback: boolean }>(
      '/v1/ai/offline-mode',
      { signal },
    ),
  offlineModePut: (cfg: { enabled: boolean; engine: string; baseUrl: string; model: string; allowCloudFallback: boolean }) =>
    request<{ ok: boolean; config: typeof cfg }>('/v1/ai/offline-mode', { method: 'PUT', body: cfg }),
  getCuaStatus: (signal?: AbortSignal) =>
    request<CuaStatus>('/v1/cua/status', { signal }),
  installCuaDriver: () =>
    request<{ ok: boolean; version?: string; message?: string; error?: string }>('/v1/cua/install', { method: 'POST' }),
  listCuaWindows: (signal?: AbortSignal) =>
    request<CuaWindowsResponse>('/v1/cua/windows', { signal }),
  captureCuaResearch: (body?: {
    pid?: number;
    windowId?: number;
    query?: string;
    includeScreenshot?: boolean;
    maxElements?: number;
  }) =>
    request<CuaCaptureResponse>('/v1/cua/capture-research', {
      method: 'POST',
      body: JSON.stringify(body ?? { includeScreenshot: true }),
    }),
  getRuntimeSelfCheck: (signal?: AbortSignal) =>
    request<RuntimeSelfCheckSnapshot>('/v1/runtime/selfcheck', { signal }),
  recheckRuntimeSelfCheck: () =>
    request<RuntimeSelfCheckSnapshot>('/v1/runtime/selfcheck/recheck', { method: 'POST' }),
  repairRuntimeSelfCheck: () =>
    request<RuntimeSelfCheckSnapshot>('/v1/runtime/selfcheck/repair', { method: 'POST' }),
  openLocalDocuments: (body: { path?: string; paths?: string[] }) =>
    request<{
      ok: boolean;
      documents: import('@cbct/shared').DocumentSummary[];
      primaryId: string;
      primaryKey: string;
      errors?: Array<{ path: string; error: string }>;
    }>('/v1/documents/open-local', { method: 'POST', body }),
  createMarkdownDocument: (body: {
    title?: string;
    content?: string;
    savePath?: string;
    category?: string;
  } = {}) =>
    request<{
      ok: boolean;
      document: import('@cbct/shared').DocumentSummary;
      sections?: Array<{ index: number; href: string; title: string }>;
    }>('/v1/documents/markdown/new', { method: 'POST', body }),
  getMarkdownDocument: (key: string, signal?: AbortSignal) =>
    request<{
      ok: boolean;
      id: string;
      key: string;
      title: string;
      format: string;
      content: string;
      sourcePath?: string | null;
      loadedFromSource?: boolean;
      updatedAt: string;
    }>(`/v1/documents/${encodeURIComponent(key)}/markdown`, { signal }),
  saveMarkdownDocument: (
    key: string,
    body: {
      content: string;
      title?: string;
      saveAsPath?: string;
      syncSourcePath?: boolean;
      syncHeadingTitle?: boolean;
    },
  ) =>
    request<{
      ok: boolean;
      id: string;
      key: string;
      title: string;
      sourcePath?: string | null;
      savedToSourcePath: boolean;
      warning?: string | null;
      updatedAt: string;
      sections?: Array<{ index: number; href: string; title: string }>;
    }>(`/v1/documents/${encodeURIComponent(key)}/markdown`, { method: 'PUT', body }),
  exportMarkdownAsPdf: async (
    key: string,
    body: { content?: string; title?: string; saveAsPath?: string } = {},
  ): Promise<{ savedPath?: string; downloaded?: boolean }> => {
    if (body.saveAsPath) {
      const res = await request<{ ok: boolean; savedPath: string; bytes: number }>(
        `/v1/documents/${encodeURIComponent(key)}/markdown/export-pdf`,
        { method: 'POST', body },
      );
      return { savedPath: res.savedPath };
    }
    const { apiBase, token } = bootstrap();
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await processingFetch(
      `${apiBase}/v1/documents/${encodeURIComponent(key)}/markdown/export-pdf`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        credentials: 'omit',
      },
    );
    if (!response.ok) {
      const text = await response.text();
      throw new ApiError(text || `HTTP ${response.status}`, response.status);
    }
    const blob = await response.blob();
    const safeName = (body.title || key || 'markdown').replace(/[\\/:*?"<>|]+/g, '_');
    downloadBlob(blob, `${safeName}.pdf`);
    return { downloaded: true };
  },
  getPdfEditInfo: (key: string, signal?: AbortSignal) =>
    request<{
      ok: boolean;
      id: string;
      key: string;
      documentTitle: string;
      sourcePath?: string | null;
      info: {
        pageCount: number;
        pages: Array<{ page: number; width: number; height: number; rotation: number }>;
        title: string;
        author: string;
        subject: string;
        keywords: string;
      };
    }>(`/v1/documents/${encodeURIComponent(key)}/pdf-info`, { signal }),
  editPdfDocument: (
    key: string,
    body: {
      operations: {
        pagePlan?: Array<{
          kind: 'existing' | 'blank';
          sourcePage: number;
          rotateDelta: number;
          width?: number;
          height?: number;
        }>;
        textBoxes?: Array<{
          page: number;
          rect: [number, number, number, number];
          text: string;
          whiteout: boolean;
          bgColor?: [number, number, number];
          textColor?: [number, number, number];
          role?: string;
          align?: string;
        }>;
        markups?: Array<{
          page: number;
          rect: [number, number, number, number];
          kind: 'highlight' | 'box' | 'whiteout';
          color?: [number, number, number];
          opacity?: number;
          strokeWidth?: number;
        }>;
        metadata?: {
          title?: string;
          author?: string;
          subject?: string;
          keywords?: string;
        };
      };
      saveAsCopy?: boolean;
      copyTitle?: string;
      exportOnly?: boolean;
      saveAsPath?: string;
      syncSourcePath?: boolean;
    },
  ) =>
    request<{
      ok: boolean;
      mode: 'in_place' | 'copy' | 'export_only';
      document?: import('@cbct/shared').DocumentSummary;
      sourcePath?: string | null;
      savedToSourcePath?: boolean;
      savedPath?: string | null;
      warning?: string | null;
      updatedAt?: string;
      report: {
        pageCount: number;
        textBoxesApplied: number;
        markupsApplied: number;
        metadataUpdated: boolean;
        bytes: number;
      };
    }>(`/v1/documents/${encodeURIComponent(key)}/pdf-edit`, { method: 'POST', body }),
  researchbotSubscribe: async (
    onEvent: (event: DSSSEEvent) => void,
    signal: AbortSignal,
    cursor?: { after?: number; boot?: string },
  ): Promise<void> => {
    const { apiBase, token } = bootstrap();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const params = new URLSearchParams();
    if (cursor && typeof cursor.after === 'number' && cursor.after >= 0) params.set('after', String(cursor.after));
    if (cursor?.boot) params.set('boot', cursor.boot);
    const qs = params.toString();
    const response = await processingFetch(`${apiBase}/v1/researchbot/events${qs ? `?${qs}` : ''}`, {
      method: 'GET', headers, signal, credentials: 'omit',
    });
    if (!response.ok || !response.body) throw new ApiError(`SSE HTTP ${response.status}`, response.status);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const processLine = (raw: string) => {
      const line = raw.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      try { onEvent(JSON.parse(payload) as DSSSEEvent); } catch { /* ignore */ }
    };
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const raw of lines) processLine(raw);
      }
      if (!signal.aborted) {
        const tail = buffer + decoder.decode();
        if (tail) {
          for (const raw of tail.split('\n')) processLine(raw);
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
      reader.releaseLock();
    }
  },
};
