// End-to-end test with a fake Anthropic API: real Agent SDK + Claude Code
// runtime + per-chat capture proxies + processors. Side Ask and reply sorting
// run on a fake Antigravity CLI (fake-agy.mjs): the sorter is set to Antigravity, as
// a user can in Settings (sorting with Claude Code is tested in sort-with-claude.e2e.mjs).
// No API key or network.
//   npm test          (VERBOSE=1 for event logs)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Engine, HISTORY_NOTE, readJsonl } from '../dist/core/index.js';
import { createProcessors } from '../dist/processors/index.js';
import { claudeAdapter, createAntigravityAdapter } from '../dist/adapters/index.js';
import { startMockApi, QUESTION, PLAN } from './mock-api.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-test-'));
const work = path.join(tmp, 'project');
fs.mkdirSync(work);
fs.writeFileSync(path.join(work, 'hello.txt'), 'hello from the test file\n');

const mock = await startMockApi(work);
const fakeAgy = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url));
const fakeAgyAdapter = createAntigravityAdapter([process.execPath, fakeAgy]);
const adapters = [claudeAdapter, fakeAgyAdapter];
const agyLog = path.join(tmp, 'agy.jsonl');
const sortLog = path.join(tmp, 'agy-sort.jsonl');
/** Would answer Claude's questions and plans for the user if the engine let it. */
const overeager = { name: 'overeager', onToolRequest: ({ toolName }) => (['AskUserQuestion', 'ExitPlanMode'].includes(toolName) ? 'allow' : undefined) };
let isSortingOn = true;
/** Processed history waits for earlier replies to be sorted before a message goes; off where a test needs a reply left unsorted. */
let isHistoryOn = true;
const processorsFor = () => [overeager, ...createProcessors({ sortReplies: { adapters, preference: () => ({ agent: fakeAgyAdapter.id }), isEnabled: () => isSortingOn, env: { ...process.env, FAKE_AGY_LOG: sortLog } } })];
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const PLAN_FEEDBACK = 'Use fewer steps';
const approvePlansIn = new Set();
/** Answers like a person would: picks Blue, sends plan feedback (or approves), allows everything else. */
const answerAs = (eng) => (e) => {
  if (e.toolName === 'AskUserQuestion') eng.respondPermission(e.chatId, e.requestId, { decision: 'allow', answers: { [QUESTION.question]: 'Blue' } });
  else if (e.toolName === 'ExitPlanMode' && approvePlansIn.has(e.chatId)) eng.respondPermission(e.chatId, e.requestId, 'allow');
  else if (e.toolName === 'ExitPlanMode') eng.respondPermission(e.chatId, e.requestId, { decision: 'deny', message: PLAN_FEEDBACK });
  else eng.respondPermission(e.chatId, e.requestId, 'allow');
};

// ── engine ──
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
const engine = new Engine({
  dataDir: path.join(tmp, 'data'), apiKey: 'sk-ant-test-not-real', upstream: mock.url, processedHistory: () => isHistoryOn,
  extraEnv: {
    HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    FAKE_AGY_LOG: agyLog, FAKE_AGY_FLAKY_MARKER: path.join(tmp, 'agy-flaked'),
  },
}, processorsFor(), adapters);

const seen = [];
engine.on('*', (e) => { seen.push(e); if (process.env.VERBOSE) console.log(e.chatId.slice(0, 6), e.type, e.type === 'error' ? e.message : ''); });
engine.on('permission.request', answerAs(engine));
const replyFor = (eng, chatId, isWanted) => new Promise((resolve, reject) => {
  const off = eng.on('reply.structured', (e) => { if (e.chatId === chatId && isWanted(e.reply)) { off(); resolve(e); } });
  setTimeout(() => reject(new Error(`timed out waiting for ${chatId}; run with VERBOSE=1`)), 120_000);
});
const structuredFor = (chatId) => replyFor(engine, chatId, () => true);
const waitFor = async (isDone, what) => {
  for (const startedAt = Date.now(); !isDone(); await new Promise((r) => setTimeout(r, 100))) {
    if (Date.now() - startedAt > 120_000) throw new Error(`timed out waiting for ${what}`);
  }
};
const sortedFor = (eng, chatId) => replyFor(eng, chatId, (r) => !r.isSorting);

await engine.start();
const a = engine.createChat({ cwd: work });
const b = engine.createChat({ cwd: work });
const doneA = structuredFor(a.chatId), doneB = structuredFor(b.chatId);
const sortedA = sortedFor(engine, a.chatId), sortedB = sortedFor(engine, b.chatId);
await Promise.all([engine.send(a.chatId, 'Write notes. key sk-abcdefghijklmnopqrstuvwxyz'), engine.send(b.chatId, 'Write notes too')]);
const [sa] = await Promise.all([doneA, doneB]);
const statusAfterFirstReply = seen.filter((e) => e.chatId === a.chatId && e.type === 'status').at(-1)?.state;
const [sortedReplyA, sortedReplyB] = await Promise.all([sortedA, sortedB]);

// Claude asks mid-task: a question, a plan to approve, and a question in Full access mode.
const asker = engine.createChat({ cwd: work });
const planner = engine.createChat({ cwd: work, permissionMode: 'plan' });
const fullAccess = engine.createChat({ cwd: work, permissionMode: 'bypassPermissions' });
const approver = engine.createChat({ cwd: work, permissionMode: 'plan' });
approvePlansIn.add(approver.chatId);
const askDone = [asker, planner, fullAccess, approver].map((c) => structuredFor(c.chatId));
await engine.send(asker.chatId, 'Ask me which color');
await engine.send(planner.chatId, 'Plan it');
await engine.send(fullAccess.chatId, 'Ask me which color');
await engine.send(approver.chatId, 'Plan it');
const [askReply, planReply, fullAccessReply, approveReply] = await Promise.all(askDone);

const side = await engine.sideAsk(a.chatId, 'Quick: is this safe?');
const sideDone = await structuredFor(side.chatId);
const followUp = await engine.sideAsk(a.chatId, 'And is it fast?');
await structuredFor(followUp.chatId);
const sideEnded = () => new Promise((resolve) => { const off = engine.on('turn.end', (e) => { if (e.chatId === side.chatId) { off(); resolve(e); } }); });
await engine.sideAsk(a.chatId, '[slow] Take your time');
const stopped = sideEnded();
await new Promise((r) => setTimeout(r, 500));
await engine.interrupt(side.chatId);
const stoppedEnd = await stopped;
await engine.sideAsk(a.chatId, 'After the stop?');
await structuredFor(side.chatId);
await new Promise((r) => setTimeout(r, 300));
// Sorting turned off mid-turn: the sorter's agy, started when the turn began, must be closed unused.
const sorterRuns = () => readJsonl(sortLog).filter((e) => e.args);
const unsorted = engine.createChat({ cwd: work });
const offWhenRunning = engine.on('status', (e) => { if (e.chatId === unsorted.chatId && e.state === 'running') isSortingOn = false; });
const runsBeforeUnsorted = sorterRuns().length;
const unsortedDone = structuredFor(unsorted.chatId);
await engine.send(unsorted.chatId, 'Write notes');
const unsortedReply = await unsortedDone;
offWhenRunning();
await new Promise((r) => setTimeout(r, 300));
// Checked now: engine.stop() later would close it anyway and hide a missing turn-end cleanup.
const unusedSorters = sorterRuns().slice(runsBeforeUnsorted).map((e) => ({ pid: e.pid, isAlive: isAlive(e.pid) }));
// Sorting off from the start: no agy at all.
const runsBeforeOff = sorterRuns().length;
const offDone = structuredFor(unsorted.chatId);
await engine.send(unsorted.chatId, 'Write notes');
await offDone;
await new Promise((r) => setTimeout(r, 300));
const runsWhileOff = sorterRuns().length - runsBeforeOff;
isSortingOn = true;
// Processed history is made of the sorted items: a message sent while the last reply is being sorted waits for it,
// then Claude gets the items that pass the cutoff (4+), with Bugs & fixes left out.
const mainBodies = (from) => mock.requests.slice(from).filter((r) => r.url.startsWith('/v1/messages') && r.body?.tools?.some((t) => t.name === 'Write')).map((r) => r.body);
const turnEnded = (chatId) => new Promise((resolve) => { const off = engine.on('turn.end', (e) => { if (e.chatId === chatId) { off(); resolve(e); } }); });
const waiter = engine.createChat({ cwd: work });
const waiterShown = replyFor(engine, waiter.chatId, (r) => r.isSorting);
await engine.send(waiter.chatId, 'Write notes');
await waiterShown;
const waiterFrom = mock.requests.length;
const waiterEnded = turnEnded(waiter.chatId);
await engine.send(waiter.chatId, 'Write more notes');
const waiterEnd = await waiterEnded;
const waiterBodies = mainBodies(waiterFrom);
await sortedFor(engine, waiter.chatId);
// A reply whose sort fails: the message waits for its second try, then Claude gets the final reply instead.
const failing = engine.createChat({ cwd: work });
const failingShown = replyFor(engine, failing.chatId, (r) => r.isSorting);
await engine.send(failing.chatId, 'Write notes too');
await failingShown;
const failingFrom = mock.requests.length;
const failingEnded = turnEnded(failing.chatId);
await engine.send(failing.chatId, 'Write notes');
const failingEnd = await failingEnded;
const failingBodies = mainBodies(failingFrom);
await sortedFor(engine, failing.chatId);

// A middle reply whose sort fails: retried later, it must not see (or settle) the open items of the reply after it.
// (With processed history on, the third message would wait for the retry instead: see processed-history.e2e.mjs.)
isHistoryOn = false;
const middle = engine.createChat({ cwd: work });
for (const prompt of ['Write notes', 'Write notes too', 'Write notes']) {
  const settled = sortedFor(engine, middle.chatId);
  await engine.send(middle.chatId, prompt);
  await settled;
}
isHistoryOn = true;
// More replies to sort than a message waits for (an old or imported chat): the message goes at once, and the
// backlog is sorted meanwhile.
isSortingOn = false;
const backlog = engine.createChat({ cwd: work });
for (const prompt of ['Write notes', 'Write notes', 'Write notes', 'Write notes']) {
  const shown = structuredFor(backlog.chatId);
  await engine.send(backlog.chatId, prompt);
  await shown;
}
await new Promise((r) => setTimeout(r, 300));
isSortingOn = true;
const backlogFrom = seen.length;
const backlogEnded = turnEnded(backlog.chatId);
await engine.send(backlog.chatId, 'Write notes');
await backlogEnded;
const backlogSeen = seen.slice(backlogFrom).filter((e) => e.chatId === backlog.chatId);
await waitFor(() => engine.unsortedReplyCount(backlog.chatId) === 0, 'the backlog to be sorted');
// A sort still running when the engine stops (settings change, quit) must not leave the reply spinning.
const slowSorter = engine.createChat({ cwd: work });
const slowShown = replyFor(engine, slowSorter.chatId, (r) => r.isSorting);
const slowSettled = sortedFor(engine, slowSorter.chatId);
await engine.send(slowSorter.chatId, 'Write notes [slow]');
await slowShown;
// A message waiting for that sort can be stopped: it isn't sent, and the chat is idle again.
const stopWhileWaiting = engine.send(slowSorter.chatId, 'Write notes').then(() => 'sent', (e) => e.message);
await waitFor(() => seen.some((e) => e.chatId === slowSorter.chatId && e.type === 'status' && e.state === 'waiting'), 'the message to wait for the sort');
// A message sent while another waits for the sort queues behind it (the chat is busy, as while a reply runs).
const queuedWhileWaiting = await engine.send(slowSorter.chatId, 'And this too');
await engine.interrupt(slowSorter.chatId);
const stoppedWaiting = await stopWhileWaiting;
await new Promise((r) => setTimeout(r, 500));
await engine.stop();
const stoppedSort = await slowSettled;

// "Restart the app": a fresh engine on the same data folder resumes chat A.
const engine2 = new Engine({
  dataDir: path.join(tmp, 'data'), apiKey: 'sk-ant-test-not-real', upstream: mock.url,
  extraEnv: {
    HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    FAKE_AGY_LOG: agyLog, FAKE_AGY_FLAKY_MARKER: path.join(tmp, 'agy-flaked'),
  },
}, processorsFor(), adapters);
engine2.on('permission.request', answerAs(engine2));
await engine2.start();
const reopened = engine2.openChat(a.chatId);
const resumedSorted = sortedFor(engine2, a.chatId);
await engine2.send(a.chatId, 'And one more thing');
const resumedReply = await resumedSorted;
// Every reply ends up sorted: opening a chat sorts the replies that finished while sorting was off.
const backfillSorted = new Map();
const offBackfill = engine2.on('reply.structured', (e) => { if (e.chatId === unsorted.chatId && !e.reply.isSorting) backfillSorted.set(e.reply.turnId, e.reply); });
const unsortedOpened = engine2.openChat(unsorted.chatId);
const unsortedTurnIds = unsortedOpened.events.filter((e) => e.type === 'turn.start').map((e) => e.turnId);
const reopenedWhileSorting = engine2.openChat(unsorted.chatId).sorting;
await waitFor(() => backfillSorted.size === unsortedTurnIds.length, 'older replies to be sorted');
offBackfill();
const middleRetried = replyFor(engine2, middle.chatId, (r) => !r.isSorting);
const middleOpened = engine2.openChat(middle.chatId);
const middleTurnIds = middleOpened.events.filter((e) => e.type === 'turn.start').map((e) => e.turnId);
const middleRetry = await middleRetried;
const middleOpenedAgain = engine2.openChat(middle.chatId);
engine2.deleteChat(fullAccess.chatId);
await engine2.stop();
mock.close();

// ── checks ──
const of = (chatId, type) => seen.filter((e) => e.chatId === chatId && (!type || e.type === type));
const check = (name, fn) => { try { fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; } };
const store = engine.getStore();
const chatA = store.getChat(a.chatId), chatB = store.getChat(b.chatId), chatSide = store.getChat(side.chatId);
console.log(`\n${seen.length} events across all chats\n`);

check('two chats ran with separate agent sessions', () => assert(chatA.sessionId && chatB.sessionId && chatA.sessionId !== chatB.sessionId));
check('the two chats overlapped in time', () => {
  const endA = of(a.chatId, 'turn.end')[0].seq, startB = of(b.chatId, 'turn.start')[0].seq;
  assert(startB < endA);
});
check('prompt rewritten by redact-secrets', () => assert(of(a.chatId, 'turn.start')[0].text.includes('[REDACTED]')));
check('permission asked and answered per chat', () => assert(of(a.chatId, 'permission.resolved').some((e) => e.by === 'ui') && of(b.chatId, 'permission.resolved').some((e) => e.by === 'ui')));
check('Write actually happened', () => assert(fs.existsSync(path.join(work, 'notes.md'))));
check('turn.end lists the changed file', () => assert.deepEqual(of(a.chatId, 'turn.end')[0].files, [{ path: 'notes.md', added: 3, removed: 0 }]));
check('structured reply: summary, 2 items, footer', () => {
  const r = sa.reply;
  assert.equal(r.summary, 'I wrote the notes file and checked the project.');
  assert.deepEqual(r.items.map((i) => i.title), ['Create notes.md', 'Check hello.txt']);
  assert.equal(r.footer, 'Anything else?');
});
check('item 1 carries the real diff', () => assert.deepEqual([sa.reply.items[0].file, sa.reply.items[0].diff], ['notes.md', { added: 3, removed: 0 }]));
check('API calls attributed to the right chat', () => {
  const ea = store.readExchanges(a.chatId).filter((x) => x.request?.tools?.some((t) => t.name === 'Write'));
  const eb = store.readExchanges(b.chatId).filter((x) => x.request?.tools?.some((t) => t.name === 'Write'));
  assert(ea.length >= 2 && eb.length >= 2, `${ea.length}/${eb.length}`);
});
check('turn tokens counted from the proxy', () => assert(of(a.chatId, 'turn.end')[0].usage.input >= 200));
const agyRuns = readJsonl(agyLog).filter((e) => e.args), agyPrompts = readJsonl(agyLog).filter((e) => e.prompt);
check('Side Ask ran on Antigravity as a branch of chat A', () => assert(chatSide.kind === 'side' && chatSide.parentChatId === a.chatId && chatSide.agent === 'antigravity' && chatSide.sessionId));
check('Side Ask got its answer', () => assert.equal(sideDone.reply.summary, 'Side answer: yes.'));
check('Side Ask sent chat A\'s whole context to agy', () => {
  const p = agyPrompts[0].prompt;
  for (const part of ['<main_chat>', '## User\nWrite notes.', '## Tool call: Write', 'notes.md', '## Tool result', 'I wrote the notes file', 'Side question: Quick: is this safe?']) assert(p.includes(part), part);
});
check('secrets redacted before the context left for agy', () => assert(agyPrompts.every((e) => !e.prompt.includes('sk-abcdefghijklmnopqrstuvwxyz'))));
check('agy ran read-only', () => assert(agyRuns.every((r) => ['write_file(*)', 'command(*)'].every((rule) => r.args[r.args.indexOf('--settings') + 1].includes(rule)))));
check('agy start race retried with the same prompt', () => assert(agyPrompts[0].prompt === agyPrompts[1].prompt && agyPrompts[0].pid !== agyPrompts[1].pid));
check('follow-up reused the agy process and sent only what was new', () => {
  assert.equal(followUp.chatId, side.chatId);
  assert.equal(agyPrompts[2].pid, agyPrompts[1].pid);
  assert.equal(agyPrompts[2].prompt, 'Side question: And is it fast?');
});
check('Side Ask tokens counted from agy', () => assert(of(side.chatId, 'turn.end').filter((e) => e.ok).every((e) => e.usage.input === 120)));
check('every answered side turn reports its tool call, with unique ids', () => {
  const calls = of(side.chatId, 'tool.call');
  assert.equal(calls.length, of(side.chatId, 'turn.end').filter((e) => e.ok).length);
  assert.equal(new Set(calls.map((c) => c.toolUseId)).size, calls.length);
});
check('Stop ends the side turn', () => assert.deepEqual([stoppedEnd.ok, stoppedEnd.resultText], [false, 'Stopped.']));
check('after Stop, agy restarts and resumes the same conversation', () => {
  const after = agyPrompts.find((e) => e.prompt === 'Side question: After the stop?');
  const slow = agyPrompts.find((e) => e.prompt.includes('[slow]'));
  const run = agyRuns.find((r) => r.pid === after.pid);
  assert(after.pid !== slow.pid);
  assert.equal(run.args[run.args.indexOf('--conversation') + 1], chatSide.sessionId);
});
check('main chat untouched by Side Ask', () => assert(!store.readEvents(a.chatId).some((e) => e.type === 'turn.start' && e.text.includes('Quick: is this safe'))));
check('side chats hidden from chat list', () => assert(!engine.listChats().some((c) => c.kind === 'side')));
check('chat titled from first prompt', () => assert(chatB.title.startsWith('Write notes too')));
check('chat-export transcript written', () => assert(fs.readFileSync(path.join(tmp, `data/processors/chat-export/${a.chatId}.md`), 'utf8').includes('I wrote the notes file')));
check('token-ledger turns.csv written', () => assert(fs.readFileSync(path.join(tmp, 'data/processors/token-ledger/turns.csv'), 'utf8').split('\n').length >= 4));
const sorted = sortedReplyA.reply;
const byCategory = (cat) => sorted.items.filter((i) => i.category === cat);
check('the chat is free while the reply is being sorted', () => {
  assert.equal(sa.reply.isSorting, true);
  assert.equal(statusAfterFirstReply, 'idle');
});
check('sorted reply replaces the plain split', () => assert.deepEqual([sorted.isSorted, sorted.isSorting, sorted.by, sorted.turnId], [true, false, 'sort-replies', sa.reply.turnId]));
check('sorted items carry categories; an unknown category is dropped', () => assert.deepEqual(sorted.items.map((i) => i.category), ['built', 'needs_you', 'bugs']));
check('quotes found in the turn are verbatim; a made-up one is flagged', () => {
  assert.deepEqual(sorted.items.map((i) => i.isVerbatim), [true, true, false]);
  assert.equal(sorted.summary, 'I wrote the notes file and checked the project.');
});
check('built item gets the real diff and its evidence', () => {
  const built = byCategory('built')[0];
  assert.deepEqual([built.file, built.diff, built.facts], ['notes.md', { added: 3, removed: 0 }, [{ label: 'Evidence', value: 'not run' }]]);
});
check('sorter got the whole turn: prompt, tool call, tool result, final reply', () => {
  const p = readJsonl(sortLog).find((e) => e.prompt?.includes('Write notes.'))?.prompt ?? '';
  for (const part of ['## User\nWrite notes.', '## Tool call: Write', '## Tool result', '## Agent final reply\nI wrote the notes file', 'Earlier open items:\n(none)']) assert(p.includes(part), part);
  assert(!p.includes('sk-abcdefghijklmnopqrstuvwxyz'), 'secret redacted');
});
check('a sort cut off by a stop settles with a note instead of spinning', () => assert.deepEqual([stoppedSort.reply.isSorting, stoppedSort.reply.isSorted, stoppedSort.reply.sortError], [false, undefined, 'Sorting stopped before it finished.']));
const sortEntries = readJsonl(sortLog);
const sortPrompts = sortEntries.filter((e) => e.prompt);
check('the sorter\'s agy starts while Claude is still working, not after', () => {
  const prompt = sortPrompts.find((e) => e.prompt.includes('Write notes.'));
  const started = sortEntries.find((e) => e.args && e.pid === prompt.pid);
  assert(started.at < Date.parse(of(a.chatId, 'turn.end')[0].at), 'started after the turn ended');
});
check('every sort runs on its own agy process', () => assert.equal(new Set(sortPrompts.map((e) => e.pid)).size, sortPrompts.length));
check('a sorter agy left unused (sorting turned off mid-turn) is closed when the turn ends', () => {
  const prompted = new Set(sortPrompts.map((e) => e.pid));
  assert.equal(unsortedReply.reply.isSorting, undefined);
  assert.equal(unusedSorters.length, 1, 'one agy started at turn start');
  assert(!prompted.has(unusedSorters[0].pid), 'it was never sent the turn');
  assert(!unusedSorters[0].isAlive, 'still running after the turn ended');
});
check('no sorter agy starts while sorting is off', () => assert.equal(runsWhileOff, 0));
const textOfBody = (b) => JSON.stringify(b.messages);
check('processed history: a message sent while the last reply is sorted waits, then Claude gets its important items only', () => {
  const [t1, t2] = of(waiter.chatId, 'turn.start');
  const waited = of(waiter.chatId, 'status').find((e) => e.state === 'waiting' && e.seq > t1.seq);
  const sorted = of(waiter.chatId, 'reply.structured').find((e) => e.reply.turnId === t1.turnId && e.reply.isSorted);
  assert(waited && sorted && waited.seq < sorted.seq && sorted.seq < t2.seq, 'the second turn started before the first reply was sorted');
  assert.equal(waiterEnd.history?.mode, 'processed');
  const body = waiterBodies[0];
  assert(body && textOfBody(body).includes(HISTORY_NOTE.slice(0, 40)), 'the first call has no processed history');
  const history = textOfBody(body);
  assert(history.includes('Needs you:\\n- Wants to know what else: Anything else?'), history);
  assert(history.includes('Built:\\n- Created notes.md (notes.md; evidence: not run): added a three-line summary in notes.md'), history);
  for (const left of ['Fixed a typo', 'Work log', 'I wrote the notes file and checked the project.']) assert(!history.includes(left), `${left} reached Claude`);
  const [entry] = engine.getStore().readProcessedHistory(waiter.chatId);
  assert.deepEqual([entry.turnId, entry.by, entry.user], [t1.turnId, 'sorted', 'Write notes']);
});
check('processed history: a reply whose sort fails twice goes as its final reply, after the second try', () => {
  const [t1, t2] = of(failing.chatId, 'turn.start');
  const last = of(failing.chatId, 'reply.structured').filter((e) => e.reply.turnId === t1.turnId && e.seq < t2.seq).at(-1);
  assert.equal(last.reply.sortAttempts, 2);
  assert.equal(failingEnd.history?.mode, 'processed');
  const [entry] = engine.getStore().readProcessedHistory(failing.chatId);
  assert.equal(entry.by, 'reply');
  assert(textOfBody(failingBodies[0]).includes('I wrote the notes file and checked the project.'), 'the final reply is missing');
  assert(!textOfBody(failingBodies[0]).includes('Work log'));
});
check('processed history: a message never waits on a backlog of unsorted replies; the backlog sorts meanwhile', () => {
  assert(!backlogSeen.some((e) => e.type === 'status' && e.state === 'waiting'), 'the message waited');
  const [firstTurn] = of(backlog.chatId, 'turn.start');
  const sortedBacklog = new Set(of(backlog.chatId, 'reply.structured').filter((e) => e.reply.isSorted).map((e) => e.reply.turnId));
  assert(sortedBacklog.has(firstTurn.turnId), 'the backlog was not sorted');
  assert.equal(sortedBacklog.size, 5);
});
check('processed history: stopping a message that waits for a sort cancels it', () => {
  assert.match(stoppedWaiting, /Stopped before sending/);
  assert.equal(of(slowSorter.chatId, 'turn.start').length, 1);
  const statuses = of(slowSorter.chatId, 'status').map((e) => e.state);
  assert.deepEqual(statuses.slice(statuses.lastIndexOf('waiting'), statuses.lastIndexOf('waiting') + 2), ['waiting', 'idle']);
});
check('processed history: a message sent while another waits for a sort is queued, and stays queued after Stop', () => {
  assert.ok(queuedWhileWaiting.queuedId, JSON.stringify(queuedWhileWaiting));
  assert.deepEqual(of(slowSorter.chatId, 'queue.updated').at(-1).queued.map((q) => q.text), ['And this too']);
  assert.equal(of(slowSorter.chatId, 'error').filter((e) => e.where === 'queue').length, 0, 'Stop showed a queue error');
});
check('a failed middle reply is retried with only earlier open items, and given up after 2 tries', () => {
  assert.deepEqual(middleOpened.sorting, [middleTurnIds[1]]);
  assert.deepEqual([middleRetry.reply.turnId, middleRetry.reply.isSorted, middleRetry.reply.sortAttempts], [middleTurnIds[1], undefined, 2]);
  assert.deepEqual(middleOpenedAgain.sorting, [], 'not retried a third time');
  const middlePrompts = readJsonl(sortLog).filter((e) => e.prompt?.includes('<turn>') && e.prompt.includes('Write notes too')).map((e) => e.prompt);
  const lastTurnPrompt = readJsonl(sortLog).filter((e) => e.prompt?.includes('<turn>') && e.prompt.includes('O1 [needs_you]')).length;
  assert(lastTurnPrompt > 0, 'the third reply was shown the first reply\'s open items');
  // Turn 3 settled turn 1's item and left its own; turn 2 came before turn 3, so it is shown neither.
  assert(middlePrompts.at(-1).includes('Earlier open items:\n(none)'), 'the retry was shown a later reply\'s open items');
});
check('opening a chat sorts its older unsorted replies, oldest first, once', () => {
  assert.equal(unsortedTurnIds.length, 2);
  assert.deepEqual(unsortedOpened.sorting, unsortedTurnIds);
  assert.deepEqual(reopenedWhileSorting, unsortedTurnIds, 'opening again does not queue them twice');
  assert.deepEqual([...backfillSorted.keys()], unsortedTurnIds);
  assert([...backfillSorted.values()].every((r) => r.isSorted && r.items.length > 0));
});
check('sorter ran read-only', () => assert(readJsonl(sortLog).filter((e) => e.args).every((r) => r.args[r.args.indexOf('--settings') + 1].includes('write_file(*)'))));
check('the Antigravity sorter runs on its cheap model at low effort', () => assert(readJsonl(sortLog).filter((e) => e.args).every((r) =>
  r.args[r.args.indexOf('--model') + 1] === 'Gemini 4 Hydrogen' && r.args[r.args.indexOf('--effort') + 1] === 'low')));
check('side chats are not sorted', () => assert(!readJsonl(sortLog).some((e) => e.prompt?.includes('Side question'))));
check('after a restart the sorter still knows the open items, and settles them', () => {
  const p = readJsonl(sortLog).filter((e) => e.prompt?.includes('And one more thing')).at(-1)?.prompt ?? '';
  assert(p.includes('O1 [needs_you] Wants to know what else'), 'open item passed on');
  assert.deepEqual(resumedReply.reply.resolves, [`${sa.reply.turnId}:s2`]);
});
check('a failed sort keeps the plain split, with the reason', () => {
  const r = sortedReplyB.reply;
  assert.deepEqual([r.isSorted, r.isSorting, r.items.length], [undefined, false, 2]);
  assert.match(r.sortError, /did not answer with JSON/);
});
check('question card answer reaches Claude (processors can\'t answer it)', () => {
  const req = of(asker.chatId, 'permission.request')[0];
  assert.equal(req?.toolName, 'AskUserQuestion');
  const resolved = of(asker.chatId, 'permission.resolved').find((e) => e.requestId === req.requestId);
  assert.deepEqual([resolved?.by, resolved?.answers], ['ui', { [QUESTION.question]: 'Blue' }]);
  assert(askReply.reply.summary.startsWith('Got: ') && askReply.reply.summary.includes('Blue'), askReply.reply.summary);
});
check('plan card shows the plan, and feedback reaches Claude', () => {
  const req = of(planner.chatId, 'permission.request')[0];
  assert.deepEqual([req?.toolName, req?.plan], ['ExitPlanMode', PLAN]);
  assert(planReply.reply.summary.includes(PLAN_FEEDBACK), planReply.reply.summary);
});
check('approving a plan ends plan mode: the chat asks before edits and commands', () => {
  assert.equal(of(approver.chatId, 'permission.resolved').at(-1)?.by, 'ui');
  assert.equal(store.getChat(approver.chatId).permissionMode, 'default');
  assert(approveReply.reply.summary.startsWith('Got: '), approveReply.reply.summary);
});
check('deleting a chat deletes its processor files', () => {
  assert(!fs.existsSync(path.join(tmp, `data/processors/chat-export/${fullAccess.chatId}.md`)));
  assert(!engine2.getStore().getChat(fullAccess.chatId) && !fs.existsSync(store.chatDir(fullAccess.chatId)));
  assert(fs.existsSync(path.join(tmp, `data/processors/chat-export/${a.chatId}.md`)));
});
check('questions reach you even in Full access mode', () => {
  assert.equal(of(fullAccess.chatId, 'permission.request')[0]?.toolName, 'AskUserQuestion');
  assert(fullAccessReply.reply.summary.includes('Blue'), fullAccessReply.reply.summary);
});
check('reopened chat replays its stored events', () => assert(reopened.events.some((e) => e.type === 'reply.structured')));
check('after restart the chat resumes with its history (the earlier prompt and its sorted items)', () => {
  const reqs = engine.getStore().readExchanges(a.chatId).filter((x) => JSON.stringify(x.request?.messages ?? '').includes('And one more thing'));
  const sent = reqs.length ? JSON.stringify(reqs[0].request.messages) : '';
  assert(sent.includes('Write notes. key') && sent.includes('Anything else?'), sent.slice(0, 400));
});
console.log(`\nData in ${tmp}/data`);
