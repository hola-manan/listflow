import * as vscode from 'vscode';
import { widenPath, findOnPath } from './paths.js';
import { ListflowPanel, type PanelDeps } from './panel.js';
import { ChatsTree } from './chats-tree.js';
import type { ListflowService } from '../../src/host/service.js';
import { createPlatform } from './platform.js';

let service: ListflowService | undefined;
let starting: Promise<void> | undefined;

export async function activate(context: vscode.ExtensionContext) {
  widenPath();
  const deps: PanelDeps = { context, service: () => service! };
  const tree = new ChatsTree(() => service);

  /** Starts the engine the first time it's needed (after PATH is widened: the agent registry reads it on load). */
  const startService = async () => {
    const { ListflowService } = await import('../../src/host/service.js');
    const created = new ListflowService(createPlatform(context, (channel, payload) => {
      ListflowPanel.emit(channel, payload);
      if (channel === 'claude:event') tree.onEvent(payload as { type?: string });
    }));
    await created.start();
    service = created;
    tree.refresh();
    if (!vscode.workspace.getConfiguration('listflow').get<string>('claudePath') && !findOnPath('claude')) {
      void vscode.window.showWarningMessage('Listflow runs Claude Code, but `claude` was not found. Install it, or set "listflow.claudePath".', 'Open settings')
        .then((pick) => { if (pick) void vscode.commands.executeCommand('workbench.action.openSettings', 'listflow.claudePath'); });
    }
  };
  /** Concurrent callers (restored tabs, the side bar, a command) share one start. */
  const ensureService = () => (starting ??= startService().catch((e) => { starting = undefined; throw e; }));

  const openChat = async (chatId?: string) => { await ensureService(); return ListflowPanel.show(deps, chatId); };
  /** The tab in use, or a new chat when none is open. */
  const currentPanel = async () => ListflowPanel.active() ?? openChat();

  const view = vscode.window.createTreeView('listflow.chats', { treeDataProvider: tree, showCollapseAll: false });
  tree.attach(view);
  if (view.visible) void ensureService();

  context.subscriptions.push(
    view,
    view.onDidChangeVisibility(() => { if (view.visible) void ensureService(); }),
    vscode.commands.registerCommand('listflow.open', async () => {
      const panel = ListflowPanel.active();
      if (panel) panel.reveal(); else await openChat();
    }),
    vscode.commands.registerCommand('listflow.newChat', () => openChat()),
    vscode.commands.registerCommand('listflow.openChat', (chatId: string) => openChat(chatId)),
    vscode.commands.registerCommand('listflow.deleteChat', async (chat?: { chatId: string; title: string }) => {
      if (!chat) return;
      await ensureService();
      const pick = await vscode.window.showWarningMessage(`Delete "${chat.title}"? Its logs are deleted too.`, { modal: true }, 'Delete');
      if (pick !== 'Delete') return;
      ListflowPanel.closeChat(chat.chatId);
      await service!.handlers().deleteChat(chat.chatId);
      tree.refresh();
    }),
    vscode.commands.registerCommand('listflow.refreshChats', () => tree.refresh()),
    vscode.commands.registerCommand('listflow.settings', async () => (await currentPanel()).showModal('settings')),
    vscode.commands.registerCommand('listflow.connectFolder', async () => (await currentPanel()).showModal('folder')),
    vscode.commands.registerCommand('listflow.toggleSideAsk', () => ListflowPanel.active()?.toggleSideAsk()),
    vscode.commands.registerCommand('listflow.addSelection', async () => {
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
    vscode.commands.registerCommand('listflow.addFile', async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      const folder = target && vscode.workspace.getWorkspaceFolder(target);
      if (!target || !folder) return void vscode.window.showInformationMessage('Open a file inside your workspace first.');
      const panel = await currentPanel();
      panel.reveal();
      panel.compose({ attachments: [vscode.workspace.asRelativePath(target, false).replace(/\\/g, '/')] });
    }),
    vscode.window.registerWebviewPanelSerializer(ListflowPanel.viewType, {
      deserializeWebviewPanel: async (panel, state) => { await ensureService(); ListflowPanel.restore(panel, deps, state as { chatId?: string } | undefined); },
    }),
  );
  return { calls: () => [...ListflowPanel.calls], service: () => service };
}

export async function deactivate() {
  await service?.stop();
}
