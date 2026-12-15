// Gives the Listflow screen its `window.claude` inside a VS Code webview (API.md): every method is a message to the
// extension, which runs the engine. Loaded before the screen's own scripts.
(() => {
  const vscode = acquireVsCodeApi();
  const boot = JSON.parse(document.getElementById('listflow-boot')?.content ?? '{}');

  // The screen's small saved preferences (ui/src/lib.js `persist`): kept by the extension, not by the webview.
  const saved = { ...(boot.persist ?? {}) };
  window.__listflowStorage = {
    getItem: (key) => (key in saved ? saved[key] : null),
    setItem: (key, value) => { saved[key] = value; vscode.postMessage({ type: 'persist', key, value }); },
  };

  const listeners = new Map(); // type -> Set<fn>
  const dispatch = (ev) => {
    for (const key of [ev.type, '*']) for (const fn of listeners.get(key) ?? []) {
      try { fn(ev); } catch (err) { console.error(err); }
    }
  };

  const pending = new Map(); // id -> { resolve, reject }
  let nextId = 1;
  const call = (method, args) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    vscode.postMessage({ type: 'call', id, method, args });
  });

  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'result') {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (data.ok) p?.resolve(data.value); else p?.reject(new Error(data.error));
    } else if (data?.type === 'event') dispatch(data.ev);
  });

  const methods = [
    'getAppState', 'saveSettings',
    'pickFolder', 'previewFolder', 'connectFolder', 'disconnectProject', 'listBranches', 'connectGit', 'cancelGit', 'listFiles', 'readFile',
    'createChat', 'listChats', 'openChat', 'send', 'cancelQueued', 'sideAsk', 'resetSideAsk', 'interrupt', 'respondPermission',
    'setPermissionMode', 'setModel', 'setEffort', 'setAgent', 'renameChat', 'closeChat', 'deleteChat', 'getTokens', 'getExchanges',
    'getImportOffer', 'importClaudeCodeChats', 'declineImport',
    'enterpriseSignIn', 'enterpriseCancelSignIn', 'enterpriseSignOut',
    'confirm', 'openExternal', 'openInEditor', 'openDiff',
  ];
  const api = {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
  };
  for (const m of methods) api[m] = (...args) => call(m, args);
  api.restoreTabs = true; // the screen keeps its open chats for the next time the tab opens
  api.ready = () => vscode.postMessage({ type: 'uiReady' });
  window.claude = api;

  // A webview can't show confirm() or open windows; the extension does both.
  window.confirm = () => { throw new Error('Use window.claude.confirm in a webview.'); };
  window.open = (url) => { if (url) void api.openExternal(String(url)); return null; };

})();
