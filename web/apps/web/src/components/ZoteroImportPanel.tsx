import { useEffect, useRef, useState } from 'react';
import { zotero, type ZoteroCollection, type ZoteroPage, type ZoteroSelection } from '../api/zotero';
import { RxSelect } from './ui/Primitives';
import './zotero-import.css';

export interface ZoteroAddResult {
  added: number;
  failures: string[];
}

export function ZoteroImportPanel({ busy, queuedKeys, onAdd }: {
  busy: boolean; queuedKeys: Set<string>; onAdd: (selection: ZoteroSelection[]) => Promise<ZoteroAddResult | void>;
}) {
  const [open, setOpen] = useState(false);
  const [collections, setCollections] = useState<ZoteroCollection[]>([]);
  const [source, setSource] = useState<'api' | 'sqlite' | 'none'>('none');
  const [notice, setNotice] = useState('');
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const [collection, setCollection] = useState('');
  const [start, setStart] = useState(0);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<ZoteroPage | null>(null);
  const [error, setError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [selected, setSelected] = useState<Map<string, ZoteroSelection>>(() => new Map());
  const headerCheckbox = useRef<HTMLInputElement>(null);
  const available = page?.items.flatMap(item => item.attachments.filter(attachment => !queuedKeys.has(attachment.key)).map(attachment => ({ item, attachment }))) ?? [];
  const selectedCount = [...selected.keys()].filter(key => !queuedKeys.has(key)).length;
  const checkedCount = available.filter(({ attachment }) => selected.has(attachment.key)).length;

  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    setConnecting(true); setConnected(false); setError(''); setNotice(''); setActionMessage('');
    void zotero.collections(request.signal).then(result => {
      setCollections(result.collections);
      const nextSource = result.source ?? (result.collections.length ? 'api' : 'none');
      setSource(nextSource);
      setNotice(result.notice ?? '');
      setConnected(nextSource !== 'none');
    }).catch(cause => { if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!request.signal.aborted) setConnecting(false); });
    return () => request.abort();
  }, [open, revision]);

  useEffect(() => {
    if (!open || !connected) return;
    const request = new AbortController();
    setLoading(true); setPage(null); setError('');
    const timer = window.setTimeout(() => {
      void zotero.items(query, collection, start, request.signal).then(setPage)
        .catch(cause => { if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); })
        .finally(() => { if (!request.signal.aborted) setLoading(false); });
    }, 250);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [open, connected, query, collection, start, revision]);

  useEffect(() => {
    if (headerCheckbox.current) headerCheckbox.current.indeterminate = checkedCount > 0 && checkedCount < available.length;
  }, [checkedCount, available.length]);

  const toggle = (entry: ZoteroSelection, checked: boolean) => setSelected(current => {
    const next = new Map(current);
    if (checked) next.set(entry.attachment.key, entry); else next.delete(entry.attachment.key);
    return next;
  });

  const handleAdd = async () => {
    const pending = [...selected.values()].filter(entry => !queuedKeys.has(entry.attachment.key));
    if (!pending.length || busy || adding) return;
    setAdding(true);
    setError('');
    setActionMessage('');
    try {
      const result = await onAdd(pending);
      if (result) {
        if (result.failures.length) {
          setError(result.failures.join('\n'));
        }
        if (result.added > 0) {
          setActionMessage(`已将 ${result.added} 个 PDF 加入上方导入队列，请点击上方「并行导入全部」或拖入篮筐开始导入。`);
          setSelected(current => {
            const next = new Map(current);
            for (const entry of pending) {
              const failed = result.failures.some(f => f.startsWith(`${entry.attachment.name}：`));
              if (!failed) next.delete(entry.attachment.key);
            }
            return next;
          });
        }
      }
    } catch (cause) {
      console.error('[ZoteroImport] add failed:', cause);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAdding(false);
    }
  };

  const connectionLabel = connecting
    ? '正在连接本机 Zotero…'
    : connected
      ? (source === 'sqlite' ? '本地 Zotero 资料库（离线直连）' : '本机 Zotero · 我的文库')
      : (notice || '打开 Zotero 后连接本机资料库');

  return <section className="zotero-import">
    <button type="button" className="zotero-import-toggle" aria-expanded={open} disabled={busy} onClick={() => setOpen(value => !value)}>
      <span className="zotero-import-mark" aria-hidden="true">Z</span><span>从 Zotero 导入</span><span className="zotero-import-chevron" aria-hidden="true">{open ? '−' : '+'}</span>
    </button>
    {open && <div className="zotero-import-body">
      <div className="zotero-import-connection"><span>{connectionLabel}</span><button type="button" disabled={busy || connecting} onClick={() => setRevision(value => value + 1)}>重新连接</button></div>
      {!connected && !connecting && <p className="zotero-import-help">需要 Zotero 7 或更新版本。在「设置 → 高级」中启用「允许此计算机上的其他应用程序与 Zotero 通信」，或确保本机存在 ~/Zotero/zotero.sqlite。</p>}
      {connected && <>
        <div className="zotero-import-filters">
          <input aria-label="搜索 Zotero 文献" placeholder="搜索标题、作者" value={query} disabled={busy} onChange={event => { setQuery(event.target.value); setStart(0); }} />
          <RxSelect aria-label="Zotero 分类" value={collection} disabled={busy} onChange={event => { setCollection(event.target.value); setStart(0); }}>
            <option value="">全部分类</option>{collections.map(item => <option key={item.key} value={item.key}>{item.parent ? `${collections.find(parent => parent.key === item.parent)?.name ?? ''} / ` : ''}{item.name}</option>)}
          </RxSelect>
        </div>
        {loading ? <p className="zotero-import-empty" role="status">正在读取文献与 PDF 附件…</p> : page && <>
          <div className="zotero-import-list-heading"><label><input ref={headerCheckbox} type="checkbox" disabled={busy || !available.length} checked={available.length > 0 && checkedCount === available.length} onChange={event => {
            const checked = event.target.checked;
            setSelected(current => { const next = new Map(current); for (const entry of available) { if (checked) next.set(entry.attachment.key, entry); else next.delete(entry.attachment.key); } return next; });
          }} />选择本页 PDF</label><span>{page.total} 条文献</span></div>
          <div className="zotero-import-list">
            {page.items.map(item => <article className="zotero-import-item" key={item.key}>
              <h3>{item.title || '未命名文献'}</h3>
              <p>{[item.authors.slice(0, 3).join(' · '), item.year, item.venue].filter(Boolean).join(' / ')}</p>
              {item.attachments.map(attachment => <label className="zotero-import-attachment" key={attachment.key}><input type="checkbox" disabled={busy || queuedKeys.has(attachment.key)} checked={queuedKeys.has(attachment.key) || selected.has(attachment.key)} onChange={event => toggle({ item, attachment }, event.target.checked)} /><span>{attachment.name}</span>{queuedKeys.has(attachment.key) && <small>已加入队列</small>}</label>)}
              {!item.attachments.length && <small className={item.error ? 'text-bad' : 'zotero-import-no-pdf'}>{item.error || '无 PDF 附件'}</small>}
            </article>)}
            {!page.items.length && <p className="zotero-import-empty">没有找到文献</p>}
          </div>
          <div className="zotero-import-pagination"><button type="button" disabled={busy || start === 0} onClick={() => setStart(value => Math.max(0, value - 40))}>上一页</button><span>{page.items.length ? `${start + 1}–${start + page.items.length}` : '0'} / {page.total}</span><button type="button" disabled={busy || !page.hasMore} onClick={() => setStart(value => value + 40)}>下一页</button></div>
        </>}
      </>}
      {actionMessage && <p className="zotero-import-success" role="status">{actionMessage}</p>}
      {error && <p className="zotero-import-error whitespace-pre-line" role="alert">{error}</p>}
      {connected && <div className="zotero-import-actions"><span>已选 {selectedCount} 个 PDF</span><button type="button" className="primary-button" disabled={busy || adding || !selectedCount} onClick={() => void handleAdd()}>{busy || adding ? '正在读取 PDF…' : `加入导入队列${selectedCount ? `（${selectedCount}）` : ''}`}</button></div>}
    </div>}
  </section>;
}
