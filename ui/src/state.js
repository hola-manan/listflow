// App state + actions. All talk to the engine goes through window.claude.
import { persist, confirmAction, IDE, isImageAttachment } from './lib.js';
import { defaultImportance, defaultsAt, mergeHistories, recordDefaults, replyImportance } from './categories.js';

const api = () => window.claude;

export const S = {
  ready: false,
  app: { settings: {}, project: null, recentRepos: [], agents: [], chats: [] },
  tabs: [],            // { id, kind: 'chat', chatId } | { id, kind: 'file', path }
  activeTab: null,
  chats: {},           // chatId -> ChatState (main chats)
  side: {},            // parentChatId -> ChatState (Side Ask thread)
  sideOf: {},          // side chatId -> parentChatId
  files: {},           // path -> { loading, data, error }
  fileView: {},        // path -> 'preview' | 'source' (Markdown files)
  tree: { key: null, files: null, loading: false, error: null }, // the connected folder's files for the sidebar tree; key: treeKeyOf(project)
  treeOpen: {},        // folder path -> bool (expanded in the sidebar tree)
  drafts: {},          // chatId -> { text, attachments: [] }
  open: {},            // `${chatId}:${turnId}:${itemId}` -> bool (expanded items and folded groups)
  importance: loadImportance(),
  chatView: {},        // chatId -> 'replies' | 'chat'
  // Inside an IDE a chat tab shares the editor with code, so Side Ask starts hidden (the tab's title bar shows it).
  layout: { left: true, right: !IDE, sidebarView: 'chats', ...persist.get('layout', {}) }, // sidebarView: 'chats' | 'files'
  modal: null,         // 'folder' | 'git' | 'settings' | 'import' | 'shortcuts' | null
  importOffer: null,   // the one-time question about Claude Code chats: { chatCount, folderCount, replyCount, canSort }
  importProgress: null, // sorting every imported reply: { sorted, failed, skipped, total }
  toast: null,
  imageView: null,     // a pasted image shown full size (its path)
  commands: {},        // `${chatId}:${agent}` -> the agent's slash commands: { list, loading, error }
  isRestarting: false, // development only: rebuilding before the app reopens
  savings: { total: null, byChat: {} }, // Weft Lean: tokens saved, per chat and in all (src/core/savings.ts)
};

/** Weft Lean: the same app with the tokens processed history saves up front (src/electron/main.ts, VARIANT). */
export const isLean = () => S.app.variant === 'lean';

// ── re-render scheduling ──
let renderFn = () => {};
let queued = false;
export const onChange = (fn) => { renderFn = fn; };
export const update = () => {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; renderFn(); reportViewedChat(); });
};

/**
 * The desktop app tells its host which chat is on screen, so a notification about that chat isn't sent while the
 * user looks at it. A chat's own tab (the IDE) is known to its host already.
 */
let viewedChat;
function reportViewedChat() {
  if (isChatPanel() || !api()?.viewingChat) return;
  const chatId = activeChatId();
  if (chatId === viewedChat) return;
  viewedChat = chatId;
  Promise.resolve(api().viewingChat(chatId)).catch(() => {});
}

const newChatState = (info) => ({ info, turns: [], switches: [], status: 'idle', permissions: [], error: null, queued: [] });

const curTurn = (c) => c.turns.at(-1);

/** Apply one engine event to a chat state. Used live and to replay history. */
function reduce(c, ev) {
  switch (ev.type) {
    case 'turn.start':
      c.turns.push({ turnId: ev.turnId, retryOf: ev.retryOf, startedBy: ev.startedBy, prompt: ev.originalText, attachments: ev.attachments ?? [], live: '', texts: [], tools: [], subagentTools: 0, running: true, reply: null, end: null, errors: [] });
      c.status = 'running';
      break;
    case 'assistant.delta': {
      const t = curTurn(c);
      if (t && !ev.subagent && ev.kind === 'text') t.live += ev.text;
      break;
    }
    case 'assistant.message': {
      const t = curTurn(c);
      if (!t || ev.subagent) break;
      const text = ev.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      if (text) { t.texts.push(text); t.live = ''; }
      break;
    }
    case 'tool.call': {
      const t = curTurn(c);
      if (!t) break;
      if (ev.subagent) t.subagentTools++;
      else t.tools.push({ id: ev.toolUseId, name: ev.name, input: ev.input, status: 'running' });
      break;
    }
    case 'tool.result': {
      const tool = curTurn(c)?.tools.find((x) => x.id === ev.toolUseId);
      if (tool) tool.status = ev.isError ? 'error' : 'done';
      break;
    }
    case 'permission.request':
      c.permissions.push({ requestId: ev.requestId, toolName: ev.toolName, input: ev.input, title: ev.title, plan: ev.plan });
      break;
    case 'permission.resolved':
      c.permissions = c.permissions.filter((p) => p.requestId !== ev.requestId);
      break;
    case 'turn.end': {
      const t = c.turns.find((x) => x.turnId === ev.turnId) ?? curTurn(c);
      if (t) t.end = { ok: ev.ok, resultText: ev.resultText, files: ev.files, durationMs: ev.durationMs, history: ev.history, saving: ev.saving };
      break;
    }
    case 'reply.structured': {
      const t = c.turns.find((x) => x.turnId === ev.reply.turnId) ?? curTurn(c);
      // The first reply event is when the reply was first shown: it decides the reply's importance defaults.
      if (t) { t.reply = ev.reply; t.running = false; t.live = ''; t.shownAt ??= ev.at ?? new Date().toISOString(); }
      break;
    }
    case 'status':
      c.status = ev.state;
      if (ev.state !== 'running') for (const t of c.turns) if (t.running && t.end) t.running = false;
      break;
    case 'error':
      if (ev.where === 'claude-stderr') { console.debug('[claude]', ev.message); break; }
      if (curTurn(c)?.running) curTurn(c).errors.push(ev.message);
      else c.error = ev.message;
      break;
    case 'chat.updated':
      c.info = ev.chat;
      break;
    case 'queue.updated':
      c.queued = ev.queued;
      break;
    case 'agent.switched': // shown before the turn that comes next
      (c.switches ??= []).push({ ...ev, beforeTurn: c.turns.length });
      break;
  }
}

/** Text and files the host wants in the active chat's composer (the IDE's "add selection" commands). */
function compose({ text, attachments }) {
  const chatId = activeChatId() ?? S.tabs.find((t) => t.kind === 'chat')?.chatId;
  if (!chatId) return;
  const d = draftOf(chatId);
  if (text) d.text = d.text.trim() ? `${d.text.replace(/\s+$/, '')}\n\n${text}` : text;
  for (const a of attachments ?? []) if (!d.attachments.includes(a)) d.attachments.push(a);
  S.activeTab = `chat:${chatId}`;
  update();
  focusComposer();
}

/**
 * Puts the cursor in the composer once the screen has drawn. A dialog that opened in the meantime keeps the cursor:
 * in a chat's own tab, the composer gets it back when the dialog closes (app.js).
 */
export const focusComposer = () => setTimeout(() => { if (!S.modal) document.getElementById('composer-input')?.focus(); }, 50);

function handleEvent(ev) {
  if (ev.type === 'host.compose') return compose(ev);
  if (ev.type === 'host.focusComposer') return focusComposer();
  // A notification was clicked: its chat comes up (opened in a tab if it isn't).
  if (ev.type === 'host.openChat') return void openChat(ev.chatId).catch((e) => toast(e.message));
  if (ev.type === 'host.modal') { S.modal = ev.modal; return update(); }
  if (ev.type === 'host.toggleSideAsk') return setLayout({ right: !S.layout.right });
  if (ev.type === 'host.chatDeleted') return forgetChat(ev.chatId);
  if (ev.type === 'git.progress') { S.gitProgress = ev.line; return update(); }
  // The IDE's git changed (another branch, a repo opened): show the repo and branch it's on now.
  if (ev.type === 'project.changed') return void refreshApp().catch((e) => console.warn('Could not refresh the project', e));
  if (ev.type === 'import.done') return; // importChats reads everything again itself
  if (ev.type === 'import.progress') { const { type: _type, ...progress } = ev; S.importProgress = progress; return update(); }
  if (ev.type === 'enterprise.status') { S.app.enterprise = ev.status; return update(); }
  if (ev.type === 'savings.update') {
    S.savings = { total: ev.total, byChat: { ...S.savings.byChat, [ev.chatId]: ev.chat } };
    return update();
  }
  // Turns the chat had in Claude Code since (terminal or editor): an open chat is redrawn with them.
  if (ev.type === 'chat.synced') { if (S.chats[ev.chatId]) void reloadChat(ev.chatId); return; }
  if (ev.type === 'chat.updated') {
    const info = ev.chat;
    if (info.kind === 'side') {
      S.sideOf[info.chatId] = info.parentChatId;
      S.side[info.parentChatId] ??= newChatState(info);
      S.side[info.parentChatId].info = info;
    } else {
      const i = S.app.chats.findIndex((x) => x.chatId === info.chatId);
      if (i >= 0) S.app.chats[i] = info; else S.app.chats.unshift(info);
      S.app.chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
  }
  const parent = S.sideOf[ev.chatId];
  const c = parent ? S.side[parent] : S.chats[ev.chatId];
  if (c) reduce(c, ev);
  if (!parent) reloadIfDue(ev.chatId);
  update();
}

// ── actions ──

export async function init() {
  api().on('*', handleEvent);
  S.app = await api().getAppState();
  if (isLean()) await loadSavings();
  S.ready = true;
  const panel = api().chatPanel;
  if (panel?.chatId && S.app.chats.some((c) => c.chatId === panel.chatId)) {
    try { await openChat(panel.chatId); } catch (e) { console.warn('Could not reopen chat', panel.chatId, e); }
  }
  if (!S.tabs.length) await newChat();
  update();
  // A chat's own tab (the IDE) opens ready to type; the desktop app keeps its focus as it was.
  if (isChatPanel()) focusComposer();
  window.claude.ready?.(); // a host that sends things to the screen waits for this
}

/** The savings so far; the app still starts if they can't be read. */
async function loadSavings() {
  try {
    const s = await api().getSavings();
    if (s) S.savings = { total: s.total, byChat: s.byChat ?? {} };
  } catch (e) {
    console.warn('Could not read the token savings', e);
  }
}

/** A host that gives each chat its own tab (the IDE extension) sets `window.claude.chatPanel`: the screen shows that one chat. */
export const isChatPanel = () => !!window.claude?.chatPanel;

export const activeChatId = () => S.tabs.find((t) => t.id === S.activeTab && t.kind === 'chat')?.chatId ?? null;
export const activeChat = () => S.chats[activeChatId()] ?? null;
/** Nothing typed or attached (a pasted image counts), so throwing the chat away loses nothing. */
export const isDraftEmpty = (d) => !d || (!d.text.trim() && d.attachments.length === 0);
export const draftOf = (chatId) => (S.drafts[chatId] ??= { text: '', attachments: [] });

/** Puts messages back in the chat's draft, in the order given, before what's typed there now. */
function returnToDraft(chatId, messages) {
  const d = draftOf(chatId);
  d.text = [...messages.map((m) => m.text), d.text].filter((x) => x.trim()).join('\n\n');
  d.attachments = [...new Set([...messages.flatMap((m) => m.attachments), ...d.attachments])];
}

/**
 * The chat's queued messages leave the queue and go back to the draft (after `first`, when given). The local queue is
 * emptied at once, so a second Stop (or a close) before the engine's queue.updated can't put them back twice.
 */
function takeBackQueued(chatId, first = []) {
  const c = S.chats[chatId];
  const queued = c?.queued ?? [];
  if (c) c.queued = [];
  returnToDraft(chatId, [...first, ...queued]);
  for (const q of queued) void cancelQueued(chatId, q.queuedId);
}

export async function newChat(opts = {}) {
  const last = activeChat()?.info;
  // Replace an unused empty chat instead of piling up blank tabs.
  const cur = activeChat();
  if (cur && cur.turns.length === 0 && isDraftEmpty(draftOf(cur.info.chatId))) {
    const id = cur.info.chatId;
    S.tabs = S.tabs.filter((t) => !(t.kind === 'chat' && t.chatId === id));
    delete S.chats[id];
    delete S.drafts[id];
    await api().deleteChat(id);
    S.app.chats = S.app.chats.filter((c) => c.chatId !== id);
  }
  const info = await api().createChat({ model: opts.model ?? last?.model, effort: opts.effort ?? last?.effort ?? 'high', ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}) });
  S.chats[info.chatId] = newChatState(info);
  const tab = { id: `chat:${info.chatId}`, kind: 'chat', chatId: info.chatId };
  S.tabs.push(tab);
  S.activeTab = tab.id;
  update();
  if (isChatPanel()) focusComposer();
  return info;
}

/** Chats being loaded into a tab (see openChat). */
const opening = new Map();

export async function openChat(chatId) {
  const existing = S.tabs.find((t) => t.kind === 'chat' && t.chatId === chatId);
  if (existing) { S.activeTab = existing.id; return update(); }
  // A double click or a notification while it loads asks again: one load, one tab.
  if (opening.has(chatId)) return opening.get(chatId);
  const loading = (async () => {
    const chat = await loadChat(chatId);
    S.chats[chatId] = chat;
    const tab = { id: `chat:${chatId}`, kind: 'chat', chatId };
    S.tabs.push(tab);
    S.activeTab = tab.id;
    update();
  })();
  opening.set(chatId, loading);
  try { await loading; } finally { opening.delete(chatId); }
}

/** Redraws an open chat from its stored events (turns it had elsewhere were added). Its tab, draft and views stay. */
async function reloadChat(chatId) {
  try {
    const c = await loadChat(chatId);
    const current = S.chats[chatId];
    if (!current) return; // closed meanwhile
    // Working here now (a message on its way counts): redrawn once it's done, so the live events aren't lost.
    if (current.status !== 'idle' || current.pending) { current.needsReload = true; return; }
    S.chats[chatId] = c;
    update();
  } catch (e) { console.warn('Could not redraw chat', chatId, e); }
}

/** Turns from Claude Code came while the chat was working here: it's redrawn with them once it's free. */
function reloadIfDue(chatId) {
  const c = S.chats[chatId];
  if (!c?.needsReload || c.status !== 'idle' || c.pending) return;
  c.needsReload = false;
  void reloadChat(chatId);
}

/** A chat's state from its stored events; opening it queues its unsorted replies for sorting. */
async function loadChat(chatId) {
  const { chat, events, sorting = [], status = 'idle', queued = [] } = await api().openChat(chatId);
  const c = newChatState(chat);
  for (const ev of events) reduce(c, ev);
  // A turn the engine still runs (after the window reloads) shows as running, not cut off.
  const live = status === 'running' ? c.turns.at(-1) : null;
  for (const t of c.turns) if (t.running && !t.reply && t !== live) { t.running = false; t.interrupted = true; }
  // `sorting` includes older replies that opening the chat queued for sorting; anything else still marked sorting was cut off.
  for (const t of c.turns) {
    if (!t.reply) continue;
    const { sortError, ...reply } = t.reply;
    if (sorting.includes(t.turnId)) t.reply = { ...reply, isSorting: true };
    else if (t.reply.isSorting) t.reply = { ...reply, isSorting: false, sortError: 'Distilling stopped before it finished.' };
  }
  c.status = status;
  if (status === 'idle') c.permissions = [];
  c.queued = queued;
  return c;
}

/**
 * Closing a chat's tab stops its agent, so a chat that's working or waiting for you asks first, and so does a new chat
 * whose typed prompt would be thrown away. The one place that asks: the tab's close button and Mod+W both come here.
 */
async function confirmClose(chatId) {
  const c = S.chats[chatId];
  const title = c?.info.title ?? 'This chat';
  const isWaiting = c?.permissions.length > 0;
  const isWorking = c?.status === 'running' || c?.status === 'waiting' || S.side[chatId]?.status === 'running';
  if (isWaiting) return confirmAction(`"${title}" is waiting for you. Closing its tab turns down what it asked and stops it. Close anyway?`, 'Close tab');
  if (isWorking) return confirmAction(`"${title}" is still working. Closing its tab stops it. Close anyway?`, 'Close tab');
  // A chat that never ran is deleted when its tab closes, and the prompt typed in it with it.
  if (c?.turns.length === 0 && !isDraftEmpty(draftOf(chatId))) return confirmAction('Closing this new chat throws away the prompt you typed. Close anyway?', 'Close tab');
  return true;
}

/** `ask: false` when the user already said yes (deleting the chat asks its own question). */
export async function closeTab(tabId, { ask = true } = {}) {
  let i = S.tabs.findIndex((t) => t.id === tabId);
  if (i < 0) return;
  const tab = S.tabs[i];
  if (ask && tab.kind === 'chat' && !(await confirmClose(tab.chatId))) return;
  i = S.tabs.findIndex((t) => t.id === tabId);
  if (i < 0) return;
  S.tabs.splice(i, 1);
  if (S.activeTab === tabId) S.activeTab = (S.tabs[i] ?? S.tabs[i - 1])?.id ?? null;
  if (tab.kind === 'chat') {
    // Closing stops the chat's agent, and its queue with it: the queued messages go back to the draft, not lost.
    const closing = S.chats[tab.chatId];
    returnToDraft(tab.chatId, closing?.queued ?? []);
    if (closing) closing.queued = [];
    await api().closeChat(tab.chatId);
    delete S.chats[tab.chatId];
    delete S.side[tab.chatId];
    for (const key of Object.keys(S.commands)) if (key.startsWith(`${tab.chatId}:`)) delete S.commands[key];
    // Drop chats that were never used.
    const info = S.app.chats.find((c) => c.chatId === tab.chatId);
    if (info && info.title === 'New chat') { await api().deleteChat(tab.chatId); S.app.chats = S.app.chats.filter((c) => c.chatId !== tab.chatId); }
  }
  if (!S.tabs.length) await newChat();
  update();
}

export async function deleteChat(chatId) {
  const tab = S.tabs.find((t) => t.kind === 'chat' && t.chatId === chatId);
  if (tab) await closeTab(tab.id, { ask: false });
  await api().deleteChat(chatId);
  forgetChat(chatId);
}

/** What the screen keeps of a deleted chat goes too: its draft (closing put any queued messages there) and its importance picks. */
function forgetChat(chatId) {
  delete S.drafts[chatId];
  S.app.chats = S.app.chats.filter((c) => c.chatId !== chatId);
  forgetReplyImportance(chatId);
  update();
}

export async function send() {
  const chatId = activeChatId();
  if (!chatId) return;
  const d = draftOf(chatId);
  const text = d.text.trim();
  const attachments = d.attachments;
  // An image can go on its own; a file can't (it says nothing without a question).
  if (!text && !attachments.some(isImageAttachment)) return;
  S.drafts[chatId] = { text: '', attachments: [] };
  // Shown while the message waits for earlier replies to be sorted (status 'waiting'); it goes once they are.
  // A message sent while the chat is busy queues instead (and shows in the queue).
  const c = S.chats[chatId];
  if (c && c.status !== 'running' && c.status !== 'waiting') c.pending = text;
  update();
  try { await api().send(chatId, text, attachments); }
  catch (e) {
    // Stopped while it waited for sorting: the messages queued after it come back with it, in the order written.
    if (c?.isStoppingWait) takeBackQueued(chatId, [{ text, attachments }]);
    else returnToDraft(chatId, [{ text, attachments }]);
    // A closed tab already put its messages back; it needs no toast.
    if (S.tabs.some((t) => t.kind === 'chat' && t.chatId === chatId)) toast(e.message);
  } finally {
    if (c) c.isStoppingWait = false;
    if (c?.pending === text) c.pending = null;
    reloadIfDue(chatId);
    update();
  }
}

/**
 * Stops the reply. A message waiting for sorting is cancelled instead: send() puts it back in the composer, and a
 * queue flush that waited goes back to the composer here (no send() of this window is waiting on it). If the waited
 * message's turn has just started, Stop ends that turn and send() puts nothing back.
 */
export async function stop(chatId = activeChatId()) {
  if (!chatId) return;
  const c = S.chats[chatId];
  const isWaiting = c?.status === 'waiting';
  if (isWaiting && c.pending) c.isStoppingWait = true;
  await api().interrupt(chatId);
  if (isWaiting && !c.pending) { takeBackQueued(chatId); update(); }
}

/** Take back a message queued while the chat was busy. */
export async function cancelQueued(chatId, queuedId) {
  try { await api().cancelQueued(chatId, queuedId); } catch (e) { toast(e.message); }
}

/** `extra`: { answers, annotations } for a question card, { message } for plan feedback. */
export async function respondPermission(chatId, requestId, decision, extra) {
  try { await api().respondPermission(chatId, requestId, decision, extra); } catch (e) { toast(e.message); }
}

/** `attachments`: pasted images. Returns false when the question didn't go (so the box keeps it). */
export async function sideAsk(text, attachments = []) {
  const chatId = activeChatId();
  if (!chatId || (!text.trim() && !attachments.length)) return false;
  S.side[chatId] ??= newChatState({ chatId: null, kind: 'side' });
  try { await api().sideAsk(chatId, text.trim(), attachments); return true; } catch (e) { toast(e.message); return false; }
}

/**
 * The slash commands the active chat's agent offers, for the composer's menu: loaded once per chat and agent
 * (loading starts the agent, so it's asked only when the user types `/`). An empty list: the agent has none.
 */
const COMMANDS_RETRY_MS = 3000;
export function commandsOf(chat) {
  const key = `${chat.info.chatId}:${chat.info.agent}`;
  const known = S.commands[key];
  if (known) return known;
  S.commands[key] = { list: [], loading: true, error: null };
  api().listCommands(chat.info.chatId)
    .then((list) => { S.commands[key] = { list, loading: false, error: null }; })
    // A failure isn't kept: the next `/` asks again (the agent may not have been started, or signed in, a moment ago).
    .catch((e) => { S.commands[key] = { list: [], loading: false, error: e.message }; setTimeout(() => { if (S.commands[key]?.error) { delete S.commands[key]; update(); } }, COMMANDS_RETRY_MS); })
    .finally(update);
  return S.commands[key];
}

export async function resetSideAsk() {
  const chatId = activeChatId();
  if (!chatId) return;
  await api().resetSideAsk(chatId);
  delete S.side[chatId];
  update();
}

export async function setChatOption(key, value) {
  const c = activeChat();
  if (!c) return;
  const before = c.info[key];
  c.info = { ...c.info, [key]: value };
  update();
  const fn = { model: 'setModel', effort: 'setEffort', permissionMode: 'setPermissionMode' }[key];
  // Refused (e.g. by the organization's policy): show the setting the chat really has.
  try { await api()[fn](c.info.chatId, value); } catch (e) { c.info = { ...c.info, [key]: before }; update(); toast(e.message); }
}

/** Move the active chat to another agent. Refused (still replying, or the organization's policy): it stays put. */
export async function setChatAgent(agent) {
  const c = activeChat();
  if (!c || c.info.agent === agent) return;
  if (c.status === 'running' || c.status === 'waiting') return toast('This chat is still replying. Stop it or wait, then switch.', 'info');
  try { c.info = await api().setAgent(c.info.chatId, agent); update(); } catch (e) { toast(e.message); }
}

// ── importance (forward only: docs/spec.md, Filtering) ──

function loadImportance() {
  const legacy = persist.get('importance', {}); // the single global value per category from before 2026-12-13
  const history = persist.get('importanceHistory', null) ?? [{ at: '', values: { ...defaultImportance(), ...legacy } }];
  return { history, current: defaultsAt(history), byReply: persist.get('importanceByReply', {}) };
}

const replyKey = (chatId, turnId) => `${chatId}:${turnId}`;

export const importanceOfReply = (chatId, turn, categoryId) =>
  replyImportance(S.importance.history, S.importance.byReply[replyKey(chatId, turn.turnId)], turn.shownAt, categoryId);

/** While a slider moves: changes the current defaults (the whole-chat view shows them). */
export function setCurrentImportance(categoryId, value) {
  S.importance = { ...S.importance, current: { ...S.importance.current, [categoryId]: value } };
  update();
}

/** While a reply's slider moves: changes that reply and the current defaults. */
export function setReplyImportance(chatId, turnId, categoryId, value) {
  const key = replyKey(chatId, turnId);
  const byReply = { ...S.importance.byReply, [key]: { ...S.importance.byReply[key], [categoryId]: value } };
  S.importance = { ...S.importance, byReply };
  setCurrentImportance(categoryId, value);
}

/** When a slider is let go: saves the values, and replies shown from now on use the current defaults. */
export function commitImportance() {
  // In the editor each tab keeps its own copy and another may have saved since: merge with what's saved, so neither's changes are lost.
  const mine = recordDefaults(S.importance.history, S.importance.current, new Date().toISOString());
  const history = mergeHistories(persist.get('importanceHistory', []), mine);
  const byReply = { ...persist.get('importanceByReply', {}), ...S.importance.byReply };
  S.importance = { ...S.importance, history, byReply };
  persist.set('importanceHistory', history);
  persist.set('importanceByReply', byReply);
}

function forgetReplyImportance(chatId) {
  const all = { ...persist.get('importanceByReply', {}), ...S.importance.byReply };
  const byReply = Object.fromEntries(Object.entries(all).filter(([key]) => !key.startsWith(`${chatId}:`)));
  S.importance = { ...S.importance, byReply };
  persist.set('importanceByReply', byReply);
}

/** Expanded unless toggled: Needs you items start open, everything else closed. */
export const isOpen = (key, openByDefault = false) => S.open[key] ?? openByDefault;
export function toggleOpen(key, openByDefault = false) {
  S.open[key] = !isOpen(key, openByDefault);
  update();
}

export function setChatView(chatId, view) {
  S.chatView[chatId] = view;
  update();
}

export function setLayout(patch) {
  S.layout = { ...S.layout, ...patch };
  persist.set('layout', S.layout);
  update();
}

/**
 * Connect Git: the IDE's own Source Control where the host has one (it shows the repo, or clones one), else Weft's own
 * clone dialog.
 */
export function connectGit() {
  if (S.app.gitByEditor && api().openSourceControl) {
    api().openSourceControl().catch((e) => toast(e.message));
    return;
  }
  S.modal = 'git';
  update();
}

export async function refreshApp() {
  const before = S.app.project?.path;
  S.app = { ...S.app, ...(await api().getAppState()) };
  if (S.app.project?.path !== before) forgetProjectFiles();
  update();
}

/** File tabs and cached files belong to the folder they came from. */
function forgetProjectFiles() {
  S.tabs = S.tabs.filter((t) => t.kind !== 'file');
  if (!S.tabs.some((t) => t.id === S.activeTab)) S.activeTab = S.tabs.at(-1)?.id ?? null;
  S.files = {};
  S.fileView = {};
}

/** Saving the API key or traffic setting restarts the engine, which stops sorts: open chats queue theirs again. */
export async function resortOpenChats() {
  for (const tab of S.tabs) {
    const c = tab.kind === 'chat' ? S.chats[tab.chatId] : null;
    if (!c) continue;
    try {
      const { sorting = [] } = await api().openChat(tab.chatId);
      for (const t of c.turns) {
        if (!t.reply || !sorting.includes(t.turnId)) continue;
        const { sortError, ...reply } = t.reply;
        t.reply = { ...reply, isSorting: true };
      }
    } catch (e) { toast(e.message); }
  }
  update();
}

/** Development only (S.app.isDev): rebuild and reopen the app. On success the window closes; a failed build stays open with its output. */
export async function devRestart() {
  if (S.isRestarting) return;
  S.isRestarting = true;
  update();
  try { await api().devRestart(); } catch (e) {
    S.isRestarting = false;
    toast(e.message.replace(IPC_ERROR_PREFIX, ''), 'error', BUILD_ERROR_MS);
  }
}
/** Electron's wrapping around an error thrown in the main process. */
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/;
/** Long enough to read a failed build's output. */
const BUILD_ERROR_MS = 30000;

let toastTimer;
export function toast(message, kind = 'error', ms = kind === 'info' ? 3500 : 7000) {
  S.toast = { message, kind };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(dismissToast, ms);
  update();
}
export function dismissToast() {
  clearTimeout(toastTimer);
  S.toast = null;
  update();
}
