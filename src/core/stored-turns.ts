/**
 * Finished turns rebuilt from a chat's stored events, so a reply that was
 * never sorted (it finished before sorting existed, or its sort failed or was
 * cut off) can be sorted later, the same way as a live turn.
 */
import type { TurnSummary } from './processor.js';
import type { CoreEvent, EventOf, StructuredReply } from './types.js';

export interface UnsortedTurn {
  summary: TurnSummary;
  /** The reply shown for the turn now. */
  reply: StructuredReply;
}

/** Turns whose latest reply isn't sorted, oldest first. Turns that never ended (stopped, app quit) are left out. */
export function unsortedTurns(events: CoreEvent[]): UnsortedTurn[] {
  const latestReply = new Map<string, StructuredReply>();
  for (const e of events) if (e.type === 'reply.structured') latestReply.set(e.reply.turnId, e.reply);
  // A turn cut off by a usage limit shows the limit's message, not a reply: it isn't sorted (finishTurn skips it too),
  // and neither is one that was run again on another agent.
  const retried = new Set<string>();
  for (const e of events) if (e.type === 'turn.start' && e.retryOf) retried.add(e.retryOf);
  const startIndexes = new Map<string, number>();
  const result: UnsortedTurn[] = [];
  events.forEach((e, index) => {
    if (e.type === 'turn.start') startIndexes.set(e.turnId, index);
    if (e.type !== 'turn.end') return;
    const reply = latestReply.get(e.turnId);
    const startIndex = startIndexes.get(e.turnId);
    if (!reply || reply.isSorted || startIndex === undefined) return;
    const start = events[startIndex] as EventOf<'turn.start'>;
    if (retried.has(e.turnId) || events.slice(startIndex, index).some((x) => x.type === 'agent.limit')) return;
    result.push({ summary: summaryOf(start, events.slice(startIndex, index + 1), e), reply });
  });
  return result;
}

function summaryOf(start: EventOf<'turn.start'>, turnEvents: CoreEvent[], end: EventOf<'turn.end'>): TurnSummary {
  // Live turns keep no stream chunks either.
  const events = turnEvents.filter((e) => e.type !== 'assistant.delta');
  const allText = events.flatMap((e) => (e.type === 'assistant.message' && !e.subagent ? e.content.filter((b) => b.type === 'text').map((b) => String(b.text)) : []));
  return {
    turnId: end.turnId,
    prompt: { original: start.originalText ?? start.text, sent: start.text },
    finalText: end.resultText || allText.at(-1) || '',
    allText,
    events,
    exchanges: [],
    files: end.files ?? [],
    usage: end.usage,
    costUsd: end.costUsd,
  };
}
