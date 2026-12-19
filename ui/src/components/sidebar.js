// Left thread rail: brand, New Chat, Recent lists or the folder's file tree, Project context, user card.
import { html, Icon, cx, confirmAction } from '../lib.js';
import { S, newChat, openChat, deleteChat, activeChatId, setLayout, update, connectGit, isLean } from '../state.js';
import { SavingsCard } from './savings.js';
import { FileTree } from './file-tree.js';
import { ImportProgress } from './import-chats.js';
import { withKeys } from '../keys.js';
import { isMac } from '../shortcuts.js';

/** Recent lists shows this many chats, newest first (imported Claude Code chats included). */
const RECENT_LISTS_LIMIT = 100;

const chatIcon = (title) => {
  const t = title.toLowerCase();
  if (/\b(bug|fix|race|error|crash|fail)/.test(t)) return 'bug_report';
  if (/\b(db|database|postgres|sql|migrat|schema)/.test(t)) return 'database';
  if (/\b(upgrade|router|depend|version)/.test(t)) return 'account_tree';
  if (/\b(test|spec)/.test(t)) return 'science';
  return 'checklist';
};

const ContextButton = ({ icon, label, onClick, connected }) => html`
  <button type="button" onClick=${onClick}
    class="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded bg-dark-surface-container-lowest text-dark-on-surface hover:bg-dark-surface-container border border-dark-outline-variant transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
    <span class="flex items-center gap-2 min-w-0">
      <${Icon} name=${icon} size=${16} class="text-dark-primary shrink-0" />
      <span class="font-body text-label-md truncate">${label}</span>
    </span>
    <${Icon} name=${connected ? 'sync_alt' : 'add'} size=${16} class="text-dark-on-surface-variant shrink-0" />
  </button>`;

/** Switches the middle of the rail between Recent lists and the file tree. */
function RailSwitch() {
  const view = S.layout.sidebarView;
  const option = (id, icon, label) => html`
    <button type="button" role="tab" aria-selected=${view === id} onClick=${() => setLayout({ sidebarView: id })}
      class=${cx('flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-1 rounded-sm font-body text-label-md transition-colors duration-state-change',
        view === id ? 'bg-dark-surface-container-high text-dark-on-surface' : 'text-dark-on-surface-variant hover:text-dark-on-surface')}>
      <${Icon} name=${icon} size=${15} />${label}
    </button>`;
  return html`
  <div role="tablist" aria-label="Show in sidebar" class="flex gap-0.5 p-0.5 rounded bg-dark-surface-container-lowest border border-dark-outline-variant">
    ${option('chats', 'checklist', 'Lists')}${option('files', 'folder', 'Files')}
  </div>`;
}

function RecentLists() {
  const active = activeChatId();
  const chats = S.app.chats.filter((c) => c.title !== 'New chat').slice(0, RECENT_LISTS_LIMIT);
  if (chats.length === 0) return html`
    <div class="rounded-md border border-dashed border-dark-outline-variant px-3 py-4 flex flex-col items-center text-center gap-1.5">
      <${Icon} name="checklist" size=${20} class="text-dark-on-surface-variant" />
      <span class="font-body text-label-md text-dark-on-surface">No saved lists yet</span>
      <span class="font-body text-body-sm text-dark-on-surface-variant">Your structured replies will appear here.</span>
    </div>`;
  return chats.map((c) => {
    const on = c.chatId === active;
    return html`
    <div key=${c.chatId} class=${cx('group flex items-center gap-2.5 px-2.5 py-2 rounded cursor-pointer transition-colors duration-state-change',
      on ? 'bg-dark-surface-container text-dark-on-surface border border-dark-outline-variant' : 'text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface border border-transparent')}
      onClick=${() => openChat(c.chatId)} title=${`${c.title}\n${c.cwd}`}>
      <${Icon} name=${chatIcon(c.title)} size=${16} class=${cx('shrink-0', on && 'text-dark-primary')} />
      <span class="font-body text-body-md truncate flex-1">${c.title}</span>
      <button type="button" aria-label="Delete chat" class="hidden group-hover:inline-flex text-dark-on-surface-variant hover:text-accent"
        onClick=${async (e) => { e.stopPropagation(); if (await confirmAction(`Delete "${c.title}"? Its logs are deleted too.`, 'Delete')) deleteChat(c.chatId); }}>
        <${Icon} name="delete" size=${16} />
      </button>
    </div>`;
  });
}

export function Sidebar() {
  const p = S.app.project;
  const name = S.app.settings.userName || 'You';
  const initials = name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

  return html`
  <aside class="bg-dark-surface-container-low border-r border-dark-outline-variant p-4 flex flex-col justify-between gap-6 min-h-0 overflow-hidden">
    <div class="flex flex-col gap-5 min-h-0">
      <div class="flex items-center justify-between gap-2 px-1">
        <div class="flex items-center gap-2">
          <span class="inline-flex items-center justify-center w-8 h-8 rounded bg-dark-primary text-dark-on-primary"><${Icon} name="format_list_bulleted" /></span>
          <span class="font-headline text-title-md text-dark-on-surface">${S.app.appName ?? 'Weft'}</span>
        </div>
        <div class="flex items-center gap-1.5">
          <span class="font-mono text-mono-md text-dark-on-surface-variant bg-dark-surface-container px-2 py-0.5 rounded-full">v0.2</span>
          <button type="button" aria-label="Collapse left sidebar" title=${withKeys('Hide left sidebar', 'toggleSidebar', isMac)} onClick=${() => setLayout({ left: false })}
            class="inline-flex items-center justify-center w-7 h-7 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change">
            <${Icon} name="chevron_left" />
          </button>
        </div>
      </div>

      <button type="button" onClick=${() => newChat()} title=${withKeys('New chat', 'newChat', isMac)}
        class="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded bg-dark-surface-container-lowest text-dark-on-surface hover:bg-dark-surface-container border border-dark-outline-variant transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
        <${Icon} name="add" class="text-dark-primary" />
        <span class="font-body text-label-lg">New chat</span>
      </button>

      ${isLean() && html`<${SavingsCard} />`}

      <div class="flex flex-col gap-2 min-h-0">
        <${RailSwitch} />
        ${S.layout.sidebarView === 'files'
          ? html`<nav aria-label="Files" class="flex flex-col min-h-0 overflow-y-auto -mx-1 px-1"><${FileTree} /></nav>`
          : html`<nav aria-label="Recent lists" class="flex flex-col gap-1.5 min-h-0 overflow-y-auto -mx-1 px-1"><${RecentLists} /></nav>`}
      </div>

      <${ImportProgress} />
      <div class="pt-4 border-t border-dark-outline-variant flex flex-col gap-2">
        <span class="px-2 font-body text-label-md text-dark-on-surface-variant">Project context</span>
        <${ContextButton} icon="folder_open" label=${p ? `Folder: ${p.name}/` : 'Connect folder'} connected=${!!p} onClick=${() => { S.modal = 'folder'; update(); }} />
        <${ContextButton} icon="commit" label=${p?.git ? `Git: ${p.name} (${p.git.branch})` : 'Connect Git'} connected=${!!p?.git} onClick=${connectGit} />
      </div>
    </div>

    <div class="pt-4 border-t border-dark-outline-variant flex items-center justify-between gap-2 px-1">
      <div class="flex items-center gap-2.5 min-w-0">
        <div class="w-8 h-8 rounded-full bg-dark-primary text-dark-on-primary flex items-center justify-center font-headline text-label-md shrink-0">${initials}</div>
        <div class="flex flex-col min-w-0">
          <span class="font-body text-label-md text-dark-on-surface truncate">${name}</span>
          <span class="font-body text-body-sm text-dark-on-surface-variant truncate">${S.app.settings.hasApiKey ? 'API key' : 'Claude login'}</span>
        </div>
      </div>
      <div class="flex items-center gap-0.5 shrink-0">
        <button type="button" aria-label="Keyboard shortcuts" title=${withKeys('Keyboard shortcuts', 'help', isMac)} onClick=${() => { S.modal = 'shortcuts'; update(); }}
          class="inline-flex items-center justify-center w-8 h-8 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change">
          <${Icon} name="keyboard" />
        </button>
        <button type="button" aria-label="Settings" title=${withKeys('Settings', 'settings', isMac)} onClick=${() => { S.modal = 'settings'; update(); }}
          class="inline-flex items-center justify-center w-8 h-8 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change">
          <${Icon} name="tune" />
        </button>
      </div>
    </div>
  </aside>`;
}
