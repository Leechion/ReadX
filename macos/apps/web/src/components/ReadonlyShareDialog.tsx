import { useEffect, useState } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api, authenticatedFetch, type LANShareStatus } from '../api/client';
import { AppDialog } from './AppDialog';
import { Button, Checkbox, Chip } from './ui/Primitives';

export function ReadonlyShareDialog({ documents, onClose }: { documents: DocumentSummary[]; onClose: () => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [original, setOriginal] = useState(false);
  const [notes, setNotes] = useState(false);
  const [readings, setReadings] = useState(false);
  const [ideas, setIdeas] = useState(false);
  const [comparisons, setComparisons] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lanStatus, setLanStatus] = useState<LANShareStatus | null>(null);
  const [copiedUrl, setCopiedUrl] = useState('');

  useEffect(() => {
    void api.lanShareStatus().then(setLanStatus).catch(() => {});
  }, []);

  const payload = () => ({
    keys: [...selected],
    includeOriginal: original,
    includeNotes: notes,
    includeReadings: readings,
    includeIdeas: ideas,
    includeComparisons: comparisons,
  });

  const download = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await authenticatedFetch('/v1/shares/readonly', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload()),
      });
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'ReadX-readonly-share.html';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const startLan = async () => {
    setBusy(true);
    setError('');
    try {
      const status = await api.startLANShare(payload());
      setLanStatus(status);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const stopLan = async () => {
    setBusy(true);
    setError('');
    try {
      const status = await api.stopLANShare();
      setLanStatus(status);
      setCopiedUrl('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const copyLanUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
    } catch {
      setCopiedUrl(url);
    }
  };

  return (
    <AppDialog open onClose={onClose} busy={busy} className="rx-dialog-md">
      <div className="flex flex-col gap-3">
        <header className="flex items-center justify-between gap-2 pb-2 border-b border-line">
          <div className="flex items-center gap-2">
            <h2 className="m-0 text-base font-semibold text-ink">只读分享</h2>
            <Chip tone="mute">已选 {selected.size}/10</Chip>
          </div>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>关闭</Button>
        </header>
        <p className="m-0 text-xs text-ink-soft leading-relaxed">
          生成可离线打开的 HTML 文件，或开启临时局域网只读服务供平板/手机同一 Wi-Fi 下直接阅览。
        </p>
        <div className="flex flex-col gap-2">
          <Checkbox
            checked={original}
            disabled={busy}
            onChange={setOriginal}
            label="包含原文（PDF 附件 / 章节文档正文，合计最多 64 MiB，请确认可分享）"
          />
          <Checkbox
            checked={notes}
            disabled={busy}
            onChange={setNotes}
            label="包含个人批注、存疑和摘录"
          />
          <Checkbox
            checked={readings}
            disabled={busy}
            onChange={setReadings}
            label="包含五重奏 AI 精读"
          />
          <Checkbox
            checked={ideas}
            disabled={busy}
            onChange={setIdeas}
            label="包含证据关联所选论文的研究想法（含个人判断，请核对正文）"
          />
          <Checkbox
            checked={comparisons}
            disabled={busy}
            onChange={setComparisons}
            label="包含已保存的七维对照数据"
          />
        </div>
        <p className="m-0 text-xs text-ink-faint leading-relaxed">
          不包含密钥、配置、聊天、源码或未选择的笔记。原文页码依赖接收者浏览器的 PDF 预览；未附原文时只展示证据标记。
        </p>
        <ul className="m-0 p-2 list-none max-h-52 overflow-y-auto border border-line rounded-md bg-canvas flex flex-col gap-1.5">
          {documents.map((doc) => {
            const isSelected = selected.has(doc.key);
            return (
              <li key={doc.key}>
                <Checkbox
                  checked={isSelected}
                  disabled={busy || (!isSelected && selected.size >= 10)}
                  onChange={(checked) => {
                    setSelected((current) => {
                      const next = new Set(current);
                      if (checked) next.add(doc.key);
                      else next.delete(doc.key);
                      return next;
                    });
                  }}
                  label={doc.title}
                />
              </li>
            );
          })}
        </ul>
        <div className="lan-share-actions">
          <Button variant="primary" disabled={busy || !selected.size} onClick={() => void download()}>
            生成分享文件（{selected.size} 篇）
          </Button>
          <Button variant="secondary" disabled={busy || !selected.size} onClick={() => void startLan()}>
            开启局域网伴侣服务
          </Button>
        </div>
        {lanStatus?.active ? (
          <div className="lan-share-box">
            <div className="lan-share-head">
              <strong>局域网伴侣服务已运行（端口 {lanStatus.port} · {lanStatus.docCount} 篇 · 4 小时有效）</strong>
              <Button variant="danger" size="sm" disabled={busy} onClick={() => void stopLan()}>停止服务</Button>
            </div>
            <p className="lan-share-tip">在同一局域网的 iPad / 手机浏览器中打开下方带一次性口令的只读链接：</p>
            <ul className="lan-share-urls">
              {(lanStatus.urls ?? []).map((url) => (
                <li key={url}>
                  <code>{url}</code>
                  <Button variant="secondary" size="sm" onClick={() => void copyLanUrl(url)}>
                    {copiedUrl === url ? '已复制' : '复制'}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {error ? <p role="status" className="m-0 text-xs text-bad">{error}</p> : null}
      </div>
    </AppDialog>
  );
}
