// Weft Lean: the tokens processed history keeps out of Claude's requests, put up front. The figures come from the
// engine (src/core/savings.ts): "without" is estimated from each request's size as Claude Code built it, and what
// distilling used is taken off before anything is called saved.
import { html, Icon, cx } from '../lib.js';
import { S, update } from '../state.js';
import { Modal, close } from './modals.js';

const EMPTY = { requests: 0, processedRequests: 0, sentTokens: 0, withoutTokens: 0, distillTokens: 0, distillCostUsd: 0 };

/** Negative when the processed entries came out larger than the turns they replaced (early in a chat). */
export const savedTokens = (s) => s.withoutTokens - s.sentTokens;
export const netSavedTokens = (s) => savedTokens(s) - s.distillTokens;
/** "40% less" or "3% more": the input sent against what Claude Code would have sent. */
export function percentLess(s) {
  if (s.withoutTokens <= 0) return '0% less';
  const p = Math.round((savedTokens(s) / s.withoutTokens) * 100);
  return p >= 0 ? `${p}% less` : `${-p}% more`;
}

/** 950, 12.3k, 1.24M. */
export function fmtTokens(n) {
  const a = Math.abs(n);
  const sign = n < 0 ? '−' : '';
  if (a < 1000) return `${sign}${Math.round(a)}`;
  if (a < 1_000_000) return `${sign}${(a / 1000).toFixed(a < 10_000 ? 1 : 0)}k`;
  return `${sign}${(a / 1_000_000).toFixed(2)}M`;
}

const fmtUsd = (n) => (n >= 0.01 ? `$${n.toFixed(2)}` : n > 0 ? '<$0.01' : '$0');

const chatSavings = (chatId) => S.savings.byChat[chatId] ?? EMPTY;
const openDetails = () => { S.modal = 'savings'; update(); };

/** The rail's headline: net tokens saved across every chat. */
export function SavingsCard() {
  const t = S.savings.total ?? EMPTY;
  const net = netSavedTokens(t);
  return html`
  <button type="button" onClick=${openDetails} aria-label="Tokens saved, details"
    class="w-full text-left rounded-md border border-dark-outline-variant bg-dark-surface-container-lowest hover:bg-dark-surface-container px-3 py-3 flex flex-col gap-1 transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
    <span class="flex items-center gap-1.5 font-body text-label-md text-dark-on-surface-variant">
      <${Icon} name="savings" size=${16} class="text-dark-primary" />Tokens saved, all chats
    </span>
    <span class=${cx('font-headline text-headline-md tabular-nums', net < 0 ? 'text-accent' : 'text-dark-on-surface')} data-testid="savings-total">${fmtTokens(net)}</span>
    <span class="font-body text-body-sm text-dark-on-surface-variant">
      ${t.requests ? `${percentLess(t)} input sent · ${t.requests} request${t.requests === 1 ? '' : 's'}` : 'Shows once Claude has answered with processed history.'}
    </span>
  </button>`;
}

/** A strip above the chat: what this chat has saved so far. */
export function ChatSavingsBar({ chat }) {
  const s = chatSavings(chat.info.chatId);
  const isOff = S.app.settings.processedHistory === false;
  let text;
  if (isOff) text = 'Processed history is off in Settings, so this chat sends its full history and saves nothing.';
  else if (!s.requests) text = 'Savings start from the second message: from then on Claude gets earlier turns as short entries.';
  else if (!s.processedRequests) text = `${fmtTokens(s.sentTokens)} tokens sent with full history so far; savings start once earlier turns are distilled.`;
  return html`
  <div role="status" aria-label="This chat's token savings" class="shrink-0 flex items-center gap-3 px-4 h-10 border-b border-dark-outline-variant bg-dark-surface-container-low">
    <${Icon} name="savings" size=${18} class="text-dark-primary shrink-0" />
    ${text ? html`<span class="font-body text-body-sm text-dark-on-surface-variant truncate">${text}</span>` : html`
      <span class="flex items-baseline gap-1.5 min-w-0">
        <span class=${cx('font-headline text-title-md tabular-nums', netSavedTokens(s) < 0 ? 'text-accent' : 'text-dark-on-surface')} data-testid="chat-saved">${fmtTokens(netSavedTokens(s))}</span>
        <span class="font-body text-body-sm text-dark-on-surface-variant">tokens saved in this chat</span>
      </span>
      <span class="font-body text-body-sm text-dark-on-surface-variant truncate">
        · ${fmtTokens(s.sentTokens)} sent instead of ~${fmtTokens(s.withoutTokens)} (${percentLess(s)})${s.distillTokens ? ` · distilling used ${fmtTokens(s.distillTokens)}` : ''}
      </span>`}
    <button type="button" onClick=${openDetails}
      class="ml-auto shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded font-body text-label-md text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change">
      <${Icon} name="info" size=${15} />How it's counted
    </button>
  </div>`;
}

/** Under a finished reply: what this turn's requests carried. */
export function TurnSaving({ end }) {
  const s = end?.saving;
  if (!s?.requests) return null;
  const calls = `${s.requests} request${s.requests === 1 ? '' : 's'}`;
  const text = s.processedRequests
    ? `This turn sent ${fmtTokens(s.sentTokens)} input tokens instead of ~${fmtTokens(s.withoutTokens)}: ${savedTokens(s) >= 0 ? `${fmtTokens(savedTokens(s))} saved` : `the short entries added ${fmtTokens(-savedTokens(s))}`} (${percentLess(s)}) across ${calls}.`
    : `This turn went with full history (${fmtTokens(s.sentTokens)} input tokens across ${calls})${end.history?.reason ? `: ${end.history.reason}` : ''}.`;
  return html`
  <p class="inline-flex items-start gap-1.5 font-body text-body-sm text-dark-on-surface-variant" data-testid="turn-saving">
    <${Icon} name="savings" size=${15} class=${cx('mt-0.5 shrink-0', s.processedRequests ? 'text-dark-primary' : '')} />${text}
  </p>`;
}

const Row = ({ label, value, strong, hint }) => html`
  <div class="flex items-baseline justify-between gap-4 py-1.5 border-b border-dark-outline-variant last:border-b-0">
    <span class="flex flex-col">
      <span class=${cx('font-body', strong ? 'text-label-lg text-dark-on-surface' : 'text-body-sm text-dark-on-surface-variant')}>${label}</span>
      ${hint && html`<span class="font-body text-body-sm text-dark-on-surface-variant/80">${hint}</span>`}
    </span>
    <span class=${cx('font-mono tabular-nums shrink-0', strong ? 'text-mono-md text-dark-on-surface' : 'text-mono-md text-dark-on-surface-variant')}>${value}</span>
  </div>`;

/** `hints`: explain each row (once per dialog). */
function Breakdown({ title, s, hints }) {
  return html`
  <section class="flex flex-col gap-1">
    <h3 class="font-headline text-title-md text-dark-on-surface">${title}</h3>
    <${Row} label="Claude Code would have sent" value=${`~${fmtTokens(s.withoutTokens)}`} hint=${hints && "Input tokens, estimated from each request's size as Claude Code built it"} />
    <${Row} label="Sent" value=${fmtTokens(s.sentTokens)} hint=${hints && `Input tokens the API counted, across ${s.requests} request${s.requests === 1 ? '' : 's'} (${s.processedRequests} with processed history)`} />
    <${Row} label="Kept out by processed history" value=${`${fmtTokens(savedTokens(s))} (${percentLess(s)})`} hint=${hints && 'Early in a chat the short entries can come out larger than the few turns they replace'} />
    <${Row} label="Used by distilling" value=${`−${fmtTokens(s.distillTokens)}${s.distillCostUsd ? ` · ${fmtUsd(s.distillCostUsd)}` : ''}`} hint=${hints && 'Every token of the jobs that distill replies, on whichever model they ran'} />
    <${Row} label="Net tokens saved" value=${fmtTokens(netSavedTokens(s))} strong />
  </section>`;
}

export function SavingsModal() {
  const chatId = S.tabs.find((t) => t.id === S.activeTab && t.kind === 'chat')?.chatId;
  const chat = chatId ? S.chats[chatId] : null;
  return html`
  <${Modal} icon="savings" title="Tokens saved" sub="What processed history keeps out of Claude's requests" width="max-w-lg"
    footer=${html`<button type="button" onClick=${close}
      class="px-3.5 py-2 rounded bg-dark-surface-container-low text-dark-on-surface hover:bg-dark-surface-container border border-dark-outline-variant font-body text-label-lg transition-colors duration-state-change">Close</button>`}>
    ${chat && html`<${Breakdown} title=${`This chat: ${chat.info.title}`} s=${chatSavings(chatId)} hints />`}
    <${Breakdown} title="All chats" s=${S.savings.total ?? EMPTY} hints=${!chat} />
    <p class="font-body text-body-sm text-dark-on-surface-variant">
      Each time Claude Code calls the model it sends the whole conversation again. Weft swaps the earlier turns for
      short entries built from the distilled lists, so every call carries less. Output tokens don't change and aren't
      counted. Requests from Claude's own sub-agents aren't touched, so they aren't counted either. The
      "would have sent" figure is an estimate; the rest is what the API and the distilling jobs reported.
    </p>
  </${Modal}>`;
}
