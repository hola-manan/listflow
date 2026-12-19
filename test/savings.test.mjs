// Unit tests for the token savings Weft Lean shows (src/core/savings.ts) and the distilling usage that runOnce reports.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SavingsLedger, emptySavings, exchangeSaving, distillSaving, savedTokens, netSavedTokens } from '../dist/core/savings.js';
import { Store } from '../dist/core/store.js';
import { runOnce } from '../dist/categorize/run-once.js';

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`  ✓ ${name}`); } catch (e) { results.push(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
};

const usage = (input, cacheRead = 0, cacheWrite = 0, output = 0) => ({ input, output, cacheRead, cacheWrite });
const exchange = (over = {}) => ({
  id: 'x', startedAt: '', durationMs: 1, method: 'POST', path: '/v1/messages', status: 200, request: {}, response: {},
  usage: usage(100, 800, 100, 50),
  rewrite: { history: 'processed', messagesIn: 12, messagesSent: 4, bytesIn: 30000, bytesSent: 10000, ttl: '1h' },
  ...over,
});

await check('a processed request: input tokens as sent, and the tokens it would have had in proportion to its size', () => {
  const s = exchangeSaving(exchange());
  assert.equal(s.requests, 1);
  assert.equal(s.processedRequests, 1);
  assert.equal(s.sentTokens, 1000, 'uncached + cache read + cache write; output left out');
  assert.equal(s.withoutTokens, 3000);
  assert.equal(savedTokens(s), 2000);
});

await check('a request sent with raw history counts as sent, with nothing saved', () => {
  const s = exchangeSaving(exchange({ rewrite: { history: 'raw', reason: 'off', messagesIn: 12, messagesSent: 12, bytesIn: 30000, bytesSent: 30500, ttl: '1h' } }));
  assert.equal(s.processedRequests, 0);
  assert.equal(s.withoutTokens, s.sentTokens);
});

await check('requests the proxy didn\'t rewrite, failed ones and ones without usage add nothing', () => {
  assert.equal(exchangeSaving(exchange({ rewrite: undefined })), null);
  assert.equal(exchangeSaving(exchange({ status: 529 })), null);
  assert.equal(exchangeSaving(exchange({ usage: undefined })), null);
});

await check('a processed request that came out larger counts as a negative saving, not as none', () => {
  const s = exchangeSaving(exchange({ rewrite: { history: 'processed', messagesIn: 3, messagesSent: 3, bytesIn: 9000, bytesSent: 10000, ttl: '1h' } }));
  assert.equal(s.withoutTokens, 900);
  assert.equal(savedTokens(s), -100);
});

await check('distilling counts every token of the job, and comes off the net saving', () => {
  const d = distillSaving(usage(3000, 1000, 500, 400), 0.004);
  assert.equal(d.distillTokens, 4900);
  assert.equal(d.distillCostUsd, 0.004);
  const s = { ...exchangeSaving(exchange()), distillTokens: 2500 };
  assert.equal(netSavedTokens(s), -500, 'distilling can cost more than history saved, and then the net says so');
  assert.equal(distillSaving(usage(1), null).distillCostUsd, 0);
});

await check('the ledger keeps totals per chat in the data folder, and adds them up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-savings-'));
  try {
    const ledger = new SavingsLedger(new Store(dir));
    ledger.add('a', exchangeSaving(exchange()));
    ledger.add('a', distillSaving(usage(100), 0.01));
    const r = ledger.add('b', exchangeSaving(exchange()));
    assert.equal(r.chat.sentTokens, 1000);
    assert.equal(r.total.sentTokens, 2000);
    assert.equal(r.total.distillTokens, 100);
    // Another Weft on the same folder sees them.
    const again = new SavingsLedger(new Store(dir)).read();
    assert.equal(again.byChat.a.distillCostUsd, 0.01);
    assert.equal(again.total.withoutTokens, 6000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

await check('a ledger file missing newer fields reads them as 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-savings-'));
  try {
    fs.writeFileSync(path.join(dir, 'savings.json'), JSON.stringify({ byChat: { a: { requests: 2, sentTokens: 10 } } }));
    const { byChat, total } = new SavingsLedger(new Store(dir)).read();
    assert.deepEqual(byChat.a, { ...emptySavings(), requests: 2, sentTokens: 10 });
    assert.equal(total.distillTokens, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/** An adapter whose job ends at once, as `ok`, reporting `u`. */
const fakeAdapter = (ok, u) => ({
  id: 'fake', label: 'Fake',
  start(_options, sink) {
    return {
      send() { queueMicrotask(() => sink.emit({ type: 'turn.end', ok, resultText: ok ? 'answer' : 'failed', usage: u, cumulativeCostUsd: u ? 0.002 : null, durationMs: 1, numTurns: 1, raw: null })); },
      close() {},
    };
  },
});
const runOptions = { cwd: os.tmpdir(), env: {}, job: { systemPrompt: '' }, prompt: 'q', timeoutMs: 5000 };

await check('runOnce reports what the job used, whether it answered or failed', async () => {
  const seen = [];
  assert.equal(await runOnce(fakeAdapter(true, usage(10, 0, 0, 5)), { ...runOptions, onUsage: (u, c) => seen.push([u.input + u.output, c]) }), 'answer');
  await assert.rejects(runOnce(fakeAdapter(false, usage(7)), { ...runOptions, onUsage: (u, c) => seen.push([u.input, c]) }));
  assert.deepEqual(seen, [[15, 0.002], [7, 0.002]]);
});

await check('a job that reports no usage reports nothing, and a throwing counter doesn\'t lose the answer', async () => {
  let calls = 0;
  assert.equal(await runOnce(fakeAdapter(true, null), { ...runOptions, onUsage: () => calls++ }), 'answer');
  assert.equal(calls, 0);
  assert.equal(await runOnce(fakeAdapter(true, usage(1)), { ...runOptions, onUsage: () => { throw new Error('boom'); } }), 'answer');
});

console.log(results.join('\n'));
