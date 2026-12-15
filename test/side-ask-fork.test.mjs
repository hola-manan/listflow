// Side Ask on the chat's own agent (no Antigravity): the side session is a fork of the main chat's session,
// and each later side question carries what the main chat added since. The engine with a stand-in agent
// that can fork, driven by hand. No API key or network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Engine } from '../dist/core/index.js';

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`✓ ${name}`); } catch (e) { results.push(`✗ ${name}\n    ${e.stack?.split('\n').slice(0, 10).join('\n    ')}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-side-fork-'));

/** A stand-in agent that can fork. Each session keeps its own sink, start options and prompts. */
function forkingAgent(id) {
  const agent = { sessions: [] };
  agent.adapter = {
    id, label: id, capabilities: { captureProxy: false, livePermissions: true, fork: true, efforts: ['low'] },
    models: () => [],
    start(opts, sink) {
      const s = { opts, sink, sends: [], n: 0, id: `${id}-session-${agent.sessions.length + 1}` };
      s.say = (text) => sink.emit({ type: 'assistant.message', messageId: `${s.id}-${++s.n}`, model: 'scripted', content: [{ type: 'text', text }], usage: null, subagent: false, raw: null });
      s.endTurn = (text = 'Done.', ok = true) => sink.emit({ type: 'turn.end', ok, resultText: text, usage: null, cumulativeCostUsd: 0, durationMs: 1, numTurns: 1, raw: null });
      agent.sessions.push(s);
      sink.emit({ type: 'session.started', sessionId: s.id, model: 'scripted', cwd: opts.cwd, tools: [], slashCommands: [], mcpServers: [], raw: null });
      return {
        send(text) { s.sends.push(text); },
        interrupt: async () => s.endTurn('Stopped.', false), setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close() {},
      };
    },
  };
  return agent;
}

const claude = forkingAgent('claude');
const engine = new Engine({ dataDir: path.join(tmp, 'data') }, [], [claude.adapter]);
const seen = [];
engine.on('*', (e) => seen.push(e));
const isIdle = (chatId) => seen.filter((e) => e.chatId === chatId && e.type === 'status').at(-1)?.state === 'idle';
const waitFor = async (isDone, what, ms = 5_000) => {
  for (const startedAt = Date.now(); !isDone(); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() - startedAt > ms) throw new Error(`timed out waiting for ${what}`);
  }
};
await engine.start();

const chat = engine.createChat({ cwd: tmp, permissionMode: 'bypassPermissions' }).chatId;
await engine.send(chat, 'Fix the login bug');
const main = claude.sessions[0];
main.say('Looking at auth.ts');
main.endTurn();
await waitFor(() => isIdle(chat), 'main chat idle');

let side, sideId;
const ask = async (question) => {
  sideId = (await engine.sideAsk(chat, question)).chatId;
  side = claude.sessions.at(-1);
  return side.sends.at(-1);
};
const answer = async (ok = true) => { side.endTurn(ok ? 'Answer.' : 'Rate limited', ok); await waitFor(() => isIdle(sideId), 'side idle'); };
const mainTurn = async (prompt, reply) => {
  await engine.send(chat, prompt);
  main.say(reply);
  main.endTurn();
  await waitFor(() => isIdle(chat), 'main chat idle');
};

await check('the first side question forks the main session and carries no update', async () => {
  const sent = await ask('Is the bug fixed?');
  assert.equal(claude.sessions.length, 2);
  assert.equal(side.opts.resume, main.id);
  assert.equal(side.opts.fork, true);
  assert.match(sent, /^\[This is an off-record side question/);
  assert(sent.endsWith('\n\nIs the bug fixed?'));
  assert(!sent.includes('main_chat'));
  await answer();
});

await check('after the main chat goes on, the next side question carries only the new events', async () => {
  await mainTurn('Now add a test', 'Added test/auth.test.ts');
  const sent = await ask('Did it add a test?');
  assert.equal(claude.sessions.length, 2, 'reuses the side session');
  assert.match(sent, /^\[This is an off-record side question/);
  assert(sent.includes('<main_chat_update>'));
  assert(sent.includes('## User\nNow add a test') && sent.includes('## Assistant\nAdded test/auth.test.ts'));
  assert(!sent.includes('Fix the login bug') && !sent.includes('Looking at auth.ts'), 'nothing from before the fork');
  assert(!sent.includes('You are answering an off-record side question'), 'no full-transcript instructions');
  assert(sent.endsWith('Side question: Did it add a test?'));
  await answer();
});

await check('with nothing new in the main chat, a side question is just the question', async () => {
  const sent = await ask('Which file?');
  assert(!sent.includes('main_chat'));
  assert(sent.endsWith('\n\nWhich file?'));
  await answer();
});

await check('a failed side turn sends the same update again with the next question', async () => {
  await mainTurn('Run the tests', 'All 12 pass');
  const first = await ask('Do they pass?');
  assert(first.includes('## User\nRun the tests'));
  await answer(false);
  const again = await ask('Do they pass now?');
  assert(again.includes('## User\nRun the tests') && again.includes('## Assistant\nAll 12 pass'));
  await answer();
  const after = await ask('Thanks');
  assert(!after.includes('main_chat'), 'sent once the turn succeeded');
  await answer();
});

await engine.stop();
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
console.log(results.join('\n'));
if (results.some((r) => r.startsWith('✗'))) process.exit(1);
