// Bridge between the FileHop window and the desktop app. Only these few functions are exposed.
'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('filehop', {
  desktop: true,
  platform: process.platform,
  /** Path on disk of a file or folder dropped into the window. */
  pathForFile: (file) => { try { return webUtils.getPathForFile(file) || null; } catch { return null; } },
  pickFiles: () => ipcRenderer.invoke('pick-files'),
  pickFolders: () => ipcRenderer.invoke('pick-folders'),
  pickReceiveFolder: () => ipcRenderer.invoke('pick-receive-folder'),
  scanPaths: (paths) => ipcRenderer.invoke('scan-paths', paths),
  sendPaths: (peerId, paths) => ipcRenderer.invoke('send-paths', peerId, paths),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  openReleases: () => ipcRenderer.invoke('open-releases'),
  onUpdate: (callback) => {
    ipcRenderer.on('update', (_event, state) => callback(state));
    ipcRenderer.invoke('update-status').then(callback);
  },
});
