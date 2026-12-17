/**
 * Claude Code's chat files on disk, as the import and keeping up both use them: finding them, reading one, and what
 * keeping up has seen of them (the store's `claude-code-sync` state).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Engine, PermissionMode, Store } from '../core/index.js';
import { readTranscriptSoFar, type HoldLastTurn, type ImportedChat } from './claude-code-transcript.js';

/** How long a chat file must be left alone before its last turn is taken in (see readChatFile). */
export interface HoldTimings {
  /** A file written to within this time is still being written: its last turn waits. */
  quietMs: number;
  /** After this long without a change, a turn that doesn't look finished (Claude Code quit midway) comes in as it is... */
  staleMs: number;
  /** ...unless a tool call still has no result (a long build or test run): that one waits this long. */
  abandonedMs: number;
}

export interface ChatFileRead {
  chat: ImportedChat | null;
  /** The chat's last turn was left out, as it may still be going on. */
  isHolding: boolean;
  /** `size:modified`: the file is read again only once this changes... */
  signature: string;
  /** ...or, while its last turn is left out, from this time on (when that turn would be taken in as it is). */
  rereadAt: number;
}

/** What keeping up has seen, saved so a restart doesn't read every chat file again. */
export interface SyncState {
  /** Chat file → its signature when it was last read through to the end. Changed files are read again. */
  files: Record<string, string>;
  /**
   * Every Claude Code session Weft has had a chat for. A session in here and in no chat was deleted in Weft
   * (or moved to another agent's session), so it isn't brought back.
   */
  sessions: string[];
}
export const SYNC_STATE = 'claude-code-sync';

/** `<projectsDir>/<folder>/<sessionId>.jsonl`. Subagent files live deeper and aren't chats. Unreadable folders are skipped. */
export function findTranscripts(projectsDir: string): string[] {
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

/** A chat file is named after its session. */
export const sessionOfFile = (file: string) => path.basename(file, '.jsonl');

/**
 * The file's chat so far; its last turn waits while it may still be going on (see HoldTimings). Null when it can't be
 * read. The import takes a last turn that looks finished even if the file was just written: the user is waiting for it.
 */
export async function readChatFile(file: string, { now, timings, isImporting = false }: { now: number; timings: HoldTimings; isImporting?: boolean }): Promise<ChatFileRead | null> {
  try {
    const stat = await fs.promises.stat(file);
    const { hold, rereadAt } = holdFor(stat.mtimeMs, now, timings, isImporting);
    const read = readTranscriptSoFar(await fs.promises.readFile(file, 'utf8'), hold, { sessionId: sessionOfFile(file) });
    return { ...read, signature: signatureOf(stat), rereadAt };
  } catch (e) {
    // Gone between listing and reading (Claude Code cleans up old chats): nothing to say.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Couldn't read Claude Code chat ${file}: ${(e as Error).message}`);
    return null;
  }
}

function holdFor(modifiedMs: number, now: number, timings: HoldTimings, isImporting: boolean): { hold: HoldLastTurn; rereadAt: number } {
  const age = now - modifiedMs;
  if (age < timings.quietMs && !isImporting) return { hold: 'always', rereadAt: modifiedMs + timings.quietMs };
  if (age < timings.staleMs) return { hold: 'if-open', rereadAt: modifiedMs + timings.staleMs };
  if (age < timings.abandonedMs) return { hold: 'if-tool-pending', rereadAt: modifiedMs + timings.abandonedMs };
  return { hold: 'never', rereadAt: Infinity };
}

export const signatureOf = (stat: fs.Stats) => `${stat.size}:${stat.mtimeMs}`;

/** Null before keeping up has run for this user (they imported with a version of Weft that didn't keep up). */
export const readSyncState = (store: Store) => store.readState<SyncState | null>(SYNC_STATE, null);

/** Saves what keeping up has seen; nothing is written when nothing changed. */
export function saveSyncState(store: Store, next: SyncState, previous: SyncState | null) {
  if (previous && JSON.stringify(next) === JSON.stringify(previous)) return;
  store.writeState(SYNC_STATE, next);
}

/** Sessions Weft has or had a chat for: never imported again. */
export function knownSessions(store: Store) {
  const known = new Set(readSyncState(store)?.sessions ?? []);
  for (const c of store.listChats()) {
    if (c.sessionId) known.add(c.sessionId);
    for (const h of Object.values(c.agentHistory ?? {})) if (h.sessionId) known.add(h.sessionId);
  }
  return known;
}

/** Saves a Claude Code chat as a Weft chat that resumes its session. */
export function addChat(engine: Engine, chat: ImportedChat, permissionMode: PermissionMode, options?: { isAnnounced?: boolean }) {
  return engine.addImportedChat(
    { title: chat.title, cwd: chat.cwd, sessionId: chat.sessionId, permissionMode, createdAt: chat.createdAt, updatedAt: chat.updatedAt },
    chat.events,
    options,
  );
}

/** By the folder's path or its real one: macOS's temp folder is a link (`/var` → `/private/var`), and chats record the real path. */
export function isInside(dir: string, target: string) {
  return [path.resolve(dir), realPath(dir)].some((d) => {
    const rel = path.relative(d, path.resolve(target));
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
}

function realPath(dir: string) {
  try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); } // no such folder: nothing can be inside it anyway
}
