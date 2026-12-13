// A stand-in for Antigravity's `agy` CLI in print mode with stream-json in and
// out (`agy --input-format stream-json --output-format stream-json -p ""`).
// Each stdin line is a turn: it reads a file, then answers "Side answer: yes."
// A prompt containing "[slow]" waits 30 s first (to test Stop).
// A sort request (from the sort-replies processor) gets a JSON answer instead:
// one verbatim item per useful category, one made-up quote, one bad category,
// and it settles open item O1 when there is one. A turn containing
// "Write notes too" gets an answer that isn't JSON, to test sort failures.
//   $FAKE_AGY_LOG           JSONL: each process's arguments and every prompt it got, with pid and time (ms)
//   $FAKE_AGY_FLAKY_MARKER  if set and the file is missing, create it and fail once the
//                           way real agy sometimes does ("empty conversation id")
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const FLAKY_ERROR = 'failed to start conversation: backend returned an empty conversation id';
const args = process.argv.slice(2);
const conversationId = valueOf('--conversation') ?? randomUUID();
const usage = { input_tokens: 120, output_tokens: 8, thinking_tokens: 3, cache_read_tokens: 30, total_tokens: 128 };
let turns = 0;

log({ args });
send({ event: 'init', conversation_id: conversationId, init: { cwd: process.cwd(), tools: ['view_file', 'write_file', 'run_command'] } });

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  log({ prompt: msg.message.content });
  if (shouldFailOnce()) {
    process.stderr.write(`Error: ${FLAKY_ERROR}\n`);
    send({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: FLAKY_ERROR } });
    process.exit(1);
  }
  if (msg.message.content.includes('[slow]')) setTimeout(answer, 30_000);
  else if (msg.message.content.includes('<turn>')) answer(msg.message.content.includes('Write notes too') ? 'I could not sort this.' : sortAnswer(msg.message.content));
  else answer();
});

function sortAnswer(prompt) {
  const sorted = {
    summary: 'I wrote the notes file and checked the project.',
    items: [
      { category: 'built', kind: null, title: 'Created notes.md', quote: 'added a three-line summary in notes.md', importance: 4, files: ['notes.md'], evidence: 'not run' },
      { category: 'needs_you', title: 'Wants to know what else', quote: 'Anything else?', importance: 5 },
      { category: 'bugs', kind: 'own', title: 'Fixed a typo', quote: 'words that never appear in the turn', importance: 2 },
      { category: 'narration', title: 'Dropped', quote: 'Let me look', importance: 1 },
    ],
    resolves: prompt.includes('O1 [needs_you]') ? ['O1'] : [],
  };
  return 'Here you go:\n```json\n' + JSON.stringify(sorted) + '\n```';
}

function answer(text = 'Side answer: yes.') {
  turns++;
  const step = (index, fields) => send({ event: 'step_update', step_update: { conversation_id: conversationId, step_index: index, ...fields } });
  step(0, { state: 'DONE', step_type: 'user_input' });
  step(1, { state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'hello.txt' } } });
  step(1, { state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'hello.txt' }, output: '1 lines, 25 bytes' } });
  const half = Math.ceil(text.length / 2);
  step(2, { state: 'ACTIVE', step_type: 'agent_response', text_delta: text.slice(0, half) });
  step(2, { state: 'DONE', step_type: 'agent_response', text_delta: text.slice(half), usage });
  send({ event: 'result', result: { conversation_id: conversationId, status: 'SUCCESS', response: text, num_turns: turns, usage } });
}

function shouldFailOnce() {
  const marker = process.env.FAKE_AGY_FLAKY_MARKER;
  if (!marker || fs.existsSync(marker)) return false;
  fs.writeFileSync(marker, '');
  return true;
}

function valueOf(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }

function log(entry) {
  if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ pid: process.pid, at: Date.now(), ...entry }) + '\n');
}
