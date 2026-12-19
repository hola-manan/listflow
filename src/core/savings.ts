/**
 * What processed history saves, in tokens, and what distilling costs to get it (shown by Weft Lean).
 *
 * Saved: each main-agent request the proxy rewrote carries a RewriteNote with the request's size as Claude Code
 * built it and as sent. The API reports the input tokens of the request as sent (uncached, cache read and cache
 * write); the tokens it would have had are estimated in the same proportion as the bytes. Early in a chat the
 * processed entries (with their note) can come out larger than the few raw turns they replace: that counts as a
 * negative saving, not as zero. Requests sent with raw history count as sent, with nothing saved. Output tokens
 * don't change, so they aren't counted.
 *
 * Spent: every token a distilling job used (input, output and cache), whatever model it ran on. The net saving is
 * the tokens saved minus these, so it never claims more than history saved.
 *
 * Totals are kept per chat in <dataDir>/savings.json, read again before each change (more than one Weft may write it).
 * A deleted chat's totals stay in the file, so the all-time total doesn't drop.
 */
import type { ApiExchange, TokenUsage } from './types.js';
import type { Store } from './store.js';

export interface Savings {
  /** Main-agent requests that went through the proxy's history rewrite. */
  requests: number;
  /** Of them, the ones sent with processed history. */
  processedRequests: number;
  /** Input tokens of those requests as sent (uncached, cache read and cache write). */
  sentTokens: number;
  /** Input tokens the same requests would have had as Claude Code built them (estimated from their size). */
  withoutTokens: number;
  /** Tokens distilling used (input, output and cache). */
  distillTokens: number;
  /** What distilling cost, where the agent reported it. */
  distillCostUsd: number;
}

export interface SavingsTotals {
  byChat: Record<string, Savings>;
  total: Savings;
}

const SAVINGS_STATE = 'savings';

export const emptySavings = (): Savings => ({ requests: 0, processedRequests: 0, sentTokens: 0, withoutTokens: 0, distillTokens: 0, distillCostUsd: 0 });

export const addSavings = (a: Savings, b: Partial<Savings>): Savings => ({
  requests: a.requests + (b.requests ?? 0),
  processedRequests: a.processedRequests + (b.processedRequests ?? 0),
  sentTokens: a.sentTokens + (b.sentTokens ?? 0),
  withoutTokens: a.withoutTokens + (b.withoutTokens ?? 0),
  distillTokens: a.distillTokens + (b.distillTokens ?? 0),
  distillCostUsd: a.distillCostUsd + (b.distillCostUsd ?? 0),
});

/** Input tokens of one request: uncached, cache read and cache write. */
export const promptTokens = (u: TokenUsage) => u.input + u.cacheRead + u.cacheWrite;

/** Every token of a job: input (cached or not) and output. */
export const allTokens = (u: TokenUsage) => promptTokens(u) + u.output;

/** History tokens kept out of the requests (before distilling is taken off); negative when processing added some. */
export const savedTokens = (s: Savings) => s.withoutTokens - s.sentTokens;

/** Tokens saved after what distilling used; negative when distilling used more than history saved. */
export const netSavedTokens = (s: Savings) => savedTokens(s) - s.distillTokens;

/** What one exchange adds, or null when it wasn't a main-agent request the proxy rewrote. */
export function exchangeSaving(ex: ApiExchange): Savings | null {
  const note = ex.rewrite;
  if (!note || !ex.usage || ex.status >= 400) return null;
  const sent = promptTokens(ex.usage);
  const isProcessed = note.history === 'processed' && note.bytesSent > 0;
  const without = isProcessed ? Math.round((sent * note.bytesIn) / note.bytesSent) : sent;
  return { ...emptySavings(), requests: 1, processedRequests: note.history === 'processed' ? 1 : 0, sentTokens: sent, withoutTokens: without };
}

/** What a distilling job adds. */
export const distillSaving = (usage: TokenUsage, costUsd: number | null): Savings =>
  ({ ...emptySavings(), distillTokens: allTokens(usage), distillCostUsd: costUsd ?? 0 });

/** Per-chat totals, kept in the data folder. */
export class SavingsLedger {
  constructor(private store: Store) {}

  read(): SavingsTotals {
    const byChat = this.readByChat();
    return { byChat, total: Object.values(byChat).reduce(addSavings, emptySavings()) };
  }

  /** Adds `delta` to the chat's totals; returns the chat's new totals and the new total of all chats. */
  add(chatId: string, delta: Savings): { chat: Savings; total: Savings } {
    const byChat = this.readByChat();
    byChat[chatId] = addSavings(byChat[chatId] ?? emptySavings(), delta);
    this.store.writeState(SAVINGS_STATE, { byChat });
    return { chat: byChat[chatId], total: Object.values(byChat).reduce(addSavings, emptySavings()) };
  }

  private readByChat(): Record<string, Savings> {
    const raw = this.store.readState<{ byChat?: Record<string, Partial<Savings>> }>(SAVINGS_STATE, {}).byChat ?? {};
    // Fields a later version adds start at 0 in an older file.
    return Object.fromEntries(Object.entries(raw).map(([id, s]) => [id, addSavings(emptySavings(), s)]));
  }
}
