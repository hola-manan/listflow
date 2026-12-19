// A fake `window.claude` for opening the UI in a normal browser (no Electron,
// no agent). It streams a canned reply so you can design every state.
// Only loaded when window.claude is missing.

const listeners = new Map();
const emit = (ev) => { for (const k of [ev.type, '*']) for (const fn of listeners.get(k) ?? []) fn(ev); };
let seq = 0;
const uid = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

const project = { path: '/Users/you/code/acme-api', name: 'acme-api', source: 'git', ignore: ['.git', 'node_modules', 'dist'], access: 'full', git: { url: 'https://github.com/you/acme-api.git', provider: 'github', branch: 'main' } };
const FILES = {
  'src/auth/jwt.ts': "import { SignJWT, jwtVerify } from 'jose';\n\nexport async function rotateRefreshToken(token: string) {\n  const { payload } = await jwtVerify(token, getPublicKey());\n  const session = await db.sessions.findUnique(payload.jti);\n  if (session?.revokedAt) return revokeFamily(session.familyId);\n  return issueTokenPair(session.userId, session.familyId);\n}\n",
  'src/auth/session.ts': 'export const SESSION_TTL = 60 * 60 * 24 * 30;\n',
  'src/db/schema.ts': "export const sessions = table('sessions', {\n  id: uuid().primaryKey(),\n  userId: uuid().notNull(),\n});\n",
  'package.json': '{\n  "name": "acme-api",\n  "private": true\n}\n',
  'README.md': '# acme-api\n\nThe API behind Acme. Sessions and refresh tokens live in [src/auth](src/auth/jwt.ts); the design is in [docs/auth.md](docs/auth.md).\n\n## Run it\n\n```bash\npnpm install\npnpm dev\n```\n\n## Endpoints\n\n| Method | Path | What |\n|---|---|---|\n| POST | `/auth/refresh` | Rotates the refresh token |\n| POST | `/auth/logout` | Revokes the token family |\n\n- [x] Token rotation\n- [ ] Audit events in the admin dashboard\n\n> Reusing a refresh token revokes its whole family.\n',
  'docs/auth.md': '# Auth design\n\nBack to the [README](../README.md).\n\n## Token families\n\nEvery login starts a **family**. Each refresh rotates the token inside it.\n',
};
const chats = {};
const images = {}; // pasted images: path -> data URL
let importStatus = 'new';
async function fakeSortProgress(total) {
  for (let sorted = 0; sorted < total; sorted += 24) {
    emit({ type: 'import.progress', sorted, failed: 0, skipped: 0, total });
    await sleep(400);
  }
  emit({ type: 'import.progress', sorted: total, failed: 0, skipped: 0, total });
}
const languageOf = (p) => (p.endsWith('.json') ? 'JSON' : p.endsWith('.md') ? 'Markdown' : 'TypeScript');

const REPLY = [
  'Tokens now rotate on every refresh, and reusing an old token revokes its whole family.',
  '',
  '1. **Add refresh_family_id & revoked_at columns to sessions** — nullable UUID plus timestamp in `src/db/schema.ts`, with a composite index on `(user_id, refresh_family_id)` so family-wide revocation is one indexed update.',
  '2. **Implement atomic token rotation in verifyRefreshToken()** — lookup and rotation run in one transaction in `src/auth/jwt.ts`; the old token is marked consumed before the new pair is signed.',
  '3. **Revoke entire token family on reuse detection** — in `src/auth/session.ts`, a token with `revoked_at` set invalidates every session in its family, emits `auth.reuse_detected`, and returns 401.',
  '4. **Run the auth test suite** — 16 existing session specs plus 2 new reuse-detection tests pass.',
  '',
  'Want me to add the audit event to the admin dashboard too?',
].join('\n');

const settings = { hasApiKey: false, userName: 'Maya Lin', captureTraffic: true, processedHistory: true, cacheOneHour: true, historyMinImportance: { needs_you: 4, built: 4, findings: 4, next: 4 }, sortWith: {} };
const QUESTION = { question: 'Which token store should rotation use?', header: 'Store', multiSelect: false, options: [
  { label: 'Postgres', description: 'Keep sessions in the existing sessions table' },
  { label: 'Redis', description: 'Faster lookups; needs a new dependency', preview: 'SET refresh:<jti> <family> EX 2592000' },
] };

/** What the sorter might return for REPLY (already checked, as the engine would emit it). */
function sortedReply(turnId, files, previousTurnId) {
  const f = (path) => files.find((x) => x.path === path);
  const item = (id, category, title, description, importance, extra = {}) => ({ id, category, title, description, scores: { importance }, isVerbatim: true, ...extra });
  const withFile = (path) => ({ file: path, diff: { added: f(path).added, removed: f(path).removed } });
  return {
    turnId, by: 'sort-replies', isSorted: true, isSorting: false,
    summary: 'Tokens now rotate on every refresh, and reusing an old token revokes its whole family.',
    resolves: previousTurnId ? [`${previousTurnId}:s1`] : [],
    items: [
      item('s1', 'needs_you', 'Add the audit event to the admin dashboard?', 'Want me to add the audit event to the admin dashboard too?', 5),
      item('s2', 'built', 'Family columns on sessions', 'nullable UUID plus timestamp in `src/db/schema.ts`, with a composite index on `(user_id, refresh_family_id)`', 4, { ...withFile('src/db/schema.ts'), facts: [{ label: 'Evidence', value: 'tests passed' }] }),
      item('s3', 'built', 'Atomic token rotation', 'lookup and rotation run in one transaction in `src/auth/jwt.ts`; the old token is marked consumed before the new pair is signed.', 5, { ...withFile('src/auth/jwt.ts'), facts: [{ label: 'Evidence', value: 'tests passed' }] }),
      item('s4', 'built', 'Revoke the whole family on reuse', 'a token with `revoked_at` set invalidates every session in its family, emits `auth.reuse_detected`, and returns 401.', 5, { ...withFile('src/auth/session.ts'), facts: [{ label: 'Evidence', value: '2 new tests pass' }] }),
      item('s5', 'findings', 'Reuse revokes the family', 'Tokens now rotate on every refresh, and reusing an old token revokes its whole family.', 4, { kind: 'answer' }),
      item('s6', 'findings', '16 existing session specs', '16 existing session specs plus 2 new reuse-detection tests pass.', 2, { kind: 'discovery' }),
      item('s7', 'next', 'Overlap window for key rotation', 'rotate kids with a 15-minute overlap window', 3),
      item('s8', 'bugs', 'Revoked tokens were never checked', 'verifyRefreshToken() accepted tokens whose session was already revoked.', 4, { kind: 'preexisting', isVerbatim: false }),
      item('s9', 'bugs', 'Test command typo', 'pnpm: command "tset" not found', 1, { kind: 'own' }),
    ],
  };
}

function chatInfo(c) { return { ...c }; }

const savingsByChat = {};
const addUp = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + (b[k] ?? 0)]));
const NO_SAVINGS = { requests: 0, processedRequests: 0, sentTokens: 0, withoutTokens: 0, distillTokens: 0, distillCostUsd: 0 };
const savingsTotals = () => ({ byChat: { ...savingsByChat }, total: Object.values(savingsByChat).reduce(addUp, NO_SAVINGS) });
function addSaving(chatId, base, delta) {
  savingsByChat[chatId] = addUp(savingsByChat[chatId] ?? NO_SAVINGS, delta);
  emit({ ...base(), type: 'savings.update', chat: savingsByChat[chatId], total: savingsTotals().total });
}

async function runTurn(chatId, text, { side = false } = {}) {
  const c = chats[chatId];
  const base = () => ({ seq: ++seq, at: now(), chatId, sessionId: c.sessionId });
  const turnId = uid();
  if (c.title === 'New chat' && !side) c.title = text.slice(0, 60);
  c.updatedAt = now();
  emit({ ...base(), type: 'chat.updated', chat: chatInfo(c) });
  emit({ ...base(), type: 'turn.start', turnId, text, originalText: text, attachments: c._attach ?? [] });
  emit({ ...base(), type: 'status', state: 'running' });
  c.stop = false;
  const final = side ? 'Yes—pass a remote or cached **JWKS** resolver to `jwtVerify()`, and rotate kids with a 15-minute overlap window.' : REPLY;
  if (!side) {
    const tools = [['Read', { file_path: `${project.path}/src/auth/jwt.ts` }], ['Edit', { file_path: `${project.path}/src/db/schema.ts`, old_string: 'a\nb', new_string: 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np' }],
      ['Edit', { file_path: `${project.path}/src/auth/jwt.ts`, old_string: 'x\n'.repeat(18), new_string: 'y\n'.repeat(42) }], ['Bash', { command: 'pnpm test auth' }]];
    for (const [name, input] of tools) {
      await sleep(700);
      if (c.stop) break;
      const id = uid();
      if (name === 'Read' && !c.asked) {
        c.asked = true;
        const requestId = uid();
        emit({ ...base(), type: 'permission.request', requestId, toolName: 'AskUserQuestion', input: { questions: [QUESTION] } });
        await new Promise((r) => (c.pending = { requestId, r }));
        emit({ ...base(), type: 'permission.resolved', requestId, decision: 'allow', by: 'ui' });
      }
      if (name === 'Bash') {
        const requestId = uid();
        emit({ ...base(), type: 'tool.call', toolUseId: id, name, input, subagent: false });
        emit({ ...base(), type: 'permission.request', requestId, toolName: name, input });
        await new Promise((r) => (c.pending = { requestId, r }));
        emit({ ...base(), type: 'permission.resolved', requestId, decision: 'allow', by: 'ui' });
      } else emit({ ...base(), type: 'tool.call', toolUseId: id, name, input, subagent: false });
      await sleep(400);
      emit({ ...base(), type: 'tool.result', toolUseId: id, content: 'ok', isError: false, subagent: false });
    }
  }
  if (!c.stop) for (const chunk of final.match(/[\s\S]{1,18}/g)) {
    await sleep(25);
    emit({ ...base(), type: 'assistant.delta', kind: 'text', text: chunk, blockIndex: 0, subagent: false });
  }
  const files = side ? [] : [{ path: 'src/db/schema.ts', added: 14, removed: 2 }, { path: 'src/auth/jwt.ts', added: 42, removed: 18 }, { path: 'src/auth/session.ts', added: 29, removed: 4 }];
  emit({ ...base(), type: 'assistant.message', messageId: uid(), model: 'claude-opus-5-5', content: [{ type: 'text', text: final }], usage: null, subagent: false, raw: null });
  // A first turn has no earlier turns to process; later ones send about 40% of the history (Weft Lean's figures).
  c.turnCount = (c.turnCount ?? 0) + 1;
  const sent = 18000 + 4000 * c.turnCount;
  const isProcessed = !side && c.turnCount > 1;
  const saving = { requests: 4, processedRequests: isProcessed ? 4 : 0, sentTokens: sent, withoutTokens: isProcessed ? Math.round(sent * 2.4) : sent, distillTokens: 0, distillCostUsd: 0 };
  emit({ ...base(), type: 'turn.end', turnId, ok: true, resultText: c.stop ? '' : final, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, durationMs: 3000, numTurns: 4, files, raw: null, ...(side ? {} : { saving }) });
  if (!side) addSaving(chatId, base, saving);
  await sleep(250);
  const { defaultStructure } = window.__mockStructure;
  const s = defaultStructure(c.stop ? '' : final, files);
  const willSort = !side && !c.stop;
  emit({ ...base(), type: 'reply.structured', reply: { turnId, ...s, by: 'mock', isSorting: willSort } });
  emit({ ...base(), type: 'status', state: 'idle' });
  if (willSort) {
    await sleep(1500);
    emit({ ...base(), type: 'reply.structured', reply: sortedReply(turnId, files, c.lastSortedTurn) });
    c.lastSortedTurn = turnId;
    addSaving(chatId, base, { distillTokens: 6200, distillCostUsd: 0.007 });
  }
}

export function installMock() {
  // Tiny copy of the engine's default structurer, good enough for the mock.
  window.__mockStructure = {
    defaultStructure(text, files) {
      const lines = text.split('\n');
      const starts = lines.map((l, i) => (/^\d+[.)]\s/.test(l) ? i : -1)).filter((i) => i >= 0);
      if (starts.length < 2) return { summary: text, items: [] };
      const items = starts.map((s, n) => {
        const raw = lines[s].replace(/^\d+[.)]\s+/, '');
        const m = raw.match(/^\*\*(.+?)\*\*\s*[—:-]?\s*(.*)$/);
        const item = { id: `item-${n + 1}`, title: m ? m[1] : raw, description: m ? m[2] : '' };
        const f = files.find((x) => raw.includes(x.path));
        if (f) { item.file = f.path; item.diff = { added: f.added, removed: f.removed }; }
        return item;
      });
      const after = lines.slice(starts.at(-1) + 1).join('\n').trim();
      return { summary: lines.slice(0, starts[0]).join('\n').trim(), items, footer: after || undefined };
    },
  };
  const api = {
    on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
    async getAppState() {
      return {
        settings: { ...settings }, project, recentRepos: [{ url: project.git.url, provider: 'github', branch: 'main', name: 'you/acme-api' }, { url: 'https://github.com/you/worker-pool.git', provider: 'github', branch: 'feat/ws-lock', name: 'you/worker-pool' }],
        agents: [{ id: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus', note: 'Most capable' }, { id: 'sonnet', label: 'Sonnet', note: 'Fast and capable' }, { id: 'haiku', label: 'Haiku', note: 'Fastest' }], lightModels: [{ id: 'haiku', label: 'Haiku', note: 'Fastest and cheapest' }], vendor: 'Anthropic', capabilities: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } }, { id: 'antigravity', label: 'Antigravity', models: [], lightModels: [{ id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen', note: 'Quick tasks, every plan' }], vendor: 'Google', capabilities: { efforts: ['low', 'medium', 'high'] } }],
        sorters: { claude: { agent: 'claude', label: 'Claude Code', vendor: 'Anthropic', model: 'haiku', modelLabel: 'Haiku', isDefaultModel: true }, antigravity: { agent: 'antigravity', label: 'Antigravity', vendor: 'Google', model: 'gemini-4-hydrogen-low', modelLabel: 'Gemini 4 Hydrogen', isDefaultModel: true } },
        chats: Object.values(chats).filter((c) => c.kind === 'chat'),
        // ?variant=lean shows Weft Lean.
        ...(new URLSearchParams(location.search).get('variant') === 'lean' ? { variant: 'lean', appName: 'Weft Lean' } : {}),
      };
    },
    async saveSettings(patch) { Object.assign(settings, patch); },
    async pickFolder() { return '/Users/you/code/acme-api'; },
    async previewFolder(p) { return { root: p, total: Object.keys(FILES).length, ignoredCount: 2, truncated: false, sample: Object.entries(FILES).map(([path, t]) => ({ path, size: t.length * 40 })) }; },
    async connectFolder(o) { return { ...project, source: 'folder', path: o.path }; },
    async disconnectProject() {},
    async listBranches() { await sleep(300); return ['main', 'develop', 'feat/ws-lock']; },
    async connectGit() { await sleep(800); return { ...project, warning: null }; },
    async cancelGit() {},
    async listFiles() { return Object.keys(FILES).map((path) => ({ path, size: FILES[path].length })); },
    async readFile(p) { const text = FILES[p] ?? `// ${p}\n`; return { path: p, size: text.length, text, language: languageOf(p), projectName: 'acme-api', branch: 'main' }; },
    async createChat(o = {}) { const id = uid(); chats[id] = { chatId: id, kind: 'chat', title: 'New chat', agent: 'claude', cwd: project.path, model: o.model, effort: o.effort ?? 'high', permissionMode: o.permissionMode ?? 'bypassPermissions', sessionId: uid(), createdAt: now(), updatedAt: now() }; return chatInfo(chats[id]); },
    async listChats() { return Object.values(chats); },
    async openChat(id) { return { chat: chatInfo(chats[id]), events: [], status: 'idle', sorting: [], queued: [] }; },
    async send(id, text, attachments) { chats[id]._attach = attachments; void runTurn(id, text); return { turnId: 'x' }; },
    async sideAsk(parent, text, attachments = []) {
      let side = Object.values(chats).find((c) => c.parentChatId === parent);
      if (!side) { const id = uid(); side = chats[id] = { chatId: id, kind: 'side', parentChatId: parent, title: 'Side Ask', agent: 'claude', cwd: project.path, permissionMode: 'default', sessionId: uid(), createdAt: now(), updatedAt: now() }; }
      side._attach = attachments;
      void runTurn(side.chatId, text, { side: true });
      return { chatId: side.chatId };
    },
    async listCommands() {
      await sleep(300);
      return [
        { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>', isBuiltin: true },
        { name: 'context', description: 'Show current context usage', argumentHint: '', isBuiltin: true },
        { name: 'tdd', description: 'Test-driven development, red-green-refactor', argumentHint: '', isBuiltin: false },
        { name: 'init', description: 'Initialize a new CLAUDE.md file with codebase documentation', argumentHint: '', isBuiltin: true },
        { name: 'review', description: 'Review a pull request', argumentHint: '[pr#]' },
        { name: 'security-review', description: 'Complete a security review of the pending changes on the current branch', argumentHint: '' },
      ];
    },
    async saveImage({ data, mediaType }) { const path = `/mock/images/${uid()}.${mediaType.split('/')[1]}`; images[path] = `data:${mediaType};base64,${data}`; return { path }; },
    async readImage(p) { return images[p] ?? null; },
    async resetSideAsk(parent) { for (const c of Object.values(chats)) if (c.parentChatId === parent) delete chats[c.chatId]; },
    async cancelQueued() {},
    async interrupt(id) { if (chats[id]) chats[id].stop = true; chats[id]?.pending?.r(); },
    async respondPermission(id, requestId) { const p = chats[id]?.pending; if (p?.requestId === requestId) { chats[id].pending = null; p.r(); } },
    async setPermissionMode(id, m) { chats[id].permissionMode = m; },
    async setModel(id, m) { chats[id].model = m; },
    async setAgent(id, agent) { chats[id].agent = agent; return chatInfo(chats[id]); },
    async setEffort(id, e) { chats[id].effort = e; },
    async renameChat(id, t) { chats[id].title = t; },
    async closeChat() {},
    async deleteChat(id) { delete chats[id]; },
    async getTokens() { return { usage: {}, costUsd: 0 }; },
    async getSavings() { return savingsTotals(); },
    async getExchanges() { return []; },
    async getImportOffer() { return { status: importStatus, chatCount: 12, folderCount: 5, replyCount: 214, canSort: true, progress: { sorted: 0, failed: 0, skipped: 0, total: 0 } }; },
    async importClaudeCodeChats({ isSortingAll }) {
      importStatus = 'imported';
      if (isSortingAll) void fakeSortProgress(214);
      return { imported: 12 };
    },
    async declineImport() { importStatus = 'declined'; },
  };
  window.claude = api;
  window.__mock = { chats, emit, runTurn };
}
