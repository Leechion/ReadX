import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AISettings, type CodexModel } from '../api/client';
import type { ModelCatalogEntry } from '../modelCatalog';

/** 支持 /models 列表的 HTTP 渠道；CLI 渠道由各自命令行决定可用模型。 */
const HTTP_PROVIDERS = new Set(['openai', 'anthropic', 'workbuddy', 'magpie']);

function buildCatalog(result: Awaited<ReturnType<typeof api.listModels>>): ModelCatalogEntry[] {
  const catalog: ModelCatalogEntry[] = [...(result.modelCatalog ?? [])];
  if (result.catalog?.length) {
    for (const item of result.catalog) {
      catalog.push({ id: item.model, displayName: item.displayName });
    }
  }
  return catalog;
}

export function useAIPreferences() {
  const [settings, setSettings] = useState<AISettings | null>(null);
  const [catalog, setCatalog] = useState<CodexModel[]>([]);
  const [providerModels, setProviderModels] = useState<string[]>([]);
  const [providerCatalog, setProviderCatalog] = useState<ModelCatalogEntry[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const version = useRef(0);
  const modelsVersion = useRef(0);
  const lock = useRef(false);
  const catalogChannel = useRef('');
  const catalogRef = useRef<CodexModel[]>([]);
  const providerModelsRef = useRef<string[]>([]);
  const providerCatalogRef = useRef<ModelCatalogEntry[]>([]);
  const settingsRef = useRef<AISettings | null>(null);
  const source = useRef(crypto.randomUUID());

  const clearProviderModels = useCallback(() => {
    providerModelsRef.current = [];
    providerCatalogRef.current = [];
    setProviderModels([]);
    setProviderCatalog([]);
    setModelsError('');
  }, []);

  const reload = useCallback(async (refresh = false) => {
    const sequence = ++version.current;
    setLoading(true);
    setError('');
    try {
      const value = await api.settings();
      if (!alive.current || sequence !== version.current) return;
      setSettings(value);
      settingsRef.current = value;
      const channelKey = `${value.provider}|${value.baseURL}`;
      const channelChanged = catalogChannel.current !== channelKey;
      if (value.provider !== 'codex' || channelChanged) { setCatalog([]); catalogRef.current = []; }
      if (channelChanged) clearProviderModels();
      catalogChannel.current = channelKey;
      if (value.provider === 'codex') {
        const result = await api.listModels({ provider: 'codex', baseURL: '', refresh });
        if (alive.current && sequence === version.current) { catalogRef.current = result.catalog ?? []; setCatalog(catalogRef.current); }
        clearProviderModels();
      } else if (value.provider === 'magpie') {
        // Magpie 是本机网关，启动即加载目录，模型选择器无需等待焦点即可显示名称/上下文。
        const seq = ++modelsVersion.current;
        setModelsLoading(true);
        try {
          const result = await api.listModels({ provider: 'magpie', baseURL: value.baseURL, refresh });
          if (alive.current && sequence === version.current && seq === modelsVersion.current) {
            providerModelsRef.current = result.models;
            providerCatalogRef.current = buildCatalog(result);
            setProviderModels(providerModelsRef.current);
            setProviderCatalog(providerCatalogRef.current);
            setModelsError('');
          }
        } catch (cause) {
          if (alive.current && sequence === version.current && seq === modelsVersion.current) {
            clearProviderModels();
            setModelsError(cause instanceof Error ? cause.message : String(cause));
          }
        } finally {
          if (alive.current && sequence === version.current && seq === modelsVersion.current) setModelsLoading(false);
        }
      } else {
        clearProviderModels();
      }
    } catch (cause) {
      if (alive.current && sequence === version.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (alive.current && sequence === version.current) setLoading(false);
    }
  }, [clearProviderModels]);

  /** 按需读取当前 HTTP 渠道的模型列表（主聊天选择器展开时调用）。 */
  const loadProviderModels = useCallback(async (refresh = false) => {
    const current = settingsRef.current;
    if (!current || !HTTP_PROVIDERS.has(current.provider)) return;
    const seq = ++modelsVersion.current;
    setModelsLoading(true);
    setModelsError('');
    try {
      const result = await api.listModels({ provider: current.provider, baseURL: current.baseURL, refresh });
      if (!alive.current || seq !== modelsVersion.current) return;
      providerModelsRef.current = result.models;
      providerCatalogRef.current = buildCatalog(result);
      setProviderModels(providerModelsRef.current);
      setProviderCatalog(providerCatalogRef.current);
    } catch (cause) {
      if (alive.current && seq === modelsVersion.current) {
        providerModelsRef.current = [];
        providerCatalogRef.current = [];
        setProviderModels([]);
        setProviderCatalog([]);
        setModelsError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (alive.current && seq === modelsVersion.current) setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void reload();
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ settings?: AISettings; source?: string }>).detail;
      if (detail?.source === source.current) return;
      const value = detail?.settings;
      // Saved settings already contain the authoritative response. A reasoning
      // change does not change the model catalog or need a loading cycle.
      const catalogReady = value?.provider !== 'codex' || catalogRef.current.length > 0;
      const magpieReady = value?.provider !== 'magpie' || providerModelsRef.current.length > 0;
      if (value && value.provider === settingsRef.current?.provider && value.baseURL === settingsRef.current.baseURL && catalogReady && magpieReady) {
        ++version.current;
        settingsRef.current = value; setSettings(value); setError(''); setLoading(false);
      } else { void reload(); }
    };
    window.addEventListener('cbct-ai-settings', changed);
    return () => { alive.current = false; ++version.current; window.removeEventListener('cbct-ai-settings', changed); };
  }, [reload]);

  const select = async (model: string, reasoningEffort: string, codexFastMode?: boolean) => {
    if (lock.current || !settingsRef.current || !alive.current) return false;
    lock.current = true;
    setSaving(true);
    setError('');
    try {
      // Re-read shared preferences so a dialog opened elsewhere cannot be overwritten with a stale provider.
      const current = await api.settings();
      if (current.provider !== settingsRef.current.provider) throw new Error('服务商已变更，请刷新后重试。');
      const value = await api.saveSettings({
        provider: current.provider,
        baseURL: current.baseURL,
        model,
        reasoningEffort,
        translationPreparation: current.translationPreparation,
        ...(codexFastMode === undefined ? {} : { codexFastMode }),
      });
      if (alive.current) { settingsRef.current = value; setSettings(value); }
      window.dispatchEvent(new CustomEvent('cbct-ai-settings', { detail: { settings: value, source: source.current } }));
      return true;
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      lock.current = false;
      if (alive.current) setSaving(false);
    }
  };
  const model = catalog.find((item) => settings?.model ? item.model === settings.model || item.id === settings.model : item.isDefault);
  return {
    settings,
    catalog,
    model,
    loading,
    saving,
    error,
    reload,
    select,
    providerModels,
    providerCatalog,
    loadProviderModels,
    modelsLoading,
    modelsError,
  };
}
export type AIPreferences = ReturnType<typeof useAIPreferences>;
