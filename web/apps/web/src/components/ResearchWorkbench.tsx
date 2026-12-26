import { useEffect, useRef, useState } from 'react';
import type { DocumentSummary, LauncherOpenRequest } from '@cbct/shared';
import {
  askLingshuFromWorkbench,
  focusSeconds,
  formatFocusClock,
  isFocusRunning,
  localDay,
  totalFocusMinutes,
  type WorkbenchTab,
} from '../lib/researchWorkbench';
import { useFocusClock, type ResearchWorkbenchController } from '../hooks/useResearchWorkbench';
import { ResearchDaily } from './research/ResearchDaily';
import { ResearchExperimentLogs } from './research/ResearchExperimentLogs';
import { ResearchIdeas } from './research/ResearchIdeas';
import { ResearchDeadlines } from './research/ResearchDeadlines';
import { GitHubFeedView } from './research/GitHubFeedView';
import { AutomationHubPanel } from './research/AutomationHubPanel';
import { Icon, type IconName } from './ui/Icon';
import { IconButton } from './ui/Primitives';
import './research-workbench.css';

const WORKBENCH_NAV_ITEMS: ReadonlyArray<{
  value: WorkbenchTab;
  label: string;
  icon: IconName;
}> = [
  { value: 'daily', label: '科研日常与学业', icon: 'clipboard' },
  { value: 'experiments', label: '实验日志', icon: 'flask' },
  { value: 'ideas', label: '研究想法', icon: 'lightbulb' },
  { value: 'deadlines', label: '截稿倒计时', icon: 'clock' },
  { value: 'news', label: 'GitHub 刷刷', icon: 'compass' },
  { value: 'automation', label: '周报与自动化', icon: 'sparkles' },
];

export function ResearchWorkbench({
  documents,
  onOpenDocument,
  onOpenAtPage,
  onReload: _onReload,
  onOpenLibrary,
  onOpenLatexProject,
  onOpenAutoResearch,
  onPopout,
  standalone = false,
  controller,
  launchRequest,
}: {
  documents: DocumentSummary[];
  onOpenDocument: (id: string) => void;
  onOpenAtPage?: (key: string, page: number, query: string) => void;
  onReload: () => void;
  onOpenLibrary: () => void;
  onOpenLatexProject?: (projectId: string) => void;
  onOpenAutoResearch?: () => void;
  onPopout?: () => void;
  standalone?: boolean;
  controller: ResearchWorkbenchController;
  launchRequest?: LauncherOpenRequest | null;
}) {
  const { data, setData } = controller;
  const now = useFocusClock(data.focusSession);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const pageRef = useRef<HTMLElement>(null);
  const rawTab = data.activeTab as string;
  const tab: WorkbenchTab =
    rawTab === 'experiments' ||
    rawTab === 'ideas' ||
    rawTab === 'deadlines' ||
    rawTab === 'news' ||
    rawTab === 'automation'
      ? rawTab
      : 'daily';
  const session = data.focusSession;
  const day = localDay(new Date(now));
  const todayMinutes = totalFocusMinutes(data.logs.filter(log => log.day === day));
  const activeCount = data.todos.filter(todo => !todo.done).length;

  useEffect(() => {
    pageRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  const selectTab = (activeTab: WorkbenchTab) =>
    setData(current => ({ ...current, activeTab }));

  const clock = session ? formatFocusClock(focusSeconds(session, now)) : '';
  const activeMeta = WORKBENCH_NAV_ITEMS.find(item => item.value === tab) ?? WORKBENCH_NAV_ITEMS[0]!;

  const badgeForTab = (v: WorkbenchTab): number => {
    if (v === 'daily') return activeCount;
    return 0;
  };

  const focusTip = session
    ? `${isFocusRunning(session) ? '专注进行中' : '专注已暂停'} · ${clock}`
    : `今日专注 · ${todayMinutes} 分钟`;

  return (
    <div className="rw-layout">
      <header className="rx-topbar rw-icon-topbar">
        <div className="rw-topbar-brand">
          <h1 className="rx-topbar-title">研究工作台</h1>
          <span className="rw-topbar-sub">{activeMeta.label}</span>
        </div>

        <nav className="rw-icon-dock" role="tablist" aria-label="研究工作台模块">
          {WORKBENCH_NAV_ITEMS.map(item => {
            const selected = tab === item.value;
            const badge = badgeForTab(item.value);
            const tipText = badge > 0 ? `${item.label} (${badge})` : item.label;
            return (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-label={tipText}
                data-tip={tipText}
                className={`rw-icon-tab${selected ? ' is-active' : ''}`}
                onClick={() => selectTab(item.value)}
              >
                <Icon name={item.icon} size={17} />
                {badge > 0 ? (
                  <span className="rw-icon-badge tabular-nums">
                    {badge > 99 ? '99+' : badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <span className="rx-spacer" />

        <div className="rw-topbar-actions">
          <button
            type="button"
            className={`rw-focus-icon-btn${session ? (isFocusRunning(session) ? ' is-running' : ' is-paused') : ''}`}
            aria-label={focusTip}
            data-tip={focusTip}
            onClick={() => {
              selectTab('daily');
              window.setTimeout(() => {
                document.getElementById('rw-focus-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              }, 40);
            }}
          >
            <Icon name="timer" size={16} />
            {session ? (
              <span className="rw-focus-live-clock tabular-nums">{clock}</span>
            ) : todayMinutes > 0 ? (
              <span className="rw-icon-badge is-soft tabular-nums">{todayMinutes}m</span>
            ) : null}
          </button>

          <IconButton
            size="md"
            icon="sparkles"
            label="让灵枢汇总科研周报与统筹待办"
            title="灵枢周报与待办统筹"
            onClick={() =>
              askLingshuFromWorkbench(
                '请调用 workbench_manage(action="weekly_report") 汇总我近 7 天的科研进展周报，并梳理接下来最紧急的研究待办与截稿节点。',
              )
            }
          />

          <IconButton
            size="md"
            icon="sliders"
            label="编辑培养信息"
            title="编辑培养信息"
            onClick={() => {
              if (tab !== 'daily') selectTab('daily');
              setSettingsOpen(true);
            }}
          />

          {onOpenAutoResearch ? (
            <IconButton
              size="md"
              icon="bot"
              label="切换到 ReadX Lab"
              title="切换到 ReadX Lab"
              onClick={onOpenAutoResearch}
            />
          ) : null}

          {!standalone && onPopout ? (
            <IconButton
              size="md"
              icon="ext"
              label="在独立窗口打开研究工作台"
              title="在独立窗口打开研究工作台"
              onClick={onPopout}
            />
          ) : null}
        </div>
      </header>

      <main className="rw-desk-scroll" ref={pageRef}>
        {tab === 'daily' ? (
          <ResearchDaily
            data={data}
            setData={setData}
            now={now}
            documents={documents}
            onOpenDocument={onOpenDocument}
            onOpenLibrary={onOpenLibrary}
            launchRequest={launchRequest}
            settingsOpen={settingsOpen}
            onCloseSettings={() => setSettingsOpen(false)}
          />
        ) : tab === 'experiments' ? (
          <ResearchExperimentLogs />
        ) : tab === 'ideas' ? (
          <ResearchIdeas
            documents={documents}
            onOpenAtPage={onOpenAtPage}
            onOpenDocument={onOpenDocument}
          />
        ) : tab === 'deadlines' ? (
          <ResearchDeadlines
            data={data}
            setData={setData}
            now={now}
            onOpenLatexProject={onOpenLatexProject}
          />
        ) : tab === 'news' ? (
          <GitHubFeedView setData={setData} />
        ) : (
          <AutomationHubPanel
            onOpenPresentationSlides={(title, slides) => {
              window.dispatchEvent(new CustomEvent('readx:open-weekly-slides', { detail: { title, slides } }));
            }}
          />
        )}
      </main>
    </div>
  );
}
