// Right drawer: Side Ask, off-record questions that never enter the main chat.
import { html, Icon, Markdown, useState, useRef, useLayoutEffect, IDE, isImageAttachment } from '../lib.js';
import { ImageThumb, pasteImages, imageDrop } from '../images.js';
import { S, activeChatId, sideAsk, resetSideAsk, setLayout, stop } from '../state.js';
import { withKeys } from '../keys.js';
import { isMac } from '../shortcuts.js';

/** The panel's top inside an IDE: a view title row with small actions, like the editor's own views. */
function IdeHeader({ side, answeredBy }) {
  const action = (icon, label, onClick) => html`
    <button type="button" aria-label=${label} title=${label} onClick=${onClick} class="ide-action"><${Icon} name=${icon} size=${16} /></button>`;
  return html`
  <div class="flex flex-col gap-1 -mx-4 px-4 pb-3 border-b border-dark-outline-variant">
    <div class="ide-view-header flex items-center justify-between -mr-2">
      <span class="ide-view-title">Side Ask</span>
      <div class="flex items-center gap-0.5">
        ${side?.turns.length > 0 && action('delete_sweep', 'Clear Side Ask', resetSideAsk)}
        ${action('chevron_right', 'Collapse Side Ask', () => setLayout({ right: false }))}
      </div>
    </div>
    <p class="font-body text-body-sm text-dark-on-surface-variant">Off-record quick questions${answeredBy ? `, answered by ${answeredBy}` : ''}. They never enter your main chat.</p>
  </div>`;
}

export function SidePanel() {
  const chatId = activeChatId();
  const side = chatId ? S.side[chatId] : null;
  const [q, setQ] = useState('');
  const [images, setImages] = useState([]);
  const addImages = (paths) => setImages((cur) => [...cur, ...paths.filter((p) => !cur.includes(p))]);
  const ref = useRef(null);
  useLayoutEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; });
  const running = side?.status === 'running';
  const answeredBy = S.app.agents?.find((a) => a.id === side?.info?.agent)?.label;
  const submit = (e) => {
    e.preventDefault();
    if ((!q.trim() && !images.length) || running || !chatId) return;
    const [text, sent] = [q, images];
    setQ('');
    setImages([]);
    // Not sent (the box is cleared at once, so it doesn't wait): it comes back to the box.
    sideAsk(text, sent).then((isSent) => { if (!isSent) { setQ(text); setImages(sent); } });
  };
  const answer = (t) => t.end?.resultText || t.texts.at(-1) || '';

  return html`
  <aside aria-label="Side Ask off-record panel" class="bg-dark-surface-container-low border-l border-dark-outline-variant px-4 pb-4 flex flex-col justify-between gap-4 min-h-0 overflow-hidden">
    <div class="flex flex-col gap-4 min-h-0">
      ${IDE ? html`<${IdeHeader} side=${side} answeredBy=${answeredBy} />` : html`
      <div class="window-controls-band drag-region -mx-4 shrink-0"></div>
      <div class="flex items-start justify-between gap-2 pb-3 border-b border-dark-outline-variant">
        <div class="flex flex-col gap-1">
          <div class="flex items-center gap-2">
            <${Icon} name="visibility_off" class="text-accent" />
            <h2 class="font-headline text-title-md text-dark-on-surface">Side Ask</h2>
          </div>
          <p class="font-body text-body-sm text-dark-on-surface-variant">Off-record quick questions${answeredBy ? `, answered by ${answeredBy} with this chat's full context` : ''}. Never counts towards your main chat.</p>
        </div>
        <div class="flex items-center gap-0.5 shrink-0">
          ${side?.turns.length > 0 && html`
            <button type="button" aria-label="Clear Side Ask" title="Clear" onClick=${resetSideAsk}
              class="inline-flex items-center justify-center w-7 h-7 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change">
              <${Icon} name="delete_sweep" />
            </button>`}
          <button type="button" aria-label="Collapse Side Ask" title=${withKeys('Close Side Ask', 'sideAsk', isMac)} onClick=${() => setLayout({ right: false })}
            class="inline-flex items-center justify-center w-7 h-7 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change">
            <${Icon} name="chevron_right" />
          </button>
        </div>
      </div>`}
      <div ref=${ref} class="flex flex-col gap-3 overflow-y-auto min-h-0">
        ${!side?.turns.length ? html`
          <div class="rounded-md border border-dashed border-dark-outline-variant px-4 py-6 flex flex-col items-center text-center gap-1.5">
            <${Icon} name="chat_bubble_outline" size=${22} class="text-dark-on-surface-variant" />
            <span class="font-body text-label-md text-dark-on-surface">No side questions yet</span>
            <span class="font-body text-body-sm text-dark-on-surface-variant">Ask a quick check below without adding to your main list thread.</span>
          </div>` : side.turns.map((t) => html`
          <div key=${t.turnId} class="flex flex-col gap-3">
            <div class="rounded-md bg-dark-surface-container-highest px-3.5 py-2.5 self-end max-w-[90%] flex flex-col items-end gap-2">
              ${t.prompt && html`<p class="font-body text-body-md text-dark-on-surface whitespace-pre-wrap break-words">${t.prompt}</p>`}
              ${t.attachments.some(isImageAttachment) && html`
                <div class="flex flex-wrap justify-end gap-1.5">${t.attachments.filter(isImageAttachment).map((a) => html`<${ImageThumb} key=${a} path=${a} />`)}</div>`}
            </div>
            ${t.running && !t.end ? html`
              <div class="rounded-md bg-dark-surface-container-lowest border border-dark-outline-variant px-3.5 py-3 flex items-center justify-between gap-2">
                <span class="flex items-center gap-2 font-body text-body-md text-dark-on-surface-variant">
                  <${Icon} name="progress_activity" class="text-accent animate-spin" />Thinking off-record...
                </span>
                <button type="button" onClick=${() => stop(side.info.chatId)} class="font-body text-label-md text-dark-on-surface-variant hover:text-dark-on-surface">Stop</button>
              </div>` : html`
              <div class="rounded-md bg-dark-surface-container-lowest border border-dark-outline-variant px-3.5 py-3">
                ${answer(t) ? html`<${Markdown} text=${answer(t)} class="font-body text-body-md text-dark-on-surface-variant" />`
                  : html`<p class="font-body text-body-sm text-dark-on-surface-variant">Stopped.</p>`}
                ${t.errors.map((e) => html`<p class="mt-1 font-body text-body-sm text-accent">${e}</p>`)}
              </div>`}
          </div>`)}
      </div>
    </div>
    <form onSubmit=${submit} ...${imageDrop(addImages)} class="flex flex-col gap-2 pt-3 border-t border-dark-outline-variant shrink-0">
      <label class="flex flex-col gap-1.5 w-full">
        <span class="font-body text-label-md text-dark-on-surface">Ask on the side</span>
        ${images.length > 0 && html`
          <div class="flex flex-wrap gap-1.5">
            ${images.map((p) => html`<${ImageThumb} key=${p} path=${p} size="h-12 w-12" onRemove=${(e) => { e.preventDefault(); setImages(images.filter((x) => x !== p)); }} />`)}
          </div>`}
        <div class="flex items-center gap-2">
          <input id="side-ask-input" type="text" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} onPaste=${(e) => pasteImages(e, addImages)}
            disabled=${!chatId} placeholder="Quick check, or paste an image…"
            class="w-full px-3 py-2 rounded bg-dark-surface-container-lowest text-dark-on-surface placeholder:text-dark-on-surface-variant border border-dark-outline-variant focus:border-dark-primary focus:ring-2 focus:ring-dark-primary/20 focus:outline-none font-body text-body-md" />
          <button type="submit" aria-label="Send Side Ask" disabled=${running || (!q.trim() && !images.length)}
            class="inline-flex items-center justify-center w-9 h-9 rounded bg-dark-secondary text-dark-on-secondary hover:opacity-90 disabled:opacity-50 transition-opacity duration-state-change shrink-0">
            <${Icon} name="send" />
          </button>
        </div>
      </label>
    </form>
  </aside>`;
}
