import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api } from '../../api/client';
import { downloadBlob } from '../../lib/download';
import { MathText } from '../FormulaContent';
import { Icon } from '../ui/Icon';
import { Button, Segmented } from '../ui/Primitives';

export type MarkdownEditorViewMode = 'edit' | 'split' | 'preview';

interface ParsedBlock {
  kind: 'heading' | 'code' | 'math' | 'quote' | 'table' | 'list' | 'hr' | 'paragraph';
  level?: number;
  headingOrdinal?: number;
  lang?: string;
  text: string;
  rows?: string[][];
  items?: Array<{ text: string; checked?: boolean; ordered?: boolean; lineIndex: number }>;
  startLine: number;
}

function parseMarkdownBlocks(source: string): ParsedBlock[] {
  const lines = source.split('\n');
  const blocks: ParsedBlock[] = [];
  let i = 0;
  let headingSeq = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block ```
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const startLine = i;
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({
        kind: 'code',
        lang,
        text: codeLines.join('\n'),
        startLine,
      });
      continue;
    }

    // Display math block $$ ... $$
    if (trimmed.startsWith('$$')) {
      const startLine = i;
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        blocks.push({
          kind: 'math',
          text: trimmed,
          startLine,
        });
        i += 1;
        continue;
      }
      const mathLines: string[] = [rawLine];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        mathLines.push(cur);
        i += 1;
        if (cur.trim().endsWith('$$')) break;
      }
      blocks.push({
        kind: 'math',
        text: mathLines.join('\n'),
        startLine,
      });
      continue;
    }

    // Horizontal rule
    if (/^(---|\*\*\*|___)\s*$/.test(trimmed)) {
      blocks.push({ kind: 'hr', text: '', startLine: i });
      i += 1;
      continue;
    }

    // Heading #..######
    const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const text = hMatch[2]!.trim();
      if (level <= 3) headingSeq += 1;
      blocks.push({
        kind: 'heading',
        level,
        headingOrdinal: level <= 3 ? headingSeq : undefined,
        text,
        startLine: i,
      });
      i += 1;
      continue;
    }

    // GFM Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1] ?? '')
    ) {
      const startLine = i;
      const splitRow = (rowStr: string) =>
        rowStr
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const rows: string[][] = [splitRow(rawLine)];
      i += 2; // skip separator row
      while (i < lines.length && (lines[i] ?? '').trim().includes('|')) {
        rows.push(splitRow(lines[i] ?? ''));
        i += 1;
      }
      blocks.push({
        kind: 'table',
        text: '',
        rows,
        startLine,
      });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const startLine = i;
      const qLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        qLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({
        kind: 'quote',
        text: qLines.join('\n'),
        startLine,
      });
      continue;
    }

    // Bullet / Ordered / Task list
    const listMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(rawLine);
    if (listMatch) {
      const startLine = i;
      const items: Array<{ text: string; checked?: boolean; ordered?: boolean; lineIndex: number }> = [];
      while (i < lines.length) {
        const lm = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[i] ?? '');
        if (!lm) break;
        const marker = lm[2] ?? '-';
        const body = lm[3] ?? '';
        const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(body);
        if (taskMatch) {
          items.push({
            text: taskMatch[2] ?? '',
            checked: taskMatch[1]!.toLowerCase() === 'x',
            ordered: false,
            lineIndex: i,
          });
        } else {
          items.push({
            text: body,
            ordered: /\d+\./.test(marker),
            lineIndex: i,
          });
        }
        i += 1;
      }
      blocks.push({
        kind: 'list',
        text: '',
        items,
        startLine,
      });
      continue;
    }

    // Regular paragraph
    const startLine = i;
    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      const ct = cur.trim();
      if (
        !ct ||
        ct.startsWith('```') ||
        ct.startsWith('$$') ||
        ct.startsWith('>') ||
        /^(#{1,6})\s+/.test(ct) ||
        /^(---|\*\*\*|___)\s*$/.test(ct) ||
        /^(\s*)([-*+]|\d+\.)\s+/.test(cur)
      ) {
        break;
      }
      pLines.push(cur);
      i += 1;
    }
    blocks.push({
      kind: 'paragraph',
      text: pLines.join('\n'),
      startLine,
    });
  }

  return blocks;
}

function sanitizeMarkdownHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return trimmed;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) {
    return trimmed;
  }
  const scheme = schemeMatch[1]?.toLowerCase();
  return scheme === 'http' || scheme === 'https' || scheme === 'mailto' ? trimmed : null;
}

function sanitizeMarkdownImageSrc(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return trimmed;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) {
    return trimmed;
  }
  const scheme = schemeMatch[1]?.toLowerCase();
  if (scheme === 'http' || scheme === 'https') {
    return trimmed;
  }
  if (scheme === 'data' && /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function renderInlineMarkdown(text: string): ReactNode[] {
  // Split inline code, bold, italic, strikethrough, links, images, and delegate math ($...$) to MathText
  const tokenRegex = /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\))/g;
  const out: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let seq = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const plain = text.slice(lastIndex, match.index);
      out.push(<MathText key={`t-${seq++}`} text={plain} />);
    }
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      out.push(
        <code
          key={`c-${seq++}`}
          style={{
            padding: '1px 5px',
            borderRadius: 5,
            fontSize: '0.9em',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            background: 'rgba(120, 120, 130, 0.14)',
          }}
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push(<strong key={`b-${seq++}`}>{renderInlineMarkdown(tok.slice(2, -2))}</strong>);
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      out.push(<del key={`s-${seq++}`}>{renderInlineMarkdown(tok.slice(2, -2))}</del>);
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      out.push(<em key={`i-${seq++}`}>{renderInlineMarkdown(tok.slice(1, -1))}</em>);
    } else if (tok.startsWith('![')) {
      const imgM = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(tok);
      if (imgM && imgM[2]) {
        const safeSrc = sanitizeMarkdownImageSrc(imgM[2]);
        if (safeSrc) {
          out.push(
            <img
              key={`img-${seq++}`}
              src={safeSrc}
              alt={imgM[1] || '图片'}
              style={{ maxWidth: '100%', borderRadius: 8, margin: '8px 0' }}
            />,
          );
        } else {
          out.push(<span key={`img-blocked-${seq++}`}>{imgM[1] || tok}</span>);
        }
      }
    } else if (tok.startsWith('[')) {
      const linkM = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (linkM && linkM[2]) {
        const safeHref = sanitizeMarkdownHref(linkM[2]);
        if (safeHref) {
          out.push(
            <a
              key={`a-${seq++}`}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--accent, #2563eb)', textDecoration: 'underline' }}
            >
              {linkM[1]}
            </a>,
          );
        } else {
          out.push(<span key={`a-blocked-${seq++}`}>{linkM[1]}</span>);
        }
      }
    }
    lastIndex = match.index + tok.length;
  }

  if (lastIndex < text.length) {
    out.push(<MathText key={`t-${seq++}`} text={text.slice(lastIndex)} />);
  }
  return out;
}

export interface MarkdownDocumentEditorProps {
  documentKey: string;
  selected: DocumentSummary | null;
  activeSectionOrdinal?: number;
  onSaved?: () => void;
}

export function MarkdownDocumentEditor({
  documentKey,
  selected,
  activeSectionOrdinal,
  onSaved,
}: MarkdownDocumentEditorProps) {
  const [viewMode, setViewMode] = useState<MarkdownEditorViewMode>(() =>
    typeof window !== 'undefined' && window.innerWidth < 920 ? 'edit' : 'split',
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [title, setTitle] = useState(selected?.title ?? '');
  const [savedTitle, setSavedTitle] = useState(selected?.title ?? '');
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [sourcePath, setSourcePath] = useState<string | null>(selected?.sourcePath ?? null);
  const [saving, setSaving] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [statusNotice, setStatusNotice] = useState('');
  const [previewFontSize, setPreviewFontSize] = useState(16);
  const [copiedBlockIdx, setCopiedBlockIdx] = useState<number | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError('');
    setStatusNotice('');
    void api
      .getMarkdownDocument(documentKey, ctrl.signal)
      .then((res) => {
        if (cancelled) return;
        setTitle(res.title || selected?.title || '未命名文档');
        setSavedTitle(res.title || selected?.title || '未命名文档');
        setContent(res.content ?? '');
        setSavedContent(res.content ?? '');
        setSourcePath(res.sourcePath ?? selected?.sourcePath ?? null);
      })
      .catch((err) => {
        if (cancelled || ctrl.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [documentKey]);

  const dirty = content !== savedContent || title.trim() !== savedTitle.trim();

  const stats = useMemo(() => {
    const lines = content ? content.split('\n').length : 0;
    const chars = content.replace(/\s+/g, '').length;
    const words = (content.match(/[\u4e00-\u9fff]|[A-Za-z0-9_]+/g) ?? []).length;
    return { lines, chars, words };
  }, [content]);

  const parsedBlocks = useMemo(() => parseMarkdownBlocks(content), [content]);

  // 左侧目录点击跳节时自动滚动预览与源码位置
  useEffect(() => {
    if (!activeSectionOrdinal || activeSectionOrdinal < 1) return;
    const el = previewRef.current?.querySelector<HTMLElement>(
      `[data-md-heading-ordinal="${activeSectionOrdinal}"]`,
    );
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    const targetBlock = parsedBlocks.find(
      (b) => b.kind === 'heading' && b.headingOrdinal === activeSectionOrdinal,
    );
    if (targetBlock && textareaRef.current) {
      const beforeLines = content.split('\n').slice(0, targetBlock.startLine).join('\n');
      const charPos = beforeLines.length + (targetBlock.startLine > 0 ? 1 : 0);
      textareaRef.current.setSelectionRange(charPos, charPos);
    }
  }, [activeSectionOrdinal]);

  const handleSave = useCallback(
    async (explicitSaveAsPath?: string) => {
      if (saving) return;
      setSaving(true);
      setStatusNotice('');
      try {
        const res = await api.saveMarkdownDocument(documentKey, {
          content,
          title: title.trim() || undefined,
          saveAsPath: explicitSaveAsPath,
          syncSourcePath: true,
        });
        setSavedContent(content);
        setSavedTitle(res.title);
        setTitle(res.title);
        setSourcePath(res.sourcePath ?? null);
        if (res.warning) {
          setStatusNotice(res.warning);
        } else if (res.savedToSourcePath && res.sourcePath) {
          setStatusNotice('已保存并同步写回本地文件');
        } else {
          setStatusNotice('已保存至书库');
        }
        onSaved?.();
      } catch (err) {
        setStatusNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSaving(false);
      }
    },
    [content, documentKey, onSaved, saving, title],
  );

  const handleSaveAsLocal = useCallback(async () => {
    const safeBase = (title.trim() || selected?.title || 'note').replace(/[\\/:*?"<>|]+/g, '_');
    const ext = selected?.format === 'txt' ? 'txt' : 'md';
    const defaultName = safeBase.endsWith(`.${ext}`) ? safeBase : `${safeBase}.${ext}`;
    const bridge = window.__READX_FILE_EDITOR__;
    if (bridge?.saveDialog) {
      const chosen = await bridge.saveDialog({
        defaultName,
        format: ext,
        directory: sourcePath ?? undefined,
      });
      if (!chosen) return;
      await handleSave(chosen);
      return;
    }
    // 浏览器环境兜底：直接触发下载 .md 文件并同时保存书库
    await handleSave();
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    downloadBlob(blob, defaultName);
  }, [content, handleSave, selected?.format, selected?.title, sourcePath, title]);

  const handleExportPdf = useCallback(async () => {
    if (exportingPdf) return;
    setExportingPdf(true);
    setStatusNotice('');
    try {
      const safeBase = (title.trim() || selected?.title || 'note').replace(/[\\/:*?"<>|]+/g, '_');
      const bridge = window.__READX_FILE_EDITOR__;
      if (bridge?.saveDialog) {
        const chosen = await bridge.saveDialog({
          defaultName: `${safeBase}.pdf`,
          format: 'pdf',
          directory: sourcePath ?? undefined,
        });
        if (!chosen) {
          setExportingPdf(false);
          return;
        }
        const res = await api.exportMarkdownAsPdf(documentKey, {
          content,
          title: title.trim() || selected?.title,
          saveAsPath: chosen,
        });
        if (res.savedPath) {
          setStatusNotice(`已导出 PDF：${res.savedPath}`);
        }
      } else {
        await api.exportMarkdownAsPdf(documentKey, {
          content,
          title: title.trim() || selected?.title,
        });
        setStatusNotice('已导出 PDF 文档');
      }
    } catch (err) {
      setStatusNotice(`导出 PDF 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExportingPdf(false);
    }
  }, [content, documentKey, exportingPdf, selected?.title, sourcePath, title]);

  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) {
          void handleSaveAsLocal();
        } else {
          void handleSave();
        }
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [handleSave, handleSaveAsLocal]);

  const applyWrapOrInsert = useCallback(
    (prefix: string, suffix = '', placeholder = '') => {
      const ta = textareaRef.current;
      if (!ta) {
        setContent((cur) => `${cur}${cur.endsWith('\n') || !cur ? '' : '\n'}${prefix}${placeholder}${suffix}`);
        return;
      }
      const start = ta.selectionStart ?? 0;
      const end = ta.selectionEnd ?? 0;
      const selectedText = content.slice(start, end) || placeholder;
      const next = content.slice(0, start) + prefix + selectedText + suffix + content.slice(end);
      setContent(next);
      requestAnimationFrame(() => {
        ta.focus();
        const selStart = start + prefix.length;
        const selEnd = selStart + selectedText.length;
        ta.setSelectionRange(selStart, selEnd);
      });
    },
    [content],
  );

  const applyLinePrefix = useCallback(
    (linePrefix: string) => {
      const ta = textareaRef.current;
      if (!ta) return;
      const start = ta.selectionStart ?? 0;
      const lineStart = content.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const next = content.slice(0, lineStart) + linePrefix + content.slice(lineStart);
      setContent(next);
      requestAnimationFrame(() => {
        ta.focus();
        ta.setSelectionRange(start + linePrefix.length, start + linePrefix.length);
      });
    },
    [content],
  );

  const handleEditorKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'b') {
          e.preventDefault();
          applyWrapOrInsert('**', '**', '加粗文本');
          return;
        }
        if (k === 'i') {
          e.preventDefault();
          applyWrapOrInsert('*', '*', '斜体文本');
          return;
        }
        if (k === 'k') {
          e.preventDefault();
          applyWrapOrInsert('[', '](https://)', '链接标题');
          return;
        }
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        applyWrapOrInsert('  ', '', '');
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        const ta = e.currentTarget;
        const pos = ta.selectionStart ?? 0;
        if (pos !== (ta.selectionEnd ?? 0)) return;
        const lineStart = content.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
        const curLine = content.slice(lineStart, pos);
        const taskM = /^(\s*[-*+]\s+)\[[ xX]\]\s+(.+)$/.exec(curLine);
        if (taskM) {
          e.preventDefault();
          const ins = `\n${taskM[1]}[ ] `;
          const next = content.slice(0, pos) + ins + content.slice(pos);
          setContent(next);
          requestAnimationFrame(() => {
            ta.setSelectionRange(pos + ins.length, pos + ins.length);
          });
          return;
        }
        const bulletM = /^(\s*[-*+]\s+)(.+)$/.exec(curLine);
        if (bulletM && !curLine.includes('[ ]')) {
          e.preventDefault();
          const ins = `\n${bulletM[1]}`;
          const next = content.slice(0, pos) + ins + content.slice(pos);
          setContent(next);
          requestAnimationFrame(() => {
            ta.setSelectionRange(pos + ins.length, pos + ins.length);
          });
          return;
        }
        const numM = /^(\s*)(\d+)\.\s+(.+)$/.exec(curLine);
        if (numM) {
          e.preventDefault();
          const nextNum = Number(numM[2]) + 1;
          const ins = `\n${numM[1]}${nextNum}. `;
          const next = content.slice(0, pos) + ins + content.slice(pos);
          setContent(next);
          requestAnimationFrame(() => {
            ta.setSelectionRange(pos + ins.length, pos + ins.length);
          });
        }
      }
    },
    [applyWrapOrInsert, content],
  );

  const toggleTaskItemAtLine = useCallback((lineIndex: number) => {
    setContent((prev) => {
      const lines = prev.split('\n');
      const target = lines[lineIndex];
      if (target === undefined) return prev;
      if (/\[ \]/.test(target)) {
        lines[lineIndex] = target.replace(/\[ \]/, '[x]');
      } else if (/\[[xX]\]/.test(target)) {
        lines[lineIndex] = target.replace(/\[[xX]\]/, '[ ]');
      }
      return lines.join('\n');
    });
  }, []);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm opacity-70">
        <Icon name="loader" size={16} />
        <span style={{ marginLeft: 8 }}>正在加载 Markdown 文档…</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="p-8 text-sm text-bad">
        加载文档失败：{loadError}
      </div>
    );
  }

  const isMarkdown = (selected?.format ?? 'md') !== 'txt';

  return (
    <div
      className="rx-md-editor-root"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        width: '100%',
        background: 'var(--surface-0, transparent)',
      }}
    >
      {/* 顶部文档标题、路径状态与主操作栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '8px 14px',
          borderBottom: '1px solid var(--border-subtle, rgba(120,120,130,0.16))',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: '1 1 260px' }}>
          <Icon name="file" size={15} />
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            aria-label="文档标题"
            placeholder="输入文档标题…"
            style={{
              fontWeight: 600,
              fontSize: 14,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              minWidth: 140,
              maxWidth: 320,
              color: 'inherit',
            }}
          />
          <span
            title={sourcePath || '尚未绑定外部路径，点击「另存到本地」可关联磁盘 .md 文件'}
            style={{
              fontSize: 11.5,
              opacity: 0.68,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              maxWidth: 320,
            }}
          >
            {sourcePath ? `本地文件：${sourcePath}` : '书库文档（可另存绑定本地路径）'}
          </span>
          {dirty ? (
            <span
              style={{
                fontSize: 11,
                padding: '1px 7px',
                borderRadius: 999,
                background: 'rgba(245, 158, 11, 0.16)',
                color: '#d97706',
                fontWeight: 500,
                flexShrink: 0,
              }}
            >
              未保存
            </span>
          ) : null}
          {statusNotice ? (
            <span style={{ fontSize: 11.5, opacity: 0.78, flexShrink: 0 }}>{statusNotice}</span>
          ) : null}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Segmented
            ariaLabel="Markdown 视图模式"
            value={viewMode}
            onChange={(v) => setViewMode(v as MarkdownEditorViewMode)}
            options={[
              { value: 'edit', label: '源码' },
              { value: 'split', label: '分栏预览' },
              { value: 'preview', label: '阅读预览' },
            ]}
          />
          <Button
            variant="primary"
            size="sm"
            disabled={saving}
            onClick={() => void handleSave()}
            title="保存到书库并同步写回本地文件 (Ctrl+S)"
          >
            <Icon name={saving ? 'loader' : 'check'} size={13} />
            <span>{saving ? '保存中…' : '保存'}</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={saving}
            onClick={() => void handleSaveAsLocal()}
            title="另存到本地磁盘路径 (Ctrl+Shift+S)"
          >
            <Icon name="folder" size={13} />
            <span>另存到本地</span>
          </Button>
          {isMarkdown ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={exportingPdf}
              onClick={() => void handleExportPdf()}
              title="排版导出为 PDF 文档"
            >
              <Icon name="export" size={13} />
              <span>{exportingPdf ? '导出中…' : '导出 PDF'}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Markdown 格式快捷工具栏（编辑与分栏模式下展示） */}
      {viewMode !== 'preview' ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '5px 14px',
            borderBottom: '1px solid var(--border-subtle, rgba(120,120,130,0.12))',
            flexWrap: 'wrap',
            fontSize: 12,
          }}
        >
          <button type="button" className="rx-btn ghost sm" onClick={() => applyLinePrefix('# ')} title="一级标题">
            H1
          </button>
          <button type="button" className="rx-btn ghost sm" onClick={() => applyLinePrefix('## ')} title="二级标题">
            H2
          </button>
          <button type="button" className="rx-btn ghost sm" onClick={() => applyLinePrefix('### ')} title="三级标题">
            H3
          </button>
          <span style={{ opacity: 0.25, padding: '0 2px' }}>|</span>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyWrapOrInsert('**', '**', '加粗文本')}
            title="粗体 (Ctrl+B)"
          >
            <b>B</b>
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyWrapOrInsert('*', '*', '斜体文本')}
            title="斜体 (Ctrl+I)"
          >
            <i>I</i>
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyWrapOrInsert('~~', '~~', '删除线')}
            title="删除线"
          >
            <s>S</s>
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyWrapOrInsert('`', '`', 'code')}
            title="行内代码"
          >
            <Icon name="code" size={13} />
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyWrapOrInsert('\n```python\n', '\n```\n', '# 代码示例')}
            title="插入代码块"
          >
            代码块
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyWrapOrInsert('$$\n', '\n$$', '\\mathcal{L} = \\|Ax - y\\|_2^2')}
            title="插入 LaTeX 公式块"
          >
            公式 $$
          </button>
          <span style={{ opacity: 0.25, padding: '0 2px' }}>|</span>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyLinePrefix('> ')}
            title="引用块"
          >
            <Icon name="quote" size={13} />
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyLinePrefix('- ')}
            title="无序列表"
          >
            <Icon name="list" size={13} />
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyLinePrefix('- [ ] ')}
            title="待办任务列表"
          >
            待办 [ ]
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() =>
              applyWrapOrInsert(
                '\n| 指标 | 基线方法 | 本文方法 |\n| --- | --- | --- |\n| PSNR (dB) | 31.2 | **34.8** |\n',
                '',
                '',
              )
            }
            title="插入 Markdown 表格"
          >
            <Icon name="table" size={13} />
          </button>
          <button
            type="button"
            className="rx-btn ghost sm"
            onClick={() => applyWrapOrInsert('[', '](https://)', '参考链接')}
            title="插入链接 (Ctrl+K)"
          >
            <Icon name="link" size={13} />
          </button>

          <div style={{ flex: 1 }} />
          <span style={{ fontSize: 11.5, opacity: 0.6 }}>
            {stats.words} 词 · {stats.chars} 字 · {stats.lines} 行
          </span>
        </div>
      ) : (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '5px 14px',
            borderBottom: '1px solid var(--border-subtle, rgba(120,120,130,0.12))',
            fontSize: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="rx-btn ghost sm"
              onClick={() => setPreviewFontSize((s) => Math.max(13, s - 1))}
            >
              A−
            </button>
            <span style={{ opacity: 0.75 }}>{previewFontSize}px</span>
            <button
              type="button"
              className="rx-btn ghost sm"
              onClick={() => setPreviewFontSize((s) => Math.min(24, s + 1))}
            >
              A＋
            </button>
          </div>
          <span style={{ fontSize: 11.5, opacity: 0.6 }}>
            {stats.words} 词 · {stats.chars} 字 · {stats.lines} 行
          </span>
        </div>
      )}

      {/* 主体：源码编辑器 / 实时分栏预览 */}
      <div
        style={{
          display: 'flex',
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
        }}
      >
        {viewMode !== 'preview' ? (
          <div
            style={{
              flex: viewMode === 'split' ? '1 1 50%' : '1 1 100%',
              minWidth: 0,
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              borderRight:
                viewMode === 'split'
                  ? '1px solid var(--border-subtle, rgba(120,120,130,0.16))'
                  : 'none',
            }}
          >
            <textarea
              ref={textareaRef}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              onKeyDown={handleEditorKeyDown}
              spellCheck={false}
              placeholder="输入 Markdown 内容（支持 # 标题、**加粗**、```代码块、$LaTeX$ 公式、表格与 - [ ] 任务列表）…"
              style={{
                flex: 1,
                width: '100%',
                resize: 'none',
                border: 'none',
                outline: 'none',
                padding: '18px 22px',
                background: 'transparent',
                color: 'inherit',
                fontSize: 14.5,
                lineHeight: 1.72,
                fontFamily:
                  'ui-monospace, "JetBrains Mono", "Cascadia Code", SFMono-Regular, Menlo, Consolas, "Noto Sans SC", monospace',
              }}
            />
          </div>
        ) : null}

        {viewMode !== 'edit' ? (
          <div
            ref={previewRef}
            className="epub-scroll"
            style={{
              flex: viewMode === 'split' ? '1 1 50%' : '1 1 100%',
              minWidth: 0,
              height: '100%',
              overflowY: 'auto',
              padding: viewMode === 'preview' ? '28px 44px' : '20px 26px',
              fontSize: previewFontSize,
              lineHeight: 1.78,
            }}
          >
            <article
              style={{
                maxWidth: viewMode === 'preview' ? 780 : '100%',
                margin: '0 auto',
              }}
            >
              {parsedBlocks.length === 0 ? (
                <p style={{ opacity: 0.5 }}>暂无内容，可在编辑区输入 Markdown 文本。</p>
              ) : (
                parsedBlocks.map((blk, idx) => {
                  if (blk.kind === 'heading') {
                    const lvl = blk.level ?? 1;
                    const sizes: Record<number, number> = {
                      1: 1.68,
                      2: 1.38,
                      3: 1.18,
                      4: 1.06,
                      5: 1.0,
                      6: 0.95,
                    };
                    return (
                      <div
                        key={idx}
                        data-md-heading-ordinal={blk.headingOrdinal}
                        style={{
                          fontSize: `${sizes[lvl] ?? 1.1}em`,
                          fontWeight: 700,
                          margin: lvl === 1 ? '0.4em 0 0.55em' : '1.1em 0 0.45em',
                          paddingBottom: lvl <= 2 ? 6 : 0,
                          borderBottom:
                            lvl === 1
                              ? '1px solid var(--border-subtle, rgba(120,120,130,0.18))'
                              : 'none',
                          lineHeight: 1.35,
                        }}
                      >
                        {renderInlineMarkdown(blk.text)}
                      </div>
                    );
                  }

                  if (blk.kind === 'hr') {
                    return (
                      <hr
                        key={idx}
                        style={{
                          border: 'none',
                          borderTop: '1px solid var(--border-subtle, rgba(120,120,130,0.22))',
                          margin: '1.4em 0',
                        }}
                      />
                    );
                  }

                  if (blk.kind === 'code') {
                    return (
                      <div
                        key={idx}
                        style={{
                          margin: '0.9em 0',
                          borderRadius: 10,
                          border: '1px solid var(--border-subtle, rgba(120,120,130,0.18))',
                          background: 'rgba(120, 120, 132, 0.08)',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '4px 12px',
                            fontSize: 11.5,
                            opacity: 0.72,
                            borderBottom: '1px solid var(--border-subtle, rgba(120,120,130,0.12))',
                          }}
                        >
                          <span>{blk.lang || 'code'}</span>
                          <button
                            type="button"
                            className="rx-btn ghost sm"
                            onClick={() => {
                              void navigator.clipboard?.writeText(blk.text);
                              setCopiedBlockIdx(idx);
                              window.setTimeout(() => setCopiedBlockIdx(null), 1500);
                            }}
                          >
                            <Icon name={copiedBlockIdx === idx ? 'check' : 'copy'} size={12} />
                            <span style={{ marginLeft: 4 }}>
                              {copiedBlockIdx === idx ? '已复制' : '复制'}
                            </span>
                          </button>
                        </div>
                        <pre
                          style={{
                            margin: 0,
                            padding: '12px 14px',
                            overflowX: 'auto',
                            fontSize: '0.88em',
                            lineHeight: 1.6,
                            fontFamily:
                              'ui-monospace, "JetBrains Mono", SFMono-Regular, Menlo, Consolas, monospace',
                          }}
                        >
                          <code>{blk.text}</code>
                        </pre>
                      </div>
                    );
                  }

                  if (blk.kind === 'math') {
                    return (
                      <div key={idx} style={{ margin: '1em 0', overflowX: 'auto' }}>
                        <MathText text={blk.text} />
                      </div>
                    );
                  }

                  if (blk.kind === 'quote') {
                    return (
                      <blockquote
                        key={idx}
                        style={{
                          margin: '0.9em 0',
                          padding: '6px 14px',
                          borderLeft: '3px solid var(--accent, #3b82f6)',
                          background: 'rgba(120, 120, 132, 0.06)',
                          borderRadius: '0 8px 8px 0',
                          opacity: 0.9,
                        }}
                      >
                        {renderInlineMarkdown(blk.text)}
                      </blockquote>
                    );
                  }

                  if (blk.kind === 'table' && blk.rows && blk.rows.length > 0) {
                    const headerRow = blk.rows[0] ?? [];
                    const bodyRows = blk.rows.slice(1);
                    return (
                      <div key={idx} style={{ margin: '1em 0', overflowX: 'auto' }}>
                        <table
                          style={{
                            width: '100%',
                            borderCollapse: 'collapse',
                            fontSize: '0.92em',
                          }}
                        >
                          <thead>
                            <tr>
                              {headerRow.map((cell, ci) => (
                                <th
                                  key={ci}
                                  style={{
                                    textAlign: 'left',
                                    padding: '8px 10px',
                                    borderBottom:
                                      '2px solid var(--border-subtle, rgba(120,120,130,0.25))',
                                    fontWeight: 600,
                                  }}
                                >
                                  {renderInlineMarkdown(cell)}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {bodyRows.map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) => (
                                  <td
                                    key={ci}
                                    style={{
                                      padding: '7px 10px',
                                      borderBottom:
                                        '1px solid var(--border-subtle, rgba(120,120,130,0.14))',
                                    }}
                                  >
                                    {renderInlineMarkdown(cell)}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  }

                  if (blk.kind === 'list' && blk.items) {
                    const isOrdered = blk.items[0]?.ordered;
                    const ListTag = isOrdered ? 'ol' : 'ul';
                    return (
                      <ListTag
                        key={idx}
                        style={{
                          margin: '0.65em 0',
                          paddingLeft: isOrdered ? 24 : 20,
                          listStyleType: isOrdered ? 'decimal' : 'disc',
                        }}
                      >
                        {blk.items.map((it, ii) => (
                          <li
                            key={ii}
                            style={{
                              margin: '0.28em 0',
                              listStyleType: it.checked !== undefined ? 'none' : undefined,
                              marginLeft: it.checked !== undefined ? -16 : 0,
                            }}
                          >
                            {it.checked !== undefined ? (
                              <label
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  cursor: 'pointer',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={it.checked}
                                  onChange={() => toggleTaskItemAtLine(it.lineIndex)}
                                />
                                <span
                                  style={{
                                    textDecoration: it.checked ? 'line-through' : 'none',
                                    opacity: it.checked ? 0.65 : 1,
                                  }}
                                >
                                  {renderInlineMarkdown(it.text)}
                                </span>
                              </label>
                            ) : (
                              renderInlineMarkdown(it.text)
                            )}
                          </li>
                        ))}
                      </ListTag>
                    );
                  }

                  return (
                    <p key={idx} style={{ margin: '0.72em 0', whiteSpace: 'pre-wrap' }}>
                      {renderInlineMarkdown(blk.text)}
                    </p>
                  );
                })
              )}
            </article>
          </div>
        ) : null}
      </div>
    </div>
  );
}
