import { useEffect, useMemo, useState } from 'react';
import type {
  DSExperimentAggregation,
  DSExperimentRun,
  DSGroup,
} from '@cbct/shared';
import { api } from '../../../../api/client';
import { ImageCompare } from '../leibox/image-compare/ImageCompare';

interface ArtifactChoice {
  key: string;
  branch: string;
  fileName: string;
  label: string;
}

function formatMetric(v?: number): string {
  if (typeof v !== 'number' || Number.isNaN(v)) return '—';
  return Math.abs(v) >= 100 ? v.toFixed(2) : v.toFixed(4);
}

function formatDelta(d?: number): string {
  if (typeof d !== 'number' || Number.isNaN(d)) return '';
  const sign = d > 0 ? '+' : '';
  return `${sign}${Math.abs(d) >= 100 ? d.toFixed(2) : d.toFixed(4)}`;
}

export function ExperimentLedgerPanel({
  group,
  refreshTrigger = 0,
  onOpenCodeBranch,
}: {
  group: DSGroup;
  refreshTrigger?: number;
  onOpenCodeBranch?: () => void;
}) {
  const [runs, setRuns] = useState<DSExperimentRun[]>([]);
  const [agg, setAgg] = useState<DSExperimentAggregation | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'valid' | 'excluded'>('all');
  const [copiedLatex, setCopiedLatex] = useState(false);

  // Artifact comparison state (Bearer Blob -> ObjectURL + LeiBox ImageCompare)
  const [viewMode, setViewMode] = useState<'gallery' | 'compare'>('gallery');
  const [beforeKey, setBeforeKey] = useState('');
  const [afterKey, setAfterKey] = useState('');
  const [blobUrls, setBlobUrls] = useState<Record<string, string>>({});
  const [ratioWarning, setRatioWarning] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError('');
    api
      .researchbotGroupRuns(group.id, ac.signal)
      .then((res) => {
        setRuns(res.runs ?? []);
        setAgg(res.aggregation ?? null);
      })
      .catch((err) => {
        if (!ac.signal.aborted) {
          setError(err instanceof Error ? err.message : '加载实验账本失败');
        }
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [group.id, refreshTrigger, reloadTick]);

  const artifactChoices = useMemo<ArtifactChoice[]>(() => {
    const out: ArtifactChoice[] = [];
    const seen = new Set<string>();
    for (const r of runs) {
      for (const fileName of r.artifacts ?? []) {
        const key = `${r.branch}::${fileName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const firstMetric = Object.entries(r.metrics ?? {})[0];
        const metricTag = firstMetric ? ` · ${firstMetric[0].toUpperCase()} ${formatMetric(firstMetric[1])}` : '';
        out.push({
          key,
          branch: r.branch,
          fileName,
          label: `${r.branch} / ${fileName}${metricTag}`,
        });
      }
    }
    return out;
  }, [runs]);

  useEffect(() => {
    if (artifactChoices.length >= 2) {
      setBeforeKey((prev) => (prev && artifactChoices.some((c) => c.key === prev) ? prev : artifactChoices[0]!.key));
      setAfterKey((prev) => (prev && artifactChoices.some((c) => c.key === prev) ? prev : artifactChoices[1]!.key));
    } else if (artifactChoices.length === 1) {
      setBeforeKey(artifactChoices[0]!.key);
      setAfterKey('');
    }
  }, [artifactChoices]);

  // Securely fetch artifact images via authenticatedFetch Blob -> ObjectURL (fixes P0-3 401 broken images)
  useEffect(() => {
    if (artifactChoices.length === 0) return;
    const ac = new AbortController();
    const created: string[] = [];
    void Promise.all(
      artifactChoices.slice(0, 12).map(async (item) => {
        try {
          const blob = await api.researchbotGroupArtifactBlob(group.id, item.fileName, ac.signal);
          const url = URL.createObjectURL(blob);
          created.push(url);
          return [item.key, url] as const;
        } catch {
          return null;
        }
      }),
    ).then((pairs) => {
      if (ac.signal.aborted) return;
      const map: Record<string, string> = {};
      for (const p of pairs) {
        if (p) map[p[0]] = p[1];
      }
      setBlobUrls(map);
    });
    return () => {
      ac.abort();
      for (const u of created) URL.revokeObjectURL(u);
    };
  }, [group.id, artifactChoices]);

  const beforeSrc = beforeKey ? blobUrls[beforeKey] : undefined;
  const afterSrc = afterKey ? blobUrls[afterKey] : undefined;

  // Check natural aspect ratio parity for LeiBox ImageCompare caveat
  useEffect(() => {
    setRatioWarning('');
    if (viewMode !== 'compare' || !beforeSrc || !afterSrc) return;
    let alive = true;
    const loadDim = (src: string) =>
      new Promise<number>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1);
        img.onerror = () => resolve(1);
        img.src = src;
      });
    void Promise.all([loadDim(beforeSrc), loadDim(afterSrc)]).then(([r1, r2]) => {
      if (!alive) return;
      if (Math.abs(r1 - r2) / Math.max(r1, r2, 0.01) > 0.15) {
        setRatioWarning('两张结果图宽高比差异超过 15%，建议切换「并排画廊」查看以免裁切失真。');
      }
    });
    return () => {
      alive = false;
    };
  }, [viewMode, beforeSrc, afterSrc]);

  const compareOptions = useMemo(
    () => ({
      beforeSrc,
      afterSrc,
      labels: true,
      corner: 12,
    }),
    [beforeSrc, afterSrc],
  );

  const visibleRows = useMemo(() => {
    const rows = agg?.rows ?? [];
    if (filter === 'valid') return rows.filter((r) => !r.excluded);
    if (filter === 'excluded') return rows.filter((r) => r.excluded);
    return rows;
  }, [agg?.rows, filter]);

  const metricKeys = agg?.metricKeys ?? [];

  const copyLatex = async () => {
    if (!agg?.latexTable) return;
    try {
      await navigator.clipboard.writeText(agg.latexTable);
      setCopiedLatex(true);
      window.setTimeout(() => setCopiedLatex(false), 1800);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="dsb-ledger-pane">
      <div className="dsb-ledger-head">
        <span className="dsb-ledger-badge">Go 聚合引擎 · 不可变账本</span>
        <div className="dsb-ledger-actions">
          <button type="button" className="bt-more" onClick={() => setReloadTick((n) => n + 1)}>
            {loading ? '刷新中…' : '刷新'}
          </button>
          {agg?.latexTable && (
            <button type="button" className="bt-more" onClick={() => void copyLatex()}>
              {copiedLatex ? '已复制 LaTeX ✓' : '复制 booktabs 表'}
            </button>
          )}
          {onOpenCodeBranch && (
            <button type="button" className="bt-more" onClick={onOpenCodeBranch}>
              代码 Diff
            </button>
          )}
        </div>
      </div>

      {error && <div className="bt-note is-warn">{error}</div>}

      <div className="dsb-ledger-filters">
        <button
          type="button"
          className={`dsb-filter-chip${filter === 'all' ? ' is-on' : ''}`}
          onClick={() => setFilter('all')}
        >
          全部 ({agg?.rows.length ?? 0})
        </button>
        <button
          type="button"
          className={`dsb-filter-chip${filter === 'valid' ? ' is-on' : ''}`}
          onClick={() => setFilter('valid')}
        >
          仅有效 ({agg?.validCount ?? 0})
        </button>
        <button
          type="button"
          className={`dsb-filter-chip${filter === 'excluded' ? ' is-on' : ''}`}
          onClick={() => setFilter('excluded')}
        >
          已剔除 / Veto ({agg?.excludedCount ?? 0})
        </button>
      </div>

      {visibleRows.length === 0 ? (
        <div className="dsb-ledger-empty">
          <div className="dsb-ledger-empty-tag">[PENDING REAL RUN]</div>
          <p>
            {group.repoPath
              ? '尚无实测记录。Runner 零 Token 执行本地训练/评测命令后，指标与结果图将自动写入此不可变账本。'
              : '当前课题群处于轨道 B（未绑定本地代码仓），严禁编造假实验指标。绑定本地仓库并运行实验后，此处自动呈现跨分支真实指标与 Δ 增益。'}
          </p>
        </div>
      ) : (
        <div className="bt-dv-table-wrap dsb-ledger-table-wrap">
          <table className="bt-dv-table dsb-ledger-table">
            <thead>
              <tr>
                <th>分支 / 角色</th>
                {metricKeys.map((k) => (
                  <th key={k}>{k.toUpperCase()}</th>
                ))}
                <th>OOM</th>
                <th>冻结区</th>
                <th>审稿</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => (
                <tr key={row.runId} className={row.excluded ? 'is-excluded' : ''}>
                  <td>
                    <div className="dsb-ledger-branch">{row.branch}</div>
                    <span className="dsb-ledger-role">{row.roleTag}</span>
                  </td>
                  {metricKeys.map((k) => {
                    const val = row.metrics?.[k];
                    const delta = row.deltas?.[k];
                    const isBase = row.branch === agg?.baselineBranch;
                    return (
                      <td key={k}>
                        <span className="tabular-nums">{formatMetric(val)}</span>
                        {!row.excluded && !isBase && typeof delta === 'number' && delta !== 0 && (
                          <span className={`dsb-delta-tag ${delta > 0 ? 'is-pos' : 'is-neg'}`}>
                            {formatDelta(delta)}
                          </span>
                        )}
                      </td>
                    );
                  })}
                  <td className="tabular-nums">{row.oomDowngrades}</td>
                  <td>
                    <span className={`dsb-frozen-chip ${row.frozenIntact ? 'is-ok' : 'is-bad'}`}>
                      {row.frozenIntact ? '✓ 完整' : '✕ 异常'}
                    </span>
                  </td>
                  <td>
                    {row.reviewStatus === 'vetoed' ? (
                      <span className="dsb-veto-chip" title={row.reviewNote || 'Critic 否决'}>
                        VETO
                      </span>
                    ) : row.excluded ? (
                      <span className="dsb-excl-chip" title={row.excludeReason}>
                        已剔除
                      </span>
                    ) : (
                      <span className="dsb-ok-chip">{row.reviewStatus === 'approved' ? '通过' : '待审'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Visual Results Comparison powered by LeiBox ImageCompare + Authenticated Blob */}
      {artifactChoices.length > 0 && (
        <section className="dsb-artifact-section">
          <div className="dsb-artifact-bar">
            <span className="dsb-artifact-title">实验结果图对照（{artifactChoices.length} 张实测图）</span>
            <div className="dsb-autopilot-seg">
              <button
                type="button"
                className={`dsb-autopilot-btn${viewMode === 'gallery' ? ' is-on' : ''}`}
                onClick={() => setViewMode('gallery')}
              >
                并排画廊
              </button>
              <button
                type="button"
                className={`dsb-autopilot-btn${viewMode === 'compare' ? ' is-on' : ''}`}
                disabled={artifactChoices.length < 2}
                onClick={() => setViewMode('compare')}
                title={artifactChoices.length < 2 ? '至少需要 2 张实测结果图才可启用滑动对比' : '拖动弹性分隔线对比两张实测图'}
              >
                滑动对比
              </button>
            </div>
          </div>

          {viewMode === 'compare' && artifactChoices.length >= 2 ? (
            <div className="dsb-compare-box">
              <div className="dsb-compare-pickers">
                <label>
                  <span>对比前（Baseline）</span>
                  <select className="bt-input" value={beforeKey} onChange={(e) => setBeforeKey(e.target.value)}>
                    {artifactChoices.map((c) => (
                      <option key={c.key} value={c.key}>{c.label}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>对比后（Proposed）</span>
                  <select className="bt-input" value={afterKey} onChange={(e) => setAfterKey(e.target.value)}>
                    {artifactChoices.map((c) => (
                      <option key={c.key} value={c.key}>{c.label}</option>
                    ))}
                  </select>
                </label>
              </div>
              {ratioWarning && <div className="bt-note is-warn">{ratioWarning}</div>}
              {beforeSrc && afterSrc ? (
                <div className="dsb-leibox-compare-host">
                  <ImageCompare options={compareOptions} className="dsb-leibox-compare-el" />
                </div>
              ) : (
                <div className="bt-empty" style={{ padding: 16 }}>正在通过鉴权通道加载实测图像…</div>
              )}
            </div>
          ) : (
            <div className="dsb-artifact-grid">
              {artifactChoices.map((item) => {
                const src = blobUrls[item.key];
                return (
                  <figure key={item.key} className="dsb-artifact-tile">
                    {src ? (
                      <img src={src} alt={item.label} />
                    ) : (
                      <div className="dsb-artifact-skel">加载中…</div>
                    )}
                    <figcaption>{item.label}</figcaption>
                  </figure>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
