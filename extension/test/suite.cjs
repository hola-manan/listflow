// Runs inside VS Code (see run.mjs): opens Listflow chats in editor tabs and checks the screen, the side bar and the tabs.
const vscode = require('vscode');
const assert = require('node:assert');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end && !(await check())) await sleep(300); return check(); };
const listflowTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs)
  .filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith('listflow.panel'));

exports.run = async () => {
  const ext = vscode.extensions.getExtension('pygarv.listflow');
  assert.ok(ext, 'extension not found');
  const api = await ext.activate();

  // A new chat opens in its own editor tab and the screen talks to the engine.
  await vscode.commands.executeCommand('listflow.newChat');
  await until(() => api.calls().includes('getAppState') && api.calls().includes('createChat'), 30000);
  console.log('screen called:', api.calls().join(', '));
  assert.ok(api.calls().includes('getAppState'), 'the screen never loaded: no getAppState call');
  assert.ok(api.calls().includes('createChat'), 'the screen never opened a chat');
  assert.strictEqual(listflowTabs().length, 1, 'expected one Listflow tab');
  assert.strictEqual(listflowTabs()[0].label, 'New chat');

  // "Add selection to chat" reaches that chat's composer.
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(__dirname, '..', 'README.md')));
  const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  editor.selection = new vscode.Selection(0, 0, 2, 0);
  await vscode.commands.executeCommand('listflow.addSelection');
  assert.ok(api.calls().includes('host.compose'), 'the selection was not sent to the chat');
  assert.strictEqual(listflowTabs().length, 1, 'adding a selection should use the open chat, not open another');

  // A chat from the side bar opens in a tab named after it; opening it again reuses that tab.
  const handlers = api.service().handlers();
  const chat = await handlers.createChat({});
  await handlers.renameChat(chat.chatId, 'Trace the flaky test');
  await vscode.commands.executeCommand('listflow.openChat', chat.chatId);
  assert.ok(await until(() => listflowTabs().some((t) => t.label === 'Trace the flaky test')), 'the chat did not open in a tab named after it');
  await vscode.commands.executeCommand('listflow.openChat', chat.chatId);
  assert.strictEqual(listflowTabs().length, 2, 'opening a chat twice should reuse its tab');

  // Closing tabs: a used chat stays in the list, an unused one is dropped.
  const unusedId = (await handlers.listChats()).find((c) => c.title === 'New chat')?.chatId;
  await vscode.window.tabGroups.close(listflowTabs());
  assert.ok(await until(async () => {
    const ids = (await handlers.listChats()).map((c) => c.chatId);
    return ids.includes(chat.chatId) && !ids.includes(unusedId);
  }), 'closing tabs should keep used chats and drop unused ones');

  // A new chat opens beside the code being edited, not over it; the next one joins it there.
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  await vscode.commands.executeCommand('listflow.newChat');
  const groupOf = (tab) => vscode.window.tabGroups.all.find((g) => g.tabs.includes(tab))?.viewColumn;
  assert.ok(await until(() => listflowTabs().length === 1), 'no chat tab opened');
  assert.notStrictEqual(groupOf(listflowTabs()[0]), vscode.ViewColumn.One, 'the chat opened over the code');
  assert.ok(vscode.window.visibleTextEditors.some((e) => e.document === doc), 'the code is no longer visible');
  await vscode.commands.executeCommand('listflow.newChat');
  assert.ok(await until(() => listflowTabs().length === 2), 'the second chat did not open');
  assert.strictEqual(groupOf(listflowTabs()[0]), groupOf(listflowTabs()[1]), 'chats should share one group');
};
