import { useEffect, useState } from 'react';
import type {
  AutoResearchBackendInfo,
  BotConfigState,
  BotMemoryBundle,
  BotRole,
  BotRouteConfig,
} from '@cbct/shared';
import { api } from '../../../api/client';
import { RxSelect } from '../../ui/Primitives';
import { BOT_META, BOT_ROLES_ORDER } from './types';

interface LabBotsTabProps {
  selectedRole: BotRole;
  onSelectRole: (role: BotRole) => void;
  botsConfig: BotConfigState | null;
  backends: AutoResearchBackendInfo[];
  onConfigUpdated: (next: BotConfigState) => void;
  projectId?: string;
}

const FAMILY_OPTIONS = [
  { value: '', label: '自动识别' },
  { value: 'openai', label: 'OpenAI 家族' },
  { value: 'anthropic', label: 'Anthropic 家族' },
  { value: 'google', label: 'Google Gemini 家族' },
  { value: 'deepseek', label: 'DeepSeek 家族' },
  { value: 'qwen', label: '通义千问家族' },
  { value: 'glm', label: '智谱 GLM 家族' },
  { value: 'kimi', label: '月之暗面 Kimi 家族' },
  { value: 'local', label: '本地私有模型' },
];

export function LabBotsTab({
  selectedRole,
  onSelectRole,
  botsConfig,
  backends,
  onConfigUpdated,
  projectId,
}: LabBotsTabProps) {
  const [bundle, setBundle] = useState<BotMemoryBundle | null>(null);
  const [memoryDraft, setMemoryDraft] = useState('');
  const [loadingMem, setLoadingMem] = useState(false);
  const [savingMem, setSavingMem] = useState(false);
  const [savingRoute, setSavingRoute] = useState(false);
  const [updatingMemoryId, setUpdatingMemoryId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [routesDraft, setRoutesDraft] = useState<Record<string, BotRouteConfig>>({});

  useEffect(() => {
    if (botsConfig?.routes) {
      setRoutesDraft(botsConfig.routes);
    }
  }, [botsConfig]);

  useEffect(() => {
    const ac = new AbortController();
    setLoadingMem(true);
    api
      .labBotMemory(selectedRole, ac.signal)
      .then((res) => {
        setBundle(res);
        setMemoryDraft(res.markdown || '');
      })
      .catch(() => {
        if (!ac.signal.aborted) setBundle(null);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoadingMem(false);
      });
    return () => ac.abort();
  }, [selectedRole]);

  const meta = BOT_META[selectedRole] || BOT_META.chief;
  const perm = botsConfig?.permissions?.find((p) => p.role === selectedRole);
  const currentRoute: BotRouteConfig = routesDraft[selectedRole] || {
    role: selectedRole,
    backend: selectedRole === 'runner' ? 'none' : 'http-api',
    provider: '',
    model: '',
    modelFamily: '',
  };

  const updateRouteField = (patch: Partial<BotRouteConfig>) => {
    setRoutesDraft((prev) => ({
      ...prev,
      [selectedRole]: {
        ...currentRoute,
        ...patch,
        role: selectedRole,
      },
    }));
  };

  const handleSaveRoute = async () => {
    setSavingRoute(true);
    setNotice(null);
    try {
      const updated = await api.labSaveBotsConfig(routesDraft, projectId);
      onConfigUpdated(updated);
      setNotice(projectId ? '助手模型路由已保存并同步到当前课题' : '助手模型路由已保存');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '保存模型配置失败');
    } finally {
      setSavingRoute(false);
    }
  };

  const reloadBundle = async () => {
    const updated = await api.labBotMemory(selectedRole);
    setBundle(updated);
    return updated;
  };

  const handleToggleNegative = async (entryId: string, enabled: boolean) => {
    setUpdatingMemoryId(entryId);
    setNotice(null);
    try {
      await api.labUpdateBotMemoryEntry(entryId, { enabled });
      await reloadBundle();
      setNotice(enabled ? '已重新启用该条负结果记录' : '已禁用该条负结果记录（不再注入后续立项）');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '更新负结果记录失败');
    } finally {
      setUpdatingMemoryId(null);
    }
  };

  const handleDeleteNegative = async (entryId: string) => {
    setUpdatingMemoryId(entryId);
    setNotice(null);
    try {
      await api.labUpdateBotMemoryEntry(entryId, { delete: true });
      await reloadBundle();
      setNotice('已永久删除该条负结果记录');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '删除负结果记录失败');
    } finally {
      setUpdatingMemoryId(null);
    }
  };

  const handleSaveMemory = async () => {
    setSavingMem(true);
    setNotice(null);
    try {
      const updated = await api.labSaveBotMemory(selectedRole, memoryDraft);
      setBundle(updated);
      setNotice(`${meta.shortName} 的专属经验已更新`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '保存记忆失败');
    } finally {
      setSavingMem(false);
    }
  };

  return (
    <div className="ar-drawer-panel ar-bots-panel">
      <div className="ar-bot-tabs" role="tablist" aria-label="选择科研助手">
        {BOT_ROLES_ORDER.map((role) => {
          const item = BOT_META[role];
          return (
            <button
              key={role}
              type="button"
              role="tab"
              aria-selected={selectedRole === role}
              className={`ar-bot-tab ${selectedRole === role ? 'is-active' : ''}`}
              onClick={() => onSelectRole(role)}
            >
              <span className="ar-bot-dot" style={{ background: item.accentVar }} />
              <span>{item.shortName}</span>
            </button>
          );
        })}
      </div>

      {botsConfig && !botsConfig.crossFamilyOk && (
        <div className="ar-warn-banner">
          <strong>跨模型家族提醒：</strong>
          {botsConfig.crossFamilyWarning || '方案架构（Architect）与对抗审稿（Critic）当前处于同一模型家族，建议为对抗审稿指定不同厂商模型以防盲区共振。'}
        </div>
      )}

      {notice && <div className="ar-inline-notice">{notice}</div>}

      <div className="ar-bots-scroll">
        <section className="ar-subcard">
          <div className="ar-subcard-head">
            <strong>{meta.displayName} · 物理权限边界</strong>
            <span className="ar-pill is-neutral">
              {meta.zeroToken ? '零模型消耗' : perm?.canWriteCode ? '唯一写码' : perm?.canVeto ? '一票否决权' : '只读受控'}
            </span>
          </div>
          <p className="ar-muted">{perm?.summary || meta.tagline}</p>
          <div className="ar-perm-grid">
            <div>
              <span className="ar-perm-label">允许能力</span>
              <div className="ar-perm-value">
                {perm?.allowedTools?.length ? perm.allowedTools.join(' · ') : meta.permissionSummary}
              </div>
            </div>
            <div>
              <span className="ar-perm-label">硬性禁区</span>
              <div className="ar-perm-value">{perm?.forbiddenZone || '严格遵循角色边界'}</div>
            </div>
          </div>
        </section>

        <section className="ar-subcard">
          <div className="ar-subcard-head">
            <strong>模型与执行通道</strong>
            {selectedRole !== 'runner' && (
              <button
                type="button"
                className="ar-btn ar-btn-primary ar-btn-sm"
                disabled={savingRoute}
                onClick={() => void handleSaveRoute()}
              >
                {savingRoute ? '保存中…' : '保存路由'}
              </button>
            )}
          </div>
          {selectedRole === 'runner' ? (
            <p className="ar-muted">
              算力管家（Runner）由本机守护调度器零模型消耗运行，不绑定任何大语言模型 API，从物理层面杜绝编造或修改指标。
            </p>
          ) : (
            <div className="ar-route-form">
              <div className="ar-field">
                <label>执行通道</label>
                <RxSelect
                  className="ar-select"
                  value={currentRoute.backend || 'http-api'}
                  onChange={(e) => updateRouteField({ backend: e.target.value })}
                >
                  <option value="auto">自动路由（优先可用本地编程助手或模型 API）</option>
                  <option value="http-api">模型 API（复用 ReadX 已配置渠道）</option>
                  {backends
                    .filter((b) => b.kind === 'acp-cli')
                    .map((b) => (
                      <option key={b.id} value={b.id} disabled={!b.available}>
                        本机编程助手 · {b.name} {b.available ? '' : '（未检测到）'}
                      </option>
                    ))}
                </RxSelect>
              </div>
              <div className="ar-grid-2">
                <div className="ar-field">
                  <label>指定模型（留空跟随全局）</label>
                  <input
                    className="ar-input ar-mono"
                    value={currentRoute.model || ''}
                    onChange={(e) => updateRouteField({ model: e.target.value })}
                    placeholder="如 claude-sonnet-4-5 / gpt-4.1"
                  />
                </div>
                <div className="ar-field">
                  <label>模型家族（跨家族核验）</label>
                  <RxSelect
                    className="ar-select"
                    value={currentRoute.modelFamily || ''}
                    onChange={(e) => updateRouteField({ modelFamily: e.target.value })}
                  >
                    {FAMILY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </RxSelect>
                </div>
              </div>
              <div className="ar-grid-2">
                <div className="ar-field">
                  <label>独立接口地址（Base URL，可选）</label>
                  <input
                    className="ar-input ar-mono"
                    value={currentRoute.baseUrl || ''}
                    onChange={(e) => updateRouteField({ baseUrl: e.target.value })}
                    placeholder="留空则跟随全局设置"
                  />
                </div>
                <div className="ar-field">
                  <label>
                    独立 API Key（可选
                    {currentRoute.clearApiKey
                      ? ' · 保存后清空'
                      : currentRoute.apiKeyMasked
                        ? ` · 已配置 ${currentRoute.apiKeyMasked}`
                        : ''}
                    ）
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="password"
                      className="ar-input ar-mono"
                      style={{ flex: 1, minWidth: 0 }}
                      value={currentRoute.apiKey || ''}
                      disabled={!!currentRoute.clearApiKey}
                      onChange={(e) => updateRouteField({ apiKey: e.target.value, clearApiKey: false })}
                      placeholder={currentRoute.apiKeyMasked ? '留空保持不变' : '留空则复用全局密钥'}
                    />
                    {(currentRoute.apiKeyMasked || currentRoute.clearApiKey) && (
                      <button
                        type="button"
                        className="ar-btn ar-btn-ghost ar-btn-sm"
                        onClick={() =>
                          updateRouteField(
                            currentRoute.clearApiKey ? { clearApiKey: false } : { apiKey: '', clearApiKey: true },
                          )
                        }
                      >
                        {currentRoute.clearApiKey ? '撤销' : '清空'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </section>

        <section className="ar-subcard">
          <div className="ar-subcard-head">
            <strong title={bundle?.memoryMdPath || ''}>专属经验记忆（MEMORY.md）</strong>
            <button
              type="button"
              className="ar-btn ar-btn-ghost ar-btn-sm"
              disabled={savingMem || loadingMem}
              onClick={() => void handleSaveMemory()}
            >
              {savingMem ? '写入中…' : '保存记忆'}
            </button>
          </div>
          <textarea
            className="ar-textarea ar-mono"
            rows={7}
            value={memoryDraft}
            onChange={(e) => setMemoryDraft(e.target.value)}
            placeholder={loadingMem ? '加载中…' : '记录该角色的长期规范、偏好与注意事项…'}
          />
        </section>

        <section className="ar-subcard">
          <div className="ar-subcard-head">
            <strong>全局踩坑与负结果账本</strong>
            <span className="ar-muted">
              {bundle?.negativeResults?.filter((n) => n.enabled !== false).length ?? 0} 条启用 / {bundle?.negativeResults?.length ?? 0} 条
            </span>
          </div>
          {!bundle?.negativeResults?.length ? (
            <p className="ar-muted">暂无历史失败或负结果记录；未来被审稿否决或实验退化的教训会自动沉淀至此，防止方案架构重复踩坑。</p>
          ) : (
            <ul className="ar-pitfall-list">
              {bundle.negativeResults.map((item) => {
                const enabled = item.enabled !== false;
                const busy = updatingMemoryId === item.id;
                return (
                  <li key={item.id} className={`ar-pitfall-item ${enabled ? '' : 'is-disabled'}`}>
                    <div className="ar-pitfall-head">
                      <strong>{item.title}</strong>
                      <div className="ar-pitfall-actions">
                        <button
                          type="button"
                          className="ar-link-btn"
                          disabled={busy}
                          onClick={() => void handleToggleNegative(item.id, !enabled)}
                        >
                          {enabled ? '禁用' : '启用'}
                        </button>
                        <button
                          type="button"
                          className="ar-link-btn ar-link-btn--danger"
                          disabled={busy}
                          onClick={() => void handleDeleteNegative(item.id)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                    <p>{item.content}</p>
                    {!enabled && <span className="ar-pill is-neutral">已禁用 · 不参与后续立项注入</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
