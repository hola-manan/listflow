/**
 * Weft's backend for a host that isn't Electron (the IDE extension): the same `window.claude` methods as
 * src/electron/main.ts (API.md), with everything platform-specific behind `HostPlatform`.
 * The organization (enterprise) layer is optional: a host that has it passes it in `HostPlatform.enterprise`.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Engine, historyCutoffs, IMAGE_MEDIA_TYPES, MAX_IMAGE_BYTES, imageMediaType, type ChatInfo, type CoreEvent, type Effort, type HistoryCutoffs, type PermissionMode } from '../core/index.js';
import type { AgentAdapter } from '../core/adapter.js';
import { permissionInput } from '../electron/permission-input.js';
import { createProcessors } from '../processors/index.js';
import { installedPreference, keepUninstalledPicks, sorterPreference, sortersByChatAgent, type SorterPreference } from '../categorize/index.js';
import { adapters, antigravityAdapter } from '../adapters/index.js';
import * as ws from '../workspace/index.js';
import { createClaudeCodeImport, type ClaudeCodeImport } from '../import/index.js';
import { ChatNotifier, type ChatNotice } from './notifications.js';
import { withEditorGit, type EditorSourceControl, type ProjectGit } from './editor-git.js';

export type Access = 'read' | 'ask' | 'edit' | 'full';
const ACCESS_TO_MODE: Record<Access, PermissionMode> = { read: 'plan', ask: 'default', edit: 'acceptEdits', full: 'bypassPermissions' };

/** What the service needs of the enterprise layer (`Enterprise` in src/enterprise/ satisfies it). */
export interface EnterprisePort {
  status(): unknown;
  guard(adapter: AgentAdapter): AgentAdapter;
  clampMode(agent: string, mode: PermissionMode): PermissionMode;
  chatRefusal(chat: ChatInfo, change: { agent?: string; model?: string; permissionMode?: PermissionMode }): string | undefined;
  hasStructurer(): boolean;
  signIn(openBrowser: (url: string) => void): Promise<unknown>;
  cancelSignIn(): void;
  signOut(): Promise<void>;
}

export interface HostPlatform {
  version: string;
  homeDir: string;
  tempDir: string;
  /** Where Weft keeps settings.json and its data folder. */
  dataRoot: string;
  /** Claude Code's config folder (its chats are read from `<dir>/projects`). */
  claudeConfigDir: string;
  /** The folder the IDE has open: the project, unless the user connected another. */
  workspaceFolder(): string | undefined;
  /** Tells one IDE window's workspace from another's, so each keeps its own connected folder. Omit for a single-window host. */
  workspaceKey?(): string | undefined;
  /** The access level new chats start at. */
  defaultAccess(): Access;
  /** The `claude` executable to run; undefined lets the Agent SDK find its own. */
  claudeExecutable(): string | undefined;
  secrets: { get(): Promise<string | undefined>; set(value: string | undefined): Promise<void> };
  pickFolder(): Promise<string | null>;
  openExternal(url: string): void;
  confirm(message: string, action?: string): Promise<boolean>;
  /** Shows a file in the IDE's editor. */
  openFile(absPath: string): Promise<void>;
  /** Shows a file's changes (against the last commit) in the IDE; the file itself when there is no diff to show. */
  openDiff(absPath: string): Promise<void>;
  /**
   * The IDE's own git (VS Code's Source Control). With it, a folder's repo and branch are what the IDE's git shows, and
   * Connect Git opens the IDE's Source Control instead of Weft's own clone dialog. Left out (Electron), Weft clones
   * repos itself.
   */
  sourceControl?: EditorSourceControl & {
    /** Shows the IDE's Source Control view (which offers Clone and Initialize Repository when the folder isn't a repo). */
    open(): Promise<void>;
  };
  /** The organization's policy layer; null or left out when it's off. */
  enterprise?: EnterprisePort | null;
  /** Sends an event to the screen. `channel` is 'claude:event' or 'claude:gitProgress'. */
  emit(channel: string, payload: unknown): void;
  /**
   * Tells the user a chat needs them, finished or failed (src/host/notifications.ts), unless they're already looking
   * at that chat. Clicking it brings the chat up. Left out: the host shows no notifications.
   */
  notify?(notice: ChatNotice): void;
}

interface Project {
  path: string;
  name: string;
  source: 'folder' | 'git';
  ignore: string[];
  access: Access;
  git?: ProjectGit;
}

interface Settings {
  dataDir?: string;
  captureTraffic?: boolean;
  userName?: string;
  autoSwitchToAgy?: boolean;
  switchBackToClaude?: boolean;
  processedHistory?: boolean;
  /** Processed history: the lowest importance of a sorted item that Claude gets, per category. Default: 4 each. */
  historyMinImportance?: HistoryCutoffs;
  cacheOneHour?: boolean;
  /** Which agent sorts replies, and with which model per agent. Default: each chat's own agent on its cheap model. */
  sortWith?: SorterPreference;
  /** Notify when a chat needs you, finishes or fails, while you're looking elsewhere. Default: on. */
  notifications?: boolean;
}

type Handler = (...args: any[]) => unknown;

const tilde = (p: string, home: string) => p.replace(/^~(?=$|[\\/])/, home);

export class WeftService {
  private engine!: Engine;
  private claudeCodeImport?: ClaudeCodeImport;
  private gitClone: AbortController | null = null;
  private gitDone: Promise<unknown> | null = null;
  private readonly running = new Set<string>();
  /** Chats whose view closed while they still had work: closed once they're done (closeBackgroundChatIfDone). */
  private readonly backgroundChats = new Set<string>();
  private apiKey: string | undefined;
  private readonly settingsFile: string;
  private readonly notifier: ChatNotifier;
  /** The engine is stopping (quit, or a restart from Settings): the turns it cuts off aren't news. */
  private isEngineStopping = false;
  /** The chat the screen shows (the desktop app, which shows one window of tabs); null when none. */
  private viewed: string | null = null;

  constructor(private readonly p: HostPlatform) {
    this.settingsFile = path.join(p.dataRoot, 'settings.json');
    this.notifier = new ChatNotifier({
      isEnabled: () => !!p.notify && (this.readSettings().notifications ?? true),
      chatOf: (chatId) => this.engine?.getStore().getChat(chatId),
      notify: (notice) => p.notify?.(notice),
    });
  }

  /** The chat the desktop app's window shows, as its screen last said (`viewingChat`). */
  viewedChat(): string | null { return this.viewed; }

  // ── settings ──
  private readSettings(): Settings { try { return JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')); } catch { return {}; } }
  private writeSettings(s: Settings) {
    fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
    // Renamed into place, so a crash mid-save can't leave a truncated file (which reads as no settings).
    const tmp = `${this.settingsFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, this.settingsFile);
  }
  /** The capture proxy carries recording, processed history and the cache TTL; it runs while any of them is on. */
  private needsProxy = (s: Settings) => (s.captureTraffic ?? true) || (s.processedHistory ?? true) || (s.cacheOneHour ?? true);

  // ── project ──
  /** What the user connected by hand (Connect folder / Git), else the IDE's open folder. */
  private project(): Project | null {
    const chosen = this.engine.getStore().readState<Project | null>(this.projectKey(), null);
    // Its repo and branch as the IDE's git shows them now (the user may have switched branch there).
    if (chosen) return withEditorGit(chosen, this.p.sourceControl);
    const folder = this.p.workspaceFolder();
    if (!folder) return null;
    const workspace: Project = { path: folder, name: path.basename(folder), source: 'folder', ignore: ws.DEFAULT_IGNORE, access: this.p.defaultAccess() };
    return withEditorGit(workspace, this.p.sourceControl);
  }
  private setProject(project: Project | null) { this.engine.getStore().writeState(this.projectKey(), project); }
  private projectKey() {
    const key = this.p.workspaceKey?.();
    return key ? `project-${createHash('sha1').update(key).digest('hex').slice(0, 12)}` : 'project';
  }
  private recentRepos() {
    return this.engine.getStore().readState<{ url: string; provider: ws.GitProvider; branch: string; name: string }[]>('recent-repos', []);
  }

  /**
   * Whether replies get sorted at all: always (each chat's own agent sorts it, so nothing extra is needed), unless the
   * enterprise layer is on and the license leaves the structurer out.
   */
  private canSort() {
    return this.p.enterprise?.hasStructurer() ?? true;
  }

  /** With the enterprise layer on, a change the policy refuses is refused before the engine stores it. */
  private refuseChange(chatId: string, change: { agent?: string; model?: string; permissionMode?: PermissionMode }) {
    const chat = this.engine.getStore().getChat(chatId);
    const refusal = chat && this.p.enterprise?.chatRefusal(chat, change);
    if (refusal) throw new Error(refusal);
  }

  // ── engine ──
  async start() {
    this.apiKey = (await this.p.secrets.get()) || process.env.ANTHROPIC_API_KEY;
    await this.startEngine();
  }

  /** How many chats are working right now (side questions included). */
  runningChats(): number { return this.running.size; }

  /** Whether this chat is working right now. */
  isRunning(chatId: string): boolean { return this.running.has(chatId); }

  /**
   * A chat's own view closed (an IDE tab) and no other shows it: one waiting for the user's answer or with work under
   * way goes on in the background (and is closed once it's done, see closeBackgroundChatIfDone), an unused one is
   * deleted, and any other is closed (it stays in the list and resumes when reopened).
   */
  closeChatView(chatId: string): 'waitingForYou' | 'running' | 'deleted' | 'closed' {
    const outcome = this.engine.isWaitingForUser(chatId) ? 'waitingForYou'
      : this.isRunning(chatId) || this.engine.hasWorkUnderWay(chatId) ? 'running' : undefined;
    if (outcome) {
      this.backgroundChats.add(chatId);
      return outcome;
    }
    if (!this.engine.isUnusedChat(chatId)) {
      this.engine.closeChat(chatId);
      return 'closed';
    }
    this.engine.deleteChat(chatId);
    return 'deleted';
  }

  /** A view shows the chat again: it's no longer left in the background. */
  openChatView(chatId: string) { this.backgroundChats.delete(chatId); }

  /**
   * A chat left in the background stops once it's done: after the event that said so has reached everyone (the
   * engine still finishes the turn after its 'idle'), and only if it's still idle, unanswered by nobody, and unviewed.
   */
  private closeBackgroundChatIfDone(ev: CoreEvent) {
    if (ev.type !== 'status' || !this.backgroundChats.has(ev.chatId)) return;
    if (ev.state === 'closed') { this.backgroundChats.delete(ev.chatId); return; }
    if (ev.state !== 'idle') return;
    setTimeout(() => {
      const isDone = !this.engine.hasWorkUnderWay(ev.chatId) && !this.engine.isWaitingForUser(ev.chatId);
      if (!isDone || !this.backgroundChats.delete(ev.chatId)) return;
      this.engine.closeChat(ev.chatId);
    }, 0);
  }

  async stop() {
    this.claudeCodeImport?.dispose();
    await this.stopEngine();
  }

  private async stopEngine() {
    this.isEngineStopping = true;
    try { await this.engine?.stop(); } finally { this.isEngineStopping = false; }
  }

  /** One start at a time: two overlapping restarts would each make an engine, and the first would never be stopped. */
  private startChain: Promise<void> = Promise.resolve();
  private startEngine(): Promise<void> {
    const run = this.startChain.catch(() => undefined).then(() => this.runStartEngine());
    this.startChain = run;
    return run;
  }

  private async runStartEngine() {
    this.claudeCodeImport?.dispose();
    await this.stopEngine();
    const s = this.readSettings();
    const ent = this.p.enterprise ?? null;
    /** With the layer on, every agent session is policy-checked and recorded. */
    const guarded = (a: AgentAdapter) => (ent ? ent.guard(a) : a);
    this.engine = new Engine(
      {
        apiKey: this.apiKey,
        dataDir: s.dataDir ?? path.join(this.p.dataRoot, 'data'),
        captureTraffic: s.captureTraffic ?? true,
        processedHistory: () => this.readSettings().processedHistory ?? true,
        historyCutoffs: () => this.readSettings().historyMinImportance ?? {},
        cacheTtl: () => ((this.readSettings().cacheOneHour ?? true) ? '1h' : '5m'),
        upstream: process.env.WEFT_UPSTREAM,
        claudeExecutable: this.p.claudeExecutable(),
        plansDir: path.join(this.p.claudeConfigDir, 'plans'),
        failover: {
          to: antigravityAdapter.id,
          isEnabled: () => this.readSettings().autoSwitchToAgy ?? true,
          switchBack: () => this.readSettings().switchBackToClaude ?? true,
        },
        // A chat moving to another agent: the organization may allow less there.
        permissionModeFor: (agent, mode) => ent?.clampMode(agent, mode) ?? mode,
      },
      createProcessors({
        // Every main-chat reply is sorted (no opt-in: decided 2026-12-13), by default with the chat's own agent on a
        // cheap model (decided 2026-12-15), so it needs nothing the user doesn't have. Settings can name another agent.
        sortReplies: {
          adapters: adapters.map(guarded),
          // Read for every sort: no restart needed.
          preference: () => sorterPreference(this.readSettings().sortWith),
          // WEFT_UPSTREAM (tests, a company gateway) is where the chats' Claude traffic goes: the sorter's goes there too.
          env: {
            ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: `weft/${this.p.version}`,
            ...(process.env.WEFT_UPSTREAM ? { ANTHROPIC_BASE_URL: process.env.WEFT_UPSTREAM } : {}),
          },
          apiKey: this.apiKey,
          executable: this.p.claudeExecutable(),
          isEnabled: () => this.canSort(),
        },
      }),
      adapters.map(guarded),
    );
    this.running.clear();
    const engine = this.engine;
    this.engine.on('*', (ev) => {
      if (ev.type === 'status') { if (ev.state === 'running' || ev.state === 'waiting') this.running.add(ev.chatId); else this.running.delete(ev.chatId); }
      this.p.emit('claude:event', ev);
      this.closeBackgroundChatIfDone(ev);
      // Turns cut off by a restart (Settings) or by quitting end as failed: that's not news, so a stopping engine is
      // quiet. Its chats closing still reach the notifier, so nothing it knew about them outlives the engine.
      const isClosing = ev.type === 'status' && ev.state === 'closed';
      if (isClosing || (engine === this.engine && !this.isEngineStopping)) this.notifier.onEvent(ev);
    });
    await this.engine.start();
    const mode = ACCESS_TO_MODE[this.p.defaultAccess()];
    this.claudeCodeImport = createClaudeCodeImport({
      engine: this.engine,
      projectsDir: path.join(this.p.claudeConfigDir, 'projects'),
      tempDir: this.p.tempDir,
      permissionMode: ent?.clampMode('claude', mode) ?? mode,
      canSort: () => this.canSort(),
      onProgress: (progress) => this.p.emit('claude:event', { type: 'import.progress', ...progress }),
    });
    // After startup, so sorting old replies and reading changed Claude Code chats never delay the screen opening.
    setTimeout(() => { this.claudeCodeImport?.resume(); this.claudeCodeImport?.keepUp(); }, 0);
  }

  // ── the window.claude methods ──
  handlers(): Record<string, Handler> {
    const e = () => this.engine;
    const { p } = this;
    return {
      getAppState: () => {
        const s = this.readSettings();
        return {
          settings: {
            hasApiKey: !!this.apiKey, userName: s.userName ?? '', captureTraffic: s.captureTraffic ?? true,
            autoSwitchToAgy: s.autoSwitchToAgy ?? true, switchBackToClaude: s.switchBackToClaude ?? true,
            processedHistory: s.processedHistory ?? true, cacheOneHour: s.cacheOneHour ?? true,
            historyMinImportance: historyCutoffs(s.historyMinImportance),
            notifications: s.notifications ?? true,
            sortWith: installedPreference(adapters, sorterPreference(s.sortWith)),
          },
          sorters: sortersByChatAgent(adapters, sorterPreference(s.sortWith)),
          project: this.project(),
          recentRepos: this.recentRepos(),
          agents: e().listAgents(),
          chats: e().listChats(),
          enterprise: p.enterprise?.status() ?? null,
          // Connect Git is the IDE's Source Control (openSourceControl), not Weft's own clone dialog.
          gitByEditor: !!p.sourceControl,
        };
      },
      saveSettings: async (patch: Settings & { apiKey?: string }) => {
        const { apiKey, ...rest } = patch;
        const before = this.readSettings();
        if (apiKey !== undefined) {
          await p.secrets.set(apiKey || undefined);
          this.apiKey = apiKey || process.env.ANTHROPIC_API_KEY;
        }
        // Read again: a host may keep the key in settings.json, and setting it just changed the file.
        const next: Settings = { ...this.readSettings() };
        for (const k of ['userName', 'captureTraffic', 'autoSwitchToAgy', 'switchBackToClaude', 'processedHistory', 'cacheOneHour'] as const) {
          if (rest[k] !== undefined) (next as Record<string, unknown>)[k] = rest[k];
        }
        // Read for every event: no restart needed.
        if (rest.notifications !== undefined) next.notifications = rest.notifications === true;
        // Read at each turn's start: no restart needed.
        if (rest.historyMinImportance !== undefined) next.historyMinImportance = historyCutoffs(rest.historyMinImportance);
        // Read for every sort: no restart needed.
        if (rest.sortWith !== undefined) next.sortWith = keepUninstalledPicks(adapters, sorterPreference(rest.sortWith), sorterPreference(before.sortWith));
        this.writeSettings(next);
        const restart = apiKey !== undefined || rest.captureTraffic !== undefined || this.needsProxy(before) !== this.needsProxy(next);
        if (restart) await this.startEngine();
        return { restarted: restart };
      },

      pickFolder: () => p.pickFolder(),
      previewFolder: (folder: string, ignore?: string[]) => {
        const r = ws.listFiles(tilde(folder, p.homeDir), ignore ?? ws.DEFAULT_IGNORE, 2000);
        return { root: r.root, total: r.files.length, ignoredCount: r.ignoredCount, truncated: r.truncated, sample: r.files.slice(0, 50) };
      },
      connectFolder: (opts: { path: string; ignore?: string[]; access?: Access }) => {
        const dir = tilde(opts.path, p.homeDir);
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Folder not found: ${dir}`);
        const proj: Project = { path: dir, name: path.basename(dir), source: 'folder', ignore: opts.ignore ?? ws.DEFAULT_IGNORE, access: opts.access ?? p.defaultAccess() };
        this.setProject(proj);
        return proj;
      },
      disconnectProject: () => this.setProject(null),
      /** The desktop app's screen says which chat it shows, so a notification about it isn't sent while it's in view. */
      viewingChat: (chatId: unknown) => { this.viewed = typeof chatId === 'string' ? chatId : null; },
      listBranches: (provider: ws.GitProvider, input: string) => ws.listBranches(ws.repoUrl(provider, input)),
      connectGit: (opts: { provider: ws.GitProvider; input: string; branch?: string; access?: Access }) => this.connectGit(opts),
      cancelGit: () => { this.gitClone?.abort(); },
      listFiles: () => { const proj = this.project(); return proj ? ws.listFiles(proj.path, proj.ignore).files : []; },
      readFile: (rel: string) => {
        const proj = this.project();
        if (!proj) throw new Error('No folder connected');
        return { ...ws.readFile(proj.path, rel), projectName: proj.name, branch: proj.git?.branch ?? null };
      },

      createChat: (opts: { model?: string; effort?: Effort; permissionMode?: PermissionMode; agent?: string } = {}) => {
        const proj = this.project();
        const wanted = opts.permissionMode ?? ACCESS_TO_MODE[proj?.access ?? p.defaultAccess()];
        // The organization may not allow the default: start at the most it allows.
        const permissionMode = p.enterprise?.clampMode(opts.agent ?? 'claude', wanted) ?? wanted;
        return e().createChat({ cwd: proj?.path ?? p.homeDir, ...opts, permissionMode });
      },
      listChats: () => e().listChats(),
      openChat: (chatId: string) => {
        this.claudeCodeImport?.sortChatNow(chatId);
        return e().openChat(chatId);
      },
      send: (chatId: string, text: string, attachments?: string[]) => e().send(chatId, text, this.checkAttachments(attachments)),
      cancelQueued: (chatId: string, queuedId: string) => e().cancelQueued(chatId, queuedId),
      sideAsk: (chatId: string, text: string, attachments?: string[]) => e().sideAsk(chatId, text, this.checkAttachments(attachments)),
      listCommands: (chatId: string) => e().commands(chatId),
      saveImage: (image: { data: string; mediaType: string }) => this.saveImage(image),
      readImage: (file: string) => this.readImage(file),
      resetSideAsk: (chatId: string) => e().resetSideAsk(chatId),
      interrupt: (chatId: string) => { this.notifier.userStopped(chatId); return e().interrupt(chatId); },
      respondPermission: (chatId: string, requestId: string, decision: unknown, extra?: unknown) =>
        e().respondPermission(chatId, requestId, permissionInput(decision, extra)),
      setPermissionMode: (chatId: string, m: PermissionMode) => { this.refuseChange(chatId, { permissionMode: m }); return e().setPermissionMode(chatId, m); },
      setModel: (chatId: string, m?: string) => { this.refuseChange(chatId, { model: m }); return e().setModel(chatId, m); },
      setEffort: (chatId: string, eff: Effort) => e().setEffort(chatId, eff),
      setAgent: (chatId: string, agent: string) => {
        const chat = e().getStore().getChat(chatId);
        if (!chat) throw new Error(`Unknown chat ${chatId}`);
        // The mode the engine will pick there (see Engine.setAgent), checked against the policy before anything moves.
        const wanted = chat.agentHistory?.[agent]?.permissionMode ?? chat.permissionMode;
        this.refuseChange(chatId, { agent, model: chat.agentHistory?.[agent]?.model, permissionMode: p.enterprise?.clampMode(agent, wanted) ?? wanted });
        return e().setAgent(chatId, agent);
      },
      renameChat: (chatId: string, title: string) => e().renameChat(chatId, title),
      closeChat: (chatId: string) => e().closeChat(chatId),
      deleteChat: (chatId: string) => {
        // A chat deleted here stays deleted, even as its Claude Code session goes on elsewhere.
        this.claudeCodeImport?.forgetChat(chatId);
        return e().deleteChat(chatId);
      },
      getTokens: (chatId: string) => e().getTokens(chatId),
      getSavings: () => e().getSavings(),
      getExchanges: (chatId: string) => e().getStore().readExchanges(chatId),

      getImportOffer: async () => ({ ...(await this.claudeCodeImport!.offer()), canSort: this.canSort(), progress: this.claudeCodeImport!.progress() }),
      importClaudeCodeChats: async (opts: { isSortingAll?: unknown }) => {
        const result = await this.claudeCodeImport!.run({ isSortingAll: opts?.isSortingAll === true });
        // The chats came in without a word each (there can be hundreds): lists of chats are read again once.
        this.p.emit('claude:event', { type: 'import.done', imported: result.imported });
        return result;
      },
      declineImport: () => this.claudeCodeImport!.decline(),

      enterpriseSignIn: async () => {
        if (!p.enterprise) throw new Error('No organization server is set up.');
        await p.enterprise.signIn((url) => { if (/^https?:\/\//i.test(url)) p.openExternal(url); });
        return p.enterprise.status();
      },
      enterpriseCancelSignIn: () => p.enterprise?.cancelSignIn(),
      enterpriseSignOut: async () => { await p.enterprise?.signOut(); return p.enterprise?.status() ?? null; },

      // Host-only helpers for the webview shim (a webview can't show confirm() or open links itself).
      confirm: (message: string, action?: string) => p.confirm(message, action),
      openExternal: (url: string) => { if (/^https?:\/\//i.test(url)) p.openExternal(url); },
      openInEditor: (rel: string) => p.openFile(this.projectFile(rel)),
      openDiff: (rel: string) => p.openDiff(this.projectFile(rel)),
      openSourceControl: async () => {
        if (!p.sourceControl) throw new Error('This host has no Source Control of its own; use Connect Git.');
        await p.sourceControl.open();
      },
    };
  }

  // ── pasted images ──
  /** Where pasted images are kept: Weft's own data, not the project. */
  private get imagesDir() { return path.join(this.p.dataRoot, 'images'); }

  private isSavedImage(file: string) {
    const inside = path.relative(this.imagesDir, path.resolve(file));
    return !!inside && ws.staysInside(inside) && !!imageMediaType(file);
  }

  /** Saves an image pasted into a message (base64 `data`), to attach by the path returned. */
  private saveImage({ data, mediaType }: { data: string; mediaType: string }): { path: string } {
    const ext = Object.entries(IMAGE_MEDIA_TYPES).find(([, type]) => type === mediaType)?.[0];
    if (!ext) throw new Error('Only PNG, JPEG, GIF and WebP images can be pasted.');
    const bytes = Buffer.from(String(data), 'base64');
    if (!bytes.length) throw new Error('The pasted image is empty.');
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`The pasted image is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the most an image can be is ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
    fs.mkdirSync(this.imagesDir, { recursive: true });
    const file = path.join(this.imagesDir, `${randomUUID()}${ext === '.jpeg' ? '.jpg' : ext}`);
    fs.writeFileSync(file, bytes);
    return { path: file };
  }

  /** A pasted image as a data URL, to show it; null once it's gone. Only images Weft saved can be read. */
  private readImage(file: string): string | null {
    if (!this.isSavedImage(file)) throw new Error('Not a pasted image');
    if (!fs.existsSync(file)) return null;
    return `data:${imageMediaType(file)};base64,${fs.readFileSync(file).toString('base64')}`;
  }

  /** Project files go by relative path; an absolute path has to be an image Weft saved (never any file on disk). */
  private checkAttachments(attachments: string[] = []): string[] {
    for (const a of attachments) if (path.isAbsolute(a) && !this.isSavedImage(a)) throw new Error(`Can't attach ${a}: only project files and pasted images can be attached.`);
    return attachments;
  }

  /** The absolute path of an existing file inside the project. */
  private projectFile(rel: string): string {
    const proj = this.project();
    if (!proj) throw new Error('No folder connected');
    if (!fs.existsSync(path.resolve(proj.path, rel))) throw new Error(`${rel} no longer exists`);
    return ws.insideFile(proj.path, rel);
  }

  private async connectGit(opts: { provider: ws.GitProvider; input: string; branch?: string; access?: Access }) {
    // A clone being cancelled removes its folder when it ends: wait, or it would remove the new clone's.
    this.gitClone?.abort();
    await this.gitDone?.catch(() => undefined);
    const ctrl = (this.gitClone = new AbortController());
    const url = ws.repoUrl(opts.provider, opts.input);
    const done = (this.gitDone = this.cloneAndConnect(url, opts, ctrl));
    try { return await done; }
    finally {
      if (this.gitClone === ctrl) this.gitClone = null;
      if (this.gitDone === done) this.gitDone = null;
    }
  }

  private async cloneAndConnect(url: string, opts: { provider: ws.GitProvider; input: string; branch?: string; access?: Access }, ctrl: AbortController) {
    const r = await ws.cloneRepo({ url, branch: opts.branch || undefined, signal: ctrl.signal, onProgress: (line) => this.p.emit('claude:gitProgress', line) });
    if (ctrl.signal.aborted) throw new Error('Cancelled');
    const name = path.basename(r.path);
    const proj: Project = { path: r.path, name, source: 'git', ignore: ws.DEFAULT_IGNORE, access: opts.access ?? this.p.defaultAccess(), git: { url, provider: opts.provider, branch: r.branch } };
    this.setProject(proj);
    const label = opts.input.includes('/') && !opts.input.includes(':') ? opts.input.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '') : name;
    const recent = [{ url, provider: opts.provider, branch: r.branch, name: label }, ...this.recentRepos().filter((x) => !ws.sameRepo(x.url, url))].slice(0, 8);
    this.engine.getStore().writeState('recent-repos', recent);
    return { ...proj, warning: r.warning ?? null };
  }
}
