// The whole chat at a glance (built so far, still open, findings, fixes),
// and the Replies / Whole chat switch. Its sliders show and set the current defaults.
import { html, Icon, cx } from '../lib.js';
import { S, setChatView, setCurrentImportance } from '../state.js';
import { CATEGORIES, rollUp, sortedCount } from '../categories.js';
import { CategorySection } from './reply.js';

export function ViewSwitch({ chat }) {
  const view = S.chatView[chat.info.chatId] ?? 'replies';
  if (!chat.turns.some((t) => t.reply?.isSorted)) return null;
  const tab = (id, icon, label) => html`
    <button type="button" role="tab" aria-selected=${view === id} onClick=${() => setChatView(chat.info.chatId, id)}
      class=${cx('inline-flex items-center gap-1.5 px-3 py-1 rounded font-body text-label-md transition-colors duration-state-change',
        view === id ? 'bg-dark-surface-container-high text-dark-on-surface' : 'text-dark-on-surface-variant hover:text-dark-on-surface')}>
      <${Icon} name=${icon} size=${15} />${label}
    </button>`;
  return html`
  <div role="tablist" aria-label="Chat view" class="self-center inline-flex gap-1 p-1 rounded-md bg-dark-surface-container-low border border-dark-outline-variant">
    ${tab('replies', 'forum', 'Replies')}${tab('chat', 'dashboard', 'Whole chat')}
  </div>`;
}

export function ChatSummary({ chat }) {
  const id = chat.info.chatId;
  const groups = rollUp(chat.turns);
  const { sorted, total } = sortedCount(chat.turns);
  const turnLabel = (turnId) => `Reply ${chat.turns.findIndex((t) => t.turnId === turnId) + 1}`;
  const shown = CATEGORIES.filter((c) => groups[c.id].length > 0);
  return html`
  <section aria-label="Whole chat" class="flex flex-col gap-5">
    <p class="font-body text-body-sm text-dark-on-surface-variant">
      From ${sorted} distilled repl${sorted === 1 ? 'y' : 'ies'}${sorted < total ? ` (${total - sorted} not distilled)` : ''}. Settled questions and next steps drop off.
    </p>
    ${shown.length === 0 && html`<p class="font-body text-body-md text-dark-on-surface-variant">Nothing open, built or found yet.</p>`}
    ${shown.map((c) => html`<${CategorySection} key=${c.id} chatId=${id} category=${c} label=${c.chatLabel} entries=${groups[c.id]} scope="chat" showTurn=${turnLabel}
      importance=${S.importance.current[c.id]} onImportance=${(v) => setCurrentImportance(c.id, v)} />`)}
  </section>`;
}
