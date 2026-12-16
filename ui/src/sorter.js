// What the UI shows about sorting. Who sorts which chat is decided in the core (src/categorize/sorter-choice.ts)
// and comes resolved in the app state (S.app.sorters); this only lists the model choices.

/** Settings value for "use the agent's own default model". Same as AGENT_DEFAULT_MODEL in sorter-choice.ts. */
export const AGENT_DEFAULT_MODEL = 'agent-default';

/**
 * The model options for sorting with `agent`, as { value, label }: its cheap models first (the first one is the
 * default, saved as ''), then its other models, then the agent's own default.
 */
export function sortModelChoices(agent) {
  const light = agent.lightModels ?? [];
  const others = (agent.models ?? []).filter((m) => !light.some((l) => l.id === m.id));
  const hasLight = light.length > 0;
  const models = [...light, ...others].map((m, i) => (i === 0 && hasLight
    ? { value: '', label: `${m.label} (default)` }
    : { value: m.id, label: m.note ? `${m.label} · ${m.note}` : m.label }));
  const ownDefault = { value: hasLight ? AGENT_DEFAULT_MODEL : '', label: `${agent.label}’s own default${hasLight ? '' : ' (default)'}` };
  return [...models, ownDefault];
}
