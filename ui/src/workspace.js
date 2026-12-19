// Actions for the connected folder's files: file tabs, the Markdown
// preview / source switch, and the sidebar's folder tree.
import { S, update, setLayout, toast } from './state.js';
import { treeKeyOf, resolveLink } from './files.js';

const api = () => window.claude;

/** Reads the file every time it's opened (Claude may have changed it); a cached copy shows meanwhile. */
export async function openFile(path) {
  // A host with its own editor (the IDE extension) opens the file there.
  if (api().openInEditor) {
    try { await api().openInEditor(path); } catch (e) { toast(e.message); }
    return;
  }
  const id = `file:${path}`;
  if (!S.tabs.find((t) => t.id === id)) S.tabs.push({ id, kind: 'file', path });
  S.activeTab = id;
  if (!S.files[path]?.data) S.files[path] = { loading: true };
  update();
  try { S.files[path] = { data: await api().readFile(path) }; } catch (e) { S.files[path] = { error: e.message }; }
  update();
}

/**
 * A link in a reply, as written: a relative one ([app.ts](src/app.ts)) opens that file of the folder. Returns whether
 * it was handled; web links are left to the browser.
 */
export function openLinkedFile(href) {
  // An absolute path inside the connected folder is that folder's file.
  const root = S.app.project?.path?.replace(/[\\/]+$/, '');
  const written = root && href.startsWith(`${root}/`) ? href.slice(root.length) : href;
  const target = resolveLink('', written);
  if (!target || target.isFolder) return href.startsWith('#');
  void openFile(target.path);
  return true;
}

export function setFileView(path, view) {
  S.fileView[path] = view;
  update();
}

let treeRequest = 0;

/**
 * Lists the connected folder for the tree. A different folder starts with
 * every folder collapsed; `isQuiet` keeps the current tree on screen while it
 * reloads. Only the newest request's answer is used.
 */
export async function loadFileTree({ isQuiet = false } = {}) {
  const key = treeKeyOf(S.app.project);
  const request = ++treeRequest;
  if (S.tree.key !== key) S.treeOpen = {};
  S.tree = isQuiet && S.tree.key === key ? { ...S.tree, loading: true } : { key, files: null, loading: true, error: null };
  update();
  try {
    const files = key ? await api().listFiles() : [];
    if (request === treeRequest) S.tree = { key, files, loading: false, error: null };
  } catch (e) {
    if (request === treeRequest) S.tree = { key, files: S.tree.files, loading: false, error: e.message };
  }
  update();
}

export function toggleFolder(path) {
  S.treeOpen[path] = !S.treeOpen[path];
  update();
}

/** Shows a folder in the sidebar tree, with every folder above it expanded. */
export function revealFolder(path) {
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i++) S.treeOpen[parts.slice(0, i).join('/')] = true;
  setLayout({ left: true, sidebarView: 'files' });
}

/** Claude may have added or removed files: a loaded tree is listed again when a turn ends. */
export function refreshTreeOnTurnEnd() {
  return api().on('turn.end', () => {
    if (S.tree.files && S.tree.key === treeKeyOf(S.app.project)) void loadFileTree({ isQuiet: true });
  });
}
