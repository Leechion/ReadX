import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  pdfReferenceTargets,
  resolvePDFDestination,
  type PDFLinkTarget,
  type PDFLocation,
  type PDFSourceLink,
} from '../../lib/pdfReferences';

/** 单页 PDF 内部引用链接与外部链接覆盖层。 */
export function PDFLinkLayer({
  links,
  onSourceLink,
}: {
  links: PDFSourceLink[];
  onSourceLink?: (target: PDFLinkTarget) => void;
}) {
  return (
    <div className="pdf-source-links">
      {links.map((link) => {
        const style = {
          left: `${link.x * 100}%`,
          top: `${link.y * 100}%`,
          width: `${link.width * 100}%`,
          height: `${link.height * 100}%`,
        };
        const citationNum = link.target?.kind === 'citation' ? (link.target.key || String(link.target.number)) : undefined;
        const destName =
          link.target?.kind === 'destination' && typeof link.target.destination === 'string'
            ? link.target.destination
            : undefined;
        return link.target ? (
          <button
            type="button"
            key={link.id}
            className="pdf-source-link"
            style={style}
            data-citation-num={citationNum}
            data-pdf-dest={destName}
            aria-label={link.label}
            onMouseUp={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onSourceLink?.(link.target!);
            }}
          />
        ) : (
          <a
            key={link.id}
            className="pdf-source-link"
            style={style}
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            title={link.label}
            aria-label={link.label}
            onMouseUp={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          />
        );
      })}
    </div>
  );
}

/** 连续阅读视图中的引用跳转与回跳栈管理。 */
export function usePDFLinkStack({
  document,
  scrollRoot,
  slots,
  activePageRef,
  onPageRef,
  pageRatiosLength,
  onEnsurePageNear,
}: {
  document: PDFDocumentProxy;
  scrollRoot: HTMLElement | null;
  slots: MutableRefObject<Map<number, HTMLDivElement>>;
  activePageRef: MutableRefObject<number>;
  onPageRef: MutableRefObject<(page: number) => void>;
  pageRatiosLength: number;
  onEnsurePageNear: (page: number) => void;
}) {
  const [linkNavigation, setLinkNavigation] = useState<(PDFLocation & { nonce: number }) | null>(null);
  const [returnStack, setReturnStack] = useState<PDFLocation[]>([]);
  const [linkStatus, setLinkStatus] = useState('');
  const currentDocument = useRef(document);
  currentDocument.current = document;

  useEffect(() => {
    setReturnStack([]);
    setLinkStatus('');
  }, [document]);

  const openSourceLink = async (target: PDFLinkTarget) => {
    const sourcePage = activePageRef.current;
    const sourceSlot = slots.current.get(sourcePage);
    const origin: PDFLocation = { page: sourcePage };
    if (scrollRoot && sourceSlot) {
      origin.y = Math.max(0, (scrollRoot.getBoundingClientRect().top - sourceSlot.getBoundingClientRect().top) / sourceSlot.clientHeight);
      origin.x = Math.max(0, (scrollRoot.getBoundingClientRect().left - sourceSlot.getBoundingClientRect().left) / sourceSlot.clientWidth);
    }
    const citationLabel = target.kind === 'citation' ? (target.key || String(target.number)) : '';
    setLinkStatus(target.kind === 'citation' ? `正在定位参考文献 [${citationLabel}]…` : '正在定位文内目标…');
    try {
      const location = target.kind === 'destination'
        ? await resolvePDFDestination(document, target.destination)
        : (await pdfReferenceTargets(document)).get(citationLabel);
      if (currentDocument.current !== document) return;
      if (!location) throw new Error(`没有找到参考文献 [${citationLabel}] 的条目位置`);
      setReturnStack((stack) => [...stack.slice(-9), origin]);
      setLinkNavigation((previous) => ({ ...location, nonce: (previous?.nonce ?? 0) + 1 }));
      onEnsurePageNear(location.page);
      onPageRef.current(location.page);
      setLinkStatus('');
    } catch (cause) {
      if (currentDocument.current === document)
        setLinkStatus(cause instanceof Error ? cause.message : '无法定位这个引用');
    }
  };

  const jumpBack = () => {
    const target = returnStack[returnStack.length - 1];
    if (!target) return;
    setLinkNavigation((previous) => ({ ...target, nonce: (previous?.nonce ?? 0) + 1 }));
    onEnsurePageNear(target.page);
    onPageRef.current(target.page);
    setReturnStack((stack) => stack.slice(0, -1));
    setLinkStatus('');
  };

  useEffect(() => {
    if (!linkNavigation || !scrollRoot || pageRatiosLength !== document.numPages) return;
    const slot = slots.current.get(linkNavigation.page);
    if (!slot) return;
    const bounds = slot.getBoundingClientRect();
    const rootBounds = scrollRoot.getBoundingClientRect();
    scrollRoot.scrollTo({
      top: Math.max(0, bounds.top - rootBounds.top + scrollRoot.scrollTop - 14 + (linkNavigation.y ?? 0) * slot.clientHeight),
      left: linkNavigation.x == null ? scrollRoot.scrollLeft : Math.max(0, bounds.left - rootBounds.left + scrollRoot.scrollLeft + linkNavigation.x * slot.clientWidth - 20),
      behavior: 'smooth',
    });
  }, [linkNavigation, scrollRoot, pageRatiosLength, document.numPages, slots]);

  return {
    canJumpBack: returnStack.length > 0,
    linkStatus,
    openSourceLink,
    jumpBack,
  };
}
