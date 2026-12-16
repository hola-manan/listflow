/**
 * The processors that run, in order. Add your own here.
 */
import type { Processor } from '../core/processor.js';
import { createSortReplies, type SortRepliesOptions } from '../categorize/index.js';
import tokenLedger from './token-ledger.js';
import chatExport from './chat-export.js';
import { autoApproveReads, redactSecrets } from './examples.js';

export interface ProcessorOptions {
  /** Sort finished replies into categories (with the chat's own agent by default). Left out: replies stay as the plain split. */
  sortReplies?: SortRepliesOptions;
}

export function createProcessors(options: ProcessorOptions = {}): Processor[] {
  return [
    redactSecrets,
    autoApproveReads,
    tokenLedger,
    chatExport,
    ...(options.sortReplies ? [createSortReplies(options.sortReplies)] : []),
  ];
}

export const processors: Processor[] = createProcessors();
