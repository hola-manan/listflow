// Runs inside VS Code (see run.mjs): opens Listflow and checks that the screen booted and talked to the engine.
const vscode = require('vscode');
const assert = require('node:assert');

exports.run = async () => {
  const ext = vscode.extensions.getExtension('weftcode.listflow');
  assert.ok(ext, 'extension not found');
  const api = await ext.activate();
  await vscode.commands.executeCommand('listflow.open');
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !(api.calls().includes('getAppState') && api.calls().includes('createChat'))) await new Promise((r) => setTimeout(r, 300));
  console.log('screen called:', api.calls().join(', '));
  assert.ok(api.calls().includes('getAppState'), 'the screen never loaded: no getAppState call');
  assert.ok(api.calls().includes('createChat'), 'the screen never opened a chat');

  // "Add selection to chat" reaches the composer.
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(require('node:path').join(__dirname, '..', 'README.md')));
  const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  editor.selection = new vscode.Selection(0, 0, 2, 0);
  await vscode.commands.executeCommand('listflow.addSelection');
  assert.ok(api.calls().includes('host.compose'), 'the selection was not sent to the chat');

  // Closing the tab and opening it again brings back the chats that were open.
  await new Promise((r) => setTimeout(r, 4000)); // the screen saves its tabs a moment after they change
  const tab = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label === 'Listflow');
  assert.ok(tab, 'no Listflow tab to close');
  await vscode.window.tabGroups.close(tab);
  await vscode.commands.executeCommand('listflow.open');
  const again = Date.now() + 20000;
  while (Date.now() < again && !api.calls().includes('openChat')) await new Promise((r) => setTimeout(r, 300));
  assert.ok(api.calls().includes('openChat'), 'the open chat was not brought back; calls: ' + api.calls().join(','));
};
