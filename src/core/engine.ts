/**
 * The Engine: manages many chats at once, each driven by an agent adapter.
 * It numbers and stores events, counts tokens (via a capture proxy per chat),
 * runs your processors, structures replies for display, and lets any UI
 * subscribe. No Electron or UI code in here.
 */
import { randomUUID } from 'node:crypto';
import type { AgentAdapter, AgentSession } from './adapter.js';
import { startCaptureProxy, type CaptureProxy } from './proxy.js';
import { Store } from './store.js';
import { defaultStructure, filesFromToolCalls, titleFromPrompt } from './structure.js';
import { sideAskPrompt } from './side-context.js';
import { DEFAULT_PLANS_DIR, planFromChat, PLAN_APPROVAL_TOOL } from './plan.js';
import { redactSecrets } from './redact.js';
import { unsortedTurns } from './stored-turns.js';
import type { Processor, ProcessorContext, TurnSummary } from './processor.js';
import {
  addUsage, emptyUsage,
  type AgentEvent, type ApiExchange, type ChatInfo, type CoreEvent, type CoreEventType, type Effort, type EngineSettings, type EventOf,
  type NewChatOptions, type NewEvent, type PermissionDecision, type PermissionMode, type PermissionResponse, type StructuredReply, type TokenUsage,
} from './types.js';

type Listener = (ev: CoreEvent) => void;

interface Turn {
  turnId: string;
  original: string;
  sent: string;
  events: CoreEvent[];
  exchanges: ApiExchange[];
  proxyUsage: TokenUsage;
}

interface ChatRuntime {
  info: ChatInfo;
  session: AgentSession | null;
  proxy: CaptureProxy | null;
  turn: Turn | null;
  sessionUsage: TokenUsage;
  sessionCost: number;
  pending: Map<string, { toolName: string; resolve: (r: PermissionResponse) => void }>;
  starting: Promise<void> | null;
  /**
   * Side Ask that gets the main chat as a transcript (see side-context.ts): how many of
   * the parent's events it has been sent. null when it forked the parent's session instead.
   */
  sideContextSent: number | null;
  /** What sideContextSent becomes if the current side turn succeeds. */
  sideContextPending: number | null;
}

const SIDE_ASK_PROMPT =
  'This is an off-record side question asked alongside the main task. Answer briefly and directly. Do not edit files or run commands that change anything.';
/** Side Ask runs on this agent when it's registered; otherwise on the chat's own agent. */
const SIDE_ASK_AGENT = 'antigravity';
/** Tools that ask the user something; processors never answer these for them. */
const USER_INPUT_TOOLS = ['AskUserQuestion', PLAN_APPROVAL_TOOL];
const PLAN_APPROVED_MODE: PermissionMode = 'default';
const SORT_STOPPED = 'Sorting stopped before it finished.';
/** A reply whose sort failed this many times is left unsorted (with its note) instead of retried on every open. */
const MAX_SORT_ATTEMPTS = 2;
/** At most this many of a chat's replies wait to be sorted at once (the newest unsorted ones); later opens take the next ones. */
const MAX_BACKFILL_PER_OPEN = 20;
/** How long stop() waits for cancelled sorts to report, so an engine restart doesn't race their notes. */
const SORT_STOP_WAIT_MS = 5_000;

/**
 * How a queued sort ended. 'stopped': cut off (quit, settings change, chat deleted), not a failed try.
 * 'skipped': not tried, as sorting was turned off while it waited.
 */
export type SortOutcome = 'sorted' | 'failed' | 'stopped' | 'skipped';
export interface QueuedSort { turnId: string; outcome: Promise<SortOutcome> }

export class Engine {
  private listeners = new Map<string, Set<Listener>>();
  private seq = 0;
  private store: Store;
  private chats = new Map<string, ChatRuntime>();
  private sideChatOf = new Map<string, string>(); // parentChatId -> side chatId
  private ctxCache = new Map<string, ProcessorContext>();
  /** `${chatId}:${turnId}` of replies a sorter is still working on (outlives closed tabs; aborted on delete and stop). */
  private sortsInFlight = new Map<string, AbortController>();
  /** Every sort until it has reported its result (stop() waits for them). */
  private sortTasks = new Set<Promise<SortOutcome>>();

  constructor(private settings: EngineSettings, private processors: Processor[], private adapters: AgentAdapter[]) {
    if (!adapters.length) throw new Error('No agent adapters registered');
    this.store = new Store(settings.dataDir);
  }

  // ───────────────────────── public API ─────────────────────────

  on<T extends CoreEventType>(type: T, fn: (ev: EventOf<T>) => void): () => void;
  on(type: '*', fn: Listener): () => void;
  on(type: string, fn: (ev: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
    return () => this.listeners.get(type)?.delete(fn);
  }

  async start() {
    for (const p of this.processors) {
      try { await p.setup?.({ outDir: this.store.processorDir(p.name) }); } catch (e) { console.error(`${p.name}.setup`, e); }
    }
  }

  getStore() { return this.store; }

  listAgents() {
    return this.adapters.map((a) => ({ id: a.id, label: a.label, models: a.models(), capabilities: a.capabilities }));
  }

  /** Saved chats, newest first (main chats only). */
  listChats(): ChatInfo[] { return this.store.listChats().filter((c) => c.kind === 'chat'); }

  createChat(opts: NewChatOptions): ChatInfo {
    const now = new Date().toISOString();
    const info: ChatInfo = {
      chatId: randomUUID(), kind: 'chat', title: opts.title ?? 'New chat', agent: opts.agent ?? this.adapters[0].id,
      cwd: opts.cwd, model: opts.model, effort: opts.effort, permissionMode: opts.permissionMode ?? 'default', createdAt: now, updatedAt: now,
    };
    this.store.saveChat(info);
    this.runtime(info);
    return info;
  }

  /**
   * A saved chat's info and stored events (to redraw it). Its agent resumes on the next send.
   * Replies not sorted yet start sorting now, which sends those turns to the sorter (Google, for agy):
   * call it only to show the chat to the user. `sorting` lists every turn id being sorted.
   */
  openChat(chatId: string): { chat: ChatInfo; events: CoreEvent[]; running: boolean; sorting: string[] } {
    const info = this.store.getChat(chatId);
    if (!info) throw new Error(`Unknown chat ${chatId}`);
    const rt = this.chats.get(chatId) ?? this.runtime(info);
    const events = this.store.readEvents(chatId);
    this.sortOlderReplies(rt, events);
    const sorting = [...this.sortsInFlight.keys()].filter((key) => key.startsWith(`${chatId}:`)).map((key) => key.slice(chatId.length + 1));
    return { chat: rt.info, events, running: !!rt.turn, sorting };
  }

  /**
   * Saves a chat that happened elsewhere (a Claude Code chat: src/import/), with its events at their
   * original times. Processors don't see them; the chat resumes its session on the next send.
   */
  addImportedChat(chat: Omit<ChatInfo, 'chatId' | 'kind' | 'agent'>, events: Array<NewEvent & { at: string }>): ChatInfo {
    const info: ChatInfo = { ...chat, chatId: randomUUID(), kind: 'chat', agent: this.adapters[0].id };
    // Events before the index entry: a chat cut off by a crash isn't listed (and its session is offered again).
    this.store.appendEvents(info.chatId, events.map(({ at, ...e }) => ({ ...e, seq: ++this.seq, at, chatId: info.chatId, sessionId: info.sessionId ?? null }) as CoreEvent));
    this.store.saveChat(info);
    return info;
  }

  /** Replies of the chat not sorted yet that would still be tried (fewer than MAX_SORT_ATTEMPTS failures). */
  unsortedReplyCount(chatId: string): number {
    return unsortedTurns(this.store.readEvents(chatId)).filter(({ reply }) => (reply.sortAttempts ?? 0) < MAX_SORT_ATTEMPTS).length;
  }

  /** Queues every reply of the chat that isn't sorted yet (not only the newest few, as opening it does). */
  sortAllReplies(chatId: string): QueuedSort[] {
    const rt = this.mustGet(chatId);
    return this.sortOlderReplies(rt, this.store.readEvents(chatId), Infinity);
  }

  async send(chatId: string, text: string, attachments: string[] = []) {
    const rt = this.mustGet(chatId);
    if (rt.turn) throw new Error('This chat is still replying. Stop it or wait.');
    await this.ensureSession(rt);
    // Side Ask context goes in before the processors run, so redact-secrets also cleans the transcript.
    let sent = rt.info.kind === 'side' ? this.sideAskText(rt, text) : text;
    for (const p of this.processors) {
      const r = await this.safe(rt, p, 'onPrompt', () => p.onPrompt?.(sent, this.ctx(rt, p)));
      if (typeof r === 'string') sent = r;
    }
    if (attachments.length) sent = `${sent}\n\nAttached files (read them as needed):\n${attachments.map((a) => `- ${a}`).join('\n')}`;
    const turnId = randomUUID();
    rt.turn = { turnId, original: text, sent, events: [], exchanges: [], proxyUsage: emptyUsage() };
    if (rt.info.title === 'New chat' && rt.info.kind === 'chat') rt.info.title = titleFromPrompt(text);
    this.touch(rt);
    this.emit(rt, { type: 'turn.start', turnId, text: sent, originalText: text, attachments });
    this.emit(rt, { type: 'status', state: 'running' });
    rt.session!.send(sent);
    return { turnId };
  }

  /**
   * Side Ask: an off-record, read-only question, answered by Antigravity when
   * it's registered. It gets the main chat's whole context: a transcript of it
   * (or, on the chat's own agent, a fork of its session). Nothing goes back
   * into the chat.
   */
  async sideAsk(parentChatId: string, text: string) {
    const parent = this.mustGet(parentChatId);
    let sideId = this.sideChatOf.get(parentChatId);
    if (!sideId || !this.chats.has(sideId)) {
      const adapter = this.adapters.find((a) => a.id === SIDE_ASK_AGENT) ?? this.adapterFor(parent.info);
      const isSameAgent = adapter.id === parent.info.agent;
      const now = new Date().toISOString();
      const info: ChatInfo = {
        chatId: randomUUID(), kind: 'side', parentChatId, title: 'Side Ask', agent: adapter.id, cwd: parent.info.cwd,
        model: isSameAgent ? parent.info.model : undefined, effort: 'low', permissionMode: 'default', createdAt: now, updatedAt: now,
      };
      this.store.saveChat(info);
      const rt = this.runtime(info);
      sideId = info.chatId;
      this.sideChatOf.set(parentChatId, sideId);
      const canFork = isSameAgent && adapter.capabilities.fork && parent.info.sessionId;
      if (!canFork) rt.sideContextSent = 0;
      await this.ensureSession(rt, canFork ? { resume: parent.info.sessionId, fork: true } : undefined);
    }
    await this.send(sideId, text);
    return { chatId: sideId };
  }

  /** Clear the Side Ask thread for a chat; the next side question starts a fresh branch. */
  resetSideAsk(parentChatId: string) {
    const id = this.sideChatOf.get(parentChatId);
    if (id) { this.closeChat(id); this.sideChatOf.delete(parentChatId); }
  }

  async interrupt(chatId: string) { await this.chats.get(chatId)?.session?.interrupt(); }

  async setPermissionMode(chatId: string, mode: PermissionMode) {
    const rt = this.mustGet(chatId);
    rt.info.permissionMode = mode;
    this.touch(rt);
    await rt.session?.setPermissionMode(mode);
  }

  async setModel(chatId: string, model?: string) {
    const rt = this.mustGet(chatId);
    rt.info.model = model;
    this.touch(rt);
    await rt.session?.setModel(model);
  }

  async setEffort(chatId: string, effort: Effort) {
    const rt = this.mustGet(chatId);
    rt.info.effort = effort;
    this.touch(rt);
    await rt.session?.setEffort(effort);
  }

  renameChat(chatId: string, title: string) {
    const rt = this.chats.get(chatId);
    const info = rt?.info ?? this.store.getChat(chatId);
    if (!info) return;
    info.title = title;
    if (rt) this.touch(rt); else this.store.saveChat(info);
  }

  /** Answer a permission request, question card (with answers) or plan card (deny with a message = feedback). */
  respondPermission(chatId: string, requestId: string, answer: PermissionDecision | PermissionResponse, by: 'ui' | 'auto' = 'ui') {
    const rt = this.chats.get(chatId);
    const request = rt?.pending.get(requestId);
    if (!rt || !request) return;
    const response: PermissionResponse = typeof answer === 'string' ? { decision: answer } : answer;
    rt.pending.delete(requestId);
    this.emit(rt, {
      type: 'permission.resolved', requestId, decision: response.decision, by,
      ...(response.answers ? { answers: response.answers } : {}), ...(response.message ? { message: response.message } : {}),
    });
    // An approved plan ends plan mode: the chat goes to "ask before edits and commands", not straight to editing.
    // The mode is sent before Claude resumes, so its first step already runs under it.
    const endsPlanMode = request.toolName === PLAN_APPROVAL_TOOL && response.decision !== 'deny' && rt.info.permissionMode === 'plan';
    if (!endsPlanMode) return request.resolve(response);
    this.setPermissionMode(chatId, PLAN_APPROVED_MODE)
      .catch((e) => this.emit(rt, { type: 'error', message: (e as Error).message, where: 'engine' }))
      .finally(() => request.resolve(response));
  }

  getTokens(chatId: string) {
    const rt = this.mustGet(chatId);
    return { usage: { ...rt.sessionUsage }, costUsd: rt.sessionCost };
  }

  /** Stop a chat's agent (it can be reopened and resumed later). */
  closeChat(chatId: string) {
    const rt = this.chats.get(chatId);
    if (!rt) return;
    for (const id of [...rt.pending.keys()]) this.respondPermission(chatId, id, 'deny', 'auto');
    rt.session?.close();
    void rt.proxy?.close();
    this.chats.delete(chatId);
    this.emit(rt, { type: 'status', state: 'closed' });
    const side = this.sideChatOf.get(chatId);
    if (side) { this.closeChat(side); this.sideChatOf.delete(chatId); }
  }

  deleteChat(chatId: string) {
    this.closeChat(chatId);
    this.abortSorts((key) => key.startsWith(`${chatId}:`));
    this.store.deleteChat(chatId);
  }

  async stop() {
    for (const id of [...this.chats.keys()]) this.closeChat(id);
    this.abortSorts(() => true);
    // Their "stopped" notes go out now, before a restarted engine queues the same replies again.
    let timer: NodeJS.Timeout | undefined;
    const giveUp = new Promise<void>((resolve) => { timer = setTimeout(resolve, SORT_STOP_WAIT_MS); });
    await Promise.race([Promise.allSettled([...this.sortTasks]), giveUp]);
    clearTimeout(timer);
  }

  // ───────────────────────── internals ─────────────────────────

  private runtime(info: ChatInfo): ChatRuntime {
    const rt: ChatRuntime = {
      info, session: null, proxy: null, turn: null, sessionUsage: emptyUsage(), sessionCost: 0, pending: new Map(), starting: null,
      sideContextSent: null, sideContextPending: null,
    };
    this.chats.set(info.chatId, rt);
    return rt;
  }

  /** A side question as the side agent should get it, with the main chat's context it hasn't seen yet. */
  private sideAskText(rt: ChatRuntime, question: string) {
    // A forked session already holds the context; the instruction travels with the prompt (system-prompt additions don't survive a fork).
    if (rt.sideContextSent === null) return `[${SIDE_ASK_PROMPT}]\n\n${question}`;
    const alreadySent = rt.sideContextSent;
    const events = this.store.readEvents(rt.info.parentChatId!);
    rt.sideContextPending = events.length; // counted as sent only once the turn succeeds
    return sideAskPrompt({
      events: events.slice(alreadySent), question, isFollowUp: alreadySent > 0,
      saveFullTranscript: (transcript) => this.store.saveText(rt.info.chatId, `main-chat-${Date.now()}.md`, redactSecrets(transcript)),
    });
  }

  private mustGet(chatId: string): ChatRuntime {
    const rt = this.chats.get(chatId);
    if (rt) return rt;
    const info = this.store.getChat(chatId);
    if (!info) throw new Error(`Unknown chat ${chatId}`);
    return this.runtime(info);
  }

  private adapterFor(info: ChatInfo) {
    const a = this.adapters.find((x) => x.id === info.agent);
    if (!a) throw new Error(`Agent "${info.agent}" is not available`);
    return a;
  }

  private ensureSession(rt: ChatRuntime, branch?: { resume?: string; fork?: boolean }): Promise<void> {
    if (rt.session) return Promise.resolve();
    rt.starting ??= (async () => {
      const adapter = this.adapterFor(rt.info);
      if (adapter.capabilities.captureProxy && this.settings.captureTraffic !== false) {
        rt.proxy = await startCaptureProxy(this.settings.upstream ?? 'https://api.anthropic.com', (ex) => this.handleExchange(rt, ex));
      }
      rt.session = adapter.start(
        {
          cwd: rt.info.cwd, model: rt.info.model, effort: rt.info.effort, permissionMode: rt.info.permissionMode, readOnly: rt.info.kind === 'side',
          resume: branch?.resume ?? rt.info.sessionId, fork: branch?.fork,
          appendSystemPrompt: rt.info.kind === 'side' ? SIDE_ASK_PROMPT : undefined,
          env: { ...process.env, ...this.settings.extraEnv, CLAUDE_AGENT_SDK_CLIENT_APP: 'listflow/0.2.0' },
          baseUrl: rt.proxy?.url, apiKey: this.settings.apiKey, executable: this.settings.claudeExecutable,
        },
        {
          emit: (e) => this.onAgentEvent(rt, e),
          askPermission: (req) => this.askPermission(rt, req),
        },
      );
      this.emit(rt, { type: 'status', state: 'idle' });
    })();
    return rt.starting;
  }

  private onAgentEvent(rt: ChatRuntime, e: AgentEvent) {
    if (e.type === 'session.started') {
      rt.info.sessionId = e.sessionId;
      this.touch(rt);
    }
    if (e.type !== 'turn.end') { this.emit(rt, e); return; }
    if (rt.sideContextPending !== null) {
      if (e.ok) rt.sideContextSent = rt.sideContextPending;
      rt.sideContextPending = null;
    }

    const t = rt.turn;
    const cost = e.cumulativeCostUsd ?? rt.sessionCost;
    const turnCost = Math.max(0, cost - rt.sessionCost);
    rt.sessionCost = cost;
    const usage = rt.proxy && t ? t.proxyUsage : e.usage ?? emptyUsage();
    if (!rt.proxy) rt.sessionUsage = addUsage(rt.sessionUsage, usage);
    const calls = (t?.events ?? []).filter((x): x is EventOf<'tool.call'> => x.type === 'tool.call');
    const files = filesFromToolCalls(calls, rt.info.cwd);
    const turnId = t?.turnId ?? randomUUID();
    this.emit(rt, { type: 'turn.end', turnId, ok: e.ok, resultText: e.resultText, usage, costUsd: turnCost, durationMs: e.durationMs, numTurns: e.numTurns, files, raw: e.raw });
    this.emit(rt, { type: 'tokens.update', turn: usage, session: { ...rt.sessionUsage }, sessionCostUsd: rt.sessionCost });
    void this.finishTurn(rt, t, e.resultText, usage, turnCost, files, turnId);
  }

  private async finishTurn(rt: ChatRuntime, t: Turn | null, resultText: string, usage: TokenUsage, costUsd: number, files: TurnSummary['files'], turnId: string) {
    const events = t?.events ?? [];
    const allText = events.flatMap((e) => (e.type === 'assistant.message' && !e.subagent ? e.content.filter((b) => b.type === 'text').map((b) => String(b.text)) : []));
    const summary: TurnSummary = {
      turnId, prompt: { original: t?.original ?? '', sent: t?.sent ?? '' }, finalText: resultText || allText.at(-1) || '', allText,
      events, exchanges: t?.exchanges ?? [], files, usage, costUsd,
    };
    const sorter = this.sorterFor(rt, summary);
    const shown: StructuredReply = { turnId, ...(await this.quickStructure(rt, summary)), ...(sorter ? { isSorting: true } : {}) };
    this.emit(rt, { type: 'reply.structured', reply: shown });
    rt.turn = null;
    this.emit(rt, { type: 'status', state: 'idle' });
    if (sorter) this.startSort(rt, sorter, summary, shown);
    for (const p of this.processors) await this.safe(rt, p, 'onTurnEnd', () => p.onTurnEnd?.(summary, this.ctx(rt, p)));
  }

  /** The list shown as soon as the turn ends: the first `structure` hook's result, or the default split. */
  private async quickStructure(rt: ChatRuntime, summary: TurnSummary) {
    for (const p of this.processors) {
      if (!p.structure) continue;
      const r = await this.safe(rt, p, 'structure', () => p.structure!(summary, this.ctx(rt, p)));
      if (r) return { ...r, by: p.name };
    }
    return { ...defaultStructure(summary.finalText, summary.files), by: 'default' };
  }

  private sorterFor(rt: ChatRuntime, summary: TurnSummary): Processor | undefined {
    return this.processors.find((p) => {
      if (!p.refine) return false;
      try { return p.shouldRefine?.(summary, this.ctx(rt, p)) ?? true; } catch (e) {
        this.emit(rt, { type: 'error', message: `${p.name}.shouldRefine: ${(e as Error).message}`, where: `processor:${p.name}` });
        return false;
      }
    });
  }

  /**
   * Every reply ends up sorted: ones that finished unsorted, were cut off, or failed fewer than
   * MAX_SORT_ATTEMPTS times are queued (the newest `limit`), oldest first. Returns the queued sorts.
   */
  private sortOlderReplies(rt: ChatRuntime, events: CoreEvent[], limit = MAX_BACKFILL_PER_OPEN): QueuedSort[] {
    const chatKey = `${rt.info.chatId}:`;
    const alreadyQueued = [...this.sortsInFlight.keys()].filter((key) => key.startsWith(chatKey)).length;
    const room = Math.max(0, limit - alreadyQueued);
    const waiting = unsortedTurns(events).filter(({ summary, reply }) =>
      summary.turnId !== rt.turn?.turnId && !this.sortsInFlight.has(chatKey + summary.turnId) && (reply.sortAttempts ?? 0) < MAX_SORT_ATTEMPTS);
    const queued: QueuedSort[] = [];
    for (const { summary, reply } of room ? waiting.slice(-room) : []) {
      const sorter = this.sorterFor(rt, summary);
      if (!sorter) continue;
      const { sortError: _previousError, ...shown } = reply;
      queued.push({ turnId: summary.turnId, outcome: this.startSort(rt, sorter, summary, { ...shown, isSorting: true }) });
    }
    return queued;
  }

  private abortSorts(matches: (key: string) => boolean) {
    for (const [key, controller] of this.sortsInFlight) if (matches(key)) controller.abort();
  }

  private startSort(rt: ChatRuntime, sorter: Processor, summary: TurnSummary, shown: StructuredReply): Promise<SortOutcome> {
    const task = this.sortReply(rt, sorter, summary, shown);
    this.sortTasks.add(task);
    void task.finally(() => this.sortTasks.delete(task));
    return task;
  }

  /** Runs after the chat is free again; replaces the shown list, or notes why it couldn't. */
  private async sortReply(rt: ChatRuntime, sorter: Processor, summary: TurnSummary, shown: StructuredReply): Promise<SortOutcome> {
    const base = { ...shown, isSorting: false };
    const key = `${rt.info.chatId}:${shown.turnId}`;
    const controller = new AbortController();
    this.sortsInFlight.set(key, controller);
    let reply: StructuredReply;
    let isSkipped = false;
    try {
      const sorted = await sorter.refine!(summary, this.ctx(rt, sorter), shown, controller.signal);
      isSkipped = !sorted;
      reply = sorted ? { ...base, ...sorted, turnId: shown.turnId, by: sorter.name } : base;
    } catch (e) {
      reply = { ...base, sortError: (e as Error).message, sortAttempts: (shown.sortAttempts ?? 0) + 1 };
    } finally {
      this.sortsInFlight.delete(key);
    }
    // A stop (engine restart, app quit, chat deleted) must not leave the reply spinning in an open window. It isn't a failed attempt.
    const isStopped = controller.signal.aborted;
    if (isStopped) reply = { ...base, sortError: SORT_STOPPED };
    // Deleted chats stay deleted: logging would recreate the folder.
    if (this.store.getChat(rt.info.chatId)) this.emit(rt, { type: 'reply.structured', reply });
    if (isStopped) return 'stopped';
    if (isSkipped) return 'skipped';
    return reply.isSorted ? 'sorted' : 'failed';
  }

  private handleExchange(rt: ChatRuntime, ex: ApiExchange) {
    this.store.logExchange(rt.info.chatId, ex);
    const countable = ex.usage && ex.path.startsWith('/v1/messages') && !ex.path.includes('count_tokens');
    if (countable) {
      rt.sessionUsage = addUsage(rt.sessionUsage, ex.usage!);
      if (rt.turn) { rt.turn.proxyUsage = addUsage(rt.turn.proxyUsage, ex.usage!); rt.turn.exchanges.push(ex); }
    }
    this.emit(rt, { type: 'api.exchange', exchange: ex });
    if (countable) this.emit(rt, { type: 'tokens.update', turn: rt.turn?.proxyUsage ?? ex.usage!, session: { ...rt.sessionUsage }, sessionCostUsd: rt.sessionCost });
    for (const p of this.processors) void this.safe(rt, p, 'onApiExchange', () => p.onApiExchange?.(ex, this.ctx(rt, p)));
  }

  private async askPermission(rt: ChatRuntime, req: { toolName: string; input: Record<string, unknown>; title?: string; signal: AbortSignal }): Promise<PermissionResponse> {
    // Side Ask is read-only: anything that needs permission (edits, shell) is refused.
    if (rt.info.kind === 'side') {
      this.emit(rt, { type: 'permission.resolved', requestId: randomUUID(), decision: 'deny', by: 'auto' });
      return { decision: 'deny' };
    }
    const decided = USER_INPUT_TOOLS.includes(req.toolName) ? undefined : await this.processorDecision(rt, req);
    if (decided) {
      this.emit(rt, { type: 'permission.resolved', requestId: randomUUID(), decision: decided, by: 'processor' });
      return { decision: decided };
    }
    const requestId = randomUUID();
    return new Promise<PermissionResponse>((resolve) => {
      rt.pending.set(requestId, { toolName: req.toolName, resolve });
      req.signal.addEventListener('abort', () => this.respondPermission(rt.info.chatId, requestId, 'deny', 'auto'), { once: true });
      const plan = req.toolName === PLAN_APPROVAL_TOOL ? planFromChat(this.store.readEvents(rt.info.chatId), { plansDir: this.settings.plansDir ?? DEFAULT_PLANS_DIR }) : undefined;
      this.emit(rt, { type: 'permission.request', requestId, toolName: req.toolName, input: req.input, title: req.title, ...(plan ? { plan } : {}) });
    });
  }

  private async processorDecision(rt: ChatRuntime, req: { toolName: string; input: unknown }): Promise<PermissionDecision | undefined> {
    for (const p of this.processors) {
      const d = await this.safe(rt, p, 'onToolRequest', () => p.onToolRequest?.({ toolName: req.toolName, input: req.input }, this.ctx(rt, p)));
      if (d) return d;
    }
    return undefined;
  }

  private touch(rt: ChatRuntime) {
    rt.info.updatedAt = new Date().toISOString();
    this.store.saveChat(rt.info);
    this.emit(rt, { type: 'chat.updated', chat: { ...rt.info } });
  }

  private emit(rt: ChatRuntime, e: NewEvent) {
    const ev = { ...e, seq: ++this.seq, at: new Date().toISOString(), chatId: rt.info.chatId, sessionId: rt.info.sessionId ?? null } as CoreEvent;
    if (ev.type !== 'chat.updated') this.store.logEvent(ev);
    if (rt.turn && ev.type !== 'assistant.delta') rt.turn.events.push(ev);
    for (const type of [ev.type, '*']) for (const fn of this.listeners.get(type) ?? []) {
      try { fn(ev); } catch (err) { console.error('listener error', err); }
    }
    if (ev.type !== 'processor.output' && ev.type !== 'error') {
      for (const p of this.processors) void this.safe(rt, p, 'onEvent', () => p.onEvent?.(ev, this.ctx(rt, p)));
    }
  }

  private ctx(rt: ChatRuntime, p: Processor): ProcessorContext {
    const key = `${rt.info.chatId}:${p.name}`;
    let c = this.ctxCache.get(key);
    if (!c) {
      c = {
        get chat() { return { ...rt.info }; },
        outDir: this.store.processorDir(p.name),
        publish: (data) => this.emit(rt, { type: 'processor.output', processor: p.name, data }),
        sessionTokens: () => ({ usage: { ...rt.sessionUsage }, costUsd: rt.sessionCost }),
      };
      this.ctxCache.set(key, c);
    }
    return c;
  }

  private async safe<T>(rt: ChatRuntime, p: Processor, hook: string, fn: () => T | Promise<T>): Promise<T | undefined> {
    try { return await fn(); } catch (e) {
      this.emit(rt, { type: 'error', message: `${p.name}.${hook}: ${(e as Error).message}`, where: `processor:${p.name}` });
      return undefined;
    }
  }
}
