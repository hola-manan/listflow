// Reply categories (docs/spec.md) and the whole-chat roll-up. No UI code here,
// so the rules can be tested from Node.

/** In display order. `chatLabel` is the heading in the whole-chat view. */
export const CATEGORIES = [
  { id: 'needs_you', label: 'Needs you', chatLabel: 'Still needs you', icon: 'front_hand', iconCls: 'text-accent' },
  { id: 'built', label: 'What it built', chatLabel: 'Built so far', icon: 'construction', iconCls: 'text-dark-primary' },
  { id: 'findings', label: 'Findings', chatLabel: 'Findings', icon: 'lightbulb', iconCls: 'text-dark-primary' },
  { id: 'next', label: "What's next", chatLabel: 'Next steps still open', icon: 'arrow_forward', iconCls: 'text-dark-primary' },
  { id: 'bugs', label: 'Bugs & fixes', chatLabel: 'Bugs & fixes', icon: 'bug_report', iconCls: 'text-dark-on-surface-variant' },
];

export const MIN_IMPORTANCE = 1;
export const MAX_IMPORTANCE = 5;
/** Categories whose items stay open until a later turn settles them. */
const OPEN_UNTIL_SETTLED = new Set(['needs_you', 'next']);
/** Kinds folded away by default: discoveries and the agent's own fixed mistakes. */
export const FOLDED_KINDS = new Set(['discovery', 'own']);

/** Items without a score always pass. */
export const passesImportance = (item, min) => (item.scores?.importance ?? MAX_IMPORTANCE) >= min;

/**
 * Importance applies forward only (docs/spec.md, Filtering). The defaults are
 * kept as a history, oldest first: [{ at, values: { needs_you: 3, … } }].
 * A reply uses the defaults in effect when it was first shown, unless it has
 * values of its own. Entries are ISO times; '' means "since the beginning".
 */
export const IMPORTANCE_HISTORY_LIMIT = 1000;

export const defaultImportance = () => Object.fromEntries(CATEGORIES.map((c) => [c.id, MIN_IMPORTANCE]));

/** The defaults in effect at `shownAt` (the latest ones when it's unknown). */
export function defaultsAt(history, shownAt) {
  const inEffect = shownAt ? history.filter((h) => h.at <= shownAt).at(-1) : history.at(-1);
  return { ...defaultImportance(), ...(inEffect ?? history[0])?.values };
}

/** A reply's value for one category: its own if set, otherwise the defaults from when it was shown. */
export const replyImportance = (history, ownValues, shownAt, categoryId) =>
  ownValues?.[categoryId] ?? defaultsAt(history, shownAt)[categoryId];

/**
 * Adds new defaults from `at` on; unchanged defaults add nothing. Past the
 * limit the oldest entries go, and the oldest one left then counts from the beginning.
 */
export function recordDefaults(history, values, at) {
  if (sameValues(history.at(-1)?.values, values)) return history;
  const next = [...history, { at, values }].slice(-IMPORTANCE_HISTORY_LIMIT);
  next[0] = { ...next[0], at: '' };
  return next;
}

/**
 * Two copies of the defaults' history (this window's, and what another window saved since) as one: every change
 * from either, in time order, within the limit.
 */
export function mergeHistories(a, b) {
  const byTime = new Map();
  for (const entry of [...a, ...b]) byTime.set(entry.at, entry);
  const merged = [...byTime.values()].sort((x, y) => x.at.localeCompare(y.at)).slice(-IMPORTANCE_HISTORY_LIMIT);
  if (merged.length) merged[0] = { ...merged[0], at: '' };
  return merged;
}

/** A sorted reply's items by category: { needs_you: [{ item, turnId }], … }. */
export function groupReply(reply) {
  const groups = emptyGroups();
  for (const item of reply.items ?? []) if (groups[item.category]) groups[item.category].push({ item, turnId: reply.turnId });
  return groups;
}

/**
 * The whole chat at a glance, from its turns' sorted replies (oldest first):
 * everything built, found and fixed, plus the Needs you / What's next items
 * no later turn has settled. Newest first within each category.
 */
export function rollUp(turns) {
  const replies = turns.map((t) => t.reply).filter((r) => r?.isSorted);
  const settled = new Set(replies.flatMap((r) => r.resolves ?? []));
  const groups = emptyGroups();
  for (const reply of [...replies].reverse()) {
    for (const item of reply.items ?? []) {
      if (!groups[item.category]) continue;
      if (OPEN_UNTIL_SETTLED.has(item.category) && settled.has(`${reply.turnId}:${item.id}`)) continue;
      groups[item.category].push({ item, turnId: reply.turnId });
    }
  }
  return groups;
}

/** How many turns have been sorted, and how many replies there are in all. */
export function sortedCount(turns) {
  return { sorted: turns.filter((t) => t.reply?.isSorted).length, total: turns.filter((t) => t.reply).length };
}

function sameValues(a = {}, b = {}) {
  return CATEGORIES.every((c) => a[c.id] === b[c.id]);
}

function emptyGroups() {
  return Object.fromEntries(CATEGORIES.map((c) => [c.id, []]));
}
