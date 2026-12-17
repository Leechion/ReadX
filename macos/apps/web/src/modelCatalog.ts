/**
 * 模型目录解析：把服务商返回的模型代号（如 workbuddy/deepseek-v4.1-flash、qoder-cn/qmodel_latest）
 * 映射为真实展示名、所属供应商分组、上下文窗口与模型品牌图标。
 *
 * 优先使用服务端从 Magpie /v1/models 实时拿到的元数据（displayName / ownedBy / contextLength / free）；
 * 没有元数据时（例如只拿到旧缓存或用户手工填写的代号）才按已知别名与命名规则回退。
 */

export type ModelBrand =
  | 'deepseek'
  | 'minimax'
  | 'qwen'
  | 'glm'
  | 'hunyuan'
  | 'kimi'
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'mistral'
  | 'doubao'
  | 'stepfun'
  | 'xai'
  | 'llama'
  | 'cohere'
  | 'yi'
  | 'baichuan'
  | 'wenxin'
  | 'spark'
  | 'generic';

export interface ModelCatalogEntry {
  id: string;
  displayName?: string;
  label?: string;
  ownedBy?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  free?: boolean;
  reasoning?: boolean;
  reasoningLevels?: string[];
}

export interface ResolvedModel {
  id: string;
  name: string;
  brand: ModelBrand;
  group?: string;
  contextLabel?: string;
  contextLength?: number;
  free?: boolean;
  reasoning?: boolean;
  reasoningLevels?: string[];
  /** 是否命中了服务端返回的模型元数据（而非仅靠代号推断）。 */
  hasMetadata: boolean;
}

export const REASONING_LEVEL_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const EFFORT_LABELS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
};

export function normalizeReasoningLevels(levels?: ReadonlyArray<string> | null): string[] {
  if (!levels?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of levels) {
    const level = raw.trim().toLowerCase();
    if (!level || seen.has(level)) continue;
    seen.add(level);
    out.push(level);
  }
  return out;
}

export function reasoningEffortLabel(value: string): string {
  return EFFORT_LABELS[value] ?? value;
}

export interface ModelReasoningInfo {
  /** 是否拿到了该模型的推理档位元数据（服务端目录或显式 reasoning=false）。 */
  known: boolean;
  /** 模型是否支持推理强度调节。 */
  supported: boolean;
  levels: string[];
  /** 是否由旧 fallback（通用 low/medium/high）生成，而不是模型自身档位。 */
  fallback: boolean;
}

/** 解析模型自身支持的推理档位；不编造未返回的档位。 */
export function resolveModelReasoning(model?: ResolvedModel | null, fallbackLevels?: ReadonlyArray<string>): ModelReasoningInfo {
  const levels = normalizeReasoningLevels(model?.reasoningLevels);
  if (levels.length > 0) return { known: true, supported: true, levels, fallback: false };
  if (model?.hasMetadata) {
    if (model.reasoning === false) return { known: true, supported: false, levels: [], fallback: false };
    if (model.reasoning === true) return { known: true, supported: true, levels: [], fallback: false };
  }
  if (fallbackLevels?.length) {
    return { known: false, supported: true, levels: normalizeReasoningLevels(fallbackLevels), fallback: true };
  }
  return { known: false, supported: false, levels: [], fallback: false };
}

const KNOWN_MODEL_NAMES: Record<string, string> = {
  'workbuddy/hy4flash-free': 'Hy4 flash (FREE)',
  'workbuddy/minimax-m4': 'MiniMax-M4',
  'workbuddy/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'workbuddy/glm-5.3-flash': 'GLM-5.3-Flash',
  'qoder-cn/qmodel_latest': 'Qwen4-Max',
  'qoder-cn/qfmodel': 'Qwen3.8-Flash',
  'qoder-cn/dfmodel': 'DeepSeek-Flash',
  'qoder-cn/gfmodel': 'GLM-5.3-Flash',
  'hy4flash-free': 'Hy4 flash (FREE)',
  'minimax-m4': 'MiniMax-M4',
  'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'glm-5.3-flash': 'GLM-5.3-Flash',
  'qmodel_latest': 'Qwen4-Max',
  'qwen4-max': 'Qwen4-Max',
  'qwen3.8-flash': 'Qwen3.8-Flash',
  'deepseek-flash': 'DeepSeek-Flash',
};

const PROVIDER_GROUP_NAMES: Record<string, string> = {
  workbuddy: 'WorkBuddy',
  'qoder-cn': 'Qoder CN',
  qoder: 'Qoder',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  qwencloud: 'Qwen Cloud',
  alibaba: 'Alibaba',
  moonshot: 'Moonshot',
  zhipu: 'Zhipu',
  'z-ai': 'Z.ai',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  gemini: 'Google',
  xai: 'xAI',
  ollama: 'Ollama',
  siliconflow: 'SiliconFlow',
  openrouter: 'OpenRouter',
};

function providerGroupLabel(ownedBy: string): string {
  const key = ownedBy.trim().toLowerCase();
  if (PROVIDER_GROUP_NAMES[key]) return PROVIDER_GROUP_NAMES[key];
  return key
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => (/^(cn|ai|us|uk)$/i.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

/** 模型代号里最后一个路径段（去掉 workbuddy/、qoder-cn/ 等渠道前缀）。 */
export function modelCodeTail(id: string): string {
  const trimmed = id.trim();
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function matchBrandText(text: string): ModelBrand {
  if (/deepseek|dfmodel/.test(text)) return 'deepseek';
  if (/minimax|mini-max|abab/.test(text)) return 'minimax';
  if (/glm|zhipu|chatglm|gfmodel|codegeex/.test(text)) return 'glm';
  if (/kimi|moonshotai|moonshot/.test(text)) return 'kimi';
  if (/hunyuan|(?:^|[^a-z])hy\d|hy\d/.test(text)) return 'hunyuan';
  if (/claude|anthropic/.test(text)) return 'claude';
  if (/gemini|gemma/.test(text)) return 'gemini';
  if (/qwen|qwq|qmodel|qfmodel|tongyi/.test(text)) return 'qwen';
  if (/grok|(?:^|[^a-z])xai(?:[^a-z]|$)/.test(text)) return 'xai';
  if (/llama|meta-llama/.test(text)) return 'llama';
  if (/cohere|command-r|command-a/.test(text)) return 'cohere';
  if (/(?:^|[\/_\-])yi(?:[\-_]|$)|01-ai/.test(text)) return 'yi';
  if (/baichuan/.test(text)) return 'baichuan';
  if (/ernie|wenxin/.test(text)) return 'wenxin';
  if (/iflytek|spark/.test(text)) return 'spark';
  if (/(?:^|[^a-z])(?:gpt|chatgpt|o[134])(?:[^a-z]|$)|openai|codex/.test(text)) return 'openai';
  if (/mistral|mixtral|codestral/.test(text)) return 'mistral';
  if (/doubao|skylark|(?:^|[^a-z])seed-/.test(text)) return 'doubao';
  if (/stepfun|step[-\d]/.test(text)) return 'stepfun';
  return 'generic';
}

export function inferModelBrand(id: string, displayName = ''): ModelBrand {
  const tailText = `${modelCodeTail(id)} ${displayName}`.toLowerCase();
  const byTail = matchBrandText(tailText);
  if (byTail !== 'generic') return byTail;
  return matchBrandText(id.toLowerCase());
}

function prettifyModelCode(code: string): string {
  const tokens = code
    .replace(/_/g, '-')
    .replace(/:/g, '-')
    .split('-')
    .map((token) => token.trim())
    .filter(Boolean);
  if (!tokens.length) return code;
  const mapped = tokens.map((token) => {
    const lower = token.toLowerCase();
    if (lower === 'gpt') return 'GPT';
    if (lower === 'glm') return 'GLM';
    if (lower === 'qwen' || lower === 'qwen4') return lower === 'qwen4' ? 'Qwen4' : 'Qwen';
    if (lower === 'deepseek') return 'DeepSeek';
    if (lower === 'minimax') return 'MiniMax';
    if (lower === 'claude') return 'Claude';
    if (lower === 'gemini') return 'Gemini';
    if (lower === 'kimi') return 'Kimi';
    if (lower === 'mistral') return 'Mistral';
    if (lower === 'moonshot') return 'Moonshot';
    if (lower === 'llama') return 'Llama';
    if (lower === 'hunyuan') return 'Hunyuan';
    if (lower === 'ai') return 'AI';
    if (lower === 'xai') return 'xAI';
    if (lower === 'yi') return 'Yi';
    if (lower === 'iflytek') return 'iFlytek';
    if (/^[a-z]v?\d+(?:\.\d+)*$/i.test(token)) return token.charAt(0).toUpperCase() + token.slice(1);
    if (/^\d+(?:\.\d+)*[bk]$/i.test(token)) return token.toUpperCase();
    if (/^\d/.test(token)) return token;
    return token.charAt(0).toUpperCase() + token.slice(1);
  });
  // 合并连续的数字段：claude-sonnet-4-5 → Claude Sonnet 4.5，doubao-1-5-pro → Doubao 1.5 Pro
  const merged: string[] = [];
  for (let i = 0; i < mapped.length; i += 1) {
    const cur = mapped[i] ?? '';
    const next = mapped[i + 1];
    if (/^\d+$/.test(cur) && next !== undefined && /^\d+$/.test(next)) {
      let version = cur;
      let j = i + 1;
      while (j < mapped.length && /^\d+$/.test(mapped[j] ?? '')) {
        version += `.${mapped[j]}`;
        j += 1;
      }
      merged.push(version);
      i = j - 1;
      continue;
    }
    merged.push(cur);
  }
  const head = merged[0] ?? '';
  const second = merged[1] ?? '';
  if (head === 'GPT' && merged.length > 1 && /^\d/.test(second)) return `GPT-${merged.slice(1).join(' ')}`;
  if ((head === 'GLM' || head === 'MiniMax') && merged.length > 1) return `${head}-${merged.slice(1).join('-')}`;
  return merged.join(' ');
}

/** 没有实时元数据时按代号推断展示名。 */
export function inferModelDisplayName(id: string): string {
  const trimmed = id.trim();
  const tail = modelCodeTail(trimmed);
  const known = KNOWN_MODEL_NAMES[trimmed.toLowerCase()] ?? KNOWN_MODEL_NAMES[tail.toLowerCase()];
  if (known) return known;
  // 已经是人类可读名称（含大写品牌写法）时不重排，如 "MiniMax-M4"、"Qwen4-Max"。
  if (/[A-Z]/.test(tail.slice(1)) && !tail.includes('_') && !/^[a-z0-9.-]+$/.test(tail)) return tail;
  if (/[A-Z]/.test(tail.slice(1)) && !tail.includes('_') && /^[A-Z]/.test(tail)) return tail;
  return prettifyModelCode(tail);
}

/** 与 Magpie 界面一致：1,000,000 → 1M，960,000 → 960K。 */
export function formatContextWindow(tokens?: number): string | undefined {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 999_500) {
    const millions = tokens / 1_000_000;
    const rounded = Math.round(millions * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded}M`;
  }
  if (tokens >= 1_000) {
    const thousands = Math.round(tokens / 1_000);
    return `${thousands}K`;
  }
  return String(tokens);
}

export function resolveModel(id: string, catalog?: ReadonlyArray<ModelCatalogEntry> | null): ResolvedModel {
  const key = id.trim();
  const lower = key.toLowerCase();
  const entry = catalog?.find((item) => item.id.trim().toLowerCase() === lower);
  const rawLabel = entry?.label ?? '';
  const labelName = rawLabel ? (rawLabel.split('·')[0] ?? '').trim() : '';
  const name =
    entry?.displayName?.trim() ||
    labelName ||
    inferModelDisplayName(key) ||
    key;
  const ownedBy = entry?.ownedBy?.trim() || (key.includes('/') ? key.slice(0, key.indexOf('/')) : '');
  const group = ownedBy ? providerGroupLabel(ownedBy) : undefined;
  const contextLength = entry?.contextLength && entry.contextLength > 0 ? entry.contextLength : undefined;
  const reasoningLevels = normalizeReasoningLevels(entry?.reasoningLevels);
  const reasoning = entry ? (entry.reasoning === false ? false : (entry.reasoning === true || reasoningLevels.length > 0 ? true : undefined)) : undefined;
  return {
    id: key,
    name,
    brand: inferModelBrand(key, name),
    group,
    contextLabel: formatContextWindow(contextLength),
    contextLength,
    free: entry?.free || undefined,
    reasoning,
    reasoningLevels,
    hasMetadata: !!entry,
  };
}

/** 解析 DS-Bot 服务商模型（name 与 id 相同时视为没有真实展示名）。 */
export function resolveProviderModel(model: {
  id: string;
  name?: string;
  contextLength?: number;
  free?: boolean;
  reasoning?: boolean;
  ownedBy?: string;
  efforts?: string[];
}): ResolvedModel {
  const displayName = model.name && model.name.trim() && model.name.trim() !== model.id.trim() ? model.name.trim() : undefined;
  return resolveModel(model.id, [{
    id: model.id,
    displayName,
    contextLength: model.contextLength,
    free: model.free,
    reasoning: model.reasoning,
    reasoningLevels: model.efforts,
    ownedBy: model.ownedBy,
  }]);
}

export interface ModelGroup {
  label: string;
  items: ResolvedModel[];
}

/** 按供应商分组，保留模型目录原始顺序（例如 WorkBuddy → Qoder CN）。 */
export function groupModelsByProvider(models: ResolvedModel[]): ModelGroup[] {
  const groups: ModelGroup[] = [];
  const byLabel = new Map<string, ModelGroup>();
  for (const model of models) {
    const label = model.group || '';
    let group = byLabel.get(label);
    if (!group) {
      group = { label, items: [] };
      byLabel.set(label, group);
      groups.push(group);
    }
    group.items.push(model);
  }
  return groups;
}
