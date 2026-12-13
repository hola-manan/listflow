/**
 * One finished turn as plain text, secrets masked, in order: the prompt, the agent's notes
 * between steps, its tool calls and their results, and the final reply.
 *
 * Two versions: `entries` for the sorter (successful tool output shortened,
 * because that's where a turn's bulk is) and `fullEntries` (everything, for
 * checking quotes and for the overflow file).
 */
import { redactSecrets, type ContentBlock, type CoreEvent } from '../core/index.js';

/** Successful tool output is cut to this; the sorter rarely needs more than the gist. */
export const OK_OUTPUT_CHARS = 300;
/** Errors are where Bugs & fixes come from, so they go in nearly whole. */
export const ERROR_OUTPUT_CHARS = 4000;
/** Long string arguments in a tool call (file contents, edit text) are cut to this. */
export const TOOL_INPUT_STRING_CHARS = 300;

export interface TurnTranscript {
  entries: string[];
  fullEntries: string[];
}

export function turnTranscript({ prompt, events, finalText }: { prompt: string; events: CoreEvent[]; finalText: string }): TurnTranscript {
  const entries: string[] = [`## User\n${prompt}`];
  const fullEntries: string[] = [...entries];
  for (const e of events) {
    const entry = entryOf(e, finalText);
    if (!entry) continue;
    entries.push(entry.short);
    fullEntries.push(entry.full);
  }
  if (finalText.trim()) {
    const final = `## Agent final reply\n${finalText.trim()}`;
    entries.push(final);
    fullEntries.push(final);
  }
  // Tool output leaves this machine too, not just the prompt.
  return { entries: entries.map(redactSecrets), fullEntries: fullEntries.map(redactSecrets) };
}

function entryOf(e: CoreEvent, finalText: string): { short: string; full: string } | null {
  switch (e.type) {
    case 'assistant.message': {
      const text = e.subagent ? '' : textOf(e.content);
      // The final reply goes last, under its own heading.
      if (!text || text === finalText.trim()) return null;
      return same(`## Agent note\n${text}`);
    }
    case 'tool.call':
      if (e.subagent) return null;
      return { short: `## Tool call: ${e.name}\n${compactInput(e.input)}`, full: `## Tool call: ${e.name}\n${JSON.stringify(e.input)}` };
    case 'tool.result':
      return e.subagent ? null : resultEntry(toolResultText(e.content), e.isError);
    case 'turn.end':
      return e.ok ? null : same(`## Turn ended with an error\n${e.resultText}`);
    default:
      return null;
  }
}

function resultEntry(output: string, isError: boolean) {
  const full = `## Tool result${isError ? ' (error)' : ''}\n${output}`;
  if (isError) return { short: `## Tool result (error)\n${cut(output, ERROR_OUTPUT_CHARS)}`, full };
  if (output.length <= OK_OUTPUT_CHARS) return { short: full, full };
  return { short: `## Tool result (${output.length} characters; first ${OK_OUTPUT_CHARS} shown)\n${output.slice(0, OK_OUTPUT_CHARS)}…`, full };
}

const same = (text: string) => ({ short: text, full: text });
const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more characters]`);

/** Tool input as JSON, with long strings (file contents, edit text) cut short. */
function compactInput(input: unknown): string {
  return JSON.stringify(input, (_key, value) => (typeof value === 'string' && value.length > TOOL_INPUT_STRING_CHARS ? cut(value, TOOL_INPUT_STRING_CHARS) : value));
}

function textOf(content: ContentBlock[]): string {
  return content.filter((b) => b.type === 'text').map((b) => String(b.text)).join('\n').trim();
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content) ?? '';
  return content.map((b: ContentBlock) => (b.type === 'text' ? String(b.text) : b.type === 'image' ? '[image]' : JSON.stringify(b))).join('\n');
}
