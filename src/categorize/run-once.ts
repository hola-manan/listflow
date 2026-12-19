/**
 * Ask an agent one question and get its final answer as text. Runs a fresh,
 * read-only job session through the agent's adapter (for Claude Code: only
 * reading tools and no saved session; for agy: its deny rules, start-race
 * retry and process cleanup), then closes it.
 *
 * The session can be started ahead of time with prepareSession(), so the
 * agent's start-up happens before the question is ready (sort-replies starts
 * one when Claude's turn begins).
 */
import type { AgentAdapter, AgentEvent, AgentJob, AgentSession, AgentSink, AgentStartOptions, Effort, TokenUsage } from '../core/index.js';

export interface SessionOptions {
  cwd: string;
  /** Undefined: the agent's default model. */
  model?: string;
  effort?: Effort;
  env: Record<string, string | undefined>;
  job: AgentJob;
  /** For Claude Code: the API key Weft has (otherwise its own sign-in), and another claude executable. */
  apiKey?: string;
  executable?: string;
}

export interface RunOnceOptions extends SessionOptions {
  prompt: string;
  timeoutMs: number;
  /** Aborting closes the session (and kills its process). */
  signal?: AbortSignal;
  /** What the job used, when it ends (whether it answered or failed), as far as the agent reports it. */
  onUsage?: (usage: TokenUsage, costUsd: number | null) => void;
}

/** A session started before its question exists; runOnce attaches to it. */
export interface PreparedSession {
  session: AgentSession;
  attach(sink: AgentSink): void;
}

/** Starts the session (and, where the adapter can, its process) now. Close it if it ends up unused. */
export function prepareSession(adapter: AgentAdapter, options: SessionOptions): PreparedSession {
  let target: AgentSink | null = null;
  // A process that dies before the question is ready says so only once: keep that for runOnce.
  const early: AgentEvent[] = [];
  const session = adapter.start(startOptions(options), {
    emit: (e) => {
      if (target) target.emit(e);
      else if (e.type === 'error' && e.isFatal) early.push(e);
    },
    askPermission: async (req) => (target ? target.askPermission(req) : { decision: 'deny' }),
  });
  session.warm?.();
  // Replayed after runOnce has finished setting up (its timer and session exist by then).
  return { session, attach: (sink) => { target = sink; queueMicrotask(() => early.splice(0).forEach((e) => sink.emit(e))); } };
}

/** `prepared` must have been started with the same session options as `options`; without it a session starts now. */
export function runOnce(adapter: AgentAdapter, options: RunOnceOptions, prepared?: PreparedSession): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) {
      prepared?.session.close();
      return reject(new Error('Cancelled.'));
    }
    let lastError = '';
    const onAbort = () => finish(() => reject(new Error('Cancelled.')));
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      session.close();
      settle();
    };
    const sink: AgentSink = {
      emit(e) {
        if (e.type === 'error') lastError = e.message;
        // No turn.end comes after this: fail now rather than at the timeout.
        if (e.type === 'error' && e.isFatal) return finish(() => reject(new Error(e.message)));
        if (e.type !== 'turn.end') return;
        if (e.usage) {
          try { options.onUsage?.(e.usage, e.cumulativeCostUsd); } catch { /* counting must not lose the answer */ }
        }
        if (e.ok) finish(() => resolve(e.resultText));
        else finish(() => reject(new Error(e.resultText || lastError || `${adapter.label} failed.`)));
      },
      // Read-only: nothing it could ask for is allowed.
      askPermission: async () => ({ decision: 'deny' }),
    };
    let session: AgentSession;
    if (prepared) {
      prepared.attach(sink);
      session = prepared.session;
    } else {
      session = adapter.start(startOptions(options), sink);
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(() => reject(new Error(`${adapter.label} did not answer within ${Math.round(options.timeoutMs / 1000)} s.`))), options.timeoutMs);
    session.send(options.prompt);
  });
}

function startOptions({ cwd, model, effort, env, job, apiKey, executable }: SessionOptions): AgentStartOptions {
  return { cwd, model, permissionMode: 'default', readOnly: true, effort, env, job, apiKey, executable };
}
