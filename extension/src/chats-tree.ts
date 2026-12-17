/** The Weft side bar: the chats as an editor tree view. Clicking one opens it in its own editor tab. */
import * as vscode from 'vscode';
import path from 'node:path';
import type { WeftService } from '../../src/host/service.js';
import { NEW_CHAT_TITLE } from '../../src/core/types.js';

/** How many chats the list shows, newest first (imported Claude Code chats included), as the app does. */
const LIMIT = 100;
/** Events in a row within this long redraw the list once. */
const REFRESH_DELAY_MS = 250;

/** The same folder, whatever the case of a Windows drive letter or a trailing separator. */
const isSameFolder = (a: string, b: string) => path.relative(a, b) === '';

export interface Chat { chatId: string; title: string; cwd: string; updatedAt: string }

/** Import progress, as the engine reports it. */
interface ImportProgress { sorted: number; failed: number; skipped?: number; total: number }

export const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};

/** The saved chats, newest first, as the list shows them. */
export async function recentChats(service: WeftService): Promise<Chat[]> {
  const chats = (await service.handlers().listChats()) as Chat[];
  return chats.filter((c) => c.title !== NEW_CHAT_TITLE)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, LIMIT);
}

/** The chat's folder when it isn't the open workspace's, and how long ago it changed: "api · 3h". */
export function chatDescription(chat: Chat): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return [folder && isSameFolder(chat.cwd, folder) ? '' : path.basename(chat.cwd), ago(chat.updatedAt)].filter(Boolean).join(' · ');
}

export class ChatsTree implements vscode.TreeDataProvider<Chat>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private view: vscode.TreeView<Chat> | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly service: () => WeftService | undefined) {}

  attach(view: vscode.TreeView<Chat>) { this.view = view; }

  /** Redraws soon; many events in a row redraw once. */
  refresh() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.changed.fire(), REFRESH_DELAY_MS);
  }

  dispose() {
    clearTimeout(this.timer);
    this.changed.dispose();
  }

  /** Engine events that change the list: titles, order, working or not, the import, and its progress. */
  onEvent(ev: { type?: string } & Partial<ImportProgress>) {
    if (ev.type === 'chat.updated' || ev.type === 'status' || ev.type === 'import.done') this.refresh();
    if (ev.type === 'import.progress' && this.view) {
      const p = ev as ImportProgress;
      const settled = p.sorted + p.failed;
      const done = settled + (p.skipped ?? 0) >= p.total;
      this.view.message = done ? undefined : `Distilling imported replies: ${settled}/${p.total}`;
      if (done) this.refresh();
    }
  }

  getTreeItem(chat: Chat): vscode.TreeItem {
    const running = this.service()?.isRunning(chat.chatId) ?? false;
    const item = new vscode.TreeItem(chat.title, vscode.TreeItemCollapsibleState.None);
    item.id = chat.chatId;
    item.description = chatDescription(chat);
    item.tooltip = `${chat.title}\n${chat.cwd}`;
    item.iconPath = new vscode.ThemeIcon(running ? 'loading~spin' : 'checklist');
    item.contextValue = 'chat';
    item.command = { command: 'weft.openChat', title: 'Open chat', arguments: [chat.chatId] };
    return item;
  }

  async getChildren(parent?: Chat): Promise<Chat[]> {
    const service = this.service();
    if (parent || !service) return [];
    return recentChats(service);
  }
}
