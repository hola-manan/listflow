# IDE extension

`extension/` packages Weft as a VS Code extension, so it runs in VS Code and in editors built on it (Antigravity, Cursor, Windsurf, VSCodium).

## How it works

```
Webview (ui/)  ── window.claude ──►  media/shim.js
     ▲                                    │ postMessage
     │ events                             ▼
ListflowPanel (extension/src/panel.ts) ─► ListflowService (src/host/service.ts) ─► Engine (src/core)
                                              ▲
Electron main.ts (src/electron/) ────────────┘   (the desktop app uses the same service)
```

- `src/host/service.ts` holds the engine and every `window.claude` method (API.md). Everything platform-specific is behind `HostPlatform`: `extension/src/platform.ts` for VS Code, `createPlatform()` in `src/electron/main.ts` for Electron. The organization (enterprise) layer is optional: Electron passes it in `HostPlatform.enterprise`; the extension doesn't have it.
- The screen is the app's own `ui/`, copied to `extension/media/ui` by `npm run build`. It adapts to its host through optional `window.claude` members: `confirm`, `openInEditor`, `openDiff`, `ready`, `restoreTabs`, and `window.__listflowStorage` for saved preferences. Electron has none of them and behaves as before.
- Theme: the `dark-*` colors in `tailwind.config.cjs` are CSS variables. They hold the dark palette, and the matching `light-*` values when `<body>` has `vscode-light` or `vscode-high-contrast-light` (or `<html data-theme="light">`). The extension follows the editor's theme with no code.
- Editor features: **Add Selection to Chat** (editor menu, `Ctrl+Alt+L`) and **Add File to Chat** (Explorer menu) put code or a file in the active chat's composer. File buttons, the file tree and Markdown links open files in the editor; **View diff** on a changed file opens the editor's git diff (`git.openChange`, against the last commit; the plain file if there's no git). The host waits for `window.claude.ready()` before sending the screen anything.
- Closing the tab: chats keep running. A notice says so, with a Reopen button; reopening brings back the chats that were open (`restoreTabs`) and a running chat shows as running. Closing a chat's tab inside Weft while it works asks first (the agent is stopped).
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

- Not tested in Antigravity, Cursor or Windsurf, or on Windows and macOS. Publishing (Open VSX for Antigravity, the VS Code Marketplace) isn't set up; the extension id is `weftcode.weft` (publisher `weftcode` on the VS Code Marketplace). Open VSX needs the same namespace claimed separately.
- The enterprise layer isn't in the extension.
- High-contrast dark themes use the normal dark palette.
