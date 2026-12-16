// Bundles the extension host (with the engine) into dist/extension.js and copies the screen into media/ui.
import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// The screen's vendor files and CSS are built by the app's own build.
execFileSync(process.execPath, [path.join(root, 'scripts/build-ui.mjs')], { cwd: root, stdio: 'inherit' });

const uiOut = path.join(here, 'media/ui');
fs.rmSync(uiOut, { recursive: true, force: true });
for (const dir of ['src', 'vendor', 'build']) fs.cpSync(path.join(root, 'ui', dir), path.join(uiOut, dir), { recursive: true });
fs.copyFileSync(path.join(root, 'ui/index.html'), path.join(uiOut, 'index.html'));
fs.rmSync(path.join(uiOut, 'src/mock.js'), { force: true });

// The editor's own icon font, so the screen can use the same icons as the editor around it.
const codicons = path.join(here, 'node_modules/@vscode/codicons/dist');
const codiconsOut = path.join(here, 'media/codicons');
fs.mkdirSync(codiconsOut, { recursive: true });
for (const file of ['codicon.css', 'codicon.ttf']) fs.copyFileSync(path.join(codicons, file), path.join(codiconsOut, file));

await esbuild.build({
  entryPoints: [path.join(here, 'src/extension.ts')],
  outfile: path.join(here, 'dist/extension.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  // The Agent SDK is ES modules that ask for `import.meta.url`, which a CommonJS bundle doesn't have.
  define: { 'import.meta.url': '__importMetaUrl' },
  banner: { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
  sourcemap: true,
  logLevel: 'info',
});
