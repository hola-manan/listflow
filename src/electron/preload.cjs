// Exposes `window.claude` to the UI. This is the entire surface the screen talks to.
// Reference: API.md
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Map(); // type -> Set<fn>
const dispatch = (ev) => {
  for (const key of [ev.type, '*']) for (const fn of listeners.get(key) ?? []) {
    try { fn(ev); } catch (err) { console.error(err); }
  }
};
ipcRenderer.on('claude:event', (_e, ev) => dispatch(ev));
ipcRenderer.on('claude:gitProgress', (_e, line) => dispatch({ type: 'git.progress', line }));
ipcRenderer.on('claude:enterprise', (_e, status) => dispatch({ type: 'enterprise.status', status }));

const methods = [
  'getAppState', 'saveSettings',
  'pickFolder', 'previewFolder', 'connectFolder', 'disconnectProject', 'listBranches', 'connectGit', 'cancelGit', 'listFiles', 'readFile',
  'createChat', 'listChats', 'openChat', 'send', 'cancelQueued', 'sideAsk', 'resetSideAsk', 'listCommands', 'saveImage', 'readImage', 'interrupt', 'respondPermission',
  'setPermissionMode', 'setModel', 'setEffort', 'setAgent', 'renameChat', 'closeChat', 'deleteChat', 'getTokens', 'getSavings', 'getExchanges',
  'getImportOffer', 'importClaudeCodeChats', 'declineImport',
  'enterpriseSignIn', 'enterpriseCancelSignIn', 'enterpriseSignOut',
  'viewingChat', 'devRestart',
];

const api = {
  /** Subscribe to an event type ('assistant.delta', 'reply.structured', …) or '*'. Returns unsubscribe. */
  on(type, fn) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
    return () => listeners.get(type)?.delete(fn);
  },
};
for (const m of methods) api[m] = (...args) => ipcRenderer.invoke(`claude:${m}`, ...args);

contextBridge.exposeInMainWorld('claude', api);
