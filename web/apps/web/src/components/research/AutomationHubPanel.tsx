import { useEffect, useState } from 'react';
import { api } from '../../api/client';

/**
 * Feature #12: 离线/本地大模型模式（Ollama / llama.cpp / LM Studio 深度探测与一键切换）
 */
export function OfflineModelPanel({ compact = false }: { compact?: boolean }) {
  const [cfg, setCfg] = useState({ enabled: false, engine: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: '', allowCloudFallback: false });
  const [probing, setProbing] = useState(false);
  const [engines, setEngines] = useState<Array<{ id: string; label: string; baseUrl: string; online: boolean; modelCount: number; models: Array<{ id: string; engine: string; baseUrl: string; sizeGb: number; quantization: string; parameterSize: string }> }>>([]);
  const [allModels, setAllModels] = useState<Array<{ id: string; engine: string; baseUrl: string; sizeGb: number; quantization: string; parameterSize: string }>>([]);
  const [notice, setNotice] = useState('');

  const refresh = async () => {
    setProbing(true);
    try {
      const [cur, probe] = await Promise.all([api.offlineModeGet(), api.localModelsProbe()]);
      setCfg(cur);
      setEngines(probe.engines || []);
      setAllModels(probe.models || []);
      const firstModel = probe.models?.[0];
      if (!cur.model && firstModel) {
        setCfg((prev) => ({ ...prev, model: firstModel.id, engine: firstModel.engine, baseUrl: firstModel.baseUrl }));
      }
    } catch {
      /* ignore */
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const saveCfg = async (next: typeof cfg) => {
    setCfg(next);
    setNotice('');
    try {
      await api.offlineModePut(next);
      setNotice(next.enabled ? `已开启纯本地离线模式（${next.model || '请选择模型'}），所有 AI 请求不出本机` : '已切回云端/默认模型模式');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="rx-sp-card rx-sp-section" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div>
          <strong style={{ fontSize: compact ? 13 : 14 }}>纯本地离线模型模式（Ollama / llama.cpp）</strong>
          <div style={{ fontSize: 12, opacity: 0.7 }}>
            {cfg.enabled ? '● 离线隐私保护中 · 所有翻译/问答/摘要仅访问 127.0.0.1' : '断网、高铁或涉密论文场景下可一键切到本机模型'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button type="button" className="rx-sp-btn" onClick={() => void refresh()} disabled={probing}>
            {probing ? '探测中…' : '重新探测本机模型'}
          </button>
          <button
            type="button"
            className={`rx-sp-btn${cfg.enabled ? ' is-primary' : ''}`}
            onClick={() => void saveCfg({ ...cfg, enabled: !cfg.enabled })}
          >
            {cfg.enabled ? '已开启本地离线' : '一键开启离线模式'}
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {engines.map((eng) => (
          <span key={eng.id} className="rx-sp-chip">
            {eng.online ? '●' : '○'} {eng.label} ({eng.online ? `${eng.modelCount} 模型` : '未运行'})
          </span>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {allModels.length > 0 ? (
          <select
            className="rx-sp-input"
            style={{ flex: '1 1 220px' }}
            value={cfg.model}
            onChange={(e) => {
              const found = allModels.find((m) => m.id === e.target.value);
              const next = {
                ...cfg,
                model: e.target.value,
                engine: found?.engine || cfg.engine,
                baseUrl: found?.baseUrl || cfg.baseUrl,
              };
              void saveCfg(next);
            }}
          >
            {allModels.map((m) => (
              <option key={`${m.engine}:${m.id}`} value={m.id}>
                {m.id} [{m.engine}{m.sizeGb ? ` · ${m.sizeGb}GB` : ''}{m.quantization ? ` · ${m.quantization}` : ''}]
              </option>
            ))}
          </select>
        ) : (
          <input
            className="rx-sp-input"
            style={{ flex: '1 1 200px' }}
            value={cfg.model}
            onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
            placeholder="手动填写本地模型名（如 qwen2.5:7b）"
          />
        )}
        <input
          className="rx-sp-input"
          style={{ flex: '1 1 200px' }}
          value={cfg.baseUrl}
          onChange={(e) => setCfg({ ...cfg, baseUrl: e.target.value })}
          placeholder="http://127.0.0.1:11434/v1"
        />
        <button type="button" className="rx-sp-btn" onClick={() => void saveCfg(cfg)}>保存配置</button>
      </div>
      {notice ? <div style={{ fontSize: 12, opacity: 0.8 }}>{notice}</div> : null}
    </div>
  );
}

/**
 * Features #9, #10, #11, #12 集成研究自动化中心面板（挂载在科研工作台「自动化与周报」标签页）
 */
export function AutomationHubPanel({
  onOpenPresentationSlides,
}: {
  onOpenPresentationSlides?: (title: string, slides: Array<{ id: string; kind: string; title: string; subtitle?: string; bullets: string[] }>) => void;
}) {
  // #9 Weekly Report
  const [days, setDays] = useState(7);
  const [weeklyLoading, setWeeklyLoading] = useState(false);
  const [weekly, setWeekly] = useState<{
    title: string;
    markdown: string;
    slides: Array<{ id: string; kind: string; title: string; subtitle?: string; bullets: string[] }>;
    stats: { papers: number; annotations: number; experiments: number; completedTodos: number; activeTodos: number };
  } | null>(null);

  // #10 Automation Rules
  const [rules, setRules] = useState<Array<{
    id: string; name: string; enabled: boolean; trigger: 'on_import_pdf' | 'on_translate_done' | 'manual';
    matchKeywords: string[]; actions: string[]; targetShelf: string; description: string;
  }>>([]);
  const [logs, setLogs] = useState<Array<{ id: string; ruleName: string; documentTitle: string; detail: string; status: string; createdAt: string }>>([]);

  // #11 ICS & Webhooks
  const [icsUrl, setIcsUrl] = useState('');
  const [icsCopied, setIcsCopied] = useState(false);
  const [webhooks, setWebhooks] = useState<Array<{ id: string; name: string; kind: 'feishu' | 'wecom' | 'bark' | 'custom'; url: string; enabled: boolean; remindDays: number[] }>>([]);
  const [newHookName, setNewHookName] = useState('');
  const [newHookKind, setNewHookKind] = useState<'feishu' | 'wecom' | 'bark' | 'custom'>('feishu');
  const [newHookUrl, setNewHookUrl] = useState('');
  const [hookStatus, setHookStatus] = useState('');

  useEffect(() => {
    const loadAutomation = () => {
      void api.automationRulesGet().then((r) => {
        setRules(r.rules || []);
        setLogs(r.logs || []);
      }).catch(() => {});
      void api.webhooksGet().then((r) => {
        setWebhooks(r.webhooks || []);
        setIcsUrl(r.icsUrl || '');
      }).catch(() => {});
    };
    loadAutomation();
    const onAppAction = (ev: Event) => {
      const detail = (ev as CustomEvent<{ path?: string }>).detail;
      const p = detail?.path || '';
      if (p.startsWith('/automation') || p.startsWith('/notifications/webhooks')) {
        loadAutomation();
      }
    };
    window.addEventListener('readx:app-action', onAppAction);
    return () => window.removeEventListener('readx:app-action', onAppAction);
  }, []);

  const generateWeekly = async () => {
    setWeeklyLoading(true);
    try {
      const res = await api.workbenchWeeklyReport({ days, useAi: true });
      setWeekly(res);
    } finally {
      setWeeklyLoading(false);
    }
  };

  const toggleRule = async (id: string) => {
    const next = rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r));
    setRules(next);
    await api.automationRulesPut(next);
  };

  const addWebhook = async () => {
    if (!newHookUrl.trim()) return;
    const item = {
      id: `wh-${Date.now()}`,
      name: newHookName.trim() || `${newHookKind.toUpperCase()} 提醒`,
      kind: newHookKind,
      url: newHookUrl.trim(),
      enabled: true,
      remindDays: [7, 3, 1],
    };
    const next = [...webhooks, item];
    setWebhooks(next);
    setNewHookName('');
    setNewHookUrl('');
    await api.webhooksPut(next);
    setHookStatus('已添加 Webhook 通道');
  };

  const testWebhook = async (hook: (typeof webhooks)[number]) => {
    setHookStatus('正在发送测试推送…');
    try {
      const res = await api.webhooksTest(hook);
      setHookStatus(res.message || '测试推送成功');
    } catch (e) {
      setHookStatus(e instanceof Error ? e.message : String(e));
    }
  };

  const removeWebhook = async (id: string) => {
    const next = webhooks.filter((w) => w.id !== id);
    setWebhooks(next);
    await api.webhooksPut(next);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingBottom: 24 }}>
      {/* #9 组会周报 & 一键转 PPT */}
      <div className="rx-sp-card rx-sp-section" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <strong style={{ fontSize: 14.5 }}>组会周报 & 一键转汇报 PPT</strong>
            <div style={{ fontSize: 12, opacity: 0.7 }}>自动汇总阅读日历、高亮批注、Lab 实验与待办进展</div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <select className="rx-sp-input" style={{ width: 110 }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>最近 7 天</option>
              <option value={14}>最近 14 天</option>
              <option value={30}>最近 30 天</option>
            </select>
            <button type="button" className="rx-sp-btn is-primary" onClick={() => void generateWeekly()} disabled={weeklyLoading}>
              {weeklyLoading ? '汇总生成中…' : '生成本周组会周报'}
            </button>
          </div>
        </div>
        {weekly ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <span className="rx-sp-chip">文献 {weekly.stats.papers} 篇</span>
                <span className="rx-sp-chip">批注 {weekly.stats.annotations} 条</span>
                <span className="rx-sp-chip">实验 {weekly.stats.experiments} 次</span>
                <span className="rx-sp-chip">已完成待办 {weekly.stats.completedTodos} 项</span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="rx-sp-btn" onClick={() => void navigator.clipboard?.writeText(weekly.markdown)}>
                  复制周报 Markdown
                </button>
                {onOpenPresentationSlides ? (
                  <button
                    type="button"
                    className="rx-sp-btn is-primary"
                    onClick={() => onOpenPresentationSlides(weekly.title, weekly.slides)}
                  >
                    一键灌入 PPT 工作台 ({weekly.slides.length} 页)
                  </button>
                ) : null}
              </div>
            </div>
            <textarea className="rx-sp-textarea" style={{ minHeight: 200 }} value={weekly.markdown} onChange={(e) => setWeekly({ ...weekly, markdown: e.target.value })} />
          </div>
        ) : null}
      </div>

      {/* #10 入库即触发自动化规则 */}
      <div className="rx-sp-card rx-sp-section" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div>
          <strong style={{ fontSize: 14.5 }}>“入库即触发”自动化流水线规则</strong>
          <div style={{ fontSize: 12, opacity: 0.7 }}>导入 PDF 或翻译完成时自动分类书架、生成记忆卡、触发推送</div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {rules.map((r) => (
            <div key={r.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 12px', borderRadius: 10, border: '1px solid var(--border, rgba(17,17,19,0.1))' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>{r.name}</strong>
                  <span className="rx-sp-chip">{r.trigger === 'on_import_pdf' ? '导入 PDF 时' : r.trigger === 'on_translate_done' ? '翻译完成时' : '手动'}</span>
                </div>
                <div style={{ fontSize: 12, opacity: 0.72, marginTop: 2 }}>{r.description}</div>
              </div>
              <button type="button" className={`rx-sp-btn${r.enabled ? ' is-primary' : ''}`} onClick={() => void toggleRule(r.id)}>
                {r.enabled ? '已启用' : '已关闭'}
              </button>
            </div>
          ))}
        </div>
        {logs.length > 0 ? (
          <div style={{ fontSize: 12, opacity: 0.8 }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>最近执行记录</div>
            {logs.slice(0, 5).map((l) => (
              <div key={l.id} style={{ padding: '2px 0' }}>
                [{l.status}] {l.ruleName} · 《{l.documentTitle}》 → {l.detail}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* #11 学术日程 .ics 订阅 & Webhook 推送 */}
      <div className="rx-sp-card rx-sp-section" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div>
          <strong style={{ fontSize: 14.5 }}>学术截稿 `.ics` 日历订阅 & 移动端推送</strong>
          <div style={{ fontSize: 12, opacity: 0.7 }}>同步全部 18+ 顶会截稿日期与学业待办到 Apple Calendar / Outlook / 飞书 / 企业微信 / Bark</div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input className="rx-sp-input" style={{ flex: '1 1 320px' }} readOnly value={icsUrl} />
          <button
            type="button"
            className="rx-sp-btn is-primary"
            onClick={() => {
              void navigator.clipboard?.writeText(icsUrl);
              setIcsCopied(true);
              window.setTimeout(() => setIcsCopied(false), 1600);
            }}
          >
            {icsCopied ? '✓ 已复制订阅地址' : '复制 .ics 订阅地址'}
          </button>
          {icsUrl ? (
            <a href={icsUrl} download="readx-academic.ics" className="rx-sp-btn" style={{ textDecoration: 'none' }}>
              下载 .ics 文件
            </a>
          ) : null}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select className="rx-sp-input" style={{ width: 130 }} value={newHookKind} onChange={(e) => setNewHookKind(e.target.value as 'feishu' | 'wecom' | 'bark' | 'custom')}>
            <option value="feishu">飞书机器人</option>
            <option value="wecom">企业微信</option>
            <option value="bark">Bark (iOS)</option>
            <option value="custom">自定义 Webhook</option>
          </select>
          <input className="rx-sp-input" style={{ width: 150 }} value={newHookName} onChange={(e) => setNewHookName(e.target.value)} placeholder="通道名称" />
          <input className="rx-sp-input" style={{ flex: '1 1 240px' }} value={newHookUrl} onChange={(e) => setNewHookUrl(e.target.value)} placeholder="Webhook URL" />
          <button type="button" className="rx-sp-btn is-primary" onClick={() => void addWebhook()}>添加通道</button>
        </div>

        {hookStatus ? <div style={{ fontSize: 12, opacity: 0.85 }}>{hookStatus}</div> : null}

        {webhooks.map((w) => (
          <div key={w.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', borderRadius: 9, border: '1px solid var(--border, rgba(17,17,19,0.1))', fontSize: 12.5 }}>
            <div style={{ minWidth: 0 }}>
              <strong>{w.name}</strong> <span className="rx-sp-chip">{w.kind}</span>
              <div style={{ opacity: 0.68, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 420 }}>{w.url}</div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="rx-sp-btn" onClick={() => void testWebhook(w)}>测试推送</button>
              <button type="button" className="rx-sp-btn" onClick={() => void removeWebhook(w.id)}>删除</button>
            </div>
          </div>
        ))}
      </div>

      {/* #12 离线/本地大模型模式 */}
      <OfflineModelPanel />
    </div>
  );
}
