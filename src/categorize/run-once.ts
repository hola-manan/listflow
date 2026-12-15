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
import type { AgentAdapter, AgentJob, AgentSession, AgentSink, AgentStartOptions, Effort } from '../core/index.js';

export interface SessionOptions {
  cwd: string;
  /** Undefined: the agent's default model. */
  model?: string;
  effort?: Effort;
  env: Record<string, string | undefined>;
  job: AgentJob;
  /** For Claude Code: the API key Listflow has (otherwise its own sign-in), and another claude executable. */
  apiKey?: string;
  executable?: string;
}

export interface RunOnceOptions extends SessionOptions {
  prompt: string;
  timeoutMs: number;
  /** Aborting closes the session (and kills its process). */
  signal?: AbortSignal;
}

/** A session started before its question exists; runOnce attaches to it. */
export interface PreparedSession {
  session: AgentSession;
  attach(sink: AgentSink): void;
}

/** Starts the session (and, where the adapter can, its process) now. Close it if it ends up unused. */
export function prepareSession(adapter: AgentAdapter, options: SessionOptions): PreparedSession {
  let target: AgentSink | null = null;
  const session = adapter.start(startOptions(options), {
    emit: (e) => target?.emit(e),
    askPermission: async (req) => (target ? target.askPermission(req) : { decision: 'deny' }),
  });
  session.warm?.();
  return { session, attach: (sink) => { target = sink; } };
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
        if (e.type !== 'turn.end') return;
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
