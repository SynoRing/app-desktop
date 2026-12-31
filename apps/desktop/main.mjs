// The desktop shell: one window showing the web app, plus the one thing a page cannot do by itself,
// which is to choose a Bluetooth device without the browser's own chooser.
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, shell } from 'electron';
import path from 'node:path';
import { startFirmware } from './firmware.mjs';
import { startUpdates } from './update.mjs';

// Run from the sources this is apps/desktop; installed, it is the packed app, which carries the built page with it
// (build.mjs).
const here = app.getAppPath();
const PAGE = app.isPackaged ? path.join(here, 'web/index.html') : path.join(here, '../web/dist/index.html');
const dev = process.argv.includes('--dev');
const DEV_URL = 'http://localhost:5173';
const mac = process.platform === 'darwin';

/** @type {BrowserWindow | null} */
let win = null;
/** @type {((deviceId: string) => void) | null} The pending answer to navigator.bluetooth.requestDevice. */
let answer = null;
/** @type {string | null} The device to answer with as soon as the scan sees it, instead of listing what is found. */
let preferred = null;
/** @type {string | null} A device picked from the page's list that the running scan has not reported yet. */
let awaited = null;
/** @type {string[]} Ids the running scan has reported so far. */
let listed = [];

function reply(deviceId) {
  awaited = null;
  listed = [];
  const callback = answer;
  answer = null;
  callback?.(deviceId);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#050709',
    autoHideMenuBar: true,
    // On the Mac the page reaches up to the window's edge and leaves the top 28 px to these buttons
    // (apps/web/src/shell.ts).
    ...(mac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 20, y: 16 } } : {}),
    title: 'Syno Ring',
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  // Chromium fires this repeatedly while it scans. Electron shows no chooser of its own: the page lists the
  // devices and one of them is passed to the callback (https://electronjs.org/docs/latest/tutorial/devices).
  win.webContents.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault();
    // Every event brings a new callback for the same request; the latest one is the one to answer.
    answer = callback;
    listed = devices.map((device) => device.deviceId);
    if (awaited && listed.includes(awaited)) return reply(awaited);
    if (preferred) {
      // The page decides how long to wait and cancels the request itself.
      if (devices.some((device) => device.deviceId === preferred)) reply(preferred);
      return;
    }
    win?.webContents.send('ble:devices', devices.map((device) => ({ id: device.deviceId, name: device.deviceName })));
  });

  // Links leave the app; the window itself only ever shows the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!(dev && url.startsWith(DEV_URL)) && !url.startsWith('file:')) event.preventDefault();
  });
  win.on('closed', () => {
    reply('');
    win = null;
  });

  if (dev) void win.loadURL(DEV_URL);
  else void win.loadFile(PAGE);
}

/** The Mac always shows a menu, and copy, paste and quit only work through it. Elsewhere there is none to see. */
function createMenu() {
  if (!mac) return;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }, ...(app.isPackaged ? [] : [{ role: 'reload' }, { role: 'toggleDevTools' }])] },
      { role: 'windowMenu' },
    ]),
  );
}

const fromWindow = (event) => win !== null && event.sender === win.webContents;
// The page keeps a ring listed for a few scans after it was last reported, so a pick may have to wait for the
// running scan to see that ring again.
ipcMain.on('ble:pick', (event, id) => {
  if (!fromWindow(event)) return;
  if (listed.includes(String(id))) reply(String(id));
  else awaited = String(id);
});
ipcMain.on('ble:cancel', (event) => fromWindow(event) && reply(''));
ipcMain.on('ble:prefer', (event, id) => {
  if (fromWindow(event)) preferred = id ? String(id) : null;
});
// Asking for a Bluetooth device needs a user gesture; the page asks for one to start scanning as it opens.
ipcMain.on('gesture', (event, name) => {
  if (!fromWindow(event) || !/^[A-Za-z_$][\w$]*$/.test(String(name))) return;
  void win?.webContents.executeJavaScript(`typeof window.${name} === 'function' && void window.${name}()`, true);
});

// A second launch brings the running window forward: two copies would reach for the same ring, and an update
// cannot replace the files of a copy that is still running.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  // The page is dark whatever the system is set to, so the title bar and the menus are too.
  nativeTheme.themeSource = 'dark';
  app.whenReady().then(() => {
    createMenu();
    createWindow();
    startUpdates(() => win);
    startFirmware(() => win);
    app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
  });
  app.on('window-all-closed', () => mac || app.quit());
}
