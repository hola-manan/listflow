// The Keyboard shortcuts dialog: every shortcut in ui/src/keys.js, by group, as keycaps.
import { html } from '../lib.js';
import { SHORTCUTS, SHORTCUT_GROUPS, keyParts } from '../keys.js';
import { isMac } from '../shortcuts.js';
import { isChatPanel } from '../state.js';
import { Modal, Primary, close } from './modals.js';

/** In a chat's own editor tab, the editor's keys handle tabs and side bars, so those aren't listed. */
const shown = () => SHORTCUTS.filter((s) => !(isChatPanel() && s.editorOwns));

export function ShortcutsModal() {
  return html`
  <${Modal} icon="keyboard" title="Keyboard shortcuts" sub=${isMac ? 'Cmd (⌘) shortcuts also work while you type' : 'Ctrl shortcuts also work while you type'} width="max-w-xl"
    footer=${html`<${Primary} icon="check" label="Done" onClick=${close} />`}>
    ${SHORTCUT_GROUPS.filter((g) => shown().some((s) => s.group === g)).map((g) => html`
      <section class="flex flex-col gap-1.5">
        <h3 class="font-headline text-label-lg text-dark-on-surface-variant">${g}</h3>
        ${shown().filter((s) => s.group === g).map((s) => html`
          <div class="flex items-center justify-between gap-4 py-1">
            <span class="font-body text-body-md text-dark-on-surface">${s.label}${s.note && html`<span class="text-dark-on-surface-variant"> · ${s.note}</span>`}</span>
            <span class="flex items-center gap-2 shrink-0">
              ${(s.shownKeys ?? s.keys).map((k, i) => html`${i > 0 && html`<span class="font-body text-body-sm text-dark-on-surface-variant">or</span>`}<${Keys} keys=${k} />`)}
            </span>
          </div>`)}
      </section>`)}
  <//>`;
}

/** One key, as keycaps: ⌘ ⇧ G on a Mac, Ctrl + Shift + G elsewhere. */
const Keys = ({ keys }) => html`
  <span class="inline-flex items-center gap-0.5">
    ${keyParts(keys, isMac).map((p) => html`<kbd class="inline-flex items-center justify-center min-w-gutter-xl px-1.5 py-0.5 rounded bg-dark-surface-container border border-dark-outline-variant font-mono text-mono-md text-dark-on-surface">${p}</kbd>`)}
  </span>`;
