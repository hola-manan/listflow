/**
 * Wraps an AgentAdapter so every session it starts is checked against the
 * organization's policy first, and reports session details and usage.
 * The agent itself runs exactly as before: events, prompts and replies pass
 * through untouched. Only a refused session or command is stopped.
 */
import type { AgentAdapter, AgentSession, AgentSink, AgentStartOptions, CommandCheck } from '../core/adapter.js';
import type { AgentEvent, Effort, PermissionMode, TokenUsage } from '../core/types.js';
import { describeSession, type SessionDescription } from './session-request.js';

/** What the guard needs from the enterprise client (Enterprise implements it). */
export interface SessionGate {
  /** Server-checked start. Throws an Error with a message the user can read when refused. */
  start(session: SessionDescription): Promise<SessionRecord>;
  /** Reasons the cached policy refuses this session now ([] = allowed). Local and instant. */
  refusals(session: SessionDescription): string[];
  checkCommand(command: string): CommandCheck;
}

/** The layer's per-session handle, narrowed to what Weft reports: session details only. */
export interface SessionRecord {
  usage(u: { inputTokens?: number; outputTokens?: number; costUsd?: number; durationMs?: number; model?: string }): void;
  event(action: `app.${string}`, metadata?: Record<string, unknown>): void;
  end(outcome?: 'completed' | 'cancelled' | 'failed'): void;
}

export function guardAdapter(adapter: AgentAdapter, gate: SessionGate): AgentAdapter {
  return { ...adapter, start: (opts, sink) => new GuardedSession(adapter, opts, sink, gate) };
}

type Admission = { isAllowed: true } | { isAllowed: false; reason: string };

class GuardedSession implements AgentSession {
  private inner?: AgentSession;
  private record?: SessionRecord;
  private admission: Promise<Admission> | null = null;
  private isClosed = false;
  /** Stop pressed while the first send waited for the server: that turn must not run. */
  private isStopPending = false;
  private reportedCostUsd = 0;

  constructor(private adapter: AgentAdapter, private opts: AgentStartOptions, private sink: AgentSink, private gate: SessionGate) {}

  send(text: string, images?: string[]) {
    void this.admit().then((a) => {
      if (this.isClosed) return;
      if (this.isStopPending) { this.isStopPending = false; return this.refuseTurn('Stopped.'); }
      if (a.isAllowed) this.inner!.send(text, images);
      else this.refuseTurn(a.reason);
    });
  }

  /** The slash commands and skills the agent offers; none while the organization's check refuses the session. */
  async commands() {
    const a = await this.admit();
    return a.isAllowed && !this.isClosed ? (await this.inner?.commands?.()) ?? [] : [];
  }

  warm() {
    void this.admit().then((a) => { if (a.isAllowed && !this.isClosed) this.inner!.warm?.(); });
  }

  async interrupt() {
    if (this.inner) await this.inner.interrupt();
    else if (this.admission) this.isStopPending = true;
  }

  /** Before the session starts, a change is only stored: the start's check covers it. */
  async setPermissionMode(mode: PermissionMode) {
    if (this.inner) this.refuseChange({ permissionMode: mode });
    this.opts = { ...this.opts, permissionMode: mode };
    if (!this.inner) return;
    await this.inner.setPermissionMode(mode);
    this.record?.event('app.permission_changed', { permissionMode: this.describe().permissionMode });
  }

  async setModel(model?: string) {
    if (this.inner) this.refuseChange({ model });
    this.opts = { ...this.opts, model };
    if (!this.inner) return;
    await this.inner.setModel(model);
    this.record?.event('app.model_changed', { model: model ?? 'default' });
  }

  async setEffort(effort: Effort) {
    this.opts = { ...this.opts, effort };
    await this.inner?.setEffort(effort);
  }

  close() {
    this.isClosed = true;
    this.inner?.close();
    this.record?.end('completed');
  }

  /**
   * The first send starts the session through the server's check. Later sends re-check the
   * cached policy, so a policy refreshed mid-chat (or a sign-out) applies from the next turn.
   * A refused start is asked again on the next send.
   */
  private admit(): Promise<Admission> {
    if (this.inner) {
      const reasons = this.gate.refusals(this.describe());
      return Promise.resolve(reasons.length ? { isAllowed: false, reason: reasons.join(' ') } : { isAllowed: true });
    }
    this.admission ??= this.startInner().then(
      (): Admission => ({ isAllowed: true }),
      (e): Admission => { this.admission = null; return { isAllowed: false, reason: (e as Error).message }; },
    );
    return this.admission;
  }

  private async startInner() {
    const record = await this.gate.start(this.describe());
    if (this.isClosed) { record.end('cancelled'); return; }
    // A model or mode change made while the server was checking wasn't part of that check.
    const reasons = this.gate.refusals(this.describe());
    if (reasons.length) { record.end('cancelled'); throw new Error(reasons.join(' ')); }
    this.record = record;
    try {
      this.inner = this.adapter.start({ ...this.opts, checkCommand: (c) => this.gate.checkCommand(c) }, {
        emit: (e) => { if (e.type === 'turn.end') this.reportUsage(e); this.sink.emit(e); },
        askPermission: (req) => this.sink.askPermission(req),
      });
    } catch (e) {
      record.end('failed');
      this.record = undefined;
      throw e;
    }
  }

  private reportUsage(e: Extract<AgentEvent, { type: 'turn.end' }>) {
    // The agent reports cost as a running total for its session.
    const total = e.cumulativeCostUsd;
    const costUsd = total == null ? undefined : Math.max(0, total - this.reportedCostUsd);
    if (total != null) this.reportedCostUsd = total;
    this.record?.usage({ ...tokenCounts(e.usage), costUsd, durationMs: e.durationMs, model: this.opts.model });
  }

  private refuseChange(change: Partial<Pick<AgentStartOptions, 'model' | 'permissionMode'>>) {
    const reasons = this.gate.refusals(this.describe(change));
    if (reasons.length) throw new Error(reasons.join(' '));
  }

  /** The turn ends right away as failed, with the reason as its reply, so the chat shows why. */
  private refuseTurn(reason: string) {
    this.sink.emit({ type: 'turn.end', ok: false, resultText: reason, usage: null, cumulativeCostUsd: null, durationMs: 0, numTurns: 0, raw: null });
  }

  private describe(change: Partial<Pick<AgentStartOptions, 'model' | 'permissionMode'>> = {}) {
    return describeSession(this.adapter.id, { ...this.opts, ...change });
  }
}

/**
 * Cache reads are left out: they re-read the same context every call (often 100k+ a turn) and would
 * use up a daily token budget many times faster than the work done. Cache writes are new input.
 */
function tokenCounts(u: TokenUsage | null) {
  if (!u) return {};
  return { inputTokens: u.input + u.cacheWrite, outputTokens: u.output };
}
