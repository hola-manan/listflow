/**
 * AGENT ADAPTERS.
 *
 * The engine never talks to a specific agent. It talks to an AgentAdapter.
 * Today: Claude (adapters/claude.ts) and Antigravity (adapters/antigravity.ts,
 * used for main chats, Side Ask, reply sorting and when Claude hits its limit). To add Codex or Cursor, write another adapter that turns
 * that agent's output into AgentEvents, and register it in adapters/index.ts.
 * Nothing else changes.
 */
import type { AgentEvent, Effort, PermissionMode, PermissionResponse } from './types.js';

export interface AgentModel {
  id: string;
  label: string;
  /** Short note shown under the label in the picker. */
  note?: string;
}

export interface AgentCapabilities {
  /** Can route its API traffic through our capture proxy (full token visibility). */
  captureProxy: boolean;
  /** Can ask the UI for permission live, per action. */
  livePermissions: boolean;
  /** Can branch a session (used by Side Ask). */
  fork: boolean;
  /**
   * Can go on working with no message from the user (Claude Code does when a background task it started finishes).
   * Only then does work arriving between turns get a turn of its own; any other agent's stray events never start one.
   */
  continuesOnItsOwn?: boolean;
  efforts: Effort[];
}

export interface AgentStartOptions {
  cwd: string;
  model?: string;
  effort?: Effort;
  permissionMode: PermissionMode;
  /** Never edit files or run commands, whatever permissionMode says (Side Ask). */
  readOnly?: boolean;
  /** Continue an earlier agent session. */
  resume?: string;
  /** With resume: branch into a new session, leaving the original untouched. */
  fork?: boolean;
  /** Extra text appended to the agent's system prompt. */
  appendSystemPrompt?: string;
  /** Environment for the agent process (already includes proxy settings). */
  env: Record<string, string | undefined>;
  /** Proxy base URL, if captureProxy is supported and capture is on. */
  baseUrl?: string;
  apiKey?: string;
  executable?: string;
  /**
   * Asked before every shell command the agent runs, in every permission mode (Full access included).
   * Left out: no check. Set by the enterprise layer (src/enterprise) for its command policy.
   */
  checkCommand?: (command: string) => CommandCheck;
  /**
   * A small background job (sorting a reply), not a coding chat. Agents that can: use `systemPrompt` instead of
   * their own coding instructions, offer only tools that read files, load no hooks, MCP servers or project settings
   * (CLAUDE.md), and keep no session on disk. Set readOnly too: an agent that can't do all of this still runs read-only.
   */
  job?: AgentJob;
}

export interface AgentJob {
  systemPrompt: string;
  /** Folders the job may read besides cwd (e.g. where a long input was saved). */
  readDirs?: string[];
}

export interface CommandCheck { allow: boolean; reason?: string }

export interface AgentSink {
  emit(e: AgentEvent): void;
  /** Also used for the agent's questions (AskUserQuestion) and plan approval (ExitPlanMode). */
  askPermission(req: { toolName: string; input: Record<string, unknown>; title?: string; signal: AbortSignal }): Promise<PermissionResponse>;
}

/** A slash command the agent runs when a message starts with `/name`. */
export interface AgentCommand {
  name: string;
  description: string;
  /** What goes after the name, e.g. `<file>`; empty when it takes nothing. */
  argumentHint: string;
  /** The agent's own command; false for a skill or command of the user's, the project's, a plugin's or an MCP server's. */
  isBuiltin: boolean;
}

export interface AgentSession {
  /** `images`: absolute paths of pasted images. An agent that can take images gets them in the message; the text names them too. */
  send(text: string, images?: string[]): void;
  /** The slash commands this agent offers (built in, the user's and the project's own). Optional: none when left out. */
  commands?(): Promise<AgentCommand[]>;
  /** Start the agent's process now, before anything is sent, so the first send doesn't wait for its start-up. Optional. */
  warm?(): void;
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  setModel(model?: string): Promise<void>;
  setEffort(effort: Effort): Promise<void>;
  close(): void;
}

export interface AgentAdapter {
  id: string;
  label: string;
  capabilities: AgentCapabilities;
  models(): AgentModel[];
  /**
   * Cheap, quick models that are good enough for small background jobs (sorting replies), the default first.
   * Left out or empty: jobs run on the agent's own default model.
   */
  lightModels?: AgentModel[];
  /** Whose servers a turn goes to when this agent handles it (shown when a turn would go somewhere new). */
  vendor?: string;
  start(opts: AgentStartOptions, sink: AgentSink): AgentSession;
}
