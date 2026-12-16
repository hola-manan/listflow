// Unit tests for taking over the data folder from before the rename (src/core/legacy-folder.ts).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoptLegacyFolder } from '../dist/core/legacy-folder.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'weft-legacy-'));
let n = 0;
/** A fresh pair of folder paths; `legacy` holds a settings file when asked. */
function folders({ hasLegacy = true, current = 'missing' } = {}) {
  const dir = path.join(tmp, String(n++));
  const legacy = path.join(dir, 'listflow');
  const next = path.join(dir, 'weft');
  fs.mkdirSync(dir);
  if (hasLegacy) { fs.mkdirSync(legacy); fs.writeFileSync(path.join(legacy, 'settings.json'), '{"old":true}'); }
  if (current !== 'missing') fs.mkdirSync(next);
  if (current === 'full') fs.writeFileSync(path.join(next, 'settings.json'), '{"new":true}');
  return { legacy, next };
}

const tests = {
  'moves the old folder when the new one is missing'() {
    const { legacy, next } = folders();
    assert.equal(adoptLegacyFolder(legacy, next), next);
    assert.equal(fs.readFileSync(path.join(next, 'settings.json'), 'utf8'), '{"old":true}');
    assert(!fs.existsSync(legacy));
  },
  'moves the old folder over an empty new one (Electron makes it before the app runs)'() {
    const { legacy, next } = folders({ current: 'empty' });
    assert.equal(adoptLegacyFolder(legacy, next), next);
    assert.equal(fs.readFileSync(path.join(next, 'settings.json'), 'utf8'), '{"old":true}');
    assert(!fs.existsSync(legacy));
  },
  'leaves both alone when the new folder already has data'() {
    const { legacy, next } = folders({ current: 'full' });
    assert.equal(adoptLegacyFolder(legacy, next), next);
    assert.equal(fs.readFileSync(path.join(next, 'settings.json'), 'utf8'), '{"new":true}');
    assert(fs.existsSync(path.join(legacy, 'settings.json')));
  },
  'keeps using the old folder, untouched, when it can\'t be moved'() {
    const { legacy } = folders();
    const unreachable = path.join(tmp, 'no-such-parent', 'weft');
    assert.equal(adoptLegacyFolder(legacy, unreachable), legacy);
    assert.equal(fs.readFileSync(path.join(legacy, 'settings.json'), 'utf8'), '{"old":true}');
  },
  'uses the new folder when there is no old one'() {
    const { legacy, next } = folders({ hasLegacy: false });
    assert.equal(adoptLegacyFolder(legacy, next), next);
    assert(!fs.existsSync(next));
  },
};

for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log('  ✓', name); } catch (err) { console.log('  ✗', name, '-', err.message); process.exitCode = 1; }
}
fs.rmSync(tmp, { recursive: true, force: true });
