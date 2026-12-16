/**
 * Bringing in the user's Claude Code chats (docs/spec.md, section 3): asked once per user, then kept up to date.
 * The decision and the list of imported chats live in the store's `claude-code-import` state; what keeping up has
 * seen lives in `claude-code-sync`. Chat files are read one at a time (they can be tens of MB each), so the app
 * stays responsive.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Engine, PermissionMode, QueuedSort, SortOutcome } from '../core/index.js';
import { readTranscriptSoFar, type DatedEvent, type HoldLastTurn, type ImportedChat } from './claude-code-transcript.js';

export { readTranscript, readTranscriptSoFar, promptOf } from './claude-code-transcript.js';

export interface ImportOffer {
  /** 'new': not asked yet. */
  status: 'new' | 'imported' | 'declined';
  chatCount: number;
  folderCount: number;
  replyCount: number;
}

/** `skipped`: not tried, as sorting was turned off meanwhile; they're picked up at a later start. */
export interface ImportProgress { sorted: number; failed: number; skipped: number; total: number }

interface ImportState {
  status: 'imported' | 'declined';
  at: string;
  chatIds: string[];
  /** Every imported reply is being sorted; picked up again at the next start until none is left. */
  isSortingAll: boolean;
}

export interface ClaudeCodeImportOptions {
  engine: Engine;
  /** Claude Code's chats: `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects`. */
  projectsDir: string;
  /** Chats whose folder is in here are test runs and aren't imported. */
  tempDir: string;
  /** Permission mode imported chats resume in. */
  permissionMode: PermissionMode;
  /** Whether replies can be sorted now (with the enterprise layer on, the license must include it). */
  canSort: () => boolean;
  onProgress: (progress: ImportProgress) => void;
  /** Keeping up after the import: the clock and the timings, which tests shorten. */
  sync?: Partial<SyncTimings> & { now?: () => number; watch?: boolean };
}

/**
 * After the import, Weft keeps up with Claude Code: chats started there later come in, and chats it has get the
 * turns they had there since (continued in the terminal or the editor). A change to the folder is noticed at once
 * (watching it), and the folder is looked over every `rescanMs` too, in case watching misses something.
 */
interface SyncTimings {
  /** Changes noticed within this time are read together. */
  debounceMs: number;
  /** The safety net: how often the whole folder is looked over (only changed files are read). */
  rescanMs: number;
  /** A file written to within this time is still being written: its last turn waits. */
  quietMs: number;
  /** After this long without a change, a turn that doesn't look finished (Claude Code quit midway) comes in as it is. */
  staleMs: number;
}
const SYNC_TIMINGS: SyncTimings = { debounceMs: 1_500, rescanMs: 2 * 60_000, quietMs: 30_000, staleMs: 10 * 60_000 };

/** What keeping up has seen, saved so a restart doesn't read every chat file again. */
interface SyncState {
  /** Chat file → `size:modified` when it was last read through to the end. Changed files are read again. */
  files: Record<string, string>;
  /**
   * Every Claude Code session Weft has had a chat for. A session in here and in no chat was deleted in Weft
   * (or moved to another agent's session), so it isn't brought back.
   */
  sessions: string[];
}
const SYNC_STATE = 'claude-code-sync';
/** The agent whose sessions are Claude Code's chat files. */
const CLAUDE = 'claude';

const STATE = 'claude-code-import';
/**
 * Chats whose replies are queued at once while sorting everything. A chat's replies sort one after
 * another, so this keeps the sort slots busy while holding only a few chats' turns in memory.
 */
const CHATS_SORTING_AT_ONCE = 6;

export function createClaudeCodeImport(o: ClaudeCodeImportOptions) {
  const store = o.engine.getStore();
  const state = () => store.readState<ImportState | null>(STATE, null);
  let progress: ImportProgress = { sorted: 0, failed: 0, skipped: 0, total: 0 };
  let isRunning = false;
  let isDisposed = false;
  /** Chats still to queue while sorting everything, and how many are queued now. */
  let chatsToSort: ChatToSort[] = [];
  let chatsSorting = 0;
  /** Keeping up (see SyncTimings): on once the user has imported; the pass under way, and the timers. */
  let isKeepingUp = false;
  let pass: Promise<void> | null = null;
  let nextPass: Promise<void> | null = null;
  let watcher: fs.FSWatcher | null = null;
  let debounce: NodeJS.Timeout | undefined;
  let rescan: NodeJS.Timeout | undefined;
  let recheck: NodeJS.Timeout | undefined;

  const report = (change: Partial<ImportProgress>) => {
    if (isDisposed) return;
    progress = { ...progress, ...change };
    o.onProgress(progress);
  };

  const timings: SyncTimings = { ...SYNC_TIMINGS, ...o.sync };
  const now = o.sync?.now ?? Date.now;
  const syncState = () => store.readState<SyncState>(SYNC_STATE, { files: {}, sessions: [] });

  /** Every Claude Code chat to bring in, one file at a time: not already in Weft, not a test run. */
  async function* chatsToImport(): AsyncGenerator<ImportedChat> {
    const known = knownSessions();
    for (const file of findTranscripts(o.projectsDir)) {
      const read = await readChatFile(file, { isImporting: true });
      if (!read) continue;
      const { chat } = read;
      // A chat Weft has already is left to keeping up, which adds the turns it had in Claude Code.
      if (!read.isHolding && !(chat && known.has(chat.sessionId))) readFiles.set(file, read.signature);
      if (chat && !known.has(chat.sessionId) && !isInside(o.tempDir, chat.cwd)) yield chat;
    }
  }

  /** Files read through to the end during the import: keeping up doesn't read them again. */
  const readFiles = new Map<string, string>();

  /** The file's chat so far; its last turn waits while it may still be going on. Null when it can't be read. */
  async function readChatFile(file: string, { isImporting = false } = {}): Promise<{ chat: ImportedChat | null; isHolding: boolean; signature: string; modifiedMs: number } | null> {
    try {
      const stat = await fs.promises.stat(file);
      const age = now() - stat.mtimeMs;
      // The import takes a last turn that looks finished even if the file was just written: the user is waiting for it.
      const hold: HoldLastTurn = age < timings.quietMs && !isImporting ? 'always' : age < timings.staleMs ? 'if-open' : 'never';
      const read = readTranscriptSoFar(await fs.promises.readFile(file, 'utf8'), hold);
      return { ...read, signature: signatureOf(stat), modifiedMs: stat.mtimeMs };
    } catch (e) {
      // Gone between listing and reading (Claude Code cleans up old chats): nothing to say.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Couldn't read Claude Code chat ${file}: ${(e as Error).message}`);
      return null;
    }
  }

  /** Sessions Weft has or had a chat for: never imported again. */
  function knownSessions() {
    const known = new Set(syncState().sessions);
    for (const c of store.listChats()) {
      if (c.sessionId) known.add(c.sessionId);
      for (const h of Object.values(c.agentHistory ?? {})) if (h.sessionId) known.add(h.sessionId);
    }
    return known;
  }

  const settle = (outcome: SortOutcome) => {
    if (outcome === 'sorted') report({ sorted: progress.sorted + 1 });
    else if (outcome === 'failed') report({ failed: progress.failed + 1 });
    else if (outcome === 'skipped') report({ skipped: progress.skipped + 1 });
    else report({ total: progress.total - 1 }); // cut off (chat deleted): no longer part of this run
  };

  /** Queues the next chats' replies; each finished chat makes room for another. */
  const sortNextChats = () => {
    while (!isDisposed && chatsToSort.length && chatsSorting < CHATS_SORTING_AT_ONCE) queueChat(chatsToSort.shift()!);
    if (!chatsSorting && !chatsToSort.length) finishSortingAll();
  };

  const queueChat = ({ chatId, expected }: ChatToSort) => {
    // The sorter may pass over some replies (no text, folder gone) and the chat may be deleted: the total follows.
    const queued: QueuedSort[] = store.getChat(chatId) ? o.engine.sortAllReplies(chatId) : [];
    if (queued.length !== expected) report({ total: progress.total + queued.length - expected });
    if (!queued.length) return;
    chatsSorting++;
    void Promise.all(queued.map((q) => q.outcome.then(settle))).finally(() => {
      chatsSorting--;
      sortNextChats();
    });
  };

  /** Done unless some replies failed or were skipped: those are tried again at the next start. */
  const finishSortingAll = () => {
    const s = state();
    const isComplete = progress.failed === 0 && progress.skipped === 0;
    if (!isDisposed && s?.isSortingAll && isComplete) store.writeState(STATE, { ...s, isSortingAll: false });
  };

  const sortAll = (chats: ChatToSort[]) => {
    progress = { sorted: 0, failed: 0, skipped: 0, total: chats.reduce((n, c) => n + c.expected, 0) };
    report({});
    chatsToSort = [...chats];
    sortNextChats();
  };

  return {
    /** What the one-time question shows. Reads every chat file, so call it only while the answer is still 'new'. */
    async offer(): Promise<ImportOffer> {
      const s = state();
      if (s) return { status: s.status, chatCount: s.chatIds.length, folderCount: 0, replyCount: 0 };
      const folders = new Set<string>();
      let chatCount = 0;
      let replyCount = 0;
      for await (const chat of chatsToImport()) { chatCount++; replyCount += chat.turnCount; folders.add(chat.cwd); }
      return { status: 'new', chatCount, folderCount: folders.size, replyCount };
    },

    /** Imports every Claude Code chat Weft doesn't have yet; `isSortingAll` also sorts all their replies. Once per user. */
    async run({ isSortingAll }: { isSortingAll: boolean }) {
      if (isRunning) throw new Error('Claude Code chats are being imported already.');
      if (state()) throw new Error('Claude Code chats were already imported (or declined) for this user.');
      isRunning = true;
      try {
        const imported: ChatToSort[] = [];
        for await (const c of chatsToImport()) {
          // Weft restarted its engine mid-import: what's in stays, and the question comes back for the rest.
          if (isDisposed) throw new Error('Weft restarted while importing. The chats not brought in yet are offered at the next start.');
          const info = o.engine.addImportedChat(
            { title: c.title, cwd: c.cwd, sessionId: c.sessionId, permissionMode: o.permissionMode, createdAt: c.createdAt, updatedAt: c.updatedAt },
            c.events,
          );
          imported.push({ chatId: info.chatId, expected: c.turnCount });
        }
        if (isDisposed) throw new Error('Weft restarted while importing. The chats not brought in yet are offered at the next start.');
        const isSorting = isSortingAll && o.canSort();
        const chatIds = imported.map((c) => c.chatId);
        store.writeState(STATE, { status: 'imported', at: new Date().toISOString(), chatIds, isSortingAll: isSorting } satisfies ImportState);
        const sync = syncState();
        store.writeState(SYNC_STATE, { files: { ...sync.files, ...Object.fromEntries(readFiles) }, sessions: [...knownSessions()] } satisfies SyncState);
        readFiles.clear();
        if (isSorting) sortAll(imported);
        keepUp();
        return { imported: chatIds.length };
      } finally {
        isRunning = false;
      }
    },

    decline() {
      if (isRunning) throw new Error('Claude Code chats are being imported already.');
      if (!state()) store.writeState(STATE, { status: 'declined', at: new Date().toISOString(), chatIds: [], isSortingAll: false } satisfies ImportState);
    },

    /** At start: sorting everything carries on with what's left. Waits while replies can't be sorted. */
    resume() {
      const s = state();
      if (!s?.isSortingAll || !o.canSort()) return;
      const chats = s.chatIds.filter((id) => store.getChat(id)).map((chatId) => ({ chatId, expected: o.engine.unsortedReplyCount(chatId) }));
      if (chats.every((c) => c.expected === 0)) { store.writeState(STATE, { ...s, isSortingAll: false }); return; }
      sortAll(chats.filter((c) => c.expected > 0));
    },

    /**
     * Opening a chat that's still waiting to be sorted with everything: all its replies are queued now,
     * oldest first, so the newest ones (which opening queues) are sorted after the open items before them.
     */
    sortChatNow(chatId: string) {
      const i = chatsToSort.findIndex((c) => c.chatId === chatId);
      if (isDisposed || i < 0) return;
      queueChat(chatsToSort.splice(i, 1)[0]);
    },

    /** At start, once the user has imported: keeps up with Claude Code from now on (see SyncTimings). */
    keepUp,

    /** Reads the changed chat files now (what watching and the regular look-over call). Resolves when done. */
    syncNow,

    /** Before a chat is deleted in Weft: its Claude Code sessions aren't brought back. */
    forgetChat(chatId: string) {
      const chat = store.getChat(chatId);
      const ids = [chat?.sessionId, ...Object.values(chat?.agentHistory ?? {}).map((h) => h.sessionId)].filter((id): id is string => !!id);
      if (!ids.length) return;
      const sync = syncState();
      store.writeState(SYNC_STATE, { ...sync, sessions: [...new Set([...sync.sessions, ...ids])] } satisfies SyncState);
    },

    progress: () => progress,

    /** Before the engine stops (quit, settings change): its cut-off sorts aren't failures, and no more chats are queued or read. */
    dispose() {
      isDisposed = true;
      watcher?.close();
      watcher = null;
      for (const t of [debounce, rescan, recheck]) clearTimeout(t);
    },
  };

  // ── keeping up after the import ──

  function keepUp() {
    if (isDisposed || state()?.status !== 'imported' || isKeepingUp) return;
    isKeepingUp = true;
    void syncNow();
  }

  /** Changes to the folder, as they happen. Without it (no folder yet, or the system can't watch it), the look-over still runs. */
  function watch() {
    try {
      watcher = fs.watch(o.projectsDir, { recursive: true, persistent: false }, (_kind, name) => {
        if (!name || String(name).endsWith('.jsonl')) soon();
      });
      watcher.on('error', () => { watcher?.close(); watcher = null; });
    } catch { watcher = null; }
  }

  function soon(ms = timings.debounceMs) {
    if (isDisposed) return;
    clearTimeout(debounce);
    debounce = later(() => void syncNow(), ms);
  }

  /** One pass at a time; asked for during a pass, one more runs after it (and the call resolves when that one is done). */
  async function syncNow(): Promise<void> {
    if (isDisposed || !isKeepingUp) return;
    if (pass) return (nextPass ??= pass.then(() => { nextPass = null; return syncNow(); }));
    clearTimeout(rescan);
    pass = syncPass().catch((e) => console.warn(`Couldn't keep up with Claude Code chats: ${(e as Error).message}`)).finally(() => {
      pass = null;
      if (!isDisposed) rescan = later(() => void syncNow(), timings.rescanMs);
    });
    return pass;
  }

  async function syncPass() {
    if (isRunning) return; // the import itself is bringing chats in
    if (!watcher && o.sync?.watch !== false) watch(); // Claude Code's folder may not have been there before
    const sync = syncState();
    const files = { ...sync.files };
    const known = knownSessions();
    /** Claude Code chats Weft has, by session: the ones still on Claude Code's session. */
    const chatBySession = new Map(store.listChats().filter((c) => c.kind === 'chat' && c.agent === CLAUDE && c.sessionId).map((c) => [c.sessionId!, c.chatId]));
    let nextLook = Infinity;
    const found = findTranscripts(o.projectsDir);
    for (const file of found) {
      if (isDisposed) return;
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(file); } catch { continue; }
      const signature = signatureOf(stat);
      if (files[file] === signature) continue;
      // Still being written to (a chat going on in Claude Code): read once it's quiet, not on every change.
      if (now() - stat.mtimeMs < timings.quietMs) { nextLook = Math.min(nextLook, stat.mtimeMs + timings.quietMs); continue; }
      const read = await readChatFile(file);
      if (!read || isDisposed) continue;
      const { chat, isHolding } = read;
      let isDone = !isHolding;
      if (isHolding) nextLook = Math.min(nextLook, read.modifiedMs + timings.staleMs);
      if (chat && !isInside(o.tempDir, chat.cwd)) {
        const chatId = chatBySession.get(chat.sessionId);
        if (chatId) {
          // Turns it had elsewhere since: the ones none of whose messages Weft has (its own turns, or ones it took in before).
          const turns = newTurns(chatId, chat.events);
          if (turns.length && !o.engine.appendImportedTurns(chatId, turns)) {
            isDone = false; // working here right now: again once it's free
            nextLook = Math.min(nextLook, now() + timings.quietMs);
          }
        } else if (!known.has(chat.sessionId)) {
          // A new chat (or one from before that only now has an answer): sorted when it's opened, like any imported chat.
          o.engine.addImportedChat(
            { title: chat.title, cwd: chat.cwd, sessionId: chat.sessionId, permissionMode: o.permissionMode, createdAt: chat.createdAt, updatedAt: chat.updatedAt },
            chat.events,
          );
          known.add(chat.sessionId);
        }
      }
      if (isDone) files[file] = signature;
      else delete files[file];
    }
    // Forget files that are gone, and save every session Weft has now, so a chat deleted later isn't brought back.
    const present = new Set(found);
    for (const f of Object.keys(files)) if (!present.has(f)) delete files[f];
    if (!isDisposed) store.writeState(SYNC_STATE, { files, sessions: [...knownSessions(), ...known].filter((id, i, all) => all.indexOf(id) === i) } satisfies SyncState);
    clearTimeout(recheck);
    if (nextLook < Infinity && !isDisposed) recheck = later(() => void syncNow(), Math.max(timings.debounceMs, nextLook - now() + 50));
  }

  /** The chat's turns from Claude Code that Weft doesn't have yet. A turn is known by its messages' ids. */
  function newTurns(chatId: string, events: DatedEvent[]): DatedEvent[] {
    const have = new Set(store.readEvents(chatId).flatMap((e) => (e.type === 'assistant.message' ? [e.messageId] : [])));
    const turns: DatedEvent[][] = [];
    for (const e of events) {
      if (e.type === 'turn.start') turns.push([]);
      turns.at(-1)?.push(e);
    }
    return turns.filter((t) => !t.some((e) => e.type === 'assistant.message' && have.has(e.messageId))).flat();
  }
}

export type ClaudeCodeImport = ReturnType<typeof createClaudeCodeImport>;

/** A chat to sort with everything, and how many of its replies were counted for the progress total. */
interface ChatToSort { chatId: string; expected: number }

/** `<projectsDir>/<folder>/<sessionId>.jsonl`. Subagent files live deeper and aren't chats. Unreadable folders are skipped. */
function findTranscripts(projectsDir: string): string[] {
  let folders: fs.Dirent[];
  try { folders = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch (e) {
    // No folder: Claude Code was never used here, so there's nothing to import.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Couldn't list Claude Code chats in ${projectsDir}: ${(e as Error).message}`);
    return [];
  }
  return folders.filter((d) => d.isDirectory()).flatMap((d) => {
    const dir = path.join(projectsDir, d.name);
    try { return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)); } catch (e) {
      console.warn(`Couldn't list Claude Code chats in ${dir}: ${(e as Error).message}`);
      return [];
    }
  });
}

/** A timer that doesn't keep the process alive on its own. */
const later = (fn: () => void, ms: number) => setTimeout(fn, ms).unref();

const signatureOf = (stat: fs.Stats) => `${stat.size}:${stat.mtimeMs}`;

/** By the folder's path or its real one: macOS's temp folder is a link (`/var` → `/private/var`), and chats record the real path. */
function isInside(dir: string, target: string) {
  return [path.resolve(dir), realPath(dir)].some((d) => {
    const rel = path.relative(d, path.resolve(target));
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

function realPath(dir: string) {
  try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); } // no such folder: nothing can be inside it anyway
}
