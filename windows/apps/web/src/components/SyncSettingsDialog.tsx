import { useCallback, useEffect, useId, useState } from 'react';
import '../styles/components/ai-settings.css';
import { api, type SyncConflictPair } from '../api/client';
import { AppDialog } from './AppDialog';
import { captureBrowserBackup } from '../lib/browserBackup';
import { Button, Chip, Field, Select, Textarea } from './ui/Primitives';

type SyncProvider = 'folder' | 'jianguoyun';

export function SyncSettingsPane({
  onSyncComplete,
  onProviderChange,
  onBusyChange,
}: {
  onSyncComplete?: () => void;
  onProviderChange?: (provider: SyncProvider) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [provider, setProvider] = useState<SyncProvider>('folder');
  const [folderPath, setFolderPath] = useState('');
  const [webdavUsername, setWebdavUsername] = useState('');
  const [password, setPassword] = useState('');
  const [lastSync, setLastSync] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [conflicts, setConflicts] = useState<SyncConflictPair[]>([]);
  const [customDrafts, setCustomDrafts] = useState<Record<string, string>>({});
  const [resolvingId, setResolvingId] = useState('');
  const idPrefix = useId();

  useEffect(() => { onProviderChange?.(provider); }, [provider, onProviderChange]);
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);

  const refreshConflicts = useCallback(async () => {
    try {
      const data = await api.syncConflicts();
      setConflicts(data.conflicts ?? []);
    } catch {
      // Ignore conflict fetch failure when settings dialog initializes
    }
  }, []);

  const backup = async (action: 'create' | 'restore') => {
    if (busy || !window.__READX_BACKUP__) return;
    setBusy(true);
    setNotice('正在准备本地存储快照…');
    try {
      if (!await window.__READX_BACKUP__.prepare(action)) {
        setNotice('操作已取消');
        return;
      }
      const state = await captureBrowserBackup();
      const started = await window.__READX_BACKUP__.run(action, state);
      setNotice(started ? '应用即将关闭，完成后会自动重新启动。' : '操作已取消');
    } catch (error) {
      await window.__READX_BACKUP__.cancel();
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    void api.syncSettings().then(async (settings) => {
      if (!active) return;
      setProvider(settings.provider === 'jianguoyun' ? 'jianguoyun' : 'folder');
      setFolderPath(settings.provider === 'folder' ? settings.folderPath : '');
      setWebdavUsername(settings.webdavUsername);
      setLastSync(settings.lastSync);
      const savedPassword = await window.__READX_SYNC__?.getNutstorePassword();
      if (active && savedPassword) setPassword(savedPassword);
    }).catch((cause) => {
      if (active) setNotice(cause instanceof Error ? cause.message : String(cause));
    });
    void refreshConflicts();
    return () => { active = false; };
  }, [refreshConflicts]);

  const chooseFolder = async () => {
    try {
      const selected = await window.__READX_SYNC__?.chooseFolder();
      if (selected) {
        setFolderPath(selected);
        setNotice('');
      }
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const saveSettings = async () => {
    if (busy) return;
    if (provider === 'jianguoyun' && (!webdavUsername.trim() || !password)) {
      setNotice('请输入坚果云账号邮箱和应用密码。');
      return;
    }
    if (provider === 'folder' && !folderPath.trim()) {
      setNotice('请选择同步文件夹。');
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      await api.saveSyncSettings({
        provider,
        ...(provider === 'folder' ? { folderPath: folderPath.trim() } : { webdavUsername: webdavUsername.trim() }),
      });
      if (provider === 'jianguoyun') await window.__READX_SYNC__?.setNutstorePassword(password);
      else await window.__READX_SYNC__?.setNutstorePassword('');
      setNotice(provider === 'jianguoyun' ? '坚果云设置已保存。点击“立即同步”验证连接并合并书库、阅读进度和笔记。' : '同步文件夹设置已保存。');
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const syncNow = async () => {
    if (busy) return;
    if (provider === 'jianguoyun' && (!webdavUsername.trim() || !password)) {
      setNotice('请先填写坚果云账号邮箱和应用密码。');
      return;
    }
    if (provider === 'folder' && !folderPath.trim()) {
      setNotice('请先选择同步文件夹。');
      return;
    }
    setBusy(true);
    setNotice('正在合并书库、阅读进度和笔记…');
    try {
      const saved = await api.syncSettings();
      const sameConnection = provider === saved.provider && (
        provider === 'jianguoyun'
          ? webdavUsername.trim() === saved.webdavUsername
          : folderPath.trim() === saved.folderPath
      );
      if (!sameConnection) {
        await api.saveSyncSettings({
          provider,
          ...(provider === 'folder' ? { folderPath: folderPath.trim() } : { webdavUsername: webdavUsername.trim() }),
        });
      }
      const result = await api.syncNow({ password: provider === 'jianguoyun' ? password : undefined });
      if (provider === 'jianguoyun') await window.__READX_SYNC__?.setNutstorePassword(password);
      setLastSync(result.lastSync);
      setNotice(`同步完成：${result.documents} 篇文档、${result.readingPositions} 条阅读位置、${result.annotations} 条笔记。`);
      await refreshConflicts();
      window.dispatchEvent(new Event('readx-sync-complete'));
      onSyncComplete?.();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sync-settings-pane">
      {window.__READX_BACKUP__ ? (
        <section className="ai-card flex flex-col gap-3">
          <header>完整备份与恢复</header>
          <p className="ai-hint">
            保存论文、数据库、译文、LaTeX 项目、聊天、研究工作台及独立文库。备份在应用关闭后执行，完成后自动重启；恢复前校验文件并保留当前数据。备份可能包含服务密钥，请妥善保管。
          </p>
          <div className="ai-ocr-actions">
            <Button variant="secondary" disabled={busy} onClick={() => void backup('create')}>创建完整备份</Button>
            <Button variant="secondary" disabled={busy} onClick={() => void backup('restore')}>从备份恢复</Button>
          </div>
        </section>
      ) : null}

      <section className="ai-card flex flex-col gap-3">
        <header><span className="ai-card-icon" aria-hidden="true">⇄</span>选择同步服务商</header>
        <Field label="服务商" htmlFor={`${idPrefix}-provider`}>
          <Select
            id={`${idPrefix}-provider`}
            value={provider}
            disabled={busy}
            onChange={(event) => {
              setProvider(event.target.value as SyncProvider);
              setNotice('');
            }}
          >
            <option value="jianguoyun">坚果云（WebDAV）</option>
            <option value="folder">本地 / 已同步文件夹</option>
            <option value="onedrive" disabled>OneDrive（等待 Client ID）</option>
          </Select>
        </Field>
        {provider === 'jianguoyun' ? (
          <>
            <p className="ai-hint">
              使用坚果云的 WebDAV 服务。请先在坚果云网页端创建专用的应用密码；ReadX 会把密码加密保存在本机，不会同步到其他设备。
            </p>
            <Field label="坚果云账号邮箱" htmlFor={`${idPrefix}-email`}>
              <input
                id={`${idPrefix}-email`}
                type="email"
                className="rx-field-control"
                autoComplete="username"
                value={webdavUsername}
                disabled={busy}
                onChange={(event) => setWebdavUsername(event.target.value)}
                placeholder="用于登录坚果云的邮箱"
              />
            </Field>
            <Field
              label="坚果云应用密码"
              htmlFor={`${idPrefix}-password`}
              hint={
                <a href="https://help.jianguoyun.com/?p=2064" target="_blank" rel="noopener noreferrer">
                  查看坚果云 WebDAV 应用密码说明
                </a>
              }
            >
              <input
                id={`${idPrefix}-password`}
                type="password"
                className="rx-field-control"
                autoComplete="current-password"
                value={password}
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="在坚果云安全选项中生成"
              />
            </Field>
          </>
        ) : (
          <>
            <p className="ai-hint">
              选择两台设备都能访问的同一个同步目录，例如 OneDrive 或其他网盘客户端的本地同步目录。
            </p>
            <Field label="同步文件夹" htmlFor={`${idPrefix}-folder`}>
              <div className="ai-sync-folder">
                <input
                  id={`${idPrefix}-folder`}
                  className="rx-field-control flex-1 min-w-0"
                  value={folderPath}
                  disabled={busy}
                  onChange={(event) => setFolderPath(event.target.value)}
                  placeholder="选择本机的网盘同步文件夹"
                  aria-label="同步文件夹路径"
                />
                {window.__READX_SYNC__ ? (
                  <Button variant="secondary" disabled={busy} onClick={() => void chooseFolder()}>
                    选择文件夹
                  </Button>
                ) : null}
              </div>
            </Field>
          </>
        )}
        <div className="ai-ocr-actions">
          <Button variant="secondary" disabled={busy} onClick={() => void saveSettings()}>
            {busy ? '处理中…' : '保存连接'}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void syncNow()}>
            {busy ? '同步中…' : '立即同步'}
          </Button>
        </div>
        {lastSync ? <p className="ai-hint">上次同步：{new Date(lastSync).toLocaleString()}</p> : null}
        {notice ? (
          <p role="status" className={`ai-result${notice.includes('完成') || notice.includes('连接') ? ' ok' : ''}`}>
            {notice}
          </p>
        ) : null}
      </section>

      {conflicts.length > 0 ? (
        <section className="ai-card sync-conflicts-card flex flex-col gap-3">
          <header className="flex items-center justify-between gap-2">
            <span>待合并的跨设备批注冲突</span>
            <Chip tone="warn">{conflicts.length}</Chip>
          </header>
          <p className="ai-hint">
            多台设备同时修改同一条批注时会自动保留冲突副本；请对比两侧内容并选择保留策略或手动合并。
          </p>
          <div className="sync-conflict-list">
            {conflicts.map((pair) => {
              const draft = customDrafts[pair.conflictId] ?? [pair.original?.note, pair.conflict.note].filter(Boolean).join('\n---\n');
              const resolving = resolvingId === pair.conflictId;
              const resolveWith = async (decision: 'keep_original' | 'keep_conflict' | 'keep_both' | 'custom') => {
                setResolvingId(pair.conflictId);
                try {
                  await api.resolveSyncConflict({
                    conflictId: pair.conflictId,
                    originalId: pair.originalId,
                    decision,
                    ...(decision === 'custom' ? { mergedNote: draft } : {}),
                  });
                  await refreshConflicts();
                  onSyncComplete?.();
                } catch (cause) {
                  setNotice(cause instanceof Error ? cause.message : String(cause));
                } finally {
                  setResolvingId('');
                }
              };
              return (
                <article key={pair.conflictId} className="sync-conflict-item">
                  <div className="sync-conflict-head">
                    <strong>{pair.documentTitle || pair.documentKey}</strong>
                    <span>{pair.conflict.page ? `第 ${pair.conflict.page} 页` : '文档批注'}</span>
                  </div>
                  {pair.conflict.quote ? <blockquote className="sync-conflict-quote">{pair.conflict.quote}</blockquote> : null}
                  <div className="sync-conflict-columns">
                    <div>
                      <span className="sync-conflict-label">
                        原版本 {pair.original ? `(${new Date(pair.original.updatedAt).toLocaleString()})` : '（已删除）'}
                      </span>
                      <p>{pair.original?.note || '（无文字内容）'}</p>
                    </div>
                    <div>
                      <span className="sync-conflict-label">
                        冲突副本 ({new Date(pair.conflict.updatedAt).toLocaleString()})
                      </span>
                      <p>{pair.conflict.note || '（无文字内容）'}</p>
                    </div>
                  </div>
                  <Textarea
                    rows={3}
                    value={draft}
                    disabled={resolving || busy}
                    onChange={(e) => setCustomDrafts((prev) => ({ ...prev, [pair.conflictId]: e.target.value }))}
                    aria-label="自定义合并批注内容"
                  />
                  <div className="sync-conflict-actions">
                    {pair.original ? (
                      <Button variant="secondary" size="sm" disabled={resolving || busy} onClick={() => void resolveWith('keep_original')}>
                        仅保留原版
                      </Button>
                    ) : null}
                    <Button variant="secondary" size="sm" disabled={resolving || busy} onClick={() => void resolveWith('keep_conflict')}>
                      采用冲突副本
                    </Button>
                    <Button variant="secondary" size="sm" disabled={resolving || busy} onClick={() => void resolveWith('keep_both')}>
                      两条都保留
                    </Button>
                    <Button variant="primary" size="sm" disabled={resolving || busy} onClick={() => void resolveWith('custom')}>
                      保存合并文本
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}

export function SyncSettingsDialog({ onClose, onSyncComplete }: { onClose: () => void; onSyncComplete: () => void }) {
  const [provider, setProvider] = useState<SyncProvider>('folder');
  const [busy, setBusy] = useState(false);

  return (
    <AppDialog open onClose={onClose} busy={busy} className="ai-settings" aria-labelledby="sync-settings-title">
      <header className="ai-settings-head">
        <Button variant="ghost" size="sm" className="ai-back" onClick={onClose} aria-label="关闭同步设置">←</Button>
        <h2 id="sync-settings-title">跨设备同步</h2>
        <Chip tone={provider === 'jianguoyun' ? 'good' : 'mute'}>{provider === 'jianguoyun' ? '坚果云' : '本地目录'}</Chip>
      </header>
      <div className="ai-settings-body">
        <SyncSettingsPane onSyncComplete={onSyncComplete} onProviderChange={setProvider} onBusyChange={setBusy} />
      </div>
      <footer className="ai-settings-foot">
        <Button variant="primary" disabled={busy} onClick={onClose}>完成</Button>
      </footer>
    </AppDialog>
  );
}
