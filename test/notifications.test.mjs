// Chat notifications (src/host/notifications.ts): which engine events notify, once each. The engine with a stand-in
// agent; no API key or network.   VERBOSE=1 for event logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Engine } from '../dist/core/index.js';
import { ChatNotifier, oneLine } from '../dist/host/notifications.js';

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`✓ ${name}`); } catch (e) { results.push(`✗ ${name}\n    ${e.stack?.split('\n').slice(0, 10).join('\n    ')}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-notify-'));

/** A stand-in agent: each session's turn runs until the test ends it. Side Ask's session is the read-only one. */
const sinks = { main: null, side: null };
let count = 0;
const turnEnd = (sink, text = 'Done.', ok = true) => sink.emit({ type: 'turn.end', ok, resultText: text, usage: null, cumulativeCostUsd: 0, durationMs: 1, numTurns: 1, raw: null });
const adapter = {
  id: 'claude', label: 'Claude', capabilities: { captureProxy: false, livePermissions: true, fork: false, continuesOnItsOwn: true, efforts: ['low'] },
  models: () => [],
  start(opts, sink) {
    if (opts.readOnly) sinks.side = sink; else sinks.main = sink;
    sink.emit({ type: 'session.started', sessionId: `session-${++count}`, model: 'scripted', cwd: opts.cwd, tools: [], slashCommands: [], mcpServers: [], raw: null });
    return {
      send() {},
      interrupt: async () => turnEnd(sink, 'Request interrupted by user', false),
      setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close() {},
    };
  },
};

const engine = new Engine({ dataDir: path.join(tmp, 'data') }, [], [adapter]);
const notices = [];
let isEnabled = true;
const notifier = new ChatNotifier({
  isEnabled: () => isEnabled,
  chatOf: (chatId) => engine.getStore().getChat(chatId),
  notify: (n) => notices.push(n),
});
engine.on('*', (e) => {
  if (process.env.VERBOSE) console.log(e.chatId.slice(0, 6), e.type, e.type === 'status' ? e.state : '');
  notifier.onEvent(e);
});
const settle = () => new Promise((r) => setTimeout(r, 40));
await engine.start();

const newChat = async (first) => {
  const chatId = engine.createChat({ cwd: tmp, permissionMode: 'default' }).chatId;
  await engine.send(chatId, first);
  return chatId;
};
const take = () => notices.splice(0);

await check('a finished turn notifies once, with the reply’s first line', async () => {
  const chat = await newChat('Add a README');
  await settle();
  assert.deepEqual(take(), []);
  turnEnd(sinks.main, '## Added the README\n\nIt covers setup.');
  await settle();
  const got = take();
  assert.equal(got.length, 1);
  assert.equal(got[0].kind, 'done');
  assert.equal(got[0].chatId, chat);
  assert.equal(got[0].body, 'Added the README');
  assert.equal(got[0].title, engine.getStore().getChat(chat).title);
});

await check('a failed turn notifies as failed', async () => {
  const chat = await newChat('Deploy it');
  turnEnd(sinks.main, 'API Error: 500', false);
  await settle();
  assert.deepEqual(take().map((n) => [n.chatId, n.kind, n.body]), [[chat, 'failed', 'API Error: 500']]);
});

await check('a turn the user stopped says nothing', async () => {
  const chat = await newChat('Refactor everything');
  notifier.userStopped(chat);
  await engine.interrupt(chat);
  await settle();
  assert.deepEqual(take(), []);
  // The next turn is not affected by the earlier Stop.
  await engine.send(chat, 'Just the parser then');
  turnEnd(sinks.main, 'Refactored the parser.');
  await settle();
  assert.deepEqual(take().map((n) => n.kind), ['done']);
});

await check('a permission request, a question and a plan each notify once, at once', async () => {
  const chat = await newChat('Clean up');
  const ac = new AbortController();
  const asked = [
    sinks.main.askPermission({ toolName: 'Bash', input: { command: 'rm -rf build' }, title: 'Claude wants to run rm -rf build', signal: ac.signal }),
    sinks.main.askPermission({ toolName: 'AskUserQuestion', input: { questions: [{ question: 'Which folder?' }] }, signal: ac.signal }),
    sinks.main.askPermission({ toolName: 'ExitPlanMode', input: { plan: 'x' }, signal: ac.signal }),
  ];
  await settle();
  // In any order: a tool's permission goes past the processors first, a question or a plan doesn't.
  assert.deepEqual(take().map((n) => [n.chatId, n.kind, n.body]).sort(), [
    [chat, 'needsYou', 'A plan is ready for your approval.'],
    [chat, 'needsYou', 'Asks: Which folder?'],
    [chat, 'needsYou', 'Claude wants to run rm -rf build'],
  ]);
  ac.abort();
  await Promise.all(asked);
  turnEnd(sinks.main, 'Cleaned up.');
  await settle();
  assert.deepEqual(take().map((n) => n.kind), ['done']);
});

await check('messages queued behind a turn: one notice, when the last one is done', async () => {
  const chat = await newChat('Step one');
  await engine.send(chat, 'Step two');
  turnEnd(sinks.main, 'One done.');
  await settle();
  assert.deepEqual(take(), [], 'the queued message went straight out');
  turnEnd(sinks.main, 'Two done.');
  await settle();
  assert.deepEqual(take().map((n) => [n.kind, n.body]), [['done', 'Two done.']]);
});

await check('the agent dying with a message queued: one notice, when the queued turn ends', async () => {
  const chat = await newChat('Step one');
  await engine.send(chat, 'Step two');
  const dying = sinks.main;
  // The process is gone: its turn ends as failed, the queue goes out and starts a new session.
  dying.emit({ type: 'error', message: 'The agent process exited', isFatal: true });
  await settle();
  assert.notEqual(sinks.main, dying, 'the queued message started a new session');
  assert.deepEqual(take(), [], 'nothing while the queued message runs');
  turnEnd(sinks.main, 'Two done.');
  await settle();
  assert.deepEqual(take().map((n) => [n.kind, n.body]), [['done', 'Two done.']]);
});

await check('work the agent starts by itself notifies when it ends', async () => {
  const chat = await newChat('Start the build in the background');
  turnEnd(sinks.main, 'Started it.');
  await settle();
  take();
  sinks.main.emit({ type: 'assistant.message', messageId: 'bg', model: 'scripted', content: [{ type: 'text', text: 'The build finished.' }], usage: null, subagent: false, raw: null });
  turnEnd(sinks.main, 'The build finished.');
  await settle();
  assert.deepEqual(take().map((n) => [n.chatId, n.kind, n.body]), [[chat, 'done', 'The build finished.']]);
});

await check('Side Ask never notifies', async () => {
  const chat = await newChat('Main work');
  turnEnd(sinks.main);
  await settle();
  take();
  await engine.sideAsk(chat, 'What does this do?');
  await settle();
  turnEnd(sinks.side, 'It parses.');
  await settle();
  assert.deepEqual(take(), []);
});

await check('with notifications off, nothing is sent', async () => {
  isEnabled = false;
  try {
    await newChat('Quietly');
    turnEnd(sinks.main, 'Done quietly.');
    await settle();
    assert.deepEqual(take(), []);
  } finally { isEnabled = true; }
});

await check('a queued message that couldn’t go out notifies as failed', async () => {
  const chat = engine.createChat({ cwd: tmp, permissionMode: 'default' }).chatId;
  notifier.onEvent({ type: 'error', chatId: chat, message: 'Your queued message couldn’t be sent (offline). It’s still queued.', where: 'queue', seq: 0, at: '', sessionId: null });
  notifier.onEvent({ type: 'status', chatId: chat, state: 'idle', seq: 0, at: '', sessionId: null });
  assert.deepEqual(take().map((n) => n.kind), ['failed']);
});

await check('a turn retried on another agent after a limit isn’t a failure', () => {
  const chat = engine.createChat({ cwd: tmp, permissionMode: 'default' }).chatId;
  const ev = (e) => notifier.onEvent({ chatId: chat, seq: 0, at: '', sessionId: null, ...e });
  ev({ type: 'turn.start', turnId: 't1', text: 'x', originalText: 'x', attachments: [] });
  ev({ type: 'turn.end', turnId: 't1', ok: false, resultText: 'Usage limit reached', usage: {}, costUsd: 0, durationMs: 1, numTurns: 1, files: [], raw: null });
  ev({ type: 'agent.switched', from: 'claude', to: 'antigravity', reason: 'limit', permissionMode: 'default', isRetrying: true });
  ev({ type: 'turn.start', turnId: 't2', text: 'x', originalText: 'x', attachments: [], retryOf: 't1' });
  assert.deepEqual(take(), []);
  ev({ type: 'turn.end', turnId: 't2', ok: true, resultText: 'Done on Antigravity.', usage: {}, costUsd: 0, durationMs: 1, numTurns: 1, files: [], raw: null });
  ev({ type: 'status', state: 'idle' });
  assert.deepEqual(take().map((n) => [n.kind, n.body]), [['done', 'Done on Antigravity.']]);
});

await check('oneLine: first non-empty line, Markdown marks dropped, cut to length', () => {
  assert.equal(oneLine('\n\n- **Fixed** the `parser`\nmore'), 'Fixed the parser');
  assert.equal(oneLine('Fixed `test_utils.py` and __init__'), 'Fixed test_utils.py and __init__');
  assert.equal(oneLine('x'.repeat(200)).length, 140);
  assert.ok(oneLine('x'.repeat(200)).endsWith('…'));
});

await engine.stop();
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.warn(`Couldn't remove ${tmp}: ${e.message}`); }
for (const r of results) console.log(r);
const failed = results.filter((r) => r.startsWith('✗')).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
