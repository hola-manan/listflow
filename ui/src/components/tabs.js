// Browser-style tab strip: chat tabs, file tabs, Side Ask toggle. On Windows
// and Linux the window has no title bar, so the strip's empty space moves it;
// with Side Ask closed, the system's window buttons sit over its right end.
import { html, Icon, cx } from '../lib.js';
import { S, newChat, closeTab, setLayout, update, devRestart } from '../state.js';
import { withKeys } from '../keys.js';
import { isMac } from '../shortcuts.js';

/** Fixed so the system's window buttons line up with it: WINDOW_CONTROLS.height in src/electron/main.ts is this minus the 1px bottom line. */
const TAB_STRIP_HEIGHT = 'h-[43px]';

export function TabBar() {
  return html`
  <header class="${TAB_STRIP_HEIGHT} drag-region bg-dark-surface-container-low border-b border-dark-outline-variant pl-3 flex items-stretch justify-between gap-2 shrink-0">
    <div class="no-drag flex items-end gap-1 min-w-0 overflow-x-auto pt-2" role="tablist" aria-label="Open tabs">
      ${!S.layout.left && html`
        <button type="button" aria-label="Show left sidebar" title=${withKeys('Show left sidebar', 'toggleSidebar', isMac)} onClick=${() => setLayout({ left: true })}
          class="no-drag inline-flex items-center justify-center w-8 h-8 mb-0.5 mr-1 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface border border-dark-outline-variant transition-colors duration-state-change shrink-0">
          <${Icon} name="dock_to_right" />
        </button>`}
      ${S.tabs.map((t) => {
        const on = t.id === S.activeTab;
        const chat = t.kind === 'chat' ? S.chats[t.chatId] : null;
        const needsYou = chat && chat.permissions.length > 0 && !on;
        const running = chat?.status === 'running' || chat?.status === 'waiting';
        return html`
        <div key=${t.id} role="tab" aria-selected=${on} onClick=${() => { S.activeTab = t.id; update(); }}
          onAuxClick=${(e) => e.button === 1 && closeTab(t.id)}
          class=${cx('no-drag group inline-flex items-center gap-2 px-3 py-2 rounded-t shrink-0 cursor-pointer max-w-[240px]',
            on ? 'bg-dark-surface text-dark-on-surface border border-b-0 border-dark-outline-variant' : 'text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change border border-transparent border-b-0')}>
          ${t.kind === 'chat'
            ? html`<${Icon} name=${running ? 'progress_activity' : on ? 'checklist' : 'chat_bubble_outline'} size=${15} class=${cx(on && 'text-dark-primary', running && 'animate-spin text-dark-primary')} />
                   <span class="font-body text-label-md truncate">${chat?.info.title ?? 'Chat'}</span>`
            : html`<${Icon} name="description" size=${15} class="text-accent" />
                   <span class="font-mono text-mono-md truncate">${t.path}</span>`}
          ${needsYou && html`<span class="w-2 h-2 rounded-full bg-accent shrink-0" title="Waiting for you"></span>`}
          <button type="button" aria-label="Close tab" title=${on ? withKeys('Close tab', 'closeTab', isMac) : 'Close tab'} onClick=${(e) => { e.stopPropagation(); closeTab(t.id); }}
            class="inline-flex text-dark-on-surface-variant hover:text-dark-on-surface">
            <${Icon} name="close" size=${14} />
          </button>
        </div>`;
      })}
      <button type="button" aria-label="New chat tab" title=${withKeys('New chat', 'newChat', isMac)} onClick=${() => newChat()}
        class="no-drag inline-flex items-center justify-center w-8 h-8 mb-0.5 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface transition-colors duration-state-change shrink-0">
        <${Icon} name="add" />
      </button>
    </div>
    <div class=${cx('flex items-center gap-2 shrink-0', !S.layout.right && 'clear-window-controls', S.layout.right && 'pr-2')}>
      ${S.app.isDev && html`
        <button type="button" aria-label="Rebuild and restart" title="Rebuild and restart (development only)" disabled=${S.isRestarting} onClick=${devRestart}
          class="no-drag inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface border border-dark-outline-variant transition-colors duration-state-change disabled:opacity-60 disabled:cursor-wait">
          <${Icon} name="restart_alt" size=${15} class=${cx(S.isRestarting && 'animate-spin')} />
          <span class="font-body text-label-md">${S.isRestarting ? 'Rebuilding…' : 'Restart'}</span>
        </button>`}
      ${!S.layout.right && html`
        <button type="button" title=${withKeys('Open Side Ask', 'sideAsk', isMac)} onClick=${() => setLayout({ right: true })}
          class="no-drag inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-dark-surface-container text-dark-on-surface hover:bg-dark-surface-container-high border border-dark-outline-variant transition-colors duration-state-change">
          <${Icon} name="visibility_off" size=${15} class="text-accent" />
          <span class="font-body text-label-md">Side Ask</span>
        </button>`}
    </div>
  </header>`;
}
