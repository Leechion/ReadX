import { useEffect, useRef, useState } from 'react';
import type { DesktopUpdateStatus } from '@cbct/shared';
import { AppDialog } from './AppDialog';
import { ReleaseNotesContent } from './library/LibrarySidebar';

export const OPEN_UPDATE_ANNOUNCEMENT_EVENT = 'readx-open-update-announcement';

/**
 * 全局自动更新公告弹窗（挂载在 App 根层，覆盖书库/阅读器/LaTeX/Lab 等全部工作区）。
 * 后端每 2 小时自动检测一次新版本；检测到后推送 `upd:status`，此处自动弹出更新公告，
 * 支持直接在弹窗内查看更新内容、下载更新（含实时进度条）及一键重启安装。
 */
export function GlobalUpdateAnnouncement() {
  const bridge = window.__READX_DESKTOP_UPDATES__;
  const [status, setStatus] = useState<DesktopUpdateStatus>({ state: 'idle' });
  const [open, setOpen] = useState(false);
  const dismissedVersion = useRef<string | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    let receivedStatus = false;
    const unsubscribe = bridge.onStatus((next) => {
      receivedStatus = true;
      if (active) setStatus(next);
    });
    void bridge.getStatus().then((next) => {
      if (active && !receivedStatus) setStatus(next);
    }).catch(() => {
      /* ignore initial status read failure */
    });
    const onManualOpen = () => {
      dismissedVersion.current = null;
      setOpen(true);
    };
    window.addEventListener(OPEN_UPDATE_ANNOUNCEMENT_EVENT, onManualOpen);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener(OPEN_UPDATE_ANNOUNCEMENT_EVENT, onManualOpen);
    };
  }, [bridge]);

  useEffect(() => {
    if (status.state === 'available' && status.version) {
      if (dismissedVersion.current !== status.version) {
        setOpen(true);
      }
      return;
    }
    if (status.state === 'current' || status.state === 'idle' || status.state === 'unsupported') {
      setOpen(false);
    }
  }, [status.state, status.version]);

  if (!bridge) return null;

  const postpone = () => {
    if (status.version) dismissedVersion.current = status.version;
    setOpen(false);
  };

  const handlePrimaryAction = async () => {
    if (!bridge) return;
    try {
      if (status.state === 'available' || (status.state === 'error' && status.operation === 'download')) {
        setStatus((prev) => ({ ...prev, state: 'downloading', percent: 0 }));
        const next = await bridge.download();
        setStatus(next);
      } else if (status.state === 'downloaded' || (status.state === 'error' && status.operation === 'install')) {
        const next = await bridge.install();
        setStatus(next);
      }
    } catch {
      setStatus((prev) => ({
        ...prev,
        state: 'error',
        operation: prev.state === 'downloaded' ? 'install' : 'download',
        message: '无法完成更新操作，请重试或重新启动 ReadX。',
      }));
    }
  };

  const downloading = status.state === 'downloading';
  const downloaded = status.state === 'downloaded';
  const percent = Math.max(0, Math.min(100, Math.round(status.percent ?? 0)));
  const primaryLabel = downloading
    ? `正在下载 · ${percent}%`
    : downloaded
      ? (status.installMode === 'manual-dmg' ? '打开安装包' : '重启并安装')
      : (status.installMode === 'manual-dmg' ? '下载安装包' : '立即更新');

  return (
    <AppDialog
      open={open}
      onClose={postpone}
      className="update-confirm-dialog"
      aria-labelledby="global-update-confirm-title"
    >
      <header>
        <div>
          <p className="section-eyebrow">READX UPDATE</p>
          <h2 id="global-update-confirm-title">
            {downloaded ? '新版本已就绪' : '发现新版本'}
          </h2>
        </div>
        {status.version ? (
          <span className="update-version-chip">
            {status.currentVersion ? `v${status.currentVersion} → v${status.version}` : `v${status.version}`}
          </span>
        ) : null}
      </header>
      <section className="update-release-notes" aria-label="本次更新公告">
        <h3>更新公告</h3>
        <ReleaseNotesContent value={status.releaseNotes || '此版本包含问题修复与体验优化，建议及时更新。'} />
      </section>
      {downloading ? (
        <div className="sidebar-update-progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${percent}%` }} />
        </div>
      ) : null}
      {status.state === 'error' && status.message ? (
        <p role="alert" className="text-xs text-bad">{status.message}</p>
      ) : null}
      {status.installMode === 'manual-dmg' ? (
        <p role="note">下载并校验安装包后，退出 ReadX，将 DMG 中的新版 ReadX 拖入 Applications 覆盖，再重新打开。</p>
      ) : null}
      <footer>
        <button type="button" className="update-later-button" onClick={postpone} disabled={downloading}>
          {downloaded ? '稍后安装' : '暂不更新'}
        </button>
        <button
          type="button"
          className="update-primary-button"
          onClick={() => void handlePrimaryAction()}
          disabled={downloading}
        >
          {primaryLabel}
        </button>
      </footer>
    </AppDialog>
  );
}
