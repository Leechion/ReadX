export type StatusValue = 'online' | 'focus' | 'dnd';

export interface StatusPickerOptions {
  /** Initial or controlled status value. Defaults to 'online'. */
  status?: StatusValue;
  /** Initial or controlled expanded state. Defaults to false. */
  open?: boolean;
  /** Scene height in pixels. Defaults to 540. */
  height?: number;
  /** Override OS prefers-reduced-motion preference when defined. */
  reducedMotion?: boolean;
  /** Optional custom inline SVG markup for the 180x180 circular avatar. */
  avatarSvg?: string;
  /** Fired only when the user selects a different status. */
  onStatusChange?: (status: StatusValue) => void;
}

export interface StatusPickerSnapshot {
  status: StatusValue;
  open: boolean;
  height: number;
  reducedMotion: boolean;
  isAnimating: boolean;
  hoveredStatus: StatusValue | null;
}

export interface StatusPickerEngineInstance {
  update(nextOptions?: StatusPickerOptions): void;
  destroy(): void;
  getSnapshot(): StatusPickerSnapshot;
}

export declare function createStatusPickerEngine(
  host: HTMLElement,
  options?: StatusPickerOptions,
): StatusPickerEngineInstance;
