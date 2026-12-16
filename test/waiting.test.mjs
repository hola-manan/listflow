// A message that waits for the chat's earlier replies to be sorted (processed history): the 'waiting' status, Stop,
// and work the agent starts by itself meanwhile. The engine with a stand-in agent and a sorter the test releases by
// hand. No API key or network.   VERBOSE=1 for event logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Engine } from '../dist/core/index.js';

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`✓ ${name}`); } catch (e) { results.push(`✗ ${name}\n    ${e.stack?.split('\n').slice(0, 10).join('\n    ')}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-waiting-'));

/** A stand-in Claude: it takes the capture proxy (so processed history is on), and a turn runs until the test ends it. */
const agent = { sends: [], sink: null, count: 0 };
const say = (text) => agent.sink.emit({ type: 'assistant.message', messageId: `m-${++agent.count}`, model: 'scripted', content: [{ type: 'text', text }], usage: null, subagent: false, raw: null });
const endTurn = (text = 'Done.', ok = true) => agent.sink.emit({ type: 'turn.end', ok, resultText: text, usage: null, cumulativeCostUsd: 0, durationMs: 1, numTurns: 1, raw: null });
const adapter = {
  id: 'claude', label: 'Claude', capabilities: { captureProxy: true, livePermissions: true, fork: false, continuesOnItsOwn: true, efforts: ['low'] },
  models: () => [],
  start(opts, sink) {
    agent.sink = sink;
    sink.emit({ type: 'session.started', sessionId: 'claude-session', model: 'scripted', cwd: opts.cwd, tools: [], slashCommands: [], mcpServers: [], raw: null });
    return {
      send(text) { agent.sends.push(text); },
      interrupt: async () => endTurn('Stopped.', false), setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close() {},
    };
  },
};

/** Sorts wait until the test releases them; with `isSortingHeld` off they finish at once. */
let isSortingHeld = true;
const heldSorts = [];
const sorted = { summary: 'Sorted.', items: [], isSorted: true };
const sorter = {
  name: 'sorter',
  refine: () => (isSortingHeld ? new Promise((resolve) => heldSorts.push(() => resolve(sorted))) : Promise.resolve(sorted)),
};
const releaseSorts = () => { isSortingHeld = false; for (const release of heldSorts.splice(0)) release(); };

const engine = new Engine({ dataDir: path.join(tmp, 'data'), historySortWaitMs: 20_000 }, [sorter], [adapter]);
const seen = [];
engine.on('*', (e) => { seen.push(e); if (process.env.VERBOSE) console.log(e.chatId.slice(0, 6), e.type, e.type === 'status' ? e.state : ''); });
const eventsOf = (chatId, type) => seen.filter((e) => e.chatId === chatId && (!type || e.type === type));
const lastStatus = (chatId) => eventsOf(chatId, 'status').at(-1)?.state;
const lastQueue = (chatId) => eventsOf(chatId, 'queue.updated').at(-1)?.queued ?? [];
const waitFor = async (isDone, what, ms = 5_000) => {
  for (const startedAt = Date.now(); !isDone(); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() - startedAt > ms) throw new Error(`timed out waiting for ${what}`);
  }
};
const settle = () => new Promise((r) => setTimeout(r, 40));
await engine.start();

/** A chat whose first reply is being sorted (held), with a second message waiting for it. */
async function chatWithWaitingMessage(text) {
  isSortingHeld = true;
  const chat = engine.createChat({ cwd: tmp, permissionMode: 'bypassPermissions' }).chatId;
  await engine.send(chat, 'Fix the bug');
  endTurn();
  await waitFor(() => heldSorts.length > 0, 'the first reply to be sorting');
  const outcome = engine.send(chat, text).then((r) => r, (e) => e);
  await waitFor(() => lastStatus(chat) === 'waiting', 'the message to wait');
  return { chat, outcome };
}

const first = await chatWithWaitingMessage('Now add a test');

await check('reopening a chat whose message waits shows it as waiting, not running', () => {
  assert.equal(engine.openChat(first.chat).status, 'waiting');
});

await check('a message sent while another waits is queued behind it', async () => {
  assert.ok('queuedId' in (await engine.send(first.chat, 'and the README')));
  assert.deepEqual(lastQueue(first.chat).map((q) => q.text), ['and the README']);
});

await check('when a turn the agent started mid-wait ends, the chat shows waiting again, not idle', async () => {
  say('A background task finished.');
  await waitFor(() => lastStatus(first.chat) === 'running', 'the agent turn');
  assert.equal(engine.openChat(first.chat).status, 'running');
  endTurn();
  await waitFor(() => eventsOf(first.chat, 'turn.end').length === 2, 'the agent turn to end');
  await settle();
  assert.equal(lastStatus(first.chat), 'waiting');
});

await check('Stop during an agent turn mid-wait ends that turn; the waiting message stays', async () => {
  say('Another background task finished.');
  await waitFor(() => lastStatus(first.chat) === 'running', 'the agent turn');
  await engine.interrupt(first.chat);
  await waitFor(() => eventsOf(first.chat, 'turn.end').length === 3, 'the agent turn to stop');
  await settle();
  assert.equal(lastStatus(first.chat), 'waiting');
  assert.equal(await Promise.race([first.outcome, settle().then(() => 'still waiting')]), 'still waiting');
});

await check('a waited message that has to queue (the agent is working) goes before messages written after it', async () => {
  say('One more background task.');
  await waitFor(() => lastStatus(first.chat) === 'running', 'the agent turn');
  releaseSorts();
  const result = await first.outcome;
  assert.ok('queuedId' in result, JSON.stringify(result));
  assert.equal(lastStatus(first.chat), 'running', 'the status shows the agent turn, not the wait');
  assert.deepEqual(lastQueue(first.chat).map((q) => q.text), ['Now add a test', 'and the README']);
  const count = agent.sends.length;
  endTurn();
  await waitFor(() => agent.sends.length === count + 1, 'the queued turn');
  assert.equal(agent.sends.at(-1), 'Now add a test\n\nand the README');
  endTurn();
  await waitFor(() => lastStatus(first.chat) === 'idle', 'idle');
});

const second = await chatWithWaitingMessage('Ship it');

await check('with no turn running, Stop cancels the waiting message and the chat goes idle', async () => {
  await engine.interrupt(second.chat);
  const outcome = await second.outcome;
  assert.match(outcome.message, /Stopped before sending/);
  assert.equal(lastStatus(second.chat), 'idle');
  assert.equal(engine.openChat(second.chat).status, 'idle');
  assert.equal(eventsOf(second.chat, 'turn.start').length, 1);
});

releaseSorts();
await engine.stop();
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.warn(`Couldn't remove ${tmp}: ${e.message}`); }
for (const r of results) console.log(r);
const failed = results.filter((r) => r.startsWith('✗')).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
