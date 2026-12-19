// End-to-end test of processed history with the real Agent SDK and Claude Code runtime against the fake API
// (test/mock-api.mjs), which records every request Claude Code sends. No API key or network.
//   node test/processed-history.e2e.mjs   (VERBOSE=1 for event logs)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Engine, Store, HISTORY_NOTE, readJsonl } from '../dist/core/index.js';
import { claudeAdapter } from '../dist/adapters/index.js';
import { startMockApi, FINAL } from './mock-api.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-history-'));
const work = path.join(tmp, 'project');
fs.mkdirSync(work);
fs.writeFileSync(path.join(work, 'CLAUDE.md'), 'Always answer politely.\n');
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
const mock = await startMockApi(work, { delayMs: 50 });
const extraEnv = { HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };

const settings = { processedHistory: true, cacheTtl: '1h' };
const engineFor = (dataDir, more = {}) => {
  const eng = new Engine({
    dataDir, apiKey: 'sk-ant-test-not-real', upstream: mock.url, extraEnv,
    processedHistory: () => settings.processedHistory, cacheTtl: () => settings.cacheTtl, ...more,
  }, [], [claudeAdapter]);
  eng.on('permission.request', (e) => eng.respondPermission(e.chatId, e.requestId, 'allow'));
  if (process.env.VERBOSE) eng.on('*', (e) => console.log(e.chatId.slice(0, 6), e.type, e.type === 'error' ? e.message : ''));
  return eng;
};
const waitFor = async (isDone, what) => {
  for (const startedAt = Date.now(); !(await isDone()); await new Promise((r) => setTimeout(r, 100))) {
    if (Date.now() - startedAt > 120_000) throw new Error(`timed out waiting for ${what}`);
  }
};
/** Sends a message and waits for the turn and its processed entry. Returns the turn.end event and the requests of the turn. */
async function turn(eng, dataDir, chatId, text) {
  const from = mock.requests.length;
  const ended = new Promise((resolve) => { const off = eng.on('turn.end', (e) => { if (e.chatId === chatId) { off(); resolve(e); } }); });
  const { turnId } = await eng.send(chatId, text);
  const end = await ended;
  await waitFor(() => new Store(dataDir).readProcessedHistory(chatId).some((e) => e.turnId === turnId), `the processed entry for "${text}"`);
  return { end, requests: mock.requests.slice(from).filter((r) => r.url.startsWith('/v1/messages') && !r.url.includes('count_tokens')).map((r) => r.body) };
}
const isMain = (b) => Array.isArray(b.tools) && b.tools.some((t) => t.name === 'Write');
const markers = (body) => {
  const out = [];
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (v.cache_control) out.push(v.cache_control); Object.values(v).forEach(walk); } };
  walk(body);
  return out;
};
const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'cache_control' ? undefined : x)));
const blocks = (m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content);
const norm = (m) => ({ role: m.role, content: strip(blocks(m)) });
const textOf = (m) => blocks(m).map((b) => b.text ?? '').join('\n');

const results = [];
const check = (name, fn) => { try { fn(); results.push(`  ✓ ${name}`); } catch (e) { results.push(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; } };

// ── one chat, three turns, then a restart ──
const dataDir = path.join(tmp, 'data');
let engine = engineFor(dataDir);
await engine.start();
const chat = engine.createChat({ cwd: work });
const t1 = await turn(engine, dataDir, chat.chatId, 'Write notes first');
const t2 = await turn(engine, dataDir, chat.chatId, 'Write notes second');
const t3 = await turn(engine, dataDir, chat.chatId, 'Write notes third');
const main1 = t1.requests.filter(isMain), main2 = t2.requests.filter(isMain), main3 = t3.requests.filter(isMain);

check('the first turn has no earlier history, so it keeps Claude Code’s own messages', () => {
  assert(main1.length >= 2, `${main1.length} main calls`);
  for (const b of main1) assert(!JSON.stringify(b.messages).includes(HISTORY_NOTE));
  assert.equal(t1.end.history?.mode, 'raw');
});
check('later turns start with the processed history: the note, then one pair per earlier turn (the final reply, as nothing sorts here)', () => {
  assert(main2.length >= 2, `${main2.length} main calls`);
  const m = main2[0].messages;
  assert(textOf(m[0]).includes(HISTORY_NOTE) && textOf(m[0]).includes('Write notes first'));
  const reply = m.find((x) => x.role === 'assistant');
  // No sorter in this engine: each earlier turn goes as its final reply, without the work log.
  assert(textOf(reply).startsWith(FINAL) && !textOf(reply).includes('Work log:'));
  assert(!JSON.stringify(m).includes('tool_use'), 'no raw tool calls from the earlier turn on the first call');
  assert(textOf(m.at(-1)).includes('Write notes second'));
  assert.deepEqual(t2.end.history, { mode: 'processed', entries: 1, calls: main2.length });
  assert.equal(t3.end.history?.entries, 2);
});
check('Claude Code’s preamble survives: the CLAUDE.md reminders open the history and its environment message follows', () => {
  const raw0 = main1[0].messages[0];
  const reminders = blocks(raw0).filter((b) => b.type === 'text' && b.text.trimStart().startsWith('<system-reminder>'));
  assert(reminders.length && reminders.some((b) => b.text.includes('Always answer politely')), 'Claude Code sent CLAUDE.md as a reminder');
  const first = main2[0].messages[0];
  assert.deepEqual(strip(blocks(first).slice(0, reminders.length)), strip(reminders));
  const envRaw = main1[0].messages.find((x) => x.role === 'system');
  if (envRaw) assert.deepEqual(norm(main2[0].messages[1]), norm(envRaw));
});
check('every main call of a turn gets the same prefix; the turn’s own messages pass through untouched', () => {
  for (const calls of [main2, main3]) {
    const opening = calls[0].messages.length - 1;
    const prefix = strip(calls[0].messages.slice(0, opening));
    for (const b of calls.slice(1)) {
      assert.deepEqual(strip(b.messages.slice(0, opening)), prefix);
      assert(b.messages.slice(opening + 1).some((x) => blocks(x).some((y) => y.type === 'tool_use')), 'the turn’s own tool call is there');
    }
    // The turn's own messages: the later call holds the first call's tail, then what came after.
    assert.deepEqual(norm(calls.at(-1).messages[opening]), norm(calls[0].messages[opening]));
  }
});
check('every processed call is recorded with what it saved', () => {
  const exchanges = readJsonl(path.join(dataDir, 'chats', chat.chatId, 'api.jsonl')).filter((x) => x.rewrite);
  const turn2 = exchanges.filter((x) => x.rewrite.history === 'processed' && x.rewrite.messagesIn > x.rewrite.messagesSent);
  assert(turn2.length >= main2.length + main3.length, 'every processed call is noted with what it saved');
});
check('the next turn’s prefix extends this one’s, so the cached history is reused', () => {
  const p2 = main2[0].messages.length - 1;
  assert.equal(JSON.stringify(strip(main3[0].messages.slice(0, p2))), JSON.stringify(strip(main2[0].messages.slice(0, p2))), 'byte for byte, markers aside');
});
check('cache markers: system prompt and processed history for an hour, the running turn for 5 minutes, at most 4', () => {
  // Which message index starts the turn's own messages in a call (the first call ends with the opening message).
  for (const calls of [main2, main3]) {
    const opening = calls[0].messages.length - 1;
    for (const b of calls) {
      const all = markers(b);
      assert(all.length <= 4, `${all.length} markers`);
      assert.deepEqual(b.messages[opening - 1].content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' });
      const systemTtls = (Array.isArray(b.system) ? b.system : []).filter((x) => x.cache_control).map((x) => x.cache_control.ttl);
      assert(systemTtls.length >= 1 && systemTtls.every((t) => t === '1h'), JSON.stringify(systemTtls));
      const turnMarkers = b.messages.slice(opening).flatMap((m) => blocks(m)).filter((x) => x.cache_control).map((x) => x.cache_control);
      assert(turnMarkers.length >= 1, 'the turn has a marker of its own');
      assert(turnMarkers.every((c) => c.ttl === undefined), JSON.stringify(turnMarkers));
      assert(blocks(b.messages.at(-1)).some((x) => x.cache_control), 'the 5-minute marker is on the newest message');
    }
  }
  for (const b of main1) {
    const systemTtls = (Array.isArray(b.system) ? b.system : []).filter((x) => x.cache_control).map((x) => x.cache_control.ttl);
    assert(systemTtls.length >= 1 && systemTtls.every((t) => t === '1h'), 'the first turn’s system prompt is cached for an hour');
    assert(b.messages.flatMap((m) => blocks(m)).filter((x) => x.cache_control).every((x) => x.cache_control.ttl === undefined), 'the first turn’s own messages: 5 minutes');
  }
});
check('calls that aren’t the main agent’s are not rewritten', () => {
  for (const b of [...t1.requests, ...t2.requests, ...t3.requests].filter((x) => !isMain(x))) assert(!JSON.stringify(b).includes(HISTORY_NOTE));
});

// Restart: Claude Code resumes its session with the raw history; the next turn is still sent processed.
await engine.stop();
engine = engineFor(dataDir);
await engine.start();
const t4 = await turn(engine, dataDir, chat.chatId, 'Write notes fourth');
const main4 = t4.requests.filter(isMain);
check('after a restart, the earlier turns go out byte for byte as before, so turn 3’s cached history is read', () => {
  const p3 = main3[0].messages.length - 1;
  assert.equal(JSON.stringify(strip(main4[0].messages.slice(0, p3))), JSON.stringify(strip(main3[0].messages.slice(0, p3))));
});
check('after a restart the resumed chat still sends processed history', () => {
  assert.equal(t4.end.history?.mode, 'processed');
  assert.equal(t4.end.history?.entries, 3);
  const m = main4[0].messages;
  assert(!JSON.stringify(m.slice(0, -1)).includes('tool_use'));
  assert(textOf(m.find((x) => x.role === 'assistant')).startsWith(FINAL));
});

// The switches: processed history off sends the raw history; 5 minutes leaves Claude Code's markers alone.
settings.processedHistory = false;
const t5 = await turn(engine, dataDir, chat.chatId, 'Write notes fifth');
check('with processed history off, the turn sends Claude Code’s full history, every marker for an hour', () => {
  for (const b of t5.requests.filter(isMain)) assert(markers(b).every((c) => c.ttl === '1h'), JSON.stringify(markers(b)));
  assert.equal(t5.end.history?.mode, 'raw');
  assert.match(t5.end.history?.reason ?? '', /off/);
  const m = t5.requests.filter(isMain)[0].messages;
  assert(!JSON.stringify(m).includes(HISTORY_NOTE));
  assert(JSON.stringify(m).includes('tool_use'), 'earlier tool calls are there');
});
settings.processedHistory = true;
settings.cacheTtl = '5m';
const t6 = await turn(engine, dataDir, chat.chatId, 'Write notes sixth');
check('with the 5-minute cache, no marker asks for an hour', () => {
  assert.equal(t6.end.history?.mode, 'processed');
  for (const b of t6.requests.filter(isMain)) assert(markers(b).every((c) => c.ttl === undefined), JSON.stringify(markers(b)));
});
// The fake API counts 100 + 40 cache read + 5 cache write input tokens for every request.
check('savings: each turn reports its main requests, with the history they kept out estimated from their size', () => {
  assert.equal(t1.end.saving.requests, main1.length);
  assert.equal(t1.end.saving.processedRequests, 0);
  assert.equal(t1.end.saving.withoutTokens, t1.end.saving.sentTokens, 'the first turn has nothing to save');
  assert.equal(t3.end.saving.sentTokens, 145 * main3.length);
  assert.equal(t3.end.saving.processedRequests, main3.length);
  assert(t3.end.saving.withoutTokens > t3.end.saving.sentTokens, JSON.stringify(t3.end.saving));
  assert(t3.end.saving.withoutTokens > t2.end.saving.withoutTokens, 'more history to keep out on the third turn');
  assert.equal(t5.end.saving.withoutTokens, t5.end.saving.sentTokens, 'processed history off saves nothing');
});
check('savings: the chat’s totals add up its turns and outlive the restart', () => {
  const ends = [t1, t2, t3, t4, t5, t6].map((t) => t.end.saving);
  const { byChat, total } = engine.getSavings();
  const mine = byChat[chat.chatId];
  for (const k of ['requests', 'processedRequests', 'sentTokens', 'withoutTokens']) assert.equal(mine[k], ends.reduce((a, s) => a + s[k], 0), k);
  assert.equal(mine.distillTokens, 0, 'nothing distills in this engine');
  assert.deepEqual(total, mine);
});
await engine.stop();

// Recording off: the proxy still runs for processed history, but no traffic is kept.
settings.cacheTtl = '1h';
const quietDir = path.join(tmp, 'quiet');
const quiet = engineFor(quietDir, { captureTraffic: false });
await quiet.start();
const q = quiet.createChat({ cwd: work });
const q1 = await turn(quiet, quietDir, q.chatId, 'Write notes first');
const q2 = await turn(quiet, quietDir, q.chatId, 'Write notes second');
check('with traffic recording off, history is still processed and nothing is recorded', () => {
  assert.equal(q2.end.history?.mode, 'processed');
  assert(textOf(q2.requests.filter(isMain)[0].messages[0]).includes(HISTORY_NOTE));
  assert(!fs.existsSync(path.join(quietDir, 'chats', q.chatId, 'api.jsonl')));
});
check('with traffic recording off, savings are still counted', () => {
  assert.equal(q2.end.saving.processedRequests, q2.end.saving.requests);
  assert.equal(quiet.getSavings().byChat[q.chatId].withoutTokens, q1.end.saving.withoutTokens + q2.end.saving.withoutTokens);
});
await quiet.stop();
mock.close();

console.log(results.join('\n'));
if (process.exitCode) console.log(`Data in ${tmp}`);
else { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.warn(`Couldn't remove ${tmp}: ${e.message}`); } }
