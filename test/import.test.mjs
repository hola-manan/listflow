// Unit tests for bringing in Claude Code chats (src/import/, docs/spec.md section 3):
// reading their files into Listflow chats, and the once-per-user import with its sorting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTranscript, promptOf, createClaudeCodeImport } from '../dist/import/index.js';
import { Engine } from '../dist/core/index.js';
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
    assert.equal(chat.turnCount, 2);
    const starts = chat.events.filter((e) => e.type === 'turn.start').map((e) => e.text);
    assert.deepEqual(starts, ['Fix the login bug in auth.ts', '/review auth.ts']);
  },
  'a background-task notice joins the turn in progress; subagent work is left out'() {
    const chat = readTranscript(transcript);
    const firstEnd = chat.events.find((e) => e.type === 'turn.end');
    assert.equal(firstEnd.resultText, 'Tests passed.');
    const texts = chat.events.filter((e) => e.type === 'assistant.message').flatMap((e) => e.content.filter((b) => b.type === 'text').map((b) => b.text));
    assert.ok(!texts.includes('subagent chatter'));
  },
  'blocks of one API message become one message; tool calls and results come through in order'() {
    const chat = readTranscript(transcript);
    const first = chat.events.slice(0, chat.events.findIndex((e) => e.type === 'turn.end') + 1);
    assert.deepEqual(first.map((e) => e.type), ['turn.start', 'assistant.message', 'tool.call', 'tool.result', 'assistant.message', 'tool.call', 'tool.result', 'assistant.message', 'assistant.message', 'turn.end']);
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
};

for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}

// --- The once-per-user import (createClaudeCodeImport) ---

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-import-'));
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
function setUp({ canSort = true, passedOver = 0 } = {}) {
  const engine = new Engine({ dataDir: fs.mkdtempSync(path.join(tmp, 'data-')) }, [], [claudeAdapter]);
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
  const importer = (projectsDir) => createClaudeCodeImport({
    engine: sorting, projectsDir, tempDir, permissionMode: 'acceptEdits', canSort: () => canSort, onProgress: (p) => reports.push(p),
  });
  return { engine, store: engine.getStore(), sorts, reports, importer };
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
  async 'chats Listflow already has (same session) are not offered or imported'() {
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
fs.rmSync(tmp, { recursive: true, force: true });
