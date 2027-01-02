// The only bridge between the window chrome and the main process. Web pages
// in tabs never get this: tab views have no preload.
const { contextBridge, ipcRenderer } = require('electron');

const SEND = new Set([
  'layout', 'tab:new', 'tab:select', 'tab:pick', 'tab:close', 'tab:menu', 'tab:move', 'tab:pin', 'tabs:layout', 'go', 'back', 'forward', 'reload',
  'tab:detach', 'group:detach', 'group:menu', 'window:new', 'window:close', 'menu:show', 'louis:menu',
  'devtools', 'pick:start', 'pick:cancel', 'pick:remove', 'pause', 'handoff:answer',
  'group:close', 'device:menu', 'relay:set', 'update:install', 'chat:send', 'chat:stop', 'chat:reset',
  'find', 'find:open', 'find:close',
  'download:act', 'download:ask', 'download:clear',
  'permission:answer', 'permission:forget', 'http-auth:answer',
  'suggest:query', 'suggest:show', 'suggest:hide', 'suggest:pick', 'calc:copy', 'history:list', 'history:remove', 'history:clear',
  'shields:menu', 'shields:set',
  'print', 'print:save-pdf', 'search:set', 'brave:open', 'brave:add', 'brave:remove',
  'bookmarks', 'passwords', 'autofill', 'reader:toggle',
  'prompt:answer', 'prompt:next', 'consent:revoke',
  'activity',
  'pip:open',
  'page:focus', 'panel:shown', 'panel:width',
  'guard:answer', 'guard:show', 'guard:set', 'guard:site-add', 'guard:site-remove', 'guard:forget', 'guard:untrust',
  'tab:reveal', 'window:close-answer', 'device:reset',
  'tab:card',
  'voice',
  'claude',
]);
const LISTEN = new Set([
  'state', 'feed', 'chat', 'focus-address', 'toggle-panel', 'show-relay', 'focus-find', 'toggle-downloads',
  'show-permissions', 'suggestions', 'suggest', 'suggest:pick', 'history', 'history:changed', 'show-history',
  'bookmarks', 'passwords', 'autofill',
  'activity', 'show-activity',
  'group:end',
  'tab:ask-close', 'update:ask', 'page-pressed', 'show-menu', 'show-louis', 'louis:closed',
  'hint',
  'voice',
]);

contextBridge.exposeInMainWorld('loui', {
  send(channel, arg) {
    if (SEND.has(channel)) ipcRenderer.send(channel, arg);
  },
  on(channel, fn) {
    if (LISTEN.has(channel)) ipcRenderer.on(channel, (_e, payload) => fn(payload));
  },
});
