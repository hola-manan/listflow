// Gives the Weft screen its `window.claude` inside a VS Code webview (API.md): every method is a message to the
// extension, which runs the engine. Loaded before the screen's own scripts.
(() => {
  const vscode = acquireVsCodeApi();
  const boot = JSON.parse(document.getElementById('weft-boot')?.content ?? '{}');

  // The screen's small saved preferences (ui/src/lib.js `persist`): kept by the extension, not by the webview.
  const saved = { ...(boot.persist ?? {}) };
  window.__weftStorage = {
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
    else if (data?.type === 'persist' && typeof data.key === 'string') saved[data.key] = data.value; // another tab saved it
    else if (data?.type === 'hostState') vscode.setState(data.state); // the tab's chat, for after a reload
  });

  const methods = [
    'getAppState', 'saveSettings',
    'pickFolder', 'previewFolder', 'connectFolder', 'disconnectProject', 'listBranches', 'connectGit', 'cancelGit', 'listFiles', 'readFile',
    'createChat', 'listChats', 'openChat', 'send', 'cancelQueued', 'sideAsk', 'resetSideAsk', 'listCommands', 'saveImage', 'readImage', 'interrupt', 'respondPermission',
    'setPermissionMode', 'setModel', 'setEffort', 'setAgent', 'renameChat', 'closeChat', 'deleteChat', 'getTokens', 'getExchanges',
    'getImportOffer', 'importClaudeCodeChats', 'declineImport',
    'enterpriseSignIn', 'enterpriseCancelSignIn', 'enterpriseSignOut',
    'confirm', 'openExternal', 'openInEditor', 'openDiff', 'openSourceControl',
  ];
  const api = {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
  };
  for (const m of methods) api[m] = (...args) => call(m, args);
  // Each editor tab shows one chat: the screen leaves the chat list and tabs to the editor.
  api.chatPanel = { chatId: boot.chat?.chatId ?? null };
  api.ready = () => vscode.postMessage({ type: 'uiReady' });
  // The buttons at the top of a chat: a new chat or the past chats, each opened by the editor in a tab of its own.
  api.hostAction = (action) => vscode.postMessage({ type: 'hostAction', action });
  window.claude = api;

  // A webview can't show confirm() or open windows; the extension does both.
  window.confirm = () => { throw new Error('Use window.claude.confirm in a webview.'); };
  window.open = (url) => { if (url) void api.openExternal(String(url)); return null; };

  // Look like the editor: the screen's palette (Tailwind `dark-*` colors, kept as `--c-dark-*` "r g b" variables)
  // is filled from the editor's theme colors, and follows a theme change.
  document.documentElement.dataset.host = 'ide';
  const PALETTE = {
    'surface': ['editor-background'],
    'background': ['editor-background'],
    'surface-dim': ['sideBar-background', 'editor-background'],
    'surface-bright': ['list-hoverBackground'],
    'surface-container-lowest': ['input-background'],
    'surface-container-low': ['sideBar-background', 'editorGroupHeader-tabsBackground'],
    'surface-container': ['list-hoverBackground', 'toolbar-hoverBackground'],
    'surface-container-high': ['list-inactiveSelectionBackground', 'toolbar-hoverBackground'],
    'surface-container-highest': ['toolbar-activeBackground', 'list-inactiveSelectionBackground'],
    'surface-variant': ['input-background'],
    'on-surface': ['foreground'],
    'on-background': ['foreground'],
    'on-surface-variant': ['descriptionForeground'],
    'outline': ['input-placeholderForeground', 'descriptionForeground'],
    'outline-variant': ['widget-border', 'panel-border', 'input-border'],
    'primary': ['button-background'],
    'on-primary': ['button-foreground'],
    'primary-container': ['button-hoverBackground', 'button-background'],
    'on-primary-container': ['button-foreground'],
    'secondary': ['errorForeground'],
    'error': ['errorForeground'],
    'secondary-container': ['inputValidation-errorBackground'],
    'error-container': ['inputValidation-errorBackground'],
    'on-secondary-container': ['foreground'],
    'on-error-container': ['foreground'],
    'inverse-surface': ['editorHoverWidget-background'],
    'inverse-on-surface': ['editorHoverWidget-foreground', 'foreground'],
  };

  /** "#rgb", "#rrggbb(aa)" or "rgb(a)(…)" → [r, g, b, a], or null. */
  const parse = (value) => {
    const v = value.trim();
    const hex = /^#([0-9a-f]{3,8})$/i.exec(v)?.[1];
    if (hex) {
      const full = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex;
      const n = (i) => parseInt(full.slice(i, i + 2), 16);
      return [n(0), n(2), n(4), full.length === 8 ? n(6) / 255 : 1];
    }
    const rgb = /^rgba?\(([^)]+)\)$/i.exec(v)?.[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return rgb && rgb.length >= 3 ? [rgb[0], rgb[1], rgb[2], rgb[3] ?? 1] : null;
  };

  const applyTheme = () => {
    if (!document.body) return;
    const css = getComputedStyle(document.documentElement);
    const read = (name) => parse(css.getPropertyValue(`--vscode-${name}`) || '');
    const base = read('editor-background') ?? [30, 30, 30, 1];
    for (const [token, sources] of Object.entries(PALETTE)) {
      const color = sources.map(read).find(Boolean);
      if (!color) continue;
      // A see-through theme color is laid over the editor background, since the palette has no alpha of its own.
      const [r, g, b] = color.slice(0, 3).map((c, i) => Math.round(c * color[3] + base[i] * (1 - color[3])));
      document.body.style.setProperty(`--c-dark-${token}`, `${r} ${g} ${b}`);
    }
  };
  const watchTheme = () => {
    applyTheme();
    const observer = new MutationObserver(applyTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  };
  if (document.body) watchTheme(); else document.addEventListener('DOMContentLoaded', watchTheme);
})();
