import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import './styles/readx-superpowers.css';
import { restoreBrowserBackup } from './lib/browserBackup';
import { ProcessingConsentDialog } from './components/ProcessingConsentDialog';

const LauncherWheel = lazy(() => import('./components/LauncherWheel').then(module => ({ default: module.LauncherWheel })));
const PetStage = lazy(() => import('./components/pet/PetStage').then(module => ({ default: module.PetStage })));
const DesktopIslandWindow = lazy(() => import('./components/research/researchbot/DesktopIslandWindow').then(module => ({ default: module.DesktopIslandWindow })));
const LingshuDockWindow = lazy(() => import('./components/research/researchbot/LingshuDockWindow').then(module => ({ default: module.LingshuDockWindow })));
const SkydiveHudWindow = lazy(() => import('./components/skydive/SkydiveHudWindow').then(module => ({ default: module.SkydiveHudWindow })));
const App = lazy(() => import('./App'));
const windowMode = new URLSearchParams(window.location.search).get('readxWindow');
const isLauncher = windowMode === 'launcher';
const isPet = windowMode === 'pet';
const isIsland = windowMode === 'island';
const isDock = windowMode === 'dock';
const isSkydiveHud = windowMode === 'skydive-hud';
if (isLauncher) document.documentElement.classList.add('readx-launcher-window');
if (isPet) document.documentElement.classList.add('readx-pet-window');
if (isIsland) document.documentElement.classList.add('readx-island-window');
if (isDock) document.documentElement.classList.add('readx-dock-window');
if (isSkydiveHud) document.documentElement.classList.add('readx-skydive-hud-window');

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root 挂载点，index.html 被改坏了');

async function mount(): Promise<void> {
  if (!isLauncher && !isPet && !isIsland && !isDock && !isSkydiveHud && window.__READX_BACKUP__) {
    const pending = await window.__READX_BACKUP__.pendingBrowserState();
    if (pending) {
      await restoreBrowserBackup(pending);
      await window.__READX_BACKUP__.acknowledgeBrowserState();
    }
    const originMigration =
      await window.__READX_BACKUP__.pendingOriginMigration?.();
    if (originMigration) {
      await restoreBrowserBackup(originMigration, { merge: true });
      await window.__READX_BACKUP__.acknowledgeOriginMigration?.();
    }
  }
  createRoot(container!).render(
  <StrictMode>
    {!isPet && !isIsland && !isDock && !isSkydiveHud ? <ProcessingConsentDialog /> : null}
    <Suspense fallback={null}>
      {isLauncher ? <LauncherWheel /> : isPet ? <PetStage /> : isIsland ? <DesktopIslandWindow /> : isDock ? <LingshuDockWindow /> : isSkydiveHud ? <SkydiveHudWindow /> : <App />}
    </Suspense>
  </StrictMode>,
);
}
void mount().catch(error => {
  container.textContent = `恢复桌面存储失败，快照仍保留，可重启重试：${error instanceof Error ? error.message : String(error)}`;
});
