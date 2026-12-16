// Connect folder, Connect Git and Settings dialogs, and the Modal they (and the Keyboard shortcuts dialog) share.
import { html, Icon, cx, useState, useEffect, useLayoutEffect, useRef, fmtSize, fileIcon } from '../lib.js';
import { S, update, refreshApp, resortOpenChats, toast, activeChat, newChat } from '../state.js';
import { ShortcutsModal } from './shortcuts-modal.js';
import { CATEGORIES } from '../categories.js';
import { AGENT_DEFAULT_MODEL, AGENT_VENDORS, sortModelChoices } from '../sorter.js';

/** Categories whose sorted items can go into Claude's history (Bugs & fixes never do), and the default cutoff. */
const HISTORY_CATEGORIES = ['needs_you', 'built', 'findings', 'next'];
const DEFAULT_HISTORY_MIN = 4;

/** After switching project: an empty chat moves to the new folder. */
const moveEmptyChat = async () => { if (activeChat()?.turns.length === 0) await newChat(); };

export const close = () => {
  // Closing the Git dialog while it clones stops the clone, so the project doesn't switch later.
  if (S.modal === 'git') window.claude.cancelGit?.();
  S.modal = null; S.gitProgress = null; update();
};
const inputCls = 'w-full px-3 py-2 rounded bg-dark-surface-container-low text-dark-on-surface border border-dark-outline-variant focus:border-dark-primary focus:ring-2 focus:ring-dark-primary/20 focus:outline-none font-mono text-mono-md';
const selectCls = 'w-full px-3 py-2 pr-8 rounded bg-dark-surface-container-low text-dark-on-surface border border-dark-outline-variant focus:border-dark-primary focus:ring-2 focus:ring-dark-primary/20 focus:outline-none font-body text-body-sm';
const ACCESS = [['full', 'Full access'], ['edit', 'Read + Edit'], ['ask', 'Ask before shell'], ['read', 'Read & reference']];

/** `onClose` runs on Esc, the backdrop and the X; `isClosable` false (while something runs) keeps the dialog up. */
export function Modal({ icon, title, sub, children, footer, onClose = close, isClosable = true, width = 'max-w-md' }) {
  const dismiss = () => isClosable && onClose();
  // Layout effects run as soon as the dialog is on the page, so an Esc pressed right after it appears isn't lost.
  useLayoutEffect(() => {
    const k = (e) => e.key === 'Escape' && dismiss();
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [isClosable, onClose]);
  const panel = useRef(null);
  useLayoutEffect(() => {
    // A shortcut can open a dialog while you type: without taking focus, Esc and Enter would still reach
    // the prompt box behind it (stopping or sending the chat). Give focus back when the dialog closes.
    const opener = document.activeElement;
    if (!panel.current.contains(document.activeElement)) panel.current.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, []);
  return html`
  <div role="dialog" aria-modal="true" onMouseDown=${(e) => e.target === e.currentTarget && dismiss()}
    class="no-drag fixed inset-0 z-50 bg-dark-surface-dim/80 backdrop-blur-[2px] flex items-center justify-center p-4">
    <div ref=${panel} tabIndex="-1" class=${`focus:outline-none w-full ${width} rounded-lg bg-dark-surface-container-lowest border border-dark-outline-variant p-5 flex flex-col gap-4 animate-enter max-h-full overflow-y-auto`}>
      <div class="flex items-start justify-between gap-3 pb-3 border-b border-dark-outline-variant">
        <div class="flex items-center gap-3">
          <span class="inline-flex items-center justify-center w-9 h-9 rounded bg-dark-primary text-dark-on-primary shrink-0"><${Icon} name=${icon} size=${20} /></span>
          <div class="flex flex-col">
            <h2 class="font-headline text-headline-md text-dark-on-surface">${title}</h2>
            <p class="font-body text-body-sm text-dark-on-surface-variant">${sub}</p>
          </div>
        </div>
        <button type="button" aria-label="Close" onClick=${dismiss} disabled=${!isClosable}
          class="disabled:opacity-40 inline-flex items-center justify-center w-8 h-8 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change">
          <${Icon} name="close" />
        </button>
      </div>
      ${children}
      <div class="pt-3 border-t border-dark-outline-variant flex items-center justify-end gap-2">${footer}</div>
    </div>
  </div>`;
}

const Cancel = () => html`<button type="button" onClick=${close}
  class="px-3.5 py-2 rounded bg-dark-surface-container-low text-dark-on-surface hover:bg-dark-surface-container border border-dark-outline-variant font-body text-label-lg transition-colors duration-state-change">Cancel</button>`;
export const Primary = ({ icon, label, onClick, busy, disabled }) => html`<button type="button" onClick=${onClick} disabled=${busy || disabled}
  class="inline-flex items-center gap-1.5 px-4 py-2 rounded bg-dark-primary text-dark-on-primary hover:bg-dark-primary-container disabled:opacity-60 font-body text-label-lg transition-colors duration-state-change">
  <${Icon} name=${busy ? 'progress_activity' : icon} class=${busy ? 'animate-spin' : ''} />${label}</button>`;

const Field = ({ label, children }) => html`<label class="flex flex-col gap-1.5"><span class="font-body text-label-md text-dark-on-surface">${label}</span>${children}</label>`;

function FolderModal() {
  const p = S.app.project;
  const [path, setPath] = useState(p?.path ?? '');
  const [ignore, setIgnore] = useState((p?.ignore ?? ['.git', 'node_modules', 'dist', 'build', '.next', '.venv', '__pycache__']).join(', '));
  const [access, setAccess] = useState(p?.access ?? 'full');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const patterns = () => ignore.split(',').map((s) => s.trim()).filter(Boolean);

  useEffect(() => {
    if (!path.trim()) return setPreview(null);
    const t = setTimeout(async () => {
      try { setPreview(await window.claude.previewFolder(path.trim(), patterns())); } catch (e) { setPreview({ error: e.message }); }
    }, 300);
    return () => clearTimeout(t);
  }, [path, ignore]);

  const browse = async () => { const d = await window.claude.pickFolder(); if (d) setPath(d); };
  const attach = async () => {
    setBusy(true);
    try { await window.claude.connectFolder({ path: path.trim(), ignore: patterns(), access }); await refreshApp(); close(); await moveEmptyChat(); toast(`Connected ${path.trim()}. New chats work there.`, 'info'); }
    catch (e) { toast(e.message); }
    setBusy(false);
  };
  const disconnect = async () => { await window.claude.disconnectProject(); await refreshApp(); close(); await moveEmptyChat(); };

  return html`
  <${Modal} icon="folder_open" title="Connect local folder" sub="Open project files as tabs and reference them in prompts"
    footer=${html`${p && html`<button type="button" onClick=${disconnect} class="mr-auto font-body text-label-md text-dark-on-surface-variant hover:text-accent">Disconnect</button>`}<${Cancel} /><${Primary} icon="folder" label="Attach folder" onClick=${attach} busy=${busy} disabled=${!preview || preview.error} />`}>
    <div class="flex flex-col gap-1.5">
      <span class="font-body text-label-md text-dark-on-surface">Folder path</span>
      <div class="flex items-center gap-2">
        <input type="text" value=${path} onInput=${(e) => setPath(e.currentTarget.value)} placeholder="~/code/my-project" aria-label="Folder path" class=${inputCls} />
        <button type="button" onClick=${browse} class="px-3 py-2 rounded bg-dark-surface-container text-dark-on-surface hover:bg-dark-surface-container-high border border-dark-outline-variant font-body text-label-md shrink-0">Browse</button>
      </div>
    </div>
    <div class="rounded-md bg-dark-surface-container-low border border-dark-outline-variant p-3 flex flex-col gap-2">
      <div class="flex items-center justify-between">
        <span class="font-body text-label-md text-dark-on-surface-variant">Detected files</span>
        ${preview && !preview.error && html`<span class="font-mono text-mono-md text-dark-primary">${preview.total}${preview.truncated ? '+' : ''} files · ${preview.ignoredCount} ignored</span>`}
      </div>
      <div class="flex flex-col gap-1.5 max-h-40 overflow-y-auto">
        ${!preview ? html`<span class="font-body text-body-sm text-dark-on-surface-variant">Choose a folder to preview its files.</span>`
          : preview.error ? html`<span class="font-body text-body-sm text-accent">${preview.error}</span>`
          : preview.sample.slice(0, 12).map((f) => { const ic = fileIcon(f.path); return html`
            <div class="flex items-center justify-between gap-3 text-dark-on-surface">
              <span class="inline-flex items-center gap-2 font-mono text-mono-md min-w-0"><${Icon} name=${ic.name} size=${15} class=${ic.cls} /><span class="truncate">${f.path}</span></span>
              <span class="font-mono text-mono-md text-dark-on-surface-variant shrink-0">${fmtSize(f.size)}</span>
            </div>`; })}
      </div>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <${Field} label="Ignore patterns"><input type="text" value=${ignore} onInput=${(e) => setIgnore(e.currentTarget.value)} class=${inputCls} /><//>
      <${Field} label="Folder access">
        <select value=${access} onChange=${(e) => setAccess(e.currentTarget.value)} class=${selectCls}>
          ${ACCESS.map(([v, l]) => html`<option value=${v}>${l}</option>`)}
        </select>
      <//>
    </div>
  <//>`;
}

const PROVIDERS = [['github', 'GitHub', 'code'], ['gitlab', 'GitLab'], ['bitbucket', 'Bitbucket'], ['ssh', 'SSH URL']];

function GitModal() {
  const p = S.app.project;
  const [provider, setProvider] = useState(p?.git?.provider ?? 'github');
  const [input, setInput] = useState(p?.git?.url ?? '');
  const [branches, setBranches] = useState(null);
  const [branch, setBranch] = useState(p?.git?.branch ?? '');
  const [access, setAccess] = useState(p?.access ?? 'full');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  useEffect(() => {
    setBranches(null); setErr(null);
    if (input.trim().length < 3) return;
    let stale = false; // an answer for older input must not replace a newer one
    const t = setTimeout(async () => {
      try { const b = await window.claude.listBranches(provider, input.trim()); if (stale) return; setBranches(b); if (!b.includes(branch)) setBranch(b[0] ?? ''); }
      catch (e) { if (stale) return; setBranches([]); setErr(e.message); }
    }, 600);
    return () => { stale = true; clearTimeout(t); };
  }, [input, provider]);

  const connect = async () => {
    setBusy(true); setErr(null);
    try {
      const proj = await window.claude.connectGit({ provider, input: input.trim(), branch: branch || undefined, access });
      await refreshApp(); close(); await moveEmptyChat();
      toast(proj.warning ? `Connected ${proj.path}. ${proj.warning}` : `Connected ${proj.path} on ${proj.git.branch}. New chats work there.`, proj.warning ? 'error' : 'info');
    } catch (e) {
      if (S.modal !== 'git') return; // cancelled: the dialog is already gone
      setErr(e.message);
    }
    setBusy(false);
  };
  const placeholder = provider === 'ssh' ? 'git@github.com:owner/repo.git' : `https://${{ github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' }[provider]}/owner/repo.git or owner/repo`;

  return html`
  <${Modal} icon="commit" title="Connect Git repository" sub="Sync a repo and branch into your workspace context"
    footer=${html`<${Cancel} /><${Primary} icon="link" label="Connect repository" onClick=${connect} busy=${busy} disabled=${!input.trim()} />`}>
    <div class="flex flex-wrap gap-2">
      ${PROVIDERS.map(([v, l]) => html`
        <button type="button" onClick=${() => setProvider(v)}
          class=${cx('inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border font-body text-label-md transition-colors duration-state-change',
            provider === v ? 'border-dark-primary text-dark-on-surface bg-dark-surface-container' : 'border-dark-outline-variant text-dark-on-surface-variant hover:bg-dark-surface-container')}>${l}</button>`)}
    </div>
    <${Field} label="Repository URL or slug"><input type="text" value=${input} onInput=${(e) => setInput(e.currentTarget.value)} placeholder=${placeholder} class=${inputCls} /><//>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <${Field} label="Branch">
        ${branches?.length ? html`<select value=${branch} onChange=${(e) => setBranch(e.currentTarget.value)} class=${`${selectCls} font-mono`}>${branches.map((b) => html`<option value=${b}>${b}</option>`)}</select>`
          : html`<input type="text" value=${branch} onInput=${(e) => setBranch(e.currentTarget.value)} placeholder=${branches == null && input.trim() ? 'checking…' : 'default'} class=${inputCls} />`}
      <//>
      <${Field} label="Access scope">
        <select value=${access} onChange=${(e) => setAccess(e.currentTarget.value)} class=${selectCls}>
          ${ACCESS.map(([v, l]) => html`<option value=${v}>${v === 'read' ? 'Read-only' : l}</option>`)}
        </select>
      <//>
    </div>
    ${S.app.recentRepos.length > 0 && html`
      <div class="flex flex-col gap-1.5">
        <span class="font-body text-label-md text-dark-on-surface">Recent repositories</span>
        ${S.app.recentRepos.slice(0, 4).map((r) => html`
          <button type="button" onClick=${() => { setProvider(r.provider); setInput(r.url); setBranch(r.branch); }}
            class="flex items-center justify-between gap-2 px-3 py-2 rounded bg-dark-surface-container-low border border-dark-outline-variant hover:bg-dark-surface-container text-left">
            <span class="inline-flex items-center gap-2 font-mono text-mono-md text-dark-on-surface min-w-0"><${Icon} name="folder" size=${16} class="text-dark-primary" /><span class="truncate">${r.name}</span></span>
            <span class="font-mono text-mono-md text-dark-on-surface-variant shrink-0">${r.branch}</span>
          </button>`)}
      </div>`}
    ${busy && S.gitProgress && html`<p class="font-mono text-mono-md text-dark-on-surface-variant truncate">${S.gitProgress}</p>`}
    ${err && html`<p class="font-body text-body-sm text-accent break-words">${err}</p>`}
    <p class="font-body text-body-sm text-dark-on-surface-variant">Uses your own git and its saved credentials. Repos are cloned to ~/Listflow/repos, and connecting one again brings it up to date.</p>
  <//>`;
}

function SettingsModal() {
  const s = S.app.settings;
  const [key, setKey] = useState('');
  const [name, setName] = useState(s.userName ?? '');
  const [capture, setCapture] = useState(s.captureTraffic ?? true);
  const [autoSwitch, setAutoSwitch] = useState(s.autoSwitchToAgy ?? true);
  const [switchBack, setSwitchBack] = useState(s.switchBackToClaude ?? true);
  const [processed, setProcessed] = useState(s.processedHistory ?? true);
  const [oneHour, setOneHour] = useState(s.cacheOneHour ?? true);
  const [historyMin, setHistoryMin] = useState(() => Object.fromEntries(HISTORY_CATEGORIES.map((c) => [c, s.historyMinImportance?.[c] ?? DEFAULT_HISTORY_MIN])));
  const hasAgy = S.app.agents.some((a) => a.id === 'antigravity');
  // '' = each chat's own agent; per agent, '' = its cheap default model.
  const [sortAgent, setSortAgent] = useState(s.sortWith?.agent ?? '');
  const [sortModels, setSortModels] = useState(() => Object.fromEntries(S.app.agents.map((a) => [a.id, s.sortWith?.models?.[a.id] ?? ''])));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await window.claude.saveSettings({
        userName: name, ...(key ? { apiKey: key } : {}), ...(capture !== s.captureTraffic ? { captureTraffic: capture } : {}),
        autoSwitchToAgy: autoSwitch, switchBackToClaude: switchBack, processedHistory: processed, cacheOneHour: oneHour,
        historyMinImportance: historyMin,
        sortWith: { ...(sortAgent ? { agent: sortAgent } : {}), models: Object.fromEntries(Object.entries(sortModels).filter(([, m]) => m)) },
      });
      await refreshApp(); close();
      const restarted = r?.restarted ?? (key || capture !== s.captureTraffic);
      if (restarted) await resortOpenChats();
      if (restarted) toast('Saved. Listflow restarted its agents: a reply in progress was stopped, and chats continue on your next message.', 'info');
    } catch (e) { toast(e.message); }
    setBusy(false);
  };
  const removeKey = async () => { await window.claude.saveSettings({ apiKey: '' }); await refreshApp(); await resortOpenChats(); };
  return html`
  <${Modal} icon="tune" title="Settings" sub="Sign-in, history, sorting, traffic recording and agent switching"
    footer=${html`<${Cancel} /><${Primary} icon="check" label="Save" onClick=${save} busy=${busy} />`}>
    <${Field} label="Your name"><input type="text" value=${name} onInput=${(e) => setName(e.currentTarget.value)} placeholder="Shown on the user card" class=${inputCls.replace('font-mono text-mono-md', 'font-body text-body-md')} /><//>
    <${Field} label="Anthropic API key">
      <input type="password" value=${key} onInput=${(e) => setKey(e.currentTarget.value)} placeholder=${s.hasApiKey ? '•••••••• saved (paste to replace)' : 'sk-ant-… (empty = use your claude login)'} class=${inputCls} />
    <//>
    ${s.hasApiKey && html`<button type="button" onClick=${removeKey} class="self-start font-body text-label-md text-dark-on-surface-variant hover:text-accent">Remove saved key</button>`}
    <label class="flex items-start gap-2.5 cursor-pointer">
      <input type="checkbox" checked=${capture} onChange=${(e) => setCapture(e.currentTarget.checked)} class="mt-0.5 rounded bg-dark-surface-container-low border-dark-outline text-dark-primary focus:ring-dark-primary" />
      <span class="flex flex-col">
        <span class="font-body text-label-md text-dark-on-surface">Record raw API traffic</span>
        <span class="font-body text-body-sm text-dark-on-surface-variant">Every request and response is saved locally for your processors. Turn off to keep only events.</span>
      </span>
    </label>
    <${Check} checked=${processed} onChange=${setProcessed} title="Send Claude processed history"
      sub="Each earlier turn goes to Claude as what you asked plus the important items sorted from the reply, instead of every message and tool result. Bugs & fixes and narration are left out. Your next message waits until the last reply is sorted. A reply in progress is never changed. Turn off to send the full history." />
    <div class=${cx('flex flex-col gap-1.5 pl-7', !processed && 'opacity-50')}>
      <span class="font-body text-label-md text-dark-on-surface">Importance Claude gets, per category</span>
      <div class="flex flex-wrap gap-3">
        ${HISTORY_CATEGORIES.map((id) => html`
          <label key=${id} class="inline-flex items-center gap-1.5 font-body text-body-sm text-dark-on-surface-variant">
            ${CATEGORIES.find((c) => c.id === id)?.label ?? id}
            <select disabled=${!processed} value=${historyMin[id]} aria-label=${`Lowest importance for ${CATEGORIES.find((c) => c.id === id)?.label ?? id}`}
              onChange=${(e) => setHistoryMin({ ...historyMin, [id]: Number(e.currentTarget.value) })}
              class="rounded bg-dark-surface-container-low text-dark-on-surface border border-dark-outline-variant py-0.5 pl-2 pr-7 font-body text-body-sm focus:ring-dark-primary">
              ${[1, 2, 3, 4, 5].map((n) => html`<option value=${n}>${n === 5 ? '5 only' : `${n}+`}</option>`)}
            </select>
          </label>`)}
      </div>
      <span class="font-body text-body-sm text-dark-on-surface-variant">Applies to replies sorted from now on; earlier turns keep what Claude already has, so its cache stays valid.</span>
    </div>
    <${SortingSection} agentId=${sortAgent} setAgentId=${setSortAgent} models=${sortModels} setModels=${setSortModels} />
    <${Check} checked=${oneHour} onChange=${setOneHour} title="Keep Claude’s cache for an hour"
      sub="Claude reuses the start of the conversation for an hour instead of 5 minutes. Saving it costs a little more (2x instead of 1.25x the input price), and reusing it stays at a tenth." />
    <${Check} checked=${autoSwitch} onChange=${setAutoSwitch} title="Switch to Antigravity when Claude hits its limit"
      sub=${hasAgy ? 'The chat moves to Antigravity with what was said so far, and your request runs again there. Antigravity is Google’s, so the chat goes to Google.' : 'Needs Antigravity’s agy command, which isn’t installed.'} />
    <${Check} checked=${switchBack} disabled=${!autoSwitch} onChange=${setSwitchBack} title="Go back to Claude when its limit resets"
      sub="On your first message after the reset time. Without a reset time, pick Claude in the agent menu." />
    ${S.app.enterprise && html`<${OrganizationSection} ent=${S.app.enterprise} />`}
  <//>`;
}

/** The small inline selects of Settings (as the importance ones). */
const smallSelectCls = 'rounded bg-dark-surface-container-low text-dark-on-surface border border-dark-outline-variant py-0.5 pl-2 pr-7 font-body text-body-sm focus:ring-dark-primary';

/** Which agent sorts replies (default: each chat's own), and the model each agent sorts with (default: its cheap one). */
function SortingSection({ agentId, setAgentId, models, setModels }) {
  const agents = S.app.agents;
  const shown = agentId ? agents.filter((a) => a.id === agentId) : agents;
  const where = agentId ? `Every reply goes to ${AGENT_VENDORS[agentId] ?? agents.find((a) => a.id === agentId)?.label} to be sorted.`
    : 'Each reply is sorted by the agent its chat runs on, so it goes only where the chat already sent it.';
  return html`
  <div class="flex flex-col gap-1.5">
    <label class="flex items-center gap-2 font-body text-label-md text-dark-on-surface">
      Sort replies with
      <select value=${agentId} aria-label="Agent that sorts replies" onChange=${(e) => setAgentId(e.currentTarget.value)} class=${smallSelectCls}>
        <option value="">Each chat’s own agent</option>
        ${agents.map((a) => html`<option value=${a.id}>${a.label}</option>`)}
      </select>
    </label>
    <div class="flex flex-wrap gap-3">
      ${shown.map((a) => html`
        <label key=${a.id} class="inline-flex items-center gap-1.5 font-body text-body-sm text-dark-on-surface-variant">
          ${a.label} model
          <select value=${models[a.id] ?? ''} aria-label=${`Model ${a.label} sorts with`} onChange=${(e) => setModels({ ...models, [a.id]: e.currentTarget.value })} class=${smallSelectCls}>
            ${sortModelChoices(a).map((m, i) => html`<option value=${i === 0 && a.lightModels?.length ? '' : m.id}>${m.label}${i === 0 && a.lightModels?.length ? ' (default)' : m.note ? ` · ${m.note}` : ''}</option>`)}
            <option value=${a.lightModels?.length ? AGENT_DEFAULT_MODEL : ''}>${a.label}’s own default${a.lightModels?.length ? '' : ' (default)'}</option>
          </select>
        </label>`)}
    </div>
    <span class="font-body text-body-sm text-dark-on-surface-variant">${where} Sorting reads the turn and changes nothing, at low effort on a cheap model, so each sort uses a small part of your plan’s limit.</span>
  </div>`;
}

const Check = ({ checked, disabled, onChange, title, sub }) => html`
  <label class=${cx('flex items-start gap-2.5', disabled ? 'opacity-50' : 'cursor-pointer')}>
    <input type="checkbox" checked=${checked} disabled=${disabled} onChange=${(e) => onChange(e.currentTarget.checked)} class="mt-0.5 rounded bg-dark-surface-container-low border-dark-outline text-dark-primary focus:ring-dark-primary" />
    <span class="flex flex-col">
      <span class="font-body text-label-md text-dark-on-surface">${title}</span>
      <span class="font-body text-body-sm text-dark-on-surface-variant">${sub}</span>
    </span>
  </label>`;

/** Only when an organization's server is set up (the enterprise layer is on). */
function OrganizationSection({ ent }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn) => {
    setBusy(true);
    try { await fn(); await refreshApp(); } catch (e) { if (!/\baborted$/.test(e.message)) toast(e.message); } // a cancelled sign-in isn't an error
    setBusy(false);
  };
  const muted = 'font-body text-body-sm text-dark-on-surface-variant';
  const link = 'self-start font-body text-label-md text-dark-on-surface-variant hover:text-accent';
  return html`
  <div class="flex flex-col gap-1.5 pt-2 border-t border-dark-outline-variant">
    <span class="font-body text-label-md text-dark-on-surface">Organization</span>
    ${ent.signIn ? html`
      <span class=${muted}>Confirm this code in the browser window that opened, then sign in with your company account.</span>
      <span class="font-mono text-headline-md text-dark-on-surface tracking-widest">${ent.signIn.userCode}</span>
      <button type="button" onClick=${() => window.claude.enterpriseCancelSignIn()} class=${link}>Cancel sign-in</button>`
    : ent.isSignedIn ? html`
      <span class=${muted}>Signed in as ${ent.user?.email ?? 'you'}${ent.org ? ` at ${ent.org}` : ''}${ent.user?.role ? ` (${ent.user.role})` : ''}.</span>
      <span class=${muted}>Reply sorting: ${ent.hasStructurer ? 'included in your license' : 'not included in your license, so replies show unsorted'}.</span>
      <button type="button" onClick=${() => run(() => window.claude.enterpriseSignOut())} disabled=${busy} class=${link}>Sign out</button>`
    : html`
      <span class=${muted}>Your organization manages Listflow through ${ent.serverUrl}. Sign in to start chats.</span>
      <button type="button" onClick=${() => run(() => window.claude.enterpriseSignIn())} disabled=${busy} class=${link}>Sign in with your company account</button>`}
    ${ent.problem && html`<span class=${muted}>${ent.problem}</span>`}
  </div>`;
}

export function Modals() {
  if (S.modal === 'shortcuts') return html`<${ShortcutsModal} />`;
  if (S.modal === 'folder') return html`<${FolderModal} />`;
  if (S.modal === 'git') return html`<${GitModal} />`;
  if (S.modal === 'settings') return html`<${SettingsModal} />`;
  return null;
}
