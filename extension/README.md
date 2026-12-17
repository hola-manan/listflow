# Weft for VS Code

Claude Code, shown as distilled lists: what needs you, what was built, findings, next steps and fixes. It is the
Weft desktop app, made part of your editor: your chats are in the side bar, each chat opens in an editor tab, and
it uses your editor's theme, fonts and icons. It works in VS Code and in editors built on it (Antigravity,
Cursor, Windsurf, VSCodium).

## Install

Build the package, then install the `.vsix`:

```bash
cd extension && npm install && npm run package
code --install-extension weftcode-0.1.0.vsix      # or the editor's own CLI
```

In the editor you can also use Extensions, then `...`, then Install from VSIX.

## Use

Click the Weft icon in the activity bar: **Lists** shows your chats. Click one to open it in an editor tab, or use
`+` for a new chat (also **Weft: New Chat** in the command palette). Chats work in the folder you have open. Sign in
by pasting an Anthropic API key in Settings (the gear in the Lists title), or leave it empty to use your existing
`claude login`. The Side Ask button in a chat tab's title bar shows or hides off-record questions.

Each chat tab starts with **Past chats** and **New chat** at the top, as in the Claude Code extension: Past chats
lists your earlier chats to search and reopen (also **Weft: Past Chats**), and New chat starts one in a new tab.

You need [Claude Code](https://claude.com/claude-code) installed (`claude` on your PATH). Antigravity's `agy` is
optional; it distills replies and answers Side Ask.

Chats open beside your code, with the cursor in the composer.

Git is VS Code's own: **Weft: Connect Git** opens Source Control (which offers Clone and Initialize Repository when the
folder isn't a repo yet), and Weft works on whatever branch Source Control is on.

| Key (`Cmd` for `Ctrl` on macOS) | |
|---|---|
| `Ctrl+Alt+L` | With code selected: add it to the chat. Otherwise: go to the chat in use (or start one). |
| `Ctrl+Alt+N` | New chat (in a Weft tab or the Lists view) |
| `Ctrl+Alt+S` | Show or hide Side Ask (in a Weft tab) |

Right-click selected code for **Weft: Add Selection to Chat**. Right-click a file in the Explorer for **Add File to Chat**. Files named in replies
open in the editor, and **View diff** shows what changed. Closing a chat's tab doesn't stop it while it works; open it
again from Lists to pick it up.

When a chat needs your answer (a permission, a question, a plan to approve), finishes, or fails while its tab isn't
in front, the editor shows a notification with **Open chat**. VS Code gives extensions no way to raise the system's
own notification, so one that arrives while the editor is in the background waits in the editor until you come back.
Turn them off in Weft's Settings (**Notify me about chats**).

## Settings

| Setting | Default | |
|---|---|---|
| `weft.claudePath` | empty | The `claude` executable. Empty means find it on your PATH. |
| `weft.defaultAccess` | `full` | What new chats may do: `read`, `ask`, `edit` or `full`. Per-chat changes are in the composer. |

## How it is built

The extension host runs Weft's engine (`../src`). The screen (`../ui`) runs in a webview and talks to the engine
through messages; `media/shim.js` gives it the same `window.claude` the desktop app has (`../API.md`). The
organization (enterprise) layer is not part of the extension.

```bash
npm run build       # bundles dist/extension.js and copies the screen to media/ui
npm run typecheck
node test/run.mjs   # opens VS Code with the extension and checks chats open in tabs (VSCODE_BIN=/usr/share/code/code)
```
