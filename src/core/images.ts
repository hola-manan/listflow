/**
 * Images pasted into a message. The screen saves each one as a file (the host's `saveImage`) and attaches it by its
 * absolute path; project files are attached by relative path, so an absolute image path is a pasted image. Agents
 * that can take images (Claude) get them inside the message; the message's text names their paths for the others.
 */
import path from 'node:path';

/** The image types Claude accepts, by file extension. */
export const IMAGE_MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** Claude's limit for one image. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const imageMediaType = (file: string): string | undefined => IMAGE_MEDIA_TYPES[path.extname(file).toLowerCase()];

/** A pasted image (an absolute path to an image file), not a project file. */
export const isPastedImage = (attachment: string): boolean => path.isAbsolute(attachment) && !!imageMediaType(attachment);

/** A message that runs one of the agent's slash commands (`/compact`, `/init`, a custom command). */
export const isSlashCommand = (text: string): boolean => /^\/[\w:.-]+(\s|$)/.test(text.trimStart());
