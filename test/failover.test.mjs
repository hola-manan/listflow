// Moving a chat between agents, and failover from Claude to Antigravity at a limit.
// 1. Unit tests: limit detection (claude-limits), the handoff prompt, LISTFLOW_AGY_COMMAND.
// 2. The engine with a scripted stand-in for Claude (it can say "usage limit, resets at …",
//    which a fake API can't make Claude Code say without a claude.ai login) and the fake agy.
// 3. The real Claude Code runtime against a fake API that answers 429: the chat moves to the fake agy.
// No API key or network.   VERBOSE=1 for event logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Engine, readJsonl } from '../dist/core/index.js';
import { claudeAdapter, createAntigravityAdapter } from '../dist/adapters/index.js';
import { agyCommand } from '../dist/adapters/antigravity.js';
import { limitFromAssistant, limitFromResult, isUsageLimitText } from '../dist/adapters/claude-limits.js';
import { handoffPrompt } from '../dist/core/handoff.js';
import { startMockApi, RATE_LIMIT_MESSAGE } from './mock-api.mjs';

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`✓ ${name}`); } catch (e) { results.push(`✗ ${name}\n    ${e.stack?.split('\n').slice(0, 12).join('\n    ')}`); }
};

// ───────────── 1. units ─────────────
const msg = (text, error) => ({ ...(error ? { error } : {}), message: { content: [{ type: 'text', text }] } });
const inAnHour = Math.floor(Date.now() / 1000) + 3600;

await check('a 429 that Claude Code gave up on is a rate limit (as the real runtime sends it)', () => {
  const found = limitFromAssistant(msg(`API Error: Request rejected (429) · ${RATE_LIMIT_MESSAGE}`, 'rate_limit'));
  assert.equal(found.kind, 'rate');
  assert.equal(found.resetsAt, undefined);
});
await check("a claude.ai plan limit is a usage limit, with its reset time from rate_limit_event", () => {
  const found = limitFromAssistant(msg("You've hit your limit · resets 3pm (Asia/Kolkata)", 'rate_limit'), { status: 'rejected', resetsAt: inAnHour });
  assert.equal(found.kind, 'usage');
  assert.equal(found.resetsAt, new Date(inAnHour * 1000).toISOString());
});
await check('a rejected rate_limit_event makes a bare rate_limit error a usage limit', () => {
  assert.equal(limitFromAssistant(msg('', 'rate_limit'), { status: 'rejected', resetsAt: inAnHour }).kind, 'usage');
});
await check('an allowed rate_limit_event gives no reset time', () => {
  assert.equal(limitFromAssistant(msg("You've reached your usage limit", 'rate_limit'), { status: 'allowed_warning', resetsAt: inAnHour }).resetsAt, undefined);
});
await check('out of credits is a billing limit', () => {
  assert.equal(limitFromAssistant(msg('Your credit balance is too low', 'billing_error')).kind, 'billing');
  assert.equal(limitFromAssistant(msg('Credit balance is too low')).kind, 'billing');
});
await check('overloaded and other errors are not limits', () => {
  assert.equal(limitFromAssistant(msg('API Error: 529 Overloaded', 'overloaded')), null);
  assert.equal(limitFromAssistant(msg('API Error: 500', 'server_error')), null);
});
await check('ordinary replies are not limits, even when they talk about limits', () => {
  assert.equal(limitFromAssistant(msg('The API rate limit in rate.ts allows 429 retries.')), null);
  assert.equal(limitFromAssistant(msg('Done. Note: you\'ve hit your stride.')), null);
});
await check('older Claude Code text with the reset time in it', () => {
  const found = limitFromAssistant(msg(`Claude AI usage limit reached|${inAnHour}`));
  assert.equal(found.kind, 'usage');
  assert.equal(found.resetsAt, new Date(inAnHour * 1000).toISOString());
});
await check('a failed result with a usage-limit message, and a good result', () => {
  assert.equal(limitFromResult({ is_error: true, result: "You're out of extra usage · resets 5pm" }).kind, 'usage');
  assert.equal(limitFromResult({ is_error: false, result: "You've hit your limit" }), null);
});
await check('isUsageLimitText knows the SDK openings', () => {
  assert.ok(isUsageLimitText("You've hit your weekly limit"));
  assert.ok(isUsageLimitText('This model requires usage credits'));
  assert.ok(!isUsageLimitText('All good'));
});

const base = { seq: 0, at: '', chatId: 'c', sessionId: null };
const ev = (fields) => ({ ...base, ...fields });
const chatSoFar = [
  ev({ type: 'turn.start', turnId: 't', text: 'Fix the login bug', originalText: 'Fix the login bug', attachments: [] }),
  ev({ type: 'assistant.message', messageId: 'm1', model: 'x', content: [{ type: 'text', text: 'Looking at auth.ts' }], usage: null, subagent: false, raw: null }),
];
const noSave = () => { throw new Error('should not save a short transcript'); };
await check('handoff after a limit: the transcript, then carry on the cut-off request', () => {
  const p = handoffPrompt({ events: chatSoFar, prompt: 'Fix the login bug', fromLabel: 'Claude Code', why: 'hit its usage limit', isContinuing: true, isReturning: false, saveFullTranscript: noSave });
  assert.match(p, /taking over a coding chat in this folder from Claude Code, which hit its usage limit/);
  assert.match(p, /<earlier_chat>[\s\S]*Fix the login bug[\s\S]*Looking at auth\.ts[\s\S]*<\/earlier_chat>/);
  assert.match(p, /Carry it on from where it stopped/);
  assert.doesNotMatch(p, /The user's new message/);
});
await check('handoff back: only what happened while away, then the new message', () => {
  const p = handoffPrompt({ events: chatSoFar, prompt: 'Now add a test', fromLabel: 'Antigravity', why: 'your usage limit has reset', isContinuing: false, isReturning: true, saveFullTranscript: noSave });
  assert.match(p, /Antigravity worked on this chat while you were away \(your usage limit has reset\)/);
  assert.match(p, /The user's new message:\n\nNow add a test$/);
});
await check('a handoff prompt that was itself a handoff is shown by its original words, not nested', () => {
  const nested = [ev({ type: 'turn.start', turnId: 't2', text: '<earlier_chat>old</earlier_chat> Hi', originalText: 'Hi', attachments: [], handoff: { events: 3 } })];
  const p = handoffPrompt({ events: nested, prompt: 'x', fromLabel: 'A', why: 'w', isContinuing: false, isReturning: true, saveFullTranscript: noSave });
  assert.equal(p.match(/<earlier_chat>/g).length, 1);
});
await check('nothing missed: the prompt goes as it is', () => {
  assert.equal(handoffPrompt({ events: [], prompt: 'Hi', fromLabel: 'A', why: 'w', isContinuing: false, isReturning: false, saveFullTranscript: noSave }), 'Hi');
});
await check('LISTFLOW_AGY_COMMAND: unset, a path, a JSON array, and junk', () => {
  assert.equal(agyCommand({}), undefined);
  assert.deepEqual(agyCommand({ LISTFLOW_AGY_COMMAND: '/opt/agy' }), ['/opt/agy']);
  assert.deepEqual(agyCommand({ LISTFLOW_AGY_COMMAND: '["node","fake-agy.mjs"]' }), ['node', 'fake-agy.mjs']);
  assert.throws(() => agyCommand({ LISTFLOW_AGY_COMMAND: '[1]' }), /JSON array of strings/);
});

// ───────────── 2. the engine, with a scripted Claude ─────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-failover-'));
const work = path.join(tmp, 'project');
fs.mkdirSync(work);
fs.writeFileSync(path.join(work, 'hello.txt'), 'hello from the test file\n');
const fakeAgy = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url));
const agyAdapter = createAntigravityAdapter([process.execPath, fakeAgy]);
const agyLog = path.join(tmp, 'agy.jsonl');
const agyRuns = () => readJsonl(agyLog);
const agyPrompts = () => agyRuns().filter((e) => e.prompt).map((e) => e.prompt);

/** Stand-in for Claude: "LIMIT" in a prompt ends the turn at a usage limit that resets at `limitResetsAt`. */
let limitResetsAt;
const claudeSends = [];
const scriptedClaude = {
  id: 'claude', label: 'Claude Code', capabilities: { captureProxy: false, livePermissions: true, fork: false, efforts: ['low', 'medium', 'high'] },
  models: () => [],
  start(opts, sink) {
    const sessionId = opts.resume ?? `claude-${Math.random().toString(36).slice(2)}`;
    return {
      send(text) {
        claudeSends.push({ text, resume: opts.resume, permissionMode: opts.permissionMode });
        setTimeout(() => {
          sink.emit({ type: 'session.started', sessionId, model: 'scripted', cwd: opts.cwd, tools: [], slashCommands: [], mcpServers: [], raw: null });
          const isLimit = text.split("The user's new message:").at(-1).includes('LIMIT'); // not a LIMIT in a handed-over transcript
          const reply = isLimit ? "You've hit your limit · resets soon" : 'Claude did it.';
          sink.emit({ type: 'assistant.message', messageId: `m${claudeSends.length}`, model: 'scripted', content: [{ type: 'text', text: reply }], usage: null, subagent: false, raw: null });
          if (isLimit) sink.emit({ type: 'agent.limit', kind: 'usage', message: reply, resetsAt: limitResetsAt });
          sink.emit({ type: 'turn.end', ok: !isLimit, resultText: reply, usage: null, cumulativeCostUsd: 0, durationMs: 5, numTurns: 1, raw: null });
        }, 20);
      },
      interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close() {},
    };
  },
};

const flags = { autoSwitch: true, switchBack: true };
/** Like the enterprise layer's clamp: Antigravity never runs with Full access. */
const permissionModeFor = (agent, mode) => (agent === 'antigravity' && mode === 'bypassPermissions' ? 'acceptEdits' : mode);
const engine = new Engine({
  dataDir: path.join(tmp, 'data'), extraEnv: { FAKE_AGY_LOG: agyLog },
  failover: { to: 'antigravity', isEnabled: () => flags.autoSwitch, switchBack: () => flags.switchBack }, permissionModeFor,
}, [], [scriptedClaude, agyAdapter]);
const seen = [];
engine.on('*', (e) => { seen.push(e); if (process.env.VERBOSE) console.log(e.chatId.slice(0, 6), e.type, e.type === 'error' ? e.message : e.type === 'agent.switched' ? `${e.from}→${e.to} ${e.reason}` : ''); });
const eventsOf = (chatId, type) => seen.filter((e) => e.chatId === chatId && (!type || e.type === type));
const waitFor = async (isDone, what, ms = 60_000) => {
  for (const startedAt = Date.now(); !isDone(); await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() - startedAt > ms) throw new Error(`timed out waiting for ${what}`);
  }
};
/** Waits until the chat has ended `n` turns and is idle. */
const turnsDone = (chatId, n) => waitFor(() => eventsOf(chatId, 'turn.end').length >= n && eventsOf(chatId, 'status').at(-1)?.state === 'idle', `${n} turns in ${chatId}`);
await engine.start();

const c1 = engine.createChat({ cwd: work, permissionMode: 'bypassPermissions' });
await check('a normal Claude turn stays on Claude', async () => {
  await engine.send(c1.chatId, 'Say hi');
  await turnsDone(c1.chatId, 1);
  assert.equal(eventsOf(c1.chatId, 'agent.switched').length, 0);
  assert.equal(engine.openChat(c1.chatId).chat.agent, 'claude');
});

limitResetsAt = new Date(Date.now() + 4000).toISOString();
await check('at a usage limit the chat moves to Antigravity and the request runs again there', async () => {
  await engine.send(c1.chatId, 'Fix the LIMIT bug');
  await turnsDone(c1.chatId, 3);
  const [sw] = eventsOf(c1.chatId, 'agent.switched');
  assert.deepEqual([sw.from, sw.to, sw.reason, sw.isRetrying, sw.resetsAt], ['claude', 'antigravity', 'limit', true, limitResetsAt]);
  assert.match(sw.message, /You've hit your limit/);
  const ends = eventsOf(c1.chatId, 'turn.end');
  const starts = eventsOf(c1.chatId, 'turn.start');
  assert.equal(ends[1].ok, false);
  assert.equal(starts[2].retryOf, starts[1].turnId);
  assert.equal(starts[2].originalText, 'Fix the LIMIT bug');
  assert.equal(starts[2].handoff.fromAgent, 'claude');
  assert.equal(ends[2].ok, true);
  // Never idle between the limit and the retry.
  assert.ok(!seen.some((e) => e.chatId === c1.chatId && e.type === 'status' && e.state === 'idle' && e.seq > ends[1].seq && e.seq < sw.seq), 'idle shown before the retry');
  const p = agyPrompts().at(-1);
  assert.match(p, /taking over a coding chat in this folder from Claude Code, which hit its limit/);
  assert.match(p, /Say hi[\s\S]*Claude did it\.[\s\S]*Fix the LIMIT bug/);
  assert.match(p, /Carry it on from where it stopped/);
});
await check('the cut-off reply is not sent to the sorter, and the chat remembers why it moved', () => {
  const info = engine.openChat(c1.chatId).chat;
  assert.equal(info.agent, 'antigravity');
  assert.equal(info.failover.from, 'claude');
  assert.equal(info.agentHistory.claude.permissionMode, 'bypassPermissions');
  assert.equal(info.handoffFrom, undefined, 'agy has seen the transcript');
});
await check('Antigravity never gets Full access: it runs at Auto-edit, and the switch says what was asked', () => {
  const [sw] = eventsOf(c1.chatId, 'agent.switched');
  assert.equal(sw.permissionMode, 'acceptEdits');
  assert.equal(sw.requestedPermissionMode, 'bypassPermissions');
  const args = agyRuns().filter((e) => e.args).at(-1).args;
  assert.ok(args.includes('--mode') && args[args.indexOf('--mode') + 1] === 'accept-edits', args.join(' '));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});
await check('a follow-up stays on Antigravity, in the same conversation, without the transcript again', async () => {
  const before = agyPrompts().length;
  await engine.send(c1.chatId, 'And the other one');
  await turnsDone(c1.chatId, 4);
  assert.equal(agyPrompts().length, before + 1);
  assert.equal(agyPrompts().at(-1), 'And the other one');
});

const c2 = engine.createChat({ cwd: work });
await check('while Claude is known to be at its limit, a new chat starts on Antigravity without trying Claude', async () => {
  const claudeBefore = claudeSends.length;
  await engine.send(c2.chatId, 'Hello');
  await turnsDone(c2.chatId, 1);
  assert.equal(claudeSends.length, claudeBefore);
  const [sw] = eventsOf(c2.chatId, 'agent.switched');
  assert.deepEqual([sw.reason, sw.isRetrying, sw.resetsAt], ['limit', false, limitResetsAt]);
  assert.equal(agyPrompts().at(-1), 'Hello', 'nothing to hand over in a new chat');
});

await check('once the limit resets, the next message goes back to Claude, which resumes its own session', async () => {
  await waitFor(() => Date.now() > Date.parse(limitResetsAt) + 100, 'the reset time', 10_000);
  if (process.env.VERBOSE) console.log(JSON.stringify(engine.openChat(c1.chatId).chat), limitResetsAt, new Date().toISOString());
  const claudeBefore = claudeSends.length;
  await engine.send(c1.chatId, 'Back to work');
  await turnsDone(c1.chatId, 5);
  const sw = eventsOf(c1.chatId, 'agent.switched').at(-1);
  assert.deepEqual([sw.from, sw.to, sw.reason, sw.permissionMode], ['antigravity', 'claude', 'limit_reset', 'bypassPermissions'], JSON.stringify(eventsOf(c1.chatId, 'agent.switched').map((e) => [e.seq, e.from, e.to, e.reason])));
  const sent = claudeSends[claudeBefore];
  assert.match(sent.resume, /^claude-/);
  assert.equal(sent.permissionMode, 'bypassPermissions', 'Claude gets its own mode back');
  assert.match(sent.text, /Antigravity worked on this chat while you were away \(your usage limit has reset\)/);
  assert.match(sent.text, /And the other one/);
  assert.doesNotMatch(sent.text, /Say hi/, 'Claude already saw the start of the chat');
  assert.match(sent.text, /The user's new message:\n\nBack to work$/);
  assert.equal(engine.openChat(c1.chatId).chat.failover, undefined);
});

await check('with switching back turned off, the chat stays on Antigravity after the reset', async () => {
  flags.switchBack = false;
  limitResetsAt = new Date(Date.now() + 300).toISOString();
  const c = engine.createChat({ cwd: work });
  await engine.send(c.chatId, 'LIMIT again');
  await turnsDone(c.chatId, 2);
  await waitFor(() => Date.now() > Date.parse(limitResetsAt) + 100, 'the reset time', 5000);
  await engine.send(c.chatId, 'Still there?');
  await turnsDone(c.chatId, 3);
  assert.equal(engine.openChat(c.chatId).chat.agent, 'antigravity');
  assert.equal(eventsOf(c.chatId, 'agent.switched').length, 1);
  flags.switchBack = true;
});

await check('with auto-switch turned off, a limit just ends the turn', async () => {
  flags.autoSwitch = false;
  limitResetsAt = undefined; // no reset time: nothing to remember either
  const c = engine.createChat({ cwd: work });
  await engine.send(c.chatId, 'LIMIT once more');
  await turnsDone(c.chatId, 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(eventsOf(c.chatId, 'agent.switched').length, 0);
  assert.equal(eventsOf(c.chatId, 'turn.end').length, 1);
  assert.equal(engine.openChat(c.chatId).chat.agent, 'claude');
  flags.autoSwitch = true;
});

await check('a limit without a reset time is not remembered: the next chat tries Claude first', async () => {
  const c = engine.createChat({ cwd: work });
  const claudeBefore = claudeSends.length;
  await engine.send(c.chatId, 'Hi again');
  await turnsDone(c.chatId, 1);
  assert.equal(claudeSends.length, claudeBefore + 1);
});

await check('picking an agent by hand moves the chat and hands over what the new agent missed', async () => {
  const c = engine.createChat({ cwd: work });
  await engine.send(c.chatId, 'Start on Claude');
  await turnsDone(c.chatId, 1);
  const info = engine.setAgent(c.chatId, 'antigravity');
  assert.equal(info.agent, 'antigravity');
  assert.equal(info.permissionMode, 'default');
  assert.equal(eventsOf(c.chatId, 'agent.switched').at(-1).reason, 'manual');
  await engine.send(c.chatId, 'Continue here');
  await turnsDone(c.chatId, 2);
  const p = agyPrompts().at(-1);
  assert.match(p, /from Claude Code, which the user switched agents/);
  assert.match(p, /Start on Claude[\s\S]*The user's new message:\n\nContinue here$/);
  // Back by hand: Claude resumes and gets only the Antigravity part.
  engine.setAgent(c.chatId, 'claude');
  const claudeBefore = claudeSends.length;
  await engine.send(c.chatId, 'Done there');
  await turnsDone(c.chatId, 3);
  const sent = claudeSends[claudeBefore];
  assert.match(sent.text, /Continue here/);
  assert.doesNotMatch(sent.text, /Start on Claude/);
  assert.throws(() => engine.setAgent(c.chatId, 'nope'), /not available/);
});

await engine.stop?.();

// Commands under an organization's command policy: agy can't check each one, so it gets none.
await check('Antigravity with a command check runs no commands, even in Full access', async () => {
  const log = path.join(tmp, 'agy-policy.jsonl');
  let ended;
  const done = new Promise((r) => (ended = r));
  const session = agyAdapter.start(
    { cwd: work, permissionMode: 'bypassPermissions', env: { ...process.env, FAKE_AGY_LOG: log }, checkCommand: () => ({ allow: true }) },
    { emit: (e) => { if (e.type === 'turn.end') ended(e); }, askPermission: async () => 'deny' },
  );
  session.send('Hi');
  await done;
  session.close();
  const args = readJsonl(log).find((e) => e.args).args;
  assert.ok(!args.includes('--dangerously-skip-permissions'), args.join(' '));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.ok(settings.permissions.deny.includes('command(*)'), JSON.stringify(settings));
});

// ───────────── 3. real Claude Code, fake API answering 429 ─────────────
const mock = await startMockApi(work, { delayMs: 20 });
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
const realLog = path.join(tmp, 'agy-real.jsonl');
const real = new Engine({
  dataDir: path.join(tmp, 'data-real'), apiKey: 'sk-ant-test-not-real', upstream: mock.url,
  extraEnv: { HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_MAX_RETRIES: '0', FAKE_AGY_LOG: realLog },
  failover: { to: 'antigravity' },
}, [], [claudeAdapter, agyAdapter]);
const realSeen = [];
real.on('*', (e) => { realSeen.push(e); if (process.env.VERBOSE) console.log('real', e.type, e.type === 'error' ? e.message : ''); });
await real.start();
const rc = real.createChat({ cwd: work });
await check('Claude Code at a 429: the chat moves to Antigravity and the request runs there', async () => {
  await real.send(rc.chatId, 'Use up the limit, then write notes');
  await waitFor(() => realSeen.filter((e) => e.type === 'turn.end').length >= 2 && realSeen.filter((e) => e.type === 'status').at(-1)?.state === 'idle', 'the retried turn', 120_000);
  const limit = realSeen.find((e) => e.type === 'agent.limit');
  assert.equal(limit?.kind, 'rate', JSON.stringify(limit));
  const sw = realSeen.find((e) => e.type === 'agent.switched');
  assert.deepEqual([sw.from, sw.to, sw.reason, sw.isRetrying], ['claude', 'antigravity', 'limit', true]);
  assert.match(sw.message, /429/);
  const ends = realSeen.filter((e) => e.type === 'turn.end');
  assert.deepEqual(ends.map((e) => e.ok), [false, true]);
  const prompt = readJsonl(realLog).filter((e) => e.prompt).at(-1).prompt;
  assert.match(prompt, /<earlier_chat>[\s\S]*Use up the limit, then write notes[\s\S]*<\/earlier_chat>/);
  assert.match(prompt, /from Claude Code, which hit its limit/);
  assert.equal(real.openChat(rc.chatId).chat.agent, 'antigravity');
});
await real.stop?.();
mock.close();

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('✗')).length;
console.log(failed ? `\n${failed} failed` : `\nall ${results.length} passed`);
process.exit(failed ? 1 : 0);
