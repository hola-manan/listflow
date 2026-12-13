/**
 * Example processor: keeps a readable Markdown transcript of every session
 * in processors/chat-export/<sessionId>.md, updated after each turn.
 */
import fs from 'node:fs';
import path from 'node:path';
import { defineProcessor } from '../core/processor.js';

const short = (v: unknown, n = 400) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + ' …' : s;
};

export default defineProcessor({
  name: 'chat-export',

  onTurnEnd(turn, ctx) {
    if (ctx.chat.kind !== 'chat') return;
    const lines: string[] = [`## You\n\n${turn.prompt.original}\n`];
    if (turn.prompt.sent !== turn.prompt.original) lines.push(`> sent as: ${short(turn.prompt.sent)}\n`);
    for (const e of turn.events) {
      if (e.type === 'assistant.message' && !e.subagent) {
        for (const b of e.content) {
          if (b.type === 'text') lines.push(`## Claude\n\n${b.text}\n`);
        }
      } else if (e.type === 'tool.call') {
        lines.push(`- 🔧 **${e.name}** \`${short(e.input, 200)}\``);
      } else if (e.type === 'tool.result' && e.isError) {
        lines.push(`  - ⚠️ ${short(e.content, 200)}`);
      }
    }
    const u = turn.usage;
    lines.push(`\n<sub>tokens: in ${u.input} · out ${u.output} · cache read ${u.cacheRead} · cache write ${u.cacheWrite} · $${turn.costUsd.toFixed(4)}</sub>\n\n---\n`);
    fs.appendFileSync(path.join(ctx.outDir, `${ctx.chat.chatId}.md`), lines.join('\n') + '\n');
  },
});
