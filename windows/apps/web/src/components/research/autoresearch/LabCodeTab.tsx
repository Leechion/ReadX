import { useEffect, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import type { BranchCodeDiff, LabBranch, LabProject } from '@cbct/shared';
import { api } from '../../../api/client';
import { RxSelect } from '../../ui/Primitives';
import { shortSha } from './types';

interface LabCodeTabProps {
  project: LabProject;
  branches: LabBranch[];
  selectedBranchId: string | null;
  refreshTrigger?: number;
  onSelectBranch: (branchId: string) => void;
}

function currentMonacoTheme(): 'vs-dark' | 'vs' {
  if (typeof document === 'undefined') return 'vs';
  return document.documentElement.dataset.theme === 'dark' ? 'vs-dark' : 'vs';
}

function languageForFile(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.sh')) return 'shell';
  if (lower.endsWith('.tex')) return 'latex';
  return 'plaintext';
}

export function LabCodeTab({
  project,
  branches,
  selectedBranchId,
  refreshTrigger = 0,
  onSelectBranch,
}: LabCodeTabProps) {
  const activeBranchId = selectedBranchId || branches[0]?.id || '';
  const [diffData, setDiffData] = useState<BranchCodeDiff | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'diff' | 'code'>('diff');
  const [selectedFile, setSelectedFile] = useState('');

  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null);
  const monacoRef = useRef<typeof Monaco | null>(null);

  useEffect(() => {
    setSelectedFile('');
  }, [activeBranchId]);

  useEffect(() => {
    if (!project.id || !activeBranchId) {
      setDiffData(null);
      return;
    }
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    api
      .labDiff(project.id, activeBranchId, selectedFile || undefined, ac.signal)
      .then((res) => {
        setDiffData(res);
        if (selectedFile && res.activeFileName && res.activeFileName !== selectedFile) {
          setSelectedFile(res.activeFileName);
        }
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载分支代码失败');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [project.id, activeBranchId, selectedFile, refreshTrigger]);

  const openFileSource = (file: string) => {
    setSelectedFile(file);
    setViewMode('code');
  };

  const displayFile = selectedFile || diffData?.activeFileName || 'train.py';
  const displayText =
    viewMode === 'diff'
      ? diffData?.diffText || '# 当前分支暂无代码变更记录'
      : diffData?.activeFileContent || '# 当前分支暂无已写入的可变区实现代码';
  const language = viewMode === 'diff' ? 'diff' : languageForFile(displayFile);

  useEffect(() => {
    let cancelled = false;
    let observer: MutationObserver | null = null;

    const mountEditor = async () => {
      if (!containerRef.current) return;
      const monaco = await import('monaco-editor');
      if (cancelled || !containerRef.current) return;
      monacoRef.current = monaco;

      // 清理旧实例与文本模型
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
        padding: { top: 10, bottom: 10 },
      });
      editorRef.current = editor;

      observer = new MutationObserver(() => {
        if (monacoRef.current) {
          monacoRef.current.editor.setTheme(currentMonacoTheme());
        }
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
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
  }, [displayText, language]);

  return (
    <div className="ar-drawer-panel ar-code-panel">
      <div className="ar-panel-toolbar">
        <div className="ar-panel-toolbar-left">
          <RxSelect
            className="ar-select ar-select-sm"
            value={activeBranchId}
            onChange={(e) => onSelectBranch(e.target.value)}
            disabled={branches.length === 0}
            aria-label="选择分支"
          >
            {branches.length === 0 ? (
              <option value="">暂无分支</option>
            ) : (
              branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} · {b.title || b.proposal?.title || ''}
                </option>
              ))
            )}
          </RxSelect>
          {diffData && (
            <span
              className={`ar-pill ${diffData.frozenIntact ? 'is-good' : 'is-bad'}`}
              title={`冻结区 SHA-256: ${diffData.frozenSha256 || '未生成'}\n隔离目录: ${diffData.worktreePath || '未分配'}`}
            >
              {diffData.frozenIntact ? `冻结区完整 ✓ (${shortSha(diffData.frozenSha256)})` : '冻结区完整性异常！'}
            </span>
          )}
          {viewMode === 'code' && diffData && (
            <span className="ar-muted ar-mono" title="当前查看的单文件源码">
              {displayFile}
            </span>
          )}
        </div>
        <div className="ar-seg-group">
          <button
            type="button"
            className={`ar-seg-btn ${viewMode === 'diff' ? 'is-active' : ''}`}
            onClick={() => setViewMode('diff')}
          >
            变更 Diff
          </button>
          <button
            type="button"
            className={`ar-seg-btn ${viewMode === 'code' ? 'is-active' : ''}`}
            onClick={() => setViewMode('code')}
          >
            可变区代码
          </button>
        </div>
      </div>

      {diffData && (
        <div className="ar-zone-bar">
          <div className="ar-zone-group">
            <span className="ar-zone-label">可变区（代码工程可写）</span>
            <div className="ar-zone-chips">
              {(diffData.mutableFiles.length ? diffData.mutableFiles : project.mutablePaths).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`ar-file-chip is-mutable ar-mono ${displayFile === f ? 'is-selected' : ''}`}
                  onClick={() => openFileSource(f)}
                  title={`查看 ${f} 的单文件源码`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>
          <div className="ar-zone-group">
            <span className="ar-zone-label">冻结区（物理只读）</span>
            <div className="ar-zone-chips">
              {(diffData.frozenFiles.length ? diffData.frozenFiles : project.frozenPaths).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`ar-file-chip is-frozen ar-mono ${displayFile === f ? 'is-selected' : ''}`}
                  onClick={() => openFileSource(f)}
                  title={`代码工程（Engineer）对此路径无写入权限；点击只读查看 ${f}`}
                >
                  🔒 {f}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {error && <div className="ar-inline-error">{error}</div>}
      {loading && <div className="ar-muted ar-pad-sm">正在读取独立分支代码差异…</div>}

      <div className="ar-monaco-host" ref={containerRef} />
    </div>
  );
}
