// Root layout: three zones (left rail · tabs + content + composer · Side Ask).
import { html, render, Icon, IDE } from './lib.js';
import { S, onChange, init, activeChat, dismissToast, isChatPanel, focusComposer, isLean } from './state.js';
import { ChatSavingsBar, SavingsModal } from './components/savings.js';
import { Sidebar } from './components/sidebar.js';
import { TabBar } from './components/tabs.js';
import { ChatHeader } from './components/chat-header.js';
import { ChatView } from './components/chat.js';
import { Composer } from './components/composer.js';
import { FileView } from './components/file.js';
import { SidePanel } from './components/side.js';
import { Modals } from './components/modals.js';
import { refreshTreeOnTurnEnd } from './workspace.js';
import { offerImport } from './claude-code-import.js';
import { ImportModal } from './components/import-chats.js';
import { ImageViewer } from './images.js';
import { installShortcuts } from './shortcuts.js';

function Toast() {
  if (!S.toast) return null;
  const info = S.toast.kind === 'info';
  return html`
  <div role="status" title="Click to dismiss" onClick=${dismissToast} class="fixed top-14 left-1/2 -translate-x-1/2 z-50 max-w-lg cursor-pointer rounded-md border px-4 py-2.5 shadow-lg flex items-center gap-2 animate-enter
    ${info ? 'bg-dark-surface-container-high border-dark-outline-variant text-dark-on-surface' : 'bg-dark-secondary-container border-dark-secondary-container text-dark-on-secondary-container'}">
    <${Icon} name=${info ? 'info' : 'error'} size=${16} class=${info ? 'text-dark-primary' : ''} />
    <span class="font-body text-body-sm whitespace-pre-wrap break-words min-w-0">${S.toast.message}</span>
  </div>`;
}

function App() {
  if (!S.ready) return html`<div class="h-full flex items-center justify-center text-dark-on-surface-variant font-body text-body-md">Starting…</div>`;
  const tab = S.tabs.find((t) => t.id === S.activeTab);
  const chat = activeChat();
  // Inside an IDE the side columns are as narrow as the editor's own side bars.
  const [leftW, rightW] = IDE ? ['220px', '300px'] : ['248px', '340px'];
  // A tab of its own for one chat (the IDE): the editor shows the chat list and the tabs.
  const single = isChatPanel();
  const left = S.layout.left && !single;
  const cols = `${left ? `${leftW} ` : ''}minmax(0,1fr)${S.layout.right ? ` ${rightW}` : ''}`;
  return html`
  <div class="h-full grid" style=${`grid-template-columns:${cols}`}>
    ${left && html`<${Sidebar} />`}
    <main class="flex flex-col bg-dark-surface min-w-0 min-h-0">
      ${single ? chat && html`<${ChatHeader} chat=${chat} />` : html`<${TabBar} />`}
      ${isLean() && chat && tab?.kind === 'chat' && html`<${ChatSavingsBar} chat=${chat} />`}
      ${tab?.kind === 'file' ? html`<${FileView} path=${tab.path} />` : chat ? html`<${ChatView} key=${chat.info.chatId} chat=${chat} />` : html`<div class="flex-1"></div>`}
      ${chat && tab?.kind === 'chat' && html`<${Composer} key=${chat.info.chatId} chat=${chat} />`}
    </main>
    ${S.layout.right && html`<${SidePanel} key=${chat?.info.chatId ?? ''} />`}
  </div>
  <${Modals} />
  ${S.modal === 'savings' && html`<${SavingsModal} />`}
  <${ImportModal} />
  <${ImageViewer} />
  <${Toast} />`;
}

installShortcuts();

// A file or link dropped anywhere else would navigate the window away from the app: only the composer and Side Ask
// take drops (their own handlers run first and mark theirs as handled).
for (const type of ['dragover', 'drop']) {
  document.addEventListener(type, (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    if (type === 'dragover' && e.dataTransfer) e.dataTransfer.dropEffect = 'none';
  });
}

const root = document.getElementById('app');
let lastModal = null;
const draw = () => {
  render(html`<${App} />`, root);
  // In a chat's own tab (the IDE), a dialog closing puts the cursor back in the composer. The desktop app's dialogs
  // give focus back to what opened them (Modal).
  if (lastModal && !S.modal && isChatPanel()) focusComposer();
  lastModal = S.modal;
};
onChange(draw);
draw();

if (!window.claude) {
  // Opened in a plain browser (e.g. while designing): use a fake engine.
  const { installMock } = await import('./mock.js');
  installMock();
}
init().then(refreshTreeOnTurnEnd).then(offerImport).catch((e) => { console.error(e); root.textContent = `Failed to start: ${e.message}`; });
