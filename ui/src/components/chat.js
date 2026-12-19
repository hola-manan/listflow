// The conversation stream: prompts, live work, sorted replies, and the whole-chat view.
import { html, Icon, Markdown, cx, useRef, useLayoutEffect, toolLabel, toolIcon, isImageAttachment } from '../lib.js';
import { ImageThumb } from '../images.js';
import { S, update, draftOf, stop, cancelQueued } from '../state.js';
import { openFile, openLinkedFile } from '../workspace.js';
import { Reply, ErrorNote } from './reply.js';
import { RequestCard } from './requests.js';
import { ViewSwitch, ChatSummary } from './chat-summary.js';
import { PERMISSIONS } from './composer.js';

const agentLabel = (id) => S.app.agents.find((a) => a.id === id)?.label ?? id;
const modeLabel = (mode) => PERMISSIONS.find((p) => p.mode === mode)?.label ?? mode;
const timeOf = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** The chat moved to another agent: why, what happens next, and what the new agent may do. */
function SwitchNote({ sw }) {
  const to = agentLabel(sw.to), from = agentLabel(sw.from);
  const isBackOn = S.app.settings.switchBackToClaude !== false;
  const lines = sw.reason === 'limit' ? [
    `${from} hit its limit, so this chat moved to ${to}.${sw.isRetrying ? ` ${to} is carrying on with your last request.` : ''}`,
    sw.resetsAt ? `${from}’s limit resets ${timeOf(sw.resetsAt)}.${isBackOn ? ` Your first message after that goes back to ${from}.` : ''}` : `Pick ${from} in the agent menu to go back when it’s available again.`,
  ] : sw.reason === 'limit_reset' ? [`${to}’s limit has reset, so this chat is back on ${to}. It has what ${from} did meanwhile.`]
    : [`Moved to ${to}. It has the chat so far.`];
  if (sw.requestedPermissionMode) lines.push(`${to} runs at ${modeLabel(sw.permissionMode)} here: ${modeLabel(sw.requestedPermissionMode)} isn’t allowed for it.`);
  else if (sw.to === 'antigravity' && sw.permissionMode === 'default') lines.push(`In ${modeLabel('default')}, ${to} can only read, because it can’t ask before each step. Pick ${modeLabel('acceptEdits')} to let it edit files.`);
  return html`
  <div role="note" class="rounded-md border border-dark-outline-variant bg-dark-surface-container-low px-3.5 py-2.5 flex gap-2 items-start">
    <${Icon} name="swap_horiz" size=${16} class="text-dark-primary mt-0.5 shrink-0" />
    <div class="flex flex-col gap-0.5 min-w-0">
      ${lines.map((l) => html`<p class="font-body text-body-sm text-dark-on-surface">${l}</p>`)}
      ${sw.reason === 'limit' && sw.message && html`<p class="font-mono text-mono-md text-dark-on-surface-variant break-words">${sw.message}</p>`}
    </div>
  </div>`;
}
const switchesBefore = (chat, i) => (chat.switches ?? []).filter((sw) => sw.beforeTurn === i).map((sw) => html`<${SwitchNote} key=${sw.seq} sw=${sw} />`);

/** In place of the user's message: the agent started this turn itself (a background task it started finished). */
function AgentStartedNote() {
  return html`
  <div class="flex items-center gap-2 text-dark-on-surface-variant">
    <${Icon} name="autorenew" size=${16} />
    <p class="font-body text-label-md">The agent carried on by itself, with no message from you (usually a background task it started has finished).</p>
  </div>`;
}

/** Messages sent while the chat worked: they go out together, as one message, when the reply ends. */
function QueuedMessages({ chat }) {
  if (!chat.queued?.length) return null;
  return html`
  <div class="flex flex-col items-end gap-2">
    ${chat.queued.map((q) => html`
      <div key=${q.queuedId} class="max-w-xl rounded-lg border border-dashed border-dark-outline-variant px-4 py-3 flex items-start gap-3">
        <div class="flex flex-col items-end gap-2 min-w-0">
          ${q.text && html`<p class="font-body text-body-lg text-dark-on-surface-variant whitespace-pre-wrap break-words">${q.text}</p>`}
          ${q.attachments?.some(isImageAttachment) && html`
            <div class="flex flex-wrap justify-end gap-2">${q.attachments.filter(isImageAttachment).map((a) => html`<${ImageThumb} key=${a} path=${a} />`)}</div>`}
        </div>
        <button type="button" aria-label="Remove queued message" title="Remove" onClick=${() => cancelQueued(chat.info.chatId, q.queuedId)}
          class="inline-flex shrink-0 text-dark-on-surface-variant hover:text-dark-on-surface"><${Icon} name="close" size=${16} /></button>
      </div>`)}
    <p class="flex items-center gap-1.5 font-body text-label-md text-dark-on-surface-variant">
      <${Icon} name="schedule_send" size=${15} />Queued: ${chat.queued.length > 1 ? 'they go out together' : 'it goes out'} ${chat.status === 'idle' ? 'with your next message' : 'when this reply ends'}
    </p>
  </div>`;
}

function UserBubble({ turn }) {
  return html`
  <div class="flex justify-end">
    <div class="max-w-xl rounded-lg bg-dark-surface-container-high px-4 py-3 border border-dark-outline-variant">
      ${turn.prompt && html`<p class="font-body text-body-lg text-dark-on-surface whitespace-pre-wrap break-words">${turn.prompt}</p>`}
      ${turn.attachments.some(isImageAttachment) && html`
        <div class=${cx('flex flex-wrap justify-end gap-2', turn.prompt && 'mt-2')}>
          ${turn.attachments.filter(isImageAttachment).map((a) => html`<${ImageThumb} key=${a} path=${a} size="h-24 w-24" />`)}
        </div>`}
      ${turn.attachments.some((a) => !isImageAttachment(a)) && html`
        <div class="mt-2 flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
          ${turn.attachments.filter((a) => !isImageAttachment(a)).map((a) => html`
            <button type="button" onClick=${() => openFile(a)} class="inline-flex items-center gap-1 font-mono text-mono-md text-dark-on-surface-variant hover:text-dark-on-surface">
              <${Icon} name="description" size=${14} />${a.split('/').pop()}
            </button>`)}
        </div>`}
    </div>
  </div>`;
}

function Working({ chat, turn }) {
  const tools = turn.tools.slice(-6);
  const narration = turn.live || turn.texts.at(-1) || '';
  return html`
  <section aria-label="Generating structured list" class="flex flex-col gap-3">
    <div class="flex items-center justify-between gap-3">
      <div class="flex items-center gap-2 min-w-0">
        <span class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-dark-primary text-dark-on-primary shrink-0">
          <${Icon} name="progress_activity" size=${14} class="animate-spin" />
        </span>
        <p class="font-body text-body-md text-dark-on-surface-variant truncate">
          ${chat.permissions.length ? 'Waiting for you' : turn.end ? 'Structuring reply' : turn.tools.length ? 'Working' : 'Thinking'}
        </p>
      </div>
      <button type="button" onClick=${() => stop(chat.info.chatId)}
        class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-dark-surface-container text-dark-on-surface hover:bg-dark-surface-container-high border border-dark-outline-variant font-body text-label-md shrink-0">
        <${Icon} name="stop_circle" size=${15} class="text-accent" /><span>Stop</span>
      </button>
    </div>

    ${(tools.length > 0 || turn.subagentTools > 0) && html`
      <div class="flex flex-wrap gap-1.5">
        ${turn.tools.length > tools.length && html`<span class="font-mono text-mono-md text-dark-on-surface-variant px-1 py-1">+${turn.tools.length - tools.length} earlier</span>`}
        ${tools.map((t) => html`
          <span key=${t.id} title=${JSON.stringify(t.input)} class=${cx('inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-mono text-mono-md max-w-full',
            t.status === 'error' ? 'border-dark-secondary-container text-accent' : 'border-dark-outline-variant text-dark-on-surface-variant bg-dark-surface-container-low')}>
            <${Icon} name=${t.status === 'running' ? 'progress_activity' : toolIcon(t.name)} size=${14} class=${cx(t.status === 'running' && 'animate-spin text-dark-primary')} />
            <span class="truncate">${toolLabel(t.name, t.input, chat.info.cwd)}</span>
          </span>`)}
        ${turn.subagentTools > 0 && html`<span class="font-mono text-mono-md text-dark-on-surface-variant px-1 py-1">+${turn.subagentTools} subagent steps</span>`}
      </div>`}

    ${chat.permissions.map((p) => html`<${RequestCard} key=${p.requestId} chatId=${chat.info.chatId} p=${p} permissionMode=${chat.info.permissionMode} />`)}

    ${narration && html`<p class="font-body text-body-sm text-dark-on-surface-variant line-clamp-3 whitespace-pre-wrap">${narration.slice(-400)}</p>`}

    <div class="flex flex-col gap-2.5" aria-busy="true">
      <div class="rounded-md bg-dark-surface-container-lowest border border-dark-outline-variant p-4 flex flex-col gap-3">
        <div class="flex items-center justify-between gap-4">
          <div class="flex items-center gap-3 flex-1 min-w-0">
            <span class="font-mono text-mono-md text-dark-primary bg-dark-surface-container-low px-2 py-0.5 rounded tabular-nums shrink-0">1</span>
            <div class="h-4 w-3/5 rounded bg-dark-surface-container-highest animate-pulse"></div>
          </div>
          <div class="h-3.5 w-20 rounded bg-dark-surface-container-high animate-pulse shrink-0"></div>
        </div>
        <div class="pt-3 border-t border-dark-surface-container flex flex-col gap-2">
          <div class="h-3.5 w-full rounded bg-dark-surface-container-high animate-pulse"></div>
          <div class="h-3.5 w-5/6 rounded bg-dark-surface-container-high animate-pulse"></div>
        </div>
      </div>
      ${[1, 2].map((i) => html`
        <div class="rounded-md bg-dark-surface-container-lowest border border-dark-outline-variant px-4 py-3.5 flex items-center justify-between gap-4">
          <div class="flex items-center gap-3 flex-1 min-w-0">
            <span class="font-mono text-mono-md text-dark-primary bg-dark-surface-container-low px-2 py-0.5 rounded tabular-nums shrink-0">${i + 1}</span>
            <div class=${`h-4 rounded bg-dark-surface-container-highest animate-pulse ${i === 1 ? 'w-1/2' : 'w-2/3'}`}></div>
          </div>
          <${Icon} name="expand_more" size=${20} class="text-dark-on-surface-variant" />
        </div>`)}
    </div>
    ${turn.errors.map((e) => html`<${ErrorNote} text=${e} />`)}
  </section>`;
}

function Interrupted({ turn }) {
  const text = turn.texts.at(-1);
  return html`
  <section class="flex flex-col gap-2">
    ${text && html`<${Markdown} text=${text} class="font-body text-body-md text-dark-on-surface-variant" onLink=${openLinkedFile} />`}
    <p class="inline-flex items-center gap-1.5 font-body text-body-sm text-dark-on-surface-variant"><${Icon} name="stop_circle" size=${15} class="text-accent" />Stopped before finishing.</p>
  </section>`;
}

const STARTERS = [
  { icon: 'compare_arrows', cls: 'text-dark-primary', title: 'Trace a failing test', sub: 'Inspect stack trace and isolate root cause', prompt: 'Find the failing test in this project, trace it, and isolate the root cause.' },
  { icon: 'checklist', cls: 'text-dark-primary', title: 'Plan a safe refactor', sub: 'Step-by-step diff plan across modules', prompt: 'Propose a safe, reversible refactor plan for the messiest module in this project.' },
  { icon: 'folder_open', cls: 'text-accent', title: 'Audit a repository', sub: 'Scan connected folder for security or perf risks', prompt: 'Audit this repository for security and performance risks.' },
];

function Empty({ chatId }) {
  const fill = (p) => { draftOf(chatId).text = p; update(); document.querySelector('#composer-input')?.focus(); };
  return html`
  <div class="flex-1 px-6 py-12 max-w-3xl w-full mx-auto flex flex-col items-center justify-center text-center gap-6">
    <div class="flex flex-col items-center gap-3">
      <span class="inline-flex items-center justify-center w-12 h-12 rounded-lg bg-dark-surface-container text-dark-primary border border-dark-outline-variant">
        <${Icon} name="format_list_bulleted" size=${24} />
      </span>
      <h1 class="font-headline text-headline-lg text-dark-on-surface">See only what’s important</h1>
      <p class="font-body text-body-md text-dark-on-surface-variant max-w-md">
        Every reply is distilled into what needs you, what was built, findings, next steps and fixes, each with its own Importance filter.
      </p>
      ${!S.app.project && html`
        <button type="button" onClick=${() => { S.modal = 'folder'; update(); }} class="mt-1 inline-flex items-center gap-1.5 font-body text-label-md text-dark-primary hover:underline">
          <${Icon} name="folder_open" size=${16} />Connect a folder to work on a project
        </button>`}
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 w-full text-left">
      ${STARTERS.map((s) => html`
        <button type="button" onClick=${() => fill(s.prompt)}
          class="rounded-md bg-dark-surface-container-lowest hover:bg-dark-surface-container border border-dark-outline-variant p-3.5 flex flex-col gap-1.5 transition-colors duration-state-change">
          <${Icon} name=${s.icon} class=${s.cls} />
          <span class="font-headline text-label-lg text-dark-on-surface">${s.title}</span>
          <span class="font-body text-body-sm text-dark-on-surface-variant">${s.sub}</span>
        </button>`)}
    </div>
  </div>`;
}

export function ChatView({ chat }) {
  const ref = useRef(null);
  const stick = useRef(true);
  const id = chat.info.chatId;
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  const onScroll = (e) => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  if (!chat.turns.length) return html`<div class="flex-1 overflow-y-auto flex">${html`<${Empty} chatId=${id} />`}</div>`;
  const isWholeChat = S.chatView[id] === 'chat' && chat.turns.some((t) => t.reply?.isSorted);
  return html`
  <div ref=${ref} onScroll=${onScroll} class="flex-1 overflow-y-auto">
    <div class="px-6 py-6 max-w-3xl w-full mx-auto flex flex-col gap-6">
      <${ViewSwitch} chat=${chat} />
      ${isWholeChat ? html`<${ChatSummary} chat=${chat} />` : chat.turns.map((t, i) => html`
        <div key=${t.turnId} class="flex flex-col gap-4">
          ${switchesBefore(chat, i)}
          ${t.startedBy === 'agent' ? html`<${AgentStartedNote} />` : !t.retryOf && html`<${UserBubble} turn=${t} />`}
          ${t.reply ? html`<${Reply} chatId=${id} turn=${t} />`
            : t.running ? html`<${Working} chat=${chat} turn=${t} />`
            : html`<${Interrupted} turn=${t} />`}
        </div>`)}
      ${!isWholeChat && switchesBefore(chat, chat.turns.length)}
      <${QueuedMessages} chat=${chat} />
      ${chat.error && html`<${ErrorNote} text=${chat.error} />`}
    </div>
  </div>`;
}
