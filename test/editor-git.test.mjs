// The IDE's repo and branch on a connected folder (src/host/editor-git.ts): which remote host it names, and when the
// project is left as it was. Pure functions; no editor, network or API key.
import assert from 'node:assert/strict';
import { providerOf, withEditorGit } from '../dist/host/editor-git.js';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(`✓ ${name}`); } catch (e) { results.push(`✗ ${name}\n    ${e.stack?.split('\n').slice(0, 6).join('\n    ')}`); }
};

const folder = { path: '/work/api', name: 'api', source: 'folder' };
const repoAt = (repo) => ({ repoAt: () => repo });

check('providerOf: names GitHub, GitLab and Bitbucket remotes, HTTPS or SSH', () => {
  assert.equal(providerOf('https://github.com/acme/api.git'), 'github');
  assert.equal(providerOf('git@github.com:acme/api.git'), 'github');
  assert.equal(providerOf('https://GitLab.com/acme/api'), 'gitlab');
  assert.equal(providerOf('git@bitbucket.org:acme/api.git'), 'bitbucket');
});

check('providerOf: any other host is unknown, not guessed', () => {
  assert.equal(providerOf('https://git.example.com/acme/api.git'), undefined);
  assert.equal(providerOf('git@git.example.com:acme/api.git'), undefined);
  assert.equal(providerOf('https://example.com/github.com-mirror/api'), undefined);
});

check('withEditorGit: on a repo Weft cloned, the IDE\'s remote and branch replace what was saved', () => {
  const saved = { ...folder, source: 'git', git: { url: 'https://github.com/acme/old.git', provider: 'github', branch: 'main' } };
  const got = withEditorGit(saved, repoAt({ url: 'git@gitlab.com:acme/api.git', branch: 'feat/x' }));
  assert.deepEqual(got.git, { url: 'git@gitlab.com:acme/api.git', provider: 'gitlab', branch: 'feat/x' });
  assert.equal(got.name, 'api');
  assert.equal(saved.git.branch, 'main', 'the saved project is not changed');
});

check('withEditorGit: a repo with no remote has a null url and no provider', () => {
  const got = withEditorGit(folder, repoAt({ url: null, branch: 'main' }));
  assert.deepEqual(got.git, { url: null, branch: 'main' });
});

check('withEditorGit: a remote on another host has no provider', () => {
  const got = withEditorGit(folder, repoAt({ url: 'https://git.example.com/acme/api.git', branch: 'dev' }));
  assert.deepEqual(got.git, { url: 'https://git.example.com/acme/api.git', branch: 'dev' });
});

check('withEditorGit: no IDE git, no repo there, or no branch yet leaves the project as it was', () => {
  assert.equal(withEditorGit(folder, undefined), folder);
  assert.equal(withEditorGit(folder, repoAt(null)), folder);
  assert.equal(withEditorGit(folder, repoAt({ url: 'https://github.com/acme/api.git', branch: null })), folder);
});

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('✗')).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
