// Unit tests for processed history (src/core/processed-history.ts): how a finished turn is processed, how a
// turn's requests are rewritten, and where the cache markers go.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  processTurn, storedTurns, historyMessages, applyCacheTtl, TurnRewriter, HISTORY_NOTE, historyCutoffs, keptItems, sortedTurnText, unsortedTurnText,
} from '../dist/core/processed-history.js';
import { Store } from '../dist/core/store.js';

const base = { seq: 0, at: '', chatId: 'c', sessionId: null };
const ev = (fields) => ({ ...base, ...fields });
const turnEvents = (turnId, text, { final = 'Done.', end = true, retryOf, ok = true } = {}) => [
  ev({ type: 'turn.start', turnId, text, originalText: text, attachments: [], ...(retryOf ? { retryOf } : {}) }),
  ev({ type: 'assistant.message', messageId: `${turnId}m1`, model: 'x', content: [{ type: 'thinking', thinking: 'secret thoughts' }, { type: 'text', text: 'Looking.' }], usage: null, subagent: false, raw: null }),
  ev({ type: 'tool.call', toolUseId: `${turnId}u1`, name: 'Read', input: { file_path: '/p/a.ts' }, subagent: false }),
  ev({ type: 'tool.result', toolUseId: `${turnId}u1`, content: [{ type: 'text', text: 'line1\nline2' }], isError: false, subagent: false }),
  ev({ type: 'tool.call', toolUseId: `${turnId}u2`, name: 'Bash', input: { command: 'npm test', description: 'Run tests' }, subagent: false }),
  ev({ type: 'tool.result', toolUseId: `${turnId}u2`, content: [{ type: 'text', text: 'FAIL: 1 test' }], isError: true, subagent: false }),
  ev({ type: 'tool.call', toolUseId: `${turnId}u3`, name: 'Grep', input: { pattern: 'subagent-only' }, subagent: true }),
  ev({ type: 'tool.call', toolUseId: `${turnId}u4`, name: 'Write', input: { file_path: '/p/notes.md', content: 'a\nb' }, subagent: false }),
  ev({ type: 'tool.result', toolUseId: `${turnId}u4`, content: [{ type: 'text', text: 'ok' }], isError: false, subagent: false }),
  ...(end ? [ev({ type: 'turn.end', turnId, ok, resultText: final, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, durationMs: 1, numTurns: 1, files: [], raw: null })] : []),
];

// A request shaped like Claude Code 2.1's: billing header + two cached system blocks, then the conversation.
const SYSTEM = [{ type: 'text', text: 'x-anthropic-billing-header: cc' }, { type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Rules…', cache_control: { type: 'ephemeral' } }];
const TOOLS = [{ name: 'Write', input_schema: {} }];
const reminder = { type: 'text', text: '<system-reminder>\nCLAUDE.md says hi\n</system-reminder>' };
const env = { role: 'system', content: 'Environment: cwd /p' };
const rawTurn1 = [
  { role: 'user', content: [reminder, { type: 'text', text: 'Fix the bug' }] }, env,
  { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 'sig1' }, { type: 'tool_use', id: 'tu1', name: 'Write', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] },
];
const request = (messages, extra = {}) => ({ model: 'm', system: structuredClone(SYSTEM), tools: TOOLS, messages: structuredClone(messages), ...extra });
const withMarker = (m) => ({ ...m, content: (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content).map((b, i, all) => (i === all.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b)) });
const opening2 = { role: 'user', content: 'Now add a test' };
const call1 = request([...rawTurn1, withMarker(opening2)]);
const call2 = request([...rawTurn1, opening2, { role: 'assistant', content: [{ type: 'thinking', thinking: 'u', signature: 'sig2' }, { type: 'tool_use', id: 'tu2', name: 'Write', input: {} }] }, withMarker({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'ok' }] })]);
const entry = { turnId: 't1', user: 'Fix the bug', assistant: 'Fixed.\n\nWork log:\n- Wrote notes.md', by: 'default', at: '' };
const plan = (over = {}) => ({ prompt: 'Now add a test', ttl: '1h', entries: [entry], ...over });
const markers = (body) => {
  const out = [];
  const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (v.cache_control) out.push(v.cache_control); Object.values(v).forEach(walk); } };
  walk(body);
  return out;
};
/** The TTL of each marker in request order (tools, system, messages, then a top-level one, which lands on the last block). */
const ttlsInOrder = (body) => {
  const list = [...(body.tools ?? []), ...(body.system ?? []), ...body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))].filter((b) => b?.cache_control).map((b) => b.cache_control);
  if (body.cache_control) list.push(body.cache_control);
  return list.map((c) => c.ttl ?? '5m');
};
/** A rewriter for a split-cache turn that has already seen the turn's first call. */
const laterCall = () => {
  const r = new TurnRewriter(plan({ isTurnReplaced: true }));
  r.rewrite(structuredClone(call1));
  return r;
};
const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'cache_control' ? undefined : x)));
const asBlocks = (m) => ({ role: m.role, content: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content });

// A sorted reply as the sorter (agy) leaves it: one item of each kind, scores 1-5, one unscored.
const sortedReply = {
  turnId: 't1', summary: 'Fixed the bug.', by: 'sort-replies', isSorted: true, footer: 'Anything else?',
  items: [
    { id: 's1', category: 'built', title: 'Fixed the parser', description: 'I fixed the\n  parser.', file: 'src/parse.ts', facts: [{ label: 'Evidence', value: 'tests passed' }], scores: { importance: 5 } },
    { id: 's2', category: 'built', title: 'Renamed a helper', description: 'Renamed x to y.', scores: { importance: 3 } },
    { id: 's3', category: 'needs_you', title: 'Which branch?', description: 'Should I push to main?', scores: { importance: 4 } },
    { id: 's4', category: 'findings', kind: 'discovery', title: 'Old cache dir', description: 'The cache folder is unused.', scores: { importance: 2 } },
    { id: 's5', category: 'next', title: 'Add a test', description: 'Next I would add a test.', scores: { importance: 4 } },
    { id: 's6', category: 'bugs', kind: 'own', title: 'Wrong path', description: 'No such file', scores: { importance: 5 } },
    { id: 's7', category: 'bugs', kind: 'preexisting', title: 'Off by one', description: 'The loop skipped the last line.', scores: { importance: 5 } },
    { id: 's8', category: 'findings', kind: 'answer', title: 'No score', description: 'Unscored.' },
  ],
};

const tests = {
  'cutoffs: 4 by default for each category, set values kept within 1-5'() {
    assert.deepEqual(historyCutoffs(), { needs_you: 4, built: 4, findings: 4, next: 4 });
    assert.deepEqual(historyCutoffs({ findings: 2, next: 9, built: 'x', bugs: 1 }), { needs_you: 4, built: 4, findings: 2, next: 5 });
  },
  'cutoffs: anything not a number (a hand-edited settings file) gets the default, never 1'() {
    const defaults = { needs_you: 4, built: 4, findings: 4, next: 4 };
    for (const set of [null, 'x', 3, []]) assert.deepEqual(historyCutoffs(set), defaults, JSON.stringify(set));
    assert.deepEqual(historyCutoffs({ needs_you: null, built: '', findings: [], next: true }), defaults);
    assert.deepEqual(historyCutoffs({ next: 2.6 }), { ...defaults, next: 3 });
  },
  'kept items: 4 and 5 only by default; bugs and unscored items never'() {
    assert.deepEqual(keptItems(sortedReply.items).map((i) => i.id), ['s1', 's3', 's5']);
    assert.deepEqual(keptItems(sortedReply.items, { findings: 1, built: 3, next: 5 }).map((i) => i.id), ['s1', 's2', 's3', 's4']);
    assert(!keptItems(sortedReply.items, { needs_you: 1, built: 1, findings: 1, next: 1, bugs: 1 }).some((i) => i.category === 'bugs' || !i.scores));
  },
  'a sorted turn is the user’s message, then the kept items by category, nothing else'() {
    const [t] = storedTurns(turnEvents('t1', 'Fix the bug', { final: 'Fixed the bug.' }));
    const p = sortedTurnText(t.summary, sortedReply);
    assert.equal(p.user, 'Fix the bug');
    assert.equal(p.assistant, [
      'Needs you:\n- Which branch?: Should I push to main?',
      'Built:\n- Fixed the parser (src/parse.ts; evidence: tests passed): I fixed the parser.',
      'Next steps:\n- Add a test: Next I would add a test.',
    ].join('\n\n'));
    for (const left of ['Renamed', 'Old cache', 'Wrong path', 'Off by one', 'Unscored', 'Fixed the bug.', 'Work log', 'npm test', 'Anything else?']) assert(!p.assistant.includes(left), left);
  },
  'a sorted turn with nothing above the cutoff says so; the user’s own answers during the turn stay'() {
    const events = [
      ...turnEvents('t1', 'Pick a colour').slice(0, -1),
      ev({ type: 'permission.request', requestId: 'r1', toolName: 'AskUserQuestion', input: {} }),
      ev({ type: 'permission.resolved', requestId: 'r1', decision: 'allow', by: 'ui', answers: { 'Which colour?': 'Blue' } }),
      ...turnEvents('t1', 'Pick a colour').slice(-1),
    ];
    const [t] = storedTurns(events);
    const p = sortedTurnText(t.summary, { ...sortedReply, items: sortedReply.items.filter((i) => i.category === 'bugs') });
    assert.equal(p.assistant, 'During the turn:\n- The user answered: Which colour? → Blue');
    const [plain] = storedTurns(turnEvents('t1', 'q'));
    assert.equal(sortedTurnText(plain.summary, { ...sortedReply, items: [] }).assistant, '(Nothing in this reply passed the importance cutoff.)');
  },
  'a turn that couldn’t be sorted is the user’s message and the final reply, without the work log'() {
    const [t] = storedTurns(turnEvents('t1', 'Fix the bug', { final: 'Fixed it.' }));
    assert.deepEqual(unsortedTurnText(t.summary), { user: 'Fix the bug', assistant: 'Fixed it.' });
    assert.match(unsortedTurnText(storedTurns(turnEvents('t1', 'q', { ok: false, final: 'Rate limited' }))[0].summary).assistant, /ended early/);
  },
  'entries made before sorted history (by "default") are replaced; current ones never are'() {
    const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'weft-ph-')));
    store.saveChat({ chatId: 'c', kind: 'chat', title: 't', agent: 'claude', cwd: '/', permissionMode: 'default', createdAt: '', updatedAt: '' });
    assert.equal(store.appendProcessedTurn('c', { turnId: 't1', user: 'u', assistant: 'old', by: 'default', at: '' }), true);
    assert.equal(store.appendProcessedTurn('c', { turnId: 't1', user: 'u', assistant: 'new', by: 'sorted', at: '' }), true);
    assert.equal(store.appendProcessedTurn('c', { turnId: 't1', user: 'u', assistant: 'newer', by: 'reply', at: '' }), false);
    assert.deepEqual(store.readProcessedHistory('c').map((e) => e.assistant), ['old', 'new']);
  },
  'a turn is processed into what was asked, the answer and a short work log'() {
    const [t] = storedTurns(turnEvents('t1', 'Fix the bug', { final: 'Fixed it.' }));
    const p = processTurn(t.summary);
    assert.equal(p.user, 'Fix the bug');
    assert.match(p.assistant, /^Fixed it\.\n\nWork log:\n/);
    for (const part of ['- Read /p/a.ts', '- Wrote /p/notes.md (2 lines)', 'npm test', 'FAIL: 1 test', 'notes.md']) assert(p.assistant.includes(part), part);
    assert(!p.assistant.includes('secret thoughts') && !p.assistant.includes('subagent-only') && !p.assistant.includes('line2'));
  },
  'processing is deterministic, so the cached prefix never changes'() {
    const events = turnEvents('t1', 'Fix the bug');
    assert.deepEqual(processTurn(storedTurns(events)[0].summary), processTurn(storedTurns(structuredClone(events))[0].summary));
  },
  'a cut-off turn and a failed turn say so'() {
    assert.match(processTurn(storedTurns(turnEvents('t1', 'q', { end: false }))[0].summary).assistant, /cut off/);
    assert.match(processTurn(storedTurns(turnEvents('t1', 'q', { ok: false, final: 'Rate limited' }))[0].summary).assistant, /ended early/);
  },
  'a turn that ran again on another agent is left out (its retry holds the request)'() {
    const turns = storedTurns([...turnEvents('t1', 'q', { ok: false }), ...turnEvents('t2', 'q', { retryOf: 't1' })]);
    assert.deepEqual(turns.map((t) => t.turnId), ['t2']);
  },
  'history is one user/assistant pair per turn, the note and preamble once at the start'() {
    const msgs = historyMessages([entry, { ...entry, turnId: 't2', user: 'Second' }], { reminders: [reminder], system: [env] });
    assert.deepEqual(msgs.map((m) => m.role), ['user', 'system', 'assistant', 'user', 'assistant']);
    assert.deepEqual(msgs[0].content.map((b) => b.text), [reminder.text, HISTORY_NOTE, 'Fix the bug']);
    assert.deepEqual(msgs[3].content, [{ type: 'text', text: 'Second' }]);
    assert(!JSON.stringify(msgs).includes('tool_use'));
  },
  'the first call of a turn swaps earlier turns for processed history, keeping the preamble'() {
    const r = new TurnRewriter(plan());
    const out = r.rewrite(structuredClone(call1));
    assert.equal(out.note.history, 'processed');
    const m = out.body.messages;
    assert.deepEqual(m.map((x) => x.role), ['user', 'system', 'assistant', 'user']);
    assert.equal(m[0].content[0].text, reminder.text);
    assert.equal(m[0].content[1].text, HISTORY_NOTE);
    assert.deepEqual(strip(m[1]), env);
    assert(!JSON.stringify(m).includes('sig1') && !JSON.stringify(m).includes('tu1'));
    assert.deepEqual(m[3], { ...withMarker(opening2), content: [{ type: 'text', text: 'Now add a test', cache_control: { type: 'ephemeral', ttl: '1h' } }] });
    assert.equal(out.note.messagesIn, 6);
    assert.equal(out.note.messagesSent, 4);
  },
  'later calls of the turn get the same prefix and the turn’s own messages untouched'() {
    const r = new TurnRewriter(plan());
    const a = r.rewrite(structuredClone(call1)).body.messages;
    const b = r.rewrite(structuredClone(call2)).body.messages;
    assert.deepEqual(strip(b.slice(0, 3)), strip(a.slice(0, 3)));
    assert.deepEqual(strip(b.slice(3)).map(asBlocks), strip(call2.messages.slice(5)).map(asBlocks));
    assert.equal(b[4].content[0].signature, 'sig2');
    assert.equal(r.summary().mode, 'processed');
    assert.equal(r.summary().calls, 2);
  },
  'cache: one marker after the processed history, at most 4 in all, every one for an hour'() {
    const r = new TurnRewriter(plan());
    for (const call of [call1, call2]) {
      const body = r.rewrite(structuredClone(call)).body;
      const all = markers(body);
      assert(all.length <= 4, `${all.length} markers`);
      assert(all.every((c) => c.ttl === '1h'));
      assert.deepEqual(body.messages[2].content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' });
      assert(body.messages.at(-1).content.at(-1).cache_control, 'the newest message keeps its marker');
    }
    const crowded = request([...rawTurn1, withMarker(opening2)], { tools: [{ ...TOOLS[0], cache_control: { type: 'ephemeral' } }] });
    crowded.messages[4] = withMarker(crowded.messages[4]);
    assert(markers(new TurnRewriter(plan()).rewrite(crowded).body).length <= 4);
  },
  '5-minute mode leaves Claude Code’s markers as they are'() {
    const body = new TurnRewriter(plan({ ttl: '5m' })).rewrite(structuredClone(call1)).body;
    assert(markers(body).every((c) => c.ttl === undefined));
    assert.deepEqual(body.messages[2].content.at(-1).cache_control, { type: 'ephemeral' });
  },
  'with processed history off the turn goes raw, still with 1-hour markers'() {
    const r = new TurnRewriter(plan({ entries: undefined, rawReason: 'processed history is off' }));
    const out = r.rewrite(structuredClone(call1));
    assert.equal(out.note.history, 'raw');
    assert.deepEqual(strip(out.body.messages), strip(call1.messages));
    assert(markers(out.body).every((c) => c.ttl === '1h'));
    assert.deepEqual(r.summary(), { mode: 'raw', entries: 0, calls: 1, reason: 'processed history is off' });
  },
  'calls that aren’t the main agent’s are forwarded untouched'() {
    const r = new TurnRewriter(plan());
    assert.equal(r.rewrite(request([{ role: 'user', content: 'Write a title' }], { tools: undefined })), null, 'title call before the turn starts');
    r.rewrite(structuredClone(call1));
    assert.equal(r.rewrite({ ...structuredClone(call2), system: [{ type: 'text', text: 'You are a subagent.' }] }), null, 'subagent');
    assert.equal(r.rewrite({ model: 'm' }), null, 'not a messages request');
  },
  'a fresh Claude session with no earlier messages isn’t given history'() {
    const out = new TurnRewriter(plan()).rewrite(request([withMarker(opening2)]));
    assert.equal(out.note.history, 'raw');
    assert.equal(out.body.messages.length, 1);
  },
  'if the turn’s first message disappears (compaction mid-turn), the call goes raw'() {
    const r = new TurnRewriter(plan());
    r.rewrite(structuredClone(call1));
    const out = r.rewrite(request([{ role: 'user', content: 'Summary of everything' }, { role: 'assistant', content: 'ok' }, withMarker({ role: 'user', content: 'go on' })]));
    assert.equal(out.note.history, 'raw');
    assert.equal(r.summary().mode, 'mixed');
  },
  'a message sent while Claude was working (inside a tool’s result): the whole turn goes raw, so the result keeps its call'() {
    // Claude Code puts a message typed mid-turn next to the running tool's result; the engine starts a turn for it.
    const working = { role: 'assistant', content: [{ type: 'tool_use', id: 'tu9', name: 'Write', input: {} }] };
    const midTurn = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu9', content: 'ok' }, { type: 'text', text: 'The user sent a new message while you were working: Now add a test' }] };
    const r = new TurnRewriter(plan());
    const first = request([...rawTurn1, working, withMarker(midTurn)]);
    const out = r.rewrite(structuredClone(first));
    assert.equal(out.note.history, 'raw');
    assert.match(out.note.reason, /while Claude was working/);
    assert.deepEqual(strip(out.body.messages), strip(first.messages));
    const loop = request([...rawTurn1, working, midTurn, { role: 'assistant', content: [{ type: 'tool_use', id: 'tu10', name: 'Write', input: {} }] }, withMarker({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu10', content: 'ok' }] })]);
    assert.equal(r.rewrite(loop).note.history, 'raw');
    assert.deepEqual(r.summary(), { mode: 'raw', entries: 0, calls: 2, reason: 'the message was sent while Claude was working, next to a tool’s result' });
  },
  'a message that arrives on its own after a tool’s result is still processed'() {
    const done = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu9', name: 'Write', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu9', content: 'ok' }] }];
    const out = new TurnRewriter(plan()).rewrite(request([...rawTurn1, ...done, withMarker(opening2)]));
    assert.equal(out.note.history, 'processed');
    // The cut drops the finished call and its result together; the turn opens with the message alone.
    assert.deepEqual(strip(out.body.messages.at(-1)), { role: 'user', content: [{ type: 'text', text: 'Now add a test' }] });
    assert(!JSON.stringify(out.body.messages).includes('tu9'));
  },
  'split cache, consecutive turns: system prompt and processed turns for an hour, the running turn for 5 minutes'() {
    // Turn 2: one entry. Its calls: the opening message, then a tool call and its result.
    const r2 = new TurnRewriter(plan({ isTurnReplaced: true }));
    const turn2 = [call1, call2].map((c) => r2.rewrite(structuredClone(c)).body);
    for (const body of turn2) {
      assert.deepEqual(body.system.filter((b) => b.cache_control).map((b) => b.cache_control), [{ type: 'ephemeral', ttl: '1h' }, { type: 'ephemeral', ttl: '1h' }]);
      assert.deepEqual(body.messages[2].content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' }, 'the processed history: 1 hour');
      assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' }, 'the turn’s newest block: 5 minutes');
      assert.equal(markers(body).length, 4);
      assert(ttlsInOrder(body).join() === ['1h', '1h', '1h', '5m'].join(), ttlsInOrder(body).join());
    }
    // The 5-minute marker follows the tail: on the opening message at the first call, on the tool's result at the next.
    assert(asBlocks(turn2[0].messages[3]).content.at(-1).cache_control);
    assert(!asBlocks(turn2[1].messages[3]).content.some((b) => b.cache_control), 'the opening message lost its marker once the tail moved on');
    assert.deepEqual(turn2[1].messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });

    // Turn 3: turn 2 is now an entry. Earlier entries are byte for byte the same, the marker moves to the new one.
    const entry2 = { turnId: 't2', user: 'Now add a test', assistant: 'Built:\n- Added a test', by: 'sorted', at: '' };
    const raw3 = [...call2.messages.slice(0, -1), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'ok' }] }, { role: 'assistant', content: [{ type: 'text', text: 'Added.' }] }];
    const opening3 = { role: 'user', content: 'Now run it' };
    const r3 = new TurnRewriter({ prompt: 'Now run it', ttl: '1h', entries: [entry, entry2], isTurnReplaced: true });
    const turn3 = r3.rewrite(request([...raw3, withMarker(opening3)])).body;
    assert.equal(JSON.stringify(strip(turn3.messages.slice(0, 3))), JSON.stringify(strip(turn2[0].messages.slice(0, 3))), 'turn 2’s cached prefix, unchanged');
    assert(!turn3.messages[2].content.some((b) => b.cache_control), 'the older entry no longer carries the marker');
    assert.deepEqual(turn3.messages[4].content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' }, 'the newly processed turn: written for an hour');
    assert.deepEqual(turn3.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' }, 'the new turn: 5 minutes');
    assert.equal(ttlsInOrder(turn3).join(), '1h,1h,1h,5m');
  },
  'split cache: a turn whose request has no marker of its own gets one on its newest block (not a thinking block)'() {
    const bare = structuredClone(call2);
    bare.messages.at(-1).content = bare.messages.at(-1).content.map(({ cache_control: _c, ...b }) => b);
    const body = laterCall().rewrite(bare).body;
    assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });
    // The newest message ends in thinking: the marker goes on the block before it.
    const thinkingLast = applyCacheTtl({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'thinking', thinking: 't', signature: 's' }] }] }, '1h', -1, true);
    assert.deepEqual(thinkingLast.messages[1].content.map((b) => b.cache_control), [{ type: 'ephemeral' }, undefined]);
  },
  'split cache: Claude Code’s own 1-hour marker on the turn becomes 5 minutes; a top-level automatic marker stays 5 minutes'() {
    const hour = structuredClone(call2);
    hour.messages.at(-1).content.at(-1).cache_control = { type: 'ephemeral', ttl: '1h' };
    const body = laterCall().rewrite(hour).body;
    assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });
    const top = { ...structuredClone(call1), cache_control: { type: 'ephemeral', ttl: '1h' } };
    top.messages[top.messages.length - 1] = { role: 'user', content: 'Now add a test' };
    const out = new TurnRewriter(plan({ isTurnReplaced: true })).rewrite(top).body;
    assert.deepEqual(out.cache_control, { type: 'ephemeral' }, 'automatic caching marks the last block: the turn');
    assert.equal(markers(out).filter((c) => c.ttl === undefined).length, 1, 'no second tail marker next to the automatic one');
    assert(markers(out).length <= 4);
  },
  'split cache: the first turn of a chat (nothing to process yet) still keeps its own messages at 5 minutes'() {
    const first = request([{ role: 'user', content: [reminder, { type: 'text', text: 'Fix the bug', cache_control: { type: 'ephemeral' } }] }, env]);
    const out = new TurnRewriter({ prompt: 'Fix the bug', ttl: '1h', rawReason: 'no earlier turns', isTurnReplaced: true }).rewrite(first);
    assert.equal(out.note.history, 'raw');
    assert.equal(ttlsInOrder(out.body).join(), '1h,1h,5m');
  },
  'split cache: crowded requests keep the history marker and the newest turn marker, within 4'() {
    const crowded = request([...rawTurn1, withMarker(opening2), { role: 'assistant', content: [{ type: 'tool_use', id: 'tu2', name: 'Write', input: {} }] }, withMarker({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'ok' }] })], { tools: [{ ...TOOLS[0], cache_control: { type: 'ephemeral' } }] });
    const body = laterCall().rewrite(crowded).body;
    assert.equal(markers(body).length, 4);
    assert.deepEqual(body.messages[2].content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral' });
    const order = ttlsInOrder(body);
    assert.equal(order.lastIndexOf('1h') < order.indexOf('5m'), true, order.join());
  },
  'split cache, crowded with a top-level marker: the automatic marker is never dropped, order stays 1h before 5m'() {
    const body = {
      cache_control: { type: 'ephemeral' },
      tools: [{ name: 't', cache_control: { type: 'ephemeral' } }],
      system: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'b', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'earlier' }] }, { role: 'assistant', content: [{ type: 'text', text: 'entry' }] },
        { role: 'user', content: [{ type: 'text', text: 'now', cache_control: { type: 'ephemeral' } }] },
      ],
    };
    const out = applyCacheTtl(body, '1h', 1, true);
    assert.deepEqual(out.cache_control, { type: 'ephemeral' }, 'the automatic marker stays, at 5 minutes');
    assert.deepEqual(out.messages[1].content[0].cache_control, { type: 'ephemeral', ttl: '1h' }, 'the history marker stays, at 1 hour');
    assert.equal(ttlsInOrder(out).length, 4);
    const order = ttlsInOrder(out);
    assert(order.lastIndexOf('1h') < order.indexOf('5m'), order.join());
  },
  'split cache, raw turn with earlier raw turns: every message marker is the turn’s own (5 minutes), the system prompt 1 hour'() {
    const body = {
      system: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'one', cache_control: { type: 'ephemeral' } }] }, { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        { role: 'user', content: [{ type: 'text', text: 'two', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
      ],
    };
    assert.equal(ttlsInOrder(applyCacheTtl(body, '1h', -1, true)).join(), '1h,5m,5m');
  },
  'split cache: a plain-string opening message gets the turn’s marker; an empty text block never does'() {
    const asString = applyCacheTtl({ messages: [{ role: 'user', content: [{ type: 'text', text: 'entry' }] }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, { role: 'user', content: 'Now add a test' }] }, '1h', 1, true);
    assert.deepEqual(asString.messages[2].content, [{ type: 'text', text: 'Now add a test', cache_control: { type: 'ephemeral' } }]);
    assert.equal(ttlsInOrder(asString).join(), '1h,5m');
    const emptyLast = applyCacheTtl({ messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }, { type: 'text', text: '' }] }] }, '1h', -1, true);
    assert.deepEqual(emptyLast.messages[0].content.map((b) => b.cache_control), [{ type: 'ephemeral' }, undefined]);
  },
  '5-minute mode: the history marker matches a 1-hour top-level marker after it'() {
    const body = {
      cache_control: { type: 'ephemeral', ttl: '1h' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'earlier' }] }, { role: 'assistant', content: [{ type: 'text', text: 'entry' }] }, { role: 'user', content: [{ type: 'text', text: 'now' }] }],
    };
    assert.equal(ttlsInOrder(applyCacheTtl(body, '5m', 1, true)).join(), '1h,1h');
  },
  '5-minute mode and processed history off are unchanged by the split'() {
    assert(markers(new TurnRewriter(plan({ ttl: '5m', isTurnReplaced: true })).rewrite(structuredClone(call1)).body).every((c) => c.ttl === undefined));
    assert(markers(new TurnRewriter(plan({ entries: undefined, rawReason: 'processed history is off' })).rewrite(structuredClone(call1)).body).every((c) => c.ttl === '1h'));
  },
  'applyCacheTtl with no history only sets the TTL'() {
    const body = applyCacheTtl(structuredClone(call1), '1h');
    assert.equal(markers(body).length, 3);
    assert(markers(body).every((c) => c.ttl === '1h'));
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}
if (failed) { console.log(`${failed} failed`); process.exit(1); }
