import { Component, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import { api } from '../../api/client';
import { computeThemeVars } from './dsbot/tokens';
import { useDSBotStore } from './dsbot/useDSBotStore';
import { DSBotSidebar, type SettingsPageId } from './dsbot/DSBotSidebar';
import { HeaderPillIsland } from './dsbot/HeaderPillIsland';
import { ConversationStage } from './dsbot/ConversationStage';
import { DetailsDrawer } from './dsbot/DetailsDrawer';
import { SettingsConsole } from './dsbot/SettingsConsole';
import {
  CreateBotModal,
  CreateGroupModal,
  MemoryManagerModal,
  SideChatSheet,
} from './dsbot/CreateModals';
import { SearchPalette } from './dsbot/SearchPalette';
import './dsbot/dsbot-theme.css';

interface AutoResearchWorkspaceProps {
  documents: DocumentSummary[];
  onOpenDocument?: (id: string) => void;
  onReload?: () => void;
  onOpenLatexProject?: (projectId: string) => void;
  onOpenIdeaCanvas?: () => void;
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

class DSBotDrawerErrorBoundary extends Component<{ onReset?: () => void; children: ReactNode }, { hasError: boolean; message: string }> {
  state = { hasError: false, message: '' };
  static getDerivedStateFromError(err: unknown) {
    return { hasError: true, message: err instanceof Error ? err.message : '面板渲染异常' };
  }
  render() {
    if (this.state.hasError) {
      return (
        <aside className="dsb-details">
          <div className="bt-drawer-top">
            <button type="button" className="bt-round" onClick={() => { this.setState({ hasError: false, message: '' }); this.props.onReset?.(); }} aria-label="关闭">×</button>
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

export function AutoResearchWorkspace({
  documents,
}: AutoResearchWorkspaceProps) {
  const store = useDSBotStore();
  const systemDark = useSystemDarkMode();

  const [railMode, setRailMode] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(258);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [settingsState, setSettingsState] = useState<{ page: SettingsPageId; targetId?: string } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [sideChatOpen, setSideChatOpen] = useState(false);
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
      const res = await api.dsbotSeedResearchTeam();
      await store.loadSnapshot();
      if (res.group?.id) store.selectChat('group', res.group.id);
    } catch {
      /* ignore */
    }
  };

  return (
    <div
      className="dsb-root"
      style={theme.vars as CSSProperties}
      data-ds-dark-theme={theme.dark ? '' : undefined}
      data-serif-reply={theme.serifReply ? 'true' : undefined}
    >
      {/* Left Sidebar (Chief + Groups + Bots + Sections + Settings Footer) */}
      <DSBotSidebar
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
          await api.dsbotUpdateBot(b.id, { pinned: !b.pinned });
          void store.loadSnapshot();
        }}
        onTogglePinGroup={async (g) => {
          await api.dsbotUpdateGroup(g.id, { pinned: !g.pinned });
          void store.loadSnapshot();
        }}
        onNewPart={async (kind, id) => {
          await api.dsbotNewPart(kind, id);
          void store.loadSnapshot();
          void store.loadMessages(kind, id);
        }}
        onDeleteBot={async (b) => {
          await api.dsbotDeleteBot(b.id);
          void store.loadSnapshot();
        }}
        onDeleteGroup={async (g) => {
          await api.dsbotDeleteGroup(g.id);
          void store.loadSnapshot();
        }}
        onToggleSection={async (sec) => {
          await api.dsbotSaveSection({ ...sec, collapsed: !sec.collapsed });
          void store.loadSnapshot();
        }}
        onSeedResearchTeam={() => void handleSeedResearchTeam()}
      />

      {/* Center Stage: Floating HeaderPill Island + Feed + Composer Capsule */}
      <div className="dsb-center-wrap">
        <HeaderPillIsland
          snapshot={snap}
          botsById={store.botsById}
          activeBot={store.activeBot}
          activeGroup={store.activeGroup}
          drawerOpen={drawerOpen}
          connectionState={store.connectionState}
          memoryBannerBotId={store.memoryBannerBotId}
          onToggleDrawer={() => setDrawerOpen((v) => !v)}
          onReconnect={() => void store.loadSnapshot()}
          onRefresh={() => void store.loadSnapshot()}
        />

        <ConversationStage
          snapshot={snap}
          botsById={store.botsById}
          activeChat={store.activeChat}
          activeBot={store.activeBot}
          activeGroup={store.activeGroup}
          messages={store.activeMessages}
          documents={documents}
          flatLayout={appPrefs.layout === 'flat'}
          showThinking={appPrefs.showThinking}
          enterToSend={snap.prefs.enterToSend}
          onSendMessage={(text, opts) => store.sendMessage(text, opts)}
          onStopBot={async (botId) => {
            await api.dsbotStopBot(botId);
            void store.loadSnapshot();
          }}
          onAnswerWidget={async (msgId, widgetId, answer) => {
            await api.dsbotAnswerWidget(msgId, widgetId, answer);
          }}
          onReaction={async (msgId, emoji) => {
            await api.dsbotReaction(msgId, emoji);
          }}
          onNewPart={async () => {
            await api.dsbotNewPart(store.activeChat.kind, store.activeChat.id);
            void store.loadSnapshot();
            void store.loadMessages(store.activeChat.kind, store.activeChat.id);
          }}
          onSeedResearchTeam={() => void handleSeedResearchTeam()}
          onOpenSideChat={() => setSideChatOpen(true)}
          onSelectChat={store.selectChat}
        />
      </div>

      {/* Right Details Drawer */}
      {drawerOpen && (
        <DSBotDrawerErrorBoundary onReset={() => setDrawerOpen(false)}>
          <DetailsDrawer
            snapshot={snap}
            botsById={store.botsById}
            activeBot={store.activeBot}
            activeGroup={store.activeGroup}
            usageSummary={store.usageSummary}
            onClose={() => setDrawerOpen(false)}
            onSelectChat={store.selectChat}
            onOpenSettings={(page = 'bots', targetId) => setSettingsState({ page, targetId })}
            onOpenMemoryModal={(scope, ownerId, title) => setMemoryModal({ scope, ownerId, title })}
            onRefresh={() => void store.loadSnapshot()}
          />
        </DSBotDrawerErrorBoundary>
      )}

      {/* Overlays: Create Bot, Create Group, Settings Console, Search Palette, Memory, SideChat */}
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
        <CreateGroupModal
          snapshot={snap}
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

      {sideChatOpen && (store.activeBot ?? store.botsById[store.activeGroup?.adminBotId ?? 'chief'] ?? snap.bots[0]) && (
        <SideChatSheet
          bot={(store.activeBot ?? store.botsById[store.activeGroup?.adminBotId ?? 'chief'] ?? snap.bots[0])!}
          onClose={() => setSideChatOpen(false)}
        />
      )}
    </div>
  );
}
