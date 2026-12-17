/** Weft's git, inside VS Code: VS Code's own Source Control (the built-in git extension), not Weft's own clones. */
import * as vscode from 'vscode';
import type { HostPlatform } from '../../src/host/service.js';

/** The little of the built-in git extension's API (extensions/git/src/api/git.d.ts, version 1) that Weft reads. */
interface Repository {
  readonly rootUri: vscode.Uri;
  readonly state: {
    readonly HEAD: { readonly name?: string; readonly commit?: string } | undefined;
    readonly remotes: readonly { readonly name: string; readonly fetchUrl?: string; readonly pushUrl?: string }[];
    readonly onDidChange: vscode.Event<void>;
  };
}
interface GitApi {
  readonly repositories: Repository[];
  getRepository(uri: vscode.Uri): Repository | null;
  readonly onDidOpenRepository: vscode.Event<Repository>;
}
interface GitExtension { getAPI(version: 1): GitApi }

/** VS Code's git, once its extension has started; undefined while it starts, or when it's turned off. */
export function gitApi(): GitApi | undefined {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!ext?.isActive) return undefined;
  try { return ext.exports.getAPI(1); } catch { return undefined; }
}

export function createSourceControl(): NonNullable<HostPlatform['sourceControl']> {
  return {
    repoAt: (folder) => {
      const repo = gitApi()?.getRepository(vscode.Uri.file(folder));
      if (!repo) return null;
      const { remotes, HEAD } = repo.state;
      const remote = remotes.find((r) => r.name === 'origin') ?? remotes[0];
      // A detached HEAD shows as its short commit, as the status bar does.
      return { url: remote?.fetchUrl ?? remote?.pushUrl ?? null, branch: HEAD?.name ?? HEAD?.commit?.slice(0, 8) ?? null };
    },
    open: async () => {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
      if (!ext) {
        void vscode.window.showWarningMessage('VS Code\'s Git extension is turned off. Turn on "Git" in the Extensions view to use Source Control.');
        return;
      }
      if (!ext.isActive) await ext.activate();
      // A folder that's a repo: its Source Control view. None, or not a repo: VS Code's own Clone Repository.
      if (folder && gitApi()?.getRepository(folder)) await vscode.commands.executeCommand('workbench.view.scm');
      else await vscode.commands.executeCommand('git.clone');
    },
  };
}

/**
 * Calls `changed` whenever a repo opens or its branch or remotes change in VS Code, so the screen shows the branch
 * VS Code is on. Waits for the git extension if it hasn't started yet.
 */
export function watchSourceControl(changed: () => void): vscode.Disposable {
  const subs: vscode.Disposable[] = [];
  const seen = new WeakSet<Repository>();
  const watch = (repo: Repository) => {
    if (seen.has(repo)) return;
    seen.add(repo);
    let last = '';
    subs.push(repo.state.onDidChange(() => {
      const now = `${repo.state.HEAD?.name ?? repo.state.HEAD?.commit ?? ''} ${repo.state.remotes.map((r) => r.fetchUrl).join(' ')}`;
      if (now !== last) { last = now; changed(); }
    }));
  };
  const attach = (api: GitApi) => {
    api.repositories.forEach(watch);
    subs.push(api.onDidOpenRepository((repo) => { watch(repo); changed(); }));
  };
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (ext) {
    const ready = ext.isActive ? Promise.resolve() : Promise.resolve(ext.activate()).then(() => undefined);
    ready.then(() => { const api = gitApi(); if (api) attach(api); }, () => undefined);
  }
  return { dispose: () => { for (const s of subs.splice(0)) s.dispose(); } };
}
