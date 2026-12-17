// Runs the keyboard shortcuts in ui/src/keys.js. One keydown listener for the
// whole window; dialogs, menus and the prompt box keep their own keys (Esc, Enter).
import { S, update, newChat, closeTab, setLayout, stop, activeChat, isChatPanel, connectGit } from './state.js';
import { shortcutFor, isTextField, tabAfter, itemAfter } from './keys.js';

export const isMac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '');

/** Focus an element once the next render is on screen. */
function focusSoon(selector) {
  requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector(selector)?.focus()));
}

const showTab = (id) => { if (id && id !== S.activeTab) { S.activeTab = id; update(); } };

const openModal = (name) => { S.modal = name; update(); };

/** Mod+W: closes the tab on screen. closeTab asks first when that would stop a chat or throw away a typed prompt. */
export function closeActiveTab() {
  const tab = S.tabs.find((t) => t.id === S.activeTab);
  if (tab) void closeTab(tab.id);
}

/** J / K: the reply items in the chat on screen. Enter or Space on an item opens or closes it. */
function moveItem(dir) {
  const items = [...document.querySelectorAll('main details > summary')].filter((el) => el.getClientRects().length > 0);
  if (!items.length) return;
  const current = items.indexOf(document.activeElement?.closest?.('summary'));
  const inView = items.map((el) => el.getBoundingClientRect()).map((r) => r.bottom > 0 && r.top < window.innerHeight);
  const first = inView.indexOf(true), last = inView.lastIndexOf(true);
  const i = itemAfter(items.length, current, dir, first < 0 ? 0 : first, last < 0 ? items.length - 1 : last);
  items[i].focus({ preventScroll: true });
  items[i].scrollIntoView({ block: 'nearest' });
}

const ACTIONS = {
  newChat: async () => { await newChat(); focusSoon('#composer-input'); },
  closeTab: closeActiveTab,
  nextTab: () => showTab(tabAfter(S.tabs.map((t) => t.id), S.activeTab, 'next')),
  prevTab: () => showTab(tabAfter(S.tabs.map((t) => t.id), S.activeTab, 'prev')),
  tab1: (index) => showTab(tabAfter(S.tabs.map((t) => t.id), S.activeTab, index)),
  lastTab: () => showTab(tabAfter(S.tabs.map((t) => t.id), S.activeTab, 'last')),
  focusPrompt: () => document.querySelector('#composer-input')?.focus(),
  stop: () => { const c = activeChat(); if (c?.status === 'running' || c?.status === 'waiting') stop(c.info.chatId); },
  nextItem: () => moveItem(1),
  prevItem: () => moveItem(-1),
  toggleSidebar: () => setLayout({ left: !S.layout.left }),
  toggleFiles: () => setLayout({ left: true, sidebarView: S.layout.left && S.layout.sidebarView === 'files' ? 'chats' : 'files' }),
  sideAsk: () => {
    if (S.layout.right && document.activeElement?.id === 'side-ask-input') return setLayout({ right: false });
    if (!S.layout.right) setLayout({ right: true });
    focusSoon('#side-ask-input');
  },
  connectFolder: () => openModal('folder'),
  connectGit: () => connectGit(),
  settings: () => openModal('settings'),
  help: () => openModal(S.modal === 'shortcuts' ? null : 'shortcuts'),
};

const REPEATING = new Set(['nextTab', 'prevTab', 'nextItem', 'prevItem']);

/** A dialog is up (its own Esc closes it): only the shortcuts list's own key works then. Every dialog is S.modal (modals.js). */
const isDialogOpen = () => !!S.modal;

export function onKeyDown(e) {
  if (e.defaultPrevented || e.isComposing || !S.ready) return;
  const hit = shortcutFor(e, { isMac, isTyping: isTextField(e.target), inEditorTab: isChatPanel() });
  if (!hit) return;
  if (isDialogOpen() && !(hit.id === 'help' && S.modal === 'shortcuts')) return;
  e.preventDefault();
  // Holding a key down repeats only moving between tabs and items: a held Cmd+W must not close every tab.
  if (e.repeat && !REPEATING.has(hit.id)) return;
  void ACTIONS[hit.id]?.(hit.index);
}

let installed = false;
export function installShortcuts() {
  if (installed) return;
  installed = true;
  window.addEventListener('keydown', onKeyDown);
}
