import { useEffect, useMemo, useState } from 'react';
import type { DocumentSummary, LatexSnapshot } from '@cbct/shared';
import { api, streamLatexChat, type LatexSnapshotDiffResult } from '../../api/client';
import { computeLineDiff } from '../../lib/latex/lineDiff';
import {
  buildRebuttalPrompt,
  buildRebuttalSkeletonLatex,
  formatLatexdiffMarkup,
  parseReviewerComments,
} from '../../lib/latex/rebuttalDiff';
import { AppDialog } from '../AppDialog';
import { Icon } from '../ui/Icon';
import { Button, RxSelect } from '../ui/Primitives';

export function LatexRebuttalDiffDialog({
  open,
  projectId,
  projectTitle,
  filePath,
  currentSource,
  snapshots,
  documents,
  onClose,
  onOpenWrittenFile,
}: {
  open: boolean;
  projectId: string;
  projectTitle: string;
  filePath: string;
  currentSource: string;
  snapshots: LatexSnapshot[];
  documents: DocumentSummary[];
  onClose: () => void;
  onOpenWrittenFile: (path: string) => void;
}) {
  const [tab, setTab] = useState<'diff' | 'rebuttal'>('diff');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // ---- Tab 1: LaTeX Diff / Snapshot compare ----
  const [diffSourceMode, setDiffSourceMode] = useState<'paste' | 'snapshot'>('paste');
  const [baselineTex, setBaselineTex] = useState('');
  const [selectedSnapshotId, setSelectedSnapshotId] = useState('');
  const [snapshotDiff, setSnapshotDiff] = useState<LatexSnapshotDiffResult | null>(null);
  const [snapshotFileIndex, setSnapshotFileIndex] = useState(0);
  const [loadingDiff, setLoadingDiff] = useState(false);

  useEffect(() => {
    if (open && snapshots.length && !selectedSnapshotId) {
      setSelectedSnapshotId(snapshots[0]!.id);
    }
  }, [open, snapshots, selectedSnapshotId]);

  const loadSnapshotDiff = async (id: string) => {
    if (!id) return;
    setLoadingDiff(true);
    setError('');
    try {
      const res = await api.latexSnapshotDiff(id);
      setSnapshotDiff(res);
      setSnapshotFileIndex(0);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoadingDiff(false);
    }
  };

  const activeDiff = useMemo(() => {
    if (diffSourceMode === 'snapshot') {
      const file = snapshotDiff?.files?.[snapshotFileIndex];
      if (!file || file.binary || file.tooBig) return null;
      return computeLineDiff(file.before ?? '', file.after ?? '');
    }
    return computeLineDiff(baselineTex, currentSource);
  }, [baselineTex, currentSource, diffSourceMode, snapshotDiff, snapshotFileIndex]);

  // ---- Tab 2: Reviewer Rebuttal ----
  const [rawComments, setRawComments] = useState('');
  const [refQuery, setRefQuery] = useState('');
  const [selectedRefKeys, setSelectedRefKeys] = useState<string[]>([]);
  const [rebuttalTex, setRebuttalTex] = useState('');
  const [generating, setGenerating] = useState(false);
  const [savingFile, setSavingFile] = useState(false);

  const parsedPoints = useMemo(() => parseReviewerComments(rawComments), [rawComments]);

  const filteredDocs = useMemo(() => {
    const q = refQuery.trim().toLowerCase();
    if (!q) return documents.slice(0, 20);
    return documents
      .filter((d) => `${d.title} ${d.key} ${d.venue} ${d.year ?? ''}`.toLowerCase().includes(q))
      .slice(0, 20);
  }, [documents, refQuery]);

  const generateWithAI = async () => {
    if (!parsedPoints.length) {
      setError('请先粘贴并解析至少一条审稿意见。');
      return;
    }
    setError('');
    setNotice('');
    setGenerating(true);
    setRebuttalTex('');
    const prompt = buildRebuttalPrompt(parsedPoints, projectTitle, filePath);
    let collected = '';
    try {
      await streamLatexChat(
        {
          key: `rebuttal:${projectId}`,
          projectId,
          projectTitle,
          filePath,
          source: currentSource.slice(0, 12000),
          question: prompt,
          referenceKeys: selectedRefKeys,
        },
        (chunk) => {
          if (chunk.error) throw new Error(chunk.error);
          if (chunk.delta) {
            collected += chunk.delta;
            setRebuttalTex(collected);
          } else if (chunk.done && chunk.text && !collected) {
            collected = chunk.text;
            setRebuttalTex(collected);
          }
        },
      );
      setNotice(`已生成 ${parsedPoints.length} 条审稿意见的回复草稿`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      if (!collected) {
        setRebuttalTex(buildRebuttalSkeletonLatex(parsedPoints, projectTitle));
      }
    } finally {
      setGenerating(false);
    }
  };

  const writeRebuttalTexFile = async () => {
    if (!rebuttalTex.trim()) return;
    setError('');
    setNotice('');
    setSavingFile(true);
    const targetPath = 'rebuttal.tex';
    try {
      let revision = '';
      try {
        const existing = await api.latexFile(projectId, targetPath);
        revision = existing.revision;
      } catch {
        await api.latexFileOp(projectId, { op: 'new-file', to: targetPath });
        const created = await api.latexFile(projectId, targetPath);
        revision = created.revision;
      }
      await api.latexSaveFile(projectId, targetPath, rebuttalTex, revision);
      setNotice(`已写入项目文件 ${targetPath}`);
      onOpenWrittenFile(targetPath);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingFile(false);
    }
  };

  return (
    <AppDialog open={open} onClose={onClose} className="rx-dialog-lg">
      <div className="flex flex-col gap-3 max-h-[84vh]">
        <header className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] uppercase tracking-wider text-ink-faint m-0">REVISION & REBUTTAL WORKBENCH</p>
            <h2 className="text-base font-semibold text-ink m-0 mt-0.5">审稿 Rebuttal 与可视化 LaTeX Diff</h2>
          </div>
          <div className="flex items-center gap-2">
            <div className="rx-seg" role="tablist" aria-label="功能模式切换">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'diff'}
                aria-pressed={tab === 'diff'}
                className={tab === 'diff' ? 'active' : undefined}
                onClick={() => { setTab('diff'); setError(''); setNotice(''); }}
              >
                可视化 Diff / latexdiff
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'rebuttal'}
                aria-pressed={tab === 'rebuttal'}
                className={tab === 'rebuttal' ? 'active' : undefined}
                onClick={() => { setTab('rebuttal'); setError(''); setNotice(''); }}
              >
                审稿 Rebuttal 助手
              </button>
            </div>
            <button type="button" className="rx-ibtn sm" onClick={onClose} aria-label="关闭弹窗">
              <Icon name="x" size={14} />
            </button>
          </div>
        </header>

        {error ? <p role="alert" className="text-xs text-bad bg-bad-soft px-3 py-1.5 rounded m-0">{error}</p> : null}
        {notice ? <p role="status" className="text-xs text-good bg-good-soft px-3 py-1.5 rounded m-0">{notice}</p> : null}

        {tab === 'diff' ? (
          <div className="flex flex-col gap-3 min-h-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <RxSelect
                aria-label="对比基准来源"
                className="rx-field-control text-xs w-[210px] shrink-0"
                value={diffSourceMode}
                onChange={(e) => setDiffSourceMode(e.target.value as 'paste' | 'snapshot')}
              >
                <option value="paste">粘贴初稿对比当前 {filePath}</option>
                <option value="snapshot">对比已保存历史快照 ({snapshots.length})</option>
              </RxSelect>

              {diffSourceMode === 'snapshot' ? (
                <>
                  <RxSelect
                    aria-label="选择快照"
                    className="rx-field-control text-xs flex-1 min-w-[220px]"
                    value={selectedSnapshotId}
                    onChange={(e) => {
                      setSelectedSnapshotId(e.target.value);
                      void loadSnapshotDiff(e.target.value);
                    }}
                  >
                    <option value="">请选择项目快照…</option>
                    {snapshots.map((snap) => (
                      <option key={snap.id} value={snap.id}>
                        {snap.createdAt} · {snap.note || snap.id}
                      </option>
                    ))}
                  </RxSelect>
                  <Button variant="secondary" disabled={loadingDiff || !selectedSnapshotId} onClick={() => void loadSnapshotDiff(selectedSnapshotId)}>
                    {loadingDiff ? '加载中…' : '加载快照差异'}
                  </Button>
                  {snapshotDiff?.files?.length ? (
                    <RxSelect
                      aria-label="选择变更文件"
                      className="rx-field-control text-xs w-[180px] shrink-0"
                      value={snapshotFileIndex}
                      onChange={(e) => setSnapshotFileIndex(Number(e.target.value))}
                    >
                      {snapshotDiff.files.map((f, idx) => (
                        <option key={f.path} value={idx}>{f.path} ({f.status})</option>
                      ))}
                    </RxSelect>
                  ) : null}
                </>
              ) : null}

              {activeDiff ? (
                <div className="ml-auto flex items-center gap-2 text-xs">
                  <span className="text-good font-mono">+{activeDiff.addedCount}</span>
                  <span className="text-bad font-mono">-{activeDiff.removedCount}</span>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      void navigator.clipboard?.writeText(formatLatexdiffMarkup(activeDiff.lines));
                      setNotice('已复制带 \\DIFadd / \\DIFdel 标记的 LaTeX 源码');
                    }}
                  >
                    复制 latexdiff 标红源码
                  </Button>
                </div>
              ) : null}
            </div>

            {diffSourceMode === 'paste' ? (
              <div className="rx-text-card">
                <div className="rx-text-card-head">
                  <label htmlFor="rd-baseline-tex" className="rx-text-card-title">修订前源码对照（{filePath}）</label>
                  {baselineTex ? (
                    <Button variant="ghost" size="sm" onClick={() => setBaselineTex('')}>清空</Button>
                  ) : null}
                </div>
                <textarea
                  id="rd-baseline-tex"
                  className="rx-text-card-body is-mono h-[124px]"
                  placeholder={`在此粘贴修订前的 ${filePath} 原文，下方将实时显示逐行增删标红对比…`}
                  value={baselineTex}
                  onChange={(e) => setBaselineTex(e.target.value)}
                />
              </div>
            ) : null}

            <div className="flex-1 min-h-[240px] max-h-[420px] overflow-auto rounded-xl border border-line bg-surface-sunk font-mono text-xs p-2">
              {!activeDiff ? (
                <p className="text-ink-faint p-4 m-0">选择快照并点击「加载快照差异」，或粘贴修订前源码查看对比。</p>
              ) : (
                activeDiff.lines.map((line, idx) => (
                  <div
                    key={idx}
                    className={`px-2 py-0.5 whitespace-pre-wrap break-all ${
                      line.kind === 'add'
                        ? 'bg-good-soft text-good'
                        : line.kind === 'del'
                          ? 'bg-bad-soft text-bad line-through'
                          : 'text-ink-muted'
                    }`}
                  >
                    <span className="inline-block w-8 select-none opacity-60">{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}</span>
                    {line.text}
                  </div>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 min-h-0 flex-1 overflow-auto">
            <div className="flex flex-col gap-2.5 min-h-0">
              <div className="rx-text-card">
                <div className="rx-text-card-head">
                  <label htmlFor="rd-raw-comments" className="rx-text-card-title">
                    <span>1. 审稿意见输入</span>
                    <span className="rx-text-card-count">{parsedPoints.length} 条</span>
                  </label>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setRebuttalTex(buildRebuttalSkeletonLatex(parsedPoints, projectTitle));
                      setNotice('已生成结构化 Rebuttal 框架');
                    }}
                  >
                    生成离线框架
                  </Button>
                </div>
                <textarea
                  id="rd-raw-comments"
                  className="rx-text-card-body h-[196px]"
                  placeholder={'Reviewer #1:\n1. Please clarify the generalization across different CBCT scanners.\n2. Compare against Diffusion-CT in Table 2.\n\nReviewer #2:\n1. Report inference runtime per volume.'}
                  value={rawComments}
                  onChange={(e) => setRawComments(e.target.value)}
                />
              </div>
              <div className="rx-ref-picker">
                <div className="rx-ref-picker-head">
                  <span className="rx-ref-picker-title">
                    <span>2. 挂载书库参考论文</span>
                    <span className="rx-text-card-count">{selectedRefKeys.length}/6</span>
                  </span>
                  <input
                    type="search"
                    className="rx-ref-picker-search"
                    placeholder="筛选论文…"
                    value={refQuery}
                    onChange={(e) => setRefQuery(e.target.value)}
                  />
                </div>
                <div className="rx-ref-picker-list">
                  {filteredDocs.length ? filteredDocs.map((doc) => {
                    const checked = selectedRefKeys.includes(doc.id);
                    return (
                      <label key={doc.id} className={`rx-ref-picker-row${checked ? ' checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedRefKeys((cur) =>
                              cur.includes(doc.id) ? cur.filter((id) => id !== doc.id) : cur.length < 6 ? [...cur, doc.id] : cur,
                            )
                          }
                        />
                        <span title={doc.title || doc.key}>{doc.title || doc.key}</span>
                      </label>
                    );
                  }) : (
                    <div className="rx-ref-picker-empty">暂无匹配的书库文献</div>
                  )}
                </div>
              </div>
              <Button variant="primary" size="md" disabled={generating || !parsedPoints.length} onClick={() => void generateWithAI()}>
                {generating ? 'AI 正在起草逐条回复…' : 'AI 起草逐条 LaTeX Rebuttal'}
              </Button>
            </div>

            <div className="rx-text-card min-h-[380px]">
              <div className="rx-text-card-head">
                <label htmlFor="rd-rebuttal-tex" className="rx-text-card-title">3. Rebuttal TeX 预览与导出</label>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!rebuttalTex.trim()}
                    onClick={() => {
                      void navigator.clipboard?.writeText(rebuttalTex);
                      setNotice('已复制 Rebuttal TeX 源码');
                    }}
                  >
                    复制 TeX
                  </Button>
                  <Button variant="primary" size="sm" disabled={savingFile || !rebuttalTex.trim()} onClick={() => void writeRebuttalTexFile()}>
                    {savingFile ? '写入中…' : '写入 rebuttal.tex'}
                  </Button>
                </div>
              </div>
              <textarea
                id="rd-rebuttal-tex"
                className="rx-text-card-body is-mono min-h-[340px]"
                placeholder="点击左侧「AI 起草逐条 LaTeX Rebuttal」或「生成离线框架」，结果可在此直接微调并一键写入 rebuttal.tex…"
                value={rebuttalTex}
                onChange={(e) => setRebuttalTex(e.target.value)}
              />
            </div>
          </div>
        )}
      </div>
    </AppDialog>
  );
}
