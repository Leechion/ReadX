import { useEffect, useState } from 'react';
import type {
  ResearchBot,
  DSChatKind,
  DSInstalledSkill,
  DSProviderModel,
  DSRosterSnapshot,
  DSTeamPrefs,
  DSUsageSummary,
} from '@cbct/shared';
import { BotMark } from './CharacterMark';
import { CharacterLookGrid } from './CreateModals';
import type { SettingsPageId } from './ResearchBotSidebar';
import { ACCENT_INKS, BUILT_IN_THEMES, INKS } from './tokens';
import { api } from '../../../api/client';
import { ProviderLogo } from '../../providerLogos';
import { ModelBrandIcon } from '../../ModelBrandIcon';
import { resolveModel, resolveProviderModel, type ModelCatalogEntry } from '../../../modelCatalog';
import {
  getCuratedBatchModelGroups,
  getEffectiveProviderModels,
  GroupedVendorModelPicker,
  hasUserCuratedModels,
} from './modelSelection';
import { DropdownPresence } from '../../ui/DropdownMotion';
import { RxSelect } from '../../ui/Primitives';
import { ModelSelect } from '../../ui/ModelSelect';
import { defaultEffortForLevels, modelRefEfforts, pickEffortForLevels } from './modelEfforts';
import {
  BOT_PERMISSION_OPTIONS,
  permissionDescForPreset,
  permissionLabelForPreset,
  permissionPresetForValue,
  permissionValueForPreset,
} from './permission-presets';
import {
  LabEffortSlider,
  LabStackedTags,
  LabTactileButton,
  LabThinkingOrb,
} from './leibox/LabLeiBoxKit';
import { ComputeNodesSettingsPanel } from './autoresearch-ui/GroupInceptionModal';
import { McpSettingsSection } from './McpSettingsSection';
import { GitHubSkillMarketPanel } from './GitHubSkillMarketPanel';

interface LabProviderPreset {
  id: string;
  name: string;
  kind: 'openai' | 'anthropic' | 'workbuddy' | 'magpie';
  baseUrl?: string;
  model?: string;
}

const LAB_PROVIDER_PRESETS: LabProviderPreset[] = [
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat, deepseek-reasoner' },
  { id: 'kimi', name: 'Kimi', kind: 'openai', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { id: 'qwen', name: '通义千问', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'glm', name: '智谱 GLM', kind: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus' },
  { id: 'siliconflow', name: '硅基流动', kind: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  { id: 'volcengine', name: '火山方舟', kind: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
  { id: 'qianfan', name: '百度千帆', kind: 'openai', baseUrl: 'https://qianfan.baidubce.com/v2', model: 'deepseek-r1' },
  { id: 'tokenhub', name: '腾讯 TokenHub', kind: 'openai', baseUrl: 'https://tokenhub.tencentmaas.com/v1', model: 'hy3' },
  { id: 'hunyuan', name: '腾讯混元', kind: 'openai', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-turbos-latest' },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o, gpt-4.1' },
  { id: 'gemini', name: 'Google Gemini', kind: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' },
  { id: 'xai', name: 'xAI / Grok', kind: 'openai', baseUrl: 'https://api.x.ai/v1', model: 'grok-4.7' },
  { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.1-8b-instant' },
  { id: 'mistral', name: 'Mistral AI', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-small-latest' },
  { id: 'deepinfra', name: 'DeepInfra', kind: 'openai', baseUrl: 'https://api.deepinfra.com/v1/openai', model: 'deepseek-ai/DeepSeek-V4.1-Flash' },
  { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'ollama', name: '本机 Ollama', kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { id: 'lmstudio', name: '本机 LM Studio', kind: 'openai', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'magpie', name: 'Magpie 本机网关', kind: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1', model: 'workbuddy/deepseek-v4.1-flash, workbuddy/hy4flash-free' },
  { id: 'workbuddy', name: 'WorkBuddy 国内版', kind: 'workbuddy', model: 'deepseek-v4.1-flash' },
  { id: 'custom', name: '自定义服务商', kind: 'openai' },
];

function inferLogoId(kind: string, baseUrl = ''): string {
  const norm = baseUrl.trim().replace(/\/+$/, '').toLowerCase();
  const matched = LAB_PROVIDER_PRESETS.find((p) => p.baseUrl && p.baseUrl.toLowerCase() === norm);
  if (matched) return matched.id;
  if (kind === 'workbuddy' || kind === 'anthropic' || kind === 'deepseek' || kind === 'openai' || kind === 'gemini' || kind === 'ollama' || kind === 'magpie') {
    return kind;
  }
  return 'custom';
}

const NAV_ITEMS: Array<{ id: SettingsPageId; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'general', label: '通用' },
  { id: 'appearance', label: '外观' },
  { id: 'skills', label: '科研 Skill' },
  { id: 'mcp', label: 'MCP 市场' },
  { id: 'models', label: '模型与服务商' },
  { id: 'compute', label: '算力服务器' },
  { id: 'bots', label: 'Bot 成员' },
  { id: 'groups', label: '群聊' },
  { id: 'schedules', label: '定时任务' },
  { id: 'secrets', label: '密钥管理' },
  { id: 'usage', label: '用量' },
  { id: 'about', label: '关于 ReadX Lab' },
];

export function SettingsConsole({
  snapshot,
  botsById,
  usageSummary,
  initialPage = 'overview',
  initialTargetId = '',
  onClose,
  onSavePrefs,
  onUpdateBotPermission,
  onOpenSearch,
  onSelectChat,
  onOpenMemoryModal,
  onSeedResearchTeam,
  onRefresh,
}: {
  snapshot: DSRosterSnapshot;
  botsById: Record<string, ResearchBot>;
  usageSummary: DSUsageSummary | null;
  initialPage?: SettingsPageId;
  initialTargetId?: string;
  onClose: () => void;
  onSavePrefs: (patch: Partial<DSTeamPrefs>) => Promise<void>;
  onUpdateBotPermission?: (botId: string, permissionPreset: string) => void | Promise<void>;
  onOpenSearch: () => void;
  onSelectChat: (kind: DSChatKind, id: string) => void;
  onOpenMemoryModal: (scope: 'team' | 'group' | 'bot', ownerId: string, title: string) => void;
  onSeedResearchTeam: () => void;
  onRefresh: () => void;
}) {
  const [page, setPage] = useState<SettingsPageId>(initialPage);
  const [editBotId, setEditBotId] = useState<string>(initialTargetId || snapshot.bots[0]?.id || 'chief');
  const [editGroupId, setEditGroupId] = useState<string>(initialTargetId || snapshot.groups[0]?.id || '');

  // Provider creation & ReadX sync state
  const [prvPresetId, setPrvPresetId] = useState('openai');
  const [prvName, setPrvName] = useState('OpenAI');
  const [prvKind, setPrvKind] = useState('openai');
  const [prvBaseUrl, setPrvBaseUrl] = useState<string>('https://api.openai.com/v1');
  const [prvKey, setPrvKey] = useState('');
  const [prvModelsText, setPrvModelsText] = useState('gpt-4o, gpt-4.1');
  const [prvTestStatus, setPrvTestStatus] = useState('');
  const [prvFetchedModels, setPrvFetchedModels] = useState<string[]>([]);
  const [prvFetchedCatalog, setPrvFetchedCatalog] = useState<ModelCatalogEntry[]>([]);
  const [prvModelsLoading, setPrvModelsLoading] = useState(false);
  const [prvSyncing, setPrvSyncing] = useState(false);
  const [prvRowBusyId, setPrvRowBusyId] = useState('');
  const [editingPrvId, setEditingPrvId] = useState('');
  const [editingPrvDraftIds, setEditingPrvDraftIds] = useState<string[]>([]);
  const [prvFetchedById, setPrvFetchedById] = useState<
    Record<string, { models: string[]; catalog: ModelCatalogEntry[] }>
  >({});

  // Batch bot models state
  const [batchSelected, setBatchSelected] = useState<string[]>([]);
  const [batchTargetModel, setBatchTargetModel] = useState('');

  // Secrets state
  const [secName, setSecName] = useState('');
  const [secVal, setSecVal] = useState('');

  // Installed SKILL.md manager state (Nature-Skills / CCFA-Skills / GitHub / Local)
  const [skillPackFilter, setSkillPackFilter] = useState<string>('all');
  const [skillBotFilter, setSkillBotFilter] = useState<string>(
    initialPage === 'skills' && initialTargetId.startsWith('bot:') ? initialTargetId.slice(4) : 'all',
  );
  const [skillQuery, setSkillQuery] = useState<string>(
    initialPage === 'skills' && initialTargetId && !initialTargetId.startsWith('bot:') ? initialTargetId : '',
  );
  const [skillInstalling, setSkillInstalling] = useState<string>('');
  const [skillStatusMsg, setSkillStatusMsg] = useState<string>('');
  const [assignPopSkillId, setAssignPopSkillId] = useState<string>('');
  const [inspectSkill, setInspectSkill] = useState<DSInstalledSkill | null>(null);
  const [inspectFile, setInspectFile] = useState<string>('SKILL.md');
  const [inspectContent, setInspectContent] = useState<string>('');
  const [inspectLoading, setInspectLoading] = useState<boolean>(false);
  const [mcpServers, setMcpServers] = useState<Array<{ id: string; name: string; enabled: boolean }>>([]);

  useEffect(() => {
    if (page !== 'bots') return;
    void api
      .researchbotMcpServers()
      .then((res) => setMcpServers((res.servers ?? []).map((s) => ({ id: s.id, name: s.name, enabled: s.enabled }))))
      .catch(() => {});
  }, [page]);

  useEffect(() => {
    if (!assignPopSkillId) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-skill-assign-wrap]')) return;
      setAssignPopSkillId('');
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [assignPopSkillId]);

  const prefs = snapshot.prefs;
  const installedSkills = snapshot.installedSkills ?? [];
  const app = prefs.appearance;
  const editingBot = snapshot.bots.find((b) => b.id === editBotId) ?? snapshot.bots[0] ?? null;
  const editingGroup = snapshot.groups.find((g) => g.id === editGroupId) ?? snapshot.groups[0] ?? null;
  const editingBotEfforts = editingBot ? modelRefEfforts(snapshot, editingBot.modelRef, prefs.defaultBotModel) : undefined;
  const editingBotEffortValue = editingBotEfforts
    ? (editingBot?.effort && editingBotEfforts.includes(editingBot.effort) ? editingBot.effort : defaultEffortForLevels(editingBotEfforts))
    : (editingBot?.effort || 'medium');

  type ModelChoice = {
    ref: string;
    modelId: string;
    name: string;
    contextLabel?: string;
    badge?: string;
    providerLabel: string;
    label: string;
  };
  const curatedModelsActive = hasUserCuratedModels(snapshot.providers, prefs);
  const modelChoices: ModelChoice[] = [];
  for (const p of snapshot.providers) {
    if (!p.enabled) continue;
    for (const m of getEffectiveProviderModels(p, prefs, snapshot.providers)) {
      const resolvedModel = resolveProviderModel(m);
      modelChoices.push({
        ref: `${p.id}/${m.id}`,
        modelId: m.id,
        name: resolvedModel.name,
        contextLabel: resolvedModel.contextLabel,
        badge: resolvedModel.free ? 'FREE' : undefined,
        providerLabel: p.name,
        label: `${resolvedModel.name}${resolvedModel.contextLabel ? ` · ${resolvedModel.contextLabel}` : ''} (${p.name})`,
      });
    }
  }
  if (!curatedModelsActive && modelChoices.length === 0) {
    for (const la of snapshot.localAgents) {
      if (!la.available) continue;
      for (const m of la.models ?? []) {
        const resolvedModel = resolveModel(m, null);
        modelChoices.push({
          ref: m,
          modelId: m,
          name: resolvedModel.name,
          contextLabel: resolvedModel.contextLabel,
          badge: resolvedModel.free ? 'FREE' : undefined,
          providerLabel: la.name,
          label: `${resolvedModel.name} (${la.name})`,
        });
      }
    }
  }
  const batchModelGroups = getCuratedBatchModelGroups(snapshot.providers, prefs);
  const defaultModelChoice = (() => {
    const explicitRef = (prefs.defaultBotModel || '').trim();
    if (explicitRef) return modelChoices.find((c) => c.ref === explicitRef);
    const defaultProvider = (snapshot.providers ?? []).find((p) => p.id === 'readx-default' && p.enabled)
      ?? (snapshot.providers ?? []).find((p) => p.enabled);
    if (defaultProvider?.defaultModel) {
      return modelChoices.find((c) => c.ref === `${defaultProvider.id}/${defaultProvider.defaultModel}`);
    }
    return undefined;
  })();
  const renderModelChoiceInline = (ref: string, fallbackText: string) => {
    const choice = ref ? modelChoices.find((c) => c.ref === ref) : defaultModelChoice;
    if (!choice) return <span>{fallbackText}</span>;
    return (
      <span className="dsb-model-inline" title={choice.ref}>
        <ModelBrandIcon modelId={choice.modelId} displayName={choice.name} size={14} />
        <span className="dsb-model-inline-name">{choice.name}</span>
        {choice.badge ? <span className="dsb-model-inline-free">{choice.badge}</span> : null}
        {choice.contextLabel ? <small>· {choice.contextLabel}</small> : null}
        <span className="dsb-model-inline-provider">({choice.providerLabel})</span>
      </span>
    );
  };

  const maxDayTok = Math.max(
    1,
    ...(usageSummary?.days ?? []).map((d) => d.inputTokens + d.outputTokens + d.cacheReadTokens),
  );
  const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));

  return (
    <div className="bt-ui-dialog-mask" onMouseDown={onClose}>
      <div className="bt-settings" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="设置">
        {/* Left Navigation Rail (212px) */}
        <aside className="bt-settings-rail">
          <button type="button" className="bt-set-search" onClick={onOpenSearch}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="7" cy="7" r="4.5" />
              <path d="m10.5 10.5 3 3" strokeLinecap="round" />
            </svg>
            <span className="bt-set-search-label">搜索设置…</span>
            <kbd className="bt-set-kbd">Ctrl+K</kbd>
          </button>
          <nav className="bt-settings-nav">
            {NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="bt-settings-item"
                aria-current={page === item.id ? 'page' : undefined}
                onClick={() => setPage(item.id)}
              >
                <span className="bt-settings-label">{item.label}</span>
              </button>
            ))}
          </nav>
        </aside>

        {/* Main Content Column */}
        <div className="bt-settings-main">
          <div className="bt-settings-head">
            <h2>{NAV_ITEMS.find((n) => n.id === page)?.label}</h2>
            <button type="button" className="bt-settings-close" onClick={onClose} aria-label="关闭设置">
              ×
            </button>
          </div>

          <div className="bt-settings-scroll">
            <div className="bt-settings-page" data-page={page}>
              {page === 'overview' && (
                <>
                  <div className="bt-ov-section">
                    <div className="bt-ov-head">
                      <h3>团队成员 · {snapshot.bots.length}</h3>
                      <button type="button" className="bt-ov-link" onClick={() => setPage('bots')}>
                        管理全部 ›
                      </button>
                    </div>
                    <div className="bt-ov-team">
                      {snapshot.bots.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          className="bt-ov-bot"
                          onClick={() => {
                            onSelectChat('bot', b.id);
                            onClose();
                          }}
                        >
                          <span className="bt-ov-face">
                            <BotMark bot={b} size={40} main={b.isMain} badge />
                          </span>
                          <span className="bt-ov-bot-name">{b.name}</span>
                          <span className="bt-ov-bot-model">{b.role || renderModelChoiceInline(b.modelRef || '', '默认模型')}</span>
                        </button>
                      ))}
                      <button
                        type="button"
                        className="bt-ov-bot bt-ov-new"
                        onClick={onSeedResearchTeam}
                      >
                        <span className="bt-ov-more-count">+</span>
                        <span className="bt-ov-bot-name">科研团队预设</span>
                      </button>
                    </div>
                  </div>

                  <div className="bt-ov-tiles">
                    <button type="button" className="bt-ov-tile" onClick={() => setPage('usage')}>
                      <div className="bt-ov-tile-head">
                        <span className="bt-ov-tile-title">近 7 天用量</span>
                      </div>
                      <div className="bt-ov-tile-body">
                        <span className="bt-ov-value">
                          {fmtTok((usageSummary?.totalInputTokens ?? 0) + (usageSummary?.totalOutputTokens ?? 0))}
                          <span className="bt-ov-unit">tok</span>
                        </span>
                        <div className="bt-ov-bars">
                          {(usageSummary?.days ?? []).map((d, i, arr) => {
                            const hPct = Math.max(
                              12,
                              Math.round(((d.inputTokens + d.outputTokens) / maxDayTok) * 100),
                            );
                            return (
                              <div
                                key={d.day}
                                className="bt-ov-bar"
                                data-today={i === arr.length - 1 ? '' : undefined}
                                style={{ height: `${hPct}%` }}
                              />
                            );
                          })}
                        </div>
                      </div>
                      <div className="bt-ov-tile-foot">
                        <span>缓存命中 {usageSummary?.cacheHitRate ?? 0}%</span>
                      </div>
                    </button>

                    <button type="button" className="bt-ov-tile" onClick={() => setPage('models')}>
                      <div className="bt-ov-tile-head">
                        <span className="bt-ov-tile-title">模型与本地 CLI</span>
                      </div>
                      <div className="bt-ov-tile-body">
                        <span className="bt-ov-value">{snapshot.providers.length}</span>
                        <span className="bt-ov-chip" data-tone="ok">
                          {snapshot.localAgents.filter((a) => a.available).length} 个本地 CLI 可用
                        </span>
                      </div>
                      <div className="bt-ov-tile-foot">
                        <span>点击配置服务商或本地模型</span>
                      </div>
                    </button>

                    <button type="button" className="bt-ov-tile" onClick={() => setPage('appearance')}>
                      <div className="bt-ov-tile-head">
                        <span className="bt-ov-tile-title">外观与主题</span>
                      </div>
                      <div className="bt-ov-tile-body">
                        <span className="bt-ov-value">{BUILT_IN_THEMES[app.theme]?.label ?? app.theme}</span>
                      </div>
                      <div className="bt-ov-tile-foot">
                        <span>{app.layout === 'flat' ? '平铺模式' : '气泡模式'} · {app.fontSize}px</span>
                      </div>
                    </button>
                  </div>

                  <div className="bt-set-section">
                    <h3>团队共享记忆</h3>
                    <div className="bt-set-card">
                      <button
                        type="button"
                        className="bt-set-row"
                        onClick={() => onOpenMemoryModal('team', '', '全局团队共享记忆')}
                      >
                        <span className="bt-set-copy">
                          <span>团队级全局记忆 (TEAM MEMORY.md)</span>
                          <span className="bt-set-hint">所有 Bot 共享的工作规范与偏好</span>
                        </span>
                        <span className="bt-muted">管理 ›</span>
                      </button>
                    </div>
                  </div>
                </>
              )}

              {page === 'general' && (
                <>
                  <div className="bt-set-section">
                    <h3>对话行为</h3>
                    <div className="bt-set-card">
                      <div className="bt-set-row">
                        <span className="bt-set-copy">
                          <span>默认新 Bot 模型</span>
                        </span>
                        <ModelSelect
                          className="bt-input dsb-w260"
                          value={prefs.defaultBotModel || ''}
                          onChange={(e) => void onSavePrefs({ defaultBotModel: e.target.value })}
                          emptyLabel="跟随 ReadX 全局 AI"
                          groups={batchModelGroups}
                        />
                      </div>
                      <div className="bt-set-row">
                        <span className="bt-set-copy">
                          <span>默认新 Bot 权限预设</span>
                        </span>
                        <RxSelect
                          className="bt-input dsb-w260"
                          value={permissionValueForPreset(prefs.defaultPermission)}
                          onChange={(e) =>
                            void onSavePrefs({
                              defaultPermission: permissionPresetForValue(
                                e.target.value as 'ask' | 'auto' | 'full',
                              ),
                            })
                          }
                        >
                          {BOT_PERMISSION_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </RxSelect>
                      </div>
                      <div className="bt-set-row">
                        <span className="bt-set-copy">
                          <span>Enter 发送消息（Shift+Enter 换行）</span>
                        </span>
                        <input
                          type="checkbox"
                          checked={prefs.enterToSend}
                          onChange={(e) => void onSavePrefs({ enterToSend: e.target.checked })}
                        />
                      </div>
                      <div className="bt-set-row">
                        <span className="bt-set-copy">
                          <span>显示「思考过程」折叠栏</span>
                        </span>
                        <input
                          type="checkbox"
                          checked={app.showThinking}
                          onChange={(e) =>
                            void onSavePrefs({ appearance: { ...app, showThinking: e.target.checked } })
                          }
                        />
                      </div>
                    </div>
                  </div>
                </>
              )}

              {page === 'appearance' && (
                <>
                  {/* Live Look Preview */}
                  <div className="bt-look" data-flat={app.layout === 'flat' ? '' : undefined}>
                    <div className="bt-look-side">
                      {snapshot.bots.slice(0, 3).map((b, idx) => (
                        <span key={b.id} className="bt-look-row" data-on={idx === 0 ? '' : undefined}>
                          <BotMark bot={b} size={20} badge={false} />
                          <span className="bt-look-name">{b.name}</span>
                        </span>
                      ))}
                    </div>
                    <div className="bt-look-chat">
                      <div className="bt-look-user" style={{ maxWidth: `${app.messageWidth}%` }}>
                        帮我搭个小团队：写手和程序员，然后拉个群。
                      </div>
                      {app.showThinking && <div className="bt-look-think">思考过程 ›</div>}
                      <div className="bt-look-bot" style={{ maxWidth: `${app.messageWidth}%` }}>
                        两个 Bot 与群聊小团队都建好了，直接开聊吧！
                      </div>
                      <div className="bt-look-composer">
                        <span className="bt-look-placeholder">给 Chief 发消息…</span>
                        <span className="bt-look-send">↑</span>
                      </div>
                    </div>
                  </div>

                  {/* Theme Cards */}
                  <div className="bt-set-section">
                    <h3>主题</h3>
                    <div className="bt-set-card bt-theme-row">
                      <div className="bt-theme-grid">
                        {Object.values(BUILT_IN_THEMES).map((thm) => {
                          const mode = app.mode === 'dark' ? thm.dark : thm.light;
                          const active = app.theme === thm.id;
                          return (
                            <button
                              key={thm.id}
                              type="button"
                              className="bt-theme-card"
                              aria-pressed={active}
                              onClick={() =>
                                void onSavePrefs({ appearance: { ...app, theme: thm.id } })
                              }
                            >
                              <span
                                className="bt-theme-preview"
                                style={{ background: mode.bg }}
                              >
                                <span
                                  className="bt-theme-preview-side"
                                  style={{ background: mode.sidebar }}
                                >
                                  <span
                                    className="bt-theme-preview-dot"
                                    style={{ background: mode.accent }}
                                  />
                                  <span
                                    className="bt-theme-preview-bar"
                                    style={{ background: mode.text }}
                                  />
                                </span>
                                <span className="bt-theme-preview-main">
                                  <span
                                    className="bt-theme-preview-b1"
                                    style={{ background: mode.bubble }}
                                  />
                                  <span
                                    className="bt-theme-preview-b2"
                                    style={{ background: mode.user }}
                                  />
                                </span>
                              </span>
                              <span className="bt-theme-card-foot">
                                <span>{thm.label}</span>
                                {active && <span className="bt-theme-check">✓</span>}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {/* Accent & Mode & Layout */}
                  <div className="bt-set-section">
                    <h3>色彩、布局与字号</h3>
                    <div className="bt-set-card">
                      <div className="bt-set-row">
                        <span className="bt-set-copy">外观模式</span>
                        <div className="dsb-seg-btns">
                          {([
                            ['system', '跟随系统'],
                            ['light', '浅色'],
                            ['dark', '深色'],
                          ] as const).map(([val, lbl]) => (
                            <button
                              key={val}
                              type="button"
                              className={`bt-soft bt-soft-sm ${app.mode === val ? 'is-accent' : ''}`}
                              onClick={() => void onSavePrefs({ appearance: { ...app, mode: val } })}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="bt-set-row">
                        <span className="bt-set-copy">强调色</span>
                        <div className="bt-swatches">
                          <button
                            type="button"
                            className="bt-swatch"
                            aria-pressed={!app.accent}
                            onClick={() => void onSavePrefs({ appearance: { ...app, accent: '' } })}
                            style={{ background: BUILT_IN_THEMES[app.theme]?.light.accent ?? '#4d6bfe' }}
                            title="跟随主题默认"
                          />
                          {ACCENT_INKS.map((ink) => (
                            <button
                              key={ink}
                              type="button"
                              className="bt-swatch"
                              aria-pressed={app.accent === ink}
                              onClick={() => void onSavePrefs({ appearance: { ...app, accent: ink } })}
                              style={{ background: INKS[ink]?.[0] ?? '#4d6bfe' }}
                              title={ink}
                            />
                          ))}
                        </div>
                      </div>

                      <div className="bt-set-row">
                        <span className="bt-set-copy">消息样式</span>
                        <div className="dsb-seg-btns">
                          {([
                            ['bubble', '气泡'],
                            ['flat', '平铺'],
                          ] as const).map(([val, lbl]) => (
                            <button
                              key={val}
                              type="button"
                              className={`bt-soft bt-soft-sm ${app.layout === val ? 'is-accent' : ''}`}
                              onClick={() => void onSavePrefs({ appearance: { ...app, layout: val } })}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="bt-set-row">
                        <span className="bt-set-copy">正文字号：{app.fontSize}px</span>
                        <input
                          type="range"
                          min={12}
                          max={18}
                          value={app.fontSize}
                          onChange={(e) =>
                            void onSavePrefs({ appearance: { ...app, fontSize: Number(e.target.value) } })
                          }
                        />
                      </div>

                      <div className="bt-set-row">
                        <span className="bt-set-copy">气泡宽度：{app.messageWidth}%</span>
                        <input
                          type="range"
                          min={55}
                          max={100}
                          step={5}
                          value={app.messageWidth}
                          onChange={(e) =>
                            void onSavePrefs({ appearance: { ...app, messageWidth: Number(e.target.value) } })
                          }
                        />
                      </div>
                    </div>
                  </div>
                </>
              )}

              {page === 'skills' && (() => {
                const packCounts = new Map<string, number>();
                for (const sk of installedSkills) {
                  packCounts.set(sk.pack, (packCounts.get(sk.pack) ?? 0) + 1);
                }
                const packList = Array.from(packCounts.keys());
                const enabledCount = installedSkills.filter((sk) => sk.enabled).length;
                const pinnedCount = installedSkills.filter((sk) => sk.pinned).length;

                // Map skill ID -> list of assigned Bots
                const botsForSkill = new Map<string, ResearchBot[]>();
                const botAssignedSet = new Map<string, Set<string>>();
                for (const b of snapshot.bots) {
                  const set = new Set<string>(b.skillIds ?? []);
                  botAssignedSet.set(b.id, set);
                  for (const sk of installedSkills) {
                    if (set.has(sk.id) || set.has(sk.name)) {
                      const arr = botsForSkill.get(sk.id) ?? [];
                      arr.push(b);
                      botsForSkill.set(sk.id, arr);
                    }
                  }
                }
                const unassignedCount = installedSkills.filter(
                  (sk) => (botsForSkill.get(sk.id)?.length ?? 0) === 0,
                ).length;

                const selectedBot =
                  skillBotFilter !== 'all' && skillBotFilter !== 'unassigned'
                    ? (botsById[skillBotFilter] ?? null)
                    : null;

                const qSkill = skillQuery.trim().toLowerCase();
                const filteredSkills = installedSkills.filter((sk) => {
                  const owners = botsForSkill.get(sk.id) ?? [];
                  if (skillBotFilter === 'unassigned' && owners.length > 0) return false;
                  if (selectedBot) {
                    const bSet = botAssignedSet.get(selectedBot.id);
                    if (!bSet || (!bSet.has(sk.id) && !bSet.has(sk.name))) return false;
                  }
                  if (skillPackFilter === 'pinned' && !sk.pinned) return false;
                  if (skillPackFilter === 'local' && sk.source !== 'local') return false;
                  if (
                    skillPackFilter !== 'all' &&
                    skillPackFilter !== 'pinned' &&
                    skillPackFilter !== 'local' &&
                    sk.pack !== skillPackFilter
                  ) {
                    return false;
                  }
                  if (!qSkill) return true;
                  return (
                    sk.name.toLowerCase().includes(qSkill) ||
                    sk.pack.toLowerCase().includes(qSkill) ||
                    sk.description.toLowerCase().includes(qSkill)
                  );
                });

                const runAutoAssign = async () => {
                  if (skillInstalling) return;
                  setSkillInstalling('auto-assign');
                  setSkillStatusMsg('');
                  try {
                    await api.researchbotAutoAssignSkills();
                    setSkillStatusMsg('已按各 Bot 职责重新分配全部科研 Skill');
                    onRefresh();
                  } catch (err) {
                    setSkillStatusMsg(err instanceof Error ? err.message : '智能分配失败');
                  } finally {
                    setSkillInstalling('');
                  }
                };

                const batchAssignFilteredToSelected = async (assign: boolean) => {
                  if (!selectedBot) return;
                  const nextSet = new Set<string>(selectedBot.skillIds ?? []);
                  for (const sk of filteredSkills) {
                    if (assign) nextSet.add(sk.id);
                    else {
                      nextSet.delete(sk.id);
                      nextSet.delete(sk.name);
                    }
                  }
                  await api.researchbotAssignBotSkills(selectedBot.id, Array.from(nextSet));
                  onRefresh();
                };

                const openSkillViewer = async (sk: DSInstalledSkill, file = 'SKILL.md') => {
                  setInspectSkill(sk);
                  setInspectFile(file);
                  setInspectLoading(true);
                  try {
                    const res = await api.researchbotReadSkill(sk.id, file);
                    setInspectFile(res.file);
                    setInspectContent(res.content);
                  } catch (err) {
                    setInspectContent(err instanceof Error ? err.message : '读取失败');
                  } finally {
                    setInspectLoading(false);
                  }
                };

                return (
                  <>
                    <div className="bt-set-section">
                      <div className="dsb-sec-between">
                        <h3>Bot 职责分工与集中分配</h3>
                        <div className="dsb-inline-row">
                          {Boolean(skillInstalling) && <LabThinkingOrb state="weaving" size={20} />}
                          <LabTactileButton
                            variant="primary"
                            size="sm"
                            disabled={Boolean(skillInstalling)}
                            onClick={() => void runAutoAssign()}
                          >
                            {skillInstalling === 'auto-assign' ? '分配中…' : '一键按职责智能分配'}
                          </LabTactileButton>
                        </div>
                      </div>
                      <div className="dsb-skill-bot-grid">
                        <button
                          type="button"
                          className="dsb-skill-bot-card"
                          aria-pressed={skillBotFilter === 'all'}
                          onClick={() => setSkillBotFilter('all')}
                        >
                          <span className="dsb-skill-bot-name">全部成员</span>
                          <span className="dsb-skill-bot-cnt">{installedSkills.length}</span>
                        </button>
                        {snapshot.bots.map((b) => {
                          const cnt = installedSkills.filter((sk) => {
                            const s = botAssignedSet.get(b.id);
                            return Boolean(s && (s.has(sk.id) || s.has(sk.name)));
                          }).length;
                          return (
                            <button
                              key={b.id}
                              type="button"
                              className="dsb-skill-bot-card"
                              aria-pressed={skillBotFilter === b.id}
                              onClick={() => setSkillBotFilter(b.id)}
                            >
                              <BotMark bot={b} size={18} badge={false} />
                              <span className="dsb-skill-bot-info">
                                <span className="dsb-skill-bot-name">{b.name}</span>
                                {b.role && <span className="dsb-skill-bot-role">{b.role}</span>}
                              </span>
                              <span className="dsb-skill-bot-cnt">{cnt}</span>
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          className="dsb-skill-bot-card"
                          aria-pressed={skillBotFilter === 'unassigned'}
                          onClick={() => setSkillBotFilter('unassigned')}
                        >
                          <span className="dsb-skill-bot-name">未分配</span>
                          <span className="dsb-skill-bot-cnt">{unassignedCount}</span>
                        </button>
                      </div>
                    </div>

                    <div className="bt-set-section">
                      <div className="dsb-sec-between">
                        <h3>
                          {selectedBot
                            ? `${selectedBot.name} 专属 Skill (${filteredSkills.length})`
                            : skillBotFilter === 'unassigned'
                              ? `未分配 Skill (${filteredSkills.length})`
                              : `全部 Skill · 启用 ${enabledCount} / ${installedSkills.length}`}
                        </h3>
                        <input
                          className="bt-input dsb-skill-search"
                          placeholder="筛选 SKILL.md…"
                          value={skillQuery}
                          onChange={(e) => setSkillQuery(e.target.value)}
                        />
                      </div>

                      <div className="dsb-skill-tabs">
                        <button
                          type="button"
                          className="bt-main-pill"
                          aria-pressed={skillPackFilter === 'all'}
                          onClick={() => setSkillPackFilter('all')}
                        >
                          全部 ({installedSkills.length})
                        </button>
                        {packList.map((pk) => (
                          <button
                            key={pk}
                            type="button"
                            className="bt-main-pill"
                            aria-pressed={skillPackFilter === pk}
                            onClick={() => setSkillPackFilter(pk)}
                          >
                            {pk} ({packCounts.get(pk) ?? 0})
                          </button>
                        ))}
                        {pinnedCount > 0 && (
                          <button
                            type="button"
                            className="bt-main-pill"
                            aria-pressed={skillPackFilter === 'pinned'}
                            onClick={() => setSkillPackFilter('pinned')}
                          >
                            全局常驻 ({pinnedCount})
                          </button>
                        )}
                      </div>

                      {selectedBot && (
                        <div className="dsb-skill-bulk-bar">
                          <span>{selectedBot.name} · 当前列表 {filteredSkills.length} 项</span>
                          <div className="dsb-skill-bulk-actions">
                            <button
                              type="button"
                              className="bt-more"
                              onClick={async () => {
                                const allIds = installedSkills
                                  .filter((sk) => skillPackFilter === 'all' || sk.pack === skillPackFilter)
                                  .filter((sk) => {
                                    if (!qSkill) return true;
                                    return (
                                      sk.name.toLowerCase().includes(qSkill) ||
                                      sk.pack.toLowerCase().includes(qSkill) ||
                                      sk.description.toLowerCase().includes(qSkill)
                                    );
                                  })
                                  .map((sk) => sk.id);
                                const merged = Array.from(new Set([...(selectedBot.skillIds ?? []), ...allIds]));
                                await api.researchbotAssignBotSkills(selectedBot.id, merged);
                                onRefresh();
                              }}
                            >
                              全补入当前筛选
                            </button>
                            {filteredSkills.length > 0 && (
                              <button
                                type="button"
                                className="bt-more dsb-btn-danger"
                                onClick={() => void batchAssignFilteredToSelected(false)}
                              >
                                从 {selectedBot.name} 移出当前列表
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      <div className="bt-set-card dsb-skill-card">
                        {filteredSkills.length === 0 ? (
                          <div className="dsb-skill-empty">暂无匹配的 SKILL.md</div>
                        ) : (
                          filteredSkills.map((sk) => {
                            const owners = botsForSkill.get(sk.id) ?? [];
                            const isPopOpen = assignPopSkillId === sk.id;
                            return (
                              <div key={sk.id} className="dsb-skill-item">
                                <div className="dsb-skill-main">
                                  <div className="dsb-skill-head">
                                    <span className="dsb-skill-title">{sk.name}</span>
                                    <span className="dsb-skill-cat">{sk.pack}</span>
                                    {sk.hasReferences && <span className="dsb-skill-tag">references</span>}
                                    {sk.hasScripts && <span className="dsb-skill-tag">scripts</span>}
                                  </div>
                                  <div className="dsb-skill-inst">{sk.description}</div>
                                  <div className="dsb-skill-bots" data-skill-assign-wrap>
                                    {owners.map((ob) => (
                                      <button
                                        key={ob.id}
                                        type="button"
                                        className="dsb-skill-bot-chip"
                                        title={`取消分配给 ${ob.name}`}
                                        onClick={() => {
                                          void api.researchbotToggleBotSkill(ob.id, sk.id, false).then(() => onRefresh());
                                        }}
                                      >
                                        <BotMark bot={ob} size={14} badge={false} />
                                        <span>{ob.name}</span>
                                        <span className="dsb-skill-bot-x">×</span>
                                      </button>
                                    ))}
                                    <div className="dsb-assign-anchor">
                                      <button
                                        type="button"
                                        className="dsb-skill-assign-btn"
                                        aria-expanded={isPopOpen}
                                        onClick={() => setAssignPopSkillId(isPopOpen ? '' : sk.id)}
                                      >
                                        + 分配 Bot
                                      </button>
                                      <DropdownPresence open={isPopOpen}>
                                        {(menuState) => (
                                          <div
                                            className="dsb-assign-pop dsb-assign-pop-inner"
                                            role="menu"
                                            data-rx-dropdown=""
                                            data-align="start"
                                            data-dropdown-state={menuState}
                                          >
                                            {snapshot.bots.map((b) => {
                                              const bSet = botAssignedSet.get(b.id);
                                              const has = Boolean(bSet && (bSet.has(sk.id) || bSet.has(sk.name)));
                                              return (
                                                <button
                                                  key={b.id}
                                                  type="button"
                                                  role="menuitemcheckbox"
                                                  aria-checked={has}
                                                  className={`dsb-assign-opt ${has ? 'is-checked' : ''}`}
                                                  onClick={() => {
                                                    void api
                                                      .researchbotToggleBotSkill(b.id, sk.id, !has)
                                                      .then(() => onRefresh());
                                                  }}
                                                >
                                                  <span className="dsb-assign-check">{has ? '✓' : ''}</span>
                                                  <BotMark bot={b} size={16} badge={false} />
                                                  <span className="dsb-assign-name">{b.name}</span>
                                                  {b.role && <span className="dsb-assign-role">{b.role}</span>}
                                                </button>
                                              );
                                            })}
                                          </div>
                                        )}
                                      </DropdownPresence>
                                    </div>
                                  </div>
                                </div>
                                <div className="dsb-skill-actions">
                                  <button
                                    type="button"
                                    className="bt-more"
                                    onClick={() => void openSkillViewer(sk, 'SKILL.md')}
                                  >
                                    查看
                                  </button>
                                  <button
                                    type="button"
                                    className="bt-main-pill"
                                    aria-pressed={sk.pinned}
                                    onClick={() => {
                                      void api.researchbotToggleSkill(sk.id, { pinned: !sk.pinned }).then(() => onRefresh());
                                    }}
                                  >
                                    {sk.pinned ? '已常驻' : '常驻'}
                                  </button>
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={sk.enabled}
                                    aria-label={`切换 ${sk.name}`}
                                    className={`bt-sw ${sk.enabled ? 'is-on' : ''}`}
                                    onClick={() => {
                                      void api.researchbotToggleSkill(sk.id, { enabled: !sk.enabled }).then(() => onRefresh());
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>

                    <div className="bt-set-section">
                      <div className="dsb-sec-between" style={{ marginBottom: 8 }}>
                        <h3>GitHub Skill 商店（随时搜索下载）</h3>
                        {skillPackFilter !== 'all' &&
                          skillPackFilter !== 'pinned' &&
                          skillPackFilter !== 'local' &&
                          filteredSkills.some((sk) => sk.removable) && (
                            <button
                              type="button"
                              className="bt-more dsb-btn-danger"
                              disabled={Boolean(skillInstalling)}
                              onClick={async () => {
                                setSkillStatusMsg('');
                                try {
                                  await api.researchbotUninstallSkillPack(skillPackFilter);
                                  setSkillPackFilter('all');
                                  setSkillStatusMsg(`已卸载 ${skillPackFilter}`);
                                  onRefresh();
                                } catch (err) {
                                  setSkillStatusMsg(err instanceof Error ? err.message : '卸载失败');
                                }
                              }}
                            >
                              卸载当前包：{skillPackFilter}
                            </button>
                          )}
                      </div>
                      <GitHubSkillMarketPanel
                        onInstalled={(msg) => {
                          setSkillStatusMsg(msg);
                          onRefresh();
                        }}
                      />
                      {skillStatusMsg && (
                        <div className="dsb-skill-status" style={{ marginTop: 8 }}>
                          {skillStatusMsg}
                        </div>
                      )}
                    </div>

                    {inspectSkill && (
                      <div className="bt-ui-dialog-mask" onMouseDown={() => setInspectSkill(null)}>
                        <div
                          className="dsb-skill-viewer"
                          onMouseDown={(e) => e.stopPropagation()}
                          role="dialog"
                          aria-modal="true"
                          aria-label={inspectSkill.name}
                        >
                          <div className="bt-set-head">
                            <strong>
                              {inspectSkill.name} <span className="dsb-skill-cat">{inspectSkill.pack}</span>
                            </strong>
                            <button
                              type="button"
                              className="bt-icon-btn"
                              aria-label="关闭"
                              onClick={() => setInspectSkill(null)}
                            >
                              ×
                            </button>
                          </div>
                          <div className="dsb-skill-viewer-files">
                            <button
                              type="button"
                              className="bt-main-pill"
                              aria-pressed={inspectFile === 'SKILL.md'}
                              onClick={() => void openSkillViewer(inspectSkill, 'SKILL.md')}
                            >
                              SKILL.md
                            </button>
                            {(inspectSkill.relFiles ?? []).map((rf) => (
                              <button
                                key={rf}
                                type="button"
                                className="bt-main-pill"
                                aria-pressed={inspectFile === rf}
                                onClick={() => void openSkillViewer(inspectSkill, rf)}
                              >
                                {rf}
                              </button>
                            ))}
                          </div>
                          <pre className="dsb-skill-viewer-body">
                            {inspectLoading ? '读取中…' : inspectContent}
                          </pre>
                        </div>
                      </div>
                    )}
                  </>
                );
              })()}

              {page === 'models' && (
                <>
                  <div className="bt-set-section">
                    <div className="dsb-sec-between">
                      <h3>已接入服务商 · {snapshot.providers.length}</h3>
                      <button
                        type="button"
                        className="bt-soft bt-soft-sm"
                        disabled={prvSyncing}
                        onClick={async () => {
                          setPrvSyncing(true);
                          setPrvTestStatus('');
                          try {
                            const res = await api.researchbotSyncReadXProviders();
                            setPrvTestStatus(`已从 ReadX 全局 AI 同步（更新 ${res.syncedCount} 个渠道）`);
                            onRefresh();
                          } catch (err) {
                            setPrvTestStatus(err instanceof Error ? err.message : '同步失败');
                          } finally {
                            setPrvSyncing(false);
                          }
                        }}
                      >
                        {prvSyncing ? '同步中…' : '从全局 AI 同步'}
                      </button>
                    </div>
                    <div className="bt-set-card">
                      {snapshot.providers.map((p) => {
                        const logoId = inferLogoId(p.kind, p.baseUrl);
                        const models = p.models ?? [];
                        const cachedFetched = prvFetchedById[p.id];
                        const pickerModels: Array<DSProviderModel | string> =
                          cachedFetched && cachedFetched.models.length > 0 ? cachedFetched.models : models;
                        const activeModels = getEffectiveProviderModels(p, prefs, snapshot.providers);
                        const isFiltered = Array.isArray(prefs.selectedModelsByProvider?.[p.id]);
                        const isPicking = editingPrvId === p.id;
                        const busyRow = prvRowBusyId === p.id;
                        return (
                          <div key={p.id} className="dsb-prv-card-block">
                            <div className="bt-set-row dsb-prv-row">
                              <span className="dsb-prv-icon">
                                <ProviderLogo id={logoId} size={18} />
                              </span>
                              <span className="bt-set-copy">
                                <span className="dsb-prv-title-line">
                                  <strong>{p.name}</strong>
                                  <span className="bt-tag">{p.kind}</span>
                                  {p.readOnly && <span className="dsb-skill-tag">ReadX 桥接</span>}
                                  {p.apiKeyMasked && <span className="dsb-skill-tag">{p.apiKeyMasked}</span>}
                                  {isFiltered && (
                                    <span className="dsb-skill-tag is-picked">
                                      已选 {activeModels.length}/{models.length}
                                    </span>
                                  )}
                                </span>
                                <span className="bt-set-hint">
                                  {p.baseUrl || (p.kind === 'workbuddy' ? 'WorkBuddy 国内版' : '默认地址')}
                                  {models.length > 0 ? (
                                    <>
                                      {' · '}
                                      <span className="dsb-prv-model-inline">
                                        {activeModels.slice(0, 4).map((m) => {
                                          const r = resolveProviderModel(m);
                                          return (
                                            <span key={m.id} className="dsb-prv-model-inline-item" title={m.id}>
                                              <ModelBrandIcon modelId={m.id} displayName={r.name} size={13} />
                                              <span>{r.name}</span>
                                              {r.contextLabel ? <small>{r.contextLabel}</small> : null}
                                            </span>
                                          );
                                        })}
                                        {activeModels.length > 4 ? <span>等 {activeModels.length} 个</span> : null}
                                        {activeModels.length === 0 ? <span>未启用任何模型</span> : null}
                                      </span>
                                    </>
                                  ) : ' · 点击获取模型'}
                                </span>
                              </span>
                              <div className="dsb-skill-actions">
                                {models.length > 0 && (
                                  <button
                                    type="button"
                                    className="bt-more"
                                    aria-pressed={isPicking}
                                    onClick={() => {
                                      if (isPicking) {
                                        setEditingPrvId('');
                                      } else {
                                        setEditingPrvId(p.id);
                                        setEditingPrvDraftIds(activeModels.map((m) => m.id));
                                      }
                                    }}
                                  >
                                    {isPicking ? '收起' : '挑选模型'}
                                  </button>
                                )}
                                {(p.kind === 'openai' || p.kind === 'anthropic' || p.kind === 'deepseek' || p.kind === 'gemini' || p.kind === 'ollama' || p.kind === 'workbuddy' || p.kind === 'codex') && (
                                  <button
                                    type="button"
                                    className="bt-more"
                                    disabled={busyRow}
                                    onClick={async () => {
                                      setPrvRowBusyId(p.id);
                                      setPrvTestStatus('');
                                      try {
                                        const res = await api.researchbotFetchProviderModels({
                                          providerId: p.id,
                                          kind: p.kind,
                                          baseUrl: p.baseUrl,
                                          refresh: true,
                                          saveModels: false,
                                        });
                                        const fetchedList = res.models ?? [];
                                        setPrvFetchedById((prev) => ({
                                          ...prev,
                                          [p.id]: {
                                            models: fetchedList,
                                            catalog: res.modelCatalog ?? [],
                                          },
                                        }));
                                        setEditingPrvId(p.id);
                                        setEditingPrvDraftIds(activeModels.map((m) => m.id));
                                        setPrvTestStatus(`${p.name} 已拉取 ${fetchedList.length} 个模型，请勾选并保存`);
                                      } catch (err) {
                                        setPrvTestStatus(err instanceof Error ? err.message : '获取模型失败');
                                      } finally {
                                        setPrvRowBusyId('');
                                      }
                                    }}
                                  >
                                    {busyRow ? '获取中…' : '获取模型'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="bt-more"
                                  disabled={busyRow}
                                  onClick={async () => {
                                    setPrvRowBusyId(p.id);
                                    setPrvTestStatus(`${p.name} 测试中…`);
                                    try {
                                      const firstModel = activeModels[0]?.id || models[0]?.id || 'gpt-4o';
                                      const res = await api.researchbotTestProvider({
                                        providerId: p.id,
                                        kind: p.kind,
                                        baseUrl: p.baseUrl,
                                        model: firstModel,
                                      });
                                      setPrvTestStatus(res.ok ? `${p.name} 连接成功 (${res.reply})` : `${p.name} 失败：${res.error}`);
                                    } finally {
                                      setPrvRowBusyId('');
                                    }
                                  }}
                                >
                                  测试
                                </button>
                                {!p.readOnly && (
                                  <button
                                    type="button"
                                    className="bt-more dsb-btn-danger"
                                    onClick={async () => {
                                      await api.researchbotDeleteProvider(p.id);
                                      onRefresh();
                                    }}
                                  >
                                    移除
                                  </button>
                                )}
                              </div>
                            </div>
                            {isPicking && pickerModels.length > 0 && (
                              <div className="dsb-prv-edit-drawer">
                                <GroupedVendorModelPicker
                                  models={pickerModels}
                                  catalog={cachedFetched?.catalog}
                                  selectedIds={editingPrvDraftIds}
                                  onChangeSelectedIds={setEditingPrvDraftIds}
                                  actions={
                                    <>
                                      {isFiltered && (
                                        <button
                                          type="button"
                                          className="bt-more"
                                          onClick={async () => {
                                            const nextMap = { ...(prefs.selectedModelsByProvider ?? {}) };
                                            delete nextMap[p.id];
                                            await onSavePrefs({ selectedModelsByProvider: nextMap });
                                            setEditingPrvDraftIds(models.map((m) => m.id));
                                            setEditingPrvId('');
                                          }}
                                        >
                                          恢复全部
                                        </button>
                                      )}
                                      <LabTactileButton
                                        variant="primary"
                                        size="sm"
                                        disabled={editingPrvDraftIds.length === 0}
                                        onClick={async () => {
                                          try {
                                            if (!p.readOnly) {
                                              const chosenModels: DSProviderModel[] = editingPrvDraftIds.map((id) => {
                                                const existing = models.find((m) => m.id === id);
                                                if (existing) return existing;
                                                const resolved = resolveModel(id, cachedFetched?.catalog);
                                                const entry = cachedFetched?.catalog?.find((c) => c.id === id);
                                                return {
                                                  id,
                                                  name: resolved.name,
                                                  efforts: entry?.reasoningLevels?.length ? entry.reasoningLevels : ['low', 'medium', 'high'],
                                                  ...(resolved.contextLength ? { contextLength: resolved.contextLength } : {}),
                                                  ...(resolved.free ? { free: true } : {}),
                                                  ...(resolved.reasoning ? { reasoning: true } : {}),
                                                  ...(entry?.ownedBy ? { ownedBy: entry.ownedBy } : {}),
                                                };
                                              });
                                              await api.researchbotSaveProvider({
                                                id: p.id,
                                                name: p.name,
                                                kind: p.kind,
                                                baseUrl: p.baseUrl,
                                                models: chosenModels,
                                                enabled: p.enabled,
                                              });
                                            }
                                            const nextMap = {
                                              ...(prefs.selectedModelsByProvider ?? {}),
                                              [p.id]: editingPrvDraftIds,
                                            };
                                            await onSavePrefs({ selectedModelsByProvider: nextMap });
                                            setEditingPrvId('');
                                            setPrvTestStatus(`${p.name} 已保存 ${editingPrvDraftIds.length} 个常用模型`);
                                            onRefresh();
                                          } catch (err) {
                                            setPrvTestStatus(err instanceof Error ? `保存失败：${err.message}` : '保存失败');
                                          }
                                        }}
                                      >
                                        保存选用 ({editingPrvDraftIds.length})
                                      </LabTactileButton>
                                    </>
                                  }
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bt-set-section">
                    <h3>添加服务商</h3>
                    <div className="bt-set-card dsb-pad-card">
                      <div className="dsb-prv-preset-grid">
                        {LAB_PROVIDER_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className="dsb-prv-preset-btn"
                            aria-pressed={prvPresetId === preset.id}
                            onClick={() => {
                              setPrvPresetId(preset.id);
                              setPrvName(preset.id === 'custom' ? '' : preset.name);
                              setPrvKind(preset.kind);
                              setPrvBaseUrl(preset.baseUrl ?? '');
                              setPrvModelsText(preset.model ?? '');
                              setPrvFetchedModels([]);
                              setPrvTestStatus('');
                            }}
                          >
                            <ProviderLogo id={preset.id} size={15} />
                            <span>{preset.name}</span>
                          </button>
                        ))}
                      </div>
                      <div className="dsb-grid2">
                        <label className="bt-field">
                          <span className="bt-field-label">名称</span>
                          <input className="bt-input" value={prvName} onChange={(e) => setPrvName(e.target.value)} placeholder="如 DeepSeek" />
                        </label>
                        <label className="bt-field">
                          <span className="bt-field-label">协议类型</span>
                          <RxSelect
                            className="bt-input"
                            value={prvKind}
                            onChange={(e) => {
                              const k = e.target.value;
                              setPrvKind(k);
                              if (k === 'deepseek') setPrvBaseUrl('https://api.deepseek.com/v1');
                              else if (k === 'openai' && !prvBaseUrl) setPrvBaseUrl('https://api.openai.com/v1');
                              else if (k === 'anthropic') setPrvBaseUrl('https://api.anthropic.com/v1');
                              else if (k === 'gemini') setPrvBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai');
                              else if (k === 'ollama') setPrvBaseUrl('http://127.0.0.1:11434/v1');
                              else if (k === 'workbuddy') setPrvBaseUrl('');
                              else if (k === 'magpie') setPrvBaseUrl('http://127.0.0.1:3425/v1');
                            }}
                          >
                            <option value="openai">OpenAI 兼容</option>
                            <option value="anthropic">Anthropic</option>
                            <option value="deepseek">DeepSeek</option>
                            <option value="gemini">Gemini</option>
                            <option value="ollama">Ollama 本地</option>
                            <option value="workbuddy">WorkBuddy 国内版</option>
                            <option value="magpie">Magpie 本机网关</option>
                            <option value="custom">自定义</option>
                          </RxSelect>
                        </label>
                      </div>
                      {prvKind !== 'workbuddy' && (
                        <>
                          <label className="bt-field">
                            <span className="bt-field-label">Base URL</span>
                            <input className="bt-input" value={prvBaseUrl} onChange={(e) => setPrvBaseUrl(e.target.value)} placeholder="https://api.openai.com/v1" />
                          </label>
                          <label className="bt-field">
                            <span className="bt-field-label">API Key</span>
                            <input type="password" className="bt-input" value={prvKey} onChange={(e) => setPrvKey(e.target.value)} placeholder="sk-..." />
                          </label>
                        </>
                      )}
                      <label className="bt-field">
                        <span className="bt-field-label">模型列表（逗号分隔）</span>
                        <div className="dsb-inline-row">
                          <input className="bt-input" value={prvModelsText} onChange={(e) => setPrvModelsText(e.target.value)} placeholder="gpt-4o, deepseek-chat" />
                          <button
                            type="button"
                            className="bt-soft bt-soft-sm"
                            disabled={prvModelsLoading}
                            onClick={async () => {
                              setPrvModelsLoading(true);
                              setPrvTestStatus('');
                              try {
                                const res = await api.researchbotFetchProviderModels({
                                  kind: prvKind,
                                  baseUrl: prvBaseUrl,
                                  apiKey: prvKey,
                                  refresh: true,
                                });
                                const fetched = res.models ?? [];
                                setPrvFetchedModels(fetched);
                                setPrvFetchedCatalog(res.modelCatalog ?? []);
                                if (fetched.length > 0) {
                                  const fetchedSet = new Set(fetched);
                                  const kept = prvModelsText
                                    .split(',')
                                    .map((x) => x.trim())
                                    .filter((id) => fetchedSet.has(id));
                                  setPrvModelsText(kept.join(', '));
                                }
                                setPrvTestStatus(`已读取 ${fetched.length} 个模型，请按服务商勾选要保存的模型`);
                              } catch (err) {
                                setPrvTestStatus(err instanceof Error ? err.message : '读取模型失败');
                              } finally {
                                setPrvModelsLoading(false);
                              }
                            }}
                          >
                            {prvModelsLoading ? '获取中…' : '获取模型'}
                          </button>
                        </div>
                      </label>
                      {prvFetchedModels.length > 0 && (
                        <GroupedVendorModelPicker
                          models={prvFetchedModels}
                          catalog={prvFetchedCatalog}
                          selectedIds={prvModelsText
                            .split(',')
                            .map((x) => x.trim())
                            .filter(Boolean)}
                          onChangeSelectedIds={(nextIds) => setPrvModelsText(nextIds.join(', '))}
                        />
                      )}
                      <div className="bt-actions">
                        <button
                          type="button"
                          className="bt-soft bt-soft-sm"
                          onClick={async () => {
                            const firstMdl = prvModelsText.split(',')[0]?.trim() || 'gpt-4o';
                            setPrvTestStatus('测试中…');
                            const res = await api.researchbotTestProvider({
                              kind: prvKind,
                              baseUrl: prvBaseUrl,
                              apiKey: prvKey,
                              model: firstMdl,
                            });
                            setPrvTestStatus(res.ok ? `连接成功 (${res.reply})` : `失败：${res.error}`);
                          }}
                        >
                          连通性测试
                        </button>
                        <LabTactileButton
                          variant="primary"
                          size="sm"
                          onClick={async () => {
                            try {
                              const models: DSProviderModel[] = prvModelsText
                                .split(',')
                                .map((s) => s.trim())
                                .filter(Boolean)
                                .map((id) => {
                                  const resolved = resolveModel(id, prvFetchedCatalog);
                                  const catalogEntry = prvFetchedCatalog.find((entry) => entry.id === id);
                                  return {
                                    id,
                                    name: resolved.name,
                                    efforts: catalogEntry?.reasoningLevels?.length ? catalogEntry.reasoningLevels : ['low', 'medium', 'high'],
                                    ...(resolved.contextLength ? { contextLength: resolved.contextLength } : {}),
                                    ...(resolved.free ? { free: true } : {}),
                                    ...(resolved.reasoning ? { reasoning: true } : {}),
                                    ...(catalogEntry?.ownedBy ? { ownedBy: catalogEntry.ownedBy } : {}),
                                  };
                                });
                              if (models.length === 0) {
                                setPrvTestStatus('请先勾选至少 1 个模型后再保存服务商');
                                return;
                              }
                              const saved = await api.researchbotSaveProvider({
                                name: prvName.trim() || prvKind,
                                kind: prvKind,
                                baseUrl: prvBaseUrl.trim(),
                                apiKey: prvKey.trim(),
                                models,
                                enabled: true,
                              });
                              if (saved?.provider?.id) {
                                await onSavePrefs({
                                  selectedModelsByProvider: {
                                    ...(prefs.selectedModelsByProvider ?? {}),
                                    [saved.provider.id]: models.map((m) => m.id),
                                  },
                                });
                              }
                              setPrvName('');
                              setPrvKey('');
                              setPrvModelsText('');
                              setPrvFetchedModels([]);
                              setPrvFetchedCatalog([]);
                              setPrvTestStatus(`已保存服务商（仅保存 ${models.length} 个所选模型）`);
                              onRefresh();
                            } catch (err) {
                              setPrvTestStatus(err instanceof Error ? `保存失败：${err.message}` : '保存服务商失败');
                            }
                          }}
                        >
                          保存服务商
                          {prvFetchedModels.length > 0
                            ? `（${prvModelsText.split(',').map((s) => s.trim()).filter(Boolean).length} 个）`
                            : ''}
                        </LabTactileButton>
                        {prvTestStatus && <span className="bt-note">{prvTestStatus}</span>}
                      </div>
                    </div>
                  </div>

                  <div className="bt-set-section">
                    <h3>本地智能体 CLI</h3>
                    <div className="bt-set-card">
                      {snapshot.localAgents.map((la) => (
                        <div key={la.route} className="bt-set-row">
                          <span className="bt-set-copy">
                            <span>{la.name}</span>
                            <span className="bt-set-hint">{la.available ? la.path : '未检测到本地可执行文件'}</span>
                          </span>
                          <span className="bt-tag">{la.available ? '可用' : '未安装'}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="bt-set-section">
                    <h3>批量切换 Bot 模型</h3>
                    <div className="bt-set-card">
                      <div className="bt-set-row">
                        <ModelSelect
                          className="bt-input"
                          value={batchTargetModel}
                          onChange={(e) => setBatchTargetModel(e.target.value)}
                          emptyLabel="选择目标模型…"
                          groups={batchModelGroups}
                        />
                        <LabTactileButton
                          variant="primary"
                          size="sm"
                          disabled={batchSelected.length === 0 || !batchTargetModel}
                          onClick={async () => {
                            for (const id of batchSelected) {
                              await api.researchbotUpdateBot(id, { modelRef: batchTargetModel });
                            }
                            setBatchSelected([]);
                            onRefresh();
                          }}
                        >
                          应用到已选 ({batchSelected.length})
                        </LabTactileButton>
                      </div>
                      {snapshot.bots.map((b) => (
                        <label key={b.id} className="bt-set-row">
                          <input
                            type="checkbox"
                            checked={batchSelected.includes(b.id)}
                            onChange={(e) =>
                              setBatchSelected((p) =>
                                e.target.checked ? [...p, b.id] : p.filter((x) => x !== b.id),
                              )
                            }
                          />
                          <BotMark bot={b} size={26} badge={false} />
                          <span className="bt-set-copy">
                            <span>{b.name}</span>
                            <span className="bt-set-hint">{renderModelChoiceInline(b.modelRef || '', '跟随默认')}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {page === 'bots' && (
                <div className="dsb-split-edit">
                  <div className="bt-set-card dsb-pick-list">
                    {snapshot.bots.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        className="bt-set-row"
                        data-selected={editingBot?.id === b.id ? '' : undefined}
                        onClick={() => setEditBotId(b.id)}
                      >
                        <BotMark bot={b} size={28} main={b.isMain} />
                        <span className="bt-set-copy">
                          <span>{b.name}</span>
                          <span className="bt-set-hint">
                            {b.role || 'Bot'} · {permissionLabelForPreset(b.permissionPreset)}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                  {editingBot && (
                    <div className="bt-set-card dsb-pad-card">
                      <CharacterLookGrid
                        shape={editingBot.shape}
                        color={editingBot.color}
                        onShape={async (shape) => {
                          await api.researchbotUpdateBot(editingBot.id, { shape });
                          onRefresh();
                        }}
                        onColor={async (color) => {
                          await api.researchbotUpdateBot(editingBot.id, { color });
                          onRefresh();
                        }}
                      />
                      <label className="bt-field">
                        <span className="bt-field-label">名称</span>
                        <input
                          className="bt-input"
                          defaultValue={editingBot.name}
                          key={`bn-${editingBot.id}`}
                          onBlur={async (e) => {
                            if (e.target.value.trim() && e.target.value.trim() !== editingBot.name) {
                              await api.researchbotUpdateBot(editingBot.id, { name: e.target.value.trim() });
                              onRefresh();
                            }
                          }}
                        />
                      </label>
                      <label className="bt-field">
                        <span className="bt-field-label">职责标签</span>
                        <input
                          className="bt-input"
                          defaultValue={editingBot.role}
                          key={`br-${editingBot.id}`}
                          onBlur={async (e) => {
                            await api.researchbotUpdateBot(editingBot.id, { role: e.target.value.trim() });
                            onRefresh();
                          }}
                        />
                      </label>
                      <div className="bt-field">
                        <span className="bt-field-label">工作文件夹</span>
                        <div className="dsb-inline-row">
                          <input
                            className="bt-input"
                            defaultValue={editingBot.workDir || ''}
                            key={`bw-${editingBot.id}-${editingBot.workDir || ''}`}
                            placeholder="留空则使用默认隔离工作区"
                            onBlur={async (e) => {
                              await api.researchbotUpdateBot(editingBot.id, { workDir: e.target.value.trim() });
                              onRefresh();
                            }}
                          />
                          <button
                            type="button"
                            className="bt-soft bt-soft-sm"
                            onClick={async () => {
                              const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
                              const picked = await bridge?.chooseFolder?.();
                              if (picked) {
                                await api.researchbotUpdateBot(editingBot.id, { workDir: picked });
                                onRefresh();
                              }
                            }}
                          >
                            选择文件夹
                          </button>
                        </div>
                      </div>
                      <label className="bt-field">
                        <span className="bt-field-label">使用模型</span>
                        <ModelSelect
                          className="bt-input"
                          value={editingBot.modelRef || ''}
                          onChange={async (e) => {
                            const nextRef = e.target.value;
                            const nextEfforts = modelRefEfforts(snapshot, nextRef, prefs.defaultBotModel);
                            const patch: { modelRef: string; effort?: string } = { modelRef: nextRef };
                            if (nextEfforts?.length) {
                              const nextEffort = pickEffortForLevels(editingBot.effort, nextEfforts);
                              if (nextEffort && nextEffort !== (editingBot.effort || '')) patch.effort = nextEffort;
                            }
                            await api.researchbotUpdateBot(editingBot.id, patch);
                            onRefresh();
                          }}
                          emptyLabel="跟随团队默认模型"
                          groups={batchModelGroups}
                        />
                      </label>
                      <div className="bt-field">
                        <span className="bt-field-label">推理深度</span>
                        <LabEffortSlider
                          value={editingBotEffortValue}
                          levels={editingBotEfforts}
                          onChange={async (next) => {
                            await api.researchbotUpdateBot(editingBot.id, { effort: next });
                            onRefresh();
                          }}
                        />
                        {editingBotEfforts ? <small className="bt-set-hint">该模型支持：{editingBotEfforts.join(' / ')}</small> : null}
                      </div>
                      <label className="bt-field">
                        <span className="bt-field-label">权限预设</span>
                        <RxSelect
                          className="bt-input"
                          value={permissionValueForPreset(editingBot.permissionPreset)}
                          onChange={async (e) => {
                            const permissionPreset = permissionPresetForValue(
                              e.target.value as 'ask' | 'auto' | 'full',
                            );
                            if (onUpdateBotPermission) {
                              await onUpdateBotPermission(editingBot.id, permissionPreset);
                            } else {
                              await api.researchbotUpdateBot(editingBot.id, { permissionPreset });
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
                        <small className="bt-set-hint">
                          {permissionDescForPreset(editingBot.permissionPreset)}
                        </small>
                      </label>
                      {(editingBot.skillIds ?? []).length > 0 && (
                        <div className="bt-field">
                          <span className="bt-field-label">已分配科研 Skill</span>
                          <LabStackedTags
                            items={(editingBot.skillIds ?? []).map((sid) => ({
                              id: sid,
                              label: sid.replace(/^nature-skills:|^ccfa-skills:/, ''),
                              tone: 'accent',
                            }))}
                            maxVisible={4}
                          />
                        </div>
                      )}
                      {mcpServers.length > 0 && (() => {
                        const rawIds = editingBot.mcpServerIds ?? [];
                        const isNone = rawIds.includes('__none__');
                        const activeIds = rawIds.filter((id) => id !== '__none__');
                        const isAll = !isNone && activeIds.length === 0;
                        const statusLabel = isNone
                          ? '已禁用全部'
                          : isAll
                            ? '全部已启用'
                            : `已限定 ${activeIds.length} 个`;
                        return (
                          <div className="bt-field">
                            <span className="bt-field-label">
                              MCP 服务器授权（{statusLabel}）
                            </span>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                              <button
                                type="button"
                                className="bt-more"
                                style={{
                                  fontWeight: isAll ? 600 : 400,
                                  borderColor: isAll ? 'var(--bt-accent, #2563eb)' : undefined,
                                }}
                                onClick={async () => {
                                  await api.researchbotUpdateBot(editingBot.id, { mcpServerIds: [] });
                                  onRefresh();
                                }}
                              >
                                全部已启用
                              </button>
                              <button
                                type="button"
                                className="bt-more"
                                style={{
                                  fontWeight: isNone ? 600 : 400,
                                  borderColor: isNone ? 'var(--bt-danger, #dc2626)' : undefined,
                                  color: isNone ? 'var(--bt-danger, #dc2626)' : undefined,
                                }}
                                onClick={async () => {
                                  await api.researchbotUpdateBot(editingBot.id, { mcpServerIds: ['__none__'] });
                                  onRefresh();
                                }}
                              >
                                禁用全部
                              </button>
                              {mcpServers.filter((s) => s.enabled).map((srv) => {
                                const checked = activeIds.includes(srv.id);
                                return (
                                  <button
                                    key={srv.id}
                                    type="button"
                                    className="bt-more"
                                    style={{
                                      fontWeight: checked ? 600 : 400,
                                      borderColor: checked ? 'var(--bt-accent, #2563eb)' : undefined,
                                      background: checked ? 'rgba(37,99,235,0.10)' : undefined,
                                    }}
                                    onClick={async () => {
                                      const filtered = checked
                                        ? activeIds.filter((id) => id !== srv.id)
                                        : [...activeIds, srv.id];
                                      const next = filtered.length === 0 ? ['__none__'] : filtered;
                                      await api.researchbotUpdateBot(editingBot.id, { mcpServerIds: next });
                                      onRefresh();
                                    }}
                                  >
                                    {checked ? '✓ ' : ''}{srv.name}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}
                      <label className="bt-field">
                        <span className="bt-field-label">角色说明</span>
                        <textarea
                          className="bt-input bt-input-area"
                          defaultValue={editingBot.instructions || ''}
                          key={`bi-${editingBot.id}`}
                          onBlur={async (e) => {
                            await api.researchbotUpdateBot(editingBot.id, { instructions: e.target.value });
                            onRefresh();
                          }}
                        />
                      </label>
                      {!editingBot.isMain && (
                        <button
                          type="button"
                          className="bt-soft bt-soft-sm bt-danger"
                          onClick={async () => {
                            await api.researchbotDeleteBot(editingBot.id);
                            onRefresh();
                          }}
                        >
                          删除此 Bot
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {page === 'groups' && (
                <div className="dsb-split-edit">
                  <div className="bt-set-card dsb-pick-list">
                    {snapshot.groups.length === 0 ? (
                      <div className="bt-empty">暂无群聊</div>
                    ) : (
                      snapshot.groups.map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          className="bt-set-row"
                          onClick={() => setEditGroupId(g.id)}
                        >
                          <span className="bt-set-copy">
                            <span>{g.name}</span>
                            <span className="bt-set-hint">{g.members.length} 位成员</span>
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                  {editingGroup && (
                    <div className="bt-set-card dsb-pad-card">
                      <label className="bt-field">
                        <span className="bt-field-label">群聊名称</span>
                        <input
                          className="bt-input"
                          defaultValue={editingGroup.name}
                          key={`gn-${editingGroup.id}`}
                          onBlur={async (e) => {
                            await api.researchbotUpdateGroup(editingGroup.id, { name: e.target.value.trim() });
                            onRefresh();
                          }}
                        />
                      </label>
                      <label className="bt-field">
                        <span className="bt-field-label">回复模式</span>
                        <RxSelect
                          className="bt-input"
                          value={editingGroup.mode}
                          onChange={async (e) => {
                            await api.researchbotUpdateGroup(editingGroup.id, {
                              mode: e.target.value === 'everyone' ? 'everyone' : 'admin',
                            });
                            onRefresh();
                          }}
                        >
                          <option value="admin">由管理员统筹分工</option>
                          <option value="everyone">全员依次回应</option>
                        </RxSelect>
                      </label>
                      <div className="bt-field">
                        <span className="bt-field-label">群工作区目录</span>
                        <div className="dsb-inline-row">
                          <input
                            className="bt-input"
                            defaultValue={editingGroup.workDir || ''}
                            key={`gw-${editingGroup.id}-${editingGroup.workDir || ''}`}
                            placeholder="留空则使用该群专属工作区"
                            onBlur={async (e) => {
                              await api.researchbotUpdateGroup(editingGroup.id, { workDir: e.target.value.trim() });
                              onRefresh();
                            }}
                          />
                          <button
                            type="button"
                            className="bt-soft bt-soft-sm"
                            onClick={async () => {
                              const bridge = (window as Window & { __READX_SYNC__?: { chooseFolder?: () => Promise<string | null> } }).__READX_SYNC__;
                              const picked = await bridge?.chooseFolder?.();
                              if (picked) {
                                await api.researchbotUpdateGroup(editingGroup.id, { workDir: picked });
                                onRefresh();
                              }
                            }}
                          >
                            选择文件夹
                          </button>
                        </div>
                      </div>
                      <label className="bt-field">
                        <span className="bt-field-label">群公告</span>
                        <textarea
                          className="bt-input bt-input-area"
                          defaultValue={editingGroup.notice || ''}
                          key={`gno-${editingGroup.id}`}
                          onBlur={async (e) => {
                            await api.researchbotUpdateGroup(editingGroup.id, { notice: e.target.value });
                            onRefresh();
                          }}
                        />
                      </label>
                      <div className="bt-field">
                        <span className="bt-field-label">群成员</span>
                        <div className="dsb-pick-chips">
                          {snapshot.bots.map((b) => {
                            const inGrp = editingGroup.members.includes(b.id);
                            return (
                              <button
                                key={b.id}
                                type="button"
                                className="bt-main-pill"
                                aria-pressed={inGrp}
                                onClick={async () => {
                                  const next = inGrp
                                    ? editingGroup.members.filter((x) => x !== b.id)
                                    : [...editingGroup.members, b.id];
                                  if (next.length > 0) {
                                    await api.researchbotUpdateGroup(editingGroup.id, { members: next });
                                    onRefresh();
                                  }
                                }}
                              >
                                <BotMark bot={b} size={18} badge={false} />
                                <span>{b.name}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="bt-soft bt-soft-sm bt-danger"
                        onClick={async () => {
                          await api.researchbotDeleteGroup(editingGroup.id);
                          onRefresh();
                        }}
                      >
                        删除此群聊
                      </button>
                    </div>
                  )}
                </div>
              )}

              {page === 'schedules' && (
                <div className="bt-set-section">
                  <h3>所有定时任务 · {snapshot.schedules.length}</h3>
                  <div className="bt-set-card">
                    {snapshot.schedules.length === 0 ? (
                      <div className="bt-empty">暂无定时任务，可在各 Bot 详情面板添加</div>
                    ) : (
                      snapshot.schedules.map((sc) => (
                        <div key={sc.id} className="bt-set-row">
                          <span className="bt-set-copy">
                            <span>{sc.title}</span>
                            <span className="bt-set-hint">
                              目标：{botsById[sc.targetId]?.name ?? sc.targetId} · 间隔 {sc.intervalSec}s
                            </span>
                          </span>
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
                      ))
                    )}
                  </div>
                </div>
              )}

              {page === 'mcp' && <McpSettingsSection />}

              {page === 'secrets' && (
                <div className="bt-set-section">
                  <h3>安全密钥凭据</h3>
                  <div className="bt-set-card dsb-pad-card">
                    <div className="dsb-grid2">
                      <input
                        className="bt-input"
                        placeholder="变量名（如 GITHUB_TOKEN）"
                        value={secName}
                        onChange={(e) => setSecName(e.target.value)}
                      />
                      <input
                        type="password"
                        className="bt-input"
                        placeholder="密钥值"
                        value={secVal}
                        onChange={(e) => setSecVal(e.target.value)}
                      />
                    </div>
                    <div className="dsb-card-actions">
                      <LabTactileButton
                        variant="primary"
                        size="sm"
                        disabled={!secName.trim() || !secVal.trim()}
                        onClick={async () => {
                          if (!secName.trim() || !secVal.trim()) return;
                          await api.researchbotSaveSecret(secName.trim(), secVal.trim(), 'env');
                          setSecName('');
                          setSecVal('');
                          onRefresh();
                        }}
                      >
                        保存密钥
                      </LabTactileButton>
                    </div>
                  </div>
                  <div className="bt-set-card">
                    {snapshot.secrets.map((s) => (
                      <div key={s.name} className="bt-set-row">
                        <span className="bt-set-copy">
                          <span>$DSH_SECRET_{s.name}</span>
                          <span className="bt-set-hint">{s.masked}</span>
                        </span>
                        <button
                          type="button"
                          className="bt-more"
                          onClick={async () => {
                            await api.researchbotDeleteSecret(s.name);
                            onRefresh();
                          }}
                        >
                          删除
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {page === 'usage' && (
                <>
                  <div className="bt-ov-tiles">
                    <div className="bt-ov-tile">
                      <div className="bt-ov-tile-head">总消耗 Token</div>
                      <div className="bt-ov-value">
                        {fmtTok((usageSummary?.totalInputTokens ?? 0) + (usageSummary?.totalOutputTokens ?? 0))}
                      </div>
                    </div>
                    <div className="bt-ov-tile">
                      <div className="bt-ov-tile-head">Prefix 缓存命中</div>
                      <div className="bt-ov-value">{usageSummary?.cacheHitRate ?? 0}%</div>
                    </div>
                    <div className="bt-ov-tile">
                      <div className="bt-ov-tile-head">近 7 天调用次数</div>
                      <div className="bt-ov-value">{usageSummary?.totalCalls ?? 0}</div>
                    </div>
                  </div>
                  <div className="bt-set-section">
                    <h3>按 Bot 用量明细</h3>
                    <div className="bt-set-card">
                      {(usageSummary?.byBot ?? []).length === 0 ? (
                        <div className="bt-empty">暂无调用记录</div>
                      ) : (
                        (usageSummary?.byBot ?? []).map((u) => (
                          <div key={u.botId} className="bt-set-row">
                            <span className="bt-set-copy">
                              <span>{u.botName}</span>
                              <span className="bt-set-hint">
                                {u.calls} 次调用 · 缓存命中 {u.cacheHitRate}%
                              </span>
                            </span>
                            <span>{fmtTok(u.inputTokens + u.outputTokens)} tok</span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
              )}

              {page === 'compute' && (
                <ComputeNodesSettingsPanel
                  nodes={snapshot.computeNodes ?? [{ id: 'local', name: '本机算力 (Local)', kind: 'local', authKind: 'local' }]}
                  onRefresh={onRefresh}
                />
              )}

              {page === 'about' && (
                <div className="bt-set-section">
                  <div className="bt-set-card dsb-pad-card">
                    <h3>ReadX Lab</h3>
                    <div className="bt-kv">
                      <span>内核架构</span>
                      <span>持久身份 Bot 团队 + Coordination DB + DeepView + SSE Cursor</span>
                    </div>
                    <div className="bt-kv">
                      <span>工具能力</span>
                      <span>多 Bot 创建/派活、群聊/目标、三层记忆、定时调度、沙盒读写、ReadX 文献直连</span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
