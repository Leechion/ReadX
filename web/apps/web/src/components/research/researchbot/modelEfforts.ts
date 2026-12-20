import type { DSRosterSnapshot } from '@cbct/shared';
import { normalizeReasoningLevels } from '../../../modelCatalog';

/** 从 DS-Bot roster 里按模型引用找该模型自身支持的推理档位。 */
export function modelRefEfforts(
  snapshot: Pick<DSRosterSnapshot, 'providers' | 'prefs'> | null | undefined,
  modelRef?: string | null,
  fallbackRef?: string | null,
): string[] | undefined {
  if (!snapshot) return undefined;
  const ref = (modelRef || fallbackRef || '').trim();
  if (!ref) return undefined;
  const slash = ref.indexOf('/');
  if (slash <= 0) return undefined;
  const providerId = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  const provider = (snapshot.providers ?? []).find(
    (p) => p.id === providerId || Boolean(p.aliasIds?.includes(providerId)),
  );
  const model = provider?.models?.find((m) => m.id === modelId);
  const levels = normalizeReasoningLevels(model?.efforts);
  return levels.length ? levels : undefined;
}

/** 从 DS-Bot roster 里按模型引用读取真实的上下文窗口上限（如 1M = 1000000）；未声明时回落 128000。 */
export function modelRefContextLength(
  snapshot: Pick<DSRosterSnapshot, 'providers' | 'prefs'> | null | undefined,
  modelRef?: string | null,
  fallbackRef?: string | null,
): number {
  const DEFAULT_CTX = 128000;
  if (!snapshot) return DEFAULT_CTX;
  const ref = (modelRef || fallbackRef || '').trim();
  if (!ref) return DEFAULT_CTX;
  const slash = ref.indexOf('/');
  if (slash <= 0) return DEFAULT_CTX;
  const providerId = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  const provider = (snapshot.providers ?? []).find(
    (p) => p.id === providerId || Boolean(p.aliasIds?.includes(providerId)),
  );
  const model = provider?.models?.find((m) => m.id === modelId);
  if (model && typeof model.contextLength === 'number' && model.contextLength > 0) {
    return model.contextLength;
  }
  return DEFAULT_CTX;
}

/** 模型没有明确当前档位时，用模型支持档位里最接近默认的一档展示。 */
export function defaultEffortForLevels(levels?: string[] | null): string {
  if (!levels?.length) return 'medium';
  if (levels.includes('medium')) return 'medium';
  if (levels.includes('high')) return 'high';
  return levels[0] ?? 'medium';
}

/** 当前档位不被目标模型支持时，选一个目标模型支持的档位（优先 medium → high → 最低档）。 */
export function pickEffortForLevels(current: string | undefined | null, levels?: string[] | null): string {
  const trimmed = (current ?? '').trim().toLowerCase();
  if (!levels?.length) return trimmed || 'medium';
  if (trimmed && levels.includes(trimmed)) return trimmed;
  return defaultEffortForLevels(levels);
}
