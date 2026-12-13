/**
 * The plan behind a plan-approval request (ExitPlanMode). Claude Code passes
 * the request an empty input; the plan lives in a plan file Claude writes and
 * revises (in its own plans folder), possibly in an earlier turn. So: use the
 * newest plan source in the chat. That is either the last edit to a plan file
 * (read from disk for its current text) or the plan in the model's own
 * ExitPlanMode call (older Claude Code versions pass it there).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CoreEvent } from './types.js';

export const PLAN_APPROVAL_TOOL = 'ExitPlanMode';
/** Where Claude Code keeps plans when CLAUDE_CONFIG_DIR isn't set. */
export const DEFAULT_PLANS_DIR = path.join(os.homedir(), '.claude', 'plans');
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const PLAN_MAX_BYTES = 200_000;

type ToolCall = Extract<CoreEvent, { type: 'tool.call' }>;

export interface PlanLookup {
  /** Claude Code's own plans folder. Nothing outside it is read (a repo's .claude/plans, a network path). */
  plansDir: string;
  readFile?: (file: string) => string | undefined;
}

export function planFromChat(events: CoreEvent[], { plansDir, readFile = readPlanFile }: PlanLookup): string | undefined {
  const calls = events.filter((e): e is ToolCall => e.type === 'tool.call' && !e.subagent);
  for (const call of calls.reverse()) {
    const inline = inlinePlanOf(call);
    if (inline) return inline;
    const file = planFileOf(call, plansDir);
    const text = file ? readFile(file) : undefined;
    if (text?.trim()) return text;
  }
  return undefined;
}

function inlinePlanOf(call: ToolCall): string | undefined {
  if (call.name !== PLAN_APPROVAL_TOOL) return undefined;
  const plan = (call.input as { plan?: unknown } | null)?.plan;
  return typeof plan === 'string' && plan.trim() ? plan : undefined;
}

/** A plan file sits directly in the plans folder; the path must be absolute (relative paths are the project's). */
function planFileOf(call: ToolCall, plansDir: string): string | undefined {
  if (!EDIT_TOOLS.has(call.name)) return undefined;
  const file = (call.input as { file_path?: unknown } | null)?.file_path;
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.toLowerCase().endsWith('.md')) return undefined;
  const resolved = path.resolve(file);
  const relative = path.relative(path.resolve(plansDir), resolved);
  const isDirectlyInside = relative !== '' && !path.isAbsolute(relative) && !relative.includes(path.sep) && relative !== '..';
  return isDirectlyInside ? resolved : undefined;
}

function readPlanFile(file: string): string | undefined {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.length > PLAN_MAX_BYTES ? `${text.slice(0, PLAN_MAX_BYTES)}\n\n…` : text;
  } catch { return undefined; }
}
