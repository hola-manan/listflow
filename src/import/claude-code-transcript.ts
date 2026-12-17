/**
 * Reads one Claude Code chat file (`~/.claude/projects/<folder>/<sessionId>.jsonl`)
 * into the events a Weft chat stores (docs/spec.md, section 3). Each prompt
 * you typed (including ones typed while Claude was working) or slash command
 * you ran starts a turn; system messages, command output, compaction summaries,
 * Claude Code's own notices (limits, API errors) and subagent work are left out,
 * and Claude's work after a background-task notice is a turn of its own, started by Claude (as in a Weft chat),
 * unless the notice came while Claude was still working on a turn: then it joins that turn.
 */
import { randomUUID } from 'node:crypto';
import { AGENT_TURN_TEXT, defaultStructure, filesFromToolCalls, titleFromPrompt, emptyUsage, type ContentBlock, type NewEvent } from '../core/index.js';

/** An event to store, with the time it happened in the Claude Code chat. */
export type DatedEvent = NewEvent & { at: string };

export interface ImportedChat {
  sessionId: string;
  cwd: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  events: DatedEvent[];
  turnCount: number;
}

/** Lines of a Claude Code chat file, as far as the import uses them. */
interface Entry {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  promptSource?: string;
  timestamp?: string;
  cwd?: string;
  sessionId?: string;
  aiTitle?: string;
  customTitle?: string;
  isApiErrorMessage?: boolean;
  subtype?: string;
  message?: { id?: string; model?: string; content?: string | ContentBlock[]; stop_reason?: string | null };
  /** `type: 'attachment'`: a prompt typed while Claude was working is a `queued_command` in `commandMode: 'prompt'`. */
  attachment?: { type?: string; commandMode?: string; prompt?: string | ContentBlock[] };
}

interface Turn {
  turnId: string;
  prompt: string;
  startedAt: string;
  endedAt: string;
  events: DatedEvent[];
  texts: string[];
  calls: { name: string; input: unknown }[];
  /** Tool calls still waiting for their result. */
  pendingTools: Set<string>;
  /** Claude's last word in the turn was its answer (text, nothing after it), or Claude Code noted the turn's end. */
  looksDone: boolean;
}

/**
 * Whether to leave out the chat's last turn, as Claude may still be working on it (the file is being written to):
 * 'always'; 'if-open', only if it doesn't look finished (a tool call without its result, or no answer after the last
 * step); 'if-tool-pending', only while a tool call has no result (a long build or test run can be quiet for a long
 * time); or 'never'. A turn left out comes in once it's finished; taken in unfinished, the rest of it would be missed.
 */
export type HoldLastTurn = 'always' | 'if-open' | 'if-tool-pending' | 'never';

/** Typed in Claude Code but not a request to Claude: command output, interruption markers. */
const NOT_A_PROMPT = /^(<local-command-|<bash-|\[Request interrupted)/;
/** Claude Code's own messages in Claude's place ("You've hit your limit", "No response requested."). */
const SYNTHETIC_MODEL = '<synthetic>';

/** Null when the file has no session, or no prompt that Claude answered. */
export function readTranscript(text: string): ImportedChat | null {
  return readTranscriptSoFar(text, 'never').chat;
}

/**
 * Like readTranscript, for a chat that may still be going on. `isHolding`: its last turn was left out
 * (see HoldLastTurn), so the file is worth reading again once that turn is finished.
 */
export function readTranscriptSoFar(text: string, hold: HoldLastTurn, options: { sessionId?: string } = {}): { chat: ImportedChat | null; isHolding: boolean } {
  // A line that isn't a JSON object (null, a number) is skipped like a broken one: it must not drop the whole chat.
  const entries = text.split('\n').filter(Boolean).flatMap((line) => {
    try { const v = JSON.parse(line); return v && typeof v === 'object' && !Array.isArray(v) ? [v as Entry] : []; } catch { return []; }
  });
  // The file's name is its session: a forked chat's file starts with entries copied from the chat it came from.
  const sessionId = options.sessionId ?? entries.find((e) => e.sessionId)?.sessionId;
  const cwd = entries.find((e) => e.cwd)?.cwd;
  if (!sessionId || !cwd) return { chat: null, isHolding: false };
  const all = allTurns(entries);
  const last = all.at(-1);
  const isHolding = !!last && isHeld(last, hold);
  const turns = (isHolding ? all.slice(0, -1) : all).filter((t) => t.texts.length > 0).map((t) => finished(t, cwd));
  return { chat: turns.length ? chatOf(entries, sessionId, cwd, turns) : null, isHolding };
}

function isHeld(turn: Turn, hold: HoldLastTurn) {
  const isToolPending = turn.pendingTools.size > 0;
  if (hold === 'always') return true;
  if (hold === 'if-open') return isToolPending || !turn.looksDone;
  return hold === 'if-tool-pending' && isToolPending;
}

function chatOf(entries: Entry[], sessionId: string, cwd: string, turns: Turn[]): ImportedChat {
  // A title you set (/rename) wins over Claude Code's own.
  const customTitle = entries.filter((e) => e.type === 'custom-title' && e.customTitle).at(-1)?.customTitle;
  const aiTitle = entries.filter((e) => e.type === 'ai-title' && e.aiTitle).at(-1)?.aiTitle;
  return {
    sessionId,
    cwd,
    title: titleFromPrompt(customTitle ?? aiTitle ?? turns[0].prompt),
    createdAt: turns[0].startedAt,
    updatedAt: turns.at(-1)!.endedAt,
    events: turns.flatMap((t) => t.events),
    turnCount: turns.length,
  };
}

/**
 * The prompt a user entry starts a turn with, or null. Slash commands become
 * `/name args`; IDE context tags around a typed prompt are dropped.
 */
export function promptOf(entry: Entry): string | null {
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary || entry.promptSource === 'system') return null;
  const queued = entry.type === 'attachment' && entry.attachment?.type === 'queued_command' && entry.attachment.commandMode === 'prompt';
  if (entry.type !== 'user' && !queued) return null;
  const text = textOf(queued ? entry.attachment?.prompt : entry.message?.content);
  if (!text.trim() || NOT_A_PROMPT.test(text) || text.startsWith('<task-notification')) return null;
  const command = text.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1].trim();
  if (command) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? '';
    return `${command.startsWith('/') ? command : `/${command}`} ${args}`.trim();
  }
  const typed = text.replace(/<(ide_[a-z_]+|command-message)>[\s\S]*?<\/\1>/g, '').trim();
  return typed || null;
}

const textOf = (content: string | ContentBlock[] | undefined) =>
  typeof content === 'string' ? content : (Array.isArray(content) ? content : []).filter((b) => b?.type === 'text').map((b) => String(b.text)).join('\n');

const isBlock = (b: unknown): b is ContentBlock => !!b && typeof b === 'object';

/** Every turn, answered or not, unfinished. */
function allTurns(entries: Entry[]): Turn[] {
  const turns: Turn[] = [];
  let turn: Turn | null = null;
  let message: { id: string; event: DatedEvent & { type: 'assistant.message' } } | null = null;
  for (const entry of entries) {
    const at: string = entry.timestamp ?? turn?.endedAt ?? new Date(0).toISOString();
    const prompt = promptOf(entry);
    const isAgentCarryingOn = prompt === null && !!turn && isTaskNotification(entry) && turn.looksDone && turn.pendingTools.size === 0;
    if (prompt !== null || isAgentCarryingOn) {
      turn = prompt !== null ? newTurn(prompt, at) : newAgentTurn(at);
      turns.push(turn);
      message = null;
      continue;
    }
    if (!turn || entry.isSidechain) continue;
    if (entry.type === 'assistant' && !isClaudeCodeNotice(entry)) message = addAssistant(turn, entry, at, message);
    else if (entry.type === 'user') addToolResults(turn, entry, at);
    else if (entry.type === 'system' && entry.subtype === 'turn_duration') turn.looksDone = turn.pendingTools.size === 0;
  }
  return turns;
}

/** Claude Code telling Claude that a background task it started has finished. */
const isTaskNotification = (entry: Entry) =>
  entry.type === 'user' && !entry.isSidechain && textOf(entry.message?.content).startsWith('<task-notification');

const isClaudeCodeNotice = (entry: Entry) => entry.isApiErrorMessage === true || entry.message?.model === SYNTHETIC_MODEL;

function newTurn(prompt: string, at: string): Turn {
  const turnId = randomUUID();
  return { ...emptyTurn(turnId, prompt, at), events: [{ type: 'turn.start', turnId, text: prompt, originalText: prompt, attachments: [], at }] };
}

/** A turn Claude started by itself, stored the way a live one is. */
function newAgentTurn(at: string): Turn {
  const turnId = randomUUID();
  return { ...emptyTurn(turnId, AGENT_TURN_TEXT, at), events: [{ type: 'turn.start', turnId, text: AGENT_TURN_TEXT, originalText: '', attachments: [], startedBy: 'agent', at }] };
}

function emptyTurn(turnId: string, prompt: string, at: string): Turn {
  return { turnId, prompt, startedAt: at, endedAt: at, texts: [], calls: [], pendingTools: new Set(), looksDone: false, events: [] };
}

/** Claude Code writes one entry per content block; blocks of one API message become one assistant.message. */
function addAssistant(turn: Turn, entry: Entry, at: string, previous: { id: string; event: DatedEvent & { type: 'assistant.message' } } | null) {
  const blocks = (Array.isArray(entry.message?.content) ? entry.message.content : []).filter(isBlock);
  const id = entry.message?.id ?? randomUUID();
  let current = previous?.id === id ? previous : null;
  if (!current) {
    const event = { type: 'assistant.message' as const, messageId: id, model: entry.message?.model ?? '', content: [] as ContentBlock[], usage: null, subagent: false, raw: null, at };
    turn.events.push(event);
    current = { id, event };
  }
  for (const block of blocks) {
    current.event.content.push(block);
    if (block.type === 'text' && String(block.text).trim()) { turn.texts.push(String(block.text)); turn.looksDone = true; }
    else if (block.type !== 'text') turn.looksDone = false; // thinking or a tool call: more is coming
    if (block.type === 'tool_use') {
      turn.pendingTools.add(String(block.id));
      turn.calls.push({ name: String(block.name), input: block.input });
      turn.events.push({ type: 'tool.call', toolUseId: String(block.id), name: String(block.name), input: block.input, subagent: false, at });
    }
  }
  if (entry.message?.stop_reason === 'tool_use') turn.looksDone = false;
  turn.endedAt = at;
  return current;
}

function addToolResults(turn: Turn, entry: Entry, at: string) {
  const blocks = (Array.isArray(entry.message?.content) ? entry.message.content : []).filter(isBlock);
  for (const block of blocks) {
    if (block.type !== 'tool_result') continue;
    turn.pendingTools.delete(String(block.tool_use_id));
    turn.looksDone = false; // Claude answers the result next
    turn.events.push({ type: 'tool.result', toolUseId: String(block.tool_use_id), content: block.content, isError: block.is_error === true, subagent: false, at });
    turn.endedAt = at;
  }
}

/** Ends the turn the way a live one ends: its result, the files it changed, and the quick split of its reply. */
function finished(turn: Turn, cwd: string): Turn {
  const resultText = turn.texts.at(-1) ?? '';
  const files = filesFromToolCalls(turn.calls, cwd);
  const at = turn.endedAt;
  const durationMs = Math.max(0, Date.parse(turn.endedAt) - Date.parse(turn.startedAt)) || 0;
  turn.events.push(
    { type: 'turn.end', turnId: turn.turnId, ok: true, resultText, usage: emptyUsage(), costUsd: 0, durationMs, numTurns: turn.calls.length + 1, files, raw: null, at },
    { type: 'reply.structured', reply: { turnId: turn.turnId, ...defaultStructure(resultText, files), by: 'default' }, at },
  );
  return turn;
}
