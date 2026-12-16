/** Finding `claude` and `agy`: an editor started from the desktop often has a shorter PATH than a terminal. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exe = (name: string) => (process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name]);

/** Folders where Claude Code and Antigravity usually install, added to PATH for the agents we start. */
export function extraBinDirs(): string[] {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'), path.join(home, '.bun', 'bin'), '/usr/local/bin', '/opt/homebrew/bin',
  ];
  if (process.platform === 'win32' && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  return dirs.filter((d) => fs.existsSync(d));
}

export function widenPath() {
  const have = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const add = extraBinDirs().filter((d) => !have.includes(d));
  process.env.PATH = [...have, ...add].join(path.delimiter);
}

/** The first `name` executable on PATH, or undefined. */
export function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const file of exe(name)) {
      const full = path.join(dir, file);
      if (fs.existsSync(full)) return full;
    }
  }
  return undefined;
}
