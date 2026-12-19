// Regression tests for the core defects found in the project audit: the store, the capture proxy, deleting chats,
// the engine's session races. Stand-in agents and local servers only: no model, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Engine, filesFromToolCalls } from '../dist/core/index.js';
import { Store } from '../dist/core/store.js';
import { startCaptureProxy } from '../dist/core/proxy.js';
import { unsortedTurns } from '../dist/core/stored-turns.js';
import { parseSortReply } from '../dist/categorize/parse.js';
import { limitFromAssistant } from '../dist/adapters/claude-limits.js';
import { redactSecrets } from '../dist/core/redact.js';
import { autoApproveReads } from '../dist/processors/examples.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-auditcore-'));
let n = 0;
const fresh = () => path.join(tmp, `d${++n}`);
const tests = {};
const test = (name, fn) => { tests[name] = fn; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (isDone, what, ms = 5000) => {
  for (const t = Date.now(); !isDone(); await wait(10)) if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`);
};
const info = (chatId, extra = {}) => ({ chatId, title: 't', cwd: tmp, agent: 'a', kind: 'chat', createdAt: 'x', updatedAt: 'y', permissionMode: 'default', ...extra });

// ── store ──
test('an unreadable chat list is kept aside, and one chat saved after it does not erase the file silently', () => {
  const dir = fresh(); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'chats.json'), '{"a": {"chatId":"a"}, "b": {"cha');
  const store = new Store(dir);
  store.saveChat(info('new'));
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('chats.json.bad-')), 'no copy of the unreadable list');
});
test('a record after a torn line is not lost', () => {
  const dir = fresh(); const store = new Store(dir);
  store.logEvent({ type: 'status', state: 'idle', chatId: 'c', seq: 1, at: 'x' });
  fs.appendFileSync(path.join(dir, 'chats', 'c', 'events.jsonl'), '{"type":"status","sta');
  const again = new Store(dir); // a restart
  again.logEvent({ type: 'status', state: 'running', chatId: 'c', seq: 2, at: 'x' });
  assert.deepEqual(again.readEvents('c').map((e) => e.seq), [1, 2]);
});
test('api exchanges are logged once (api.jsonl), not again in events.jsonl', () => {
  const store = new Store(fresh());
  store.logEvent({ type: 'api.exchange', exchange: { id: 'x' }, chatId: 'c', seq: 1, at: 'x' });
  assert.equal(store.readEvents('c').length, 0);
});

// ── structure ──
test('a file in a sibling folder with the same prefix is not under cwd', () => {
  const [a, b] = filesFromToolCalls([{ name: 'Write', input: { file_path: '/repo/app-server/index.ts', content: 'x' } }, { name: 'Write', input: { file_path: '/repo/app/src/a.ts', content: 'x' } }], '/repo/app');
  assert.equal(a.path, '/repo/app-server/index.ts');
  assert.equal(b.path, 'src/a.ts');
});

// ── stored turns ──
test('a turn cut off by a limit, or run again elsewhere, is not offered for sorting', () => {
  const reply = (turnId) => ({ type: 'reply.structured', reply: { turnId, isSorted: false, items: [] } });
  const start = (turnId, extra = {}) => ({ type: 'turn.start', turnId, text: 'q', originalText: 'q', attachments: [], ...extra });
  const end = (turnId) => ({ type: 'turn.end', turnId, ok: true, resultText: 'r', usage: null });
  const events = [
    start('limited'), { type: 'agent.limit', kind: 'usage' }, reply('limited'), end('limited'),
    start('retry', { retryOf: 'limited' }), reply('retry'), end('retry'),
    start('plain'), reply('plain'), end('plain'),
  ];
  assert.deepEqual(unsortedTurns(events).map((t) => t.summary.turnId), ['retry', 'plain']);
});

// ── proxy ──
test('the proxy stops the upstream request when the client goes away, and records nothing for it', async () => {
  let sent = 0; let upstreamClosed = false;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const t = setInterval(() => { res.write(`data: ${++sent}\n\n`); }, 20);
    res.on('close', () => { clearInterval(t); upstreamClosed = true; });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const exchanges = [];
  const proxy = await startCaptureProxy(`http://127.0.0.1:${upstream.address().port}`, (ex) => exchanges.push(ex));
  const ctrl = new AbortController();
  const res = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', body: '{}', signal: ctrl.signal });
  await res.body.getReader().read();
  ctrl.abort();
  await waitFor(() => upstreamClosed, 'the upstream to be cut');
  const at = sent; await wait(150);
  assert.ok(sent - at <= 1, `upstream kept streaming (${sent - at} more)`);
  assert.equal(exchanges.length, 0);
  await proxy.close(); upstream.close();
});
test('the proxy ends the client when the upstream resets mid-stream', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\n\n');
    setTimeout(() => req.socket.destroy(), 50);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = await startCaptureProxy(`http://127.0.0.1:${upstream.address().port}`, () => {});
  const res = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', body: '{}' });
  const outcome = await Promise.race([res.text().then(() => 'ended', () => 'errored'), wait(4000).then(() => 'hung')]);
  assert.notEqual(outcome, 'hung');
  await proxy.close(); upstream.close();
});

// ── engine ──
function agent(id) {
  const a = { id, starts: 0, closes: 0, sends: [], sink: null };
  a.adapter = {
    id, label: id, capabilities: { captureProxy: false, livePermissions: true, fork: false, continuesOnItsOwn: false, efforts: ['low'] }, models: () => [],
    start(opts, sink) {
      a.starts++; a.sink = sink;
      return { send: (t, images) => a.sends.push({ t, images }), interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close: () => { a.closes++; } };
    },
  };
  return a;
}
test('deleting a chat deletes its Side Ask chats and their copies of it', async () => {
  const a = agent('claude'); const dir = fresh();
  const engine = new Engine({ dataDir: dir }, [], [a.adapter]); await engine.start();
  const main = engine.createChat({ cwd: tmp });
  const side = engine.createChat({ cwd: tmp }); // stands in for a side chat: mark it as one
  const store = engine.getStore();
  store.saveChat({ ...store.getChat(side.chatId), kind: 'side', parentChatId: main.chatId });
  engine.deleteChat(main.chatId);
  assert.equal(store.getChat(side.chatId), undefined);
  assert.ok(!fs.existsSync(path.join(dir, 'chats', side.chatId)));
  await engine.stop();
});
test('a session that died is closed, so its enterprise record ends', async () => {
  const a = agent('claude'); const engine = new Engine({ dataDir: fresh() }, [], [a.adapter]); await engine.start();
  const c = engine.createChat({ cwd: tmp });
  await engine.send(c.chatId, 'hi');
  a.sink.emit({ type: 'error', message: 'crashed', isFatal: true });
  await waitFor(() => a.closes === 1, 'the dead session to be closed');
  await engine.stop();
});
test('a failed agent start is not cached: the next message tries again', async () => {
  const a = agent('claude'); let fail = true;
  const real = a.adapter.start; a.adapter.start = (o, s) => { if (fail) { fail = false; throw new Error('no agent'); } return real(o, s); };
  const engine = new Engine({ dataDir: fresh() }, [], [a.adapter]); await engine.start();
  const c = engine.createChat({ cwd: tmp });
  await assert.rejects(engine.send(c.chatId, 'one'), /no agent/);
  await engine.send(c.chatId, 'two');
  assert.equal(a.sends.length, 1);
  await engine.stop();
});
test('a chat cannot change agent while a message is being sent', async () => {
  const a = agent('claude'); const b = agent('other');
  const hold = { release: null, p: null }; hold.p = new Promise((r) => { hold.release = r; });
  const slow = { name: 'slow', onPrompt: async () => { await hold.p; } };
  const engine = new Engine({ dataDir: fresh() }, [slow], [a.adapter, b.adapter]); await engine.start();
  const c = engine.createChat({ cwd: tmp });
  const sending = engine.send(c.chatId, 'hi');
  await wait(30);
  assert.throws(() => engine.setAgent(c.chatId, 'other'));
  hold.release(); await sending;
  await engine.stop();
});

// ── redaction ──
test('more key shapes are masked, and ordinary text is left alone', () => {
  const secrets = [
    'sk-abcdefghijklmnopqrstuvwxyz', 'AKIAABCDEFGHIJKLMNOP', 'ghp_' + 'a'.repeat(36), 'github_pat_' + 'A1'.repeat(20),
    'AIza' + 'b'.repeat(35), 'xoxb-1234567890-abcdefghij', '-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----',
  ];
  for (const secret of secrets) assert.equal(redactSecrets(`key: ${secret} done`), 'key: [REDACTED] done', secret);
  assert.equal(redactSecrets('a skeleton task-list github_issue_42 ghost'), 'a skeleton task-list github_issue_42 ghost');
});

// ── adapters and categorize ──
const ctx = { transcript: 'We fixed the bug in parser.', files: [], openItemRefs: new Map(), fallbackSummary: 'fb' };
const sortJson = '{"summary":"We fixed the bug in parser.","items":[{"category":"built","title":"Fixed parser","importance":3}]}';
test('the sorter answer is read when text with braces comes before or after the JSON', () => {
  for (const answer of [
    '```json\n' + sortJson + '\n```\nNote: I skipped the `{}` placeholder.',
    'I read {outDir}/x.md first.\n' + sortJson,
    sortJson + ' {done}',
    '{"note": "a } brace in a string"} ' + sortJson.replace('{', '{"x":"}",'),
  ]) {
    const r = parseSortReply(answer, ctx);
    assert.equal(r.items.length, 1, answer);
  }
  assert.throws(() => parseSortReply('no json here', ctx), /did not answer with JSON/);
  assert.throws(() => parseSortReply('{"items": [', ctx), /could not be read/);
});
test('Claude writing "You\'ve hit your…" in an answer is not a usage limit; Claude Code\'s own notice is', () => {
  const text = [{ type: 'text', text: "You've hit your API's rate limit because the retry loop has no backoff." }];
  assert.equal(limitFromAssistant({ message: { content: text, model: 'claude-sonnet-4' } }), null);
  assert.equal(limitFromAssistant({ message: { content: [{ type: 'text', text: "You've hit your limit · resets 5pm" }], model: '<synthetic>' } })?.kind, 'usage');
});
test('auto-approve reads only inside the chat folder', () => {
  const ctxOf = { chat: { cwd: '/work/app' } };
  const decide = (toolName, input) => autoApproveReads.onToolRequest({ toolName, input }, ctxOf);
  assert.equal(decide('Read', { file_path: '/work/app/src/a.ts' }), 'allow');
  assert.equal(decide('Read', { file_path: 'src/a.ts' }), 'allow');
  assert.equal(decide('Grep', { pattern: 'x' }), 'allow');
  assert.equal(decide('Read', { file_path: '/home/me/.ssh/id_rsa' }), undefined);
  assert.equal(decide('Read', { file_path: '/work/app-server/x' }), undefined);
  assert.equal(decide('Read', { file_path: '../secret' }), undefined);
  assert.equal(decide('Read', { file_path: '~/.aws/credentials' }), undefined);
  assert.equal(decide('Bash', { command: 'ls' }), undefined);
});
test('a plan approval the policy refuses is denied, and the chat keeps its mode', async () => {
  const a = agent('claude');
  const real = a.adapter.start;
  a.adapter.start = (o, s) => ({ ...real(o, s), setPermissionMode: async () => { throw new Error('Permission level ask is turned off'); } });
  const engine = new Engine({ dataDir: fresh() }, [], [a.adapter]); await engine.start();
  const c = engine.createChat({ cwd: tmp, permissionMode: 'plan' });
  await engine.send(c.chatId, 'plan it');
  let verdict;
  const asking = a.sink.askPermission({ toolName: 'ExitPlanMode', input: {}, signal: new AbortController().signal }).then((r) => { verdict = r; });
  await waitFor(() => engine.isWaitingForUser(c.chatId), 'the plan card');
  const id = engine.getStore().readEvents(c.chatId).find((e) => e.type === 'permission.request').requestId;
  engine.respondPermission(c.chatId, id, 'allow');
  await asking;
  assert.equal(verdict.decision, 'deny');
  assert.equal(engine.getStore().getChat(c.chatId).permissionMode, 'plan');
  await engine.stop();
});

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { failed++; console.log('  ✗', name, '-', err.stack?.split('\n').slice(0, 4).join(' | ')); }
}
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) process.exit(1);
console.log(`audit-core: all ${Object.keys(tests).length} passed`);
