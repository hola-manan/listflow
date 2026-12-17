// Regression tests for the defects found in the project audit. Each block names the fix it guards.
// Pure functions and a few throwaway folders: no model, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile, listFiles, repoUrl, repoName, remoteKey, staysInside } from '../dist/workspace/index.js';
import { readTranscript } from '../dist/import/claude-code-transcript.js';
import { mergeHistories } from '../ui/src/categories.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-audit-'));
const tests = {};
const test = (name, fn) => { tests[name] = fn; };

// ── workspace: paths ──
test('readFile follows no link out of the folder', () => {
  const root = path.join(tmp, 'proj'); const outside = path.join(tmp, 'secret');
  fs.mkdirSync(root); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'key'), 'TOPSECRET');
  fs.symlinkSync(path.join(outside, 'key'), path.join(root, 'link.txt'));
  fs.symlinkSync(outside, path.join(root, 'dirlink'));
  assert.throws(() => readFile(root, 'link.txt'), /outside the connected folder/);
  assert.throws(() => readFile(root, 'dirlink/key'), /outside the connected folder/);
  assert.throws(() => readFile(root, '../secret/key'), /outside the connected folder/);
  fs.writeFileSync(path.join(root, 'ok.txt'), 'fine');
  fs.symlinkSync(path.join(root, 'ok.txt'), path.join(root, 'inner-link.txt'));
  assert.equal(readFile(root, 'inner-link.txt').text, 'fine');
});
test('readFile refuses a device file', () => {
  if (process.platform === 'win32') return;
  const root = path.join(tmp, 'dev'); fs.mkdirSync(root);
  fs.symlinkSync('/dev/zero', path.join(root, 'zero'));
  assert.throws(() => readFile(root, 'zero'), /outside the connected folder|regular file/);
});
test('a file whose name starts with ".." is inside the folder', () => {
  const root = path.join(tmp, 'dots'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, '..notes'), 'hello');
  assert.equal(readFile(root, '..notes').text, 'hello');
  assert.equal(staysInside('..notes'), true);
  assert.equal(staysInside('..'), false);
  assert.equal(staysInside(path.join('..', 'x')), false);
});

// ── workspace: Windows paths are paths, not GitHub names ──
test('a Windows path is a local repository', () => {
  assert.equal(repoUrl('github', 'C:\\repos\\x'), 'C:\\repos\\x');
  assert.equal(repoUrl('github', 'D:/repos/x'), 'D:/repos/x');
  assert.equal(repoUrl('github', '\\\\server\\share\\x'), '\\\\server\\share\\x');
  assert.equal(repoUrl('github', 'octocat/hello'), 'https://github.com/octocat/hello.git');
  assert.equal(repoName('C:\\repos\\my-app'), 'my-app');
  assert.ok(!remoteKey('C:\\repos\\x').includes('c/'), remoteKey('C:\\repos\\x'));
});

// ── import: a malformed line must not drop the chat ──
test('a transcript with null and number lines and null blocks still imports', () => {
  const e = (o) => JSON.stringify(o);
  const lines = [
    'null', '42', '[]', '"text"',
    e({ type: 'user', sessionId: 's1', cwd: '/p', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello there' } }),
    e({ type: 'assistant', sessionId: 's1', cwd: '/p', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', model: 'x', content: [null, { type: 'text', text: 'hi!' }, 7] } }),
    e({ type: 'user', sessionId: 's1', cwd: '/p', message: { role: 'user', content: [null, { type: 'tool_result', tool_use_id: 't' }] } }),
  ];
  const chat = readTranscript(lines.join('\n'));
  assert.ok(chat, 'chat was dropped');
  assert.equal(chat.turnCount, 1);
});

// ── UI: importance saved by two editor tabs ──
test('two tabs\' importance histories merge, keeping both changes and a first entry from the beginning', () => {
  const v = (n) => ({ needs_you: n });
  const mine = [{ at: '', values: v(3) }, { at: '2026-01-02', values: v(4) }];
  const theirs = [{ at: '', values: v(3) }, { at: '2026-01-03', values: v(5) }];
  const merged = mergeHistories(theirs, mine);
  assert.deepEqual(merged.map((e) => e.at), ['', '2026-01-02', '2026-01-03']);
  assert.deepEqual(mergeHistories([], mine), mine);
});

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { failed++; console.log('  ✗', name, '-', err.message); }
}
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) process.exit(1);
console.log(`audit-fixes: all ${Object.keys(tests).length} passed`);
