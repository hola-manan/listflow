/**
 * PROCESSED HISTORY: what Claude gets of a chat's earlier turns.
 *
 * Claude Code keeps every earlier turn in full (each tool call, each file it
 * read, its narration) and sends all of it with every API call. With
 * processed history on, each finished turn is turned into one short entry
 * (the user's message, the final answer, a work log), appended to the chat's
 * processed history and never changed afterwards. The capture proxy then
 * swaps the earlier turns in each request for those entries.
 *
 * The rules that keep the prompt cache working, and the turn itself intact:
 *
 * - The swap is decided once, at the turn's first API call, and frozen: every
 *   later call of the same turn (the tool loop, retries) gets the very same
 *   processed prefix, and the turn's own messages pass through untouched.
 *   That keeps each call a cache hit on the one before, and keeps the turn's
 *   thinking blocks valid (Claude binds them to the conversation before them).
 * - Entries are append-only and serialized the same way every time, with a
 *   cache marker after the newest one, so the next turn's request starts with
 *   exactly the bytes this one cached and pays only for the new entry.
 * - Entries are plain text: no tool_use without its tool_result, ever.
 * - If anything doesn't line up (an earlier turn isn't processed yet, the
 *   turn's first message can't be found, or it holds a tool's result because
 *   it was sent while Claude was working), the turn goes out raw, as Claude
 *   Code built it. Raw is always correct, just bigger.
 */
import { createHash } from 'node:crypto';
import { redactSecrets } from './redact.js';
import type { TurnSummary } from './processor.js';
import type { CacheTtl, ContentBlock, CoreEvent, EventOf, HistoryUse, RewriteNote } from './types.js';

/** One finished turn, processed. Stored in the chat's processed-history.jsonl and never changed. */
export interface ProcessedTurn {
  turnId: string;
  /** What the user asked, as Claude should remember it. */
  user: string;
  /** What came of it: the answer and the work, as Claude should remember it. */
  assistant: string;
  /** Who processed it: 'default' or a processor's name. */
  by: string;
  at: string;
}

/** What a processor's `processTurn` hook returns. */
export interface ProcessedTurnText { user: string; assistant: string }

/** Said once, at the start of the processed history, so Claude knows the earlier turns are condensed. */
export const HISTORY_NOTE =
  '[Listflow: the earlier turns of this chat are condensed. Each shows what the user asked, then the final answer and a log of the work done. ' +
  'File contents and tool output are left out: read files again when you need them.]';

const MAX_DETAIL = 200;
const MAX_ERROR = 400;
/** Claude's limit on cache_control markers in one request. */
const MAX_CACHE_MARKERS = 4;

// ───────────────────────── processing a turn ─────────────────────────

/** The built-in processing: the user's message, the final answer, and a short log of what was done. Deterministic. */
export function processTurn(turn: TurnSummary): ProcessedTurnText {
  const start = turn.events.find((e): e is EventOf<'turn.start'> => e.type === 'turn.start');
  const end = turn.events.find((e): e is EventOf<'turn.end'> => e.type === 'turn.end');
  return { user: userText(turn, start), assistant: assistantText(turn, end) };
}

function userText(turn: TurnSummary, start?: EventOf<'turn.start'>): string {
  // A prompt that carried a transcript (Side Ask context, a handoff): only what the user wrote. The transcript's turns have entries of their own.
  if (start?.handoff) {
    const files = start.attachments.length ? `\n\nAttached files: ${start.attachments.join(', ')}` : '';
    return redactSecrets(start.originalText) + files;
  }
  return turn.prompt.sent || turn.prompt.original;
}

function assistantText(turn: TurnSummary, end?: EventOf<'turn.end'>): string {
  const parts: string[] = [];
  const failed = !!end && !end.ok;
  if (!end) parts.push('(This turn was cut off before it finished.)');
  if (failed) parts.push(`(This turn ended early: ${clip(end.resultText || 'stopped', MAX_ERROR)})`);
  // A failed turn's result is its error; what it did say is its last text.
  const answer = (failed ? turn.allText.at(-1) ?? '' : turn.finalText).trim();
  if (answer) parts.push(answer);
  const log = workLog(turn);
  if (log.length) parts.push(`Work log:\n${log.join('\n')}`);
  return parts.join('\n\n') || '(No reply.)';
}

/** One line per thing done, in order. Reads of the same file collapse into one line; tool output is left out except errors. */
function workLog(turn: TurnSummary): string[] {
  const calls = new Map<string, EventOf<'tool.call'>>();
  const lines: string[] = [];
  const reads: string[] = [];
  const answers = new Map<string, EventOf<'permission.resolved'>>();
  for (const e of turn.events) if (e.type === 'permission.resolved' && (e.answers || e.message)) answers.set(e.requestId, e);
  const requests = turn.events.filter((e): e is EventOf<'permission.request'> => e.type === 'permission.request');
  for (const e of turn.events) {
    if (e.type === 'tool.call' && !e.subagent) {
      calls.set(e.toolUseId, e);
      const line = describeCall(e.name, (e.input ?? {}) as Record<string, any>, reads);
      if (line) lines.push(line);
    } else if (e.type === 'tool.result' && !e.subagent && e.isError) {
      const call = calls.get(e.toolUseId);
      lines.push(`- ${call?.name ?? 'Tool'} failed: ${clip(resultText(e.content), MAX_ERROR)}`);
    } else if (e.type === 'permission.resolved') {
      const req = requests.find((r) => r.requestId === e.requestId);
      if (!req) continue;
      if (req.toolName === 'AskUserQuestion' && e.answers) {
        lines.push(`- The user answered: ${Object.entries(e.answers).map(([q, a]) => `${clip(q, MAX_DETAIL)} → ${clip(a, MAX_DETAIL)}`).join('; ')}`);
      } else if (req.toolName === 'ExitPlanMode') {
        lines.push(e.decision === 'deny' ? `- The user sent the plan back${e.message ? `: ${clip(e.message, MAX_ERROR)}` : ''}` : '- The user approved the plan');
      } else if (e.decision === 'deny' && e.by === 'ui') {
        lines.push(`- The user refused ${req.toolName}${e.message ? `: ${clip(e.message, MAX_DETAIL)}` : ''}`);
      }
    }
  }
  if (reads.length) lines.unshift(`- Read ${reads.join(', ')}`);
  return lines;
}

function describeCall(name: string, i: Record<string, any>, reads: string[]): string | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (name) {
    case 'Read': {
      const f = str(i.file_path);
      if (f && !reads.includes(f)) reads.push(f);
      return null;
    }
    case 'Write': return `- Wrote ${str(i.file_path)} (${plural(lineCount(i.content), 'line')})`;
    case 'Edit': return `- Edited ${str(i.file_path)}`;
    case 'MultiEdit': return `- Edited ${str(i.file_path)} (${Array.isArray(i.edits) ? i.edits.length : 0} changes)`;
    case 'NotebookEdit': return `- Edited ${str(i.notebook_path)}`;
    case 'Bash': return `- Ran \`${clip(str(i.command), MAX_DETAIL)}\``;
    case 'Glob': return `- Looked for files matching ${clip(str(i.pattern), MAX_DETAIL)}`;
    case 'Grep': return `- Searched for ${clip(str(i.pattern), MAX_DETAIL)}${i.path ? ` in ${str(i.path)}` : ''}`;
    case 'WebFetch': return `- Fetched ${clip(str(i.url), MAX_DETAIL)}`;
    case 'WebSearch': return `- Searched the web for ${clip(str(i.query), MAX_DETAIL)}`;
    case 'Task': case 'Agent': return `- Ran a subagent: ${clip(str(i.description) || str(i.prompt), MAX_DETAIL)}`;
    case 'TodoWrite': case 'AskUserQuestion': case 'ExitPlanMode': return null; // the answers are logged from the user's reply
    default: return `- Used ${name} ${clip(JSON.stringify(i), MAX_DETAIL)}`;
  }
}

const lineCount = (s: unknown) => (typeof s === 'string' && s.length ? s.split('\n').length : 0);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
function clip(s: string, max: number) {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b: ContentBlock) => (b.type === 'text' ? String(b.text) : `[${b.type}]`)).join(' ');
  return JSON.stringify(content);
}

// ───────────────────────── which turns the history covers ─────────────────────────

/** A finished turn of the chat, rebuilt from its stored events (a turn the app lost mid-way counts as finished). */
export interface StoredTurn { turnId: string; summary: TurnSummary }

/**
 * The chat's turns, oldest first, as Claude should remember them: a turn that failed at a limit and ran again
 * on another agent (`retryOf`) is left out, since its retry holds the same request.
 */
export function storedTurns(events: CoreEvent[]): StoredTurn[] {
  const retried = new Set(events.flatMap((e) => (e.type === 'turn.start' && e.retryOf ? [e.retryOf] : [])));
  const turns: StoredTurn[] = [];
  let current: { start: EventOf<'turn.start'>; events: CoreEvent[] } | null = null;
  const close = (end?: EventOf<'turn.end'>) => {
    if (!current) return;
    if (!retried.has(current.start.turnId)) turns.push({ turnId: current.start.turnId, summary: summaryOf(current.start, current.events, end) });
    current = null;
  };
  for (const e of events) {
    if (e.type === 'assistant.delta') continue;
    if (e.type === 'turn.start') { close(); current = { start: e, events: [e] }; continue; }
    if (!current) continue;
    current.events.push(e);
    if (e.type === 'turn.end' && e.turnId === current.start.turnId) close(e);
  }
  close();
  return turns;
}

export function summaryOf(start: EventOf<'turn.start'>, events: CoreEvent[], end?: EventOf<'turn.end'>): TurnSummary {
  const allText = events.flatMap((e) => (e.type === 'assistant.message' && !e.subagent ? e.content.filter((b) => b.type === 'text').map((b) => String(b.text)) : []));
  return {
    turnId: start.turnId,
    prompt: { original: start.originalText ?? start.text, sent: start.text },
    finalText: end?.resultText || allText.at(-1) || '',
    allText,
    events,
    exchanges: [],
    files: end?.files ?? [],
    usage: end?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: end?.costUsd ?? 0,
  };
}

// ───────────────────────── rewriting requests ─────────────────────────

type Json = Record<string, any>;
type Message = { role: string; content: string | Json[] };

export interface HistoryPlan {
  /** Processed entries for every earlier turn, oldest first. Empty or missing: the turn goes out raw. */
  entries?: ProcessedTurn[];
  /** Why there is no plan (processed history off, an earlier turn still being processed…). */
  rawReason?: string;
  /** The prompt as sent: how the turn's first message is recognised. */
  prompt: string;
  ttl: CacheTtl;
}

interface Frozen {
  history: 'processed' | 'raw';
  reason?: string;
  /** Recognises the main agent's later calls (subagents, compaction and titles have other system prompts). */
  systemKey: string;
  /** The turn's first message, normalised, and where it sat at the first call. */
  opening: string;
  openingIndex: number;
  prefix: Message[];
  entries: number;
}

/**
 * Rewrites the API requests of one turn. Created when the turn starts, with the processed history as it
 * stood then; nothing that happens during the turn (a new entry, a settings change) changes what it sends.
 */
export class TurnRewriter {
  private frozen: Frozen | null = null;
  private calls = { processed: 0, raw: 0 };
  private lastReason?: string;

  constructor(private plan: HistoryPlan) {}

  /** The new body for a request, or null to forward it byte for byte. */
  rewrite(body: unknown): { body: Json; note: RewriteNote } | null {
    if (!isMessagesRequest(body)) return null;
    const messages = body.messages as Message[];
    const systemKey = keyOf(body.system);
    if (!this.frozen) {
      // The turn's first main-agent call: it has tools and ends with the user's prompt (on a chat's first turn,
      // Claude Code puts its environment message after it).
      const at = promptIndex(messages);
      if (!Array.isArray(body.tools) || !body.tools.length || at < 0 || !holdsPrompt(messages[at], this.plan.prompt)) return null;
      this.frozen = this.freeze(messages, at, systemKey);
    } else if (systemKey !== this.frozen.systemKey) {
      return null;
    }
    const f = this.frozen;
    const bytesIn = Buffer.byteLength(JSON.stringify(body));
    let out = body;
    let history: RewriteNote['history'] = 'raw';
    let reason = f.reason;
    if (f.history === 'processed') {
      const at = findOpening(messages, f.opening, f.openingIndex);
      if (at < 0) reason = 'the turn’s first message wasn’t found in this call';
      else {
        out = { ...body, messages: [...f.prefix.map(cloneMessage), ...messages.slice(at)] };
        history = 'processed';
        reason = undefined;
      }
    }
    out = applyCacheTtl(out === body ? structuredClone(body) : out, this.plan.ttl, history === 'processed' ? f.prefix.length - 1 : -1);
    this.calls[history]++;
    if (reason) this.lastReason = reason;
    return {
      body: out,
      note: {
        history, ...(reason ? { reason } : {}), messagesIn: messages.length, messagesSent: out.messages.length,
        bytesIn, bytesSent: Buffer.byteLength(JSON.stringify(out)), ttl: this.plan.ttl,
      },
    };
  }

  /** How the turn went out, for its turn.end event. Undefined when no main-agent call went through the proxy. */
  summary(): HistoryUse | undefined {
    if (!this.frozen) return undefined;
    const reason = this.calls.raw ? this.lastReason ?? this.frozen.reason : undefined;
    return {
      mode: this.calls.processed && !this.calls.raw ? 'processed' : this.calls.processed ? 'mixed' : 'raw',
      entries: this.frozen.history === 'processed' ? this.frozen.entries : 0,
      calls: this.calls.processed + this.calls.raw,
      ...(reason ? { reason } : {}),
    };
  }

  private freeze(messages: Message[], openingIndex: number, systemKey: string): Frozen {
    const base = { systemKey, opening: normalise(messages[openingIndex]), openingIndex, prefix: [], entries: 0 };
    const entries = this.plan.entries ?? [];
    if (!entries.length) return { ...base, history: 'raw', reason: this.plan.rawReason ?? 'no earlier turns' };
    // Claude Code started this session without the chat's history (a fresh session); don't add history it never had.
    if (openingIndex === 0) return { ...base, history: 'raw', reason: 'Claude’s session has no earlier messages' };
    // A message sent while Claude was working arrives in the same message as the running tool's result. Cutting
    // there would leave the result without its call (the prefix ends in plain text), and the API refuses that.
    if (blocksOf(messages[openingIndex]).some((b) => b.type === 'tool_result')) {
      return { ...base, history: 'raw', reason: 'the message was sent while Claude was working, next to a tool’s result' };
    }
    return { ...base, history: 'processed', prefix: historyMessages(entries, preamble(messages, openingIndex)), entries: entries.length };
  }
}

/**
 * What Claude Code puts at the start of a conversation and must survive the swap: the <system-reminder>
 * blocks that open the first user message (CLAUDE.md, instructions) and the system messages right after it
 * (the environment: folder, platform, git).
 */
function preamble(messages: Message[], end: number): { reminders: Json[]; system: Message[] } {
  const first = messages[0];
  const reminders: Json[] = [];
  if (first?.role === 'user' && Array.isArray(first.content)) {
    for (const b of first.content) {
      if (b.type !== 'text' || !String(b.text).trimStart().startsWith('<system-reminder>')) break;
      reminders.push(stripCache(b));
    }
  }
  const system: Message[] = [];
  for (let i = 1; i < end && messages[i].role === 'system'; i++) system.push(stripMessageCache(messages[i]));
  return { reminders, system };
}

/** The processed history as messages: one user/assistant pair per turn, always built the same way. */
export function historyMessages(entries: ProcessedTurn[], pre: { reminders: Json[]; system: Message[] } = { reminders: [], system: [] }): Message[] {
  const out: Message[] = [];
  entries.forEach((e, i) => {
    const user: Json[] = i === 0 ? [...pre.reminders, { type: 'text', text: HISTORY_NOTE }] : [];
    user.push({ type: 'text', text: e.user || '(empty message)' });
    out.push({ role: 'user', content: user });
    if (i === 0) out.push(...pre.system);
    out.push({ role: 'assistant', content: [{ type: 'text', text: e.assistant || '(No reply.)' }] });
  });
  return out;
}

/**
 * Cache markers: every marker gets the chosen TTL (a 1-hour entry may not follow a 5-minute one), one more
 * goes after the processed history (index `historyEnd`), and the total stays within Claude's limit of 4.
 */
export function applyCacheTtl(body: Json, ttl: CacheTtl, historyEnd = -1): Json {
  const markers = cacheMarkers(body);
  if (historyEnd >= 0) {
    const msg = body.messages[historyEnd] as Message;
    const blocks = msg.content as Json[];
    const mine = { type: 'ephemeral' } as Json;
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: mine };
    // Drop the oldest markers in the turn's own messages first (never the newest one), then the system prompt's.
    const extra = markers.length + 1 - MAX_CACHE_MARKERS;
    if (extra > 0) {
      const inMessages = markers.filter((m) => m.where === 'messages').slice(0, -1);
      const elsewhere = markers.filter((m) => m.where !== 'messages');
      for (const m of [...inMessages, ...elsewhere].slice(0, extra)) delete m.holder.cache_control;
    }
    markers.push({ holder: blocks[blocks.length - 1], where: 'history' });
  }
  const all = cacheMarkers(body);
  if (ttl === '1h') for (const m of all) m.holder.cache_control = { ...m.holder.cache_control, ttl: '1h' };
  else if (historyEnd >= 0) {
    // 5 minutes: Claude Code's own markers stay as they are; ours matches any 1-hour marker after it.
    const mine = all.findIndex((m) => m.where === 'messages' && m.holder === lastBlock(body.messages[historyEnd]));
    if (all.slice(mine + 1).some((m) => m.holder.cache_control?.ttl === '1h')) all[mine].holder.cache_control = { ...all[mine].holder.cache_control, ttl: '1h' };
  }
  return body;
}

function cacheMarkers(body: Json): { holder: Json; where: 'top' | 'tools' | 'system' | 'messages' | 'history' }[] {
  const found: { holder: Json; where: 'top' | 'tools' | 'system' | 'messages' }[] = [];
  if (body.cache_control) found.push({ holder: body, where: 'top' });
  for (const t of Array.isArray(body.tools) ? body.tools : []) if (t?.cache_control) found.push({ holder: t, where: 'tools' });
  for (const b of Array.isArray(body.system) ? body.system : []) if (b?.cache_control) found.push({ holder: b, where: 'system' });
  for (const m of body.messages ?? []) for (const b of Array.isArray(m.content) ? m.content : []) if (b?.cache_control) found.push({ holder: b, where: 'messages' });
  return found;
}

const lastBlock = (m: Message) => (Array.isArray(m.content) ? m.content[m.content.length - 1] : undefined);

function isMessagesRequest(body: unknown): body is Json {
  return !!body && typeof body === 'object' && Array.isArray((body as Json).messages) && (body as Json).messages.length > 0;
}

function keyOf(v: unknown) {
  return createHash('sha256').update(JSON.stringify(stripDeep(v) ?? null)).digest('hex');
}

/** A message as text for comparing: string content as one text block, cache markers removed. */
function normalise(m: Message): string {
  return JSON.stringify({ role: m.role, content: blocksOf(m).map(stripCache) });
}
const blocksOf = (m: Message): Json[] => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content);

/** The last user message, when only system messages follow it; -1 otherwise. */
function promptIndex(messages: Message[]): number {
  let i = messages.length - 1;
  while (i >= 0 && messages[i].role === 'system') i--;
  return i >= 0 && messages[i].role === 'user' ? i : -1;
}

function holdsPrompt(m: Message, prompt: string) {
  const want = prompt.trim();
  return !!want && blocksOf(m).some((b) => b.type === 'text' && typeof b.text === 'string' && b.text.includes(want));
}

/** Where the turn's first message is in a later call: where it was, or (if Claude Code moved things) the last place it appears. */
function findOpening(messages: Message[], opening: string, was: number): number {
  if (was < messages.length && normalise(messages[was]) === opening) return was;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user' && normalise(messages[i]) === opening) return i;
  return -1;
}

function stripCache(b: Json): Json {
  if (!b || typeof b !== 'object' || !('cache_control' in b)) return b;
  const { cache_control: _c, ...rest } = b;
  return rest;
}
function stripMessageCache(m: Message): Message {
  return typeof m.content === 'string' ? { ...m } : { ...m, content: m.content.map(stripCache) };
}
function stripDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripDeep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'cache_control').map(([k, x]) => [k, stripDeep(x)]));
  return v;
}
const cloneMessage = (m: Message): Message => structuredClone(m);
