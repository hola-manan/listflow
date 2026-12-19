/**
 * Small examples of the other hooks. Enable any of them in ./index.ts.
 */
import path from 'node:path';
import { defineProcessor } from '../core/processor.js';
import { redactSecrets as maskSecrets } from '../core/redact.js';

/** Auto-approve tools that only read. Everything else still asks the UI. */
export const autoApproveReads = defineProcessor({
  name: 'auto-approve-reads',
  onToolRequest({ toolName, input }, ctx) {
    if (toolName === 'TodoWrite') return 'allow';
    if (!['Read', 'Glob', 'Grep', 'LS'].includes(toolName)) return undefined;
    // Claude Code only asks about a read outside the chat's folder: that one the user decides, so ~/.ssh isn't read unseen.
    const fields = input as { file_path?: unknown; path?: unknown; pattern?: unknown } | null;
    const named = [fields?.file_path, fields?.path, toolName === 'Glob' ? fields?.pattern : undefined].filter((v): v is string => typeof v === 'string' && v !== '');
    return named.every((p) => isInsideFolder(ctx.chat.cwd, p)) ? 'allow' : undefined;
  },
});

/** A relative path is the folder's own; an absolute one must be under it (compared without regard to the separator's kind). */
function isInsideFolder(cwd: string, p: string): boolean {
  if (!path.isAbsolute(p) && !/^[A-Za-z]:[\\/]|^~/.test(p)) return !p.split(/[\\/]/).includes('..');
  const rel = path.relative(path.resolve(cwd), path.resolve(p));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && !p.startsWith('~');
}

/** Rewrite prompts before they are sent: here, mask anything that looks like a secret key. */
export const redactSecrets = defineProcessor({
  name: 'redact-secrets',
  onPrompt(prompt) {
    return maskSecrets(prompt);
  },
});

/** Add standing context to every prompt. */
export const promptPrefix = (prefix: string) =>
  defineProcessor({
    name: 'prompt-prefix',
    onPrompt: (prompt) => (prompt.startsWith('/') ? undefined : `${prefix}\n\n${prompt}`),
  });

/** Watch the live stream: count streamed characters per turn. */
let streamedChars = 0;
export const streamCounter = defineProcessor({
  name: 'stream-counter',
  onEvent(ev, ctx) {
    if (ev.type === 'turn.start') streamedChars = 0;
    if (ev.type === 'assistant.delta' && ev.kind === 'text') streamedChars += ev.text.length;
    if (ev.type === 'turn.end') ctx.publish({ streamedChars });
  },
});

/**
 * Example structurer: this is where your own "display the way I want" logic
 * goes. It gets the finished turn (final text, every event, raw API calls,
 * files changed, tokens) and returns the list to show, with an Importance
 * score for the sliders.
 *
 * This toy version reuses the default split and scores each item by how much
 * code it touched. Enable it in ./index.ts to see the sliders filter.
 */
import { defaultStructure } from '../core/structure.js';
const LINES_FOR_IMPORTANCE = [0, 10, 40, 120]; // changed lines at which importance steps up from 1 to 5
export const exampleStructurer = defineProcessor({
  name: 'example-structurer',
  structure(turn) {
    const base = defaultStructure(turn.finalText, turn.files);
    for (const item of base.items) {
      const lines = (item.diff?.added ?? 0) + (item.diff?.removed ?? 0);
      item.scores = { importance: 1 + LINES_FOR_IMPORTANCE.filter((step) => lines > step).length };
      if (item.diff) item.facts = [{ label: 'Lines changed', value: String(lines) }];
    }
    return base;
  },
});
