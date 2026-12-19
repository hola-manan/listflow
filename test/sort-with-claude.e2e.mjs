// End-to-end test of sorting a Claude Code chat's replies with Claude Code itself (the default: each chat's own agent,
// on its cheap model), with the real Agent SDK and Claude Code runtime against the fake API (test/mock-api.mjs).
// No API key or network. Also prints what one sort sends, as a size estimate.
//   node test/sort-with-claude.e2e.mjs   (VERBOSE=1 for event logs)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Engine } from '../dist/core/index.js';
import { createProcessors } from '../dist/processors/index.js';
import { claudeAdapter } from '../dist/adapters/index.js';
import { INLINE_TURN_BYTES, SORTER_SYSTEM_PROMPT } from '../dist/categorize/index.js';
import { startMockApi } from './mock-api.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-sort-claude-'));
const work = path.join(tmp, 'project');
fs.mkdirSync(work);
const PROJECT_RULE = 'PROJECT-RULE: always answer in French.';
fs.writeFileSync(path.join(work, 'CLAUDE.md'), `${PROJECT_RULE}\n`);
const home = path.join(tmp, 'home');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
// A user hook that logs every prompt: it runs for the chat, and must not run for the sorter.
const hookLog = path.join(tmp, 'hook.log');
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
  hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `cat >> ${JSON.stringify(hookLog)}` }] }] },
}));
const mock = await startMockApi(work, { delayMs: 20 });
const extraEnv = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
const env = { ...process.env, ...extraEnv, ANTHROPIC_BASE_URL: mock.url };

const engine = new Engine({ dataDir: path.join(tmp, 'data'), apiKey: 'sk-ant-test-not-real', upstream: mock.url, extraEnv, processedHistory: () => false },
  createProcessors({ sortReplies: { adapters: [claudeAdapter], env, apiKey: 'sk-ant-test-not-real' } }), [claudeAdapter]);
engine.on('permission.request', (e) => engine.respondPermission(e.chatId, e.requestId, 'allow'));
if (process.env.VERBOSE) engine.on('*', (e) => console.log(e.chatId?.slice(0, 6), e.type, e.type === 'error' ? e.message : ''));
await engine.start();

const results = [];
const check = (name, fn) => { try { fn(); results.push(`  ✓ ${name}`); } catch (e) { results.push(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; } };
const sorterCalls = () => mock.requests.filter((r) => r.url.startsWith('/v1/messages') && !r.url.includes('count_tokens') && JSON.stringify(r.body.system ?? '').includes(SORTER_SYSTEM_PROMPT));

/** Sends a message and waits until its reply is sorted (or the sort failed). */
async function sortedTurn(chatId, text) {
  const done = new Promise((resolve) => {
    const off = engine.on('reply.structured', (e) => { if (e.chatId === chatId && !e.reply.isSorting && (e.reply.isSorted || e.reply.sortError)) { off(); resolve(e.reply); } });
  });
  const timeout = setTimeout(() => { console.error('timed out waiting for the sort'); process.exit(1); }, 120_000);
  await engine.send(chatId, text);
  const reply = await done;
  clearTimeout(timeout);
  return reply;
}

const chat = engine.createChat({ cwd: work });
const before = sorterCalls().length;
const reply = await sortedTurn(chat.chatId, 'Write notes please');
const calls = sorterCalls().slice(before);
const body = calls[0]?.body ?? {};
const text = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

check('the chat’s own agent (Claude Code) sorts its reply, with no agy installed', () => {
  assert.equal(reply.isSorted, true, reply.sortError);
  assert(reply.items.some((i) => i.category === 'needs_you' && i.description === 'Anything else?' && i.isVerbatim));
});
check('the sort runs on Haiku', () => assert.match(body.model ?? '', /haiku/i));
check('what the sort used counts against the chat’s savings (Weft Lean)', () => {
  const mine = engine.getSavings().byChat[chat.chatId];
  assert(mine?.distillTokens > 0, JSON.stringify(mine));
});
check('the sorter gets only Read and Grep: no shell, edits, web, subagents or MCP tools', () => {
  // Claude Code also sends a placeholder that can't be called (defer_loading, no input): it's not a tool the model can use.
  const names = (body.tools ?? []).filter((t) => !(t.name === 'DeferredToolPlaceholder' && t.defer_loading)).map((t) => t.name).sort();
  assert.deepEqual(names, ['Grep', 'Read']);
});
check('its system prompt is the short sorting one, not Claude Code’s coding instructions, and the project’s CLAUDE.md stays out', () => {
  const system = text(body.system);
  assert(system.includes(SORTER_SYSTEM_PROMPT));
  assert(!text(body).includes(PROJECT_RULE));
  assert(Buffer.byteLength(system) < 3_000, `${Buffer.byteLength(system)} bytes of system prompt`);
});
check('the user’s hooks run for the chat but not for the sorter', () => {
  const log = fs.existsSync(hookLog) ? fs.readFileSync(hookLog, 'utf8') : '';
  assert(log.includes('Write notes please'), 'the hook never ran for the chat');
  assert(!log.includes('You sort one turn'), 'the hook ran for the sorter');
});
check('the sort leaves no session in Claude Code’s chat list (Weft imports from there)', () => {
  const projects = path.join(home, '.claude', 'projects');
  const files = fs.existsSync(projects) ? fs.readdirSync(projects, { recursive: true }).filter((f) => String(f).endsWith('.jsonl')) : [];
  const sorts = files.filter((f) => fs.readFileSync(path.join(projects, String(f)), 'utf8').includes('You sort one turn'));
  assert.deepEqual(sorts, []);
});

// A turn too long to inline: the sorter reads the saved file, outside the chat's folder, without asking.
const long = `Write notes about this log:\n${'LONG-LOG-LINE 0123456789 abcdefghij\n'.repeat(Math.ceil((INLINE_TURN_BYTES * 1.5) / 36))}`;
const beforeLong = sorterCalls().length;
const longReply = await sortedTurn(chat.chatId, long);
const longCalls = sorterCalls().slice(beforeLong);
check('a turn too long to inline is read from its saved file with Read (outside the chat’s folder, not refused)', () => {
  assert.equal(longReply.isSorted, true, longReply.sortError);
  const results = longCalls.flatMap((c) => c.body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result');
  assert(results.length >= 1, 'the sorter never read the file');
  assert(results.every((r) => !r.is_error), text(results));
  assert(text(results).includes('LONG-LOG-LINE'));
});

// What one sort sends (the first, typical turn), for cost estimates. Bytes / 4 is a rough token count for English.
const bytes = (v) => Buffer.byteLength(text(v ?? ''));
const parts = { system: bytes(body.system), tools: bytes(body.tools), messages: bytes(body.messages) };
console.log(`  · one sort’s request: ${Object.entries(parts).map(([k, v]) => `${k} ${v} B`).join(', ')} (≈${Math.round((parts.system + parts.tools + parts.messages) / 4)} tokens); effort ${text(body.output_config ?? body.effort ?? 'not sent')}, thinking ${text(body.thinking ?? 'not sent')}`);

await engine.stop();
mock.close();
console.log(results.join('\n'));
console.log(process.exitCode ? 'some failed' : `all ${results.length} passed`);
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.warn(`Couldn't remove ${tmp}: ${e.message}`); }
