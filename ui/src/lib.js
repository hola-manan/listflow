// Shared helpers for the UI.
export { html, render, useState, useEffect, useRef, useMemo, useCallback, useLayoutEffect } from '../vendor/preact-htm.js';
import { html, useMemo } from '../vendor/preact-htm.js';
import { marked } from '../vendor/marked.js';
import hljs from '../vendor/highlight.js';

export { hljs };

/** True inside an IDE (the extension's shim marks <html data-host="ide">): the screen takes the editor's look. */
export const IDE = document.documentElement.dataset.host === 'ide';

/** Material Symbols names and the editor's own icon (codicon) for each, used inside an IDE. */
const CODICONS = {
  progress_activity: 'loading', folder_open: 'folder-opened', folder: 'folder', expand_more: 'chevron-down', expand_less: 'chevron-up',
  chevron_right: 'chevron-right', chevron_left: 'chevron-left', error: 'error', info: 'info', description: 'file', checklist: 'checklist',
  check: 'check', check_circle: 'pass', stop_circle: 'debug-stop', pause_circle: 'debug-pause', send: 'send', close: 'close',
  visibility_off: 'eye-closed', visibility: 'eye', tune: 'settings-gear', shield_lock: 'shield', format_list_bulleted: 'list-unordered',
  commit: 'git-commit', add: 'add', sync_alt: 'arrow-swap', swap_horiz: 'arrow-swap', refresh: 'refresh', open_in_new: 'link-external',
  move_to_inbox: 'inbox', link: 'link', lightbulb: 'lightbulb', help: 'question', group: 'organization', front_hand: 'bell-dot',
  edit_note: 'edit', edit: 'edit', edit_document: 'new-file', download: 'cloud-download', dock_to_right: 'layout-sidebar-left',
  difference: 'diff', delete_sweep: 'clear-all', delete: 'trash', construction: 'tools', compare_arrows: 'debug-alt', chat_bubble_outline: 'comment',
  bug_report: 'bug', block: 'circle-slash', auto_awesome: 'sparkle', attach_file: 'attach', arrow_upward: 'arrow-up', arrow_forward: 'arrow-right',
  account_tree: 'type-hierarchy', database: 'database', science: 'beaker', terminal: 'terminal', search: 'search', public: 'globe',
  travel_explore: 'search', build: 'tools', notes: 'note', radio_button_checked: 'pass-filled', radio_button_unchecked: 'circle-large-outline',
  check_box: 'pass-filled', check_box_outline_blank: 'circle-large-outline', image: 'file-media', broken_image: 'file-media', history: 'history',
};

/** Codicons are drawn for 16px: larger, they blur. */
const CODICON_MAX_SIZE = 16;

/** An icon: Material Symbols in the app, the editor's codicon (when there is one) inside an IDE. */
export const Icon = ({ name, size = 18, class: cls = '', fill = false }) => {
  const codicon = IDE && CODICONS[name];
  if (codicon) return html`<span class=${`codicon codicon-${codicon} shrink-0 ${cls}`} style=${`font-size:${Math.min(size, CODICON_MAX_SIZE)}px`} aria-hidden="true"></span>`;
  return html`<span class=${`material-symbols-outlined shrink-0 ${cls}`} style=${`font-size:${size}px;${fill ? "font-variation-settings:'FILL' 1;" : ''}`} aria-hidden="true">${name}</span>`;
};

export const cx = (...xs) => xs.filter(Boolean).join(' ');

/** A pasted image (an absolute path to an image file the host saved), not a project file (those are relative). */
export const isImageAttachment = (a) => /^(\/|[A-Za-z]:[\\/])/.test(a) && /\.(png|jpe?g|gif|webp)$/i.test(a);

// Markdown: raw HTML from the agent is shown as text, never executed.
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
/** http(s), mailto and relative addresses; anything with another scheme (javascript:, data:, vbscript:) is not. */
const isSafeUrl = (href) => !/^\s*[a-z][a-z0-9+.-]*:/i.test(href ?? '') || /^\s*(https?|mailto):/i.test(href);
marked.use({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }) { return escapeHtml(text); },
    // A link or image from the agent's text may point anywhere: only web and relative addresses are kept (no javascript: or data: links).
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      return isSafeUrl(href) ? `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ''}>${inner}</a>` : inner;
    },
    image({ href, title, text }) {
      return isSafeUrl(href) ? `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ''}>` : escapeHtml(text);
    },
    code({ text, lang }) {
      const language = lang && hljs.getLanguage(lang) ? lang : null;
      const out = language ? hljs.highlight(text, { language }).value : escapeHtml(text);
      return `<pre><code class="hljs">${out}</code></pre>`;
    },
  },
});
export const mdToHtml = (src) => (src ? marked.parse(src) : '');

/**
 * Rendered markdown. Links open in your browser, unless `onLink(href)` gets
 * the link as written first and returns true (it handled it).
 */
export const Markdown = ({ text, class: cls = '', onLink }) => {
  const onClick = (e) => {
    const a = e.target.closest?.('a');
    if (!a?.href) return;
    e.preventDefault();
    // The link as written: `a.href` is already resolved against the page, so [app.ts](src/app.ts) would point into the app.
    const written = a.getAttribute('href') ?? '';
    if (!onLink?.(written) && /^https?:\/\//i.test(written)) window.open(written, '_blank');
  };
  // The whole app re-renders on every streamed token: parse only when the text changes.
  const rendered = useMemo(() => mdToHtml(text), [text]);
  return html`<div class=${`md ${cls}`} onClick=${onClick} dangerouslySetInnerHTML=${{ __html: rendered }} />`;
};

export const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export const fileIcon = (p) => {
  const ext = p.split('.').pop()?.toLowerCase();
  if (['json', 'yml', 'yaml', 'toml', 'lock'].includes(ext)) return { name: 'data_object', cls: 'text-dark-on-surface-variant' };
  if (['md', 'txt', 'rst'].includes(ext)) return { name: 'article', cls: 'text-dark-on-surface-variant' };
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext)) return { name: 'image', cls: 'text-dark-primary' };
  if (['css', 'scss', 'html'].includes(ext)) return { name: 'web', cls: 'text-dark-primary' };
  return { name: 'description', cls: 'text-accent' };
};

/** Short human label for a tool call, e.g. "Edit src/auth/jwt.ts". */
export function toolLabel(name, input = {}, cwd = '') {
  const rel = (p) => (p && cwd && p.startsWith(cwd) ? p.slice(cwd.length).replace(/^[\\/]/, '') : p);
  const i = input || {};
  switch (name) {
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': return `${name} ${rel(i.file_path) ?? ''}`;
    case 'NotebookEdit': return `Edit ${rel(i.notebook_path) ?? ''}`;
    case 'Bash': return `Run ${String(i.command ?? '').split('\n')[0].slice(0, 60)}`;
    case 'Glob': return `Find ${i.pattern ?? ''}`;
    case 'Grep': return `Search "${String(i.pattern ?? '').slice(0, 40)}"`;
    case 'WebFetch': return `Fetch ${i.url ?? ''}`;
    case 'WebSearch': return `Search web "${String(i.query ?? '').slice(0, 40)}"`;
    case 'Task': case 'Agent': return `Subagent: ${i.description ?? ''}`;
    case 'TodoWrite': return 'Update to-do list';
    default: return name.replace(/^mcp__/, '').replace(/__/g, ' · ');
  }
}

export const toolIcon = (name) => ({
  Read: 'visibility', Write: 'edit_document', Edit: 'edit', MultiEdit: 'edit', Bash: 'terminal', Glob: 'search', Grep: 'search',
  WebFetch: 'public', WebSearch: 'travel_explore', Task: 'account_tree', Agent: 'account_tree', TodoWrite: 'checklist',
}[name] ?? 'build');

/** Saved preferences that never throw. A host can provide its own storage (the IDE extension does); else localStorage. */
const storage = () => window.__weftStorage ?? localStorage;
const PREFIX = 'weft:';
export const persist = {
  get(key, fallback) { try { const v = storage().getItem(PREFIX + key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { storage().setItem(PREFIX + key, JSON.stringify(value)); } catch { /* ignore */ } },
};

/** Weft was called Listflow until 2026-12-16: preferences saved under the old prefix are carried over once. */
const LEGACY_PREFIX = 'listflow:';
function adoptLegacyPreferences() {
  try {
    // The extension's own storage belongs to its old id (pygarv.listflow), which the renamed extension can't read.
    if (window.__weftStorage) return;
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(LEGACY_PREFIX)) continue;
      const renamed = PREFIX + key.slice(LEGACY_PREFIX.length);
      if (localStorage.getItem(renamed) == null) localStorage.setItem(renamed, localStorage.getItem(key));
      localStorage.removeItem(key);
    }
  } catch { /* no window or localStorage (a test run): nothing to carry over */ }
}
adoptLegacyPreferences();

/** Asks yes or no. A host that can't show confirm() (a webview) provides `window.claude.confirm`. */
export const confirmAction = async (message, action) => (window.claude?.confirm ? window.claude.confirm(message, action) : confirm(message));
