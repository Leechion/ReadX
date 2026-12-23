import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { DocumentSummary, LauncherOpenRequest } from '@cbct/shared';
import {
  askLingshuFromWorkbench,
  dayDistance,
  localDay,
  logFocusLabel,
  newId,
  paperStatuses,
  priorityLabels,
  publicationCount,
  selectTodos,
  startFocusSession,
  studyProgress,
  totalFocusMinutes,
  weekActivity,
  type PaperRecord,
  type PaperStatus,
  type Requirement,
  type Todo,
  type TodoFilter,
  type WorkbenchData,
} from '../../lib/researchWorkbench';
import { AppDialog } from '../AppDialog';
import { Icon } from '../ui/Icon';
import { Button, EmptyState, IconButton, RxSelect, Segmented } from '../ui/Primitives';
import { ResearchFocus } from './ResearchFocus';

function DueLabel({ due, day }: { due: string; day: string }) {
  if (!due) return <span>未设截止日期</span>;
  const days = dayDistance(day, due);
  return (
    <span className={days < 0 ? 'od' : days === 0 ? 'today' : ''}>
      {days < 0 ? `逾期 ${-days} 天` : days === 0 ? '今天截止' : days === 1 ? '明天截止' : `${due.slice(5).replace('-', ' 月 ')} 日截止`}
    </span>
  );
}

function DegreeSettings({ data, onSave, onClose }: {
  data: WorkbenchData;
  onSave: (values: Pick<WorkbenchData, 'enrollment' | 'programYears' | 'publicationTarget' | 'publicationBaseline'>) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState({
    enrollment: data.enrollment,
    programYears: data.programYears,
    publicationTarget: data.publicationTarget,
    publicationBaseline: data.publicationBaseline,
  });
  return (
    <AppDialog open onClose={onClose} className="rw-dialog" aria-labelledby="rw-settings-title">
      <form onSubmit={event => { event.preventDefault(); onSave(draft); onClose(); }}>
        <header>
          <div>
            <h2 id="rw-settings-title">编辑培养信息</h2>
          </div>
          <IconButton size="sm" icon="x" label="关闭培养设置" onClick={onClose} />
        </header>
        <p className="text-[12px] text-ink-faint m-0 leading-relaxed">根据入学日期和学制计算时间进度。论文目标请按院系实际要求填写。</p>
        <div className="rw-form-columns">
          <label>
            入学日期
            <input autoFocus type="date" required value={draft.enrollment} onChange={event => setDraft({ ...draft, enrollment: event.target.value })} />
          </label>
          <label>
            培养年限
            <RxSelect value={draft.programYears} onChange={event => setDraft({ ...draft, programYears: Number(event.target.value) })}>
              {[2, 2.5, 3, 4, 5, 6, 7, 8].map(year => <option key={year} value={year}>{year} 年</option>)}
            </RxSelect>
          </label>
        </div>
        <div className="rw-form-columns">
          <label>
            录用 / 发表目标
            <input type="number" min="0" step="1" required value={draft.publicationTarget} onChange={event => setDraft({ ...draft, publicationTarget: Math.max(0, Number(event.target.value)) })} />
          </label>
          <label>
            此前已发表（未逐篇录入）
            <input type="number" min="0" step="1" required value={draft.publicationBaseline} onChange={event => setDraft({ ...draft, publicationBaseline: Math.max(0, Number(event.target.value)) })} />
          </label>
        </div>
        <footer>
          <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" size="sm">保存培养信息</Button>
        </footer>
      </form>
    </AppDialog>
  );
}

export function ResearchDaily({
  data,
  setData,
  now,
  documents,
  onOpenDocument,
  onOpenLibrary,
  launchRequest,
  settingsOpen = false,
  onCloseSettings,
}: {
  data: WorkbenchData;
  setData: Dispatch<SetStateAction<WorkbenchData>>;
  now: number;
  documents: DocumentSummary[];
  onOpenDocument: (id: string) => void;
  onOpenLibrary: () => void;
  launchRequest?: LauncherOpenRequest | null;
  settingsOpen?: boolean;
  onCloseSettings?: () => void;
}) {
  const day = localDay(new Date(now));
  const [filter, setFilter] = useState<TodoFilter>('active');
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState<Todo['priority']>('medium');
  const [due, setDue] = useState('');
  const [editing, setEditing] = useState<Todo | null>(null);
  const [logDraft, setLogDraft] = useState('');
  const logDay = day;
  const [allLogs, setAllLogs] = useState(false);
  const [selectedTodo, setSelectedTodo] = useState(data.focusSession?.todoId ?? '');
  const handledLaunch = useRef<number | null>(null);

  // Merged Academic Board states
  const [localSettings, setLocalSettings] = useState(false);
  const [reqComposerOpen, setReqComposerOpen] = useState(false);
  const [requirementTitle, setRequirementTitle] = useState('');
  const [requirementDue, setRequirementDue] = useState('');
  const [editingRequirement, setEditingRequirement] = useState<Requirement | null>(null);
  const [paper, setPaper] = useState<PaperRecord | null>(null);
  const [paperFilter, setPaperFilter] = useState<PaperStatus | 'all'>('all');

  useEffect(() => {
    if (!launchRequest?.id?.startsWith('todo:') || handledLaunch.current === launchRequest.nonce) return;
    handledLaunch.current = launchRequest.nonce;
    const todo = data.todos.find(item => item.id === launchRequest.id!.slice(5));
    if (todo) { setEditing({ ...todo }); setSelectedTodo(todo.id); }
  }, [launchRequest, data.todos]);

  const active = selectTodos(data.todos, 'active', day);
  const doneCount = data.todos.filter(todo => todo.done).length;
  const visible = selectTodos(data.todos, filter, day);
  const overdue = active.filter(todo => todo.due && todo.due < day).length;
  const activity = weekActivity(data.logs, day);
  const weekMinutes = activity.reduce((sum, item) => sum + item.minutes, 0);
  const todayLogs = data.logs.filter(log => log.day === day);
  const todayMinutes = totalFocusMinutes(todayLogs);
  const session = data.focusSession;
  const recent = [...documents]
    .sort((a, b) => Number(b.status === 'reading') - Number(a.status === 'reading') || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 3);
  const logs = [...data.logs].sort((a, b) => b.day.localeCompare(a.day));
  const shownLogs = allLogs ? logs : logs.slice(0, 5);
  const maxWeekMinutes = Math.max(30, ...activity.map(entry => entry.minutes));

  // Academic computations
  const study = studyProgress(data.enrollment, data.programYears, new Date(now));
  const published = publicationCount(data);
  const doneRequirements = data.requirementItems.filter(item => item.done).length;
  const pendingRequirements = [...data.requirementItems].sort(
    (a, b) => Number(a.done) - Number(b.done) || (a.due || '9999').localeCompare(b.due || '9999'),
  );
  const papers = data.papers.filter(item => paperFilter === 'all' || item.status === paperFilter);
  const formatYM = (date: Date) => `${date.getFullYear()}.${String(date.getMonth() + 1).padStart(2, '0')}`;
  const newPaper = () => setPaper({ id: newId(), title: '', venue: '', year: String(new Date(now).getFullYear()), role: '', status: 'draft' });
  const remainingTarget = Math.max(0, data.publicationTarget - published);

  const addTodo = () => {
    if (!title.trim()) return;
    const todo: Todo = { id: newId(), title: title.trim(), priority, due, done: false, createdAt: new Date().toISOString() };
    setData(current => ({ ...current, todos: [todo, ...current.todos] }));
    setTitle(''); setDue(''); setFilter('active');
  };

  const toggleTodo = (id: string) => setData(current => ({
    ...current,
    todos: current.todos.map(todo => todo.id === id ? { ...todo, done: !todo.done, completedAt: todo.done ? undefined : new Date().toISOString() } : todo),
  }));

  const startFocusOnTodo = (todo: Todo) => {
    setSelectedTodo(todo.id);
    if (!session) {
      setData(current => ({
        ...current,
        focusSession: startFocusSession(current.focusMode, 25, todo.id, Date.now(), newId()),
      }));
    } else {
      document.getElementById('rw-focus-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };

  const addLog = () => {
    if (!logDraft.trim() || !logDay) return;
    const entry = { id: newId(), day: logDay, text: logDraft.trim(), minutes: 0 };
    setData(current => ({ ...current, logs: [entry, ...current.logs] }));
    setLogDraft('');
  };

  return (
    <div className="rx-desk">
      <div className="rx-desk-col">
        {/* Unified 4-Cell KPI Overview (Daily Tasks + Focus + Publications + Study Progress) */}
        <div className="rx-kpis rx-kpis--4">
          <div className={overdue ? 'bad' : ''}>
            <b>{active.length}</b>
            <span>
              进行中任务 · {doneCount} 已完成{overdue ? ` · ${overdue} 逾期` : ''}
            </span>
          </div>
          <div>
            <b>{weekMinutes}</b>
            <span>近 7 天专注分钟（今日 {todayMinutes} 分）</span>
          </div>
          <div>
            <b>
              {data.publicationTarget > 0 ? `${published}/${data.publicationTarget}` : published}
            </b>
            <span>
              已录用/发表成果 · 共记 {data.papers.length} 篇
            </span>
          </div>
          <div
            className="rx-kpi-clickable"
            role="button"
            tabIndex={0}
            onClick={() => setLocalSettings(true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setLocalSettings(true);
              }
            }}
            title="点击编辑入学日期与培养年限"
          >
            <b>{study ? `${study.remainingDays} 天` : '未设置'}</b>
            <span>
              {study
                ? `距预计毕业 · 第 ${study.currentYear} 学年 (${study.percent}%)`
                : '点击设置入学日期与培养年限'}
            </span>
          </div>
        </div>

        {/* Compact Academic Timeline Strip */}
        <div className="rx-merged-tl-card">
          <div className="rx-merged-tl-head">
            <span className="rx-merged-tl-title">
              <Icon name="graduation" size={15} />
              <span>
                {study
                  ? `培养周期 · ${study.currentYear ? `第 ${study.currentYear} 学年` : '即将入学'} · ${data.programYears} 年制（已过 ${Math.min(study.elapsedMonths, study.totalMonths)}/${study.totalMonths} 个月）`
                  : '培养周期 · 尚未填写入学日期与学制'}
              </span>
            </span>
            <IconButton
              size="sm"
              icon="sliders"
              label="编辑培养信息"
              onClick={() => setLocalSettings(true)}
            />
          </div>
          {study ? (
            <div className="rx-tl rx-tl--compact">
              <div className="rx-tl-now" style={{ left: `${Math.min(92, Math.max(8, study.percent))}%` }}>
                {study.percent >= 100 ? '已到预计毕业时间' : `今天 · 剩余 ${study.remainingDays} 天`}
              </div>
              <div className="rx-tl-track" role="progressbar" aria-label="培养周期进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={study.percent}>
                <i style={{ width: `${study.percent}%` }} />
              </div>
              <div className="rx-tl-ticks">
                <span>{formatYM(study.start)} 入学</span>
                <span>第 {Math.max(1, Math.min(Math.ceil(data.programYears), 2))} 学年</span>
                <span>第 {Math.max(2, Math.min(Math.ceil(data.programYears), 3))} 学年</span>
                <span>{formatYM(study.finish)} 预计毕业</span>
              </div>
            </div>
          ) : null}
        </div>

        {/* Section 1: Daily Research Tasks */}
        <div className="rx-desk-hd">
          <h4>研究任务</h4>
          <small className="tabular-nums">{active.length} 项待办</small>
          <span className="rx-spacer" />
          <Segmented
            ariaLabel="任务筛选"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'active', label: '全部待办' },
              { value: 'today', label: '今天与逾期' },
              { value: 'week', label: '未来 7 天' },
              { value: 'done', label: '已完成' },
            ]}
          />
        </div>

        <form className="rx-quick" onSubmit={event => { event.preventDefault(); addTodo(); }}>
          <div className="rx-quick-input">
            <Icon name="plus" size={15} />
            <input
              id="rw-task-input"
              aria-label="新任务内容"
              placeholder="下一步，想推进什么研究？"
              value={title}
              onChange={event => setTitle(event.target.value)}
            />
          </div>
          <RxSelect
            aria-label="新任务优先级"
            className="rx-quick-select"
            value={priority}
            onChange={event => setPriority(event.target.value as Todo['priority'])}
          >
            {Object.entries(priorityLabels).map(([value, label]) => (
              <option key={value} value={value}>优先级 · {label}</option>
            ))}
          </RxSelect>
          <input
            type="date"
            aria-label="新任务截止日期"
            className="rx-quick-date"
            value={due}
            onChange={event => setDue(event.target.value)}
          />
          <Button type="submit" variant="primary" disabled={!title.trim()}>
            添加
          </Button>
        </form>

        {visible.length > 0 ? (
          <div className="rx-task-list">
            {visible.map(todo => (
              <div key={todo.id} className={`rx-task${todo.done ? ' done' : ''}`}>
                <button
                  type="button"
                  className={`rw-cb${todo.done ? ' on' : ''}`}
                  aria-label={todo.done ? `恢复任务：${todo.title}` : `完成任务：${todo.title}`}
                  aria-pressed={todo.done}
                  onClick={() => toggleTodo(todo.id)}
                >
                  {todo.done ? <Icon name="check" size={12} /> : null}
                </button>
                <div>
                  <button type="button" className="rx-task-title" onClick={() => setEditing({ ...todo })}>
                    {todo.title}
                  </button>
                  <div className="rx-task-tm">
                    <span className={`rx-pri ${todo.priority}`}>
                      {todo.priority === 'high' ? '高' : todo.priority === 'medium' ? '中' : '低'}
                    </span>
                    {todo.done && todo.completedAt ? (
                      <span>{todo.completedAt.slice(5, 10).replace('-', ' 月 ')} 日完成</span>
                    ) : (
                      <DueLabel due={todo.due} day={day} />
                    )}
                    {todo.notes ? <span>有备注</span> : null}
                  </div>
                </div>
                {!todo.done ? (
                  <div className="flex items-center gap-1 rx-task-go">
                    <IconButton
                      size="sm"
                      icon="sparkles"
                      label={`让灵枢协助推进任务：${todo.title}`}
                      title="交给灵枢拆解子步骤或开启番茄钟"
                      onClick={() =>
                        askLingshuFromWorkbench(
                          `请帮我拆解并推进这项研究待办：「${todo.title}」（ID: ${todo.id}${todo.due ? `，截止 ${todo.due}` : ''}${todo.notes ? `，备注：${todo.notes}` : ''}），给出可落地的执行子步骤，或直接调用 workbench_manage(action="start_focus", todoId="${todo.id}", minutes=25) 为我开启专注计时。`,
                        )
                      }
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={Boolean(session)}
                      title={session ? '专注计时进行中' : '以此任务开始专注'}
                      onClick={() => startFocusOnTodo(todo)}
                    >
                      <Icon name="timer" size={13} />
                      <span>专注</span>
                    </Button>
                  </div>
                ) : <span />}
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            icon={filter === 'done' ? 'check' : 'list'}
            title={filter === 'done' ? '还没有已完成的任务' : filter === 'active' ? '从一个小而明确的任务开始' : '该时间范围内没有待办'}
            description={filter === 'active' ? '例如：读完一篇论文，或整理今天的实验结果。' : '切换上方筛选条件查看全部任务。'}
          />
        )}

        {/* Section 2: Merged Academic Requirements & Paper Pipeline */}
        <section className="rx-merged-academic-sec" aria-label="学业要求与论文成果">
          <div className="rx-ac-grid">
            {/* Left: Graduation Requirements */}
            <div>
              <div className="rx-desk-hd">
                <h4 style={{ fontSize: 14 }}>毕业要求</h4>
                <small className="tabular-nums">
                  {data.requirementItems.length} 项 · {data.requirementItems.length - doneRequirements} 待完成
                </small>
                <span className="rx-spacer" />
                <IconButton
                  size="sm"
                  icon="plus"
                  label="添加毕业要求"
                  active={reqComposerOpen}
                  onClick={() => setReqComposerOpen(v => !v)}
                />
              </div>

              {reqComposerOpen ? (
                <form
                  className="rx-quick"
                  onSubmit={event => {
                    event.preventDefault();
                    if (!requirementTitle.trim()) return;
                    const requirement = { id: newId(), title: requirementTitle.trim(), due: requirementDue, done: false };
                    setData(current => ({ ...current, requirementItems: [...current.requirementItems, requirement] }));
                    setRequirementTitle('');
                    setRequirementDue('');
                    setReqComposerOpen(false);
                  }}
                >
                  <div className="rx-quick-input" style={{ height: 34 }}>
                    <input
                      autoFocus
                      aria-label="新的毕业要求"
                      placeholder="例如：开题报告、修满学分"
                      value={requirementTitle}
                      onChange={event => setRequirementTitle(event.target.value)}
                    />
                  </div>
                  <input
                    type="date"
                    aria-label="毕业要求截止日期"
                    className="rx-quick-date"
                    style={{ height: 34 }}
                    value={requirementDue}
                    onChange={event => setRequirementDue(event.target.value)}
                  />
                  <Button type="submit" variant="primary" size="sm" disabled={!requirementTitle.trim()}>
                    保存
                  </Button>
                </form>
              ) : null}

              {pendingRequirements.length > 0 ? (
                <div>
                  {pendingRequirements.map(item => {
                    const itemOverdue = !item.done && item.due && item.due < day;
                    return (
                      <div key={item.id} className={`rx-req${item.done ? ' done' : ''}`}>
                        <button
                          type="button"
                          className={`rw-cb${item.done ? ' on' : ''}`}
                          aria-pressed={item.done}
                          aria-label={`${item.done ? '恢复' : '完成'}要求：${item.title}`}
                          onClick={() => setData(current => ({
                            ...current,
                            requirementItems: current.requirementItems.map(value => value.id === item.id ? { ...value, done: !value.done } : value),
                          }))}
                        >
                          {item.done ? <Icon name="check" size={12} /> : null}
                        </button>
                        <button
                          type="button"
                          className="rx-req-title"
                          onClick={() => setEditingRequirement({ ...item })}
                        >
                          {item.title}
                        </button>
                        <small className={itemOverdue ? 'od' : ''}>
                          {item.done
                            ? '已完成'
                            : itemOverdue
                              ? `逾期 ${-dayDistance(day, item.due)} 天`
                              : item.due
                                ? `${item.due.slice(0, 7).replace('-', '.')} 截止`
                                : '待完成'}
                        </small>
                        {!item.done ? (
                          <IconButton
                            size="sm"
                            icon="sparkles"
                            label={`让灵枢规划培养要求：${item.title}`}
                            title="交给灵枢拆解考核准备任务"
                            onClick={() =>
                              askLingshuFromWorkbench(
                                `请围绕我的毕业培养环节「${item.title}」（ID: ${item.id}${item.due ? `，截止日期 ${item.due}` : ''}）帮我规划阶段准备清单，并调用 workbench_manage(action="add_todo") 将关键准备步骤排入研究待办。`,
                              )
                            }
                          />
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[12px] text-ink-faint m-0 py-3">
                  把学分、资格考试、开题、中期考核与答辩放进清单；点击右上角「+」即可添加。
                </p>
              )}
            </div>

            {/* Right: Papers & Output */}
            <div>
              <div className="rx-desk-hd">
                <h4 style={{ fontSize: 14 }}>论文与成果</h4>
                <small className="tabular-nums">
                  {data.publicationTarget > 0
                    ? remainingTarget === 0
                      ? `目标 ${data.publicationTarget} 篇 · 已达成`
                      : `目标 ${data.publicationTarget} 篇 · 差 ${remainingTarget} 篇`
                    : `共 ${data.papers.length} 篇`}
                </small>
                <span className="rx-spacer" />
                <IconButton
                  size="sm"
                  icon="plus"
                  label="记录新论文"
                  onClick={newPaper}
                />
              </div>

              <div className="rx-funnel" role="group" aria-label="论文阶段筛选">
                {(Object.keys(paperStatuses) as PaperStatus[]).map(status => {
                  const count = data.papers.filter(item => item.status === status).length;
                  const pressed = paperFilter === status;
                  return (
                    <button
                      key={status}
                      type="button"
                      aria-pressed={pressed}
                      onClick={() => setPaperFilter(value => value === status ? 'all' : status)}
                    >
                      <b>{count}</b>
                      <span>{paperStatuses[status]}</span>
                    </button>
                  );
                })}
              </div>

              {papers.length > 0 ? (
                <table className="rx-tbl">
                  <thead>
                    <tr>
                      <th>论文 / 发表来源</th>
                      <th>角色</th>
                      <th className="r">年份</th>
                      <th style={{ width: 64 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {papers.map(item => (
                      <tr key={item.id}>
                        <td>
                          <button
                            type="button"
                            onClick={() => setPaper({ ...item })}
                            className="text-left font-medium text-ink hover:text-accent bg-transparent border-0 p-0 cursor-pointer"
                          >
                            {item.title}
                          </button>
                          <div className="text-[12px] text-ink-faint">
                            {item.venue || '未填发表来源'} · {paperStatuses[item.status]}
                          </div>
                        </td>
                        <td>{item.role || '—'}</td>
                        <td className="r">{item.year || '—'}</td>
                        <td>
                          <div className="flex items-center justify-end gap-1">
                            <IconButton
                              size="sm"
                              icon="sparkles"
                              label={`让灵枢跟进论文：${item.title}`}
                              title="交给灵枢检索审稿邮件或规划投稿进度"
                              onClick={() =>
                                askLingshuFromWorkbench(
                                  `请帮我跟进论文《${item.title}》（ID: ${item.id}，目标会议/期刊：${item.venue || '待定'}，当前阶段：${paperStatuses[item.status]}），检查邮箱中是否有相关审稿意见或录用动态，并结合 LaTeX 项目与待办给出下一步推进建议。`,
                                )
                              }
                            />
                            <IconButton size="sm" icon="pen" label={`编辑论文：${item.title}`} onClick={() => setPaper({ ...item })} />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="text-[12px] text-ink-faint m-0 py-3">
                  {paperFilter === 'all' ? '点击右上角「+」记录论文，追踪撰写到发表全流程。' : '该阶段下暂无记录。'}
                </p>
              )}
              {data.publicationBaseline > 0 ? (
                <p className="text-[12px] text-ink-faint mt-2 mb-0">
                  另有 {data.publicationBaseline} 篇历史发表计入毕业目标。
                </p>
              ) : null}
            </div>
          </div>
        </section>

        {/* Continue Reading Strip */}
        <div className="rx-reading-strip">
          <div className="rx-desk-hd" style={{ marginBottom: 8 }}>
            <h4 style={{ fontSize: 14 }}>继续阅读</h4>
            <span className="rx-spacer" />
            <Button variant="ghost" size="sm" onClick={onOpenLibrary}>
              前往书库 <Icon name="right" size={13} />
            </Button>
          </div>
          {recent.length > 0 ? (
            <div className="rx-reading-list">
              {recent.map((doc, idx) => (
                <button
                  key={doc.id}
                  type="button"
                  className="rx-reading-pill"
                  onClick={() => onOpenDocument(doc.id)}
                >
                  <span>0{idx + 1}</span>
                  <div>
                    <strong>{doc.translatedTitle || doc.title}</strong>
                    <small>{[doc.authors[0], doc.year].filter(Boolean).join(' · ') || (doc.format?.toUpperCase() ?? 'PDF')}</small>
                  </div>
                  <Icon name="right" size={14} />
                </button>
              ))}
            </div>
          ) : (
            <p className="text-ink-faint text-[12px] m-0">从书库导入第一篇文献后，最近阅读将显示在这里。</p>
          )}
        </div>
      </div>

      <aside className="rx-desk-side" aria-label="专注与研究记录">
        <ResearchFocus
          data={data}
          setData={setData}
          now={now}
          selectedTodo={selectedTodo}
          onSelectTodo={setSelectedTodo}
        />

        <div>
          <div className="rx-desk-hd" style={{ marginBottom: 4 }}>
            <h4 style={{ fontSize: 14 }}>近 7 天专注</h4>
            <span className="rx-spacer" />
            <small className="tabular-nums">{weekMinutes} 分钟</small>
          </div>
          <div className="rx-week">
            {activity.map(item => (
              <div
                key={item.day}
                className={item.day === day ? 'today' : ''}
                title={`${item.day} · 专注 ${item.minutes} 分钟`}
              >
                <i style={{ height: `${Math.max(8, Math.round((item.minutes / maxWeekMinutes) * 100))}%` }} />
                <span>{item.day === day ? '今' : item.label}</span>
              </div>
            ))}
          </div>
        </div>

        <div>
          <div className="rx-desk-hd" style={{ marginBottom: 6 }}>
            <h4 style={{ fontSize: 14 }}>今日研究记录</h4>
            <small className="tabular-nums">{todayLogs.length} 条</small>
            <span className="rx-spacer" />
            <Button
              variant="ghost"
              size="sm"
              title="让灵枢汇总近 7 天专注时长、已完成待办、阅读文献与课题进展生成组会周报"
              onClick={() =>
                askLingshuFromWorkbench(
                  '请调用 workbench_manage(action="weekly_report") 为我生成近 7 天的组会汇报周报 Markdown。',
                )
              }
            >
              <Icon name="sparkles" size={13} />
              <span>灵枢周报</span>
            </Button>
          </div>
          {shownLogs.length > 0 ? (
            <div className="rx-log-list">
              {shownLogs.map(log => (
                <div key={log.id} className="rx-log">
                  <time>{log.day === day ? '今天' : log.day.slice(5)}</time>
                  <div>
                    <p>
                      <span className="kind">
                        {log.seconds != null || log.minutes > 0 ? `专注 ${logFocusLabel(log)}` : '日志'}
                      </span>
                      {log.text}
                    </p>
                  </div>
                  <IconButton
                    size="sm"
                    icon="trash"
                    label={`删除日志：${log.text}`}
                    className="rx-log-del"
                    onClick={() => setData(current => ({ ...current, logs: current.logs.filter(item => item.id !== log.id) }))}
                  />
                </div>
              ))}
            </div>
          ) : (
            <p className="text-ink-faint text-[12px] m-0">完成专注后会自动记录，或在下方快速写下一条。</p>
          )}
          {logs.length > 5 && (
            <Button variant="ghost" size="sm" onClick={() => setAllLogs(v => !v)} style={{ marginTop: 4 }}>
              {allLogs ? '收起记录' : `查看全部 ${logs.length} 条记录`}
            </Button>
          )}
          <form
            className="rx-quick"
            style={{ marginTop: 10, marginBottom: 0 }}
            onSubmit={event => { event.preventDefault(); addLog(); }}
          >
            <div className="rx-quick-input" style={{ flex: '1 1 160px', height: 32 }}>
              <input
                aria-label="研究日志内容"
                placeholder="今天验证了什么？下一步做什么？"
                value={logDraft}
                onChange={event => setLogDraft(event.target.value)}
              />
            </div>
            <Button type="submit" variant="secondary" size="sm" disabled={!logDraft.trim() || !logDay}>
              记录
            </Button>
          </form>
        </div>
      </aside>

      {editing ? (
        <AppDialog open onClose={() => setEditing(null)} className="rw-dialog" aria-labelledby="rw-edit-task-title">
          <form onSubmit={event => {
            event.preventDefault();
            if (!editing.title.trim()) return;
            setData(current => ({
              ...current,
              todos: current.todos.map(todo => todo.id === editing.id ? { ...editing, title: editing.title.trim() } : todo),
            }));
            setEditing(null);
          }}>
            <header>
              <div>
                <h2 id="rw-edit-task-title">编辑研究任务</h2>
              </div>
              <IconButton size="sm" icon="x" label="关闭任务编辑" onClick={() => setEditing(null)} />
            </header>
            <label>
              任务内容
              <input autoFocus required value={editing.title} onChange={event => setEditing({ ...editing, title: event.target.value })} />
            </label>
            <div className="rw-form-columns">
              <label>
                优先级
                <RxSelect value={editing.priority} onChange={event => setEditing({ ...editing, priority: event.target.value as Todo['priority'] })}>
                  {Object.entries(priorityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </RxSelect>
              </label>
              <label>
                截止日期
                <input type="date" value={editing.due} onChange={event => setEditing({ ...editing, due: event.target.value })} />
              </label>
            </div>
            <label>
              研究备注
              <textarea rows={4} placeholder="记录完成标准、实验思路或相关线索" value={editing.notes ?? ''} onChange={event => setEditing({ ...editing, notes: event.target.value })} />
            </label>
            <footer>
              <Button
                variant="danger"
                size="sm"
                className="rw-danger"
                onClick={() => { setData(current => ({ ...current, todos: current.todos.filter(todo => todo.id !== editing.id) })); setEditing(null); }}
              >
                删除任务
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>取消</Button>
              <Button type="submit" variant="primary" size="sm">保存修改</Button>
            </footer>
          </form>
        </AppDialog>
      ) : null}

      {(settingsOpen || localSettings) ? (
        <DegreeSettings
          data={data}
          onSave={values => setData(current => ({ ...current, ...values }))}
          onClose={() => { setLocalSettings(false); onCloseSettings?.(); }}
        />
      ) : null}

      {paper ? (
        <AppDialog open onClose={() => setPaper(null)} className="rw-dialog" aria-labelledby="rw-paper-title">
          <form onSubmit={event => {
            event.preventDefault();
            if (!paper.title.trim()) return;
            const saved = { ...paper, title: paper.title.trim() };
            setData(current => ({
              ...current,
              papers: current.papers.some(item => item.id === saved.id)
                ? current.papers.map(item => item.id === saved.id ? saved : item)
                : [saved, ...current.papers],
            }));
            setPaper(null);
          }}>
            <header>
              <div>
                <h2 id="rw-paper-title">{data.papers.some(item => item.id === paper.id) ? '编辑论文记录' : '记录一篇论文'}</h2>
              </div>
              <IconButton size="sm" icon="x" label="关闭论文记录" onClick={() => setPaper(null)} />
            </header>
            <label>
              论文标题
              <input autoFocus required placeholder="论文的完整标题" value={paper.title} onChange={event => setPaper({ ...paper, title: event.target.value })} />
            </label>
            <label>
              期刊 / 会议
              <input placeholder="例如：MICCAI、Nature Methods" value={paper.venue} onChange={event => setPaper({ ...paper, venue: event.target.value })} />
            </label>
            <div className="rw-form-columns">
              <label>
                年份
                <input type="number" min="1900" max="2200" value={paper.year} onChange={event => setPaper({ ...paper, year: event.target.value })} />
              </label>
              <label>
                作者角色
                <input placeholder="例如：一作、共一、共同作者" value={paper.role} onChange={event => setPaper({ ...paper, role: event.target.value })} />
              </label>
            </div>
            <label>
              当前阶段
              <RxSelect value={paper.status} onChange={event => setPaper({ ...paper, status: event.target.value as PaperStatus })}>
                {Object.entries(paperStatuses).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
              </RxSelect>
            </label>
            <footer>
              {data.papers.some(item => item.id === paper.id) ? (
                <Button
                  variant="danger"
                  size="sm"
                  className="rw-danger"
                  onClick={() => { setData(current => ({ ...current, papers: current.papers.filter(item => item.id !== paper.id) })); setPaper(null); }}
                >
                  删除记录
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" onClick={() => setPaper(null)}>取消</Button>
              <Button type="submit" variant="primary" size="sm">保存记录</Button>
            </footer>
          </form>
        </AppDialog>
      ) : null}

      {editingRequirement ? (
        <AppDialog open onClose={() => setEditingRequirement(null)} className="rw-dialog" aria-labelledby="rw-requirement-title">
          <form onSubmit={event => {
            event.preventDefault();
            if (!editingRequirement.title.trim()) return;
            setData(current => ({
              ...current,
              requirementItems: current.requirementItems.map(item => item.id === editingRequirement.id ? { ...editingRequirement, title: editingRequirement.title.trim() } : item),
            }));
            setEditingRequirement(null);
          }}>
            <header>
              <h2 id="rw-requirement-title">编辑毕业要求</h2>
              <IconButton size="sm" icon="x" label="关闭毕业要求编辑" onClick={() => setEditingRequirement(null)} />
            </header>
            <label>
              要求内容
              <input autoFocus required value={editingRequirement.title} onChange={event => setEditingRequirement({ ...editingRequirement, title: event.target.value })} />
            </label>
            <label>
              截止日期
              <input type="date" value={editingRequirement.due} onChange={event => setEditingRequirement({ ...editingRequirement, due: event.target.value })} />
            </label>
            <footer>
              <Button
                variant="danger"
                size="sm"
                className="rw-danger"
                onClick={() => { setData(current => ({ ...current, requirementItems: current.requirementItems.filter(item => item.id !== editingRequirement.id) })); setEditingRequirement(null); }}
              >
                删除要求
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setEditingRequirement(null)}>取消</Button>
              <Button type="submit" variant="primary" size="sm">保存修改</Button>
            </footer>
          </form>
        </AppDialog>
      ) : null}
    </div>
  );
}
