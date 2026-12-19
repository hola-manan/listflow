/**
 * Example processor: a token ledger.
 *
 * - Appends one CSV row per API call to processors/token-ledger/calls.csv
 *   (with what was in the request: system prompt size, message count, tools).
 * - Appends one CSV row per turn to processors/token-ledger/turns.csv.
 * - Publishes a live summary to the UI after each call.
 */
import fs from 'node:fs';
import path from 'node:path';
import { defineProcessor } from '../core/processor.js';

const csv = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""').replace(/\s+/g, ' ').slice(0, 200)}"`;

function appendRow(file: string, header: string[], row: unknown[]) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, header.join(',') + '\n');
  fs.appendFileSync(file, row.map(csv).join(',') + '\n');
}

/** API calls seen, per chat. */
const calls = new Map<string, number>();

export default defineProcessor({
  name: 'token-ledger',

  onApiExchange(ex, ctx) {
    if (!ex.usage || !ex.path.startsWith('/v1/messages')) return;
    const callCount = (calls.get(ctx.chat.chatId) ?? 0) + 1;
    calls.set(ctx.chat.chatId, callCount);
    const req = (ex.request ?? {}) as { system?: unknown; messages?: unknown[]; tools?: unknown[] };
    const systemChars = JSON.stringify(req.system ?? '').length;
    appendRow(
      path.join(ctx.outDir, 'calls.csv'),
      ['at', 'chat', 'model', 'status', 'ms', 'input', 'output', 'cache_read', 'cache_write', 'messages_in_request', 'tools_in_request', 'system_prompt_chars'],
      [ex.startedAt, ctx.chat.chatId, ex.model, ex.status, ex.durationMs, ex.usage.input, ex.usage.output, ex.usage.cacheRead, ex.usage.cacheWrite,
        req.messages?.length ?? 0, req.tools?.length ?? 0, systemChars],
    );
    const t = ctx.sessionTokens();
    const totalIn = t.usage.input + t.usage.cacheRead + t.usage.cacheWrite;
    ctx.publish({
      apiCalls: callCount,
      lastCall: { model: ex.model, ...ex.usage, ms: ex.durationMs },
      session: t.usage,
      cacheHitRate: totalIn ? +(t.usage.cacheRead / totalIn).toFixed(3) : 0,
    });
  },

  onTurnEnd(turn, ctx) {
    appendRow(
      path.join(ctx.outDir, 'turns.csv'),
      ['chat', 'api_calls', 'input', 'output', 'cache_read', 'cache_write', 'cost_usd', 'tool_calls', 'prompt'],
      [ctx.chat.chatId, turn.exchanges.length, turn.usage.input, turn.usage.output, turn.usage.cacheRead, turn.usage.cacheWrite,
        turn.costUsd.toFixed(5), turn.events.filter((e) => e.type === 'tool.call').length, turn.prompt.sent],
    );
  },
});
