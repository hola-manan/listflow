/**
 * Built-in default structurer, used when no processor's `structure` hook
 * returns a result. It only splits; it doesn't score. Items have no scores,
 * so the sliders never hide them.
 *
 *   ## headings          -> one item per heading
 *   1. numbered points   -> one item per point
 *   - bullets            -> one item per bullet
 *   anything else        -> just the summary, no list
 */
import type { FileChange, ListItem } from './types.js';
import type { StructureResult } from './processor.js';

const HEADING = /^#{1,4}\s+(.*)$/;
const NUMBERED = /^(\d+)[.)]\s+(.*)$/;
const BULLET = /^[-*+]\s+(.*)$/;

interface Block { title: string; body: string[] }

const TITLE_MAX_CHARS = 60;

/** A chat's title from its first prompt: one line, at most TITLE_MAX_CHARS. */
export const titleFromPrompt = (prompt: string) => prompt.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX_CHARS);

export function defaultStructure(text: string, files: FileChange[] = []): StructureResult {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const fenced = fenceMask(lines);
  const split = trySplit(lines, fenced, HEADING, (m) => m[1]) ?? trySplit(lines, fenced, NUMBERED, (m) => m[2]) ?? trySplit(lines, fenced, BULLET, (m) => m[1]);
  if (!split) return { summary: text.trim(), items: [] };

  const items: ListItem[] = split.blocks.map((b, i) => {
    const { title, rest } = splitTitle(b.title);
    const description = [rest, dedent(b.body).join('\n')].filter(Boolean).join('\n').trim();
    const item: ListItem = { id: `item-${i + 1}`, title: stripMd(title), description: description || undefined };
    const file = findFile(`${b.title}\n${description}`, files);
    if (file) {
      item.file = file.path;
      if (file.added || file.removed) item.diff = { added: file.added, removed: file.removed };
    }
    return item;
  });
  return { summary: split.before.join('\n').trim(), items, footer: split.after.join('\n').trim() || undefined };
}

function trySplit(lines: string[], fenced: boolean[], re: RegExp, titleOf: (m: RegExpMatchArray) => string) {
  const starts: number[] = [];
  lines.forEach((l, i) => { if (!fenced[i] && re.test(l)) starts.push(i); });
  if (starts.length < 2) return null;
  const blocks: Block[] = [];
  let after: string[] = [];
  const isHeading = re === HEADING;
  for (let s = 0; s < starts.length; s++) {
    const from = starts[s];
    const to = s + 1 < starts.length ? starts[s + 1] : lines.length;
    const body = lines.slice(from + 1, to);
    if (!isHeading && s === starts.length - 1) {
      // A list ends at the first non-indented, non-empty line after a blank line.
      let end = body.length;
      for (let i = 1; i < body.length; i++) {
        if (!fenced[from + 1 + i] && body[i - 1].trim() === '' && body[i].trim() !== '' && !/^\s/.test(body[i])) { end = i; break; }
      }
      after = body.slice(end);
      body.length = end;
    }
    blocks.push({ title: titleOf(lines[from].match(re)!), body });
  }
  return { before: lines.slice(0, starts[0]), blocks, after };
}

/** "**Title** — rest" / "Title: rest" / "Title. Rest" -> title + rest */
function splitTitle(s: string): { title: string; rest: string } {
  const bold = s.match(/^\*\*(.+?)\*\*[\s:.\-–—]*(.*)$/);
  if (bold) return { title: bold[1], rest: bold[2] };
  const code = s.match(/^`([^`]+)`[\s:\-–—]+(.*)$/);
  if (code) return { title: code[1], rest: code[2] };
  const sep = s.match(/^(.{3,90}?)(?::\s|\s[–—-]\s)(.*)$/);
  if (sep) return { title: sep[1], rest: sep[2] };
  if (s.length <= 100) return { title: s, rest: '' };
  const sentence = s.match(/^(.{10,100}?[.!?])\s+(.*)$/);
  return sentence ? { title: sentence[1], rest: sentence[2] } : { title: s.slice(0, 100) + '…', rest: s };
}

function stripMd(s: string) {
  return s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').trim();
}

function dedent(lines: string[]) {
  const ind = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length), 99);
  return lines.map((l) => l.slice(ind === 99 ? 0 : ind));
}

function fenceMask(lines: string[]) {
  let inFence = false;
  return lines.map((l) => {
    if (/^\s*(```|~~~)/.test(l)) { inFence = !inFence; return true; }
    return inFence;
  });
}

function findFile(text: string, files: FileChange[]): FileChange | null {
  for (const f of files) {
    const base = f.path.split(/[\\/]/).pop()!;
    if (text.includes(f.path) || text.includes(base)) return f;
  }
  const m = text.match(/`([\w./\\-]+\.[a-zA-Z]{1,6})`/);
  return m ? { path: m[1], added: 0, removed: 0 } : null;
}

/** Work out which files a turn changed from the agent's edit tool calls. */
export function filesFromToolCalls(calls: { name: string; input: any }[], cwd: string): FileChange[] {
  const map = new Map<string, FileChange>();
  const lines = (s: unknown) => (typeof s === 'string' && s.length ? s.split('\n').length : 0);
  // Inside the folder only: "/repo/app-server/x.ts" is not under "/repo/app".
  const base = cwd.replace(/[\\/]+$/, '');
  const rel = (p: string) => (p && base && p.startsWith(base) && /^[\\/]/.test(p.slice(base.length)) ? p.slice(base.length).replace(/^[\\/]/, '') : p);
  const add = (p: string, a: number, r: number) => {
    if (!p) return;
    const k = rel(p);
    const f = map.get(k) ?? { path: k, added: 0, removed: 0 };
    f.added += a; f.removed += r;
    map.set(k, f);
  };
  for (const c of calls) {
    const i = c.input ?? {};
    if (c.name === 'Write') add(i.file_path, lines(i.content), 0);
    else if (c.name === 'Edit') add(i.file_path, lines(i.new_string), lines(i.old_string));
    else if (c.name === 'MultiEdit') for (const e of i.edits ?? []) add(i.file_path, lines(e.new_string), lines(e.old_string));
    else if (c.name === 'NotebookEdit') add(i.notebook_path, lines(i.new_source), 0);
  }
  return [...map.values()];
}
