// Pasted images and slash commands, end to end with a fake Anthropic API (mock-api.mjs) and the real Agent SDK +
// Claude Code: an image attached to a message (and to a Side Ask question) reaches the API as an image block, the
// chat's agent lists its slash commands without the ones Weft leaves out, and a slash command runs as a turn.
// No API key or network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Engine, isPastedImage, isSlashCommand } from '../dist/core/index.js';
import { claudeAdapter } from '../dist/adapters/index.js';
import { startMockApi } from './mock-api.mjs';

let failures = 0;
const step = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.log(`  ✗ ${name} - ${e.message}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-images-'));
const work = path.join(tmp, 'project');
const home = path.join(tmp, 'home');
fs.mkdirSync(work);
fs.mkdirSync(home);
// An 8x8 PNG, as the screen would save a pasted one.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAHElEQVQYV2NkYGD4z0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC';
// A skill of the user's, one of the project's and a project command, as Claude Code finds them.
const skill = (dir, name) => { fs.mkdirSync(path.join(dir, name), { recursive: true }); fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: The ${name} skill for the test\n---\nSay hi.\n`); };
skill(path.join(home, '.claude', 'skills'), 'weft-user-skill');
skill(path.join(work, '.claude', 'skills'), 'weft-project-skill');
fs.mkdirSync(path.join(work, '.claude', 'commands'), { recursive: true });
fs.writeFileSync(path.join(work, '.claude', 'commands', 'weft-command.md'), '---\ndescription: A project command for the test\n---\nSay hello.\n');
const image = path.join(tmp, 'images', 'pasted.png');
fs.mkdirSync(path.dirname(image));
fs.writeFileSync(image, Buffer.from(PNG, 'base64'));

const mock = await startMockApi(work);
const engine = new Engine({
  dataDir: path.join(tmp, 'data'), apiKey: 'sk-ant-test-not-real', upstream: mock.url, processedHistory: () => false,
  extraEnv: { HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
}, [], [claudeAdapter]);
const turnEnded = (chatId) => new Promise((resolve) => { const off = engine.on('turn.end', (e) => { if (e.chatId === chatId) { off(); resolve(e); } }); });
/** The API requests whose last user message holds this text. */
const requestsWith = (text) => mock.requests.filter((r) => JSON.stringify(r.body.messages?.filter((m) => m.role === 'user').at(-1) ?? '').includes(text));
const imageBlocksIn = (request) => (request.body.messages.filter((m) => m.role === 'user').at(-1).content ?? []).filter?.((b) => b.type === 'image') ?? [];

console.log('Pasted images and slash commands');
const chat = engine.createChat({ cwd: work, permissionMode: 'bypassPermissions' });

await step('what counts as a pasted image and as a slash command', () => {
  assert.ok(isPastedImage(image));
  assert.ok(!isPastedImage('src/logo.png'), 'a project file is attached by relative path, not as a pasted image');
  assert.ok(!isPastedImage(path.join(tmp, 'notes.txt')));
  assert.ok(isSlashCommand('/compact') && isSlashCommand('  /init now') && isSlashCommand('/plugin:skill args'));
  assert.ok(!isSlashCommand('a/b') && !isSlashCommand('/ not a command') && !isSlashCommand('/usr/bin/env is a path'));
});

await step('the agent lists its slash commands, without the ones Weft leaves out', async () => {
  const commands = await engine.commands(chat.chatId);
  const names = commands.map((c) => c.name);
  assert.ok(names.includes('compact'), `no /compact in ${names.join(', ')}`);
  for (const hidden of ['model', 'clear', 'rename', 'color']) assert.ok(!names.includes(hidden), `/${hidden} should be left out`);
  assert.ok(!names.some((n) => n.startsWith('__')), 'internal commands should be left out');
  assert.ok(commands.every((c) => typeof c.description === 'string' && typeof c.argumentHint === 'string'));
  assert.ok(commands.find((c) => c.name === 'compact')?.isBuiltin, '/compact should be marked built in');
});

await step("the user's and the project's skills and commands are listed too, not marked built in", async () => {
  const commands = await engine.commands(chat.chatId);
  for (const name of ['weft-user-skill', 'weft-project-skill', 'weft-command']) {
    const found = commands.find((c) => c.name === name);
    assert.ok(found, `/${name} is missing from ${commands.map((c) => c.name).join(', ')}`);
    assert.equal(found.isBuiltin, false);
  }
});

await step('a pasted image reaches Claude as an image block, with its path in the text', async () => {
  const ended = turnEnded(chat.chatId);
  await engine.send(chat.chatId, 'What is in this picture?', [image]);
  assert.ok((await ended).ok, 'the turn failed');
  const request = requestsWith('What is in this picture?')[0];
  assert.ok(request, 'the message never reached the API');
  const blocks = imageBlocksIn(request);
  assert.equal(blocks.length, 1, 'expected one image block');
  assert.equal(blocks[0].source.media_type, 'image/png');
  assert.equal(blocks[0].source.data, PNG);
  // Searched as JSON writes it, so a Windows path's backslashes match.
  const imageInJson = JSON.stringify(image).slice(1, -1);
  assert.ok(JSON.stringify(request.body.messages).includes(imageInJson), 'the image path is not in the text');
  const start = engine.getStore().readEvents(chat.chatId).find((e) => e.type === 'turn.start');
  assert.deepEqual(start.attachments, [image], 'the turn should keep the image as an attachment');
});

await step('an image alone (no text) goes too', async () => {
  const ended = turnEnded(chat.chatId);
  await engine.send(chat.chatId, '', [image]);
  assert.ok((await ended).ok, 'the turn failed');
});

await step('a Side Ask question takes a pasted image', async () => {
  const before = mock.requests.length;
  const { chatId: sideId } = await engine.sideAsk(chat.chatId, 'And this one?', [image]);
  await turnEnded(sideId);
  const side = mock.requests.slice(before).find((r) => JSON.stringify(r.body.messages ?? []).includes('And this one?'));
  assert.ok(side, 'the side question never reached the API');
  assert.equal(imageBlocksIn(side).length, 1, 'the side question has no image block');
});

await step('a slash command runs as a turn and keeps its place at the start of the message', async () => {
  const ended = turnEnded(chat.chatId);
  await engine.send(chat.chatId, '/context');
  const end = await ended;
  assert.ok(end.ok, `the command failed: ${end.resultText}`);
  const start = engine.getStore().readEvents(chat.chatId).filter((e) => e.type === 'turn.start').at(-1);
  assert.equal(start.text, '/context');
});

for (const id of [chat.chatId]) engine.closeChat(id);
await engine.stop();
mock.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `${failures} failed` : 'All passed');
process.exit(failures ? 1 : 0);
