import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { AIPreferences } from '../hooks/useAIPreferences';
import { DropdownPresence } from './ui/DropdownMotion';
import { Icon } from './ui/Icon';
import { RxSelect } from './ui/Primitives';
import { ModelBrandIcon } from './ModelBrandIcon';
import { groupModelsByProvider, resolveModel, resolveModelReasoning, type ResolvedModel } from '../modelCatalog';
import { ModelSelect } from './ui/ModelSelect';

const HTTP_PROVIDERS = new Set(['openai', 'anthropic', 'workbuddy', 'magpie']);

const EFFORT_LABELS: Record<string, string> = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
export function effortLabel(value: string) { return EFFORT_LABELS[value] ?? value; }

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_HTTP_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

export function reasoningOptionsForSelection(catalog: import('../api/client').CodexModel[], selectedModel: string, selected: import('../api/client').CodexModel | undefined) {
  const models = selectedModel ? (selected ? [selected] : []) : catalog;
  const options = new Map<string, { reasoningEffort: string; description: string }>();
  for (const model of models) for (const option of model.supportedReasoningEfforts ?? []) {
    if (!options.has(option.reasoningEffort)) options.set(option.reasoningEffort, option);
  }
  return [...options.values()].sort((a, b) => {
    const aOrder = EFFORT_ORDER.indexOf(a.reasoningEffort);
    const bOrder = EFFORT_ORDER.indexOf(b.reasoningEffort);
    return (aOrder < 0 ? EFFORT_ORDER.length : aOrder) - (bOrder < 0 ? EFFORT_ORDER.length : bOrder);
  });
}

function ComposerModelPicker({ preferences: p }: { preferences: AIPreferences }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'effort' | 'models'>('effort');
  const [preview, setPreview] = useState<string | null>(null);
  const [fastPreview, setFastPreview] = useState<boolean | null>(null);
  const pending = useRef<string | null>(null);
  const effortSaving = useRef(false);
  const queuedEffort = useRef<{ model: string; value: string } | null>(null);
  const savingPreview = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const s = p.settings;
  const blocked = p.loading || p.saving || !s;
  const rangeBlocked = p.loading || !s || (p.saving && !effortSaving.current);
  const isCodex = s?.provider === 'codex';
  const isHttpProvider = !!s && HTTP_PROVIDERS.has(s.provider);
  const providerResolved = isHttpProvider ? p.providerModels.map((item) => resolveModel(item, p.providerCatalog)) : [];
  const providerGroups = groupModelsByProvider(providerResolved);
  const selectedProviderModel = isHttpProvider && s?.model ? resolveModel(s.model, p.providerCatalog) : undefined;
  const selectedProviderListed = isHttpProvider && !!s?.model && providerResolved.some((item) => item.id === s.model);
  const fastSupported = !!p.model?.serviceTiers?.some((tier) => ['fast', 'priority'].includes(tier.id));
  const fastMode = fastPreview ?? !!s?.codexFastMode;
  const rawEffort = s?.reasoningEffort?.trim() ?? '';
  const codexCatalogLevels = reasoningOptionsForSelection(p.catalog, s?.model ?? '', p.model).map((item) => item.reasoningEffort);
  const selectedProviderReasoning = isHttpProvider
    ? resolveModelReasoning(selectedProviderModel, s?.provider === 'magpie' ? undefined : DEFAULT_HTTP_EFFORTS)
    : null;
  let levels: string[];
  if (isCodex) {
    levels = codexCatalogLevels;
  } else if (isHttpProvider) {
    levels = selectedProviderReasoning?.levels ?? [];
  } else if (rawEffort && !DEFAULT_HTTP_EFFORTS.includes(rawEffort)) {
    levels = [...DEFAULT_HTTP_EFFORTS, rawEffort].sort((a, b) => {
      const aOrder = EFFORT_ORDER.indexOf(a);
      const bOrder = EFFORT_ORDER.indexOf(b);
      return (aOrder < 0 ? EFFORT_ORDER.length : aOrder) - (bOrder < 0 ? EFFORT_ORDER.length : bOrder);
    });
  } else {
    levels = DEFAULT_HTTP_EFFORTS;
  }
  const effort = isCodex
    ? (rawEffort || p.model?.defaultReasoningEffort || '')
    : (rawEffort && levels.includes(rawEffort) ? rawEffort : '');
  const visibleEffort = preview === null
    ? effort
    : (isCodex ? (preview || p.model?.defaultReasoningEffort || '') : (preview && levels.includes(preview) ? preview : ''));
  const levelIndex = levels.indexOf(visibleEffort);
  const fraction = levels.length > 1 ? Math.max(0, levelIndex) / (levels.length - 1) : 0.5;
  const modelName = isCodex && !s?.model ? 'Codex default' : isHttpProvider ? (selectedProviderModel?.name || s?.model || '选择模型') : p.model?.displayName || s?.model || s?.provider || 'Choose model';
  const triggerBrandModelId = isHttpProvider ? selectedProviderModel?.id : isCodex ? (s?.model || p.model?.model || 'gpt') : undefined;
  const close = () => { setOpen(false); pending.current = null; setPreview(savingPreview.current); };
  const commitEffort = () => {
    const value = pending.current;
    if (value === null || rangeBlocked) return;
    pending.current = null;
    if (!effortSaving.current && value === s?.reasoningEffort) { setPreview(null); return; }
    queuedEffort.current = { model: s?.model ?? '', value };
    savingPreview.current = value;
    if (effortSaving.current) return;
    effortSaving.current = true;
    // Keep the slider live while serializing writes. During quick successive
    // drags only the newest queued level needs to follow the active save.
    void (async () => {
      try {
        while (queuedEffort.current) {
          const next = queuedEffort.current;
          queuedEffort.current = null;
          await p.select(next.model, next.value);
        }
      } finally {
        effortSaving.current = false;
        savingPreview.current = null;
        if (pending.current === null) setPreview(null);
      }
    })();
  };
  useEffect(() => {
    if (!open) return;
    const pointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) { setOpen(false); pending.current = null; setPreview(savingPreview.current); } };
    const key = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); pending.current = null; setPreview(savingPreview.current); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', pointer);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', key); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const first = view === 'models' ? panel.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ?? panel.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]') : panel.current?.querySelector<HTMLInputElement>('input[type="range"]');
    first?.focus({ preventScroll: true });
  }, [open, view]);
  useEffect(() => {
    if (!open || !isHttpProvider || view !== 'models') return;
    if (!p.providerModels.length && !p.modelsLoading) void p.loadProviderModels(false);
  }, [open, isHttpProvider, view, p.providerModels.length, p.modelsLoading, p.loadProviderModels]);
  const selectModel = async (model: string) => {
    if (blocked) return;
    pending.current = null; setPreview(null);
    const saved = await p.select(model, '');
    if (!saved) return;
    if (isHttpProvider) setOpen(false);
    else setView('effort');
  };
  const toggleFastMode = async () => {
    if (rangeBlocked || !isCodex || !fastSupported) return;
    const next = !fastMode;
    setFastPreview(next);
    await p.select(s?.model ?? '', s?.reasoningEffort ?? '', next);
    setFastPreview(null);
  };
  const moveModelFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)'));
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length;
    buttons[next]?.focus();
  };
  const row = (value: string, label: string, selected: boolean, description?: string) => <button key={value || 'default'} type="button" role="menuitemradio" aria-checked={selected} disabled={blocked} className="composer-model-option" onClick={() => { if (selected) setView('effort'); else void selectModel(value); }}>
    {value ? <ModelBrandIcon modelId={value} displayName={label} size={18} /> : null}
    <span><span>{label}</span>{description && <small>{description}</small>}</span>{selected && <Icon name="check" size={18} />}
  </button>;
  const providerRow = (item: ResolvedModel, selected: boolean) => <button key={item.id} type="button" role="menuitemradio" aria-checked={selected} disabled={blocked} className="composer-model-option composer-model-option-rich" title={item.id} onClick={() => { if (selected) setOpen(false); else void selectModel(item.id); }}>
    <ModelBrandIcon modelId={item.id} displayName={item.name} size={18} />
    <span className="composer-model-option-text">
      <span>{item.name}</span>
      {item.free ? <small>免费</small> : item.group ? <small>{item.group}</small> : null}
    </span>
    <span className="composer-model-option-meta">
      {item.contextLabel ? <small>{item.contextLabel}</small> : null}
      {selected ? <Icon name="check" size={17} /> : null}
    </span>
  </button>;
  return <div className="composer-model-picker" ref={root} aria-busy={blocked}>
    <button type="button" ref={trigger} className="composer-model-trigger" aria-haspopup="dialog" aria-expanded={open} aria-controls={id} onClick={() => { if (open) close(); else { if (isHttpProvider && !p.providerModels.length) void p.loadProviderModels(false); setView(isHttpProvider ? 'models' : 'effort'); setOpen(true); } }} title="Model and reasoning effort">
      {triggerBrandModelId ? <ModelBrandIcon modelId={triggerBrandModelId} displayName={modelName} size={16} /> : null}
      <span className="composer-model-name">{modelName}</span>{isHttpProvider ? (<>{selectedProviderModel?.contextLabel ? <span className="composer-effort">{selectedProviderModel.contextLabel}</span> : null}{visibleEffort ? <span className="composer-effort">{EFFORT_LABELS[visibleEffort] || visibleEffort}</span> : null}</>) : (visibleEffort && <span className="composer-effort">{EFFORT_LABELS[visibleEffort] || visibleEffort}</span>)}<Icon name="down" size={14} />
    </button>
    <DropdownPresence open={open}>
      {(menuState) => <div ref={open ? panel : undefined} className={'composer-model-menu ' + (view === 'models' ? 'models' : 'reasoning')} data-align="end" data-dropdown-state={menuState} role="dialog" aria-label={view === 'models' ? 'Choose model' : 'Reasoning effort'} id={id}>
      {view === 'models' ? <>
        <div className="composer-menu-heading"><span>{isHttpProvider ? '选择模型' : 'Choose model'}</span><button type="button" className="composer-menu-back" onClick={() => setView('effort')} aria-label="Back to reasoning effort"><Icon name="down" size={16} /></button></div>
        <div role="menu" aria-label="Model" className="composer-model-list" onKeyDown={moveModelFocus}>
          {isHttpProvider ? (
            providerGroups.length ? (
              <>
                {s?.model && !selectedProviderListed && selectedProviderModel ? providerRow(selectedProviderModel, true) : null}
                {providerGroups.map((group) => (
                  <div key={group.label || 'all'} className="composer-model-group">
                    {group.label && providerGroups.length > 1 ? <div className="composer-model-group-title">{group.label}</div> : null}
                    {group.items.map((item) => providerRow(item, s?.model === item.id))}
                  </div>
                ))}
              </>
            ) : <p className="composer-model-empty">{p.modelsLoading ? '正在读取模型列表…' : (p.modelsError || '未读取到模型列表，可点击刷新重试。')}</p>
          ) : (
            <>
              {row('', 'Default', !s?.model, 'Recommended model')}
              {s?.model && !p.catalog.some((m) => m.model === s.model || m.id === s.model) && row(s.model, s.model, true)}
              {p.catalog.map((m) => row(m.model, m.displayName || m.model, s?.model === m.model || s?.model === m.id))}
            </>
          )}
        </div>
        {isHttpProvider && levels.length > 0 ? <button type="button" className="composer-reload-models" disabled={rangeBlocked} onClick={() => setView('effort')}>推理强度（{levels.length} 档）· {EFFORT_LABELS[visibleEffort] || visibleEffort || 'Default'}</button> : null}
        {((isHttpProvider ? !providerResolved.length : !p.catalog.length) || p.error || (isHttpProvider && !!p.modelsError)) && <button type="button" className="composer-reload-models" disabled={blocked || p.modelsLoading} onClick={() => { if (isHttpProvider) void p.loadProviderModels(true); else void p.reload(true); }}>{p.loading || p.modelsLoading ? 'Loading…' : 'Refresh models'}</button>}
      </> : <>
        <div className="composer-reasoning-heading">
          <button type="button" className={'composer-reasoning-symbol' + (fastMode ? ' active' : '')} disabled={rangeBlocked || !isCodex || !fastSupported} aria-pressed={fastMode} aria-label={fastMode ? 'Turn off Fast mode' : 'Turn on Fast mode'} title={fastSupported ? 'Fast mode · up to 1.5× speed; uses 2.5× included allowance or 2× credits' : 'Fast mode is not available for this model'} onClick={() => void toggleFastMode()}><Icon name="lightning" size={19} /></button>
          <div><strong aria-live="polite">{EFFORT_LABELS[visibleEffort] || visibleEffort || 'Default'}</strong><button type="button" className="composer-current-model" onClick={() => setView('models')} disabled={!isCodex && !isHttpProvider}><span>{modelName}</span><Icon name="right" size={13} /></button></div>
          <button type="button" className="composer-reset-effort" disabled={rangeBlocked || (!s?.reasoningEffort && preview === null && !effortSaving.current)} aria-label="Reset to model default" title="Reset to default" onClick={() => { pending.current = ''; setPreview(''); commitEffort(); }}><Icon name="reset" size={18} /></button>
        </div>
        {!!levels.length && <div className={'composer-effort-slider' + (fastMode ? ' fast-active' : '')} style={{ '--effort-fill': 'calc(' + fraction * 100 + '% + ' + (16 - 32 * fraction) + 'px)' } as CSSProperties}>
          <div className="composer-effort-track"><div className="composer-effort-fill" />{levels.map((level, i) => { const f = levels.length > 1 ? i / (levels.length - 1) : 0.5; return <span key={level} className={'composer-effort-dot' + (i <= levelIndex ? ' filled' : '')} style={{ left: 'calc(' + f * 100 + '% + ' + (16 - 32 * f) + 'px)' }} />; })}</div>
          <input type="range" aria-label="Reasoning effort" aria-valuetext={EFFORT_LABELS[visibleEffort] || visibleEffort} min={0} max={Math.max(0, levels.length - 1)} step={1} value={Math.max(0, levelIndex)} disabled={rangeBlocked || levels.length < 2} onChange={(event) => { const level = levels[Number(event.target.value)]; if (level) { pending.current = level; setPreview(level); } }} onPointerUp={commitEffort} onTouchEnd={commitEffort} onKeyUp={(event) => { if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) commitEffort(); }} onBlur={commitEffort} onPointerCancel={() => { pending.current = null; setPreview(savingPreview.current); }} />
        </div>}
        {isCodex && !levels.length && <button type="button" className="composer-reload-models" disabled={blocked} onClick={() => void p.reload(true)}>{p.loading ? 'Loading…' : 'Load models'}</button>}
        {isHttpProvider && selectedProviderReasoning?.known && !selectedProviderReasoning.supported ? <p className="composer-model-empty">该模型不支持调节推理强度。</p> : null}
        {isHttpProvider && selectedProviderReasoning?.known && selectedProviderReasoning.supported && !levels.length ? <p className="composer-model-empty">该模型未返回可选推理档位，保持默认。</p> : null}
        {isHttpProvider && selectedProviderReasoning?.fallback ? <p className="composer-model-empty">该渠道未返回模型档位，显示通用档位。</p> : null}
        {isHttpProvider && levels.length === 1 ? <p className="composer-model-empty">该模型仅支持 {EFFORT_LABELS[levels[0] ?? ''] || levels[0]} 档位。</p> : null}
      </>}
      <span className="sr-only" role="status">{p.saving ? 'Saving…' : ''}</span>
      {p.error && <p className="composer-menu-error" role="alert">{p.error}</p>}
    </div>}
    </DropdownPresence>
    {!open && p.error && <span className="composer-model-error" title={p.error} aria-label={p.error} role="status">!</span>}
  </div>;
}

export function AIModelControls({ preferences: p, compact = false, variant = 'standard' }: { preferences: AIPreferences; compact?: boolean; variant?: 'standard' | 'composer' }) {
  if (variant === 'composer') return <ComposerModelPicker preferences={p} />;
  const s = p.settings;
  if (s && s.provider !== 'codex') {
    const resolved = s.model ? resolveModel(s.model, p.providerCatalog) : undefined;
    return <div className="ai-model-controls"><span className="ai-model-controls-current">{resolved ? <ModelBrandIcon modelId={resolved.id} displayName={resolved.name} size={15} /> : null}<span title={s.model}>{s.model ? resolved?.name : s.provider}</span>{resolved?.contextLabel ? <small className="ai-model-context">{resolved.contextLabel}</small> : null}</span></div>;
  }
  const blocked = p.loading || p.saving || !s;
  const effortOptions = reasoningOptionsForSelection(p.catalog, s?.model ?? '', p.model);
  const codexModelEntries = [
    ...(s?.model && !p.catalog.some((m) => m.model === s.model) ? [{ value: s.model, modelId: s.model, name: s.model, provider: 'Unavailable in catalog' }] : []),
    ...p.catalog.map((m) => ({ value: m.model, modelId: m.model, name: m.displayName || m.model })),
  ];
  return <div className={`ai-model-controls${compact ? ' compact' : ''}`} aria-busy={blocked}>
    <label><span>Model</span><ModelSelect aria-label="Model" value={s?.model ?? ''} disabled={blocked || !p.catalog.length}
      onChange={(event) => void p.select(event.target.value, '')}
      emptyLabel={`Codex default${s?.model ? '' : p.model ? ` · ${p.model.displayName}` : ''}`}
      entries={codexModelEntries} /></label>
    <label><span>Reasoning effort</span><RxSelect aria-label="Reasoning effort" value={s?.reasoningEffort ?? ''} disabled={blocked || !p.model}
      onChange={(event) => void p.select(s?.model ?? '', event.target.value)}>
      <option value="">Default{p.model ? ` · ${effortLabel(p.model.defaultReasoningEffort)}` : ''}</option>
      {s?.reasoningEffort && !effortOptions.some((e) => e.reasoningEffort === s.reasoningEffort) && <option value={s.reasoningEffort}>{s.reasoningEffort} · Unavailable in catalog</option>}
      {effortOptions.map((e) => <option key={e.reasoningEffort} value={e.reasoningEffort}>{effortLabel(e.reasoningEffort)}</option>)}
    </RxSelect></label>
    {!compact && <small>{p.saving ? 'Saving…' : p.loading ? 'Loading models…' : ''} <button type="button" disabled={blocked} onClick={() => void p.reload(true)}>Refresh</button></small>}
    {p.error && <small role="alert" className="text-bad">{p.error} <button disabled={blocked} onClick={() => void p.reload(true)}>Retry</button></small>}
  </div>;
}
