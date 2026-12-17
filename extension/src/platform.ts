/** The VS Code side of the host: where things are kept, how to ask the user, how to open links. */
import * as vscode from 'vscode';
import os from 'node:os';
import path from 'node:path';
import type { Access, HostPlatform } from '../../src/host/service.js';
import { findOnPath } from './paths.js';
import { createSourceControl } from './source-control.js';

const SECRET_KEY = 'weft.anthropicApiKey';

export function createPlatform(context: vscode.ExtensionContext, emit: HostPlatform['emit']): HostPlatform {
  const config = () => vscode.workspace.getConfiguration('weft');
  return {
    version: String(context.extension.packageJSON.version),
    homeDir: os.homedir(),
    tempDir: os.tmpdir(),
    dataRoot: context.globalStorageUri.fsPath,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'),
    workspaceFolder: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    workspaceKey: () => vscode.workspace.workspaceFile?.toString() ?? vscode.workspace.workspaceFolders?.[0]?.uri.toString(),
    defaultAccess: () => config().get<Access>('defaultAccess', 'full'),
    claudeExecutable: () => config().get<string>('claudePath')?.trim() || findOnPath('claude') || process.env.WEFT_CLAUDE_EXECUTABLE,
    secrets: {
      get: async () => (await context.secrets.get(SECRET_KEY)) || undefined,
      set: async (value) => { if (value) await context.secrets.store(SECRET_KEY, value); else await context.secrets.delete(SECRET_KEY); },
    },
    pickFolder: async () => {
      const [uri] = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false })) ?? [];
      return uri?.fsPath ?? null;
    },
    openExternal: (url) => { void vscode.env.openExternal(vscode.Uri.parse(url)); },
    confirm: async (message, action = 'OK') => (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action,
    openFile: async (absPath) => { await vscode.window.showTextDocument(vscode.Uri.file(absPath), { viewColumn: vscode.ViewColumn.Beside, preview: true }); },
    openDiff: async (absPath) => {
      const uri = vscode.Uri.file(absPath);
      try { await vscode.commands.executeCommand('git.openChange', uri); }
      catch { await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, preview: true }); }
    },
    sourceControl: createSourceControl(),
    emit,
  };
}
