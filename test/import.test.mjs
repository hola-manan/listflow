// Unit tests for bringing in Claude Code chats (src/import/, docs/spec.md section 3):
// reading their files into Weft chats, the once-per-user import with its sorting, and keeping up afterwards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTranscript, readTranscriptSoFar, promptOf, createClaudeCodeImport } from '../dist/import/index.js';
import { Engine, AGENT_TURN_TEXT } from '../dist/core/index.js';
import { claudeAdapter } from '../dist/adapters/index.js';

const SESSION = { sessionId: 's-1', cwd: 'C:\\work\\app' };
let clock = 0;
const at = () => new Date(Date.UTC(2026, 10, 1, 10, 0, clock++)).toISOString();
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, timestamp: at(), ...SESSION, ...extra });
const assistant = (id, block, extra = {}) => ({ type: 'assistant', message: { id, model: 'claude-opus-5-5', content: [block] }, timestamp: at(), ...SESSION, ...extra });
const text = (t) => ({ type: 'text', text: t });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const toolResult = (id, content, isError = false) => user([{ type: 'tool_result', tool_use_id: id, content, is_error: isError }]);
const file = (entries) => entries.map((e) => JSON.stringify(e)).join('\n');

const transcript = file([
  { type: 'ai-title', aiTitle: 'Fix the login bug', sessionId: 's-1' },
  user('<local-command-caveat>Caveat: the command below ran locally</local-command-caveat>', { isMeta: true }),
  user('Fix the login bug in auth.ts'),
  assistant('m1', { type: 'thinking', thinking: '' }),
  assistant('m1', text('Looking at auth.ts.')),
  assistant('m1', toolUse('t1', 'Edit', { file_path: 'C:\\work\\app\\auth.ts', old_string: 'a', new_string: 'a\nb' })),
  toolResult('t1', 'The file was updated'),
  assistant('m2', toolUse('t2', 'Bash', { command: 'npm test', run_in_background: true })),
  toolResult('t2', 'Started in the background'),
  assistant('m3', text('Fixed. Tests are running in the background.')),
  user('<task-notification>npm test finished</task-notification>', { promptSource: 'system' }),
  assistant('m4', text('Tests passed.')),
  assistant('sub', text('subagent chatter'), { isSidechain: true }),
  user('[Request interrupted by user]'),
  user('<command-name>/compact</command-name>'),
  user('<local-command-stdout>Compacted</local-command-stdout>'),
  user('Summary of the conversation so far', { isCompactSummary: true }),
  user('<command-name>/review</command-name>\n<command-args>auth.ts</command-args>'),
  assistant('m5', text('auth.ts looks good.')),
]);

const tests = {
  'turns start at prompts and slash commands; unanswered ones are dropped'() {
    const chat = readTranscript(transcript);
    assert.equal(chat.turnCount, 3);
    const starts = chat.events.filter((e) => e.type === 'turn.start').map((e) => e.text);
    assert.deepEqual(starts, ['Fix the login bug in auth.ts', AGENT_TURN_TEXT, '/review auth.ts']);
  },
  'work after a background-task notice is a turn Claude started, stored like a live one; subagent work is left out'() {
    const chat = readTranscript(transcript);
    const [firstEnd, agentEnd] = chat.events.filter((e) => e.type === 'turn.end');
    assert.equal(firstEnd.resultText, 'Fixed. Tests are running in the background.');
    const agentStart = chat.events.filter((e) => e.type === 'turn.start')[1];
    assert.deepEqual([agentStart.startedBy, agentStart.originalText, agentEnd.turnId, agentEnd.resultText], ['agent', '', agentStart.turnId, 'Tests passed.']);
    const texts = chat.events.filter((e) => e.type === 'assistant.message').flatMap((e) => e.content.filter((b) => b.type === 'text').map((b) => b.text));
    assert.ok(!texts.includes('subagent chatter'));
  },
  'a background-task notice that comes while Claude is still working joins that turn'() {
    const chat = readTranscript(file([
      user('Run the tests'),
      assistant('n1', toolUse('t1', 'Bash', { command: 'npm test' })),
      user('<task-notification>build finished</task-notification>', { promptSource: 'system' }),
      toolResult('t1', 'ok'),
      assistant('n2', text('All green.')),
    ]));
    assert.equal(chat.turnCount, 1);
    assert.equal(chat.events.find((e) => e.type === 'turn.end').resultText, 'All green.');
  },
  "a chat file's name is its session: a forked chat's file starts with entries copied from the one it came from"() {
    const forked = file([user('Fix the login bug in auth.ts'), assistant('f1', text('Done.')), user('And the logout bug?', { sessionId: 's-2' }), assistant('f2', text('Done too.'), { sessionId: 's-2' })]);
    assert.equal(readTranscriptSoFar(forked, 'never', { sessionId: 's-2' }).chat.sessionId, 's-2');
    assert.equal(readTranscript(forked).sessionId, 's-1');
  },
  'blocks of one API message become one message; tool calls and results come through in order'() {
    const chat = readTranscript(transcript);
    const first = chat.events.slice(0, chat.events.findIndex((e) => e.type === 'turn.end') + 1);
    assert.deepEqual(first.map((e) => e.type), ['turn.start', 'assistant.message', 'tool.call', 'tool.result', 'assistant.message', 'tool.call', 'tool.result', 'assistant.message', 'turn.end']);
    assert.deepEqual(first[1].content.map((b) => b.type), ['thinking', 'text', 'tool_use']);
    assert.equal(first[3].content, 'The file was updated');
  },
  'each turn ends like a live one: files changed and a quick reply to sort later'() {
    const chat = readTranscript(transcript);
    const end = chat.events.find((e) => e.type === 'turn.end');
    assert.deepEqual(end.files.map((f) => f.path), ['auth.ts']);
    const reply = chat.events.find((e) => e.type === 'reply.structured').reply;
    assert.equal(reply.turnId, end.turnId);
    assert.equal(reply.by, 'default');
    assert.ok(!reply.isSorted);
  },
  'title, folder, session and dates come from the chat'() {
    const chat = readTranscript(transcript);
    assert.deepEqual([chat.title, chat.cwd, chat.sessionId], ['Fix the login bug', 'C:\\work\\app', 's-1']);
    assert.ok(chat.createdAt < chat.updatedAt);
    const firstStart = chat.events[0];
    assert.equal(firstStart.at, chat.createdAt);
  },
  'without a Claude Code title, the first prompt names the chat'() {
    const chat = readTranscript(file([user('x'.repeat(100)), assistant('m', text('ok'))]));
    assert.equal(chat.title, 'x'.repeat(60));
  },
  'a file with no answered prompt, or no session, is not a chat'() {
    assert.equal(readTranscript(file([user('hello?')])), null);
    assert.equal(readTranscript('{"type":"summary"}\nnot json'), null);
  },
  'prompt rules: system, meta and command output are not prompts; IDE context tags are dropped'() {
    assert.equal(promptOf(user('<task-notification>x</task-notification>', { promptSource: 'system' })), null);
    assert.equal(promptOf(user('x', { isMeta: true })), null);
    assert.equal(promptOf(user('x', { isSidechain: true })), null);
    assert.equal(promptOf(user('<local-command-stdout>done</local-command-stdout>')), null);
    assert.equal(promptOf(user('<bash-input>ls</bash-input>')), null);
    assert.equal(promptOf(user('<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>')), null);
    assert.equal(promptOf(user([{ type: 'tool_result', tool_use_id: 't', content: 'x' }])), null);
    assert.equal(promptOf(user('<ide_selection>const a = 1</ide_selection>Why is this slow?')), 'Why is this slow?');
    assert.equal(promptOf(user([text('Use '), text('Postgres')])), 'Use \nPostgres');
    assert.equal(promptOf(user('<command-message>review</command-message>\n<command-name>review</command-name>')), '/review');
  },
  'Claude Code\'s own notices (API errors, synthetic messages) are not part of a reply'() {
    const chat = readTranscript(file([
      user('Deploy it'),
      assistant('e1', text('API Error: overloaded'), { isApiErrorMessage: true }),
      { ...assistant('e2', text('No response requested.')), message: { id: 'e2', model: '<synthetic>', content: [text('No response requested.')] } },
      assistant('m', text('Deployed.')),
    ]));
    const texts = chat.events.filter((e) => e.type === 'assistant.message').flatMap((e) => e.content.map((b) => b.text));
    assert.deepEqual(texts, ['Deployed.']);
  },
  'a title you gave the chat wins over Claude Code\'s'() {
    const chat = readTranscript(file([
      { type: 'ai-title', aiTitle: 'Generated', sessionId: 's-1' },
      { type: 'custom-title', customTitle: 'My name for it', sessionId: 's-1' },
      user('hi'), assistant('m', text('hello')),
    ]));
    assert.equal(chat.title, 'My name for it');
  },
  'a prompt typed while Claude was busy (queued) starts its own turn; queued task notices do not'() {
    const queued = (prompt, commandMode = 'prompt') => ({ type: 'attachment', attachment: { type: 'queued_command', commandMode, prompt }, timestamp: at(), ...SESSION });
    const chat = readTranscript(file([
      user('First'), assistant('m1', text('one')),
      queued([text('Second')]), assistant('m2', text('two')),
      queued('<task-notification>done</task-notification>', 'task-notification'), assistant('m3', text('three')),
    ]));
    assert.deepEqual(chat.events.filter((e) => e.type === 'turn.start').map((e) => e.text), ['First', 'Second']);
    assert.equal(chat.events.filter((e) => e.type === 'turn.end').at(-1).resultText, 'three');
  },
  'a chat still going on: its last turn can wait until it is finished'() {
    const done = file([user('First'), assistant('m1', text('one')), user('Second'), assistant('m2', text('two'))]);
    assert.equal(readTranscriptSoFar(done, 'always').chat.turnCount, 1);
    assert.equal(readTranscriptSoFar(done, 'always').isHolding, true);
    assert.deepEqual([readTranscriptSoFar(done, 'if-open').chat.turnCount, readTranscriptSoFar(done, 'if-open').isHolding], [2, false]);
    assert.equal(readTranscriptSoFar(done, 'never').chat.turnCount, 2);
  },
  'a last turn waiting on a tool, or on Claude after a tool, looks open; Claude Code\'s turn-end note closes it'() {
    const base = [user('First'), assistant('m1', text('one')), user('Second'), assistant('m2', text('Running the tests.'))];
    const waitingOnTool = file([...base, assistant('m2', toolUse('t9', 'Bash', { command: 'npm test' }))]);
    assert.deepEqual([readTranscriptSoFar(waitingOnTool, 'if-open').chat.turnCount, readTranscriptSoFar(waitingOnTool, 'if-open').isHolding], [1, true]);
    const afterTool = file([...base, assistant('m2', toolUse('t9', 'Bash', { command: 'npm test' })), toolResult('t9', 'ok')]);
    assert.equal(readTranscriptSoFar(afterTool, 'if-open').isHolding, true);
    const stopReason = file([...base, { ...assistant('m3', text('Let me check.')), message: { id: 'm3', model: 'claude-opus-5-5', content: [text('Let me check.')], stop_reason: 'tool_use' } }]);
    assert.equal(readTranscriptSoFar(stopReason, 'if-open').isHolding, true);
    const noted = file([...base, { type: 'system', subtype: 'turn_duration', timestamp: at(), ...SESSION }]);
    assert.equal(readTranscriptSoFar(noted, 'if-open').isHolding, false);
    // Long quiet: only a tool call still without its result keeps the turn waiting (a long build); one that has it doesn't.
    assert.deepEqual([readTranscriptSoFar(waitingOnTool, 'if-tool-pending').chat.turnCount, readTranscriptSoFar(waitingOnTool, 'if-tool-pending').isHolding], [1, true]);
    assert.deepEqual([readTranscriptSoFar(afterTool, 'if-tool-pending').chat.turnCount, readTranscriptSoFar(afterTool, 'if-tool-pending').isHolding], [2, false]);
    // Given up on (Claude Code quit midway): taken as it is.
    assert.equal(readTranscriptSoFar(waitingOnTool, 'never').chat.turnCount, 2);
  },
  'a chat whose only turn is still going on has nothing to show yet'() {
    const r = readTranscriptSoFar(file([user('First'), assistant('m1', text('one'))]), 'always');
    assert.deepEqual([r.chat, r.isHolding], [null, true]);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}

// --- The once-per-user import (createClaudeCodeImport) ---

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-import-'));
const tempDir = path.join(tmp, 'temp');
const chatFile = (sessionId, cwd, replies) => file([
  { type: 'ai-title', aiTitle: `Chat ${sessionId}`, sessionId },
  ...Array.from({ length: replies }, (_, i) => [
    user(`prompt ${i}`, { sessionId, cwd }),
    assistant(`${sessionId}-m${i}`, text(`reply ${i}`), { sessionId, cwd }),
  ]).flat(),
]);
/** A Claude Code folder with chats a (2 replies) and b (1) in two folders, a test run in the temp folder, and a subagent file. */
function claudeCodeFolder() {
  const projects = fs.mkdtempSync(path.join(tmp, 'projects-'));
  const put = (folder, name, text) => { fs.mkdirSync(path.join(projects, folder), { recursive: true }); fs.writeFileSync(path.join(projects, folder, name), text); };
  put('C--work-app', 'a.jsonl', chatFile('a', 'C:\\work\\app', 2));
  put('C--work-api', 'b.jsonl', chatFile('b', 'C:\\work\\api', 1));
  put('tmp-run', 't.jsonl', chatFile('t', path.join(tempDir, 'run-1'), 3));
  put(path.join('C--work-app', 'a', 'subagents'), 'agent-1.jsonl', chatFile('sub', 'C:\\work\\app', 1));
  put('C--work-app', 'notes.txt', 'not a chat');
  return projects;
}

/** A real engine and store, with sorting replaced by sorts the test settles itself. */
function setUp({ canSort = true, passedOver = 0, processors = [], clock: now = Date.now, watch = false, timings = {} } = {}) {
  const engine = new Engine({ dataDir: fs.mkdtempSync(path.join(tmp, 'data-')) }, processors, [claudeAdapter]);
  const events = [];
  engine.on('*', (ev) => events.push(ev));
  const sorts = [];
  const sorting = Object.assign(Object.create(engine), {
    sortAllReplies(chatId) {
      const count = Math.max(0, engine.unsortedReplyCount(chatId) - passedOver);
      return Array.from({ length: count }, (_, i) => {
        let settle;
        const outcome = new Promise((r) => { settle = r; });
        sorts.push({ chatId, settle });
        return { turnId: `${chatId}-${i}`, outcome };
      });
    },
  });
  const reports = [];
  const importers = [];
  const importer = (projectsDir) => {
    const imp = createClaudeCodeImport({
      engine: sorting, projectsDir, tempDir, permissionMode: 'acceptEdits', canSort: () => canSort, onProgress: (p) => reports.push(p),
      sync: { now, watch, ...timings },
    });
    importers.push(imp);
    return imp;
  };
  return { engine: sorting, store: engine.getStore(), sorts, reports, importer, events, importers };
}
const tick = () => new Promise((r) => setImmediate(r));
/** A Claude Code folder with `count` chats of one reply each, in one folder. */
function manyChats(count) {
  const projects = fs.mkdtempSync(path.join(tmp, 'projects-'));
  fs.mkdirSync(path.join(projects, 'C--work-app'));
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(projects, 'C--work-app', `c${i}.jsonl`), chatFile(`c${i}`, 'C:\\work\\app', 1));
  return projects;
}
const chatsQueued = (sorts) => new Set(sorts.map((s) => s.chatId)).size;
const STATE = 'claude-code-import';

const serviceTests = {
  async 'the offer counts chats, folders and replies; test runs, subagent files and other files are left out'() {
    const { importer } = setUp();
    assert.deepEqual(await importer(claudeCodeFolder()).offer(), { status: 'new', chatCount: 2, folderCount: 2, replyCount: 3 });
  },
  async 'without a Claude Code folder there is nothing to offer'() {
    const { importer } = setUp();
    assert.deepEqual(await importer(path.join(tmp, 'missing')).offer(), { status: 'new', chatCount: 0, folderCount: 0, replyCount: 0 });
  },
  async 'chats Weft already has (same session) are not offered or imported'() {
    const { engine, importer } = setUp();
    engine.addImportedChat({ title: 'mine', cwd: 'C:\\work\\app', sessionId: 'a', permissionMode: 'default', createdAt: at(), updatedAt: at() }, []);
    const imp = importer(claudeCodeFolder());
    assert.equal((await imp.offer()).chatCount, 1);
    assert.deepEqual(await imp.run({ isSortingAll: false }), { imported: 1 });
  },
  async 'importing lists each chat with its title, folder, session and the given access, ready to resume'() {
    const { store, engine, importer, sorts } = setUp();
    const imp = importer(claudeCodeFolder());
    await imp.run({ isSortingAll: false });
    const chats = store.listChats().sort((x, y) => x.sessionId.localeCompare(y.sessionId));
    assert.deepEqual(chats.map((c) => [c.title, c.cwd, c.sessionId, c.permissionMode, c.kind]), [
      ['Chat a', 'C:\\work\\app', 'a', 'acceptEdits', 'chat'],
      ['Chat b', 'C:\\work\\api', 'b', 'acceptEdits', 'chat'],
    ]);
    assert.equal(store.readEvents(chats[0].chatId).filter((e) => e.type === 'turn.end').length, 2);
    assert.equal(engine.unsortedReplyCount(chats[0].chatId), 2);
    assert.equal(sorts.length, 0, 'not sorting everything: nothing is queued');
    assert.equal((await imp.offer()).status, 'imported');
  },
  async 'it happens once: importing again, or after declining, is refused'() {
    const { importer } = setUp();
    const imp = importer(claudeCodeFolder());
    await imp.run({ isSortingAll: false });
    await assert.rejects(imp.run({ isSortingAll: false }), /already imported/);
    const other = setUp().importer(claudeCodeFolder());
    other.decline();
    assert.equal((await other.offer()).status, 'declined');
    await assert.rejects(other.run({ isSortingAll: false }), /already imported/);
  },
  async 'two clicks at once import only once'() {
    const { store, importer } = setUp();
    const imp = importer(claudeCodeFolder());
    const results = await Promise.allSettled([imp.run({ isSortingAll: false }), imp.run({ isSortingAll: false })]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(store.listChats().length, 2);
  },
  async 'sorting everything reports progress, and is done once every reply sorted'() {
    const { store, sorts, reports, importer } = setUp();
    await importer(claudeCodeFolder()).run({ isSortingAll: true });
    assert.equal(sorts.length, 3);
    assert.deepEqual(reports.at(-1), { sorted: 0, failed: 0, skipped: 0, total: 3 });
    assert.equal(store.readState(STATE).isSortingAll, true);
    sorts.forEach((s) => s.settle('sorted'));
    await tick();
    assert.deepEqual(reports.at(-1), { sorted: 3, failed: 0, skipped: 0, total: 3 });
    assert.equal(store.readState(STATE).isSortingAll, false);
  },
  async 'a failed reply keeps sorting-everything on for the next start; a cut-off one leaves the total'() {
    const { store, sorts, reports, importer } = setUp();
    await importer(claudeCodeFolder()).run({ isSortingAll: true });
    sorts[0].settle('sorted'); sorts[1].settle('failed'); sorts[2].settle('stopped');
    await tick();
    assert.deepEqual(reports.at(-1), { sorted: 1, failed: 1, skipped: 0, total: 2 });
    assert.equal(store.readState(STATE).isSortingAll, true);
  },
  async 'replies skipped because sorting was turned off keep sorting-everything on for a later start'() {
    const { store, sorts, reports, importer } = setUp();
    await importer(claudeCodeFolder()).run({ isSortingAll: true });
    sorts[0].settle('sorted'); sorts[1].settle('skipped'); sorts[2].settle('skipped');
    await tick();
    assert.deepEqual(reports.at(-1), { sorted: 1, failed: 0, skipped: 2, total: 3 });
    assert.equal(store.readState(STATE).isSortingAll, true);
  },
  async 'without sorting available, sorting everything is not started even if asked'() {
    const { store, sorts, importer } = setUp({ canSort: false });
    await importer(claudeCodeFolder()).run({ isSortingAll: true });
    assert.equal(sorts.length, 0);
    assert.equal(store.readState(STATE).isSortingAll, false);
  },
  async 'at the next start, sorting carries on with the replies left, skipping deleted chats'() {
    const { store, engine, sorts, reports, importer } = setUp();
    const projects = claudeCodeFolder();
    await importer(projects).run({ isSortingAll: true });
    // The app quits here, with nothing settled.
    const idOf = (sessionId) => store.listChats().find((c) => c.sessionId === sessionId).chatId;
    const [a, b] = [idOf('a'), idOf('b')];
    engine.deleteChat(b);
    sorts.length = 0;
    const next = importer(projects);
    next.resume();
    assert.equal(sorts.length, 2);
    assert.deepEqual(reports.at(-1), { sorted: 0, failed: 0, skipped: 0, total: 2 });
    assert.ok(sorts.every((s) => s.chatId === a));
  },
  async 'at the next start with nothing left to sort, sorting everything is switched off'() {
    const { store, importer } = setUp();
    const projects = path.join(tmp, 'empty-projects');
    store.writeState(STATE, { status: 'imported', at: at(), chatIds: ['gone'], isSortingAll: true });
    importer(projects).resume();
    assert.equal(store.readState(STATE).isSortingAll, false);
  },
  async 'six chats sort at once; each finished chat makes room for the next'() {
    const { store, sorts, reports, importer } = setUp();
    await importer(manyChats(8)).run({ isSortingAll: true });
    assert.equal(chatsQueued(sorts), 6);
    assert.equal(reports.at(-1).total, 8);
    sorts[0].settle('sorted');
    await tick();
    assert.equal(chatsQueued(sorts), 7);
    sorts.slice(1).forEach((s) => s.settle('sorted'));
    await tick(); await tick();
    assert.equal(chatsQueued(sorts), 8);
    sorts.slice(6).forEach((s) => s.settle('sorted'));
    await tick(); await tick();
    assert.deepEqual(reports.at(-1), { sorted: 8, failed: 0, skipped: 0, total: 8 });
    assert.equal(store.readState(STATE).isSortingAll, false);
  },
  async 'replies the sorter passes over leave the total'() {
    const { sorts, reports, importer } = setUp({ passedOver: 1 });
    await importer(claudeCodeFolder()).run({ isSortingAll: true });
    assert.equal(sorts.length, 1, 'chat a: 2 replies, 1 passed over; chat b: 1 reply, passed over');
    assert.equal(reports.at(-1).total, 1);
  },
  async 'opening a chat still waiting to be sorted queues all its replies at once'() {
    const { store, sorts, importer } = setUp();
    const imp = importer(manyChats(8));
    await imp.run({ isSortingAll: true });
    const waiting = store.listChats().find((c) => !sorts.some((s) => s.chatId === c.chatId)).chatId;
    imp.sortChatNow(waiting);
    assert.ok(sorts.some((s) => s.chatId === waiting));
    const before = sorts.length;
    imp.sortChatNow(waiting);
    assert.equal(sorts.length, before, 'queued once');
  },
  async 'importing stops if the engine restarts midway, and the question comes back'() {
    const { store, importer } = setUp();
    const imp = importer(claudeCodeFolder());
    const running = imp.run({ isSortingAll: false });
    imp.dispose();
    await assert.rejects(running, /restarted while importing/);
    assert.equal(store.readState(STATE, null), null);
    assert.ok(store.listChats().length < 2);
  },
  async 'declining while importing is refused'() {
    const { importer } = setUp();
    const imp = importer(claudeCodeFolder());
    const running = imp.run({ isSortingAll: false });
    assert.throws(() => imp.decline(), /being imported/);
    await running;
  },
  async 'test runs in a linked temp folder are left out by its real path too'() {
    const real = fs.mkdtempSync(path.join(tmp, 'real-temp-'));
    const link = path.join(tmp, 'linked-temp');
    try { fs.symlinkSync(real, link, 'junction'); } catch { console.log('    (skipped: no permission to make a link)'); return; }
    const projects = fs.mkdtempSync(path.join(tmp, 'projects-'));
    fs.mkdirSync(path.join(projects, 'run'));
    fs.writeFileSync(path.join(projects, 'run', 't.jsonl'), chatFile('t', path.join(real, 'run-1'), 1));
    const { engine } = setUp();
    const imp = createClaudeCodeImport({ engine, projectsDir: projects, tempDir: link, permissionMode: 'default', canSort: () => false, onProgress: () => {} });
    assert.equal((await imp.offer()).chatCount, 0);
  },
  async 'after dispose (the engine stopping), cut-off sorts are not reported'() {
    const { sorts, reports, importer } = setUp();
    const imp = importer(claudeCodeFolder());
    await imp.run({ isSortingAll: true });
    const before = reports.length;
    imp.dispose();
    sorts.forEach((s) => s.settle('stopped'));
    await tick();
    assert.equal(reports.length, before);
  },
};

// --- Keeping up after the import (new chats, and turns had in Claude Code since) ---

/** A clock the test moves: files written "now" are still being written to. */
const fakeClock = () => { let t = Date.now(); return { now: () => t, pass: (ms) => { t += ms; } }; };
const QUIET = 30_000;
const STALE = 10 * 60_000;
const ABANDONED = 24 * 60 * 60_000;
/** Counts how often the file's content is read (fs.promises.readFile), until stopped. */
function countReads(target) {
  const readFile = fs.promises.readFile;
  let n = 0;
  fs.promises.readFile = (f, ...rest) => { if (path.resolve(String(f)) === path.resolve(target)) n++; return readFile(f, ...rest); };
  return { count: () => n, stop: () => { fs.promises.readFile = readFile; } };
}
/** Writes a chat file at the clock's time, as Claude Code would. */
const write = (projects, folder, name, text, whenMs) => {
  fs.mkdirSync(path.join(projects, folder), { recursive: true });
  const f = path.join(projects, folder, name);
  fs.writeFileSync(f, text);
  fs.utimesSync(f, new Date(whenMs), new Date(whenMs));
  return f;
};
const turns = (sessionId, cwd, from, to) => Array.from({ length: to - from }, (_, k) => [
  user(`prompt ${from + k}`, { sessionId, cwd }),
  assistant(`${sessionId}-m${from + k}`, text(`reply ${from + k}`), { sessionId, cwd }),
]).flat();
/** Imports the usual folder with files old enough to be finished; returns the clock and helpers. */
async function imported(options = {}) {
  const c = fakeClock();
  const env = setUp({ clock: c.now, ...options });
  const projects = claudeCodeFolder();
  for (const f of findFiles(projects)) fs.utimesSync(f, new Date(c.now() - STALE * 2), new Date(c.now() - STALE * 2));
  const imp = env.importer(projects);
  await imp.run({ isSortingAll: false });
  await imp.syncNow();
  return { ...env, imp, projects, c, chatOf: (sessionId) => env.store.listChats().find((x) => x.sessionId === sessionId) };
}
const findFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? findFiles(path.join(dir, d.name)) : [path.join(dir, d.name)]));
const startsOf = (store, chatId) => store.readEvents(chatId).filter((e) => e.type === 'turn.start').map((e) => e.text);

const syncTests = {
  async 'a chat started in Claude Code after the import comes in at the next look, listed for the screen, and nothing is sorted'() {
    const { store, imp, projects, c, events, sorts, chatOf } = await imported();
    write(projects, 'C--work-web', 'n.jsonl', chatFile('n', 'C:\\work\\web', 2), c.now());
    await imp.syncNow();
    assert.equal(chatOf('n'), undefined, 'still being written to: it waits');
    c.pass(QUIET + 1);
    await imp.syncNow();
    const n = chatOf('n');
    assert.deepEqual([n.title, n.cwd, n.permissionMode], ['Chat n', 'C:\\work\\web', 'acceptEdits']);
    assert.equal(store.readEvents(n.chatId).filter((e) => e.type === 'turn.end').length, 2);
    assert.ok(events.some((e) => e.type === 'chat.updated' && e.chatId === n.chatId));
    assert.equal(sorts.length, 0);
  },
  async 'turns a chat had in Claude Code since are added once, at the end, and the screen is told'() {
    const { store, imp, projects, c, events, chatOf } = await imported();
    const a = { ...chatOf('a') };
    write(projects, 'C--work-app', 'a.jsonl', file([{ type: 'ai-title', aiTitle: 'Chat a', sessionId: 'a' }, ...turns('a', 'C:\\work\\app', 0, 4)]), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1', 'prompt 2', 'prompt 3']);
    const synced = events.filter((e) => e.type === 'chat.synced');
    assert.equal(synced.length, 1);
    assert.equal(synced[0].turnIds.length, 2);
    assert.ok(chatOf('a').updatedAt > a.updatedAt, 'moves up in Recent');
    // Read again (the file changed again, with nothing new): nothing is added twice.
    fs.utimesSync(path.join(projects, 'C--work-app', 'a.jsonl'), new Date(c.now() - QUIET - 5), new Date(c.now() - QUIET - 5));
    await imp.syncNow();
    assert.equal(startsOf(store, a.chatId).length, 4);
  },
  async 'turns Weft ran itself (their messages are in the chat) are not added again'() {
    const { store, engine, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    // A turn sent from Weft: Claude Code wrote it to the same session file, and Weft stored it with the same message id.
    const mine = readTranscript(file(turns('a', 'C:\\work\\app', 2, 3)));
    engine.appendImportedTurns(a.chatId, mine.events);
    write(projects, 'C--work-app', 'a.jsonl', file(turns('a', 'C:\\work\\app', 0, 4)), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1', 'prompt 2', 'prompt 3']);
  },
  async 'a last turn still waiting on a tool waits for its answer, however long the tool runs, and then comes in whole'() {
    const { store, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    const where = { sessionId: 'a', cwd: 'C:\\work\\app' };
    const working = [...turns('a', 'C:\\work\\app', 0, 3), assistant('a-m3', toolUse('t1', 'Bash', { command: 'npm run build' }), where)];
    // turns 0..2, then turn 2 calls a tool: prompt 2 waits.
    const f = write(projects, 'C--work-app', 'a.jsonl', file(working), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1']);
    // A build quiet for longer than a stalled turn would be: still waiting, as its answer is still to come.
    fs.utimesSync(f, new Date(c.now() - STALE - 1), new Date(c.now() - STALE - 1));
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1']);
    write(projects, 'C--work-app', 'a.jsonl', file([...working, toolResult('t1', 'built', false), assistant('a-m4', text('Built.'), where)].map((e) => ({ ...e, ...where }))), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1', 'prompt 2']);
    assert.equal(store.readEvents(a.chatId).filter((e) => e.type === 'turn.end').at(-1).resultText, 'Built.');
  },
  async 'a turn whose tool never answered (Claude Code killed midway) comes in once the file is a day old'() {
    const { store, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    const working = [...turns('a', 'C:\\work\\app', 0, 3), assistant('a-m3', toolUse('t1', 'Bash', { command: 'npm test' }), { sessionId: 'a', cwd: 'C:\\work\\app' })];
    write(projects, 'C--work-app', 'a.jsonl', file(working), c.now() - ABANDONED - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1', 'prompt 2']);
  },
  async 'a held file is not read again until it changes or its wait is over'() {
    const { store, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    const working = [...turns('a', 'C:\\work\\app', 0, 3), assistant('a-m3', toolUse('t1', 'Bash', { command: 'npm test' }), { sessionId: 'a', cwd: 'C:\\work\\app' })];
    const f = write(projects, 'C--work-app', 'a.jsonl', file(working), c.now() - QUIET - 1);
    await imp.syncNow();
    const reads = countReads(f);
    await imp.syncNow();
    await imp.syncNow();
    assert.equal(reads.count(), 0);
    reads.stop();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1']);
  },
  async 'a chat busy in Weft gets its turns once it is free'() {
    const { store, engine, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    const append = engine.appendImportedTurns.bind(engine);
    let isBusy = true;
    engine.appendImportedTurns = (chatId, evs) => (isBusy ? false : append(chatId, evs));
    write(projects, 'C--work-app', 'a.jsonl', file(turns('a', 'C:\\work\\app', 0, 3)), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.equal(startsOf(store, a.chatId).length, 2);
    isBusy = false;
    await imp.syncNow();
    assert.equal(startsOf(store, a.chatId).length, 3);
  },
  async 'a chat working here (a message on its way) gets no turns from Claude Code until it is free'() {
    const { store, engine, chatOf } = await imported();
    const a = chatOf('a');
    engine.openChat(a.chatId);
    const rt = engine.chats.get(a.chatId);
    rt.sendsInFlight = 1;
    const later = readTranscript(file(turns('a', 'C:\\work\\app', 5, 6))).events;
    assert.equal(engine.appendImportedTurns(a.chatId, later), false);
    rt.sendsInFlight = 0;
    assert.equal(engine.appendImportedTurns(a.chatId, later), true);
    assert.equal(startsOf(store, a.chatId).length, 3);
  },
  async "Claude's work after a background task finished, once its turn was taken in, comes in as a turn of its own"() {
    const { store, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    const where = { sessionId: 'a', cwd: 'C:\\work\\app' };
    const done = turns('a', 'C:\\work\\app', 0, 2);
    write(projects, 'C--work-app', 'a.jsonl', file([...done, user('<task-notification>tests finished</task-notification>', { ...where, promptSource: 'system' }), assistant('a-m9', text('Tests passed.'), where)]), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1', AGENT_TURN_TEXT]);
    assert.equal(store.readEvents(a.chatId).filter((e) => e.type === 'turn.end').at(-1).resultText, 'Tests passed.');
  },
  async 'with two Weft windows on one data folder only one keeps up; the other takes over once it is gone'() {
    const { store, importer, imp, projects, c } = await imported();
    const other = importer(projects);
    other.keepUp();
    const sessionsOf = (id) => store.listChats().filter((x) => x.sessionId === id).length;
    write(projects, 'C--work-web', 'n.jsonl', chatFile('n', 'C:\\work\\web', 1), c.now() - QUIET - 1);
    await other.syncNow();
    assert.equal(sessionsOf('n'), 0);
    await imp.syncNow();
    await other.syncNow();
    assert.equal(sessionsOf('n'), 1);
    imp.dispose();
    write(projects, 'C--work-web', 'm.jsonl', chatFile('m', 'C:\\work\\web', 1), c.now() - QUIET - 1);
    await other.syncNow();
    assert.equal(sessionsOf('m'), 1);
  },
  async 'a lock left by a Weft that is gone is taken over'() {
    const c = fakeClock();
    const { store, importer } = setUp({ clock: c.now });
    const projects = claudeCodeFolder();
    const imp = importer(projects);
    await imp.run({ isSortingAll: false });
    imp.dispose();
    fs.writeFileSync(path.join(store.dataDir, 'claude-code-sync.lock'), '2147483646:gone');
    const next = importer(projects);
    next.keepUp();
    write(projects, 'C--work-web', 'n.jsonl', chatFile('n', 'C:\\work\\web', 1), c.now() - QUIET - 1);
    await next.syncNow();
    assert.equal(store.listChats().filter((x) => x.sessionId === 'n').length, 1);
  },
  async 'a user who imported before Weft kept up gets no deleted chat back; chats Weft has get their new turns'() {
    const { store, engine, importer, imp, projects, c, chatOf } = await imported();
    // As the earlier Weft left it: the import, a chat deleted since, and nothing kept up.
    imp.dispose();
    fs.rmSync(path.join(store.dataDir, 'claude-code-sync.json'));
    engine.deleteChat(chatOf('b').chatId);
    write(projects, 'C--work-app', 'a.jsonl', file(turns('a', 'C:\\work\\app', 0, 3)), c.now() - QUIET - 1);
    const next = importer(projects);
    next.keepUp();
    await next.syncNow();
    assert.equal(chatOf('b'), undefined);
    assert.equal(startsOf(store, chatOf('a').chatId).length, 3);
    // From now on, new chats come in.
    write(projects, 'C--work-web', 'n.jsonl', chatFile('n', 'C:\\work\\web', 1), c.now() - QUIET - 1);
    await next.syncNow();
    assert.ok(chatOf('n'));
  },
  async 'a look-over that finds nothing new writes nothing'() {
    const { store, imp } = await imported();
    const writeState = store.writeState.bind(store);
    let writes = 0;
    store.writeState = (...args) => { writes++; return writeState(...args); };
    await imp.syncNow();
    await imp.syncNow();
    store.writeState = writeState;
    assert.equal(writes, 0);
  },
  async 'a last turn with no answer after its last step comes in as it is once the file is quiet for long'() {
    const { store, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    const where = { sessionId: 'a', cwd: 'C:\\work\\app' };
    const stopped = [...turns('a', 'C:\\work\\app', 0, 3), assistant('a-m3', toolUse('t1', 'Bash', { command: 'ls' }), where), { ...toolResult('t1', 'ok'), ...where }];
    const f = write(projects, 'C--work-app', 'a.jsonl', file(stopped), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1']);
    fs.utimesSync(f, new Date(c.now() - STALE - 1), new Date(c.now() - STALE - 1));
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1', 'prompt 2']);
  },
  async 'a chat imported before (work after a background-task notice merged into its turn) gets no copy of that work'() {
    const { store, imp, projects, c, chatOf } = await imported();
    const a = chatOf('a');
    const where = { sessionId: 'a', cwd: 'C:\\work\\app' };
    const withNotice = [...turns('a', 'C:\\work\\app', 0, 2), { ...user('<task-notification>done</task-notification>', { promptSource: 'system' }), ...where }, assistant('a-m9', text('Tests passed.'), where)];
    // As the earlier reader stored it: the work after the notice joined turn 1, so its message is in the chat.
    store.appendEvents(a.chatId, [{ type: 'assistant.message', messageId: 'a-m9', model: '', content: [text('Tests passed.')], usage: null, subagent: false, raw: null, at: at(), seq: 0, chatId: a.chatId, sessionId: 'a' }]);
    write(projects, 'C--work-app', 'a.jsonl', file(withNotice), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(startsOf(store, a.chatId), ['prompt 0', 'prompt 1']);
  },
  async 'a chat started and deleted in Weft before the import question is answered is not imported'() {
    const { engine, store, importer } = setUp();
    const projects = claudeCodeFolder();
    const imp = importer(projects);
    const mine = engine.addImportedChat({ title: 'mine', cwd: 'C:\\work\\app', sessionId: 'a', permissionMode: 'default', createdAt: at(), updatedAt: at() }, []);
    imp.forgetChat(mine.chatId);
    engine.deleteChat(mine.chatId);
    await imp.run({ isSortingAll: false });
    assert.deepEqual(store.listChats().map((x) => x.sessionId), ['b']);
  },
  async 'two Wefts with their own stores on one data folder see each other’s chats, and only one keeps up'() {
    const { store, imp, projects, c } = await imported();
    const otherEngine = new Engine({ dataDir: store.dataDir }, [], [claudeAdapter]);
    const other = createClaudeCodeImport({ engine: otherEngine, projectsDir: projects, tempDir, permissionMode: 'default', canSort: () => false, onProgress: () => {}, sync: { now: c.now, watch: false } });
    other.keepUp();
    // A chat started in the other window (a Claude Code session of its own), then continued in the terminal.
    const started = otherEngine.addImportedChat({ title: 'there', cwd: 'C:\\work\\web', sessionId: 'w', permissionMode: 'default', createdAt: at(), updatedAt: at() }, readTranscript(chatFile('w', 'C:\\work\\web', 1)).events);
    write(projects, 'C--work-web', 'w.jsonl', chatFile('w', 'C:\\work\\web', 2), c.now() - QUIET - 1);
    await imp.syncNow();
    await other.syncNow();
    const sessions = (s) => s.listChats().filter((x) => x.sessionId === 'w');
    assert.equal(sessions(store).length, 1);
    assert.equal(sessions(otherEngine.getStore()).length, 1);
    assert.equal(startsOf(store, started.chatId).length, 2);
    other.dispose();
  },
  async 'a chat list that can\'t be read for a moment (another window writing it) is kept, not emptied'() {
    const { store } = await imported();
    const before = store.listChats().length;
    const index = path.join(store.dataDir, 'chats.json');
    const good = fs.readFileSync(index, 'utf8');
    fs.writeFileSync(index, good.slice(0, 10));
    const warn = console.warn;
    console.warn = () => {};
    try { assert.equal(store.listChats().length, before); } finally { console.warn = warn; }
    fs.writeFileSync(index, good);
    assert.equal(store.listChats().length, before);
  },
  async 'a lock whose Weft is still running but stopped touching it is taken over'() {
    const c = fakeClock();
    const { store, importer } = setUp({ clock: c.now, timings: { rescanMs: 1_000 } });
    const projects = claudeCodeFolder();
    const imp = importer(projects);
    await imp.run({ isSortingAll: false });
    imp.dispose();
    const lock = path.join(store.dataDir, 'claude-code-sync.lock');
    fs.writeFileSync(lock, `${process.pid}:frozen`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const next = importer(projects);
    next.keepUp();
    write(projects, 'C--work-web', 'n.jsonl', chatFile('n', 'C:\\work\\web', 1), c.now() - QUIET - 1);
    await next.syncNow();
    assert.equal(store.listChats().filter((x) => x.sessionId === 'n').length, 1);
  },
  async 'a big chat found later is not sorted all at once: its replies wait for it to be opened'() {
    let refined = 0;
    const sorter = { name: 'test-sorter', async refine(turn, ctx, shown) { refined++; return { summary: shown.summary, items: shown.items, isSorted: true }; } };
    const { engine, imp, projects, c, chatOf } = await imported({ processors: [sorter] });
    write(projects, 'C--work-big', 'big.jsonl', file(turns('big', 'C:\\work\\big', 0, 60)), c.now() - QUIET - 1);
    write(projects, 'C--work-app', 'a.jsonl', file(turns('a', 'C:\\work\\app', 0, 30)), c.now() - QUIET - 1);
    await imp.syncNow();
    await tick();
    assert.equal(refined, 0);
    assert.equal(engine.unsortedReplyCount(chatOf('big').chatId), 60);
    engine.openChat(chatOf('big').chatId);
    await tick(); await tick();
    assert.equal(refined, 20, 'opening sorts the newest 20, as for any chat');
  },
  async 'a chat deleted in Weft, or moved to another agent, is not brought back'() {
    const { store, engine, imp, projects, c, chatOf } = await imported();
    const b = chatOf('b');
    imp.forgetChat(b.chatId);
    engine.deleteChat(b.chatId);
    const a = chatOf('a');
    store.saveChat({ ...a, agent: 'antigravity', sessionId: 'agy-1', agentHistory: { claude: { sessionId: 'a', permissionMode: 'default', seenEvents: 0 } } });
    write(projects, 'C--work-api', 'b.jsonl', file(turns('b', 'C:\\work\\api', 0, 3)), c.now() - QUIET - 1);
    write(projects, 'C--work-app', 'a.jsonl', file(turns('a', 'C:\\work\\app', 0, 3)), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.deepEqual(store.listChats().map((x) => x.sessionId), ['agy-1']);
    assert.equal(startsOf(store, a.chatId).length, 2);
  },
  async 'a chat started and deleted in Weft is not brought in from its Claude Code file'() {
    const { store, engine, imp, projects, c } = await imported();
    const mine = engine.addImportedChat({ title: 'made here', cwd: 'C:\\work\\app', sessionId: 'here', permissionMode: 'default', createdAt: at(), updatedAt: at() }, []);
    await imp.syncNow(); // the next look sees it
    engine.deleteChat(mine.chatId); // without forgetChat: the look already noted its session
    write(projects, 'C--work-app', 'here.jsonl', chatFile('here', 'C:\\work\\app', 1), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.ok(!store.listChats().some((x) => x.sessionId === 'here'));
  },
  async 'files that did not change are not read again, also after a restart'() {
    const { store, importer, imp, projects, c, chatOf } = await imported();
    const f = path.join(projects, 'C--work-app', 'a.jsonl');
    const { size, mtime } = fs.statSync(f);
    // Same size and time, other content: taken as unchanged (only the size and time are looked at).
    const other = file(turns('a', 'C:\\work\\app', 0, 3));
    fs.writeFileSync(f, other.slice(0, size).padEnd(size, ' '));
    fs.utimesSync(f, mtime, mtime);
    imp.dispose();
    const next = importer(projects);
    next.keepUp();
    await next.syncNow();
    assert.equal(startsOf(store, chatOf('a').chatId).length, 2);
  },
  async 'after declining, nothing is kept up'() {
    const c = fakeClock();
    const { store, importer } = setUp({ clock: c.now });
    const projects = claudeCodeFolder();
    const imp = importer(projects);
    imp.decline();
    imp.keepUp();
    write(projects, 'C--work-web', 'n.jsonl', chatFile('n', 'C:\\work\\web', 1), c.now() - QUIET - 1);
    await imp.syncNow();
    assert.equal(store.listChats().length, 0);
  },
  async 'watching the folder brings a new chat in without waiting for the look-over'() {
    const { store, imp, projects } = await imported({ clock: Date.now, watch: true, timings: { debounceMs: 50, quietMs: 0 } });
    write(projects, 'C--work-web', 'w.jsonl', chatFile('w', 'C:\\work\\web', 1), Date.now() - 1000);
    const until = Date.now() + 5000;
    while (Date.now() < until && !store.listChats().some((x) => x.sessionId === 'w')) await new Promise((r) => setTimeout(r, 50));
    if (!store.listChats().some((x) => x.sessionId === 'w')) {
      // Some systems can't watch a folder tree; the regular look-over covers them.
      console.log('    (watching not available here: covered by the look-over)');
      await imp.syncNow();
    }
    assert.ok(store.listChats().some((x) => x.sessionId === 'w'));
  },
};

// --- How a queued sort ends (Engine.sortAllReplies) ---

const engineTests = {
  async 'each queued sort reports sorted, failed, skipped (sorting off) or stopped (chat deleted)'() {
    const behaviours = ['sorted', 'failed', 'skipped', 'hang'];
    let call = 0;
    const sorter = {
      name: 'test-sorter',
      async refine(turn, ctx, shown, signal) {
        const how = behaviours[call++];
        if (how === 'failed') throw new Error('sorter down');
        if (how === 'skipped') return undefined;
        if (how === 'hang') return new Promise((resolve) => signal.addEventListener('abort', () => resolve(undefined)));
        return { summary: shown.summary, items: shown.items, isSorted: true };
      },
    };
    const engine = new Engine({ dataDir: fs.mkdtempSync(path.join(tmp, 'data-')) }, [sorter], [claudeAdapter]);
    const chat = readTranscript(chatFile('e', 'C:\\work\\app', 4));
    const info = engine.addImportedChat({ title: chat.title, cwd: chat.cwd, sessionId: chat.sessionId, permissionMode: 'default', createdAt: chat.createdAt, updatedAt: chat.updatedAt }, chat.events);
    assert.equal(engine.unsortedReplyCount(info.chatId), 4);
    const queued = engine.sortAllReplies(info.chatId);
    assert.equal(queued.length, 4);
    const first = await Promise.all(queued.slice(0, 3).map((q) => q.outcome));
    assert.deepEqual(first, ['sorted', 'failed', 'skipped']);
    engine.deleteChat(info.chatId);
    assert.equal(await queued[3].outcome, 'stopped');
  },
};

for (const [name, fn] of Object.entries(engineTests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}

for (const [name, fn] of Object.entries(serviceTests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}

for (const [name, fn] of Object.entries(syncTests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.stack); process.exitCode = 1; }
}
fs.rmSync(tmp, { recursive: true, force: true });
