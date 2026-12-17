/**
 * Weft's chat notifications in the editor (src/host/notifications.ts decides when). The extension API has no way to
 * raise the operating system's own notification, so this is the editor's: it shows at the bottom right of the window,
 * and one that comes while the window is in the background waits there until the user is back.
 */
import * as vscode from 'vscode';
import type { ChatNotice } from '../../src/host/notifications.js';
import { WeftPanel } from './panel.js';

const OPEN = 'Open chat';

/** Shows the notice unless the chat's tab is on screen in the window the user is in. "Open chat" brings the chat up. */
export function notifyInEditor(notice: ChatNotice) {
  if (vscode.window.state.focused && WeftPanel.isShowing(notice.chatId)) return;
  const message = `${notice.title}: ${notice.body}`;
  const show = notice.kind === 'failed' ? vscode.window.showErrorMessage
    : notice.kind === 'needsYou' ? vscode.window.showWarningMessage
      : vscode.window.showInformationMessage;
  void show(message, OPEN).then((pick) => {
    if (pick === OPEN) void vscode.commands.executeCommand('weft.openChat', notice.chatId);
  });
}
