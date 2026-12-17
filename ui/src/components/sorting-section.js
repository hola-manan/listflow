// The "Distill replies with" part of Settings: which agent sorts replies (default: each chat's own), and the model
// each agent sorts with (default: its cheap one).
import { html } from '../lib.js';
import { S } from '../state.js';
import { sortModelChoices } from '../sorter.js';

/** The small inline selects of Settings (sorting, and the importance ones). */
export const smallSelectCls = 'rounded bg-dark-surface-container-low text-dark-on-surface border border-dark-outline-variant py-0.5 pl-2 pr-7 font-body text-body-sm focus:ring-dark-primary';

export function SortingSection({ agentId, setAgentId, models, setModels }) {
  const agents = S.app.agents;
  const picked = agents.find((a) => a.id === agentId);
  const shown = picked ? [picked] : agents;
  return html`
  <div class="flex flex-col gap-1.5">
    <label class="flex items-center gap-2 font-body text-label-md text-dark-on-surface">
      Distill replies with
      <select value=${agentId} aria-label="Agent that distills replies" onChange=${(e) => setAgentId(e.currentTarget.value)} class=${smallSelectCls}>
        <option value="">Each chat’s own agent</option>
        ${agents.map((a) => html`<option value=${a.id}>${a.label}</option>`)}
      </select>
    </label>
    <div class="flex flex-wrap gap-3">
      ${shown.map((a) => html`
        <label key=${a.id} class="inline-flex items-center gap-1.5 font-body text-body-sm text-dark-on-surface-variant">
          ${a.label} model
          <select value=${models[a.id] ?? ''} aria-label=${`Model ${a.label} distills with`} onChange=${(e) => setModels({ ...models, [a.id]: e.currentTarget.value })} class=${smallSelectCls}>
            ${sortModelChoices(a).map((o) => html`<option value=${o.value}>${o.label}</option>`)}
          </select>
        </label>`)}
    </div>
    <span class="font-body text-body-sm text-dark-on-surface-variant">${whereRepliesGo(picked)} ${costNote(shown, models)}</span>
  </div>`;
}

function whereRepliesGo(picked) {
  return picked
    ? `Every reply goes to ${picked.vendor ?? picked.label} to be distilled.`
    : 'Each reply is distilled by the agent its chat runs on, so it goes only where the chat already sent it.';
}

/** Says "cheap model" only while every agent shown sorts on its cheap default; the API key is Anthropic's, so Claude only. */
function costNote(shown, models) {
  const isCheap = shown.every((a) => !models[a.id] && a.lightModels?.length);
  const isBilledPerToken = S.app.settings.hasApiKey && shown.every((a) => a.id === 'claude');
  const cost = isBilledPerToken ? 'is billed per token on your API key' : `uses ${isCheap ? 'a small part' : 'part'} of your plan’s limit`;
  return `Distilling reads the turn and changes nothing, at low effort${isCheap ? ' on a cheap model' : ''}, so each reply ${cost}.`;
}
