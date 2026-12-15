import type { MotionRuntime } from './motion-runtime';

export type EffortValue = 'simple' | 'medium' | 'deep';

export declare const EFFORT_VALUES: EffortValue[];
export declare const EFFORT_LABELS: string[];

export declare function springEase(stiffness: number, damping: number, duration?: number): (p: number) => number;

export declare const MORPH_COLLAPSED: {
  width: number;
  height: number;
  borderRadius: number;
  opacity: number;
  filter: string;
  shadow: string;
};
export declare const MORPH_EXPANDED: {
  width: number;
  borderRadius: number;
  opacity: number;
  filter: string;
  shadow: string;
};

export interface MorphController {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  recalcHeight(): void;
  setReducedMotion(next: boolean): void;
  reset(): void;
  dispose(): void;
}

export declare function createMorphController(options: {
  panelEl: HTMLElement | null;
  runtime: MotionRuntime;
  reducedMotion?: boolean;
  onClosed?: () => void;
}): MorphController;

export interface EffortMotion {
  moveTo(ratio: number, immediate?: boolean): void;
  press(): void;
  drag(velocity: number): void;
  release(): void;
  setReducedMotion(next: boolean): void;
  dispose(): void;
}

export declare function createEffortMotion(
  rootEl: HTMLElement,
  canvasEl: HTMLCanvasElement,
  initialRatio: number,
  initialReducedMotion: boolean,
): EffortMotion;

export interface EffortField {
  draw(time?: number, still?: boolean, motionBoost?: number): void;
  dispose(): void;
}

export declare function createEffortField(
  canvasEl: HTMLCanvasElement,
  getRatio: () => number,
): EffortField;

declare const _default: {
  EFFORT_VALUES: EffortValue[];
  EFFORT_LABELS: string[];
  springEase: typeof springEase;
  createMorphController: typeof createMorphController;
  createEffortMotion: typeof createEffortMotion;
  createEffortField: typeof createEffortField;
};
export default _default;
