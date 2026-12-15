// Unit tests for which agent and model sort a chat's replies (src/categorize/sorter-choice.ts), and for the
// sorter running that choice (src/categorize/sort-replies.ts) with fake agents.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chooseSorter, sorterPreference, AGENT_DEFAULT_MODEL, createSortReplies, SORTER_SYSTEM_PROMPT } from '../dist/categorize/index.js';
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-sorter-'));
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
    assert.deepEqual(pick(chooseSorter(installed, 'antigravity')), ['antigravity', 'Gemini 4 Hydrogen', true]);
  },
  'a picked agent sorts every chat; a picked model is used as is'() {
    assert.deepEqual(pick(chooseSorter(installed, 'claude', { agent: 'antigravity' })), ['antigravity', 'Gemini 4 Hydrogen', true]);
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
  async 'the sorter runs as a read-only job on the chosen agent and model, even in a Full access chat'() {
    const claude = fakeAgent('claude', { lightModels: [{ id: 'haiku', label: 'Haiku' }] });
    const other = fakeAgent('antigravity', { lightModels: [{ id: 'Gemini 4 Hydrogen', label: 'Hydrogen' }] });
    const processor = createSortReplies({ adapters: [claude.adapter, other.adapter], env: {} });
    const result = await sortOnce(processor, 'claude');
    assert.equal(result.isSorted, true);
    assert.equal(other.starts.length, 0);
    const [opts] = claude.starts;
    assert.deepEqual([opts.model, opts.effort, opts.readOnly, opts.permissionMode], ['haiku', 'low', true, 'default']);
    assert.equal(opts.job.systemPrompt, SORTER_SYSTEM_PROMPT);
    assert.deepEqual(opts.job.readDirs, [path.join(dir, 'out')]);
    await sortOnce(processor, 'antigravity');
    assert.equal(other.starts[0].model, 'Gemini 4 Hydrogen');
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
