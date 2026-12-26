import { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export interface TurnRailItem {
  id: string;
  question: string;
  attachmentCount?: number;
  answerPreview: string;
  createdAt?: string;
}

function stripMarkdownPreview(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatHHMM(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 对话侧边圆点快速定位导轨（ReadX Lab / AI 助教 / LaTeX 助手通用）：
 * - 每一轮问答对应一颗圆点，随滚动实时高亮当前视野所在轮次；
 * - 悬停圆点弹出浮卡预览提问标题、回复摘要、序号（如 6 of 6）与时间；
 * - 点击圆点平滑滚动定位到对应消息。
 */
export const ConversationTurnRail = memo(function ConversationTurnRail({
  items,
  scrollContainerRef,
  anchorSelector,
  onJump,
  className = '',
}: {
  items: TurnRailItem[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  anchorSelector: (id: string) => string;
  onJump: (id: string) => void;
  className?: string;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const [activeIdx, setActiveIdx] = useState<number>(() => Math.max(0, items.length - 1));
  const [hovered, setHovered] = useState<{ index: number; top: number } | null>(null);

  // 随对话滚动实时追踪当前视野中的问答轮次
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || items.length === 0) return;
    let raf = 0;
    const syncActive = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const sRect = scroller.getBoundingClientRect();
        const pivotY = sRect.top + sRect.height * 0.34;
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (!item) continue;
          const el = scroller.querySelector<HTMLElement>(anchorSelector(item.id));
          if (!el) continue;
          const top = el.getBoundingClientRect().top;
          const dist = Math.abs(top - pivotY);
          if (top <= pivotY + 24) {
            bestIdx = i;
            bestDist = dist;
          } else if (dist < bestDist && i === 0) {
            bestIdx = 0;
            bestDist = dist;
          }
        }
        // 滚到最底部时直接高亮最后一轮
        if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 36) {
          bestIdx = items.length - 1;
        }
        setActiveIdx(bestIdx);
      });
    };
    syncActive();
    scroller.addEventListener('scroll', syncActive, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      scroller.removeEventListener('scroll', syncActive);
    };
  }, [items, scrollContainerRef, anchorSelector]);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    };
  }, []);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(() => {
    clearHideTimer();
    hideTimerRef.current = window.setTimeout(() => {
      setHovered(null);
      hideTimerRef.current = null;
    }, 90);
  }, [clearHideTimer]);

  const handleDotEnter = useCallback(
    (index: number, el: HTMLButtonElement) => {
      clearHideTimer();
      const rail = railRef.current;
      if (!rail) {
        setHovered({ index, top: 0 });
        return;
      }
      const railRect = rail.getBoundingClientRect();
      const dotRect = el.getBoundingClientRect();
      const rawTop = dotRect.top - railRect.top + dotRect.height / 2 - 58;
      const clampedTop = Math.max(-16, Math.min(railRect.height - 110, rawTop));
      setHovered({ index, top: clampedTop });
    },
    [clearHideTimer],
  );

  if (items.length === 0) return null;

  const hoveredItem = hovered !== null ? items[hovered.index] : null;
  const hoveredTitle = hoveredItem
    ? `${hoveredItem.question.replace(/\s+/g, ' ').trim() || '新提问'}${
        hoveredItem.attachmentCount
          ? ` (${hoveredItem.attachmentCount} ${hoveredItem.attachmentCount === 1 ? 'attachment' : 'attachments'})`
          : ''
      }`
    : '';
  const hoveredAnswer = hoveredItem ? stripMarkdownPreview(hoveredItem.answerPreview) : '';

  return (
    <nav
      ref={railRef}
      className={`rx-turn-rail${className ? ` ${className}` : ''}`}
      aria-label="对话轮次快速定位"
      onMouseLeave={scheduleHide}
    >
      <div className="rx-turn-rail-dots">
        {items.map((item, idx) => {
          const isActive = idx === activeIdx;
          const isHover = hovered?.index === idx;
          return (
            <button
              key={item.id}
              type="button"
              className={`rx-turn-dot-btn${isActive ? ' is-active' : ''}${isHover ? ' is-hovered' : ''}`}
              aria-label={`跳转到第 ${idx + 1} 轮对话`}
              aria-current={isActive ? 'true' : undefined}
              onMouseEnter={(e) => handleDotEnter(idx, e.currentTarget)}
              onFocus={(e) => handleDotEnter(idx, e.currentTarget)}
              onBlur={scheduleHide}
              onClick={() => {
                setActiveIdx(idx);
                onJump(item.id);
              }}
            >
              <span className="rx-turn-dot" />
            </button>
          );
        })}
      </div>

      {hovered && hoveredItem ? (
        <div
          className="rx-turn-preview-card"
          style={{ top: hovered.top }}
          role="tooltip"
          onMouseEnter={clearHideTimer}
          onMouseLeave={scheduleHide}
        >
          <div className="rx-turn-preview-q">{hoveredTitle}</div>
          {hoveredAnswer ? <div className="rx-turn-preview-a">{hoveredAnswer}</div> : null}
          <div className="rx-turn-preview-foot">
            <span>
              {hovered.index + 1} of {items.length}
            </span>
            <span>{formatHHMM(hoveredItem.createdAt)}</span>
          </div>
        </div>
      ) : null}
    </nav>
  );
});
