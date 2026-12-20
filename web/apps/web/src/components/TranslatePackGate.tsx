import { useCallback, useEffect, useRef, useState } from 'react';
import type { TranslatePackStatus } from '@cbct/shared';
import { AppDialog } from './AppDialog';
import { Button } from './ui/Primitives';

/**
 * 翻译排版引擎（Python / typst / 字体 / RPR）按需安装的引导对话框：
 * server 报 READX_TRANSLATE_PACK_MISSING 时由 api client 派发全局事件打开这里。
 * 仅在桌面壳（有 __READX_TRANSLATE_PACK__ 桥）时可安装；安装完成后自动热重连本地服务。
 */
export function TranslatePackGate() {
  const [open, setOpen] = useState(false);
  const [installing, setInstalling] = useState(false);
  const installingRef = useRef(false);
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [status, setStatus] = useState<TranslatePackStatus | null>(null);
  const bridge = typeof window === 'undefined' ? undefined : window.__READX_TRANSLATE_PACK__;

  useEffect(() => {
    const onMissing = () => {
      if (installingRef.current) {
        setOpen(true);
        return;
      }
      void window.__READX_TRANSLATE_PACK__?.getStatus().then((next) => {
        if (installingRef.current) return;
        setStatus(next);
        if (next.installed) {
          setDone(true);
          setError('');
        } else {
          setDone(false);
        }
        setInstalling(false);
        setOpen(true);
      });
    };
    window.addEventListener('readx:translate-pack-missing', onMissing);
    return () => window.removeEventListener('readx:translate-pack-missing', onMissing);
  }, []);

  useEffect(() => {
    if (!bridge) return;
    return bridge.onProgress((next) => setPercent(next));
  }, [bridge]);

  const close = useCallback(() => {
    if (installing) return;
    setOpen(false);
    setError('');
    setPercent(0);
  }, [installing]);

  const runInstall = useCallback((action: () => Promise<TranslatePackStatus>) => {
    if (installingRef.current) return;
    installingRef.current = true;
    setInstalling(true);
    setError('');
    setPercent(0);
    action()
      .then((next) => {
        setStatus(next);
        setDone(next.installed);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        installingRef.current = false;
        setInstalling(false);
      });
  }, []);

  if (!bridge) return null;

  return (
    <AppDialog open={open} onClose={close} busy={installing} className="translate-pack-dialog">
      <div className="flex flex-col gap-3 p-5 w-[min(92vw,460px)]">
        <h2 className="m-0 text-base font-semibold text-ink">
          {done ? '翻译排版引擎已就绪' : '需要安装翻译排版引擎'}
        </h2>
        {!done ? (
          <p className="m-0 text-xs leading-relaxed text-ink-muted">
            译文导入与 PDF 重排依赖本地排版引擎（约 300 MB，仅下载一次）。安装包随版本发布提供校验，也可以导入离线安装包。
          </p>
        ) : (
          <p className="m-0 text-xs leading-relaxed text-ink-muted">
            {status?.restarted === false
              ? '请重启 ReadX 后即可使用译文导入与排版功能。'
              : '本地服务已自动重连，无需重启即可立即使用译文导入与排版功能。'}
          </p>
        )}
        {installing ? <p className="m-0 text-xs text-accent" role="status">下载安装中… {percent}%</p> : null}
        {error ? <p className="m-0 text-xs text-bad" role="alert">{error}</p> : null}
        <div className="flex items-center justify-end gap-2">
          {!done && !installing ? (
            <>
              <Button variant="ghost" size="sm" onClick={close}>稍后</Button>
              <Button variant="ghost" size="sm" onClick={() => runInstall(() => bridge.installFromFile())}>
                离线安装包
              </Button>
              <Button variant="primary" size="sm" onClick={() => runInstall(() => bridge.install())}>
                立即安装
              </Button>
            </>
          ) : null}
          {done ? <Button variant="primary" size="sm" onClick={close}>知道了</Button> : null}
        </div>
        {status?.root ? <p className="m-0 text-[10px] text-ink-faint truncate" title={status.root}>{status.root}</p> : null}
      </div>
    </AppDialog>
  );
}
