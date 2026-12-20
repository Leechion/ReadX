import { useLayoutEffect, useRef, useState } from 'react';

export interface ParagraphQuestion {
  text: string;
  position: number;
  kind: 'pdf' | 'epub';
  nonce: number;
}

/** 段落浮窗：只保留「以此段提问」。段落翻译已并入 LeePDF 排版译文，不再单独调用模型。 */
export function ParagraphActions({
  paragraph,
  onAsk,
  onTranslate,
  onClose,
}: {
  paragraph: SelectedParagraph;
  onAsk: () => void;
  onTranslate: () => void;
  onClose: () => void;
}) {
  const boxRef = useRef<HTMLElement>(null);
  const [pos, setPos] = useState({ top: paragraph.top + 8, left: paragraph.left });

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const pad = 12;
    const fitsBelow = paragraph.top + 8 + height <= window.innerHeight - pad;
    const top = fitsBelow
      ? paragraph.top + 8
      : Math.max(pad, paragraph.top - height - 8);
    const left = Math.max(pad, Math.min(paragraph.left, window.innerWidth - width - pad));
    setPos({ top, left });
  }, [paragraph.top, paragraph.left, paragraph.text]);

  return (
    <section
      ref={boxRef}
      role="dialog"
      aria-label="段落操作"
      className="paragraph-actions"
      style={{ top: pos.top, left: pos.left }}
    >
      <header>
        <strong>
          {paragraph.kind === 'pdf' ? 'Page' : 'Chapter'} {paragraph.position} · 第 {paragraph.index + 1} 段
        </strong>
        <button aria-label="关闭段落操作" onClick={onClose}>×</button>
      </header>
      <p className="paragraph-source">{paragraph.text}</p>
      <div className="paragraph-buttons">
        <button onClick={onAsk}>询问助教</button>
        <button onClick={onTranslate}>翻译整段</button>
      </div>
    </section>
  );
}

export interface SelectedParagraph {
  text: string;
  position: number;
  index: number;
  targetY?: number;
  viewportOffset?: number;
  top: number;
  left: number;
  kind: 'pdf' | 'epub';
}
