import { request } from './client';

export type SkydiveMode = 'drive' | 'confirm' | 'guide' | 'dry-run';
export type SkydiveRisk = 'low' | 'medium' | 'high';
export type SkydiveStepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'simulated' | 'waiting_confirm';

export interface SkydiveStep {
  id: string;
  action:
    | 'click'
    | 'double_click'
    | 'triple_click'
    | 'right_click'
    | 'middle_click'
    | 'drag'
    | 'move'
    | 'type'
    | 'press'
    | 'scroll'
    | 'open_app'
    | 'open_url'
    | 'click_element'
    | 'bash'
    | 'clipboard_read'
    | 'clipboard_write'
    | 'cursor_position'
    | 'screenshot'
    | 'wait'
    | 'say'
    | string;
  toolName?: string | null;
  x?: number | null;
  y?: number | null;
  toX?: number | null;
  toY?: number | null;
  elementId?: number | null;
  text?: string | null;
  command?: string | null;
  submit?: boolean | null;
  keys?: string | null;
  delta?: number | null;
  scrollDirection?: string | null;
  app?: string | null;
  url?: string | null;
  ms?: number | null;
  reason: string;
  risk: SkydiveRisk;
  needsConfirm: boolean;
  source: 'instant' | 'demo' | 'model' | 'computer-use' | string;
}

export interface SkydiveTimings {
  captureMs: number;
  inferMs: number;
  totalMs: number;
}

export interface SkydiveStatus {
  platform: 'macos' | 'windows' | 'linux' | string;
  defaultMode: SkydiveMode;
  computerUseProtocol?: string;
  capabilities?: string[];
  screenWidth: number;
  screenHeight: number;
  cursorPosition?: [number, number];
  frontApp?: string;
  accessibilityOk: boolean;
  accessibilityMessage: string;
  modelReady: boolean;
  provider: string;
  model: string;
  nativeEngine?: string;
  instantCommands: string[];
}

export interface SessionLogEntry {
  id: string;
  turn: number;
  step: SkydiveStep;
  status: SkydiveStepStatus;
  detail: string;
  output?: string | null;
  dispatchMs: number;
  at: string;
}

export interface SkydiveSessionSnapshot {
  id: string;
  goal: string;
  mode: SkydiveMode;
  protocol?: string;
  enableBash?: boolean;
  useGrid?: boolean;
  phase: 'idle' | 'starting' | 'observing' | 'thinking' | 'acting' | 'awaiting_confirm' | 'completed' | 'stopped' | 'failed' | string;
  active: boolean;
  turn: number;
  maxSteps: number;
  frontApp: string;
  axElementsCount?: number;
  thought: string;
  message: string;
  error?: string | null;
  warning?: string | null;
  pendingConfirm?: SkydiveStep | null;
  currentStep?: SkydiveStep | null;
  logs: SessionLogEntry[];
  screenWidth: number;
  screenHeight: number;
  lastScreenshotBase64?: string | null;
  startedAt: string;
  updatedAt: string;
  captureMs: number;
  inferMs: number;
  dispatchMs: number;
}

export interface SkydiveCaptureResult {
  imageBase64: string;
  screenWidth: number;
  screenHeight: number;
  captureMs: number;
  bytes: number;
}

export interface SkydiveHistoryRun {
  id: string;
  at: string;
  goal: string;
  mode: SkydiveMode;
  source: string;
  model?: string;
  thought: string;
  message: string;
  steps: SkydiveStep[];
  timings?: SkydiveTimings;
}

export interface SkydiveDesktopBridge {
  ready: () => void;
  openHud: (opts?: { minimizeMain?: boolean; focusHud?: boolean }) => void;
  closeHud: () => void;
  resizeHud: (width: number, height: number) => void;
  minimizeMain: () => void;
  focusMain: () => void;
}

export function getSkydiveBridge(): SkydiveDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __READX_SKYDIVE__?: SkydiveDesktopBridge }).__READX_SKYDIVE__ ?? null;
}

export const skydiveApi = {
  status: () => request<SkydiveStatus>('/v1/skydive/status'),
  capture: () => request<SkydiveCaptureResult>('/v1/skydive/capture', { method: 'POST' }),
  startSession: (payload: {
    goal: string;
    mode: SkydiveMode;
    maxSteps?: number;
    useDemo?: boolean;
    stepAside?: boolean;
    enableBash?: boolean;
    useGrid?: boolean;
    modelOverride?: string;
  }) =>
    request<SkydiveSessionSnapshot>('/v1/skydive/sessions/start', {
      method: 'POST',
      body: payload,
    }),
  activeSession: () => request<{ session: SkydiveSessionSnapshot | null }>('/v1/skydive/sessions/active'),
  confirmSession: (id: string, approve: boolean) =>
    request<{ ok: boolean; approved: boolean }>(`/v1/skydive/sessions/${encodeURIComponent(id)}/confirm`, {
      method: 'POST',
      body: { approve },
    }),
  stopSession: (id: string) =>
    request<{ ok: boolean }>(`/v1/skydive/sessions/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),
  history: () => request<{ runs: SkydiveHistoryRun[] }>('/v1/skydive/history'),
  clearHistory: () => request<{ ok: boolean }>('/v1/skydive/history', { method: 'DELETE' }),
  openSettings: (pane: 'screen' | 'accessibility' | 'microphone') =>
    request<{ ok: boolean; opened?: string }>('/v1/skydive/open-settings', {
      method: 'POST',
      body: { pane },
    }),
};
