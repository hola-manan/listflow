/**
 * Headless runner: same engine, adapters and processors, no window.
 *
 *   npm run cli -- "explain this repo" --cwd ../my-project [--yes] [--model sonnet] [--effort high]
 */
import readline from 'node:readline/promises';
import path from 'node:path';
import os from 'node:os';
import { Engine, LEGACY_APP_NAME, adoptLegacyFolder, type Effort } from './core/index.js';
import { processors } from './processors/index.js';
import { adapters } from './adapters/index.js';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const cwd = path.resolve(flag('--cwd') ?? process.cwd());
const model = flag('--model');
const effort = flag('--effort') as Effort | undefined;
const dataDir = flag('--data') ?? adoptLegacyFolder(path.join(os.homedir(), `.${LEGACY_APP_NAME}`), path.join(os.homedir(), '.weft'));
const yes = args.includes('--yes') ? (args.splice(args.indexOf('--yes'), 1), true) : false;
const prompt = args.join(' ');

const engine = new Engine({ dataDir, apiKey: process.env.ANTHROPIC_API_KEY, upstream: process.env.WEFT_UPSTREAM }, processors, adapters);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

engine.on('session.started', (e) => console.log(`\x1b[2m● ${e.model} · ${e.cwd}\x1b[0m`));
engine.on('assistant.delta', (e) => { if (e.kind === 'text' && !e.subagent) process.stdout.write(e.text); });
engine.on('tool.call', (e) => console.log(`\n\x1b[36m🔧 ${e.name}\x1b[0m ${JSON.stringify(e.input).slice(0, 160)}`));
engine.on('error', (e) => process.env.VERBOSE && console.error(`\x1b[31m[${e.where}] ${e.message}\x1b[0m`));
engine.on('reply.structured', (e) => {
  console.log(`\n\x1b[1m── as a list (${e.reply.by}) ──\x1b[0m\n${e.reply.summary.split('\n')[0]}`);
  e.reply.items.forEach((it, i) => console.log(`  ${i + 1}. ${it.title}${it.file ? `  \x1b[2m${it.file}${it.diff ? ` +${it.diff.added}/-${it.diff.removed}` : ''}\x1b[0m` : ''}`));
});
engine.on('permission.request', async (e) => {
  if (yes) return engine.respondPermission(e.chatId, e.requestId, 'allow', 'auto');
  const a = await rl.question(`\n\x1b[33mAllow ${e.toolName} ${JSON.stringify(e.input).slice(0, 200)}? [y/a(lways)/N] \x1b[0m`);
  engine.respondPermission(e.chatId, e.requestId, a === 'a' ? 'allow_always' : a.toLowerCase() === 'y' ? 'allow' : 'deny');
});
engine.on('status', async (e) => {
  if (e.state !== 'idle' || !e.sessionId) return;
  const next = prompt ? '' : await rl.question('\n> ');
  if (!next.trim()) { await engine.stop(); rl.close(); process.exit(0); }
  await engine.send(e.chatId, next);
});

await engine.start();
const chat = engine.createChat({ cwd, model, effort });
await engine.send(chat.chatId, prompt || (await rl.question('> ')));
