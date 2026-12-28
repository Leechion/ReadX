/**
 * v2 前后端共享契约。
 *
 * 这里每个字段的命名都必须与 Go 侧的 JSON tag 完全一致（internal/httpapi/server.go）；
 * 改名属于破坏性变更，需要同步改 Go、web、desktop 三处。
 */

/** server 打印到 stdout 的就绪行前缀，desktop 壳按它解析。 */
export const READY_PREFIX = 'CBCT_V2_READY ';

export * from './text.js';
export * from './annotate.js';
export * from './browserBackup.js';

/** dev 模式下 server 写出的就绪文件，Vite proxy 靠它注入本地 token。 */
export const DEV_INFO_FILE = 'apps/server/dev-info.json';

export type DocumentStatus = 'queue' | 'reading' | 'done' | 'archive';

/** 后端状态值可能先于前端枚举演进（S1 之后会加分类），因此运行时按 string 收，展示时兜底。 */
export type WireStatus = DocumentStatus | (string & {});

export type DocumentFormat = 'pdf' | 'epub' | 'txt' | 'md' | 'docx' | 'fb2' | 'mobi';

/** 章节型格式在服务器解析为 document_sections，由章节阅读器展示；PDF 走行级 OCR 排版。 */
const SECTION_FORMATS = new Set<string>(['epub', 'txt', 'md', 'docx', 'fb2', 'mobi']);

export function isSectionFormat(format?: string): boolean {
  return format !== undefined && SECTION_FORMATS.has(format);
}

/** 章节格式原文件的下载后缀与 MIME；与服务端 sectionFileMimes 保持一致。 */
const SECTION_DOWNLOADS: Record<string, { suffix: string; mime: string }> = {
  epub: { suffix: '.epub', mime: 'application/epub+zip' },
  txt: { suffix: '.txt', mime: 'text/plain;charset=utf-8' },
  md: { suffix: '.md', mime: 'text/markdown;charset=utf-8' },
  docx: { suffix: '.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  fb2: { suffix: '.fb2', mime: 'text/xml;charset=utf-8' },
  mobi: { suffix: '.mobi', mime: 'application/x-mobipocket-ebook' },
};

export function sectionDownloadInfo(format: string): { suffix: string; mime: string } | null {
  return SECTION_DOWNLOADS[format] ?? null;
}

/** 由文件名推断导入格式；未知扩展名按 PDF 处理（服务端会再按内容嗅探兜底）。 */
export function inferDocumentFormat(name: string): DocumentFormat {
  const lower = name.toLowerCase();
  if (/\.epub$/i.test(lower)) return 'epub';
  if (/\.md$|\.markdown$|\.mdown$|\.mkd$/i.test(lower)) return 'md';
  if (/\.txt$/i.test(lower)) return 'txt';
  if (/\.docx$/i.test(lower)) return 'docx';
  if (/\.fb2$/i.test(lower)) return 'fb2';
  if (/\.mobi$|\.azw3?$/i.test(lower)) return 'mobi';
  return 'pdf';
}

export function formatBadgeLabel(format?: string): string {
  return (format || 'pdf').toUpperCase();
}

export interface DocumentSummary {
  format?: DocumentFormat;
  hasPdf?: boolean;
  id: string;
  key: string;
  title: string;
  translatedTitle?: string;
  authors: string[];
  year: number | null;
  venue: string;
  doi: string;
  url: string;
  status: WireStatus;
  paperMemoryStatus?: string;
  paperMemoryMessage?: string;
  pdfPath: string;
  sourcePath?: string;
  addedAt: string;
  updatedAt: string;
}

export interface DocumentsResponse {
  documents: DocumentSummary[];
  total: number;
}

export interface MetaResponse {
  app: string;
  version: string;
  dataRoot: string;
  dbPath: string;
  schemaVersion: number;
  startedAt: string;
  documentsTotal: number;
}

export interface HealthResponse {
  ok: boolean;
  schemaVersion: number;
}

export interface ApiFailure {
  error: string;
}

/** Electron preload 经 contextBridge 注入；纯浏览器 dev 模式下不存在，此时走 Vite proxy。 */
export interface BootstrapInfo {
  apiBase: string;
  token: string;
  getApiBase?: () => string;
  getToken?: () => string;
}

export function isApiFailure(value: unknown): value is ApiFailure {
  return typeof value === 'object' && value !== null && typeof (value as ApiFailure).error === 'string';
}

export function statusLabel(status: WireStatus): string {
  switch (status) {
    case 'queue':
      return '待读';
    case 'reading':
      return '在读';
    case 'done':
      return '已精读';
    case 'archive':
      return '归档';
    default:
      return String(status);
  }
}

/** 就绪信息的线上格式（Go: cmd/server/main.go emitReady）。 */
export interface ReadyInfo {
  port: number;
  host: string;
  token: string;
  dataRoot: string;
  dbPath: string;
  pid: number;
}

export interface PageSummary {
  page: number;
  chars: number;
  hash: string;
  updatedAt: string;
}

export interface PageText {
  page: number;
  text: string;
  chars: number;
  hash: string;
  updatedAt: string;
}

export interface PageListResponse {
  key: string;
  pages: PageSummary[];
  total: number;
}

/** 详情：documents 表的一行 + 逐页索引 + 已存精读产物（未解析时为 null）。 */
export interface DocumentDetail {
  sections?: { index: number; href: string; title: string }[];
  document: DocumentSummary;
  pages: PageSummary[];
  reading: Record<string, unknown> | null;
  hasPdf: boolean;
  hasText: boolean;
  fromOcr: boolean;
}

/** 一次「旧 JSON → SQLite」导入的结果。 */
export interface ImportReport {
  documentsAdded: number;
  documentsUpdated: number;
  documentsUnchanged: number;
  pagesImported: number;
  pagesUnchanged: number;
  textCaches: number;
  readingsImported: number;
  backupDir?: string;
  warnings: string[];
  startedAt: string;
  finishedAt: string;
}

export interface DesktopFileEditorBridge {
  openDialog(opts?: { multiple?: boolean; filter?: 'all' | 'md' | 'pdf' }): Promise<string[] | null>;
  saveDialog(opts?: { defaultName?: string; format?: 'md' | 'pdf' | 'txt'; directory?: string }): Promise<string | null>;
  registerAssociations(): Promise<{ ok: boolean; platform?: string; message?: string } | null>;
}

declare global {
  interface Window {
    __CBCT_V2__?: BootstrapInfo;
    __READX_DESKTOP_UPDATES__?: DesktopUpdateBridge;
    __READX_SYNC__?: DesktopSyncBridge;
    __READX_TRANSLATE_PACK__?: DesktopTranslatePackBridge;
    __READX_BACKUP__?: DesktopBackupBridge;
    __READX_CAPTURE__?: { enable(): Promise<boolean> };
    __READX_LAUNCHER__?: DesktopLauncherBridge;
    __READX_PET__?: DesktopPetBridge;
    __READX_FILE_EDITOR__?: DesktopFileEditorBridge;
  }
}

export interface DesktopUpdateStatus {
  state: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'error' | 'unsupported' | 'unavailable';
  currentVersion?: string;
  version?: string;
  releaseNotes?: string;
  percent?: number;
  message?: string;
  operation?: 'check' | 'download' | 'install';
  installMode?: 'manual-dmg';
}

export interface DesktopUpdateBridge {
  getStatus(): Promise<DesktopUpdateStatus>;
  check(): Promise<DesktopUpdateStatus>;
  download(): Promise<DesktopUpdateStatus>;
  install(): Promise<DesktopUpdateStatus>;
  onStatus(callback: (status: DesktopUpdateStatus) => void): () => void;
}

export interface DesktopSyncBridge {
  chooseFolder(): Promise<string | null>;
  getNutstorePassword(): Promise<string>;
  setNutstorePassword(password: string): Promise<void>;
}

export interface TranslatePackStatus {
  installed: boolean;
  version: string | null;
  root: string | null;
  bundledWithApp: boolean;
  restarted?: boolean;
}

export interface DesktopTranslatePackBridge {
  getStatus(): Promise<TranslatePackStatus>;
  install(): Promise<TranslatePackStatus>;
  installFromFile(): Promise<TranslatePackStatus>;
  onStatus(callback: (status: TranslatePackStatus) => void): () => void;
  onProgress(callback: (percent: number) => void): () => void;
}

export interface DesktopBackupBridge {
  prepare(action: 'create' | 'restore'): Promise<boolean>;
  cancel(): Promise<void>;
  run(action: 'create' | 'restore', browserState: string): Promise<boolean>;
  pendingBrowserState(): Promise<string | null>;
  acknowledgeBrowserState(): Promise<void>;
  pendingOriginMigration?(): Promise<string | null>;
  acknowledgeOriginMigration?(): Promise<void>;
}

export type LauncherWorkspace = 'library' | 'research' | 'presentation' | 'latex' | 'slack';
export interface LauncherTarget { workspace: LauncherWorkspace; id?: string }
export type LauncherOpenRequest = LauncherTarget & { nonce: number };
export interface LauncherProject { id: string; title: string; subtitle?: string }
export interface LauncherGroup {
  workspace: LauncherWorkspace;
  projects: LauncherProject[];
  error?: string;
}
export interface LauncherCatalog { current: LauncherWorkspace; groups: LauncherGroup[] }
export type LauncherEvent =
  | { type: 'show'; catalog: LauncherCatalog; x: number; y: number }
  | { type: 'catalog'; catalog: LauncherCatalog }
  | { type: 'pointer'; x: number; y: number }
  | { type: 'release'; x: number; y: number }
  | { type: 'hide' }
  | { type: 'wheel'; delta: number };
export interface DesktopLauncherBridge {
  ready(): void;
  publish(catalog: LauncherCatalog): void;
  activate(target: LauncherTarget): void;
  dismiss(): void;
  getEnabled?(): Promise<boolean>;
  setEnabled?(enabled: boolean): Promise<boolean>;
  onEvent(callback: (event: LauncherEvent) => void): () => void;
  onRequestCatalog(callback: () => void): () => void;
  onNavigate(callback: (target: LauncherTarget) => void): () => void;
}

export type PetSkinId = 'kuro' | 'mochi' | 'ggbond' | 'naiwa';
export type PetAccessory = 'bowtie' | 'fruitcap' | 'gradcap' | 'glasses' | 'scarf' | 'none';
export type PetMood =
  | 'idle'
  | 'working'
  | 'thinking'
  | 'waiting'
  | 'done'
  | 'error'
  | 'sleeping'
  | 'petted'
  | 'angry'
  | 'drink';
export type PetPeekEdge = 'none' | 'left' | 'right';
export type PetActionCommand =
  | 'pet'
  | 'nap'
  | 'wake'
  | 'briefing'
  | 'clipboard_import'
  | 'drink_reminder';

export interface PetSettings {
  enabled: boolean;
  skin: PetSkinId;
  clickThrough: boolean;
  scale: number;
  opacity?: number;
  accessory?: PetAccessory;
  soundEnabled?: boolean;
  waterReminderMin?: number;
  x: number | null;
  y: number | null;
  peekEdge?: PetPeekEdge;
  showKeymap?: boolean;
}

export interface PetRecentDoc {
  id: string;
  key: string;
  title: string;
  status: string;
}

export interface PetAppState {
  theme?: 'light' | 'dark' | 'paper';
  skin?: 'none' | 'naiwa' | 'ggbond';
  focusRunning?: boolean;
  focusClock?: string;
  voicePlaying?: boolean;
  workspaceMode?: 'research' | 'slack';
  recentDocs?: PetRecentDoc[];
}

export interface PetKeyEventPayload {
  code?: number;
  keyId?: string;
  label?: string;
  hand?: 'left' | 'right';
  row?: number;
  col?: number;
  mods?: string[];
}

export type PetHostEvent =
  | { type: 'settings'; settings: PetSettings }
  | { type: 'pointer'; x: number; y: number; inside: boolean; altHeld: boolean }
  | { type: 'dragEnded'; x: number; y: number; peekEdge: PetPeekEdge }
  | ({ type: 'keyPulse' } & PetKeyEventPayload)
  | { type: 'keyRelease'; code: number; keyId?: string }
  | { type: 'alt'; held: boolean }
  | { type: 'appState'; state: PetAppState }
  | { type: 'action'; action: PetActionCommand };

export type PetNavigateTarget =
  | { kind: 'document'; key?: string; id?: string }
  | { kind: 'screen'; screen: 'library' | 'research' | 'presentation' | 'latex' | 'compare' | 'calendar' | 'reproduction' }
  | { kind: 'mode'; mode: 'research' | 'slack' }
  | { kind: 'focus'; action: 'start25' | 'start45' | 'toggle' | 'stop' }
  | { kind: 'import' }
  | { kind: 'launcher' };

export interface DesktopPetBridge {
  ready(): void;
  getSettings(): Promise<PetSettings>;
  updateSettings(patch: Partial<PetSettings>): Promise<PetSettings>;
  moveTo(x: number, y: number): Promise<{ x: number; y: number; peekEdge: PetPeekEdge }>;
  beginDrag(): Promise<{ x: number; y: number; peekEdge: PetPeekEdge }>;
  stepDrag(): Promise<{ x: number; y: number; peekEdge: PetPeekEdge }>;
  endDrag(): Promise<{ x: number; y: number; peekEdge: PetPeekEdge }>;
  setInteractive(interactive: boolean): void;
  showContextMenu(): void;
  readClipboard(): Promise<string>;
  navigateMain(target: PetNavigateTarget): void;
  notifyLibraryUpdated(): void;
  publishAppState(state: PetAppState): void;
  onHostEvent(callback: (event: PetHostEvent) => void): () => void;
  onNavigateMain(callback: (target: PetNavigateTarget) => void): () => void;
  onLibraryUpdated(callback: () => void): () => void;
  onSettingsChanged(callback: (settings: PetSettings) => void): () => void;
}

export * from './pdfLayout.js';

export * from './outline.js';

export * from './latex.js';

export * from './game2048.js';

export * from './petKeymap.js';

export * from './autoresearch.js';

export * from './researchbot.js';
