// Unit tests for the keyboard shortcuts (ui/src/keys.js): which key press runs
// which shortcut on a Mac and elsewhere, keys that must keep typing, and how keys are shown.
import assert from 'node:assert/strict';
import { SHORTCUTS, shortcutFor, isPress, isChord, formatKeys, keyParts, withKeys, isTextField, tabAfter, itemAfter } from '../ui/src/keys.js';

/** A keydown event as the browser sends it. `key` is what's typed; `code` defaults to the key's place on a US keyboard. */
function press(spec) {
  const parts = spec.split('+');
  const key = parts.pop();
  const has = (m) => parts.includes(m);
  const codes = { '/': 'Slash', '?': 'Slash', '.': 'Period', ',': 'Comma', '[': 'BracketLeft', '{': 'BracketLeft', ']': 'BracketRight', '}': 'BracketRight', Tab: 'Tab', Enter: 'Enter', Escape: 'Escape', ' ': 'Space' };
  const code = codes[key] ?? (/^\d$/.test(key) ? `Digit${key}` : /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key);
  return { key, code, metaKey: has('Meta'), ctrlKey: has('Ctrl'), altKey: has('Alt'), shiftKey: has('Shift') };
}
const on = (spec, opts) => shortcutFor(press(spec), opts)?.id ?? null;
const mac = { isMac: true }, pc = { isMac: false };
const typingMac = { isMac: true, isTyping: true }, typingPc = { isMac: false, isTyping: true };

const tests = {
  'Mod is Cmd on a Mac and Ctrl elsewhere'() {
    assert.equal(on('Meta+n', mac), 'newChat');
    assert.equal(on('Ctrl+n', pc), 'newChat');
    assert.equal(on('Ctrl+n', mac), null, 'Ctrl+N on a Mac is the text box’s own key');
    assert.equal(on('Meta+n', pc), null);
    assert.equal(on('Meta+t', mac), 'newChat');
    assert.equal(on('Ctrl+w', pc), 'closeTab');
    assert.equal(on('Meta+w', mac), 'closeTab');
  },
  'in a chat with its own editor tab, the editor keeps its tab and side bar keys'() {
    const ide = { isMac: false, inEditorTab: true };
    for (const k of ['Ctrl+w', 'Ctrl+t', 'Ctrl+n', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+1', 'Ctrl+9', 'Ctrl+b', 'Ctrl+Shift+E', 'Ctrl+Shift+G']) assert.equal(on(k, ide), null, k);
    assert.equal(on('Ctrl+j', ide), 'sideAsk');
    assert.equal(on('Ctrl+.', ide), 'stop');
    assert.equal(on('Ctrl+,', ide), 'settings');
    assert.equal(on('Ctrl+w', pc), 'closeTab', 'the desktop app still closes its own tab');
    assert.equal(on('Ctrl+Shift+G', pc), 'connectGit', 'the desktop app still opens its own Connect Git');
  },
  'extra modifiers never match: Cmd+Shift+N is not Cmd+N'() {
    assert.equal(on('Meta+Shift+N', mac), null);
    assert.equal(on('Ctrl+Alt+n', pc), null);
    assert.equal(on('Meta+Ctrl+n', mac), null);
  },
  'tabs: Ctrl+Tab everywhere, Cmd+Shift+] and [ on a Mac, numbers 1 to 8 and 9 for the last'() {
    assert.equal(on('Ctrl+Tab', mac), 'nextTab');
    assert.equal(on('Ctrl+Tab', pc), 'nextTab');
    assert.equal(on('Ctrl+Shift+Tab', pc), 'prevTab');
    assert.equal(on('Meta+Shift+}', mac), 'nextTab', 'Shift turns ] into }: matched by the key’s place');
    assert.equal(on('Meta+Shift+{', mac), 'prevTab');
    assert.equal(on('Ctrl+Shift+}', pc), 'nextTab');
    for (let n = 1; n <= 8; n++) assert.deepEqual(shortcutFor(press(`Meta+${n}`), mac), { id: 'tab1', index: n - 1 });
    assert.equal(on('Ctrl+9', pc), 'lastTab');
    assert.equal(on('Ctrl+0', pc), null, 'Ctrl+0 stays the zoom reset');
  },
  'panels and dialogs'() {
    assert.equal(on('Meta+b', mac), 'toggleSidebar');
    assert.equal(on('Ctrl+Shift+E', pc), 'toggleFiles');
    assert.equal(on('Meta+j', mac), 'sideAsk');
    assert.equal(on('Ctrl+o', pc), 'connectFolder');
    assert.equal(on('Meta+Shift+G', mac), 'connectGit');
    assert.equal(on('Meta+,', mac), 'settings');
    assert.equal(on('Ctrl+,', pc), 'settings');
    assert.equal(on('Ctrl+/', pc), 'help');
    assert.equal(on('Shift+?', pc), 'help');
  },
  'prompt: Mod+L or / goes to it, Mod+. (or what a Mac may send for it) stops'() {
    assert.equal(on('Meta+l', mac), 'focusPrompt');
    assert.equal(on('/', pc), 'focusPrompt');
    assert.equal(on('Meta+.', mac), 'stop');
    assert.equal(on('Meta+Escape', mac), 'stop');
    assert.equal(on('Ctrl+.', pc), 'stop');
    assert.equal(on('Escape', pc), null, 'plain Esc is left to dialogs, menus and the prompt box');
  },
  'replies: J and K, lower or upper case'() {
    assert.equal(on('j', pc), 'nextItem');
    assert.equal(on('k', mac), 'prevItem');
    assert.equal(on('Shift+J', pc), null);
  },
  'while typing, plain keys type and chords still work'() {
    for (const k of ['j', 'k', '/', 'Shift+?']) assert.equal(on(k, typingPc), null, k);
    assert.equal(on('Ctrl+n', typingPc), 'newChat');
    assert.equal(on('Meta+l', typingMac), 'focusPrompt');
    assert.equal(on('Meta+/', typingMac), 'help');
  },
  'text editing and system keys are left alone'() {
    for (const k of ['a', 'c', 'v', 'x', 'z', 'y', 'f', 'q', 'h', 'm', 'r', 'Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '=', '-', '0'])
      for (const [mod, opts] of [['Meta', typingMac], ['Ctrl', typingPc]]) assert.equal(on(`${mod}+${k}`, opts), null, `${mod}+${k}`);
    assert.equal(on('Meta+Shift+Z', typingMac), null, 'redo');
    assert.equal(on('Ctrl+Shift+I', pc), null, 'developer tools');
    assert.equal(on('Enter', typingPc), null, 'Enter is the prompt box’s own');
    assert.equal(on('Tab', pc), null, 'plain Tab moves focus');
  },
  'letters: other layouts by what is typed, Alt or a non-Latin layout by place'() {
    assert.equal(shortcutFor({ key: 'n', code: 'KeyB', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, pc)?.id, 'newChat', 'Dvorak N is typed with the B key');
    assert.equal(shortcutFor({ key: 'т', code: 'KeyN', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, pc)?.id, 'newChat', 'Cyrillic layout');
  },
  '/ and ? are the characters typed, wherever the layout puts them'() {
    const de = (key, code, mods = {}) => ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
    assert.equal(shortcutFor(de('-', 'Slash'), pc)?.id, undefined, 'German: the key in US /’s place types -');
    assert.equal(shortcutFor(de('_', 'Slash', { shiftKey: true }), pc)?.id, undefined);
    assert.equal(shortcutFor(de('/', 'Digit7', { shiftKey: true }), pc)?.id, 'focusPrompt', 'German: / is Shift+7');
    assert.equal(shortcutFor(de('?', 'Minus', { shiftKey: true }), pc)?.id, 'help', 'German: ? is Shift+ß');
    const altGr = de('/', 'Digit7', { ctrlKey: true, altKey: true, getModifierState: (m) => m === 'AltGraph' });
    assert.equal(shortcutFor(altGr, pc)?.id, 'focusPrompt', 'AltGr reads as Ctrl+Alt on Windows');
    assert.equal(shortcutFor(de('/', 'Slash', { altKey: true }), pc)?.id, undefined, 'Alt+/ is not /');
  },
  'no two shortcuts share a key'() {
    const seen = new Map();
    for (const s of SHORTCUTS) for (const k of s.keys) {
      for (const isMac of [true, false]) {
        const id = `${formatKeys(k, isMac)}:${isMac}`;
        assert(!seen.has(id), `${k} is on both ${seen.get(id)} and ${s.id}`);
        seen.set(id, s.id);
      }
    }
  },
  'every key in the list runs its own shortcut'() {
    const fake = (keys, isMac) => {
      const k = keys.split('+'); const key = k.pop();
      const codes = { '/': 'Slash', '.': 'Period', ',': 'Comma', '[': 'BracketLeft', ']': 'BracketRight', Tab: 'Tab', Esc: 'Escape' };
      return { key: key === 'Esc' ? 'Escape' : key.toLowerCase(), code: codes[key] ?? (/^\d$/.test(key) ? `Digit${key}` : `Key${key}`),
        metaKey: isMac && k.includes('Mod'), ctrlKey: k.includes('Ctrl') || (!isMac && k.includes('Mod')), altKey: k.includes('Alt'), shiftKey: k.includes('Shift') };
    };
    for (const s of SHORTCUTS) for (const k of s.keys) for (const isMac of [true, false])
      assert.equal(shortcutFor(fake(k, isMac), { isMac, isTyping: isChord(k) })?.id, s.id, `${k} on ${isMac ? 'Mac' : 'PC'}`);
  },
  'keys shown as ⌘⇧G on a Mac and Ctrl+Shift+G elsewhere'() {
    assert.equal(formatKeys('Mod+Shift+G', true), '⌘⇧G');
    assert.equal(formatKeys('Mod+Shift+G', false), 'Ctrl+Shift+G');
    assert.equal(formatKeys('Ctrl+Tab', true), '⌃⇥');
    assert.equal(formatKeys('Mod+1…8', false), 'Ctrl+1…8');
    assert.deepEqual(keyParts('?', true), ['?']);
    assert.deepEqual(keyParts('Mod+,', false), ['Ctrl', ',']);
    assert.equal(withKeys('New chat', 'newChat', true), 'New chat (⌘N)');
    assert.equal(withKeys('Stop', 'stop', false), 'Stop (Ctrl+.)');
    assert.equal(withKeys('Nothing', 'none', false), 'Nothing');
  },
  'every shortcut has a label and is shown with at least one key'() {
    for (const s of SHORTCUTS) { assert(s.label && s.group, s.id); assert((s.shownKeys ?? s.keys).length > 0, s.id); }
  },
  'text boxes: text inputs, text areas, selects and editable text, not sliders or checkboxes'() {
    assert(isTextField({ tagName: 'TEXTAREA' }));
    assert(isTextField({ tagName: 'INPUT', type: 'text' }));
    assert(isTextField({ tagName: 'INPUT', type: 'password' }));
    assert(isTextField({ tagName: 'INPUT' }));
    assert(isTextField({ tagName: 'SELECT' }));
    assert(isTextField({ tagName: 'DIV', isContentEditable: true }));
    assert(!isTextField({ tagName: 'INPUT', type: 'range' }));
    assert(!isTextField({ tagName: 'INPUT', type: 'checkbox' }));
    assert(!isTextField({ tagName: 'BUTTON' }));
    assert(!isTextField(null));
  },
  'tabs wrap around'() {
    const tabs = ['a', 'b', 'c'];
    assert.equal(tabAfter(tabs, 'c', 'next'), 'a');
    assert.equal(tabAfter(tabs, 'a', 'prev'), 'c');
    assert.equal(tabAfter(tabs, 'b', 'last'), 'c');
    assert.equal(tabAfter(tabs, 'b', 0), 'a');
    assert.equal(tabAfter(tabs, 'b', 5), null, 'no tab 6: nothing happens');
    assert.equal(tabAfter([], null, 'next'), null);
    assert.equal(tabAfter(tabs, 'gone', 'next'), 'b', 'an unknown tab counts as the first');
  },
  'items: J and K stop at the ends; with none chosen they start in view'() {
    assert.equal(itemAfter(5, 2, 1), 3);
    assert.equal(itemAfter(5, 4, 1), 4);
    assert.equal(itemAfter(5, 0, -1), 0);
    assert.equal(itemAfter(5, -1, 1, 2, 3), 2);
    assert.equal(itemAfter(5, -1, -1, 2, 3), 3);
    assert.equal(itemAfter(0, -1, 1), -1);
  },
  'isPress needs the exact modifiers'() {
    assert(isPress(press('Ctrl+Tab'), 'Ctrl+Tab', true));
    assert(!isPress(press('Ctrl+Shift+Tab'), 'Ctrl+Tab', true));
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log('  ✓', name); } catch (e) { failed++; console.log('  ✗', name, '\n   ', e.message); }
}
console.log(failed ? `${failed} failed` : `shortcuts: all ${Object.keys(tests).length} passed`);
if (failed) process.exitCode = 1;
