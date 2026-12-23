import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { api } from '../../api/client';
import {
  BUILTIN_CONFERENCE_DEADLINES,
  CONFIDENCE_LABELS,
  TRACK_LABELS,
  TRACK_SHORT_LABELS,
  computeCountdown,
  deadlineTodoId,
  formatLocalDeadline,
  normalizeCustomDeadline,
  parseDeadlineMs,
  sortDeadlines,
  type CcfRank,
  type ConferenceDeadline,
  type ConferenceTrack,
  type CustomConferenceDeadline,
  type DeadlineTimezone,
  type DeadlineTrackFilter,
} from '../../lib/conferenceDeadlines';
import {
  askLingshuFromWorkbench,
  newId,
  type Todo,
  type WorkbenchData,
} from '../../lib/researchWorkbench';
import { AppDialog } from '../AppDialog';
import { Icon } from '../ui/Icon';
import { Button, EmptyState, IconButton, RxSelect, SearchInput } from '../ui/Primitives';
import { ConferenceLogo } from './ConferenceLogo';

const EXTERNAL_TRACKERS = [
  { label: 'AI Deadlines', url: 'https://aideadlin.es/' },
  { label: 'CCFDDL', url: 'https://ccfddl.github.io/' },
  { label: 'ACL ARR', url: 'https://aclrollingreview.org/' },
];

type ConferenceBrief = Awaited<ReturnType<typeof api.conferenceBrief>>;

type DeadlineForm = {
  id: string;
  shortName: string;
  fullName: string;
  track: ConferenceTrack;
  ccfRank: CcfRank;
  primaryLabel: string;
  deadlineDate: string;
  abstractDate: string;
  timezone: DeadlineTimezone;
  conferenceDates: string;
  location: string;
  url: string;
  templateUrl: string;
  note: string;
};

function emptyForm(): DeadlineForm {
  return {
    id: '',
    shortName: '',
    fullName: '',
    track: 'llm',
    ccfRank: 'A',
    primaryLabel: '全文截稿',
    deadlineDate: '',
    abstractDate: '',
    timezone: 'AoE',
    conferenceDates: '',
    location: '',
    url: '',
    templateUrl: '',
    note: '',
  };
}

function formFromCustom(item: CustomConferenceDeadline): DeadlineForm {
  return {
    id: item.id,
    shortName: item.shortName,
    fullName: item.fullName,
    track: item.track,
    ccfRank: item.ccfRank,
    primaryLabel: item.primaryLabel,
    deadlineDate: item.deadlineDate,
    abstractDate: item.abstractDate ?? '',
    timezone: item.timezone,
    conferenceDates: item.conferenceDates,
    location: item.location,
    url: item.url,
    templateUrl: item.templateUrl ?? '',
    note: item.note ?? '',
  };
}

function safeExternalUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

export function ResearchDeadlines({
  data,
  setData,
  now,
  onOpenLatexProject,
}: {
  data: WorkbenchData;
  setData: Dispatch<SetStateAction<WorkbenchData>>;
  now: number;
  onOpenLatexProject?: (projectId: string) => void;
}) {
  const [nowMs, setNowMs] = useState(() => (Number.isFinite(now) ? now : Date.now()));
  const [trackFilter, setTrackFilter] = useState<DeadlineTrackFilter>('all');
  const [query, setQuery] = useState('');
  const [showPassed, setShowPassed] = useState(false);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<DeadlineForm>(emptyForm);
  const [formError, setFormError] = useState('');

  const [busyKey, setBusyKey] = useState('');
  const [statusNotice, setStatusNotice] = useState<{ tone: 'ok' | 'error'; text: string; projectId?: string } | null>(null);

  const [infoTarget, setInfoTarget] = useState<ConferenceDeadline | null>(null);
  const [briefState, setBriefState] = useState<{
    loading: boolean;
    error: string;
    data: ConferenceBrief | null;
  }>({ loading: false, error: '', data: null });
  const [briefRevision, setBriefRevision] = useState(0);

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [now]);

  useEffect(() => {
    if (!infoTarget) {
      setBriefState({ loading: false, error: '', data: null });
      return;
    }
    const targetUrl = safeExternalUrl(infoTarget.cfpUrl || infoTarget.url);
    if (!targetUrl) {
      setBriefState({ loading: false, error: '该会议未配置官网或 CFP 链接', data: null });
      return;
    }
    const controller = new AbortController();
    setBriefState({ loading: true, error: '', data: null });
    void api.conferenceBrief(targetUrl, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) {
          setBriefState({ loading: false, error: '', data: result });
        }
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setBriefState({
            loading: false,
            error: cause instanceof Error ? cause.message : String(cause),
            data: null,
          });
        }
      });
    return () => controller.abort();
  }, [infoTarget, briefRevision]);

  const pinnedSet = useMemo(() => new Set(data.pinnedConferences ?? []), [data.pinnedConferences]);
  const todoIdSet = useMemo(() => new Set(data.todos.map(todo => todo.id)), [data.todos]);

  const allConferences = useMemo<ConferenceDeadline[]>(() => {
    const customItems = (data.customDeadlines ?? []).map(normalizeCustomDeadline);
    return [...customItems, ...BUILTIN_CONFERENCE_DEADLINES];
  }, [data.customDeadlines]);

  const sortedAll = useMemo(
    () => sortDeadlines(allConferences, pinnedSet, nowMs, true),
    [allConferences, pinnedSet, nowMs],
  );

  const chronoUpcoming = useMemo(
    () =>
      sortDeadlines(allConferences, pinnedSet, nowMs, false).filter(
        item => !computeCountdown(item.deadlineDate, item.timezone, nowMs).passed,
      ),
    [allConferences, pinnedSet, nowMs],
  );

  const nextConference = chronoUpcoming[0] ?? null;
  const nextCountdown = nextConference
    ? computeCountdown(nextConference.deadlineDate, nextConference.timezone, nowMs)
    : null;

  const within30 = chronoUpcoming.filter(item => computeCountdown(item.deadlineDate, item.timezone, nowMs).days < 30);
  const passedTotal = allConferences.length - chronoUpcoming.length;

  const trackCounts = useMemo(() => {
    const counts: Record<DeadlineTrackFilter, number> = {
      all: 0,
      pinned: 0,
      llm: 0,
      ml: 0,
      ai: 0,
      cv: 0,
      ir: 0,
    };
    for (const item of allConferences) {
      const passed = computeCountdown(item.deadlineDate, item.timezone, nowMs).passed;
      if (!showPassed && passed) continue;
      counts.all += 1;
      counts[item.track] += 1;
      if (pinnedSet.has(item.id)) counts.pinned += 1;
    }
    return counts;
  }, [allConferences, nowMs, pinnedSet, showPassed]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortedAll.filter(item => {
      const countdown = computeCountdown(item.deadlineDate, item.timezone, nowMs);
      if (!showPassed && countdown.passed) return false;
      if (trackFilter === 'pinned' && !pinnedSet.has(item.id)) return false;
      if (trackFilter !== 'all' && trackFilter !== 'pinned' && item.track !== trackFilter) return false;
      if (!q) return true;
      const haystack = [
        item.shortName,
        item.fullName,
        item.acronym,
        TRACK_LABELS[item.track],
        item.location,
        item.newsSummary ?? '',
        item.note ?? '',
        ...item.tags,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [sortedAll, nowMs, showPassed, trackFilter, pinnedSet, query]);

  const togglePin = (id: string) => {
    setData(current => {
      const exists = (current.pinnedConferences ?? []).includes(id);
      return {
        ...current,
        pinnedConferences: exists
          ? current.pinnedConferences.filter(item => item !== id)
          : [id, ...(current.pinnedConferences ?? [])],
      };
    });
  };

  const askLingshuPlanDeadline = (item: ConferenceDeadline) => {
    askLingshuFromWorkbench(
      `我计划冲刺投稿「${item.shortName}」（ID: ${item.id}，${item.primaryLabel}：${item.deadlineDate} ${item.timezone}${item.abstractDate ? `，摘要截止：${item.abstractDate}` : ''}）。请调用 workbench_manage(action="plan_for_deadline", deadlineId="${item.id}") 为我自动关注置顶并按剩余天数倒排 5 个里程碑研究待办，同时结合我当前的论文记录与课题给出投稿冲刺建议。`,
    );
  };

  const addConferenceTodo = (item: ConferenceDeadline, urgent: boolean) => {
    const id = deadlineTodoId(item.id);
    if (todoIdSet.has(id)) return;
    const notesParts = [
      item.fullName,
      `${item.primaryLabel}：${item.deadlineDate} (${item.timezone}) / 本地 ${formatLocalDeadline(item.deadlineDate, item.timezone)}`,
      item.abstractDate ? `摘要截稿：${item.abstractDate} (${item.timezone})` : '',
      item.url ? `官网：${item.url}` : '',
    ].filter(Boolean);
    const todo: Todo = {
      id,
      title: `投稿准备：${item.shortName}（${item.primaryLabel}）`,
      priority: urgent ? 'high' : 'medium',
      due: item.deadlineDate,
      done: false,
      createdAt: new Date().toISOString(),
      notes: notesParts.join('\n'),
    };
    setData(current => ({
      ...current,
      todos: [todo, ...current.todos],
    }));
  };

  const handleDownloadTemplate = async (item: ConferenceDeadline, customUrl?: string) => {
    const url = safeExternalUrl(customUrl || item.templateUrl || '');
    if (!url) return;
    const key = `dl:${item.id}`;
    setBusyKey(key);
    setStatusNotice(null);
    try {
      const filename = await api.downloadConferenceTemplate(
        url,
        item.templateFilename || `${item.shortName}-Template.zip`,
      );
      setStatusNotice({ tone: 'ok', text: `已下载官方 LaTeX 模板：${filename}` });
    } catch (cause) {
      setStatusNotice({
        tone: 'error',
        text: `下载 ${item.shortName} 模板失败：${cause instanceof Error ? cause.message : String(cause)}`,
      });
    } finally {
      setBusyKey('');
    }
  };

  const handleImportToLatexStudio = async (item: ConferenceDeadline, customUrl?: string) => {
    const url = safeExternalUrl(customUrl || item.templateUrl || '');
    if (!url) return;
    const key = `imp:${item.id}`;
    setBusyKey(key);
    setStatusNotice(null);
    try {
      const res = await api.latexImportFromUrl({
        title: `${item.shortName} 论文草稿`,
        engine: item.templateEngine ?? 'pdflatex',
        url,
      });
      setStatusNotice({
        tone: 'ok',
        text: `已导入「${res.project.title}」（${res.report.files} 个文件，主文档 ${res.report.mainFile}），正在进入 LaTeX Studio…`,
        projectId: res.project.id,
      });
      setInfoTarget(null);
      if (onOpenLatexProject) {
        onOpenLatexProject(res.project.id);
      }
    } catch (cause) {
      setStatusNotice({
        tone: 'error',
        text: `导入 LaTeX Studio 失败：${cause instanceof Error ? cause.message : String(cause)}`,
      });
    } finally {
      setBusyKey('');
    }
  };

  const openCreateDialog = () => {
    setForm(emptyForm());
    setFormError('');
    setDialogOpen(true);
  };

  const openEditDialog = (item: ConferenceDeadline) => {
    const existing = (data.customDeadlines ?? []).find(entry => entry.id === item.id);
    if (!existing) return;
    setForm(formFromCustom(existing));
    setFormError('');
    setDialogOpen(true);
  };

  const saveCustomDeadline = (event: React.FormEvent) => {
    event.preventDefault();
    const shortName = form.shortName.trim();
    if (!shortName) {
      setFormError('请填写会议名称（如 NeurIPS 2027 Workshop）。');
      return;
    }
    if (!Number.isFinite(parseDeadlineMs(form.deadlineDate, form.timezone))) {
      setFormError('请选择有效的截稿日期（YYYY-MM-DD）。');
      return;
    }
    if (form.abstractDate.trim() && !Number.isFinite(parseDeadlineMs(form.abstractDate.trim(), form.timezone))) {
      setFormError('摘要截稿日期格式无效。');
      return;
    }
    const cleanUrl = form.url.trim();
    if (cleanUrl && !safeExternalUrl(cleanUrl)) {
      setFormError('官网链接仅支持 http:// 或 https://。');
      return;
    }
    const cleanTemplateUrl = form.templateUrl.trim();
    if (cleanTemplateUrl && !safeExternalUrl(cleanTemplateUrl)) {
      setFormError('模板 ZIP 链接仅支持 http:// 或 https://。');
      return;
    }
    const record: CustomConferenceDeadline = {
      id: form.id || `custom-${newId()}`,
      shortName,
      fullName: form.fullName.trim() || shortName,
      track: form.track,
      ccfRank: form.ccfRank,
      primaryLabel: form.primaryLabel.trim() || '全文截稿',
      deadlineDate: form.deadlineDate,
      abstractDate: form.abstractDate.trim() || undefined,
      timezone: form.timezone,
      conferenceDates: form.conferenceDates.trim() || 'TBA',
      location: form.location.trim() || 'TBA',
      url: cleanUrl,
      templateUrl: cleanTemplateUrl || undefined,
      note: form.note.trim() || undefined,
    };
    setData(current => {
      const list = current.customDeadlines ?? [];
      const exists = list.some(item => item.id === record.id);
      return {
        ...current,
        customDeadlines: exists ? list.map(item => (item.id === record.id ? record : item)) : [record, ...list],
      };
    });
    setDialogOpen(false);
  };

  const deleteCustomDeadline = (id: string) => {
    setData(current => ({
      ...current,
      customDeadlines: (current.customDeadlines ?? []).filter(item => item.id !== id),
      pinnedConferences: (current.pinnedConferences ?? []).filter(item => item !== id),
    }));
  };

  const trackTabs: Array<{ id: DeadlineTrackFilter; label: string }> = [
    { id: 'all', label: '全部顶会' },
    { id: 'pinned', label: '已关注' },
    { id: 'llm', label: TRACK_SHORT_LABELS.llm },
    { id: 'ml', label: TRACK_SHORT_LABELS.ml },
    { id: 'ai', label: TRACK_SHORT_LABELS.ai },
    { id: 'cv', label: TRACK_SHORT_LABELS.cv },
    { id: 'ir', label: TRACK_SHORT_LABELS.ir },
  ];

  return (
    <div className="rx-dl-wrap">
      <div className="rx-kpis rx-dl-kpis">
        <div className="rx-kpi">
          <div className="rx-kpi-l">最近即将截稿</div>
          <div className="rx-kpi-v rx-dl-kpi-clock">
            {nextConference && nextCountdown ? nextCountdown.fullClock : '暂无待截稿会议'}
          </div>
          <div className="rx-kpi-s">
            {nextConference
              ? `${nextConference.shortName} · ${nextConference.primaryLabel} ${nextConference.deadlineDate} (${nextConference.timezone})`
              : '可点击右上角新增自定义会议'}
          </div>
        </div>
        <div className="rx-kpi">
          <div className="rx-kpi-l">30 天内截稿窗口</div>
          <div className="rx-kpi-v">{within30.length} 场</div>
          <div className="rx-kpi-s">
            {within30.length > 0
              ? within30.slice(0, 3).map(item => item.acronym).join(' · ')
              : `后续待截稿共 ${chronoUpcoming.length} 场`}
          </div>
        </div>
        <div className="rx-kpi">
          <div className="rx-kpi-l">会议资讯与 LaTeX 模板</div>
          <div className="rx-kpi-v">{allConferences.filter(item => Boolean(item.templateUrl)).length} 套可导入</div>
          <div className="rx-kpi-s">支持查看官方 CFP 实时资讯、下载 ZIP 与一键导入 LaTeX Studio</div>
        </div>
      </div>

      {statusNotice ? (
        <div className={`rx-dl-notice ${statusNotice.tone}`} role="status">
          <span>{statusNotice.text}</span>
          <div className="rx-dl-notice-actions">
            {statusNotice.projectId && onOpenLatexProject ? (
              <Button size="sm" variant="primary" onClick={() => onOpenLatexProject(statusNotice.projectId!)}>
                打开 LaTeX Studio
              </Button>
            ) : null}
            <IconButton size="sm" icon="x" label="关闭提示" onClick={() => setStatusNotice(null)} />
          </div>
        </div>
      ) : null}

      <div className="rx-dl-toolbar">
        <div className="rx-dl-filters" role="tablist" aria-label="按研究方向筛选会议">
          {trackTabs.map(tabItem => (
            <button
              key={tabItem.id}
              type="button"
              role="tab"
              aria-selected={trackFilter === tabItem.id}
              className={`rx-dl-chip${trackFilter === tabItem.id ? ' active' : ''}`}
              onClick={() => setTrackFilter(tabItem.id)}
            >
              <span>{tabItem.label}</span>
              <b>{trackCounts[tabItem.id]}</b>
            </button>
          ))}
        </div>

        <div className="rx-dl-actions">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="筛选会议名、方向、城市…"
            aria-label="搜索会议"
          />
          <label className="rx-dl-toggle">
            <input
              type="checkbox"
              checked={showPassed}
              onChange={event => setShowPassed(event.target.checked)}
            />
            <span>显示已截稿 ({passedTotal})</span>
          </label>
          <Button variant="primary" size="sm" onClick={openCreateDialog}>
            <Icon name="plus" size={14} />
            新增截稿
          </Button>
        </div>
      </div>

      <div className="rx-dl-subbar">
        <span className="rx-dl-hint">
          默认按 AoE (UTC-12) 23:59:59 换算为本地时间；每场会议均提供官方 CFP 资讯与 LaTeX 模板包，可一键创建项目并在 LaTeX Studio 中打开。
        </span>
        <div className="rx-dl-links">
          {EXTERNAL_TRACKERS.map(link => (
            <a key={link.url} href={link.url} target="_blank" rel="noreferrer" className="rx-dl-ext">
              {link.label}
              <Icon name="ext" size={12} />
            </a>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rx-dl-empty">
          <EmptyState
            icon="cal"
            title="没有匹配的会议截稿记录"
            description={trackFilter === 'pinned' ? '点击任意会议卡片右上角的星标即可收藏置顶。' : '尝试切换筛选方向、勾选「显示已截稿」，或手动新增会议。'}
          />
        </div>
      ) : (
        <div className="rx-dl-grid">
          {filtered.map(item => {
            const countdown = computeCountdown(item.deadlineDate, item.timezone, nowMs);
            const abstractCountdown = item.abstractDate
              ? computeCountdown(item.abstractDate, item.timezone, nowMs)
              : null;
            const pinned = pinnedSet.has(item.id);
            const addedToTodo = todoIdSet.has(deadlineTodoId(item.id));
            const safeUrl = safeExternalUrl(item.url);
            const hasTemplate = Boolean(safeExternalUrl(item.templateUrl || ''));
            const downloadingThis = busyKey === `dl:${item.id}`;
            const importingThis = busyKey === `imp:${item.id}`;
            const anyBusy = busyKey !== '';
            const cardTone = countdown.passed
              ? ' passed'
              : countdown.urgent
                ? ' urgent'
                : countdown.soon
                  ? ' soon'
                  : '';

            return (
              <article key={item.id} className={`rx-dl-card${cardTone}${pinned ? ' pinned' : ''}`}>
                <div className="rx-dl-card-head">
                  <div className="rx-dl-card-lead">
                    <ConferenceLogo acronym={item.acronym} shortName={item.shortName} track={item.track} size={46} />
                    <div className="rx-dl-card-titles">
                      <div className="rx-dl-badges">
                        <span className="rx-dl-badge track">{TRACK_SHORT_LABELS[item.track]}</span>
                        <span className={`rx-dl-badge rank rank-${item.ccfRank.toLowerCase()}`}>
                          {item.ccfRank === 'Top' ? 'Top 顶会' : `CCF-${item.ccfRank}`}
                        </span>
                        <span className={`rx-dl-badge conf ${item.confidence}`}>
                          {item.isCustom ? '自定义' : CONFIDENCE_LABELS[item.confidence]}
                        </span>
                      </div>
                      <h3>{item.shortName}</h3>
                      <p className="rx-dl-fullname" title={item.fullName}>{item.fullName}</p>
                    </div>
                  </div>
                  <div className="rx-dl-card-tools">
                    <IconButton
                      size="sm"
                      icon="star"
                      label={pinned ? `取消关注 ${item.shortName}` : `关注置顶 ${item.shortName}`}
                      active={pinned}
                      onClick={() => togglePin(item.id)}
                    />
                    {item.isCustom ? (
                      <>
                        <IconButton
                          size="sm"
                          icon="pen"
                          label={`编辑 ${item.shortName}`}
                          onClick={() => openEditDialog(item)}
                        />
                        <IconButton
                          size="sm"
                          icon="trash"
                          label={`删除 ${item.shortName}`}
                          onClick={() => deleteCustomDeadline(item.id)}
                        />
                      </>
                    ) : null}
                  </div>
                </div>

                <div className={`rx-dl-clockbox${cardTone}`}>
                  <div className="rx-dl-clock-main">
                    <span className="rx-dl-clock-label">{item.primaryLabel}</span>
                    <strong className="rx-dl-clock-value">{countdown.fullClock}</strong>
                  </div>
                  <div className="rx-dl-clock-meta">
                    <span>{item.deadlineDate} ({item.timezone})</span>
                    <span>本地 {formatLocalDeadline(item.deadlineDate, item.timezone)}</span>
                  </div>
                  {item.abstractDate && abstractCountdown ? (
                    <div className={`rx-dl-abstract${abstractCountdown.passed ? ' passed' : abstractCountdown.urgent ? ' urgent' : ''}`}>
                      <Icon name="alert" size={12} />
                      <span>
                        摘要截止：{item.abstractDate} ({item.timezone})
                        {abstractCountdown.passed ? '（已过）' : ` · 剩 ${abstractCountdown.compactLabel}`}
                      </span>
                    </div>
                  ) : null}
                </div>

                <div className="rx-dl-meta-row">
                  <span>
                    <Icon name="cal" size={12} /> 会期：{item.conferenceDates}
                  </span>
                  <span>地点：{item.location}</span>
                </div>

                {item.milestones && item.milestones.length > 0 ? (
                  <div className="rx-dl-milestones">
                    {item.milestones.map(ms => {
                      const msCountdown = computeCountdown(ms.date, ms.timezone ?? item.timezone, nowMs);
                      return (
                        <span key={`${item.id}-${ms.label}`} className={`rx-dl-ms${msCountdown.passed ? ' passed' : ''}`}>
                          {ms.label} {ms.date.slice(5)}
                        </span>
                      );
                    })}
                  </div>
                ) : null}

                {item.note ? <p className="rx-dl-note">{item.note}</p> : null}

                {hasTemplate ? (
                  <div className="rx-dl-tplbar">
                    <div className="rx-dl-tpl-label" title={item.templateLabel || item.templateUrl}>
                      <Icon name="code" size={13} />
                      <span>{item.templateLabel || '官方 LaTeX 模板包'}</span>
                    </div>
                    <div className="rx-dl-tpl-btns">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={anyBusy}
                        onClick={() => void handleDownloadTemplate(item)}
                      >
                        <Icon name={downloadingThis ? 'loader' : 'import'} size={12} />
                        {downloadingThis ? '下载中…' : '下载 ZIP'}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={anyBusy}
                        onClick={() => void handleImportToLatexStudio(item)}
                      >
                        <Icon name={importingThis ? 'loader' : 'send'} size={12} />
                        {importingThis ? '导入中…' : '导入 LaTeX Studio'}
                      </Button>
                    </div>
                  </div>
                ) : null}

                <div className="rx-dl-card-foot">
                  <div className="rx-dl-tags">
                    {item.tags.slice(0, 3).map(tag => (
                      <span key={tag} className="rx-dl-tag">{tag}</span>
                    ))}
                  </div>
                  <div className="rx-dl-card-actions">
                    <Button size="sm" variant="ghost" onClick={() => setInfoTarget(item)}>
                      <Icon name="rss" size={12} />
                      会议资讯
                    </Button>
                    {!countdown.passed ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        title="让灵枢按剩余天数自动倒排 5 个投稿里程碑待办"
                        onClick={() => askLingshuPlanDeadline(item)}
                      >
                        <Icon name="sparkles" size={12} />
                        灵枢倒排
                      </Button>
                    ) : null}
                    {safeUrl ? (
                      <a href={safeUrl} target="_blank" rel="noreferrer" className="rx-btn ghost sm rx-dl-site">
                        官网 <Icon name="ext" size={12} />
                      </a>
                    ) : null}
                    <Button
                      size="sm"
                      variant={addedToTodo ? 'ghost' : 'secondary'}
                      disabled={addedToTodo}
                      onClick={() => addConferenceTodo(item, countdown.urgent)}
                    >
                      <Icon name={addedToTodo ? 'check' : 'plus'} size={13} />
                      {addedToTodo ? '已在任务' : '加任务'}
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* 会议资讯 / CFP 详情与官网实时动态弹窗 */}
      <AppDialog
        open={Boolean(infoTarget)}
        onClose={() => setInfoTarget(null)}
        closeOnBackdrop
        className="rw-dialog rx-dl-info-dialog"
      >
        {infoTarget ? (
          <div className="rx-dl-info-body">
            <div className="rx-dl-dialog-head">
              <div className="rx-dl-dialog-lead">
                <ConferenceLogo acronym={infoTarget.acronym} shortName={infoTarget.shortName} track={infoTarget.track} size={46} />
                <div>
                  <h3>{infoTarget.shortName} · 会议资讯与模板</h3>
                  <p className="rx-dl-info-sub">{infoTarget.fullName}</p>
                </div>
              </div>
              <IconButton icon="x" size="sm" label="关闭弹窗" onClick={() => setInfoTarget(null)} />
            </div>

            {infoTarget.newsSummary ? (
              <div className="rx-dl-info-block">
                <h4>投稿要点与 CFP 速览</h4>
                <p>{infoTarget.newsSummary}</p>
              </div>
            ) : null}

            {infoTarget.formattingSpecs && infoTarget.formattingSpecs.length > 0 ? (
              <div className="rx-dl-info-block">
                <h4>格式规范清单</h4>
                <ul className="rx-dl-spec-list">
                  {infoTarget.formattingSpecs.map(spec => (
                    <li key={spec}>{spec}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="rx-dl-info-block">
              <div className="rx-dl-live-head">
                <h4>官网实时公告抓取</h4>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={briefState.loading}
                  onClick={() => setBriefRevision(r => r + 1)}
                >
                  <Icon name="sync" size={12} />
                  {briefState.loading ? '拉取中…' : '刷新动态'}
                </Button>
              </div>
              {briefState.loading ? (
                <p className="rx-dl-live-muted">正在连接官网获取最新公告与 CFP 链接…</p>
              ) : briefState.error ? (
                <p className="rx-dl-live-muted">实时抓取受限（{briefState.error}），可点击下方官网直达查看。</p>
              ) : briefState.data ? (
                <div className="rx-dl-live-box">
                  {briefState.data.title ? <strong className="rx-dl-live-title">{briefState.data.title}</strong> : null}
                  {briefState.data.description ? <p className="rx-dl-live-desc">{briefState.data.description}</p> : null}
                  {briefState.data.highlights.length > 0 ? (
                    <ul className="rx-dl-live-list">
                      {briefState.data.highlights.slice(0, 6).map(line => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  ) : null}
                  {briefState.data.links.length > 0 ? (
                    <div className="rx-dl-live-links">
                      {briefState.data.links.slice(0, 6).map(link => (
                        <a key={link.url} href={link.url} target="_blank" rel="noreferrer" className="rx-dl-ext">
                          {link.label}
                          <Icon name="ext" size={11} />
                        </a>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="rx-dl-info-foot">
              <div className="rx-dl-info-extlinks">
                {safeExternalUrl(infoTarget.cfpUrl || infoTarget.url) ? (
                  <a
                    href={safeExternalUrl(infoTarget.cfpUrl || infoTarget.url)}
                    target="_blank"
                    rel="noreferrer"
                    className="rx-btn ghost sm rx-dl-site"
                  >
                    官网 CFP 页 <Icon name="ext" size={12} />
                  </a>
                ) : null}
                {safeExternalUrl(infoTarget.submissionPortalUrl || '') ? (
                  <a
                    href={safeExternalUrl(infoTarget.submissionPortalUrl || '')}
                    target="_blank"
                    rel="noreferrer"
                    className="rx-btn ghost sm rx-dl-site"
                  >
                    投稿系统 <Icon name="ext" size={12} />
                  </a>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const target = infoTarget;
                    setInfoTarget(null);
                    askLingshuPlanDeadline(target);
                  }}
                >
                  <Icon name="sparkles" size={12} />
                  让灵枢倒排投稿计划
                </Button>
              </div>

              {safeExternalUrl(infoTarget.templateUrl || '') ? (
                <div className="rx-dl-tpl-btns">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyKey !== ''}
                    onClick={() => void handleDownloadTemplate(infoTarget)}
                  >
                    <Icon name={busyKey === `dl:${infoTarget.id}` ? 'loader' : 'import'} size={13} />
                    {busyKey === `dl:${infoTarget.id}` ? '下载中…' : '下载官方模板 (.zip)'}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busyKey !== ''}
                    onClick={() => void handleImportToLatexStudio(infoTarget)}
                  >
                    <Icon name={busyKey === `imp:${infoTarget.id}` ? 'loader' : 'send'} size={13} />
                    {busyKey === `imp:${infoTarget.id}` ? '正在导入…' : '一键导入 LaTeX Studio'}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </AppDialog>

      {/* 新增 / 编辑自定义会议截稿弹窗 */}
      <AppDialog open={dialogOpen} onClose={() => setDialogOpen(false)} closeOnBackdrop className="rw-dialog rx-dl-dialog">
        <form onSubmit={saveCustomDeadline}>
          <div className="rx-dl-dialog-head">
            <h3>{form.id ? '编辑会议截稿倒计时' : '新增会议 / Workshop 截稿'}</h3>
            <IconButton icon="x" size="sm" label="关闭弹窗" onClick={() => setDialogOpen(false)} />
          </div>

          <div className="rx-dl-form-grid">
            <label className="rx-dl-field">
              <span>会议简称 *</span>
              <input
                value={form.shortName}
                onChange={e => setForm(prev => ({ ...prev, shortName: e.target.value }))}
                placeholder="例如：NeurIPS 2027 Workshop"
                required
              />
            </label>
            <label className="rx-dl-field">
              <span>研究方向</span>
              <RxSelect
                value={form.track}
                onChange={e => setForm(prev => ({ ...prev, track: e.target.value as ConferenceTrack }))}
              >
                {(Object.keys(TRACK_LABELS) as ConferenceTrack[]).map(key => (
                  <option key={key} value={key}>{TRACK_LABELS[key]}</option>
                ))}
              </RxSelect>
            </label>
            <label className="rx-dl-field span-2">
              <span>会议全称</span>
              <input
                value={form.fullName}
                onChange={e => setForm(prev => ({ ...prev, fullName: e.target.value }))}
                placeholder="选填，例如：NeurIPS Workshop on Efficient Reasoning"
              />
            </label>
            <label className="rx-dl-field">
              <span>截稿日期 *</span>
              <input
                type="date"
                value={form.deadlineDate}
                onChange={e => setForm(prev => ({ ...prev, deadlineDate: e.target.value }))}
                required
              />
            </label>
            <label className="rx-dl-field">
              <span>摘要截稿日期</span>
              <input
                type="date"
                value={form.abstractDate}
                onChange={e => setForm(prev => ({ ...prev, abstractDate: e.target.value }))}
              />
            </label>
            <label className="rx-dl-field">
              <span>截止时区</span>
              <RxSelect
                value={form.timezone}
                onChange={e => setForm(prev => ({ ...prev, timezone: e.target.value as DeadlineTimezone }))}
              >
                <option value="AoE">AoE (UTC-12)</option>
                <option value="PST">PST 北美太平洋冬令时 (UTC-8)</option>
                <option value="PDT">PDT 北美太平洋夏令时 (UTC-7)</option>
                <option value="EST">EST 北美东部冬令时 (UTC-5)</option>
                <option value="EDT">EDT 北美东部夏令时 (UTC-4)</option>
                <option value="UTC">UTC 标准时</option>
                <option value="CET">CET 欧洲中部冬令时 (UTC+1)</option>
                <option value="CEST">CEST 欧洲中部夏令时 (UTC+2)</option>
                <option value="UTC+8">北京时间 (UTC+8)</option>
                <option value="JST">JST 日本/韩国时间 (UTC+9)</option>
              </RxSelect>
            </label>
            <label className="rx-dl-field">
              <span>级别 / CCF</span>
              <RxSelect
                value={form.ccfRank}
                onChange={e => setForm(prev => ({ ...prev, ccfRank: e.target.value as CcfRank }))}
              >
                <option value="A">CCF-A</option>
                <option value="B">CCF-B</option>
                <option value="C">CCF-C</option>
                <option value="Top">Top 顶会 / 专会</option>
              </RxSelect>
            </label>
            <label className="rx-dl-field">
              <span>阶段名称</span>
              <input
                value={form.primaryLabel}
                onChange={e => setForm(prev => ({ ...prev, primaryLabel: e.target.value }))}
                placeholder="全文截稿 / ARR 周期 / Workshop"
              />
            </label>
            <label className="rx-dl-field">
              <span>会期与地点</span>
              <input
                value={form.location}
                onChange={e => setForm(prev => ({ ...prev, location: e.target.value }))}
                placeholder="如 Kyoto, Japan"
              />
            </label>
            <label className="rx-dl-field span-2">
              <span>官网 / CFP 链接</span>
              <input
                value={form.url}
                onChange={e => setForm(prev => ({ ...prev, url: e.target.value }))}
                placeholder="https://..."
              />
            </label>
            <label className="rx-dl-field span-2">
              <span>官方 LaTeX 模板 ZIP 链接（选填）</span>
              <input
                value={form.templateUrl}
                onChange={e => setForm(prev => ({ ...prev, templateUrl: e.target.value }))}
                placeholder="https://.../template.zip（填写后可直接一键导入 LaTeX Studio）"
              />
            </label>
            <label className="rx-dl-field span-2">
              <span>备注说明</span>
              <textarea
                rows={2}
                value={form.note}
                onChange={e => setForm(prev => ({ ...prev, note: e.target.value }))}
                placeholder="例如：页数限制 9 页、需匿名代码链接、双盲评审..."
              />
            </label>
          </div>

          {formError ? <p className="rx-dl-form-error">{formError}</p> : null}

          <div className="rx-dl-dialog-foot">
            <Button variant="ghost" onClick={() => setDialogOpen(false)}>取消</Button>
            <Button type="submit" variant="primary">保存会议</Button>
          </div>
        </form>
      </AppDialog>
    </div>
  );
}
