// The top of a chat's own editor tab (the IDE): its title, then Past chats and New chat, as the Claude Code extension
// puts them. The editor opens both, each chat in a tab of its own.
import { html, Icon, cx } from '../lib.js';
import { isMac } from '../shortcuts.js';

const hostAction = (action) => window.claude?.hostAction?.(action);

const HeaderButton = ({ icon, label, title, onClick }) => html`
  <button type="button" aria-label=${label} title=${title} onClick=${onClick}
    class="inline-flex items-center gap-1.5 h-7 px-2 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dark-primary">
    <${Icon} name=${icon} size=${16} />
    <span class="font-body text-label-md">${label}</span>
  </button>`;

export function ChatHeader({ chat }) {
  const running = chat?.status === 'running' || chat?.status === 'waiting';
  return html`
  <header class="h-9 shrink-0 flex items-center justify-between gap-2 pl-3 pr-1.5 border-b border-dark-outline-variant bg-dark-surface">
    <span class="flex items-center gap-2 min-w-0">
      <${Icon} name=${running ? 'progress_activity' : 'checklist'} size=${15} class=${cx('text-dark-primary', running && 'animate-spin')} />
      <span class="font-body text-label-md text-dark-on-surface truncate">${chat?.info.title ?? 'Chat'}</span>
    </span>
    <nav aria-label="Chats" class="flex items-center gap-0.5 shrink-0">
      <${HeaderButton} icon="history" label="Past chats" title="Past chats" onClick=${() => hostAction('history')} />
      <${HeaderButton} icon="add" label="New chat" title=${`New chat (${isMac ? '⌘⌥N' : 'Ctrl+Alt+N'})`} onClick=${() => hostAction('newChat')} />
    </nav>
  </header>`;
}
