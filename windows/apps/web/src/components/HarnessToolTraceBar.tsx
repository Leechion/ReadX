import type { AgentToolTrace } from '../api/client';
import { WorkspaceIcon } from './WorkspaceIcon';

/**
 * 可折叠的工作区 Harness 工具执行轨迹条：
 * 实时展示正在读取、检索、编辑或执行的命令与输出摘要。
 */
export function HarnessToolTraceBar({
  toolCalls,
  thinking,
  openByDefault = false,
  onOpenFile,
}: {
  toolCalls: AgentToolTrace[];
  thinking?: string;
  openByDefault?: boolean;
  onOpenFile?: (path: string) => void;
}) {
  if (!toolCalls.length && !thinking) return null;
  const runningCount = toolCalls.filter((t) => t.status === 'running').length;
  const failedCount = toolCalls.filter((t) => t.isError || t.status === 'failed').length;

  return (
    <section className="agent-workflow-timeline harness-trace-bar" aria-label="工作区工具执行轨迹">
      <details className="agent-workflow-box" open={openByDefault || runningCount > 0 || failedCount > 0}>
        <summary className="agent-workflow-summary">
          <span className="agent-workflow-badge">
            <WorkspaceIcon name="sparkles" size={14} />
            <strong>工作区 Harness 轨迹</strong>
          </span>
          <span className="agent-workflow-tools-count">
            {toolCalls.length} 次工具调用
          </span>
          {runningCount > 0 ? (
            <span className="harness-trace-pill is-running">执行中 {runningCount}</span>
          ) : null}
          {failedCount > 0 ? (
            <span className="harness-trace-pill is-failed">失败/拒绝 {failedCount}</span>
          ) : null}
        </summary>
        <div className="agent-workflow-body">
          {thinking ? (
            <div className="agent-thinking-block">
              <span className="agent-thinking-label">工作区上下文</span>
              <p>{thinking}</p>
            </div>
          ) : null}
          {toolCalls.length > 0 ? (
            <div className="agent-tool-list" aria-label="工具执行步骤">
              {toolCalls.map((tool) => (
                <details
                  key={tool.id}
                  className={`agent-tool-item is-${tool.status}${tool.isError ? ' is-error' : ''}`}
                  open={tool.isError || tool.status === 'running'}
                >
                  <summary>
                    <span className="agent-tool-dot" />
                    <code className="agent-tool-name">{tool.toolName}</code>
                    <span className="agent-tool-label">{tool.label}</span>
                  </summary>
                  {(tool.inputPreview || tool.outputPreview || (tool.locations && tool.locations.length > 0)) ? (
                    <div className="agent-tool-detail">
                      {tool.inputPreview ? <div><span>参数：</span><code>{tool.inputPreview}</code></div> : null}
                      {tool.outputPreview ? (
                        <div>
                          <span>{tool.status === 'running' ? '实时日志：' : '输出：'}</span>
                          <pre className={tool.status === 'running' ? 'harness-live-log' : undefined}>{tool.outputPreview}</pre>
                        </div>
                      ) : null}
                      {tool.locations && tool.locations.length > 0 ? (
                        <div className="agent-tool-locations">
                          {tool.locations.map((loc) => {
                            const filePath = loc.split(':')[0]!;
                            return onOpenFile && /\.(tex|bib)$/i.test(filePath) ? (
                              <button key={loc} type="button" onClick={() => onOpenFile(filePath)}>
                                {loc} ↗
                              </button>
                            ) : (
                              <code key={loc}>{loc}</code>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </details>
              ))}
            </div>
          ) : null}
        </div>
      </details>
    </section>
  );
}
