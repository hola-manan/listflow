// Bottom composer: attachments, prompt, agent/effort, permissions, send/stop.
// (Importance sliders live on each category of a sorted reply.)
import { html, Icon, cx, useState, useEffect, useRef, fileIcon, isImageAttachment } from '../lib.js';
import { S, update, draftOf, send, stop, setChatOption, setChatAgent, toast } from '../state.js';
import { withKeys } from '../keys.js';
import { isMac } from '../shortcuts.js';
import { ImageThumb, pasteImages, imageDrop } from '../images.js';
import { SlashMenu, typedCommand, matchingCommands } from './slash-menu.js';

export const PERMISSIONS = [
  { mode: 'acceptEdits', label: 'Read + Edit', sub: 'Modify repo files without prompts' },
  { mode: 'default', label: 'Ask before shell', sub: 'Confirm before edits and CLI commands' },
  { mode: 'plan', label: 'Read-only', sub: 'Inspect files & propose diffs only' },
  { mode: 'bypassPermissions', label: 'Full access', sub: 'Never ask. Use with care' },
];
const EFFORTS = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']];

function Popover({ open, onClose, children, width = 'w-72' }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const h = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    const k = (e) => e.key === 'Escape' && onClose();
    setTimeout(() => document.addEventListener('mousedown', h));
    document.addEventListener('keydown', k);
    return () => { document.removeEventListener('mousedown', h); document.removeEventListener('keydown', k); };
  }, [open]);
  if (!open) return null;
  return html`<div ref=${ref} role="listbox" class=${`absolute bottom-full left-0 mb-2 ${width} rounded-lg bg-dark-surface-container border border-dark-outline-variant p-1.5 z-30 shadow-lg flex flex-col gap-1 animate-enter`}>${children}</div>`;
}

const Option = ({ on, title, sub, onClick }) => html`
  <button type="button" onClick=${onClick}
    class=${cx('w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-md text-left transition-colors duration-state-change', on ? 'bg-dark-surface-container-high hover:bg-dark-surface-container-highest' : 'hover:bg-dark-surface-container-high')}>
    <div class="flex flex-col">
      <span class="font-body text-label-md text-dark-on-surface">${title}</span>
      ${sub && html`<span class="font-body text-body-sm text-dark-on-surface-variant">${sub}</span>`}
    </div>
    ${on && html`<${Icon} name="check" size=${16} class="text-dark-primary" />`}
  </button>`;

const Chip = ({ icon, iconCls, label, onClick }) => html`
  <button type="button" onClick=${onClick}
    class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-dark-surface-container-low text-dark-on-surface border border-dark-outline-variant hover:bg-dark-surface-container transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
    <${Icon} name=${icon} size=${16} class=${iconCls} />
    <span class="font-body text-label-md">${label}</span>
    <${Icon} name="expand_more" size=${16} class="text-dark-on-surface-variant" />
  </button>`;

const AGENT_NOTES = { claude: 'Anthropic · Agent SDK', antigravity: 'Google · agy CLI · takes over when Claude hits its limit' };
/**
 * What each mode lets Antigravity do. It can't ask before each step, so the asking modes run read-only,
 * and Read + Edit runs no commands (adapters/antigravity.ts).
 */
export const AGY_MODE_NOTES = {
  default: 'Read-only here: Antigravity can’t ask before each step',
  plan: 'Inspect files only',
  acceptEdits: 'Edits files without asking, runs no commands',
  bypassPermissions: 'Edits files and runs commands without asking',
};

function AgentPicker({ chat }) {
  const [open, setOpen] = useState(false);
  const agent = S.app.agents.find((a) => a.id === chat.info.agent) ?? S.app.agents[0];
  if (!agent) return null;
  const model = agent.models.find((m) => m.id === chat.info.model);
  const effort = EFFORTS.find(([e]) => e === (chat.info.effort ?? 'high'));
  const label = `${agent.label}${model ? ` · ${model.label}` : ''} · ${effort?.[1] ?? 'High'} effort`;
  return html`
  <div class="relative">
    <${Chip} icon="auto_awesome" iconCls="text-dark-primary" label=${label} onClick=${() => setOpen(!open)} />
    <${Popover} open=${open} onClose=${() => setOpen(false)} width="w-80">
      <div class="px-2.5 py-1 font-body text-body-sm text-dark-on-surface-variant">Agent</div>
      ${S.app.agents.map((a) => html`<${Option} on=${a.id === agent.id} title=${a.label} sub=${AGENT_NOTES[a.id] ?? ''} onClick=${() => { setChatAgent(a.id); setOpen(false); }} />`)}
      <div class="px-2.5 pt-2 pb-1 font-body text-body-sm text-dark-on-surface-variant">Model</div>
      <${Option} on=${!chat.info.model} title="Default" sub=${`Whatever ${agent.label} is set to`} onClick=${() => setChatOption('model', undefined)} />
      ${agent.models.map((m) => html`<${Option} on=${chat.info.model === m.id} title=${m.label} sub=${m.note} onClick=${() => setChatOption('model', m.id)} />`)}
      <div class="px-2.5 pt-2 pb-1 font-body text-body-sm text-dark-on-surface-variant">Effort</div>
      <div class="grid grid-cols-5 gap-1 px-1 pb-1">
        ${EFFORTS.filter(([e]) => agent.capabilities.efforts.includes(e)).map(([e, l]) => html`
          <button type="button" onClick=${() => setChatOption('effort', e)}
            class=${cx('px-1 py-1.5 rounded font-body text-label-sm border transition-colors duration-state-change', (chat.info.effort ?? 'high') === e ? 'bg-dark-primary text-dark-on-primary border-transparent' : 'bg-dark-surface-container-low text-dark-on-surface border-dark-outline-variant hover:bg-dark-surface-container-high')}>
            ${l.replace('Extra high', 'XHigh')}
          </button>`)}
      </div>
    <//>
  </div>`;
}

/** Signed in to an organization: only the modes its policy allows. */
const isModeAllowed = (p) => !S.app.enterprise || S.app.enterprise.allowedPermissionModes.includes(p.mode);

function PermissionPicker({ chat }) {
  const [open, setOpen] = useState(false);
  const cur = PERMISSIONS.find((p) => p.mode === chat.info.permissionMode) ?? PERMISSIONS[1];
  return html`
  <div class="relative">
    <${Chip} icon="shield_lock" iconCls=${chat.info.permissionMode === 'bypassPermissions' ? 'text-accent' : 'text-dark-on-surface-variant'} label=${`Permissions: ${cur.label}`} onClick=${() => setOpen(!open)} />
    <${Popover} open=${open} onClose=${() => setOpen(false)}>
      <div class="px-2.5 py-1 font-body text-body-sm text-dark-on-surface-variant">Execution permissions</div>
      ${PERMISSIONS.filter(isModeAllowed).map((p) => html`<${Option} on=${p.mode === cur.mode} title=${p.label} sub=${chat.info.agent === 'antigravity' ? AGY_MODE_NOTES[p.mode] : p.sub} onClick=${() => { setChatOption('permissionMode', p.mode); setOpen(false); }} />`)}
    <//>
  </div>`;
}

function AttachPicker({ chatId }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState(null);
  const [q, setQ] = useState('');
  const d = draftOf(chatId);
  const show = async () => {
    if (!S.app.project) { toast('Connect a folder first to attach its files.', 'info'); S.modal = 'folder'; return update(); }
    const opening = !open;
    setOpen(opening);
    // Asked each time it opens: the folder may have another project, or new files, since last time.
    if (opening) { setFiles(null); setFiles(await window.claude.listFiles()); }
  };
  const list = (files ?? []).filter((f) => !q || f.path.toLowerCase().includes(q.toLowerCase())).slice(0, 60);
  const add = (p) => { if (!d.attachments.includes(p)) d.attachments.push(p); setOpen(false); setQ(''); update(); };
  return html`
  <div class="relative">
    <button type="button" aria-label="Attach file" onClick=${show}
      class="inline-flex items-center justify-center w-9 h-9 rounded bg-dark-surface-container-low text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface border border-dark-outline-variant transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
      <${Icon} name="attach_file" />
    </button>
    <${Popover} open=${open} onClose=${() => setOpen(false)} width="w-96">
      <input autofocus value=${q} onInput=${(e) => setQ(e.currentTarget.value)} placeholder=${`Search ${S.app.project?.name ?? ''} files…`}
        class="w-full px-3 py-2 rounded bg-dark-surface-container-lowest text-dark-on-surface placeholder:text-dark-on-surface-variant border border-dark-outline-variant focus:border-dark-primary focus:ring-2 focus:ring-dark-primary/20 focus:outline-none font-mono text-mono-md" />
      <div class="max-h-72 overflow-y-auto flex flex-col">
        ${files == null ? html`<span class="px-2.5 py-2 font-body text-body-sm text-dark-on-surface-variant">Loading…</span>`
          : list.length === 0 ? html`<span class="px-2.5 py-2 font-body text-body-sm text-dark-on-surface-variant">No matching files</span>`
          : list.map((f) => { const ic = fileIcon(f.path); return html`
            <button type="button" onClick=${() => add(f.path)} class="flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-dark-surface-container-high text-left">
              <${Icon} name=${ic.name} size=${15} class=${ic.cls} /><span class="font-mono text-mono-md text-dark-on-surface truncate">${f.path}</span>
            </button>`; })}
      </div>
    <//>
  </div>`;
}

/** How much of the waiting message the banner quotes. */
const PREVIEW_CHARS = 80;
const clipPreview = (text) => (text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text);

export function Composer({ chat }) {
  const id = chat.info.chatId;
  const d = draftOf(id);
  const running = chat.status === 'running' || chat.status === 'waiting';
  const isWaiting = chat.status === 'waiting';
  const ta = useRef(null);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  });
  // The draft as it is when the image has been saved: sending in the meantime replaced it with a new one.
  const addImages = (paths) => {
    const now = draftOf(id);
    for (const p of paths) if (!now.attachments.includes(p)) now.attachments.push(p);
    update();
  };
  const canSend = !!d.text.trim() || d.attachments.some(isImageAttachment);

  // Slash commands: the menu shows while the message is just `/name`; Esc hides it until the name changes.
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(null);
  const typed = typedCommand(d.text);
  const menu = typed != null && dismissed !== d.text ? matchingCommands(chat, typed) : null;
  const isMenuOpen = !!menu && (menu.loading || menu.hasAny || !!menu.error);
  useEffect(() => setSelected(0), [typed]);
  /** Tab puts the command in the box; Enter also sends one that takes nothing after its name. */
  const pick = (c, isSending = false) => {
    d.text = `/${c.name} `;
    if (isSending && !c.argumentHint) { d.text = `/${c.name}`; send(); } else update();
    ta.current?.focus();
  };
  const onMenuKey = (e) => {
    const n = menu.items.length;
    if (e.key === 'ArrowDown' && n) { e.preventDefault(); setSelected((selected + 1) % n); return true; }
    if (e.key === 'ArrowUp' && n) { e.preventDefault(); setSelected((selected - 1 + n) % n); return true; }
    if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && menu.items[selected]) { e.preventDefault(); pick(menu.items[selected], e.key === 'Enter'); return true; }
    if (e.key === 'Escape') { e.preventDefault(); setDismissed(d.text); return true; }
    return false;
  };

  const onKey = (e) => {
    if (S.modal) return; // a dialog's keys are its own, even if focus stayed here
    if (isMenuOpen && !e.isComposing && onMenuKey(e)) return;
    // While the chat works, Enter queues the message: it goes out when the reply ends.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    // Esc in the prompt box stops the reply, unless it's closing one of the composer's menus.
    if (e.key === 'Escape' && running && !e.isComposing && !document.querySelector('[role="listbox"]')) { e.preventDefault(); stop(id); }
  };
  return html`
  <div class="bg-dark-surface border-t border-dark-outline-variant px-6 py-4 shrink-0">
    ${isWaiting && html`
      <div role="status" class="max-w-3xl w-full mx-auto mb-2 flex items-start gap-2 font-body text-body-sm text-dark-on-surface-variant">
        <${Icon} name="progress_activity" size=${15} class="animate-spin text-dark-primary mt-0.5 shrink-0" />
        <span>Weft is still distilling the earlier replies. Your message${chat.pending ? html` <span class="text-dark-on-surface">“${clipPreview(chat.pending)}”</span>` : ''} goes to Claude as soon as they are distilled. Stop cancels it.</span>
      </div>`}
    <div ...${imageDrop(addImages)} class="relative max-w-3xl w-full mx-auto rounded-lg bg-dark-surface-container-lowest border border-dark-outline-variant p-3.5 flex flex-col gap-3">
      ${isMenuOpen && html`<${SlashMenu} ...${menu} selected=${selected} onPick=${(c) => pick(c)} />`}
      ${d.attachments.length > 0 && html`
        <div class="flex flex-wrap items-center gap-2">
          ${d.attachments.map((a) => isImageAttachment(a)
            ? html`<${ImageThumb} key=${a} path=${a} onRemove=${() => { d.attachments = d.attachments.filter((x) => x !== a); update(); }} />`
            : html`
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-dark-surface-container text-dark-on-surface border border-dark-outline-variant">
              <${Icon} name="description" size=${15} class="text-dark-on-surface-variant" />
              <span class="font-body text-label-md" title=${a}>${a.split('/').pop()}</span>
              <button type="button" aria-label=${`Remove ${a}`} onClick=${() => { d.attachments = d.attachments.filter((x) => x !== a); update(); }}
                class="inline-flex items-center justify-center text-dark-on-surface-variant hover:text-dark-on-surface"><${Icon} name="close" size=${15} /></button>
            </span>`)}
        </div>`}
      <textarea id="composer-input" ref=${ta} rows="2" value=${d.text} onInput=${(e) => { d.text = e.currentTarget.value; update(); }} onKeyDown=${onKey}
        onPaste=${(e) => pasteImages(e, addImages)}
        aria-label="Prompt" aria-expanded=${isMenuOpen}
        placeholder=${running ? 'Queue a message for when it’s done…' : 'Prompt your coding agent… / for commands, paste images'}
        class="w-full resize-none border-0 bg-transparent p-0 font-body text-body-lg text-dark-on-surface placeholder:text-dark-on-surface-variant focus:ring-0 focus:outline-none"></textarea>
      <div class="pt-2 border-t border-dark-surface-container flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <${AttachPicker} chatId=${id} />
          <${AgentPicker} chat=${chat} />
          <${PermissionPicker} chat=${chat} />
        </div>
        ${running ? html`
          <div class="flex items-center gap-2">
            ${canSend && html`
              <button type="button" onClick=${send} title="Sends when the reply ends"
                class="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded bg-dark-surface-container text-dark-on-surface hover:bg-dark-surface-container-high border border-dark-outline-variant transition-colors duration-state-change">
                <${Icon} name="schedule_send" /><span class="font-body text-label-lg">Queue</span>
              </button>`}
            <button type="button" onClick=${() => stop(id)} title=${withKeys('Stop', 'stop', isMac)}
              class="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded bg-dark-surface-container text-dark-on-surface hover:bg-dark-surface-container-high border border-dark-outline-variant transition-colors duration-state-change">
              <${Icon} name="stop_circle" class="text-accent" /><span class="font-body text-label-lg">Stop</span>
            </button>
          </div>` : html`
          <button type="button" onClick=${send} disabled=${!canSend}
            class="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded bg-dark-primary text-dark-on-primary hover:bg-dark-primary-container disabled:opacity-50 disabled:cursor-not-allowed transition-colors duration-state-change ease-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
            <span class="font-body text-label-lg">Send</span><${Icon} name="arrow_upward" />
          </button>`}
      </div>
    </div>
  </div>`;
}
