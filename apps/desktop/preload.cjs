// The bridge the page sees as window.synoDesktop (typed in apps/web/src/ble/desktop.ts).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('synoDesktop', {
  onDevices(listener) {
    const handler = (_event, devices) => listener(devices);
    ipcRenderer.on('ble:devices', handler);
    return () => ipcRenderer.removeListener('ble:devices', handler);
  },
  pick: (id) => ipcRenderer.send('ble:pick', id),
  cancel: () => ipcRenderer.send('ble:cancel'),
  prefer: (id) => ipcRenderer.send('ble:prefer', id),
  gesture: (name) => ipcRenderer.send('gesture', name),
});
