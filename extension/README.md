# Listflow for VS Code

Claude Code, shown as sorted lists: what needs you, what was built, findings, next steps and fixes. It is the
Listflow desktop app, made part of your editor: your chats are in the side bar, each chat opens in an editor tab, and
it uses your editor's theme, fonts and icons. It works in VS Code and in editors built on it (Antigravity,
Cursor, Windsurf, VSCodium).

## Install

Build the package, then install the `.vsix`:

```bash
cd extension && npm install && npm run package
code --install-extension listflow-0.1.0.vsix      # or the editor's own CLI
```

In the editor you can also use Extensions, then `...`, then Install from VSIX.

## Use

Click the Listflow icon in the activity bar: **Lists** shows your chats. Click one to open it in an editor tab, or use
`+` for a new chat (also **Listflow: New Chat** in the command palette). Chats work in the folder you have open. Sign in
by pasting an Anthropic API key in Settings (the gear in the Lists title), or leave it empty to use your existing
`claude login`. The Side Ask button in a chat tab's title bar shows or hides off-record questions.

You need [Claude Code](https://claude.com/claude-code) installed (`claude` on your PATH). Antigravity's `agy` is
optional; it sorts replies and answers Side Ask.

Select code in the editor and press `Ctrl+Alt+L` (`Cmd+Alt+L` on macOS), or right-click, **Listflow: Add Selection to
Chat**, to put it in the composer. Right-click a file in the Explorer for **Add File to Chat**. Files named in replies
open in the editor, and **View diff** shows what changed. Closing a chat's tab doesn't stop it while it works; open it
again from Lists to pick it up.

## Settings

| Setting | Default | |
|---|---|---|
| `listflow.claudePath` | empty | The `claude` executable. Empty means find it on your PATH. |
| `listflow.defaultAccess` | `full` | What new chats may do: `read`, `ask`, `edit` or `full`. Per-chat changes are in the composer. |

## How it is built

The extension host runs Listflow's engine (`../src`). The screen (`../ui`) runs in a webview and talks to the engine
through messages; `media/shim.js` gives it the same `window.claude` the desktop app has (`../API.md`). The
organization (enterprise) layer is not part of the extension.

```bash
npm run build       # bundles dist/extension.js and copies the screen to media/ui
npm run typecheck
node test/run.mjs   # opens VS Code with the extension and checks chats open in tabs (VSCODE_BIN=/usr/share/code/code)
```
