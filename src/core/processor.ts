/**
 * PROCESSORS: your own logic for tokens and chats.
 *
 * A processor is a plain object with any of the hooks below. Put it in
 * src/processors/ and list it in src/processors/index.ts. Hooks run in list
 * order. A processor that throws is reported as an `error` event and skipped;
 * it never breaks the chat.
 */
import type { ApiExchange, ChatInfo, CoreEvent, FileChange, ListItem, PermissionDecision, StructuredReply, TokenUsage } from './types.js';
import type { ProcessedTurnText } from './processed-history.js';

export interface ProcessorContext {
  /** The chat this call is about. */
  chat: ChatInfo;
  /** Folder this processor may write to: <dataDir>/processors/<name>/ */
  outDir: string;
  /** Send derived data to the UI as a `processor.output` event on this chat. */
  publish(data: unknown): void;
  /** Running totals for this chat's current agent session. */
  sessionTokens(): { usage: TokenUsage; costUsd: number };
  /** Tokens this processor spent for the chat (distilling a reply): counted against what processed history saves. */
  reportSpend?(usage: TokenUsage, costUsd: number | null): void;
}

export interface ToolRequest { toolName: string; input: unknown }

export interface TurnSummary {
  turnId: string;
  prompt: { original: string; sent: string };
  /** The agent's final answer for this turn. */
  finalText: string;
  /** Every main-agent text block in the turn, including "let me look at…" narration. */
  allText: string[];
  events: CoreEvent[];
  exchanges: ApiExchange[];
  files: FileChange[];
  usage: TokenUsage;
  costUsd: number;
}

/** What a structurer returns. */
export interface StructureResult {
  summary: string;
  items: ListItem[];
  footer?: string;
  /** Items carry categories (see docs/spec.md). */
  isSorted?: boolean;
  /** Open items from earlier turns that this turn settled, as `${turnId}:${itemId}`. */
  resolves?: string[];
}

export interface Processor {
  name: string;
  setup?(ctx: Omit<ProcessorContext, 'chat' | 'publish' | 'sessionTokens' | 'reportSpend'>): void | Promise<void>;
  /** Rewrite a prompt before it is sent. Return nothing to leave it unchanged. */
  onPrompt?(prompt: string, ctx: ProcessorContext): string | void | Promise<string | void>;
  /** Every event, live (stream chunks included). */
  onEvent?(event: CoreEvent, ctx: ProcessorContext): void | Promise<void>;
  /** Every raw API request/response pair. */
  onApiExchange?(exchange: ApiExchange, ctx: ProcessorContext): void | Promise<void>;
  /**
   * Turn a finished reply into the list the UI shows (items, scores, facts).
   * The first processor that returns a result wins; if none does, the built-in
   * default splits the reply at its headings / numbered points.
   */
  structure?(turn: TurnSummary, ctx: ProcessorContext): StructureResult | void | Promise<StructureResult | void>;
  /**
   * Slow structuring that runs after the reply is already shown (e.g. sorting
   * it with another model); the chat is free to continue meanwhile. Return a
   * result to replace the shown list. Only the first processor with this hook
   * whose `shouldRefine` agrees runs. A throw shows as a note on the reply.
   * `signal` aborts when the chat is deleted or the app stops: stop work and send nothing more.
   * Called synchronously before any `onTurnEnd`, so it can claim per-turn state that `onTurnEnd` would clean up.
   */
  refine?(turn: TurnSummary, ctx: ProcessorContext, shown: StructuredReply, signal: AbortSignal): Promise<StructureResult | void>;
  /** Whether `refine` should run for this turn (default: yes). Checked before the reply is first shown. */
  shouldRefine?(turn: TurnSummary, ctx: ProcessorContext): boolean;
  /**
   * Turn a finished turn into the entry Claude gets of it in later turns (processed history): what the user
   * asked and what came of it, as plain text. The first processor that returns one wins; otherwise the built-in
   * processing (prompt, final answer, work log) is used. It runs after the reply is shown; if the user sends
   * their next message before it returns, that turn goes out with raw history. The entry is stored once and
   * never changed, so keep it deterministic: the same turn should always give the same text.
   */
  processTurn?(turn: TurnSummary, ctx: ProcessorContext): ProcessedTurnText | void | Promise<ProcessedTurnText | void>;
  /** After each turn (after structuring). */
  onTurnEnd?(turn: TurnSummary, ctx: ProcessorContext): void | Promise<void>;
  /**
   * Answer a permission request automatically, or return nothing to ask the UI.
   * Not called for the agent's questions or plan approval: only the user answers those.
   */
  onToolRequest?(req: ToolRequest, ctx: ProcessorContext): PermissionDecision | void | Promise<PermissionDecision | void>;
}

export const defineProcessor = (p: Processor): Processor => p;
