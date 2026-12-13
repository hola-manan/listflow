// Cards for when the agent stops to ask you something: a permission request,
// a question with options (AskUserQuestion), or a plan to approve (ExitPlanMode).
import { html, Icon, Markdown, cx, useState } from '../lib.js';
import { respondPermission } from '../state.js';

/** What Claude reads for a question nobody answered. */
const NO_PREFERENCE = '[No preference]';
const DEFAULT_PLAN_FEEDBACK = "Keep planning; don't start yet.";
const DETAIL_MAX_CHARS = 4000;

const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded font-body text-label-md transition-colors duration-state-change border';
const primaryBtn = `${btn} bg-dark-primary text-dark-on-primary border-transparent hover:bg-dark-primary-container disabled:opacity-50 disabled:cursor-not-allowed`;
const quietBtn = `${btn} bg-dark-surface-container-low text-dark-on-surface border-dark-outline-variant hover:bg-dark-surface-container`;

export function RequestCard({ chatId, p, permissionMode }) {
  if (p.toolName === 'AskUserQuestion' && isWellFormed(p.input?.questions)) return html`<${QuestionCard} chatId=${chatId} p=${p} />`;
  if (p.toolName === 'ExitPlanMode') return html`<${PlanCard} chatId=${chatId} p=${p} isPlanMode=${permissionMode === 'plan'} />`;
  return html`<${PermissionCard} chatId=${chatId} p=${p} />`;
}

/** Anything else falls back to the plain card, which shows the raw input. */
const isWellFormed = (questions) => Array.isArray(questions) && questions.length > 0
  && questions.every((q) => typeof q?.question === 'string' && Array.isArray(q.options) && q.options.every((o) => typeof o?.label === 'string'));

const Card = ({ icon, title, children }) => html`
  <div class="rounded-md bg-dark-surface-container-lowest border border-accent/60 p-4 flex flex-col gap-3 animate-enter">
    <div class="flex items-center gap-2">
      <${Icon} name=${icon} size=${18} class="text-accent" />
      <span class="font-headline text-title-md text-dark-on-surface">${title}</span>
    </div>
    ${children}
  </div>`;

function PermissionCard({ chatId, p }) {
  const i = p.input ?? {};
  const detail = i.command ?? i.file_path ?? i.notebook_path ?? i.url ?? JSON.stringify(i, null, 2);
  return html`
  <${Card} icon="shield_lock" title=${p.title ?? `Claude wants to use ${p.toolName}`}>
    <pre class="font-mono text-mono-md text-dark-on-surface bg-dark-surface-container-low border border-dark-outline-variant rounded px-3 py-2 whitespace-pre-wrap break-all max-h-48 overflow-auto">${String(detail).slice(0, DETAIL_MAX_CHARS)}</pre>
    <div class="flex flex-wrap gap-2">
      <button type="button" onClick=${() => respondPermission(chatId, p.requestId, 'allow')} class=${primaryBtn}><${Icon} name="check" size=${16} />Allow</button>
      <button type="button" onClick=${() => respondPermission(chatId, p.requestId, 'allow_always')} class=${quietBtn}>Always allow</button>
      <button type="button" onClick=${() => respondPermission(chatId, p.requestId, 'deny')} class=${`${quietBtn} !text-accent`}><${Icon} name="block" size=${16} />Deny</button>
    </div>
  <//>`;
}

// ── AskUserQuestion ──

function QuestionCard({ chatId, p }) {
  const questions = p.input.questions;
  const [picked, setPicked] = useState(() => questions.map(() => []));
  const [other, setOther] = useState(() => questions.map(() => ''));
  const answerOf = (i) => other[i].trim() || picked[i].join(', ');
  const toggle = (i, label) => setPicked(picked.map((labels, j) => {
    if (j !== i) return labels;
    if (!questions[i].multiSelect) return labels[0] === label ? [] : [label];
    return labels.includes(label) ? labels.filter((l) => l !== label) : [...labels, label];
  }));
  const submit = (skipAll) => {
    const answers = {};
    const annotations = {};
    questions.forEach((q, i) => {
      const answer = skipAll ? '' : answerOf(i);
      answers[q.question] = answer || NO_PREFERENCE;
      if (!answer) annotations[q.question] = { unanswered: 'skipped' };
    });
    respondPermission(chatId, p.requestId, 'allow', { answers, ...(Object.keys(annotations).length ? { annotations } : {}) });
  };
  const answered = questions.filter((_, i) => answerOf(i)).length;
  return html`
  <${Card} icon="help" title=${questions.length > 1 ? `Claude has ${questions.length} questions` : 'Claude has a question'}>
    ${questions.map((q, i) => html`
      <${Question} q=${q} picked=${picked[i]} other=${other[i]}
        onPick=${(label) => toggle(i, label)} onOther=${(text) => setOther(other.map((t, j) => (j === i ? text : t)))} />`)}
    <div class="flex flex-wrap items-center gap-2">
      <button type="button" disabled=${answered === 0} onClick=${() => submit(false)} class=${primaryBtn}>
        <${Icon} name="send" size=${16} />${answered < questions.length && answered > 0 ? `Send (${questions.length - answered} skipped)` : 'Send answers'}
      </button>
      <button type="button" onClick=${() => submit(true)} class=${quietBtn}>Skip</button>
    </div>
  <//>`;
}

function Question({ q, picked, other, onPick, onOther }) {
  const preview = q.options.find((o) => picked.includes(o.label))?.preview;
  return html`
  <fieldset class="flex flex-col gap-2">
    <legend class="flex items-center gap-2 mb-1.5">
      ${q.header && html`<span class="font-mono text-mono-md text-dark-primary bg-dark-surface-container-low px-2 py-0.5 rounded">${q.header}</span>`}
      <span class="font-body text-body-md text-dark-on-surface">${q.question}</span>
    </legend>
    <div role=${q.multiSelect ? 'group' : 'radiogroup'} aria-label=${q.question} class="grid grid-cols-1 sm:grid-cols-2 gap-2">
      ${q.options.map((o) => {
        const on = picked.includes(o.label);
        return html`
        <button type="button" role=${q.multiSelect ? 'checkbox' : 'radio'} aria-checked=${on} onClick=${() => onPick(o.label)}
          class=${cx('text-left rounded-md border px-3 py-2 flex gap-2 items-start transition-colors duration-state-change',
            on ? 'border-dark-primary bg-dark-surface-container' : 'border-dark-outline-variant bg-dark-surface-container-low hover:bg-dark-surface-container')}>
          <${Icon} name=${q.multiSelect ? (on ? 'check_box' : 'check_box_outline_blank') : (on ? 'radio_button_checked' : 'radio_button_unchecked')} size=${16} class=${cx('mt-0.5', on ? 'text-dark-primary' : 'text-dark-on-surface-variant')} />
          <span class="flex flex-col">
            <span class="font-body text-label-md text-dark-on-surface">${o.label}</span>
            ${o.description && html`<span class="font-body text-body-sm text-dark-on-surface-variant">${o.description}</span>`}
          </span>
        </button>`;
      })}
    </div>
    ${preview && html`<pre class="font-mono text-mono-md text-dark-on-surface bg-dark-surface-container-low border border-dark-outline-variant rounded px-3 py-2 whitespace-pre-wrap max-h-48 overflow-auto">${preview}</pre>`}
    <input type="text" value=${other} onInput=${(e) => onOther(e.currentTarget.value)} placeholder="Or type your own answer"
      aria-label=${`Your own answer to: ${q.question}`}
      class="w-full px-3 py-1.5 rounded bg-dark-surface-container-lowest text-dark-on-surface placeholder:text-dark-on-surface-variant border border-dark-outline-variant focus:border-dark-primary focus:ring-2 focus:ring-dark-primary/20 focus:outline-none font-body text-body-sm" />
  </fieldset>`;
}

// ── ExitPlanMode ──

function PlanCard({ chatId, p, isPlanMode }) {
  const [isGivingFeedback, setGivingFeedback] = useState(false);
  const [feedback, setFeedback] = useState('');
  const plan = p.plan ?? (typeof p.input?.plan === 'string' ? p.input.plan : '');
  return html`
  <${Card} icon="checklist" title="Claude's plan is ready for review">
    ${plan ? html`<div class="max-h-96 overflow-auto rounded bg-dark-surface-container-low border border-dark-outline-variant px-3 py-2">
        <${Markdown} text=${plan} class="font-body text-body-md text-dark-on-surface" /></div>`
      : html`<p class="font-body text-body-sm text-dark-on-surface-variant">Claude wants to stop planning and start working.</p>`}
    ${isPlanMode && html`<p class="font-body text-body-sm text-dark-on-surface-variant">Approving ends plan mode: Claude starts working and asks before edits and commands.</p>`}
    ${isGivingFeedback && html`
      <textarea rows="3" value=${feedback} onInput=${(e) => setFeedback(e.currentTarget.value)} placeholder="What should change in the plan?" aria-label="Plan feedback"
        class="w-full px-3 py-2 rounded bg-dark-surface-container-lowest text-dark-on-surface placeholder:text-dark-on-surface-variant border border-dark-outline-variant focus:border-dark-primary focus:outline-none font-body text-body-md"></textarea>`}
    <div class="flex flex-wrap gap-2">
      <button type="button" onClick=${() => respondPermission(chatId, p.requestId, 'allow')} class=${primaryBtn}><${Icon} name="check" size=${16} />Approve plan</button>
      ${isGivingFeedback
        ? html`<button type="button" onClick=${() => respondPermission(chatId, p.requestId, 'deny', { message: feedback.trim() || DEFAULT_PLAN_FEEDBACK })} class=${quietBtn}><${Icon} name="send" size=${16} />Send feedback</button>`
        : html`<button type="button" onClick=${() => setGivingFeedback(true)} class=${quietBtn}><${Icon} name="edit_note" size=${16} />Keep planning</button>`}
    </div>
  <//>`;
}
