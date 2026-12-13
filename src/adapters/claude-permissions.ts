/**
 * Turns the user's answer to a permission request, question card or plan card
 * into what Claude Code's canUseTool expects back.
 */
import type { PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import type { PermissionResponse } from '../core/types.js';

export const ASK_USER_QUESTION_TOOL = 'AskUserQuestion';
/** The init capability that lets an answer say how a question went unanswered. */
export const UNANSWERED_CAPABILITY = 'ask_user_question_unanswered_v1';
const DEFAULT_DENY_MESSAGE = 'The user declined this action.';

export function toPermissionResult(
  toolName: string,
  input: Record<string, unknown>,
  response: PermissionResponse,
  options: { suggestions?: PermissionUpdate[]; canSayUnanswered: boolean },
): PermissionResult {
  // Fails closed: only an explicit allow lets the tool run.
  const isAllowed = response.decision === 'allow' || response.decision === 'allow_always';
  if (!isAllowed) return { behavior: 'deny', message: response.message?.trim() || DEFAULT_DENY_MESSAGE };
  if (toolName === ASK_USER_QUESTION_TOOL) return { behavior: 'allow', updatedInput: withAnswers(input, response, options.canSayUnanswered) };
  const remember = response.decision === 'allow_always' && options.suggestions ? { updatedPermissions: options.suggestions } : {};
  return { behavior: 'allow', updatedInput: input, ...remember };
}

/** The question tool reads the answers from its own input. */
function withAnswers(input: Record<string, unknown>, response: PermissionResponse, canSayUnanswered: boolean) {
  const annotations = annotationsFor(response, canSayUnanswered);
  return { ...input, answers: response.answers ?? {}, ...(annotations ? { annotations } : {}) };
}

/** An older Claude Code refuses an answer with `unanswered` in it, so that field goes only to sessions that advertise it. */
function annotationsFor(response: PermissionResponse, canSayUnanswered: boolean) {
  if (!response.annotations) return undefined;
  const entries = Object.entries(response.annotations)
    .map(([question, note]) => [question, canSayUnanswered ? note : { ...(note.notes ? { notes: note.notes } : {}) }] as const)
    .filter(([, note]) => Object.keys(note).length > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
}
