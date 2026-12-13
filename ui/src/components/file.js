// Read-only file tab with line numbers and syntax highlighting. Markdown
// files open as a rendered preview, with the source a click away.
import { html, Icon, Markdown, hljs, useMemo, cx } from '../lib.js';
import { S } from '../state.js';
import { openFile, setFileView, revealFolder } from '../workspace.js';
import { isMarkdownPath, resolveLink } from '../files.js';

const LANG = { TypeScript: 'typescript', JavaScript: 'javascript', JSON: 'json', Markdown: 'markdown', Python: 'python', Rust: 'rust', Go: 'go', Java: 'java',
  Kotlin: 'kotlin', Ruby: 'ruby', PHP: 'php', 'C#': 'csharp', C: 'c', 'C++': 'cpp', CSS: 'css', SCSS: 'scss', HTML: 'xml', Vue: 'xml', Svelte: 'xml', SQL: 'sql',
  Shell: 'bash', YAML: 'yaml', TOML: 'ini', XML: 'xml', Swift: 'swift', Dart: 'dart' };

export function FileView({ path }) {
  const f = S.files[path] ?? { loading: true };
  const d = f.data;
  const canPreview = d?.text != null && isMarkdownPath(path);
  const isPreview = canPreview && (S.fileView[path] ?? 'preview') === 'preview';
  const highlighted = useMemo(() => {
    if (!d?.text || isPreview) return null;
    const lang = LANG[d.language];
    try { return lang && hljs.getLanguage(lang) ? hljs.highlight(d.text, { language: lang }).value : hljs.highlightAuto(d.text.slice(0, 200000)).value; }
    catch { return null; }
  }, [d?.text, isPreview]);
  const lines = d?.text ? d.text.split('\n').length : 0;

  return html`
  <div class="flex-1 overflow-y-auto">
    <div class="px-6 py-6 max-w-5xl w-full mx-auto flex flex-col gap-4">
      <div class="flex items-center justify-between gap-3 pb-3 border-b border-dark-outline-variant">
        <div class="flex items-center gap-2 min-w-0">
          <${Icon} name="description" class="text-accent" />
          <span class="font-mono text-mono-md text-dark-on-surface truncate">${S.app.project?.name ?? ''} / ${path}</span>
        </div>
        ${d && html`<span class="font-mono text-mono-md text-dark-on-surface-variant bg-dark-surface-container px-2.5 py-1 rounded-full border border-dark-outline-variant shrink-0">
          ${d.branch ? `${d.branch} · ` : ''}${lines} lines</span>`}
      </div>
      ${f.loading ? html`<div class="h-40 rounded-md bg-dark-surface-container-lowest border border-dark-outline-variant animate-pulse"></div>`
      : f.error ? html`<p class="font-body text-body-md text-accent">${f.error}</p>`
      : html`
      <div class="rounded-md bg-dark-surface-container-lowest border border-dark-outline-variant overflow-hidden">
        <div class="px-4 py-2.5 bg-dark-surface-container-low border-b border-dark-outline-variant flex items-center justify-between">
          <span class="font-body text-label-md text-dark-on-surface-variant">${S.app.project?.source === 'git' ? 'Connected repo preview' : 'Connected folder preview'}</span>
          <div class="flex items-center gap-3">
            ${canPreview && html`<${PreviewSwitch} path=${path} isPreview=${isPreview} />`}
            <span class="font-mono text-mono-md text-dark-primary">UTF-8 · ${d.language ?? 'Plain text'}</span>
          </div>
        </div>
        ${d.text == null ? html`<p class="p-4 font-body text-body-md text-dark-on-surface-variant">${d.reason}</p>`
        : isPreview ? html`<${Markdown} text=${d.text} class="md-doc px-8 py-6 font-body text-dark-on-surface" onLink=${(href) => followLink(path, href)} />`
        : html`
        <div class="code-view flex overflow-x-auto p-4 text-dark-on-surface">
          <pre class="select-none text-right pr-4 text-dark-on-surface-variant tabular-nums">${Array.from({ length: lines }, (_, i) => i + 1).join('\n')}</pre>
          ${highlighted != null ? html`<pre class="hljs flex-1" dangerouslySetInnerHTML=${{ __html: highlighted }}></pre>` : html`<pre class="flex-1">${d.text}</pre>`}
        </div>`}
      </div>`}
    </div>
  </div>`;
}

function PreviewSwitch({ path, isPreview }) {
  const option = (view, icon, label, isOn) => html`
    <button type="button" role="tab" aria-selected=${isOn} onClick=${() => setFileView(path, view)}
      class=${cx('inline-flex items-center gap-1 px-2 py-0.5 rounded-sm font-body text-label-md transition-colors duration-state-change',
        isOn ? 'bg-dark-surface-container-high text-dark-on-surface' : 'text-dark-on-surface-variant hover:text-dark-on-surface')}>
      <${Icon} name=${icon} size=${14} />${label}
    </button>`;
  return html`
  <div role="tablist" aria-label="Show file as" class="inline-flex gap-0.5 p-0.5 rounded bg-dark-surface-container border border-dark-outline-variant">
    ${option('preview', 'visibility', 'Preview', isPreview)}${option('source', 'code', 'Source', !isPreview)}
  </div>`;
}

/**
 * A link to another file in the folder opens it in a tab, and a link to a
 * folder shows it in the sidebar tree. Web links go to the browser; same-page anchors do nothing.
 */
function followLink(fromFile, href) {
  const target = resolveLink(fromFile, href);
  if (target?.isFolder) revealFolder(target.path);
  else if (target) void openFile(target.path);
  return target != null || href.startsWith('#');
}
