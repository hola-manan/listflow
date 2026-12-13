/**
 * Runs sorts with two limits: one at a time per chat (each sort reads and
 * updates the chat's open items), and a few at a time across chats (each sort
 * is an agy process, about 140 MB). The reply the user just got goes ahead of older replies
 * waiting to be sorted, in its own chat and across chats; chats otherwise take turns. Older
 * replies never take the last free slot, so a just-finished reply in another chat (say,
 * during a big import) starts at once instead of waiting minutes for a slot.
 */
export const MAX_CONCURRENT_SORTS = 4;

interface ChatJobs { urgent: Array<() => Promise<void>>; later: Array<() => Promise<void>> }

export interface SortQueue {
  /** Runs `task` when its chat and a slot are free. `isUrgent`: the reply just finished, not an older one. */
  add<T>(chatId: string, isUrgent: boolean, task: () => Promise<T>): Promise<T>;
}

export function createSortQueue(limit = MAX_CONCURRENT_SORTS): SortQueue {
  const waiting = new Map<string, ChatJobs>();
  const busyChats = new Set<string>();
  const laterLimit = Math.max(1, limit - 1);
  let running = 0;
  let runningLater = 0;

  const start = (chatId: string, job: () => Promise<void>, lane: keyof ChatJobs) => {
    running++;
    if (lane === 'later') runningLater++;
    busyChats.add(chatId);
    void job().finally(() => {
      running--;
      if (lane === 'later') runningLater--;
      busyChats.delete(chatId);
      startNext();
    });
  };

  /** One job from the first free chat that has one in `lane`; that chat then moves to the back of the line. */
  const startOne = (lane: keyof ChatJobs) => {
    if (lane === 'later' && runningLater >= laterLimit) return false;
    for (const [chatId, jobs] of waiting) {
      if (busyChats.has(chatId) || !jobs[lane].length) continue;
      const job = jobs[lane].shift()!;
      waiting.delete(chatId);
      if (jobs.urgent.length || jobs.later.length) waiting.set(chatId, jobs);
      start(chatId, job, lane);
      return true;
    }
    return false;
  };

  const startNext = () => {
    while (running < limit && (startOne('urgent') || startOne('later')));
  };

  return {
    add(chatId, isUrgent, task) {
      return new Promise((resolve, reject) => {
        const jobs = waiting.get(chatId) ?? { urgent: [], later: [] };
        waiting.set(chatId, jobs);
        (isUrgent ? jobs.urgent : jobs.later).push(() => Promise.resolve().then(task).then(resolve, reject));
        startNext();
      });
    },
  };
}
