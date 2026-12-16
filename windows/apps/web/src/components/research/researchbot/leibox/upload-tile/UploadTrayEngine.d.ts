import type { MotionOptions, MotionController } from "./motion-runtime";
export type UploadTrayOptions = MotionOptions & { files?: (UploadFile & { id: string })[]; upload?: UploadFn; maxSize?: number; onAdd?: () => void; onDone?: (file: UploadFile) => void; onRemove?: (file: UploadFile, reason: RemoveReason) => void; size?: number; gap?: number; tileClassName?: string; haptics?: boolean; locale?: "en" | "zh" };
export function mountUploadTray(target: HTMLElement, options?: UploadTrayOptions): MotionController;

export type UploadFile = { id?: string; name: string; size: number; uri?: string };
export type UploadFn = (file: UploadFile, onProgress: (progress: number) => void, signal: AbortSignal) => Promise<void>;
export type RemoveReason = "rejected" | "cancelled" | "removed";
export type UploadTrayProps = UploadTrayOptions & Required<Pick<UploadTrayOptions, "files" | "upload">>;
export type UploadTileProps = Omit<UploadTrayProps, "files" | "gap" | "onAdd" | "height"> & { file: UploadFile; spacing?: number };
export function createUploadTile(host: HTMLElement, props: UploadTileProps): { update(props: Partial<UploadTileProps>): void; destroy(): void };
export function createUploadTray(host: HTMLElement, props: UploadTrayProps): { update(props: Partial<UploadTrayProps>): void; destroy(): void };
