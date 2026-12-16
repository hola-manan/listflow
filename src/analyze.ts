/**
 * Offline analysis over everything you've logged.
 *   npm run analyze            -> token summary of every chat
 *   npm run analyze -- <chatId> -> per-API-call breakdown of one chat
 */
import path from 'node:path';
import os from 'node:os';
import { LEGACY_APP_NAME, Store, adoptLegacyFolder } from './core/index.js';

const store = new Store(process.env.WEFT_DATA ?? adoptLegacyFolder(path.join(os.homedir(), `.${LEGACY_APP_NAME}`), path.join(os.homedir(), '.weft')));
const id = process.argv[2];
if (!id) {
  console.table(store.listChats().map((c) => {
    const ex = store.readExchanges(c.chatId).filter((e) => e.usage);
    const sum = (k: 'input' | 'output' | 'cacheRead' | 'cacheWrite') => ex.reduce((a, e) => a + (e.usage?.[k] ?? 0), 0);
    return { chat: c.chatId.slice(0, 8), kind: c.kind, title: c.title.slice(0, 30), apiCalls: ex.length, input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite') };
  }));
} else {
  console.table(store.readExchanges(id).map((e) => ({
    at: e.startedAt.slice(11, 19), model: e.model, ms: e.durationMs, in: e.usage?.input, out: e.usage?.output,
    cacheR: e.usage?.cacheRead, cacheW: e.usage?.cacheWrite, msgs: (e.request as { messages?: unknown[] } | null)?.messages?.length,
  })));
}
