// Starts VS Code (the one on this machine) with the extension and test/suite.cjs; exits with the test's result.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'listflow-vscode-'));
const code = process.env.VSCODE_BIN ?? 'code';
const child = spawn(code, [
  `--extensionDevelopmentPath=${here}`, `--extensionTestsPath=${path.join(here, 'test/suite.cjs')}`,
  `--user-data-dir=${path.join(tmp, 'user')}`, `--extensions-dir=${path.join(tmp, 'ext')}`,
  '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--new-window', here,
], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
const TEST_TIMEOUT_MS = 120_000;
// On Windows, VS Code's helper processes can hold the profile folder for a moment after it exits.
const CLEANUP = { maxRetries: 10, retryDelay: 300 };
const timer = setTimeout(() => { console.error('timed out'); child.kill(); }, TEST_TIMEOUT_MS);
child.on('exit', (c) => {
  clearTimeout(timer);
  // The result is VS Code's; a temp folder that won't go away is only worth a warning.
  try { fs.rmSync(tmp, { recursive: true, force: true, ...CLEANUP }); } catch (e) { console.warn(`Could not remove ${tmp}: ${e.message}`); }
  process.exit(c ?? 1);
});
