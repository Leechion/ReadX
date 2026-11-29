import { useEffect, useMemo, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { isSectionFormat } from '@cbct/shared';
import { PDFDocumentView, usePDF } from './PDFView';
import { Icon } from './ui/Icon';

export function SplitReaderPane({
  documents,
  primaryKey,
  width,
  onOpenDocument,
  onClose,
}: {
  documents: DocumentSummary[];
  primaryKey: string;
  width: number;
  onOpenDocument?: (key: string) => void;
  onClose: () => void;
}) {
  const candidates = useMemo(
    () => documents.filter((doc) => doc.key !== primaryKey && !isSectionFormat(doc.format) && (doc.hasPdf ?? Boolean(doc.pdfPath))),
    [documents, primaryKey],
  );
  const [targetKey, setTargetKey] = useState(() => candidates[0]?.key ?? '');
  const [page, setPage] = useState(1);
  const [pageDraft, setPageDraft] = useState('1');
  const [nav, setNav] = useState<{ page: number; nonce: number } | undefined>(undefined);
  const [zoom, setZoom] = useState(1);
  const [translated, setTranslated] = useState(false);

  useEffect(() => {
    if (!targetKey || !candidates.some((d) => d.key === targetKey)) {
      setTargetKey(candidates[0]?.key ?? '');
      setPage(1);
      setPageDraft('1');
      setNav(undefined);
    }
  }, [candidates, targetKey]);

  useEffect(() => {
    setPageDraft(String(page));
  }, [page]);

  const pdf = usePDF(targetKey || null, translated);
  const pageCount = pdf.document?.numPages ?? 0;
  const activeDoc = candidates.find((d) => d.key === targetKey);

  const jumpToPage = (next: number) => {
    if (!pageCount) return;
    const clamped = Math.max(1, Math.min(pageCount, Math.trunc(next)));
    setPage(clamped);
    setPageDraft(String(clamped));
    setNav((cur) => ({ page: clamped, nonce: (cur?.nonce ?? 0) + 1 }));
  };

  return (
    <aside
      className="flex flex-col border-l border-line bg-surface shrink-0 min-w-[260px] min-h-0"
      style={{ width }}
      aria-label="双论文分屏对照"
    >
      <header className="flex items-center gap-2 px-3 py-2 border-b border-line bg-surface-soft text-xs shrink-0">
        <select
          aria-label="选择对照论文"
          className="rx-input flex-1 min-w-0 text-xs py-1"
          value={targetKey}
          onChange={(e) => {
            setTargetKey(e.target.value);
            setPage(1);
            setPageDraft('1');
            setNav(undefined);
          }}
        >
          {candidates.length === 0 ? (
            <option value="">书库中没有其他 PDF 论文</option>
          ) : (
            candidates.map((doc) => (
              <option key={doc.key} value={doc.key}>
                {doc.title || doc.key}
              </option>
            ))
          )}
        </select>

        <button
          type="button"
          className={`px-2 py-1 rounded border text-[11px] cursor-pointer ${translated ? 'bg-accent text-white border-accent' : 'bg-surface border-line text-ink-muted'}`}
          onClick={() => {
            setTranslated((v) => !v);
            setPage(1);
            setPageDraft('1');
            setNav(undefined);
          }}
          title="在对照论文原文与已生成的译文 PDF 间切换"
        >
          {translated ? '译文' : '原文'}
        </button>

        {activeDoc && onOpenDocument ? (
          <button
            type="button"
            className="rx-icon-btn"
            onClick={() => onOpenDocument(activeDoc.key)}
            title="主窗口切换到此论文"
            aria-label="切换主论文"
          >
            <Icon name="ext" size={13} />
          </button>
        ) : null}

        <button type="button" className="rx-icon-btn" onClick={onClose} title="关闭双篇分屏" aria-label="关闭分屏">
          <Icon name="x" size={13} />
        </button>
      </header>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden relative bg-surface-soft">
        {!targetKey ? (
          <p className="p-6 text-center text-xs text-ink-faint m-0">请先导入至少两篇 PDF 论文，再开启双篇对照分屏。</p>
        ) : pdf.error ? (
          <p className="p-4 text-xs text-bad m-0">{pdf.error}</p>
        ) : !pdf.document ? (
          <p className="p-6 text-center text-xs text-ink-muted m-0">正在加载对照 PDF…</p>
        ) : (
          <PDFDocumentView
            document={pdf.document}
            documentKey={targetKey}
            page={page}
            onPage={setPage}
            navigationRequest={nav}
            annotations={[]}
            focusedId={null}
            onSelect={() => {}}
            onText={() => {}}
            zoom={zoom}
            onZoomChange={setZoom}
          />
        )}
      </div>

      <footer className="flex items-center justify-between gap-2 px-3 py-1.5 border-t border-line bg-surface-soft text-xs shrink-0">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="px-2 py-0.5 rounded border border-line bg-surface disabled:opacity-40 cursor-pointer"
            disabled={page <= 1 || !pageCount}
            onClick={() => jumpToPage(page - 1)}
            aria-label="对照论文上一页"
          >
            ‹
          </button>
          <input
            type="number"
            min={1}
            max={pageCount || 1}
            disabled={!pageCount}
            aria-label="对照论文页码"
            className="w-12 px-1.5 py-0.5 text-center rounded border border-line bg-surface text-ink tabular-nums"
            value={pageDraft}
            onChange={(e) => setPageDraft(e.target.value)}
            onBlur={() => {
              const value = Number(pageDraft);
              if (Number.isInteger(value) && value >= 1 && value <= pageCount) {
                if (value !== page) jumpToPage(value);
              } else {
                setPageDraft(String(page));
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                setPageDraft(String(page));
              }
            }}
          />
          <span className="tabular-nums text-ink-muted">/ {pageCount || '—'}</span>
          <button
            type="button"
            className="px-2 py-0.5 rounded border border-line bg-surface disabled:opacity-40 cursor-pointer"
            disabled={!pageCount || page >= pageCount}
            onClick={() => jumpToPage(page + 1)}
            aria-label="对照论文下一页"
          >
            ›
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="px-2 py-0.5 rounded border border-line bg-surface cursor-pointer"
            onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}
            aria-label="缩小对照论文"
          >
            −
          </button>
          <span className="tabular-nums w-10 text-center">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="px-2 py-0.5 rounded border border-line bg-surface cursor-pointer"
            onClick={() => setZoom((z) => Math.min(3, Math.round((z + 0.15) * 100) / 100))}
            aria-label="放大对照论文"
          >
            +
          </button>
        </div>
      </footer>
    </aside>
  );
}
