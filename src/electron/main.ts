/**
 * Electron main process: owns the Engine and workspace services and exposes
 * them to the window as `window.claude` (see preload.cjs and API.md).
 */
import { app, BrowserWindow, Menu, ipcMain, dialog, safeStorage, shell, type MenuItemConstructorOptions } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, type Effort, type PermissionMode } from '../core/index.js';
import { permissionInput } from './permission-input.js';
import { createProcessors } from '../processors/index.js';
import { adapters, antigravityAdapter } from '../adapters/index.js';
import { Enterprise, type EnterpriseStatus } from '../enterprise/index.js';
import { KeychainStateStorage } from './enterprise-storage.js';
import * as ws from '../workspace/index.js';
import { createClaudeCodeImport, type ClaudeCodeImport } from '../import/index.js';
import { rebuildAndRestart } from './dev-restart.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Lets tests keep their data out of the real app's: on Windows, Electron finds
// the user-data folder through the system, not through HOME or APPDATA.
if (process.env.LISTFLOW_USER_DATA) app.setPath('userData', process.env.LISTFLOW_USER_DATA);

type Access = 'read' | 'ask' | 'edit' | 'full';
const accessToMode: Record<Access, PermissionMode> = { read: 'plan', ask: 'default', edit: 'acceptEdits', full: 'bypassPermissions' };
// New chats never ask unless the folder says otherwise (decided 2026-12-13).
const DEFAULT_ACCESS: Access = 'full';
/**
 * On Windows and Linux there's no title bar or menu bar: the system's own minimize / maximize / close (Windows 11
 * snap layouts included) sit over the top-right corner in the tab strip's colors, and the page leaves room for them
 * (styles.css, `.clear-window-controls`). Colors are the design tokens dark-surface-container-low and
 * dark-on-surface-variant; the height is the tab strip's (ui/src/components/tabs.js, TAB_STRIP_HEIGHT) without its
 * 1px bottom line, so the line runs under the buttons too. Change them together.
 * macOS keeps its usual title bar.
 */
const WINDOW_CONTROLS = { color: '#292A2D', symbolColor: '#BDC1C6', height: 42 };
const titleBar = process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' as const, titleBarOverlay: WINDOW_CONTROLS };

interface Project {
  path: string;
  name: string;
  source: 'folder' | 'git';
  ignore: string[];
  access: Access;
  git?: { url: string; provider: ws.GitProvider; branch: string };
}
interface Settings {
  apiKeyEnc?: string;
  dataDir?: string;
  captureTraffic?: boolean;
  userName?: string;
  /** The organization's enterprise server. Left out (and no LISTFLOW_ENTERPRISE_URL): the enterprise layer is off. */
  enterpriseUrl?: string;
  /** Move a chat to Antigravity when Claude hits its usage limit. Default: on. */
  autoSwitchToAgy?: boolean;
  /** Move it back to Claude on the first message after the limit resets. Default: on. */
  switchBackToClaude?: boolean;
  /** Send Claude each earlier turn as a short processed entry instead of the whole raw history. Default: on. */
  processedHistory?: boolean;
  /** Keep Claude's prompt cache for an hour instead of 5 minutes. Default: on. */
  cacheOneHour?: boolean;
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const readSettings = (): Settings => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
const writeSettings = (s: Settings) => fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
/** The capture proxy carries recording, processed history and the cache TTL; it runs while any of them is on. */
const needsProxy = (s: Settings) => (s.captureTraffic ?? true) || (s.processedHistory ?? true) || (s.cacheOneHour ?? true);
const decryptKey = (s: Settings) => (s.apiKeyEnc && safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(s.apiKeyEnc, 'base64')) : undefined);

let win: BrowserWindow | null = null;
let engine: Engine;
/** Bringing in Claude Code chats (once per user); made again with each engine. */
let claudeCodeImport: ClaudeCodeImport;
const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR ?? path.join(app.getPath('home'), '.claude');
/** Null when the enterprise layer is off: everything then runs as it always did. */
let enterprise: Enterprise | null = null;

// On quit the engine shuts chats down after the window is gone; those events have nowhere to go.
const send = (channel: string, payload: unknown) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
};
const project = (): Project | null => engine.getStore().readState<Project | null>('project', null);
const setProject = (p: Project | null) => engine.getStore().writeState('project', p);
const canSortReplies = () => adapters.some((a) => a.id === antigravityAdapter.id);
const recentRepos = () => engine.getStore().readState<{ url: string; provider: ws.GitProvider; branch: string; name: string }[]>('recent-repos', []);

/** An admin can set the server for everyone through the environment (MDM); settings.json is the fallback. */
const enterpriseUrl = () => process.env.LISTFLOW_ENTERPRISE_URL || readSettings().enterpriseUrl;

async function connectEnterprise() {
  const baseUrl = enterpriseUrl();
  if (!baseUrl) return null;
  return Enterprise.connect({
    baseUrl, appVersion: app.getVersion(),
    storage: new KeychainStateStorage(path.join(app.getPath('userData'), 'enterprise-state.json')),
    onChange: (status: EnterpriseStatus) => send('claude:enterprise', status),
  });
}

/** With the enterprise layer on, every agent session is policy-checked and recorded. */
const guarded = <A extends (typeof adapters)[number]>(adapter: A) => (enterprise ? enterprise.guard(adapter) : adapter);

/** Whether replies get sorted at all: Antigravity installed, and (with the enterprise layer) the license allows it. */
const isSortingOn = () => canSortReplies() && (enterprise?.hasStructurer() ?? true);

async function startEngine() {
  claudeCodeImport?.dispose();
  await engine?.stop();
  const s = readSettings();
  engine = new Engine(
    {
      apiKey: decryptKey(s) ?? process.env.ANTHROPIC_API_KEY,
      dataDir: s.dataDir ?? path.join(app.getPath('userData'), 'data'),
      captureTraffic: s.captureTraffic ?? true,
      // Read at the start of every turn: no restart needed (unless the proxy has to start or stop, see saveSettings).
      processedHistory: () => readSettings().processedHistory ?? true,
      cacheTtl: () => ((readSettings().cacheOneHour ?? true) ? '1h' : '5m'),
      upstream: process.env.LISTFLOW_UPSTREAM,
      claudeExecutable: process.env.LISTFLOW_CLAUDE_EXECUTABLE,
      plansDir: process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, 'plans') : undefined,
      // Claude at its usage limit: the chat goes on in Antigravity (decided 2026-12-13; Settings can turn it off).
      failover: {
        to: antigravityAdapter.id,
        isEnabled: () => readSettings().autoSwitchToAgy ?? true,
        switchBack: () => readSettings().switchBackToClaude ?? true,
      },
      // A chat moving to another agent: the organization may allow less there (Antigravity never gets Full access).
      permissionModeFor: (agent, mode) => enterprise?.clampMode(agent, mode) ?? mode,
    },
    createProcessors({
      // Every main-chat reply is sorted whenever Antigravity is installed (no opt-in: decided 2026-12-13).
      // With the enterprise layer on, sorting (the structurer) also needs the license feature.
      sortReplies: canSortReplies()
        ? { adapter: guarded(antigravityAdapter), env: process.env, isEnabled: () => enterprise?.hasStructurer() ?? true }
        : undefined,
    }),
    adapters.map(guarded),
  );
  engine.on('*', (ev) => send('claude:event', ev));
  await engine.start();
  claudeCodeImport = createClaudeCodeImport({
    engine,
    projectsDir: path.join(claudeConfigDir(), 'projects'),
    tempDir: app.getPath('temp'),
    // Resumed chats start with the access a new chat gets, within what the organization allows.
    permissionMode: enterprise?.clampMode('claude', accessToMode[DEFAULT_ACCESS]) ?? accessToMode[DEFAULT_ACCESS],
    canSort: isSortingOn,
    onProgress: (progress) => send('claude:event', { type: 'import.progress', ...progress }),
  });
  // After startup, so sorting old replies never delays the window opening.
  setTimeout(() => claudeCodeImport.resume(), 0);
}

/**
 * The app's menu: Electron's default without Close Window, whose Cmd+W (Ctrl+W on Windows and Linux) would close
 * Listflow and stop every chat. The page uses that key to close a tab (ui/src/keys.js). Its other keys (copy and
 * paste, undo, zoom, reload, developer tools, minimize, quit) stay as they were. Windows and Linux show no menu bar
 * (titleBarStyle above), but its keys still work.
 */
function setAppMenu() {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    // Quit lives in the app menu on a Mac and in the File menu elsewhere (which holds nothing else off a Mac).
    isMac ? { role: 'appMenu' } : { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : [])] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#202124',
    title: 'Listflow',
    ...titleBar,
    webPreferences: { preload: path.join(root, 'src/electron/preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  // Links in replies can come from tool output (e.g. a cloned repo): only web links leave the app.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
  if (process.env.UI_URL) void win.loadURL(process.env.UI_URL);
  else void win.loadFile(path.join(root, 'ui/index.html'));
}

const handle = (name: string, fn: (...args: any[]) => unknown) => ipcMain.handle(`claude:${name}`, (_e, ...args) => fn(...args));

// ── app state ──
handle('getAppState', () => {
  const s = readSettings();
  return {
    settings: {
      hasApiKey: !!s.apiKeyEnc || !!process.env.ANTHROPIC_API_KEY, userName: s.userName ?? '', captureTraffic: s.captureTraffic ?? true,
      autoSwitchToAgy: s.autoSwitchToAgy ?? true, switchBackToClaude: s.switchBackToClaude ?? true,
      processedHistory: s.processedHistory ?? true, cacheOneHour: s.cacheOneHour ?? true,
    },
    project: project(),
    recentRepos: recentRepos(),
    agents: engine.listAgents(),
    chats: engine.listChats(),
    enterprise: enterprise?.status() ?? null,
    isDev: !app.isPackaged,
  };
});
// Development only: a packaged app has no source to build.
if (!app.isPackaged) handle('devRestart', () => rebuildAndRestart(root));
handle('saveSettings', async (patch: {
  apiKey?: string; userName?: string; captureTraffic?: boolean; autoSwitchToAgy?: boolean; switchBackToClaude?: boolean;
  processedHistory?: boolean; cacheOneHour?: boolean;
}) => {
  const { apiKey, userName, captureTraffic, autoSwitchToAgy, switchBackToClaude, processedHistory, cacheOneHour } = patch;
  const before = readSettings();
  const s: Settings = {
    ...readSettings(), ...(userName !== undefined ? { userName } : {}), ...(captureTraffic !== undefined ? { captureTraffic } : {}),
    // Read on every limit: no restart needed.
    ...(autoSwitchToAgy !== undefined ? { autoSwitchToAgy } : {}), ...(switchBackToClaude !== undefined ? { switchBackToClaude } : {}),
    // Read at each turn's start: no restart needed.
    ...(processedHistory !== undefined ? { processedHistory } : {}), ...(cacheOneHour !== undefined ? { cacheOneHour } : {}),
  };
  if (apiKey !== undefined) {
    if (!apiKey) delete s.apiKeyEnc;
    else if (safeStorage.isEncryptionAvailable()) s.apiKeyEnc = safeStorage.encryptString(apiKey).toString('base64');
    else throw new Error('Your OS keychain is unavailable. Set ANTHROPIC_API_KEY in your environment instead.');
  }
  writeSettings(s);
  const restart = apiKey !== undefined || captureTraffic !== undefined || needsProxy(before) !== needsProxy(s);
  if (restart) await startEngine();
  return { restarted: restart };
});

// ── project: folder & git ──
handle('pickFolder', async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('previewFolder', (folder: string, ignore?: string[]) => {
  const r = ws.listFiles(folder.replace(/^~(?=$|[\\/])/, app.getPath('home')), ignore ?? ws.DEFAULT_IGNORE, 2000);
  return { root: r.root, total: r.files.length, ignoredCount: r.ignoredCount, truncated: r.truncated, sample: r.files.slice(0, 50) };
});
handle('connectFolder', (opts: { path: string; ignore?: string[]; access?: Access }) => {
  const p = opts.path.replace(/^~(?=$|[\\/])/, app.getPath('home'));
  if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(`Folder not found: ${p}`);
  const proj: Project = { path: p, name: path.basename(p), source: 'folder', ignore: opts.ignore ?? ws.DEFAULT_IGNORE, access: opts.access ?? DEFAULT_ACCESS };
  setProject(proj);
  return proj;
});
handle('disconnectProject', () => setProject(null));
handle('listBranches', (provider: ws.GitProvider, input: string) => ws.listBranches(ws.repoUrl(provider, input)));
/** The clone in progress, so Cancel can stop it. One at a time: a new connect cancels the old one. */
let gitClone: AbortController | null = null;
handle('connectGit', async (opts: { provider: ws.GitProvider; input: string; branch?: string; access?: Access }) => {
  gitClone?.abort();
  const ctrl = (gitClone = new AbortController());
  const url = ws.repoUrl(opts.provider, opts.input);
  try {
    const r = await ws.cloneRepo({ url, branch: opts.branch || undefined, signal: ctrl.signal, onProgress: (line) => send('claude:gitProgress', line) });
    if (ctrl.signal.aborted) throw new Error('Cancelled');
    const name = path.basename(r.path);
    const proj: Project = { path: r.path, name, source: 'git', ignore: ws.DEFAULT_IGNORE, access: opts.access ?? DEFAULT_ACCESS, git: { url, provider: opts.provider, branch: r.branch } };
    setProject(proj);
    const recent = [{ url, provider: opts.provider, branch: r.branch, name: opts.input.includes('/') && !opts.input.includes(':') ? opts.input.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '') : name },
      ...recentRepos().filter((x) => !ws.sameRepo(x.url, url))].slice(0, 8);
    engine.getStore().writeState('recent-repos', recent);
    return { ...proj, warning: r.warning ?? null };
  } finally {
    if (gitClone === ctrl) gitClone = null;
  }
});
handle('cancelGit', () => { gitClone?.abort(); });
handle('listFiles', () => {
  const p = project();
  return p ? ws.listFiles(p.path, p.ignore).files : [];
});
handle('readFile', (rel: string) => {
  const p = project();
  if (!p) throw new Error('No folder connected');
  return { ...ws.readFile(p.path, rel), projectName: p.name, branch: p.git?.branch ?? null };
});

// ── chats ──
handle('createChat', (opts: { model?: string; effort?: Effort; permissionMode?: PermissionMode; agent?: string } = {}) => {
  const p = project();
  const wanted = opts.permissionMode ?? accessToMode[p?.access ?? DEFAULT_ACCESS];
  // The organization may not allow the default: start at the most it allows.
  const permissionMode = enterprise?.clampMode(opts.agent ?? 'claude', wanted) ?? wanted;
  return engine.createChat({ cwd: p?.path ?? app.getPath('home'), ...opts, permissionMode });
});
handle('listChats', () => engine.listChats());
handle('openChat', (chatId: string) => {
  // An imported chat still waiting in "sort everything" sorts all its replies in order first.
  claudeCodeImport.sortChatNow(chatId);
  return engine.openChat(chatId);
});
handle('send', (chatId: string, text: string, attachments?: string[]) => engine.send(chatId, text, attachments));
handle('cancelQueued', (chatId: string, queuedId: string) => engine.cancelQueued(chatId, queuedId));
handle('sideAsk', (chatId: string, text: string) => engine.sideAsk(chatId, text));
handle('resetSideAsk', (chatId: string) => engine.resetSideAsk(chatId));
handle('interrupt', (chatId: string) => engine.interrupt(chatId));
handle('respondPermission', (chatId: string, requestId: string, decision: unknown, extra?: unknown) =>
  engine.respondPermission(chatId, requestId, permissionInput(decision, extra)));
/** With the enterprise layer on, a change the policy refuses is refused before the engine stores it. */
const refuseChange = (chatId: string, change: { agent?: string; model?: string; permissionMode?: PermissionMode }) => {
  const chat = engine.getStore().getChat(chatId);
  const refusal = chat && enterprise?.chatRefusal(chat, change);
  if (refusal) throw new Error(refusal);
};
handle('setPermissionMode', (chatId: string, m: PermissionMode) => { refuseChange(chatId, { permissionMode: m }); return engine.setPermissionMode(chatId, m); });
handle('setModel', (chatId: string, m?: string) => { refuseChange(chatId, { model: m }); return engine.setModel(chatId, m); });
handle('setEffort', (chatId: string, e: Effort) => engine.setEffort(chatId, e));
handle('setAgent', (chatId: string, agent: string) => {
  const chat = engine.getStore().getChat(chatId);
  if (!chat) throw new Error(`Unknown chat ${chatId}`);
  // The mode the engine will pick there (see Engine.setAgent), checked against the policy before anything moves.
  const wanted = chat.agentHistory?.[agent]?.permissionMode ?? chat.permissionMode;
  refuseChange(chatId, { agent, model: chat.agentHistory?.[agent]?.model, permissionMode: enterprise?.clampMode(agent, wanted) ?? wanted });
  return engine.setAgent(chatId, agent);
});
handle('renameChat', (chatId: string, title: string) => engine.renameChat(chatId, title));
handle('closeChat', (chatId: string) => engine.closeChat(chatId));
handle('deleteChat', (chatId: string) => engine.deleteChat(chatId));
handle('getTokens', (chatId: string) => engine.getTokens(chatId));
handle('getExchanges', (chatId: string) => engine.getStore().readExchanges(chatId));

// ── Claude Code chats (docs/spec.md, section 3) ──
handle('getImportOffer', async () => ({ ...(await claudeCodeImport.offer()), canSort: isSortingOn(), progress: claudeCodeImport.progress() }));
handle('importClaudeCodeChats', (opts: { isSortingAll?: unknown }) => claudeCodeImport.run({ isSortingAll: opts?.isSortingAll === true }));
handle('declineImport', () => claudeCodeImport.decline());

// ── enterprise (null / no-ops while the layer is off) ──
handle('enterpriseSignIn', async () => {
  if (!enterprise) throw new Error('No organization server is set up.');
  await enterprise.signIn((url) => { if (/^https?:\/\//i.test(url)) void shell.openExternal(url); });
  return enterprise.status();
});
handle('enterpriseCancelSignIn', () => enterprise?.cancelSignIn());
handle('enterpriseSignOut', async () => { await enterprise?.signOut(); return enterprise?.status() ?? null; });

app.whenReady().then(async () => {
  try { enterprise = await connectEnterprise(); }
  catch (e) { dialog.showErrorBox('Organization sign-in unavailable', `Listflow couldn't start its connection to ${enterpriseUrl()}: ${(e as Error).message}`); app.quit(); return; }
  await startEngine();
  setAppMenu();
  createWindow();
});
app.on('window-all-closed', async () => {
  // Quit even if stopping fails: otherwise the app lives on with no window (and a dev restart never reopens it).
  try {
    claudeCodeImport?.dispose();
    await engine?.stop();
    // After the engine: closing its sessions records their end, and this sends what's queued.
    await enterprise?.close();
  } finally {
    app.quit();
  }
});
