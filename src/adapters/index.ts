import type { AgentAdapter } from '../core/adapter.js';
import { claudeAdapter } from './claude.js';
import { agyCommand, createAntigravityAdapter, isAgyInstalled } from './antigravity.js';

/** LISTFLOW_AGY_COMMAND points Listflow at another agy (the tests' fake, say); otherwise agy on PATH. */
const customAgy = (() => {
  try { return agyCommand(); } catch (e) { console.error(`${(e as Error).message} Using agy from PATH.`); return undefined; }
})();
const antigravityAdapter = createAntigravityAdapter(customAgy);

/**
 * Registered agents. Antigravity runs chats, answers Side Ask, sorts its own chats' replies and takes over when Claude
 * hits its usage limit, when `agy` is installed; without it, Side Ask forks the chat's own session.
 * Add Codex/Cursor here later.
 */
export const adapters: AgentAdapter[] = [claudeAdapter, ...(customAgy || isAgyInstalled() ? [antigravityAdapter] : [])];

export { claudeAdapter, antigravityAdapter, createAntigravityAdapter };
