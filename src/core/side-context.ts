/**
 * Side Ask context: the main chat as a plain-text transcript, built from its
 * stored events and wrapped around the side question. Agents that can't branch
 * the main chat's session (such as Antigravity) get it from the start; a side
 * session forked from the main chat's own gets only the update with each
 * question, for what the main chat added after the fork.
 *
 * The transcript holds what the main agent itself saw: every prompt as sent,
 * every reply, tool call and tool result. Subagent internals are left out,
 * because the main agent only sees their final result.
 */
import type { ContentBlock, CoreEvent } from './types.js';

/**
 * How much transcript goes inline. agy cuts a message at about 190 KB before
 * the model sees it (and the question is at the end), so a longer transcript
 * is inlined from its newest end and saved whole to a file the agent can read.
 */
export const INLINE_TRANSCRIPT_BYTES = 120_000;
const ENTRY_SEPARATOR = '\n\n';

const INSTRUCTIONS =
  'You are answering an off-record side question about a coding session that another agent is running in this folder. ' +
  'The main chat so far is below, in order: every prompt, reply, tool call and tool result. ' +
  'Answer briefly and directly. You may read files, but do not edit files or run commands that change anything.';

export interface SideAskInput {
  /** The main chat's events the side agent hasn't been sent yet. */
  events: CoreEvent[];
  question: string;
  /** Later questions carry only what the main chat added since the last one. */
  isFollowUp: boolean;
  /** Saves the whole transcript when it's too long to inline; returns the file's path. */
  saveFullTranscript: (transcript: string) => string;
}

export function sideAskPrompt({ events, question, isFollowUp, saveFullTranscript }: SideAskInput): string {
  const entries = transcriptEntries(events);
  const fit = fitNewest(entries, INLINE_TRANSCRIPT_BYTES);
  const transcript = fit.entries.join(ENTRY_SEPARATOR);
  const overflow = fit.isShortened
    ? `The transcript is too long to include in full. All of it is in ${saveFullTranscript(entries.join(ENTRY_SEPARATOR))}; ` +
      `read that file when you need what is left out below.\n\n`
    : '';
  if (!isFollowUp) {
    return `${INSTRUCTIONS}\n\n<main_chat>\n${overflow}${transcript || '(The main chat has no messages yet.)'}\n</main_chat>\n\nSide question: ${question}`;
  }
  if (!transcript) return `Side question: ${question}`;
  return `<main_chat_update>\nThe main chat continued since your last answer:\n\n${overflow}${transcript}\n</main_chat_update>\n\nSide question: ${question}`;
}

/** The newest entries that fit in `budget` bytes; the newest one is cut if it alone is too big. */
export function fitNewest(entries: string[], budget: number): { entries: string[]; isShortened: boolean } {
  const kept: string[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const size = Buffer.byteLength(entries[i]) + Buffer.byteLength(ENTRY_SEPARATOR);
    if (used + size <= budget) { kept.unshift(entries[i]); used += size; continue; }
    if (!kept.length) kept.unshift(cutToBytes(entries[i], budget));
    return { entries: kept, isShortened: true };
  }
  return { entries: kept, isShortened: false };
}

function cutToBytes(text: string, budget: number): string {
  const marker = '\n[… cut here; the rest is in the full transcript file]';
  const bytes = Buffer.from(text).subarray(0, Math.max(0, budget - Buffer.byteLength(marker)));
  return bytes.toString('utf8').replace(/�$/, '') + marker;
}

/** A chat's events as transcript entries: prompts, replies, tool calls and results, failed turns. */
export function transcriptEntries(events: CoreEvent[]): string[] {
  return events.map(entryOf).filter((entry): entry is string => !!entry);
}

function entryOf(e: CoreEvent): string | null {
  switch (e.type) {
    case 'turn.start':
      // A prompt that carried a transcript itself: its transcript is already in this one, so only what the user wrote.
      if (e.handoff) return `## User\n${e.originalText}${e.attachments.length ? `\n\nAttached files: ${e.attachments.join(', ')}` : ''}`;
      return `## User\n${e.text}`;
    case 'assistant.message': {
      const text = e.subagent ? '' : textOf(e.content);
      return text ? `## Assistant\n${text}` : null;
    }
    case 'tool.call':
      return e.subagent ? null : `## Tool call: ${e.name}\n${JSON.stringify(e.input)}`;
    case 'tool.result':
      return e.subagent ? null : `## Tool result${e.isError ? ' (error)' : ''}\n${toolResultText(e.content)}`;
    case 'turn.end':
      return e.ok ? null : `## Turn ended with an error\n${e.resultText}`;
    case 'agent.switched':
      return `## The chat moved from ${e.from} to ${e.to}${e.message ? ` (${e.message})` : ''}`;
    default:
      return null;
  }
}

function textOf(content: ContentBlock[]): string {
  return content.filter((b) => b.type === 'text').map((b) => String(b.text)).join('\n').trim();
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content.map((b: ContentBlock) => (b.type === 'text' ? String(b.text) : b.type === 'image' ? '[image]' : JSON.stringify(b))).join('\n');
}
