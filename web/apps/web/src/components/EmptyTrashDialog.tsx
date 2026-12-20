import { useRef, useState } from 'react';
import { api } from '../api/client';
import { AppDialog } from './AppDialog';
import { GlassSlideToConfirm } from './leibox';
import { Button } from './ui/Primitives';

export function EmptyTrashDialog({ keysToDelete, onClose, onCleared }: {
  keysToDelete: string[];
  onClose: () => void;
  onCleared: () => Promise<void>;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sliderKey, setSliderKey] = useState(0);
  const [error, setError] = useState('');

  const handleSlideEnd = () => {
    if (busy || keysToDelete.length === 0) return;
    setError('');
    setConfirming(true);
  };

  const cancelConfirm = () => {
    if (busy) return;
    setConfirming(false);
    setError('');
    setSliderKey((n) => n + 1);
  };

  const clear = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await api.emptyTrash(keysToDelete);
      await onCleared();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <AppDialog
      open
      busy={() => pending.current}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        if (pending.current) return;
        if (confirming) {
          cancelConfirm();
        } else {
          onClose();
        }
      }}
      className="empty-trash-dialog"
      aria-labelledby="empty-trash-title"
    >
      <header className="empty-trash-header">
        <h2 id="empty-trash-title">清空回收站</h2>
        <button
          type="button"
          className="empty-trash-close"
          onClick={onClose}
          disabled={busy}
          aria-label="关闭清空回收站弹窗"
        >
          ×
        </button>
      </header>
      <div className="empty-trash-copy">
        <p>将永久移除回收站中的 {keysToDelete.length} 篇论文条目，以及关联的批注、译文、精读和复现记录。此操作无法在回收站恢复。</p>
        <p className="text-good">会删除 ReadX library 文件夹中这些论文的导入副本；原始位置的 PDF / EPUB 文件保留。若副本仍被其他论文引用，则不会删除。</p>
        <p>清空后，译文、精读和论文记忆等关联数据也无法恢复。</p>
      </div>
      <div className="empty-trash-slider-wrap">
        <GlassSlideToConfirm
          key={sliderKey}
          size="md"
          disabled={busy || confirming || keysToDelete.length === 0}
          pendingLabel="准备确认…"
          successLabel="已滑至末端，请确认"
          errorLabel="清空失败，请重试"
          fillClassName="bg-rose-600 text-white"
          onConfirm={handleSlideEnd}
        >
          {`滑动以永久清空 ${keysToDelete.length} 篇论文`}
        </GlassSlideToConfirm>
      </div>

      {confirming ? (
        <div
          className="empty-trash-confirm-backdrop"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="empty-trash-confirm-title"
        >
          <div className="empty-trash-confirm-card">
            <h3 id="empty-trash-confirm-title">确认永久清空回收站？</h3>
            <p>即将永久删除回收站中的 {keysToDelete.length} 篇论文及相关数据，操作不可撤销。</p>
            {error ? <p role="alert" className="empty-trash-confirm-error">{error}</p> : null}
            <div className="empty-trash-confirm-actions">
              <Button variant="secondary" onClick={cancelConfirm} disabled={busy} autoFocus>
                取消
              </Button>
              <Button variant="danger" onClick={() => void clear().catch(() => undefined)} disabled={busy}>
                {busy ? '清空中…' : '确认清空'}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </AppDialog>
  );
}
