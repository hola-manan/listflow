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
import { SavingsLedger, addSavings, distillSaving, emptySavings, exchangeSaving, type Savings } from './savings.js';
import { defaultStructure, filesFromToolCalls, titleFromPrompt } from './structure.js';
import { sideAskPrompt, transcriptEntries } from './side-context.js';
import { handoffPrompt } from './handoff.js';
import { DEFAULT_PLANS_DIR, planFromChat, PLAN_APPROVAL_TOOL } from './plan.js';
import { redactSecrets } from './redact.js';
import { unsortedTurns } from './stored-turns.js';
import {
  isCurrentEntry, sortedTurnText, storedTurns, TurnRewriter, unsortedTurnText, type HistoryPlan, type ProcessedTurn, type ProcessedTurnText,
} from './processed-history.js';
import type { Processor, ProcessorContext, TurnSummary } from './processor.js';
import type { AgentCommand } from './adapter.js';
import { isPastedImage, isSlashCommand } from './images.js';
import {
  addUsage, emptyUsage, NEW_CHAT_TITLE, AGENT_TURN_TEXT,
  type AgentEvent, type AgentSwitchReason, type ApiExchange, type CacheTtl, type ChatInfo, type ChatStatus, type FailoverState, type CoreEvent, type CoreEventType, type Effort, type EngineSettings, type EventOf,
  type NewChatOptions, type NewEvent, type PermissionDecision, type PermissionMode, type PermissionResponse, type QueuedMessage, type StructuredReply, type TokenUsage,
} from './types.js';

type Listener = (ev: CoreEvent) => void;

interface Turn {
  turnId: string;
  original: string;
  sent: string;
  attachments: string[];
  events: CoreEvent[];
  exchanges: ApiExchange[];
  proxyUsage: TokenUsage;
  /** The prompt carried a transcript of events up to this count; the agent has seen them once the turn succeeds. */
  handoffUpTo?: number;
  /** The agent said it hit a usage or rate limit during this turn. */
  limit?: Extract<AgentEvent, { type: 'agent.limit' }>;
  /** Rewrites this turn's API calls (processed history, cache TTL), frozen at the turn's start. */
  history?: TurnRewriter;
  /** The agent started this turn itself (see beginAgentTurn). */
  startedBy?: 'agent';
  /** What processed history saved on this turn's requests (src/core/savings.ts). */
  saving?: Savings;
}

/** What Weft knows about an agent's usage limit, across chats (saved, so it outlives a restart). */
interface KnownLimit { message: string; resetsAt: string }

interface ChatRuntime {
  info: ChatInfo;
  session: AgentSession | null;
  proxy: CaptureProxy | null;
  turn: Turn | null;
  sessionUsage: TokenUsage;
  sessionCost: number;
  /** Session cost before the current agent session started (agents report cost as a running total per session). */
  costOffset: number;
  pending: Map<string, { toolName: string; resolve: (r: PermissionResponse) => void }>;
  starting: Promise<void> | null;
  /**
   * Side Ask: how many of the parent's events the side agent already has, either sent as a
   * transcript (see side-context.ts) or, when it forked the parent's session, held by the fork.
   * Later side questions get the parent's events from here on. null for a main chat.
   */
  sideContextSent: number | null;
  /** Side Ask branched the parent's session instead of starting from a transcript. */
  sideIsFork: boolean;
  /** What sideContextSent becomes if the current side turn succeeds. */
  sideContextPending: number | null;
  /** Messages sent while a turn ran; they go out together as the next turn (main chats only). */
  queue: QueuedMessage[];
  /** The turn ended and the queue is about to go out: a message sent now queues behind it. */
  isSendingQueue: boolean;
  /** Changes with each agent session, so events from a session already closed (after a switch) can be told apart. */
  sessionToken: object | null;
  /** send() calls under way (the agent starting, a retry, a queue flush): the chat is busy though no turn shows yet. */
  sendsInFlight: number;
  /** A message waiting for the sorter to finish the chat's earlier replies before it's sent (stop aborts it). */
  sendWait: AbortController | null;
}

interface SendOptions {
  retryOf?: string;
  /** The queue's own turn (see sendQueue). */
  isFromQueue?: boolean;
  /** Called once the turn is sure to start, before turn.start. */
  onStart?: () => void;
}

/** The queue tried to go out while a turn ran (the agent started one): it stays as it is, for that turn's end. */
class QueueDeferred extends Error {}
/** A queued message was taken back while the queue's turn got ready: it goes out again with what's still queued. */
class QueueChanged extends Error {}

const SIDE_ASK_PROMPT =
  'This is an off-record side question asked alongside the main task. Answer briefly and directly. Do not edit files or run commands that change anything.';
/** Side Ask runs on this agent when it's registered; otherwise on the chat's own agent. */
const SIDE_ASK_AGENT = 'antigravity';
/** Tools that ask the user something; processors never answer these for them. */
const USER_INPUT_TOOLS = ['AskUserQuestion', PLAN_APPROVAL_TOOL];
const PLAN_APPROVED_MODE: PermissionMode = 'default';
const SORT_STOPPED = 'Distilling stopped before it finished.';
/** A reply whose sort failed this many times is left unsorted (with its note) instead of retried on every open. */
const MAX_SORT_ATTEMPTS = 2;
/** At most this many of a chat's replies wait to be sorted at once (the newest unsorted ones); later opens take the next ones. */
const MAX_BACKFILL_PER_OPEN = 20;
/** How long a message waits for the sorter to finish the chat's earlier replies; after that it goes with Claude Code's full history. */
const HISTORY_SORT_WAIT_MS = 5 * 60_000;
/**
 * A message waits only for the replies of the last few turns. A longer backlog (an imported or old chat) is sorted in
 * the background and the message goes with the raw history meanwhile, rather than waiting on dozens of sorts.
 */
const MAX_SORTS_TO_WAIT_FOR = 3;
const STOPPED_WAITING = 'Stopped before sending: Weft was waiting for the earlier replies to be distilled.';
/** How long stop() waits for cancelled sorts to report, so an engine restart doesn't race their notes. */
const SORT_STOP_WAIT_MS = 5_000;
const AGENT_LIMITS_STATE = 'agent-limits';
const DEFAULT_CACHE_TTL: CacheTtl = '1h';
const LIMIT_WHY = 'hit its limit';
const BUSY = 'This chat is still replying. Stop it or wait.';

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
  private savings: SavingsLedger;
  private chats = new Map<string, ChatRuntime>();
  private sideChatOf = new Map<string, string>(); // parentChatId -> side chatId
  private ctxCache = new Map<string, ProcessorContext>();
  /** `${chatId}:${turnId}` of replies a sorter is still working on (outlives closed tabs; aborted on delete and stop). */
  private sortsInFlight = new Map<string, AbortController>();
  /** The same sorts' results, so a message can wait for them (see waitForSorts). */
  private sortResults = new Map<string, Promise<SortOutcome>>();
  /** Every sort until it has reported its result (stop() waits for them). */
  private sortTasks = new Set<Promise<SortOutcome>>();
  /** `${chatId}:${turnId}` of finished turns whose processed-history entry is still being made. */
  private processing = new Set<string>();

  constructor(private settings: EngineSettings, private processors: Processor[], private adapters: AgentAdapter[]) {
    if (!adapters.length) throw new Error('No agent adapters registered');
    this.store = new Store(settings.dataDir);
    this.savings = new SavingsLedger(this.store);
  }

  /** Agents at a usage limit that says when it resets, by adapter id. */
  private get knownLimits(): Record<string, KnownLimit> {
    return this.store.readState<Record<string, KnownLimit>>(AGENT_LIMITS_STATE, {});
  }
  private set knownLimits(limits: Record<string, KnownLimit>) {
    this.store.writeState(AGENT_LIMITS_STATE, limits);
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
    return this.adapters.map((a) => ({ id: a.id, label: a.label, models: a.models(), lightModels: a.lightModels ?? [], vendor: a.vendor, capabilities: a.capabilities }));
  }

  /** Saved chats, newest first (main chats only). */
  listChats(): ChatInfo[] { return this.store.listChats().filter((c) => c.kind === 'chat'); }

  createChat(opts: NewChatOptions): ChatInfo {
    const now = new Date().toISOString();
    const info: ChatInfo = {
      chatId: randomUUID(), kind: 'chat', title: opts.title ?? NEW_CHAT_TITLE, agent: opts.agent ?? this.adapters[0].id,
      cwd: opts.cwd, model: opts.model, effort: opts.effort, permissionMode: opts.permissionMode ?? 'default', createdAt: now, updatedAt: now,
    };
    this.store.saveChat(info);
    this.runtime(info);
    return info;
  }

  /**
   * A saved chat's info and stored events (to redraw it). Its agent resumes on the next send.
   * Replies not sorted yet start sorting now, which sends those turns to the sorter (by default the chat's own agent):
   * call it only to show the chat to the user. `sorting` lists every turn id being sorted.
   */
  openChat(chatId: string): { chat: ChatInfo; events: CoreEvent[]; status: ChatStatus; sorting: string[]; queued: QueuedMessage[] } {
    const info = this.store.getChat(chatId);
    if (!info) throw new Error(`Unknown chat ${chatId}`);
    const rt = this.chats.get(chatId) ?? this.runtime(info);
    const events = this.store.readEvents(chatId);
    this.sortOlderReplies(rt, events);
    const sorting = [...this.sortsInFlight.keys()].filter((key) => key.startsWith(`${chatId}:`)).map((key) => key.slice(chatId.length + 1));
    return { chat: rt.info, events, status: this.statusOf(rt), sorting, queued: rt.queue.map((q) => ({ ...q })) };
  }

  /**
   * Saves a chat that happened elsewhere (a Claude Code chat: src/import/), with its events at their
   * original times. Processors don't see them; the chat resumes its session on the next send.
   * `isAnnounced: false` keeps it off the screen until the chat list is read again (the one-time import of many chats).
   */
  addImportedChat(chat: Omit<ChatInfo, 'chatId' | 'kind' | 'agent'>, events: Array<NewEvent & { at: string }>, { isAnnounced = true } = {}): ChatInfo {
    const info: ChatInfo = { ...chat, chatId: randomUUID(), kind: 'chat', agent: this.adapters[0].id };
    // Events before the index entry: a chat cut off by a crash isn't listed (and its session is offered again).
    this.store.appendEvents(info.chatId, events.map(({ at, ...e }) => ({ ...e, seq: ++this.seq, at, chatId: info.chatId, sessionId: info.sessionId ?? null }) as CoreEvent));
    this.store.saveChat(info);
    if (isAnnounced) this.broadcast(info, { type: 'chat.updated', chat: { ...info } });
    return info;
  }

  /**
   * Adds turns a saved chat had elsewhere since (its Claude Code session went on in the terminal or the editor),
   * at their original times. Processors don't see them, and they aren't sorted until the chat is opened.
   * False, with nothing added, while the chat is working here: try again once it's free.
   * An agent session kept open here is closed, so the next send resumes the session with those turns in it.
   */
  appendImportedTurns(chatId: string, events: Array<NewEvent & { at: string }>): boolean {
    const rt = this.chats.get(chatId);
    const info = rt?.info ?? this.store.getChat(chatId);
    if (!info) return false;
    if (rt && (this.statusOf(rt) !== 'idle' || this.hasWorkUnderWay(chatId) || rt.pending.size || (rt.starting && !rt.session))) return false;
    if (!events.length) return true;
    if (rt?.session) {
      rt.session.close();
      this.dropSession(rt);
    }
    const stored = events.map(({ at, ...e }) => ({ ...e, seq: ++this.seq, at, chatId, sessionId: info.sessionId ?? null }) as CoreEvent);
    this.store.appendEvents(chatId, stored);
    const lastAt = stored.at(-1)!.at;
    const next = lastAt > info.updatedAt ? { ...info, updatedAt: lastAt } : info;
    if (rt) rt.info = next;
    this.store.saveChat(next);
    this.broadcast(next, { type: 'chat.updated', chat: { ...next } });
    this.broadcast(next, { type: 'chat.synced', turnIds: stored.flatMap((e) => (e.type === 'turn.start' ? [e.turnId] : [])) });
    return true;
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

  /**
   * Starts a turn with the user's message. While a main chat is busy (a turn is running, or the queue is about to
   * go out) the message is queued instead, and goes out with the others when the turn ends.
   */
  async send(chatId: string, text: string, attachments: string[] = [], options: SendOptions = {}): Promise<{ turnId: string } | { queuedId: string }> {
    const rt = this.mustGet(chatId);
    rt.sendsInFlight++;
    try {
      return await this.sendNow(rt, text, attachments, options);
    } finally {
      rt.sendsInFlight--;
    }
  }

  /**
   * Whether the chat has work under way: a turn, a message being sent or waiting for sorts, or the queue going out.
   * Between those, the chat may still show 'idle' for a moment (its agent starting), so ask this, not the status.
   */
  hasWorkUnderWay(chatId: string): boolean {
    const rt = this.chats.get(chatId);
    return !!rt && (!!rt.turn || !!rt.sendWait || rt.isSendingQueue || rt.sendsInFlight > 0);
  }

  private async sendNow(rt: ChatRuntime, text: string, attachments: string[], options: SendOptions): Promise<{ turnId: string } | { queuedId: string }> {
    const { chatId } = rt.info;
    if (this.isBusy(rt, options)) return this.enqueue(rt, text, attachments, options);
    // Messages still queued (their turn couldn't start) go first: this one joins them.
    if (rt.queue.length && rt.info.kind === 'chat' && !options.retryOf && !options.isFromQueue) {
      const queued = this.enqueue(rt, text, attachments, options);
      rt.isSendingQueue = true;
      void this.sendQueue(rt);
      return queued;
    }
    if (rt.info.kind === 'chat' && !options.retryOf) this.moveForLimits(rt);
    await this.ensureSession(rt);
    // Processed history is made of the sorter's items: an earlier reply still being sorted is waited for first.
    let hasWaited = false;
    if (rt.info.kind === 'chat' && rt.proxy && this.isProcessedHistoryOn()) {
      // Another message may have started waiting while the session got ready.
      if (this.isBusy(rt, options)) return this.enqueue(rt, text, attachments, options);
      hasWaited = await this.waitForSorts(rt);
    }
    if (!hasWaited || options.isFromQueue) return this.startTurn(rt, text, attachments, options, false);
    // The chat showed 'waiting': when no turn starts after all (an error, or the agent began one meanwhile), it shows
    // what it is doing instead. A queue flush does this itself (sendQueue).
    let isStarted = false;
    try {
      const result = await this.startTurn(rt, text, attachments, options, true);
      isStarted = 'turnId' in result;
      return result;
    } finally {
      if (!isStarted && this.chats.get(chatId) === rt) this.emitStatus(rt);
    }
  }

  /** `hasWaited`: the message waited for sorts, so if it has to queue now it goes before messages written after it. */
  private async startTurn(rt: ChatRuntime, text: string, attachments: string[], options: SendOptions, hasWaited: boolean): Promise<{ turnId: string } | { queuedId: string }> {
    // Side Ask and handoff context go in before the processors run, so redact-secrets also cleans the transcript.
    // A slash command must stay at the start of the message, so a handoff transcript waits for the next message.
    const handoff = rt.info.kind === 'chat' && !isSlashCommand(text) ? this.handoffText(rt, text, !!options.retryOf) : null;
    let sent = rt.info.kind === 'side' ? this.sideAskText(rt, text) : handoff?.text ?? text;
    for (const p of this.processors) {
      const r = await this.safe(rt, p, 'onPrompt', () => p.onPrompt?.(sent, this.ctx(rt, p)));
      if (typeof r === 'string') sent = r;
    }
    const images = attachments.filter(isPastedImage);
    const files = attachments.filter((a) => !isPastedImage(a));
    if (files.length) sent = `${sent}\n\nAttached files (read them as needed):\n${files.map((a) => `- ${a}`).join('\n')}`;
    if (images.length) sent = `${sent}\n\nPasted images (saved at these paths):\n${images.map((a) => `- ${a}`).join('\n')}`;
    // The session may have gone while this message waited (sorts, processors): start it again before the turn is set.
    if (!rt.session) await this.ensureSession(rt);
    // The agent may have started a turn of its own while this one was getting ready.
    if (this.isBusy(rt, options)) return this.enqueue(rt, text, attachments, options, hasWaited);
    if (!rt.session) throw new Error('The agent is not running. Send the message again.');
    options.onStart?.();
    const turnId = randomUUID();
    const history = rt.proxy ? new TurnRewriter(this.historyPlan(rt, sent, options.retryOf)) : undefined;
    rt.turn = {
      turnId, original: text, sent, attachments, events: [], exchanges: [], proxyUsage: emptyUsage(),
      ...(handoff ? { handoffUpTo: handoff.upTo } : {}), ...(history ? { history } : {}),
    };
    if (rt.info.title === NEW_CHAT_TITLE && rt.info.kind === 'chat') rt.info.title = titleFromPrompt(text) || (images.length ? 'Pasted image' : 'Attached files');
    this.touch(rt);
    this.emit(rt, {
      type: 'turn.start', turnId, text: sent, originalText: text, attachments,
      ...(handoff ? { handoff: { fromAgent: handoff.fromAgent, events: handoff.upTo - handoff.from } } : {}),
      ...(options.retryOf ? { retryOf: options.retryOf } : {}),
    });
    this.emit(rt, { type: 'status', state: 'running' });
    rt.session.send(sent, images);
    return { turnId };
  }

  /** Take a queued message back before it goes out. */
  cancelQueued(chatId: string, queuedId: string) {
    const rt = this.chats.get(chatId);
    if (!rt) return;
    rt.queue = rt.queue.filter((q) => q.queuedId !== queuedId);
    this.emitQueue(rt);
  }

  /** Side Ask answers one question at a time, and a retry never waits: only a main chat's own messages queue. */
  private isBusy(rt: ChatRuntime, options: SendOptions) {
    // A message waiting for earlier replies to be sorted (waitForSorts) counts as the chat's next turn.
    const isBusy = !!rt.turn || (rt.isSendingQueue && !options.isFromQueue) || !!rt.sendWait;
    if (isBusy && (rt.info.kind !== 'chat' || options.retryOf)) throw new Error(BUSY);
    return isBusy;
  }

  private enqueue(rt: ChatRuntime, text: string, attachments: string[], options: SendOptions, isFirst = false) {
    // The queue's own turn doesn't queue again (it would lose its place and its separate messages): it waits as it is.
    if (options.isFromQueue) throw new QueueDeferred();
    const queuedId = randomUUID();
    const message = { queuedId, text, attachments, at: new Date().toISOString() };
    if (isFirst) rt.queue.unshift(message); else rt.queue.push(message);
    this.emitQueue(rt);
    return { queuedId };
  }

  private emitQueue(rt: ChatRuntime) { this.emit(rt, { type: 'queue.updated', queued: rt.queue.map((q) => ({ ...q })) }); }

  /**
   * The queued messages, as one turn: the user wrote them while waiting, so they read as one message. They leave
   * the queue only when that turn starts; a message queued meanwhile waits for the next one.
   */
  private async sendQueue(rt: ChatRuntime) {
    const isOpen = () => this.chats.get(rt.info.chatId) === rt;
    try {
      for (;;) {
        const queued = [...rt.queue];
        // A turn the agent started meanwhile flushes the queue when it ends.
        if (!queued.length || rt.turn || !isOpen()) return;
        const onStart = () => {
          // What goes out is what's still queued: a message taken back while the turn got ready stays out of it.
          if (queued.some((q) => !rt.queue.includes(q))) throw new QueueChanged();
          rt.queue = rt.queue.filter((q) => !queued.includes(q));
          this.emitQueue(rt);
        };
        try {
          await this.send(rt.info.chatId, queued.map((q) => q.text).join('\n\n'), [...new Set(queued.flatMap((q) => q.attachments))], { isFromQueue: true, onStart });
          return;
        } catch (e) {
          if (!(e instanceof QueueChanged)) throw e;
        }
      }
    } catch (e) {
      // Stop while the queue waited for sorting (STOPPED_WAITING): the messages stay queued for the next send.
      if (!(e instanceof QueueDeferred) && !(e instanceof Error && e.message === STOPPED_WAITING) && isOpen()) {
        this.emit(rt, { type: 'error', message: `Your queued message couldn't be sent (${(e as Error).message}). It's still queued.`, where: 'queue' });
      }
    } finally {
      rt.isSendingQueue = false;
      // A closed or deleted chat gets no event: writing one would bring a deleted chat's folder back.
      if (!rt.turn && isOpen()) this.emitStatus(rt);
    }
  }

  /**
   * The agent went on working with no message from the user (Claude Code does when a background task it started
   * finishes). That work gets a turn of its own, so it shows as running, its reply is sorted, and messages sent
   * meanwhile queue instead of landing in the middle of it.
   */
  private beginAgentTurn(rt: ChatRuntime) {
    const turnId = randomUUID();
    rt.turn = { turnId, original: '', sent: AGENT_TURN_TEXT, attachments: [], events: [], exchanges: [], proxyUsage: emptyUsage(), startedBy: 'agent' };
    this.touch(rt);
    this.emit(rt, { type: 'turn.start', turnId, text: AGENT_TURN_TEXT, originalText: '', attachments: [], startedBy: 'agent' });
    this.emit(rt, { type: 'status', state: 'running' });
  }

  /**
   * Side Ask: an off-record, read-only question, answered by Antigravity when
   * it's registered. It gets the main chat's whole context: a transcript of it
   * (or, on the chat's own agent, a fork of its session), and with each later
   * question what the main chat added since. Nothing goes back into the chat.
   */
  async sideAsk(parentChatId: string, text: string, attachments: string[] = []) {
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
      const canFork = !!(isSameAgent && adapter.capabilities.fork && parent.info.sessionId);
      // A fork already holds the main chat up to now; later questions get only what the main chat adds after this.
      rt.sideIsFork = canFork;
      rt.sideContextSent = canFork ? this.store.readEvents(parentChatId).length : 0;
      await this.ensureSession(rt, canFork ? { resume: parent.info.sessionId, fork: true } : undefined);
    }
    await this.send(sideId, text, attachments);
    return { chatId: sideId };
  }

  /**
   * The slash commands the chat's agent offers, for the composer's menu. Starts the chat's agent if it isn't
   * running yet (no message is sent); an agent without commands offers none.
   */
  async commands(chatId: string): Promise<AgentCommand[]> {
    const rt = this.mustGet(chatId);
    await this.ensureSession(rt);
    return (await rt.session?.commands?.()) ?? [];
  }

  /** Clear the Side Ask thread for a chat; the next side question starts a fresh branch. */
  resetSideAsk(parentChatId: string) {
    const id = this.sideChatOf.get(parentChatId);
    if (id) { this.closeChat(id); this.sideChatOf.delete(parentChatId); }
  }

  /** Stops the running turn; with none, cancels the message waiting for sorts (waitForSorts). */
  async interrupt(chatId: string) {
    const rt = this.chats.get(chatId);
    // A turn the agent started while a message waits is what shows as running, so Stop ends that first.
    if (rt?.sendWait && !rt.turn) { rt.sendWait.abort(); return; }
    await rt?.session?.interrupt();
  }

  /**
   * Move a chat to another agent (the user picked one). The new agent gets the part of the chat it
   * hasn't seen with the next prompt; an agent the chat ran on before resumes its own session, model and mode.
   */
  setAgent(chatId: string, agent: string) {
    const rt = this.mustGet(chatId);
    if (rt.info.kind !== 'chat') throw new Error('Only a main chat can change agents.');
    if (agent === rt.info.agent) return { ...rt.info };
    if (rt.turn || this.hasWorkUnderWay(chatId)) throw new Error(BUSY);
    this.adapterById(agent);
    // The user's pick wins over a remembered limit: if it's still there, the next turn finds out.
    this.forgetLimit(agent);
    this.switchAgent(rt, agent, { reason: 'manual' });
    return { ...rt.info };
  }

  async setPermissionMode(chatId: string, mode: PermissionMode) {
    const rt = this.mustGet(chatId);
    const previous = rt.info.permissionMode;
    rt.info.permissionMode = mode;
    this.touch(rt);
    try { await rt.session?.setPermissionMode(mode); } catch (e) {
      // Refused (an organization's policy): the chat keeps its mode, or it would be stored as one it can't run in.
      if (rt.info.permissionMode === mode) { rt.info.permissionMode = previous; this.touch(rt); }
      throw e;
    }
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
    this.setPermissionMode(chatId, PLAN_APPROVED_MODE).then(
      () => request.resolve(response),
      (e) => {
        // The organization's policy refused the mode: the plan isn't approved, or Claude would carry on in plan mode.
        this.emit(rt, { type: 'error', message: (e as Error).message, where: 'engine' });
        request.resolve({ decision: 'deny', message: `The plan could not be approved: ${(e as Error).message}` });
      },
    );
  }

  /** Tokens processed history saved, per chat and in all, and what distilling used (src/core/savings.ts). */
  getSavings() {
    return this.savings.read();
  }

  getTokens(chatId: string) {
    const rt = this.mustGet(chatId);
    return { usage: { ...rt.sessionUsage }, costUsd: rt.sessionCost };
  }

  /** A chat nobody used: still titled NEW_CHAT_TITLE and no message ever sent. */
  isUnusedChat(chatId: string): boolean {
    const info = this.chats.get(chatId)?.info ?? this.store.getChat(chatId);
    return info?.title === NEW_CHAT_TITLE && !this.store.readEvents(chatId).some((e) => e.type === 'turn.start');
  }

  /** The agent asked the user something (a permission, a question card) and waits for the answer. */
  isWaitingForUser(chatId: string): boolean { return (this.chats.get(chatId)?.pending.size ?? 0) > 0; }

  /** Stop a chat's agent (it can be reopened and resumed later). */
  closeChat(chatId: string) {
    const rt = this.chats.get(chatId);
    if (!rt) return;
    rt.sendWait?.abort();
    for (const id of [...rt.pending.keys()]) this.respondPermission(chatId, id, 'deny', 'auto');
    rt.session?.close();
    void rt.proxy?.close();
    this.chats.delete(chatId);
    for (const key of [...this.ctxCache.keys()]) if (key.startsWith(`${chatId}:`)) this.ctxCache.delete(key);
    this.emit(rt, { type: 'status', state: 'closed' });
    const side = this.sideChatOf.get(chatId);
    if (side) { this.closeChat(side); this.sideChatOf.delete(chatId); }
  }

  deleteChat(chatId: string) {
    this.closeChat(chatId);
    this.abortSorts((key) => key.startsWith(`${chatId}:`));
    // Its Side Ask chats hold copies of its transcript, and nothing in the list can reach them.
    for (const side of this.store.listChats()) {
      if (side.kind === 'side' && side.parentChatId === chatId) { this.closeChat(side.chatId); this.store.deleteChat(side.chatId); }
    }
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
      info, session: null, proxy: null, turn: null, sessionUsage: emptyUsage(), sessionCost: 0, costOffset: 0, pending: new Map(), starting: null,
      sideContextSent: null, sideContextPending: null, sideIsFork: false, queue: [], isSendingQueue: false, sessionToken: null, sendWait: null, sendsInFlight: 0,
    };
    this.chats.set(info.chatId, rt);
    return rt;
  }

  /** A side question as the side agent should get it, with the main chat's context it hasn't seen yet. */
  private sideAskText(rt: ChatRuntime, question: string) {
    const alreadySent = rt.sideContextSent ?? 0;
    const events = this.store.readEvents(rt.info.parentChatId!);
    rt.sideContextPending = events.length; // counted as sent only once the turn succeeds
    const newEvents = events.slice(alreadySent);
    const saveFullTranscript = (transcript: string) => this.store.saveText(rt.info.chatId, `main-chat-${Date.now()}.md`, redactSecrets(transcript));
    if (rt.sideIsFork) {
      // The fork holds the main chat up to the branch point; it gets what the main chat added since, as an update.
      // The instruction travels with the prompt (system-prompt additions don't survive a fork).
      if (!transcriptEntries(newEvents).length) return `[${SIDE_ASK_PROMPT}]\n\n${question}`;
      return `[${SIDE_ASK_PROMPT}]\n\n${sideAskPrompt({ events: newEvents, question, isFollowUp: true, saveFullTranscript })}`;
    }
    return sideAskPrompt({ events: newEvents, question, isFollowUp: alreadySent > 0, saveFullTranscript });
  }

  private mustGet(chatId: string): ChatRuntime {
    const rt = this.chats.get(chatId);
    if (rt) return rt;
    const info = this.store.getChat(chatId);
    if (!info) throw new Error(`Unknown chat ${chatId}`);
    return this.runtime(info);
  }

  private adapterFor(info: ChatInfo) { return this.adapterById(info.agent); }

  private adapterById(id: string) {
    const a = this.adapters.find((x) => x.id === id);
    if (!a) throw new Error(`Agent "${id}" is not available`);
    return a;
  }

  private labelOf(agent: string) { return this.adapters.find((a) => a.id === agent)?.label ?? agent; }

  // ───────────────────────── agent switching and failover ─────────────────────────

  /**
   * Before a message: back to the chat's own agent once its limit has reset, or straight to the
   * failover agent when the chat's agent is known to be at its limit (no failed turn first).
   */
  private moveForLimits(rt: ChatRuntime) {
    const failover = this.settings.failover;
    const { failover: state } = rt.info;
    const now = Date.now();
    if (state && Date.parse(state.resetsAt ?? '') <= now && (failover?.switchBack?.() ?? true) && this.adapters.some((a) => a.id === state.from)) {
      this.forgetLimit(state.from);
      this.switchAgent(rt, state.from, { reason: 'limit_reset' });
      return;
    }
    const known = this.knownLimits[rt.info.agent];
    if (!known) return;
    if (Date.parse(known.resetsAt) <= now) return this.forgetLimit(rt.info.agent);
    if (this.failoverTarget(rt)) this.failOverNow(rt, known);
  }

  /** The agent a chat moves to when its own hits a limit, or undefined when it doesn't move. */
  private failoverTarget(rt: ChatRuntime): string | undefined {
    const failover = this.settings.failover;
    if (!failover || rt.info.kind !== 'chat' || failover.to === rt.info.agent) return undefined;
    if (!(failover.isEnabled?.() ?? true)) return undefined;
    if (!this.adapters.some((a) => a.id === failover.to)) {
      this.emit(rt, { type: 'error', message: `${this.labelOf(rt.info.agent)} hit its limit, and Weft couldn't switch to ${failover.to}: it isn't installed.`, where: 'failover' });
      return undefined;
    }
    return failover.to;
  }

  private failOverNow(rt: ChatRuntime, limit: { message: string; resetsAt?: string }, retryOf?: string) {
    const to = this.settings.failover!.to;
    const state: FailoverState = { from: rt.info.agent, at: new Date().toISOString(), message: limit.message, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) };
    this.switchAgent(rt, to, { reason: 'limit', failover: state, isRetrying: !!retryOf });
  }

  /** A turn ended at a limit: move the chat and send the cut-off request again on the new agent. */
  private async failOver(rt: ChatRuntime, t: Turn) {
    try {
      this.failOverNow(rt, t.limit!, t.turnId);
      await this.send(rt.info.chatId, t.original, t.attachments, { retryOf: t.turnId });
    } catch (e) {
      // Stopped while the retry waited for sorts: the user cancelled it, and the queue stays for them to take back.
      if ((e as Error).message === STOPPED_WAITING) return;
      this.emit(rt, { type: 'error', message: `Couldn't continue on ${this.labelOf(this.settings.failover!.to)}: ${(e as Error).message}`, where: 'failover' });
      // The queue waited for the retry; with no retry, it goes out now.
      if (rt.queue.length && !rt.turn && !rt.isSendingQueue) { rt.isSendingQueue = true; await this.sendQueue(rt); }
      else if (!rt.turn) this.emitStatus(rt);
    }
  }

  private rememberLimit(agent: string, limit: { message: string; resetsAt?: string }) {
    if (!limit.resetsAt) return; // without a reset time, the next turn finds out again
    this.knownLimits = { ...this.knownLimits, [agent]: { message: limit.message, resetsAt: limit.resetsAt } };
  }

  private forgetLimit(agent: string) {
    const { [agent]: _gone, ...rest } = this.knownLimits;
    if (_gone) this.knownLimits = rest;
  }

  /**
   * Close the chat's agent session and point the chat at `to`: its session there (if it ran there
   * before), its model and mode there, and the events it hasn't seen (sent with the next prompt).
   */
  private switchAgent(rt: ChatRuntime, to: string, opts: { reason: AgentSwitchReason; failover?: FailoverState; isRetrying?: boolean }) {
    const from = rt.info.agent;
    const seenEvents = this.store.readEvents(rt.info.chatId).length;
    const history = { ...rt.info.agentHistory };
    const back = history[to];
    // Each agent keeps the mode the chat had there; a new one starts at the chat's current mode. It may run lower.
    const requested = back?.permissionMode ?? rt.info.permissionMode;
    history[from] = { sessionId: rt.info.sessionId, model: rt.info.model, permissionMode: rt.info.permissionMode, seenEvents };
    delete history[to];
    for (const id of [...rt.pending.keys()]) this.respondPermission(rt.info.chatId, id, 'deny', 'auto');
    rt.session?.close();
    // Events the closed session still sends never start a turn (see isOwnWork).
    this.dropSession(rt);
    const permissionMode = this.settings.permissionModeFor?.(to, requested) ?? requested;
    const handoffFrom = back?.seenEvents ?? 0;
    rt.info = {
      ...rt.info, agent: to, sessionId: back?.sessionId, model: back?.model, permissionMode, agentHistory: history,
      handoffFrom: handoffFrom < seenEvents ? handoffFrom : undefined, failover: opts.failover,
    };
    if (!Object.keys(history).length) delete rt.info.agentHistory;
    this.emit(rt, {
      type: 'agent.switched', from, to, reason: opts.reason, permissionMode, isRetrying: !!opts.isRetrying,
      ...(opts.failover ? { message: opts.failover.message, ...(opts.failover.resetsAt ? { resetsAt: opts.failover.resetsAt } : {}) } : {}),
      ...(permissionMode !== requested ? { requestedPermissionMode: requested } : {}),
    });
    this.touch(rt);
  }

  /** The next prompt with the events its agent hasn't seen, or null when it has seen them all. */
  private handoffText(rt: ChatRuntime, prompt: string, isContinuing: boolean) {
    const from = rt.info.handoffFrom;
    if (from === undefined) return null;
    const events = this.store.readEvents(rt.info.chatId);
    if (from >= events.length) return null;
    const missed = events.slice(from);
    const fromAgent = [...missed].reverse().find((e): e is EventOf<'agent.switched'> => e.type === 'agent.switched')?.from;
    const isReturning = from > 0;
    const why = !isReturning ? (rt.info.failover ? LIMIT_WHY : 'the user switched agents')
      : missed.some((e) => e.type === 'agent.switched' && e.reason === 'limit_reset') ? 'your usage limit has reset' : 'the user switched agents';
    const text = handoffPrompt({
      events: missed, prompt, fromLabel: fromAgent ? this.labelOf(fromAgent) : 'another agent', why, isContinuing, isReturning,
      saveFullTranscript: (transcript) => this.store.saveText(rt.info.chatId, `handoff-${Date.now()}.md`, redactSecrets(transcript)),
    });
    return { text, from, upTo: events.length, fromAgent };
  }

  private ensureSession(rt: ChatRuntime, branch?: { resume?: string; fork?: boolean }): Promise<void> {
    if (rt.session) return Promise.resolve();
    if (rt.starting) return rt.starting;
    let starting!: Promise<void>;
    starting = (async () => {
      const adapter = this.adapterFor(rt.info);
      // The proxy also carries processed history and the cache TTL, so it runs when those are on even if traffic isn't recorded.
      if (adapter.capabilities.captureProxy && (this.settings.captureTraffic !== false || this.isProcessedHistoryOn() || this.cacheTtl() !== '5m')) {
        rt.proxy = await startCaptureProxy(
          this.settings.upstream ?? 'https://api.anthropic.com',
          (ex) => this.handleExchange(rt, ex),
          (body) => rt.turn?.history?.rewrite(body) ?? null,
        );
        // The chat was closed, or moved to another agent, while the proxy started: this start is no longer wanted.
        if (this.chats.get(rt.info.chatId) !== rt || rt.starting !== starting) {
          const stale = rt.proxy;
          rt.proxy = null;
          void stale?.close();
          throw new Error('The chat was closed or changed while its agent started.');
        }
      }
      const sessionToken = {};
      rt.sessionToken = sessionToken;
      rt.session = adapter.start(
        {
          cwd: rt.info.cwd, model: rt.info.model, effort: rt.info.effort, permissionMode: rt.info.permissionMode, readOnly: rt.info.kind === 'side',
          resume: branch?.resume ?? rt.info.sessionId, fork: branch?.fork,
          appendSystemPrompt: rt.info.kind === 'side' ? SIDE_ASK_PROMPT : undefined,
          env: { ...process.env, ...this.settings.extraEnv, CLAUDE_AGENT_SDK_CLIENT_APP: 'weft/0.2.0' },
          baseUrl: rt.proxy?.url, apiKey: this.settings.apiKey, executable: this.settings.claudeExecutable,
        },
        {
          emit: (e) => this.onAgentEvent(rt, e, rt.sessionToken === sessionToken),
          askPermission: (req) => this.askPermission(rt, req),
        },
      );
      // Still 'running' while queued messages go out: the chat's work hasn't ended.
      this.emitStatus(rt);
    })();
    rt.starting = starting;
    // A failed start must not stay: every later message would fail with it until the chat is closed.
    starting.catch(() => { if (rt.starting === starting) rt.starting = null; });
    return starting;
  }

  /**
   * The agent's process is gone: its turn ends as failed (so the chat isn't stuck running and the queue goes on), and
   * the next message starts the agent again, resuming the same session.
   */
  private onSessionDied(rt: ChatRuntime, message: string) {
    // Closed too, so an enterprise session record ends and a process that outlived its event stream is killed.
    const dead = rt.session;
    this.dropSession(rt);
    try { dead?.close(); } catch { /* it is gone already */ }
    if (rt.turn) this.onAgentEvent(rt, { type: 'turn.end', ok: false, resultText: message, usage: null, cumulativeCostUsd: null, durationMs: 0, numTurns: 0, raw: null });
  }

  /** Forgets the chat's agent process (gone, or closed by the caller): the next message starts one, resuming the session. */
  private dropSession(rt: ChatRuntime) {
    void rt.proxy?.close();
    rt.session = null;
    rt.sessionToken = null;
    rt.proxy = null;
    rt.starting = null;
    // A new process counts its cost from zero.
    rt.costOffset = rt.sessionCost;
  }

  /**
   * The main agent working (not a subagent reporting) in a main chat, on an agent that can carry on by itself.
   * The first streamed text counts, so the turn shows as running as soon as the agent starts; a limit counts, so it's
   * the turn's.
   */
  private isOwnWork(rt: ChatRuntime, e: AgentEvent) {
    if (rt.info.kind !== 'chat' || !this.adapterFor(rt.info).capabilities.continuesOnItsOwn) return false;
    if (e.type === 'agent.limit') return true;
    return (e.type === 'assistant.delta' || e.type === 'assistant.message' || e.type === 'tool.call') && !e.subagent;
  }

  private onAgentEvent(rt: ChatRuntime, e: AgentEvent, isCurrentSession = true) {
    if (e.type === 'session.started') {
      rt.info.sessionId = e.sessionId;
      this.touch(rt);
    }
    if (!rt.turn && isCurrentSession && this.isOwnWork(rt, e)) this.beginAgentTurn(rt);
    if (e.type === 'agent.limit') {
      if (rt.turn) rt.turn.limit = e;
      if (e.kind === 'usage') this.rememberLimit(rt.info.agent, e);
    }
    if (e.type !== 'turn.end') {
      this.emit(rt, e);
      if (e.type === 'error' && e.isFatal && isCurrentSession) this.onSessionDied(rt, e.message);
      return;
    }
    if (rt.sideContextPending !== null) {
      if (e.ok) rt.sideContextSent = rt.sideContextPending;
      rt.sideContextPending = null;
    }

    const t = rt.turn;
    // The agent has seen the transcript it was sent (a failed turn sends it again next time).
    if (t?.handoffUpTo !== undefined && e.ok && rt.info.handoffFrom !== undefined) {
      delete rt.info.handoffFrom;
      this.touch(rt);
    }
    const cost = e.cumulativeCostUsd != null ? rt.costOffset + e.cumulativeCostUsd : rt.sessionCost;
    const turnCost = Math.max(0, cost - rt.sessionCost);
    rt.sessionCost = cost;
    const usage = rt.proxy && t ? t.proxyUsage : e.usage ?? emptyUsage();
    if (!rt.proxy) rt.sessionUsage = addUsage(rt.sessionUsage, usage);
    const calls = (t?.events ?? []).filter((x): x is EventOf<'tool.call'> => x.type === 'tool.call');
    const files = filesFromToolCalls(calls, rt.info.cwd);
    const turnId = t?.turnId ?? randomUUID();
    const history = t?.history?.summary();
    this.emit(rt, {
      type: 'turn.end', turnId, ok: e.ok, resultText: e.resultText, usage, costUsd: turnCost, durationMs: e.durationMs, numTurns: e.numTurns, files, raw: e.raw,
      ...(history ? { history } : {}), ...(t?.saving ? { saving: t.saving } : {}),
    });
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
    // A reply cut off by a limit is only the error: nothing to sort, and the request goes again to the failover agent.
    const sorter = t?.limit ? undefined : this.sorterFor(rt, summary);
    const shown: StructuredReply = { turnId, ...(await this.quickStructure(rt, summary)), ...(sorter ? { isSorting: true } : {}) };
    this.emit(rt, { type: 'reply.structured', reply: shown });
    rt.turn = null;
    const isOpen = this.chats.get(rt.info.chatId) === rt;
    let isFlushing = false;
    // At a limit, the chat goes straight on to the failover agent, so it never shows as idle in between.
    // A turn the agent started itself has no message to retry.
    if (t?.limit && !t.startedBy && isOpen && this.failoverTarget(rt)) void this.failOver(rt, t);
    // Queued messages go out next, so the chat stays running (and new messages queue behind them). One flush at a
    // time: a turn that started and ended while another flush waits leaves the queue to it.
    else if (rt.queue.length && isOpen && !rt.isSendingQueue) rt.isSendingQueue = isFlushing = true;
    // A message still waiting for sorts (or a queue flush waiting) shows as waiting again, so Stop can cancel it.
    else if (!rt.isSendingQueue || rt.sendWait) this.emitStatus(rt);
    try {
      if (sorter) this.startSort(rt, sorter, summary, shown);
      // Main chats only; a reply cut off by a limit runs again on the failover agent, and that retry gets the entry.
      const processing = rt.info.kind === 'chat' && t && !t.limit ? this.startProcessing(rt, summary, !!sorter) : undefined;
      for (const p of this.processors) await this.safe(rt, p, 'onTurnEnd', () => p.onTurnEnd?.(summary, this.ctx(rt, p)));
      // After this turn's history entry is made, so the queued turn sends processed history rather than the raw one.
      await processing;
    } finally {
      // Whatever went wrong above, the queue goes out (or the chat goes idle): never stuck running.
      if (isFlushing) await this.sendQueue(rt);
    }
  }

  // ───────────────────────── processed history ─────────────────────────

  private isProcessedHistoryOn() { return this.settings.processedHistory?.() ?? true; }
  private cacheTtl(): CacheTtl { return this.settings.cacheTtl?.() ?? DEFAULT_CACHE_TTL; }

  private historyCutoffs() { return this.settings.historyCutoffs?.() ?? {}; }

  /** A turn running (or the queue about to start one), a message waiting for sorts, or idle. */
  private statusOf(rt: ChatRuntime): ChatStatus {
    if (rt.turn) return 'running';
    if (rt.sendWait) return 'waiting';
    return rt.isSendingQueue ? 'running' : 'idle';
  }

  private emitStatus(rt: ChatRuntime) { this.emit(rt, { type: 'status', state: this.statusOf(rt) }); }

  /**
   * A processor's `processTurn` hook makes the finished turn's entry, if one does. Otherwise a turn that won't be
   * sorted gets its entry now (its final reply), and a sorted one when its sort ends (sortReply).
   */
  private startProcessing(rt: ChatRuntime, summary: TurnSummary, isSorting: boolean): Promise<void> {
    const key = `${rt.info.chatId}:${summary.turnId}`;
    this.processing.add(key);
    return (async () => {
      try {
        let made: ProcessedTurnText | undefined;
        let by = '';
        for (const p of this.processors) {
          if (!p.processTurn) continue;
          const r = await this.safe(rt, p, 'processTurn', () => p.processTurn!(summary, this.ctx(rt, p)));
          if (r && typeof r.user === 'string' && typeof r.assistant === 'string') { made = r; by = p.name; break; }
        }
        // Deleted chats stay deleted: writing would recreate the folder.
        if (!this.store.getChat(rt.info.chatId)) return;
        if (made) this.store.appendProcessedTurn(rt.info.chatId, { turnId: summary.turnId, ...made, by, at: new Date().toISOString() });
        else if (!isSorting) this.saveEntry(rt, summary);
      } catch (e) {
        this.emit(rt, { type: 'error', message: `Processing the turn for history failed: ${(e as Error).message}`, where: 'processed-history' });
      } finally {
        this.processing.delete(key);
      }
    })();
  }

  /**
   * A turn's entry, from the reply shown for it: the sorted items that pass the cutoffs; the final reply when the
   * turn can't be sorted (no sorter would take it, or every try failed); null while it can still be sorted.
   */
  private entryFor(rt: ChatRuntime, summary: TurnSummary, reply?: StructuredReply): ProcessedTurn | null {
    const at = new Date().toISOString();
    if (reply?.isSorted) return { turnId: summary.turnId, ...sortedTurnText(summary, reply, this.historyCutoffs()), by: 'sorted', at };
    const isSortable = !!reply && (reply.sortAttempts ?? 0) < MAX_SORT_ATTEMPTS && !!this.sorterFor(rt, summary);
    return isSortable ? null : { turnId: summary.turnId, ...unsortedTurnText(summary), by: 'reply', at };
  }

  /** Writes the turn's entry when it can be made now and the turn has none (entries never change). */
  private saveEntry(rt: ChatRuntime, summary: TurnSummary, reply?: StructuredReply) {
    if (rt.info.kind !== 'chat' || !this.store.getChat(rt.info.chatId)) return;
    if (this.store.readProcessedHistory(rt.info.chatId).some((e) => e.turnId === summary.turnId && isCurrentEntry(e))) return;
    const entry = this.entryFor(rt, summary, reply);
    if (entry) this.store.appendProcessedTurn(rt.info.chatId, entry);
  }

  /**
   * Before a message goes, the earlier replies that can still be sorted are sorted: replies being sorted are waited
   * for, unsorted ones are queued (a failed one gets its second try). The chat shows 'waiting' meanwhile; stopping it
   * cancels the message. After HISTORY_SORT_WAIT_MS the message goes anyway (with the full history), and with more
   * than MAX_SORTS_TO_WAIT_FOR replies to sort it goes at once. Returns whether the chat showed 'waiting'.
   */
  private async waitForSorts(rt: ChatRuntime): Promise<boolean> {
    const events = this.store.readEvents(rt.info.chatId);
    if (this.sortableReplies(rt, events).length > MAX_SORTS_TO_WAIT_FOR) { this.sortOlderReplies(rt, events); return false; }
    const chatKey = `${rt.info.chatId}:`;
    const queuedHere = new Map<string, number>();
    const deadline = Date.now() + (this.settings.historySortWaitMs ?? HISTORY_SORT_WAIT_MS);
    const controller = new AbortController();
    const aborted = new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
    rt.sendWait = controller;
    let isWaiting = false;
    try {
      for (;;) {
        // Each reply is queued at most MAX_SORT_ATTEMPTS times here, so a sort that keeps being skipped can't loop.
        const queued = this.sortOlderReplies(rt, this.store.readEvents(rt.info.chatId), MAX_BACKFILL_PER_OPEN, (turnId) => (queuedHere.get(turnId) ?? 0) < MAX_SORT_ATTEMPTS);
        for (const q of queued) queuedHere.set(q.turnId, (queuedHere.get(q.turnId) ?? 0) + 1);
        const pending = [...this.sortResults].filter(([key]) => key.startsWith(chatKey)).map(([, outcome]) => outcome);
        const left = deadline - Date.now();
        if (!pending.length || left <= 0) return isWaiting;
        if (!isWaiting) { isWaiting = true; this.emit(rt, { type: 'status', state: 'waiting' }); }
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.allSettled(pending), aborted, new Promise<void>((resolve) => { timer = setTimeout(resolve, left); })]);
        clearTimeout(timer);
        if (controller.signal.aborted) {
          rt.sendWait = null;
          if (this.chats.get(rt.info.chatId) === rt) this.emitStatus(rt);
          throw new Error(STOPPED_WAITING);
        }
      }
    } finally {
      rt.sendWait = null;
    }
  }

  /** Replies of the chat that aren't sorted and would be: a sorter takes them and they failed fewer than MAX_SORT_ATTEMPTS times. */
  private sortableReplies(rt: ChatRuntime, events: CoreEvent[]) {
    return unsortedTurns(events).filter(({ summary, reply }) =>
      summary.turnId !== rt.turn?.turnId && (reply.sortAttempts ?? 0) < MAX_SORT_ATTEMPTS && !!this.sorterFor(rt, summary));
  }

  /**
   * What the turn about to start sends of the earlier ones: one entry per earlier turn (see processed-history.ts).
   * When an earlier turn has no entry yet and can still be sorted (its sort didn't finish in time, or was stopped),
   * the turn goes raw.
   */
  private historyPlan(rt: ChatRuntime, prompt: string, retryOf?: string): HistoryPlan {
    const ttl = this.cacheTtl();
    if (rt.info.kind !== 'chat') return { prompt, ttl, rawReason: 'Side Ask keeps its own history' };
    if (!this.isProcessedHistoryOn()) return { prompt, ttl, rawReason: 'processed history is off' };
    return { ...this.processedPlan(rt, prompt, ttl, retryOf), isTurnReplaced: true };
  }

  private processedPlan(rt: ChatRuntime, prompt: string, ttl: CacheTtl, retryOf?: string): HistoryPlan {
    const events = this.store.readEvents(rt.info.chatId);
    // A retry repeats the failed turn's request, so the failed turn isn't history.
    const turns = storedTurns(events).filter((t) => t.turnId !== retryOf);
    if (!turns.length) return { prompt, ttl, rawReason: 'no earlier turns' };
    const chatKey = `${rt.info.chatId}:`;
    if (turns.some((t) => this.processing.has(chatKey + t.turnId))) return { prompt, ttl, rawReason: 'the last turn was still being processed' };
    const replies = new Map<string, StructuredReply>();
    for (const e of events) if (e.type === 'reply.structured') replies.set(e.reply.turnId, e.reply);
    const byTurn = new Map(this.store.readProcessedHistory(rt.info.chatId).filter(isCurrentEntry).map((e) => [e.turnId, e]));
    const entries: ProcessedTurn[] = [];
    for (const t of turns) {
      const found = byTurn.get(t.turnId);
      if (found) { entries.push(found); continue; }
      const made = this.sortsInFlight.has(chatKey + t.turnId) ? null : this.entryFor(rt, t.summary, replies.get(t.turnId));
      if (!made) return { prompt, ttl, rawReason: 'an earlier reply wasn’t distilled yet' };
      this.store.appendProcessedTurn(rt.info.chatId, made);
      entries.push(made);
    }
    return { prompt, ttl, entries };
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
  private sortOlderReplies(rt: ChatRuntime, events: CoreEvent[], limit = MAX_BACKFILL_PER_OPEN, isWanted: (turnId: string) => boolean = () => true): QueuedSort[] {
    const chatKey = `${rt.info.chatId}:`;
    const alreadyQueued = [...this.sortsInFlight.keys()].filter((key) => key.startsWith(chatKey)).length;
    const room = Math.max(0, limit - alreadyQueued);
    const waiting = unsortedTurns(events).filter(({ summary, reply }) =>
      summary.turnId !== rt.turn?.turnId && !this.sortsInFlight.has(chatKey + summary.turnId) && (reply.sortAttempts ?? 0) < MAX_SORT_ATTEMPTS && isWanted(summary.turnId));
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
    const key = `${rt.info.chatId}:${shown.turnId}`;
    this.sortTasks.add(task);
    this.sortResults.set(key, task);
    void task.finally(() => {
      this.sortTasks.delete(task);
      if (this.sortResults.get(key) === task) this.sortResults.delete(key);
    });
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
    // The history entry, once the reply is sorted or can't be (a processor's own entry, still being made, goes first).
    if (!isStopped && !isSkipped && !this.processing.has(key)) this.saveEntry(rt, summary, reply);
    if (isStopped) return 'stopped';
    if (isSkipped) return 'skipped';
    return reply.isSorted ? 'sorted' : 'failed';
  }

  private handleExchange(rt: ChatRuntime, ex: ApiExchange) {
    // A late exchange of a closed or deleted chat: recording it would bring the deleted chat's files back.
    if (this.chats.get(rt.info.chatId) !== rt) return;
    const isRecorded = this.settings.captureTraffic !== false;
    if (isRecorded) this.store.logExchange(rt.info.chatId, ex);
    const countable = ex.usage && ex.path.startsWith('/v1/messages') && !ex.path.includes('count_tokens');
    if (countable) {
      rt.sessionUsage = addUsage(rt.sessionUsage, ex.usage!);
      if (rt.turn) { rt.turn.proxyUsage = addUsage(rt.turn.proxyUsage, ex.usage!); if (isRecorded) rt.turn.exchanges.push(ex); }
      const saving = exchangeSaving(ex);
      if (saving) {
        if (rt.turn) rt.turn.saving = addSavings(rt.turn.saving ?? emptySavings(), saving);
        this.addSaving(rt.info, saving);
      }
    }
    if (!isRecorded) {
      // Not recording: the proxy only counts tokens (and rewrites); nothing of the traffic is kept or shown.
      if (countable) this.emit(rt, { type: 'tokens.update', turn: rt.turn?.proxyUsage ?? ex.usage!, session: { ...rt.sessionUsage }, sessionCostUsd: rt.sessionCost });
      return;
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
      if (req.signal.aborted) { resolve({ decision: 'deny' }); return; }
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

  /** Adds to the chat's savings and tells the screen. A deleted chat (a late report) adds nothing. */
  private addSaving(info: ChatInfo, delta: Savings) {
    if (!this.store.getChat(info.chatId)) return;
    try {
      const { chat, total } = this.savings.add(info.chatId, delta);
      this.broadcast(info, { type: 'savings.update', chat, total });
    } catch (e) {
      console.warn(`Couldn't save the chat's token savings: ${(e as Error).message}`);
    }
  }

  /** To listeners only (the screen): not saved, not seen by processors. For chats that may have no runtime. */
  private broadcast(info: ChatInfo, e: NewEvent) {
    const ev = { ...e, seq: ++this.seq, at: new Date().toISOString(), chatId: info.chatId, sessionId: info.sessionId ?? null } as CoreEvent;
    for (const type of [ev.type, '*']) for (const fn of this.listeners.get(type) ?? []) {
      try { fn(ev); } catch (err) { console.error('listener error', err); }
    }
  }

  private emit(rt: ChatRuntime, e: NewEvent) {
    const ev = { ...e, seq: ++this.seq, at: new Date().toISOString(), chatId: rt.info.chatId, sessionId: rt.info.sessionId ?? null } as CoreEvent;
    if (ev.type !== 'chat.updated' && ev.type !== 'queue.updated') this.store.logEvent(ev);
    if (rt.turn && ev.type !== 'assistant.delta' && ev.type !== 'queue.updated') rt.turn.events.push(ev);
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
      const live = () => this.chats.get(rt.info.chatId) ?? rt;
      c = {
        // The chat may have been closed and opened again since this was made: always the runtime it has now.
        get chat() { return { ...live().info }; },
        outDir: this.store.processorDir(p.name),
        publish: (data) => this.emit(live(), { type: 'processor.output', processor: p.name, data }),
        sessionTokens: () => ({ usage: { ...live().sessionUsage }, costUsd: live().sessionCost }),
        reportSpend: (usage, costUsd) => this.addSaving(live().info, distillSaving(usage, costUsd)),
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
