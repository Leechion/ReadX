import type { HarnessPendingApproval } from '../hooks/useChat';
import { Icon } from './ui/Icon';

/**
 * 行内 Diff / 终端命令审批卡（复用 ReadX chat-edit-card 视觉规范）。
 * 写盘或执行命令前挂起等待批准；附带「撤销上次修改」快捷按钮。
 */
export function HarnessApprovalCard({
  approval,
  undoAvailable = 0,
  undoBusy = false,
  onApprove,
  onReject,
  onUndoLast,
}: {
  approval: HarnessPendingApproval;
  undoAvailable?: number;
  undoBusy?: boolean;
  onApprove: (scope: 'once' | 'session') => void;
  onReject: () => void;
  onUndoLast?: () => void;
}) {
  const isCommand = approval.kind === 'command';
  const statusLabel = {
    pending: '等待审批',
    approved: approval.grantedScope === 'session'
      ? (isCommand ? '当前运行已授权命令' : '已授权本会话写入')
      : (isCommand ? '已批准执行' : '已批准写入'),
    rejected: '已拒绝',
  }[approval.status];

  return (
    <section
      className="chat-edit-card harness-approval-card"
      data-status={approval.status === 'approved' ? 'applied' : approval.status === 'rejected' ? 'rejected' : 'pending'}
      aria-label={isCommand ? '命令执行审批' : '文件写入审批'}
    >
      <header>
        <span className="chat-edit-icon">
          <Icon name={approval.status === 'approved' ? 'check' : 'hand'} size={19} />
        </span>
        <div>
          <strong>
            {isCommand
              ? '请求执行终端命令'
              : approval.kind === 'edit'
                ? '请求局部编辑文件'
                : approval.original
                  ? '请求覆写文件'
                  : '请求新建文件'}
          </strong>
          <div className="chat-edit-files">
            {approval.path ? <code>{approval.path}</code> : null}
            {isCommand && approval.cwd ? <code>cwd: {approval.cwd}</code> : null}
          </div>
        </div>
        <span className="chat-edit-status">{statusLabel}</span>
      </header>

      <p>{isCommand ? '命令以当前用户权限运行；ReadX 不提供工作区外系统隔离。请核对命令内容与工作目录。' : approval.summary || '确认后才会以原子方式写入工作区磁盘。'}</p>

      {isCommand && approval.command ? (
        <div className="harness-approval-command">
          <span>命令</span>
          <pre><code>{approval.command}</code></pre>
        </div>
      ) : null}

      {!isCommand && approval.diff ? (
        <details className="chat-edit-preview" open={approval.status === 'pending'}>
          <summary>
            查看变更 Diff · <code>{approval.path}</code>
          </summary>
          <div>
            <span>变更对比</span>
            <pre>{approval.diff}</pre>
          </div>
        </details>
      ) : null}

      {!isCommand && !approval.diff && approval.content ? (
        <details className="chat-edit-preview" open={approval.status === 'pending'}>
          <summary>查看写入内容 · <code>{approval.path}</code></summary>
          <div>
            <span>新内容</span>
            <pre>{approval.content}</pre>
          </div>
        </details>
      ) : null}

      {approval.error ? (
        <p className="chat-edit-notice error" role="alert">{approval.error}</p>
      ) : null}

      <footer>
        {approval.status === 'pending' ? (
          <>
            <button type="button" disabled={!!approval.resolving} onClick={onReject}>
              拒绝
            </button>
            <button
              type="button"
              disabled={!!approval.resolving}
              onClick={() => onApprove('session')}
              title={isCommand ? '仅在 ReadX 当前运行期间的本对话内生效；重启后需重新批准' : '本会话内修改或写入文件不再重复弹窗'}
            >
              {isCommand ? '本对话免确认' : '本会话免确认'}
            </button>
            <button type="button" className="primary" disabled={!!approval.resolving} onClick={() => onApprove('once')}>
              {approval.resolving ? '提交中…' : isCommand ? '批准本次' : '批准写入'}
            </button>
          </>
        ) : !isCommand && approval.status === 'approved' && undoAvailable > 0 && onUndoLast ? (
          <button type="button" disabled={undoBusy} onClick={onUndoLast}>
            {undoBusy ? '正在撤销…' : `撤销上次修改 (${undoAvailable})`}
          </button>
        ) : null}
      </footer>
    </section>
  );
}
