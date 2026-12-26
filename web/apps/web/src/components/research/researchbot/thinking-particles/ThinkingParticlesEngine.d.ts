export interface ShapeMeta {
  id: 'magnifier' | 'rubik' | 'bricks' | 'arm' | 'gift';
  label: string;
  en: string;
}

export interface ThinkingParticlesCanvasOptions {
  shapeIndex?: number;
  skipInitialGather?: boolean;
  reducedMotion?: boolean;
  dotColor?: string;
  bgColor?: string;
  ambientColor?: string;
  shadowColor?: string;
  loopAnim?: boolean;
  mini?: boolean;
}

export interface ThemeColorConfig {
  dotColor?: string;
  bgColor?: string;
  ambientColor?: string;
  shadowColor?: string;
}

export declare function hash(n: number): number;

export declare const SHAPE_NAMES: ShapeMeta[];

export declare class ParticleShapeRenderer {
  constructor();
  getPartOffset(shapeIdx: number, partId: number): [number, number, number];
  rasterizeShape(
    shapeIdx: number,
    localT: number,
    globalT: number,
    userYaw: number,
    loopAnim?: boolean,
  ): number[];
}

export declare class ThinkingParticlesCanvasEngine {
  readonly canvas: HTMLCanvasElement;
  shapeIndex: number;
  userYaw: number;
  reducedMotion: boolean;
  constructor(canvas: HTMLCanvasElement, options?: ThinkingParticlesCanvasOptions);
  syncCanvasSize(): void;
  setThemeColors(colors: ThemeColorConfig): void;
  setReducedMotion(flag: boolean): void;
  setShape(nextShapeIdx: number): void;
  settle(): void;
  rotateBy(deltaYaw: number): void;
  resetRotation(): void;
  step(dtSec: number): void;
  render(): void;
}
