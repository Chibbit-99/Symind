// Fixed command channels for the bundled development window only.
const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame && location.href === 'symind://desktop/archive.html') {
  contextBridge.exposeInMainWorld('symindNotesPreview', {
    run: request => ipcRenderer.invoke('symind:notes:run', request),
  });
  contextBridge.exposeInMainWorld('symindArchive', {
    run: command => ipcRenderer.invoke('symind:archive:run', command),
  });
}
