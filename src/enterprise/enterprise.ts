/**
 * Listflow's side of the enterprise layer (../enterprise-layer, docs/integration-guide.md):
 * sign-in, the organization's policy for sessions, commands and permission modes,
 * session audit and usage, and the license gate on the structurer (reply sorting).
 *
 * Sent to the organization's server: who signed in, session details (agent, model,
 * permission level, repository id, outcome, mode and model changes) and usage
 * (tokens, cost, duration). Never sent: prompts, replies, commands, file paths or contents.
 */
import { EnterpriseClient, HttpStatusError, NotSignedInError, PolicyDeniedError, type StateStorage } from '@enterprise-layer/sdk';
import { evaluateCommand, evaluateSession } from '@enterprise-layer/contract';
import type { AgentAdapter, CommandCheck } from '../core/adapter.js';
import type { PermissionMode } from '../core/types.js';
import { guardAdapter, type SessionGate, type SessionRecord } from './guarded-adapter.js';
import { MODES_BY_REACH, describeSession, layerAgentId, permissionLevel, uncheckedCommandsRefusal, type SessionDescription } from './session-request.js';
import type { ChatInfo } from '../core/types.js';

/** The license feature that switches reply sorting on. */
export const STRUCTURER_FEATURE = 'structurer';
const REFRESH_INTERVAL_MS = 5 * 60_000;
const SIGN_IN_FIRST = 'Sign in to your organization first (Settings, Organization).';
const COMMAND_BLOCKED = "Your organization's policy blocks this command.";

export interface EnterpriseOptions {
  baseUrl: string;
  appVersion: string;
  storage: StateStorage;
  /** Called whenever status() may have changed (sign-in, refresh, sign-out). */
  onChange(status: EnterpriseStatus): void;
  fetch?: typeof fetch;
}

/** What the UI shows. */
export interface EnterpriseStatus {
  serverUrl: string;
  isSignedIn: boolean;
  user?: { email: string; name?: string; role: string };
  org?: string;
  licenseState?: string;
  hasStructurer: boolean;
  /** Claude chat modes the policy allows; all of them when there's no policy yet. */
  allowedPermissionModes: PermissionMode[];
  /** While signing in: the code to confirm in the browser. */
  signIn?: { userCode: string; url: string };
  /** Last problem reaching the server, if any. Cached policy still applies. */
  problem?: string;
}

export class Enterprise implements SessionGate {
  private signInCode?: EnterpriseStatus['signIn'];
  private signInAbort?: AbortController;
  private problem?: string;
  private timer?: NodeJS.Timeout;

  private constructor(private client: EnterpriseClient, private opts: EnterpriseOptions) {}

  static async connect(opts: EnterpriseOptions): Promise<Enterprise> {
    const client = await EnterpriseClient.create({
      baseUrl: opts.baseUrl, appVersion: opts.appVersion, storage: opts.storage, fetch: opts.fetch,
      // A generic name: the device's own name is personal and not needed.
      deviceName: `Listflow (${process.platform})`,
    });
    const ent = new Enterprise(client, opts);
    // Not awaited: a slow server mustn't hold up the window. The cached policy applies meanwhile.
    void ent.refresh();
    ent.timer = setInterval(() => void ent.refresh(), REFRESH_INTERVAL_MS);
    ent.timer.unref?.();
    return ent;
  }

  status(): EnterpriseStatus {
    const e = this.client.signedIn ? this.client.entitlements : undefined;
    return {
      serverUrl: this.opts.baseUrl,
      isSignedIn: this.client.signedIn,
      ...(e ? { user: { email: e.user.email, name: e.user.name, role: e.user.role }, org: e.org.name, licenseState: e.license.state } : {}),
      hasStructurer: this.hasStructurer(),
      allowedPermissionModes: MODES_BY_REACH.filter((m) => !this.modeRefusal('claude', m)),
      ...(this.signInCode ? { signIn: this.signInCode } : {}),
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  /** The structurer is paid: on only when the license (and the org's admin) allow it. */
  hasStructurer() { return this.client.signedIn && this.client.hasFeature(STRUCTURER_FEATURE); }

  guard(adapter: AgentAdapter): AgentAdapter { return guardAdapter(adapter, this); }

  // ── sign-in ──

  /** Device flow: shows a code, opens the browser, resolves once approved there. */
  async signIn(openBrowser: (url: string) => void) {
    this.signInAbort?.abort();
    const abort = (this.signInAbort = new AbortController());
    try {
      await this.client.signIn((p) => {
        this.signInCode = { userCode: p.userCode, url: p.verificationUriComplete };
        this.changed();
        openBrowser(p.verificationUriComplete);
      }, abort.signal);
      this.problem = undefined;
    } finally {
      if (this.signInAbort === abort) { this.signInCode = undefined; this.signInAbort = undefined; }
      this.changed();
    }
  }

  cancelSignIn() { this.signInAbort?.abort(); }

  async signOut() {
    await this.client.signOut();
    this.changed();
  }

  /** Re-reads policy, role and license (at launch and every few minutes). Offline keeps the cached ones. */
  async refresh() {
    if (!this.client.signedIn) return this.changed();
    try {
      await this.client.refreshEntitlements();
      this.problem = undefined;
    } catch (e) {
      this.problem = e instanceof NotSignedInError ? undefined : `Can't reach your organization's server: ${(e as Error).message}`;
    }
    this.changed();
  }

  async close() {
    if (this.timer) clearInterval(this.timer);
    this.signInAbort?.abort();
    await this.client.close();
  }

  // ── policy (SessionGate) ──

  async start(session: SessionDescription): Promise<SessionRecord> {
    const unchecked = uncheckedCommandsRefusal(session);
    if (unchecked) throw new Error(unchecked);
    try {
      return await this.client.startSession(session);
    } catch (e) {
      if (e instanceof NotSignedInError) { this.changed(); throw new Error(SIGN_IN_FIRST); }
      if (e instanceof PolicyDeniedError) throw new Error(e.decision.reasons.join(' '));
      if (e instanceof HttpStatusError) throw new Error(`Your organization's server refused this session: ${e.message}`);
      throw e;
    }
  }

  /** The cached policy's answer, leaving out the limits only the server can count. */
  refusals(session: SessionDescription): string[] {
    const policy = this.client.signedIn ? this.client.entitlements?.policy : undefined;
    if (!policy) return [SIGN_IN_FIRST];
    const unchecked = uncheckedCommandsRefusal(session);
    return [...(unchecked ? [unchecked] : []), ...evaluateSession(policy, { ...session, activeSessions: 0, tokensUsedToday: 0 }).reasons];
  }

  /**
   * Why the policy refuses a chat with this change (agent, model or mode), or undefined. Checked before the
   * engine stores the change. No policy yet (signed out): nothing to refuse, the next start checks it.
   */
  chatRefusal(chat: Pick<ChatInfo, 'agent' | 'cwd' | 'model' | 'permissionMode' | 'kind'>, change: Partial<Pick<ChatInfo, 'agent' | 'model' | 'permissionMode'>>): string | undefined {
    if (!(this.client.signedIn && this.client.entitlements)) return undefined;
    const { agent = chat.agent, ...rest } = change;
    const reasons = this.refusals(describeSession(agent, { ...chat, ...rest, readOnly: chat.kind === 'side' }));
    return reasons.length ? reasons.join(' ') : undefined;
  }

  /**
   * Same rule as the SDK's checkCommand, without its audit record of the command:
   * Listflow reports session details only.
   */
  checkCommand(command: string): CommandCheck {
    const policy = this.client.signedIn ? this.client.entitlements?.policy : undefined;
    if (!policy) return { allow: false, reason: SIGN_IN_FIRST };
    return evaluateCommand(policy, command).allow ? { allow: true } : { allow: false, reason: COMMAND_BLOCKED };
  }

  /** Why the policy refuses this mode for a chat on this agent, or undefined. No policy yet: nothing to refuse. */
  modeRefusal(adapterId: string, mode: PermissionMode): string | undefined {
    const allowed = this.client.signedIn ? this.client.entitlements?.policy.permissions.allowed : undefined;
    if (!allowed) return undefined;
    const level = permissionLevel(adapterId, mode);
    const agent = layerAgentId(adapterId);
    if (!allowed.includes(level)) return `Permission level "${level}" is turned off by your admin for ${agent}.`;
    return uncheckedCommandsRefusal({ agent, permissionMode: level });
  }

  /** The most permissive allowed mode that doesn't reach further than `mode`; `mode` itself if none is. */
  clampMode(adapterId: string, mode: PermissionMode): PermissionMode {
    const from = MODES_BY_REACH.indexOf(mode);
    return MODES_BY_REACH.slice(from).find((m) => !this.modeRefusal(adapterId, m)) ?? mode;
  }

  private changed() { this.opts.onChange(this.status()); }
}
