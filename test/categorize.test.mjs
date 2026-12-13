// Unit tests for sorting replies (src/categorize/), answering Claude's
// questions (src/adapters/claude-permissions.ts) and the whole-chat roll-up
// (ui/src/categories.js).
import assert from 'node:assert/strict';
import { turnTranscript, sortPrompt, parseSortReply, SortReplyError, nextOpenItems, INLINE_TURN_BYTES } from '../dist/categorize/index.js';
import { OK_OUTPUT_CHARS } from '../dist/categorize/transcript.js';
import { toPermissionResult } from '../dist/adapters/claude-permissions.js';
import { planFromChat } from '../dist/core/plan.js';
import { permissionInput } from '../dist/electron/permission-input.js';
import { Store } from '../dist/core/store.js';
import { unsortedTurns } from '../dist/core/stored-turns.js';
import { openItemsBefore } from '../dist/categorize/sort-replies.js';
import { createSortQueue } from '../dist/categorize/sort-queue.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rollUp, groupReply, passesImportance, defaultsAt, replyImportance, recordDefaults, IMPORTANCE_HISTORY_LIMIT, MIN_IMPORTANCE } from '../ui/src/categories.js';

const base = { seq: 0, at: '', chatId: 'c', sessionId: null };
const ev = (fields) => ({ ...base, ...fields });
const text = (t, subagent = false) => ev({ type: 'assistant.message', messageId: 'm', model: 'x', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: t }], usage: null, subagent, raw: null });
const call = (id, name, input) => ev({ type: 'tool.call', toolUseId: id, name, input, subagent: false });
const result = (id, content, isError = false) => ev({ type: 'tool.result', toolUseId: id, content, isError, subagent: false });
const FINAL = 'Fixed the **login** bug in `auth.ts`.\n\nWant me to add a test?';
const turn = [
  text('I\'ll start with the auth module.'),
  call('u1', 'Bash', { command: 'cd ui/src && cat a.js' }),
  result('u1', 'cd: ui/src: No such file or directory', true),
  call('u2', 'Read', { file_path: 'auth.ts' }),
  result('u2', [{ type: 'text', text: 'x'.repeat(OK_OUTPUT_CHARS + 50) }]),
  call('u3', 'Write', { file_path: 'big.ts', content: 'y'.repeat(1000) }),
  text('subagent chatter', true),
  text(FINAL),
];
const noSave = () => { throw new Error('should not save a short turn'); };
const parseContext = (transcript, extra = {}) => ({ transcript, files: [{ path: 'src/auth.ts', added: 4, removed: 1 }], openItemRefs: new Map([['O1', 't0:s3']]), fallbackSummary: 'Plain summary', ...extra });

const tests = {
  'transcript: prompt, notes, calls, results and the final reply, in order'() {
    const { entries } = turnTranscript({ prompt: 'Fix login', events: turn, finalText: FINAL });
    assert.deepEqual(entries.map((e) => e.split('\n')[0]), [
      '## User', '## Agent note', '## Tool call: Bash', '## Tool result (error)', '## Tool call: Read',
      `## Tool result (${OK_OUTPUT_CHARS + 50} characters; first ${OK_OUTPUT_CHARS} shown)`, '## Tool call: Write', '## Agent final reply',
    ]);
  },
  'transcript: errors in full, long output and long arguments cut, subagents and thinking left out'() {
    const t = turnTranscript({ prompt: 'Fix login', events: turn, finalText: FINAL });
    const short = t.entries.join('\n'), full = t.fullEntries.join('\n');
    assert(short.includes('cd: ui/src: No such file or directory'));
    assert(!short.includes('x'.repeat(OK_OUTPUT_CHARS + 1)) && full.includes('x'.repeat(OK_OUTPUT_CHARS + 50)));
    assert(!short.includes('y'.repeat(400)) && full.includes('y'.repeat(1000)));
    assert(!full.includes('subagent chatter'));
  },
  'prompt: instructions, open items, then the turn'() {
    const p = sortPrompt({ transcript: turnTranscript({ prompt: 'Fix login', events: turn, finalText: FINAL }), openItems: [{ label: 'O1', category: 'next', title: 'Add a test' }], saveFullTranscript: noSave });
    assert.match(p, /^You sort one turn of a coding session/);
    assert(p.includes('Earlier open items:\nO1 [next] Add a test'));
    assert(p.endsWith(`## Agent final reply\n${FINAL}\n</turn>`));
  },
  'prompt: a huge turn keeps the prompt and final reply and points to the full file'() {
    const many = Array.from({ length: 400 }, (_, i) => result(`r${i}`, `error ${i} `.repeat(60), true));
    let saved = '';
    const p = sortPrompt({ transcript: turnTranscript({ prompt: 'Fix login', events: many, finalText: FINAL }), openItems: [], saveFullTranscript: (t) => { saved = t; return '/tmp/full.md'; } });
    assert(Buffer.byteLength(p) < INLINE_TURN_BYTES + 5000, `${Buffer.byteLength(p)} bytes`);
    assert(p.includes('## User\nFix login') && p.includes('/tmp/full.md') && p.includes('error 399') && !p.includes('error 0 '));
    assert(p.includes(`## Agent final reply\n${FINAL}`) && saved.includes('error 0 '));
  },
  'parse: fenced JSON; quotes checked ignoring markdown and spacing; files get the real diff'() {
    const transcript = turnTranscript({ prompt: 'Fix login', events: turn, finalText: FINAL }).fullEntries.join('\n\n');
    const answer = 'Sure:\n```json\n' + JSON.stringify({
      summary: 'Fixed the login bug in auth.ts.',
      items: [
        { category: 'built', title: 'Fixed login', quote: 'Fixed the login   bug in auth.ts.', importance: 9, files: ['auth.ts'], evidence: 'not run' },
        { category: 'needs_you', title: 'Test?', quote: '"Want me to add a test?"', importance: 0 },
        { category: 'bugs', kind: 'own', title: 'Wrong folder', quote: 'cd: ui/src: No such file or directory' },
        { category: 'findings', kind: 'weird', title: 'Invented', quote: 'The moon is cheese.' },
        { category: 'narration', title: 'x', quote: 'x' },
        { title: 'no category' },
        'not an object',
      ],
      resolves: ['O1', 'O9', 4],
    }) + '\n```';
    const r = parseSortReply(answer, parseContext(transcript));
    assert.equal(r.summary, 'Fixed the login bug in auth.ts.');
    assert.deepEqual(r.items.map((i) => [i.category, i.kind, i.isVerbatim, i.scores.importance]), [
      ['built', undefined, true, 5], ['needs_you', undefined, true, 1], ['bugs', 'own', true, 3], ['findings', 'answer', false, 3],
    ]);
    assert.deepEqual([r.items[0].file, r.items[0].diff, r.items[0].facts], ['src/auth.ts', { added: 4, removed: 1 }, [{ label: 'Evidence', value: 'not run' }]]);
    assert.deepEqual(r.resolves, ['t0:s3']);
    assert.equal(r.isSorted, true);
  },
  'parse: a summary that is not in the turn falls back; unclear bugs stay visible'() {
    const r = parseSortReply(JSON.stringify({ summary: 'Made up', items: [{ category: 'bugs', title: 'b', quote: '' }] }), parseContext('real text'));
    assert.equal(r.summary, 'Plain summary');
    assert.deepEqual([r.items[0].kind, r.items[0].isVerbatim, r.items[0].description], ['preexisting', undefined, undefined]);
  },
  'parse: no JSON, broken JSON, or no items list is an error'() {
    for (const bad of ['no json here', '{"items": [', '{"summary": "x"}', '[1, 2]']) assert.throws(() => parseSortReply(bad, parseContext('')), SortReplyError, bad);
  },
  'open items: settled ones go, new Needs you / next join, oldest dropped past the cap'() {
    const stored = [{ ref: 't0:s1', category: 'needs_you', title: 'Old question' }, { ref: 't0:s2', category: 'next', title: 'Old step' }];
    const next = nextOpenItems(stored, { items: [{ id: 's1', category: 'built', title: 'b' }, { id: 's2', category: 'next', title: 'New step' }], resolves: ['t0:s1'] }, 't1');
    assert.deepEqual(next, [{ ref: 't0:s2', category: 'next', title: 'Old step' }, { ref: 't1:s2', category: 'next', title: 'New step' }]);
    const many = Array.from({ length: 30 }, (_, i) => ({ ref: `t:${i}`, category: 'next', title: String(i) }));
    assert.equal(nextOpenItems(many, { items: [] }, 't2').length, 20);
    assert.equal(nextOpenItems(many, { items: [] }, 't2')[0].ref, 't:10');
  },
  'open items, older reply sorted late: it sees only earlier turns\' items, and its own land in turn order'() {
    const stored = [
      { ref: 't1:s1', category: 'needs_you', title: 'From turn 1', startedAt: '2026-01-01T00:01:00Z' },
      { ref: 't3:s1', category: 'needs_you', title: 'From turn 3', startedAt: '2026-01-01T00:03:00Z' },
      { ref: 'old:s1', category: 'next', title: 'Written before times were kept' },
    ];
    const turn2 = '2026-01-01T00:02:00Z';
    assert.deepEqual(openItemsBefore(stored, turn2).map((o) => o.ref), ['t1:s1', 'old:s1']);
    const next = nextOpenItems(stored, { items: [{ id: 's1', category: 'next', title: 'From turn 2' }], resolves: ['t1:s1'] }, 't2', turn2);
    assert.deepEqual(next.map((o) => o.ref), ['old:s1', 't2:s1', 't3:s1']);
  },
  async 'sort queue: one per chat, a global limit, and the just-finished reply first'() {
    const queue = createSortQueue(3); // older replies get 2 of the 3 slots
    const order = [];
    let running = 0, most = 0;
    const gates = [];
    const job = (name) => () => new Promise((resolve) => {
      running++; most = Math.max(most, running); order.push(name);
      gates.push(() => { running--; resolve(name); });
    });
    const done = [queue.add('a', false, job('a-old-1')), queue.add('a', false, job('a-old-2')), queue.add('a', true, job('a-new')),
      queue.add('b', false, job('b-1')), queue.add('c', false, job('c-1'))];
    const settle = async () => { while (gates.length) { gates.shift()(); await new Promise((r) => setTimeout(r, 0)); } };
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(order, ['a-old-1', 'b-1'], 'a\'s second job waits for its first; c waits: the last slot is kept for a just-finished reply');
    for (let i = 0; i < 10 && order.length < 5; i++) await settle();
    await settle();
    assert.deepEqual(order, ['a-old-1', 'b-1', 'a-new', 'c-1', 'a-old-2']);
    assert.equal(most, 3);
    assert.deepEqual(await Promise.all(done), ['a-old-1', 'a-old-2', 'a-new', 'b-1', 'c-1']);
    await assert.rejects(queue.add('a', true, async () => { throw new Error('boom'); }), /boom/);
  },
  async 'sort queue: a new reply starts at once even while older replies fill the slots they may use; chats take turns'() {
    const queue = createSortQueue(3);
    const order = [];
    const gates = [];
    const job = (name) => () => new Promise((resolve) => { order.push(name); gates.push(() => resolve(name)); });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    for (let i = 1; i <= 4; i++) { void queue.add('a', false, job(`a${i}`)); void queue.add('c', false, job(`c${i}`)); }
    await tick();
    assert.deepEqual(order, ['a1', 'c1'], 'older replies leave the last slot free');
    const urgent = queue.add('b', true, job('b-new'));
    await tick();
    assert.deepEqual(order, ['a1', 'c1', 'b-new'], 'no older reply had to finish first');
    while (gates.length) { gates.shift()(); await tick(); await tick(); }
    assert.equal(await urgent, 'b-new');
    assert.deepEqual(order.slice(3), ['a2', 'c2', 'a3', 'c3', 'a4', 'c4'], 'a and c alternate');
  },
  async 'sort queue: with one slot, older replies still run'() {
    const queue = createSortQueue(1);
    assert.equal(await queue.add('a', false, async () => 'ran'), 'ran');
  },
  'question answers go into the tool input; unanswered note only when supported'() {
    const input = { questions: [{ question: 'Which?' }] };
    const response = { decision: 'allow', answers: { 'Which?': '[No preference]' }, annotations: { 'Which?': { unanswered: 'skipped' } } };
    assert.deepEqual(toPermissionResult('AskUserQuestion', input, response, { canSayUnanswered: true }),
      { behavior: 'allow', updatedInput: { ...input, answers: { 'Which?': '[No preference]' }, annotations: { 'Which?': { unanswered: 'skipped' } } } });
    assert.deepEqual(toPermissionResult('AskUserQuestion', input, response, { canSayUnanswered: false }),
      { behavior: 'allow', updatedInput: { ...input, answers: { 'Which?': '[No preference]' } } });
  },
  'plan feedback is the deny reason; plain permissions unchanged'() {
    assert.deepEqual(toPermissionResult('ExitPlanMode', {}, { decision: 'deny', message: ' Fewer steps ' }, { canSayUnanswered: true }), { behavior: 'deny', message: 'Fewer steps' });
    assert.deepEqual(toPermissionResult('Bash', { command: 'ls' }, { decision: 'deny' }, { canSayUnanswered: true }), { behavior: 'deny', message: 'The user declined this action.' });
    const rules = [{ type: 'addRules', rules: [], behavior: 'allow', destination: 'session' }];
    assert.deepEqual(toPermissionResult('Bash', { command: 'ls' }, { decision: 'allow_always' }, { suggestions: rules, canSayUnanswered: true }), { behavior: 'allow', updatedInput: { command: 'ls' }, updatedPermissions: rules });
  },
  'plan approval: the newest plan wins (file edited in any turn, or the plan in the request); only the plans folder is read'() {
    const plansDir = path.resolve('home', 'me', '.claude', 'plans');
    const planPath = path.join(plansDir, 'quiet-fox.md');
    const disk = { [planPath]: '# Plan v2' };
    const lookup = { plansDir, readFile: (f) => disk[f] };
    const events = [call('w', 'Write', { file_path: planPath, content: '# Plan v1' }), call('e', 'Edit', { file_path: planPath, old_string: 'v1', new_string: 'v2' }), call('p', 'ExitPlanMode', {})];
    assert.equal(planFromChat(events, lookup), '# Plan v2');
    assert.equal(planFromChat([call('p', 'ExitPlanMode', { plan: '1. Do it' })], lookup), '1. Do it');
    assert.equal(planFromChat([...events, call('p2', 'ExitPlanMode', { plan: 'Newer inline plan' })], lookup), 'Newer inline plan', 'a later inline plan beats an older file');
    const readAnything = { plansDir, readFile: () => 'should not be read' };
    const rejected = ['docs/plans/x.md', 'quiet-fox.md', path.join(plansDir, '..', '..', 'etc', 'a.md'), path.resolve('repo', '.claude', 'plans', 'x.md'), path.join(plansDir, 'sub', 'x.md'), '\\\\host\\share\\.claude\\plans\\p.md'];
    for (const file_path of rejected) assert.equal(planFromChat([call('w', 'Write', { file_path, content: '' }), call('p', 'ExitPlanMode', {})], readAnything), undefined, file_path);
  },
  'answers from the window: anything but a known decision is a deny; extras are checked'() {
    assert.deepEqual(permissionInput(undefined, {}), { decision: 'deny' });
    assert.deepEqual(permissionInput('yes please', { answers: { q: 'a' } }), { decision: 'deny' });
    assert.deepEqual(permissionInput('allow', { answers: { q: 'a', bad: 3 }, annotations: { q: { unanswered: 'skipped', evil: 1 }, r: { unanswered: 'nope' } }, message: 7 }),
      { decision: 'allow', answers: { q: 'a' }, annotations: { q: { unanswered: 'skipped' }, r: {} } });
    assert.deepEqual(toPermissionResult('Bash', {}, { decision: undefined }, { canSayUnanswered: true }).behavior, 'deny');
  },
  'parse: files match exactly or under a folder; a name shared by two changed files is not guessed'() {
    const files = [{ path: 'src/a/index.ts', added: 1, removed: 0 }, { path: 'src/b/index.ts', added: 9, removed: 9 }, { path: 'a.ts', added: 2, removed: 0 }];
    const items = (named) => parseSortReply(JSON.stringify({ items: [{ category: 'built', title: 't', quote: 'q', files: [named] }] }), parseContext('q', { files })).items[0];
    assert.deepEqual([items('src/b/index.ts').file, items('src/b/index.ts').diff], ['src/b/index.ts', { added: 9, removed: 9 }]);
    assert.deepEqual([items('index.ts').file, items('index.ts').diff], ['index.ts', undefined]);
    assert.deepEqual([items('data.ts').file, items('data.ts').diff], ['data.ts', undefined]);
    assert.equal(items('C:\\proj\\src\\a\\index.ts').file, 'src/a/index.ts');
  },
  'transcript: secrets in tool output are masked too'() {
    const t = turnTranscript({ prompt: 'p', events: [call('c', 'Bash', { command: 'cat .env' }), result('c', 'KEY=sk-abcdefghijklmnopqrstuvwxyz')], finalText: 'done' });
    assert(!t.entries.join('').includes('sk-abcdefghijklmnopqrstuvwxyz') && !t.fullEntries.join('').includes('sk-abcdefghijklmnopqrstuvwxyz'));
    assert(t.entries.join('').includes('KEY=[REDACTED]'));
  },
  'deleting a chat deletes processor files named after it'() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-store-'));
    const store = new Store(dir);
    store.saveChat({ chatId: 'chat-1', kind: 'chat', title: 't', agent: 'claude', cwd: dir, permissionMode: 'default', createdAt: '', updatedAt: '' });
    const sorter = store.processorDir('sort-replies');
    for (const f of ['chat-1.open.json', 'chat-1-turn.md', 'chat-2.open.json', 'turns.csv']) fs.writeFileSync(path.join(sorter, f), 'x');
    store.deleteChat('chat-1');
    assert.deepEqual(fs.readdirSync(sorter).sort(), ['chat-2.open.json', 'turns.csv']);
  },
  'whole chat: settled items drop off, newest first, unsorted replies ignored'() {
    const turns = [
      { turnId: 't1', reply: { turnId: 't1', isSorted: true, items: [{ id: 's1', category: 'needs_you', title: 'Q1' }, { id: 's2', category: 'built', title: 'B1' }] } },
      { turnId: 't2', reply: { turnId: 't2', isSorted: false, items: [{ id: 'item-1', title: 'plain' }] } },
      { turnId: 't3', reply: { turnId: 't3', isSorted: true, resolves: ['t1:s1'], items: [{ id: 's1', category: 'next', title: 'N3' }, { id: 's2', category: 'built', title: 'B3' }] } },
    ];
    const g = rollUp(turns);
    assert.deepEqual(g.needs_you, []);
    assert.deepEqual(g.built.map((e) => e.item.title), ['B3', 'B1']);
    assert.deepEqual(g.next.map((e) => `${e.turnId}:${e.item.title}`), ['t3:N3']);
    assert.deepEqual(groupReply(turns[0].reply).built.map((e) => e.item.title), ['B1']);
  },
  'older replies: unsorted, failed and cut-off turns are found and rebuilt; sorted and unfinished ones are not'() {
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const start = (id, t) => ev({ type: 'turn.start', turnId: id, text: `${t} (sent)`, originalText: t, attachments: [] });
    const end = (id, resultText) => ev({ type: 'turn.end', turnId: id, ok: true, resultText, usage, costUsd: 0.5, durationMs: 1, numTurns: 1, files: [{ path: 'a.ts', added: 1, removed: 0 }], raw: null });
    const reply = (id, extra = {}) => ev({ type: 'reply.structured', reply: { turnId: id, summary: 's', items: [], by: 'default', ...extra } });
    const delta = ev({ type: 'assistant.delta', kind: 'text', text: 'Fix', blockIndex: 0, subagent: false });
    const events = [
      start('plain', 'Fix it'), delta, call('u1', 'Read', { file_path: 'a.ts' }), result('u1', 'x'), text('Fixed.'), end('plain', 'Fixed.'), reply('plain'),
      start('sorted', 'Again'), end('sorted', 'Done'), reply('sorted', { isSorting: true }), reply('sorted', { isSorted: true }),
      start('failed', 'More'), end('failed', ''), reply('failed', { sortError: 'agy failed' }),
      start('cut', 'Slow'), end('cut', 'Ok'), reply('cut', { isSorting: true }),
      start('unfinished', 'Never ended'), text('half'),
    ];
    const found = unsortedTurns(events);
    assert.deepEqual(found.map((t) => t.summary.turnId), ['plain', 'failed', 'cut']);
    const plain = found[0].summary;
    assert.deepEqual(plain.prompt, { original: 'Fix it', sent: 'Fix it (sent)' });
    assert.equal(plain.finalText, 'Fixed.');
    assert.deepEqual(plain.events.map((e) => e.type), ['turn.start', 'tool.call', 'tool.result', 'assistant.message', 'turn.end']);
    assert.deepEqual([plain.files, plain.costUsd], [[{ path: 'a.ts', added: 1, removed: 0 }], 0.5]);
    assert.equal(found[1].reply.sortError, 'agy failed');
  },
  'importance filter: scored items need the minimum, unscored always pass'() {
    assert.equal(passesImportance({ scores: { importance: 2 } }, 3), false);
    assert.equal(passesImportance({ scores: { importance: 3 } }, 3), true);
    assert.equal(passesImportance({}, 5), true);
  },
  'importance applies forward only: a reply uses the defaults from when it was shown'() {
    let history = [{ at: '', values: { built: 2 } }];
    history = recordDefaults(history, { built: 4 }, '2026-12-13T10:00:00.000Z');
    // Shown before the change: keeps 2. Shown after: gets 4. Unknown time: the latest defaults.
    assert.equal(replyImportance(history, undefined, '2026-12-13T09:59:59.000Z', 'built'), 2);
    assert.equal(replyImportance(history, undefined, '2026-12-13T10:00:01.000Z', 'built'), 4);
    assert.equal(replyImportance(history, undefined, undefined, 'built'), 4);
    // A reply's own value wins; categories never set start at the minimum.
    assert.equal(replyImportance(history, { built: 5 }, '2026-12-13T09:00:00.000Z', 'built'), 5);
    assert.equal(replyImportance(history, { built: 5 }, '2026-12-13T09:00:00.000Z', 'bugs'), MIN_IMPORTANCE);
    assert.deepEqual(defaultsAt(history, '2026-12-13T11:00:00.000Z').built, 4);
  },
  'importance history: unchanged defaults add no entry'() {
    const history = recordDefaults([{ at: '', values: { built: 2 } }], { built: 2 }, '2026-12-13T10:00:00.000Z');
    assert.equal(history.length, 1);
    assert.equal(recordDefaults(history, { built: 3 }, '2026-12-13T10:00:01.000Z').length, 2);
  },
  'importance history: past the limit the oldest go and the oldest left counts from the beginning'() {
    let history = [{ at: '', values: { built: 1 } }];
    for (let i = 1; i <= IMPORTANCE_HISTORY_LIMIT; i++) history = recordDefaults(history, { built: (i % 5) + 1 }, new Date(Date.UTC(2026, 11, 13, 10) + i * 1000).toISOString());
    assert.equal(history.length, IMPORTANCE_HISTORY_LIMIT);
    assert.equal(history[0].at, '');
    assert.equal(history[0].values.built, (1 % 5) + 1, 'the very first entry was dropped');
    assert.equal(defaultsAt(history, '2000-01-01T00:00:00.000Z').built, history[0].values.built);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}
