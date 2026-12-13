import type { AgentAdapter } from '../core/adapter.js';
import { claudeAdapter } from './claude.js';
import { antigravityAdapter, createAntigravityAdapter, isAgyInstalled } from './antigravity.js';

/**
 * Registered agents. Antigravity answers Side Ask when `agy` is installed;
 * without it, Side Ask forks the chat's own session. Add Codex/Cursor here later.
 */
export const adapters: AgentAdapter[] = [claudeAdapter, ...(isAgyInstalled() ? [antigravityAdapter] : [])];

export { claudeAdapter, antigravityAdapter, createAntigravityAdapter };
