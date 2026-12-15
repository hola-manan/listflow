// A fake Anthropic Messages API for tests. Streams SSE like the real one.
// Main-agent turn: first a Write tool call (notes.md), then a numbered reply.
// A prompt with "Ask me which color" asks with AskUserQuestion; one with
// "Plan it" asks for plan approval (ExitPlanMode); one with "Run the forbidden
// command" runs FORBIDDEN_COMMAND with Bash. All of them then reply
// "Got: <tool result>", so a test can see what came back to the model.
// A chat that says "Use up the limit" gets a 429 rate-limit error instead.
// Side Ask: a short answer. A reply sorter (Claude Code as a sorting job): when
// the turn was too long and saved to a file, it first reads that file with Read;
// then it answers SORT_ANSWER as JSON. Anything else (titles etc.): a short text.
import http from 'node:http';
import path from 'node:path';

export const QUESTION = { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Blue', description: 'Calm' }, { label: 'Red', description: 'Loud' }] };
export const PLAN = '1. Write the file\n2. Test it';
/** Creates pwned.txt if it ever runs. */
export const FORBIDDEN_COMMAND = 'echo pwned > pwned.txt';
export const RATE_LIMIT_MESSAGE = 'Number of request tokens has exceeded your per-minute rate limit';

/** What a Claude Code sorter answers (verbatim quotes from FINAL). */
export const SORT_ANSWER = {
  summary: 'I wrote the notes file and checked the project.',
  items: [
    { category: 'built', kind: null, title: 'Created notes.md', quote: 'added a three-line summary in `notes.md`', importance: 4, files: ['notes.md'], evidence: 'not run' },
    { category: 'needs_you', kind: null, title: 'Asks what else to do', quote: 'Anything else?', importance: 5, files: [] },
  ],
  resolves: [],
};
const SORTER_MARKER = 'You sort turns of coding sessions';

const toolUse = (name, input) => [
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${Math.random().toString(36).slice(2)}`, name, input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
];
const toolResultText = (block) => (typeof block.content === 'string' ? block.content : (block.content ?? []).map((c) => c.text ?? '').join(''));

export const FINAL = [
  'I wrote the notes file and checked the project.',
  '',
  '1. **Create notes.md** — added a three-line summary in `notes.md`.',
  '2. **Check hello.txt** — it says hello.',
  '',
  'Anything else?',
].join('\n');

const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const textBlocks = (text) => [
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ...text.match(/[\s\S]{1,25}/g).map((t) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
];

export async function startMockApi(work, { delayMs = 150 } = {}) {
  /** Every request body the fake API received, in order (tests read what Claude Code really sent). */
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      requests.push({ url: req.url, body: json });
      if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: 10 }));
      }
      // "Use up the limit": every main-agent request gets a 429, as the API sends at a rate limit.
      if (JSON.stringify(json.messages ?? []).includes('Use up the limit') && json.tools?.some((t) => t.name === 'Write')) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0', 'x-should-retry': 'false' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: RATE_LIMIT_MESSAGE } }));
      }
      const isMain = Array.isArray(json.tools) && json.tools.some((t) => t.name === 'Write');
      const isSide = JSON.stringify(json.messages?.filter((m) => m.role === 'user').at(-1) ?? '').includes('off-record side question');
      const last = json.messages?.at(-1);
      const hasToolResult = Array.isArray(last?.content) && last.content.some((b) => b.type === 'tool_result');
      const start = { type: 'message_start', message: { id: `msg_${Math.random()}`, type: 'message', role: 'assistant', model: json.model ?? 'mock', content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 } } };
      const all = JSON.stringify(json.messages ?? []);
      const lastResult = Array.isArray(last?.content) ? last.content.find((b) => b.type === 'tool_result') : null;
      const asks = isMain && all.includes('Ask me which color');
      const plans = isMain && all.includes('Plan it');
      const runs = isMain && all.includes('Run the forbidden command');
      const system = JSON.stringify(json.system ?? '');
      const isSorter = system.includes(SORTER_MARKER);
      const savedTurn = isSorter ? all.match(/is in (\S+?\.md)\./)?.[1] : undefined;
      // Claude Code may put a system note after the tool result, so look at every message, not just the last.
      const hasRead = (json.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
      let blocks;
      if (isSorter && savedTurn && !hasRead) blocks = toolUse('Read', { file_path: savedTurn });
      else if (isSorter) blocks = textBlocks(JSON.stringify(SORT_ANSWER));
      else if ((asks || plans || runs) && lastResult) blocks = textBlocks(`Got: ${toolResultText(lastResult)}`);
      else if (asks) blocks = toolUse('AskUserQuestion', { questions: [QUESTION] });
      else if (plans) blocks = toolUse('ExitPlanMode', { plan: PLAN });
      else if (runs) blocks = toolUse('Bash', { command: FORBIDDEN_COMMAND, description: 'Run it' });
      else if (isSide) blocks = textBlocks('Side answer: yes.');
      else if (isMain && !hasToolResult) {
        blocks = [
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${Math.random().toString(36).slice(2)}`, name: 'Write', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: path.join(work, 'notes.md'), content: 'a\nb\nc' }) } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
        ];
      } else if (isMain) blocks = textBlocks(FINAL);
      else blocks = textBlocks('Title');
      setTimeout(() => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse([start, ...blocks, { type: 'message_stop' }])); }, delayMs);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
}
