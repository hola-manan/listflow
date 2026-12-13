/**
 * Reads one Claude Code chat file (`~/.claude/projects/<folder>/<sessionId>.jsonl`)
 * into the events a Listflow chat stores (docs/spec.md, section 3). Each prompt
 * you typed (including ones typed while Claude was working) or slash command
 * you ran starts a turn; system messages, command output, compaction summaries,
 * Claude Code's own notices (limits, API errors) and subagent work are left out,
 * and Claude's work after a background-task notice joins the turn in progress.
 */
import { randomUUID } from 'node:crypto';
import { defaultStructure, filesFromToolCalls, titleFromPrompt, emptyUsage, type ContentBlock, type NewEvent } from '../core/index.js';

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
  message?: { id?: string; model?: string; content?: string | ContentBlock[] };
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
}

/** Typed in Claude Code but not a request to Claude: command output, interruption markers. */
const NOT_A_PROMPT = /^(<local-command-|<bash-|\[Request interrupted)/;
/** Claude Code's own messages in Claude's place ("You've hit your limit", "No response requested."). */
const SYNTHETIC_MODEL = '<synthetic>';

/** Null when the file has no session, or no prompt that Claude answered. */
export function readTranscript(text: string): ImportedChat | null {
  const entries = text.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line) as Entry]; } catch { return []; } });
  const sessionId = entries.find((e) => e.sessionId)?.sessionId;
  const cwd = entries.find((e) => e.cwd)?.cwd;
  if (!sessionId || !cwd) return null;
  const turns = answeredTurns(entries, cwd);
  if (!turns.length) return null;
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
  typeof content === 'string' ? content : (content ?? []).filter((b) => b.type === 'text').map((b) => String(b.text)).join('\n');

function answeredTurns(entries: Entry[], cwd: string): Turn[] {
  const turns: Turn[] = [];
  let turn: Turn | null = null;
  let message: { id: string; event: DatedEvent & { type: 'assistant.message' } } | null = null;
  for (const entry of entries) {
    const at = entry.timestamp ?? turn?.endedAt ?? new Date(0).toISOString();
    const prompt = promptOf(entry);
    if (prompt !== null) {
      turn = newTurn(prompt, at);
      turns.push(turn);
      message = null;
      continue;
    }
    if (!turn || entry.isSidechain) continue;
    if (entry.type === 'assistant' && !isClaudeCodeNotice(entry)) message = addAssistant(turn, entry, at, message);
    else if (entry.type === 'user') addToolResults(turn, entry, at);
  }
  return turns.filter((t) => t.texts.length > 0).map((t) => finished(t, cwd));
}

const isClaudeCodeNotice = (entry: Entry) => entry.isApiErrorMessage === true || entry.message?.model === SYNTHETIC_MODEL;

function newTurn(prompt: string, at: string): Turn {
  const turnId = randomUUID();
  return { turnId, prompt, startedAt: at, endedAt: at, texts: [], calls: [], events: [{ type: 'turn.start', turnId, text: prompt, originalText: prompt, attachments: [], at }] };
}

/** Claude Code writes one entry per content block; blocks of one API message become one assistant.message. */
function addAssistant(turn: Turn, entry: Entry, at: string, previous: { id: string; event: DatedEvent & { type: 'assistant.message' } } | null) {
  const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
  const id = entry.message?.id ?? randomUUID();
  let current = previous?.id === id ? previous : null;
  if (!current) {
    const event = { type: 'assistant.message' as const, messageId: id, model: entry.message?.model ?? '', content: [] as ContentBlock[], usage: null, subagent: false, raw: null, at };
    turn.events.push(event);
    current = { id, event };
  }
  for (const block of blocks) {
    current.event.content.push(block);
    if (block.type === 'text' && String(block.text).trim()) turn.texts.push(String(block.text));
    if (block.type === 'tool_use') {
      turn.calls.push({ name: String(block.name), input: block.input });
      turn.events.push({ type: 'tool.call', toolUseId: String(block.id), name: String(block.name), input: block.input, subagent: false, at });
    }
  }
  turn.endedAt = at;
  return current;
}

function addToolResults(turn: Turn, entry: Entry, at: string) {
  const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
  for (const block of blocks) {
    if (block.type !== 'tool_result') continue;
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
