/**
 * Antigravity adapter: runs Google's `agy` CLI in print mode with NDJSON in and
 * out. One long-lived process per session, one turn per stdin line, so
 * follow-ups keep the conversation and skip agy's slow start.
 *
 * It runs main chats as well as Side Ask and the reply sorter (for chats on agy), and takes
 * over a chat when Claude hits its usage limit (src/core/engine.ts, failover).
 *
 * agy can't ask the UI for permission live, so permissions are fixed per
 * process with deny rules passed through --settings. Changing the model,
 * effort or permissions restarts the process on the next send; the
 * conversation carries over with --conversation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AgentAdapter, AgentSession, AgentSink, AgentStartOptions } from '../core/adapter.js';
import { addUsage, emptyUsage, type Effort, type PermissionMode, type TokenUsage } from '../core/types.js';

const READ_ONLY_DENY = ['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)'];
const NO_COMMANDS_DENY = ['command(*)', 'mcp(*)', 'execute_url(*)'];
/** agy sometimes fails to open a conversation (a race in its local database). Trying again works. */
const FLAKY_START_ERROR = 'empty conversation id';
const MAX_START_RETRIES = 2;
const STDERR_LINES_KEPT = 5;

interface AgyUsage { input_tokens?: number; output_tokens?: number; cache_read_tokens?: number }
interface AgyStep {
  conversation_id: string;
  step_index: number;
  state: string; // ACTIVE | DONE | ERROR
  step_type: string; // user_input | agent_response | tool | …
  text_delta?: string;
  tool_name?: string;
  tool_info?: { name?: string; parameters?: unknown; output?: unknown; error?: { message?: string } };
  usage?: AgyUsage;
}
interface AgyResult { conversation_id: string; status: string; response?: string; error?: string }
interface AgyInit { cwd?: string; model?: string; tools?: string[] }
type AgyLine =
  | { event: 'init'; init: AgyInit }
  | { event: 'step_update'; step_update: AgyStep }
  | { event: 'result'; result: AgyResult };

interface AgyTurn { text: string; startedAt: number; retries: number; usage: TokenUsage }

class AntigravitySession implements AgentSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private conversationId: string | undefined;
  private isAnnounced = false;
  private needsRestart = false;
  private isClosed = false;
  private init: AgyInit = {};
  private turn: AgyTurn | null = null;
  /** agy may restart step numbers each turn, so ids built from them carry the turn number too. */
  private turnNumber = 0;
  private stepText = new Map<number, string>();
  private toolsSeen = new Set<string>();
  private stderrTail: string[] = [];
  private model: string | undefined;
  private effort: Effort | undefined;
  private permissionMode: PermissionMode;

  constructor(private opts: AgentStartOptions, private command: string[], private sink: AgentSink) {
    this.conversationId = opts.resume;
    this.model = opts.model;
    this.effort = opts.effort;
    this.permissionMode = opts.permissionMode;
  }

  send(text: string) {
    this.turn = { text, startedAt: Date.now(), retries: 0, usage: emptyUsage() };
    this.turnNumber++;
    this.stepText.clear();
    this.toolsSeen.clear();
    this.write(text);
  }

  /** agy signs in and opens its conversation before reading stdin, so that (~8 s) can happen while nothing is waiting on it. */
  warm() {
    if (!this.child && !this.isClosed) this.spawn();
  }

  async interrupt() {
    if (!this.turn) return;
    this.stop(); // print mode has no in-band cancel; the next send resumes the conversation
    this.endTurn(false, 'Stopped.', null);
  }

  async setPermissionMode(mode: PermissionMode) { this.permissionMode = mode; this.needsRestart = true; }
  async setModel(model?: string) { this.model = model; this.needsRestart = true; }
  async setEffort(effort: Effort) { this.effort = effort; this.needsRestart = true; }

  close() {
    this.isClosed = true;
    this.stop();
  }

  // ───────────────────────── process ─────────────────────────

  private write(text: string) {
    if (this.needsRestart) this.stop();
    const child = this.child ?? this.spawn();
    child.stdin.write(JSON.stringify({ event: 'user', message: { role: 'user', content: text } }) + '\n');
  }

  private spawn() {
    const [executable, ...prefixArgs] = this.command;
    const child = spawn(executable, [...prefixArgs, ...this.args()], { cwd: this.opts.cwd, env: agyEnv(this.opts.env), stdio: 'pipe' });
    this.child = child;
    this.needsRestart = false;
    this.stepText.clear();
    this.stderrTail = [];
    // Lines still buffered from a process we stopped belong to a turn that has already ended.
    createInterface({ input: child.stdout }).on('line', (line) => { if (child === this.child) this.onLine(line); });
    createInterface({ input: child.stderr }).on('line', (line) => this.keepStderr(line));
    child.stdin.on('error', () => { /* the process died; its close handler reports it */ });
    child.on('error', (e) => this.onExit(child, this.startFailure(executable, e as NodeJS.ErrnoException)));
    // 'close', not 'exit': it fires after stdout is drained, so a final result line is never lost
    child.on('close', (code) => this.onExit(child, `agy exited with code ${code}${this.stderrTail.length ? `: ${this.stderrTail.join(' | ')}` : ''}`));
    return child;
  }

  private args() {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--settings', JSON.stringify(this.permissionSettings())];
    if (this.conversationId) args.push('--conversation', this.conversationId);
    if (this.model) args.push(`--model=${this.model}`);
    if (this.effort) args.push('--effort', this.effort);
    // With a command check, Full access runs as Auto-edit: deny rules may not hold once permissions are skipped.
    const mode = this.opts.checkCommand && this.permissionMode === 'bypassPermissions' ? 'acceptEdits' : this.permissionMode;
    if (!this.opts.readOnly && mode === 'acceptEdits') args.push('--mode', 'accept-edits');
    if (!this.opts.readOnly && mode === 'bypassPermissions') args.push('--dangerously-skip-permissions');
    return [...args, '-p', '']; // with stream-json input, the prompts come from stdin
  }

  /**
   * No live prompts, so anything that would need one is denied up front. When commands must be checked
   * one by one (AgentStartOptions.checkCommand: the organization's command policy), agy can't run any:
   * it has no hook that asks before each command, so the check can't happen before the command runs.
   */
  private permissionSettings() {
    if (this.opts.readOnly || this.permissionMode === 'default' || this.permissionMode === 'plan') return { permissions: { deny: READ_ONLY_DENY } };
    if (this.permissionMode === 'acceptEdits' || this.opts.checkCommand) return { permissions: { deny: NO_COMMANDS_DENY } };
    return {};
  }

  /** Kill the current process on purpose; its exit is not reported. */
  private stop() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.stdin.end();
    child.kill();
  }

  private onExit(child: ChildProcessWithoutNullStreams, reason: string) {
    if (child !== this.child) return; // stopped on purpose, or already reported
    this.child = null;
    if (this.isClosed || !this.turn) return;
    this.sink.emit({ type: 'error', message: reason, where: 'agy' });
    this.endTurn(false, reason, null);
  }

  /** Node reports a missing folder as ENOENT too, so tell the two apart. */
  private startFailure(executable: string, e: NodeJS.ErrnoException) {
    if (e.code !== 'ENOENT') return `agy failed to start: ${e.message}`;
    if (!fs.existsSync(this.opts.cwd)) return `The chat's folder no longer exists: ${this.opts.cwd}`;
    return `Antigravity CLI not found ("${executable}"). Install agy and make sure it is on PATH.`;
  }

  private keepStderr(line: string) {
    if (!line.trim()) return;
    this.stderrTail.push(line.trim());
    if (this.stderrTail.length > STDERR_LINES_KEPT) this.stderrTail.shift();
  }

  // ───────────────────────── output ─────────────────────────

  private onLine(line: string) {
    let msg: AgyLine;
    try { msg = JSON.parse(line); } catch {
      this.sink.emit({ type: 'agent.other', agentType: 'agy.text', raw: line });
      return;
    }
    if (msg.event === 'init') this.init = msg.init ?? {};
    else if (msg.event === 'step_update') this.onStep(msg.step_update);
    else if (msg.event === 'result') this.onResult(msg.result);
    else this.sink.emit({ type: 'agent.other', agentType: `agy.${(msg as { event?: string }).event}`, raw: msg });
  }

  /** The conversation id counts once agy has really started the conversation, not at init. */
  private announce(conversationId: string) {
    if (!conversationId) return;
    this.conversationId = conversationId;
    if (this.isAnnounced) return;
    this.isAnnounced = true;
    this.sink.emit({
      type: 'session.started', sessionId: conversationId, model: this.modelName(), cwd: this.init.cwd ?? this.opts.cwd,
      tools: this.init.tools ?? [], slashCommands: [], mcpServers: [], raw: this.init,
    });
  }

  private onStep(step: AgyStep) {
    this.announce(step.conversation_id);
    if (step.usage && this.turn) this.turn.usage = addUsage(this.turn.usage, usageOf(step.usage));
    if (step.step_type === 'agent_response') this.onResponseStep(step);
    else if (step.step_type === 'tool') this.onToolStep(step);
    else if (step.step_type !== 'user_input') this.sink.emit({ type: 'agent.other', agentType: `agy.${step.step_type}`, raw: step });
  }

  private onResponseStep(step: AgyStep) {
    const index = step.step_index;
    if (step.text_delta) {
      this.stepText.set(index, (this.stepText.get(index) ?? '') + step.text_delta);
      this.sink.emit({ type: 'assistant.delta', kind: 'text', text: step.text_delta, blockIndex: index, subagent: false });
    }
    if (step.state === 'ACTIVE') return;
    const text = (this.stepText.get(index) ?? '').trimEnd();
    this.stepText.delete(index);
    if (!text.trim()) return;
    this.sink.emit({
      type: 'assistant.message', messageId: this.stepId(step), model: this.modelName(),
      content: [{ type: 'text', text }], usage: step.usage ? usageOf(step.usage) : null, subagent: false, raw: step,
    });
  }

  private onToolStep(step: AgyStep) {
    const toolUseId = this.stepId(step);
    const info = step.tool_info ?? {};
    if (!this.toolsSeen.has(toolUseId)) {
      this.toolsSeen.add(toolUseId);
      this.sink.emit({ type: 'tool.call', toolUseId, name: step.tool_name ?? info.name ?? 'tool', input: info.parameters ?? {}, subagent: false });
    }
    if (step.state === 'ACTIVE') return;
    this.sink.emit({ type: 'tool.result', toolUseId, content: info.error?.message ?? info.output ?? '', isError: step.state === 'ERROR', subagent: false });
  }

  private onResult(result: AgyResult) {
    const turn = this.turn;
    if (!turn) return;
    if (this.isFlakyStart(result) && turn.retries < MAX_START_RETRIES) {
      turn.retries++;
      this.stop();
      this.write(turn.text);
      return;
    }
    this.announce(result.conversation_id);
    const ok = result.status === 'SUCCESS';
    this.endTurn(ok, ok ? result.response ?? '' : result.error ?? result.status, result);
  }

  private isFlakyStart(result: AgyResult) {
    return result.status !== 'SUCCESS' && !result.conversation_id && (result.error ?? '').includes(FLAKY_START_ERROR);
  }

  private endTurn(ok: boolean, resultText: string, raw: unknown) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.sink.emit({
      type: 'turn.end', ok, resultText, usage: turn.usage, cumulativeCostUsd: null, durationMs: Date.now() - turn.startedAt, numTurns: 1, raw,
    });
  }

  private modelName() { return this.init.model ?? this.model ?? 'antigravity'; }
  private stepId(step: AgyStep) { return `${step.conversation_id}:${this.turnNumber}:${step.step_index}`; }
}

/** agy is a third-party program: it gets no Anthropic credentials or endpoints. */
function agyEnv(env: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('ANTHROPIC_')));
}

/**
 * How to run agy: WEFT_AGY_COMMAND when set (a path, or a JSON array such as
 * `["node", "test/fake-agy.mjs"]` for the fake), otherwise `agy` on PATH.
 */
export function agyCommand(env: Record<string, string | undefined> = process.env): string[] | undefined {
  const value = env.WEFT_AGY_COMMAND?.trim();
  if (!value) return undefined;
  if (!value.startsWith('[')) return [value];
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.length || !parsed.every((part) => typeof part === 'string')) {
    throw new Error('WEFT_AGY_COMMAND must be a path or a JSON array of strings.');
  }
  return parsed;
}

/** Whether `agy` is on PATH, so Side Ask can fall back to the chat's own agent when it isn't. */
export function isAgyInstalled(): boolean {
  // Not .cmd or .bat: they can't be started without a shell, so counting them would pick an agent that never starts.
  const extensions = process.platform === 'win32' ? ['.exe'] : [''];
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return dirs.some((dir) => extensions.some((ext) => fs.existsSync(path.join(dir, `agy${ext}`))));
}

function usageOf(u: AgyUsage): TokenUsage {
  return { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_tokens ?? 0, cacheWrite: 0 };
}

/** `command` is how to run agy: the executable, then any arguments that go before agy's own. */
export function createAntigravityAdapter(command: string[] = ['agy']): AgentAdapter {
  return {
    id: 'antigravity',
    label: 'Antigravity',
    capabilities: { captureProxy: false, livePermissions: false, fork: false, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    models: () => [], // agy picks its default model; `agy models` lists the others
    // Google's model list (antigravity.google/docs/models, Dec 2026): Hydrogen is on every plan and is the one for
    // quick tasks; the Flash models are on Enterprise plans only, and not listed until their `agy models` id is known.
    // agy takes an id from `agy models`: agy 1.5.32 turns the bare name "Gemini 4 Hydrogen" down ("invalid model
    // selection") and lists only per-effort variants. The id's "-low" matches the sorter's effort (sort-replies.ts).
    lightModels: [
      { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen', note: 'Quick tasks, every plan' },
    ],
    vendor: 'Google',
    start: (opts, sink) => new AntigravitySession(opts, command, sink),
  };
}

export const antigravityAdapter = createAntigravityAdapter();
