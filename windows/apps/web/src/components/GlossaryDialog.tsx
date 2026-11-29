import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type GlossaryLevel, type GlossaryMatchMode, type GlossaryTerm } from '../api/client';
import { AppDialog } from './AppDialog';
import { Icon } from './ui/Icon';
import { Button } from './ui/Primitives';

const LEVEL_LABELS: Record<GlossaryLevel, string> = {
  canonical: '强制统一',
  preserve: '保留原文',
  preferred: '建议译法',
};

const MATCH_LABELS: Record<GlossaryMatchMode, string> = {
  exact: '精确词边界',
  case_insensitive: '忽略大小写',
  regex: '正则匹配',
};

const EMPTY_DRAFT: Omit<GlossaryTerm, 'updatedAt'> = {
  source: '',
  target: '',
  level: 'canonical',
  matchMode: 'exact',
  context: '',
  note: '',
};

function parseImportedTerms(raw: string): Omit<GlossaryTerm, 'updatedAt'>[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { terms?: unknown }).terms))
        ? (parsed as { terms: unknown[] }).terms
        : [];
    return list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        source: String(item.source ?? '').trim(),
        target: String(item.target ?? '').trim(),
        level: (['preferred', 'canonical', 'preserve'].includes(String(item.level)) ? String(item.level) : 'preferred') as GlossaryLevel,
        matchMode: (['exact', 'case_insensitive', 'regex'].includes(String(item.matchMode)) ? String(item.matchMode) : 'exact') as GlossaryMatchMode,
        context: String(item.context ?? '').trim(),
        note: String(item.note ?? '').trim(),
      }))
      .filter((item) => item.source && item.target);
  }
  const rows: Omit<GlossaryTerm, 'updatedAt'>[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const cols = clean.includes('\t') ? clean.split('\t') : clean.split(',');
    const source = (cols[0] ?? '').trim();
    const target = (cols[1] ?? '').trim();
    if (!source || !target || (source.toLowerCase() === 'source' && target.toLowerCase() === 'target')) continue;
    const rawLevel = (cols[2] ?? '').trim().toLowerCase();
    const rawMode = (cols[3] ?? '').trim().toLowerCase();
    rows.push({
      source,
      target,
      level: (['preferred', 'canonical', 'preserve'].includes(rawLevel) ? rawLevel : 'preferred') as GlossaryLevel,
      matchMode: (['exact', 'case_insensitive', 'regex'].includes(rawMode) ? rawMode : 'exact') as GlossaryMatchMode,
      context: (cols[4] ?? '').trim(),
      note: (cols[5] ?? '').trim(),
    });
  }
  return rows;
}

export function GlossaryDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [terms, setTerms] = useState<GlossaryTerm[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [levelFilter, setLevelFilter] = useState<'' | GlossaryLevel>('');
  const [draft, setDraft] = useState<Omit<GlossaryTerm, 'updatedAt'>>(EMPTY_DRAFT);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadTerms = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.glossary();
      setTerms(res.terms ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadTerms();
  }, [open, loadTerms]);

  const visibleTerms = useMemo(() => {
    const q = query.trim().toLowerCase();
    return terms.filter((term) => {
      if (levelFilter && term.level !== levelFilter) return false;
      if (!q) return true;
      return `${term.source} ${term.target} ${term.context} ${term.note}`.toLowerCase().includes(q);
    });
  }, [terms, query, levelFilter]);

  const handleSave = async () => {
    setError('');
    setNotice('');
    if (!draft.source.trim() || !draft.target.trim()) {
      setError('请填写原文术语与译文 / 保留词。');
      return;
    }
    setSaving(true);
    try {
      await api.saveGlossaryTerm(draft);
      setDraft(EMPTY_DRAFT);
      setNotice(`已保存术语「${draft.source.trim()}」`);
      await loadTerms();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (source: string) => {
    setError('');
    setNotice('');
    try {
      await api.deleteGlossaryTerm(source);
      setNotice(`已删除「${source}」`);
      await loadTerms();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleImportFile = async (file: File) => {
    setError('');
    setNotice('');
    try {
      const text = await file.text();
      const parsed = parseImportedTerms(text);
      if (!parsed.length) {
        setError('未解析到有效术语条目（支持 JSON / TSV / CSV，前两列为 source, target）。');
        return;
      }
      setSaving(true);
      const res = await api.importGlossaryTerms(parsed, false);
      setNotice(`已导入 / 更新 ${res.imported} 条术语`);
      await loadTerms();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleExportJSON = () => {
    const blob = new Blob([JSON.stringify({ terms }, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'readx-glossary.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <AppDialog open={open} onClose={onClose} className="rx-dialog--wide">
      <div className="flex flex-col gap-4 max-h-[82vh]">
        <header className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] uppercase tracking-wider text-ink-faint m-0">GLOSSARY & TERM PROTECTION</p>
            <h2 className="text-base font-semibold text-ink m-0 mt-0.5">学科术语库管理</h2>
            <p className="text-xs text-ink-muted m-0 mt-1">
              翻译与校对阶段自动命中此词表，减少专有名词（如 CBCT / FDK / DVH / LoRA）在长篇论文中的译名漂移。
            </p>
          </div>
          <button type="button" className="rx-icon-btn" onClick={onClose} aria-label="关闭术语库">
            <Icon name="x" size={14} />
          </button>
        </header>

        <section className="rounded-xl border border-line bg-surface-soft p-3 flex flex-col gap-2.5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            <input
              type="text"
              className="rx-input"
              placeholder="原文术语（如 CBCT 或 ^Transformer$）"
              value={draft.source}
              onChange={(e) => setDraft((c) => ({ ...c, source: e.target.value }))}
            />
            <input
              type="text"
              className="rx-input"
              placeholder="译文 / 保留词（如 锥形束CT 或 CBCT）"
              value={draft.target}
              onChange={(e) => setDraft((c) => ({ ...c, target: e.target.value }))}
            />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <select
              aria-label="保护级别"
              className="rx-input"
              value={draft.level}
              onChange={(e) => setDraft((c) => ({ ...c, level: e.target.value as GlossaryLevel }))}
            >
              <option value="canonical">强制统一 (canonical)</option>
              <option value="preserve">保留原文 (preserve)</option>
              <option value="preferred">建议译法 (preferred)</option>
            </select>
            <select
              aria-label="匹配模式"
              className="rx-input"
              value={draft.matchMode}
              onChange={(e) => setDraft((c) => ({ ...c, matchMode: e.target.value as GlossaryMatchMode }))}
            >
              <option value="exact">精确词边界 (exact)</option>
              <option value="case_insensitive">忽略大小写</option>
              <option value="regex">正则表达式 (regex)</option>
            </select>
            <input
              type="text"
              className="rx-input"
              placeholder="触发上下文关键词（可选）"
              value={draft.context}
              onChange={(e) => setDraft((c) => ({ ...c, context: e.target.value }))}
            />
            <input
              type="text"
              className="rx-input"
              placeholder="备注说明（可选）"
              value={draft.note}
              onChange={(e) => setDraft((c) => ({ ...c, note: e.target.value }))}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSave()}>
                {saving ? '保存中…' : '保存 / 更新术语'}
              </Button>
              {draft.source || draft.target ? (
                <Button variant="ghost" size="sm" onClick={() => setDraft(EMPTY_DRAFT)}>清空输入</Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                accept=".json,.tsv,.csv,.txt"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportFile(file);
                }}
              />
              <Button variant="secondary" size="sm" disabled={saving} onClick={() => fileRef.current?.click()}>
                导入 JSON / TSV
              </Button>
              <Button variant="secondary" size="sm" disabled={terms.length === 0} onClick={handleExportJSON}>
                导出 JSON（{terms.length}）
              </Button>
            </div>
          </div>
        </section>

        {error ? <p role="alert" className="text-xs text-bad m-0">{error}</p> : null}
        {notice ? <p role="status" className="text-xs text-ok m-0">{notice}</p> : null}

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            className="rx-input flex-1 min-w-[200px]"
            placeholder="搜索原文、译文、上下文或备注…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            aria-label="按级别筛选术语"
            className="rx-input w-[160px]"
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value as '' | GlossaryLevel)}
          >
            <option value="">全部级别 ({terms.length})</option>
            <option value="canonical">强制统一</option>
            <option value="preserve">保留原文</option>
            <option value="preferred">建议译法</option>
          </select>
        </div>

        <div className="flex-1 min-h-0 overflow-auto border border-line rounded-xl">
          {loading ? (
            <p className="p-4 text-xs text-ink-muted m-0">正在加载术语表…</p>
          ) : visibleTerms.length === 0 ? (
            <p className="p-6 text-center text-xs text-ink-faint m-0">
              {terms.length === 0 ? '术语库为空。在上方添加专有缩写或学科术语，翻译时将自动保护。' : '没有符合条件的术语条目。'}
            </p>
          ) : (
            <table className="w-full text-xs border-collapse">
              <thead className="bg-surface-soft text-ink-muted sticky top-0">
                <tr>
                  <th className="text-left font-medium px-3 py-2 border-b border-line">原文</th>
                  <th className="text-left font-medium px-3 py-2 border-b border-line">译文 / 保留词</th>
                  <th className="text-left font-medium px-3 py-2 border-b border-line">级别</th>
                  <th className="text-left font-medium px-3 py-2 border-b border-line">匹配</th>
                  <th className="text-left font-medium px-3 py-2 border-b border-line">上下文 / 备注</th>
                  <th className="text-right font-medium px-3 py-2 border-b border-line">操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleTerms.map((term) => (
                  <tr key={term.source} className="hover:bg-surface-soft/60 border-b border-line/60 last:border-b-0">
                    <td className="px-3 py-2 font-mono text-ink">{term.source}</td>
                    <td className="px-3 py-2 text-ink">{term.target}</td>
                    <td className="px-3 py-2">{LEVEL_LABELS[term.level] ?? term.level}</td>
                    <td className="px-3 py-2 text-ink-muted">{MATCH_LABELS[term.matchMode] ?? term.matchMode}</td>
                    <td className="px-3 py-2 text-ink-muted">
                      {term.context ? <span className="mr-1.5 px-1.5 py-0.5 rounded bg-surface-soft">{term.context}</span> : null}
                      {term.note}
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <button
                        type="button"
                        className="text-accent hover:underline mr-2"
                        onClick={() => setDraft({
                          source: term.source,
                          target: term.target,
                          level: term.level,
                          matchMode: term.matchMode,
                          context: term.context,
                          note: term.note,
                        })}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="text-bad hover:underline"
                        onClick={() => void handleDelete(term.source)}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </AppDialog>
  );
}
