/**
 * Bringing in the user's Claude Code chats (docs/spec.md, section 3): asked once per user, then kept up to date
 * (claude-code-sync.ts). The decision and the list of imported chats live in the store's `claude-code-import` state;
 * what keeping up has seen lives in `claude-code-sync`. Chat files are read one at a time (they can be tens of MB
 * each), so the app stays responsive.
 */
import path from 'node:path';
import type { Engine, PermissionMode, QueuedSort, SortOutcome } from '../core/index.js';
import type { ImportedChat } from './claude-code-transcript.js';
import { addChat, findTranscripts, isInside, knownSessions, readChatFile, readSyncState, saveSyncState } from './claude-code-files.js';
import { createSyncLock } from './sync-lock.js';
import { createClaudeCodeSync, SYNC_TIMINGS, type SyncTimings } from './claude-code-sync.js';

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
  const importLock = createSyncLock(path.join(store.dataDir, 'claude-code-import.lock'), 30 * 60_000);
  let isDisposed = false;
  /** Chats still to queue while sorting everything, and how many are queued now. */
  let chatsToSort: ChatToSort[] = [];
  let chatsSorting = 0;

  const report = (change: Partial<ImportProgress>) => {
    if (isDisposed) return;
    progress = { ...progress, ...change };
    o.onProgress(progress);
  };

  const timings: SyncTimings = { ...SYNC_TIMINGS, ...o.sync };
  const now = o.sync?.now ?? Date.now;
  const sync = createClaudeCodeSync({
    engine: o.engine, projectsDir: o.projectsDir, tempDir: o.tempDir, permissionMode: o.permissionMode,
    timings, now, isWatching: o.sync?.watch !== false, isImporting: () => isRunning,
  });

  /** Every Claude Code chat to bring in, one file at a time: not already in Weft, not a test run. */
  async function* chatsToImport(): AsyncGenerator<ImportedChat> {
    const known = knownSessions(store);
    for (const file of findTranscripts(o.projectsDir)) {
      const read = await readChatFile(file, { now: now(), timings, isImporting: true });
      if (!read) continue;
      const { chat } = read;
      // A chat Weft has already is left to keeping up, which adds the turns it had in Claude Code.
      if (!read.isHolding && !(chat && known.has(chat.sessionId))) readFiles.set(file, read.signature);
      if (chat && !known.has(chat.sessionId) && !isInside(o.tempDir, chat.cwd)) yield chat;
    }
  }

  /** Files read through to the end during the import: keeping up doesn't read them again. */
  const readFiles = new Map<string, string>();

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
      // Another VS Code window on the same data folder may be importing: two would add every chat twice.
      if (!importLock.take()) throw new Error('Claude Code chats are being imported already (in another window).');
      isRunning = true;
      try {
        if (state()) throw new Error('Claude Code chats were already imported (or declined) for this user.');
        const imported: ChatToSort[] = [];
        for await (const c of chatsToImport()) {
          // Weft restarted its engine mid-import: what's in stays, and the question comes back for the rest.
          if (isDisposed) throw new Error('Weft restarted while importing. The chats not brought in yet are offered at the next start.');
          // The chat list is read again once the import is done: one by one, hundreds of chats would flood the screen.
          const info = addChat(o.engine, c, o.permissionMode, { isAnnounced: false });
          imported.push({ chatId: info.chatId, expected: c.turnCount });
        }
        if (isDisposed) throw new Error('Weft restarted while importing. The chats not brought in yet are offered at the next start.');
        const isSorting = isSortingAll && o.canSort();
        const chatIds = imported.map((c) => c.chatId);
        store.writeState(STATE, { status: 'imported', at: new Date().toISOString(), chatIds, isSortingAll: isSorting } satisfies ImportState);
        const previous = readSyncState(store);
        saveSyncState(store, { files: { ...previous?.files, ...Object.fromEntries(readFiles) }, sessions: [...knownSessions(store)] }, previous);
        readFiles.clear();
        if (isSorting) sortAll(imported);
        keepUp();
        return { imported: chatIds.length };
      } finally {
        isRunning = false;
        importLock.release();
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

    /** At start, once the user has imported: keeps up with Claude Code from now on (claude-code-sync.ts). */
    keepUp,

    /** Reads the changed chat files now (what watching and the regular look-over call). Resolves when done. */
    syncNow: sync.syncNow,

    /** Before a chat is deleted in Weft: its Claude Code sessions aren't brought back. */
    forgetChat(chatId: string) {
      const chat = store.getChat(chatId);
      const ids = [chat?.sessionId, ...Object.values(chat?.agentHistory ?? {}).map((h) => h.sessionId)].filter((id): id is string => !!id);
      const previous = readSyncState(store);
      if (!ids.length) return;
      // Imported with a Weft that didn't keep up, and not kept up since: keeping up starts by taking every session there is as seen.
      if (!previous && state()?.status === 'imported') return;
      saveSyncState(store, { files: previous?.files ?? {}, sessions: [...new Set([...(previous?.sessions ?? []), ...ids])] }, previous);
    },

    progress: () => progress,

    /** Before the engine stops (quit, settings change): its cut-off sorts aren't failures, and no more chats are queued or read. */
    dispose() {
      isDisposed = true;
      sync.dispose();
    },
  };

  function keepUp() {
    if (!isDisposed && state()?.status === 'imported') sync.start();
  }
}

export type ClaudeCodeImport = ReturnType<typeof createClaudeCodeImport>;

/** A chat to sort with everything, and how many of its replies were counted for the progress total. */
interface ChatToSort { chatId: string; expected: number }
