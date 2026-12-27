import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { DocumentSummary, LatexAutoFixResult, LatexCiteLibraryResult, LatexDiagnostic, LatexEngine, LatexProject, LatexSnapshot, SyncTeXBox } from '@cbct/shared';
import { api, streamLatexAutoFix } from '../../api/client';
import { useLatexBuild } from '../../hooks/useLatexBuild';
import { useLatexProject } from '../../hooks/useLatexProject';
import { useLatexRealtime } from '../../hooks/useLatexRealtime';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/Primitives';
import { LATEX_BUILD_STATUS_LABEL, LatexBuildPanel } from './LatexBuildPanel';
import { LatexAIAssistant } from './LatexAIAssistant';
import { LatexAssetPreview } from './LatexAssetPreview';
import { LatexCiteDialog } from './LatexCiteDialog';
import { LatexCitationGuardDialog } from './LatexCitationGuardDialog';
import { LatexEditor } from './LatexEditor';
import { LatexFileTree } from './LatexFileTree';
import { LatexGitDialog } from './LatexGitDialog';
import { LatexPdfPreview } from './LatexPdfPreview';
import { LatexRebuttalDiffDialog } from './LatexRebuttalDiffDialog';
import { LatexRebuttalWorkbench } from './LatexRebuttalWorkbench';
import { LatexToolbar } from './LatexToolbar';
import { LatexRealtimePreview } from './LatexRealtimePreview';
import { STORAGE_KEYS } from '../../lib/storage';

/**
 * 打开的项目：左文件树 / 中多 Tab 编辑器 / 右编译产物与诊断。
 *
 * 编译流程刻意固定为「先把改动落盘 → 再编译」：否则用户刚敲的字不会出现在 PDF 里，
 * 而他会以为编译坏了（脏文件不落盘是最容易发生也最难自查的一类问题）。
 * 自动编译按「已保存内容的指纹」触发，编译本身不会改变指纹，因此不会自激。
 */
export function LatexWorkspace({
  project,
  documents = [],
  onClose,
  onProjectChange,
  registerBeforeLeave,
}: {
  project: LatexProject;
  documents?: DocumentSummary[];
  onClose: () => void;
  onProjectChange: (project: LatexProject) => void;
  registerBeforeLeave?: (guard: (() => Promise<boolean>) | null) => void;
}) {
  const state = useLatexProject(project.id);
  const compiler = useLatexBuild(project.id);
  const [realtimeEnabled, setRealtimeEnabled] = useState(false);
  const realtime = useLatexRealtime(project.id, (state.project ?? project).mainFile,
    (state.project ?? project).engine, realtimeEnabled, state.files);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string | null>(null);
  const [logLoading, setLogLoading] = useState(false);
  const [reveal, setReveal] = useState<{ path: string; line: number; nonce: number } | null>(null);
  const [citeDialogOpen, setCiteDialogOpen] = useState(false);
  const [citationGuardOpen, setCitationGuardOpen] = useState(false);
  const [gitDialogOpen, setGitDialogOpen] = useState(false);
  const [rebuttalDiffOpen, setRebuttalDiffOpen] = useState(false);
  const [pendingCiteInsert, setPendingCiteInsert] = useState<{ keys: string[]; nonce: number } | null>(null);
  const [syncTarget, setSyncTarget] = useState<{ page: number; boxes: SyncTeXBox[]; nonce: number } | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [activeAssetPath, setActiveAssetPath] = useState<string | null>(null);
  const [assetPreview, setAssetPreview] = useState<{ path: string; url: string; contentType: string; size: number } | null>(null);
  const [assetLoading, setAssetLoading] = useState(false);
  const [assetError, setAssetError] = useState('');
  const [rightPanel, setRightPanel] = useState<'none' | 'ai' | 'rebuttal'>('none');
  const assistantOpen = rightPanel === 'ai';
  const rebuttalOpen = rightPanel === 'rebuttal';
  const rightPanelOpen = rightPanel !== 'none';
  const [paneWeights, setPaneWeights] = useState<[number, number, number]>([0.5, 0.5, 0]);
  const [treeWidth, setTreeWidth] = useState(() => {
    if (typeof window === 'undefined') return 250;
    const saved = Number(window.localStorage.getItem(STORAGE_KEYS.latexTreeWidth));
    return Number.isFinite(saved) && saved >= 180 ? Math.min(saved, 900) : 250;
  });
  const panesRef = useRef<HTMLDivElement>(null);
  const resizeGesture = useRef<{ divider: 0 | 1; startX: number; weights: [number, number, number] } | null>(null);
  const treeResizeGesture = useRef<{ startX: number; startWidth: number } | null>(null);
  const treeWidthRef = useRef(treeWidth);
  treeWidthRef.current = treeWidth;
  const rightPanelOpenRef = useRef(rightPanelOpen);
  rightPanelOpenRef.current = rightPanelOpen;
  const assetRequest = useRef(0);
  const lastCompiledSignature = useRef('');
  const assetUrl = assetPreview?.url;

  useEffect(() => () => { if (assetUrl) URL.revokeObjectURL(assetUrl); }, [assetUrl]);
  useEffect(() => () => { assetRequest.current += 1; }, []);

  const setRightPanelVisibility = useCallback((next: 'none' | 'ai' | 'rebuttal') => {
    setRightPanel(next);
    setPaneWeights((weights) => {
      if (next !== 'none') {
        if (weights[2] > 0) return weights;
        const editorPdfTotal = weights[0] + weights[1] || 1;
        return [weights[0] / editorPdfTotal * 0.7, weights[1] / editorPdfTotal * 0.7, 0.3];
      }
      const editorPdfTotal = weights[0] + weights[1] || 1;
      return [weights[0] / editorPdfTotal, weights[1] / editorPdfTotal, 0];
    });
  }, []);

  const resizePanes = useCallback((event: PointerEvent) => {
    const treeGesture = treeResizeGesture.current;
    if (treeGesture) {
      const nextWidth = Math.max(180, Math.min(900, treeGesture.startWidth + event.clientX - treeGesture.startX));
      treeWidthRef.current = nextWidth;
      setTreeWidth(nextWidth);
      return;
    }
    const gesture = resizeGesture.current;
    if (!gesture || !panesRef.current) return;
    const bounds = panesRef.current.getBoundingClientRect();
    const contentWidth = Math.max(bounds.width, panesRef.current.scrollWidth);
    const isRightPanelOpen = rightPanelOpenRef.current;
    const fixedWidth = treeWidthRef.current + 6 * (isRightPanelOpen ? 2 : 1) + 260 + 300 + (isRightPanelOpen ? 320 : 0);
    const flexibleWidth = Math.max(1, contentWidth - fixedWidth);
    const left = gesture.divider;
    const pairTotal = gesture.weights[left]! + gesture.weights[left + 1]!;
    const delta = (event.clientX - gesture.startX) / flexibleWidth;
    const nextLeft = Math.max(0, Math.min(pairTotal, gesture.weights[left]! + delta));
    setPaneWeights((weights) => {
      const next: [number, number, number] = [...weights];
      next[left] = nextLeft;
      next[left + 1] = pairTotal - nextLeft;
      return next;
    });
  }, []);

  const stopResize = useCallback(() => {
    if (treeResizeGesture.current) {
      treeResizeGesture.current = null;
      window.localStorage.setItem(STORAGE_KEYS.latexTreeWidth, String(treeWidthRef.current));
    }
    resizeGesture.current = null;
    document.body.style.removeProperty('cursor');
    document.body.style.removeProperty('user-select');
  }, []);

  useEffect(() => {
    window.addEventListener('pointermove', resizePanes);
    window.addEventListener('pointerup', stopResize);
    window.addEventListener('pointercancel', stopResize);
    return () => {
      window.removeEventListener('pointermove', resizePanes);
      window.removeEventListener('pointerup', stopResize);
      window.removeEventListener('pointercancel', stopResize);
      stopResize();
    };
  }, [resizePanes, stopResize]);

  const beginResize = (divider: 0 | 1, event: ReactPointerEvent<HTMLDivElement>) => {
    resizeGesture.current = { divider, startX: event.clientX, weights: [...paneWeights] };
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  const beginTreeResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    treeResizeGesture.current = { startX: event.clientX, startWidth: treeWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  const nudgeDivider = (divider: 0 | 1, direction: -1 | 1) => {
    setPaneWeights((weights) => {
      const next: [number, number, number] = [...weights];
      const pairTotal = weights[divider]! + weights[divider + 1]!;
      const bounds = panesRef.current?.getBoundingClientRect();
      const contentWidth = Math.max(bounds?.width ?? 1200, panesRef.current?.scrollWidth ?? 0);
      const fixedWidth = treeWidth + 6 * (rightPanelOpen ? 2 : 1) + 260 + 300 + (rightPanelOpen ? 320 : 0);
      const flexibleWidth = Math.max(1, contentWidth - fixedWidth);
      const step = Math.min(pairTotal / 2, 18 / flexibleWidth);
      next[divider] = Math.max(0, Math.min(pairTotal, weights[divider]! + direction * step));
      next[divider + 1] = pairTotal - next[divider];
      return next;
    });
  };

  const patch = useCallback(
    async (next: { title?: string; mainFile?: string; engine?: LatexEngine; autoCompile?: boolean; aiAutoFix?: boolean }) => {
      try {
        const updated = await api.latexUpdateProject(project.id, next);
        state.setProject(updated);
        onProjectChange(updated);
      } catch (cause) {
        state.setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [onProjectChange, project.id, state],
  );

  const dirtyCount = state.files.filter((file) => file.dirty).length;

  useEffect(() => {
    registerBeforeLeave?.(state.flushAll);
    return () => registerBeforeLeave?.(null);
  }, [registerBeforeLeave, state.flushAll]);

  const compile = useCallback(async () => {
    // 先把所有改动落盘：编译的是磁盘上的源码，不是编辑器里的草稿。
    if (!(await state.flushAll())) return;
    await compiler.start();
  }, [compiler, state]);

  // ---- AI 直接写盘 + 源码快照 ----
  const [snapshots, setSnapshots] = useState<LatexSnapshot[]>([]);
  const [autoFixRunning, setAutoFixRunning] = useState(false);
  const [autoFixStages, setAutoFixStages] = useState<string[]>([]);
  const [autoFixResult, setAutoFixResult] = useState<LatexAutoFixResult | null>(null);
  const [autoFixError, setAutoFixError] = useState('');

  const refreshSnapshots = useCallback(async () => {
    try {
      const result = await api.latexSnapshots(project.id);
      setSnapshots(result.snapshots);
    } catch {
      // 快照列表只是辅助信息：拉不到不该打断写作。
    }
  }, [project.id]);

  const applyAIFix = useCallback(async (proposal: { filePath: string; original: string; content: string }, signal?: AbortSignal) => {
    const notice = await state.applyAIEdit(proposal, signal);
    void refreshSnapshots();
    void state.refreshTree();
    void state.refreshIndex();
    return notice;
  }, [refreshSnapshots, state]);

  const handleAgentDirectApplied = useCallback(async (filePaths: string[]) => {
    await state.refreshTree().catch(() => undefined);
    for (const path of filePaths) {
      if (state.files.some((file) => file.path === path)) {
        await state.reloadFile(path).catch(() => undefined);
      } else {
        await state.openFile(path).catch(() => undefined);
      }
    }
    if (filePaths.length > 0) {
      state.setActivePath(filePaths[0]!);
    }
    await state.refreshIndex().catch(() => undefined);
    await refreshSnapshots().catch(() => undefined);
    state.setStatus(`智能体已更新 ${filePaths.length} 个文件：${filePaths.join('、')}`);
  }, [refreshSnapshots, state]);

  useEffect(() => {
    void refreshSnapshots();
  }, [refreshSnapshots]);

  /**
   * 跑一次「AI 直接写盘」。
   *
   * 关键在写盘之后：服务端改了磁盘上的文件，编辑器里还留着旧内容
   * （下次保存就会撞 revision 冲突），所以这里必须重新载入受影响的文件、
   * 刷新编译历史与快照列表——否则界面会显示一份已经不存在的稿子。
   */
  const runAutoFix = useCallback(
    async (question: string) => {
      // 面板上显示的就是「要修哪个文件」，这里必须用同一套回退规则（打开的文件 → 根文档），
      // 否则会出现「按钮上写着 broken.tex，点了却说先打开文件」的自相矛盾。
      const target = state.activePath ?? (state.project ?? project).mainFile;
      if (!target) {
        setAutoFixError('这个项目还没有根文档：请先在工具栏指定。');
        return;
      }
      // 先把自己的改动落盘：AI 读到的是磁盘内容，编辑器里的草稿不算数。
      if (!(await state.flushAll())) {
        setAutoFixError('有文件没能保存，已中止：请先处理保存冲突。');
        return;
      }
      setAutoFixRunning(true);
      setAutoFixError('');
      setAutoFixStages([]);
      setAutoFixResult(null);
      try {
        await streamLatexAutoFix(
          { projectId: project.id, projectTitle: (state.project ?? project).title, filePath: target, question },
          (event) => {
            if (event.error) {
              setAutoFixError(event.error);
              return;
            }
            if (event.stage && event.detail) {
              setAutoFixStages((current) => [...current, event.detail!]);
              return;
            }
            if (event.done && event.result) {
              setAutoFixResult(event.result);
              if (event.result.outcome === 'kept') {
                setAutoFixStages((current) => [...current, '已保留修改']);
              } else {
                setAutoFixStages((current) => [...current, '已自动回滚']);
              }
            }
          },
        );
      } catch (cause) {
        setAutoFixError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setAutoFixRunning(false);
        // 无论保留还是回滚，磁盘都可能已经变了：把编辑器与状态拉回真实情况。
        await state.reloadFile(target).catch(() => undefined);
        await state.refreshTree().catch(() => undefined);
        await compiler.reloadHistory();
        await refreshSnapshots();
      }
    },
    [compiler, project, refreshSnapshots, state],
  );

  const rollbackSnapshot = useCallback(
    async (snapshotId: string) => {
      setAutoFixError('');
      try {
        const report = await api.latexRestoreSnapshot(snapshotId);
        // 回滚后打开的每个文件都可能已经不是编辑器里那份：全部重新载入。
        for (const file of state.files) {
          await state.reloadFile(file.path).catch(() => undefined);
        }
        await state.refreshTree();
        await state.refreshIndex();
        await compiler.reloadHistory();
        await refreshSnapshots();
        setAutoFixResult(null);
        state.setStatus(
          `已回滚 ${report.restored} 个文件` +
            (report.removedFiles.length ? `，移除 ${report.removedFiles.length} 项新增内容` : ''),
        );
      } catch (cause) {
        setAutoFixError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [compiler, refreshSnapshots, state],
  );

  // 自动编译：内容已保存且与上次编译不同时触发一次。
  const savedSignature = useMemo(
    () => state.files.map((file) => `${file.path}:${file.revision}`).sort().join('|'),
    [state.files],
  );
  useEffect(() => {
    const current = state.project ?? project;
    if (!current.autoCompile || realtimeEnabled) return;
    if (!savedSignature || savedSignature === lastCompiledSignature.current) return;
    if (compiler.running || dirtyCount > 0) return;
    lastCompiledSignature.current = savedSignature;
    void compiler.start();
  }, [compiler, dirtyCount, project, savedSignature, state.project, realtimeEnabled]);

  // 成功编译后把指纹记下来，避免刚编译完又被自动编译触发一次。
  useEffect(() => {
    if (compiler.build?.status === 'succeeded') lastCompiledSignature.current = savedSignature;
  }, [compiler.build?.status, savedSignature]);

  const importZip = useCallback(
    async (file: File) => {
      setBusy(true);
      try {
        if (!(await state.flushAll())) return;
        const report = await api.latexImportZip(project.id, file);
        await state.refreshTree();
        await state.refreshIndex();
        await state.reload();
        state.setStatus(
          `已导入 ${report.files} 个文件，根文档：${report.mainFile}` +
            (report.skipped.length ? `；跳过 ${report.skipped.length} 项` : ''),
        );
      } catch (cause) {
        state.setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [project.id, state],
  );

  const exportZip = useCallback(async () => {
    setBusy(true);
    try {
      if (!(await state.flushAll())) return;
      const filename = await api.latexExportZip(project.id);
      state.setStatus(`已导出 ${filename}`);
    } catch (cause) {
      state.setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [project.id, state]);

  const openTextFile = useCallback((path: string) => {
    assetRequest.current += 1;
    setActiveAssetPath(null);
    setAssetPreview(null);
    setAssetLoading(false);
    setAssetError('');
    void state.openFile(path);
  }, [state.openFile]);

  const openAsset = useCallback(async (path: string) => {
    const requestId = ++assetRequest.current;
    state.setActivePath(path);
    setActiveAssetPath(path);
    setAssetPreview(null);
    setAssetError('');
    setAssetLoading(true);
    try {
      const blob = await api.latexAsset(project.id, path);
      if (requestId !== assetRequest.current) return;
      const url = URL.createObjectURL(blob);
      setAssetPreview({ path, url, contentType: blob.type || 'application/octet-stream', size: blob.size });
    } catch (cause) {
      if (requestId === assetRequest.current) setAssetError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (requestId === assetRequest.current) setAssetLoading(false);
    }
  }, [project.id, state.setActivePath]);

  const uploadAssets = useCallback(async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    try {
      for (const file of files) await api.latexUploadAsset(project.id, `figures/${file.name}`, file);
      await state.refreshTree();
      state.setStatus(`已上传 ${files.length} 个资源到 figures/`);
      await openAsset(`figures/${files[0]!.name}`);
    } catch (cause) {
      state.setError(cause instanceof Error ? cause.message : String(cause));
      await state.refreshTree();
    } finally {
      setBusy(false);
    }
  }, [openAsset, project.id, state]);

  /** 点诊断：打开对应文件并滚到那一行。 */
  const openDiagnostic = useCallback(
    async (diagnostic: LatexDiagnostic) => {
      if (!diagnostic.file) return;
      await state.openFile(diagnostic.file);
      setReveal({
        path: diagnostic.file,
        line: diagnostic.line && diagnostic.line > 0 ? diagnostic.line : 1,
        nonce: Date.now(),
      });
    },
    [state],
  );

  const activeBuildId = compiler.build?.id ?? null;
  useEffect(() => {
    setLog(null);
  }, [activeBuildId]);

  const showLog = useCallback(async () => {
    if (!compiler.build || !compiler.build.hasLog) return;
    setLogLoading(true);
    try {
      const result = await api.latexBuildLog(compiler.build.id);
      setLog(result.log);
    } catch (cause) {
      state.setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLogLoading(false);
    }
  }, [compiler.build, state]);

  const current = state.project ?? project;
  const activeBuild = compiler.build;
  const stalePdf = Boolean(
    activeBuild?.hasPdf
    && !compiler.running
    && !compiler.starting
    && !realtimeEnabled
    && (dirtyCount > 0 || (savedSignature && lastCompiledSignature.current && savedSignature !== lastCompiledSignature.current)),
  );

  const handleLibraryCited = useCallback(
    async (result: LatexCiteLibraryResult) => {
      await state.refreshTree();
      if (state.files.some((file) => file.path === result.bibFile)) {
        await state.reloadFile(result.bibFile).catch(() => undefined);
      }
      await state.refreshIndex();
      setPendingCiteInsert((currentInsert) => ({
        keys: result.keys,
        nonce: (currentInsert?.nonce ?? 0) + 1,
      }));
      const details: string[] = [];
      if (result.inserted.length) details.push(`已写入 ${result.inserted.length} 条到 ${result.bibFile}`);
      if (result.alreadyPresent.length) details.push(`复用既有键 ${result.alreadyPresent.length} 条`);
      state.setStatus(details.join('，') || `已插入 \\cite{${result.keys.join(', ')}}`);
    },
    [state],
  );

  const insertTexSnippet = useCallback(
    async (snippet: string, label?: string, preferredFile?: string) => {
      const trimmed = snippet.trim();
      if (!trimmed) return;
      const targetPath =
        (state.active && /\.tex$/i.test(state.active.path) ? state.active.path : null)
        ?? (preferredFile && state.nodes.some((n) => n.path === preferredFile) ? preferredFile : null)
        ?? current.mainFile;
      if (!targetPath) {
        state.setError('请先打开或指定一个 .tex 文件');
        return;
      }
      let sourceText: string;
      const openExisting = state.files.find((file) => file.path === targetPath);
      if (openExisting) {
        sourceText = openExisting.content;
        openTextFile(targetPath);
      } else {
        const opened = await state.openFile(targetPath);
        if (!opened) return;
        try {
          const fetched = await api.latexFile(project.id, targetPath);
          sourceText = fetched.content;
        } catch (cause) {
          state.setError(cause instanceof Error ? cause.message : String(cause));
          return;
        }
        setActiveAssetPath(null);
      }

      const marker = label ? `% [Rebuttal ${label}]\n` : '';
      const block = `${marker}${trimmed}`;
      const endDocIdx = sourceText.lastIndexOf('\\end{document}');
      let nextContent: string;
      let insertedLine: number;
      if (endDocIdx >= 0) {
        const before = sourceText.slice(0, endDocIdx).replace(/\s*$/, '');
        const after = sourceText.slice(endDocIdx);
        const prefix = before ? `${before}\n\n` : '';
        insertedLine = prefix.split('\n').length;
        nextContent = `${prefix}${block}\n\n${after}`;
      } else {
        const base = sourceText.replace(/\s*$/, '');
        const prefix = base ? `${base}\n\n` : '';
        insertedLine = prefix.split('\n').length;
        nextContent = `${prefix}${block}\n`;
      }
      state.updateContent(targetPath, nextContent);
      setReveal({ path: targetPath, line: insertedLine, nonce: Date.now() });
      state.setStatus(`已插入修订片段到 ${targetPath}:${insertedLine}`);
    },
    [current.mainFile, openTextFile, project.id, state],
  );

  const handleRebuttalExported = useCallback(
    async (filePath: string) => {
      await state.refreshTree().catch(() => undefined);
      if (state.files.some((file) => file.path === filePath)) {
        await state.reloadFile(filePath).catch(() => undefined);
      } else {
        await state.openFile(filePath).catch(() => undefined);
      }
      openTextFile(filePath);
      await state.refreshIndex().catch(() => undefined);
      state.setStatus(`已生成并打开 ${filePath}`);
    },
    [openTextFile, state],
  );

  const syncToPdf = useCallback(
    async (path: string, line: number) => {
      if (!activeBuild || !activeBuild.hasPdf) {
        state.setError('请先编译生成 PDF，再使用 SyncTeX 定位。');
        return;
      }
      if (realtimeEnabled) {
        setRealtimeEnabled(false);
      }
      setSyncBusy(true);
      try {
        const result = await api.latexSyncTeXForward(activeBuild.id, path, line);
        setSyncTarget({ page: result.page, boxes: result.boxes, nonce: Date.now() });
        state.setStatus(
          result.exact
            ? `SyncTeX：已定位到 PDF 第 ${result.page} 页`
            : `SyncTeX：当前行无直接排版节点，已就近定位到第 ${result.page} 页（对应第 ${result.line} 行）`,
        );
      } catch (cause) {
        state.setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setSyncBusy(false);
      }
    },
    [activeBuild, realtimeEnabled, state],
  );

  const reverseSync = useCallback(
    async (page: number, x: number, y: number) => {
      if (!activeBuild || !activeBuild.hasPdf) return;
      try {
        const location = await api.latexSyncTeXReverse(activeBuild.id, page, x, y);
        await state.openFile(location.file);
        setReveal({ path: location.file, line: location.line, nonce: Date.now() });
        state.setStatus(`SyncTeX：已跳回 ${location.file}:${location.line}`);
      } catch (cause) {
        state.setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [activeBuild, state],
  );

  return (
    <section className="latex-workspace">
      <LatexToolbar
        project={current}
        nodes={state.nodes}
        busy={busy || state.loading}
        dirtyCount={dirtyCount}
        realtimeEnabled={realtimeEnabled}
        compiling={compiler.running}
        starting={compiler.starting}
        hasBuild={Boolean(activeBuild)}
        hasPdf={Boolean(activeBuild?.hasPdf)}
        toolchains={compiler.toolchains}
        onToggleRealtime={(enabled) => setRealtimeEnabled(enabled)}
        onCompile={() => void compile()}
        onCancelCompile={() => void compiler.cancel()}
        onPatch={(next) => void patch(next)}
        onFlush={() => void state.flushAll()}
        onExportZip={() => void exportZip()}
        onImportZip={(file) => void importZip(file)}
        onOpenGit={() => setGitDialogOpen(true)}
        onOpenCitationGuard={() => setCitationGuardOpen(true)}
        onOpenRebuttalDiff={() => {
          void refreshSnapshots();
          setRebuttalDiffOpen(true);
        }}
        onDownloadPdf={() => {
          if (!activeBuild) return;
          void api.latexDownloadPdf(activeBuild.id, `${current.title || 'document'}.pdf`);
        }}
        onReloadToolchains={() => void compiler.reloadToolchains()}
        onToggleRebuttal={() => setRightPanelVisibility(rebuttalOpen ? 'none' : 'rebuttal')}
        rebuttalOpen={rebuttalOpen}
        onToggleAI={() => setRightPanelVisibility(assistantOpen ? 'none' : 'ai')}
        aiOpen={assistantOpen}
        onBack={() => {
          void state.flushAll().then((saved) => { if (saved) onClose(); });
        }}
      />
      <div
        className="latex-panes"
        ref={panesRef}
        style={{
          gridTemplateColumns: rightPanelOpen
            ? `${treeWidth}px 6px minmax(260px, ${(paneWeights[0] * 1000).toFixed(2)}fr) 6px minmax(300px, ${(paneWeights[1] * 1000).toFixed(2)}fr) 6px minmax(320px, ${(paneWeights[2] * 1000).toFixed(2)}fr)`
            : `${treeWidth}px 6px minmax(260px, ${(paneWeights[0] * 1000).toFixed(2)}fr) 6px minmax(300px, ${(paneWeights[1] * 1000).toFixed(2)}fr)`,
        }}
      >
        <aside className="latex-pane-tree">
          <LatexFileTree
            nodes={state.nodes}
            activePath={state.activePath}
            mainFile={current.mainFile}
            busy={busy}
            onOpen={openTextFile}
            onOpenAsset={(path) => void openAsset(path)}
            onUploadAssets={(files) => void uploadAssets(files)}
            onOp={(op) => void state.applyOp(op)}
            onDelete={(path) => void state.removeFile(path)}
            onExportZip={() => void exportZip()}
          />
        </aside>
        <div
          className="latex-pane-resizer"
          role="separator"
          aria-label="调整项目目录宽度"
          aria-orientation="vertical"
          aria-valuenow={Math.round(treeWidth)}
          aria-valuemin={180}
          aria-valuemax={900}
          tabIndex={0}
          onPointerDown={beginTreeResize}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault();
              setTreeWidth((width) => {
                const nextWidth = Math.max(180, Math.min(900, width + (event.key === 'ArrowRight' ? 18 : -18)));
                window.localStorage.setItem(STORAGE_KEYS.latexTreeWidth, String(nextWidth));
                return nextWidth;
              });
            }
          }}
        />
        <div className="latex-pane-editor">
          <div className={`latex-editor-host${activeAssetPath ? ' hidden' : ''}`}>
            <LatexEditor
              files={state.files}
              active={state.active}
              index={state.index}
              reveal={reveal}
              pendingCiteInsert={pendingCiteInsert}
              onActivate={openTextFile}
              onClose={(path) => void state.closeFile(path)}
              onChange={state.updateContent}
              onSave={(path) => void state.saveFile(path)}
              onReload={(path) => void state.reloadFile(path)}
              onForceSave={(path) => void state.forceSave(path)}
              onSyncToPdf={(path, line) => void syncToPdf(path, line)}
              onOpenLibraryCite={() => setCiteDialogOpen(true)}
              syncBusy={syncBusy}
              readOnly={autoFixRunning}
            />
          </div>
          {activeAssetPath ? (
            <LatexAssetPreview
              path={activeAssetPath}
              asset={assetPreview?.path === activeAssetPath ? assetPreview : null}
              loading={assetLoading}
              error={assetError}
            />
          ) : null}
        </div>
        <div
          className="latex-pane-resizer"
          role="separator"
          aria-label="调整 TeX 编辑区和 PDF 预览区宽度"
          aria-orientation="vertical"
          aria-valuenow={Math.round(paneWeights[0] * 100)}
          tabIndex={0}
          onPointerDown={(event) => beginResize(0, event)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault();
              nudgeDivider(0, event.key === 'ArrowLeft' ? -1 : 1);
            }
          }}
        />
        <aside className="latex-pane-preview">
          {!realtimeEnabled ? (
            <header className="latex-inspector-topbar">
              <span
                className={`rx-cstat${
                  !activeBuild
                    ? ''
                    : activeBuild.status === 'failed' || activeBuild.status === 'timeout' || activeBuild.errorCount > 0
                      ? ' bad'
                      : activeBuild.warningCount > 0
                        ? ' warn'
                        : activeBuild.status === 'succeeded'
                          ? ' good'
                          : ''
                }`}
              >
                <span className="d" />
                <span className="tabular-nums">
                  {compiler.running
                    ? '编译中…'
                    : activeBuild
                      ? `${LATEX_BUILD_STATUS_LABEL[activeBuild.status] ?? activeBuild.status} · ${activeBuild.errorCount} 错误 · ${activeBuild.warningCount} 警告${activeBuild.pages ? ` · ${activeBuild.pages} 页` : ''}`
                      : '尚未编译'}
                </span>
              </span>

              {state.status ? (
                <span className="latex-status-note" title={state.status}>
                  {state.status}
                  <button type="button" onClick={() => state.setStatus('')} aria-label="清除提示">×</button>
                </span>
              ) : null}

              <span className="rx-topbar-spacer" />

              {activeBuild?.hasPdf ? (
                <IconButton
                  size="sm"
                  icon="import"
                  label="下载 PDF"
                  onClick={() => void api.latexDownloadPdf(activeBuild.id, `${current.title || 'document'}.pdf`)}
                />
              ) : null}
            </header>
          ) : null}

          {stalePdf ? (
            <div className="rx-stale" role="status">
              <Icon name="alert" size={14} />
              <span>当前 PDF 是上一次编译的产物，源码已修改</span>
              <button
                type="button"
                className="rx-btn sm ghost"
                onClick={() => void compile()}
              >
                重新编译
              </button>
            </div>
          ) : null}

          {realtimeEnabled ? (
            <LatexRealtimePreview
              realtime={realtime}
              supported={['lualatex', 'xelatex', 'pdflatex'].includes(current.engine)}
              onSwitchEngine={() => void patch({ engine: 'lualatex' })}
              onDiagnostic={(diagnostic) => {
                const raw = diagnostic.file?.replaceAll('\\', '/').replace(/^\.\//, '');
                const file = state.nodes.map((node) => node.path).sort((a, b) => b.length - a.length)
                  .find((path) => raw === path || raw?.endsWith(`/${path}`));
                if (file && !file.startsWith('/') && !file.includes(':') && !file.split('/').includes('..')) {
                  void state.openFile(file).then(() => setReveal({ path: file, line: diagnostic.line || 1, nonce: Date.now() }));
                }
              }}
            />
          ) : (
            <>
              <LatexPdfPreview
                buildId={activeBuild && activeBuild.hasPdf ? activeBuild.id : null}
                load={api.latexBuildPdf}
                syncTarget={syncTarget}
                onReverseSync={(pageNumber, x, y) => void reverseSync(pageNumber, x, y)}
                onError={(message) => state.setError(message)}
                onDownload={() => {
                  if (!activeBuild) return;
                  void api.latexDownloadPdf(activeBuild.id, `${current.title || 'document'}.pdf`);
                }}
              />
              <LatexBuildPanel
                toolchains={compiler.toolchains}
                build={activeBuild}
                log={log}
                logLoading={logLoading}
                stateError={state.error}
                compilerError={compiler.error}
                onClearStateError={() => state.setError('')}
                onClearCompilerError={() => compiler.setError('')}
                onReloadToolchains={() => void compiler.reloadToolchains()}
                onOpenDiagnostic={(diagnostic) => void openDiagnostic(diagnostic)}
                onEnsureLog={() => void showLog()}
              />
            </>
          )}
        </aside>
        {rightPanelOpen ? (
          <>
            <div
              className="latex-pane-resizer"
              role="separator"
              aria-label={rebuttalOpen ? '调整 PDF 预览区和审稿回复工作台宽度' : '调整 PDF 预览区和 AI 助手宽度'}
              aria-orientation="vertical"
              aria-valuenow={Math.round(paneWeights[1] * 100)}
              tabIndex={0}
              onPointerDown={(event) => beginResize(1, event)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  nudgeDivider(1, event.key === 'ArrowLeft' ? -1 : 1);
                }
              }}
            />
            {assistantOpen ? (
              <LatexAIAssistant
                projectId={current.id}
                projectTitle={current.title}
                filePath={activeAssetPath ?? state.active?.path ?? current.mainFile}
                source={state.active?.content ?? ''}
                build={activeBuild}
                documents={documents}
                aiAutoFix={current.aiAutoFix}
                autoFixRunning={autoFixRunning}
                autoFixStages={autoFixStages}
                autoFixResult={autoFixResult}
                autoFixError={autoFixError}
                snapshots={snapshots}
                onClose={() => setRightPanelVisibility('none')}
                onApplyFix={applyAIFix}
                onAutoFix={(question) => void runAutoFix(question)}
                onRollbackSnapshot={(snapshotId) => void rollbackSnapshot(snapshotId)}
                onRefreshSnapshots={() => void refreshSnapshots()}
                onAgentDirectApplied={handleAgentDirectApplied}
                onOpenFile={openTextFile}
                onCompile={() => { if (!compiler.running && !compiler.starting) void compile(); }}
                compiling={compiler.running || compiler.starting}
              />
            ) : (
              <LatexRebuttalWorkbench
                projectId={current.id}
                projectTitle={current.title}
                activeFilePath={activeAssetPath ?? state.active?.path ?? current.mainFile}
                onClose={() => setRightPanelVisibility('none')}
                onInsertTex={insertTexSnippet}
                onExportedTex={handleRebuttalExported}
              />
            )}
          </>
        ) : null}
      </div>
      <LatexCiteDialog
        open={citeDialogOpen}
        projectId={current.id}
        documents={documents}
        nodes={state.nodes}
        onClose={() => setCiteDialogOpen(false)}
        onInserted={handleLibraryCited}
      />
      <LatexCitationGuardDialog
        open={citationGuardOpen}
        projectId={current.id}
        onClose={() => setCitationGuardOpen(false)}
        onOpenFileAtLine={(filePath, line) => {
          openTextFile(filePath);
          if (line) setReveal({ path: filePath, line, nonce: Date.now() });
        }}
        onBibUpdated={() => {
          void state.reload();
        }}
      />
      {gitDialogOpen ? (
        <LatexGitDialog
          open={gitDialogOpen}
          projectId={current.id}
          projectTitle={current.title}
          onClose={() => setGitDialogOpen(false)}
          onSyncComplete={() => {
            void state.reload();
          }}
        />
      ) : null}
      {rebuttalDiffOpen ? (
        <LatexRebuttalDiffDialog
          open={rebuttalDiffOpen}
          projectId={current.id}
          projectTitle={current.title}
          filePath={activeAssetPath ?? state.active?.path ?? current.mainFile}
          currentSource={state.active?.content ?? ''}
          snapshots={snapshots}
          documents={documents}
          onClose={() => setRebuttalDiffOpen(false)}
          onOpenWrittenFile={(writtenPath) => {
            void state.reload();
            void openTextFile(writtenPath);
          }}
        />
      ) : null}
    </section>
  );
}
