import { useEffect, useMemo, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import type { DSBranchCodeDiff, DSBranchFileChange, DSGroup, DSWorktreeBranch } from '@cbct/shared';
import { api } from '../../../api/client';
import { RxSelect } from '../../ui/Primitives';
import { FileTypeIcon } from '../../ui/FileTypeIcon';
import { Icon } from '../../ui/Icon';
import { LabTactileButton, LabThinkingOrb } from '../researchbot/leibox/LabLeiBoxKit';
import { GlassTabs } from '../researchbot/leibox/liquid-glass/glass-tabs';

interface LabCodeTabProps {
  group: DSGroup;
  refreshTrigger?: number;
}

function shortSha(sha?: string): string {
  const s = (sha || '').trim();
  if (!s) return '—';
  return s.length > 8 ? s.slice(0, 8) : s;
}

function currentMonacoTheme(): 'vs-dark' | 'vs' {
  if (typeof document === 'undefined') return 'vs';
  return document.documentElement.dataset.theme === 'dark' ||
    document.documentElement.classList.contains('dark')
    ? 'vs-dark'
    : 'vs';
}

function languageForFile(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx')) return 'javascript';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.sh')) return 'shell';
  if (lower.endsWith('.tex') || lower.endsWith('.bib')) return 'latex';
  if (lower.endsWith('.css')) return 'css';
  return 'plaintext';
}

function splitFilePath(fullPath: string): { name: string; dir: string } {
  const norm = fullPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const idx = norm.lastIndexOf('/');
  if (idx < 0) return { name: norm, dir: '' };
  return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

/** Fallback parser for unified diff text if a file lacks backend additions/deletions counts. */
function parseDiffCounts(diffText: string): Record<string, { additions: number; deletions: number }> {
  const out: Record<string, { additions: number; deletions: number }> = {};
  if (!diffText) return out;
  let current = '';
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/);
      if (m?.[1]) {
        current = m[1].trim();
        if (!out[current]) out[current] = { additions: 0, deletions: 0 };
      }
      continue;
    }
    if (!current) continue;
    const entry = out[current];
    if (!entry) continue;
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) entry.additions += 1;
    else if (line.startsWith('-')) entry.deletions += 1;
  }
  return out;
}

export function LabCodeTab({ group, refreshTrigger = 0 }: LabCodeTabProps) {
  const [branches, setBranches] = useState<DSWorktreeBranch[]>([]);
  const [selectedBranch, setSelectedBranch] = useState('');
  const [diffData, setDiffData] = useState<DSBranchCodeDiff | null>(null);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'diff' | 'code'>('diff');
  const [selectedFile, setSelectedFile] = useState('');
  const [frozenExpanded, setFrozenExpanded] = useState(false);
  const [manualReload, setManualReload] = useState(0);
  const [fullscreenCodeOpen, setFullscreenCodeOpen] = useState(false);

  useEffect(() => {
    if (!fullscreenCodeOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setFullscreenCodeOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [fullscreenCodeOpen]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null);
  const monacoRef = useRef<typeof Monaco | null>(null);

  const repoPath = (group.repoPath || '').trim();

  useEffect(() => {
    if (!group.id || !repoPath) {
      setBranches([]);
      setSelectedBranch('');
      setDiffData(null);
      setError(null);
      return;
    }
    const ac = new AbortController();
    setLoadingBranches(true);
    setError(null);
    api
      .researchbotGroupWorktrees(group.id, ac.signal)
      .then((res) => {
        const list = res.branches ?? [];
        setBranches(list);
        setSelectedBranch((prev) =>
          prev && list.some((b) => b.branch === prev) ? prev : list[0]?.branch || '',
        );
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : '读取 worktree 分支失败');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoadingBranches(false);
      });
    return () => ac.abort();
  }, [group.id, repoPath, refreshTrigger, manualReload]);

  useEffect(() => {
    setSelectedFile('');
  }, [selectedBranch]);

  useEffect(() => {
    if (!group.id || !repoPath) {
      setDiffData(null);
      return;
    }
    const ac = new AbortController();
    setLoadingDiff(true);
    setError(null);
    api
      .researchbotGroupDiff(group.id, selectedBranch || undefined, selectedFile || undefined, ac.signal)
      .then((res) => {
        setDiffData(res);
        if (selectedFile && res.activeFileName && res.activeFileName !== selectedFile) {
          setSelectedFile(res.activeFileName);
        }
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载分支代码差异失败');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoadingDiff(false);
      });
    return () => ac.abort();
  }, [group.id, repoPath, selectedBranch, selectedFile, refreshTrigger, manualReload]);

  const parsedCounts = useMemo(() => parseDiffCounts(diffData?.diffText || ''), [diffData?.diffText]);

  const changeRows = useMemo<Array<{ path: string; status: string; additions: number; deletions: number }>>(() => {
    const rawChanges: DSBranchFileChange[] = diffData?.changes ?? [];
    if (rawChanges.length > 0) {
      return rawChanges
        .filter((c) => !c.frozen)
        .map((c) => {
          const fallback = parsedCounts[c.path];
          return {
            path: c.path,
            status: c.status || 'M',
            additions: typeof c.additions === 'number' ? c.additions : (fallback?.additions ?? 0),
            deletions: typeof c.deletions === 'number' ? c.deletions : (fallback?.deletions ?? 0),
          };
        });
    }
    return (diffData?.mutableFiles ?? []).map((p) => {
      const fallback = parsedCounts[p];
      return {
        path: p,
        status: 'M',
        additions: fallback?.additions ?? 0,
        deletions: fallback?.deletions ?? 0,
      };
    });
  }, [diffData?.changes, diffData?.mutableFiles, parsedCounts]);

  const totalAdditions = useMemo(() => {
    if (typeof diffData?.totalAdditions === 'number') return diffData.totalAdditions;
    return changeRows.reduce((s, r) => s + r.additions, 0);
  }, [diffData?.totalAdditions, changeRows]);

  const totalDeletions = useMemo(() => {
    if (typeof diffData?.totalDeletions === 'number') return diffData.totalDeletions;
    return changeRows.reduce((s, r) => s + r.deletions, 0);
  }, [diffData?.totalDeletions, changeRows]);

  const openFileSource = (file: string) => {
    setSelectedFile(file);
    setViewMode('code');
  };

  const displayFile = selectedFile || diffData?.activeFileName || '';
  const displayText =
    viewMode === 'diff'
      ? diffData?.diffText || '# 当前分支暂无未提交的代码变更'
      : diffData?.activeFileContent || '# 点击上方文件以只读查看源码';
  const language = viewMode === 'diff' ? 'diff' : languageForFile(displayFile || 'code.txt');

  useEffect(() => {
    if (!repoPath) return;
    let cancelled = false;
    let observer: MutationObserver | null = null;

    const mountEditor = async () => {
      if (!containerRef.current) return;
      const monaco = await import('monaco-editor');
      if (cancelled || !containerRef.current) return;
      monacoRef.current = monaco;

      if (editorRef.current) {
        editorRef.current.dispose();
        editorRef.current = null;
      }
      if (modelRef.current) {
        modelRef.current.dispose();
        modelRef.current = null;
      }

      const model = monaco.editor.createModel(displayText, language);
      modelRef.current = model;
      const editor = monaco.editor.create(containerRef.current, {
        model,
        theme: currentMonacoTheme(),
        readOnly: true,
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 12,
        lineNumbers: 'on',
        scrollBeyondLastLine: false,
        wordWrap: 'on',
        padding: { top: 8, bottom: 8 },
      });
      editorRef.current = editor;

      observer = new MutationObserver(() => {
        if (monacoRef.current) {
          monacoRef.current.editor.setTheme(currentMonacoTheme());
        }
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'class'],
      });
    };

    void mountEditor();

    return () => {
      cancelled = true;
      observer?.disconnect();
      if (editorRef.current) {
        editorRef.current.dispose();
        editorRef.current = null;
      }
      if (modelRef.current) {
        modelRef.current.dispose();
        modelRef.current = null;
      }
    };
  }, [repoPath, displayText, language]);

  if (!repoPath) {
    return (
      <div className="dsb-ws-pane">
        <div className="dsb-wb-empty">尚未绑定本地代码仓</div>
      </div>
    );
  }

  const frozenFiles = diffData?.frozenFiles?.length
    ? diffData.frozenFiles
    : (group.frozenPaths ?? []);

  return (
    <div className="dsb-rev-root">
      <div className="dsb-rev-topbar">
        <RxSelect
          className="bt-input"
          style={{ flex: 1, minWidth: 140 }}
          value={selectedBranch}
          onChange={(e) => setSelectedBranch(e.target.value)}
          disabled={branches.length === 0 || loadingBranches}
          aria-label="选择 worktree 分支"
        >
          {branches.length === 0 ? (
            <option value="">主工作区（暂无独立 worktree）</option>
          ) : (
            branches.map((b) => (
              <option key={b.branch} value={b.branch}>
                {b.branch}
                {b.dirty ? ' *' : ''}
                {typeof b.changedFiles === 'number' && b.changedFiles > 0 ? ` (${b.changedFiles})` : ''}
              </option>
            ))
          )}
        </RxSelect>
        <LabTactileButton
          variant="neutral"
          size="sm"
          onClick={() => setFullscreenCodeOpen(true)}
          title="打开大窗查看完整代码与 Diff"
        >
          ⤢ 大窗
        </LabTactileButton>
        <LabTactileButton
          variant="neutral"
          size="sm"
          onClick={() => setManualReload((n) => n + 1)}
          title="重新扫描分支与代码 Diff"
        >
          刷新
        </LabTactileButton>
      </div>

      <div className="dsb-rev-meta-bar">
        <div className="dsb-rev-meta-left">
          {diffData && (
            <span
              className={`dsb-rev-frozen-pill${diffData.frozenIntact ? '' : ' is-bad'}`}
              title={`冻结区 SHA-256: ${diffData.frozenSha256 || '未配置冻结路径'}\n隔离目录: ${diffData.worktreePath || repoPath}`}
            >
              {diffData.frozenIntact
                ? `冻结区完整 ✓ (${shortSha(diffData.frozenSha256)})`
                : '冻结区异常'}
            </span>
          )}
          {changeRows.length > 0 && (
            <span className="dsb-rev-total-pill">
              <span className="dsb-rev-add">+{totalAdditions}</span>
              <span className="dsb-rev-del">-{totalDeletions}</span>
            </span>
          )}
        </div>

        <GlassTabs<'diff' | 'code'>
          aria-label="代码视图模式"
          size="sm"
          value={viewMode}
          onValueChange={setViewMode}
          className="dsb-wb-glass-tabs"
          highlightClassName="dsb-wb-glass-pill"
          options={[
            { value: 'diff', label: '变更 Diff' },
            { value: 'code', label: '单文件源码' },
          ]}
        />
      </div>

      {changeRows.length > 0 && (
        <div className="dsb-rev-list-card" role="list" aria-label="变更文件列表">
          {changeRows.map((item) => {
            const { name, dir } = splitFilePath(item.path);
            const active = displayFile === item.path && viewMode === 'code';
            return (
              <button
                key={item.path}
                type="button"
                role="listitem"
                className={`dsb-rev-file-row${active ? ' is-active' : ''}`}
                onClick={() => openFileSource(item.path)}
                title={item.path}
              >
                <FileTypeIcon filename={name} size={17} />
                <span className="dsb-rev-file-name">{name}</span>
                {dir && <span className="dsb-rev-file-dir">{dir}</span>}
                <span className="dsb-rev-diff-stat">
                  <span className="dsb-rev-add">+{item.additions}</span>
                  <span className="dsb-rev-del">-{item.deletions}</span>
                </span>
                <span className="dsb-rev-chev" aria-hidden="true">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M6 4.5 9.5 8 6 11.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {frozenFiles.length > 0 && (
        <div className="dsb-rev-frozen-bar">
          <button
            type="button"
            className="dsb-rev-frozen-toggle"
            onClick={() => setFrozenExpanded((v) => !v)}
            aria-expanded={frozenExpanded}
          >
            <span>冻结评测区（{frozenFiles.length}）</span>
            <span>{frozenExpanded ? '▾' : '▸'}</span>
          </button>
          {frozenExpanded && (
            <div className="dsb-rev-frozen-chips">
              {frozenFiles.map((f) => (
                <button
                  key={f}
                  type="button"
                  className="dsb-rev-frozen-chip"
                  onClick={() => openFileSource(f)}
                  title={`只读查看 ${f}`}
                >
                  <Icon name="lock" size={12} />
                  <span>{f}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && <div className="dsb-wb-err">{error}</div>}
      {(loadingBranches || loadingDiff) && (
        <div className="dsb-wb-loading" style={{ padding: '8px 0' }}>
          <LabThinkingOrb state="searching" size={20} />
          <span>正在读取分支与代码差异…</span>
        </div>
      )}

      <div ref={containerRef} className="dsb-rev-editor-box" />

      {fullscreenCodeOpen && (
        <div
          className="dsb-fs-modal-mask"
          role="dialog"
          aria-modal="true"
          aria-label="代码与 Diff 大窗查看"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setFullscreenCodeOpen(false);
          }}
        >
          <div className="dsb-fs-modal-card" onMouseDown={(e) => e.stopPropagation()}>
            <div className="dsb-fs-modal-head">
              <div className="dsb-fs-modal-title-wrap">
                <strong>{selectedBranch || '主工作区'}</strong>
                <span className="dsb-fs-modal-sub">
                  {viewMode === 'diff' ? '完整分支 Diff' : displayFile || '单文件源码'}
                </span>
              </div>
              <div className="dsb-fs-modal-acts">
                <GlassTabs<'diff' | 'code'>
                  aria-label="大窗代码模式"
                  size="sm"
                  value={viewMode}
                  onValueChange={setViewMode}
                  className="dsb-wb-glass-tabs"
                  highlightClassName="dsb-wb-glass-pill"
                  options={[
                    { value: 'diff', label: '变更 Diff' },
                    { value: 'code', label: '单文件源码' },
                  ]}
                />
                <LabTactileButton
                  variant="neutral"
                  size="sm"
                  onClick={() => setFullscreenCodeOpen(false)}
                >
                  关闭 (Esc)
                </LabTactileButton>
              </div>
            </div>
            {changeRows.length > 0 && (
              <div className="dsb-fs-file-strip">
                {changeRows.map((item) => (
                  <button
                    key={item.path}
                    type="button"
                    className={`dsb-fs-file-pill${displayFile === item.path && viewMode === 'code' ? ' is-active' : ''}`}
                    onClick={() => openFileSource(item.path)}
                  >
                    <span>{item.path}</span>
                    <span className="dsb-rev-add">+{item.additions}</span>
                    <span className="dsb-rev-del">-{item.deletions}</span>
                  </button>
                ))}
              </div>
            )}
            <textarea
              readOnly
              className="dsb-fs-modal-editor"
              value={displayText}
              spellCheck={false}
            />
          </div>
        </div>
      )}
    </div>
  );
}
