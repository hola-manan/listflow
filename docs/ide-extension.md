# IDE extension

`extension/` packages Weft as a VS Code extension, so it runs in VS Code and in editors built on it (Antigravity, Cursor, Windsurf, VSCodium).

## How it works

```
Webview (ui/)  ── window.claude ──►  media/shim.js
     ▲                                    │ postMessage
     │ events                             ▼
WeftPanel, one per chat tab (extension/src/panel.ts) ─► WeftService (src/host/service.ts) ─► Engine (src/core)
                                              ▲
Electron main.ts (src/electron/) ────────────┘   (the desktop app uses the same service)
```

- `src/host/service.ts` holds the engine and every `window.claude` method (API.md). Everything platform-specific is behind `HostPlatform`: `extension/src/platform.ts` for VS Code, `createPlatform()` in `src/electron/main.ts` for Electron. The organization (enterprise) layer is optional: Electron passes it in `HostPlatform.enterprise`; the extension doesn't have it.
- The screen is the app's own `ui/`, copied to `extension/media/ui` by `npm run build`. It adapts to its host through optional `window.claude` members: `confirm`, `openInEditor`, `openDiff`, `ready`, `chatPanel`, `hostAction`, and `window.__weftStorage` for saved preferences. Electron has none of them and behaves as before.
- Layout: the editor does what the app's own chrome does. The **Lists** view in the Weft side bar (`extension/src/chats-tree.ts`) is a tree of the chats, with New chat, Past chats, Settings and Refresh in its title and Delete on each chat. Each chat opens in its own editor tab, so tabs, splits and groups are the editor's; `window.claude.chatPanel` tells the screen to show that one chat, without its rail and tab strip. In their place the tab opens with a header, as the Claude Code extension's chat does: the chat's title, then **Past chats** (a searchable pick of earlier chats, `weft.showHistory`) and **New chat**; the screen asks the editor for either through `window.claude.hostAction`, and each chat opens in a tab of its own. **Toggle Side Ask** and **New Chat** sit in the editor title bar of a Weft tab. A new chat opens beside the code being edited (or in the group the other chats are in), Side Ask starts hidden, and the cursor goes to the composer whenever a chat is opened or a dialog closes (in the desktop app, a dialog gives focus back to what opened it).
- Look: the shim sets `<html data-host="ide">` and fills the palette (`--c-dark-*`) from the editor's theme colors (`--vscode-*`), again on every theme change, so any theme works. Under `data-host="ide"` the screen uses the editor's UI and code fonts, its 13px text, small corners, and the editor's own icons (codicons, bundled into `media/codicons`).
- Keys: `Ctrl+Alt+L` adds the selection to the chat, or with nothing selected opens the chat in use; in Weft, `Ctrl+Alt+N` starts a chat and `Ctrl+Alt+S` shows or hides Side Ask (`Cmd+Alt` on macOS).
- Editor features: **Add Selection to Chat** (editor menu, `Ctrl+Alt+L`) and **Add File to Chat** (Explorer menu) put code or a file in the active chat's composer. File buttons, the file tree and Markdown links open files in the editor; git is VS Code's own: **Connect Git** (`weft.connectGit`, the Lists view's `…` menu, or `Ctrl+Shift+G`, which the editor keeps) opens Source Control (which offers Clone and Initialize Repository when the folder isn't a repo) instead of Weft's clone dialog, and the branch Weft shows is the one Source Control is on (`extension/src/source-control.ts`, through `HostPlatform.sourceControl`, updated when the branch changes); **View diff** on a changed file opens the editor's git diff (`git.openChange`, against the last commit; the plain file if there's no git). The host waits for `window.claude.ready()` before sending the screen anything.
- Closing a chat's tab (`service.closeChatView` decides): a chat that's working, or waiting for your answer, keeps going, and a notice says so with a Reopen button; once it finishes with no tab open, its agent is stopped. An unused chat (still "New chat" and never sent) is deleted; any other is closed and stays in Lists. The editor can't be stopped from closing a tab, so a typed but unsent first prompt of a new chat is lost with it. The editor restores open chat tabs after a reload (`registerWebviewPanelSerializer`, with the chat id kept through the webview's `setState`); a restored tab for a chat that already has one (opened from Lists meanwhile) is dropped.
- Messages the host sends the screen, besides engine events: `host.compose` (text or files for the composer), `host.modal` (open Settings or Connect folder), `host.toggleSideAsk`, `host.focusComposer`, and `host.chatDeleted` (a chat deleted from Lists: the screen forgets its draft and importance picks).
- Several VS Code windows share that global storage, and each runs its own Weft. Each reads the chat list (`chats.json`) again when another window changed it, and changes it on a fresh copy, so windows don't undo each other's chats. Only one of them keeps up with Claude Code's chats at a time (a lock file in the data folder, `claude-code-sync.lock`, taken over when its window is gone); the others show turns brought in that way once a chat is reopened or the window reloads.
- Platform mapping: API key in `SecretStorage`; data in the extension's global storage; the open workspace folder is the project (Connect folder and Connect Git still work and override it); links open through `vscode.env.openExternal`.
- `claude` is found from `weft.claudePath`, then PATH (widened with the usual install folders, as an editor started from the desktop has a short PATH). The 280 MB native binary the Agent SDK can ship is not bundled.
- `@enterprise-layer/*` are `optionalDependencies`, so `npm install` works without that folder, and the Electron app loads the layer only when a server URL is set. `tsc` still reports errors in `src/enterprise/` until the layer is there.

## Build, test, install

```bash
cd extension && npm install
npm run build          # dist/extension.js + media/ui
npm run package        # weft-<version>.vsix
node test/run.mjs      # opens VS Code with the extension; set VSCODE_BIN=/usr/share/code/code
```

The desktop app's own UI test (`node test/electron-e2e.mjs`) needs Electron's binary: `node node_modules/electron/install.js`.

## Not done yet

- Not tested in Antigravity, Cursor or Windsurf, or on Windows and macOS. Publishing to the VS Code Marketplace as `weftcode.weftcode`: `npx vsce login weftcode` once, then `npm run publish` in `extension/`. Open VSX, where Antigravity, Cursor and Windsurf look for extensions, isn't set up yet.
- The enterprise layer isn't in the extension.
- Lists shows every chat, as the app's Recent lists does, not only this workspace's (other folders are named in the description).
