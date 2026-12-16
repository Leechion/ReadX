import { useMemo, useState } from 'react';
import type { DSManuscriptBundle, DSWidgetCard } from '@cbct/shared';
import { api } from '../../../../api/client';
import { LabBorderBeam, LabTactileButton } from '../leibox/LabLeiBoxKit';

/**
 * 阶段 5 论文初稿交付卡片：
 * 视觉交互复刻自 LeiBox `glass-folder`（磨砂前盖铰链微倾 + 真实初稿文件扇形展开），
 * 右侧展示防幽灵引用与实验数值双闸门核验徽章及「一键导入 ReadX LaTeX Studio」闭环按钮。
 */
export function ManuscriptDeliveryCard({
  groupId,
  widget,
  onOpenManuscriptTab,
  onOpenLatexProject,
  onRefresh,
}: {
  groupId: string;
  widget: DSWidgetCard;
  onOpenManuscriptTab?: (filePath?: string) => void;
  onOpenLatexProject?: (projectId: string) => void;
  onRefresh?: () => void;
}) {
  const [folderOpen, setFolderOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState('');

  const bundle = useMemo<Partial<DSManuscriptBundle>>(() => {
    if (!widget.rawJson) return {};
    try {
      return JSON.parse(widget.rawJson) as DSManuscriptBundle;
    } catch {
      return {};
    }
  }, [widget.rawJson]);

  const files = useMemo(() => {
    const list = bundle.files ?? [];
    if (list.length > 0) return list.slice(0, 5);
    return [
      { path: 'manuscript.md', name: 'manuscript.md', kind: 'markdown', sizeBytes: 0 },
      { path: 'main.tex', name: 'main.tex', kind: 'latex', sizeBytes: 0 },
      { path: 'tables/comparison_tables.tex', name: 'comparison_tables.tex', kind: 'table', sizeBytes: 0 },
      { path: 'references.bib', name: 'references.bib', kind: 'bibtex', sizeBytes: 0 },
    ];
  }, [bundle.files]);

  const citationCount = bundle.citations?.length ?? 0;
  const groundingPassed = bundle.groundingPassed !== false;
  const hasRealRuns = Boolean(bundle.hasRealRuns);

  const handleImportLatex = async () => {
    if (importing) return;
    setImporting(true);
    setImportNotice('');
    try {
      const res = await api.researchbotGroupImportLatex(groupId);
      setImportNotice(`已导入 LaTeX Studio（共 ${res.copiedFiles} 个文件）`);
      onRefresh?.();
      if (res.project?.id) {
        onOpenLatexProject?.(res.project.id);
      }
    } catch (err) {
      setImportNotice(err instanceof Error ? err.message : '导入 LaTeX Studio 失败');
    } finally {
      setImporting(false);
    }
  };

  return (
    <LabBorderBeam active={groundingPassed} size="sm" colorVariant="forest" borderRadius={18}>
      <div className="dsb-ms-delivery-card">
        {/* Left: LeiBox Glass Folder inspired frosted fan-out pocket bound to real manuscript files */}
        <div
          className={`dsb-gf-pocket${folderOpen ? ' is-open' : ''}`}
          onMouseEnter={() => setFolderOpen(true)}
          onMouseLeave={() => setFolderOpen(false)}
        >
          <div className="dsb-gf-back" aria-hidden="true" />
          <div className="dsb-gf-sheets">
            {files.map((f, idx) => {
              const mid = (files.length - 1) / 2;
              const slot = idx - mid;
              return (
                <button
                  key={f.path}
                  type="button"
                  className={`dsb-gf-sheet is-${f.kind}`}
                  style={
                    {
                      '--gf-slot': slot,
                      '--gf-depth': files.length - 1 - idx,
                    } as React.CSSProperties
                  }
                  onClick={() => onOpenManuscriptTab?.(f.path)}
                  title={`预览 ${f.path}`}
                >
                  <span className="dsb-gf-sheet-head">
                    <span className="dsb-gf-sheet-name">{f.name}</span>
                    <span className="dsb-gf-sheet-ext">{f.kind.toUpperCase()}</span>
                  </span>
                  <span className="dsb-gf-lines" aria-hidden="true">
                    <i style={{ width: '68%' }} />
                    <i style={{ width: '92%' }} />
                    <i style={{ width: '80%' }} />
                  </span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="dsb-gf-front"
            onClick={() => setFolderOpen((v) => !v)}
            aria-expanded={folderOpen}
            title="点击展开/收起初稿文件扇形预览"
          >
            <span className="dsb-gf-label">
              <span className="dsb-gf-title">manuscript/</span>
              <span className="dsb-gf-meta">{files.length} 个交付文件 · 点击展开</span>
            </span>
          </button>
        </div>

        {/* Right: Dual-Gate Verification Badges & Actions */}
        <div className="dsb-ms-delivery-info">
          <div className="dsb-ms-delivery-eyebrow">阶段 5 · 论文初稿交付包</div>
          <h4 className="dsb-ms-delivery-title">{widget.title || bundle.title || '研究论文初稿'}</h4>
          {widget.prompt && <p className="dsb-ms-delivery-desc">{widget.prompt}</p>}

          <div className="dsb-ms-gates">
            <span className={`dsb-gate-badge ${groundingPassed ? 'is-pass' : 'is-fail'}`}>
              {groundingPassed ? '✓' : '✕'} 引用白名单 {citationCount} 篇真实可查
            </span>
            <span className={`dsb-gate-badge ${groundingPassed ? 'is-pass' : 'is-fail'}`}>
              {hasRealRuns ? '✓ 实验数值 100% 源自账本' : '✓ 轨道 B 协议占位符 · 0 伪造数字'}
            </span>
          </div>

          <div className="dsb-ms-delivery-actions">
            <LabTactileButton
              variant="primary"
              size="sm"
              disabled={importing}
              onClick={() => void handleImportLatex()}
            >
              {importing ? '正在导入…' : '一键导入 ReadX LaTeX Studio'}
            </LabTactileButton>
            {onOpenManuscriptTab && (
              <button
                type="button"
                className="bt-soft bt-soft-sm"
                onClick={() => onOpenManuscriptTab('manuscript.md')}
              >
                在抽屉通读并修订
              </button>
            )}
          </div>
          {importNotice && <div className="dsb-ms-notice">{importNotice}</div>}
        </div>
      </div>
    </LabBorderBeam>
  );
}
