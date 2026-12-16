/**
 * Which agent and model sort a chat's replies.
 *
 * By default a chat's replies are sorted by the agent the chat runs on, with that agent's cheapest
 * good-enough model (AgentAdapter.lightModels, e.g. Haiku for Claude Code), so sorting needs nothing the
 * user doesn't already have and the turn goes only where it already went. The user can pick another
 * agent in Settings, and a model for each agent.
 */
import type { AgentAdapter } from '../core/index.js';

/** Settings value for "use the agent's own default model" (no model is passed). */
export const AGENT_DEFAULT_MODEL = 'agent-default';

/** The user's choice in Settings. Every part is optional. */
export interface SorterPreference {
  /** An adapter id: every chat is sorted by this agent. Left out: each chat by its own agent. */
  agent?: string;
  /** Per adapter id: the model it sorts with (a model id, or AGENT_DEFAULT_MODEL). Left out: its first light model. */
  models?: Record<string, string>;
}

export interface SorterChoice {
  adapter: AgentAdapter;
  /** Undefined: the agent's own default model. */
  model?: string;
  /** The model came from lightModels, not from the user: if the agent turns it down, the sort may retry without it. */
  isDefaultModel: boolean;
}

/**
 * `chatAgent`: the agent the chat runs on now (during a usage-limit switch, that's the agent it switched to,
 * so the sort doesn't hit the same limit). A preferred or chat agent that isn't installed falls back to the
 * chat's agent, then to the first one there is.
 */
export function chooseSorter(adapters: AgentAdapter[], chatAgent: string, preference: SorterPreference = {}): SorterChoice | undefined {
  const byId = (id?: string) => (id ? adapters.find((a) => a.id === id) : undefined);
  const adapter = byId(preference.agent) ?? byId(chatAgent) ?? adapters[0];
  if (!adapter) return undefined;
  const picked = preference.models?.[adapter.id]?.trim();
  if (picked === AGENT_DEFAULT_MODEL) return { adapter, model: undefined, isDefaultModel: false };
  if (picked) return { adapter, model: picked, isDefaultModel: false };
  return { adapter, model: adapter.lightModels?.[0]?.id, isDefaultModel: true };
}

/** A model id from settings.json goes to the agent's command line: no flags, no control characters. */
const isSafeModelId = (id: string) => !!id.trim() && !id.trim().startsWith('-') && !/[\u0000-\u001f\u007f]/.test(id);

/** Keeps only well-formed parts (settings.json may be edited by hand). */
export function sorterPreference(value: unknown): SorterPreference {
  if (!value || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  const models = v.models && typeof v.models === 'object'
    ? Object.fromEntries(Object.entries(v.models as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string' && isSafeModelId(e[1])))
    : {};
  return {
    ...(typeof v.agent === 'string' && v.agent ? { agent: v.agent } : {}),
    ...(Object.keys(models).length ? { models } : {}),
  };
}

/** What Settings can show: an agent picked to sort every chat counts only while it's installed (otherwise each chat's own sorts). */
export function installedPreference(adapters: AgentAdapter[], preference: SorterPreference): SorterPreference {
  const { agent, ...rest } = preference;
  return agent && adapters.some((a) => a.id === agent) ? preference : rest;
}

/**
 * Settings only lists installed agents, so a save never names one that's uninstalled now: what was picked for it (as
 * the sorting agent, or its model) is kept for when it's back.
 */
export function keepUninstalledPicks(adapters: AgentAdapter[], next: SorterPreference, before: SorterPreference): SorterPreference {
  const isInstalled = (id: string) => adapters.some((a) => a.id === id);
  const keptModels = Object.entries(before.models ?? {}).filter(([id]) => !isInstalled(id));
  const models = { ...Object.fromEntries(keptModels), ...next.models };
  const agent = next.agent ?? (before.agent && !isInstalled(before.agent) ? before.agent : undefined);
  return { ...(agent ? { agent } : {}), ...(Object.keys(models).length ? { models } : {}) };
}

/** Who sorts a chat's replies, as the UI says it: the agent, its vendor and the model. */
export interface SorterSummary { agent: string; label: string; vendor: string; model?: string; modelLabel?: string; isDefaultModel: boolean }

/** Per agent a chat can run on: who sorts its replies (undefined when no agent is installed). */
export function sortersByChatAgent(adapters: AgentAdapter[], preference: SorterPreference): Record<string, SorterSummary | undefined> {
  return Object.fromEntries(adapters.map((chatAgent) => {
    const choice = chooseSorter(adapters, chatAgent.id, preference);
    if (!choice) return [chatAgent.id, undefined];
    const { adapter, model, isDefaultModel } = choice;
    const modelInfo = model ? [...(adapter.lightModels ?? []), ...adapter.models()].find((m) => m.id === model) : undefined;
    return [chatAgent.id, { agent: adapter.id, label: adapter.label, vendor: adapter.vendor ?? adapter.label, model, modelLabel: modelInfo?.label ?? model, isDefaultModel }];
  }));
}
