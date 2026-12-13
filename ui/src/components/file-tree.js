// The connected folder as a folder tree, like VS Code's explorer: folders
// expand and collapse, and clicking a file opens it in a tab.
import { html, Icon, cx, useEffect, useMemo, fileIcon } from '../lib.js';
import { S, update } from '../state.js';
import { openFile, loadFileTree, toggleFolder } from '../workspace.js';
import { buildFileTree, treeKeyOf } from '../files.js';

/** Left padding of a row: the base, plus one step per level. */
const ROW_PADDING_PX = 8;
const INDENT_PX = 12;
/** Placeholder rows while the folder is listed, as % widths. */
const LOADING_ROW_WIDTHS = [70, 55, 80, 45];

export function FileTree() {
  const project = S.app.project;
  const key = treeKeyOf(project);
  const isCurrent = S.tree.key === key;
  useEffect(() => {
    if (key && !isCurrent) void loadFileTree();
  }, [key]);
  const nodes = useMemo(() => (isCurrent && S.tree.files ? buildFileTree(S.tree.files) : null), [isCurrent, S.tree.files]);

  if (!project) return html`<${NoFolder} />`;
  return html`
  <div class="flex flex-col gap-1 min-h-0">
    <div class="flex items-center justify-between gap-2 px-2">
      <span class="font-body text-label-md text-dark-on-surface-variant truncate" title=${project.path}>${project.name}</span>
      <button type="button" aria-label="Refresh files" title="Refresh" onClick=${() => loadFileTree({ isQuiet: true })} disabled=${S.tree.loading}
        class="inline-flex items-center justify-center w-6 h-6 rounded text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface disabled:opacity-50 transition-colors duration-state-change">
        <${Icon} name="refresh" size=${15} class=${cx(S.tree.loading && 'animate-spin')} />
      </button>
    </div>
    ${isCurrent && S.tree.error && html`<${TreeError} message=${S.tree.error} />`}
    ${!nodes ? (!(isCurrent && S.tree.error) && html`<${TreeLoading} />`)
      : nodes.length === 0 ? html`<p class="px-2 py-3 font-body text-body-sm text-dark-on-surface-variant">No files here, or every file matches the ignore patterns.</p>`
      : html`<ul aria-label=${`Files in ${project.name}`} class="flex flex-col"><${TreeRows} nodes=${nodes} depth=${0} /></ul>`}
  </div>`;
}

function TreeRows({ nodes, depth }) {
  const activePath = S.tabs.find((t) => t.id === S.activeTab && t.kind === 'file')?.path;
  return nodes.map((node) => {
    const style = `padding-left:${ROW_PADDING_PX + depth * INDENT_PX}px`;
    if (node.kind === 'file') return html`<li key=${node.path}><${FileRow} node=${node} style=${style} isActive=${node.path === activePath} /></li>`;
    const isOpen = !!S.treeOpen[node.path];
    return html`
      <li key=${node.path}>
        <button type="button" aria-expanded=${isOpen} onClick=${() => toggleFolder(node.path)} style=${style}
          class="w-full flex items-center gap-1 pr-2 py-1 rounded text-left text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-dark-primary">
          <${Icon} name=${isOpen ? 'expand_more' : 'chevron_right'} size=${16} />
          <${Icon} name=${isOpen ? 'folder_open' : 'folder'} size=${16} class="text-dark-primary" />
          <span class="font-body text-body-md truncate">${node.name}</span>
        </button>
        ${isOpen && html`<ul><${TreeRows} nodes=${node.children} depth=${depth + 1} /></ul>`}
      </li>`;
  });
}

function FileRow({ node, style, isActive }) {
  const icon = fileIcon(node.name);
  return html`
  <button type="button" aria-current=${isActive ? 'page' : undefined} onClick=${() => openFile(node.path)} style=${style} title=${node.path}
    class=${cx('w-full flex items-center gap-1 pr-2 py-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-dark-primary',
      isActive ? 'bg-dark-surface-container text-dark-on-surface' : 'text-dark-on-surface-variant hover:bg-dark-surface-container hover:text-dark-on-surface')}>
    <span class="w-4 shrink-0"></span>
    <${Icon} name=${icon.name} size=${16} class=${icon.cls} />
    <span class="font-body text-body-md truncate">${node.name}</span>
  </button>`;
}

const NoFolder = () => html`
  <div class="rounded-md border border-dashed border-dark-outline-variant px-3 py-4 flex flex-col items-center text-center gap-1.5">
    <${Icon} name="folder_off" size=${20} class="text-dark-on-surface-variant" />
    <span class="font-body text-label-md text-dark-on-surface">No folder connected</span>
    <button type="button" onClick=${() => { S.modal = 'folder'; update(); }} class="font-body text-label-md text-dark-primary hover:underline">Connect folder</button>
  </div>`;

const TreeLoading = () => html`
  <div class="flex flex-col gap-1.5 px-2 py-1" aria-label="Loading files">
    ${LOADING_ROW_WIDTHS.map((w) => html`<div class="h-4 rounded bg-dark-surface-container animate-pulse" style=${`width:${w}%`}></div>`)}
  </div>`;

const TreeError = ({ message }) => html`
  <div class="mx-2 rounded border border-dark-error-container px-2.5 py-2 flex flex-col gap-1">
    <span class="font-body text-body-sm text-dark-on-surface-variant">Couldn't list the files: ${message}</span>
    <button type="button" onClick=${() => loadFileTree()} class="self-start font-body text-label-md text-dark-primary hover:underline">Try again</button>
  </div>`;
