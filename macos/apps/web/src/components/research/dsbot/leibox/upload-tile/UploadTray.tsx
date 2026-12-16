"use client";
import { useEffect, useRef, type CSSProperties } from "react";
import { createUploadTile, createUploadTray, mountUploadTray, type UploadTileProps, type UploadTrayProps, type UploadTrayOptions } from "./UploadTrayEngine.js";

export type { UploadFile, UploadFn, RemoveReason, UploadTileProps, UploadTrayProps, UploadTrayOptions } from "./UploadTrayEngine.js";

type Appearance = { className?: string; style?: CSSProperties };

export function UploadTray({ className, style, ...props }: Appearance & (UploadTrayProps | { options?: UploadTrayOptions })) {
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<{ update(options: UploadTrayOptions): void; destroy(): void } | null>(null);
  const direct = "files" in props;
  const options = direct ? props : props.options;
  useEffect(() => {
    const instance = direct ? createUploadTray(host.current!, props) : mountUploadTray(host.current!, options);
    controller.current = instance;
    return () => { instance.destroy(); controller.current = null; };
    // Props update below while every existing file keeps its own upload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direct]);
  useEffect(() => controller.current?.update(options ?? {}), [options]);
  return <div ref={host} className={className} style={style} data-motion-component="upload-tile" />;
}

export function UploadTile({ className, style, ...props }: Appearance & UploadTileProps) {
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<ReturnType<typeof createUploadTile> | null>(null);
  const { id, name, size, uri } = props.file;
  useEffect(() => {
    const instance = createUploadTile(host.current!, props);
    controller.current = instance;
    return () => { instance.destroy(); controller.current = null; };
    // A different file owns a different upload. Callbacks update below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, name, size, uri]);
  useEffect(() => controller.current?.update(props), [props]);
  return <div ref={host} className={className} style={style} />;
}
