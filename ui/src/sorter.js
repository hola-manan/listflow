// Which agent sorts a chat's replies, as Settings say (src/categorize/sorter-choice.ts decides it for real;
// this is for what the UI tells the user). Default: the chat's own agent.
import { S } from './state.js';

/** Settings value for "use the agent's own default model". Same as AGENT_DEFAULT_MODEL in sorter-choice.ts. */
export const AGENT_DEFAULT_MODEL = 'agent-default';
/** Whose servers a turn goes to when that agent sorts it. */
export const AGENT_VENDORS = { claude: 'Anthropic', antigravity: 'Google' };

/** The agent that sorts a chat on `chatAgentId` (an installed one), or undefined when none is installed. */
export function sortingAgentFor(chatAgentId) {
  const agents = S.app.agents ?? [];
  const byId = (id) => (id ? agents.find((a) => a.id === id) : undefined);
  return byId(S.app.settings?.sortWith?.agent) ?? byId(chatAgentId) ?? agents[0];
}

/** The model choices for sorting with `agent`: its cheap models first (the first is the default), then its others. */
export function sortModelChoices(agent) {
  const light = agent.lightModels ?? [];
  const others = (agent.models ?? []).filter((m) => !light.some((l) => l.id === m.id));
  return [...light, ...others];
}
