/**
 * Only one Weft keeps up with Claude Code for a data folder at a time. Each VS Code window runs its own Weft on the
 * same folder; two keeping up would both add a chat's new turns, and overwrite each other's chat list.
 *
 * The keeper holds a lock file in the data folder (its process id and a token of its own) and touches it on every
 * pass. A lock whose process is gone, or that wasn't touched for `staleMs`, is taken over; a keeper that finds its
 * lock taken over stands down. Two Wefts taking over a stale lock at the same moment can both think they hold it for
 * an instant: the keeper checks it still does (`holds`) just before each change.
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export interface SyncLock {
  /** Takes the lock, or keeps holding it (touching it). False while another Weft holds it. */
  take(): boolean;
  /** Whether this Weft still holds it, without touching it. */
  holds(): boolean;
  /** Lets it go (this Weft stops keeping up), so another can take over at once. */
  release(): void;
}

export function createSyncLock(file: string, staleMs: number): SyncLock {
  const myToken = `${process.pid}:${randomUUID()}`;
  const holds = () => readHolder(file)?.token === myToken;

  function take(): boolean {
    for (let attempt = 0; attempt < 2; attempt++) {
      const holder = readHolder(file);
      if (holder?.token === myToken) { touch(file); return true; }
      if (holder && !isStale(holder, staleMs)) return false;
      if (holder) remove(file);
      // Another Weft may have taken over at the same moment: the lock is ours only if it says so.
      if (create(file, myToken)) return holds();
    }
    return false;
  }

  function release() {
    if (holds()) remove(file);
  }

  return { take, holds, release };
}

function readHolder(file: string): { token: string; pid: number; touchedMs: number } | null {
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    return { token, pid: Number(token.split(':')[0]), touchedMs: fs.statSync(file).mtimeMs };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Couldn't read ${file}: ${(e as Error).message}`);
    return null;
  }
}

/** A lock with no process id yet is being written by the Weft taking it: stale only once it's old. */
function isStale(holder: { pid: number; touchedMs: number }, staleMs: number) {
  const isOld = Date.now() - holder.touchedMs > staleMs;
  return isOld || (hasProcessId(holder.pid) && !isAlive(holder.pid));
}

const hasProcessId = (pid: number) => Number.isInteger(pid) && pid > 0;

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // there, but not ours to signal
  }
}

/** False when another Weft created it first. */
function create(file: string, token: string) {
  try {
    fs.writeFileSync(file, token, { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') console.warn(`Couldn't create ${file}: ${(e as Error).message}`);
    return false;
  }
}

function touch(file: string) {
  try { const now = new Date(); fs.utimesSync(file, now, now); } catch (e) { console.warn(`Couldn't touch ${file}: ${(e as Error).message}`); }
}

function remove(file: string) {
  try { fs.rmSync(file, { force: true }); } catch (e) { console.warn(`Couldn't remove ${file}: ${(e as Error).message}`); }
}
