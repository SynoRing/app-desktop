// Ring firmware, as far as the shell is concerned: it reads the release list for the page and keeps the update
// images in the app's own data folder (firmware-files.mjs). What to fetch, when, and what to tell the person is
// the page's business (apps/web/src/firmware/catalogue.ts); putting an image on a ring is too, over Bluetooth.
import { app, ipcMain } from 'electron';
import path from 'node:path';
import { firmwareFiles } from './firmware-files.mjs';

/** @param {() => import('electron').BrowserWindow | null} window The window to answer. */
export function startFirmware(window) {
  const fromWindow = (event) => window() !== null && event.sender === window()?.webContents;
  // A copy run from the sources can be pointed at another release list, to try the update without a release:
  // SYNORING_FIRMWARE_MANIFEST is the manifest's address, and its files have to lie in the same folder.
  const trial = app.isPackaged ? '' : (process.env.SYNORING_FIRMWARE_MANIFEST ?? '');
  const files = firmwareFiles({
    dir: path.join(app.getPath('userData'), 'firmware'),
    ...(trial ? { manifestUrl: trial, downloadBase: new URL('.', trial).href, notesUrl: () => null } : {}),
  });

  ipcMain.handle('firmware:check', (event) => (fromWindow(event) ? files.check() : { ok: false, detail: 'refused' }));
  ipcMain.handle('firmware:has', (event, file) => fromWindow(event) && files.has(file));
  ipcMain.handle('firmware:read', (event, file) => (fromWindow(event) ? files.read(file) : null));
  ipcMain.handle('firmware:download', (event, file) => {
    if (!fromWindow(event)) return { ok: false, bad: false, detail: 'refused' };
    let told = 0;
    return files.download(file, (received, size) => {
      // Often enough to move a progress bar, not once for every packet.
      if (received < size && Date.now() - told < 200) return;
      told = Date.now();
      window()?.webContents.send('firmware:progress', { file: file.file, received, size });
    });
  });
}
