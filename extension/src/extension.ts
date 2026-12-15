import * as vscode from 'vscode';
import { widenPath, findOnPath } from './paths.js';
import { ListflowPanel, type PanelDeps } from './panel.js';
import type { ListflowService } from '../../src/host/service.js';
import { createPlatform } from './platform.js';

let service: ListflowService | undefined;
let starting: Promise<void> | undefined;

export async function activate(context: vscode.ExtensionContext) {
  widenPath();
  const deps: PanelDeps = { context, service: () => service! };

  /** Starts the engine the first time it's needed (after PATH is widened: the agent registry reads it on load). */
  const startService = async () => {
    const { ListflowService } = await import('../../src/host/service.js');
    const created = new ListflowService(createPlatform(context, (channel, payload) => ListflowPanel.emit(channel, payload)));
    await created.start();
    service = created;
    if (!vscode.workspace.getConfiguration('weft').get<string>('claudePath') && !findOnPath('claude')) {
      void vscode.window.showWarningMessage('Weft runs Claude Code, but `claude` was not found. Install it, or set "weft.claudePath".', 'Open settings')
        .then((pick) => { if (pick) void vscode.commands.executeCommand('workbench.action.openSettings', 'weft.claudePath'); });
    }
  };
  /** Concurrent callers (restored panel, launcher, a command) share one start. */
  const ensureService = () => (starting ??= startService().catch((e) => { starting = undefined; throw e; }));
  const open = async () => { await ensureService(); return ListflowPanel.show(deps); };
  /** The launcher opens Weft on its own, so nothing else would show a failed start. */
  const openFromLauncher = () => open().catch((e: Error) => { void vscode.window.showErrorMessage(`Weft couldn't start: ${e.message}`); });

  context.subscriptions.push(
    vscode.commands.registerCommand('weft.open', open),
    vscode.commands.registerCommand('weft.newChat', open),
    vscode.commands.registerCommand('weft.addSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) return void vscode.window.showInformationMessage('Select some code first.');
      const { selection, document } = editor;
      const lines = selection.start.line === selection.end.line ? `${selection.start.line + 1}` : `${selection.start.line + 1}-${selection.end.line + 1}`;
      const code = document.getText(selection);
      const fence = code.includes('```') ? '````' : '```';
      const text = `${vscode.workspace.asRelativePath(document.uri, false)}:${lines}\n${fence}${document.languageId}\n${code}\n${fence}`;
      (await open()).compose({ text });
    }),
    vscode.commands.registerCommand('weft.addFile', async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      const folder = target && vscode.workspace.getWorkspaceFolder(target);
      if (!target || !folder) return void vscode.window.showInformationMessage('Open a file inside your workspace first.');
      (await open()).compose({ attachments: [vscode.workspace.asRelativePath(target, false).replace(/\\/g, '/')] });
    }),
    vscode.window.registerWebviewPanelSerializer(ListflowPanel.viewType, {
      deserializeWebviewPanel: async (panel) => { await ensureService(); ListflowPanel.restore(panel, deps); },
    }),
    vscode.window.registerWebviewViewProvider('weft.launcher', {
      resolveWebviewView(view) {
        view.webview.options = { enableScripts: true };
        view.webview.html = '<body style="padding:12px;font-family:var(--vscode-font-family)"><p>Weft opens in an editor tab.</p>'
          + '<button id="b" style="width:100%;padding:6px">Open Weft</button>'
          + '<script>const v=acquireVsCodeApi();document.getElementById("b").onclick=()=>v.postMessage("open")</script></body>';
        view.webview.onDidReceiveMessage(() => { void openFromLauncher(); });
        view.onDidChangeVisibility(() => { if (view.visible) void openFromLauncher(); });
        if (view.visible) void openFromLauncher();
      },
    }),
  );
  return { calls: () => [...ListflowPanel.calls] };
}

export async function deactivate() {
  // A start still under way would leave its engine running: let it finish, then stop it.
  await starting?.catch(() => undefined);
  await service?.stop();
}
