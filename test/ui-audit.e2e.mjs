// UI defects found in the audit, in a real browser with the fake engine (ui/src/mock.js): a drop outside the
// composer, opening one chat twice, an image pasted just before sending, slash-menu order, links in replies.
// Needs Chrome (CHROME_BIN, or Playwright's own); skipped when there is none.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const p = path.join(ui, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  const file = fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.join(p, 'index.html') : p;
  if (!file.startsWith(ui) || !fs.existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

let browser;
const candidates = [process.env.CHROME_BIN, undefined, '/usr/bin/google-chrome'];
for (const executablePath of candidates) {
  try { browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] }); break; } catch { /* next */ }
}
if (!browser) { console.log('ui-audit: no Chrome found, skipped'); server.close(); process.exit(0); }

let failures = 0;
const step = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.log(`  ✗ ${name} - ${e.message}`); } };

const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', (e) => console.log('  page error:', e.message));
await page.goto(url);
await page.waitForSelector('#composer-input');

await step('a file dropped outside the composer does not navigate the window', async () => {
  const defaultPrevented = await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'notes.html', { type: 'text/html' }));
    const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
    document.querySelector('main').dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  assert.ok(defaultPrevented, 'the drop would navigate');
  assert.equal(page.url(), url);
});

await step('opening the same chat twice at once makes one tab', async () => {
  const count = await page.evaluate(async () => {
    const m = await import('/src/state.js');
    const other = await window.claude.createChat(); // a chat of the engine's with no tab yet
    await Promise.all([m.openChat(other.chatId), m.openChat(other.chatId)]);
    return m.S.tabs.filter((t) => t.chatId === other.chatId).length;
  });
  assert.equal(count, 1);
});

await step('an image pasted just before sending is kept in the new draft', async () => {
  const attached = await page.evaluate(async () => {
    const m = await import('/src/state.js');
    await new Promise((r) => setTimeout(r, 150)); // the screen catches up with the chat opened above
    const ta = document.querySelector('#composer-input');
    ta.focus();
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAHElEQVQYV2NkYGD4z0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC'), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([png], 'p.png', { type: 'image/png' }));
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    const id = m.activeChatId();
    m.draftOf(id).text = 'look at this';
    await m.send(); // sent before the image has been saved
    await new Promise((r) => setTimeout(r, 400));
    return m.draftOf(id).attachments.length;
  });
  assert.equal(attached, 1, 'the image was lost');
});

await step('typing a command exactly puts it first in the slash menu', async () => {
  const names = await page.evaluate(async () => {
    const m = await import('/src/state.js');
    const menu = await import('/src/components/slash-menu.js');
    const chat = m.activeChat();
    m.S.commands[`${chat.info.chatId}:${chat.info.agent}`] = { list: [{ name: 'review-pr' }, { name: 'code-review' }, { name: 'review' }], loading: false, error: null };
    return menu.matchingCommands(chat, 'review').items.map((c) => c.name);
  });
  assert.deepEqual(names, ['review', 'review-pr', 'code-review']);
});

await step('a failed command load is asked for again later', async () => {
  const again = await page.evaluate(async () => {
    const m = await import('/src/state.js');
    const chat = m.activeChat();
    const key = `${chat.info.chatId}:${chat.info.agent}`;
    delete m.S.commands[key];
    const real = window.claude.listCommands;
    window.claude.listCommands = async () => { throw new Error('not started'); };
    m.commandsOf(chat);
    await new Promise((r) => setTimeout(r, 100));
    const failed = m.S.commands[key]?.error;
    window.claude.listCommands = real;
    await new Promise((r) => setTimeout(r, 3300));
    return { failed, kept: !!m.S.commands[key]?.error };
  });
  assert.equal(again.failed, 'not started');
  assert.equal(again.kept, false);
});

await step('a relative link in a reply opens that file; an absolute one inside the folder too', async () => {
  const tabs = await page.evaluate(async () => {
    const m = await import('/src/state.js');
    const w = await import('/src/workspace.js');
    const first = w.openLinkedFile('src/auth/jwt.ts');
    const second = w.openLinkedFile(`${m.S.app.project.path}/src/auth/session.ts`);
    const web = w.openLinkedFile('https://example.com/x');
    await new Promise((r) => setTimeout(r, 100));
    return { first, second, web, tabs: m.S.tabs.filter((t) => t.kind === 'file').map((t) => t.path) };
  });
  assert.equal(tabs.first, true);
  assert.equal(tabs.second, true);
  assert.equal(tabs.web, false);
  assert.deepEqual(tabs.tabs.sort(), ['src/auth/jwt.ts', 'src/auth/session.ts']);
});

await step('a chat with only a pasted image is not thrown away as empty', async () => {
  const r = await page.evaluate(async () => {
    const m = await import('/src/state.js');
    return [m.isDraftEmpty({ text: ' ', attachments: [] }), m.isDraftEmpty({ text: '', attachments: ['/x/y.png'] })];
  });
  assert.deepEqual(r, [true, false]);
});

await step('markdown keeps web and relative links, and drops javascript: and data: ones', async () => {
  const out = await page.evaluate(async () => {
    const { mdToHtml } = await import('/src/lib.js');
    return mdToHtml('[a](https://x.dev/p) [b](src/a.ts) [c](javascript:alert(1)) [d](data:text/html,x) ![e](javascript:alert(2)) ![f](img/a.png)');
  });
  assert.match(out, /href="https:\/\/x\.dev\/p"/);
  assert.match(out, /href="src\/a\.ts"/);
  assert.match(out, /src="img\/a\.png"/);
  assert.ok(!/javascript:|data:text/i.test(out), out);
});

await browser.close();
server.close();
if (failures) process.exit(1);
console.log('ui-audit: all passed');
