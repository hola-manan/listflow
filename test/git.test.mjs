// Tests for Connect Git (src/workspace/index.ts): branch lists, cloning,
// reconnecting, cancelling and error messages. Uses throwaway local
// repositories, so it needs git but no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listBranches, cloneRepo, repoUrl, repoName, repoOwner, remoteKey, sameRepo, explainGitError } from '../dist/workspace/index.js';

// Keep the person's git config out of it, allow file:// submodules, and sign commits as a test user.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-git-'));
const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let n = 0;

/** A bare "remote" plus a work folder to push from. Default branch `main`. */
function makeRemote(name, { branches = [], empty = false } = {}) {
  const root = path.join(tmp, `remote-${++n}`);
  const bare = path.join(root, `${name}.git`);
  fs.mkdirSync(root, { recursive: true });
  g(root, 'init', '-q', '--bare', '-b', 'main', bare);
  const work = path.join(root, 'work');
  g(root, 'init', '-q', '-b', 'main', work);
  g(work, 'remote', 'add', 'origin', bare);
  const commit = (file, text, msg = text) => { fs.writeFileSync(path.join(work, file), text); g(work, 'add', file); g(work, 'commit', '-q', '-m', msg); };
  const push = (...refs) => g(work, 'push', '-q', 'origin', ...refs);
  if (!empty) {
    commit('a.txt', 'one');
    push('main');
    for (const b of branches) { g(work, 'checkout', '-q', '-b', b, 'main'); commit(`${b.replace(/\//g, '_')}.txt`, b); push(b); }
    g(work, 'checkout', '-q', 'main');
  }
  return { url: `file://${bare}`, bare, work, commit, push };
}

const reposDir = () => path.join(tmp, `repos-${++n}`);
const head = (dir, ref = 'HEAD') => g(dir, 'rev-parse', ref);

const tests = {
  'urls: a slug becomes a clone URL for each provider, full URLs are kept'() {
    assert.equal(repoUrl('github', 'octocat/Hello-World'), 'https://github.com/octocat/Hello-World.git');
    assert.equal(repoUrl('gitlab', 'a/b.git'), 'https://gitlab.com/a/b.git');
    assert.equal(repoUrl('bitbucket', ' a/b '), 'https://bitbucket.org/a/b.git');
    assert.equal(repoUrl('ssh', 'a/b'), 'git@github.com:a/b.git');
    assert.equal(repoUrl('github', 'https://example.com/x/y'), 'https://example.com/x/y');
  },
  'urls: folder names are safe, and the owner is known'() {
    assert.equal(repoName('https://github.com/octocat/Hello-World.git'), 'Hello-World');
    assert.equal(repoName('git@github.com:o/r.git'), 'r');
    assert.equal(repoName('https://github.com/x/..'), 'repo');
    assert.equal(repoName('https://github.com/x/a b'), 'a-b');
    assert.equal(repoOwner('git@github.com:octocat/r.git'), 'octocat');
    assert.equal(repoOwner('https://github.com/octocat/r'), 'octocat');
  },
  'urls: the same repository spelled differently is the same repository'() {
    const key = 'github.com/octocat/hello-world';
    for (const u of ['https://github.com/octocat/Hello-World.git', 'https://github.com/octocat/Hello-World', 'https://github.com/octocat/Hello-World/',
      'git@github.com:octocat/Hello-World.git', 'ssh://git@github.com/octocat/Hello-World.git', 'https://me@github.com/octocat/Hello-World.git']) assert.equal(remoteKey(u), key, u);
    assert.ok(sameRepo('file:///tmp/x/r.git', '/tmp/x/r.git'));
    assert.ok(!sameRepo('https://github.com/a/r.git', 'https://github.com/b/r.git'));
  },
  async 'branches: the default branch comes first, even when it is not first by name'() {
    const r = makeRemote('repo', { branches: ['alpha', 'feature/x', 'zeta'] });
    const b = await listBranches(r.url);
    assert.equal(b[0], 'main');
    assert.deepEqual([...b].sort(), ['alpha', 'feature/x', 'main', 'zeta']);
  },
  async 'branches: an empty repository has none'() {
    assert.deepEqual(await listBranches(makeRemote('empty', { empty: true }).url), []);
  },
  async 'clone: the default branch, or the one asked for (with a slash in its name)'() {
    const r = makeRemote('repo', { branches: ['feature/x'] });
    const dir = reposDir();
    const a = await cloneRepo({ url: r.url, reposDir: dir });
    assert.deepEqual(a, { path: path.join(dir, 'repo'), branch: 'main' });
    const dir2 = reposDir();
    const b = await cloneRepo({ url: r.url, branch: 'feature/x', reposDir: dir2 });
    assert.equal(b.branch, 'feature/x');
    assert.ok(fs.existsSync(path.join(b.path, 'feature_x.txt')));
  },
  async 'clone: progress arrives one line at a time, without carriage returns'() {
    const r = makeRemote('repo');
    const lines = [];
    await cloneRepo({ url: r.url, reposDir: reposDir(), onProgress: (l) => lines.push(l) });
    assert.ok(lines.length > 0);
    assert.ok(lines.every((l) => !/[\r\n]/.test(l) && l.trim() === l && l));
  },
  async 'reconnect: brings the branch up to date with the remote'() {
    const r = makeRemote('repo');
    const dir = reposDir();
    const first = await cloneRepo({ url: r.url, reposDir: dir });
    r.commit('a.txt', 'two'); r.push('main');
    const again = await cloneRepo({ url: r.url, reposDir: dir });
    assert.equal(again.path, first.path);
    assert.equal(again.warning, undefined);
    assert.equal(head(again.path), head(r.work));
    r.commit('a.txt', 'three'); r.push('main');
    await cloneRepo({ url: r.url, branch: 'main', reposDir: dir });
    assert.equal(head(again.path), head(r.work));
  },
  async 'reconnect: switches to a branch that only exists on the remote, and to an older local branch with its new commits'() {
    const r = makeRemote('repo');
    const dir = reposDir();
    const { path: p } = await cloneRepo({ url: r.url, reposDir: dir });
    g(r.work, 'checkout', '-q', '-b', 'later'); r.commit('later.txt', 'later'); r.push('later'); g(r.work, 'checkout', '-q', 'main');
    assert.equal((await cloneRepo({ url: r.url, branch: 'later', reposDir: dir })).branch, 'later');
    assert.equal(head(p), head(r.work, 'later'));
    r.commit('a.txt', 'main moved'); r.push('main');
    assert.equal((await cloneRepo({ url: r.url, branch: 'main', reposDir: dir })).branch, 'main');
    assert.equal(head(p), head(r.work, 'main'), 'local main was behind and is now up to date');
  },
  async 'reconnect: uncommitted changes are kept; the same branch is left as it is, with a warning'() {
    const r = makeRemote('repo');
    const dir = reposDir();
    const { path: p } = await cloneRepo({ url: r.url, reposDir: dir });
    const before = head(p);
    fs.writeFileSync(path.join(p, 'a.txt'), 'my edit');
    r.commit('b.txt', 'remote moved'); r.push('main');
    const res = await cloneRepo({ url: r.url, reposDir: dir });
    assert.match(res.warning, /uncommitted changes/);
    assert.equal(head(p), before);
    assert.equal(fs.readFileSync(path.join(p, 'a.txt'), 'utf8'), 'my edit');
  },
  async 'reconnect: uncommitted changes block switching branch, and nothing changes'() {
    const r = makeRemote('repo', { branches: ['other'] });
    const dir = reposDir();
    const { path: p } = await cloneRepo({ url: r.url, reposDir: dir });
    fs.writeFileSync(path.join(p, 'a.txt'), 'my edit');
    await assert.rejects(cloneRepo({ url: r.url, branch: 'other', reposDir: dir }), /uncommitted changes on main.*Nothing was changed/);
    assert.equal(g(p, 'branch', '--show-current'), 'main');
    assert.equal(fs.readFileSync(path.join(p, 'a.txt'), 'utf8'), 'my edit');
  },
  async 'reconnect: local commits that are not on the remote are never moved'() {
    const r = makeRemote('repo');
    const dir = reposDir();
    const { path: p } = await cloneRepo({ url: r.url, reposDir: dir });
    fs.writeFileSync(path.join(p, 'mine.txt'), 'mine'); g(p, 'add', 'mine.txt'); g(p, 'commit', '-q', '-m', 'mine');
    const mine = head(p);
    // Only ahead: nothing to do, no warning.
    assert.equal((await cloneRepo({ url: r.url, reposDir: dir })).warning, undefined);
    r.commit('b.txt', 'theirs'); r.push('main');
    const res = await cloneRepo({ url: r.url, reposDir: dir });
    assert.match(res.warning, /local commits/);
    assert.equal(head(p), mine);
  },
  async 'missing branch: a clear message, and no folder left behind'() {
    const r = makeRemote('repo');
    const dir = reposDir();
    await assert.rejects(cloneRepo({ url: r.url, branch: 'nope', reposDir: dir }), (e) => e.message === `Branch "nope" doesn't exist in ${r.url}.`);
    assert.deepEqual(fs.readdirSync(dir), []);
    await cloneRepo({ url: r.url, reposDir: dir });
    await assert.rejects(cloneRepo({ url: r.url, branch: 'nope', reposDir: dir }), /Branch "nope" doesn't exist/);
  },
  async 'not a repository: a clear message, and no folder left behind'() {
    const dir = reposDir();
    const url = `file://${path.join(tmp, 'nothing-here.git')}`;
    await assert.rejects(cloneRepo({ url, reposDir: dir }), (e) => e.message === `${url} isn't a git repository. Check the address.`);
    await assert.rejects(listBranches(url), /isn't a git repository/);
    assert.deepEqual(fs.readdirSync(dir), []);
  },
  async 'same name, different repository: a second folder named after the owner; each reconnect finds its own'() {
    const dir = reposDir();
    const a = makeRemote('tool'); const b = makeRemote('tool');
    // Two owners: put each bare repo under an owner folder so the URLs read owner/tool.
    const ownerA = path.join(tmp, 'alice'); const ownerB = path.join(tmp, 'bob');
    fs.mkdirSync(ownerA); fs.mkdirSync(ownerB);
    fs.renameSync(a.bare, path.join(ownerA, 'tool.git')); fs.renameSync(b.bare, path.join(ownerB, 'tool.git'));
    const urlA = `file://${ownerA}/tool.git`, urlB = `file://${ownerB}/tool.git`;
    const ra = await cloneRepo({ url: urlA, reposDir: dir });
    const rb = await cloneRepo({ url: urlB, reposDir: dir });
    assert.equal(ra.path, path.join(dir, 'tool'));
    assert.equal(rb.path, path.join(dir, 'bob-tool'));
    assert.equal((await cloneRepo({ url: urlB, reposDir: dir })).path, rb.path);
    assert.equal((await cloneRepo({ url: `${ownerA}/tool`, reposDir: dir })).path, ra.path, 'same repo without file:// or .git');
  },
  async 'a folder that is not a clone is left alone'() {
    const r = makeRemote('repo');
    const dir = reposDir();
    fs.mkdirSync(path.join(dir, 'repo'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'repo', 'notes.txt'), 'keep me');
    const res = await cloneRepo({ url: r.url, reposDir: dir });
    assert.notEqual(res.path, path.join(dir, 'repo'));
    assert.equal(fs.readFileSync(path.join(dir, 'repo', 'notes.txt'), 'utf8'), 'keep me');
  },
  async 'empty repository: connects on its unborn branch'() {
    const r = makeRemote('empty', { empty: true });
    const res = await cloneRepo({ url: r.url, reposDir: reposDir() });
    assert.equal(res.branch, 'main');
    assert.ok(fs.existsSync(path.join(res.path, '.git')));
  },
  async 'a tag asked for as the branch is named as the tag'() {
    const r = makeRemote('repo');
    g(r.work, 'tag', 'v1'); r.push('v1');
    assert.equal((await cloneRepo({ url: r.url, branch: 'v1', reposDir: reposDir() })).branch, 'v1');
  },
  async 'submodules are checked out on clone and on reconnect'() {
    const lib = makeRemote('lib');
    const app = makeRemote('app');
    g(app.work, 'submodule', '-q', 'add', lib.url, 'lib'); g(app.work, 'commit', '-q', '-m', 'add lib'); app.push('main');
    const dir = reposDir();
    const res = await cloneRepo({ url: app.url, reposDir: dir });
    assert.equal(res.warning, undefined);
    assert.equal(fs.readFileSync(path.join(res.path, 'lib', 'a.txt'), 'utf8'), 'one');
    // Upstream moves the submodule; reconnecting follows it.
    lib.commit('a.txt', 'two'); lib.push('main');
    g(path.join(app.work, 'lib'), 'pull', '-q', 'origin', 'main'); g(app.work, 'commit', '-q', '-am', 'bump lib'); app.push('main');
    await cloneRepo({ url: app.url, reposDir: dir });
    assert.equal(fs.readFileSync(path.join(res.path, 'lib', 'a.txt'), 'utf8'), 'two');
  },
  async 'a submodule that cannot be fetched is a warning, not a failed connect'() {
    const app = makeRemote('app');
    const lib = makeRemote('gone');
    g(app.work, 'submodule', '-q', 'add', lib.url, 'lib'); g(app.work, 'commit', '-q', '-m', 'add lib'); app.push('main');
    fs.rmSync(lib.bare, { recursive: true });
    const res = await cloneRepo({ url: app.url, reposDir: reposDir() });
    assert.equal(res.branch, 'main');
    assert.match(res.warning, /submodules couldn't be checked out/);
  },
  async 'cancel: before the clone starts, and while it runs; no folder is left behind'() {
    const r = makeRemote('big');
    // Enough incompressible data that the clone is still running when it's cancelled.
    fs.writeFileSync(path.join(r.work, 'blob.bin'), Buffer.from(Array.from({ length: 40 * 1024 * 1024 / 4 }, () => Math.random() * 2 ** 32 >>> 0).flatMap((x) => [x & 255, x >> 8 & 255, x >> 16 & 255, x >>> 24])));
    g(r.work, 'add', 'blob.bin'); g(r.work, 'commit', '-q', '-m', 'big'); r.push('main');
    const dir = reposDir();
    const pre = new AbortController(); pre.abort();
    await assert.rejects(cloneRepo({ url: r.url, reposDir: dir, signal: pre.signal }), (e) => e.cancelled === true);
    const ctrl = new AbortController();
    const started = Date.now();
    await assert.rejects(cloneRepo({ url: r.url, reposDir: dir, signal: ctrl.signal, onProgress: () => ctrl.abort() }), (e) => e.cancelled === true && e.message === 'Cancelled');
    assert.ok(Date.now() - started < 30_000);
    assert.deepEqual(fs.readdirSync(dir), []);
  },
  'errors: private or missing repositories, network trouble and SSH keys read plainly'() {
    const url = 'https://github.com/o/private.git';
    for (const stderr of ["Cloning into 'x'...\nfatal: could not read Username for 'https://github.com': terminal prompts disabled",
      'remote: Repository not found.\nfatal: repository \'https://github.com/o/private.git/\' not found',
      'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.'])
      assert.match(explainGitError(stderr, { url }), /^Couldn't open https:\/\/github\.com\/o\/private\.git\. It doesn't exist, or it's private/);
    assert.match(explainGitError("fatal: unable to access 'https://nope.invalid/x.git/': Could not resolve host: nope.invalid", { url: 'https://nope.invalid/x.git' }), /^Couldn't reach .*network/);
    assert.match(explainGitError('Host key verification failed.\nfatal: Could not read from remote repository.'), /accept its key/);
    assert.equal(explainGitError('Receiving objects: 10%\rReceiving objects: 100%\nerror: Your local changes would be overwritten by checkout:\n\ta.txt\nAborting'), 'Your local changes would be overwritten by checkout:');
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack?.split('\n').slice(0, 4).join('\n    ')}`); }
}
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log(`\nAll ${Object.keys(tests).length} Connect Git tests passed`);
