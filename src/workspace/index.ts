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

/** Read a text file inside `root`. Refuses paths outside it, binaries, and files over 2 MB. */
export function readFile(root: string, rel: string) {
  const abs = path.resolve(root, rel);
  const relCheck = path.relative(path.resolve(root), abs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error('File is outside the connected folder');
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error(`${rel} is a folder, not a file`);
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
  if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/|\/)/.test(s)) return s;
  const host = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org', ssh: 'github.com' }[provider];
  return provider === 'ssh' ? `git@${host}:${s.replace(/\.git$/, '')}.git` : `https://${host}/${s.replace(/\.git$/, '')}.git`;
}

export function repoName(url: string) {
  return url.replace(/\/$/, '').split(/[/:]/).pop()!.replace(/\.git$/, '') || 'repo';
}

function git(args: string[], cwd?: string, onLine?: (l: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => { err += d; onLine?.(String(d).trim()); });
    p.on('error', (e) => reject(new Error(e.message.includes('ENOENT') ? 'git is not installed or not on PATH' : e.message)));
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').pop() || `git exited with ${code}`))));
  });
}

/** Remote branch names (default branch first). */
export async function listBranches(url: string) {
  const out = await git(['ls-remote', '--symref', '--heads', url]);
  const head = out.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1];
  const branches = [...out.matchAll(/refs\/heads\/(\S+)$/gm)].map((m) => m[1]);
  return head ? [head, ...branches.filter((b) => b !== head)] : branches;
}

/**
 * Clone into <reposDir>/<name>, or reuse an existing clone of the same remote
 * (fetch + checkout the branch). Returns the local folder.
 */
export async function cloneRepo(opts: { url: string; branch?: string; reposDir?: string; onProgress?: (l: string) => void }) {
  const reposDir = opts.reposDir ?? path.join(os.homedir(), 'Listflow', 'repos');
  fs.mkdirSync(reposDir, { recursive: true });
  const dest = path.join(reposDir, repoName(opts.url));
  if (fs.existsSync(path.join(dest, '.git'))) {
    const remote = (await git(['remote', 'get-url', 'origin'], dest)).trim();
    if (remote !== opts.url) throw new Error(`${dest} already holds a different repository (${remote})`);
    await git(['fetch', '--progress', 'origin'], dest, opts.onProgress);
    if (opts.branch) await git(['checkout', opts.branch], dest, opts.onProgress);
  } else {
    await git(['clone', '--progress', ...(opts.branch ? ['--branch', opts.branch] : []), opts.url, dest], undefined, opts.onProgress);
  }
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], dest)).trim();
  return { path: dest, branch };
}

/** Current branch of a local folder, or null if it's not a git repo. */
export async function currentBranch(folder: string) {
  try { return (await git(['rev-parse', '--abbrev-ref', 'HEAD'], folder)).trim(); } catch { return null; }
}
