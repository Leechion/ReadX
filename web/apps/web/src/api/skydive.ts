import { request } from './client';
import {
  agentMode,
  isPreviewDataUrl,
  isScreenText,
  isTarget,
  type Mode,
  type OverlayMode,
  type SteerState,
} from '../components/skydive/openskydive-core/protocol';

export { agentMode, isPreviewDataUrl, isScreenText, isTarget };
export type { Mode, OverlayMode, SteerState };

export type SkydiveMode = OverlayMode;

export type SkydiveCompanionState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'paused'
  | 'error'
  | 'done';

export interface SkydiveStepItem {
  n: number;
  title: string;
  dry: boolean;
  at: string;
}

export interface SkydiveGuideMark {
  n: number;
  total: number;
  title: string;
  shape: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
}

export interface SkydiveConfirmRequest {
  id: string;
  question: string;
  allow: string;
  preview?: string | null;
  screenText?: string[];
  target?: string | null;
  whole?: boolean;
}

export interface SkydiveSessionSnapshot {
  id: string;
  active: boolean;
  phase:
    | 'idle'
    | 'thinking'
    | 'working'
    | 'guiding'
    | 'paused'
    | 'confirm'
    | 'done'
    | 'failed'
    | 'stopped'
    | string;
  companionState: SkydiveCompanionState;
  goal: string;
  mode: SkydiveMode;
  privateApp?: string | null;
  taskModel?: string | null;
  isLiveBrain?: boolean;
  stepCount: number;
  steps: SkydiveStepItem[];
  guides: SkydiveGuideMark[];
  pendingConfirm?: SkydiveConfirmRequest | null;
  resumable?: boolean;
  steerState?: SteerState | null;
  message: string;
  warning?: string | null;
  error?: string | null;
  detail?: string | null;
  summary?: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface SkydiveAppEntry {
  name: string;
  pid: number;
  title: string;
}

export interface SkydiveCheckItem {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface SkydiveStatusResponse {
  engine: string;
  version: string;
  protocol: string;
  platform: string;
  ready: boolean;
  bridgeReady: boolean;
  bridgeAlive: boolean;
  aiReady: boolean;
  activeModel: string;
  activeProvider: string;
  modes: SkydiveMode[];
  defaultMode: SkydiveMode;
  sttModel?: string;
  sttReady?: boolean;
  screenStreamReady?: boolean;
  runningApps: SkydiveAppEntry[];
  appNotesCount: number;
  historyCount: number;
  checks: SkydiveCheckItem[];
}

export interface SkydiveDoctorResponse {
  ok?: boolean;
  ready?: boolean;
  bridgeReady?: boolean;
  bridgeAlive?: boolean;
  aiReady?: boolean;
  activeModel?: string;
  activeProvider?: string;
  pingMs?: number | null;
  detail?: string | null;
  checks?: SkydiveCheckItem[];
}

export interface SkydiveNoteEntry {
  app: string;
  notes: string[];
}

export interface SkydiveHistoryItem {
  id: string;
  goal: string;
  mode: SkydiveMode;
  privateApp?: string | null;
  phase: string;
  summary?: string | null;
  error?: string | null;
  stepCount?: number;
  steps?: number;
  durationMs?: number | null;
  startedAt: string;
  finishedAt?: string;
}

export interface SkydiveSttStatusResponse {
  engine: 'local-whisper' | 'browser-fallback' | string;
  model: string;
  installed: boolean;
  ready: boolean;
  loaded: boolean;
  loading: boolean;
  loadMs?: number | null;
  modelDir?: string | null;
  pythonPath?: string | null;
  error?: string | null;
}

export interface SkydiveSttTranscribeResponse {
  ok: boolean;
  text: string;
  model: string;
  elapsedMs: number;
  error?: string | null;
}

export interface SkydiveActiveSessionQuery {
  sinceRev?: number;
  lite?: boolean;
}

export interface SkydiveActiveSessionResponse {
  session?: SkydiveSessionSnapshot | null;
  unchanged?: boolean;
  rev?: number;
}

export interface SkydiveDesktopBridge {
  ready: () => void;
  openHud: (opts?: { minimizeMain?: boolean; focusHud?: boolean; handoffVoice?: boolean }) => void;
  closeHud: () => void;
  resizeHud: (width: number, height: number) => void;
  minimizeMain: () => void;
  focusMain: (opts?: { closeHud?: boolean }) => void;
}

export function getSkydiveBridge(): SkydiveDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __READX_SKYDIVE__?: SkydiveDesktopBridge }).__READX_SKYDIVE__ ?? null;
}

export const skydiveApi = {
  status: () => request<SkydiveStatusResponse>('/v1/skydive/status'),
  doctor: (ping?: boolean) => {
    const qs = typeof ping === 'boolean' ? `?ping=${ping ? 'true' : 'false'}` : '';
    return request<SkydiveDoctorResponse>(`/v1/skydive/doctor${qs}`);
  },
  apps: () => request<{ apps: SkydiveAppEntry[] }>('/v1/skydive/apps'),
  startSession: (body: {
    goal: string;
    mode?: SkydiveMode;
    privateApp?: string | null;
    useDemo?: boolean;
    confirmationsEnabled?: boolean;
    language?: string;
  }) =>
    request<SkydiveSessionSnapshot>('/v1/skydive/sessions/start', {
      method: 'POST',
      body,
    }),
  activeSession: (opts?: SkydiveActiveSessionQuery) => {
    const params = new URLSearchParams();
    if (typeof opts?.sinceRev === 'number') params.set('sinceRev', String(opts.sinceRev));
    if (opts?.lite) params.set('lite', 'true');
    const qs = params.toString();
    return request<SkydiveActiveSessionResponse>(
      qs ? `/v1/skydive/sessions/active?${qs}` : '/v1/skydive/sessions/active',
    );
  },
  followUp: (id: string, body: { text: string; steer?: boolean }) =>
    request<{ ok: boolean; steerState?: SteerState | null; session?: SkydiveSessionSnapshot | null }>(
      `/v1/skydive/sessions/${encodeURIComponent(id)}/follow-up`,
      {
        method: 'POST',
        body,
      },
    ),
  pauseSession: (id = 'active') =>
    request<{ ok: boolean }>(`/v1/skydive/sessions/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
    }),
  resumeSession: (id = 'active') =>
    request<{ ok: boolean }>(`/v1/skydive/sessions/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
    }),
  confirmSession: (id: string, approve: boolean, confirmId?: string) =>
    request<{ ok: boolean; approved: boolean }>(
      `/v1/skydive/sessions/${encodeURIComponent(id)}/confirm`,
      {
        method: 'POST',
        body: confirmId !== undefined ? { approve, id: confirmId } : { approve },
      },
    ),
  stopSession: (id = 'active') =>
    request<{ ok: boolean }>(`/v1/skydive/sessions/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),
  notes: () => request<{ notes: SkydiveNoteEntry[] }>('/v1/skydive/notes'),
  addNote: (app: string, note: string) =>
    request<{ ok: boolean; notes: SkydiveNoteEntry[] }>('/v1/skydive/notes', {
      method: 'POST',
      body: { app, note },
    }),
  deleteNote: (app: string, index?: number) =>
    request<{ ok: boolean; notes: SkydiveNoteEntry[] }>('/v1/skydive/notes', {
      method: 'DELETE',
      body: { app, index },
    }),
  history: () => request<{ history: SkydiveHistoryItem[] }>('/v1/skydive/history'),
  clearHistory: () => request<{ ok: boolean }>('/v1/skydive/history', { method: 'DELETE' }),
  openSettings: (target: 'privacy' | 'microphone' | 'accessibility' | 'screen' = 'privacy') =>
    request<{ ok: boolean }>('/v1/skydive/open-settings', {
      method: 'POST',
      body: { target },
    }),
  sttStatus: () => request<SkydiveSttStatusResponse>('/v1/skydive/stt/status'),
  sttTranscribe: (body: { pcmBase64: string; sampleRate?: number; language?: string }) =>
    request<SkydiveSttTranscribeResponse>('/v1/skydive/stt', {
      method: 'POST',
      body,
    }),
};
