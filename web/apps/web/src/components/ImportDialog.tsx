import { useCallback, useEffect, useRef, useState } from 'react';
import '../styles/components/import-dialog.css';
import {
  api,
  type ImportCandidate,
  type ImportMetadataHint,
  type ImportedDocument,
} from '../api/client';
import { useImportProgress } from './ImportProgressPanel';
import { UploadShotStage, type ActiveImport } from './UploadShotStage';
import { DocumentJobDialog } from './DocumentJobDialog';
import { AppDialog } from './AppDialog';
import { Button } from './ui/Primitives';
import { RxGlassCheckbox } from './leibox';
import { zotero, type ZoteroSelection } from '../api/zotero';
import { MAX_SECTION_IMPORT_BYTES, fileFormatLabel, importSizeLimit } from '../api/importLimits';
import { inferDocumentFormat } from '@cbct/shared';
import { ZoteroImportPanel } from './ZoteroImportPanel';
import { ScholarDiscoveryPanel } from './ScholarDiscoveryPanel';
import { CaptureInboxPanel } from './CaptureInboxPanel';
import { ZoteroNotesPanel } from './ZoteroNotesPanel';
import { ZoteroMigrationPanel } from './ZoteroMigrationPanel';
import type { BatchShot } from './BatchShotVolley';

const MAX_CONCURRENT_IMPORTS = 14;
const MAX_UPLOAD_BATCH_BYTES = MAX_SECTION_IMPORT_BYTES * 16;

export function ImportDialog({
  files,
  onClose,
  onImported,
  onOpenDocument,
}: {
  files: File[];
  onClose: () => void;
  onImported: () => void;
  onOpenDocument?: (id: string) => void;
}) {
  useEffect(() => () => controller.current?.abort(), []);
  const started = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState('');
  const [results, setResults] = useState<ImportedDocument[]>([]);
  const [batchItems, setBatchItems] = useState<Array<{ file: File; status: 'queued' | 'working' | 'done' | 'failed'; message: string }>>([]);
  const [batchShot, setBatchShot] = useState<BatchShot | null>(null);
  const batchShotId = useRef(0);
  const endBatchShot = useCallback((id: number) => setBatchShot(current => current?.id === id ? null : current), []);
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [error, setError] = useState('');
  const [localOnly, setLocalOnly] = useState(false);
  const [zoteroQueuedKeys, setZoteroQueuedKeys] = useState<Set<string>>(() => new Set());
  // 弹弓式导入：选中的文件先落进队列，用户逐个投进篮筐才开始导入。
  const [queue, setQueue] = useState<File[]>([]);
  const [active, setActive] = useState<ActiveImport | null>(null);
  // 文件进篮筐就切到任务面板：先显示上传/准备，拿到 jobKey 后轮询 OCR/翻译/渲染。
  const [jobFile, setJobFile] = useState<File | null>(null);
  // 来源跟随具体文件对象，避免同名文件互相覆盖题录来源。
  const sources = useRef(new WeakMap<File, string>());
  const metadataHints = useRef(new WeakMap<File, ImportCandidate>());
  const stageRef = useRef<HTMLDivElement>(null);
  const activity = useImportProgress();
  // ref 同步加锁，阻止 React 更新 busy 前的重复提交。
  const startRequest = () => {
    if (controller.current) return null;
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    return request;
  };
  const finishRequest = (request: AbortController) => {
    if (controller.current !== request) return;
    controller.current = null;
    setBusy(false);
  };

  const addZotero = async (selection: ZoteroSelection[]) => {
    const request = startRequest();
    if (!request) return { added: 0, failures: [] as string[] };
    setJobFile(null);
    setActive(null);
    setError('');
    activity.begin('download', `正在读取 ${selection.length} 个 Zotero PDF`);
    let completed = 0;
    const failures: string[] = [];
    try {
      for (const { item, attachment } of selection) {
        request.signal.throwIfAborted();
        if (zoteroQueuedKeys.has(attachment.key)) continue;
        activity.update({ stage: 'download', message: `正在读取 ${attachment.name}`, completed, total: selection.length });
        try {
          const file = await zotero.file(attachment, request.signal);
          request.signal.throwIfAborted();
          const source = `zotero://select/library/items/${item.key}`;
          sources.current.set(file, source);
          metadataHints.current.set(file, { title: item.title, authors: item.authors, doi: item.doi, venue: item.venue, year: item.year, url: source });
          setQueue(items => [...items, file]);
          setZoteroQueuedKeys(current => new Set(current).add(attachment.key));
          completed++;
        } catch (cause) {
          request.signal.throwIfAborted();
          failures.push(`${attachment.name}：${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
      if (failures.length) setError(failures.join('\n'));
      activity.update({
        stage: completed === 0 && failures.length > 0 ? 'failed' : 'complete',
        message: `已将 ${completed} 个 Zotero PDF 加入导入队列${failures.length ? `，${failures.length} 个读取失败` : ''}`,
        completed,
        total: selection.length,
      });
      if (completed > 0) {
        window.setTimeout(() => {
          const dialog = stageRef.current?.closest('dialog');
          if (dialog) dialog.scrollTo({ top: 0, behavior: 'smooth' });
          else stageRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 60);
      }
      return { added: completed, failures };
    } catch (cause) {
      const cancelled = request.signal.aborted;
      const msg = cancelled ? '已取消；已加入队列的 PDF 会保留' : String(cause);
      setError(msg);
      activity.update({ stage: cancelled ? 'cancelled' : 'failed', message: cancelled ? '已停止读取 Zotero PDF' : '读取 Zotero PDF 失败', completed, total: selection.length });
      return { added: completed, failures: [...failures, msg] };
    } finally { finishRequest(request); }
  };

  /** 投进一个：只导入这一篇，其余留在队列里。 */
  const upload = async (file: File) => {
    const request = startRequest();
    if (!request) return;
    setQueue((items) => items.filter((item) => item !== file));
    setActive({ file, result: null, cancelled: false });
    setError('');
    activity.begin('preparing', `正在检查 ${file.name}`);
    try {
      if (file.size > importSizeLimit(file.name)) {
        throw new Error(/\.pdf$/i.test(file.name) || file.type === 'application/pdf' ? 'PDF 文件不能超过 LeePDF 默认的 512 MB 上传上限' : `单个 ${fileFormatLabel(file.name)} 文件不超过 100 MB`);
      }
      const fileIndex = 1;
      const files = 1;
      activity.update({ stage: 'upload', message: localOnly ? '正在上传原文，不调用 AI 或 OCR' : '正在准备上传，由 LeePDF 处理论文', name: file.name, file: fileIndex, files, completed: 0, total: 0 });
      const known = metadataHints.current.get(file);
      const hint: ImportMetadataHint = {
        localOnly,
        title: known?.title ?? '', author: known?.authors[0] ?? '', authors: known?.authors,
        doi: known?.doi ?? '', arxiv: known?.arxiv ?? '', venue: known?.venue, year: known?.year, firstPage: '',
      };
      const source = sources.current.get(file);
      if (source) {
        hint.source = source;
      }
      // PDF processing is delegated to LeePDF; EPUB keeps its chapter import flow.
      setJobFile(localOnly ? null : file);
      const result = await api.upload([file], request.signal, [hint], activity.receive);
      const imported = result.results[0];
      if (!imported) throw new Error('服务未返回导入结果，请刷新书库确认');
      setActive({ file, result: imported, cancelled: false });
      setResults((current) => [...current, ...result.results]);
      const failed = result.results.filter(item => item.error).length;
      activity.update({ stage: 'complete', message: failed ? '导入失败，原因见下方' : localOnly ? '原文已保存到书库' : 'LeePDF 译文已保存到书库', completed: 1, total: 1 });
    } catch (cause) {
      const cancelled = request.signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError');
      const message = cancelled ? '已取消' : String(cause);
      activity.update({ stage: cancelled ? 'cancelled' : 'failed', message: cancelled ? '已停止当前请求；已经完成的论文保留在书库' : '导入未完成，请查看下方错误后重试', completed: 0, total: 0 });
      setActive({ file, result: { name: file.name, existing: false, error: message }, cancelled });
      setError(message);
    } finally {
      finishRequest(request);
      onImported();
    }
  };
  const startBatch = async () => {
    const pending = queue.slice();
    if (!pending.length) return;
    const request = startRequest();
    if (!request) return;
    setActive(null);
    setJobFile(null);
    const shotId = ++batchShotId.current;
    const shotFiles = pending.filter(file => file.size <= importSizeLimit(file.name));
    setBatchShot(shotFiles.length ? { id: shotId, files: shotFiles } : null);
    setQueue([]);
    setBatchItems(pending.map((file) => ({ file, status: 'queued' as const, message: '等待处理' })));
    setError('');
    activity.begin('preparing', `准备并行导入 ${pending.length} 篇文献`);
    try {
      const importedResults: ImportedDocument[] = [];
      const batches: Array<Array<{ file: File; index: number }>> = [];
      let batchBytes = 0;
      for (const [index, file] of pending.entries()) {
        if (file.size > importSizeLimit(file.name)) {
          const imported = { name: file.name, existing: false, error: `${file.name} 超出单文件大小限制` };
          importedResults[index] = imported;
          setResults((current) => [...current, imported]);
          setBatchItems((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, status: 'failed', message: imported.error } : item));
          continue;
        }
        let batch = batches[batches.length - 1];
        if (!batch || batch.length >= MAX_CONCURRENT_IMPORTS || batchBytes + file.size > MAX_UPLOAD_BATCH_BYTES) {
          batch = [];
          batches.push(batch);
          batchBytes = 0;
        }
        batch.push({ file, index });
        batchBytes += file.size;
      }
      for (const batch of batches) {
        request.signal.throwIfAborted();
        const indices = new Set(batch.map((item) => item.index));
        setBatchItems((items) => items.map((item, index) => indices.has(index) ? { ...item, status: 'working', message: '准备上传' } : item));
        const hints = batch.map(({ file }): ImportMetadataHint => {
          const known = metadataHints.current.get(file);
          return {
            localOnly,
            title: known?.title ?? '', author: known?.authors[0] ?? '', authors: known?.authors,
            doi: known?.doi ?? '', arxiv: known?.arxiv ?? '', venue: known?.venue, year: known?.year,
            firstPage: '', source: sources.current.get(file),
          };
        });
        let batchResults: ImportedDocument[];
        try {
          const result = await api.upload(batch.map((item) => item.file), request.signal, hints, (event) => {
            const progress = event.progress;
            const item = progress?.file ? batch[progress.file - 1] : undefined;
            activity.receive(item && progress ? { ...event, progress: { ...progress, file: item.index + 1, files: pending.length } } : event);
            if (!item || !progress) return;
            setBatchItems((items) => items.map((row, index) => index === item.index ? {
              ...row,
              status: progress.stage === 'done' ? 'done' : progress.stage === 'failed' || progress.stage === 'cancelled' ? 'failed' : 'working',
              message: progress.message || progress.stage,
            } : row));
          });
          batchResults = batch.map(({ file }, index) => result.results[index] ?? { name: file.name, existing: false, error: '服务未返回导入结果，请刷新书库确认' });
        } catch (cause) {
          request.signal.throwIfAborted();
          batchResults = batch.map(({ file }) => ({ name: file.name, existing: false, error: String(cause) }));
        }
        batch.forEach(({ index }, batchIndex) => { importedResults[index] = batchResults[batchIndex]!; });
        setResults((current) => [...current, ...batchResults]);
        setBatchItems((items) => items.map((item, index) => {
          const imported = importedResults[index];
          return indices.has(index) && imported ? { ...item, status: imported.error ? 'failed' : 'done', message: imported.error || (imported.existing ? '书库已有，已复用' : '导入完成') } : item;
        }));
      }
      request.signal.throwIfAborted();
      const failed = importedResults.filter((item) => item.error).length;
      activity.update({ stage: 'complete', message: `批量导入完成：${pending.length - failed} 篇成功，${failed} 篇失败`, completed: pending.length - failed, total: pending.length });
    } catch (cause) {
      const cancelled = request.signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError');
      const message = cancelled ? '已取消' : String(cause);
      endBatchShot(shotId);
      setBatchItems((items) => items.map((item) => item.status === 'done' || item.status === 'failed' ? item : { ...item, status: 'failed', message }));
      setError(message);
      activity.update({ stage: cancelled ? 'cancelled' : 'failed', message, completed: 0, total: pending.length });
    } finally {
      finishRequest(request);
      onImported();
    }
  };
  useEffect(() => {
    if (files.length && !started.current) {
      started.current = true;
      setQueue(files);
    }
  }, [files]);
  const importLink = async (
    url: string,
    title?: string,
    metadata?: ImportCandidate,
  ) => {
    const request = startRequest();
    if (!request) return;
    activity.begin('download', '正在解析链接并下载公开全文，等待下载服务返回');
    setError('');
    try {
      const downloaded = await api.downloadPublication(url, title, request.signal, (received, total) => activity.update({ stage: 'download', message: '正在接收下载的论文全文', completed: received, total }));
      request.signal.throwIfAborted();
      // 下载件同样进队列：投进筐才开始导入，规则与手动选文件一致。
      sources.current.set(downloaded.file, downloaded.source);
      if (metadata) metadataHints.current.set(downloaded.file, metadata);
      setQueue((items) => [...items, downloaded.file]);
      activity.update({ stage: 'complete', message: `已下载《${downloaded.file.name}》，把它投进篮筐开始导入`, completed: 1, total: 1 });
    } catch (cause) {
      activity.update({ stage: request.signal.aborted ? 'cancelled' : 'failed', message: request.signal.aborted ? '已停止当前请求；已经完成的论文保留在书库' : '导入未完成，请查看下方错误后重试', completed: 0, total: 0 });
      setError(
        request.signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError')
          ? '已取消'
          : String(cause),
      );
    } finally {
      finishRequest(request);
      onImported();
    }
  };
  const search = async () => {
    const request = startRequest();
    if (!request) return;
    activity.begin('search', '正在检索标题 / DOI 并查找公开全文地址');
    setError('');
    setCandidates([]);
    try {
      const found = (await api.searchImport(value, request.signal)).results;
      request.signal.throwIfAborted();
      setCandidates(found);
      activity.update({ stage: 'complete', message: `检索完成，找到 ${found.length} 个候选结果`, completed: 1, total: 1 });
    } catch (cause) {
      activity.update({ stage: request.signal.aborted ? 'cancelled' : 'failed', message: request.signal.aborted ? '检索已取消' : '检索失败，请查看下方错误', completed: 0, total: 0 });
      setError(
        request.signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError')
          ? '已取消'
          : String(cause),
      );
    } finally {
      finishRequest(request);
    }
  };
  return (
    <>
    <AppDialog
      open
      onClose={onClose}
      className="import-dialog"
      onCancel={(event) => {
        event.preventDefault();
        controller.current?.abort();
        onImported();
        onClose();
      }}
    >
      <header className="flex items-start justify-between gap-4 pb-3 border-b border-line">
        <div>
          <h2 className="m-0 text-xl font-semibold text-ink">导入论文</h2>
          <p className="mt-1 mb-0 text-xs text-ink-faint">支持 PDF / EPUB / TXT / MD / DOCX / FB2 / MOBI · 自动识别题录并全文翻译</p>
        </div>
        <button
          type="button"
          className="rx-ibtn"
          onClick={() => {
            controller.current?.abort();
            onImported();
            onClose();
          }}
          aria-label="关闭导入"
        >
          ×
        </button>
      </header>
      <ol className="flex items-center gap-2 py-3 text-xs text-ink-faint list-none m-0 px-0" aria-label="导入流程">
        <li className={`flex items-center gap-1.5 whitespace-nowrap ${!active && !results.length ? 'text-ink font-medium' : 'text-accent font-medium'}`}>
          <span className="grid place-items-center w-5 h-5 rounded-full bg-accent text-on-accent text-[11px] font-semibold">1</span>
          选择文件或链接
        </li>
        <li className="flex-1 h-[1.5px] bg-line" aria-hidden="true" />
        <li className={`flex items-center gap-1.5 whitespace-nowrap ${busy || active ? 'text-ink font-medium' : ''}`}>
          <span className={`grid place-items-center w-5 h-5 rounded-full text-[11px] font-semibold border ${busy || active ? 'bg-accent border-accent text-on-accent' : 'border-line-strong text-ink-faint'}`}>2</span>
          入库并翻译
        </li>
        <li className="flex-1 h-[1.5px] bg-line" aria-hidden="true" />
        <li className={`flex items-center gap-1.5 whitespace-nowrap ${results.length ? 'text-ink font-medium' : ''}`}>
          <span className={`grid place-items-center w-5 h-5 rounded-full text-[11px] font-semibold border ${results.length ? 'bg-accent border-accent text-on-accent' : 'border-line-strong text-ink-faint'}`}>3</span>
          查看目录与译文
        </li>
      </ol>
      <div className="grid gap-5 md:grid-cols-[1.15fr_1fr] items-start">
        <div className="min-w-0" ref={stageRef}>
          <UploadShotStage
            queue={queue}
            active={active}
            current={activity.current}
            results={results}
            busy={busy}
            disabled={busy}
            batchShot={batchShot}
            batchBusy={busy && batchItems.some(item => item.status === 'queued' || item.status === 'working')}
            onBatchShotEnd={endBatchShot}
            onQueue={(selected) => setQueue((items) => [...items, ...selected])}
            onMake={(file) => void upload(file)}
          />
          {queue.length > 0 && (
            <button type="button" className="primary-button import-batch-button" disabled={busy} onClick={() => void startBatch()}>
              {`并行导入全部（最多同时处理 ${MAX_CONCURRENT_IMPORTS} 篇，${queue.length} 篇）`}
            </button>
          )}
          {batchItems.length > 0 && (
            <section className="import-batch-progress" aria-live="polite">
              <h3>批量处理进度</h3>
              <ul>
                {batchItems.map((item, index) => (
                  <li key={`${item.file.name}-${index}`} data-state={item.status}>
                    <span title={item.file.webkitRelativePath || item.file.name}>{item.file.name}</span>
                    <span>{item.message}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <p className="mt-2 text-xs leading-relaxed text-ink-faint">
            PDF 单文件最大 512 MB（扫描件自动 OCR），EPUB / TXT / MD / DOCX / FB2 / MOBI 最大 100 MB。
          </p>
        </div>
        <div className="flex flex-col gap-3 min-w-0">
          <label className="import-link-field mt-0 pt-0 border-t-0">
            按编号或链接导入（arXiv / DOI / URL / 标题）
            <input
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder="例如 2411.01234 / 10.… / https://…"
              disabled={busy}
            />
          </label>
          <div className="dialog-actions my-0">
            <Button
              variant="primary"
              disabled={busy || !value.trim()}
              onClick={() => void importLink(value)}
            >
              获取全文
            </Button>
            <Button variant="secondary" glass disabled={busy || !value.trim()} onClick={() => void search()}>
              按标题 / DOI 查找
            </Button>
          </div>
          <div className="rounded-xl border border-line bg-surface-sunk p-2.5">
            <RxGlassCheckbox
              checked={localOnly}
              disabled={busy}
              onChange={setLocalOnly}
              label="仅保存原文（不调用 AI / OCR）"
              description="先入库阅读和批注，需要时可在阅读器中再触发翻译。"
            />
          </div>
        </div>
      </div>
      <div className="mt-4 space-y-2">
        <ZoteroImportPanel busy={busy} queuedKeys={zoteroQueuedKeys} onAdd={addZotero} />
        <ScholarDiscoveryPanel busy={busy} onDownload={importLink} />
        <CaptureInboxPanel busy={busy} onDownload={importLink} />
        <ZoteroNotesPanel busy={busy} />
        <ZoteroMigrationPanel busy={busy} onImported={onImported} />
      </div>
      {error && (
        <p role="alert" className="text-bad whitespace-pre-line">
          {error}
        </p>
      )}
      {candidates.map((item, index) => (
        <article className="import-result" key={index}>
          <strong>{item.title}</strong>
          <p>{item.authors.slice(0, 4).join(' · ')}</p>
          <small>{[item.venue, item.year, item.doi].filter(Boolean).join(' · ')}</small>
          <button
            disabled={busy || !item.url}
            onClick={() => void importLink(item.url, item.title, item)}
          >
            {item.url ? '导入全文' : '未找到公开全文'}
          </button>
        </article>
      ))}
      {/* 上传行只显示文件名与进度；这里补上 AI 识别出的题录与失败原因，
          以及仅有服务端才知道的告警（例如译文不完整）。 */}
      {results.map((result, index) => (
        <p className={result.error ? 'text-bad' : 'text-good'} key={index}>
          {result.document?.title ?? result.name}：
          {result.error ?? (result.existing ? '书库已有此文件' : '已导入')}
          {result.warning && <small className="block text-amber-700">{result.warning}</small>}
          {result.document && <small className="block">{[result.document.translatedTitle, result.document.authors.join(' · '), result.document.venue, result.document.year].filter(Boolean).join(' / ')}</small>}
        </p>
      ))}
      <footer>
        {busy && (
          <Button variant="danger" size="sm" onClick={() => controller.current?.abort()}>取消请求</Button>
        )}
        <Button variant="primary" disabled={busy} onClick={onClose}>
          完成
        </Button>
      </footer>
    </AppDialog>
    {jobFile ? (
      <DocumentJobDialog
        document={{ key: activity.jobKey || '', title: active?.result?.document?.title || jobFile.name, authors: active?.result?.document?.authors || [], format: inferDocumentFormat(jobFile.name) }}
        jobKey={activity.jobKey || null}
        coverFile={jobFile}
        importing={busy}
        pending={busy && !activity.jobKey}
        onClose={() => setJobFile(null)}
        onOpenReader={() => {
          const imported = active?.result?.document;
          if (!imported || !onOpenDocument) return;
          onOpenDocument(imported.id);
          onClose();
        }}
      />
    ) : null}
    </>
  );
}
