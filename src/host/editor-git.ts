/**
 * The repo and branch of the connected project's folder as the IDE's own git shows them (VS Code's Source Control; see
 * HostPlatform.sourceControl). Read each time the project is asked for, so a branch switched in the IDE shows at once.
 */
import type { GitProvider } from '../workspace/index.js';

export interface ProjectGit {
  /** The remote (origin first); null when the repo has none. */
  url: string | null;
  /**
   * Which host the remote is on. Read from the IDE's git, it's left out unless the remote is on GitHub, GitLab or
   * Bitbucket; a repo Weft cloned itself keeps the one chosen in the Connect Git dialog.
   */
  provider?: GitProvider;
  branch: string;
}

export interface EditorSourceControl {
  /** The repo at `folder` as the IDE's git sees it: its remote (origin first) and branch; null when it isn't one. */
  repoAt(folder: string): { url: string | null; branch: string | null } | null;
}

/** Which provider a remote is on, as Connect Git names them; undefined for any other host. */
export function providerOf(url: string): GitProvider | undefined {
  if (/github\.com[:/]/i.test(url)) return 'github';
  if (/gitlab\.com[:/]/i.test(url)) return 'gitlab';
  if (/bitbucket\.org[:/]/i.test(url)) return 'bitbucket';
  return undefined;
}

/**
 * The project with the IDE's repo and branch for its folder, when the IDE's git has one there. Otherwise (no IDE git,
 * not a repo, or git still looking) it's left as it was, with any repo Weft cloned itself.
 */
export function withEditorGit<P extends { path: string; git?: ProjectGit }>(project: P, sourceControl: EditorSourceControl | undefined): P {
  const repo = sourceControl?.repoAt(project.path);
  if (!repo?.branch) return project;
  const provider = repo.url ? providerOf(repo.url) : undefined;
  return { ...project, git: { url: repo.url, ...(provider ? { provider } : {}), branch: repo.branch } };
}
