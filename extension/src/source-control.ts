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
  readonly onDidCloseRepository: vscode.Event<Repository>;
}
interface GitExtension { getAPI(version: 1): GitApi }

const GIT_EXTENSION_ID = 'vscode.git';

/** VS Code's git, once its extension has started; undefined while it starts, or when it's turned off. */
export function gitApi(): GitApi | undefined {
  const ext = vscode.extensions.getExtension<GitExtension>(GIT_EXTENSION_ID);
  if (!ext?.isActive) return undefined;
  try { return ext.exports.getAPI(1); } catch { return undefined; }
}

/** A repo's remote URL (origin first): the one `repoAt` reports and `watchSourceControl` follows. */
function remoteUrl(repo: Repository): string | null {
  const remote = repo.state.remotes.find((r) => r.name === 'origin') ?? repo.state.remotes[0];
  return remote?.fetchUrl ?? remote?.pushUrl ?? null;
}

/** The branch, or a detached HEAD's short commit, as the status bar shows it. */
const branchOf = (repo: Repository) => repo.state.HEAD?.name ?? repo.state.HEAD?.commit?.slice(0, 8) ?? null;

export function createSourceControl(): NonNullable<HostPlatform['sourceControl']> {
  return {
    repoAt: (folder) => {
      const repo = gitApi()?.getRepository(vscode.Uri.file(folder));
      return repo ? { url: remoteUrl(repo), branch: branchOf(repo) } : null;
    },
    open: async () => {
      if (!vscode.extensions.getExtension(GIT_EXTENSION_ID)) {
        void vscode.window.showWarningMessage('VS Code\'s Git extension is turned off. Turn on "Git" in the Extensions view to use Source Control.');
        return;
      }
      // Source Control shows the folder's repo; without one, it offers VS Code's own Clone Repository and Initialize
      // Repository (and opening a parent folder's repo). Deciding here instead would guess wrong while git is still
      // looking for repos after the window opens.
      await vscode.commands.executeCommand('workbench.view.scm');
    },
  };
}

/**
 * Calls `changed` whenever a repo opens or closes, or its branch or remotes change, in VS Code, so the screen shows the
 * branch VS Code is on. Waits for the git extension if it hasn't started yet.
 */
export function watchSourceControl(changed: () => void): vscode.Disposable {
  const subs: vscode.Disposable[] = [];
  const perRepo = new Map<Repository, vscode.Disposable>();
  let isDisposed = false;
  const keyOf = (repo: Repository) => `${branchOf(repo) ?? ''} ${remoteUrl(repo) ?? ''}`;
  const watch = (repo: Repository) => {
    if (perRepo.has(repo)) return;
    let last = keyOf(repo);
    perRepo.set(repo, repo.state.onDidChange(() => {
      const now = keyOf(repo);
      if (now !== last) { last = now; changed(); }
    }));
  };
  const attach = (api: GitApi) => {
    api.repositories.forEach(watch);
    subs.push(
      api.onDidOpenRepository((repo) => { watch(repo); changed(); }),
      api.onDidCloseRepository((repo) => { perRepo.get(repo)?.dispose(); perRepo.delete(repo); changed(); }),
    );
    // A screen may have asked before git found the repos: it asks again.
    changed();
  };
  const ext = vscode.extensions.getExtension<GitExtension>(GIT_EXTENSION_ID);
  if (ext) {
    Promise.resolve(ext.isActive ? undefined : ext.activate()).then(() => {
      if (isDisposed) return;
      const api = gitApi();
      if (api) attach(api);
    }, (e) => console.warn(`Weft: VS Code's git extension didn't start, so the branch isn't followed: ${e instanceof Error ? e.message : String(e)}`));
  }
  return {
    dispose: () => {
      isDisposed = true;
      for (const s of [...subs.splice(0), ...perRepo.values()]) s.dispose();
      perRepo.clear();
    },
  };
}
