import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DSExperimentRun, DSGroup, DSRosterSnapshot, ResearchBot } from '@cbct/shared';
import { api } from '../../../api/client';
import { LabCodeTab } from '../autoresearch/LabCodeTab';
import { FileTypeIcon } from '../../ui/FileTypeIcon';
import {
  LabBorderBeam,
  LabElasticResizer,
  LabStackedTags,
  LabTactileButton,
  LabThinkingOrb,
} from './leibox/LabLeiBoxKit';
import { GlassTabs, type GlassTabOption } from './leibox/liquid-glass/glass-tabs';

export type WorkbenchTabId = 'review' | 'files' | 'terminal' | 'browser' | 'tasks';

interface WorkbenchPanelProps {
  activeTab: WorkbenchTabId;
  onChangeTab: (tab: WorkbenchTabId) => void;
  activeGroup: DSGroup | null;
  activeBot: ResearchBot | null;
  snapshot: DSRosterSnapshot;
  width: number;
  onResizeWidth: (w: number) => void;
  onClose: () => void;
  onRefresh: () => void;
}

interface WsFileEntry {
  name: string;
  relPath?: string;
  isDir: boolean;
  size: number;
}

interface TerminalEntry {
  id: number;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs?: number;
  error?: string;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|\d+\.\d+\.\d+\.\d+)(:\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

export function WorkbenchPanel({
  activeTab,
  onChangeTab,
  activeGroup,
  activeBot,
  snapshot,
  width,
  onResizeWidth,
  onClose,
  onRefresh,
}: WorkbenchPanelProps) {
  const ownerId = activeGroup?.id || activeBot?.id || '';

  const draggingRef = useRef(false);
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      const next = Math.max(380, Math.min(window.innerWidth - 260, window.innerWidth - e.clientX));
      onResizeWidth(next);
    };
    const onUp = () => {
      draggingRef.current = false;
      document.body.style.cursor = '';
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [onResizeWidth]);

  // Files state
  const [filesRoot, setFilesRoot] = useState('');
  const [currentDir, setCurrentDir] = useState('.');
  const [entries, setEntries] = useState<WsFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState('');
  const [openFilePath, setOpenFilePath] = useState('');
  const [openFileContent, setOpenFileContent] = useState('');
  const [openFileDirty, setOpenFileDirty] = useState(false);
  const [savingFile, setSavingFile] = useState(false);
  const [fullscreenEditorOpen, setFullscreenEditorOpen] = useState(false);

  useEffect(() => {
    if (!fullscreenEditorOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setFullscreenEditorOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [fullscreenEditorOpen]);

  const loadFiles = useCallback(
    async (dir: string) => {
      if (!ownerId) return;
      setFilesLoading(true);
      setFilesError('');
      try {
        const res = await api.researchbotListFiles(ownerId, dir);
        setFilesRoot(res.root || '');
        setCurrentDir(res.path || '.');
        setEntries(res.files || []);
      } catch (err) {
        setFilesError(err instanceof Error ? err.message : '读取目录失败');
      } finally {
        setFilesLoading(false);
      }
    },
    [ownerId],
  );

  useEffect(() => {
    if (activeTab === 'files' && ownerId) {
      void loadFiles(currentDir || '.');
    }
  }, [activeTab, ownerId, currentDir, loadFiles]);

  const handleOpenFile = async (entry: WsFileEntry) => {
    if (!ownerId) return;
    const rel = entry.relPath || (currentDir && currentDir !== '.' ? `${currentDir}/${entry.name}` : entry.name);
    if (entry.isDir) {
      setOpenFilePath('');
      setOpenFileDirty(false);
      setCurrentDir(rel);
      return;
    }
    setFilesError('');
    try {
      const res = await api.researchbotReadFile(ownerId, rel);
      setOpenFilePath(res.path || rel);
      setOpenFileContent(res.content ?? '');
      setOpenFileDirty(false);
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : '读取文件失败');
    }
  };

  const handleSaveFile = async () => {
    if (!ownerId || !openFilePath) return;
    setSavingFile(true);
    setFilesError('');
    try {
      await api.researchbotWriteFile(ownerId, openFilePath, openFileContent);
      setOpenFileDirty(false);
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : '保存文件失败');
    } finally {
      setSavingFile(false);
    }
  };

  const goParentDir = () => {
    if (!currentDir || currentDir === '.' || currentDir === '/') return;
    const normalized = currentDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const idx = normalized.lastIndexOf('/');
    setCurrentDir(idx <= 0 ? '.' : normalized.slice(0, idx));
  };

  // Terminal state
  const [termEntries, setTermEntries] = useState<TerminalEntry[]>([]);
  const [termInput, setTermInput] = useState('');
  const [termCwd, setTermCwd] = useState(activeGroup?.repoPath || '');
  const [termRunning, setTermRunning] = useState(false);
  const [termHistory, setTermHistory] = useState<string[]>([]);
  const [termHistIdx, setTermHistIdx] = useState(-1);
  const termSeqRef = useRef(1);
  const termEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setTermCwd(activeGroup?.repoPath || '');
  }, [activeGroup?.id, activeGroup?.repoPath]);

  useEffect(() => {
    termEndRef.current?.scrollIntoView({ block: 'end' });
  }, [termEntries.length, termRunning]);

  const runCommand = async () => {
    const cmd = termInput.trim();
    if (!cmd || !activeGroup?.id || termRunning) return;
    const id = termSeqRef.current++;
    setTermInput('');
    setTermHistory((prev) => [cmd, ...prev.slice(0, 49)]);
    setTermHistIdx(-1);
    setTermRunning(true);
    setTermEntries((prev) => [
      ...prev,
      { id, command: cmd, cwd: termCwd || activeGroup.repoPath || '.', stdout: '', stderr: '', exitCode: null },
    ]);
    try {
      const res = await api.researchbotGroupTerminal(activeGroup.id, {
        command: cmd,
        cwd: termCwd || undefined,
      });
      if (res.cwd) setTermCwd(res.cwd);
      setTermEntries((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                cwd: res.cwd || item.cwd,
                stdout: res.stdout || '',
                stderr: res.stderr || '',
                exitCode: res.exitCode,
                durationMs: res.durationMs,
              }
            : item,
        ),
      );
    } catch (err) {
      setTermEntries((prev) =>
        prev.map((item) =>
          item.id === id
            ? { ...item, exitCode: -1, error: err instanceof Error ? err.message : '命令执行失败' }
            : item,
        ),
      );
    } finally {
      setTermRunning(false);
    }
  };

  // Browser state
  const [browserInput, setBrowserInput] = useState('');
  const [browserHistory, setBrowserHistory] = useState<string[]>([]);
  const [browserIdx, setBrowserIdx] = useState(-1);
  const [browserReloadKey, setBrowserReloadKey] = useState(0);
  const currentUrl = browserIdx >= 0 ? browserHistory[browserIdx] || '' : '';

  const navigateBrowser = (rawUrl: string) => {
    const next = normalizeUrl(rawUrl);
    if (!next) return;
    const sliced = browserHistory.slice(0, browserIdx + 1);
    sliced.push(next);
    setBrowserHistory(sliced);
    setBrowserIdx(sliced.length - 1);
    setBrowserInput(next);
    setBrowserReloadKey((k) => k + 1);
  };

  // Tasks state
  const [runs, setRuns] = useState<DSExperimentRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);

  useEffect(() => {
    if (activeTab !== 'tasks' || !activeGroup?.id) {
      setRuns([]);
      return;
    }
    const ac = new AbortController();
    setRunsLoading(true);
    api
      .researchbotGroupRuns(activeGroup.id, ac.signal)
      .then((res) => setRuns(res.runs || []))
      .catch(() => {
        if (!ac.signal.aborted) setRuns([]);
      })
      .finally(() => {
        if (!ac.signal.aborted) setRunsLoading(false);
      });
    return () => ac.abort();
  }, [activeTab, activeGroup?.id]);

  const groupWorks = activeGroup
    ? snapshot.works.filter((w) => w.roomId === activeGroup.id)
    : snapshot.works;
  const schedules = snapshot.schedules ?? [];

  const handleWorkAction = async (workId: string, action: 'resume' | 'cancel') => {
    try {
      await api.researchbotWorkAction(workId, action);
      onRefresh();
    } catch {
      /* ignore */
    }
  };

  const tabOptions = useMemo<readonly GlassTabOption<WorkbenchTabId>[]>(
    () => [
      {
        value: 'review',
        label: 'Review',
        icon: (
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="3" y="2.2" width="10" height="11.6" rx="1.8" />
            <path d="M6.2 6h3.6M8 4.2v3.6M6.2 10.5h3.6" strokeLinecap="round" />
          </svg>
        ),
      },
      {
        value: 'files',
        label: 'Files',
        icon: (
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M4 2.2h5.2L12.5 5.5v8.3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" strokeLinejoin="round" />
            <path d="M9 2.2v3.5h3.5" strokeLinejoin="round" />
          </svg>
        ),
      },
      {
        value: 'terminal',
        label: 'Terminal',
        icon: (
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="2.2" y="3" width="11.6" height="10" rx="1.8" />
            <path d="M5 6.4 7 8 5 9.6M8.2 9.8h2.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ),
      },
      {
        value: 'browser',
        label: 'Browser',
        icon: (
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <circle cx="8" cy="8" r="5.8" />
            <path d="M2.4 8h11.2M8 2.2c1.8 1.6 2.5 3.6 2.5 5.8s-.7 4.2-2.5 5.8C6.2 12.2 5.5 10.2 5.5 8S6.2 3.8 8 2.2Z" />
          </svg>
        ),
      },
      {
        value: 'tasks',
        label: 'Tasks',
        icon: (
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="2.5" y="2.8" width="11" height="10.4" rx="2" />
            <path d="M5.4 6.5h5.2M5.4 9.5h3.4" strokeLinecap="round" />
          </svg>
        ),
      },
    ],
    [],
  );

  return (
    <aside className="dsb-wb" style={{ width }}>
      <div className="dsb-wb-resizer-slot">
        <LabElasticResizer
          title="拖拽调整工作台宽度，双击重置"
          onPointerDown={() => {
            draggingRef.current = true;
            document.body.style.cursor = 'col-resize';
          }}
          onDoubleClick={() => onResizeWidth(480)}
        />
      </div>

      <div className="dsb-wb-head">
        <div className="dsb-wb-tabs-scroll">
          <GlassTabs<WorkbenchTabId>
            aria-label="Workbench"
            size="sm"
            value={activeTab}
            onValueChange={onChangeTab}
            options={tabOptions}
            className="dsb-wb-glass-tabs"
            highlightClassName="dsb-wb-glass-pill"
          />
        </div>
        <button
          type="button"
          className="bt-more"
          onClick={() =>
            onResizeWidth(
              width >= 720
                ? 480
                : Math.min(940, Math.max(780, Math.round(window.innerWidth * 0.56))),
            )
          }
          title={width >= 720 ? '恢复默认工作台宽度' : '展开宽屏工作台'}
        >
          {width >= 720 ? '⇄ 标准' : '⇄ 宽屏'}
        </button>
        <button type="button" className="dsb-wb-close" onClick={onClose} aria-label="关闭工作台">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      <div className="dsb-wb-body">
        {activeTab === 'review' && (
          <div className="dsb-wb-review">
            {activeGroup ? (
              <LabCodeTab group={activeGroup} />
            ) : (
              <div className="dsb-wb-empty">当前会话未绑定课题群代码仓</div>
            )}
          </div>
        )}

        {activeTab === 'files' && (
          <div className="dsb-wb-files">
            <div className="dsb-wb-toolbar">
              <LabTactileButton
                variant="neutral"
                size="sm"
                disabled={!currentDir || currentDir === '.'}
                onClick={goParentDir}
              >
                上级
              </LabTactileButton>
              <span className="dsb-wb-path-pill" title={filesRoot || currentDir}>
                {currentDir === '.' ? filesRoot || '根目录' : currentDir}
              </span>
              <LabTactileButton
                variant="neutral"
                size="sm"
                onClick={() => void loadFiles(currentDir || '.')}
              >
                刷新
              </LabTactileButton>
            </div>
            {filesError && <div className="dsb-wb-err">{filesError}</div>}

            {openFilePath ? (
              <div className="dsb-wb-editor-wrap">
                <div className="dsb-wb-editor-bar">
                  <LabTactileButton
                    variant="neutral"
                    size="sm"
                    onClick={() => {
                      setOpenFilePath('');
                      setOpenFileDirty(false);
                      setFullscreenEditorOpen(false);
                    }}
                  >
                    返回
                  </LabTactileButton>
                  <span className="dsb-wb-path-pill" title={openFilePath}>
                    {openFilePath}
                    {openFileDirty && <span className="dsb-wb-dirty-dot" aria-label="未保存" />}
                  </span>
                  <LabTactileButton
                    variant="neutral"
                    size="sm"
                    onClick={() => setFullscreenEditorOpen(true)}
                    title="打开 92vw × 88vh 大窗编辑"
                  >
                    ⤢ 大窗
                  </LabTactileButton>
                  <LabTactileButton
                    variant="primary"
                    size="sm"
                    disabled={!openFileDirty || savingFile}
                    onClick={() => void handleSaveFile()}
                  >
                    {savingFile ? '保存中' : '保存'}
                  </LabTactileButton>
                </div>
                <textarea
                  className="dsb-wb-editor"
                  value={openFileContent}
                  spellCheck={false}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      if (openFileDirty && !savingFile) void handleSaveFile();
                    }
                  }}
                  onChange={(e) => {
                    setOpenFileContent(e.target.value);
                    setOpenFileDirty(true);
                  }}
                />
              </div>
            ) : (
              <div className="dsb-wb-file-list">
                {filesLoading ? (
                  <div className="dsb-wb-loading">
                    <LabThinkingOrb state="searching" size={20} />
                    <span>加载目录中…</span>
                  </div>
                ) : entries.length === 0 ? (
                  <div className="dsb-wb-empty">当前目录为空</div>
                ) : (
                  entries.map((entry) => (
                    <button
                      key={entry.relPath || entry.name}
                      type="button"
                      className={`dsb-wb-file-row${entry.isDir ? ' is-dir' : ''}`}
                      onClick={() => void handleOpenFile(entry)}
                    >
                      <span className="dsb-wb-file-icon" aria-hidden="true">
                        {entry.isDir ? (
                          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                            <path d="M2.2 4.2a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.5h4.9a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.2Z" strokeLinejoin="round" />
                          </svg>
                        ) : (
                          <FileTypeIcon filename={entry.name} size={15} />
                        )}
                      </span>
                      <span className="dsb-wb-file-name">{entry.name}</span>
                      <span className="dsb-wb-file-meta">
                        {entry.isDir ? '目录' : formatBytes(entry.size)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'terminal' && (
          <div className="dsb-wb-terminal">
            <div className="dsb-wb-toolbar">
              <span className="dsb-wb-path-pill" title={termCwd}>
                {termCwd || activeGroup?.repoPath || '未绑定目录'}
              </span>
              <LabTactileButton
                variant="neutral"
                size="sm"
                onClick={() => setTermEntries([])}
                disabled={termEntries.length === 0}
              >
                清空
              </LabTactileButton>
            </div>
            <div className="dsb-wb-term-log">
              {termEntries.length === 0 && (
                <div className="dsb-wb-term-placeholder">
                  {activeGroup ? '输入命令并按 Enter 执行' : '请先选择一个课题群'}
                </div>
              )}
              {termEntries.map((item) => (
                <div key={item.id} className="dsb-wb-term-item">
                  <div className="dsb-wb-term-cmd">
                    <span className="dsb-wb-term-prompt">$</span>
                    <span className="dsb-wb-term-cmd-text">{item.command}</span>
                    {item.exitCode !== null ? (
                      <span className={`dsb-wb-term-code${item.exitCode === 0 ? ' is-ok' : ' is-err'}`}>
                        exit {item.exitCode}
                        {typeof item.durationMs === 'number' ? ` · ${item.durationMs}ms` : ''}
                      </span>
                    ) : (
                      <LabThinkingOrb state="working" size={20} />
                    )}
                  </div>
                  {item.stdout && <pre className="dsb-wb-term-out">{item.stdout}</pre>}
                  {item.stderr && <pre className="dsb-wb-term-err">{item.stderr}</pre>}
                  {item.error && <pre className="dsb-wb-term-err">{item.error}</pre>}
                </div>
              ))}
              <div ref={termEndRef} />
            </div>
            <div className="dsb-wb-term-foot">
              <LabBorderBeam active={termRunning} size="sm" borderRadius={12}>
                <form
                  className="dsb-wb-term-input-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runCommand();
                  }}
                >
                  <span className="dsb-wb-term-prompt">$</span>
                  <input
                    type="text"
                    className="dsb-wb-term-input"
                    value={termInput}
                    disabled={!activeGroup || termRunning}
                    placeholder={activeGroup ? '输入 shell 命令…' : '未选择课题群'}
                    onChange={(e) => setTermInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowUp' && termHistory.length > 0) {
                        e.preventDefault();
                        const nextIdx = Math.min(termHistory.length - 1, termHistIdx + 1);
                        setTermHistIdx(nextIdx);
                        setTermInput(termHistory[nextIdx] || '');
                      } else if (e.key === 'ArrowDown' && termHistIdx >= 0) {
                        e.preventDefault();
                        const nextIdx = termHistIdx - 1;
                        setTermHistIdx(nextIdx);
                        setTermInput(nextIdx < 0 ? '' : termHistory[nextIdx] || '');
                      }
                    }}
                  />
                  <LabTactileButton
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={!activeGroup || termRunning || !termInput.trim()}
                  >
                    {termRunning ? '运行中' : '运行'}
                  </LabTactileButton>
                </form>
              </LabBorderBeam>
            </div>
          </div>
        )}

        {activeTab === 'browser' && (
          <div className="dsb-wb-browser">
            <form
              className="dsb-wb-toolbar"
              onSubmit={(e) => {
                e.preventDefault();
                navigateBrowser(browserInput);
              }}
            >
              <div className="dsb-wb-nav-group">
                <button
                  type="button"
                  className="dsb-wb-icon-btn"
                  disabled={browserIdx <= 0}
                  onClick={() => {
                    const next = browserIdx - 1;
                    setBrowserIdx(next);
                    setBrowserInput(browserHistory[next] || '');
                  }}
                  aria-label="后退"
                >
                  ←
                </button>
                <button
                  type="button"
                  className="dsb-wb-icon-btn"
                  disabled={browserIdx >= browserHistory.length - 1}
                  onClick={() => {
                    const next = browserIdx + 1;
                    setBrowserIdx(next);
                    setBrowserInput(browserHistory[next] || '');
                  }}
                  aria-label="前进"
                >
                  →
                </button>
                <button
                  type="button"
                  className="dsb-wb-icon-btn"
                  disabled={!currentUrl}
                  onClick={() => setBrowserReloadKey((k) => k + 1)}
                  aria-label="刷新"
                >
                  ↻
                </button>
              </div>
              <input
                type="text"
                className="dsb-wb-url"
                value={browserInput}
                placeholder="输入 URL（例如 http://localhost:3000）"
                onChange={(e) => setBrowserInput(e.target.value)}
              />
              <LabTactileButton type="submit" variant="primary" size="sm" disabled={!browserInput.trim()}>
                打开
              </LabTactileButton>
              {currentUrl && (
                <LabTactileButton
                  variant="neutral"
                  size="sm"
                  onClick={() => window.open(currentUrl, '_blank', 'noopener,noreferrer')}
                >
                  外链
                </LabTactileButton>
              )}
            </form>
            {currentUrl ? (
              <iframe
                key={`${currentUrl}-${browserReloadKey}`}
                src={currentUrl}
                title="Embedded Browser"
                className="dsb-wb-iframe"
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              />
            ) : (
              <div className="dsb-wb-browser-empty">
                <div className="dsb-wb-browser-shortcuts">
                  {[
                    { url: 'http://localhost:3000', tag: '3000' },
                    { url: 'http://localhost:5173', tag: 'Vite 5173' },
                    { url: 'http://localhost:8000', tag: '8000' },
                  ].map((item) => (
                    <button
                      key={item.url}
                      type="button"
                      className="dsb-wb-port-card"
                      onClick={() => navigateBrowser(item.url)}
                    >
                      <span className="dsb-wb-port-badge">{item.tag}</span>
                      <span className="dsb-wb-port-url">{item.url}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'tasks' && (
          <div className="dsb-wb-tasks">
            <div className="dsb-wb-section-head">
              <span className="dsb-wb-section-title">运行与任务</span>
              <span className="dsb-wb-section-count">{groupWorks.length}</span>
            </div>
            {groupWorks.length === 0 ? (
              <div className="dsb-wb-empty">暂无后台任务</div>
            ) : (
              groupWorks.map((w) => {
                const isLive = w.status === 'working';
                const isPaused = w.status === 'paused';
                return (
                  <LabBorderBeam key={w.workId} active={isLive} size="sm" borderRadius={12}>
                    <div className={`dsb-wb-task-row${isLive ? ' is-live' : ''}`}>
                      <div className="dsb-wb-task-main">
                        {(isLive || isPaused) && (
                          <LabThinkingOrb
                            state={isLive ? 'working' : 'breathing'}
                            size={20}
                            paused={isPaused}
                            color={isPaused ? '#f59e0b' : undefined}
                          />
                        )}
                        <span className="dsb-wb-task-title" title={w.goal || w.workRef || w.workId}>
                          {w.goal || w.workRef || w.workId}
                        </span>
                        <LabStackedTags
                          maxVisible={2}
                          items={[
                            { id: 'status', label: w.status, tone: isLive ? 'accent' : 'neutral' },
                            ...(w.workRef ? [{ id: 'ref', label: `#${w.workRef}`, tone: 'neutral' as const }] : []),
                          ]}
                        />
                      </div>
                      {(isPaused || isLive) && (
                        <div className="dsb-wb-task-actions">
                          {isPaused && (
                            <LabTactileButton
                              variant="primary"
                              size="sm"
                              onClick={() => void handleWorkAction(w.workId, 'resume')}
                            >
                              恢复
                            </LabTactileButton>
                          )}
                          <LabTactileButton
                            variant="danger"
                            size="sm"
                            onClick={() => void handleWorkAction(w.workId, 'cancel')}
                          >
                            取消
                          </LabTactileButton>
                        </div>
                      )}
                    </div>
                  </LabBorderBeam>
                );
              })
            )}

            <div className="dsb-wb-section-head">
              <span className="dsb-wb-section-title">实验记录</span>
              {runsLoading ? (
                <LabThinkingOrb state="searching" size={20} />
              ) : (
                <span className="dsb-wb-section-count">{runs.length}</span>
              )}
            </div>
            {runs.length === 0 ? (
              <div className="dsb-wb-empty">暂无实验记录</div>
            ) : (
              runs.map((r) => (
                <div key={r.id} className="dsb-wb-task-row">
                  <div className="dsb-wb-task-main">
                    <span className="dsb-wb-task-title">{r.branch || r.roleTag || r.command || r.id}</span>
                    <LabStackedTags
                      maxVisible={2}
                      items={[
                        {
                          id: 'state',
                          label: r.reviewStatus || (r.success ? 'success' : 'failed'),
                          tone: r.success ? 'accent' : 'neutral',
                        },
                      ]}
                    />
                  </div>
                </div>
              ))
            )}

            <div className="dsb-wb-section-head">
              <span className="dsb-wb-section-title">定时计划</span>
              <span className="dsb-wb-section-count">{schedules.length}</span>
            </div>
            {schedules.length === 0 ? (
              <div className="dsb-wb-empty">暂无定时计划</div>
            ) : (
              schedules.map((s) => (
                <div key={s.id} className="dsb-wb-task-row">
                  <div className="dsb-wb-task-main">
                    <span className="dsb-wb-task-title">{s.title}</span>
                    <LabStackedTags
                      maxVisible={1}
                      items={[{ id: 'active', label: s.active ? '启用' : '停用', tone: s.active ? 'accent' : 'neutral' }]}
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {fullscreenEditorOpen && openFilePath && (
        <div
          className="dsb-fs-modal-mask"
          role="dialog"
          aria-modal="true"
          aria-label="工作台文件大窗编辑"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setFullscreenEditorOpen(false);
          }}
        >
          <div className="dsb-fs-modal-card" onMouseDown={(e) => e.stopPropagation()}>
            <div className="dsb-fs-modal-head">
              <div className="dsb-fs-modal-title-wrap">
                <strong>{openFilePath}</strong>
                <span className="dsb-fs-modal-sub">
                  {openFileDirty ? '有未保存修改 · 支持 Cmd/Ctrl + S 保存' : '已同步本地文件'}
                </span>
              </div>
              <div className="dsb-fs-modal-acts">
                <LabTactileButton
                  variant="primary"
                  size="sm"
                  disabled={!openFileDirty || savingFile}
                  onClick={() => void handleSaveFile()}
                >
                  {savingFile ? '保存中…' : '保存 (⌘S)'}
                </LabTactileButton>
                <LabTactileButton
                  variant="neutral"
                  size="sm"
                  onClick={() => setFullscreenEditorOpen(false)}
                >
                  关闭 (Esc)
                </LabTactileButton>
              </div>
            </div>
            <textarea
              className="dsb-fs-modal-editor"
              value={openFileContent}
              spellCheck={false}
              autoFocus
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if (openFileDirty && !savingFile) void handleSaveFile();
                }
              }}
              onChange={(e) => {
                setOpenFileContent(e.target.value);
                setOpenFileDirty(true);
              }}
            />
          </div>
        </div>
      )}
    </aside>
  );
}
