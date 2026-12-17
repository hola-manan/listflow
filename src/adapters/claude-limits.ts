/**
 * Telling when Claude Code stopped because of a usage limit, a rate limit or
 * credits, from what the Agent SDK sends:
 *
 * - an assistant message with `error: 'rate_limit'` or `'billing_error'` (the
 *   message Claude Code writes in place of a reply when the API refused);
 * - its text, for Claude Code versions that don't set `error`: the SDK's own
 *   list of "a usage limit was genuinely reached" openings (USAGE_LIMIT_ERROR_PREFIXES);
 * - `rate_limit_event` messages, which say when a claude.ai plan limit resets.
 *
 * Overloaded servers (529) and other passing errors are not limits: Claude Code
 * retries those itself.
 */
import type { AgentLimitKind } from '../core/types.js';

/**
 * Openings of the messages Claude Code shows when a usage limit was reached. Copied from the SDK's
 * USAGE_LIMIT_ERROR_PREFIXES (0.3.341; it's marked alpha there), plus the wording of older versions.
 */
export const USAGE_LIMIT_PREFIXES = [
  "You've hit your", "You've reached your", "You're out of usage credits", 'Your org is out of usage', "Your seat type doesn't include usage",
  'Your usage allocation has been disabled by your admin', "Your group's usage limit is set to $0", 'requires usage credits', "You're out of extra usage",
  "Your seat type doesn't include extra usage", 'Claude AI usage limit reached', 'Claude usage limit reached',
] as const;
const CREDIT_BALANCE = /credit balance is too low/i;
/** An API error after Claude Code gave up retrying a 429. */
const RATE_LIMIT_API_ERROR = /\b429\b|rate_limit_error/;

export interface LimitFound { kind: AgentLimitKind; message: string; resetsAt?: string }

/** The SDK's rate_limit_event, as far as it matters here. */
export interface RateLimitInfo {
  status?: 'allowed' | 'allowed_warning' | 'rejected';
  resetsAt?: number;
  overageStatus?: 'allowed' | 'allowed_warning' | 'rejected';
  overageResetsAt?: number;
}

/** True when the text is one of Claude Code's "you've reached a usage limit" messages. */
/** The model name Claude Code gives the messages it writes itself (errors, limits). */
const SYNTHETIC_MODEL = '<synthetic>';

export function isUsageLimitText(text: string): boolean {
  const t = text.trim();
  return USAGE_LIMIT_PREFIXES.some((p) => t.startsWith(p) || (p === 'requires usage credits' && t.includes(p)));
}

/**
 * A limit, from an assistant message (top-level only: a subagent's failure isn't the chat's).
 * `info` is the newest rate_limit_event, for when the limit resets.
 */
export function limitFromAssistant(m: { error?: string; message?: { content?: unknown; model?: string } }, info?: RateLimitInfo): LimitFound | null {
  const text = textOf(m.message?.content);
  if (m.error === 'billing_error') return { kind: 'billing', message: text || 'Out of credits.', ...resetOf(info) };
  if (m.error === 'rate_limit') return { kind: isUsageLimitText(text) || info?.status === 'rejected' ? 'usage' : 'rate', message: text || 'Rate limited.', ...resetOf(info) };
  if (m.error) return null; // overloaded, server_error and the like: not a limit
  // The text alone counts only for Claude Code's own notices (a real model's reply carries its model name): Claude may well write "You've hit your API's rate limit…" as an answer.
  if (m.message?.model && m.message.model !== SYNTHETIC_MODEL) return null;
  return limitFromText(text, info);
}

/** A limit, from a turn's failed result text (in case no assistant message said it). */
export function limitFromResult(r: { is_error?: boolean; result?: string; errors?: string[] }, info?: RateLimitInfo): LimitFound | null {
  if (!r.is_error) return null;
  return limitFromText([r.result ?? '', ...(r.errors ?? [])].join('\n'), info);
}

function limitFromText(text: string, info?: RateLimitInfo): LimitFound | null {
  const firstLine = text.trim().split('\n')[0] ?? '';
  if (isUsageLimitText(firstLine)) return { kind: 'usage', message: firstLine, ...resetOf(info, firstLine) };
  if (CREDIT_BALANCE.test(firstLine)) return { kind: 'billing', message: firstLine };
  if (/^API Error/i.test(firstLine) && RATE_LIMIT_API_ERROR.test(firstLine)) return { kind: 'rate', message: firstLine };
  return null;
}

/** Claude Code's old "Claude AI usage limit reached|<unix seconds>" form carries the reset time in the text. */
function resetOf(info?: RateLimitInfo, text = ''): { resetsAt?: string } {
  const fromText = /\|(\d{9,})\s*$/.exec(text)?.[1];
  const seconds = info?.status === 'rejected' ? info.resetsAt : fromText ? Number(fromText) : undefined;
  return seconds ? { resetsAt: new Date(seconds * 1000).toISOString() } : {};
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text').map((b) => String(b.text)).join('\n').trim();
}
