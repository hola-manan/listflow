/**
 * Weft was called Listflow until 2026-12-16 and kept its data in folders with that name. Each data folder takes over
 * its old one the first time the renamed app starts, so chats and settings stay.
 */
import fs from 'node:fs';

/** The name the data folders had before the rename. */
export const LEGACY_APP_NAME = 'listflow';

/**
 * The folder to use: `current`, after moving `legacy` there if `current` is missing or empty (Electron creates the
 * user-data folder, empty, before the app's code runs). If the move fails, say because an old copy of the app still
 * has files open, `legacy` stays in use and the next start tries again.
 */
export function adoptLegacyFolder(legacy: string, current: string): string {
  if (!fs.existsSync(legacy)) return current;
  if (hasContents(current)) {
    console.warn(`Both ${legacy} and ${current} have data; using ${current} and leaving the old folder as it is.`);
    return current;
  }
  try {
    if (fs.existsSync(current)) fs.rmdirSync(current);
    fs.renameSync(legacy, current);
    return current;
  } catch (e) {
    console.warn(`Couldn't move ${legacy} to ${current}, so it's used where it is: ${(e as Error).message}`);
    return legacy;
  }
}

function hasContents(dir: string) {
  try { return fs.readdirSync(dir).length > 0; } catch { return false; }
}
