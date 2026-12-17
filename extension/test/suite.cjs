// Runs inside VS Code (see run.mjs): opens Weft chats in editor tabs and checks the screen, the side bar and the tabs.
const vscode = require('vscode');
const assert = require('node:assert');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end && !(await check())) await sleep(300); return check(); };
const weftTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs)
  .filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith('weft.panel'));

exports.run = async () => {
  const ext = vscode.extensions.getExtension('weftcode.weftcode');
  assert.ok(ext, 'extension not found');
  const api = await ext.activate();

  // A new chat opens in its own editor tab and the screen talks to the engine.
  await vscode.commands.executeCommand('weft.newChat');
  await until(() => api.calls().includes('getAppState') && api.calls().includes('createChat'), 30000);
  console.log('screen called:', api.calls().join(', '));
  assert.ok(api.calls().includes('getAppState'), 'the screen never loaded: no getAppState call');
  assert.ok(api.calls().includes('createChat'), 'the screen never opened a chat');
  assert.strictEqual(weftTabs().length, 1, 'expected one Weft tab');
  assert.strictEqual(weftTabs()[0].label, 'New chat');
  assert.ok((await vscode.commands.getCommands(true)).includes('weft.showHistory'), 'Past chats is missing');

  // "Add selection to chat" reaches that chat's composer.
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(__dirname, '..', 'README.md')));
  const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  editor.selection = new vscode.Selection(0, 0, 2, 0);
  await vscode.commands.executeCommand('weft.addSelection');
  assert.ok(api.calls().includes('host.compose'), 'the selection was not sent to the chat');
  assert.strictEqual(weftTabs().length, 1, 'adding a selection should use the open chat, not open another');

  // A chat from the side bar opens in a tab named after it; opening it again reuses that tab.
  const handlers = api.service().handlers();
  const chat = await handlers.createChat({});
  await handlers.renameChat(chat.chatId, 'Trace the flaky test');
  await vscode.commands.executeCommand('weft.openChat', chat.chatId);
  assert.ok(await until(() => weftTabs().some((t) => t.label === 'Trace the flaky test')), 'the chat did not open in a tab named after it');
  await vscode.commands.executeCommand('weft.openChat', chat.chatId);
  assert.strictEqual(weftTabs().length, 2, 'opening a chat twice should reuse its tab');

  // Closing tabs: a used chat stays in the list, an unused one is dropped.
  const unusedId = (await handlers.listChats()).find((c) => c.title === 'New chat')?.chatId;
  await vscode.window.tabGroups.close(weftTabs());
  assert.ok(await until(async () => {
    const ids = (await handlers.listChats()).map((c) => c.chatId);
    return ids.includes(chat.chatId) && !ids.includes(unusedId);
  }), 'closing tabs should keep used chats and drop unused ones');

  // A saved chat whose tab closes right away, usually before its screen has loaded it (the tab still titled "New chat"),
  // is kept.
  const saved = await handlers.createChat({});
  await handlers.renameChat(saved.chatId, 'Keep me');
  await vscode.commands.executeCommand('weft.openChat', saved.chatId);
  assert.ok(await until(() => weftTabs().length === 1, 5000), 'the chat did not open');
  await vscode.window.tabGroups.close(weftTabs());
  await sleep(3000);
  assert.ok((await handlers.listChats()).some((c) => c.chatId === saved.chatId), 'closing a chat before it loaded deleted it');

  // A new chat whose tab closes while the chat is still being made leaves nothing behind.
  const countUnused = async () => (await handlers.listChats()).filter((c) => c.title === 'New chat').length;
  const unusedBefore = await countUnused();
  await vscode.commands.executeCommand('weft.newChat');
  assert.ok(await until(() => weftTabs().length === 1, 5000), 'the new chat did not open');
  await vscode.window.tabGroups.close(weftTabs());
  await sleep(3000);
  assert.strictEqual(weftTabs().length, 0, 'the tab did not close');
  assert.strictEqual(await countUnused(), unusedBefore, 'a new chat closed while it was being made was left behind');

  // A new chat opens beside the code being edited, not over it; the next one joins it there.
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  await vscode.commands.executeCommand('weft.newChat');
  const groupOf = (tab) => vscode.window.tabGroups.all.find((g) => g.tabs.includes(tab))?.viewColumn;
  assert.ok(await until(() => weftTabs().length === 1), 'no chat tab opened');
  assert.notStrictEqual(groupOf(weftTabs()[0]), vscode.ViewColumn.One, 'the chat opened over the code');
  assert.ok(vscode.window.visibleTextEditors.some((e) => e.document === doc), 'the code is no longer visible');
  await vscode.commands.executeCommand('weft.newChat');
  assert.ok(await until(() => weftTabs().length === 2), 'the second chat did not open');
  assert.strictEqual(groupOf(weftTabs()[0]), groupOf(weftTabs()[1]), 'chats should share one group');

  await checkPastChats(handlers);
  await checkSourceControl(api, handlers);
  await checkNotifications(api, handlers);
};

/** Past chats lists the saved chats newest first, and the one picked opens in its own tab. */
async function checkPastChats(handlers) {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const newest = await handlers.createChat({});
  await handlers.renameChat(newest.chatId, 'Newest saved chat');
  // The pick waits for a choice, so it isn't awaited; the first item, the newest chat, is accepted, again until the
  // pick has appeared (accepting before it shows does nothing).
  const picking = vscode.commands.executeCommand('weft.showHistory');
  const isOpen = () => weftTabs().some((t) => t.label === 'Newest saved chat');
  const opened = await until(async () => {
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await sleep(300);
    return isOpen();
  }, 10000);
  assert.ok(opened, 'Past chats did not open the newest chat');
  await picking;
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

/**
 * The repo and branch Weft shows are VS Code's Source Control's, they follow a branch switch there, and Connect Git
 * opens Source Control. The workspace is this extension's folder, inside the repo under test.
 */
async function checkSourceControl(api, handlers) {
  const git = vscode.extensions.getExtension('vscode.git');
  assert.ok(git, "VS Code's git extension is not available");
  await git.activate();
  const repos = git.exports.getAPI(1);
  assert.ok(await until(() => repos.repositories.length > 0, 30000), 'Source Control found no repo');
  const repoDir = repos.repositories[0].rootUri.fsPath;
  const run = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  const branch = run('rev-parse', '--abbrev-ref', 'HEAD');

  const before = await handlers.getAppState();
  assert.strictEqual(before.gitByEditor, true, 'Connect Git should be the editor\'s Source Control');
  // A detached HEAD (as CI checks out a pull request) has no branch to show or switch back to.
  if (branch === 'HEAD') console.log('  (detached HEAD: the branch checks are skipped)');
  else await checkBranchFollowed(api, handlers, repos, run, branch, before);

  await checkConnectGitOpensSourceControl();
}

/** Weft shows the branch Source Control is on; after a switch it shows the new one, and an open chat tab reloads. */
async function checkBranchFollowed(api, handlers, repos, run, branch, before) {
  assert.strictEqual(before.project?.git?.branch, branch, 'Weft should show the branch Source Control is on');
  await vscode.commands.executeCommand('weft.newChat');
  assert.ok(await until(() => weftTabs().length === 1), 'no chat tab opened');
  await sleep(2000);
  const mark = api.calls().length;
  const other = `weft-test-${Date.now()}`;
  run('switch', '-c', other);
  // VS Code notices the switch from its file watcher; this checkout may be a worktree, whose HEAD lives outside the
  // folder it watches, so Source Control is asked to look again (what its Refresh button does).
  try {
    await repos.repositories[0].status();
    assert.ok(await until(async () => (await handlers.getAppState()).project?.git?.branch === other, 30000), 'Weft did not follow the branch switch');
    assert.ok(await until(() => api.calls().slice(mark).includes('getAppState'), 10000), 'the chat tab was not told the branch changed');
  } finally {
    run('switch', branch);
    run('branch', '-D', other);
  }
}

/** Connect Git opens the editor's Source Control, not Weft's clone dialog. */
async function checkConnectGitOpensSourceControl() {
  const ran = [];
  const original = vscode.commands.executeCommand;
  vscode.commands.executeCommand = (id, ...args) => { ran.push(id); return original.call(vscode.commands, id, ...args); };
  try {
    await vscode.commands.executeCommand('weft.connectGit');
  } finally {
    vscode.commands.executeCommand = original;
  }
  assert.ok(ran.includes('workbench.view.scm'), `Connect Git did not open Source Control: ${ran.join(', ')}`);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

/**
 * A chat whose tab isn't open notifies in the editor, and "Open chat" brings it up. The engine's events are fed to the
 * service directly, so no agent runs; the editor's message calls are replaced to see what would be shown.
 */
async function checkNotifications(api, handlers) {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const chat = await handlers.createChat({});
  await handlers.renameChat(chat.chatId, 'Fix the build');
  const listeners = api.service().engine.listeners.get('*');
  const fire = (ev) => { for (const fn of listeners) fn({ chatId: chat.chatId, ...ev }); };
  const shown = [];
  const original = { info: vscode.window.showInformationMessage, warn: vscode.window.showWarningMessage };
  vscode.window.showInformationMessage = async (message, ...items) => { shown.push({ kind: 'info', message }); return items[0]; };
  vscode.window.showWarningMessage = async (message) => { shown.push({ kind: 'warning', message }); return undefined; };
  try {
    fire({ type: 'turn.start', turnId: 't1' });
    fire({ type: 'status', state: 'running' });
    fire({ type: 'turn.end', turnId: 't1', ok: true, resultText: '## Build fixed\nDetails follow.' });
    fire({ type: 'status', state: 'idle' });
    assert.deepStrictEqual(shown, [{ kind: 'info', message: 'Fix the build: Build fixed' }], 'a finished chat out of view should notify once');
    // The fake picks "Open chat".
    assert.ok(await until(() => weftTabs().some((t) => t.label === 'Fix the build')), 'Open chat did not bring the chat up');

    fire({ type: 'permission.request', requestId: 'r1', toolName: 'Bash', title: 'Run npm test', input: {} });
    fire({ type: 'permission.request', requestId: 'r1', toolName: 'Bash', title: 'Run npm test', input: {} });
    const warnings = shown.filter((s) => s.kind === 'warning');
    // The tab is open now, but VS Code's window may not be focused under test, so it can still notify; once at most.
    assert.ok(warnings.length <= 1, 'a permission request should notify at most once');
    if (warnings.length) assert.strictEqual(warnings[0].message, 'Fix the build: Run npm test');
  } finally {
    vscode.window.showInformationMessage = original.info;
    vscode.window.showWarningMessage = original.warn;
  }
}
