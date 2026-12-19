/**
 * The "sort replies" processor: after a turn's reply is shown, an agent reads
 * the whole turn and sorts it into categories (docs/spec.md). The reply itself
 * is untouched.
 *
 * By default the chat's own agent sorts it, on that agent's cheap model at low
 * effort (sorter-choice.ts: Haiku for Claude Code, Gemini 4 Hydrogen (low) for agy),
 * in a read-only job session: the turn goes only where it already went, and
 * sorting needs nothing the user doesn't already have. Settings can name
 * another agent, and a model per agent.
 *
 * Turns of one chat are sorted one at a time (sort-queue.ts), because each
 * sort gets the chat's still-open items and says which ones the turn settled.
 * Open items are kept in <outDir>/<chatId>.open.json, so they survive a
 * restart. Each carries when its turn started: an older reply sorted later
 * (its first sort failed) is shown only items from turns before it. Files here
 * start with the chat id, so deleting the chat removes them (Store.deleteChat).
 *
 * Agents take a while to start (agy ~8 s, Claude Code a second or two), so the
 * sorter is started when the chat's turn begins and is ready when the turn
 * ends. It belongs to that turn: the turn's sort uses it (once its place in the
 * queue comes up), and it's closed if the turn ends without a sort, or when the
 * chat closes. Each idle sorter process holds 100-150 MB.
 */
import fs from 'node:fs';
import path from 'node:path';
import { defineProcessor, type AgentAdapter, type Effort, type Processor, type ProcessorContext, type StructureResult, type TurnSummary } from '../core/index.js';
import { turnTranscript } from './transcript.js';
import { sortPrompt, SORTER_SYSTEM_PROMPT, type OpenItem } from './prompt.js';
import { parseSortReply } from './parse.js';
import { prepareSession, runOnce, type PreparedSession, type SessionOptions } from './run-once.js';
import { createSortQueue } from './sort-queue.js';
import { chooseSorter, type SorterChoice, type SorterPreference } from './sorter-choice.js';

export const SORT_REPLIES_PROCESSOR = 'sort-replies';
const DEFAULT_TIMEOUT_MS = 4 * 60_000;
/** agy's light model id carries its effort too (gemini-4-hydrogen-low, antigravity.ts): change both together. */
const DEFAULT_EFFORT: Effort = 'low';
/** Older open items are dropped from what the sorter sees, so its prompt stays small. */
const MAX_OPEN_ITEMS = 20;
const OPEN_CATEGORIES = new Set(['needs_you', 'next']);

export interface SortRepliesOptions {
  /** The agents that can sort (the installed ones). */
  adapters: AgentAdapter[];
  /** The user's pick of agent and models, read for every sort. Default: each chat's own agent on its cheap model. */
  preference?: () => SorterPreference;
  /** Checked when a turn starts (to start the sorter) and ends (to sort). Default: always on (the app always sorts). */
  isEnabled?: () => boolean;
  /** Environment for the sorter's process. */
  env?: Record<string, string | undefined>;
  /** For a Claude Code sorter: Weft's API key (otherwise Claude Code's own sign-in) and another claude executable. */
  apiKey?: string;
  executable?: string;
  timeoutMs?: number;
  effort?: Effort;
}

/** `startedAt`: when the item's turn started (missing in files written before it existed). */
interface StoredOpenItem { ref: string; category: OpenItem['category']; title: string; startedAt?: string }
interface WarmSorter { turnId: string; prepared: PreparedSession; choice: SorterChoice }
/**
 * How an agent says it can't use the model asked for (then the sort runs on its default). Claude Code: "There's an
 * issue with the selected model (…)"; agy: "invalid model selection (…): model … is not recognized". Narrow on
 * purpose: other errors (a gateway, a policy) can name the model too, and a retry costs a second sort.
 */
const MODEL_ERROR = /issue with the selected model|invalid model selection|model\b[^\n]{0,80}\b(?:not recognized|not found|not available|does not exist)/i;

export function createSortReplies(options: SortRepliesOptions): Processor {
  const queue = createSortQueue();
  /** Per chat, turns that ran while the app was open: their sorts go ahead of older replies. */
  const liveTurns = new Map<string, Set<string>>();
  /** Per chat: the sorter session started when the current turn began. */
  const warm = new Map<string, WarmSorter>();
  /** The turn's own warm session, handed over to the caller; nothing if the waiting one belongs to another turn. */
  const takeWarm = (chatId: string, turnId: string) => {
    const entry = warm.get(chatId);
    if (entry?.turnId !== turnId) return undefined;
    warm.delete(chatId);
    return entry;
  };
  const closeWarm = (chatId: string) => {
    warm.get(chatId)?.prepared.session.close();
    warm.delete(chatId);
  };
  return defineProcessor({
    name: SORT_REPLIES_PROCESSOR,
    onEvent(event, ctx) {
      const chatId = ctx.chat.chatId;
      if (event.type === 'status' && event.state === 'closed') {
        liveTurns.delete(chatId); // a turn whose end never came
        return closeWarm(chatId);
      }
      // turn.start is checked first: onEvent sees every stream chunk.
      if (event.type !== 'turn.start' || !isSortingFor(ctx, options)) return;
      closeWarm(chatId); // one still here is from a turn that never ended
      liveTurns.set(chatId, (liveTurns.get(chatId) ?? new Set()).add(event.turnId));
      const choice = sorterFor(ctx, options);
      if (choice) warm.set(chatId, { turnId: event.turnId, choice, prepared: prepareSession(choice.adapter, sessionOptions(ctx, options, choice)) });
    },
    // A chat whose folder is gone can't be sorted (the sorter runs there): don't start one that is bound to fail.
    shouldRefine: (turn, ctx) => !!turn.finalText.trim() && isSortingFor(ctx, options) && !!sorterFor(ctx, options) && fs.existsSync(ctx.chat.cwd),
    refine(turn, ctx, shown, signal) {
      const chatId = ctx.chat.chatId;
      // Taken now, not when the queue gets to it: onTurnEnd closes the turn's session if it's still waiting.
      const warmed = takeWarm(chatId, turn.turnId);
      const isUrgent = liveTurns.get(chatId)?.delete(turn.turnId) ?? false;
      return queue.add(chatId, isUrgent, () => sortTurn(turn, ctx, shown.summary, options, signal, warmed));
    },
    /** A turn that wasn't sorted (empty reply, sorting turned off mid-turn) leaves its session unused. */
    onTurnEnd(turn, ctx) {
      liveTurns.get(ctx.chat.chatId)?.delete(turn.turnId);
      takeWarm(ctx.chat.chatId, turn.turnId)?.prepared.session.close();
    },
  });
}

/** Main chats are sorted (while sorting is on). Side Ask is not. */
function isSortingFor(ctx: ProcessorContext, options: SortRepliesOptions) {
  return ctx.chat.kind === 'chat' && (options.isEnabled?.() ?? true);
}

/** The chat's own agent at the moment (during a usage-limit switch, the one it switched to), unless Settings name another. */
function sorterFor(ctx: ProcessorContext, options: SortRepliesOptions): SorterChoice | undefined {
  return chooseSorter(options.adapters, ctx.chat.agent, options.preference?.());
}

function sessionOptions(ctx: ProcessorContext, options: SortRepliesOptions, choice: SorterChoice): SessionOptions {
  return {
    cwd: ctx.chat.cwd, model: choice.model, effort: options.effort ?? DEFAULT_EFFORT, env: options.env ?? process.env,
    // outDir: where a turn too long to inline is saved for the sorter to read.
    job: { systemPrompt: SORTER_SYSTEM_PROMPT, readDirs: [ctx.outDir] },
    apiKey: options.apiKey, executable: options.executable,
  };
}

/** Nothing when sorting was turned off while this turn waited its turn. */
async function sortTurn(turn: TurnSummary, ctx: ProcessorContext, fallbackSummary: string, options: SortRepliesOptions, signal: AbortSignal, warmed?: WarmSorter): Promise<StructureResult | undefined> {
  if (!(options.isEnabled?.() ?? true) || signal.aborted) {
    warmed?.prepared.session.close();
    return undefined;
  }
  // The warm session was started for this turn with the choice of that moment; without one, choose now.
  const choice = warmed?.choice ?? sorterFor(ctx, options);
  if (!choice) return undefined;
  const { chatId } = ctx.chat;
  const openFile = path.join(ctx.outDir, `${chatId}.open.json`);
  const stored = readOpenItems(openFile);
  const startedAt = turnStartedAt(turn);
  const labelled = openItemsBefore(stored, startedAt).map((o, i) => ({ ...o, label: `O${i + 1}` }));
  // The prompt as sent to Claude; turnTranscript masks secrets in it and in the tool output.
  const transcript = turnTranscript({ prompt: turn.prompt.sent, events: turn.events, finalText: turn.finalText });
  const prompt = sortPrompt({
    transcript, openItems: labelled,
    saveFullTranscript: (text) => writeFile(path.join(ctx.outDir, `${chatId}-${turn.turnId}.md`), text),
  });
  const run = (c: SorterChoice, prepared?: PreparedSession) => runOnce(c.adapter, {
    ...sessionOptions(ctx, options, c), prompt, signal, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    onUsage: (usage, costUsd) => ctx.reportSpend?.(usage, costUsd),
  }, prepared);
  let answer: string;
  try {
    answer = await run(choice, warmed?.prepared);
  } catch (e) {
    // The cheap model we picked isn't available to this account (e.g. a plan without it): sort on the agent's default.
    if (!choice.isDefaultModel || !choice.model || signal.aborted || !MODEL_ERROR.test((e as Error).message)) throw e;
    answer = await run({ ...choice, model: undefined, isDefaultModel: false });
  }
  const result = parseSortReply(answer, {
    transcript: transcript.fullEntries.join('\n\n'), files: turn.files, fallbackSummary,
    openItemRefs: new Map(labelled.map((o) => [o.label, o.ref])),
  });
  if (signal.aborted) return undefined; // the chat was deleted meanwhile: leave no file behind
  writeFile(openFile, JSON.stringify(nextOpenItems(stored, result, turn.turnId, startedAt), null, 2));
  return result;
}

/** The open items a turn may settle: only ones from turns that started before it. */
export function openItemsBefore(stored: StoredOpenItem[], startedAt: string | undefined): StoredOpenItem[] {
  return stored.filter((o) => !o.startedAt || !startedAt || o.startedAt < startedAt);
}

/**
 * Still-open items after this turn: the ones it settled go (it was only shown earlier ones), its own
 * Needs you / What's next items join. Kept in turn order, so an older reply sorted late lands in its place.
 */
export function nextOpenItems(stored: StoredOpenItem[], result: StructureResult, turnId: string, startedAt?: string): StoredOpenItem[] {
  const settled = new Set(result.resolves ?? []);
  const added = result.items
    .filter((item) => item.category && OPEN_CATEGORIES.has(item.category))
    .map((item) => ({ ref: `${turnId}:${item.id}`, category: item.category!, title: item.title, ...(startedAt ? { startedAt } : {}) }));
  const kept = stored.filter((o) => !settled.has(o.ref) || !openItemsBefore([o], startedAt).length);
  const byTurnOrder = [...kept, ...added].map((o, i) => ({ o, i }))
    .sort((a, b) => (a.o.startedAt ?? '').localeCompare(b.o.startedAt ?? '') || a.i - b.i)
    .map(({ o }) => o);
  return byTurnOrder.slice(-MAX_OPEN_ITEMS);
}

function turnStartedAt(turn: TurnSummary): string | undefined {
  return turn.events.find((e) => e.type === 'turn.start')?.at;
}

function readOpenItems(file: string): StoredOpenItem[] {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(value) ? value.filter((o) => o && typeof o.ref === 'string' && typeof o.title === 'string') : [];
  } catch { return []; }
}

function writeFile(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
