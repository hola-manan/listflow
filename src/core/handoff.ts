/**
 * Moving a chat to another agent (after a usage limit, or when the user picks
 * one): the new agent hasn't seen the chat, so its first prompt carries the
 * part of the chat it missed as a transcript, built the same way as Side Ask's
 * (side-context.ts): every prompt, reply, tool call and tool result. Going back
 * to an agent that ran the chat earlier resumes its own session, so it gets
 * only what happened while it was away.
 */
import { fitNewest, INLINE_TRANSCRIPT_BYTES, transcriptEntries } from './side-context.js';
import type { CoreEvent } from './types.js';

const ENTRY_SEPARATOR = '\n\n';

export interface HandoffInput {
  /** The chat's events the agent hasn't seen. */
  events: CoreEvent[];
  /** What the user just sent. With `isContinuing`, the request that was cut off (it's also the transcript's last prompt). */
  prompt: string;
  /** The agent the chat comes from, as the user knows it (e.g. "Claude Code"). */
  fromLabel: string;
  /**
   * Why it moved, in a few words for the agent. Taking over: what happened to the other agent ("hit its usage limit").
   * Returning: why it's back ("your usage limit has reset").
   */
  why: string;
  /** The previous agent stopped partway through the last request: carry it on instead of answering a new one. */
  isContinuing: boolean;
  /** True when this agent ran the chat before and only missed a stretch of it. */
  isReturning: boolean;
  /** Saves the whole transcript when it's too long to inline; returns the file's path. */
  saveFullTranscript: (transcript: string) => string;
}

export function handoffPrompt({ events, prompt, fromLabel, why, isContinuing, isReturning, saveFullTranscript }: HandoffInput): string {
  const entries = transcriptEntries(events);
  if (!entries.length) return prompt;
  const fit = fitNewest(entries, INLINE_TRANSCRIPT_BYTES);
  const overflow = fit.isShortened
    ? `It is too long to include in full. All of it is in ${saveFullTranscript(entries.join(ENTRY_SEPARATOR))}; read that file when you need what is left out below.\n\n`
    : '';
  const intro = isReturning
    ? `${fromLabel} worked on this chat while you were away (${why}). Here is what happened since your last turn, in order: every prompt, reply, tool call and tool result. ` +
      'Its file changes are already on disk.'
    : `You are taking over a coding chat in this folder from ${fromLabel}, which ${why}. Here is the chat so far, in order: every prompt, reply, tool call and tool result. ` +
      'Its file changes are already on disk.';
  const ask = isContinuing
    ? `${fromLabel} stopped partway through the last request above. Carry it on from where it stopped; check the files for what was already changed rather than redoing it.`
    : `The user's new message:\n\n${prompt}`;
  return `${intro}\n\n<earlier_chat>\n${overflow}${fit.entries.join(ENTRY_SEPARATOR)}\n</earlier_chat>\n\n${ask}`;
}
