// Drives the real Electron app (main process + preload + UI + engine + Claude
// Code runtime) against the fake API, clicking through it like a person.
//   npm run build && xvfb-run -a node test/electron-e2e.mjs     (Linux CI)
//   npm run build && node test/electron-e2e.mjs                 (macOS/Windows)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright';
import { startMockApi } from './mock-api.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-electron-'));
const work = path.join(tmp, 'project');
const home = path.join(tmp, 'home');
fs.mkdirSync(work); fs.mkdirSync(home);
fs.writeFileSync(path.join(work, 'hello.txt'), 'hello\n');
const shots = process.env.SHOTS_DIR;

// Claude Code chats were imported before (an empty import), so the app keeps up with new ones from the start.
const claudeConfig = path.join(tmp, 'claude-config');
fs.mkdirSync(path.join(claudeConfig, 'projects'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'user-data', 'data'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'user-data', 'data', 'claude-code-import.json'), JSON.stringify({ status: 'imported', at: new Date().toISOString(), chatIds: [], isSortingAll: false }));

const mock = await startMockApi(work);
const app = await electron.launch({
  args: [root, '--no-sandbox'],
  env: {
    ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(tmp, 'config'), WEFT_USER_DATA: path.join(tmp, 'user-data'), ANTHROPIC_API_KEY: 'sk-ant-test-not-real',
    WEFT_UPSTREAM: mock.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    // Claude Code's own folder in the temp dir too: the test's chats stay out of ~/.claude, and the app finds no chats to offer importing.
    CLAUDE_CONFIG_DIR: claudeConfig,
    // The fake agy, so Side Ask never reaches the real Antigravity. Replies are sorted by the chat's own agent
    // (Claude Code, against the fake API through WEFT_UPSTREAM).
    WEFT_AGY_COMMAND: JSON.stringify([process.execPath, path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs')]),
  },
});
const win = await app.firstWindow();
await win.setViewportSize?.({ width: 1440, height: 900 });
const errors = [];
win.on('pageerror', (e) => errors.push(e.message));
win.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

const step = async (name, fn) => {
  try { await fn(); console.log('  ✓', name); }
  catch (e) { console.log('  ✗', name, '-', e.message.split('\n')[0]); process.exitCode = 1; if (shots) await win.screenshot({ path: path.join(shots, `fail-${name.replace(/\W+/g, '_')}.png`) }); }
};

await step('app opens on the empty state', async () => { await win.getByText('See only what’s important').waitFor({ timeout: 20000 }); });
if (shots) await win.screenshot({ path: path.join(shots, 'e1_empty.png') });

// Not clicked: it would rebuild and reopen the app, and Playwright doesn't follow a relaunch.
await step('run from source: the app says so and shows the Restart button', async () => {
  assert.equal((await win.evaluate(() => window.claude.getAppState())).isDev, true);
  assert.equal(await win.evaluate(() => typeof window.claude.devRestart), 'function');
  await win.getByRole('button', { name: 'Rebuild and restart' }).waitFor({ timeout: 5000 });
});

await step('connect a folder through the modal', async () => {
  await win.getByText('Connect folder', { exact: true }).click();
  await win.getByPlaceholder('~/code/my-project').fill(work);
  await win.getByText(/1 files · \d+ ignored/).waitFor({ timeout: 5000 });
  const access = win.getByRole('combobox').last();
  assert.equal(await access.inputValue(), 'full', 'new folders default to Full access');
  await access.selectOption('ask'); // the next step needs a permission card
  await win.getByRole('button', { name: 'Attach folder' }).click();
  await win.getByText('Folder: project/').waitFor();
  // The swap (remove the empty chat, create one in the folder) finishes after the folder shows: wait for it to settle.
  const tabs = win.locator('[aria-label="Open tabs"] [role=tab]');
  for (const startedAt = Date.now(); (await tabs.count()) !== 1 && Date.now() - startedAt < 5000;) await win.waitForTimeout(100);
  assert.equal(await tabs.count(), 1, 'empty chat replaced, not duplicated');
});

await step('send a prompt in a new chat', async () => {
  await win.locator('#composer-input').fill('Write some notes please');
  await win.keyboard.press('Enter');
  await win.getByText('Write some notes please').first().waitFor();
});

await step('permission card appears and Allow works', async () => {
  await win.getByText('Always allow').waitFor({ timeout: 60000 });
  if (shots) await win.screenshot({ path: path.join(shots, 'e2_permission.png') });
  await win.getByRole('button', { name: 'Allow', exact: true }).click();
});

await step('structured reply renders as a list', async () => {
  await win.getByText('I wrote the notes file and checked the project.').waitFor({ timeout: 60000 });
  // The summary can show a moment before its items do, so wait for the second item first.
  await win.locator('details').nth(1).waitFor();
  assert.equal(await win.locator('details').count(), 2);
  await win.getByText('notes.md · +3/-0').waitFor();
});

await step('the agent really wrote the file', async () => { assert.equal(fs.readFileSync(path.join(work, 'notes.md'), 'utf8'), 'a\nb\nc'); });

await step('expand an item and open its file in a tab', async () => {
  await win.getByText('Created notes.md', { exact: true }).click();
  await win.getByRole('button', { name: 'Open notes.md' }).click();
  await win.getByText('3 lines').waitFor();
  await win.locator('[aria-label="Open tabs"] [role=tab]', { hasText: 'Write some notes' }).click();
});
if (shots) await win.screenshot({ path: path.join(shots, 'e3_reply.png') });

await step('Side Ask answers off-record', async () => {
  await win.getByPlaceholder('Quick check (off-record)...').fill('Is this safe?');
  await win.keyboard.press('Enter');
  await win.getByText('Side answer: yes.').waitFor({ timeout: 60000 });
});
if (shots) await win.screenshot({ path: path.join(shots, 'e4_side.png') });

await step('Side Ask did not enter the main chat', async () => {
  assert.equal(await win.getByText('Is this safe?').count(), 1);
  assert.equal(await win.locator('details').count(), 2);
});

await step('chat appears in Recent lists', async () => { await win.locator('nav').getByText('Write some notes please').waitFor(); });

await step('closed chat reopens from Recent lists with its list', async () => {
  await win.locator('[aria-label="Open tabs"] [role=tab]', { hasText: 'Write some notes' }).getByRole('button', { name: 'Close tab' }).click();
  await win.locator('nav').getByText('Write some notes please').click();
  await win.getByText('I wrote the notes file and checked the project.').waitFor({ timeout: 5000 });
  await win.getByText('notes.md · +3/-0').waitFor();
});

await step('keys: ? opens the shortcuts list and Esc closes it', async () => {
  await win.evaluate(() => document.activeElement?.blur());
  await win.keyboard.press('Shift+Slash');
  await win.getByRole('dialog').getByRole('heading', { name: 'Keyboard shortcuts' }).waitFor({ timeout: 5000 });
  await win.keyboard.press('Escape');
  await win.getByRole('dialog').waitFor({ state: 'detached', timeout: 5000 });
});

const tabCount = () => win.locator('[aria-label="Open tabs"] [role=tab]').count();
await step('keys: Mod+T opens a new chat tab and Mod+W closes it, not the app', async () => {
  const before = await tabCount();
  await win.keyboard.press('ControlOrMeta+t');
  await win.waitForFunction((n) => document.querySelectorAll('[aria-label="Open tabs"] [role=tab]').length === n, before + 1, { timeout: 5000 });
  await win.keyboard.press('ControlOrMeta+w');
  await win.waitForFunction((n) => document.querySelectorAll('[aria-label="Open tabs"] [role=tab]').length === n, before, { timeout: 5000 });
  assert.equal(app.windows().length, 1);
});

const waitForTabs = (n) => win.waitForFunction((count) => document.querySelectorAll('[aria-label="Open tabs"] [role=tab]').length === count, n, { timeout: 5000 });
await step('keys: a dialog opened while typing takes focus, and Esc gives it back to the prompt box', async () => {
  await win.keyboard.press('ControlOrMeta+t');
  await win.locator('#composer-input').click();
  await win.keyboard.type('A first prompt');
  await win.keyboard.press('ControlOrMeta+,');
  await win.getByRole('dialog').waitFor({ timeout: 5000 });
  await win.waitForFunction(() => document.querySelector('[role=dialog]')?.contains(document.activeElement), null, { timeout: 5000 });
  await win.keyboard.press('Escape');
  await win.getByRole('dialog').waitFor({ state: 'detached', timeout: 5000 });
  await win.waitForFunction(() => document.activeElement?.id === 'composer-input', null, { timeout: 5000 });
  assert.equal(await win.locator('#composer-input').inputValue(), 'A first prompt');
});

await step('keys: Mod+W on a new chat with a typed prompt asks first', async () => {
  const before = await tabCount();
  win.once('dialog', (d) => d.dismiss());
  await win.keyboard.press('ControlOrMeta+w');
  await win.waitForTimeout(300);
  assert.equal(await tabCount(), before, 'turning the question down keeps the tab');
  win.once('dialog', (d) => d.accept());
  await win.keyboard.press('ControlOrMeta+w');
  await waitForTabs(before - 1);
});

// The system's notifications are recorded instead of shown: a test machine may have no notification service.
await step('notifications: a question in a chat you left notifies, and the click brings the chat back', async () => {
  await app.evaluate(({ Notification }) => {
    globalThis.shownNotices = [];
    Notification.isSupported = () => true;
    Notification.prototype.show = function () { globalThis.shownNotices.push(this); };
  });
  const shown = () => app.evaluate(() => globalThis.shownNotices.map((n) => ({ title: n.title, body: n.body })));
  const before = await tabCount();
  await win.keyboard.press('ControlOrMeta+t');
  await waitForTabs(before + 1);
  await win.waitForTimeout(300);
  await win.locator('#composer-input').fill('Ask me which color');
  await win.keyboard.press('Enter');
  await win.getByText('Ask me which color').first().waitFor();
  // Another tab in front: the chat that asks is out of view.
  await win.keyboard.press('ControlOrMeta+t');
  await waitForTabs(before + 2);
  for (const startedAt = Date.now(); !(await shown()).length && Date.now() - startedAt < 60000;) await win.waitForTimeout(200);
  const notices = await shown();
  assert.equal(notices.length, 1, `one notification, got ${JSON.stringify(notices)}`);
  assert.equal(notices[0].body, 'Asks: Which color?');
  await app.evaluate(() => globalThis.shownNotices.at(-1).emit('click'));
  // Only the tab in front is drawn, so the question showing means its chat came back.
  await win.getByText('Which color?').first().waitFor({ timeout: 5000 });
});

await step('notifications: a chat that finishes in front of you says nothing (out of view, it does)', async () => {
  const count = async () => (await app.evaluate(() => globalThis.shownNotices.length));
  const isFocused = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused());
  // A test display may have no window manager to give the window focus; then every chat is out of view.
  const inView = await isFocused();
  await win.getByText('Blue', { exact: true }).first().click();
  await win.getByRole('button', { name: 'Send answers' }).click();
  await win.getByText('Got: ', { exact: false }).first().waitFor({ timeout: 60000 });
  await win.waitForTimeout(500);
  assert.equal(await count(), inView ? 1 : 2, `window focused: ${inView}`);
  if (process.env.VERBOSE) console.log('    window focused:', inView);
});

// Pressing keys above goes straight to the page, so check the menu itself: its Close Window would catch Mod+W first.
await step('keys: the app menu has no Close Window, and keeps quit, zoom and dev tools', async () => {
  const roles = await app.evaluate(({ Menu }) => {
    const all = (items) => items.flatMap((i) => [i.role?.toLowerCase(), ...(i.submenu ? all(i.submenu.items) : [])]);
    return all(Menu.getApplicationMenu().items);
  });
  assert.ok(!roles.includes('close'), 'menu still has Close Window');
  for (const role of ['quit', 'zoomin', 'resetzoom', 'toggledevtools', 'copy', 'paste']) assert.ok(roles.includes(role), `menu lost ${role}`);
});

// A chat started in Claude Code (the terminal) while the app is open, then continued there.
const outside = '/srv/outside-project'; // not in the temp folder: those are test runs and stay out
const ccLine = (o) => JSON.stringify({ sessionId: 'ext-1', cwd: outside, timestamp: new Date(Date.now() - 120_000).toISOString(), ...o });
const ccTurn = (n, answer) => [
  ccLine({ type: 'user', message: { role: 'user', content: `Outside prompt ${n}` } }),
  ccLine({ type: 'assistant', message: { id: `ext-m${n}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: answer }] } }),
];
const ccFile = path.join(claudeConfig, 'projects', '-srv-outside-project', 'ext-1.jsonl');
const writeCc = (lines) => {
  fs.mkdirSync(path.dirname(ccFile), { recursive: true });
  fs.writeFileSync(ccFile, lines.join('\n') + '\n');
  const old = new Date(Date.now() - 120_000); // finished a while ago: nothing still being written
  fs.utimesSync(ccFile, old, old);
};
await step('a chat started in Claude Code after the import shows up by itself', async () => {
  writeCc([ccLine({ type: 'ai-title', aiTitle: 'Started in the terminal' }), ...ccTurn(1, 'First answer from the terminal.')]);
  await win.waitForFunction(async () => (await window.claude.listChats()).some((c) => c.title === 'Started in the terminal'), null, { timeout: 15000 });
  if (!(await win.getByRole('navigation', { name: 'Recent lists' }).count())) await win.getByRole('tab', { name: /Lists/ }).first().click();
  await win.getByRole('navigation', { name: 'Recent lists' }).getByText('Started in the terminal').click();
  await win.getByText('First answer from the terminal.').first().waitFor({ timeout: 5000 });
});
await step('turns it gets in Claude Code later appear in the open chat', async () => {
  writeCc([ccLine({ type: 'ai-title', aiTitle: 'Started in the terminal' }), ...ccTurn(1, 'First answer from the terminal.'), ...ccTurn(2, 'Second answer from the terminal.')]);
  await win.getByText('Second answer from the terminal.').first().waitFor({ timeout: 15000 });
  const chat = (await win.evaluate(() => window.claude.listChats())).filter((c) => c.title === 'Started in the terminal');
  assert.equal(chat.length, 1, 'one chat, not a copy');
});

await step('no UI errors', async () => { assert.deepEqual(errors.filter((e) => !/Autofill|DevTools/.test(e)), []); });

await app.close();
mock.close();
