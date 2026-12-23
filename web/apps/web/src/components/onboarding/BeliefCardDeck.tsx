import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  createBeliefCardDeck,
  type BeliefCardDeckInstance,
  type BeliefCardDeckOptions,
} from './BeliefCardDeckEngine.js';

export interface BeliefCardDeckProps
  extends Omit<BeliefCardDeckOptions, 'onFaceSlotMount'> {
  className?: string;
  /** Optional React renderer injected inside each opened card face. */
  renderCardContent?: (index: number, helpers: { close: () => void; goTo: (idx: number) => void }) => ReactNode;
}

export function BeliefCardDeck({
  className,
  renderCardContent,
  ...options
}: BeliefCardDeckProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<BeliefCardDeckInstance | null>(null);
  const [slotNodes, setSlotNodes] = useState<Array<HTMLElement | null>>(() =>
    Array.from({ length: 9 }, () => null),
  );
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const hasCustomContent = Boolean(renderCardContent);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const engine = createBeliefCardDeck(host, {
      ...optionsRef.current,
      onFaceSlotMount: hasCustomContent
        ? (idx, el) => {
            setSlotNodes((prev) => {
              if (prev[idx] === el) return prev;
              const next = prev.slice();
              next[idx] = el;
              return next;
            });
          }
        : undefined,
    });
    engineRef.current = engine;
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
  }, [hasCustomContent]);

  useEffect(() => {
    engineRef.current?.update(options);
  }, [
    options.height,
    options.reducedMotion,
    options.index,
    options.active,
    options.questions,
    options.locale,
    options.eyebrow,
    options.cornerLabel,
    options.paused,
    options.time,
    options.cardBadges,
    options.cardTitles,
    options.onActiveChange,
    options.onIndexChange,
  ]);

  const close = () => engineRef.current?.setActive(null);
  const goTo = (idx: number) => {
    engineRef.current?.setIndex(idx);
    engineRef.current?.setActive(idx);
  };

  return (
    <div ref={hostRef} className={className} style={{ width: '100%' }}>
      {renderCardContent
        ? slotNodes.map((node, idx) =>
            node ? createPortal(renderCardContent(idx, { close, goTo }), node, `bcd-slot-${idx}`) : null,
          )
        : null}
    </div>
  );
}

export default BeliefCardDeck;
