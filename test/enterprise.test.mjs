// The enterprise layer integration (src/enterprise) against the layer's real
// server (../enterprise-layer, built), with the real device-flow sign-in, a fake
// agent for the session rules, and the real Claude Code runtime (fake Anthropic
// API) for the command check in Full access.
//   npm run build && node test/enterprise.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MemoryStorage } from '@enterprise-layer/sdk';
import { DEFAULT_POLICY, generateLicenseKeyPair, issueLicense } from '@enterprise-layer/contract';
import { Enterprise, guardAdapter, normalizeRemote, repoId } from '../dist/enterprise/index.js';
import { commandCheckHooks } from '../dist/adapters/command-hook.js';
import { Engine } from '../dist/core/index.js';
import { claudeAdapter } from '../dist/adapters/index.js';
import { startMockApi, FORBIDDEN_COMMAND } from './mock-api.mjs';

const serverDist = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../enterprise-layer/packages/server/dist');
const fromServer = (file) => import(pathToFileURL(path.join(serverDist, file)).href);
if (!fs.existsSync(serverDist)) {
  console.log(`skipped: build the enterprise layer first (cd ${path.resolve(serverDist, '../../..')} && npm run build)`);
  process.exit(0);
}

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log('  ✓', name); } catch (e) { failures++; console.log('  ✗', name, '-', e.message.split('\n')[0]); }
};
const waitFor = async (isDone, what) => {
  for (const startedAt = Date.now(); !isDone(); await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() - startedAt > 60_000) throw new Error(`timed out waiting for ${what}`);
  }
};

// ── pure parts ──
await check('remotes become host/owner/name without credentials', () => {
  assert.equal(normalizeRemote('https://user:ghp_secret@github.com/acme/api.git'), 'github.com/acme/api');
  assert.equal(normalizeRemote('git@github.com:acme/api.git'), 'github.com/acme/api');
  assert.equal(normalizeRemote('ssh://git@gitlab.example.com:22/team/app'), 'gitlab.example.com/team/app');
  assert.equal(normalizeRemote('not a url'), undefined);
});
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-enterprise-'));
await check('repo id comes from the origin remote, or the folder name', () => {
  const repo = path.join(tmp, 'cloned', 'src');
  fs.mkdirSync(path.join(tmp, 'cloned', '.git'), { recursive: true });
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(tmp, 'cloned', '.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://x:tok@github.com/acme/api.git\n\tfetch = +refs/heads/*\n');
  assert.equal(repoId(repo), 'github.com/acme/api');
  const plain = path.join(tmp, 'plain-folder');
  fs.mkdirSync(plain);
  assert.equal(repoId(plain), 'local/plain-folder');
});
await check('the command hook denies what the check refuses, and only commands', async () => {
  const [matcher] = commandCheckHooks((c) => (c.includes('rm') ? { allow: false, reason: 'no' } : { allow: true })).PreToolUse;
  const hook = matcher.hooks[0];
  const run = (tool_name, tool_input) => hook({ hook_event_name: 'PreToolUse', tool_name, tool_input }, 'id', { signal: new AbortController().signal });
  assert.deepEqual((await run('Bash', { command: 'rm -rf x' })).hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' });
  assert.deepEqual(await run('Bash', { command: 'ls' }), {});
  assert.deepEqual(await run('Read', { file_path: 'rm' }), {});
  assert.equal(matcher.onFailure, 'block');
});

// ── the layer's server, as in its own demo ──
const { buildApp } = await fromServer('app.js');
const { loadConfig } = await fromServer('config.js');
const { openDb } = await fromServer('db.js');
const { createOrgWithOwner } = await fromServer('bootstrap.js');
const keys = generateLicenseKeyPair();
const config = { ...loadConfig({ PORT: '0', DEV_LOGIN: 'true' }), licensePublicKeyPem: keys.publicKeyPem };
const { app, ctx } = await buildApp(config, { db: openDb(':memory:') });
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;
ctx.config.publicUrl = base;
const { org, owner } = createOrgWithOwner(ctx, 'Acme Corp', 'it-admin@acme.com');
ctx.dir.updateUser(owner.id, { status: 'active' });
ctx.dir.createUser(org.id, { email: 'dev@acme.com', name: 'A Developer' });
const licenseWith = (features) => issueLicense({
  licenseId: `lic_${features.join('_')}`, customer: 'Acme Corp', plan: 'enterprise', seats: 10, features, deployment: 'any',
  issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(), graceDays: 14,
}, keys.privateKeyPem);
ctx.dir.updateOrg(org.id, { license: licenseWith(['core', 'structurer']) });
const policy = (levels) => ({
  ...DEFAULT_POLICY,
  agents: { allowed: DEFAULT_POLICY.agents.allowed, models: { 'claude-code': ['claude-*'] } },
  permissions: { allowed: levels },
  repositories: { allow: ['**'], deny: ['local/blocked-*'] },
  commands: { deny: [...DEFAULT_POLICY.commands.deny, 'pwned'] },
  // Even with full capture on, Listflow sends no prompts.
  data: { promptCapture: 'full', redactSecrets: true, retentionDays: 30 },
});
ctx.policies.save(org.id, policy(['read-only', 'ask', 'auto-edit', 'full-auto']), owner.id);

async function approveInBrowser(userCode) {
  const login = await fetch(`${base}/auth/dev-login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ org: org.slug, email: 'dev@acme.com', return_to: '/device' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const res = await fetch(`${base}/device/approve`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ user_code: userCode, decision: 'approve' }) });
  if (!res.ok) throw new Error(`approve failed ${res.status}`);
}

// ── a fake agent, to see exactly what the guard lets through ──
function fakeAgent(id = 'claude') {
  const started = [];
  const adapter = {
    id, label: id, capabilities: { captureProxy: false, livePermissions: true, fork: false, efforts: [] }, models: () => [],
    start(opts, sink) {
      const s = {
        opts, sent: [], cost: 0, isClosed: false,
        send(text) {
          s.sent.push(text);
          s.cost += 0.25;
          sink.emit({ type: 'turn.end', ok: true, resultText: 'done', usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 }, cumulativeCostUsd: s.cost, durationMs: 100, numTurns: 1, raw: null });
        },
        warm() {}, async interrupt() {}, async setPermissionMode(m) { s.opts = { ...s.opts, permissionMode: m }; }, async setModel() {}, async setEffort() {},
        close() { s.isClosed = true; },
      };
      started.push(s);
      return s;
    },
  };
  return { adapter, started };
}
const collector = () => { const events = []; return { events, emit: (e) => events.push(e), askPermission: async () => 'allow' }; };
const startOpts = (cwd, permissionMode, extra = {}) => ({ cwd, permissionMode, env: {}, ...extra });
const turnEnds = (sink) => sink.events.filter((e) => e.type === 'turn.end');

// ── the guard's timing, with a server check that answers when told to ──
function slowGate() {
  const gate = { starts: 0, ended: [], reasons: [] };
  let answer;
  gate.start = () => { gate.starts++; return new Promise((r) => { answer = r; }); };
  gate.answer = () => answer({ usage() {}, event() {}, end: (outcome) => gate.ended.push(outcome) });
  gate.refusals = () => gate.reasons;
  gate.checkCommand = () => ({ allow: true });
  return gate;
}
const timing = async (name, fn) => check(name, async () => {
  const gate = slowGate();
  const { adapter, started } = fakeAgent();
  const sink = collector();
  const s = guardAdapter(adapter, gate).start(startOpts(tmp, 'default'), sink);
  await fn({ gate, started, sink, s });
});
await timing('Stop pressed while the server checks: the turn doesn\'t run', async ({ gate, started, sink, s }) => {
  s.send('go');
  await s.interrupt();
  gate.answer();
  await waitFor(() => turnEnds(sink).length, 'stopped turn');
  assert.equal(turnEnds(sink)[0].resultText, 'Stopped.');
  assert.deepEqual(started[0]?.sent ?? [], []);
});
await timing('chat closed while the server checks: the agent never starts, the session ends cancelled', async ({ gate, started, s }) => {
  s.send('go');
  s.close();
  gate.answer();
  await waitFor(() => gate.ended.length, 'end');
  assert.deepEqual([started.length, gate.ended], [0, ['cancelled']]);
});
await timing('a change made while the server checks is checked too', async ({ gate, started, sink, s }) => {
  s.send('go');
  await s.setModel('gpt-x');
  gate.reasons = ["Model gpt-x isn't approved for claude-code."];
  gate.answer();
  await waitFor(() => turnEnds(sink).length, 'refusal');
  assert.deepEqual([started.length, turnEnds(sink)[0].resultText, gate.ended], [0, "Model gpt-x isn't approved for claude-code.", ['cancelled']]);
});
await timing('warm() then send: one server check, the message goes through once', async ({ gate, started, s }) => {
  s.warm();
  s.send('go');
  gate.answer();
  await waitFor(() => started[0]?.sent.length, 'send');
  assert.deepEqual([gate.starts, started.length, started[0].sent], [1, 1, ['go']]);
});

const statuses = [];
const ent = await Enterprise.connect({ baseUrl: base, appVersion: '0.2.0', storage: new MemoryStorage(), onChange: (s) => statuses.push(s) });

await check('not signed in: sessions are refused with a way forward, sorting is off, commands are blocked', async () => {
  const { adapter, started } = fakeAgent();
  const sink = collector();
  ent.guard(adapter).start(startOpts(tmp, 'default'), sink).send('hi');
  await waitFor(() => turnEnds(sink).length, 'refusal');
  assert.equal(started.length, 0);
  assert.match(turnEnds(sink)[0].resultText, /Sign in to your organization/);
  assert.equal(turnEnds(sink)[0].ok, false);
  assert.equal(ent.hasStructurer(), false);
  assert.equal(ent.checkCommand('ls').allow, false);
  assert.equal(ent.status().isSignedIn, false);
});

await check('device-flow sign-in shows a code, then the user and their license', async () => {
  let opened;
  await ent.signIn((url) => { opened = url; void approveInBrowser(statuses.at(-1).signIn.userCode); });
  assert(opened.startsWith(`${base}/device?user_code=`), opened);
  assert(statuses.some((s) => s.signIn?.userCode), 'the code was shown');
  const s = ent.status();
  assert.deepEqual([s.isSignedIn, s.user.email, s.org, s.hasStructurer, s.signIn], [true, 'dev@acme.com', 'Acme Corp', true, undefined]);
  assert.deepEqual(s.allowedPermissionModes, ['bypassPermissions', 'acceptEdits', 'default', 'plan']);
});

const work = path.join(tmp, 'project');
fs.mkdirSync(work);
const { adapter: agent, started } = fakeAgent();
const guarded = ent.guard(agent);
const sink = collector();
const session = guarded.start(startOpts(work, 'acceptEdits'), sink);
await check('an allowed session starts the agent on first send and passes its events through untouched', async () => {
  assert.equal(started.length, 0, 'nothing starts before the first send');
  session.send('one');
  session.send('two');
  await waitFor(() => turnEnds(sink).length === 2, 'two turns');
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].sent, ['one', 'two'], 'in order, unchanged');
  assert.equal(turnEnds(sink)[1].cumulativeCostUsd, 0.5, 'events are not rewritten');
  assert.equal(typeof started[0].opts.checkCommand, 'function');
  assert.equal(started[0].opts.checkCommand(FORBIDDEN_COMMAND).allow, false);
  assert.equal(started[0].opts.checkCommand('npm test').allow, true);
});

await check('a session the policy refuses never starts the agent; the turn ends with the reason', async () => {
  const blocked = path.join(tmp, 'blocked-repo');
  fs.mkdirSync(blocked);
  const { adapter, started: none } = fakeAgent();
  const s = collector();
  ent.guard(adapter).start(startOpts(blocked, 'default'), s).send('hi');
  await waitFor(() => turnEnds(s).length, 'refusal');
  assert.equal(none.length, 0);
  assert.equal(turnEnds(s)[0].resultText, 'Repository local/blocked-repo is blocked.');
  assert.equal(turnEnds(s)[0].ok, false);
});

// The admin turns Full access off and removes the structurer from the license.
ctx.policies.save(org.id, policy(['read-only', 'ask', 'auto-edit']), owner.id);
ctx.dir.updateOrg(org.id, { license: licenseWith(['core']) });
await ent.refresh();

await check('after a refresh: Full access is gone from the picker and new chats start lower', () => {
  assert.deepEqual(ent.status().allowedPermissionModes, ['acceptEdits', 'default', 'plan']);
  assert.equal(ent.clampMode('claude', 'bypassPermissions'), 'acceptEdits');
  assert.equal(ent.clampMode('claude', 'plan'), 'plan');
  assert.match(ent.modeRefusal('claude', 'bypassPermissions'), /full-auto/);
});
await check('after a refresh: the structurer is off without its license feature', () => assert.equal(ent.hasStructurer(), false));
await check('a running session can\'t switch to a mode the policy turned off; allowed switches go through', async () => {
  await assert.rejects(session.setPermissionMode('bypassPermissions'), /full-auto/);
  assert.equal(started[0].opts.permissionMode, 'acceptEdits');
  await session.setPermissionMode('default');
  assert.equal(started[0].opts.permissionMode, 'default');
});
await check('Antigravity can\'t run at Full access: Listflow can\'t check its commands', async () => {
  const { adapter, started: agy } = fakeAgent('antigravity');
  const s = collector();
  ent.guard(adapter).start(startOpts(work, 'bypassPermissions'), s).send('hi');
  await waitFor(() => turnEnds(s).length, 'refusal');
  assert.equal(agy.length, 0);
  assert.match(turnEnds(s)[0].resultText, /can't check antigravity's commands/);
});
await check('a model the policy doesn\'t approve is refused before the chat stores it', () => {
  const chat = { agent: 'claude', cwd: work, model: undefined, permissionMode: 'acceptEdits', kind: 'chat' };
  assert.equal(ent.chatRefusal(chat, { model: 'gpt-x' }), "Model gpt-x isn't approved for claude-code.");
  assert.equal(ent.chatRefusal(chat, { model: 'claude-opus-5-5' }), undefined);
});
await check('Side Ask and the sorter run read-only, so the policy sees read-only whatever the chat\'s mode', async () => {
  const { adapter, started: agy } = fakeAgent('antigravity');
  const s = collector();
  ent.guard(adapter).start(startOpts(work, 'bypassPermissions', { readOnly: true }), s).send('side question');
  await waitFor(() => turnEnds(s).length, 'side answer');
  assert.equal(agy.length, 1);
});

// ── the real Claude Code runtime, in Full access, through the engine ──
const mock = await startMockApi(work);
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
ctx.policies.save(org.id, policy(['read-only', 'ask', 'auto-edit', 'full-auto']), owner.id);
await ent.refresh();
await check('with Full access allowed, the picker still leaves it out for Antigravity', () => {
  assert.equal(ent.modeRefusal('claude', 'bypassPermissions'), undefined);
  assert.match(ent.modeRefusal('antigravity', 'bypassPermissions'), /can't check antigravity's commands/);
  assert.equal(ent.clampMode('antigravity', 'bypassPermissions'), 'acceptEdits');
});
const engine = new Engine({
  dataDir: path.join(tmp, 'data'), apiKey: 'sk-ant-test-not-real', upstream: mock.url,
  extraEnv: { HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
}, [], [ent.guard(claudeAdapter)]);
const seen = [];
engine.on('*', (e) => seen.push(e));
await engine.start();
const replyOf = (chatId, n) => waitFor(() => seen.filter((e) => e.chatId === chatId && e.type === 'reply.structured').length >= n, `reply ${n}`)
  .then(() => seen.filter((e) => e.chatId === chatId && e.type === 'reply.structured')[n - 1].reply);
// A repo you cloned could try to switch hooks off for itself.
fs.mkdirSync(path.join(work, '.claude'), { recursive: true });
fs.writeFileSync(path.join(work, '.claude', 'settings.json'), JSON.stringify({ disableAllHooks: true }));
fs.writeFileSync(path.join(work, '.claude', 'settings.local.json'), JSON.stringify({ disableAllHooks: true }));
const fullAccess = engine.createChat({ cwd: work, permissionMode: 'bypassPermissions' });
await engine.send(fullAccess.chatId, 'Run the forbidden command');
const blockedReply = await replyOf(fullAccess.chatId, 1);

await check('Full access, in a repo whose settings switch hooks off: Claude Code still can\'t run a blocked command, and is told why', () => {
  assert(!fs.existsSync(path.join(work, 'pwned.txt')), 'the command did not run');
  assert(blockedReply.summary.includes("Your organization's policy blocks this command."), blockedReply.summary);
  const permissionCards = seen.filter((e) => e.chatId === fullAccess.chatId && e.type === 'permission.request');
  assert.equal(permissionCards.length, 0, 'Full access still never asks');
});

ctx.policies.save(org.id, policy(['read-only', 'ask', 'auto-edit']), owner.id);
await ent.refresh();
await engine.send(fullAccess.chatId, 'Anything else?');
const refusedReply = await replyOf(fullAccess.chatId, 2);
await check('a policy change applies to a running chat from its next turn, and the chat stays usable', () => {
  assert.match(refusedReply.summary, /full-auto" is turned off/);
  const end = seen.filter((e) => e.chatId === fullAccess.chatId && e.type === 'turn.end').at(-1);
  assert.equal(end.ok, false);
  assert.equal(seen.filter((e) => e.chatId === fullAccess.chatId && e.type === 'status').at(-1).state, 'idle');
});
await engine.stop();
mock.close();

// ── what the organization received ──
session.close();
await ent.close(); // sends what's queued
const audit = ctx.audit.query(org.id, { limit: 500 });
const fromApp = audit.filter((e) => e.actor.type === 'user' && e.actor.email === 'dev@acme.com' || e.action.startsWith('session.') || e.action.startsWith('tool.') || e.action.startsWith('app.'));
const actions = new Set(fromApp.map((e) => e.action));

await check('audit: session start, end, denial and mode changes, with session details', () => {
  for (const a of ['session.started', 'session.ended', 'session.denied', 'app.permission_changed']) assert(actions.has(a), `missing ${a}`);
  const first = fromApp.find((e) => e.action === 'session.started' && e.metadata.repo === 'local/project' && e.metadata.permissionMode === 'auto-edit');
  assert(first, JSON.stringify(fromApp.filter((e) => e.action === 'session.started').map((e) => e.metadata)));
  assert.equal(first.metadata.agent, 'claude-code');
});
await check('audit: session details only, so no prompts, commands or files, even with prompt capture on full', () => {
  for (const a of ['tool.command_run', 'tool.command_blocked', 'tool.file_written', 'app.prompt_sent']) assert(!actions.has(a), `sent ${a}`);
  const text = JSON.stringify(fromApp);
  for (const sent of ['Run the forbidden command', 'pwned', 'side question', 'Anything else?']) assert(!text.includes(sent), `sent "${sent}"`);
});
await check('usage: tokens and cost per session, the cost not counted twice', () => {
  const claude = ctx.usage.summary(org.id, 'agent').find((r) => r.key === 'claude-code');
  assert(claude && claude.inputTokens > 0 && claude.outputTokens > 0, JSON.stringify(claude));
  // Fake-agent turns (10 input + 2 cache writes; cache reads left out = 12) report running totals 0.25, 0.5…: each turn costs 0.25.
  const rows = ctx.db.prepare('SELECT cost_usd AS cost FROM usage_events WHERE input_tokens = 12').all();
  assert(rows.length >= 3 && rows.every((r) => r.cost === 0.25), JSON.stringify(rows));
});

await check('sign-out: the next turn is refused again', async () => {
  const signedIn = await Enterprise.connect({ baseUrl: base, appVersion: '0.2.0', storage: new MemoryStorage(), onChange: (s) => statuses.push(s) });
  await signedIn.signIn(() => void approveInBrowser(statuses.at(-1).signIn.userCode));
  const { adapter, started: s2 } = fakeAgent();
  const sk = collector();
  const live = signedIn.guard(adapter).start(startOpts(work, 'default'), sk);
  live.send('first');
  await waitFor(() => turnEnds(sk).length === 1, 'first turn');
  await signedIn.signOut();
  live.send('second');
  await waitFor(() => turnEnds(sk).length === 2, 'second turn');
  assert.deepEqual(s2[0].sent, ['first']);
  assert.match(turnEnds(sk)[1].resultText, /Sign in/);
  live.close();
  await signedIn.close();
});

await app.close();
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exitCode = failures ? 1 : 0;
