// Keeps the installed app up to date from the project's GitHub releases (electron-builder.yml, `publish`).
// A new version is fetched in the background and put in place when the app is next closed; the app never
// restarts by itself, since a ring may be in the middle of a recording, a calibration or a firmware transfer.
import { app, ipcMain } from 'electron';
import electronUpdater from 'electron-updater';

const FIRST_CHECK_MS = 10_000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

/**
 * What the page is shown (apps/web/src/ble/desktop.ts, UpdateState).
 * phase: 'off' (a copy run from the sources updates nothing) | 'idle' | 'checking' | 'current' | 'downloading' |
 * 'ready' | 'failed'.
 */
let state = { phase: app.isPackaged ? 'idle' : 'off', current: app.getVersion(), version: null, percent: null, detail: null };

/** @param {() => import('electron').BrowserWindow | null} window The window to keep informed. */
export function startUpdates(window) {
  const fromWindow = (event) => window() !== null && event.sender === window()?.webContents;
  // Only an installed copy has an updater: asking the library for it in a copy run from the sources sets one up
  // for nothing.
  const autoUpdater = state.phase === 'off' ? null : electronUpdater.autoUpdater;
  const set = (next) => {
    state = { ...state, ...next };
    window()?.webContents.send('update:state', state);
  };
  const check = () => {
    // One at a time, and nothing to look for once a version waits to be installed.
    if (!autoUpdater || state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'ready') return;
    set({ phase: 'checking', detail: null });
    // The failure also arrives as the 'error' event below.
    autoUpdater.checkForUpdates().catch(() => {});
  };

  ipcMain.handle('update:state', (event) => (fromWindow(event) ? state : null));
  ipcMain.on('update:check', (event) => fromWindow(event) && check());
  ipcMain.on('update:install', (event) => {
    // Quietly, and start the app again afterwards.
    if (fromWindow(event) && state.phase === 'ready') autoUpdater?.quitAndInstall(true, true);
  });
  if (!autoUpdater) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', (info) => set({ phase: 'downloading', version: info.version, percent: 0 }));
  autoUpdater.on('update-not-available', () => set({ phase: 'current', version: null, percent: null }));
  autoUpdater.on('download-progress', (progress) => set({ phase: 'downloading', percent: Math.round(progress.percent) }));
  autoUpdater.on('update-downloaded', (info) => set({ phase: 'ready', version: info.version, percent: 100 }));
  autoUpdater.on('error', (error) => {
    console.warn(`[update] ${error?.message ?? error}`);
    set({ phase: 'failed', percent: null, detail: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
  });

  setTimeout(check, FIRST_CHECK_MS);
  setInterval(check, CHECK_EVERY_MS);
}
