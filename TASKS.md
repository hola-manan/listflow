# Weft: pending tasks

Last updated 2026-12-13. Done so far: the plumbing (engine, IPC, stored events, permissions, folder/Git connection, Side Ask answered by agy with the main chat's full context).

**Rule for everything below:** Claude Code runs unchanged: no prompt additions, no rewriting its requests. Only what the user sees changes.

---

## Follow-ups from finished work

- [ ] `src/core/engine.ts` is now ~470 lines: move Side Ask and reply finishing out.
- [ ] Dev Restart button: the app test checks it's there but never clicks it (Playwright doesn't follow a relaunch), so a failing build and the relaunch are only checked by hand.

## 3. Gaps from the frontend vs backend review
- [ ] Side Ask thread is lost when the tab closes and isn't restored on reopen.
- [x] Closing a tab with a running agent stops it without asking. (Asks first now, 2026-12-14.)
- [x] Reopening a chat forces "idle" and ignores the backend's `running` flag (`state.js`). (Fixed 2026-12-14.)
- [ ] Rename chats in the UI (`renameChat` exists in the backend).
- [x] Keyboard shortcuts (done 2026-12-13; README, Keyboard shortcuts). Ctrl/Cmd+W closes the tab, which asks first when its chat is working; the tab's × button still doesn't ask (the gap above).
- [ ] Smaller: diff viewer, ignore patterns in the Git modal, data-folder setting, searchable recent lists (capped at 30 today).

## 4. From using the app (2026-12-13)

- [x] **Enterprise layer wired in** (2026-12-13; README, Enterprise layer). Off unless a server URL is set. Not done: the UI to set the server URL (env var or `settings.json` for now); IT-managed config through the Windows registry or a macOS profile; filtering models in the picker by the policy (a refused model is caught when the session starts); usage for the capture-proxy token counts (the reported usage is Claude Code's own per-turn numbers); daily token budget and concurrent-session limits are checked only when a session starts, not on each turn; Weft depends on the layer as a local folder (`file:../../enterprise-layer/...`), so packaging needs the SDK published or vendored. To decide: whether each reply distillation counts as an agent session (today it does: it is policy-checked and audited like one, and counts towards the concurrent-session limit while the turn runs); whether a refused turn should skip distilling. The engine's plan approval stores "Ask before shell" before the guard can refuse it (core, left as is).
- [x] **New chats start in Full access** (decided 2026-12-13). New folders and git repos default to the Full access level, and a chat with no folder starts in Full access in the home folder. A folder saved with another level keeps it. Open question: approving a plan still drops the chat to Ask before shell (`PLAN_APPROVED_MODE` in `src/core/engine.ts`), not back to the mode it had before.
- [x] **Importance applies forward only** (done 2026-12-13; rules in `docs/spec.md`, Filtering). Moving a category's slider today re-filters that category in every reply (one global value per category in `S.importance`, `ui/src/state.js`). Wanted: each reply keeps the value it was shown with. Moving a slider changes that reply only, and becomes the default for replies that come after. Earlier replies don't change.
- [x] **No title bar or menu bar** (done 2026-12-13). The Windows title bar and the File / Edit / View / Window menu are gone; "Expand all" is dropped. First built as our own minimize / maximize / close at the right end of the tab strip, then switched the same day to the system's own buttons (`titleBarOverlay` in `src/electron/main.ts`), to keep Windows 11 snap layouts: they're in the tab strip's colors, over its right end, or over a band above Side Ask when it's open. The tab strip (and that band) drag the window. macOS keeps its title bar.
- [x] **Markdown files open as a rendered preview** (done 2026-12-13; links to other files in the folder open them in a tab). Today every file opens as highlighted source (`ui/src/components/file.js`). For `.md` files, show it the way a Markdown preview does: headings, lists, tables, links. The raw text could stay behind a "Source" toggle. Other file types stay as they are for now.
- [x] **File tree like VS Code's** (done 2026-12-13: a Lists / Files switch at the top of the left rail). Browse the connected folder or repo as a folder tree you can expand and collapse, with file icons, and open a file in a tab by clicking it. The backend already has `listFiles` (a flat list, used today only by the composer's attach picker), so this is mainly UI.
- [ ] Follow-ups from the four above:
  - The window buttons' colors and height are fixed in `src/electron/main.ts` (`WINDOW_CONTROLS`), copied from the design tokens and the tab strip's height: change them together. Zooming the page (Ctrl+=) grows the strip but not the buttons. macOS keeps its own title bar (untested there). The left rail's top doesn't drag the window.
  - Images in a Markdown preview don't load (relative paths resolve against the app, and the page only allows its own images). Same-page `#anchor` links do nothing (headings get no ids).
  - The file tree doesn't say when the folder has more than 5,000 files (`listFiles` drops the `truncated` flag) and doesn't show empty folders. No arrow-key navigation yet.
  - Per-reply Importance values and the defaults' history live in the window's localStorage, not with the chat, so they don't follow a chat to another machine or data folder. The history keeps the last 1,000 changes; replies older than that use the oldest kept defaults.
  - Pre-existing: `readFile` doesn't apply the folder's ignore patterns, so a Markdown link to `.env` (or the attach picker) can still open an ignored file. It can't leave the folder.
- [ ] **See what Claude Code sends.** A panel that shows a chat's first request in parts: the system prompt, each tool definition with its size, and the reminders added before your first message (your CLAUDE.md files, attribution, account context). It's all in the chat's captured `api.jsonl` already. Overlaps the "raw API exchanges" panel in section 3.
- [ ] **Edit what Claude Code sends (only if decided: this breaks the "Claude unchanged" rule).** The SDK allows: adding text to the end of Claude Code's prompt (`systemPrompt.append`), replacing the prompt entirely (custom prompt), and choosing which tools are sent (`tools` / `disallowedTools`). Applies to new chats only, because a chat's system prompt is recorded on its first request. The billing header isn't ours to change. Size, from a real first request (2026-12-12): system prompt 7.4K characters; tool definitions 43.8K characters (PowerShell alone 10.3K); reminders in the first message 8.3K.

- [x] **Notifications** (done 2026-12-17, spec section 5). A chat that needs you, finishes or fails while you're looking elsewhere notifies once: the system's notification in the desktop app, the editor's in VS Code. Follow-ups:
  - Not seen yet on macOS or Linux, or with a packaged Windows build (its AppUserModelId `com.weftcode.weft` must match the installer's).
  - A failover that couldn't continue, followed by a queued message that went out fine, notifies only the failure.

## 6. Claude Code chats in Weft ✅ done 2026-12-13

Spec in `docs/spec.md` (section 3); code in `src/import/`, `ui/src/claude-code-import.js`, `ui/src/components/import-chats.js`. Offered once per user; imports every Claude Code chat Weft doesn't have (not test runs in temp folders), resumable; distilling everything distills up to four replies at a time across chats (was two for everything; one place stays free for live replies), queues six chats at a time, and picks up again after a restart. Chat files are read one at a time, so the app stays responsive. A dry run on this computer found 22 chats with 302 replies in 9 folders (0.8 s to find, 1 s to import, 48 MB).

Follow-ups:
- [x] No way to run it again later (e.g. for chats made in the terminal since). Done 2026-12-15 without a button: after the import, Weft keeps up by itself (watches Claude Code's folder, looks it over every two minutes); new chats come in and chats it has get the turns they had in Claude Code since. Distilled when opened, never all at once.
- [ ] Imported turns have no token counts or cost (Claude Code's files have usage per message; not added up yet).
- [x] A chat still open in a terminal is imported as it was then. Its later turns now come in once each is finished (see above). Still open: typing in both places at the same moment makes two branches of one Claude Code session; Weft shows the turns of both, in the order it found them.
- [ ] Keeping up doesn't update a chat's title when you rename it in Claude Code later (`/rename`), so a name you gave it in Weft isn't overwritten.
- [ ] A turn taken in while it looked finished (its file quiet for 30 s, Claude's last step an answer) and that then went on misses the rest; a turn-end mark in Claude Code's file, where present, settles it. (A turn waiting on a tool's result now waits up to a day; work after a background-task notice is a turn of its own, so it's no longer lost.)
- [ ] Keeping up reads a changed chat file whole, including chats run in Weft (whose turns it then finds it has). Reading only what was added since (by byte offset) would make long chats cheaper.
- [ ] Only one Weft per data folder keeps up (a lock); the other VS Code windows don't hear of turns it brings in until a chat is reopened. Two windows changing the chat list at the same instant can still lose one change (it's read, changed and written, not locked).
- [ ] A forked Claude Code chat imported before 2026-12-17 got the session of the chat it was forked from (its file starts with that chat's entries). Keeping up now reads that chat's file into it too, so it gets the other chat's later turns. Rare; deleting and re-importing it fixes it.
- [ ] Users who imported before keeping up existed start keeping up from the upgrade: Claude Code chats started between their import and the upgrade aren't brought in (they can't be told apart from chats deleted in Weft).
- [ ] Users who declined aren't offered the import again, so nothing is kept up for them.
- [ ] If the app crashes mid-import, the chats already in stay, but no answer is saved: the question comes back (offering the rest) and those first chats aren't part of "distill everything" (they're distilled when opened).
- [ ] Distilling everything keeps each imported chat loaded in the engine after its replies are distilled, so quitting writes a "closed" event into each of them (harmless, but it grows their files a little and sends many events to the window at quit).
- [ ] Distilling goes to the chat's folder; a chat whose folder is gone or moved can't be distilled (it stays a plain list).
- [x] The Electron test now points `CLAUDE_CONFIG_DIR` at a temp folder (so its chats stay out of `~/.claude` and no import is offered). Ran 2026-12-13: all steps pass except the two Side Ask steps (see Tech debt). Its tab count now looks only at the tab strip (the Lists/Files switch is tabs too).

## 5. Tech debt

- [ ] The Electron UI test (`npm run test:app`) now passes `WEFT_AGY_COMMAND` so the app runs `test/fake-agy.mjs` instead of the real `agy` (2026-12-13, not run yet: Electron couldn't run where it was written). Run it once and tick this. Since 2026-12-13 the test keeps its data in a temp folder (`WEFT_USER_DATA`); before that it wrote to the real app data on Windows.
- [ ] Try the switch at Claude's limit against the real `agy` and a real claude.ai plan limit (only fakes so far: `test/failover.test.mjs`). Check that agy honours the deny rules in Read + Edit, and how its own usage limit shows (the adapter doesn't detect agy limits; a chat on agy that hits one just stops with agy's error).
- [ ] `send()` can double-send if called twice quickly (pre-existing race in `src/core/engine.ts`).
- [ ] Make `npm test` strip inherited `CLAUDE*` env vars itself. Running from inside a Claude Code session makes nested Claude report "Not logged in".
- [ ] First `npm run dev` exited with code 4 after "Downloading Electron binary…" and no logs. `npx electron .` worked. Find out why.

## Parked (not now)

- **Send only what matters:** start a fresh Claude Code session from pinned category items instead of carrying the whole chat. Note: Claude Code already uses the 1-hour cache, so the main reason would be focus and control, not cost.
- **Own engine:** if ever, fork an open-source CLI (Codex CLI, Gemini CLI) behind the existing adapter layer; never copy Claude Code.

## Decided against

- Summarized thinking.
- Adding a "reply as a list" instruction to Claude's system prompt (breaks the "Claude unchanged" rule).
