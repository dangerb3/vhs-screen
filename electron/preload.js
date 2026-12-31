'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('vhs', {
  info: () => ipcRenderer.invoke('info'),
  openBrowser: (url) => ipcRenderer.invoke('open-browser', url),
  browserSourceId: () => ipcRenderer.invoke('browser-source-id'),
  focusBrowser: () => ipcRenderer.send('focus-browser'),
  pickSource: (id) => ipcRenderer.send('source-picked', id),
  onPickSource: (fn) => ipcRenderer.on('pick-source', (_e, list) => fn(list)),
  onCaptureBrowser: (fn) => ipcRenderer.on('capture-browser', () => fn()),
  mediaState: () => ipcRenderer.invoke('media-state'),
  mediaCommand: (cmd, arg) => ipcRenderer.invoke('media-command', cmd, arg),
  toggleFullscreen: () => ipcRenderer.send('toggle-fullscreen'),
  quit: () => ipcRenderer.send('quit'),
  filePath: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  probeAudio: (file) => ipcRenderer.invoke('probe-audio', file),
});
