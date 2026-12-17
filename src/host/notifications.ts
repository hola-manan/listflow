/**
 * Which chat events deserve a notification, shared by the desktop app and the IDE extension. It only decides what to
 * say; the host shows it, and only when the user isn't already looking at that chat (HostPlatform.notify).
 *
 * A main chat (never a Side Ask) notifies once when:
 * - it needs the user: a permission, a question card or a plan to approve (once per request);
 * - it's done: its work ended and it's idle again, with the queue sent and any switch to another agent retried;
 * - it failed: the last turn ended with an error, or a queued message or an agent switch couldn't go out.
 * A turn the user stopped says nothing.
 */
import type { CoreEvent } from '../core/index.js';

export type ChatNoticeKind = 'needsYou' | 'done' | 'failed';

export interface ChatNotice {
  chatId: string;
  kind: ChatNoticeKind;
  /** The chat's title. */
  title: string;
  /** One line on what happened. */
  body: string;
}

export interface NotifierOptions {
  /** Read for every event, so the setting needs no restart. */
  isEnabled(): boolean;
  /** The chat's title and kind, or undefined for a chat that's gone. */
  chatOf(chatId: string): { title: string; kind: 'chat' | 'side' } | undefined;
  notify(notice: ChatNotice): void;
}

/** What a chat did since it last went idle. */
interface ChatState {
  /** The last turn's end, until the chat goes idle. */
  end?: { ok: boolean; text: string; isStopped: boolean };
  /** A queued message or an agent switch that failed: said when the chat goes idle. */
  error?: string;
  /** The user pressed Stop: the turn that ends next is theirs, not a failure. */
  isStopping?: boolean;
  /** Requests already announced. */
  announced: Set<string>;
}

const MAX_BODY = 140;
const PLAN_APPROVAL_TOOL = 'ExitPlanMode';
const QUESTION_TOOL = 'AskUserQuestion';
/** Errors that mean the user's message didn't go out, though no turn failed. */
const FAILURE_WHERE = new Set(['queue', 'failover']);

/** The first line of a reply, without Markdown's marks, short enough for a notification. */
export function oneLine(text: string, max = MAX_BODY): string {
  const line = text.split('\n').map((l) => l.replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, '').replace(/[*`]+/g, '').trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** What a permission request asks, in a line. */
function askedFor(ev: Extract<CoreEvent, { type: 'permission.request' }>): string {
  if (ev.toolName === PLAN_APPROVAL_TOOL) return 'A plan is ready for your approval.';
  if (ev.toolName === QUESTION_TOOL) {
    const question = (ev.input as { questions?: { question?: unknown }[] } | null)?.questions?.[0]?.question;
    return typeof question === 'string' && question.trim() ? `Asks: ${oneLine(question)}` : 'Has a question for you.';
  }
  return ev.title ? oneLine(ev.title) : `Asks to use ${ev.toolName}.`;
}

export class ChatNotifier {
  private readonly chats = new Map<string, ChatState>();

  constructor(private readonly options: NotifierOptions) {}

  private state(chatId: string): ChatState {
    let s = this.chats.get(chatId);
    if (!s) this.chats.set(chatId, (s = { announced: new Set() }));
    return s;
  }

  /** The user pressed Stop on this chat. */
  userStopped(chatId: string) { this.state(chatId).isStopping = true; }

  onEvent(ev: CoreEvent) {
    switch (ev.type) {
      case 'permission.request': {
        const s = this.state(ev.chatId);
        if (s.announced.has(ev.requestId)) return;
        s.announced.add(ev.requestId);
        this.send(ev.chatId, 'needsYou', askedFor(ev));
        return;
      }
      case 'permission.resolved':
        this.chats.get(ev.chatId)?.announced.delete(ev.requestId);
        return;
      case 'turn.start': {
        const s = this.state(ev.chatId);
        delete s.end;
        // A queued message starting after Stop: Stop was for the turn before it.
        s.isStopping = false;
        return;
      }
      case 'turn.end': {
        const s = this.state(ev.chatId);
        s.end = { ok: ev.ok, text: ev.resultText, isStopped: !!s.isStopping };
        s.isStopping = false;
        return;
      }
      case 'agent.switched':
        // The turn that hit the limit runs again on the new agent: its failure isn't the outcome.
        if (ev.isRetrying) delete this.state(ev.chatId).end;
        return;
      case 'error':
        if (FAILURE_WHERE.has(ev.where)) this.state(ev.chatId).error = ev.message;
        return;
      case 'status':
        if (ev.state === 'closed') { this.chats.delete(ev.chatId); return; }
        if (ev.state === 'idle') this.wentIdle(ev.chatId);
        return;
    }
  }

  private wentIdle(chatId: string) {
    const s = this.chats.get(chatId);
    if (!s) return;
    const { end, error } = s;
    delete s.end;
    delete s.error;
    s.isStopping = false;
    if (error) return this.send(chatId, 'failed', oneLine(error));
    if (!end || end.isStopped) return;
    if (end.ok) this.send(chatId, 'done', oneLine(end.text) || 'Finished.');
    else this.send(chatId, 'failed', oneLine(end.text) || 'Stopped with an error.');
  }

  private send(chatId: string, kind: ChatNoticeKind, body: string) {
    if (!this.options.isEnabled()) return;
    const chat = this.options.chatOf(chatId);
    if (!chat || chat.kind !== 'chat') return;
    this.options.notify({ chatId, kind, title: chat.title, body });
  }
}
