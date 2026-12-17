// Images pasted (or dropped) into a message. Each is saved by the host (`saveImage`) and attached by its absolute
// path; project files are attached by relative path, so an absolute image path is a pasted image.
import { html, Icon, cx, isImageAttachment } from './lib.js';
import { S, update, toast } from './state.js';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The screen's own copy of each image, by path, so it shows without asking the host again. */
const previews = new Map();
const loading = new Set();
/** Past this many, the longest unused go (a data URL is up to ~7 MB); they are read from the host again if shown. */
const MAX_PREVIEWS = 30;
const RETRY_AFTER_MS = 5000;

function remember(path, url) {
  previews.delete(path);
  previews.set(path, url);
  while (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value);
}

export { isImageAttachment };

const readAsDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

/** Saves image files through the host; returns the paths to attach. A file that can't be saved is reported and left out. */
async function saveImages(files) {
  const paths = [];
  for (const file of files) {
    if (!IMAGE_TYPES.includes(file.type)) { toast(`${file.name || 'That file'} isn't an image Claude can read (PNG, JPEG, GIF or WebP).`); continue; }
    try {
      const url = await readAsDataUrl(file);
      const { path } = await window.claude.saveImage({ data: url.slice(url.indexOf(',') + 1), mediaType: file.type });
      remember(path, url);
      paths.push(path);
    } catch (e) { toast(e.message); }
  }
  return paths;
}

/** The image files in a paste or drop, if any. */
const imageFiles = (transfer) => [...(transfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));

/** onPaste: images on the clipboard are attached (`onImages(paths)`); text pastes as usual. */
export async function pasteImages(e, onImages) {
  const files = imageFiles(e.clipboardData);
  if (!files.length) return;
  e.preventDefault();
  const paths = await saveImages(files);
  if (paths.length) onImages(paths);
}

/** onDragOver and onDrop for a box that takes dropped images. */
export const imageDrop = (onImages) => ({
  onDragOver: (e) => { if ([...(e.dataTransfer?.items ?? [])].some((i) => i.type.startsWith('image/'))) e.preventDefault(); },
  onDrop: async (e) => {
    const files = imageFiles(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    const paths = await saveImages(files);
    if (paths.length) onImages(paths);
  },
});

/** The image to show for a path: from this screen's copy, else read from the host once (null until it arrives). */
function previewOf(path) {
  if (previews.has(path)) {
    const url = previews.get(path);
    if (url) remember(path, url); // shown again: it stays
    return url;
  }
  if (!loading.has(path)) {
    loading.add(path);
    window.claude.readImage(path)
      .then((url) => { remember(path, url); update(); })
      // A failure (the engine restarting) isn't kept for good: the picture is asked for again after a moment.
      .catch(() => { previews.set(path, null); setTimeout(() => { if (previews.get(path) === null) { previews.delete(path); update(); } }, RETRY_AFTER_MS); update(); })
      .finally(() => loading.delete(path));
  }
  return null;
}

/** A pasted image's thumbnail. Clicking shows it full size; `onRemove` adds a remove button. */
export function ImageThumb({ path, onRemove, size = 'h-14 w-14' }) {
  const url = previewOf(path);
  return html`
  <span class=${cx('relative group inline-flex shrink-0 rounded overflow-hidden border border-dark-outline-variant bg-dark-surface-container', size)}>
    ${url ? html`<button type="button" aria-label="Show image" onClick=${() => { S.imageView = path; update(); }} class="w-full h-full">
              <img src=${url} alt="Pasted image" class="w-full h-full object-cover" /></button>`
      : html`<span class="m-auto text-dark-on-surface-variant"><${Icon} name=${previews.get(path) === null ? 'broken_image' : 'image'} size=${18} /></span>`}
    ${onRemove && html`
      <button type="button" aria-label="Remove image" onClick=${onRemove}
        class="absolute top-0.5 right-0.5 inline-flex items-center justify-center w-5 h-5 rounded-full bg-dark-surface/90 text-dark-on-surface opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
        <${Icon} name="close" size=${13} />
      </button>`}
  </span>`;
}

/** The image being looked at full size (S.imageView), over everything; a click or Esc closes it. */
export function ImageViewer() {
  if (!S.imageView) return null;
  const url = previews.get(S.imageView);
  const close = () => { S.imageView = null; update(); };
  return html`
  <div role="dialog" aria-label="Pasted image" tabindex="-1" onClick=${close} onKeyDown=${(e) => e.key === 'Escape' && close()}
    ref=${(el) => el?.focus()}
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-8 cursor-zoom-out animate-enter">
    ${url && html`<img src=${url} alt="Pasted image" class="max-w-full max-h-full rounded shadow-lg" />`}
  </div>`;
}
