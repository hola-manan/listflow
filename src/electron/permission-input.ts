/**
 * The window's answer to a permission request, question card or plan card,
 * checked before it reaches the engine. Anything malformed is a deny, never
 * an allow.
 */
import type { PermissionDecision, PermissionResponse } from '../core/index.js';

const DECISIONS: PermissionDecision[] = ['allow', 'allow_always', 'deny'];
const UNANSWERED = ['skipped', 'replied_in_chat', 'dismissed'] as const;

export function permissionInput(decision: unknown, extra: unknown): PermissionResponse {
  const checked = DECISIONS.find((d) => d === decision);
  if (!checked) return { decision: 'deny' };
  const e = isObject(extra) ? extra : {};
  const answers = isObject(e.answers) ? stringEntries(e.answers) : undefined;
  const annotations = isObject(e.annotations) ? annotationEntries(e.annotations) : undefined;
  return {
    decision: checked,
    ...(answers ? { answers } : {}),
    ...(annotations ? { annotations } : {}),
    ...(typeof e.message === 'string' ? { message: e.message } : {}),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const stringEntries = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));

function annotationEntries(o: Record<string, unknown>): NonNullable<PermissionResponse['annotations']> {
  return Object.fromEntries(Object.entries(o).filter(([, a]) => isObject(a)).map(([question, a]) => {
    const note = a as Record<string, unknown>;
    const unanswered = UNANSWERED.find((u) => u === note.unanswered);
    return [question, { ...(typeof note.notes === 'string' ? { notes: note.notes } : {}), ...(unanswered ? { unanswered } : {}) }];
  }));
}
