/**
 * Electron main process: the window, the OS keychain, dialogs and the organization layer. The engine and every
 * `window.claude` method live in WeftService (src/host/service.ts), shared with the IDE extension; this file
 * gives it Electron's side of the platform and exposes it to the window (see preload.cjs and API.md).
 */
import { app, BrowserWindow, Menu, Notification, ipcMain, dialog, safeStorage, shell, type MenuItemConstructorOptions } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Enterprise, EnterpriseStatus } from '../enterprise/index.js';
import { WeftService, type HostPlatform } from '../host/service.js';
import type { ChatNotice } from '../host/notifications.js';
import { LEGACY_APP_NAME, adoptLegacyFolder } from '../core/index.js';
import { rebuildAndRestart } from './dev-restart.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Which of the two apps this is, for showing developers both and keeping the one they prefer: 'weft', or 'lean'
 * (`npm run dev:lean`, or WEFT_VARIANT=lean), which is Weft with the tokens processed history saves up front.
 * Lean has its own name and data folder, so both can run side by side without sharing chats.
 */
const VARIANT: 'weft' | 'lean' = process.argv.includes('--lean') || process.env.WEFT_VARIANT === 'lean' ? 'lean' : 'weft';
const APP_NAME = VARIANT === 'lean' ? 'Weft Lean' : 'Weft';
if (VARIANT === 'lean') app.setName(APP_NAME);

// Lets tests keep their data out of the real app's: on Windows, Electron finds
// the user-data folder through the system, not through HOME or APPDATA.
const legacyUserData = path.join(app.getPath('appData'), LEGACY_APP_NAME);
if (process.env.WEFT_USER_DATA) app.setPath('userData', process.env.WEFT_USER_DATA);
else if (VARIANT === 'lean') app.setPath('userData', path.join(app.getPath('appData'), APP_NAME));
else app.setPath('userData', adoptLegacyFolder(legacyUserData, app.getPath('userData')));
/** The old folder couldn't be moved, usually because Listflow is still running and has it open. */
const isStuckOnLegacyData = !process.env.WEFT_USER_DATA && app.getPath('userData') === legacyUserData;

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

/** What main.ts itself keeps in settings.json (the rest is the service's): the encrypted API key and the server URL. */
interface Settings {
  apiKeyEnc?: string;
  /** The organization's enterprise server. Left out (and no WEFT_ENTERPRISE_URL): the enterprise layer is off. */
  enterpriseUrl?: string;
  [key: string]: unknown;
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const readSettings = (): Settings => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
/** Written to a temp file and renamed, so a crash mid-save can't leave a truncated file (which reads as no settings). */
const writeSettings = (s: Settings) => {
  const file = settingsFile();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, file);
};

/** Linux without a keyring: safeStorage reports it available but encrypts with a fixed key. */
const usesPlainTextBackend = () =>
  process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function' && safeStorage.getSelectedStorageBackend() === 'basic_text';

let win: BrowserWindow | null = null;
let service: WeftService;
/** Null when the enterprise layer is off: everything then runs as it always did. */
let enterprise: Enterprise | null = null;

// On quit the engine shuts chats down after the window is gone; those events have nowhere to go.
const send = (channel: string, payload: unknown) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
};

/** Each chat's notification on screen, kept so its click handler lives (and a newer one about the chat replaces it). */
const notices = new Map<string, Notification>();

/** Whether the user is looking at this chat: the window is in front and its screen shows the chat. */
const isInView = (chatId: string) => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused() && service.viewedChat() === chatId;

/** The system's notification for a chat, unless it's in view. Clicking it brings the window forward on that chat. */
function notify(notice: ChatNotice) {
  if (!Notification.isSupported() || isInView(notice.chatId)) return;
  notices.get(notice.chatId)?.close();
  const n = new Notification({ title: notice.title, body: notice.body, silent: notice.kind === 'done' });
  const forget = () => { if (notices.get(notice.chatId) === n) notices.delete(notice.chatId); };
  n.on('click', () => {
    forget();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    send('claude:event', { type: 'host.openChat', chatId: notice.chatId });
  });
  n.on('close', forget);
  notices.set(notice.chatId, n);
  n.show();
}

/** The chat came into view: its notification has nothing more to say. */
function clearNoticeInView() {
  const chatId = service?.viewedChat();
  if (chatId && isInView(chatId)) { notices.get(chatId)?.close(); notices.delete(chatId); }
}

/** An admin can set the server for everyone through the environment (MDM); settings.json is the fallback. */
const enterpriseUrl = () => process.env.WEFT_ENTERPRISE_URL || readSettings().enterpriseUrl;

async function connectEnterprise() {
  const baseUrl = enterpriseUrl();
  if (!baseUrl) return null;
  // Loaded only when a server is set, so the app starts on a machine that doesn't have the enterprise layer.
  const [{ Enterprise }, { KeychainStateStorage }] = await Promise.all([import('../enterprise/index.js'), import('./enterprise-storage.js')]);
  return Enterprise.connect({
    baseUrl, appVersion: app.getVersion(),
    storage: new KeychainStateStorage(path.join(app.getPath('userData'), 'enterprise-state.json')),
    onChange: (status: EnterpriseStatus) => send('claude:enterprise', status),
  });
}

function createPlatform(): HostPlatform {
  return {
    version: app.getVersion(),
    homeDir: app.getPath('home'),
    tempDir: app.getPath('temp'),
    dataRoot: app.getPath('userData'),
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? path.join(app.getPath('home'), '.claude'),
    workspaceFolder: () => undefined,
    // New chats never ask unless the folder says otherwise (decided 2026-12-13).
    defaultAccess: () => 'full',
    claudeExecutable: () => process.env.WEFT_CLAUDE_EXECUTABLE,
    secrets: {
      get: async () => {
        const enc = readSettings().apiKeyEnc;
        if (!enc || !safeStorage.isEncryptionAvailable()) return undefined;
        // A key saved before the rename can't be read on macOS: the keychain entry that encrypted it was Listflow's.
        // Then there's no saved key, and the user enters it again.
        try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); } catch { return undefined; }
      },
      set: async (value) => {
        const s = readSettings();
        if (!value) delete s.apiKeyEnc;
        // On Linux without a keyring, Electron "encrypts" with a fixed built-in key: that is plain text on disk.
        else if (safeStorage.isEncryptionAvailable() && !usesPlainTextBackend()) s.apiKeyEnc = safeStorage.encryptString(value).toString('base64');
        else throw new Error('Your OS keychain is unavailable. Set ANTHROPIC_API_KEY in your environment instead.');
        writeSettings(s);
      },
    },
    pickFolder: async () => {
      const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    },
    openExternal: (url) => { void shell.openExternal(url); },
    confirm: async (message) => (await dialog.showMessageBox(win!, { type: 'warning', message, buttons: ['OK', 'Cancel'], cancelId: 1 })).response === 0,
    openFile: async (absPath) => { await shell.openPath(absPath); },
    openDiff: async (absPath) => { await shell.openPath(absPath); },
    enterprise,
    emit: send,
    notify,
  };
}

/**
 * The app's menu: Electron's default without Close Window, whose Cmd+W (Ctrl+W on Windows and Linux) would close
 * Weft and stop every chat. The page uses that key to close a tab (ui/src/keys.js). Its other keys (copy and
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

const appPageUrl = () => (process.env.UI_URL ? new URL(process.env.UI_URL).origin : pathToFileURL(path.join(root, 'ui')).href);
const isAppPage = (url: string | undefined) => !!url && url.startsWith(appPageUrl());

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#202124',
    title: APP_NAME,
    ...titleBar,
    webPreferences: { preload: path.join(root, 'src/electron/preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  // Links in replies can come from tool output (e.g. a cloned repo): only web links leave the app.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
  // Dropping a link or file on the window would otherwise navigate it away, and the new page would get `window.claude`.
  win.webContents.on('will-navigate', (e, url) => { if (url !== win?.webContents.getURL()) e.preventDefault(); });
  win.on('focus', clearNoticeInView);
  if (process.env.UI_URL) void win.loadURL(process.env.UI_URL);
  else void win.loadFile(path.join(root, 'ui/index.html'));
}

// Windows shows a notification only for an app with an id; a development build goes by its electron.exe.
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'com.weftcode.weft' : process.execPath);

app.whenReady().then(async () => {
  // Running on the folder Listflow still has open would put two engines on the same chats.
  if (isStuckOnLegacyData) {
    dialog.showErrorBox('Close Listflow first', `Weft is the new name for Listflow, and moves its data to a new folder the first time it starts. It couldn't move ${legacyUserData}. Close Listflow if it's running, then start Weft again.`);
    app.quit();
    return;
  }
  try { enterprise = await connectEnterprise(); }
  catch (e) { dialog.showErrorBox('Organization sign-in unavailable', `Weft couldn't start its connection to ${enterpriseUrl()}: ${(e as Error).message}`); app.quit(); return; }
  service = new WeftService(createPlatform());
  // The methods of `window.claude` (API.md); the preload script lists the same names.
  const handlers = service.handlers();
  // Electron only: whether this is a development build, and (then) the Restart button's rebuild.
  const getAppState = handlers.getAppState;
  handlers.getAppState = () => ({ ...(getAppState() as object), isDev: !app.isPackaged, variant: VARIANT, appName: APP_NAME });
  // Development only: a packaged app has no source to build.
  if (!app.isPackaged) handlers.devRestart = () => rebuildAndRestart(root);
  const viewingChat = handlers.viewingChat;
  handlers.viewingChat = (chatId: unknown) => { viewingChat(chatId); clearNoticeInView(); };
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(`claude:${name}`, (e, ...args) => {
      // Only the app's own page may call the service.
      if (!isAppPage(e.senderFrame?.url)) throw new Error('Not allowed from this page.');
      return fn(...args);
    });
  }
  await service.start();
  setAppMenu();
  createWindow();
});
/** Stops the engine and the enterprise layer once; used by every way of quitting. */
let shuttingDown = false;
async function shutDown() {
  try {
    await service?.stop();
    // After the engine: closing its sessions records their end, and this sends what's queued.
    await enterprise?.close();
  } catch { /* quit even if stopping fails: otherwise the app lives on with no window */ }
}
// Quit from the menu or Cmd/Ctrl+Q doesn't emit window-all-closed, so it comes here too.
app.on('before-quit', (e) => {
  if (shuttingDown) return;
  shuttingDown = true;
  e.preventDefault();
  void shutDown().finally(() => app.quit());
});
app.on('window-all-closed', () => { app.quit(); });
