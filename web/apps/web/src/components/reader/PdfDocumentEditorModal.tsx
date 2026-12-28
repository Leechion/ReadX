import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { api } from '../../api/client';
import { Icon } from '../ui/Icon';
import { Button } from '../ui/Primitives';

type EditorTool = 'select' | 'whiteout-text' | 'text' | 'highlight' | 'box' | 'whiteout';

interface PagePlanEntry {
  uid: string;
  kind: 'existing' | 'blank';
  sourcePage: number;
  baseRotation: number;
  rotateDelta: number;
  width: number;
  height: number;
}

interface OverlayDraftItem {
  id: string;
  pageIndex: number; // 0-based index into pagePlan
  kind: 'whiteout-text' | 'text' | 'highlight' | 'box' | 'whiteout';
  rect: [number, number, number, number]; // normalized [x0, y0, x1, y1] in 0..1
  text: string;
  role: 'body' | 'heading' | 'title' | 'note';
  align: 'left' | 'center' | 'justify';
  colorHex: string;
}

const COLOR_PRESETS = [
  { hex: '#facc15', rgb: [0.98, 0.8, 0.08] as [number, number, number], label: '荧光黄' },
  { hex: '#34d399', rgb: [0.2, 0.83, 0.6] as [number, number, number], label: '翠绿' },
  { hex: '#38bdf8', rgb: [0.22, 0.74, 0.97] as [number, number, number], label: '天蓝' },
  { hex: '#f43f5e', rgb: [0.96, 0.25, 0.37] as [number, number, number], label: '玫红' },
  { hex: '#111827', rgb: [0.07, 0.09, 0.15] as [number, number, number], label: '墨黑' },
];

function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    if ([r, g, b].every((n) => Number.isFinite(n))) {
      return [r, g, b];
    }
  }
  return [0.07, 0.09, 0.15];
}

function normDeg(d: number): number {
  return ((d % 360) + 360) % 360;
}

export interface PdfDocumentEditorModalProps {
  open: boolean;
  documentKey: string;
  selected: DocumentSummary | null;
  pdfDocument: PDFDocumentProxy | null;
  initialPage?: number;
  onClose: () => void;
  onSaved: (result: { mode: 'in_place' | 'copy' | 'export_only'; newDocumentKey?: string }) => void;
}

export function PdfDocumentEditorModal({
  open,
  documentKey,
  selected,
  pdfDocument,
  initialPage = 1,
  onClose,
  onSaved,
}: PdfDocumentEditorModalProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);

  const [sourcePath, setSourcePath] = useState<string | null>(selected?.sourcePath ?? null);
  const [leftTab, setLeftTab] = useState<'pages' | 'meta'>('pages');
  const [pagePlan, setPagePlan] = useState<PagePlanEntry[]>([]);
  const [initialPlanSnapshot, setInitialPlanSnapshot] = useState<PagePlanEntry[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);

  const [metaTitle, setMetaTitle] = useState('');
  const [metaAuthor, setMetaAuthor] = useState('');
  const [metaSubject, setMetaSubject] = useState('');
  const [metaKeywords, setMetaKeywords] = useState('');
  const [initialMeta, setInitialMeta] = useState({ title: '', author: '', subject: '', keywords: '' });

  const [tool, setTool] = useState<EditorTool>('whiteout-text');
  const [activeColor, setActiveColor] = useState('#111827');
  const [zoom, setZoom] = useState(1.1);
  const [items, setItems] = useState<OverlayDraftItem[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);

  const [dragCreate, setDragCreate] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);
  const [dragMove, setDragMove] = useState<{
    id: string;
    mode: 'move' | 'resize';
    startX: number;
    startY: number;
    origRect: [number, number, number, number];
  } | null>(null);

  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 640, height: 840 });

  useEffect(() => {
    if (!open || !documentKey) return;
    let cancelled = false;
    const ctrl = new AbortController();
    setLoading(true);
    setError('');
    setNotice('');
    setItems([]);
    setSelectedItemId(null);

    void api
      .getPdfEditInfo(documentKey, ctrl.signal)
      .then((res) => {
        if (cancelled) return;
        setSourcePath(res.sourcePath ?? selected?.sourcePath ?? null);
        const built: PagePlanEntry[] = res.info.pages.map((p) => ({
          uid: `src-${p.page}`,
          kind: 'existing',
          sourcePage: p.page,
          baseRotation: p.rotation || 0,
          rotateDelta: 0,
          width: p.width || 595.28,
          height: p.height || 841.89,
        }));
        setPagePlan(built);
        setInitialPlanSnapshot(built);
        const startIdx = Math.max(0, Math.min((initialPage || 1) - 1, Math.max(0, built.length - 1)));
        setActiveIdx(startIdx);
        const m = {
          title: res.info.title || res.documentTitle || selected?.title || '',
          author: res.info.author || (selected?.authors ?? []).join(', '),
          subject: res.info.subject || '',
          keywords: res.info.keywords || '',
        };
        setMetaTitle(m.title);
        setMetaAuthor(m.author);
        setMetaSubject(m.subject);
        setMetaKeywords(m.keywords);
        setInitialMeta(m);
      })
      .catch((err) => {
        if (cancelled || ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [open, documentKey]);

  const currentPageEntry = pagePlan[activeIdx] ?? null;

  // Render active page onto <canvas> via pdf.js (with live rotation preview!)
  useEffect(() => {
    if (!open || !currentPageEntry) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (currentPageEntry.kind === 'blank' || !pdfDocument) {
      const swap = normDeg(currentPageEntry.rotateDelta) === 90 || normDeg(currentPageEntry.rotateDelta) === 270;
      const w = Math.round((swap ? currentPageEntry.height : currentPageEntry.width) * zoom);
      const h = Math.round((swap ? currentPageEntry.width : currentPageEntry.height) * zoom);
      canvas.width = w;
      canvas.height = h;
      setStageSize({ width: w, height: h });
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
      }
      return;
    }

    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<unknown> } | null = null;

    void (async () => {
      try {
        const pdfPage = await pdfDocument.getPage(currentPageEntry.sourcePage);
        if (cancelled) return;
        const targetRotation = normDeg(pdfPage.rotate + currentPageEntry.rotateDelta);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssViewport = pdfPage.getViewport({ scale: zoom, rotation: targetRotation });
        const renderViewport = pdfPage.getViewport({ scale: zoom * dpr, rotation: targetRotation });

        const cssW = Math.round(cssViewport.width);
        const cssH = Math.round(cssViewport.height);
        canvas.width = Math.round(renderViewport.width);
        canvas.height = Math.round(renderViewport.height);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        setStageSize({ width: cssW, height: cssH });

        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const task = pdfPage.render({ canvasContext: ctx, viewport: renderViewport });
        renderTask = task;
        await task.promise;
      } catch {
        // Ignore cancelled renders when switching pages rapidly
      }
    })();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        /* ignore */
      }
    };
  }, [open, currentPageEntry, pdfDocument, zoom]);

  const activePageItems = useMemo(
    () => items.filter((it) => it.pageIndex === activeIdx),
    [items, activeIdx],
  );

  const selectedItem = useMemo(
    () => items.find((it) => it.id === selectedItemId) ?? null,
    [items, selectedItemId],
  );

  const rotatePageAt = useCallback((idx: number, delta: number) => {
    setPagePlan((prev) =>
      prev.map((p, i) =>
        i === idx ? { ...p, rotateDelta: normDeg(p.rotateDelta + delta) } : p,
      ),
    );
  }, []);

  const movePageAt = useCallback((idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    setPagePlan((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved!);
      return next;
    });
    setItems((prev) =>
      prev.map((it) => {
        if (it.pageIndex === idx) return { ...it, pageIndex: target };
        if (it.pageIndex === target) return { ...it, pageIndex: idx };
        return it;
      }),
    );
    setActiveIdx((cur) => (cur === idx ? target : cur === target ? idx : cur));
  }, []);

  const insertBlankPageAfter = useCallback((afterIdx: number) => {
    setPagePlan((prev) => {
      const refPage = prev[Math.max(0, Math.min(afterIdx, prev.length - 1))];
      const blank: PagePlanEntry = {
        uid: `blank-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'blank',
        sourcePage: 0,
        baseRotation: 0,
        rotateDelta: 0,
        width: refPage?.width ?? 595.28,
        height: refPage?.height ?? 841.89,
      };
      const insertPos = afterIdx + 1;
      const next = [...prev.slice(0, insertPos), blank, ...prev.slice(insertPos)];
      return next;
    });
    const insertPos = afterIdx + 1;
    setItems((prev) =>
      prev.map((it) => (it.pageIndex >= insertPos ? { ...it, pageIndex: it.pageIndex + 1 } : it)),
    );
    setActiveIdx(insertPos);
  }, []);

  useEffect(() => {
    setActiveIdx((cur) => {
      if (pagePlan.length === 0) return 0;
      const maxIdx = pagePlan.length - 1;
      return cur > maxIdx ? maxIdx : cur;
    });
  }, [pagePlan.length]);

  const deletePageAt = useCallback((idx: number) => {
    if (pagePlan.length <= 1) {
      setNotice('PDF 至少需要保留 1 页');
      return;
    }
    setPagePlan((prev) => {
      if (prev.length <= 1) {
        return prev;
      }
      return prev.filter((_, i) => i !== idx);
    });
    setItems((prev) =>
      prev
        .filter((it) => it.pageIndex !== idx)
        .map((it) => (it.pageIndex > idx ? { ...it, pageIndex: it.pageIndex - 1 } : it)),
    );
    setActiveIdx((cur) => (cur > idx ? cur - 1 : cur));
  }, [pagePlan.length]);

  const toNormalizedPoint = useCallback((clientX: number, clientY: number): [number, number] => {
    const el = stageWrapRef.current;
    if (!el) return [0, 0];
    const bounds = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (clientX - bounds.left) / Math.max(1, bounds.width)));
    const y = Math.max(0, Math.min(1, (clientY - bounds.top) / Math.max(1, bounds.height)));
    return [x, y];
  }, []);

  const handleStagePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest('[data-pdf-overlay-item]')) return;
      if (tool === 'select') {
        setSelectedItemId(null);
        return;
      }
      const [nx, ny] = toNormalizedPoint(e.clientX, e.clientY);
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragCreate({ startX: nx, startY: ny, curX: nx, curY: ny });
    },
    [toNormalizedPoint, tool],
  );

  const handleStagePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (dragCreate) {
        const [nx, ny] = toNormalizedPoint(e.clientX, e.clientY);
        setDragCreate((prev) => (prev ? { ...prev, curX: nx, curY: ny } : null));
        return;
      }
      if (dragMove) {
        const [nx, ny] = toNormalizedPoint(e.clientX, e.clientY);
        const dx = nx - dragMove.startX;
        const dy = ny - dragMove.startY;
        const [ox0, oy0, ox1, oy1] = dragMove.origRect;
        setItems((prev) =>
          prev.map((it) => {
            if (it.id !== dragMove.id) return it;
            if (dragMove.mode === 'move') {
              const w = ox1 - ox0;
              const h = oy1 - oy0;
              const nx0 = Math.max(0, Math.min(1 - w, ox0 + dx));
              const ny0 = Math.max(0, Math.min(1 - h, oy0 + dy));
              return { ...it, rect: [nx0, ny0, nx0 + w, ny0 + h] };
            }
            const nx1 = Math.max(ox0 + 0.03, Math.min(1, ox1 + dx));
            const ny1 = Math.max(oy0 + 0.02, Math.min(1, oy1 + dy));
            return { ...it, rect: [ox0, oy0, nx1, ny1] };
          }),
        );
      }
    },
    [dragCreate, dragMove, toNormalizedPoint],
  );

  const handleStagePointerUp = useCallback(() => {
    if (dragMove) {
      setDragMove(null);
      return;
    }
    if (!dragCreate) return;
    const x0 = Math.min(dragCreate.startX, dragCreate.curX);
    const y0 = Math.min(dragCreate.startY, dragCreate.curY);
    let x1 = Math.max(dragCreate.startX, dragCreate.curX);
    let y1 = Math.max(dragCreate.startY, dragCreate.curY);
    setDragCreate(null);

    // 单击快捷放置默认尺寸框
    if (x1 - x0 < 0.02 && y1 - y0 < 0.015) {
      x1 = Math.min(0.96, x0 + 0.34);
      y1 = Math.min(0.96, y0 + 0.065);
    }

    const id = `ov-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const defaultColor =
      tool === 'highlight'
        ? '#facc15'
        : tool === 'box'
          ? '#f43f5e'
          : activeColor;
    const created: OverlayDraftItem = {
      id,
      pageIndex: activeIdx,
      kind: tool === 'select' ? 'whiteout-text' : tool,
      rect: [x0, y0, x1, y1],
      text:
        tool === 'whiteout-text'
          ? '输入替换文字'
          : tool === 'text'
            ? '输入批注文字'
            : '',
      role: 'body',
      align: 'left',
      colorHex: defaultColor,
    };
    setItems((prev) => [...prev, created]);
    setSelectedItemId(id);
  }, [activeColor, activeIdx, dragCreate, dragMove, tool]);

  const buildOperationsPayload = useCallback(() => {
    const planChanged =
      pagePlan.length !== initialPlanSnapshot.length ||
      pagePlan.some((p, i) => {
        const orig = initialPlanSnapshot[i];
        return !orig || p.kind !== orig.kind || p.sourcePage !== orig.sourcePage || p.rotateDelta !== 0;
      });

    const textBoxes = items
      .filter((it) => (it.kind === 'whiteout-text' || it.kind === 'text') && it.text.trim().length > 0)
      .map((it) => ({
        page: it.pageIndex + 1,
        rect: it.rect,
        normalized: true,
        text: it.text,
        whiteout: it.kind === 'whiteout-text',
        bgColor: [1.0, 1.0, 1.0] as [number, number, number],
        textColor: hexToRgb01(it.colorHex),
        role: it.role,
        align: it.align,
      }));

    const markups = items
      .filter((it) => it.kind === 'highlight' || it.kind === 'box' || it.kind === 'whiteout')
      .map((it) => ({
        page: it.pageIndex + 1,
        rect: it.rect,
        normalized: true,
        kind: it.kind as 'highlight' | 'box' | 'whiteout',
        color: it.kind === 'whiteout' ? ([1.0, 1.0, 1.0] as [number, number, number]) : hexToRgb01(it.colorHex),
        opacity: it.kind === 'highlight' ? 0.36 : 1.0,
        strokeWidth: 1.8,
      }));

    const metaChanged =
      metaTitle.trim() !== initialMeta.title.trim() ||
      metaAuthor.trim() !== initialMeta.author.trim() ||
      metaSubject.trim() !== initialMeta.subject.trim() ||
      metaKeywords.trim() !== initialMeta.keywords.trim();

    return {
      pagePlan: planChanged
        ? pagePlan.map((p) => ({
            kind: p.kind,
            sourcePage: p.sourcePage,
            rotateDelta: p.rotateDelta,
            width: p.kind === 'blank' ? p.width : undefined,
            height: p.kind === 'blank' ? p.height : undefined,
          }))
        : undefined,
      textBoxes,
      markups,
      metadata: metaChanged
        ? {
            title: metaTitle.trim(),
            author: metaAuthor.trim(),
            subject: metaSubject.trim(),
            keywords: metaKeywords.trim(),
          }
        : undefined,
    };
  }, [initialMeta, initialPlanSnapshot, items, metaAuthor, metaKeywords, metaSubject, metaTitle, pagePlan]);

  const submitSave = useCallback(
    async (mode: 'in_place' | 'copy' | 'export_only') => {
      if (saving) return;
      let saveAsPath: string | undefined;
      if (mode === 'export_only') {
        const safeBase = (metaTitle.trim() || selected?.title || 'edited').replace(/[\\/:*?"<>|]+/g, '_');
        const defaultName = safeBase.endsWith('.pdf') ? safeBase : `${safeBase}.pdf`;
        const bridge = window.__READX_FILE_EDITOR__;
        if (bridge?.saveDialog) {
          const chosen = await bridge.saveDialog({
            defaultName,
            format: 'pdf',
            directory: sourcePath ?? undefined,
          });
          if (!chosen) return;
          saveAsPath = chosen;
        } else {
          setNotice('当前处于浏览器环境，请使用「保存覆盖」或「另存为书库副本」');
          return;
        }
      }

      setSaving(true);
      setError('');
      setNotice('');
      try {
        const operations = buildOperationsPayload();
        const res = await api.editPdfDocument(documentKey, {
          operations,
          saveAsCopy: mode === 'copy',
          exportOnly: mode === 'export_only',
          saveAsPath,
          syncSourcePath: true,
        });
        if (mode === 'export_only') {
          setNotice(`已另存到本地：${res.savedPath || saveAsPath}`);
          onSaved({ mode: 'export_only' });
        } else if (mode === 'copy') {
          onSaved({ mode: 'copy', newDocumentKey: res.document?.key });
          onClose();
        } else {
          onSaved({ mode: 'in_place' });
          onClose();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [buildOperationsPayload, documentKey, metaTitle, onClose, onSaved, saving, selected?.title, sourcePath],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void submitSave('in_place');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, submitSave]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="PDF 文档编辑器"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 120,
        background: 'rgba(10, 12, 18, 0.72)',
        backdropFilter: 'blur(12px)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* 顶栏 */}
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '10px 18px',
          background: 'var(--surface-1, #ffffff)',
          borderBottom: '1px solid var(--border-subtle, rgba(120,120,130,0.2))',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <Icon name="pen" size={16} />
          <strong style={{ fontSize: 14.5 }}>PDF 文档编辑器</strong>
          <span
            style={{
              fontSize: 12.5,
              opacity: 0.72,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              maxWidth: 340,
            }}
            title={sourcePath || selected?.title || ''}
          >
            {selected?.title || documentKey}
            {sourcePath ? ` · 已关联本地文件` : ''}
          </span>
        </div>

        {/* 中部编辑工具切换 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {(
            [
              { id: 'select', label: '选择移动' },
              { id: 'whiteout-text', label: '白底改字' },
              { id: 'text', label: '自由文本框' },
              { id: 'highlight', label: '荧光高亮' },
              { id: 'box', label: '矩形线框' },
              { id: 'whiteout', label: '橡皮擦遮盖' },
            ] as Array<{ id: EditorTool; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              className={`rx-btn ${tool === t.id ? 'primary' : 'ghost'} sm`}
              onClick={() => setTool(t.id)}
            >
              {t.label}
            </button>
          ))}

          <span style={{ opacity: 0.25, padding: '0 2px' }}>|</span>
          {COLOR_PRESETS.map((c) => (
            <button
              key={c.hex}
              type="button"
              aria-label={c.label}
              title={c.label}
              onClick={() => {
                setActiveColor(c.hex);
                if (selectedItemId) {
                  setItems((prev) =>
                    prev.map((it) => (it.id === selectedItemId ? { ...it, colorHex: c.hex } : it)),
                  );
                }
              }}
              style={{
                width: 18,
                height: 18,
                borderRadius: '50%',
                background: c.hex,
                border: activeColor === c.hex ? '2px solid #2563eb' : '1px solid rgba(0,0,0,0.25)',
                cursor: 'pointer',
              }}
            />
          ))}

          <span style={{ opacity: 0.25, padding: '0 2px' }}>|</span>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => setZoom((z) => Math.max(0.65, Number((z - 0.15).toFixed(2))))}
          >
            <Icon name="minus" size={12} />
          </button>
          <span style={{ fontSize: 12, minWidth: 42, textAlign: 'center' }}>{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => setZoom((z) => Math.min(2.0, Number((z + 0.15).toFixed(2))))}
          >
            <Icon name="plus" size={12} />
          </button>
        </div>

        {/* 右侧保存动作 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button
            variant="primary"
            size="sm"
            disabled={saving || loading}
            onClick={() => void submitSave('in_place')}
            title={sourcePath ? `保存修改并同步写回 ${sourcePath} (Ctrl+S)` : '原地保存修改至当前 PDF (Ctrl+S)'}
          >
            <Icon name={saving ? 'loader' : 'check'} size={13} />
            <span>{saving ? '处理中…' : '保存修改'}</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={saving || loading}
            onClick={() => void submitSave('copy')}
            title="保留原文档不变，另存为书库中的新 PDF 文档"
          >
            <Icon name="filePlus" size={13} />
            <span>另存为副本</span>
          </Button>
          {window.__READX_FILE_EDITOR__?.saveDialog ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={saving || loading}
              onClick={() => void submitSave('export_only')}
              title="直接将编辑后的 PDF 另存到本地磁盘"
            >
              <Icon name="folder" size={13} />
              <span>另存到本地</span>
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="关闭编辑器">
            <Icon name="x" size={15} />
          </Button>
        </div>
      </header>

      {error ? (
        <div style={{ padding: '8px 18px', background: 'rgba(239,68,68,0.14)', color: '#ef4444', fontSize: 12.5 }}>
          {error}
        </div>
      ) : null}
      {notice ? (
        <div style={{ padding: '6px 18px', background: 'rgba(16,185,129,0.14)', color: '#10b981', fontSize: 12.5 }}>
          {notice}
        </div>
      ) : null}

      {/* 主体双栏：左侧页面编排与属性 + 中央可视化 PDF 编辑画布 */}
      <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {/* 左侧栏 */}
        <aside
          style={{
            width: 276,
            flexShrink: 0,
            background: 'var(--surface-1, #ffffff)',
            borderRight: '1px solid var(--border-subtle, rgba(120,120,130,0.2))',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
          }}
        >
          <div
            style={{
              display: 'flex',
              padding: 8,
              gap: 6,
              borderBottom: '1px solid var(--border-subtle, rgba(120,120,130,0.14))',
            }}
          >
            <button
              type="button"
              className={`rx-btn ${leftTab === 'pages' ? 'primary' : 'ghost'} sm`}
              style={{ flex: 1 }}
              onClick={() => setLeftTab('pages')}
            >
              页面编排 ({pagePlan.length})
            </button>
            <button
              type="button"
              className={`rx-btn ${leftTab === 'meta' ? 'primary' : 'ghost'} sm`}
              style={{ flex: 1 }}
              onClick={() => setLeftTab('meta')}
            >
              文档属性
            </button>
          </div>

          {leftTab === 'pages' ? (
            <div style={{ flex: 1, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="rx-btn ghost sm"
                  style={{ flex: 1 }}
                  onClick={() => insertBlankPageAfter(-1)}
                >
                  <Icon name="plus" size={12} /> 首页前插空白页
                </button>
                <button
                  type="button"
                  className="rx-btn ghost sm"
                  onClick={() => {
                    setPagePlan(initialPlanSnapshot);
                    setActiveIdx(0);
                  }}
                  title="还原页面顺序与旋转"
                >
                  <Icon name="reset" size={12} />
                </button>
              </div>

              {pagePlan.map((entry, idx) => {
                const active = idx === activeIdx;
                const pageOverlayCount = items.filter((it) => it.pageIndex === idx).length;
                return (
                  <div
                    key={entry.uid}
                    onClick={() => setActiveIdx(idx)}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 10,
                      border: active
                        ? '1.5px solid var(--accent, #2563eb)'
                        : '1px solid var(--border-subtle, rgba(120,120,130,0.18))',
                      background: active ? 'rgba(37, 99, 235, 0.08)' : 'transparent',
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5 }}>
                      <strong>
                        第 {idx + 1} 页{' '}
                        <span style={{ fontWeight: 400, opacity: 0.68 }}>
                          {entry.kind === 'blank' ? '(新增空白页)' : `(原 P.${entry.sourcePage})`}
                        </span>
                      </strong>
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                        {entry.rotateDelta !== 0 ? (
                          <span style={{ fontSize: 11, color: '#2563eb' }}>+{entry.rotateDelta}°</span>
                        ) : null}
                        {pageOverlayCount > 0 ? (
                          <span
                            style={{
                              fontSize: 10.5,
                              padding: '0 6px',
                              borderRadius: 999,
                              background: 'rgba(37,99,235,0.14)',
                            }}
                          >
                            {pageOverlayCount} 处修改
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="rx-btn ghost sm"
                        onClick={() => rotatePageAt(idx, -90)}
                        title="逆时针旋转 90°"
                      >
                        ↺ 90°
                      </button>
                      <button
                        type="button"
                        className="rx-btn ghost sm"
                        onClick={() => rotatePageAt(idx, 90)}
                        title="顺时针旋转 90°"
                      >
                        ↻ 90°
                      </button>
                      <button
                        type="button"
                        className="rx-btn ghost sm"
                        disabled={idx === 0}
                        onClick={() => movePageAt(idx, -1)}
                        title="上移一页"
                      >
                        <Icon name="up" size={12} />
                      </button>
                      <button
                        type="button"
                        className="rx-btn ghost sm"
                        disabled={idx === pagePlan.length - 1}
                        onClick={() => movePageAt(idx, 1)}
                        title="下移一页"
                      >
                        <Icon name="down" size={12} />
                      </button>
                      <button
                        type="button"
                        className="rx-btn ghost sm"
                        onClick={() => insertBlankPageAfter(idx)}
                        title="在此页后插入空白页"
                      >
                        <Icon name="plus" size={12} />
                      </button>
                      <button
                        type="button"
                        className="rx-btn ghost sm"
                        disabled={pagePlan.length <= 1}
                        onClick={() => deletePageAt(idx)}
                        title="删除此页"
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="rx-field">
                <label style={{ fontSize: 12, fontWeight: 600 }}>文档标题 (Title)</label>
                <input value={metaTitle} onChange={(e) => setMetaTitle(e.target.value)} placeholder="PDF 标题" />
              </div>
              <div className="rx-field">
                <label style={{ fontSize: 12, fontWeight: 600 }}>作者 (Author)</label>
                <input
                  value={metaAuthor}
                  onChange={(e) => setMetaAuthor(e.target.value)}
                  placeholder="多位作者用逗号分隔"
                />
              </div>
              <div className="rx-field">
                <label style={{ fontSize: 12, fontWeight: 600 }}>主题 / 摘要说明 (Subject)</label>
                <input value={metaSubject} onChange={(e) => setMetaSubject(e.target.value)} placeholder="文档主题" />
              </div>
              <div className="rx-field">
                <label style={{ fontSize: 12, fontWeight: 600 }}>关键词 (Keywords)</label>
                <input value={metaKeywords} onChange={(e) => setMetaKeywords(e.target.value)} placeholder="关键词" />
              </div>
              {sourcePath ? (
                <div style={{ fontSize: 11.5, opacity: 0.72, wordBreak: 'break-all' }}>
                  关联本地路径：{sourcePath}
                </div>
              ) : null}
            </div>
          )}
        </aside>

        {/* 中央画布与顶部选中对象属性条 */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {/* 选中批注/改字框内联编辑栏 */}
          {selectedItem ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '7px 16px',
                background: 'var(--surface-1, #ffffff)',
                borderBottom: '1px solid var(--border-subtle, rgba(120,120,130,0.18))',
                flexWrap: 'wrap',
                fontSize: 12.5,
              }}
            >
              <strong>
                {selectedItem.kind === 'whiteout-text'
                  ? '白底改字框'
                  : selectedItem.kind === 'text'
                    ? '自由文本框'
                    : selectedItem.kind === 'highlight'
                      ? '荧光高亮'
                      : selectedItem.kind === 'box'
                        ? '矩形线框'
                        : '橡皮擦遮盖'}
              </strong>
              {(selectedItem.kind === 'whiteout-text' || selectedItem.kind === 'text') ? (
                <>
                  <input
                    value={selectedItem.text}
                    onChange={(e) => {
                      const val = e.target.value;
                      setItems((prev) =>
                        prev.map((it) => (it.id === selectedItem.id ? { ...it, text: val } : it)),
                      );
                    }}
                    placeholder="输入要写入 PDF 的中英文内容…"
                    style={{
                      flex: '1 1 240px',
                      padding: '4px 10px',
                      borderRadius: 6,
                      border: '1px solid rgba(120,120,130,0.3)',
                      background: 'transparent',
                      color: 'inherit',
                    }}
                  />
                  <select
                    value={selectedItem.role}
                    onChange={(e) => {
                      const role = e.target.value as OverlayDraftItem['role'];
                      setItems((prev) =>
                        prev.map((it) => (it.id === selectedItem.id ? { ...it, role } : it)),
                      );
                    }}
                    style={{ padding: '4px 6px', borderRadius: 6, background: 'transparent', color: 'inherit' }}
                  >
                    <option value="body">正文大小</option>
                    <option value="heading">小标题</option>
                    <option value="title">大标题</option>
                    <option value="note">紧凑小字</option>
                  </select>
                  <select
                    value={selectedItem.align}
                    onChange={(e) => {
                      const align = e.target.value as OverlayDraftItem['align'];
                      setItems((prev) =>
                        prev.map((it) => (it.id === selectedItem.id ? { ...it, align } : it)),
                      );
                    }}
                    style={{ padding: '4px 6px', borderRadius: 6, background: 'transparent', color: 'inherit' }}
                  >
                    <option value="left">左对齐</option>
                    <option value="center">居中</option>
                    <option value="justify">两端对齐</option>
                  </select>
                </>
              ) : null}
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  setItems((prev) => prev.filter((it) => it.id !== selectedItem.id));
                  setSelectedItemId(null);
                }}
              >
                <Icon name="trash" size={12} /> 删除此项
              </Button>
            </div>
          ) : (
            <div
              style={{
                padding: '6px 16px',
                fontSize: 12,
                color: '#e5e7eb',
                background: 'rgba(20, 24, 34, 0.55)',
              }}
            >
              提示：在页面上按住鼠标拖拽即可绘制「
              {tool === 'whiteout-text'
                ? '白底遮盖改字框（覆盖原 PDF 文字并写入新中英文）'
                : tool === 'text'
                  ? '透明背景批注文本框'
                  : tool === 'highlight'
                    ? '半透明荧光高亮'
                    : tool === 'box'
                      ? '矩形标记线框'
                      : tool === 'whiteout'
                        ? '纯白橡皮擦遮盖块'
                        : '点击已有编辑框可移动、缩放或修改文字'}
              」。
            </div>
          )}

          {/* 滚动舞台 */}
          <div
            style={{
              flex: 1,
              overflow: 'auto',
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'flex-start',
              padding: 24,
            }}
          >
            {loading ? (
              <div style={{ color: '#ffffff', padding: 40, fontSize: 14 }}>正在解析 PDF 页面几何结构…</div>
            ) : (
              <div
                ref={stageWrapRef}
                onPointerDown={handleStagePointerDown}
                onPointerMove={handleStagePointerMove}
                onPointerUp={handleStagePointerUp}
                style={{
                  position: 'relative',
                  width: stageSize.width,
                  height: stageSize.height,
                  boxShadow: '0 18px 48px rgba(0, 0, 0, 0.42)',
                  background: '#ffffff',
                  userSelect: 'none',
                  cursor: tool === 'select' ? 'default' : 'crosshair',
                }}
              >
                <canvas ref={canvasRef} style={{ display: 'block', width: stageSize.width, height: stageSize.height }} />

                {/* 当前页叠加对象预览层 */}
                {activePageItems.map((it) => {
                  const [x0, y0, x1, y1] = it.rect;
                  const isSel = it.id === selectedItemId;
                  const isTextKind = it.kind === 'whiteout-text' || it.kind === 'text';
                  return (
                    <div
                      key={it.id}
                      data-pdf-overlay-item="1"
                      onPointerDown={(ev) => {
                        ev.stopPropagation();
                        setSelectedItemId(it.id);
                        const [nx, ny] = toNormalizedPoint(ev.clientX, ev.clientY);
                        stageWrapRef.current?.setPointerCapture(ev.pointerId);
                        setDragMove({
                          id: it.id,
                          mode: 'move',
                          startX: nx,
                          startY: ny,
                          origRect: it.rect,
                        });
                      }}
                      style={{
                        position: 'absolute',
                        left: `${x0 * 100}%`,
                        top: `${y0 * 100}%`,
                        width: `${(x1 - x0) * 100}%`,
                        height: `${(y1 - y0) * 100}%`,
                        boxSizing: 'border-box',
                        cursor: 'move',
                        background:
                          it.kind === 'whiteout-text' || it.kind === 'whiteout'
                            ? '#ffffff'
                            : it.kind === 'highlight'
                              ? `${it.colorHex}5c`
                              : 'transparent',
                        border:
                          it.kind === 'box'
                            ? `2px solid ${it.colorHex}`
                            : isSel
                              ? '1.5px dashed #2563eb'
                              : '1px dashed rgba(37,99,235,0.45)',
                        color: isTextKind ? it.colorHex : 'transparent',
                        padding: isTextKind ? '2px 4px' : 0,
                        overflow: 'hidden',
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent:
                          it.align === 'center' ? 'center' : 'flex-start',
                        textAlign: it.align === 'center' ? 'center' : 'left',
                        fontSize:
                          it.role === 'title'
                            ? Math.max(14, 17 * zoom)
                            : it.role === 'heading'
                              ? Math.max(12, 13.5 * zoom)
                              : Math.max(10, 11 * zoom),
                        lineHeight: 1.25,
                      }}
                    >
                      {isTextKind ? (
                        <span style={{ pointerEvents: 'none', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {it.text}
                        </span>
                      ) : null}

                      {/* 右下角缩放手柄 */}
                      {isSel ? (
                        <div
                          onPointerDown={(ev) => {
                            ev.stopPropagation();
                            const [nx, ny] = toNormalizedPoint(ev.clientX, ev.clientY);
                            stageWrapRef.current?.setPointerCapture(ev.pointerId);
                            setDragMove({
                              id: it.id,
                              mode: 'resize',
                              startX: nx,
                              startY: ny,
                              origRect: it.rect,
                            });
                          }}
                          style={{
                            position: 'absolute',
                            right: 0,
                            bottom: 0,
                            width: 11,
                            height: 11,
                            background: '#2563eb',
                            borderRadius: '2px 0 0 0',
                            cursor: 'nwse-resize',
                          }}
                        />
                      ) : null}
                    </div>
                  );
                })}

                {/* 正在拖拽创建的选框预览 */}
                {dragCreate ? (
                  <div
                    style={{
                      position: 'absolute',
                      left: `${Math.min(dragCreate.startX, dragCreate.curX) * 100}%`,
                      top: `${Math.min(dragCreate.startY, dragCreate.curY) * 100}%`,
                      width: `${Math.abs(dragCreate.curX - dragCreate.startX) * 100}%`,
                      height: `${Math.abs(dragCreate.curY - dragCreate.startY) * 100}%`,
                      border: '1.5px dashed #2563eb',
                      background: 'rgba(37, 99, 235, 0.12)',
                      pointerEvents: 'none',
                    }}
                  />
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
