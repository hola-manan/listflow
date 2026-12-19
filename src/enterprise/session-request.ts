/**
 * How a Weft agent session is described to the organization's policy:
 * the layer's agent id, its permission ladder level, and a repository id.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentStartOptions } from '../core/adapter.js';
import type { PermissionMode } from '../core/types.js';

export type PermissionLevel = 'read-only' | 'ask' | 'auto-edit' | 'full-auto';

/** Weft adapter id → the layer's agent id. */
const AGENT_IDS: Record<string, string> = { claude: 'claude-code', antigravity: 'antigravity' };

/** What each mode really lets the agent do in Weft's adapters (src/adapters). */
const LEVELS: Record<string, Record<PermissionMode, PermissionLevel>> = {
  claude: { plan: 'read-only', default: 'ask', acceptEdits: 'auto-edit', bypassPermissions: 'full-auto' },
  // agy can't ask live, so its "default" denies edits and commands up front.
  antigravity: { plan: 'read-only', default: 'read-only', acceptEdits: 'auto-edit', bypassPermissions: 'full-auto' },
};

/** Most permissive first: the order the picker falls back through. */
export const MODES_BY_REACH: PermissionMode[] = ['bypassPermissions', 'acceptEdits', 'default', 'plan'];

/** Agents whose Weft adapter applies AgentStartOptions.checkCommand (the Claude adapter's PreToolUse hook). */
const COMMAND_CHECKED_AGENTS = new Set(['claude-code']);

/**
 * The layer's guide: an agent that can't be asked before each command may not run at full-auto.
 * At lower levels Weft's agy can't run commands at all (src/adapters/antigravity.ts).
 */
export function uncheckedCommandsRefusal(session: Pick<SessionDescription, 'agent' | 'permissionMode'>): string | undefined {
  if (session.permissionMode !== 'full-auto' || COMMAND_CHECKED_AGENTS.has(session.agent)) return undefined;
  return `Weft can't check ${session.agent}'s commands before they run, so Full access isn't allowed for it.`;
}

export const layerAgentId = (adapterId: string) => AGENT_IDS[adapterId] ?? adapterId;

export function permissionLevel(adapterId: string, mode: PermissionMode, isReadOnly = false): PermissionLevel {
  if (isReadOnly) return 'read-only';
  return (LEVELS[adapterId] ?? LEVELS.claude)[mode];
}

export interface SessionDescription {
  agent: string;
  model?: string;
  /** A ladder level: the layer accepts these as they are, for any agent. */
  permissionMode: PermissionLevel;
  repo: string;
}

export function describeSession(adapterId: string, opts: Pick<AgentStartOptions, 'cwd' | 'model' | 'permissionMode' | 'readOnly'>): SessionDescription {
  return {
    agent: layerAgentId(adapterId),
    model: opts.model,
    permissionMode: permissionLevel(adapterId, opts.permissionMode, opts.readOnly),
    repo: repoId(opts.cwd),
  };
}

/** `host/owner/name` from the origin remote, or `local/<folder>` (the layer's format). Never includes credentials. */
export function repoId(cwd: string): string {
  const remote = originUrl(cwd);
  return (remote && normalizeRemote(remote)) ?? `local/${path.basename(path.resolve(cwd))}`;
}

export function normalizeRemote(url: string): string | undefined {
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(url); // git@github.com:acme/api.git
  let host: string;
  let repoPath: string;
  if (scp) [host, repoPath] = [scp[1], scp[2]];
  else {
    try {
      const u = new URL(url); // https://user:token@github.com/acme/api.git, ssh://git@host:22/acme/api
      [host, repoPath] = [u.hostname, u.pathname];
    } catch { return undefined; }
  }
  const clean = repoPath.replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return host && clean ? `${host.toLowerCase()}/${clean}` : undefined;
}

function originUrl(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const config = gitConfigIn(dir);
    if (config) {
      const text = fs.readFileSync(config, 'utf8');
      return /\[remote "origin"\][^[]*?^\s*url\s*=\s*(.+)$/m.exec(text)?.[1]?.trim();
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * The git config for the repository at `dir`, or undefined when `dir` isn't one. In a linked worktree or a submodule
 * `.git` is a file pointing at the real folder (a worktree's names the main one in `commondir`).
 */
function gitConfigIn(dir: string): string | undefined {
  const dotGit = path.join(dir, '.git');
  try {
    let gitDir = dotGit;
    if (fs.statSync(dotGit).isFile()) {
      const target = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1]?.trim();
      if (!target) return undefined;
      gitDir = path.resolve(dir, target);
      const common = path.join(gitDir, 'commondir');
      if (fs.existsSync(common)) gitDir = path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim());
    }
    const config = path.join(gitDir, 'config');
    return fs.existsSync(config) ? config : undefined;
  } catch { return undefined; }
}
