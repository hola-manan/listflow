// Messages sent while a chat is busy queue and go out together when the turn ends; work the agent starts by
// itself (Claude Code carrying on after a background task) gets a turn of its own. The engine with stand-in
// agents the test drives by hand. No API key or network.   VERBOSE=1 for event logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Engine, readJsonl } from '../dist/core/index.js';

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`✓ ${name}`); } catch (e) { results.push(`✗ ${name}\n    ${e.stack?.split('\n').slice(0, 10).join('\n    ')}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-queue-'));
const dataDir = path.join(tmp, 'data');

/**
 * A stand-in agent: a turn runs until the test ends it, and the test can make it work with no message (`say`).
 * `sink` is its newest session's; `sends` every prompt it got.
 */
function scriptedAgent(id, { continuesOnItsOwn }) {
  const agent = { sends: [], sink: null, count: 0 };
  agent.say = (text, subagent = false) => agent.sink.emit({ type: 'assistant.message', messageId: `${id}-${++agent.count}`, model: 'scripted', content: [{ type: 'text', text }], usage: null, subagent, raw: null });
  agent.endTurn = (text = 'Done.', ok = true) => agent.sink.emit({ type: 'turn.end', ok, resultText: text, usage: null, cumulativeCostUsd: 0, durationMs: 1, numTurns: 1, raw: null });
  agent.adapter = {
    id, label: id, capabilities: { captureProxy: false, livePermissions: true, fork: false, continuesOnItsOwn, efforts: ['low'] },
    models: () => [],
    start(opts, sink) {
      agent.sink = sink;
      sink.emit({ type: 'session.started', sessionId: `${id}-session`, model: 'scripted', cwd: opts.cwd, tools: [], slashCommands: [], mcpServers: [], raw: null });
      return {
        send(text) { agent.sends.push(text); },
        interrupt: async () => agent.endTurn('Stopped.', false), setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close() {},
      };
    },
  };
  return agent;
}
const claude = scriptedAgent('claude', { continuesOnItsOwn: true });
const other = scriptedAgent('other', { continuesOnItsOwn: false });
const { sends, say, endTurn } = claude;

/**
 * Opens the race windows: `holds.turnEnd` keeps a turn's end from finishing (processors run before the queue goes
 * out), `holds.prompt` keeps a starting turn in send() (processors' onPrompt) until released.
 */
const holds = { turnEnd: null, prompt: null };
const holder = { name: 'holder', onTurnEnd: () => holds.turnEnd?.promise, onPrompt: async () => { await holds.prompt?.promise; } };
const hold = (which) => { let release; holds[which] = { promise: new Promise((r) => { release = r; }) }; return () => { holds[which] = null; release(); }; };

const engine = new Engine({ dataDir }, [holder], [claude.adapter, other.adapter]);
const seen = [];
engine.on('*', (e) => { seen.push(e); if (process.env.VERBOSE) console.log(e.chatId.slice(0, 6), e.type, e.type === 'status' ? e.state : ''); });
const eventsOf = (chatId, type) => seen.filter((e) => e.chatId === chatId && (!type || e.type === type));
const waitFor = async (isDone, what, ms = 5_000) => {
  for (const startedAt = Date.now(); !isDone(); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() - startedAt > ms) throw new Error(`timed out waiting for ${what}`);
  }
};
const settle = () => new Promise((r) => setTimeout(r, 40));
const lastStatus = (chatId) => eventsOf(chatId, 'status').at(-1)?.state;
const isIdle = (chatId) => eventsOf(chatId, 'status').at(-1)?.state === 'idle';
const lastQueue = (chatId) => eventsOf(chatId, 'queue.updated').at(-1)?.queued ?? [];
const finish = async (chatId) => { endTurn(); await waitFor(() => isIdle(chatId), 'idle'); };
await engine.start();

const chat = engine.createChat({ cwd: tmp, permissionMode: 'bypassPermissions' }).chatId;

await check('a message sent while a turn runs is queued, not refused, and isn’t passed to the agent', async () => {
  assert.ok('turnId' in (await engine.send(chat, 'Fix the bug')));
  const second = await engine.send(chat, 'also add a test');
  const third = await engine.send(chat, 'and update the README');
  assert.ok('queuedId' in second && 'queuedId' in third);
  assert.deepEqual(sends, ['Fix the bug']);
  assert.deepEqual(lastQueue(chat).map((q) => q.text), ['also add a test', 'and update the README']);
});

await check('reopening the chat shows the running turn and the queue', () => {
  const { status, queued } = engine.openChat(chat);
  assert.equal(status, 'running');
  assert.equal(queued.length, 2);
});

await check('when the turn ends, the queued messages go out together as the next turn, with no idle in between', async () => {
  const before = eventsOf(chat).length;
  endTurn();
  await waitFor(() => sends.length === 2, 'the queued turn');
  assert.equal(sends[1], 'also add a test\n\nand update the README');
  const between = eventsOf(chat).slice(before);
  assert.ok(!between.some((e) => e.type === 'status' && e.state === 'idle'), 'never idle between the turns');
  assert.equal(between.filter((e) => e.type === 'turn.start').at(-1).originalText, 'also add a test\n\nand update the README');
  assert.deepEqual(lastQueue(chat), []);
  await finish(chat);
});

await check('the queue isn’t saved with the chat’s events (it doesn’t outlive the app)', () => {
  const saved = readJsonl(path.join(dataDir, 'chats', chat, 'events.jsonl'));
  assert.ok(saved.length > 0);
  assert.ok(!saved.some((e) => e.type === 'queue.updated'));
});

await check('a queued message can be taken back before it goes out', async () => {
  await engine.send(chat, 'Run the tests');
  const { queuedId } = await engine.send(chat, 'never mind this');
  engine.cancelQueued(chat, queuedId);
  assert.deepEqual(lastQueue(chat), []);
  const count = sends.length;
  await finish(chat);
  assert.equal(sends.length, count);
});

await check('a message sent while the queue is going out waits for the next turn, in order', async () => {
  await engine.send(chat, 'Build it');
  await engine.send(chat, 'first');
  const release = hold('prompt');
  endTurn();
  await settle();
  assert.ok('queuedId' in (await engine.send(chat, 'second')), 'queues while the queue is going out');
  assert.deepEqual(lastQueue(chat).map((q) => q.text), ['first', 'second'], 'the first one leaves only when its turn starts');
  release();
  await waitFor(() => sends.at(-1) === 'first', 'the first queued turn');
  assert.deepEqual(lastQueue(chat).map((q) => q.text), ['second']);
  endTurn();
  await waitFor(() => sends.at(-1) === 'second', 'the second queued turn');
  await finish(chat);
});

await check('a message taken back while the queued turn gets ready stays out of it', async () => {
  await engine.send(chat, 'Lint it');
  await engine.send(chat, 'keep this');
  const { queuedId } = await engine.send(chat, 'drop this');
  const release = hold('prompt');
  endTurn();
  await settle();
  engine.cancelQueued(chat, queuedId);
  release();
  await waitFor(() => sends.at(-1) === 'keep this', 'the queued turn without the removed message');
  assert.deepEqual(lastQueue(chat), []);
  await finish(chat);
});

await check('a subagent still reporting while the chat is idle doesn’t start a turn', async () => {
  const turns = eventsOf(chat, 'turn.start').length;
  say('Reviewer: looking at line 40', true);
  await settle();
  assert.equal(eventsOf(chat, 'turn.start').length, turns);
  assert.ok(isIdle(chat));
});

await check('the agent carrying on by itself gets a turn of its own, and a message sent meanwhile queues', async () => {
  say('The review is back; fixing what it found.');
  const start = eventsOf(chat, 'turn.start').at(-1);
  assert.equal(start.startedBy, 'agent');
  assert.equal(start.originalText, '');
  assert.match(start.text, /No message from the user/);
  assert.equal(eventsOf(chat, 'status').at(-1).state, 'running');
  const count = sends.length;
  assert.ok('queuedId' in (await engine.send(chat, 'well keep the quit option')));
  assert.equal(sends.length, count, 'not passed to the agent mid-work');
  endTurn('Fixed what the review found.');
  await waitFor(() => sends.length === count + 1, 'the queued turn');
  assert.equal(sends.at(-1), 'well keep the quit option');
  assert.ok(eventsOf(chat, 'reply.structured').some((e) => e.reply.turnId === start.turnId), 'the agent’s own turn has a reply');
  await finish(chat);
});

await check('the agent starting work while the queue waits keeps the queued messages separate, in order, for after it', async () => {
  await engine.send(chat, 'Deploy');
  await engine.send(chat, 'A');
  await engine.send(chat, 'B');
  const release = hold('turnEnd');
  endTurn();
  await settle();
  say('A background check finished; looking at it.');
  assert.equal(eventsOf(chat, 'turn.start').at(-1).startedBy, 'agent');
  await engine.send(chat, 'C');
  const count = sends.length;
  release();
  await settle();
  assert.equal(sends.length, count, 'nothing goes out mid-work');
  assert.deepEqual(lastQueue(chat).map((q) => q.text), ['A', 'B', 'C']);
  endTurn();
  await waitFor(() => sends.length === count + 1, 'the queued turn');
  assert.equal(sends.at(-1), 'A\n\nB\n\nC');
  await finish(chat);
});

await check('Stop ends the running turn, and the queued message still goes out', async () => {
  await engine.send(chat, 'Refactor everything');
  await engine.send(chat, 'actually, just the parser');
  await engine.interrupt(chat);
  await waitFor(() => sends.at(-1) === 'actually, just the parser', 'the queued turn after Stop');
  await finish(chat);
});

await check('a retry never queues: it says the chat is busy', async () => {
  await engine.send(chat, 'One more thing');
  await assert.rejects(engine.send(chat, 'retry', [], { retryOf: 'x' }), /still replying/);
  await finish(chat);
});

await check('deleting a chat while its queue waits doesn’t bring the chat back', async () => {
  const doomed = engine.createChat({ cwd: tmp, permissionMode: 'bypassPermissions' }).chatId;
  await engine.send(doomed, 'Start');
  await engine.send(doomed, 'queued');
  const release = hold('turnEnd');
  endTurn();
  await settle();
  engine.deleteChat(doomed);
  release();
  await settle();
  assert.ok(!fs.existsSync(path.join(dataDir, 'chats', doomed)), 'no folder');
  assert.equal(sends.at(-1), 'Start');
});

await check('an agent that can’t carry on by itself never gets a turn from stray events', async () => {
  const plain = engine.createChat({ cwd: tmp, agent: 'other', permissionMode: 'bypassPermissions' }).chatId;
  await engine.send(plain, 'Hello');
  other.endTurn();
  await waitFor(() => isIdle(plain), 'idle');
  other.say('a late line');
  await settle();
  assert.equal(eventsOf(plain, 'turn.start').length, 1);
});

await check('a session closed by a switch can’t start a turn, even after switching back', async () => {
  const switched = engine.createChat({ cwd: tmp, permissionMode: 'bypassPermissions' }).chatId;
  await engine.send(switched, 'Hi');
  const oldSession = claude.sink;
  endTurn();
  await waitFor(() => isIdle(switched), 'idle');
  engine.setAgent(switched, 'other');
  engine.setAgent(switched, 'claude');
  const turns = eventsOf(switched, 'turn.start').length;
  oldSession.emit({ type: 'assistant.message', messageId: 'late', model: 'scripted', content: [{ type: 'text', text: 'late line' }], usage: null, subagent: false, raw: null });
  await settle();
  assert.equal(eventsOf(switched, 'turn.start').length, turns);
});

await check('the agent’s process dying mid-turn ends the turn as failed, sends the queue, and the next message starts it again', async () => {
  const dying = engine.createChat({ cwd: tmp, permissionMode: 'bypassPermissions' }).chatId;
  await engine.send(dying, 'Long job');
  await engine.send(dying, 'then this');
  const deadSession = claude.sink;
  deadSession.emit({ type: 'error', message: 'Claude Code stopped unexpectedly.', where: 'claude', isFatal: true });
  await waitFor(() => eventsOf(dying, 'turn.end').length === 1, 'the turn to end');
  assert.equal(eventsOf(dying, 'turn.end')[0].ok, false);
  // The queued message goes out on a new process (the dead one's sink is replaced).
  await waitFor(() => claude.sink !== deadSession && sends.at(-1) === 'then this', 'the queued message on a new session');
  assert.equal(lastStatus(dying), 'running');
  endTurn();
  await waitFor(() => isIdle(dying), 'idle');
});

await check('a chat is unused while it has no message and its first title; a renamed or used chat is not', async () => {
  const fresh = engine.createChat({ cwd: tmp }).chatId;
  assert.equal(engine.isUnusedChat(fresh), true);
  const renamed = engine.createChat({ cwd: tmp }).chatId;
  engine.renameChat(renamed, 'Plans');
  assert.equal(engine.isUnusedChat(renamed), false);
  assert.equal(engine.isUnusedChat(chat), false, 'a chat with messages');
  assert.equal(engine.isWaitingForUser(fresh), false);
});

await check('a first message still being sent counts as work under way, though the chat has no turn yet', async () => {
  const starting = engine.createChat({ cwd: tmp, permissionMode: 'bypassPermissions' }).chatId;
  assert.equal(engine.hasWorkUnderWay(starting), false);
  const release = hold('prompt');
  const sent = engine.send(starting, 'First message');
  await settle();
  assert.equal(eventsOf(starting, 'turn.start').length, 0, 'the turn already started: the test missed the window');
  assert.equal(engine.hasWorkUnderWay(starting), true);
  assert.equal(engine.isUnusedChat(starting), true, 'no turn yet, so only the work under way keeps it from being dropped');
  release();
  await sent;
  endTurn();
  await waitFor(() => isIdle(starting), 'idle');
  assert.equal(engine.hasWorkUnderWay(starting), false);
});

// Last: Side Ask starts a session of its own on the same stand-in, which takes over its `sink`.
await check('Side Ask doesn’t queue: a second question while one runs is refused', async () => {
  await engine.sideAsk(chat, 'Is this safe?');
  await assert.rejects(engine.sideAsk(chat, 'And this?'), /still replying/);
});

await engine.stop();
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
console.log(results.join('\n'));
if (results.some((r) => r.startsWith('✗'))) process.exit(1);
