/**
 * Bringing in the user's Claude Code chats, once per user (docs/spec.md, section 3).
 * The decision and the list of imported chats live in the store's `claude-code-import` state.
 * Chat files are read one at a time (they can be tens of MB each), so the app stays responsive.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Engine, PermissionMode, QueuedSort, SortOutcome } from '../core/index.js';
import { readTranscript, type ImportedChat } from './claude-code-transcript.js';

export { readTranscript, promptOf } from './claude-code-transcript.js';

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
  let isDisposed = false;
  /** Chats still to queue while sorting everything, and how many are queued now. */
  let chatsToSort: ChatToSort[] = [];
  let chatsSorting = 0;

  const report = (change: Partial<ImportProgress>) => {
    if (isDisposed) return;
    progress = { ...progress, ...change };
    o.onProgress(progress);
  };

  /** Every Claude Code chat to bring in, one file at a time: not already in Listflow, not a test run. */
  async function* chatsToImport(): AsyncGenerator<ImportedChat> {
    const known = new Set(store.listChats().map((c) => c.sessionId).filter(Boolean));
    for (const file of findTranscripts(o.projectsDir)) {
      let chat: ImportedChat | null;
      try { chat = readTranscript(await fs.promises.readFile(file, 'utf8')); } catch (e) {
        console.warn(`Couldn't read Claude Code chat ${file}: ${(e as Error).message}`);
        continue;
      }
      if (chat && !known.has(chat.sessionId) && !isInside(o.tempDir, chat.cwd)) yield chat;
    }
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

    /** Imports every Claude Code chat Listflow doesn't have yet; `isSortingAll` also sorts all their replies. Once per user. */
    async run({ isSortingAll }: { isSortingAll: boolean }) {
      if (isRunning) throw new Error('Claude Code chats are being imported already.');
      if (state()) throw new Error('Claude Code chats were already imported (or declined) for this user.');
      isRunning = true;
      try {
        const imported: ChatToSort[] = [];
        for await (const c of chatsToImport()) {
          // Listflow restarted its engine mid-import: what's in stays, and the question comes back for the rest.
          if (isDisposed) throw new Error('Listflow restarted while importing. The chats not brought in yet are offered at the next start.');
          const info = o.engine.addImportedChat(
            { title: c.title, cwd: c.cwd, sessionId: c.sessionId, permissionMode: o.permissionMode, createdAt: c.createdAt, updatedAt: c.updatedAt },
            c.events,
          );
          imported.push({ chatId: info.chatId, expected: c.turnCount });
        }
        if (isDisposed) throw new Error('Listflow restarted while importing. The chats not brought in yet are offered at the next start.');
        const isSorting = isSortingAll && o.canSort();
        const chatIds = imported.map((c) => c.chatId);
        store.writeState(STATE, { status: 'imported', at: new Date().toISOString(), chatIds, isSortingAll: isSorting } satisfies ImportState);
        if (isSorting) sortAll(imported);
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

    progress: () => progress,

    /** Before the engine stops (quit, settings change): its cut-off sorts aren't failures, and no more chats are queued. */
    dispose() { isDisposed = true; },
  };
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
