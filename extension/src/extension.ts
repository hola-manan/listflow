import * as path from 'node:path';
import * as vscode from 'vscode';
import { notifyInEditor } from './notify.js';
import { widenPath, findOnPath } from './paths.js';
import { WeftPanel, type PanelDeps } from './panel.js';
import { ChatsTree, recentChats, chatDescription } from './chats-tree.js';
import type { WeftService } from '../../src/host/service.js';
import { createPlatform } from './platform.js';
import { watchSourceControl } from './source-control.js';

let service: WeftService | undefined;
let starting: Promise<void> | undefined;

export async function activate(context: vscode.ExtensionContext) {
  widenPath();
  const deps: PanelDeps = { context, service: () => service! };
  const tree = new ChatsTree(() => service);

  /** Starts the engine the first time it's needed (after PATH is widened: the agent registry reads it on load). */
  const startService = async () => {
    const { WeftService } = await import('../../src/host/service.js');
    const platform = createPlatform(context, (channel, payload) => {
      WeftPanel.emit(channel, payload);
      if (channel === 'claude:event') tree.onEvent(payload as { type?: string });
    });
    const created = new WeftService({ ...platform, notify: notifyInEditor });
    await created.start();
    service = created;
    tree.refresh();
    if (!vscode.workspace.getConfiguration('weft').get<string>('claudePath') && !findOnPath('claude')) {
      void vscode.window.showWarningMessage('Weft runs Claude Code, but `claude` was not found. Install it, or set "weft.claudePath".', 'Open settings')
        .then((pick) => { if (pick) void vscode.commands.executeCommand('workbench.action.openSettings', 'weft.claudePath'); });
    }
  };
  /** Concurrent callers (restored tabs, the side bar, a command) share one start. */
  const ensureService = () => (starting ??= startService().catch((e) => { starting = undefined; throw e; }));

  const openChat = async (chatId?: string) => { await ensureService(); return WeftPanel.show(deps, chatId); };
  /** The tab in use, or a new chat when none is open. */
  const currentPanel = async () => WeftPanel.active() ?? openChat();

  const view = vscode.window.createTreeView('weft.chats', { treeDataProvider: tree, showCollapseAll: false });
  tree.attach(view);
  /** The side bar starts Weft on its own, so nothing else would show a failed start. */
  const startFromSideBar = () => ensureService().catch((e: Error) => { void vscode.window.showErrorMessage(`Weft couldn't start: ${e.message}`); });
  if (view.visible) void startFromSideBar();

  context.subscriptions.push(
    tree,
    view,
    view.onDidChangeVisibility(() => { if (view.visible) void startFromSideBar(); }),
    // A branch switched or a repo opened in VS Code's Source Control: each chat tab shows it.
    watchSourceControl(() => WeftPanel.emit('claude:event', { type: 'project.changed' })),
    vscode.commands.registerCommand('weft.connectGit', async () => {
      await ensureService();
      await service!.handlers().openSourceControl();
    }),
    vscode.commands.registerCommand('weft.open', async () => {
      const panel = WeftPanel.active();
      if (panel) panel.reveal(); else await openChat();
    }),
    vscode.commands.registerCommand('weft.newChat', () => openChat()),
    vscode.commands.registerCommand('weft.openChat', (chatId: string) => openChat(chatId)),
    vscode.commands.registerCommand('weft.showHistory', async () => {
      await ensureService();
      const current = WeftPanel.active()?.shownChatId;
      const items = (await recentChats(service!)).map((c) => ({
        label: c.title,
        description: [chatDescription(c), c.chatId === current ? 'open here' : ''].filter(Boolean).join(' · '),
        iconPath: new vscode.ThemeIcon(service!.isRunning(c.chatId) ? 'loading~spin' : 'checklist'),
        chatId: c.chatId,
      }));
      if (!items.length) return void vscode.window.showInformationMessage('No earlier chats yet.');
      const pick = await vscode.window.showQuickPick(items, { title: 'Past chats', placeHolder: 'Search past chats', matchOnDescription: true });
      if (pick) await openChat(pick.chatId);
    }),
    vscode.commands.registerCommand('weft.deleteChat', async (chat?: { chatId: string; title: string }) => {
      if (!chat) return;
      await ensureService();
      const pick = await vscode.window.showWarningMessage(`Delete "${chat.title}"? Its logs are deleted too.`, { modal: true }, 'Delete');
      if (pick !== 'Delete') return;
      WeftPanel.closeChat(chat.chatId);
      await service!.handlers().deleteChat(chat.chatId);
      tree.refresh();
    }),
    vscode.commands.registerCommand('weft.refreshChats', () => tree.refresh()),
    vscode.commands.registerCommand('weft.settings', async () => (await currentPanel()).showModal('settings')),
    vscode.commands.registerCommand('weft.connectFolder', async () => (await currentPanel()).showModal('folder')),
    vscode.commands.registerCommand('weft.toggleSideAsk', () => WeftPanel.active()?.toggleSideAsk()),
    vscode.commands.registerCommand('weft.addSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) return void vscode.window.showInformationMessage('Select some code first.');
      const { selection, document } = editor;
      const lines = selection.start.line === selection.end.line ? `${selection.start.line + 1}` : `${selection.start.line + 1}-${selection.end.line + 1}`;
      const code = document.getText(selection);
      const fence = code.includes('```') ? '````' : '```';
      const text = `${vscode.workspace.asRelativePath(document.uri, false)}:${lines}\n${fence}${document.languageId}\n${code}\n${fence}`;
      const panel = await currentPanel();
      panel.reveal();
      panel.compose({ text });
    }),
    vscode.commands.registerCommand('weft.addFile', async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      const folder = target && vscode.workspace.getWorkspaceFolder(target);
      if (!target || !folder) return void vscode.window.showInformationMessage('Open a file inside your workspace first.');
      // Relative to the folder Weft works in (the first workspace folder, or one connected in Weft), which is where
      // the agent resolves it: not to the file's own workspace folder.
      await ensureService();
      const project = (service!.handlers().getAppState() as { project?: { path: string } | null }).project;
      const relative = project ? path.relative(project.path, target.fsPath) : '';
      if (!project || !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        return void vscode.window.showInformationMessage(`That file is outside the folder Weft works in${project ? ` (${project.path})` : ''}.`);
      }
      const panel = await currentPanel();
      panel.reveal();
      panel.compose({ attachments: [relative.replace(/\\/g, '/')] });
    }),
    vscode.window.registerWebviewPanelSerializer(WeftPanel.viewType, {
      deserializeWebviewPanel: async (panel, state) => { await ensureService(); WeftPanel.restore(panel, deps, state as { chatId?: string } | undefined); },
    }),
  );
  return { calls: () => [...WeftPanel.calls], service: () => service };
}

export async function deactivate() {
  // A start still under way would leave its engine running: let it finish, then stop it.
  await starting?.catch(() => undefined);
  await service?.stop();
}
