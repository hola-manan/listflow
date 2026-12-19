// A finished reply: sorted into categories once the sorter has sorted it,
// otherwise the plain split. "See original reply" is always at the bottom.
import { html, Icon, Markdown, cx } from '../lib.js';
import { S, toast, isOpen, toggleOpen, importanceOfReply, setReplyImportance, commitImportance, isLean } from '../state.js';
import { TurnSaving } from './savings.js';
import { openFile, openLinkedFile } from '../workspace.js';
import { CATEGORIES, FOLDED_KINDS, MIN_IMPORTANCE, MAX_IMPORTANCE, groupReply, passesImportance } from '../categories.js';

export function Reply({ chatId, turn }) {
  const r = turn.reply;
  return html`
  <section aria-label="Assistant reply" class="flex flex-col gap-3">
    ${r.summary && html`<${Markdown} text=${r.summary} class="font-body text-body-lg text-dark-on-surface" onLink=${openLinkedFile} />`}
    <${SortStatus} reply=${r} />
    ${r.isSorted ? html`<${SortedBody} chatId=${chatId} turn=${turn} />` : html`<${PlainBody} chatId=${chatId} turn=${turn} />`}
    ${(r.isSorted || r.items?.length > 0) && html`<${OriginalReply} chatId=${chatId} turn=${turn} />`}
    ${isLean() && html`<${TurnSaving} end=${turn.end} />`}
    ${turn.end && !turn.end.ok && html`<${ErrorNote} text=${turn.end.resultText || 'The agent stopped with an error.'} />`}
    ${turn.errors.map((e) => html`<${ErrorNote} text=${e} />`)}
  </section>`;
}

export const ErrorNote = ({ text }) => html`
  <div class="rounded-md border border-dark-secondary-container bg-dark-secondary-container/30 px-3.5 py-2.5 flex gap-2 items-start">
    <${Icon} name="error" size=${16} class="text-accent mt-0.5" />
    <p class="font-body text-body-sm text-dark-on-secondary-container whitespace-pre-wrap break-words">${text}</p>
  </div>`;

function SortStatus({ reply }) {
  if (reply.isSorting) return html`
    <p class="inline-flex items-center gap-1.5 font-body text-body-sm text-dark-on-surface-variant">
      <${Icon} name="progress_activity" size=${15} class="animate-spin text-dark-primary" />Distilling the reply…
    </p>`;
  if (reply.sortError) return html`
    <p class="inline-flex items-start gap-1.5 font-body text-body-sm text-dark-on-surface-variant">
      <${Icon} name="info" size=${15} class="text-accent mt-0.5" />Couldn't distill this reply: ${reply.sortError}
    </p>`;
  return null;
}

/** The plain split (headings / numbered points), as before sorting existed. Items have no scores, so nothing is filtered. */
function PlainBody({ chatId, turn }) {
  const items = turn.reply.items ?? [];
  return html`
    ${items.length > 0 && html`
      <div class="flex flex-col gap-2.5">
        ${items.map((it, i) => html`<${ItemCard} key=${it.id} chatId=${chatId} turnId=${turn.turnId} item=${it} n=${i + 1} />`)}
      </div>`}
    ${turn.reply.footer && html`<${Markdown} text=${turn.reply.footer} class="font-body text-body-md text-dark-on-surface-variant" onLink=${openLinkedFile} />`}`;
}

/** Each reply has its own Importance values (docs/spec.md, Filtering): moving a slider here changes this reply only. */
function SortedBody({ chatId, turn }) {
  const groups = groupReply(turn.reply);
  const shown = CATEGORIES.filter((c) => groups[c.id].length > 0);
  if (!shown.length) return html`<p class="font-body text-body-sm text-dark-on-surface-variant">Nothing to distill in this reply; see the original below.</p>`;
  return html`<div class="flex flex-col gap-4">
    ${shown.map((c) => html`<${CategorySection} key=${c.id} chatId=${chatId} category=${c} entries=${groups[c.id]} scope=${turn.turnId}
      importance=${importanceOfReply(chatId, turn, c.id)} onImportance=${(v) => setReplyImportance(chatId, turn.turnId, c.id, v)} />`)}
  </div>`;
}

/**
 * One category: header with its Importance slider, then its items. Discoveries
 * and the agent's own fixed mistakes fold into a toggle. `entries`: [{ item, turnId }].
 * `onImportance(value)` runs while the slider moves; letting go makes the value the default for later replies.
 */
export function CategorySection({ chatId, category, entries, scope, importance, onImportance, label = category.label, showTurn }) {
  const min = importance ?? MIN_IMPORTANCE;
  const passing = entries.filter((e) => passesImportance(e.item, min));
  const hidden = entries.length - passing.length;
  const main = passing.filter((e) => !FOLDED_KINDS.has(e.item.kind));
  const folded = passing.filter((e) => FOLDED_KINDS.has(e.item.kind));
  const card = (e, n) => html`<${ItemCard} key=${`${e.turnId}:${e.item.id}`} chatId=${chatId} turnId=${e.turnId} item=${e.item} n=${n} showTurn=${showTurn} />`;
  return html`
  <section aria-label=${label} class="flex flex-col gap-2">
    <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <div class="flex items-center gap-2">
        <${Icon} name=${category.icon} size=${18} class=${category.iconCls} />
        <h3 class="font-headline text-title-md text-dark-on-surface">${label}</h3>
        <span class="font-mono text-mono-md text-dark-on-surface-variant tabular-nums">${entries.length}</span>
        ${hidden > 0 && html`<span class="font-body text-body-sm text-dark-on-surface-variant">· ${hidden} below ${min}</span>`}
      </div>
      <${ImportanceSlider} category=${category} value=${min} onInput=${onImportance} />
    </header>
    <div class="flex flex-col gap-2">
      ${main.map((e, i) => card(e, i + 1))}
      ${folded.length > 0 && html`<${Folded} toggleKey=${`${chatId}:${scope}:${category.id}:folded`} label=${foldedLabel(category.id, folded.length)}>
        ${folded.map((e, i) => card(e, main.length + i + 1))}
      <//>`}
    </div>
  </section>`;
}

const foldedLabel = (categoryId, n) => (categoryId === 'bugs'
  ? `Fixed ${n} of its own mistake${n === 1 ? '' : 's'} on the way`
  : `${n} discover${n === 1 ? 'y' : 'ies'} along the way`);

function Folded({ toggleKey, label, children }) {
  const open = isOpen(toggleKey);
  return html`
    <button type="button" aria-expanded=${open} onClick=${() => toggleOpen(toggleKey)}
      class="self-start inline-flex items-center gap-1.5 px-2.5 py-1 rounded font-body text-label-md text-dark-on-surface-variant hover:text-dark-on-surface hover:bg-dark-surface-container-low">
      <${Icon} name=${open ? 'expand_less' : 'expand_more'} size=${16} />${label}
    </button>
    ${open && children}`;
}

function ImportanceSlider({ category, value, onInput }) {
  return html`
  <label class="flex items-center gap-2">
    <span class="font-body text-label-md text-dark-on-surface-variant">Importance</span>
    <input type="range" min=${MIN_IMPORTANCE} max=${MAX_IMPORTANCE} step="1" value=${value} style=${`--pct:${((value - MIN_IMPORTANCE) / (MAX_IMPORTANCE - MIN_IMPORTANCE)) * 100}%`}
      aria-label=${`${category.label}: show items of importance ${value} or higher`} onInput=${(e) => onInput(Number(e.currentTarget.value))} onChange=${commitImportance}
      class="composer-slider w-24 h-1.5 rounded-full cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary/40" />
    <span class="font-mono text-mono-md text-dark-primary tabular-nums w-5">${value}+</span>
  </label>`;
}

export function ItemCard({ chatId, turnId, item, n, showTurn }) {
  const key = `${chatId}:${turnId}:${item.id}`;
  const open = isOpen(key, item.category === 'needs_you');
  const right = item.file ? `${item.file}${item.diff ? ` · +${item.diff.added}/-${item.diff.removed}` : ''}` : null;
  const toggle = (e) => { e.preventDefault(); toggleOpen(key, item.category === 'needs_you'); };
  return html`
  <details open=${open} class="group rounded-md bg-dark-surface-container-lowest border border-dark-outline-variant overflow-hidden animate-enter">
    <summary onClick=${toggle} class="flex items-center justify-between gap-4 px-4 py-3 cursor-pointer list-none hover:bg-dark-surface-container-low focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
      <div class="flex items-center gap-3 min-w-0">
        <span class="font-mono text-mono-md text-dark-primary bg-dark-surface-container-low px-2 py-0.5 rounded tabular-nums shrink-0">${n}</span>
        <span class="font-headline text-title-md text-dark-on-surface text-balance">${item.title}</span>
      </div>
      <div class="flex items-center gap-2 shrink-0 min-w-0">
        ${showTurn && html`<span class="font-body text-body-sm text-dark-on-surface-variant">${showTurn(turnId)}</span>`}
        ${right && html`<span class="font-mono text-mono-md text-dark-on-surface-variant tabular-nums truncate max-w-[260px]" title=${item.file}>${right}</span>`}
        <${Icon} name="expand_more" size=${20} class="text-dark-on-surface-variant transition-transform duration-state-change group-open:rotate-180" />
      </div>
    </summary>
    <div class="px-4 pb-4 pt-3 border-t border-dark-surface-container flex flex-col gap-3">
      ${item.description ? html`<${Markdown} text=${item.description} class=${cx('font-body text-body-md text-dark-on-surface-variant', item.category && 'border-l-2 border-dark-outline-variant pl-3')} onLink=${openLinkedFile} />`
        : html`<p class="font-body text-body-sm text-dark-on-surface-variant italic">No further detail.</p>`}
      ${item.isVerbatim === false && html`<p class="font-body text-body-sm text-dark-on-surface-variant italic">Distilled wording, not found word for word in the turn.</p>`}
      ${item.facts?.length > 0 && html`
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          ${item.facts.map((f) => html`
            <div class="rounded bg-dark-surface-container-low px-3 py-2">
              <span class="block font-body text-label-md text-dark-on-surface-variant">${f.label}</span>
              <span class="font-mono text-mono-md text-dark-on-surface tabular-nums">${f.value}</span>
            </div>`)}
        </div>`}
      ${(item.file || item.scores?.importance) && html`
        <div class="flex flex-wrap items-center gap-2">
          ${item.file && S.app.project && html`
            <button type="button" onClick=${() => openFile(item.file)}
              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-dark-surface-container-low text-dark-on-surface hover:bg-dark-surface-container border border-dark-outline-variant font-body text-label-md">
              <${Icon} name="open_in_new" size=${14} class="text-dark-primary" />Open ${item.file.split(/[\\/]/).pop()}
            </button>`}
          ${item.file && item.diff && window.claude.openDiff && html`
            <button type="button" onClick=${() => window.claude.openDiff(item.file).catch((e) => toast(e.message))}
              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-dark-surface-container-low text-dark-on-surface hover:bg-dark-surface-container border border-dark-outline-variant font-body text-label-md">
              <${Icon} name="difference" size=${14} class="text-dark-primary" />View diff
            </button>`}
          ${item.scores?.importance && html`<span class="font-mono text-mono-md text-dark-on-surface-variant">Importance ${item.scores.importance}</span>`}
        </div>`}
    </div>
  </details>`;
}

/** Claude's final reply exactly as it came back, before any splitting or sorting. */
function OriginalReply({ chatId, turn }) {
  const key = `${chatId}:${turn.turnId}:original`;
  const text = turn.end?.resultText || turn.texts.at(-1) || '';
  if (!text) return null;
  const open = isOpen(key);
  return html`
  <div class="flex flex-col gap-2 pt-1">
    <button type="button" aria-expanded=${open} onClick=${() => toggleOpen(key)}
      class="self-start inline-flex items-center gap-1.5 font-body text-label-md text-dark-on-surface-variant hover:text-dark-on-surface">
      <${Icon} name=${open ? 'expand_less' : 'notes'} size=${16} />${open ? 'Hide original reply' : 'See original reply'}
    </button>
    ${open && html`<div class="rounded-md border border-dark-outline-variant bg-dark-surface-container-lowest px-4 py-3">
      <${Markdown} text=${text} class="font-body text-body-md text-dark-on-surface" onLink=${openLinkedFile} />
    </div>`}
  </div>`;
}
