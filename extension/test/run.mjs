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
const timer = setTimeout(() => { console.error('timed out'); child.kill(); }, 120000);
child.on('exit', (c) => { clearTimeout(timer); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(c ?? 1); });
