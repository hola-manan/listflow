// Weft Lean's screen in a real browser with the fake engine (ui/src/mock.js, ?variant=lean): the tokens saved in
// the rail, above the chat and under each reply, and the details dialog. Weft itself shows none of it.
// Needs Chrome (CHROME_BIN, or Playwright's own); skipped when there is none. SHOTS=<dir> saves screenshots.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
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
for (const executablePath of [process.env.CHROME_BIN, undefined, '/usr/bin/google-chrome']) {
  try { browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] }); break; } catch { /* next */ }
}
if (!browser) { console.log('lean-ui: no Chrome found, skipped'); server.close(); process.exit(0); }

let failures = 0;
const step = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.log(`  ✗ ${name} - ${e.message}`); } };
const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) });

/** Opens the app and turns down the fake engine's offer to import Claude Code chats. */
async function open(page, at) {
  page.on('pageerror', (e) => { failures++; console.log('  page error:', e.message); });
  await page.goto(at);
  await page.waitForSelector('#composer-input');
  await page.click('text=Don\'t import', { timeout: 5000 }).catch(() => {});
  await page.waitForSelector('[role="dialog"]', { state: 'detached' });
}

/** Sends a message and waits until its reply is distilled; the fake engine's permission questions are answered. */
async function sendAndWait(page, text) {
  const before = await page.locator('[aria-label="Assistant reply"]').count();
  await page.fill('#composer-input', text);
  await page.keyboard.press('Enter');
  const allow = setInterval(() => page.evaluate(() => {
    for (const c of Object.values(window.__mock.chats)) if (c.pending) { const p = c.pending; c.pending = null; p.r(); }
  }).catch(() => {}), 200);
  try {
    await page.waitForFunction((n) => document.querySelectorAll('[aria-label="Assistant reply"]').length > n && !document.body.textContent.includes('Distilling the reply'), before, { timeout: 30_000 });
  } finally { clearInterval(allow); }
}

const weft = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await open(weft, url);
await step('Weft shows no savings anywhere', async () => {
  await sendAndWait(weft, 'Rotate the refresh tokens');
  for (const sel of ['[data-testid="savings-total"]', '[aria-label="This chat\'s token savings"]', '[data-testid="turn-saving"]']) {
    if (await weft.locator(sel).count()) throw new Error(`${sel} is on Weft's screen`);
  }
});

const lean = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await open(lean, `${url}?variant=lean`);

await step('Weft Lean names itself and starts with nothing saved', async () => {
  if (!(await lean.locator('aside').first().textContent()).includes('Weft Lean')) throw new Error('the rail doesn\'t say Weft Lean');
  if ((await lean.textContent('[data-testid="savings-total"]')).trim() !== '0') throw new Error('total isn\'t 0');
  if (!(await lean.textContent('[aria-label="This chat\'s token savings"]')).includes('second message')) throw new Error('no first-turn note');
});

await step('the first turn says it went with full history', async () => {
  await sendAndWait(lean, 'Rotate the refresh tokens');
  const t = await lean.textContent('[data-testid="turn-saving"]');
  if (!t.includes('full history')) throw new Error(t);
});

await step('the second turn shows what it saved, and the chat and the rail add it up with distilling taken off', async () => {
  await sendAndWait(lean, 'Now add the audit event');
  const turn = await lean.locator('[data-testid="turn-saving"]').last().textContent();
  // Fake engine: turn 2 sends 26k instead of 62.4k, and each distilled reply used 6.2k.
  if (!/26k input tokens instead of ~62k: 36k saved \(58% less\)/.test(turn)) throw new Error(turn);
  const chat = (await lean.textContent('[data-testid="chat-saved"]')).trim();
  const total = (await lean.textContent('[data-testid="savings-total"]')).trim();
  if (chat !== '24k' || total !== '24k') throw new Error(`chat ${chat}, total ${total}`);
  await shot(lean, 'lean-chat');
});

await step('the details dialog breaks it down for the chat and for all chats', async () => {
  await lean.click('text=How it\'s counted');
  const text = await lean.textContent('[role="dialog"]');
  for (const s of ['This chat', 'All chats', 'Claude Code would have sent', 'Used by distilling', 'Net tokens saved', 'is an estimate']) {
    if (!text.includes(s)) throw new Error(`missing "${s}"`);
  }
  await shot(lean, 'lean-details');
  await lean.keyboard.press('Escape');
});

await browser.close();
server.close();
if (failures) { console.log(`lean-ui: ${failures} failed`); process.exit(1); }
