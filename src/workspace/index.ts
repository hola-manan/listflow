/**
 * Workspace services for the UI: list and read files in a connected folder,
 * and clone Git repositories. Uses your own `git` and its credentials.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export interface FileEntry { path: string; size: number }

export const DEFAULT_IGNORE = ['.git', 'node_modules', 'dist', 'build', '.next', '.venv', '__pycache__', '.DS_Store'];

function toRegex(glob: string) {
  return new RegExp('^' + glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}

export function makeIgnore(patterns: string[]) {
  const pats = patterns.map((p) => p.trim()).filter(Boolean).map((p) => p.replace(/\/$/, ''));
  const seg = pats.filter((p) => !p.includes('/')).map(toRegex);
  const rooted = pats.filter((p) => p.includes('/')).map((p) => p.replace(/^\//, ''));
  return (rel: string) => {
    const parts = rel.split('/');
    return parts.some((s) => seg.some((r) => r.test(s))) || rooted.some((p) => rel === p || rel.startsWith(p + '/'));
  };
}

/** Walk a folder. Stops at `limit` files. */
export function listFiles(root: string, ignore: string[] = DEFAULT_IGNORE, limit = 5000) {
  const ignored = makeIgnore(ignore);
  const files: FileEntry[] = [];
  let ignoredCount = 0;
  let truncated = false;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= limit) { truncated = true; return; }
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ignored(rel)) { ignoredCount++; continue; }
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) {
        try { files.push({ path: rel, size: fs.statSync(abs).size }); } catch { /* vanished */ }
      }
    }
  };
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`Not a folder: ${root}`);
  walk(root);
  return { root, files, ignoredCount, truncated };
}

/** True when `rel` (from path.relative) stays inside its base: not ".." or "../x", but "..notes" is a fine name. */
export const staysInside = (rel: string) => rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);

/**
 * The real path of `rel` under `root`, or an error when it leads outside: by `..`, or through a link
 * (a repo can hold `notes.txt -> ~/.ssh/id_rsa`). Only a regular file comes back.
 */
export function insideFile(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  if (!staysInside(path.relative(path.resolve(root), abs))) throw new Error('File is outside the connected folder');
  const real = fs.realpathSync(abs);
  if (!staysInside(path.relative(fs.realpathSync(root), real))) throw new Error('File is outside the connected folder');
  const st = fs.statSync(real);
  if (st.isDirectory()) throw new Error(`${rel} is a folder, not a file`);
  if (!st.isFile()) throw new Error(`${rel} is not a regular file`);
  return real;
}

/** Read a text file inside `root`. Refuses paths outside it, binaries, and files over 2 MB. */
export function readFile(root: string, rel: string) {
  const abs = insideFile(root, rel);
  const st = fs.statSync(abs);
  if (st.size > 2 * 1024 * 1024) return { path: rel, size: st.size, text: null, reason: 'File is larger than 2 MB' };
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return { path: rel, size: st.size, text: null, reason: 'Binary file' };
  return { path: rel, size: st.size, text: buf.toString('utf8'), language: languageOf(rel) };
}

export function languageOf(p: string) {
  const ext = p.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', json: 'JSON', md: 'Markdown', markdown: 'Markdown',
    py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', rb: 'Ruby', php: 'PHP', cs: 'C#', c: 'C', h: 'C', cpp: 'C++', hpp: 'C++',
    css: 'CSS', scss: 'SCSS', html: 'HTML', vue: 'Vue', svelte: 'Svelte', sql: 'SQL', sh: 'Shell', bash: 'Shell', yml: 'YAML', yaml: 'YAML',
    toml: 'TOML', xml: 'XML', swift: 'Swift', dart: 'Dart',
  };
  return map[ext] ?? 'Plain text';
}

// ───────────── Git ─────────────

export type GitProvider = 'github' | 'gitlab' | 'bitbucket' | 'ssh';

/** "owner/repo" or a full URL -> clone URL. */
export function repoUrl(provider: GitProvider, input: string) {
  const s = input.trim();
  if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)/.test(s)) return s;
  const host = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org', ssh: 'github.com' }[provider];
  return provider === 'ssh' ? `git@${host}:${s.replace(/\.git$/, '')}.git` : `https://${host}/${s.replace(/\.git$/, '')}.git`;
}

/** A name that is safe as one folder name: never empty, "." or "..". */
const safeSegment = (s: string) => {
  const clean = s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return !clean || /^\.+$/.test(clean) ? 'repo' : clean;
};

export function repoName(url: string) {
  return safeSegment(url.replace(/\/+$/, '').split(/[/:\\]/).pop()!.replace(/\.git$/, ''));
}

/** The owner part of a remote ("octocat" in github.com/octocat/repo), or null. */
export function repoOwner(url: string) {
  const parts = remoteKey(url).split('/');
  return parts.length >= 3 ? safeSegment(parts[parts.length - 2]) : null;
}

/**
 * One spelling for one repository: "github.com/owner/repo" for HTTPS and SSH
 * remotes (with or without .git, a user name or a trailing slash), the folder
 * for local paths. Lower case, since hosts and GitHub paths ignore case.
 */
export function remoteKey(url: string) {
  let s = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^file:\/\/(.*)$/))) return path.resolve(m[1]);
  if (s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\')) return path.resolve(s);
  if ((m = s.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/i))) s = `${m[1]}/${m[2]}`;
  else if ((m = s.match(/^(?:[^@/]+@)?([^/:]+):(.*)$/))) s = `${m[1]}/${m[2]}`;
  return s.replace(/\/+/g, '/').toLowerCase();
}

/** True when two remotes point at the same repository. */
export const sameRepo = (a: string, b: string) => remoteKey(a) === remoteKey(b);

/**
 * Turn git's stderr into one sentence a person can act on. `url` and `branch`
 * name what was asked for.
 */
export function explainGitError(stderr: string, ctx: { url?: string; branch?: string } = {}) {
  const lines = stderr.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  const text = lines.join('\n');
  const where = ctx.url ? ` ${ctx.url}` : ' the repository';
  if (/could not read (Username|Password)|terminal prompts disabled|Authentication failed|Repository not found|Permission denied \(publickey\)|returned error: 40[134]|access denied|not authorized/i.test(text))
    return `Couldn't open${where}. It doesn't exist, or it's private and your git has no saved login for it. Check the address, or sign in with git (for example \`gh auth login\` or your credential manager) and try again.`;
  if (/Remote branch (\S+) not found|pathspec '([^']+)' did not match|couldn't find remote ref|invalid reference: /i.test(text))
    return `Branch "${ctx.branch ?? text.match(/Remote branch (\S+)|pathspec '([^']+)'/)?.slice(1).find(Boolean) ?? '?'}" doesn't exist in${where}.`;
  if (/Could not resolve host|unable to access .*(Could not resolve|Failed to connect|Connection refused|timed out)|CONNECT tunnel failed|Network is unreachable/i.test(text))
    return `Couldn't reach${where}. Check the address and your network connection.`;
  if (/does not appear to be a git repository|not found$|No such file or directory/i.test(text))
    return `${ctx.url ?? 'That address'} isn't a git repository. Check the address.`;
  if (/Host key verification failed/i.test(text))
    return `SSH doesn't trust the server for${where} yet. Connect to it once with ssh in a terminal to accept its key, then try again.`;
  const fatal = [...lines].reverse().find((l) => /^(fatal|error):/i.test(l));
  return (fatal ?? lines[lines.length - 1] ?? 'git failed').replace(/^(fatal|error):\s*/i, '');
}

export class GitError extends Error {
  constructor(message: string, readonly stderr = '', readonly cancelled = false) { super(message); }
}

interface GitOpts { cwd?: string; onLine?: (l: string) => void; signal?: AbortSignal; ctx?: { url?: string; branch?: string } }

function git(args: string[], o: GitOpts = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new GitError('Cancelled', '', true));
    const p = spawn('git', args, { cwd: o.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let out = '', err = '';
    const abort = () => p.kill('SIGTERM');
    o.signal?.addEventListener('abort', abort, { once: true });
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => {
      err += d;
      // Progress redraws its line with \r: pass on only the newest state.
      const last = String(d).split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).pop();
      if (last) o.onLine?.(last);
    });
    p.on('error', (e) => {
      o.signal?.removeEventListener('abort', abort);
      reject(new GitError(e.message.includes('ENOENT') ? 'git is not installed or not on PATH' : e.message));
    });
    p.on('close', (code) => {
      o.signal?.removeEventListener('abort', abort);
      if (o.signal?.aborted) return reject(new GitError('Cancelled', err, true));
      if (code === 0) resolve(out);
      else reject(new GitError(explainGitError(err || `git exited with ${code}`, o.ctx), err));
    });
  });
}

const ok = (args: string[], cwd: string) => git(args, { cwd }).then(() => true, () => false);

/** Remote branch names, the repository's default branch first. */
export async function listBranches(url: string) {
  // `--heads` would hide HEAD, and with it which branch is the default.
  const out = await git(['ls-remote', '--symref', url, 'HEAD', 'refs/heads/*'], { ctx: { url } });
  const head = out.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1];
  const branches = [...out.matchAll(/\trefs\/heads\/(\S+)$/gm)].map((m) => m[1]);
  return head && branches.includes(head) ? [head, ...branches.filter((b) => b !== head)] : branches;
}

/** The branch a folder is on; a tag or short commit when detached; works in a repo with no commits yet. */
async function currentRef(dir: string) {
  for (const args of [['symbolic-ref', '--short', '-q', 'HEAD'], ['describe', '--tags', '--exact-match'], ['rev-parse', '--short', 'HEAD']]) {
    try { const r = (await git(args, { cwd: dir })).trim(); if (r) return r; } catch { /* try the next */ }
  }
  return 'HEAD';
}

/** Check out submodules too. A submodule that can't be fetched leaves a warning, not a failed connect. */
async function updateSubmodules(dir: string, o: GitOpts) {
  if (!fs.existsSync(path.join(dir, '.gitmodules'))) return null;
  try {
    await git(['submodule', 'update', '--init', '--recursive', '--progress'], { ...o, cwd: dir });
    return null;
  } catch (e) {
    if ((e as GitError).cancelled) throw e;
    return `Some submodules couldn't be checked out: ${(e as Error).message}`;
  }
}

/**
 * Where a repository lives: an existing clone of it under <name> or
 * <owner>-<name>(-2, -3…), else the first of those folders that is free.
 */
async function findFolder(reposDir: string, url: string) {
  const name = repoName(url);
  const base = repoOwner(url) ? `${repoOwner(url)}-${name}` : name;
  const candidates = [name, ...(base !== name ? [base] : [])];
  for (let n = 2; n <= 50; n++) candidates.push(`${base}-${n}`);
  for (const c of candidates) {
    const dir = path.join(reposDir, c);
    if (!fs.existsSync(dir)) return { dir, existing: false };
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    const remote = await git(['remote', 'get-url', 'origin'], { cwd: dir }).then((r) => r.trim(), () => null);
    if (remote && sameRepo(remote, url)) return { dir, existing: true };
  }
  throw new GitError(`Too many folders named like ${name} in ${reposDir}`);
}

export interface CloneResult { path: string; branch: string; warning?: string }

/**
 * Bring an existing clone up to date: fetch, switch to `branch` if asked, and
 * fast-forward. Never throws away work: with uncommitted changes it only
 * switches nothing and says so; with local commits it doesn't move the branch.
 */
async function updateClone(dest: string, url: string, branch: string | undefined, o: GitOpts): Promise<CloneResult> {
  const ctx = { url, branch };
  await git(['fetch', '--prune', '--progress', 'origin'], { ...o, cwd: dest, ctx });
  const current = await currentRef(dest);
  const target = branch || current;
  const dirty = (await git(['status', '--porcelain', '--untracked-files=no'], { cwd: dest })).trim() !== '';
  const warnings: string[] = [];

  if (target !== current) {
    if (dirty) throw new GitError(`${dest} has uncommitted changes on ${current}. Commit or stash them, then connect ${target} again. Nothing was changed.`);
    const local = await ok(['show-ref', '--verify', '--quiet', `refs/heads/${target}`], dest);
    const remote = await ok(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${target}`], dest);
    const tag = !local && !remote && (await ok(['show-ref', '--verify', '--quiet', `refs/tags/${target}`], dest));
    if (!local && !remote && !tag) throw new GitError(`Branch "${target}" doesn't exist in ${url}.`);
    const args = local || tag ? ['checkout', target] : ['checkout', '-b', target, '--track', `origin/${target}`];
    await git(args, { ...o, cwd: dest, ctx });
  }

  const onBranch = await ok(['symbolic-ref', '-q', 'HEAD'], dest);
  const upstream = onBranch && (await ok(['rev-parse', '--verify', '--quiet', '@{u}'], dest));
  if (upstream) {
    if (dirty) warnings.push(`Kept your uncommitted changes in ${dest}, so it wasn't updated from the remote.`);
    else {
      const behind = Number((await git(['rev-list', '--count', 'HEAD..@{u}'], { cwd: dest })).trim());
      const ahead = Number((await git(['rev-list', '--count', '@{u}..HEAD'], { cwd: dest })).trim());
      if (behind > 0 && ahead > 0) warnings.push(`${target} has local commits that aren't on the remote, so it wasn't updated. Nothing was changed.`);
      else if (behind > 0) await git(['merge', '--ff-only', '@{u}'], { ...o, cwd: dest, ctx });
    }
  }
  if (!dirty) { const w = await updateSubmodules(dest, o); if (w) warnings.push(w); }
  return { path: dest, branch: await currentRef(dest), ...(warnings.length ? { warning: warnings.join(' ') } : {}) };
}

/**
 * Clone into <reposDir>/<name>, or update an existing clone of the same
 * repository. Another repository with the same name goes into
 * <reposDir>/<owner>-<name>. Pass `signal` to cancel: a cancelled new clone
 * leaves no folder behind.
 */
export async function cloneRepo(opts: { url: string; branch?: string; reposDir?: string; onProgress?: (l: string) => void; signal?: AbortSignal }): Promise<CloneResult> {
  const reposDir = opts.reposDir ?? path.join(os.homedir(), 'Weft', 'repos');
  fs.mkdirSync(reposDir, { recursive: true });
  const o: GitOpts = { onLine: opts.onProgress, signal: opts.signal };
  const { dir: dest, existing } = await findFolder(reposDir, opts.url);
  if (existing) return updateClone(dest, opts.url, opts.branch, o);

  try {
    await git(['clone', '--progress', ...(opts.branch ? ['--branch', opts.branch] : []), '--', opts.url, dest], { ...o, ctx: { url: opts.url, branch: opts.branch } });
    const warning = await updateSubmodules(dest, o);
    return { path: dest, branch: await currentRef(dest), ...(warning ? { warning } : {}) };
  } catch (e) {
    // The folder didn't exist before: whatever is there now is this clone's.
    fs.rmSync(dest, { recursive: true, force: true });
    throw e;
  }
}

/** Current branch of a local folder, or null if it's not a git repo. */
export async function currentBranch(folder: string) {
  try { return (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: folder })).trim(); } catch { return null; }
}
