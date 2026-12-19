/**
 * Claude adapter: runs Claude Code through the Agent SDK and translates its
 * messages into AgentEvents.
 */
import { query, type Query, type SDKMessage, type SDKUserMessage, type PermissionResult, type PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import fs from 'node:fs';
import type { AgentAdapter, AgentCommand, AgentSession, AgentSink, AgentStartOptions } from '../core/adapter.js';
import { imageMediaType } from '../core/images.js';
import { usageFrom } from '../core/proxy.js';
import { toPermissionResult, UNANSWERED_CAPABILITY } from './claude-permissions.js';
import { commandCheckHooks } from './command-hook.js';
import { limitFromAssistant, limitFromResult, type RateLimitInfo } from './claude-limits.js';
import type { Effort, PermissionMode } from '../core/types.js';

const READ_ONLY_DISALLOWED_TOOLS = [
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'Monitor', 'EnterWorktree', 'Workflow', 'CronCreate', 'RemoteTrigger', 'mcp__*',
];
/** A job (AgentStartOptions.job) can only read: no shell, no edits, no web, no subagents. */
const JOB_TOOLS = ['Read', 'Grep'];

/**
 * Options for a background job: its own short system prompt instead of Claude Code's, only the reading tools,
 * the user's settings (sign-in, provider and model settings) but not the project's (no CLAUDE.md), no hooks or
 * MCP servers, and no saved session (it would show up in ~/.claude/projects, and Weft imports from there).
 */
function jobOptions(job: NonNullable<AgentStartOptions['job']>) {
  return {
    systemPrompt: job.systemPrompt,
    tools: JOB_TOOLS,
    disallowedTools: READ_ONLY_DISALLOWED_TOOLS,
    additionalDirectories: job.readDirs ?? [],
    settingSources: ['user' as const],
    settings: { disableAllHooks: true },
    strictMcpConfig: true,
    mcpServers: {},
    persistSession: false,
  };
}

/**
 * Slash commands Weft leaves out of its menu: the ones that change what Weft's own controls show (model, effort,
 * title, a fresh session) and the ones made for Claude Code's terminal. Claude Code names its terminal-only commands
 * in the init message too; those are left out as they arrive.
 */
const HIDDEN_COMMANDS = new Set(['model', 'effort', 'clear', 'rename', 'color', 'focus', 'doctor', 'reload-plugins', 'heapdump', 'exit', 'statusline', 'vim', 'terminal-setup']);
/** Commands Claude Code lists for itself or keeps only under an old name. */
const isInternalCommand = (c: { name: string; description: string }) =>
  c.name.startsWith('__') || c.name === 'workflow-launch-exec' || /^\(removed\)|^Renamed to /.test(c.description);

/** A user message: pasted images first (as Claude Code does), then the text. An image that can't be read is skipped. */
function userContent(text: string, images: string[], onError: (message: string) => void) {
  if (!images.length) return text;
  const blocks: unknown[] = [];
  for (const file of images) {
    const mediaType = imageMediaType(file);
    try {
      if (mediaType) blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: fs.readFileSync(file).toString('base64') } });
    } catch (e) {
      onError(`Couldn't attach the pasted image ${file}: ${(e as Error).message}`);
    }
  }
  if (text) blocks.push({ type: 'text', text });
  return blocks;
}

/** Async queue that feeds user messages into a long-lived query(). */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;
  push(m: SDKUserMessage) {
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: m, done: false }); } else this.items.push(m);
  }
  close() {
    this.closed = true;
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: undefined, done: true }); }
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => (this.waiting = r));
      },
    };
  }
}

class ClaudeSession implements AgentSession {
  private input = new InputQueue();
  private q: Query;
  private closed = false;
  /** Protocol features this Claude Code advertises in its init message. */
  private capabilities: string[] = [];
  /** Commands Claude Code marks as made for its terminal (from the init message). */
  private terminalCommands = new Set<string>();
  /** The newest claude.ai plan limit info (says when a limit resets). */
  private rateLimit: RateLimitInfo | undefined;
  /** A limit was already reported this turn. */
  private isLimitReported = false;

  constructor(opts: AgentStartOptions, private sink: AgentSink) {
    const env = { ...opts.env };
    if (opts.apiKey) env.ANTHROPIC_API_KEY = opts.apiKey;
    if (opts.baseUrl) env.ANTHROPIC_BASE_URL = opts.baseUrl;
    this.q = query({
      prompt: this.input,
      options: {
        cwd: opts.cwd,
        resume: opts.resume,
        forkSession: opts.fork,
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode,
        // allow rules in the user's settings skip canUseTool, so read-only has to remove the tools themselves
        ...(opts.readOnly ? { disallowedTools: READ_ONLY_DISALLOWED_TOOLS } : {}),
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', ...(opts.appendSystemPrompt ? { append: opts.appendSystemPrompt } : {}) },
        settingSources: ['user', 'project', 'local'],
        ...(opts.job ? jobOptions(opts.job) : {}),
        env,
        pathToClaudeCodeExecutable: opts.executable,
        canUseTool: (toolName, input, o) => this.ask(toolName, input, o),
        ...(opts.checkCommand ? { hooks: commandCheckHooks(opts.checkCommand) } : {}),
        stderr: (d) => sink.emit({ type: 'error', message: d.trim(), where: 'claude-stderr' }),
      },
    });
    void this.consume();
  }

  send(text: string, images: string[] = []) {
    const content = userContent(text, images, (message) => this.sink.emit({ type: 'error', message, where: 'claude' }));
    this.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as SDKUserMessage);
  }

  async commands(): Promise<AgentCommand[]> {
    const all = await this.q.supportedCommands();
    return all
      .filter((c) => !HIDDEN_COMMANDS.has(c.name) && !this.terminalCommands.has(c.name) && !isInternalCommand(c))
      .map((c) => ({ name: c.name, description: c.description ?? '', argumentHint: c.argumentHint ?? '', isBuiltin: !!c.builtin }));
  }
  async interrupt() { await this.q.interrupt(); }
  async setPermissionMode(mode: PermissionMode) { await this.q.setPermissionMode(mode); }
  async setModel(model?: string) { await this.q.setModel(model); }
  async setEffort(effort: Effort) { await this.q.applyFlagSettings({ effortLevel: effort } as never); }
  close() {
    this.closed = true;
    this.input.close();
    this.q.close();
  }

  private async ask(toolName: string, input: Record<string, unknown>, o: { signal: AbortSignal; suggestions?: PermissionUpdate[]; title?: string }): Promise<PermissionResult> {
    const response = await this.sink.askPermission({ toolName, input, title: o.title, signal: o.signal });
    return toPermissionResult(toolName, input, response, { suggestions: o.suggestions, canSayUnanswered: this.capabilities.includes(UNANSWERED_CAPABILITY) });
  }

  private async consume() {
    try {
      for await (const m of this.q) this.translate(m);
      // The stream only ends on its own when Claude Code's process does.
      if (!this.closed) this.sink.emit({ type: 'error', message: 'Claude Code stopped unexpectedly.', where: 'claude', isFatal: true });
    } catch (e) {
      if (!this.closed) this.sink.emit({ type: 'error', message: (e as Error).message, where: 'claude', isFatal: true });
    }
  }

  private translate(m: SDKMessage) {
    const emit = this.sink.emit.bind(this.sink);
    const sub = 'parent_tool_use_id' in m && m.parent_tool_use_id != null;
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          this.capabilities = (m as { capabilities?: string[] }).capabilities ?? [];
          this.terminalCommands = new Set((m as { terminal_slash_commands?: string[] }).terminal_slash_commands ?? []);
          emit({
            type: 'session.started', sessionId: m.session_id, model: m.model, cwd: m.cwd, tools: m.tools, slashCommands: m.slash_commands,
            mcpServers: m.mcp_servers.map((s) => ({ name: s.name, status: s.status })), raw: m,
          });
        } else emit({ type: 'agent.other', agentType: `system.${(m as { subtype?: string }).subtype}`, raw: m });
        return;
      case 'stream_event': {
        const e = m.event as any;
        if (e.type !== 'content_block_delta') return;
        const d = e.delta;
        const kind = d.type === 'text_delta' ? 'text' : d.type === 'thinking_delta' ? 'thinking' : d.type === 'input_json_delta' ? 'tool_input' : null;
        if (kind) emit({ type: 'assistant.delta', kind, text: d.text ?? d.thinking ?? d.partial_json ?? '', blockIndex: e.index, subagent: sub });
        return;
      }
      case 'rate_limit_event':
        this.rateLimit = (m as { rate_limit_info?: RateLimitInfo }).rate_limit_info;
        emit({ type: 'agent.other', agentType: m.type, raw: m });
        return;
      case 'assistant': {
        const msg = m.message as any;
        if (!sub) this.reportLimit(limitFromAssistant(m as { error?: string; message?: { content?: unknown; model?: string } }, this.rateLimit));
        emit({ type: 'assistant.message', messageId: msg.id, model: msg.model, content: msg.content ?? [], usage: usageFrom(msg.usage), subagent: sub, raw: m });
        for (const b of msg.content ?? []) {
          if (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'mcp_tool_use') {
            emit({ type: 'tool.call', toolUseId: b.id, name: b.name, input: b.input, subagent: sub });
          }
        }
        return;
      }
      case 'user': {
        const content = (m.message as any)?.content;
        if (Array.isArray(content)) for (const b of content) {
          if (b.type === 'tool_result') emit({ type: 'tool.result', toolUseId: b.tool_use_id, content: b.content, isError: !!b.is_error, subagent: sub });
        }
        return;
      }
      case 'result': {
        const r = m as any;
        this.reportLimit(limitFromResult(r, this.rateLimit));
        this.isLimitReported = false;
        emit({
          type: 'turn.end', ok: !r.is_error, resultText: r.subtype === 'success' ? r.result : (r.errors?.join('\n') ?? r.subtype),
          usage: usageFrom(r.usage), cumulativeCostUsd: r.total_cost_usd ?? null, durationMs: r.duration_ms, numTurns: r.num_turns, raw: m,
        });
        return;
      }
      default:
        emit({ type: 'agent.other', agentType: m.type, raw: m });
    }
  }

  /** Once per turn, before its turn.end: the engine may move the chat to another agent. */
  private reportLimit(limit: ReturnType<typeof limitFromAssistant>) {
    if (!limit || this.isLimitReported) return;
    this.isLimitReported = true;
    this.sink.emit({ type: 'agent.limit', ...limit });
  }
}

export const claudeAdapter: AgentAdapter = {
  id: 'claude',
  label: 'Claude Code',
  capabilities: { captureProxy: true, livePermissions: true, fork: true, continuesOnItsOwn: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  models: () => [
    { id: 'opus', label: 'Opus', note: 'Most capable' },
    { id: 'sonnet', label: 'Sonnet', note: 'Fast and capable' },
    { id: 'haiku', label: 'Haiku', note: 'Fastest' },
  ],
  lightModels: [{ id: 'haiku', label: 'Haiku', note: 'Fastest and cheapest' }],
  vendor: 'Anthropic',
  start: (opts, sink) => new ClaudeSession(opts, sink),
};
