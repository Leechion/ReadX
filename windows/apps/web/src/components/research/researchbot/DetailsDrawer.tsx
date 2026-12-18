import { useEffect, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import {
  isDSResearchGroup,
  type ResearchBot,
  type DSChatKind,
  type DSGroup,
  type DSRosterSnapshot,
  type DSUsageSummary,
} from '@cbct/shared';
import { BotMark } from './CharacterMark';
import { scopedBotChatId } from './useResearchBotStore';
import {
  BOT_PERMISSION_OPTIONS,
  permissionDescForPreset,
  permissionPresetForValue,
  permissionValueForPreset,
} from './permission-presets';
import { api } from '../../../api/client';
import { RxSelect } from '../../ui/Primitives';
import { ModelSelect } from '../../ui/ModelSelect';
import { resolveModel, resolveProviderModel } from '../../../modelCatalog';
import { getCuratedBatchModelGroups, getEffectiveProviderModels, hasUserCuratedModels } from './modelSelection';
import type { SettingsPageId } from './ResearchBotSidebar';
import { LabEffortSlider, LabElasticResizer, LabTactileButton } from './leibox/LabLeiBoxKit';
import { LabCodeTab } from '../autoresearch/LabCodeTab';
import { ManuscriptReaderTab } from './autoresearch-ui/ManuscriptReaderTab';
import { defaultEffortForLevels, modelRefEfforts, pickEffortForLevels } from './modelEfforts';

export type DrawerTabId = 'details' | 'workspace' | 'code' | 'manuscript';

function detectEditorLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.tex') || lower.endsWith('.bib')) return 'latex';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx')) return 'javascript';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.sh') || lower.endsWith('.bash')) return 'shell';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.html')) return 'html';
  return 'plaintext';
}

function currentMonacoTheme(): 'vs-dark' | 'vs' {
  if (typeof document === 'undefined') return 'vs';
  return document.documentElement.dataset.theme === 'dark' ||
    document.documentElement.classList.contains('dark')
    ? 'vs-dark'
    : 'vs';
}

function WorkspaceCodeEditor({
  filePath,
  value,
  expanded,
  onChange,
  onSave,
}: {
  filePath: string;
  value: string;
  expanded?: boolean;
  onChange: (next: string) => void;
  onSave?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null);
  const monacoRef = useRef<typeof Monaco | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  const [ready, setReady] = useState(false);

  const language = detectEditorLanguage(filePath);

  useEffect(() => {
    let cancelled = false;
    let themeObs: MutationObserver | null = null;
    setReady(false);

    const mount = async () => {
      try {
        if (!hostRef.current) return;
        const monaco = await import('monaco-editor');
        if (cancelled || !hostRef.current) return;
        monacoRef.current = monaco;

        editorRef.current?.dispose();
        modelRef.current?.dispose();

        const model = monaco.editor.createModel(value, language);
        modelRef.current = model;
        const ed = monaco.editor.create(hostRef.current, {
          model,
          theme: currentMonacoTheme(),
          automaticLayout: true,
          minimap: { enabled: Boolean(expanded) },
          fontSize: expanded ? 13.5 : 13,
          lineHeight: 21,
          lineNumbers: 'on',
          wordWrap: 'on',
          scrollBeyondLastLine: false,
          tabSize: 2,
          padding: { top: 10, bottom: 14 },
        });
        editorRef.current = ed;

        ed.onDidChangeModelContent(() => {
          const cur = model.getValue();
          onChangeRef.current(cur);
        });
        ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          onSaveRef.current?.();
        });

        themeObs = new MutationObserver(() => {
          monacoRef.current?.editor.setTheme(currentMonacoTheme());
        });
        themeObs.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme', 'class'],
        });
        setReady(true);
      } catch {
        setReady(false);
      }
    };

    void mount();
    return () => {
      cancelled = true;
      themeObs?.disconnect();
      editorRef.current?.dispose();
      editorRef.current = null;
      modelRef.current?.dispose();
      modelRef.current = null;
    };
    // Re-mount only when switching file path or modal state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, language, expanded]);

  useEffect(() => {
    const model = modelRef.current;
    if (model && model.getValue() !== value) {
      model.setValue(value);
    }
  }, [value]);

  return (
    <div className={`dsb-ws-editor-shell ${expanded ? 'is-expanded' : ''}`}>
      <div
        ref={hostRef}
        className="dsb-ws-monaco-host"
        style={{ display: ready ? 'block' : 'none' }}
      />
      {!ready && (
        <textarea
          className="bt-input dsb-ws-editor"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              onSave?.();
            }
          }}
        />
      )}
    </div>
  );
}

export function DetailsDrawer({
  snapshot,
  botsById,
  activeBot,
  activeGroup,
  usageSummary,
  activeTab,
  onChangeTab,
  width = 480,
  onResizeWidth,
  manuscriptInitialFile = '',
  workspaceInitialFile = null,
  onPrefillChat,
  onOpenLatexProject,
  onClose,
  onSelectChat,
  onOpenSettings,
  onOpenMemoryModal,
  onUpdateBotPermission,
  onDeleteGroup,
  onRefresh,
}: {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, ResearchBot>;
  activeBot: ResearchBot | null;
  activeGroup: DSGroup | null;
  usageSummary: DSUsageSummary | null;
  activeTab?: DrawerTabId;
  onChangeTab?: (tab: DrawerTabId) => void;
  width?: number;
  onResizeWidth?: (w: number) => void;
  manuscriptInitialFile?: string;
  workspaceInitialFile?: { path: string; seq: number } | null;
  onPrefillChat?: (text: string) => void;
  onOpenLatexProject?: (projectId: string) => void;
  onClose: () => void;
  onSelectChat: (kind: DSChatKind, id: string) => void;
  onOpenSettings: (page?: SettingsPageId, targetId?: string) => void;
  onOpenMemoryModal: (scope: 'team' | 'group' | 'bot', ownerId: string, title: string) => void;
  onUpdateBotPermission?: (botId: string, permissionPreset: string) => void | Promise<void>;
  onDeleteGroup?: (group: DSGroup) => Promise<void> | void;
  onRefresh: () => void;
}) {
  const isResearchGroup = isDSResearchGroup(activeGroup, botsById);
  const [internalTab, setInternalTab] = useState<DrawerTabId>('details');
  const tab = activeTab ?? internalTab;
  const setTab = (next: DrawerTabId) => {
    setInternalTab(next);
    onChangeTab?.(next);
  };
  const isContentTab = tab === 'workspace' || tab === 'code' || tab === 'manuscript';

  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [editingRole, setEditingRole] = useState(false);
  const [draftRole, setDraftRole] = useState('');
  const [editingInst, setEditingInst] = useState(false);
  const [draftInst, setDraftInst] = useState('');
  const [memoryCount, setMemoryCount] = useState(0);
  const [newTodoText, setNewTodoText] = useState('');
  const [goalFormOpen, setGoalFormOpen] = useState(false);
  const [goalTitle, setGoalTitle] = useState('');
  const [goalObjective, setGoalObjective] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; relPath?: string; isDir: boolean; size: number }>>([]);
  const [workRoot, setWorkRoot] = useState('');
  const [curRelPath, setCurRelPath] = useState('');
  const [editingFile, setEditingFile] = useState<{ path: string; content: string; savedContent: string } | null>(null);
  const [wsExpandedModal, setWsExpandedModal] = useState(false);
  const [wsCreateKind, setWsCreateKind] = useState<'file' | 'dir' | null>(null);
  const [wsCreateName, setWsCreateName] = useState('');
  const [wsRenameFrom, setWsRenameFrom] = useState('');
  const [wsRenameTo, setWsRenameTo] = useState('');
  const [wsStatus, setWsStatus] = useState('');
  const [newSchedOpen, setNewSchedOpen] = useState(false);
  const [schedTitle, setSchedTitle] = useState('');
  const [schedPrompt, setSchedPrompt] = useState('');
  const [draftRepoPath, setDraftRepoPath] = useState('');
  const [draftGoalStage, setDraftGoalStage] = useState('full');
  const [savingResearchCfg, setSavingResearchCfg] = useState(false);
  const [researchCfgMsg, setResearchCfgMsg] = useState('');
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState(false);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [editingGroupMembers, setEditingGroupMembers] = useState(false);
  const [savingMembers, setSavingMembers] = useState(false);

  const ownerId = activeGroup?.id ?? activeBot?.id ?? 'chief';
  const ownerScope = activeGroup ? 'group' : 'bot';

  useEffect(() => {
    if (!wsExpandedModal) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setWsExpandedModal(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [wsExpandedModal]);

  const loadWorkspaceFiles = async (targetPath = curRelPath) => {
    try {
      const res = await api.researchbotListFiles(ownerId, targetPath || '.');
      setWorkRoot(res.root);
      setCurRelPath(res.path || '');
      setFiles(res.files ?? []);
    } catch (err) {
      setWsStatus(err instanceof Error ? err.message : '加载工作区失败');
    }
  };

  const saveActiveWorkspaceFile = async () => {
    if (!editingFile || editingFile.content === editingFile.savedContent) return;
    await api.researchbotWriteFile(ownerId, editingFile.path, editingFile.content);
    setEditingFile((prev) => (prev ? { ...prev, savedContent: prev.content } : null));
    setWsStatus('✓ 已保存');
    await loadWorkspaceFiles(curRelPath);
  };

  const pickAndSaveWorkDir = async () => {
    const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
    const picked = await bridge?.chooseFolder?.();
    if (!picked) return;
    if (activeGroup) {
      await api.researchbotUpdateGroup(activeGroup.id, { workDir: picked });
    } else if (activeBot) {
      await api.researchbotUpdateBot(activeBot.id, { workDir: picked });
    }
    setCurRelPath('');
    setEditingFile(null);
    onRefresh();
    if (tab === 'workspace') {
      await loadWorkspaceFiles('.');
    }
  };

  useEffect(() => {
    if (!isResearchGroup && (tab === 'code' || tab === 'manuscript')) {
      setTab('details');
    }
  }, [isResearchGroup, tab]);

  useEffect(() => {
    setDraftRepoPath(activeGroup?.repoPath ?? '');
    const rawGoal = (activeGroup?.goalStage || 'manuscript_draft').toLowerCase();
    const normGoal =
      rawGoal === 'ideation' || rawGoal === 'idea'
        ? 'ideation'
        : rawGoal === 'survey' || rawGoal === 'survey_and_plan' || rawGoal === 'plan'
          ? 'survey_and_plan'
          : rawGoal === 'experiment_only' || rawGoal === 'full' || rawGoal === 'code'
            ? 'experiment_only'
            : 'manuscript_draft';
    setDraftGoalStage(normGoal);
    setResearchCfgMsg('');
  }, [activeGroup?.id, activeGroup?.repoPath, activeGroup?.goalStage]);

  useEffect(() => {
    setRenaming(false);
    setEditingRole(false);
    setEditingInst(false);
    setEditingFile(null);
    setWsExpandedModal(false);
    setCurRelPath('');
    setWsCreateKind(null);
    setWsRenameFrom('');
    setWsStatus('');
    setConfirmDeleteGroup(false);
    setDeletingGroup(false);
    setEditingGroupMembers(false);
    let alive = true;
    void api
      .researchbotMemories(ownerScope, ownerId)
      .then((res) => {
        if (alive) setMemoryCount((res.entries ?? []).filter((e) => e.enabled).length);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [ownerId, ownerScope]);

  useEffect(() => {
    if (tab !== 'workspace') return;
    let alive = true;
    const requestedPath = workspaceInitialFile?.path?.trim() || '';
    const dirPart = requestedPath.includes('/') ? requestedPath.slice(0, requestedPath.lastIndexOf('/')) : '.';
    void api
      .researchbotListFiles(ownerId, dirPart || '.')
      .then((res) => {
        if (alive) {
          setWorkRoot(res.root);
          setCurRelPath(res.path || '');
          setFiles(res.files ?? []);
        }
      })
      .catch(() => {});
    if (requestedPath) {
      void api
        .researchbotReadFile(ownerId, requestedPath)
        .then((res) => {
          if (alive) {
            setEditingFile({ path: res.path, content: res.content, savedContent: res.content });
          }
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [tab, ownerId, workspaceInitialFile?.seq]);

  const modelOptions: Array<{
    ref: string;
    modelId: string;
    label: string;
    contextLabel?: string;
    badge?: string;
    providerLabel: string;
  }> = [];
  const curatedModels = hasUserCuratedModels(snapshot.providers ?? [], snapshot.prefs);
  for (const prv of snapshot.providers ?? []) {
    if (!prv.enabled) continue;
    for (const mdl of getEffectiveProviderModels(prv, snapshot.prefs, snapshot.providers)) {
      const resolved = resolveProviderModel(mdl);
      modelOptions.push({
        ref: `${prv.id}/${mdl.id}`,
        modelId: mdl.id,
        label: resolved.name,
        contextLabel: resolved.contextLabel,
        badge: resolved.free ? 'FREE' : undefined,
        providerLabel: prv.name,
      });
    }
  }
  if (!curatedModels && modelOptions.length === 0) {
    for (const la of snapshot.localAgents ?? []) {
      if (!la.available) continue;
      for (const mdl of la.models ?? []) {
        const resolved = resolveModel(mdl, null);
        modelOptions.push({
          ref: mdl,
          modelId: mdl,
          label: resolved.name,
          contextLabel: resolved.contextLabel,
          badge: resolved.free ? 'FREE' : undefined,
          providerLabel: la.name,
        });
      }
    }
  }
  const modelGroups = getCuratedBatchModelGroups(snapshot.providers ?? [], snapshot.prefs);
  const modelOptionEntries = modelOptions.map((opt) => ({
    value: opt.ref,
    modelId: opt.modelId,
    name: opt.label,
    contextLabel: opt.contextLabel,
    badge: opt.badge,
    provider: opt.providerLabel,
    keywords: `${opt.modelId} ${opt.ref}`,
  }));

  const activeBotEfforts = modelRefEfforts(snapshot, activeBot?.modelRef, snapshot.prefs?.defaultBotModel);
  const activeBotEffortValue = activeBotEfforts
    ? (activeBot?.effort && activeBotEfforts.includes(activeBot.effort) ? activeBot.effort : defaultEffortForLevels(activeBotEfforts))
    : (activeBot?.effort || 'medium');

  const botUsage = activeBot ? (usageSummary?.byBot ?? []).find((b) => b.botId === activeBot.id) : null;
  const schedules = (snapshot.schedules ?? []).filter((s) =>
    activeGroup
      ? s.targetKind === 'group' && s.targetId === activeGroup.id
      : activeBot && s.targetKind === 'bot' && s.targetId === activeBot.id,
  );

  const commitRename = async () => {
    setRenaming(false);
    const trimmed = draftName.trim();
    if (!trimmed) return;
    if (activeBot && trimmed !== activeBot.name) {
      await api.researchbotUpdateBot(activeBot.id, { name: trimmed });
      onRefresh();
    } else if (activeGroup && trimmed !== activeGroup.name) {
      await api.researchbotUpdateGroup(activeGroup.id, { name: trimmed });
      onRefresh();
    }
  };

  const formatTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));

  const maxDrawerWidth = () =>
    typeof window !== 'undefined' ? Math.max(680, Math.min(1080, window.innerWidth - 240)) : 960;

  const isWideDrawer = width >= 760;
  const toggleWideDrawer = () => {
    if (!onResizeWidth) return;
    if (isWideDrawer) {
      onResizeWidth(520);
    } else {
      onResizeWidth(Math.min(maxDrawerWidth(), 880));
    }
  };

  const startDrawerResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !onResizeWidth) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(340, Math.min(maxDrawerWidth(), startW + (startX - ev.clientX)));
      onResizeWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const renderWorkspaceFileEditor = (inModal: boolean) => {
    if (!editingFile) return null;
    const lineCount = editingFile.content ? editingFile.content.split('\n').length : 1;
    const dirty = editingFile.content !== editingFile.savedContent;
    return (
      <div className={`dsb-ws-preview ${inModal ? 'is-modal' : ''}`}>
        <div className="dsb-ws-preview-head">
          <div className="dsb-ws-edit-meta">
            <span className="dsb-ws-edit-name" title={editingFile.path}>
              {editingFile.path}
              {dirty ? ' *' : ''}
            </span>
            <span className="dsb-ws-line-badge">{lineCount} 行</span>
          </div>
          <div className="dsb-ws-root-actions">
            <LabTactileButton
              variant="primary"
              size="sm"
              disabled={!dirty}
              onClick={() => void saveActiveWorkspaceFile()}
            >
              保存
            </LabTactileButton>
            <button
              type="button"
              className="dsb-ws-expand-btn"
              onClick={() => setWsExpandedModal((v) => !v)}
              title={inModal ? '退出大窗编辑 (Esc)' : '在居中大窗口中查看与编辑代码'}
            >
              {inModal ? '↙ 收起大窗' : '⤢ 大窗编辑'}
            </button>
            <button
              type="button"
              className="bt-more"
              onClick={() => {
                setWsExpandedModal(false);
                setEditingFile(null);
              }}
            >
              返回列表
            </button>
          </div>
        </div>
        <WorkspaceCodeEditor
          filePath={editingFile.path}
          value={editingFile.content}
          expanded={inModal}
          onChange={(next) => setEditingFile((prev) => (prev ? { ...prev, content: next } : null))}
          onSave={() => void saveActiveWorkspaceFile()}
        />
      </div>
    );
  };

  return (
    <aside className="dsb-details" style={{ width: `${width}px` }}>
      {onResizeWidth && (
        <div className="dsb-details-resizer">
          <LabElasticResizer
            onPointerDown={startDrawerResize}
            onDoubleClick={() => onResizeWidth(isContentTab ? 660 : 480)}
            title="拖拽自由调整右侧面板宽度，双击恢复推荐宽度"
          />
        </div>
      )}
      {/* Top Action Strip */}
      <div className={`bt-drawer-top ${isContentTab ? 'is-compact-top' : ''}`}>
        {isContentTab && (
          <span className="dsb-drawer-compact-title" title={activeGroup?.name ?? activeBot?.name}>
            {activeGroup?.name ?? activeBot?.name}
          </span>
        )}
        <div className="dsb-drawer-top-actions">
          {isContentTab && onResizeWidth && (
            <button
              type="button"
              className={`dsb-ws-wide-pill ${isWideDrawer ? 'is-on' : ''}`}
              onClick={toggleWideDrawer}
              title={isWideDrawer ? '恢复标准抽屉宽度' : '一键拉宽右侧代码/文档面板'}
            >
              {isWideDrawer ? '⇄ 标准宽' : '⇄ 宽屏'}
            </button>
          )}
          {activeGroup && onDeleteGroup && (
            <button
              type="button"
              className={`bt-round dsb-drawer-del-icon ${confirmDeleteGroup ? 'is-active' : ''}`}
              onClick={() => setConfirmDeleteGroup((v) => !v)}
              title="删除当前课题群"
              aria-label="删除课题群"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45">
                <path d="M2.8 4.2h10.4M6.2 4.2V2.9c0-.4.3-.7.7-.7h2.2c.4 0 .7.3.7.7v1.3M4.3 4.2l.6 8.6c.04.6.54 1 1.14 1h3.92c.6 0 1.1-.4 1.14-1l.6-8.6" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M6.7 7v4.2M9.3 7v4.2" strokeLinecap="round" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className="bt-round"
            onClick={() =>
              onOpenSettings(activeGroup ? 'groups' : 'bots', activeGroup?.id ?? activeBot?.id)
            }
            title="打开详细设置"
            aria-label="设置"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <circle cx="8" cy="8" r="2.3" />
              <path d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="bt-round"
            onClick={onClose}
            title="关闭详情"
            aria-label="关闭"
          >
            ×
          </button>
        </div>
      </div>

      {/* Centered Identity Header (collapsed on code/workspace/manuscript tabs to maximize editor height) */}
      {!isContentTab && (
        <div className="bt-drawer-id">
          {activeGroup ? (
            <div className="bt-pile">
              {activeGroup.members
                .map((mid) => botsById[mid])
                .filter((b): b is ResearchBot => Boolean(b))
                .slice(0, 4)
                .map((m) => (
                  <span key={m.id} className="bt-pile-face">
                    <BotMark bot={m} size={42} badge={false} />
                  </span>
                ))}
            </div>
          ) : activeBot ? (
            <BotMark bot={activeBot} size={64} main={activeBot.isMain} badge={false} pokeable />
          ) : null}

          {renaming ? (
            <input
              className="bt-drawer-name-input"
              autoFocus
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitRename();
                if (e.key === 'Escape') setRenaming(false);
              }}
            />
          ) : (
            <button
              type="button"
              className="bt-drawer-name"
              onClick={() => {
                setDraftName(activeGroup?.name ?? activeBot?.name ?? '');
                setRenaming(true);
              }}
              title="点击重命名"
            >
              {activeGroup?.name ?? activeBot?.name}
            </button>
          )}

          {activeBot ? (
            editingRole ? (
              <input
                className="bt-drawer-role-input"
                autoFocus
                value={draftRole}
                onChange={(e) => setDraftRole(e.target.value)}
                onBlur={async () => {
                  setEditingRole(false);
                  if (draftRole.trim() !== activeBot.role) {
                    await api.researchbotUpdateBot(activeBot.id, { role: draftRole.trim() });
                    onRefresh();
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') setEditingRole(false);
                }}
              />
            ) : (
              <button
                type="button"
                className="bt-drawer-role dsb-role-btn"
                onClick={() => {
                  setDraftRole(activeBot.role || '');
                  setEditingRole(true);
                }}
              >
                {activeBot.role || '添加职责标签'}
              </button>
            )
          ) : activeGroup ? (
            <span className="bt-drawer-role">{(activeGroup.members ?? []).length} 位参群成员</span>
          ) : null}
        </div>
      )}

      {activeGroup && onDeleteGroup && confirmDeleteGroup && (
        <div className="dsb-drawer-del-banner" role="alertdialog" aria-label="确认删除课题群">
          <div className="dsb-group-del-inline-text">
            确认永久删除课题群「{activeGroup.name}」？
            <small>将清空该课题群的对话记录与群记忆；本地或远端绑定的代码仓文件不会被删除。</small>
          </div>
          <div className="dsb-group-del-inline-actions">
            <button
              type="button"
              className="dsb-del-cancel-btn"
              disabled={deletingGroup}
              onClick={() => setConfirmDeleteGroup(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="dsb-del-confirm-btn"
              disabled={deletingGroup}
              onClick={async () => {
                if (deletingGroup) return;
                setDeletingGroup(true);
                try {
                  await onDeleteGroup(activeGroup);
                } finally {
                  setDeletingGroup(false);
                }
              }}
            >
              {deletingGroup ? '删除中…' : '确认删除'}
            </button>
          </div>
        </div>
      )}

      {/* Tabs: 详情 / (科研课题群) 代码 / 初稿 / 工作区 */}
      <div className={`bt-tabs ${isContentTab ? 'is-compact-tabs' : ''}`} role="tablist">
        <button
          type="button"
          role="tab"
          className="bt-tab"
          aria-selected={tab === 'details'}
          onClick={() => setTab('details')}
        >
          详情
        </button>
        {isResearchGroup && activeGroup && (
          <>
            <button
              type="button"
              role="tab"
              className="bt-tab"
              aria-selected={tab === 'code'}
              onClick={() => setTab('code')}
            >
              代码
            </button>
            <button
              type="button"
              role="tab"
              className="bt-tab"
              aria-selected={tab === 'manuscript'}
              onClick={() => setTab('manuscript')}
            >
              初稿
            </button>
          </>
        )}
        <button
          type="button"
          role="tab"
          className="bt-tab"
          aria-selected={tab === 'workspace'}
          onClick={() => setTab('workspace')}
        >
          工作区
        </button>
      </div>

      <div className={`bt-drawer-body ${isContentTab ? 'is-fill-pane' : ''}`}>
        {tab === 'code' && activeGroup ? (
          <LabCodeTab group={activeGroup} />
        ) : tab === 'manuscript' && activeGroup ? (
          <ManuscriptReaderTab
            group={activeGroup}
            initialFile={manuscriptInitialFile}
            onPrefillChat={onPrefillChat}
            onOpenLatexProject={onOpenLatexProject}
            onRefresh={onRefresh}
          />
        ) : tab === 'workspace' ? (
          <div className="dsb-ws-pane is-fill">
            {!editingFile && (
              <div className="dsb-ws-root-card">
                <div className="dsb-ws-root-path" title={workRoot}>
                  {workRoot || '默认隔离工作区'}
                </div>
                <div className="dsb-ws-root-actions">
                  <button
                    type="button"
                    className="bt-more"
                    onClick={() => void pickAndSaveWorkDir()}
                  >
                    选择文件夹
                  </button>
                  {(activeGroup?.workDir || activeBot?.workDir) && (
                    <button
                      type="button"
                      className="bt-more"
                      onClick={async () => {
                        if (activeGroup) await api.researchbotUpdateGroup(activeGroup.id, { workDir: '' });
                        else if (activeBot) await api.researchbotUpdateBot(activeBot.id, { workDir: '' });
                        setCurRelPath('');
                        setEditingFile(null);
                        onRefresh();
                        await loadWorkspaceFiles('.');
                      }}
                    >
                      恢复默认
                    </button>
                  )}
                </div>
              </div>
            )}

            {editingFile ? (
              wsExpandedModal ? (
                <div
                  className="dsb-ws-modal-mask"
                  onMouseDown={(e) => {
                    if (e.target === e.currentTarget) setWsExpandedModal(false);
                  }}
                >
                  <div className="dsb-ws-modal-shell" role="dialog" aria-modal="true" aria-label="工作区代码大窗编辑">
                    <div className="dsb-ws-modal-top">
                      <div className="dsb-ws-modal-title">
                        <strong>{activeGroup?.name ?? activeBot?.name}</strong>
                        <span>· 工作区文件编辑（支持 Cmd/Ctrl + S 保存）</span>
                      </div>
                      <button
                        type="button"
                        className="bt-round"
                        onClick={() => setWsExpandedModal(false)}
                        aria-label="关闭大窗"
                      >
                        ×
                      </button>
                    </div>
                    <div className="dsb-ws-modal-body">{renderWorkspaceFileEditor(true)}</div>
                  </div>
                </div>
              ) : (
                renderWorkspaceFileEditor(false)
              )
            ) : (
              <>
                <div className="dsb-ws-toolbar">
                  <div className="dsb-ws-crumbs">
                    <button
                      type="button"
                      className="bt-more"
                      disabled={!curRelPath}
                      onClick={() => void loadWorkspaceFiles('.')}
                    >
                      根目录
                    </button>
                    {curRelPath && (
                      <>
                        <span>/ {curRelPath}</span>
                        <button
                          type="button"
                          className="bt-more"
                          onClick={() => {
                            const parts = curRelPath.split('/').filter(Boolean);
                            parts.pop();
                            void loadWorkspaceFiles(parts.join('/') || '.');
                          }}
                        >
                          上级
                        </button>
                      </>
                    )}
                  </div>
                  <div className="dsb-ws-root-actions">
                    <button
                      type="button"
                      className="bt-more"
                      onClick={() => {
                        setWsCreateKind(wsCreateKind === 'file' ? null : 'file');
                        setWsCreateName('');
                      }}
                    >
                      + 文件
                    </button>
                    <button
                      type="button"
                      className="bt-more"
                      onClick={() => {
                        setWsCreateKind(wsCreateKind === 'dir' ? null : 'dir');
                        setWsCreateName('');
                      }}
                    >
                      + 文件夹
                    </button>
                    <button
                      type="button"
                      className="bt-more"
                      onClick={() => void loadWorkspaceFiles(curRelPath)}
                    >
                      刷新
                    </button>
                  </div>
                </div>

                {wsCreateKind && (
                  <div className="dsb-inline-row">
                    <input
                      className="bt-input"
                      autoFocus
                      placeholder={wsCreateKind === 'file' ? '输入文件名，如 notes.md' : '输入目录名，如 src'}
                      value={wsCreateName}
                      onChange={(e) => setWsCreateName(e.target.value)}
                      onKeyDown={async (e) => {
                        if (e.key === 'Escape') {
                          setWsCreateKind(null);
                          return;
                        }
                        if (e.key === 'Enter' && wsCreateName.trim()) {
                          const rel = curRelPath ? `${curRelPath}/${wsCreateName.trim()}` : wsCreateName.trim();
                          if (wsCreateKind === 'dir') {
                            await api.researchbotMkdir(ownerId, rel);
                          } else {
                            await api.researchbotWriteFile(ownerId, rel, '');
                            setEditingFile({ path: rel, content: '', savedContent: '' });
                          }
                          setWsCreateKind(null);
                          setWsCreateName('');
                          await loadWorkspaceFiles(curRelPath);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="bt-send bt-soft-sm"
                      disabled={!wsCreateName.trim()}
                      onClick={async () => {
                        const rel = curRelPath ? `${curRelPath}/${wsCreateName.trim()}` : wsCreateName.trim();
                        if (wsCreateKind === 'dir') {
                          await api.researchbotMkdir(ownerId, rel);
                        } else {
                          await api.researchbotWriteFile(ownerId, rel, '');
                          setEditingFile({ path: rel, content: '', savedContent: '' });
                        }
                        setWsCreateKind(null);
                        setWsCreateName('');
                        await loadWorkspaceFiles(curRelPath);
                      }}
                    >
                      创建
                    </button>
                  </div>
                )}

                {wsStatus && <div className="dsb-skill-status">{wsStatus}</div>}

                {files.length === 0 ? (
                  <div className="bt-empty">当前目录为空</div>
                ) : (
                  <div className="dsb-file-list">
                    {files.map((f) => {
                      const targetRel = f.relPath || (curRelPath ? `${curRelPath}/${f.name}` : f.name);
                      const isRenaming = wsRenameFrom === targetRel;
                      return (
                        <div key={targetRel} className="dsb-file-item-wrap">
                          {isRenaming ? (
                            <div className="dsb-inline-row">
                              <input
                                className="bt-input"
                                autoFocus
                                value={wsRenameTo}
                                onChange={(e) => setWsRenameTo(e.target.value)}
                                onKeyDown={async (e) => {
                                  if (e.key === 'Escape') {
                                    setWsRenameFrom('');
                                    return;
                                  }
                                  if (e.key === 'Enter' && wsRenameTo.trim()) {
                                    const nextRel = curRelPath ? `${curRelPath}/${wsRenameTo.trim()}` : wsRenameTo.trim();
                                    await api.researchbotRenameFile(ownerId, targetRel, nextRel);
                                    setWsRenameFrom('');
                                    await loadWorkspaceFiles(curRelPath);
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="bt-more"
                                onClick={async () => {
                                  if (!wsRenameTo.trim()) return;
                                  const nextRel = curRelPath ? `${curRelPath}/${wsRenameTo.trim()}` : wsRenameTo.trim();
                                  await api.researchbotRenameFile(ownerId, targetRel, nextRel);
                                  setWsRenameFrom('');
                                  await loadWorkspaceFiles(curRelPath);
                                }}
                              >
                                确定
                              </button>
                            </div>
                          ) : (
                            <div className="dsb-file-row-wrap">
                              <button
                                type="button"
                                className="dsb-file-row"
                                onClick={async () => {
                                  setWsStatus('');
                                  if (f.isDir) {
                                    await loadWorkspaceFiles(targetRel);
                                    return;
                                  }
                                  const res = await api.researchbotReadFile(ownerId, targetRel);
                                  setEditingFile({ path: res.path, content: res.content, savedContent: res.content });
                                }}
                              >
                                <span>{f.isDir ? '📁' : '📄'}</span>
                                <span className="dsb-file-name">{f.name}</span>
                                {!f.isDir && <span className="dsb-file-size">{f.size}B</span>}
                              </button>
                              <div className="dsb-file-ops">
                                <button
                                  type="button"
                                  className="bt-more"
                                  onClick={() => {
                                    setWsRenameFrom(targetRel);
                                    setWsRenameTo(f.name);
                                  }}
                                >
                                  改名
                                </button>
                                <button
                                  type="button"
                                  className="bt-more dsb-btn-danger"
                                  onClick={async () => {
                                    await api.researchbotDeleteFile(ownerId, targetRel);
                                    await loadWorkspaceFiles(curRelPath);
                                  }}
                                >
                                  删除
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        ) : activeBot ? (
          <>
            {/* 状态模式 */}
            <div>
              <div className="bt-section-title">运行状态</div>
              <RxSelect
                className="bt-input"
                value={activeBot.presenceStatus || 'online'}
                onChange={async (e) => {
                  await api.researchbotUpdateBot(activeBot.id, {
                    presenceStatus: e.target.value as 'online' | 'focus' | 'dnd',
                  });
                  onRefresh();
                }}
              >
                <option value="online">空闲 · 在线协同（正常响应私聊 / 群广播 / 定时）</option>
                <option value="focus">工作 / 专注模式（执行中自动亮黄 · 屏蔽群泛广播与定时）</option>
                <option value="dnd">下线 · 勿扰模式（消息入收件箱 · 切回空闲后自动处理）</option>
              </RxSelect>
            </div>

            {/* 模型 */}
            <div>
              <div className="bt-section-title">模型</div>
              <ModelSelect
                className="bt-input"
                value={activeBot.modelRef || ''}
                onChange={async (e) => {
                  const nextRef = e.target.value;
                  const nextEfforts = modelRefEfforts(snapshot, nextRef, snapshot.prefs?.defaultBotModel);
                  const patch: { modelRef: string; effort?: string } = { modelRef: nextRef };
                  if (nextEfforts?.length) {
                    const nextEffort = pickEffortForLevels(activeBot.effort, nextEfforts);
                    if (nextEffort && nextEffort !== (activeBot.effort || '')) patch.effort = nextEffort;
                  }
                  await api.researchbotUpdateBot(activeBot.id, patch);
                  onRefresh();
                }}
                emptyLabel="跟随团队 / ReadX 默认模型"
                groups={modelGroups.length > 0 ? modelGroups : undefined}
                entries={modelGroups.length > 0 ? undefined : modelOptionEntries}
              />
            </div>

            {/* 推理深度 */}
            <div>
              <div className="bt-section-title">推理深度</div>
              <LabEffortSlider
                value={activeBotEffortValue}
                levels={activeBotEfforts}
                onChange={async (next) => {
                  await api.researchbotUpdateBot(activeBot.id, { effort: next });
                  onRefresh();
                }}
              />
              {activeBotEfforts ? <small className="bt-set-hint">该模型支持：{activeBotEfforts.join(' / ')}</small> : null}
            </div>

            {/* 说明 / 职责 */}
            <div>
              <div className="bt-section-title">角色说明</div>
              {editingInst ? (
                <textarea
                  className="bt-input bt-input-area"
                  autoFocus
                  value={draftInst}
                  onChange={(e) => setDraftInst(e.target.value)}
                  onBlur={async () => {
                    setEditingInst(false);
                    if (draftInst !== (activeBot.instructions ?? '')) {
                      await api.researchbotUpdateBot(activeBot.id, { instructions: draftInst });
                      onRefresh();
                    }
                  }}
                />
              ) : (
                <div
                  className="bt-about"
                  data-editable=""
                  onClick={() => {
                    setDraftInst(activeBot.instructions ?? '');
                    setEditingInst(true);
                  }}
                >
                  {activeBot.instructions || '在 Bot 设置里添加说明'}
                </div>
              )}
            </div>

            {/* 记忆与专职科研 Skill */}
            <div>
              <div className="bt-section-title">记忆</div>
              <button
                type="button"
                className="bt-set-row bt-set-card dsb-mem-card-btn"
                onClick={() => onOpenMemoryModal('bot', activeBot.id, `${activeBot.name} · 记忆`)}
              >
                <span>📄 {memoryCount} 条</span>
                <span className="bt-muted">管理 ›</span>
              </button>
            </div>

            <div>
              <div className="bt-section-title">专职科研 Skill</div>
              <button
                type="button"
                className="bt-set-row bt-set-card dsb-mem-card-btn"
                onClick={() => onOpenSettings('skills', `bot:${activeBot.id}`)}
              >
                <span>✦ {(activeBot.skillIds ?? []).length} 项</span>
                <span className="bt-muted">分配 ›</span>
              </button>
            </div>

            {/* 用量 */}
            <div>
              <div className="bt-section-title">用量</div>
              <div className="bt-kv">
                <span>{activeBot.name}</span>
                <span>
                  {botUsage
                    ? `${formatTok(botUsage.inputTokens + botUsage.outputTokens)} tok · 缓存命中 ${botUsage.cacheHitRate}%`
                    : '0 tok'}
                </span>
              </div>
            </div>

            <div>
              <div className="bt-section-title">工作区目录</div>
              <button
                type="button"
                className="bt-set-row bt-set-card dsb-mem-card-btn"
                onClick={() => void pickAndSaveWorkDir()}
              >
                <span className="dsb-ws-inline-path">{activeBot.workDir || '默认隔离工作区'}</span>
                <span className="bt-muted">选择 ›</span>
              </button>
            </div>

            {/* 权限与定时任务 */}
            <div>
              <div className="bt-section-title">权限预设</div>
              <RxSelect
                className="bt-input"
                value={permissionValueForPreset(activeBot.permissionPreset)}
                onChange={async (e) => {
                  const permissionPreset = permissionPresetForValue(
                    e.target.value as 'ask' | 'auto' | 'full',
                  );
                  if (onUpdateBotPermission) {
                    await onUpdateBotPermission(activeBot.id, permissionPreset);
                  } else {
                    await api.researchbotUpdateBot(activeBot.id, { permissionPreset });
                    onRefresh();
                  }
                }}
              >
                {BOT_PERMISSION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </RxSelect>
              <div className="bt-note" style={{ marginTop: 6 }}>
                {permissionDescForPreset(activeBot.permissionPreset)}
              </div>
            </div>

            <div>
              <div className="dsb-sec-between">
                <div className="bt-section-title">定时任务</div>
                <button
                  type="button"
                  className="bt-more"
                  onClick={() => setNewSchedOpen((v) => !v)}
                >
                  {newSchedOpen ? '收起' : '+ 添加'}
                </button>
              </div>
              {newSchedOpen && (
                <div className="dsb-inline-box">
                  <input
                    className="bt-input"
                    placeholder="任务标题"
                    value={schedTitle}
                    onChange={(e) => setSchedTitle(e.target.value)}
                  />
                  <textarea
                    className="bt-input bt-input-area"
                    placeholder="定时执行的指令…"
                    value={schedPrompt}
                    onChange={(e) => setSchedPrompt(e.target.value)}
                  />
                  <div className="dsb-card-actions">
                    <LabTactileButton
                      variant="primary"
                      size="sm"
                      disabled={!schedTitle.trim() || !schedPrompt.trim()}
                      onClick={async () => {
                        if (!schedTitle.trim() || !schedPrompt.trim()) return;
                        await api.researchbotSaveSchedule({
                          targetKind: 'bot',
                          targetId: activeBot.id,
                          title: schedTitle.trim(),
                          prompt: schedPrompt.trim(),
                          intervalSec: 3600,
                          active: true,
                        });
                        setSchedTitle('');
                        setSchedPrompt('');
                        setNewSchedOpen(false);
                        onRefresh();
                      }}
                    >
                      保存定时任务
                    </LabTactileButton>
                  </div>
                </div>
              )}
              {schedules.length === 0 ? (
                <div className="bt-note">还没有定时任务</div>
              ) : (
                <div className="dsb-sched-list">
                  {schedules.map((sc) => (
                    <div key={sc.id} className="dsb-sched-row">
                      <span>{sc.title}</span>
                      <button
                        type="button"
                        className="bt-more"
                        onClick={async () => {
                          await api.researchbotDeleteSchedule(sc.id);
                          onRefresh();
                        }}
                      >
                        删除
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : activeGroup ? (
          <>
            {/* 群公告 */}
            <div>
              <div className="bt-section-title">群公告</div>
              <div className="bt-about">{activeGroup.notice || '暂无公告，可在群聊设置中添加'}</div>
            </div>

            {isResearchGroup && (
              <div>
                <div className="dsb-sec-between">
                  <div className="bt-section-title">科研课题配置</div>
                  <button
                    type="button"
                    className="bt-more"
                    onClick={async () => {
                      const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
                      const picked = await bridge?.chooseFolder?.();
                      if (picked) setDraftRepoPath(picked);
                    }}
                  >
                    选择代码仓
                  </button>
                </div>
                <div className="dsb-inline-box" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <input
                    className="bt-input"
                    placeholder="本地 Git 代码仓路径（留空则止步于调研与方案阶段）"
                    value={draftRepoPath}
                    onChange={(e) => setDraftRepoPath(e.target.value)}
                  />
                  <RxSelect
                    className="bt-input"
                    value={draftGoalStage}
                    onChange={(e) => setDraftGoalStage(e.target.value)}
                  >
                    <option value="ideation">仅构思高价值创新点（含查重与审稿预审）</option>
                    <option value="survey_and_plan">文献调研 + 创新点 + 完整实验方案</option>
                    <option value="experiment_only">直达实测结果与三线表汇总</option>
                    <option value="manuscript_draft">全流程直达论文初稿</option>
                  </RxSelect>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <LabTactileButton
                        variant="primary"
                        size="sm"
                        disabled={savingResearchCfg}
                        onClick={async () => {
                          setSavingResearchCfg(true);
                          setResearchCfgMsg('');
                          try {
                            await api.researchbotUpdateGroup(activeGroup.id, {
                              repoPath: draftRepoPath.trim(),
                              goalStage: draftGoalStage,
                            });
                            setResearchCfgMsg('已保存课题配置');
                            onRefresh();
                          } catch (err) {
                            setResearchCfgMsg(err instanceof Error ? err.message : '保存失败');
                          } finally {
                            setSavingResearchCfg(false);
                          }
                        }}
                      >
                        {savingResearchCfg ? '保存中…' : '保存配置'}
                      </LabTactileButton>
                      <button
                        type="button"
                        className="bt-more"
                        onClick={async () => {
                          await api.researchbotGroupPipeline(activeGroup.id, { action: 'post_intake_form' });
                          setResearchCfgMsg('已在群内发送传统立项表单');
                        }}
                        title="可选：向群聊发送传统立项表单卡片"
                      >
                        发送立项表单
                      </button>
                    </div>
                    {researchCfgMsg && <span className="bt-note" style={{ margin: 0 }}>{researchCfgMsg}</span>}
                  </div>
                </div>
              </div>
            )}

            {/* 群待办 */}
            <div>
              <div className="bt-section-title">群待办 ({(activeGroup.todos ?? []).length})</div>
              <div className="dsb-todo-list">
                {(activeGroup.todos ?? []).map((td) => (
                  <label key={td.id} className="dsb-todo-item">
                    <input
                      type="checkbox"
                      checked={td.done}
                      onChange={async () => {
                        await api.researchbotGroupTodo(activeGroup.id, { action: 'toggle', todoId: td.id });
                        onRefresh();
                      }}
                    />
                    <span className={td.done ? 'is-done' : ''}>{td.text}</span>
                    <button
                      type="button"
                      className="bt-more"
                      onClick={async () => {
                        await api.researchbotGroupTodo(activeGroup.id, { action: 'remove', todoId: td.id });
                        onRefresh();
                      }}
                    >
                      ×
                    </button>
                  </label>
                ))}
                <div className="dsb-todo-add">
                  <input
                    className="bt-input"
                    placeholder="添加待办项…"
                    value={newTodoText}
                    onChange={(e) => setNewTodoText(e.target.value)}
                    onKeyDown={async (e) => {
                      if (e.key === 'Enter' && newTodoText.trim()) {
                        await api.researchbotGroupTodo(activeGroup.id, { action: 'add', text: newTodoText.trim() });
                        setNewTodoText('');
                        onRefresh();
                      }
                    }}
                  />
                </div>
              </div>
            </div>

            {/* 群成员 */}
            <div>
              <div className="dsb-sec-between">
                <div className="bt-section-title">群成员 · {(activeGroup.members ?? []).length}</div>
                <button
                  type="button"
                  className="bt-more"
                  onClick={() => setEditingGroupMembers((v) => !v)}
                >
                  {editingGroupMembers ? '完成' : '增减成员'}
                </button>
              </div>
              {editingGroupMembers && (
                <div className="dsb-inline-box dsb-drawer-member-editor">
                  <div className="bt-note" style={{ marginBottom: 4 }}>
                    点击勾选入群 Bot（未进群的 Bot 总管无权委派）：
                  </div>
                  <div className="dsb-drawer-member-chips">
                    {snapshot.bots.map((b) => {
                      const inGrp = (activeGroup.members ?? []).includes(b.id);
                      const isAdmin = activeGroup.adminBotId === b.id;
                      return (
                        <button
                          key={b.id}
                          type="button"
                          disabled={savingMembers || (isAdmin && (activeGroup.members ?? []).length <= 1)}
                          aria-pressed={inGrp}
                          className={`dsb-drawer-member-chip ${inGrp ? 'is-on' : ''}`}
                          onClick={async () => {
                            if (savingMembers) return;
                            const cur = activeGroup.members ?? [];
                            if (isAdmin && isResearchGroup && inGrp) return;
                            const next = inGrp ? cur.filter((x) => x !== b.id) : [...cur, b.id];
                            if (next.length === 0) return;
                            setSavingMembers(true);
                            try {
                              await api.researchbotUpdateGroup(activeGroup.id, { members: next });
                              onRefresh();
                            } finally {
                              setSavingMembers(false);
                            }
                          }}
                          title={
                            isAdmin && isResearchGroup
                              ? `${b.name} 为课题总管，固定在群`
                              : inGrp
                                ? `点击将 ${b.name} 移出本群`
                                : `点击邀请 ${b.name} 加入本群`
                          }
                        >
                          <BotMark bot={b} size={20} badge={false} />
                          <span>{b.name}</span>
                          <em>{inGrp ? '✓' : '+'}</em>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <div className="dsb-member-list">
                {(activeGroup.members ?? []).map((mid) => {
                  const m = botsById[mid];
                  if (!m) return null;
                  const act = (snapshot.activities ?? []).find(
                    (a) => a.botId === m.id && a.roomId === activeGroup.id && a.state === 'work',
                  );
                  const memberWorking =
                    Boolean(act) ||
                    (snapshot.works ?? []).some(
                      (w) => w.botId === m.id && w.roomId === activeGroup.id && w.status === 'working',
                    );
                  const memberDotColor =
                    m.presenceStatus === 'dnd'
                      ? '#ef4444'
                      : memberWorking || m.presenceStatus === 'focus'
                        ? '#f7c508'
                        : '#22d44a';
                  return (
                    <div key={m.id} className="dsb-member-row">
                      <button
                        type="button"
                        className="dsb-member-btn"
                        onClick={() => onSelectChat('bot', scopedBotChatId(activeGroup.id, m.id))}
                      >
                        <span className="dsb-member-avatar-wrap">
                          <BotMark
                            bot={m}
                            size={30}
                            badge
                            state={memberWorking ? 'work' : 'idle'}
                          />
                          <span
                            className="dsb-member-status-dot"
                            style={{ background: memberDotColor }}
                            aria-hidden="true"
                          />
                        </span>
                        <span className="dsb-member-info">
                          <strong>
                            {m.name}{' '}
                            {activeGroup.adminBotId === m.id && (
                              <span className="bt-tag">管理员</span>
                            )}
                          </strong>
                          <span>{act?.state === 'work' ? act.doing : m.role || '待命'}</span>
                        </span>
                      </button>
                      {act?.state === 'work' && (
                        <button
                          type="button"
                          className="bt-more"
                          onClick={async () => {
                            await api.researchbotStopBot(m.id, {
                              chatKind: act.chatKind,
                              chatId: act.chatId,
                              partId: act.partId,
                              runId: act.runId,
                            });
                            onRefresh();
                          }}
                        >
                          停止
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 群目标 */}
            <div>
              <div className="dsb-sec-between">
                <div className="bt-section-title">群目标 (/goal)</div>
                {!activeGroup.goal && (
                  <button
                    type="button"
                    className="bt-more"
                    onClick={() => setGoalFormOpen((v) => !v)}
                  >
                    {goalFormOpen ? '取消' : '发起目标'}
                  </button>
                )}
              </div>
              {activeGroup.goal ? (
                <div className="bt-kv">
                  <span>{activeGroup.goal.title}</span>
                  <span>{activeGroup.goal.status}</span>
                </div>
              ) : goalFormOpen ? (
                <div className="dsb-inline-box">
                  <input
                    className="bt-input"
                    placeholder="目标标题"
                    value={goalTitle}
                    onChange={(e) => setGoalTitle(e.target.value)}
                  />
                  <textarea
                    className="bt-input bt-input-area"
                    placeholder="目标内容与验收标准…"
                    value={goalObjective}
                    onChange={(e) => setGoalObjective(e.target.value)}
                  />
                  <div className="dsb-card-actions">
                    <LabTactileButton
                      variant="primary"
                      size="sm"
                      disabled={!goalTitle.trim()}
                      onClick={async () => {
                        if (!goalTitle.trim()) return;
                        await api.researchbotGroupGoal(activeGroup.id, {
                          action: 'start',
                          title: goalTitle.trim(),
                          objective: goalObjective.trim(),
                        });
                        setGoalTitle('');
                        setGoalObjective('');
                        setGoalFormOpen(false);
                        onRefresh();
                      }}
                    >
                      启动目标
                    </LabTactileButton>
                  </div>
                </div>
              ) : (
                <div className="bt-note">未设置群目标</div>
              )}
            </div>

            {/* 群记忆与模式 */}
            <div>
              <div className="bt-section-title">谁来回复</div>
              <div className="bt-kv">
                <span>回复模式</span>
                <span>{activeGroup.mode === 'everyone' ? '全员依次回应' : '由管理员统筹'}</span>
              </div>
            </div>

            <div>
              <div className="bt-section-title">群工作区目录</div>
              <button
                type="button"
                className="bt-set-row bt-set-card dsb-mem-card-btn"
                onClick={() => void pickAndSaveWorkDir()}
              >
                <span className="dsb-ws-inline-path">{activeGroup.workDir || '该群专属工作区'}</span>
                <span className="bt-muted">选择 ›</span>
              </button>
            </div>

            <div>
              <div className="bt-section-title">群共享记忆</div>
              <button
                type="button"
                className="bt-set-row bt-set-card dsb-mem-card-btn"
                onClick={() => onOpenMemoryModal('group', activeGroup.id, `${activeGroup.name} · 群记忆`)}
              >
                <span>📄 {memoryCount} 条</span>
                <span className="bt-muted">管理 ›</span>
              </button>
            </div>

            {onDeleteGroup && (
              <div className="dsb-drawer-danger-zone">
                <div className="bt-section-title">危险操作</div>
                {confirmDeleteGroup ? (
                  <div className="dsb-group-del-inline" role="alertdialog" aria-label="确认删除当前课题群">
                    <div className="dsb-group-del-inline-text">
                      确认永久删除课题群「{activeGroup.name}」？
                      <small>将清空该群对话记录与群记忆；本地或远端绑定的代码仓文件不会被删除。</small>
                    </div>
                    <div className="dsb-group-del-inline-actions">
                      <button
                        type="button"
                        className="dsb-del-cancel-btn"
                        disabled={deletingGroup}
                        onClick={() => setConfirmDeleteGroup(false)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="dsb-del-confirm-btn"
                        disabled={deletingGroup}
                        onClick={async () => {
                          if (deletingGroup) return;
                          setDeletingGroup(true);
                          try {
                            await onDeleteGroup(activeGroup);
                          } finally {
                            setDeletingGroup(false);
                          }
                        }}
                      >
                        {deletingGroup ? '删除中…' : '确认删除'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="dsb-drawer-danger-btn"
                    onClick={() => setConfirmDeleteGroup(true)}
                  >
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                      <path d="M2.8 4.2h10.4M6.2 4.2V2.9c0-.4.3-.7.7-.7h2.2c.4 0 .7.3.7.7v1.3M4.3 4.2l.6 8.6c.04.6.54 1 1.14 1h3.92c.6 0 1.1-.4 1.14-1l.6-8.6" strokeLinecap="round" strokeLinejoin="round" />
                      <path d="M6.7 7v4.2M9.3 7v4.2" strokeLinecap="round" />
                    </svg>
                    <span>删除当前课题群</span>
                  </button>
                )}
              </div>
            )}
          </>
        ) : null}
      </div>
    </aside>
  );
}
