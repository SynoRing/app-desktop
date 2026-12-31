// The bridge the page sees as window.synoDesktop (typed in apps/web/src/ble/desktop.ts).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('synoDesktop', {
  platform: process.platform,
  onDevices(listener) {
    const handler = (_event, devices) => listener(devices);
    ipcRenderer.on('ble:devices', handler);
    return () => ipcRenderer.removeListener('ble:devices', handler);
  },
  pick: (id) => ipcRenderer.send('ble:pick', id),
  cancel: () => ipcRenderer.send('ble:cancel'),
  prefer: (id) => ipcRenderer.send('ble:prefer', id),
  gesture: (name) => ipcRenderer.send('gesture', name),
  update: {
    state: () => ipcRenderer.invoke('update:state'),
    onState(listener) {
      const handler = (_event, state) => listener(state);
      ipcRenderer.on('update:state', handler);
      return () => ipcRenderer.removeListener('update:state', handler);
    },
    check: () => ipcRenderer.send('update:check'),
    install: () => ipcRenderer.send('update:install'),
  },
  firmware: {
    check: () => ipcRenderer.invoke('firmware:check'),
    has: (file) => ipcRenderer.invoke('firmware:has', file),
    download: (file) => ipcRenderer.invoke('firmware:download', file),
    onProgress(listener) {
      const handler = (_event, progress) => listener(progress);
      ipcRenderer.on('firmware:progress', handler);
      return () => ipcRenderer.removeListener('firmware:progress', handler);
    },
    read: (file) => ipcRenderer.invoke('firmware:read', file),
  },
});
