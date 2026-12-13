// Paths in the connected folder: the sidebar's folder tree and links between
// Markdown files. No UI code here, so the rules can be tested from Node.
// Paths are relative to the folder and use '/', as listFiles returns them.

/**
 * listFiles' flat list as a tree: [{ kind: 'dir', name, path, children } | { kind: 'file', name, path, size }].
 * Folders come first, then files, each by name. Empty folders don't appear (listFiles lists files only).
 */
export function buildFileTree(files) {
  const root = newDir('', '');
  for (const file of files) {
    const parts = file.path.split('/');
    let dir = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!dir.dirs.has(parts[i])) dir.dirs.set(parts[i], newDir(parts[i], parts.slice(0, i + 1).join('/')));
      dir = dir.dirs.get(parts[i]);
    }
    dir.files.push({ kind: 'file', name: parts.at(-1), path: file.path, size: file.size });
  }
  return childrenOf(root);
}

export const isMarkdownPath = (path) => /\.(md|markdown)$/i.test(path);

/** The tree is listed again when the folder or its ignore patterns change. */
export const treeKeyOf = (project) => (project ? `${project.path}\n${(project.ignore ?? []).join('\n')}` : null);

/**
 * Where a link in a Markdown file points inside the folder: { path, isFolder },
 * or null when it points elsewhere (a web or mail link, `//host/…`, an anchor
 * on the same page, or above the folder). `/x` is relative to the folder;
 * anything else to the linking file. A link ending in `/` is a folder.
 */
export function resolveLink(fromFile, href) {
  if (!href || href.startsWith('#') || href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  const target = safeDecode(href.replace(/[?#].*$/, ''));
  if (!target) return null;
  const base = target.startsWith('/') ? [] : fromFile.split('/').slice(0, -1);
  const parts = [];
  for (const part of [...base, ...target.split('/')]) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (!parts.pop()) return null;
  }
  return parts.length ? { path: parts.join('/'), isFolder: target.endsWith('/') } : null;
}

const newDir = (name, path) => ({ name, path, dirs: new Map(), files: [] });

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });

function childrenOf(dir) {
  const dirs = [...dir.dirs.values()].sort(byName).map((d) => ({ kind: 'dir', name: d.name, path: d.path, children: childrenOf(d) }));
  return [...dirs, ...dir.files.sort(byName)];
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}
