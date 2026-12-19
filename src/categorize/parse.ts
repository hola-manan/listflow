/**
 * Checks the sorter's answer and turns it into the list the UI shows. The
 * answer comes from another model, so nothing in it is trusted: unknown
 * categories are dropped, numbers clamped, text capped, and every quote is
 * looked up in the turn (a quote that isn't there is flagged, not shown as
 * the agent's words).
 */
import { REPLY_CATEGORIES, type FileChange, type ItemKind, type ListItem, type ReplyCategory, type StructureResult } from '../core/index.js';

const TITLE_MAX_CHARS = 120;
const QUOTE_MAX_CHARS = 2000;
const EVIDENCE_MAX_CHARS = 120;
const MIN_IMPORTANCE = 1;
const MAX_IMPORTANCE = 5;
const DEFAULT_IMPORTANCE = 3;
/** More than this is the sorter misbehaving, not a turn worth reading. */
const MAX_ITEMS = 40;

/** Allowed kinds per category; the first is used when the sorter gives none or a wrong one. */
const KINDS: Partial<Record<ReplyCategory, ItemKind[]>> = {
  findings: ['answer', 'discovery'],
  // Defaulting to "preexisting" keeps an unclear bug visible rather than folded into a count.
  bugs: ['preexisting', 'own'],
};

export class SortReplyError extends Error {}

export interface ParseContext {
  /** The whole turn, unshortened: quotes are looked up here. */
  transcript: string;
  files: FileChange[];
  /** Open-item label (O1…) -> `${turnId}:${itemId}`. */
  openItemRefs: Map<string, string>;
  /** Used when the sorter's summary isn't a sentence from the reply. */
  fallbackSummary: string;
}

export function parseSortReply(response: string, context: ParseContext): StructureResult {
  const raw = parseJsonObject(response);
  if (!Array.isArray(raw.items)) throw new SortReplyError('The distilling agent\'s answer has no "items" list.');
  const haystack = normalize(context.transcript);
  const items = raw.items.slice(0, MAX_ITEMS).flatMap((entry, index) => {
    const item = toItem(entry, index, haystack, context.files);
    return item ? [item] : [];
  });
  const summary = typeof raw.summary === 'string' && containsQuote(haystack, raw.summary) ? raw.summary.trim() : context.fallbackSummary;
  const resolves = (Array.isArray(raw.resolves) ? raw.resolves : []).flatMap((label) => {
    const ref = typeof label === 'string' ? context.openItemRefs.get(label.trim()) : undefined;
    return ref ? [ref] : [];
  });
  return { summary, items, isSorted: true, resolves };
}

/**
 * The first JSON object in the answer, with or without a ```json fence around it. Text before or after it may hold
 * braces of its own ("I read {outDir}/x.md", "skipped the `{}` placeholder"), so each "{" is tried until one balances
 * and parses.
 */
function parseJsonObject(response: string): Record<string, unknown> {
  let firstError = '';
  let tries = 0;
  let fallback: Record<string, unknown> | undefined;
  for (let start = response.indexOf('{'); start >= 0 && tries < MAX_JSON_STARTS; start = response.indexOf('{', start + 1)) {
    const end = balancedEnd(response, start);
    if (end < 0) continue;
    tries++;
    try {
      const value: unknown = JSON.parse(response.slice(start, end + 1));
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // The answer is the object with the items; another object in the text (an example, a quoted snippet) is only a fallback.
        if (Array.isArray((value as { items?: unknown }).items)) return value as Record<string, unknown>;
        fallback ??= value as Record<string, unknown>;
      }
    } catch (e) { firstError ||= (e as Error).message; }
  }
  if (fallback) return fallback;
  if (!response.includes('{')) throw new SortReplyError('The distilling agent did not answer with JSON.');
  throw new SortReplyError(`The distilling agent's JSON could not be read: ${firstError || 'no complete object'}`);
}

/** How many "{" are tried before giving up: a long answer full of braces shouldn't cost a long scan. */
const MAX_JSON_STARTS = 40;

/** The index of the "}" closing the "{" at `start`, skipping braces inside strings; -1 when it never closes. */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

function toItem(entry: unknown, index: number, haystack: string, files: FileChange[]): ListItem | null {
  if (!entry || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  const category = REPLY_CATEGORIES.find((c) => c === e.category);
  const title = textField(e.title, TITLE_MAX_CHARS);
  if (!category || !title) return null;
  const quote = textField(e.quote, QUOTE_MAX_CHARS);
  const item: ListItem = {
    id: `s${index + 1}`, title, category, scores: { importance: importanceOf(e.importance) },
    ...(quote ? { description: quote, isVerbatim: containsQuote(haystack, quote) } : {}),
  };
  const kind = kindOf(category, e.kind);
  if (kind) item.kind = kind;
  const evidence = textField(e.evidence, EVIDENCE_MAX_CHARS);
  if (evidence && category === 'built') item.facts = [{ label: 'Evidence', value: evidence }];
  attachFile(item, e.files, files);
  return item;
}

function kindOf(category: ReplyCategory, value: unknown): ItemKind | undefined {
  const allowed = KINDS[category];
  if (!allowed) return undefined;
  return allowed.find((k) => k === value) ?? allowed[0];
}

function importanceOf(value: unknown): number {
  const n = typeof value === 'number' ? Math.round(value) : Number.NaN;
  return Number.isFinite(n) ? Math.min(MAX_IMPORTANCE, Math.max(MIN_IMPORTANCE, n)) : DEFAULT_IMPORTANCE;
}

function textField(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The first file the item names; with the turn's real diff size when the agent changed it. */
function attachFile(item: ListItem, named: unknown, changed: FileChange[]) {
  const first = Array.isArray(named) ? named.find((f): f is string => typeof f === 'string' && !!f.trim()) : undefined;
  if (!first) return;
  const match = changedFile(first.trim(), changed);
  item.file = match?.path ?? first.trim();
  if (match && (match.added || match.removed)) item.diff = { added: match.added, removed: match.removed };
}

/** Exact path; otherwise the one changed file the name could mean (same path under a folder, or same file name). Never a guess between two. */
function changedFile(named: string, changed: FileChange[]): FileChange | undefined {
  const slashes = (p: string) => p.replace(/\\/g, '/');
  const target = slashes(named);
  const exact = changed.find((f) => slashes(f.path) === target);
  if (exact) return exact;
  const only = (matches: FileChange[]) => (matches.length === 1 ? matches[0] : undefined);
  const base = (p: string) => slashes(p).split('/').pop();
  return only(changed.filter((f) => target.endsWith(`/${slashes(f.path)}`) || slashes(f.path).endsWith(`/${target}`)))
    ?? only(changed.filter((f) => base(f.path) === base(target)));
}

/** Markdown emphasis and spacing differ between copies, so both sides are compared without them. */
function normalize(text: string): string {
  return text.replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
}

function containsQuote(haystack: string, quote: string): boolean {
  const needle = normalize(quote).replace(/^["'“”‘’…\s]+|["'“”‘’…\s]+$/g, '');
  return needle.length > 0 && haystack.includes(needle);
}
