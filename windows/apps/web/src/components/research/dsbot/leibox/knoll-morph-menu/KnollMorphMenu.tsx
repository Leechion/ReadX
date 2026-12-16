"use client";
import { useEffect, useRef } from "react";
import {
  mountKnollMorphMenu,
  type KnollMorphController,
  type KnollMorphMenuOptions,
} from "./KnollMorphMenuEngine.js";

export function KnollMorphMenu({
  options,
  className,
}: {
  options?: KnollMorphMenuOptions;
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<KnollMorphController | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const instance = mountKnollMorphMenu(host.current, options);
    controller.current = instance;
    return () => {
      instance.destroy();
      controller.current = null;
    };
    // Options are synced dynamically below without remounting the spring state machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    controller.current?.update(options ?? {});
  }, [options]);

  return <div ref={host} className={className} data-motion-component="knoll-morph-menu" />;
}

export default KnollMorphMenu;
