/**
 * One Weft chat in an editor tab: the app's screen in a webview, showing that one chat and talking to the
 * service through messages. Each chat gets its own tab, so the editor's tabs, splits and groups do the rest.
 */
import * as vscode from 'vscode';
import fs from 'node:fs';
import type { WeftService } from '../../src/host/service.js';
import { NEW_CHAT_TITLE } from '../../src/core/types.js';

const VIEW_TYPE = 'weft.panel';
const STORE_KEY = 'weft.ui';

export interface PanelDeps {
  context: vscode.ExtensionContext;
  service: () => WeftService;
}

/** What the editor keeps for a tab across a reload (the webview's `setState`). */
interface SavedState { chatId?: string }

/** What the buttons at the top of a chat ask the editor to do (shim.js `hostAction`), and the command for each. */
const HOST_ACTIONS: Record<string, string> = { newChat: 'weft.newChat', history: 'weft.showHistory' };

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export class WeftPanel {
  private static readonly open = new Set<WeftPanel>();
  private static lastActive: WeftPanel | undefined;
  /** Names of the methods the screens have called, newest last (for the extension's own test). */
  static readonly calls: string[] = [];
  private static readonly MAX_CALLS = 200;

  /** The chat this tab shows; unknown until the screen has created or opened it. */
  private chatId: string | undefined;
  /** The tab's title, kept here: a closed tab can't be read. */
  private title = NEW_CHAT_TITLE;
  private disposed = false;
  private isReady = false;
  /** The screen has this tab's chat: its events can go straight to it, even before the screen says it's ready. */
  private hasChat = false;
  /** The chat whose close was already dealt with (a tab closing mid-open would otherwise do it twice). */
  private closedChatId: string | undefined;
  /** Sent to the screen once it's ready: what the user asked for (text to add, a dialog), in order. */
  private readonly queued: unknown[] = [];
  /** App-wide updates (git, import or organization progress) that came while the screen was starting. */
  private readonly latestAppEvents = new Map<string, unknown>();
  private readonly handlers: Record<string, (...args: any[]) => unknown>;

  static get viewType() { return VIEW_TYPE; }

  static options(context: vscode.ExtensionContext): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] };
  }

  /** Opens a chat in its own tab, or brings its tab forward. No chatId: a new chat. */
  static show(deps: PanelDeps, chatId?: string) {
    const existing = chatId && WeftPanel.tabOf(chatId);
    if (existing) { existing.reveal(); return existing; }
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, NEW_CHAT_TITLE, WeftPanel.column(), WeftPanel.options(deps.context));
    return new WeftPanel(panel, deps, chatId);
  }

  /**
   * Where a new chat tab goes: with the other chats if any are open, else beside the code being edited, so the
   * chat never covers it.
   */
  private static column(): vscode.ViewColumn {
    const other = WeftPanel.active()?.panel.viewColumn;
    if (other) return other;
    return vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
  }

  /**
   * Brings back a tab the editor saved across a reload. The editor revives a background tab only when it's first
   * shown, so the chat may already have a tab (opened from the side bar meanwhile): that one stays, this one goes.
   */
  static restore(panel: vscode.WebviewPanel, deps: PanelDeps, state: SavedState | undefined) {
    const existing = state?.chatId && WeftPanel.tabOf(state.chatId);
    if (existing) {
      panel.dispose();
      existing.reveal();
      return existing;
    }
    return new WeftPanel(panel, deps, state?.chatId);
  }

  /** The chat this tab shows, once it has one. */
  get shownChatId() { return this.chatId; }

  private static tabOf(chatId: string) { return [...WeftPanel.open].find((p) => p.chatId === chatId); }

  /** The tab used last, if any is still open. */
  static active(): WeftPanel | undefined {
    if (WeftPanel.lastActive && WeftPanel.open.has(WeftPanel.lastActive)) return WeftPanel.lastActive;
    return [...WeftPanel.open].at(-1);
  }

  /** Whether a tab showing this chat is on screen (in front in its editor group). */
  static isShowing(chatId: string) { return [...WeftPanel.open].some((p) => p.chatId === chatId && !p.disposed && p.panel.visible); }

  /** Sends an engine event to every open tab; each screen keeps only its own chat's events. */
  static emit(channel: string, payload: unknown) {
    const ev = (channel === 'claude:gitProgress' ? { type: 'git.progress', line: payload } : payload) as { type: string; chatId?: string };
    const chat = ev.type === 'chat.updated' ? (ev as unknown as { chat: { chatId: string; title: string } }).chat : undefined;
    for (const p of WeftPanel.open) {
      if (chat && chat.chatId === p.chatId) p.setTitle(chat.title);
      if (p.isReady || (p.hasChat && ev.chatId === p.chatId)) p.send({ type: 'event', ev });
      // While the screen starts, only the newest app-wide update of each kind is kept. Chat events aren't held:
      // opening the chat replays them, so holding them would show them twice.
      else if (!ev.chatId) p.latestAppEvents.set(ev.type, ev);
    }
  }

  /** Closes the tab showing this chat, and tells the other tabs (it was deleted from the side bar). */
  static closeChat(chatId: string) {
    for (const p of WeftPanel.open) {
      if (p.chatId === chatId) { p.chatId = undefined; p.panel.dispose(); } else p.post({ type: 'host.chatDeleted', chatId });
    }
  }

  /** Puts text and files in this chat's composer. Waits if the screen is still starting. */
  compose(item: { text?: string; attachments?: string[] }) {
    WeftPanel.record('host.compose');
    this.post({ type: 'host.compose', ...item });
  }

  /** Opens one of the screen's dialogs (settings, connect folder). */
  showModal(modal: 'settings' | 'folder') { this.post({ type: 'host.modal', modal }); }

  /** Shows or hides Side Ask. */
  toggleSideAsk() { this.post({ type: 'host.toggleSideAsk' }); }

  /** Brings the tab forward with the cursor in its composer. */
  reveal() {
    this.panel.reveal(this.panel.viewColumn);
    this.post({ type: 'host.focusComposer' });
  }

  private static record(name: string) {
    WeftPanel.calls.push(name);
    if (WeftPanel.calls.length > WeftPanel.MAX_CALLS) WeftPanel.calls.shift();
  }

  private constructor(private readonly panel: vscode.WebviewPanel, private readonly deps: PanelDeps, chatId: string | undefined) {
    this.chatId = chatId;
    if (chatId) deps.service().openChatView(chatId);
    WeftPanel.open.add(this);
    WeftPanel.lastActive = this;
    this.handlers = deps.service().handlers();
    panel.webview.options = WeftPanel.options(deps.context);
    panel.webview.html = this.html(panel.webview);
    panel.iconPath = vscode.Uri.joinPath(deps.context.extensionUri, 'media', 'activity.svg');
    panel.onDidChangeViewState(() => { if (panel.active) WeftPanel.lastActive = this; });
    panel.onDidDispose(() => this.onClosed());
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
  }

  /** Posts an event to the screen, or keeps it until the screen is ready. */
  private post(ev: unknown) {
    if (this.isReady) this.send({ type: 'event', ev });
    else this.queued.push(ev);
  }

  /** Sends a message to the screen, unless its tab was closed meanwhile. */
  private send(message: unknown) {
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }

  private setTitle(title: string) {
    this.title = title;
    if (!this.disposed) this.panel.title = title;
  }

  private onClosed() {
    this.disposed = true;
    WeftPanel.open.delete(this);
    if (this.chatId) this.closeView(this.chatId);
  }

  /**
   * The tab no longer shows the chat: the service decides what becomes of it (service.closeChatView). Nothing happens
   * while another tab still shows it.
   */
  private closeView(chatId: string) {
    if (WeftPanel.tabOf(chatId)) return;
    // Asked again (the chat finished opening after its tab closed): the service decides again, the notice shows once.
    const isFirstClose = this.closedChatId !== chatId;
    this.closedChatId = chatId;
    try {
      const outcome = this.deps.service().closeChatView(chatId);
      if (!isFirstClose || (outcome !== 'waitingForYou' && outcome !== 'running')) return;
      const message = outcome === 'waitingForYou' ? `"${this.title}" is waiting for your answer.` : `"${this.title}" is still working in the background.`;
      void vscode.window.showInformationMessage(message, 'Reopen').then((pick) => { if (pick) WeftPanel.show(this.deps, chatId); });
    } catch (e) {
      console.error(`Weft: closing the tab of chat ${chatId} failed:`, e);
    }
  }

  /** Learns which chat the screen opened, so the tab can be titled, found again and restored after a reload. */
  private noteChat(info: { chatId: string; title: string } | undefined) {
    if (!info) return;
    this.chatId = info.chatId;
    this.hasChat = true;
    this.deps.service().openChatView(info.chatId);
    this.setTitle(info.title);
    this.send({ type: 'hostState', state: { chatId: info.chatId } satisfies SavedState });
  }

  /** The chat a createChat/openChat call returned, if any. */
  private static chatOf(method: string, value: any): { chatId: string; title: string } | undefined {
    if (method === 'createChat') return value;
    if (method === 'openChat') return value?.chat;
    return undefined;
  }

  private async onMessage(m: { type: string; id?: number; method?: string; args?: unknown[]; key?: string; value?: unknown; action?: unknown }) {
    if (m.type === 'uiReady') {
      this.isReady = true;
      const held = [...this.latestAppEvents.values(), ...this.queued.splice(0)];
      this.latestAppEvents.clear();
      for (const ev of held) this.send({ type: 'event', ev });
    } else if (m.type === 'persist' && m.key) {
      const saved = this.deps.context.workspaceState.get<Record<string, unknown>>(STORE_KEY, {});
      await this.deps.context.workspaceState.update(STORE_KEY, { ...saved, [m.key]: m.value });
      // The other tabs' copies of the preferences are updated too: each writes whole values, and would otherwise
      // write over this change with what it read when it opened.
      for (const p of WeftPanel.open) if (p !== this && !p.disposed) p.send({ type: 'persist', key: m.key, value: m.value });
    } else if (m.type === 'hostAction' && typeof m.action === 'string' && Object.hasOwn(HOST_ACTIONS, m.action)) {
      // The chat's own header buttons: the editor opens chats, as its side bar and title bar do.
      vscode.commands.executeCommand(HOST_ACTIONS[m.action]).then(undefined, (e) => {
        void vscode.window.showErrorMessage(`Weft: ${e instanceof Error ? e.message : String(e)}`);
      });
    } else if (m.type === 'call' && m.method) {
      // Own keys only: `constructor` or `toString` must not be callable from the page.
      const fn = Object.hasOwn(this.handlers, m.method) ? this.handlers[m.method] : undefined;
      WeftPanel.record(m.method);
      try {
        if (!fn) throw new Error(`Unknown method ${m.method}`);
        const value: any = await fn(...(Array.isArray(m.args) ? m.args : []));
        const chat = WeftPanel.chatOf(m.method, value);
        // The tab closed while the chat was being made or opened: deal with it as a closed tab would have.
        if (chat && this.disposed) this.closeView(chat.chatId);
        else this.noteChat(chat);
        this.send({ type: 'result', id: m.id, ok: true, value: value ?? null });
      } catch (e) {
        this.send({ type: 'result', id: m.id, ok: false, error: (e as Error).message });
      }
    }
  }

  /** The app's index.html with the extension's CSP, the editor's icons, the `window.claude` shim and the tab's chat. */
  private html(webview: vscode.Webview): string {
    const { extensionUri } = this.deps.context;
    const media = (...parts: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', ...parts)).toString();
    const csp = `default-src 'none'; script-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;`;
    const boot = JSON.stringify({ persist: this.deps.context.workspaceState.get(STORE_KEY, {}), chat: { chatId: this.chatId ?? null } });
    return fs.readFileSync(vscode.Uri.joinPath(extensionUri, 'media', 'ui', 'index.html').fsPath, 'utf8')
      .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, `<meta http-equiv="Content-Security-Policy" content="${csp}" />`)
      .replace('<head>', `<head>\n  <base href="${media('ui')}/" />\n  <meta id="weft-boot" content="${escapeAttr(boot)}" />`
        + `\n  <link rel="stylesheet" href="${media('codicons', 'codicon.css')}" />\n  <script src="${media('shim.js')}"></script>`);
  }
}
