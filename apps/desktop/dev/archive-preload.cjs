// The development window exposes just this archive command method.
const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame && location.href === 'symind://desktop/archive.html') {
  contextBridge.exposeInMainWorld('symindArchive', {
    run: command => ipcRenderer.invoke('symind:archive:run', command),
  });
}
