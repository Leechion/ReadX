import { Component, useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api } from '../../../api/client';
import { computeThemeVars } from './tokens';
import { useResearchBotStore } from './useResearchBotStore';
import { ResearchBotSidebar, type SettingsPageId } from './ResearchBotSidebar';
import { HeaderPillIsland } from './HeaderPillIsland';
import { LabLiveDynamicIsland } from './LabLiveDynamicIsland';
import { ConversationStage } from './ConversationStage';
import { DetailsDrawer, type DrawerTabId } from './DetailsDrawer';
import { WorkbenchPanel, type WorkbenchTabId } from './WorkbenchPanel';
import { SettingsConsole } from './SettingsConsole';
import {
  CreateBotModal,
  MemoryManagerModal,
  SideChatSheet,
} from './CreateModals';
import { GroupInceptionModal } from './autoresearch-ui/GroupInceptionModal';
import { SearchPalette } from './SearchPalette';
import './researchbot-theme.css';

interface ReadXLabWorkspaceProps {
  documents: DocumentSummary[];
  onOpenLatexProject?: (projectId: string) => void;
  onReloadDocuments?: () => void;
}

function useSystemDarkMode(): boolean {
  const [dark, setDark] = useState(() => {
    if (typeof document === 'undefined') return false;
    const dt = document.documentElement.dataset.theme;
    if (dt === 'dark' || document.documentElement.classList.contains('dark')) return true;
    if (dt === 'light' || dt === 'paper') return false;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  });

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const sync = () => {
      const dt = document.documentElement.dataset.theme;
      if (dt === 'dark' || document.documentElement.classList.contains('dark')) {
        setDark(true);
      } else if (dt === 'light' || dt === 'paper') {
        setDark(false);
      } else {
        setDark(mq?.matches ?? false);
      }
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    mq?.addEventListener('change', sync);
    return () => {
      obs.disconnect();
      mq?.removeEventListener('change', sync);
    };
  }, []);
  return dark;
}

class ResearchBotDrawerErrorBoundary extends Component<
  { onReset?: () => void; children: ReactNode },
  { hasError: boolean; message: string }
> {
  state = { hasError: false, message: '' };
  static getDerivedStateFromError(err: unknown) {
    return { hasError: true, message: err instanceof Error ? err.message : '面板渲染异常' };
  }
  render() {
    if (this.state.hasError) {
      return (
        <aside className="dsb-details">
          <div className="bt-drawer-top">
            <button
              type="button"
              className="bt-round"
              onClick={() => {
                this.setState({ hasError: false, message: '' });
                this.props.onReset?.();
              }}
              aria-label="关闭"
            >
              ×
            </button>
          </div>
          <div className="bt-empty" style={{ padding: 20 }}>
            <div>详情面板加载异常：{this.state.message}</div>
          </div>
        </aside>
      );
    }
    return this.props.children;
  }
}

export function ReadXLabWorkspace({
  documents,
  onOpenLatexProject,
  onReloadDocuments,
}: ReadXLabWorkspaceProps) {
  const store = useResearchBotStore();
  const systemDark = useSystemDarkMode();

  const [railMode, setRailMode] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(258);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTabId>('details');
  const [drawerWidth, setDrawerWidth] = useState(420);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTabId>('files');
  const [workbenchWidth, setWorkbenchWidth] = useState(480);
  const [manuscriptInitialFile, setManuscriptInitialFile] = useState('');
  const [workspaceInitialFile, setWorkspaceInitialFile] = useState<{ path: string; seq: number } | null>(null);
  const [quickPromptDraft, setQuickPromptDraft] = useState<{ text: string; seq: number } | null>(null);

  const openDrawerTab = (nextTab: DrawerTabId, filePath?: string) => {
    setWorkbenchOpen(false);
    setDrawerTab(nextTab);
    if (nextTab === 'manuscript' && filePath) {
      setManuscriptInitialFile(filePath);
    } else if (nextTab === 'workspace' && filePath) {
      setWorkspaceInitialFile((prev) => ({ path: filePath, seq: (prev?.seq ?? 0) + 1 }));
    }
    setDrawerOpen(true);
  };

  const openWorkbenchTab = (nextTab: WorkbenchTabId) => {
    setDrawerOpen(false);
    setWorkbenchTab(nextTab);
    setWorkbenchOpen(true);
  };

  const prefillChatDraft = (text: string) => {
    setQuickPromptDraft((prev) => ({ text, seq: (prev?.seq ?? 0) + 1 }));
  };

  const [settingsState, setSettingsState] = useState<{ page: SettingsPageId; targetId?: string } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [sideChatOpen, setSideChatOpen] = useState(false);
  const [sideChatQuote, setSideChatQuote] = useState<{ text: string; senderName?: string } | null>(null);

  const openSideChat = useCallback((quote?: { text: string; senderName?: string } | null) => {
    if (quote?.text?.trim()) {
      setSideChatQuote({ text: quote.text.trim(), senderName: quote.senderName });
    }
    setDrawerOpen(false);
    setWorkbenchOpen(false);
    setSideChatOpen(true);
  }, []);
  const [liveIslandVisible, setLiveIslandVisible] = useState(false);
  const [memoryModal, setMemoryModal] = useState<{
    scope: 'team' | 'group' | 'bot';
    ownerId: string;
    title: string;
  } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        setRailMode((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const onOpenLabChat = (ev: Event) => {
      const detail = (ev as CustomEvent<{ kind?: 'bot' | 'group'; id?: string; prefill?: string }>).detail;
      if (!detail) return;
      const kind = detail.kind === 'group' ? 'group' : 'bot';
      const targetId = (detail.id || 'butler').trim() || 'butler';
      void store.loadSnapshot().then(() => {
        store.selectChat(kind, targetId);
        if (detail.prefill && detail.prefill.trim()) {
          prefillChatDraft(detail.prefill.trim());
        }
      });
    };
    window.addEventListener('readx:open-lab-chat', onOpenLabChat);
    return () => window.removeEventListener('readx:open-lab-chat', onOpenLabChat);
  }, [store]);

  const theme = useMemo(() => {
    const prefs = store.snapshot?.prefs.appearance ?? {
      theme: 'readx',
      mode: 'system',
      layout: 'bubble',
      density: 'standard',
      avatarMotion: 'normal',
      effects: 'full',
      messageWidth: 80,
      fontSize: 14,
      showThinking: true,
    };
    return computeThemeVars(prefs, systemDark);
  }, [store.snapshot?.prefs.appearance, systemDark]);

  if (store.loading && !store.snapshot) {
    return (
      <div className="dsb-root" style={theme.vars as CSSProperties}>
        <div className="dsb-loading">正在连接 ReadX Lab 团队引擎…</div>
      </div>
    );
  }

  if (!store.snapshot) {
    return (
      <div className="dsb-root" style={theme.vars as CSSProperties}>
        <div className="dsb-loading">
          <span>{store.error || '无法连接服务'}</span>
          <button type="button" className="bt-send" onClick={() => void store.loadSnapshot()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const snap = store.snapshot;
  const appPrefs = snap.prefs.appearance;

  const handleSeedResearchTeam = async () => {
    try {
      const res = await api.researchbotSeedResearchTeam();
      await store.loadSnapshot();
      if (res.group?.id) store.selectChat('group', res.group.id);
    } catch {
      /* ignore */
    }
  };

  const handleDeleteGroup = async (g: { id: string }) => {
    if (
      store.activeGroup?.id === g.id ||
      (store.activeChat.kind === 'bot' && store.activeChat.id.startsWith(`${g.id}::`))
    ) {
      setDrawerOpen(false);
    }
    if (memoryModal?.scope === 'group' && memoryModal.ownerId === g.id) {
      setMemoryModal(null);
    }
    await api.researchbotDeleteGroup(g.id);
    const nextSnap = await store.loadSnapshot();
    if (nextSnap) {
      const stillCurrent =
        (store.activeChat.kind === 'group' && store.activeChat.id === g.id) ||
        (store.activeChat.kind === 'bot' && store.activeChat.id.startsWith(`${g.id}::`));
      if (stillCurrent) {
        const nextGroup = nextSnap.groups.find((x) => !x.hidden && x.id !== g.id);
        if (nextGroup) {
          store.selectChat('group', nextGroup.id);
        } else if (nextSnap.bots[0]) {
          store.selectChat('bot', nextSnap.bots[0].id);
        }
      }
    }
  };

  return (
    <div
      className="dsb-root"
      style={theme.vars as CSSProperties}
      data-ds-dark-theme={theme.dark ? '' : undefined}
      data-serif-reply={theme.serifReply ? 'true' : undefined}
    >
      <ResearchBotSidebar
        snapshot={snap}
        botsById={store.botsById}
        activeChat={store.activeChat}
        previewsByKey={store.previewsByKey}
        unreadByKey={store.unreadByKey}
        railMode={railMode}
        width={sidebarWidth}
        onChangeBotStatus={(botId, next) => void store.updateBotStatus(botId, next)}
        onToggleRail={() => setRailMode((v) => !v)}
        onResizeWidth={setSidebarWidth}
        onSelectChat={store.selectChat}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenCreateBot={() => setCreateBotOpen(true)}
        onOpenCreateGroup={() => setCreateGroupOpen(true)}
        onOpenSettings={(page = 'overview', targetId) => setSettingsState({ page, targetId })}
        onTogglePinBot={async (b) => {
          await api.researchbotUpdateBot(b.id, { pinned: !b.pinned });
          void store.loadSnapshot();
        }}
        onTogglePinGroup={async (g) => {
          await api.researchbotUpdateGroup(g.id, { pinned: !g.pinned });
          void store.loadSnapshot();
        }}
        onNewPart={async (kind, id) => {
          const res = await api.researchbotNewPart(kind, id);
          await store.loadSnapshot();
          void store.loadMessages(kind, id, res?.part?.id ?? '');
        }}
        onDeleteBot={async (b) => {
          await api.researchbotDeleteBot(b.id);
          void store.loadSnapshot();
        }}
        onDeleteGroup={async (g) => {
          await handleDeleteGroup(g);
        }}
        onToggleSection={async (sec) => {
          await api.researchbotSaveSection({ ...sec, collapsed: !sec.collapsed });
          void store.loadSnapshot();
        }}
        onSeedResearchTeam={() => void handleSeedResearchTeam()}
      />

      <div className={`dsb-center-wrap${liveIslandVisible ? ' has-live-island' : ''}`}>
        <LabLiveDynamicIsland
          snapshot={snap}
          botsById={store.botsById}
          activeChat={store.activeChat}
          activePartId={store.activePartId}
          activeSessionKey={store.activeSessionKey}
          activeBot={store.activeBot}
          activeGroup={store.activeGroup}
          onStopBot={(botId, scope) => store.stopBotScoped(botId, scope)}
          onVisibilityChange={setLiveIslandVisible}
          onOpenDetails={() => {
            setWorkbenchOpen(false);
            setDrawerOpen(true);
          }}
        />
        <HeaderPillIsland
          snapshot={snap}
          botsById={store.botsById}
          activeBot={store.activeBot}
          activeGroup={store.activeGroup}
          drawerOpen={drawerOpen}
          sideChatOpen={sideChatOpen}
          connectionState={store.connectionState}
          memoryBannerBotId={store.memoryBannerBotId}
          onToggleDrawer={() => {
            setWorkbenchOpen(false);
            setSideChatOpen(false);
            setDrawerOpen((v) => !v);
          }}
          onToggleSideChat={() => {
            setSideChatOpen((v) => {
              const next = !v;
              if (next) {
                setDrawerOpen(false);
                setWorkbenchOpen(false);
              }
              return next;
            });
          }}
          onOpenDrawerTab={(tab) => openDrawerTab(tab)}
          onOpenWorkbenchTab={(tab) => openWorkbenchTab(tab)}
          onOpenSettings={(page, targetId) => setSettingsState({ page, targetId })}
          onSelectChat={store.selectChat}
          onReconnect={() => void store.loadSnapshot()}
          onRefresh={() => void store.loadSnapshot()}
        />

        <ResearchBotDrawerErrorBoundary onReset={() => void store.loadSnapshot()}>
        <ConversationStage
          snapshot={snap}
          botsById={store.botsById}
          activeChat={store.activeChat}
          activePartId={store.activePartId}
          activeSessionKey={store.activeSessionKey}
          activeBot={store.activeBot}
          activeGroup={store.activeGroup}
          messages={store.activeMessages}
          documents={documents}
          flatLayout={appPrefs.layout === 'flat'}
          showThinking={appPrefs.showThinking}
          enterToSend={snap.prefs.enterToSend}
          externalDraft={quickPromptDraft}
          onSendMessage={(text, opts) => store.sendMessage(text, opts)}
          onEditMessage={(msgId, text, regenerate) => store.editMessage(msgId, text, regenerate)}
          onUpdateBotModel={(botId, modelRef) => store.updateBotModel(botId, modelRef)}
          onUpdateBotPermission={(botId, permissionPreset) => store.updateBotPermission(botId, permissionPreset)}
          onStopBot={(botId, scope) => store.stopBotScoped(botId, scope)}
          onAnswerWidget={async (msgId, widgetId, answer) => {
            await api.researchbotAnswerWidget(msgId, widgetId, answer);
          }}
          onReaction={async (msgId, emoji) => {
            await api.researchbotReaction(msgId, emoji);
          }}
          onNewPart={async () => {
            const res = await api.researchbotNewPart(store.activeChat.kind, store.activeChat.id);
            await store.loadSnapshot();
            void store.loadMessages(store.activeChat.kind, store.activeChat.id, res?.part?.id ?? '');
          }}
          onSeedResearchTeam={() => void handleSeedResearchTeam()}
          onOpenSideChat={(quote) => openSideChat(quote)}
          onSelectChat={store.selectChat}
          onOpenDrawerTab={openDrawerTab}
          onOpenLatexProject={onOpenLatexProject}
          onPrefillDraft={prefillChatDraft}
          onRefresh={() => void store.loadSnapshot()}
        />
        </ResearchBotDrawerErrorBoundary>
      </div>

      {sideChatOpen && (store.activeBot ?? store.botsById[store.activeGroup?.adminBotId ?? 'chief'] ?? snap.bots[0]) && (
        <ResearchBotDrawerErrorBoundary onReset={() => setSideChatOpen(false)}>
          <SideChatSheet
            bot={(store.activeBot ?? store.botsById[store.activeGroup?.adminBotId ?? 'chief'] ?? snap.bots[0])!}
            chatKind={store.activeChat?.kind ?? 'bot'}
            chatId={store.activeChat?.id}
            partId={store.activePartId || 'main'}
            quotedContext={sideChatQuote}
            onClearQuote={() => setSideChatQuote(null)}
            onInsertToMain={(txt) => prefillChatDraft(txt)}
            onClose={() => setSideChatOpen(false)}
          />
        </ResearchBotDrawerErrorBoundary>
      )}

      {drawerOpen && (
        <ResearchBotDrawerErrorBoundary onReset={() => setDrawerOpen(false)}>
          <DetailsDrawer
            snapshot={snap}
            botsById={store.botsById}
            activeBot={store.activeBot}
            activeGroup={store.activeGroup}
            usageSummary={store.usageSummary}
            activeTab={drawerTab}
            onChangeTab={setDrawerTab}
            width={drawerWidth}
            onResizeWidth={setDrawerWidth}
            manuscriptInitialFile={manuscriptInitialFile}
            workspaceInitialFile={workspaceInitialFile}
            onPrefillChat={prefillChatDraft}
            onOpenLatexProject={onOpenLatexProject}
            onClose={() => setDrawerOpen(false)}
            onSelectChat={store.selectChat}
            onOpenSettings={(page = 'bots', targetId) => setSettingsState({ page, targetId })}
            onOpenMemoryModal={(scope, ownerId, title) => setMemoryModal({ scope, ownerId, title })}
            onUpdateBotPermission={(botId, permissionPreset) => store.updateBotPermission(botId, permissionPreset)}
            onDeleteGroup={handleDeleteGroup}
            onRefresh={() => void store.loadSnapshot()}
          />
        </ResearchBotDrawerErrorBoundary>
      )}

      {workbenchOpen && (
        <ResearchBotDrawerErrorBoundary onReset={() => setWorkbenchOpen(false)}>
          <WorkbenchPanel
            activeTab={workbenchTab}
            onChangeTab={setWorkbenchTab}
            activeGroup={store.activeGroup}
            activeBot={store.activeBot}
            snapshot={snap}
            width={workbenchWidth}
            onResizeWidth={setWorkbenchWidth}
            onClose={() => setWorkbenchOpen(false)}
            onRefresh={() => void store.loadSnapshot()}
          />
        </ResearchBotDrawerErrorBoundary>
      )}

      {createBotOpen && (
        <CreateBotModal
          snapshot={snap}
          onClose={() => setCreateBotOpen(false)}
          onCreated={(bot) => {
            setCreateBotOpen(false);
            void store.loadSnapshot();
            store.selectChat('bot', bot.id);
          }}
        />
      )}

      {createGroupOpen && (
        <GroupInceptionModal
          snapshot={snap}
          documents={documents}
          onDocumentsChanged={onReloadDocuments}
          onClose={() => setCreateGroupOpen(false)}
          onCreated={(gid) => {
            setCreateGroupOpen(false);
            void store.loadSnapshot();
            store.selectChat('group', gid);
          }}
        />
      )}

      {settingsState && (
        <SettingsConsole
          snapshot={snap}
          botsById={store.botsById}
          usageSummary={store.usageSummary}
          initialPage={settingsState.page}
          initialTargetId={settingsState.targetId}
          onClose={() => setSettingsState(null)}
          onSavePrefs={store.savePrefs}
          onUpdateBotPermission={(botId, permissionPreset) => store.updateBotPermission(botId, permissionPreset)}
          onOpenSearch={() => setSearchOpen(true)}
          onSelectChat={store.selectChat}
          onOpenMemoryModal={(scope, ownerId, title) => setMemoryModal({ scope, ownerId, title })}
          onSeedResearchTeam={() => {
            void handleSeedResearchTeam();
            setSettingsState(null);
          }}
          onRefresh={() => void store.loadSnapshot()}
        />
      )}

      {searchOpen && (
        <SearchPalette
          snapshot={snap}
          onClose={() => setSearchOpen(false)}
          onSelectChat={store.selectChat}
          onOpenSettings={(page, targetId) => setSettingsState({ page, targetId })}
        />
      )}

      {memoryModal && (
        <MemoryManagerModal
          scope={memoryModal.scope}
          ownerId={memoryModal.ownerId}
          title={memoryModal.title}
          onClose={() => {
            setMemoryModal(null);
            void store.loadSnapshot();
          }}
        />
      )}
    </div>
  );
}
