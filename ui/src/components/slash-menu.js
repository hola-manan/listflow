// The composer's slash command menu: typing `/` at the start of a message lists the chat agent's commands:
// Claude Code's own, and every skill and command it can use (the user's in ~/.claude, the project's in .claude,
// and those of installed plugins and MCP servers), marked "skill". The message then goes to the agent
// as written, and the agent runs the command.
import { html, cx, useEffect, useRef } from '../lib.js';
import { commandsOf } from '../state.js';

/** At most this many rows are drawn; typing more of the name narrows the list. */
const MAX_ROWS = 50;

/** The command name being typed: the whole message is `/` and a name, with no space yet. Else null. */
export const typedCommand = (text) => /^\/([^\s/]*)$/.exec(text)?.[1] ?? null;

/** The agent's commands that match what's typed: the exact name first, then names starting with it, then names containing it. */
export function matchingCommands(chat, typed) {
  const { list, loading, error } = commandsOf(chat);
  const q = typed.toLowerCase();
  const exact = list.filter((c) => c.name.toLowerCase() === q);
  const starts = list.filter((c) => c.name.toLowerCase() !== q && c.name.toLowerCase().startsWith(q));
  const contains = list.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
  return { items: [...exact, ...starts, ...contains].slice(0, MAX_ROWS), loading, error, hasAny: list.length > 0 };
}

/** The menu above the composer. `selected` is the highlighted row; `onPick(command)` takes one. */
export function SlashMenu({ items, loading, error, selected, onPick }) {
  const ref = useRef(null);
  useEffect(() => { ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  const note = (text) => html`<div class="px-2.5 py-2 font-body text-body-sm text-dark-on-surface-variant">${text}</div>`;
  return html`
  <div ref=${ref} role="listbox" aria-label="Slash commands"
    class="absolute bottom-full left-0 right-0 mb-2 max-h-72 overflow-y-auto rounded-lg bg-dark-surface-container border border-dark-outline-variant p-1.5 z-30 shadow-lg flex flex-col gap-0.5 animate-enter">
    ${loading ? note('Loading commands…')
      : error ? note(`Couldn't load the commands: ${error}`)
      : !items.length ? note('No command by that name. The message goes to the agent as you wrote it.')
      : items.map((c, i) => html`
        <button type="button" role="option" aria-selected=${i === selected} key=${c.name}
          onMouseDown=${(e) => e.preventDefault()} onClick=${() => onPick(c)}
          class=${cx('w-full flex items-baseline gap-2 px-2.5 py-1.5 rounded-md text-left min-w-0', i === selected ? 'bg-dark-surface-container-high' : 'hover:bg-dark-surface-container-high')}>
          <span class="font-mono text-mono-md text-dark-on-surface shrink-0">/${c.name}</span>
          ${!c.isBuiltin && html`<span class="shrink-0 px-1.5 rounded-full border border-dark-outline-variant font-body text-label-sm text-dark-on-surface-variant" title="A skill or command of yours, the project's or a plugin's">skill</span>`}
          ${c.argumentHint && html`<span class="font-mono text-mono-md text-dark-on-surface-variant shrink-0 max-w-[40%] truncate">${c.argumentHint}</span>`}
          <span class="font-body text-body-sm text-dark-on-surface-variant truncate">${c.description}</span>
        </button>`)}
  </div>`;
}
