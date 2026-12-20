import type { MotionOptions, MotionController } from "./motion-runtime";
export type AccountBurnOptions = MotionOptions & { state?: "delete" | "signin"; holdDuration?: number; onStateChange?: (state: "delete" | "signin") => void };
export function mountAccountBurn(target: HTMLElement, options?: AccountBurnOptions): Omit<MotionController, "update"> & { update(options: AccountBurnOptions): void };
