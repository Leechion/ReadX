import { useEffect, useRef, type CSSProperties } from 'react';
import { createStatusPickerRuntime, type StatusPickerRuntime } from './motion-runtime';
import type { StatusPickerOptions, StatusValue } from './StatusPickerEngine';

export type { StatusPickerOptions, StatusPickerSnapshot, StatusValue } from './StatusPickerEngine';

export interface StatusPickerProps extends StatusPickerOptions {
  className?: string;
  style?: CSSProperties;
}

export function StatusPicker({
  status,
  open,
  height,
  reducedMotion,
  avatarSvg,
  onStatusChange,
  className,
  style,
}: StatusPickerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<StatusPickerRuntime | null>(null);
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
      avatarSvg,
      onStatusChange,
    });
    runtimeRef.current = runtime;
    prevStatusRef.current = status;
    prevOpenRef.current = open;

    return () => {
      runtime.destroy();
      runtimeRef.current = null;
    };
  }, []);

  useEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;

    const patch: StatusPickerOptions = {
      height,
      reducedMotion,
      avatarSvg,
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
  }, [status, open, height, reducedMotion, avatarSvg, onStatusChange]);

  return <div ref={hostRef} className={className} style={style} />;
}

export default StatusPicker;
