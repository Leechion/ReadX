import type { MotionController, MotionOptions } from "./motion-runtime";

export interface KnollMorphItem {
  key: string;
  label: string;
  desc: string;
  kicker?: string;
  svgArtwork?: string;
}

export interface KnollMorphLegalItem {
  key: string;
  label: string;
}

export type KnollMorphState = "collapsed" | "opening-v" | "open" | "closing-h";

export interface KnollMorphMenuOptions extends MotionOptions {
  brand?: string;
  toggleLabel?: string;
  items?: KnollMorphItem[];
  legalItems?: KnollMorphLegalItem[];
  open?: boolean;
  defaultOpen?: boolean;
  activeKey?: string | null;
  onSelect?: (item: KnollMorphItem) => void;
  onPreviewChange?: (key: string | null) => void;
  onOpenChange?: (open: boolean) => void;
  onLegalClick?: (item: KnollMorphLegalItem) => void;
  onBrandClick?: () => void;
}

export type KnollMorphController = Omit<MotionController, "update"> & {
  update(options: KnollMorphMenuOptions): void;
  open(): void;
  close(): void;
  toggle(): void;
  getState(): { state: KnollMorphState; activeKey: string | null };
};

export function mountKnollMorphMenu(target: HTMLElement, options?: KnollMorphMenuOptions): KnollMorphController;
