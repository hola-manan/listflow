// Unit tests for the Side Ask transcript (src/core/side-context.ts).
import assert from 'node:assert/strict';
import { sideAskPrompt, fitNewest, INLINE_TRANSCRIPT_BYTES } from '../dist/core/side-context.js';

const base = { seq: 0, at: '', chatId: 'c', sessionId: null };
const ev = (fields) => ({ ...base, ...fields });
const chat = [
  ev({ type: 'turn.start', turnId: 't', text: 'Fix the login bug', originalText: 'Fix the login bug', attachments: [] }),
  ev({ type: 'assistant.message', messageId: 'm1', model: 'x', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Looking at auth.ts' }], usage: null, subagent: false, raw: null }),
  ev({ type: 'tool.call', toolUseId: 'u1', name: 'Read', input: { file_path: 'auth.ts' }, subagent: false }),
  ev({ type: 'tool.result', toolUseId: 'u1', content: [{ type: 'text', text: 'export function login() {}' }], isError: false, subagent: false }),
  ev({ type: 'tool.call', toolUseId: 'u2', name: 'Grep', input: { pattern: 'secret-subagent' }, subagent: true }),
  ev({ type: 'assistant.message', messageId: 'm2', model: 'x', content: [{ type: 'text', text: 'subagent musing' }], usage: null, subagent: true, raw: null }),
  ev({ type: 'turn.end', turnId: 't', ok: false, resultText: 'Rate limited', usage: {}, costUsd: 0, durationMs: 1, numTurns: 1, files: [], raw: null }),
];
const noSave = () => { throw new Error('should not save a short transcript'); };

const tests = {
  'first question carries instructions, transcript and question'() {
    const p = sideAskPrompt({ events: chat, question: 'Is it fixed?', isFollowUp: false, saveFullTranscript: noSave });
    assert.match(p, /^You are answering an off-record side question/);
    for (const part of ['## User\nFix the login bug', '## Assistant\nLooking at auth.ts', '## Tool call: Read\n{"file_path":"auth.ts"}', '## Tool result\nexport function login() {}', '## Turn ended with an error\nRate limited']) assert(p.includes(part), part);
    assert(p.endsWith('</main_chat>\n\nSide question: Is it fixed?'));
  },
  'subagent internals and thinking are left out'() {
    const p = sideAskPrompt({ events: chat, question: 'q', isFollowUp: false, saveFullTranscript: noSave });
    assert(!p.includes('secret-subagent') && !p.includes('subagent musing') && !p.includes('hmm'));
  },
  'empty main chat says so'() {
    assert(sideAskPrompt({ events: [], question: 'q', isFollowUp: false, saveFullTranscript: noSave }).includes('(The main chat has no messages yet.)'));
  },
  'follow-up with nothing new is just the question'() {
    assert.equal(sideAskPrompt({ events: [], question: 'And now?', isFollowUp: true, saveFullTranscript: noSave }), 'Side question: And now?');
  },
  'follow-up carries only the update'() {
    const p = sideAskPrompt({ events: chat.slice(0, 1), question: 'And now?', isFollowUp: true, saveFullTranscript: noSave });
    assert(p.startsWith('<main_chat_update>') && p.includes('Fix the login bug') && !p.includes('You are answering'));
  },
  'long transcript: newest part inline, whole of it saved to a file'() {
    const big = Array.from({ length: 40 }, (_, i) => ev({ type: 'turn.start', turnId: `t${i}`, text: `prompt ${i} ${'x'.repeat(5000)}`, originalText: '', attachments: [] }));
    let saved = '';
    const p = sideAskPrompt({ events: big, question: 'q', isFollowUp: false, saveFullTranscript: (t) => { saved = t; return '/data/main-chat.md'; } });
    assert(Buffer.byteLength(p) < INLINE_TRANSCRIPT_BYTES + 2000, `${Buffer.byteLength(p)} bytes`);
    assert(p.includes('All of it is in /data/main-chat.md'));
    assert(p.includes('prompt 39 ') && !p.includes('prompt 0 '));
    assert(saved.includes('prompt 0 ') && saved.includes('prompt 39 '));
  },
  'fitNewest cuts a single entry that is too big'() {
    const r = fitNewest(['old', 'é'.repeat(1000)], 300);
    assert.equal(r.isShortened, true);
    assert.equal(r.entries.length, 1);
    assert(Buffer.byteLength(r.entries[0]) <= 300 && r.entries[0].includes('cut here') && !r.entries[0].includes('�'));
  },
  'fitNewest keeps everything that fits'() {
    assert.deepEqual(fitNewest(['a', 'b'], 100), { entries: ['a', 'b'], isShortened: false });
  },
};

for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}
