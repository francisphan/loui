// The autofill list's bridge (see autofill.js): it hears what to draw and
// reports a click on a row. Nothing else of the window chrome's bridge is
// offered here.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('loui', {
  send(channel, arg) {
    if (channel === 'autofill:pick') ipcRenderer.send('autofill:pick', arg);
  },
  on(channel, fn) {
    if (channel === 'autofill') ipcRenderer.on('autofill', (_e, payload) => fn(payload));
  },
});
