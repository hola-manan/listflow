/**
 * Plain-file storage. JSON Lines, so you can grep it or load it in pandas.
 *
 *   <dataDir>/chats.json                    index of chats (titles, folders, session ids)
 *   <dataDir>/chats/<chatId>/events.jsonl   events (no stream chunks)
 *   <dataDir>/chats/<chatId>/api.jsonl      raw API exchanges (requests as sent)
 *   <dataDir>/chats/<chatId>/processed-history.jsonl  each finished turn, processed (append-only: what Claude gets of earlier turns)
 *   <dataDir>/chats/<chatId>/main-chat-*.md Side Ask: main-chat transcripts too long to inline
 *   <dataDir>/processors/<name>/            your processors' output (files starting with a chat id go when the chat is deleted)
 *   <dataDir>/workspace.json                connected folders, recent repos
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ApiExchange, ChatInfo, CoreEvent } from './types.js';
import { isCurrentEntry, type ProcessedTurn } from './processed-history.js';

export class Store {
  private chats: Record<string, ChatInfo> = {};
  /**
   * chats.json's size and time as last read or written here. Several Wefts can share a data folder (one per VS Code
   * window): the index is read again whenever another one changed it, and each change writes over a fresh copy.
   */
  private indexStamp: string | null = null;
  private hasReadIndex = false;
  private isIndexBackedUp = false;
  /** Files known to end in a newline (or to be new), so appends needn't look again. */
  private tidyFiles = new Set<string>();

  constructor(readonly dataDir: string) {
    fs.mkdirSync(path.join(dataDir, 'chats'), { recursive: true });
  }

  private get indexFile() { return path.join(this.dataDir, 'chats.json'); }
  chatDir(id: string) { return path.join(this.dataDir, 'chats', id); }

  saveChat(c: ChatInfo) {
    this.index()[c.chatId] = c;
    this.writeIndex();
  }
  getChat(id: string): ChatInfo | undefined { return this.index()[id]; }
  listChats(): ChatInfo[] {
    return Object.values(this.index()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  /** Also removes processor files named after the chat (exports, sorter transcripts): they hold its contents. */
  deleteChat(id: string) {
    delete this.index()[id];
    this.writeIndex();
    fs.rmSync(this.chatDir(id), { recursive: true, force: true });
    const processorsDir = path.join(this.dataDir, 'processors');
    if (!fs.existsSync(processorsDir)) return;
    for (const name of fs.readdirSync(processorsDir)) {
      const dir = path.join(processorsDir, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const file of fs.readdirSync(dir)) if (file.startsWith(id)) fs.rmSync(path.join(dir, file), { recursive: true, force: true });
    }
  }

  /** The chat index, read again if another Weft changed it since. */
  private index() {
    const stamp = stampOf(this.indexFile);
    if (stamp === this.indexStamp) return this.chats;
    if (stamp === null) {
      this.chats = {};
      this.indexStamp = null;
      return this.chats;
    }
    try {
      this.chats = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      this.indexStamp = stamp;
      this.hasReadIndex = true;
    } catch (e) {
      // Locked or half-written for a moment (a scanner, another window writing): keep the list, try again next time.
      // Taking it as empty would make the next save drop every other chat.
      console.warn(`Couldn't read the chat list, keeping the one read before: ${(e as Error).message}`);
      // Nothing read before, so nothing to keep: the next save would write over the file with one chat. Keep a copy of it.
      if (!this.hasReadIndex && !this.isIndexBackedUp) {
        this.isIndexBackedUp = true;
        try { fs.copyFileSync(this.indexFile, `${this.indexFile}.bad-${Date.now()}`); } catch { /* the copy is a courtesy */ }
      }
    }
    return this.chats;
  }

  private writeIndex() {
    writeJson(this.indexFile, this.chats);
    this.indexStamp = stampOf(this.indexFile);
  }

  logEvent(ev: CoreEvent) {
    if (ev.type === 'assistant.delta') return; // reconstructible from assistant.message
    if (ev.type === 'api.exchange') return; // already in api.jsonl: logging it twice grows the file with every message
    this.append(ev.chatId, 'events', JSON.stringify(ev));
  }
  /** Many events at once (an imported chat): one write. */
  appendEvents(chatId: string, events: CoreEvent[]) {
    const lines = events.filter((e) => e.type !== 'assistant.delta').map((e) => JSON.stringify(e));
    if (lines.length) this.append(chatId, 'events', lines.join('\n'));
  }
  logExchange(chatId: string, ex: ApiExchange) {
    this.append(chatId, 'api', JSON.stringify(ex));
  }
  readEvents(chatId: string): CoreEvent[] {
    return readJsonl(path.join(this.chatDir(chatId), 'events.jsonl')) as CoreEvent[];
  }
  readExchanges(chatId: string): ApiExchange[] {
    return readJsonl(path.join(this.chatDir(chatId), 'api.jsonl')) as ApiExchange[];
  }

  /**
   * Entries are never changed: a turn that already has one keeps it (returns false). A summary from before
   * 2026-12-15 doesn't count: the turn gets a new entry, which is read in its place.
   */
  appendProcessedTurn(chatId: string, entry: ProcessedTurn): boolean {
    if (this.readProcessedHistory(chatId).some((e) => e.turnId === entry.turnId && isCurrentEntry(e))) return false;
    this.append(chatId, 'processed-history', JSON.stringify(entry));
    return true;
  }
  readProcessedHistory(chatId: string): ProcessedTurn[] {
    return readJsonl(path.join(this.chatDir(chatId), 'processed-history.jsonl')) as ProcessedTurn[];
  }

  /** Write a text file in a chat's folder; returns its path. */
  saveText(chatId: string, name: string, text: string) {
    const file = path.join(this.chatDir(chatId), name);
    fs.mkdirSync(this.chatDir(chatId), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  processorDir(name: string) {
    const d = path.join(this.dataDir, 'processors', name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  /** Small key/value file for app state (connected folders, recent repos…). */
  readState<T>(name: string, fallback: T): T { return readJson(path.join(this.dataDir, `${name}.json`), fallback); }
  writeState(name: string, value: unknown) { writeJson(path.join(this.dataDir, `${name}.json`), value); }

  private append(chatId: string, file: string, line: string) {
    const d = this.chatDir(chatId);
    fs.mkdirSync(d, { recursive: true });
    const target = path.join(d, `${file}.jsonl`);
    // A crash can leave the last line unfinished; the next record would be glued to it and both lost.
    if (!this.tidyFiles.has(target)) {
      this.tidyFiles.add(target);
      if (!endsWithNewline(target)) line = `\n${line}`;
    }
    fs.appendFileSync(target, line + '\n');
  }
}

export function readJsonl(file: string): unknown[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
/** `size:modified`, or null when there's no such file. */
function stampOf(file: string) {
  try { const s = fs.statSync(file); return `${s.size}:${s.mtimeMs}`; } catch { return null; }
}
function writeJson(file: string, v: unknown) {
  // Per process: two Wefts on one data folder may write at the same moment.
  const tmp = `${file}.${process.pid}.tmp`;
  // Flushed before the rename, so a power loss leaves the old file or the whole new one, not an empty one.
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(v, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/** True for a missing or empty file, or one whose last byte is a newline. */
function endsWithNewline(file: string): boolean {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return true; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally { fs.closeSync(fd); }
}
