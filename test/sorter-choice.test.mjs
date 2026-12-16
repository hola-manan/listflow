// Unit tests for which agent and model sort a chat's replies (src/categorize/sorter-choice.ts), and for the
// sorter running that choice (src/categorize/sort-replies.ts) with fake agents.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chooseSorter, sorterPreference, installedPreference, keepUninstalledPicks, sortersByChatAgent, AGENT_DEFAULT_MODEL, createSortReplies, SORTER_SYSTEM_PROMPT } from '../dist/categorize/index.js';
import { runOnce, prepareSession } from '../dist/categorize/run-once.js';
import { claudeAdapter, createAntigravityAdapter } from '../dist/adapters/index.js';

const agy = createAntigravityAdapter(['agy-not-installed']);
const installed = [claudeAdapter, agy];
const ANSWER = JSON.stringify({ summary: 'Done.', items: [{ category: 'built', title: 'Did it', quote: 'Done.', importance: 4 }], resolves: [] });

/** An agent that records how each session was started, and answers the sort (or fails when `fail(opts)` says so). */
function fakeAgent(id, { lightModels, fail } = {}) {
  const starts = [];
  return {
    starts,
    adapter: {
      id, label: id, capabilities: { captureProxy: false, livePermissions: false, fork: false, efforts: ['low'] }, models: () => [], lightModels,
      start(opts, sink) {
        starts.push(opts);
        return {
          send() {
            const error = fail?.(opts);
            setTimeout(() => sink.emit({ type: 'turn.end', ok: !error, resultText: error ?? ANSWER, usage: null, cumulativeCostUsd: null, durationMs: 1, numTurns: 1, raw: null }), 5);
          },
          interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close() {},
        };
      },
    },
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-sorter-'));
const ctxFor = (agent) => ({
  chat: { chatId: `chat-${agent}`, kind: 'chat', title: 't', agent, cwd: dir, permissionMode: 'bypassPermissions', createdAt: '', updatedAt: '' },
  outDir: path.join(dir, 'out'), publish() {}, sessionTokens: () => ({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 }),
});
let turnCount = 0;
const turnFor = () => {
  const turnId = `t${++turnCount}`;
  return { turnId, prompt: { original: 'Do it', sent: 'Do it' }, finalText: 'Done.', allText: ['Done.'], files: [], exchanges: [], usage: {}, costUsd: 0,
    events: [{ type: 'turn.start', turnId, at: new Date().toISOString() }] };
};
/** Runs one sort the way the engine does: the turn starts (the sorter is started), then its reply is refined. */
async function sortOnce(processor, agent) {
  const ctx = ctxFor(agent);
  const turn = turnFor();
  processor.onEvent({ type: 'turn.start', turnId: turn.turnId }, ctx);
  assert.equal(processor.shouldRefine(turn, ctx), true);
  return processor.refine(turn, ctx, { summary: 'Done.' }, new AbortController().signal);
}

const tests = {
  'by default a chat is sorted by its own agent, on that agent’s cheap model'() {
    assert.deepEqual(pick(chooseSorter(installed, 'claude')), ['claude', 'haiku', true]);
    assert.deepEqual(pick(chooseSorter(installed, 'antigravity')), ['antigravity', 'gemini-4-hydrogen-low', true]);
  },
  'a picked agent sorts every chat; a picked model is used as is'() {
    assert.deepEqual(pick(chooseSorter(installed, 'claude', { agent: 'antigravity' })), ['antigravity', 'gemini-4-hydrogen-low', true]);
    assert.deepEqual(pick(chooseSorter(installed, 'antigravity', { models: { antigravity: 'Gemini 3.8 Flash' } })), ['antigravity', 'Gemini 3.8 Flash', false]);
    assert.deepEqual(pick(chooseSorter(installed, 'claude', { models: { claude: AGENT_DEFAULT_MODEL } })), ['claude', undefined, false]);
    // A model picked for another agent doesn't apply.
    assert.deepEqual(pick(chooseSorter(installed, 'claude', { models: { antigravity: 'Gemini 3.8 Flash' } })), ['claude', 'haiku', true]);
  },
  'an agent that isn’t installed falls back to the chat’s own, then to the first there is'() {
    assert.deepEqual(pick(chooseSorter([claudeAdapter], 'claude', { agent: 'antigravity' })), ['claude', 'haiku', true]);
    assert.deepEqual(pick(chooseSorter([claudeAdapter], 'antigravity')), ['claude', 'haiku', true]);
    assert.equal(chooseSorter([], 'claude'), undefined);
  },
  'the setting from settings.json keeps only well-formed parts'() {
    assert.deepEqual(sorterPreference({ agent: 'antigravity', models: { claude: 'sonnet', antigravity: ' ', x: 3 } }), { agent: 'antigravity', models: { claude: 'sonnet' } });
    assert.deepEqual(sorterPreference({ agent: '', models: 'haiku' }), {});
    assert.deepEqual(sorterPreference(null), {});
  },
  'Settings: an uninstalled sorting agent isn’t shown, and a save keeps what was picked for it'() {
    const onlyClaude = [claudeAdapter];
    assert.deepEqual(installedPreference(onlyClaude, { agent: 'antigravity', models: { claude: 'sonnet' } }), { models: { claude: 'sonnet' } });
    assert.deepEqual(installedPreference(installed, { agent: 'antigravity' }), { agent: 'antigravity' });
    const before = { agent: 'antigravity', models: { antigravity: 'gemini-4-hydrogen-high', claude: 'sonnet' } };
    assert.deepEqual(keepUninstalledPicks(onlyClaude, { models: { claude: 'opus' } }, before), { agent: 'antigravity', models: { antigravity: 'gemini-4-hydrogen-high', claude: 'opus' } });
    // While it's installed, the save says it all: choosing "each chat's own agent" clears the pick.
    assert.deepEqual(keepUninstalledPicks(installed, {}, before), {});
  },
  'what the UI is told: who sorts each chat agent, its vendor and model'() {
    const sorters = sortersByChatAgent(installed, {});
    assert.deepEqual(sorters.claude, { agent: 'claude', label: 'Claude Code', vendor: 'Anthropic', model: 'haiku', modelLabel: 'Haiku', isDefaultModel: true });
    assert.deepEqual([sorters.antigravity.agent, sorters.antigravity.vendor, sorters.antigravity.modelLabel], ['antigravity', 'Google', 'Gemini 4 Hydrogen']);
    const picked = sortersByChatAgent(installed, { agent: 'antigravity', models: { antigravity: AGENT_DEFAULT_MODEL } });
    assert.deepEqual([picked.claude.agent, picked.claude.model, picked.claude.isDefaultModel], ['antigravity', undefined, false]);
    assert.deepEqual(sortersByChatAgent([], {}), {});
  },
  'a model id that could pass as a flag, or holds control characters, is dropped'() {
    assert.deepEqual(sorterPreference({ models: { claude: '--dangerously-skip-permissions', antigravity: 'x\ny', other: 'gemini-4-hydrogen-low' } }), { models: { other: 'gemini-4-hydrogen-low' } });
  },
  async 'a sorter whose process dies fails at once, not at the timeout'() {
    const dying = { ...fakeAgent('claude').adapter, start: (opts, sink) => {
      setTimeout(() => sink.emit({ type: 'error', message: 'Claude Code stopped unexpectedly.', where: 'claude', isFatal: true }), 5);
      return { send() {}, interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {}, setEffort: async () => {}, close() {} };
    } };
    const options = { cwd: dir, env: {}, job: { systemPrompt: 'x' }, prompt: 'Sort this', timeoutMs: 60_000 };
    const started = Date.now();
    await assert.rejects(runOnce(dying, options), /stopped unexpectedly/);
    // Started ahead of time (warm): it dies before the question exists, and the sort still fails straight away.
    const prepared = prepareSession(dying, options);
    await new Promise((r) => setTimeout(r, 30));
    await assert.rejects(runOnce(dying, options, prepared), /stopped unexpectedly/);
    assert(Date.now() - started < 5_000, 'waited for the timeout');
  },
  async 'agy turning the cheap model down is retried on its default; an error merely naming a model is not'() {
    const agyRefusal = 'invalid model selection (--model "x" --effort "low"): model x is not recognized as a known model or custom model in settings';
    const agyLike = fakeAgent('antigravity', { lightModels: [{ id: 'gemini-4-hydrogen-low', label: 'Hydrogen' }], fail: (o) => (o.model ? agyRefusal : undefined) });
    assert.equal((await sortOnce(createSortReplies({ adapters: [agyLike.adapter], env: {} }), 'antigravity')).isSorted, true);
    assert.deepEqual(agyLike.starts.map((o) => o.model), ['gemini-4-hydrogen-low', undefined]);
    const gateway = fakeAgent('claude', { lightModels: [{ id: 'haiku', label: 'Haiku' }], fail: () => 'Gateway policy blocked this request (model: haiku).' });
    await assert.rejects(sortOnce(createSortReplies({ adapters: [gateway.adapter], env: {} }), 'claude'), /Gateway policy/);
    assert.equal(gateway.starts.length, 1);
  },
  async 'the sorter runs as a read-only job on the chosen agent and model, even in a Full access chat'() {
    const claude = fakeAgent('claude', { lightModels: [{ id: 'haiku', label: 'Haiku' }] });
    const other = fakeAgent('antigravity', { lightModels: [{ id: 'gemini-4-hydrogen-low', label: 'Hydrogen' }] });
    const processor = createSortReplies({ adapters: [claude.adapter, other.adapter], env: {} });
    const result = await sortOnce(processor, 'claude');
    assert.equal(result.isSorted, true);
    assert.equal(other.starts.length, 0);
    const [opts] = claude.starts;
    assert.deepEqual([opts.model, opts.effort, opts.readOnly, opts.permissionMode], ['haiku', 'low', true, 'default']);
    assert.equal(opts.job.systemPrompt, SORTER_SYSTEM_PROMPT);
    assert.deepEqual(opts.job.readDirs, [path.join(dir, 'out')]);
    await sortOnce(processor, 'antigravity');
    assert.equal(other.starts[0].model, 'gemini-4-hydrogen-low');
  },
  async 'the setting is read for every sort: no restart needed'() {
    const claude = fakeAgent('claude', { lightModels: [{ id: 'haiku', label: 'Haiku' }] });
    const other = fakeAgent('antigravity');
    let preference = {};
    const processor = createSortReplies({ adapters: [claude.adapter, other.adapter], env: {}, preference: () => preference });
    await sortOnce(processor, 'claude');
    preference = { agent: 'antigravity' };
    await sortOnce(processor, 'claude');
    assert.deepEqual([claude.starts.length, other.starts.length], [1, 1]);
    assert.equal(other.starts[0].model, undefined, 'an agent with no light models sorts on its own default');
  },
  async 'an account without the default cheap model: the sort runs again on the agent’s default model'() {
    const claude = fakeAgent('claude', { lightModels: [{ id: 'haiku', label: 'Haiku' }], fail: (o) => (o.model ? 'There’s an issue with the selected model (haiku).' : undefined) });
    const result = await sortOnce(createSortReplies({ adapters: [claude.adapter], env: {} }), 'claude');
    assert.equal(result.isSorted, true);
    assert.deepEqual(claude.starts.map((o) => o.model), ['haiku', undefined]);
  },
  async 'a model the user picked is not swapped, and other failures are not retried'() {
    const picked = fakeAgent('claude', { lightModels: [{ id: 'haiku', label: 'Haiku' }], fail: () => 'Unknown model: sonet' });
    const p1 = createSortReplies({ adapters: [picked.adapter], env: {}, preference: () => ({ models: { claude: 'sonet' } }) });
    await assert.rejects(sortOnce(p1, 'claude'), /Unknown model/);
    assert.deepEqual(picked.starts.map((o) => o.model), ['sonet']);
    const broken = fakeAgent('claude', { lightModels: [{ id: 'haiku', label: 'Haiku' }], fail: () => 'Not signed in.' });
    await assert.rejects(sortOnce(createSortReplies({ adapters: [broken.adapter], env: {} }), 'claude'), /Not signed in/);
    assert.equal(broken.starts.length, 1);
  },
};

function pick(choice) { return [choice.adapter.id, choice.model, choice.isDefaultModel]; }

for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}
fs.rmSync(dir, { recursive: true, force: true });
