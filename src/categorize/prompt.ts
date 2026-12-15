/**
 * The message the sorter (the chat's agent, on a cheap model) gets for one turn: instructions, the open
 * items from earlier turns, and the turn itself. Categories are defined in
 * docs/spec.md; keep the two in step.
 */
import { fitNewest, type ReplyCategory } from '../core/index.js';
import type { TurnTranscript } from './transcript.js';

/**
 * agy cuts a message at about 190 KB; stay well under it and leave room for the instructions. For Claude Code
 * (Haiku, 200k-token context) 100 KB is about 25-30k tokens.
 */
export const INLINE_TURN_BYTES = 100_000;
/** When even the prompt and final reply are too big, they're cut to these. */
const PROMPT_MAX_BYTES = 20_000;
const FINAL_MAX_BYTES = 60_000;
const ENTRY_SEPARATOR = '\n\n';

/** An unsettled Needs you / What's next item from an earlier turn, labelled O1, O2… for the sorter. */
export interface OpenItem {
  label: string;
  category: ReplyCategory;
  title: string;
}

/** The system prompt of a sorter that takes one (Claude Code); others get only the message, which says it all. */
export const SORTER_SYSTEM_PROMPT = 'You sort turns of coding sessions for Listflow. Follow the instructions in the message, and reply with JSON only.';

const INSTRUCTIONS = `You sort one turn of a coding session between a user and a coding agent (such as Claude Code), so the user reads only what matters. Do not use tools unless the turn below says part of it is in a file.

Categories:
- needs_you: questions the agent asked the user, decisions it left to the user, assumptions it made on the user's behalf, and anything it says it did not verify or could not do.
- built: changes it made that the user asked for. Add "evidence": how it was checked ("tests passed", "build passed", "not run"). A fix the user did not ask for is not "built": it goes in bugs as "preexisting".
- findings: kind "answer" = information that answers what the user asked; kind "discovery" = something learned along the way that the user may want to know.
- next: next steps it proposes.
- bugs: problems hit during the work. kind "own" = the agent's own mistakes that it fixed (failed commands, wrong paths, errors it caused). kind "preexisting" = bugs that were already in the code, fixed or just found. Every "Tool result (error)" the agent recovered from is a bugs item: quote the error line.
Leave out narration ("Let me read X", "Now I'll check Y") and anything that fits no category.

Rules:
- "quote": copied exactly, character for character, from the turn: the agent's words, or an error line from a tool result. Never rephrase. Keep it to the sentence or two that carry the point.
- "title": your own short label, at most 10 words.
- "importance": 1 to 5. 5 = the user must read this; 1 = trivia.
- One item per distinct point. Never put the same point in two categories.
- "files": paths the item is about, if any.
- "summary": copy exactly the one sentence of the final reply that best states the outcome.
- "resolves": labels of the earlier open items (below) that this turn answered or completed.

Reply with JSON only, in this shape:
{"summary": "...", "items": [{"category": "built", "kind": null, "title": "...", "quote": "...", "importance": 4, "files": ["src/a.ts"], "evidence": "tests passed"}], "resolves": ["O1"]}`;

export function sortPrompt({ transcript, openItems, saveFullTranscript }: {
  transcript: TurnTranscript;
  openItems: OpenItem[];
  /** Saves the whole turn when it's too long to inline; returns the file's path. */
  saveFullTranscript: (text: string) => string;
}): string {
  const turn = fitTurn(transcript, saveFullTranscript);
  const open = openItems.length ? openItems.map((o) => `${o.label} [${o.category}] ${o.title}`).join('\n') : '(none)';
  return `${INSTRUCTIONS}\n\nEarlier open items:\n${open}\n\n<turn>\n${turn}\n</turn>`;
}

/** The prompt and the final reply always go in; the steps between are kept newest-first until the budget runs out. */
function fitTurn({ entries, fullEntries }: TurnTranscript, saveFullTranscript: (text: string) => string): string {
  const all = entries.join(ENTRY_SEPARATOR);
  if (Buffer.byteLength(all) <= INLINE_TURN_BYTES) return all;
  const [first, ...rest] = entries.map((e, i, all) => (i === 0 ? cut(e, PROMPT_MAX_BYTES) : i === all.length - 1 ? cut(e, FINAL_MAX_BYTES) : e));
  const last = rest.pop() ?? '';
  const file = saveFullTranscript(fullEntries.join(ENTRY_SEPARATOR));
  const note = `[This turn is too long to include in full. All of it, with complete tool output, is in ${file}. Earlier steps are left out below; read that file if you need them.]`;
  const budget = INLINE_TURN_BYTES - Buffer.byteLength([first, note, last].join(ENTRY_SEPARATOR));
  const middle = fitNewest(rest, Math.max(0, budget)).entries;
  return [first, note, ...middle, last].join(ENTRY_SEPARATOR);
}

const cut = (entry: string, maxBytes: number) => fitNewest([entry], maxBytes).entries[0] ?? '';
