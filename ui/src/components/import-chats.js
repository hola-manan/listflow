// The one-time question about bringing in Claude Code chats, and the
// progress of sorting them in the left rail.
import { html, Icon, useState } from '../lib.js';
import { S } from '../state.js';
import { importChats, declineImport } from '../claude-code-import.js';
import { Modal, Primary } from './modals.js';

export function ImportModal() {
  const offer = S.importOffer;
  const [isSortingAll, setSortingAll] = useState(true);
  const [isBusy, setBusy] = useState(false);
  if (S.modal !== 'import' || !offer) return null;
  const run = async () => { setBusy(true); await importChats({ isSortingAll: offer.canSort && isSortingAll }); setBusy(false); };
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  // Imported chats are Claude Code chats: the app says who sorts those (Claude Code unless Settings name another).
  const sorter = S.app.sorters?.claude;
  const onModel = sorter?.isDefaultModel ? 'on a cheap model' : `on ${sorter?.modelLabel ?? 'its default model'}`;
  const cost = S.app.settings.hasApiKey ? 'billed per token on your API key' : `using ${sorter?.isDefaultModel ? 'a little' : 'some'} of your plan’s limit each`;
  return html`
  <${Modal} icon="move_to_inbox" title="Bring in your Claude Code chats" sub="Asked once. You can keep any of them going." isClosable=${!isBusy}
    footer=${html`
      <button type="button" onClick=${declineImport} disabled=${isBusy}
        class="px-3.5 py-2 rounded bg-dark-surface-container-low text-dark-on-surface hover:bg-dark-surface-container border border-dark-outline-variant font-body text-label-lg transition-colors duration-state-change">Don't import</button>
      <${Primary} icon="download" label=${isBusy ? 'Importing…' : 'Import'} onClick=${run} busy=${isBusy} />`}>
    <p class="font-body text-body-md text-dark-on-surface">
      Found ${plural(offer.chatCount, 'chat')} from Claude Code in ${plural(offer.folderCount, 'folder')} on this computer, with ${plural(offer.replyCount, 'reply', 'replies')}.
      They'll appear in Recent lists; sending a message continues the chat in its folder.
    </p>
    ${offer.canSort ? html`
      <label class="flex items-start gap-2.5 cursor-pointer">
        <input type="checkbox" checked=${isSortingAll} onChange=${(e) => setSortingAll(e.currentTarget.checked)}
          class="mt-0.5 rounded bg-transparent border-dark-outline text-dark-primary focus:ring-dark-primary/40" />
        <span class="flex flex-col gap-0.5">
          <span class="font-body text-label-lg text-dark-on-surface">Distill every reply now</span>
          <span class="font-body text-body-sm text-dark-on-surface-variant">
            ${sorter?.agent === 'claude'
              ? `${sorter.label} distills every imported turn ${onModel}, so the turns go back to ${sorter.vendor}, where they went before, ${cost}.`
              : `Sends every imported turn to ${sorter?.vendor} (${sorter?.label}), including file contents and command output Claude saw.`}
            The distilling agent runs read-only in each chat's folder and can read the files there. Three replies are distilled at a time (a fourth place stays free for your live chats), which can take a while; progress shows in the left rail.
            Unticked, each chat's replies are distilled when you open it.
          </span>
        </span>
      </label>`
    : html`<p class="font-body text-body-sm text-dark-on-surface-variant">Your organization’s license doesn’t include reply distilling, so replies show as a plain list.</p>`}
  <//>`;
}

/** "Distilling imports 120/523" while the import's sorting runs. */
export function ImportProgress() {
  const p = S.importProgress;
  if (!p?.total) return null;
  const settled = p.sorted + p.failed;
  const isDone = settled + (p.skipped ?? 0) >= p.total;
  const isPaused = isDone && p.skipped > 0;
  return html`
  <div class="px-2 flex flex-col gap-1.5" role="progressbar" aria-label="Distilling imported replies"
    aria-valuemin="0" aria-valuemax=${p.total} aria-valuenow=${settled}>
    <div class="flex items-center gap-1.5 font-body text-label-md text-dark-on-surface-variant">
      <${Icon} name=${isPaused ? 'pause_circle' : isDone ? 'check_circle' : 'progress_activity'} size=${15} class=${isDone ? 'text-dark-primary' : 'animate-spin text-dark-primary'} />
      <span class="truncate">${isPaused ? 'Distilling paused' : isDone ? 'Imports distilled' : 'Distilling imports'}</span>
      <span class="ml-auto shrink-0 whitespace-nowrap font-mono text-mono-md tabular-nums">${settled}/${p.total}</span>
    </div>
    <div class="h-1 rounded-full bg-dark-surface-container overflow-hidden">
      <div class="h-full bg-dark-primary transition-[width] duration-state-change" style=${`width:${(settled / p.total) * 100}%`}></div>
    </div>
    ${isPaused && html`<span class="font-body text-body-sm text-dark-on-surface-variant">Distilling is off, so ${p.skipped} wait; they're distilled at a later start once it's back.</span>`}
    ${p.failed > 0 && html`<span class="font-body text-body-sm text-dark-on-surface-variant">${p.failed} couldn't be distilled. Each reply is tried twice at most (the next try at the next start), then stays a plain list.</span>`}
  </div>`;
}
