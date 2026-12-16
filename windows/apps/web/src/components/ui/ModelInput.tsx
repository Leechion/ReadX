import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import { groupModelsByProvider, resolveModel, type ModelCatalogEntry } from '../../modelCatalog';
import { ModelBrandIcon } from '../ModelBrandIcon';
import { Icon } from './Icon';

/** 这些渠道没有 /models 列表接口，输入框保持手动填写。 */
const CLI_ONLY = new Set(['claude', 'kimi']);
const cache = new Map<string, { models: string[]; catalog: ModelCatalogEntry[] }>();

export interface ModelInputProps {
  value: string;
  onChange: (next: string) => void;
  provider: string;
  baseURL: string;
  apiKey?: string;
  placeholder?: string;
  disabled?: boolean;
  initialModels?: string[];
  initialCatalog?: ModelCatalogEntry[];
  onCatalogLoaded?: (models: string[], catalog: ModelCatalogEntry[]) => void;
  'aria-label'?: string;
}

/**
 * 模型输入 + 富下拉：输入仍可直接编辑模型代号；
 * 聚焦/点击时读取当前渠道的 /v1/models，并按统一设计展示品牌图标、模型展示名与上下文长度。
 */
export function ModelInput({
  value,
  onChange,
  provider,
  baseURL,
  apiKey,
  placeholder,
  disabled,
  initialModels,
  initialCatalog,
  onCatalogLoaded,
  'aria-label': ariaLabel,
}: ModelInputProps) {
  const onCatalogLoadedRef = useRef(onCatalogLoaded);
  onCatalogLoadedRef.current = onCatalogLoaded;
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [models, setModels] = useState<string[]>(() => initialModels ?? []);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>(() => initialCatalog ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);
  const channelKey = `${provider}|${baseURL.replace(/\/+$/, '')}`;
  const lastChannel = useRef(channelKey);
  const canList = !!provider && !CLI_ONLY.has(provider);

  useEffect(() => {
    if (lastChannel.current === channelKey) return;
    lastChannel.current = channelKey;
    requestId.current += 1;
    const cached = cache.get(channelKey);
    setModels(cached?.models ?? []);
    setCatalog(cached?.catalog ?? []);
    setError('');
    setLoading(false);
  }, [channelKey]);

  useEffect(() => {
    if (disabled || !canList) return;
    if (initialModels?.length || models.length > 0) {
      onCatalogLoadedRef.current?.(models, catalog);
      return;
    }
    void loadModels(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelKey, disabled]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const loadModels = async (force = false) => {
    if (!canList) return;
    if (!force && !initialModels && models.length > 0) return;
    const cached = cache.get(channelKey);
    if (!force && cached && cached.models.length > 0) {
      setModels(cached.models);
      setCatalog(cached.catalog);
      onCatalogLoadedRef.current?.(cached.models, cached.catalog);
      return;
    }
    const seq = ++requestId.current;
    setLoading(true);
    setError('');
    try {
      const result = await api.listModels({ provider, baseURL, apiKey: apiKey?.trim() || undefined, refresh: force });
      if (seq !== requestId.current) return;
      const nextCatalog: ModelCatalogEntry[] = [...(result.modelCatalog ?? [])];
      if (result.catalog?.length) {
        for (const item of result.catalog) nextCatalog.push({ id: item.model, displayName: item.displayName });
      }
      cache.set(channelKey, { models: result.models, catalog: nextCatalog });
      setModels(result.models);
      setCatalog(nextCatalog);
      onCatalogLoadedRef.current?.(result.models, nextCatalog);
    } catch (cause) {
      if (seq !== requestId.current) return;
      setModels([]);
      setCatalog([]);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === requestId.current) setLoading(false);
    }
  };

  const resolvedAll = useMemo(() => models.map((id) => resolveModel(id, catalog)), [models, catalog]);
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? resolvedAll.filter((item) => item.id.toLowerCase().includes(needle) || item.name.toLowerCase().includes(needle) || (item.group ?? '').toLowerCase().includes(needle))
    : resolvedAll;
  const groups = groupModelsByProvider(filtered);
  const grouped = groups.some((group) => group.label);
  const selected = value.trim() ? resolveModel(value, catalog) : undefined;

  const choose = (id: string) => {
    onChange(id);
    setQuery('');
    setOpen(false);
  };

  const showMenu = open && canList && !disabled;

  return (
    <div className={`rx-model-combo${showMenu ? ' is-open' : ''}`} ref={rootRef}>
      <div className="rx-model-combo-field">
        {value.trim() ? (
          <span className="rx-model-combo-leading">
            <ModelBrandIcon modelId={selected?.id ?? value.trim()} displayName={selected?.name} size={16} />
          </span>
        ) : null}
        <input
          className={`rx-model-combo-input${value.trim() ? ' has-icon' : ''}`}
          value={value}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-expanded={showMenu}
          aria-controls={showMenu ? listId : undefined}
          placeholder={placeholder}
          title={selected && selected.name !== selected.id ? `${selected.name}${selected.contextLabel ? ` · ${selected.contextLabel}` : ''}（${selected.id}）` : value}
          onChange={(event) => {
            onChange(event.target.value);
            setQuery(event.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            setOpen(true);
            setQuery('');
            if (!CLI_ONLY.has(provider)) void loadModels(false);
          }}
          onClick={() => {
            setOpen(true);
            if (!CLI_ONLY.has(provider) && !models.length) void loadModels(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false);
            if (event.key === 'Enter' && filtered.length === 1) {
              event.preventDefault();
              choose(filtered[0]?.id ?? value);
            }
          }}
        />
        {canList ? (
          <button
            type="button"
            className="rx-model-combo-caret"
            disabled={disabled}
            aria-label="展开或刷新模型列表"
            title={loading ? '正在读取模型列表…' : '展开模型列表'}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (showMenu) {
                setOpen(false);
                return;
              }
              setQuery('');
              setOpen(true);
              void loadModels(false);
            }}
          >
            {loading ? <span className="rx-model-combo-loading" aria-hidden="true" /> : <Icon name="down" size={13} />}
          </button>
        ) : null}
      </div>
      {showMenu ? (
        <div className="rx-model-combo-menu" id={listId} role="listbox" aria-label="模型列表">
          <div className="rx-model-combo-menu-head">
            <span>{loading ? '正在读取模型…' : `${resolvedAll.length} 个模型`}</span>
            <button
              type="button"
              className="rx-model-combo-refresh"
              disabled={loading}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void loadModels(true)}
            >
              刷新
            </button>
          </div>
          <div className="rx-model-combo-scroll">
            {loading && !resolvedAll.length ? <p className="rx-model-combo-empty">正在读取模型列表…</p> : null}
            {error && !resolvedAll.length ? <p className="rx-model-combo-empty text-bad">{error}</p> : null}
            {filtered.length === 0 && !loading && !error ? <p className="rx-model-combo-empty">没有匹配的模型</p> : null}
            {grouped
              ? groups.map((group) => (
                  <div key={group.label || 'ungrouped'} className="rx-model-combo-group">
                    {group.label ? (
                      <div className="rx-model-combo-group-head">
                        <span>{group.label}</span>
                        <span>{group.items.length}</span>
                      </div>
                    ) : null}
                    {group.items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={item.id === value}
                        className={`rx-model-combo-item${item.id === value ? ' active' : ''}`}
                        title={item.id}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => choose(item.id)}
                      >
                        <ModelBrandIcon modelId={item.id} displayName={item.name} size={18} />
                        <span className="rx-model-combo-item-name">{item.name}</span>
                        {item.free ? <span className="rx-model-combo-free">FREE</span> : null}
                        <span className="rx-model-combo-item-meta">
                          {item.contextLabel ? <span>{item.contextLabel}</span> : null}
                          {item.id === value ? <Icon name="check" size={14} /> : null}
                        </span>
                      </button>
                    ))}
                  </div>
                ))
              : filtered.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={item.id === value}
                    className={`rx-model-combo-item${item.id === value ? ' active' : ''}`}
                    title={item.id}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(item.id)}
                  >
                    <ModelBrandIcon modelId={item.id} displayName={item.name} size={18} />
                    <span className="rx-model-combo-item-name">{item.name}</span>
                    {item.free ? <span className="rx-model-combo-free">FREE</span> : null}
                    <span className="rx-model-combo-item-meta">
                      {item.contextLabel ? <span>{item.contextLabel}</span> : null}
                      {item.id === value ? <Icon name="check" size={14} /> : null}
                    </span>
                  </button>
                ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
