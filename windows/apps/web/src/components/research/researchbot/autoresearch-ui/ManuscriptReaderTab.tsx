import { useEffect, useMemo, useState } from 'react';
import type { DSGroup, DSManuscriptBundle } from '@cbct/shared';
import { api } from '../../../../api/client';
import { MathText } from '../../../FormulaContent';
import { LabTactileButton } from '../leibox/LabLeiBoxKit';

interface HeadingItem {
  id: string;
  level: number;
  title: string;
}

function extractHeadings(content: string, isLatex: boolean): HeadingItem[] {
  const out: HeadingItem[] = [];
  const lines = content.split('\n');
  lines.forEach((line, idx) => {
    if (isLatex) {
      const m = line.match(/\\(sub)*section\*?\{([^}]+)\}/);
      if (m) {
        out.push({ id: `sec-${idx}`, level: m[1] ? 2 : 1, title: m[2]!.trim() });
      }
    } else {
      const m = line.match(/^(#{1,3})\s+(.+)$/);
      if (m) {
        out.push({ id: `sec-${idx}`, level: m[1]!.length, title: m[2]!.trim() });
      }
    }
  });
  return out;
}

export function ManuscriptReaderTab({
  group,
  initialFile = '',
  refreshTrigger = 0,
  onPrefillChat,
  onOpenLatexProject,
  onRefresh,
}: {
  group: DSGroup;
  initialFile?: string;
  refreshTrigger?: number;
  onPrefillChat?: (text: string) => void;
  onOpenLatexProject?: (projectId: string) => void;
  onRefresh?: () => void;
}) {
  const [bundle, setBundle] = useState<DSManuscriptBundle | null>(null);
  const [selectedFile, setSelectedFile] = useState(initialFile);
  const [loading, setLoading] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [importing, setImporting] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (initialFile) setSelectedFile(initialFile);
  }, [initialFile]);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    api
      .researchbotGroupManuscript(group.id, selectedFile || undefined, ac.signal)
      .then((res) => {
        setBundle(res);
        if (!selectedFile && res.activeFile) {
          setSelectedFile(res.activeFile);
        }
      })
      .catch((err) => {
        if (!ac.signal.aborted) {
          setStatusMsg(err instanceof Error ? err.message : '加载初稿失败');
        }
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [group.id, selectedFile, refreshTrigger, reloadTick]);

  const activeFile = selectedFile || bundle?.activeFile || '';
  const isLatex = activeFile.endsWith('.tex') || activeFile.endsWith('.bib');
  const content = bundle?.activeContent ?? '';
  const headings = useMemo(() => extractHeadings(content, isLatex), [content, isLatex]);

  const handleVerify = async () => {
    if (verifying) return;
    setVerifying(true);
    setStatusMsg('');
    try {
      const res = await api.researchbotGroupPipeline(group.id, { action: 'verify_grounding' });
      setStatusMsg(
        res.passed
          ? '双闸门核验通过：所有引用均在白名单内且无伪造实验数值。'
          : `拦截到 ${(res.issues ?? []).length} 项待修正问题，请查看下方清单。`,
      );
      setReloadTick((n) => n + 1);
      onRefresh?.();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : '核验失败');
    } finally {
      setVerifying(false);
    }
  };

  const handleImportLatex = async () => {
    if (importing) return;
    setImporting(true);
    setStatusMsg('');
    try {
      const res = await api.researchbotGroupImportLatex(group.id);
      setStatusMsg(`已新建 LaTeX Studio 项目（复制 ${res.copiedFiles} 个文件）`);
      onRefresh?.();
      if (res.project?.id) onOpenLatexProject?.(res.project.id);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : '导入 LaTeX Studio 失败');
    } finally {
      setImporting(false);
    }
  };

  const files = bundle?.files ?? [];

  return (
    <div className="dsb-ms-tab">
      <div className="dsb-ms-tab-head">
        <div className="dsb-ms-gates">
          <span className={`dsb-gate-badge ${bundle?.groundingPassed ? 'is-pass' : 'is-warn'}`}>
            {bundle?.groundingPassed ? '✓ 防幻觉双闸门通过' : '待核验'}
          </span>
          <span className="bt-tag">引用白名单 {bundle?.citations?.length ?? 0} 篇</span>
        </div>
        <div className="dsb-ms-tab-acts">
          <button type="button" className="bt-more" disabled={verifying} onClick={() => void handleVerify()}>
            {verifying ? '核验中…' : '双闸门核验'}
          </button>
          <button type="button" className="bt-more" onClick={() => setReloadTick((n) => n + 1)}>
            刷新
          </button>
        </div>
      </div>

      {statusMsg && <div className="dsb-ms-notice">{statusMsg}</div>}

      {bundle?.groundingErrors && bundle.groundingErrors.length > 0 && (
        <div className="dsb-ms-errors">
          <strong>防幻觉双闸门拦截清单：</strong>
          <ul>
            {bundle.groundingErrors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </div>
      )}

      {files.length === 0 ? (
        <div className="dsb-ledger-empty">
          <div className="dsb-ledger-empty-tag">manuscript/ 尚为空</div>
          <p>
            当流水线进入阶段 5 时，第 7 位成员 <strong>Writer（论文执笔）</strong> 将在受保护的{' '}
            <code>manuscript/</code> 沙箱内同步生成 <code>manuscript.md</code> 与模块化 LaTeX 工程。
          </p>
        </div>
      ) : (
        <>
          <div className="dsb-ms-files-strip">
            {files.map((f) => (
              <button
                key={f.path}
                type="button"
                className={`dsb-filter-chip${activeFile === f.path ? ' is-on' : ''}`}
                onClick={() => setSelectedFile(f.path)}
                title={f.path}
              >
                {f.path}
              </button>
            ))}
          </div>

          {headings.length > 0 && (
            <div className="dsb-ms-outline">
              {headings.map((h) => (
                <div key={h.id} className={`dsb-ms-outline-row is-lvl-${h.level}`}>
                  <span className="dsb-ms-outline-title">{h.title}</span>
                  {onPrefillChat && (
                    <button
                      type="button"
                      className="bt-more"
                      onClick={() => onPrefillChat(`@Writer 请修订「${h.title}」（文件 ${activeFile}）：`)}
                    >
                      对话修订
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="dsb-ms-reader-body">
            {loading ? (
              <div className="bt-empty" style={{ padding: 20 }}>正在读取 {activeFile}…</div>
            ) : isLatex ? (
              <pre className="dsb-ms-code-view"><code>{content}</code></pre>
            ) : (
              <div className="dsb-ms-md-view">
                {content.split(/\n{2,}/).map((blk, idx) => (
                  <p key={idx}><MathText text={blk} /></p>
                ))}
              </div>
            )}
          </div>

          <div className="dsb-ms-tab-foot">
            <LabTactileButton
              variant="primary"
              size="sm"
              disabled={importing}
              onClick={() => void handleImportLatex()}
            >
              {importing ? '导入中…' : '一键导入 ReadX LaTeX Studio'}
            </LabTactileButton>
            {onPrefillChat && (
              <button
                type="button"
                className="bt-soft bt-soft-sm"
                onClick={() => onPrefillChat(`@Writer 请润色 ${activeFile} 中的学术表达：`)}
              >
                @Writer 润色全文
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
