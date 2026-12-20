import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStatusPickerRuntime, type StatusPickerRuntime } from './motion-runtime';
import type { StatusPickerOptions, StatusValue } from './StatusPickerEngine';

export type { StatusPickerOptions, StatusPickerSnapshot, StatusValue } from './StatusPickerEngine';

export interface StatusPickerProps extends StatusPickerOptions {
  avatar?: ReactNode;
  className?: string;
  style?: CSSProperties;
}

export function StatusPicker({
  status,
  open,
  height,
  reducedMotion,
  avatarSvg,
  avatar,
  onStatusChange,
  className,
  style,
}: StatusPickerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<StatusPickerRuntime | null>(null);
  const avatarRootRef = useRef<Root | null>(null);
  const prevStatusRef = useRef<StatusValue | undefined>(status);
  const prevOpenRef = useRef<boolean | undefined>(open);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const runtime = createStatusPickerRuntime(host, {
      status,
      open,
      height,
      reducedMotion,
      avatarSvg: avatar ? undefined : avatarSvg,
      onStatusChange,
    });
    runtimeRef.current = runtime;
    prevStatusRef.current = status;
    prevOpenRef.current = open;

    return () => {
      avatarRootRef.current?.unmount();
      avatarRootRef.current = null;
      runtime.destroy();
      runtimeRef.current = null;
    };
  }, []);

  useEffect(() => {
    const avatarHost = hostRef.current?.querySelector('.sp-avatar');
    if (!avatarHost || avatar == null) return;
    const root = avatarRootRef.current ?? createRoot(avatarHost);
    avatarRootRef.current = root;
    root.render(avatar);
  }, [avatar]);

  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;

    const patch: StatusPickerOptions = {
      height,
      reducedMotion,
      avatarSvg: avatar ? undefined : avatarSvg,
      onStatusChange,
    };
    if (status !== undefined && status !== prevStatusRef.current) {
      patch.status = status;
      prevStatusRef.current = status;
    }
    if (open !== undefined && open !== prevOpenRef.current) {
      patch.open = open;
      prevOpenRef.current = open;
    }

    runtime.update(patch);
  }, [status, open, height, reducedMotion, avatarSvg, avatar, onStatusChange]);

  return <div ref={hostRef} className={className} style={style} />;
}

export default StatusPicker;
