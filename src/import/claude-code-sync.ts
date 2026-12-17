/**
 * After the import, Weft keeps up with Claude Code (docs/spec.md, section 3): chats started there later come in, and
 * chats it has get the turns they had there since (continued in the terminal or the editor). A change to the folder is
 * noticed at once (watching it), and the folder is looked over every `rescanMs` too, in case watching misses something.
 * One Weft keeps up per data folder (see sync-lock.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatedEvent, ImportedChat } from './claude-code-transcript.js';
import type { Engine, PermissionMode } from '../core/index.js';
import { claudeAdapter } from '../adapters/index.js';
import {
  addChat, findTranscripts, isInside, knownSessions, readChatFile, readSyncState, saveSyncState, sessionOfFile, signatureOf,
  SYNC_STATE, type HoldTimings, type SyncState,
} from './claude-code-files.js';
import { createSyncLock } from './sync-lock.js';

export interface SyncTimings extends HoldTimings {
  /** Changes noticed within this time are read together. */
  debounceMs: number;
  /** The safety net: how often the whole folder is looked over (only changed files are read). */
  rescanMs: number;
}
export const SYNC_TIMINGS: SyncTimings = { debounceMs: 1_500, rescanMs: 2 * 60_000, quietMs: 30_000, staleMs: 10 * 60_000, abandonedMs: 24 * 60 * 60_000 };

/** A keeper that hasn't touched its lock for this many look-overs is taken to be gone. */
const LOCK_STALE_RESCANS = 3;
/** Timers fire this long after the time they wait for, so the file is past it when it's looked at. */
const TIMER_SLACK_MS = 50;

export interface ClaudeCodeSyncOptions {
  engine: Engine;
  projectsDir: string;
  tempDir: string;
  permissionMode: PermissionMode;
  timings: SyncTimings;
  now: () => number;
  /** False in tests that drive passes themselves. */
  isWatching: boolean;
  /** The one-time import is bringing chats in: passes wait for it. */
  isImporting: () => boolean;
}

export function createClaudeCodeSync(o: ClaudeCodeSyncOptions) {
  const store = o.engine.getStore();
  const { timings, now } = o;
  const lock = createSyncLock(path.join(store.dataDir, `${SYNC_STATE}.lock`), LOCK_STALE_RESCANS * timings.rescanMs);
  let isKeepingUp = false;
  let isDisposed = false;
  let pass: Promise<void> | null = null;
  let nextPass: Promise<void> | null = null;
  let watcher: fs.FSWatcher | null = null;
  let debounce: NodeJS.Timeout | undefined;
  let rescan: NodeJS.Timeout | undefined;
  let recheck: NodeJS.Timeout | undefined;
  /** Files whose last turn was left out: not read again until they change or that turn would come in as it is. */
  const held = new Map<string, { signature: string; until: number }>();
  /** This Weft holds the lock for the pass under way (see sync-lock.ts). */
  let isKeeper = false;

  return {
    /** Keeps up from now on (the user has imported). */
    start() {
      if (isDisposed || isKeepingUp) return;
      isKeepingUp = true;
      void syncNow();
    },
    syncNow,
    dispose() {
      isDisposed = true;
      watcher?.close();
      watcher = null;
      for (const t of [debounce, rescan, recheck]) clearTimeout(t);
      lock.release();
    },
  };

  /**
   * The user imported with a Weft that didn't keep up, so nothing says which chat files are chats they deleted here
   * since (imported ones, or Weft's own: each is a Claude Code session too). Those mustn't come back, so keeping up
   * starts from now: chats already there stay out (Claude Code chats started before now aren't brought in), and only
   * the chats Weft has are read, for turns they had in Claude Code.
   */
  async function baselineAtUpgrade(): Promise<SyncState> {
    const files: Record<string, string> = {};
    const sessions = knownSessions(store);
    const chatBySession = claudeChatsBySession();
    for (const file of findTranscripts(o.projectsDir)) {
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(file); } catch { continue; }
      const sessionId = sessionOfFile(file);
      if (!chatBySession.has(sessionId)) files[file] = signatureOf(stat);
      sessions.add(sessionId);
    }
    return { files, sessions: [...sessions] };
  }

  /** Changes to the folder, as they happen. Without it (no folder yet, or the system can't watch it), the look-over still runs. */
  function watch() {
    try {
      watcher = fs.watch(o.projectsDir, { recursive: true, persistent: false }, (_kind, name) => {
        if (!name || String(name).endsWith('.jsonl')) soon();
      });
      watcher.on('error', (e) => {
        console.warn(`Stopped watching Claude Code chats (the regular look-over goes on): ${e.message}`);
        watcher?.close();
        watcher = null;
      });
    } catch (e) {
      // No folder yet is expected: the next pass tries again.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Couldn't watch Claude Code chats: ${(e as Error).message}`);
      watcher = null;
    }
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
    if (o.isImporting()) return;
    isKeeper = lock.take();
    // Another Weft keeps up with this data folder: this one looks again at the next look-over, in case it's gone.
    if (!isKeeper) return standDown();
    if (!watcher && o.isWatching) watch(); // Claude Code's folder may not have been there before
    let previous = readSyncState(store);
    if (!previous) {
      previous = await baselineAtUpgrade();
      if (!lock.holds()) return standDown();
      saveSyncState(store, previous, null);
    }
    const files = { ...previous.files };
    const known = knownSessions(store);
    const chatBySession = claudeChatsBySession();
    let nextLook = Infinity;
    const found = findTranscripts(o.projectsDir);
    for (const file of found) {
      if (isDisposed || !isKeeper) return;
      const look = await syncFile(file, files[file], known, chatBySession);
      if (look.signature) files[file] = look.signature;
      else delete files[file];
      nextLook = Math.min(nextLook, look.nextLook);
    }
    // Forget files that are gone, and save every session Weft has now, so a chat deleted later isn't brought back.
    const present = new Set(found);
    for (const f of Object.keys(files)) if (!present.has(f)) delete files[f];
    for (const f of held.keys()) if (!present.has(f)) held.delete(f);
    const sessions = [...new Set([...known, ...knownSessions(store)])];
    if (isDisposed || !lock.holds()) return standDown();
    saveSyncState(store, { files, sessions }, previous);
    clearTimeout(recheck);
    if (nextLook < Infinity && !isDisposed) recheck = later(() => void syncNow(), Math.max(timings.debounceMs, nextLook - now() + TIMER_SLACK_MS));
  }

  /** Another Weft keeps up: nothing to watch or look at again here until the next look-over. */
  function standDown() {
    isKeeper = false;
    watcher?.close();
    watcher = null;
    clearTimeout(recheck);
  }

  /** Claude Code chats Weft has, by session: the ones still on Claude Code's session. */
  function claudeChatsBySession() {
    return new Map(store.listChats().filter((c) => c.kind === 'chat' && c.agent === claudeAdapter.id && c.sessionId).map((c) => [c.sessionId!, c.chatId]));
  }

  /**
   * Reads one file if it changed and takes in what's new. `signature`: the file is done with (empty: read it again
   * next time); `nextLook`: when it's worth looking at again (Infinity: once it changes).
   */
  async function syncFile(file: string, seen: string | undefined, known: Set<string>, chatBySession: Map<string, string>): Promise<{ signature?: string; nextLook: number }> {
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(file); } catch { return { nextLook: Infinity }; }
    const signature = signatureOf(stat);
    if (seen === signature) return { signature, nextLook: Infinity };
    const wasHeld = held.get(file);
    if (wasHeld?.signature === signature && now() < wasHeld.until) return { nextLook: wasHeld.until };
    // Still being written to (a chat going on in Claude Code): read once it's quiet, not on every change.
    if (now() - stat.mtimeMs < timings.quietMs) return { nextLook: stat.mtimeMs + timings.quietMs };
    const read = await readChatFile(file, { now: now(), timings });
    if (!read || isDisposed) return { nextLook: Infinity };
    if (read.chat && !isInside(o.tempDir, read.chat.cwd)) {
      if (!lock.holds()) { standDown(); return { nextLook: Infinity }; }
      const isTakenIn = applyChat(read.chat, known, chatBySession);
      if (!isTakenIn) return { nextLook: now() + timings.quietMs }; // working here right now: again once it's free
    }
    if (!read.isHolding) { held.delete(file); return { signature: read.signature, nextLook: Infinity }; }
    held.set(file, { signature: read.signature, until: read.rereadAt });
    return { nextLook: read.rereadAt };
  }

  /** Adds the chat, or the turns Weft's chat doesn't have yet. False while that chat is working here. */
  function applyChat(chat: ImportedChat, known: Set<string>, chatBySession: Map<string, string>): boolean {
    const chatId = chatBySession.get(chat.sessionId);
    if (chatId) {
      // Turns it had elsewhere since: the ones none of whose messages Weft has (its own turns, or ones it took in before).
      const turns = newTurns(chatId, chat.events);
      return !turns.length || o.engine.appendImportedTurns(chatId, turns);
    }
    if (!known.has(chat.sessionId)) {
      // A new chat (or one from before that only now has an answer): sorted when it's opened, like any imported chat.
      addChat(o.engine, chat, o.permissionMode);
      known.add(chat.sessionId);
    }
    return true;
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

export type ClaudeCodeSync = ReturnType<typeof createClaudeCodeSync>;

/** A timer that doesn't keep the process alive on its own. */
const later = (fn: () => void, ms: number) => setTimeout(fn, ms).unref();
