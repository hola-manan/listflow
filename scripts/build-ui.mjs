// Copies UI libraries/fonts into ui/vendor (so the app works offline) and
// compiles Tailwind into ui/build/app.css. Runs as part of `npm run build`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = (p) => path.join(root, 'node_modules', p);
const vendor = path.join(root, 'ui', 'vendor');
fs.mkdirSync(path.join(vendor, 'fonts'), { recursive: true });

const copy = (from, to) => fs.copyFileSync(nm(from), path.join(vendor, to));
copy('htm/preact/standalone.module.js', 'preact-htm.js');
copy('marked/lib/marked.esm.js', 'marked.js');
copy('@highlightjs/cdn-assets/es/highlight.min.js', 'highlight.js');
copy('material-symbols/material-symbols-outlined.woff2', 'fonts/material-symbols-outlined.woff2');

const faces = [];
const face = (family, pkg, weight) => {
  const file = `${pkg}-latin-${weight}-normal.woff2`;
  fs.copyFileSync(nm(`@fontsource/${pkg}/files/${file}`), path.join(vendor, 'fonts', file));
  faces.push(`@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:swap;src:url('./fonts/${file}') format('woff2');}`);
};
for (const w of [500, 600, 700]) face('Space Grotesk', 'space-grotesk', w);
for (const w of [400, 500, 600]) face('Work Sans', 'work-sans', w);
for (const w of [400, 500]) face('Fira Code', 'fira-code', w);
faces.push(`@font-face{font-family:'Material Symbols Outlined';font-style:normal;font-weight:100 700;font-display:block;src:url('./fonts/material-symbols-outlined.woff2') format('woff2');}`);
fs.writeFileSync(path.join(vendor, 'fonts.css'), faces.join('\n') + '\n');

// Tailwind
const require = createRequire(import.meta.url);
const twBin = path.join(path.dirname(require.resolve('tailwindcss/package.json')), 'lib', 'cli.js');
fs.mkdirSync(path.join(root, 'ui', 'build'), { recursive: true });
// Inline fonts.css (Tailwind's CLI doesn't resolve @import without postcss-import)
const css = fs.readFileSync(path.join(root, 'ui/src/styles.css'), 'utf8').replace("@import '../vendor/fonts.css';", '');
const tmpIn = path.join(root, 'ui', 'build', '.in.css');
fs.writeFileSync(tmpIn, css);
execFileSync(process.execPath, [twBin, '-c', path.join(root, 'tailwind.config.cjs'), '-i', tmpIn, '-o', path.join(root, 'ui/build/app.css'), '--minify'], { cwd: root, stdio: 'inherit' });
fs.rmSync(tmpIn);
// Fonts are referenced relative to ui/vendor; app.css lives in ui/build.
fs.appendFileSync(path.join(root, 'ui/build/app.css'), '\n' + faces.join('\n').replaceAll("url('./fonts/", "url('../vendor/fonts/") + '\n');
console.log('UI built: ui/vendor, ui/build/app.css');
