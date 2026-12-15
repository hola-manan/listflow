/** The Listflow screen in an editor tab: the app's own UI in a webview, talking to the service through messages. */
import * as vscode from 'vscode';
import fs from 'node:fs';
import type { ListflowService } from '../../src/host/service.js';

const VIEW_TYPE = 'listflow.panel';
const STORE_KEY = 'listflow.ui';

export interface PanelDeps {
  context: vscode.ExtensionContext;
  service: () => ListflowService;
}

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export class ListflowPanel {
  private static current: ListflowPanel | undefined;
  /** Names of the methods the screen has called, newest last (for the extension's own test). */
  static readonly calls: string[] = [];
  private static readonly MAX_CALLS = 200;
  private isReady = false;
  /** Sent to the screen once it's ready: what the user asked to add, in order. */
  private readonly queued: unknown[] = [];
  /**
   * App-wide updates (git, import or organization progress) that came while the screen was starting; only the newest
   * of each kind matters. Chat events aren't held: opening a chat replays them, so holding them would show them twice.
   */
  private readonly latestAppEvents = new Map<string, unknown>();
  private readonly handlers: Record<string, (...args: any[]) => unknown>;

  /** Shows the panel, creating it if needed. */
  static show(deps: PanelDeps) {
    if (ListflowPanel.current) { ListflowPanel.current.panel.reveal(); return ListflowPanel.current; }
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'Listflow', vscode.ViewColumn.Active, ListflowPanel.options(deps.context));
    return new ListflowPanel(panel, deps);
  }

  /** Brings back a panel the editor saved across a reload. */
  static restore(panel: vscode.WebviewPanel, deps: PanelDeps) {
    ListflowPanel.current?.panel.dispose();
    return new ListflowPanel(panel, deps);
  }

  static options(context: vscode.ExtensionContext): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] };
  }

  private static record(name: string) {
    ListflowPanel.calls.push(name);
    if (ListflowPanel.calls.length > ListflowPanel.MAX_CALLS) ListflowPanel.calls.shift();
  }

  static get viewType() { return VIEW_TYPE; }

  /** Sends an engine event to the screen, if it's open. */
  static emit(channel: string, payload: unknown) {
    const ev = (channel === 'claude:gitProgress' ? { type: 'git.progress', line: payload } : payload) as { type: string; chatId?: string };
    const panel = ListflowPanel.current;
    if (!panel) return;
    if (panel.isReady) void panel.panel.webview.postMessage({ type: 'event', ev });
    else if (!ev.chatId) panel.latestAppEvents.set(ev.type, ev);
  }

  /** Puts text and files in the active chat's composer. Waits if the screen is still starting. */
  compose(item: { text?: string; attachments?: string[] }) {
    const ev = { type: 'host.compose', ...item };
    ListflowPanel.record('host.compose');
    if (this.isReady) void this.panel.webview.postMessage({ type: 'event', ev });
    else this.queued.push(ev);
  }

  private constructor(private readonly panel: vscode.WebviewPanel, private readonly deps: PanelDeps) {
    ListflowPanel.current = this;
    this.handlers = deps.service().handlers();
    panel.webview.options = ListflowPanel.options(deps.context);
    panel.webview.html = this.html(panel.webview);
    panel.iconPath = vscode.Uri.joinPath(deps.context.extensionUri, 'media', 'activity.svg');
    panel.onDidDispose(() => {
      if (ListflowPanel.current === this) ListflowPanel.current = undefined;
      // Closing the tab doesn't stop the agents: say so, so a long task isn't forgotten.
      const n = deps.service().runningChats();
      if (n > 0) {
        void vscode.window.showInformationMessage(`${n === 1 ? 'A Listflow chat is' : `${n} Listflow chats are`} still working in the background.`, 'Reopen')
          .then((pick) => { if (pick) void vscode.commands.executeCommand('listflow.open'); });
      }
    });
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
  }

  private async onMessage(m: { type: string; id?: number; method?: string; args?: unknown[]; key?: string; value?: unknown }) {
    if (m.type === 'uiReady') {
      this.isReady = true;
      const held = [...this.latestAppEvents.values(), ...this.queued.splice(0)];
      this.latestAppEvents.clear();
      for (const ev of held) void this.panel.webview.postMessage({ type: 'event', ev });
    } else if (m.type === 'persist' && m.key) {
      const saved = this.deps.context.workspaceState.get<Record<string, unknown>>(STORE_KEY, {});
      await this.deps.context.workspaceState.update(STORE_KEY, { ...saved, [m.key]: m.value });
    } else if (m.type === 'call' && m.method) {
      // Own keys only: `constructor` or `toString` must not be callable from the page.
      const fn = Object.hasOwn(this.handlers, m.method) ? this.handlers[m.method] : undefined;
      ListflowPanel.record(m.method);
      try {
        if (!fn) throw new Error(`Unknown method ${m.method}`);
        const value = await fn(...(Array.isArray(m.args) ? m.args : []));
        void this.panel.webview.postMessage({ type: 'result', id: m.id, ok: true, value: value ?? null });
      } catch (e) {
        void this.panel.webview.postMessage({ type: 'result', id: m.id, ok: false, error: (e as Error).message });
      }
    }
  }

  /** The app's index.html with the extension's CSP, the `window.claude` shim and its saved preferences. */
  private html(webview: vscode.Webview): string {
    const { extensionUri } = this.deps.context;
    const uiDir = vscode.Uri.joinPath(extensionUri, 'media', 'ui');
    const asUri = (u: vscode.Uri) => webview.asWebviewUri(u).toString();
    const csp = `default-src 'none'; script-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;`;
    const boot = JSON.stringify({ persist: this.deps.context.workspaceState.get(STORE_KEY, {}) });
    const page = fs.readFileSync(vscode.Uri.joinPath(uiDir, 'index.html').fsPath, 'utf8')
      .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, `<meta http-equiv="Content-Security-Policy" content="${csp}" />`)
      .replace('<head>', `<head>\n  <base href="${asUri(uiDir)}/" />\n  <meta id="listflow-boot" content="${escapeAttr(boot)}" />\n  <script src="${asUri(vscode.Uri.joinPath(extensionUri, 'media', 'shim.js'))}"></script>`);
    return page;
  }
}
