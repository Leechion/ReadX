import { useEffect, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import type { DSBranchCodeDiff, DSGroup, DSWorktreeBranch } from '@cbct/shared';
import { api } from '../../../api/client';
import { RxSelect } from '../../ui/Primitives';

interface LabCodeTabProps {
  group: DSGroup;
  refreshTrigger?: number;
}

function shortSha(sha?: string): string {
  const s = (sha || '').trim();
  if (!s) return '—';
  return s.length > 10 ? s.slice(0, 10) : s;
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
  if (lower.endsWith('.tex')) return 'latex';
  return 'plaintext';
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
  const [manualReload, setManualReload] = useState(0);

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

  const openFileSource = (file: string) => {
    setSelectedFile(file);
    setViewMode('code');
  };

  const displayFile = selectedFile || diffData?.activeFileName || '';
  const displayText =
    viewMode === 'diff'
      ? diffData?.diffText || '# 当前分支暂无未提交的代码变更'
      : diffData?.activeFileContent || '# 点击上方文件名以只读查看源码';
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
      <div className="dsb-ws-pane" style={{ gap: 10 }}>
        <div className="bt-empty" style={{ textAlign: 'left', padding: 14 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>尚未绑定本地代码仓</div>
          <div style={{ fontSize: 12, opacity: 0.85, lineHeight: 1.5 }}>
            当前课题群未配置 <code>repoPath</code>，系统不会生成假分支或模拟代码。
            请在「详情 → 科研课题配置」或 Chief 的立项访谈卡片中填写本地 Git 仓库路径后刷新查看。
          </div>
        </div>
      </div>
    );
  }

  const mutableFiles = diffData?.mutableFiles ?? [];
  const frozenFiles = diffData?.frozenFiles?.length
    ? diffData.frozenFiles
    : (group.frozenPaths ?? []);

  return (
    <div className="dsb-ws-pane" style={{ display: 'flex', flexDirection: 'column', gap: 10, height: '100%' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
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
        <button
          type="button"
          className="bt-more"
          onClick={() => setManualReload((n) => n + 1)}
          title="重新扫描分支与代码 Diff"
        >
          刷新
        </button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        {diffData ? (
          <span
            className="bt-tag"
            style={{
              background: diffData.frozenIntact ? 'rgba(34,197,94,0.14)' : 'rgba(239,68,68,0.16)',
              color: diffData.frozenIntact ? '#15803d' : '#b91c1c',
            }}
            title={`冻结区 SHA-256: ${diffData.frozenSha256 || '未配置冻结路径'}\n隔离目录: ${diffData.worktreePath || repoPath}`}
          >
            {diffData.frozenIntact
              ? `冻结区完整 ✓ (${shortSha(diffData.frozenSha256)})`
              : '冻结区完整性异常！'}
          </span>
        ) : (
          <span className="bt-note" style={{ margin: 0 }}>{repoPath}</span>
        )}
        <div style={{ display: 'inline-flex', gap: 4 }}>
          <button
            type="button"
            className="bt-more"
            style={viewMode === 'diff' ? { fontWeight: 600, textDecoration: 'underline' } : undefined}
            onClick={() => setViewMode('diff')}
          >
            变更 Diff
          </button>
          <button
            type="button"
            className="bt-more"
            style={viewMode === 'code' ? { fontWeight: 600, textDecoration: 'underline' } : undefined}
            onClick={() => setViewMode('code')}
          >
            单文件源码
          </button>
        </div>
      </div>

      {(mutableFiles.length > 0 || frozenFiles.length > 0) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
          {mutableFiles.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
              <span style={{ opacity: 0.7 }}>可变区变更：</span>
              {mutableFiles.map((f) => (
                <button
                  key={f}
                  type="button"
                  className="bt-more"
                  style={{
                    fontFamily: 'monospace',
                    fontSize: 11,
                    fontWeight: displayFile === f && viewMode === 'code' ? 600 : 400,
                  }}
                  onClick={() => openFileSource(f)}
                  title={`只读查看 ${f}`}
                >
                  {f}
                </button>
              ))}
            </div>
          )}
          {frozenFiles.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
              <span style={{ opacity: 0.7 }}>冻结评测区（只读）：</span>
              {frozenFiles.map((f) => (
                <button
                  key={f}
                  type="button"
                  className="bt-more"
                  style={{
                    fontFamily: 'monospace',
                    fontSize: 11,
                    opacity: 0.9,
                  }}
                  onClick={() => openFileSource(f)}
                  title={`Engineer 无写权限；点击只读查看 ${f}`}
                >
                  🔒 {f}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <div style={{ color: '#b91c1c', fontSize: 12, padding: '6px 8px', borderRadius: 6, background: 'rgba(239,68,68,0.1)' }}>
          {error}
        </div>
      )}
      {(loadingBranches || loadingDiff) && (
        <div className="bt-note" style={{ margin: 0 }}>正在读取 worktree 分支与代码差异…</div>
      )}

      <div
        ref={containerRef}
        style={{
          flex: 1,
          minHeight: 320,
          borderRadius: 10,
          overflow: 'hidden',
          border: '1px solid var(--ds-line, rgba(128,128,128,0.22))',
        }}
      />
    </div>
  );
}
