/**
 * THE CONTRACT.
 *
 * Everything the UI and your processors see is one of these events. Every
 * event belongs to a chat (`chatId`, stable from the moment the chat is
 * created) and, once the agent has started, to an agent session (`sessionId`).
 */

import type { HistoryCutoffs } from './processed-history.js';

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  /** Every cache write, whatever its TTL. */
  cacheWrite: number;
  /**
   * The part of `cacheWrite` written for an hour (2x the input price) and for 5 minutes (1.25x). Set when the
   * API reports the split (`usage.cache_creation`); missing otherwise.
   */
  cacheWrite1h?: number;
  cacheWrite5m?: number;
}
export const emptyUsage = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
  ...(a.cacheWrite1h !== undefined || b.cacheWrite1h !== undefined ? { cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0) } : {}),
  ...(a.cacheWrite5m !== undefined || b.cacheWrite5m !== undefined ? { cacheWrite5m: (a.cacheWrite5m ?? 0) + (b.cacheWrite5m ?? 0) } : {}),
});

export interface ContentBlock {
  type: string;
  [key: string]: unknown;
}

/** One HTTP round trip to the model API, captured by the local proxy. */
export interface ApiExchange {
  id: string;
  startedAt: string;
  durationMs: number;
  method: string;
  path: string;
  status: number;
  request: unknown;
  response: unknown;
  rawStream?: string;
  usage?: TokenUsage;
  model?: string;
  /** What the proxy changed before sending (processed history, cache TTL). `request` is the body as sent. */
  rewrite?: RewriteNote;
}

/** How long Claude keeps the prompt cache: 5 minutes, or an hour (writes cost 2x input instead of 1.25x; reads 0.1x either way). */
export type CacheTtl = '5m' | '1h';

/** What the proxy did to one request (see src/core/processed-history.ts). */
export interface RewriteNote {
  /** processed: the earlier turns were swapped for their processed entries. raw: sent as Claude Code built it (cache TTL aside). */
  history: 'processed' | 'raw';
  /** Why it went raw, when it did. */
  reason?: string;
  /** Messages as Claude Code built the request, and as sent. */
  messagesIn: number;
  messagesSent: number;
  /** Request body bytes as built, and as sent. */
  bytesIn: number;
  bytesSent: number;
  ttl: CacheTtl;
}

/** How a turn's earlier history went to the agent. */
export interface HistoryUse {
  /** processed: every main-agent call carried processed history. raw: none did. mixed: some calls couldn't (see reason). */
  mode: 'processed' | 'raw' | 'mixed';
  /** Earlier turns sent as processed entries. */
  entries: number;
  /** Main-agent API calls in the turn. */
  calls: number;
  reason?: string;
}

/** A file the agent changed during a turn, worked out from its edit tool calls. */
export interface FileChange {
  path: string;
  added: number;
  removed: number;
}

/** What a reply item is, in the sorted view (see docs/spec.md). */
export const REPLY_CATEGORIES = ['needs_you', 'built', 'findings', 'next', 'bugs'] as const;
export type ReplyCategory = (typeof REPLY_CATEGORIES)[number];
/** findings: answer | discovery. bugs: own | preexisting. */
export type ItemKind = 'answer' | 'discovery' | 'own' | 'preexisting';

/** One expandable item in a structured reply. Everything but `title` is optional. */
export interface ListItem {
  id: string;
  title: string;
  /** Markdown. */
  description?: string;
  /** File this item is about, shown at the right of the header. */
  file?: string;
  diff?: { added: number; removed: number };
  /** Small fact cells under the description, e.g. { label: 'Test impact', value: '2 fixtures' }. */
  facts?: { label: string; value: string }[];
  /** 1–5. Items without a score are always shown. */
  scores?: { importance?: number };
  /** Set in a sorted reply. */
  category?: ReplyCategory;
  kind?: ItemKind;
  /** Sorted reply: false when the description is the sorter's words rather than a quote found in the turn. */
  isVerbatim?: boolean;
}

/** How a reply is displayed. Produced by a processor's `structure` hook, or the default. */
export interface StructuredReply {
  turnId: string;
  /** One-line summary shown above the list (markdown). */
  summary: string;
  items: ListItem[];
  /** Markdown shown after the list, if any. */
  footer?: string;
  /** Which structurer made it. */
  by: string;
  /** Items carry categories (the sorted view). */
  isSorted?: boolean;
  /** A slower sorter is still working; another reply.structured for this turn will follow. */
  isSorting?: boolean;
  /** Why sorting failed, when it did. The plain split stays. */
  sortError?: string;
  /** Failed sorts so far (a cut-off by stopping doesn't count); older replies are retried until a limit. */
  sortAttempts?: number;
  /** Sorted view: open items from earlier turns that this turn settled, as `${turnId}:${itemId}`. */
  resolves?: string[];
}

/** The user's answer to a permission request, a question card or a plan card. */
export interface PermissionResponse {
  decision: PermissionDecision;
  /** AskUserQuestion: question text -> answer (multi-select answers comma-separated). */
  answers?: Record<string, string>;
  /** AskUserQuestion: per-question notes and how a question went unanswered. */
  annotations?: Record<string, { notes?: string; unanswered?: 'skipped' | 'replied_in_chat' | 'dismissed' }>;
  /** Deny: the reason Claude reads (e.g. plan feedback). */
  message?: string;
}

export interface ChatInfo {
  chatId: string;
  kind: 'chat' | 'side';
  /** For Side Ask chats: the chat it branched from. */
  parentChatId?: string;
  title: string;
  agent: string;
  cwd: string;
  model?: string;
  effort?: Effort;
  permissionMode: PermissionMode;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Each agent this chat has run on before its current one: that agent's session (resumed when the
   * chat goes back to it), its model and mode, and how many of the chat's stored events it had seen.
   */
  agentHistory?: Record<string, AgentStint>;
  /**
   * The chat's stored events from this index on were never seen by its current agent: they go with
   * the next prompt as a transcript (src/core/handoff.ts). Cleared once a turn with them succeeds.
   */
  handoffFrom?: number;
  /** Set while the chat runs on another agent because its own agent hit a usage limit. */
  failover?: FailoverState;
}

export interface AgentStint {
  sessionId?: string;
  model?: string;
  permissionMode?: PermissionMode;
  /** How many of the chat's stored events this agent had seen when the chat left it. */
  seenEvents: number;
}

export interface FailoverState {
  /** The agent that hit its limit, and that the chat goes back to once the limit resets. */
  from: string;
  at: string;
  /** What the agent said, e.g. "You've hit your limit · resets 3pm". */
  message: string;
  /** ISO time the limit resets, when the agent said. */
  resetsAt?: string;
}

/** Why an agent stopped: it hit a usage or rate limit, or ran out of credits. */
export type AgentLimitKind = 'usage' | 'rate' | 'billing';
export type AgentSwitchReason = 'limit' | 'limit_reset' | 'manual';

interface Base {
  seq: number;
  at: string;
  chatId: string;
  sessionId: string | null;
}

/** Events an agent adapter produces. The engine adds chatId/sessionId/seq/at. */
export type AgentEvent =
  | { type: 'session.started'; sessionId: string; model: string; cwd: string; tools: string[]; slashCommands: string[]; mcpServers: { name: string; status: string }[]; raw: unknown }
  | { type: 'assistant.delta'; kind: 'text' | 'thinking' | 'tool_input'; text: string; blockIndex: number; subagent: boolean }
  | { type: 'assistant.message'; messageId: string; model: string; content: ContentBlock[]; usage: TokenUsage | null; subagent: boolean; raw: unknown }
  | { type: 'tool.call'; toolUseId: string; name: string; input: unknown; subagent: boolean }
  | { type: 'tool.result'; toolUseId: string; content: unknown; isError: boolean; subagent: boolean }
  | { type: 'turn.end'; ok: boolean; resultText: string; usage: TokenUsage | null; cumulativeCostUsd: number | null; durationMs: number; numTurns: number; raw: unknown }
  /** `isFatal`: the agent's process is gone, so no turn.end will follow. */
  | { type: 'error'; message: string; where: string; isFatal?: boolean }
  /** The agent can't go on because of a usage or rate limit (or credits). Sent before the turn's turn.end. */
  | { type: 'agent.limit'; kind: AgentLimitKind; message: string; resetsAt?: string }
  | { type: 'agent.other'; agentType: string; raw: unknown };

export type CoreEvent = Base &
  (
    | Exclude<AgentEvent, { type: 'turn.end' }>
    | {
        type: 'turn.start'; turnId: string; text: string; originalText: string; attachments: string[];
        /** The prompt carried the chat's earlier events as a transcript (the agent hadn't seen them). */
        handoff?: { fromAgent?: string; events: number };
        /** This turn retries an earlier one on another agent (after a usage limit). */
        retryOf?: string;
        /**
         * The agent started this turn itself, with no message from the user (Claude Code carries on when a
         * background task it started finishes). `originalText` is empty; `text` says so, for transcripts and history.
         */
        startedBy?: 'agent';
      }
    | {
        type: 'turn.end'; turnId: string; ok: boolean; resultText: string; usage: TokenUsage; costUsd: number; durationMs: number; numTurns: number; files: FileChange[]; raw: unknown;
        /** How earlier turns went to the agent (agents behind the capture proxy only). */
        history?: HistoryUse;
      }
    | { type: 'reply.structured'; reply: StructuredReply }
    | { type: 'permission.request'; requestId: string; toolName: string; input: unknown; title?: string; /** Plan approval: the plan, found in the turn. */ plan?: string }
    | { type: 'permission.resolved'; requestId: string; decision: PermissionDecision; by: 'ui' | 'processor' | 'auto'; answers?: Record<string, string>; message?: string }
    | { type: 'tokens.update'; turn: TokenUsage; session: TokenUsage; sessionCostUsd: number }
    | { type: 'api.exchange'; exchange: ApiExchange }
    | { type: 'processor.output'; processor: string; data: unknown }
    /** waiting: a message is held until the sorter finishes the chat's earlier replies (processed history). */
    | { type: 'status'; state: ChatStatus | 'closed' }
    | { type: 'chat.updated'; chat: ChatInfo }
    /** Turns the chat had elsewhere were added (Engine.appendImportedTurns): redraw it if it's open. Not saved. */
    | { type: 'chat.synced'; turnIds: string[] }
    /** Messages sent while a turn ran, waiting to go together as the next turn. Not saved (like chat.updated). */
    | { type: 'queue.updated'; queued: QueuedMessage[] }
    | {
        /** The chat moved to another agent. A notice for the user; the chat's info follows in chat.updated. */
        type: 'agent.switched'; from: string; to: string; reason: AgentSwitchReason;
        /** For a limit: what the agent said, and when the limit resets if it said. */
        message?: string; resetsAt?: string;
        /** The chat's mode on the new agent (may be lower than before, when the policy or the agent allows less). */
        permissionMode: PermissionMode;
        /** The mode the user had picked, when the new agent runs at a lower one. */
        requestedPermissionMode?: PermissionMode;
        /** The turn that hit the limit is being retried on the new agent. */
        isRetrying: boolean;
      }
  );

/** `waiting`: a message is held until the chat's earlier replies are sorted (processed history). */
export type ChatStatus = 'idle' | 'waiting' | 'running';

/** A chat's title until its first message names it; a chat still titled this and never sent is unused. */
export const NEW_CHAT_TITLE = 'New chat';

/** What a turn the agent started itself says in place of a prompt (transcripts, history, the sorter). */
export const AGENT_TURN_TEXT = '(No message from the user: the agent carried on by itself, for example after a background task it started finished.)';

/** A message sent while the chat was busy; it goes out when the running turn ends. */
export interface QueuedMessage { queuedId: string; text: string; attachments: string[]; at: string }

export type CoreEventType = CoreEvent['type'];
export type EventOf<T extends CoreEventType> = Extract<CoreEvent, { type: T }>;
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewEvent = DistributiveOmit<CoreEvent, 'seq' | 'at' | 'chatId' | 'sessionId'>;

export type PermissionDecision = 'allow' | 'allow_always' | 'deny';
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface NewChatOptions {
  cwd: string;
  agent?: string;
  model?: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
  title?: string;
}

export interface EngineSettings {
  apiKey?: string;
  upstream?: string;
  captureTraffic?: boolean;
  dataDir: string;
  extraEnv?: Record<string, string>;
  claudeExecutable?: string;
  /** Claude Code's plans folder (CLAUDE_CONFIG_DIR/plans when that's set). Defaults to ~/.claude/plans. */
  plansDir?: string;
  /** Moving a chat to another agent when its own hits a usage limit. Left out: no automatic switch. */
  failover?: FailoverSettings;
  /**
   * The mode a chat runs at on `agent` when it moves there wanting `mode` (e.g. the organization's policy
   * allows less on that agent). Default: `mode`.
   */
  permissionModeFor?: (agent: string, mode: PermissionMode) => PermissionMode;
  /**
   * Send the agent processed history: each earlier turn as one short entry instead of every message of it
   * (src/core/processed-history.ts). Read at the start of every turn. Default: on.
   */
  processedHistory?: () => boolean;
  /**
   * The lowest importance of a sorted item that goes into processed history, per category (needs_you, built,
   * findings, next). Bugs & fixes never go. Read when a turn's entry is made. Default: 4 for each.
   */
  historyCutoffs?: () => HistoryCutoffs;
  /** How long a message waits for earlier replies to be sorted before it goes with the full history. Default: 5 minutes. */
  historySortWaitMs?: number;
  /** How long Claude keeps the main chat's prompt cache. Read at the start of every turn. Default: '1h'. */
  cacheTtl?: () => CacheTtl;
}

export interface FailoverSettings {
  /** The agent to move to (an adapter id, e.g. 'antigravity'). */
  to: string;
  /** Read on every limit, so a settings change applies at once. Default: on. */
  isEnabled?: () => boolean;
  /** Move the chat back to its own agent on the first message after the limit resets. Default: on. */
  switchBack?: () => boolean;
}
