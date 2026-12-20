export interface SailingTocSection {
  title: string;
  paragraphs: string[];
  items?: string[];
}

export interface SailingTocOptions {
  height?: number;
  reducedMotion?: boolean;
  sections?: SailingTocSection[];
}

export interface SailingTocInstance {
  update: (options: SailingTocOptions) => void;
  destroy: () => void;
}

export interface SailingRouteGeometry {
  baseX: number;
  bendX: number;
  bendHalf: number;
  ctrlHalf: number;
  topY: number;
  bottomY: number;
  minC: number;
  maxC: number;
  shipSize: number;
}

export interface SailingShipControllerOptions {
  container: HTMLElement;
  routePathEl: SVGPathElement;
  shipWrapEl: HTMLElement;
  rippleEls: [SVGEllipseElement | null, SVGEllipseElement | null];
  getScrollTop: () => number;
  getGeometry: () => SailingRouteGeometry;
  reducedMotion?: boolean;
}

export interface SailingShipController {
  setTargetY: (y: number, immediate?: boolean) => void;
  setReducedMotion: (reduced: boolean | undefined) => void;
  syncNow: (targetY?: number) => void;
  notifyScroll: () => void;
  destroy: () => void;
}

export declare const SHIP_SVG_PATHS: ReadonlyArray<{
  readonly d: string;
  readonly strokeOnly: boolean;
}>;

export declare const DEFAULT_SAILING_SECTIONS: ReadonlyArray<SailingTocSection>;

export declare function clampNum(value: number, min: number, max: number): number;
export declare function easeInOutCubic(t: number): number;
export declare function buildSailingRoutePath(centerY: number, geom: SailingRouteGeometry): string;
export declare function createSailingShipController(options: SailingShipControllerOptions): SailingShipController;
export declare function mountSailingToc(container: HTMLElement, options?: SailingTocOptions): SailingTocInstance;
