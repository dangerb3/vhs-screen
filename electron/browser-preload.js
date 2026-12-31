'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vhsBrowser', {
  watch: () => ipcRenderer.send('watch-in-vhs'),
  onNavigate: (fn) => ipcRenderer.on('navigate', (_e, url) => fn(url)),
});
