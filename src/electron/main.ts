/**
 * Electron main process: the window, the OS keychain, dialogs and the organization layer. The engine and every
 * `window.claude` method live in ListflowService (src/host/service.ts), shared with the IDE extension; this file
 * gives it Electron's side of the platform and exposes it to the window (see preload.cjs and API.md).
 */
import { app, BrowserWindow, ipcMain, dialog, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Enterprise, EnterpriseStatus } from '../enterprise/index.js';
import { ListflowService, type HostPlatform } from '../host/service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Lets tests keep their data out of the real app's: on Windows, Electron finds
// the user-data folder through the system, not through HOME or APPDATA.
if (process.env.LISTFLOW_USER_DATA) app.setPath('userData', process.env.LISTFLOW_USER_DATA);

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
  /** The organization's enterprise server. Left out (and no LISTFLOW_ENTERPRISE_URL): the enterprise layer is off. */
  enterpriseUrl?: string;
  [key: string]: unknown;
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const readSettings = (): Settings => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
const writeSettings = (s: Settings) => fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));

let win: BrowserWindow | null = null;
let service: ListflowService;
/** Null when the enterprise layer is off: everything then runs as it always did. */
let enterprise: Enterprise | null = null;

// On quit the engine shuts chats down after the window is gone; those events have nowhere to go.
const send = (channel: string, payload: unknown) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
};

/** An admin can set the server for everyone through the environment (MDM); settings.json is the fallback. */
const enterpriseUrl = () => process.env.LISTFLOW_ENTERPRISE_URL || readSettings().enterpriseUrl;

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
    claudeExecutable: () => process.env.LISTFLOW_CLAUDE_EXECUTABLE,
    secrets: {
      get: async () => {
        const enc = readSettings().apiKeyEnc;
        return enc && safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(enc, 'base64')) : undefined;
      },
      set: async (value) => {
        const s = readSettings();
        if (!value) delete s.apiKeyEnc;
        else if (safeStorage.isEncryptionAvailable()) s.apiKeyEnc = safeStorage.encryptString(value).toString('base64');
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
  };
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

app.whenReady().then(async () => {
  try { enterprise = await connectEnterprise(); }
  catch (e) { dialog.showErrorBox('Organization sign-in unavailable', `Listflow couldn't start its connection to ${enterpriseUrl()}: ${(e as Error).message}`); app.quit(); return; }
  service = new ListflowService(createPlatform());
  // The methods of `window.claude` (API.md); the preload script lists the same names.
  for (const [name, fn] of Object.entries(service.handlers())) ipcMain.handle(`claude:${name}`, (_e, ...args) => fn(...args));
  await service.start();
  createWindow();
});
app.on('window-all-closed', async () => {
  await service?.stop();
  // After the engine: closing its sessions records their end, and this sends what's queued.
  await enterprise?.close();
  app.quit();
});
