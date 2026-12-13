// Unit tests for the connected folder's path rules (ui/src/files.js): the
// sidebar's folder tree and links between Markdown files.
import assert from 'node:assert/strict';
import { buildFileTree, resolveLink, isMarkdownPath, treeKeyOf } from '../ui/src/files.js';

const names = (nodes) => nodes.map((n) => (n.kind === 'dir' ? `${n.name}/` : n.name));

const tests = {
  'tree: folders first, then files, each by name (case and numbers read naturally)'() {
    const tree = buildFileTree([
      { path: 'README.md', size: 1 }, { path: 'src/b.ts', size: 2 }, { path: 'src/A.ts', size: 3 },
      { path: 'src/lib/x10.ts', size: 4 }, { path: 'src/lib/x9.ts', size: 5 }, { path: 'docs/spec.md', size: 6 }, { path: '.gitignore', size: 7 },
    ]);
    assert.deepEqual(names(tree), ['docs/', 'src/', '.gitignore', 'README.md']);
    const src = tree.find((n) => n.name === 'src');
    assert.equal(src.path, 'src');
    assert.deepEqual(names(src.children), ['lib/', 'A.ts', 'b.ts']);
    const lib = src.children[0];
    assert.equal(lib.path, 'src/lib');
    assert.deepEqual(names(lib.children), ['x9.ts', 'x10.ts']);
    assert.deepEqual(lib.children[0], { kind: 'file', name: 'x9.ts', path: 'src/lib/x9.ts', size: 5 });
  },
  'tree: an empty list is an empty tree'() {
    assert.deepEqual(buildFileTree([]), []);
  },
  'links: relative to the linking file, or to the folder with a leading slash'() {
    const file = (path) => ({ path, isFolder: false });
    assert.deepEqual(resolveLink('docs/guide.md', 'spec.md'), file('docs/spec.md'));
    assert.deepEqual(resolveLink('docs/guide.md', './img/a.png'), file('docs/img/a.png'));
    assert.deepEqual(resolveLink('docs/guide.md', '../README.md'), file('README.md'));
    assert.deepEqual(resolveLink('docs/guide.md', '/src/main.ts'), file('src/main.ts'));
    assert.deepEqual(resolveLink('README.md', 'docs/spec.md#filtering'), file('docs/spec.md'));
    assert.deepEqual(resolveLink('README.md', 'my%20notes.md?raw=1'), file('my notes.md'));
  },
  'links: a trailing slash means a folder'() {
    assert.deepEqual(resolveLink('README.md', 'src/'), { path: 'src', isFolder: true });
    assert.deepEqual(resolveLink('docs/guide.md', '../src/lib/'), { path: 'src/lib', isFolder: true });
  },
  'links: web, mail and protocol-relative links, same-page anchors, and links above the folder are not files here'() {
    for (const href of ['https://example.com/a.md', 'mailto:a@b.c', 'vscode://file/x', '//cdn.example.com/x.png', '#usage', '', '?x=1', '../other-repo/README.md', 'docs/../../x.md', '/', '.']) {
      assert.equal(resolveLink('README.md', href), null, href);
    }
  },
  'tree key: changes with the folder or its ignore patterns'() {
    const a = treeKeyOf({ path: '/p', ignore: ['.git'] });
    assert.equal(a, treeKeyOf({ path: '/p', ignore: ['.git'] }));
    assert.notEqual(a, treeKeyOf({ path: '/p', ignore: ['.git', 'dist'] }));
    assert.notEqual(a, treeKeyOf({ path: '/q', ignore: ['.git'] }));
    assert.equal(treeKeyOf(null), null);
  },
  'markdown files by extension'() {
    assert.equal(isMarkdownPath('docs/SPEC.MD'), true);
    assert.equal(isMarkdownPath('notes.markdown'), true);
    assert.equal(isMarkdownPath('md.ts'), false);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}
