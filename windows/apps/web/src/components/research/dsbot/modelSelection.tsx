import { useMemo, useState } from 'react';
import type { DSProvider, DSProviderModel, DSTeamPrefs } from '@cbct/shared';
import type { ModelSelectEntry, ModelSelectGroup } from '../../ui/ModelSelect';
import { Check, Search, X } from 'lucide-react';
import { ModelBrandIcon } from '../../ModelBrandIcon';
import {
  resolveModel,
  resolveProviderModel,
  type ModelBrand,
  type ModelCatalogEntry,
  type ResolvedModel,
} from '../../../modelCatalog';

export interface VendorMeta {
  key: string;
  label: string;
  brand: ModelBrand;
  order: number;
}

const BRAND_VENDOR_MAP: Record<ModelBrand, { label: string; order: number }> = {
  deepseek: { label: 'DeepSeek', order: 1 },
  glm: { label: '智谱 GLM', order: 2 },
  qwen: { label: '通义千问 Qwen', order: 3 },
  gemini: { label: 'Google Gemini', order: 4 },
  kimi: { label: 'Kimi (Moonshot)', order: 5 },
  minimax: { label: 'MiniMax', order: 6 },
  hunyuan: { label: '腾讯混元', order: 7 },
  claude: { label: 'Anthropic Claude', order: 8 },
  openai: { label: 'OpenAI', order: 9 },
  doubao: { label: '字节豆包', order: 10 },
  stepfun: { label: '阶跃星辰 Step', order: 11 },
  xai: { label: 'xAI Grok', order: 12 },
  llama: { label: 'Meta Llama', order: 13 },
  mistral: { label: 'Mistral', order: 14 },
  yi: { label: '零一万物 Yi', order: 15 },
  baichuan: { label: '百川', order: 16 },
  wenxin: { label: '百度文心', order: 17 },
  spark: { label: '讯飞星火', order: 18 },
  cohere: { label: 'Cohere', order: 19 },
  generic: { label: '其他模型', order: 99 },
};

const GENERIC_CHANNEL_GROUPS = new Set([
  'workbuddy',
  'qoder',
  'qoder cn',
  'magpie',
  'openai',
  'custom',
  'default',
  'unknown',
]);

export function resolveVendorForModel(resolved: ResolvedModel): VendorMeta {
  if (resolved.brand !== 'generic') {
    const meta = BRAND_VENDOR_MAP[resolved.brand];
    return {
      key: resolved.brand,
      label: meta.label,
      brand: resolved.brand,
      order: meta.order,
    };
  }
  const group = (resolved.group ?? '').trim();
  if (group && !GENERIC_CHANNEL_GROUPS.has(group.toLowerCase())) {
    return {
      key: `group:${group.toLowerCase()}`,
      label: group,
      brand: 'generic',
      order: 50,
    };
  }
  return {
    key: 'generic',
    label: BRAND_VENDOR_MAP.generic.label,
    brand: 'generic',
    order: 99,
  };
}

/** 判断用户是否已主动保存/挑选过模型（自定义服务商或在 selectedModelsByProvider 中勾选）。 */
export function hasUserCuratedModels(
  providers: ReadonlyArray<DSProvider>,
  prefs?: Pick<DSTeamPrefs, 'selectedModelsByProvider'> | null,
): boolean {
  const pickedMap = prefs?.selectedModelsByProvider ?? {};
  const hasMapEntry = providers.some(
    (p) => p.enabled && Array.isArray(pickedMap[p.id]) && (pickedMap[p.id]?.length ?? 0) > 0,
  );
  if (hasMapEntry) return true;
  return providers.some((p) => p.enabled && !p.readOnly && (p.models?.length ?? 0) > 0);
}

/** 根据用户在 prefs.selectedModelsByProvider 中勾选的清单返回该服务商实际启用的模型。 */
export function getEffectiveProviderModels(
  provider: Pick<DSProvider, 'id' | 'enabled' | 'readOnly' | 'models' | 'defaultModel'>,
  prefs?: Pick<DSTeamPrefs, 'selectedModelsByProvider'> | null,
  allProviders?: ReadonlyArray<DSProvider>,
): DSProviderModel[] {
  const all = provider.models ?? [];
  const selectedIds = prefs?.selectedModelsByProvider?.[provider.id];
  if (Array.isArray(selectedIds)) {
    const allow = new Set(selectedIds.map((id) => id.trim()).filter(Boolean));
    return all.filter((m) => allow.has(m.id.trim()));
  }
  // ReadX 只读桥接服务商在用户未主动挑选前，只返回当前配置里实际保存的 defaultModel（若已有自选模型则隐藏未挑选池）。
  if (provider.readOnly) {
    if (allProviders && hasUserCuratedModels(allProviders, prefs)) {
      return [];
    }
    const defId = (provider.defaultModel ?? '').trim();
    if (defId) {
      const hit = all.find((m) => m.id === defId);
      return hit ? [hit] : [];
    }
    return all.slice(0, 1);
  }
  return all;
}

/**
 * 为 Bot / 批量切换 / 全局默认构建按服务商分类的选项组：
 * 一旦用户挑选或保存过模型，就严格只加载用户勾选/保存的模型。
 */
export function getCuratedBatchModelGroups(
  providers: ReadonlyArray<DSProvider>,
  prefs?: Pick<DSTeamPrefs, 'selectedModelsByProvider'> | null,
): ModelSelectGroup[] {
  const curated = hasUserCuratedModels(providers, prefs);
  const buckets = new Map<string, { order: number; label: string; entries: ModelSelectEntry[] }>();
  const seenRefs = new Set<string>();

  for (const p of providers) {
    if (!p.enabled) continue;
    const pickedIds = prefs?.selectedModelsByProvider?.[p.id];
    if (curated && p.readOnly && !Array.isArray(pickedIds)) continue;
    const models = getEffectiveProviderModels(p, prefs, providers);
    for (const m of models) {
      const ref = `${p.id}/${m.id}`;
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      const resolved = resolveProviderModel(m);
      const vendor = resolveVendorForModel(resolved);
      let bucket = buckets.get(vendor.key);
      if (!bucket) {
        bucket = { order: vendor.order, label: vendor.label, entries: [] };
        buckets.set(vendor.key, bucket);
      }
      bucket.entries.push({
        value: ref,
        modelId: m.id,
        name: resolved.name,
        contextLabel: resolved.contextLabel,
        badge: resolved.free ? 'FREE' : undefined,
        provider: p.name,
        keywords: `${m.id} ${ref} ${vendor.label}`,
      });
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.label.localeCompare(b.label, 'zh-Hans-CN')))
    .map(({ label, entries }) => ({ label, entries }));
}

export interface VendorModelGroup {
  vendor: VendorMeta;
  items: ResolvedModel[];
}

export function groupModelsByVendor(
  models: ReadonlyArray<DSProviderModel | string>,
  catalog?: ReadonlyArray<ModelCatalogEntry> | null,
): VendorModelGroup[] {
  const buckets = new Map<string, VendorModelGroup>();
  const seenIds = new Set<string>();

  for (const item of models) {
    const id = (typeof item === 'string' ? item : item.id).trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const resolved =
      typeof item === 'string'
        ? resolveModel(id, catalog)
        : resolveProviderModel(item);
    const vendor = resolveVendorForModel(resolved);

    let bucket = buckets.get(vendor.key);
    if (!bucket) {
      bucket = { vendor, items: [] };
      buckets.set(vendor.key, bucket);
    }
    bucket.items.push(resolved);
  }

  return Array.from(buckets.values()).sort((a, b) => {
    if (a.vendor.order !== b.vendor.order) return a.vendor.order - b.vendor.order;
    return a.vendor.label.localeCompare(b.vendor.label, 'zh-Hans-CN');
  });
}

/**
 * 按服务商/模型厂商分类的多选模型面板：用户勾选哪几个就启用哪几个。
 */
export function GroupedVendorModelPicker({
  models,
  catalog,
  selectedIds,
  onChangeSelectedIds,
  actions,
}: {
  models: ReadonlyArray<DSProviderModel | string>;
  catalog?: ReadonlyArray<ModelCatalogEntry> | null;
  selectedIds: string[];
  onChangeSelectedIds: (nextIds: string[]) => void;
  actions?: React.ReactNode;
}) {
  const [search, setSearch] = useState('');
  const [vendorTab, setVendorTab] = useState<string>('all');

  const allGroups = useMemo(() => groupModelsByVendor(models, catalog), [models, catalog]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const totalCount = useMemo(
    () => allGroups.reduce((acc, g) => acc + g.items.length, 0),
    [allGroups],
  );

  const visibleGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allGroups
      .filter((g) => vendorTab === 'all' || g.vendor.key === vendorTab)
      .map((g) => ({
        ...g,
        items: q
          ? g.items.filter(
              (m) =>
                m.name.toLowerCase().includes(q) ||
                m.id.toLowerCase().includes(q) ||
                g.vendor.label.toLowerCase().includes(q),
            )
          : g.items,
      }))
      .filter((g) => g.items.length > 0);
  }, [allGroups, vendorTab, search]);

  const dupNameSet = useMemo(() => {
    const counts = new Map<string, number>();
    for (const g of allGroups) {
      for (const m of g.items) {
        counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
      }
    }
    const dups = new Set<string>();
    for (const [name, cnt] of counts) {
      if (cnt > 1) dups.add(name);
    }
    return dups;
  }, [allGroups]);

  const toggleOne = (id: string) => {
    if (selectedSet.has(id)) {
      onChangeSelectedIds(selectedIds.filter((x) => x !== id));
    } else {
      onChangeSelectedIds([...selectedIds, id]);
    }
  };

  const toggleGroup = (items: ResolvedModel[], selectAll: boolean) => {
    const ids = items.map((i) => i.id);
    const idSet = new Set(ids);
    if (selectAll) {
      const next = [...selectedIds];
      for (const id of ids) {
        if (!selectedSet.has(id)) next.push(id);
      }
      onChangeSelectedIds(next);
    } else {
      onChangeSelectedIds(selectedIds.filter((id) => !idSet.has(id)));
    }
  };

  const visibleIds = useMemo(
    () => visibleGroups.flatMap((g) => g.items.map((m) => m.id)),
    [visibleGroups],
  );

  return (
    <div className="dsb-vendor-picker">
      <div className="dsb-vendor-toolbar">
        <div className="dsb-vendor-search">
          <Search size={13} strokeWidth={1.9} aria-hidden="true" />
          <input
            type="text"
            placeholder="搜索模型名称或代号…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="筛选模型"
          />
          {search && (
            <button
              type="button"
              className="dsb-vendor-search-clear"
              onClick={() => setSearch('')}
              aria-label="清空搜索"
            >
              <X size={12} strokeWidth={2} />
            </button>
          )}
        </div>
        <div className="dsb-vendor-toolbar-ops">
          <span className="dsb-vendor-stat">
            已选 <strong>{selectedIds.length}</strong> / {totalCount}
          </span>
          {visibleIds.length > 0 && (
            <button
              type="button"
              className="bt-more"
              onClick={() => {
                const allVisibleSelected = visibleIds.every((id) => selectedSet.has(id));
                const visSet = new Set(visibleIds);
                if (allVisibleSelected) {
                  onChangeSelectedIds(selectedIds.filter((id) => !visSet.has(id)));
                } else {
                  const next = [...selectedIds];
                  for (const id of visibleIds) {
                    if (!selectedSet.has(id)) next.push(id);
                  }
                  onChangeSelectedIds(next);
                }
              }}
            >
              {visibleIds.every((id) => selectedSet.has(id)) ? '取消当前' : '全选当前'}
            </button>
          )}
          {selectedIds.length > 0 && (
            <button
              type="button"
              className="bt-more"
              onClick={() => onChangeSelectedIds([])}
            >
              清空
            </button>
          )}
          {actions}
        </div>
      </div>

      {allGroups.length > 1 && (
        <div className="dsb-vendor-tabs" role="tablist" aria-label="按服务商分类">
          <button
            type="button"
            role="tab"
            aria-selected={vendorTab === 'all'}
            className="dsb-vendor-tab"
            onClick={() => setVendorTab('all')}
          >
            <span>全部服务商</span>
            <small>{totalCount}</small>
          </button>
          {allGroups.map((g) => {
            const pickedInGroup = g.items.filter((m) => selectedSet.has(m.id)).length;
            return (
              <button
                key={g.vendor.key}
                type="button"
                role="tab"
                aria-selected={vendorTab === g.vendor.key}
                className="dsb-vendor-tab"
                onClick={() => setVendorTab(g.vendor.key)}
              >
                <ModelBrandIcon modelId={g.items[0]?.id} brand={g.vendor.brand} size={13} />
                <span>{g.vendor.label}</span>
                <small>
                  {pickedInGroup > 0 ? `${pickedInGroup}/` : ''}
                  {g.items.length}
                </small>
              </button>
            );
          })}
        </div>
      )}

      <div className="dsb-vendor-groups">
        {visibleGroups.length === 0 ? (
          <div className="dsb-vendor-empty">没有匹配的模型</div>
        ) : (
          visibleGroups.map((g) => {
            const allPicked = g.items.every((m) => selectedSet.has(m.id));
            const pickedCnt = g.items.filter((m) => selectedSet.has(m.id)).length;
            return (
              <div key={g.vendor.key} className="dsb-vendor-group">
                <div className="dsb-vendor-group-head">
                  <span className="dsb-vendor-group-title">
                    <ModelBrandIcon modelId={g.items[0]?.id} brand={g.vendor.brand} size={15} />
                    <span>{g.vendor.label}</span>
                    <small className="dsb-vendor-group-cnt">
                      {pickedCnt}/{g.items.length}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="dsb-vendor-group-toggle"
                    onClick={() => toggleGroup(g.items, !allPicked)}
                  >
                    {allPicked ? '取消本类' : '全选本类'}
                  </button>
                </div>
                <div className="dsb-vendor-pills">
                  {g.items.map((m) => {
                    const checked = selectedSet.has(m.id);
                    const showCode = dupNameSet.has(m.name);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className="bt-main-pill dsb-prv-model-pill"
                        aria-pressed={checked}
                        title={m.id}
                        onClick={() => toggleOne(m.id)}
                      >
                        <ModelBrandIcon modelId={m.id} displayName={m.name} brand={m.brand} size={15} />
                        <span>{m.name}</span>
                        {showCode && <code className="dsb-prv-model-code">{m.id}</code>}
                        {m.contextLabel ? <small>{m.contextLabel}</small> : null}
                        {m.free ? <em className="dsb-prv-free">免费</em> : null}
                        {checked && <Check size={12} strokeWidth={2.4} className="dsb-prv-check" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
