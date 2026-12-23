export type BeliefCardLocale = 'en' | 'zh';

export interface BeliefCardPalette {
  bg: string;
  inks: readonly string[];
  kind?: 'standard' | 'pink-flame';
}

export interface BeliefCardDeckOptions {
  /** Height of the deck scene in CSS px (default 675, or string CSS length). */
  height?: number | string;
  /** Override system prefers-reduced-motion. */
  reducedMotion?: boolean;
  /** Controlled center card index (0..8). External updates do not fire onIndexChange. */
  index?: number;
  /** Controlled opened card index or null. External updates do not fire onActiveChange. */
  active?: number | null;
  /** Custom question strings (9 items). */
  questions?: readonly string[];
  /** Built-in question locale ('en' | 'zh'). */
  locale?: BeliefCardLocale;
  /** Optional eyebrow label above the card question (default 'Foundational Questions'). */
  eyebrow?: string;
  /** Optional brand corner text (default 'leibox.design'). */
  cornerLabel?: string;
  /** Pause animation loop. */
  paused?: boolean;
  /** Fixed pixel-animation timestamp in seconds. */
  time?: number;
  /** Optional per-card badge text shown on the back or inside the card. */
  cardBadges?: readonly (string | undefined)[];
  /** Optional custom card labels rendered on the closed back corner. */
  cardTitles?: readonly (string | undefined)[];
  /** Optional custom content host per opened card index (used by React portals). */
  onFaceSlotMount?: (index: number, el: HTMLElement | null) => void;
  /** Callback when the opened card changes due to user interaction. */
  onActiveChange?: (active: number | null) => void;
  /** Callback when the centered card index changes due to user interaction. */
  onIndexChange?: (index: number) => void;
}

export interface BeliefCardDeckInstance {
  update(options: Partial<BeliefCardDeckOptions>): void;
  setIndex(index: number, immediate?: boolean): void;
  setActive(active: number | null, immediate?: boolean): void;
  next(): void;
  prev(): void;
  destroy(): void;
}

export declare const DEFAULT_QUESTIONS_EN: readonly string[];
export declare const DEFAULT_QUESTIONS_ZH: readonly string[];
export declare const CARD_PALETTES: readonly BeliefCardPalette[];

export declare function createBeliefCardDeck(
  container: HTMLElement,
  options?: BeliefCardDeckOptions,
): BeliefCardDeckInstance;
