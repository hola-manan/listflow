// The keyboard shortcuts: what each key does, how a key press is matched, and
// how keys are written in the app. No DOM or app state here, so tests can load it;
// ui/src/shortcuts.js runs the actions.
//
// A key is written as `Mod+Shift+K`. `Mod` is Cmd on macOS and Ctrl elsewhere;
// `Ctrl` is Ctrl everywhere (Ctrl+Tab switches tabs on a Mac too).

/**
 * `keys`: every key that runs it. Keys with Cmd, Ctrl or Alt work anywhere, in a text box too; plain keys
 * (J, K, /, ?) only outside text boxes, so typing them still types. `shownKeys`: what the shortcuts list shows instead.
 * `editorOwns`: in a chat that has an editor tab of its own (the IDE extension), the editor's tabs and side bars do this,
 * so the screen leaves the key to the editor.
 */
export const SHORTCUTS = [
  { id: 'newChat', editorOwns: true, group: 'Chats and tabs', label: 'New chat', keys: ['Mod+N', 'Mod+T'] },
  { id: 'closeTab', editorOwns: true, group: 'Chats and tabs', label: 'Close tab (asks first if its chat is working)', keys: ['Mod+W'] },
  { id: 'nextTab', editorOwns: true, group: 'Chats and tabs', label: 'Next tab', keys: ['Ctrl+Tab', 'Mod+Shift+]'] },
  { id: 'prevTab', editorOwns: true, group: 'Chats and tabs', label: 'Previous tab', keys: ['Ctrl+Shift+Tab', 'Mod+Shift+['] },
  { id: 'tab1', editorOwns: true, group: 'Chats and tabs', label: 'Go to tab 1 to 8', keys: ['Mod+1', 'Mod+2', 'Mod+3', 'Mod+4', 'Mod+5', 'Mod+6', 'Mod+7', 'Mod+8'], shownKeys: ['Mod+1…8'] },
  { id: 'lastTab', editorOwns: true, group: 'Chats and tabs', label: 'Go to the last tab', keys: ['Mod+9'] },

  { id: 'focusPrompt', group: 'Prompt', label: 'Go to the prompt box', keys: ['Mod+L', '/'] },
  { id: 'send', group: 'Prompt', label: 'Send', keys: [], shownKeys: ['Enter'] }, // the prompt box handles it (composer.js)
  { id: 'newLine', group: 'Prompt', label: 'New line', keys: [], shownKeys: ['Shift+Enter'] },
  { id: 'stop', group: 'Prompt', label: 'Stop the reply in progress', keys: ['Mod+.', 'Mod+Esc'], shownKeys: ['Mod+.', 'Esc'], note: 'Esc only in the prompt box' }, // a Mac may send Cmd+. as Cmd+Esc

  { id: 'nextItem', group: 'Replies', label: 'Next item', keys: ['J'] },
  { id: 'prevItem', group: 'Replies', label: 'Previous item', keys: ['K'] },
  { id: 'toggleItem', group: 'Replies', label: 'Open or close the item', keys: [], shownKeys: ['Enter', 'Space'] }, // the item itself handles it

  { id: 'toggleSidebar', editorOwns: true, group: 'Panels and dialogs', label: 'Show or hide the left sidebar', keys: ['Mod+B'] },
  { id: 'toggleFiles', editorOwns: true, group: 'Panels and dialogs', label: 'Switch the sidebar between Lists and Files', keys: ['Mod+Shift+E'] },
  { id: 'sideAsk', group: 'Panels and dialogs', label: 'Side Ask: open and type, or close', keys: ['Mod+J'] },
  { id: 'connectFolder', group: 'Panels and dialogs', label: 'Connect folder', keys: ['Mod+O'] },
  { id: 'connectGit', editorOwns: true, group: 'Panels and dialogs', label: 'Connect Git', keys: ['Mod+Shift+G'] },
  { id: 'settings', group: 'Panels and dialogs', label: 'Settings', keys: ['Mod+,'] },
  { id: 'help', group: 'Panels and dialogs', label: 'Keyboard shortcuts', keys: ['Mod+/', '?'] },
];

/** Groups in the order the shortcuts list shows them. */
export const SHORTCUT_GROUPS = [...new Set(SHORTCUTS.map((s) => s.group))];

// Keys matched by their place on the keyboard (event.code), so Shift or another layout doesn't change them.
const CODES = {
  '/': 'Slash', '.': 'Period', ',': 'Comma', '[': 'BracketLeft', ']': 'BracketRight',
  Tab: 'Tab', Enter: 'Enter', Esc: 'Escape', Space: 'Space',
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [String(i), `Digit${i}`])),
};

/** `Mod+Shift+K` → { mod, ctrl, shift, alt, key: 'K' }. */
export function parseKeys(keys) {
  const parts = keys.split('+');
  // `Mod++` would be a plus key; none of ours use it.
  const key = parts.pop();
  const has = (m) => parts.includes(m);
  return { mod: has('Mod'), ctrl: has('Ctrl'), shift: has('Shift'), alt: has('Alt'), key };
}

/** Has Cmd, Ctrl or Alt: works while typing. */
export const isChord = (keys) => { const k = parseKeys(keys); return k.mod || k.ctrl || k.alt; };

/** Does this keydown event press these keys? `isMac` decides what Mod is. */
export function isPress(event, keys, isMac) {
  const k = parseKeys(keys);
  if (isPlainSymbol(k)) return isTypedSymbol(event, k.key);
  const wantMeta = isMac && k.mod;
  const wantCtrl = k.ctrl || (!isMac && k.mod);
  if (!!event.metaKey !== wantMeta || !!event.ctrlKey !== wantCtrl || !!event.altKey !== k.alt || !!event.shiftKey !== k.shift) return false;
  if (CODES[k.key]) return event.code === CODES[k.key];
  if (/^[A-Z]$/.test(k.key)) {
    const typed = String(event.key ?? '');
    // The letter typed (other layouts included); where Alt or a non-Latin layout types something else, its place on the keyboard.
    return typed.toLowerCase() === k.key.toLowerCase() || (!/^[a-z]$/i.test(typed) && event.code === `Key${k.key}`);
  }
  return event.key === k.key;
}

/** A symbol with no modifier, like `/` or `?`: it's the character typed, since layouts put symbols on different keys. */
const isPlainSymbol = (k) => !k.mod && !k.ctrl && !k.alt && !k.shift && /^[^A-Za-z0-9]$/.test(k.key);

/** Typed with Shift or AltGr as the layout needs (AltGr reads as Ctrl+Alt on Windows), but never with Cmd, Ctrl or Alt. */
function isTypedSymbol(event, symbol) {
  const isAltGr = !!event.getModifierState?.('AltGraph');
  return event.key === symbol && !event.metaKey && (isAltGr || (!event.ctrlKey && !event.altKey));
}

/** The shortcut this key press runs, or null. `isTyping`: the press is in a text box. */
export function shortcutFor(event, { isMac, isTyping = false, inEditorTab = false } = {}) {
  for (const s of SHORTCUTS) {
    if (inEditorTab && s.editorOwns) continue;
    const i = s.keys.findIndex((keys) => (!isTyping || isChord(keys)) && isPress(event, keys, isMac));
    if (i >= 0) return { id: s.id, index: i };
  }
  return null;
}

const MAC_SYMBOLS = { Mod: '⌘', Ctrl: '⌃', Shift: '⇧', Alt: '⌥', Enter: '↩', Tab: '⇥', Esc: 'esc', Space: 'Space' };

/** How keys are written in the app: `⌘⇧G` on a Mac, `Ctrl+Shift+G` elsewhere. Returns the separate parts. */
export function keyParts(keys, isMac) {
  if (keys === '?' || keys === '/') return [keys];
  const parts = keys === 'Mod++' ? ['Mod', '+'] : keys.split('+');
  return parts.map((p) => (isMac ? MAC_SYMBOLS[p] ?? p : p === 'Mod' ? 'Ctrl' : p));
}

export const formatKeys = (keys, isMac) => keyParts(keys, isMac).join(isMac ? '' : '+');

/** For a button's tooltip: "New chat (⌘N)". */
export function withKeys(label, id, isMac) {
  const s = SHORTCUTS.find((x) => x.id === id);
  const keys = (s?.shownKeys ?? s?.keys ?? [])[0];
  return keys ? `${label} (${formatKeys(keys, isMac)})` : label;
}

/** Text boxes, where plain letters type and shortcuts without Cmd or Ctrl stay off. */
export function isTextField(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color', 'file', 'image'].includes((el.type || 'text').toLowerCase());
}

/** The tab to show after `next` / `prev` / a number, wrapping around. `tabs`: the open tabs' ids. */
export function tabAfter(tabs, activeId, move) {
  if (!tabs.length) return null;
  const i = Math.max(0, tabs.indexOf(activeId));
  if (move === 'next') return tabs[(i + 1) % tabs.length];
  if (move === 'prev') return tabs[(i - 1 + tabs.length) % tabs.length];
  if (move === 'last') return tabs.at(-1);
  return tabs[move] ?? null; // a number: that tab, counted from 0
}

/** The item to go to with J or K: the next or previous one, or with none chosen, the first or last one in view. */
export function itemAfter(count, current, dir, firstInView = 0, lastInView = count - 1) {
  if (!count) return -1;
  if (current < 0) return dir > 0 ? firstInView : lastInView;
  return Math.min(count - 1, Math.max(0, current + dir));
}
