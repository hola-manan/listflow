# Weft

A desktop app around Claude Code. Claude runs exactly as it does in the
terminal; Weft changes only what you see. Each reply is distilled into what
needs you, what was built, findings, next steps and fixes, and every token
that goes in or out is yours to process. What it shows and why: `docs/spec.md`.

```
┌ ui/ ─────────────────────────────────────────────────────────────┐
│ Your Weft screens (Preact + htm, Tailwind with your tokens)       │
│ talks only to window.claude  (API.md)                             │
└───────────────┬──────────────────────────────────────────────────┘
                │ events ↑  commands ↓        (src/electron/)
┌ src/core/ Engine ─────────────────────────────────────────────────┐
│ many chats at once · Side Ask branches · JSONL logs               │
│ ├─ src/adapters/   claude.ts (Agent SDK), antigravity.ts (agy)    │
│ ├─ capture proxy per chat ──► api.anthropic.com (raw traffic,     │
│ │    processed history, 1-hour cache)                             │
│ ├─ src/processors/ YOUR logic: structure replies, tokens, memory  │
│ └─ src/categorize/ distills finished replies with the chat's agent    │
└───────────────────────────────────────────────────────────────────┘
```

## Run it

You need Node 20+ and git. Replies are distilled by the chat's own agent, so
Claude Code alone is enough. For Side Ask on Antigravity and switching to
Antigravity when Claude hits its limit, have the Antigravity CLI (`agy`) on
your PATH and signed in when the app starts. Without it, Side Ask runs on a
read-only fork of the Claude session instead, and a chat that hits Claude's
limit just stops with the error.
To use an agy that isn't on your PATH, set `WEFT_AGY_COMMAND` to its path
(or a JSON array, such as `["node", "test/fake-agy.mjs"]` for the test fake).

```bash
npm install
npm run dev          # builds, then opens the app
npm run dev:lean     # Weft Lean: the same app with the tokens saved up front
```

Weft Lean is for showing developers both apps and keeping the one they prefer.
Replies, distilling and every feature are Weft's; Lean adds the tokens
processed history saves: a total in the left rail, a strip above each chat,
a line under each reply and a "How it's counted" dialog. It has its own name
and data folder, so both apps can run side by side without sharing chats.

While you're developing (the app isn't packaged), a **Restart** button at the
right end of the tab strip runs `npm run build` and reopens the app, so
changes to the UI, the engine or the main process show without the terminal.
If the build fails, the app stays open and shows the end of the build output.
Running chats are stopped, as when you close the window. The reopened app is
no longer attached to the terminal you started it from: its logs don't show
there and Ctrl+C doesn't stop it (close the window instead).

To sign in, open ⚙ (bottom left) and paste an Anthropic API key, or set
`ANTHROPIC_API_KEY`. With no key, the app uses your existing `claude login`.

Other commands:

```bash
npm run ui:preview   # the UI in your browser with a fake engine, for design work
npm run cli -- "explain this repo" --cwd ../project   # same engine in the terminal
npm run analyze      # token summary across all chats
npm test             # engine end-to-end test against a fake API (no key needed)
npm run test:app     # drives the real app window (Linux: prefix with xvfb-run -a)
```

## What's in the app

| Part | What it does |
|---|---|
| **Window** | No title bar or menu bar. Drag the window by the empty part of the tab strip. On Windows and Linux the system's own minimize / maximize / close (with Windows 11 snap layouts) sit in the top-right corner in the app's colors; macOS keeps its usual title bar. |
| **Tabs** | Several chats run at once. Files open as read-only, highlighted tabs; Markdown files open as a rendered preview, with a Source switch, and links to other files in the folder open them in a tab. A coral dot means a chat is waiting for you. |
| **Files** | The switch at the top of the left rail shows the connected folder as a tree: expand and collapse folders, click a file to open it. It refreshes when a turn ends, or with ↻. Files matching the folder's ignore patterns aren't shown. |
| **Distilled replies** | When a turn ends, its reply shows straight away as a split list. The chat's own agent then reads the whole turn (prompt, notes between steps, tool calls, their results, final reply) on a cheap model at low effort (Haiku for Claude Code, Gemini 4 Hydrogen (low) for Antigravity; ⚙ Settings can pick another agent or model), and the reply switches to categories: **Needs you**, **What it built**, **Findings** (discoveries folded), **What's next**, **Bugs & fixes** (its own fixed mistakes folded to a count). Each item quotes the turn; a quote not found word for word is labelled. **See original reply** is always at the bottom. Every reply is distilled; replies that finished undistilled (or whose distillation failed) are distilled when you open their chat. Distilling sends each turn to the distilling agent's vendor (Anthropic for Claude Code, Google for Antigravity). |
| **Importance sliders** | One per category in every reply, 1–5. They apply forward only: moving one changes that reply, and the value becomes the default for replies after it; earlier replies keep theirs. The whole-chat view shows and sets the current defaults. Items without a score always show. |
| **Whole chat** | Switch at the top of a chat: everything built and found so far, plus the questions and next steps no later turn has settled. |
| **Agents** | Pick Claude Code or Antigravity per chat in the composer's agent menu. The new agent gets the chat so far as a transcript; going back to one the chat ran on before resumes its own session, model and permissions, and it gets only what happened while it was away. |
| **Switch at Claude's limit** | When Claude Code stops at its usage limit, a rate limit (after Claude Code's own retries) or out of credits, the chat moves to Antigravity with the chat so far and your cut-off request runs again there. A note in the chat says why and when Claude's limit resets. While Claude is known to be at its limit, other chats start on Antigravity without trying Claude first. Your first message after the reset time moves the chat back to Claude. Both are on by default and can be turned off in ⚙ Settings (`autoSwitchToAgy`, `switchBackToClaude` in `settings.json`). Moving sends the chat to Google. |
| **Processed history** | From a chat's second turn, Claude gets each earlier turn as a short entry (what you asked, then the items distilled from the reply that score 4 or 5; Bugs & fixes and narration left out) instead of every message, tool call and tool result. Your next message waits until the last replies are distilled. The cutoff is set per category in ⚙ Settings. The turn in progress is never changed. Claude's prompt cache is kept for an hour. Both are on by default and can be turned off in ⚙ Settings. See [Processed history](#processed-history). |
| **Composer** | Attach files from the connected folder, pick agent, model and effort, set permissions (Full access / Read + Edit / Ask before shell / Read-only), Send or Stop. While a reply runs, Enter (or Queue) queues your message; queued messages show under the reply and go out together when it ends, once its reply is distilled (see Processed history, and `docs/spec.md` section 4). New chats start in Full access unless the connected folder's access level says otherwise; with no folder they run in your home folder. |
| **Permission card** | In Read + Edit, Ask before shell or Read-only mode, when Claude wants to run a command or edit a file, you get Allow / Always allow / Deny, right in the chat. |
| **Question and plan cards** | When Claude asks mid-task (`AskUserQuestion`), pick an option, type your own, or Skip; your answer goes back to Claude. When it asks to approve a plan (`ExitPlanMode`), read the plan, then Approve or Keep planning with feedback. Only you answer these, in every permission mode. |
| **Slash commands and skills** | Type `/` at the start of a message for the chat agent's commands: Claude Code's own (`/compact`, `/init`, `/context`, …) and every skill and command it can use, the user's (`~/.claude/skills`, `~/.claude/commands`), the project's (`.claude/`) and those of installed plugins, marked *skill*. ↑/↓ to choose, Tab to complete, Enter to run one that takes nothing after its name. The message goes to Claude Code as written, which runs it. `/model`, `/effort`, `/clear` and `/rename` are left out (Weft's own controls do those), as are Claude Code's terminal-only commands. Antigravity has no slash commands. |
| **Pasted images** | Paste (or drop) an image into the composer or Side Ask: it shows as a thumbnail, and goes to Claude inside the message (PNG, JPEG, GIF or WebP, up to 5 MB). The image is saved in Weft's data folder (`images/`), and the message names its path, so Antigravity can open it too. Click a thumbnail to see it full size. |
| **Side Ask** | Off-record questions in the right drawer, answered by Antigravity (`agy`). Its first question carries the chat's whole transcript (prompts, replies, tool calls and results); follow-ups carry only what the chat added since. It runs read-only, and nothing goes back into the chat. |
| **Connect folder** | Sets the folder new chats work in, with ignore patterns and an access level (Full access by default). |
| **Connect Git** | Clones from GitHub, GitLab, Bitbucket or SSH using your own git credentials, into `~/Weft/repos/<name>` (`<owner>-<name>` when another repo already has that name), with submodules. The repo's default branch is picked first, or you choose one. Connecting a repo again brings it up to date; uncommitted changes and local commits are never touched. Closing the dialog stops a clone. Recent repos are remembered. |
| **Claude Code chats** | The first time the app starts, it offers (once) to bring in the chats you had in Claude Code (`~/.claude/projects`). They appear in Recent lists with their titles and folders, and sending a message continues one where it left off. You choose whether every imported reply is distilled right away (three replies at a time across chats, so your live chats keep a free place; progress in the left rail) or as you open each chat. After that, Weft keeps up: chats you start in Claude Code later show up by themselves, and turns you have in Claude Code with a chat Weft has are added to it (distilled when you open it). |
| **Recent lists** | Saved chats. Reopening one redraws it from the logs and resumes its Claude session. |
| **Notifications** | When a chat needs your answer (a permission, a question or a plan to approve), finishes, or fails, and you're in another tab or another app, your system shows a notification; click it to go to the chat. Messages queued behind a turn give one notification, when the last is done. Nothing for Side Ask or a turn you stopped. On by default; ⚙ Settings, **Notify me about chats** (`notifications` in `settings.json`). In the VS Code extension they're the editor's own notifications. |
| **Keyboard shortcuts** | New chat, closing and switching tabs, the prompt box, Stop, moving through a reply's items, the sidebars and the dialogs. **?** or Ctrl+/ (⌘/ on a Mac) lists them, and so does the keyboard button next to ⚙ Settings. See [Keyboard shortcuts](#keyboard-shortcuts). |

## Keyboard shortcuts

Mod is ⌘ on a Mac and Ctrl on Windows and Linux. Shortcuts with Mod work while you type; the plain keys (J, K, /, ?) only when you're not in a text box, so they still type there. While a dialog is open, only its own keys work (Esc closes it).

| Keys | What it does |
|---|---|
| Mod+N or Mod+T | New chat |
| Mod+W | Close tab. A chat that's still working or waiting for you asks first, because closing its tab stops it. Holding the keys down closes one tab, not all. |
| Ctrl+Tab / Ctrl+Shift+Tab, or Mod+Shift+] / Mod+Shift+[ | Next / previous tab |
| Mod+1 … Mod+8, Mod+9 | Go to tab 1 to 8, or the last tab |
| Mod+L or / | Go to the prompt box |
| Enter / Shift+Enter | Send / new line (in the prompt box) |
| Mod+. or Esc | Stop the reply in progress (Esc only in the prompt box, and not while one of its menus is open) |
| J / K | Next / previous item in the replies. With no item chosen, J starts at the first one on screen. Enter or Space opens or closes it. |
| Mod+B | Show or hide the left sidebar |
| Mod+Shift+E | Switch the left sidebar between Lists and Files |
| Mod+J | Open Side Ask and type in it; press again while typing there to close it |
| Mod+O / Mod+Shift+G / Mod+, | Connect folder / Connect Git / Settings |
| ? or Mod+/ | The shortcuts list |

They're defined in `ui/src/keys.js` and run by `ui/src/shortcuts.js`. The app's menu (`setAppMenu` in `src/electron/main.ts`) is Electron's default without Close Window, whose Cmd+W / Ctrl+W used to close the whole app and stop every chat; copy, paste, undo, zoom, reload, developer tools, minimize and quit keep their usual keys. Copy, paste, undo, select all and moving by word in text boxes are never taken over.

## Your processing (the point of all this)

Processors live in `src/processors/` and are listed in `src/processors/index.ts`.
Each one is an object with any of these hooks (`src/core/processor.ts`):

| Hook | Gets | Can |
|---|---|---|
| `structure(turn)` | the finished turn: final text, all events, raw API calls, files changed, tokens | **return the list to display** right away: items, facts, `scores.importance` |
| `refine(turn, ctx, shown)` | the same, after the list is shown and the chat is free | **return a better list** (e.g. distilled by another model); `shouldRefine(turn)` says whether to run |
| `onPrompt(prompt)` | your prompt before sending | rewrite it (e.g. inject project memory) |
| `onEvent(event)` | every event live, including stream chunks | observe |
| `onApiExchange(ex)` | every raw API request and response, with token usage | observe |
| `onTurnEnd(turn)` | the whole turn, after structuring | observe (e.g. update project memory) |
| `processTurn(turn)` | the finished turn (main chats only) | **return `{ user, assistant }`**: what Claude gets of this turn from now on. First processor that returns wins; otherwise the distilled items (see [Processed history](#processed-history)). Runs in the background; keep it deterministic |
| `onToolRequest(req)` | a permission request (not Claude's questions or plan approval) | return `'allow'` / `'deny'` |

`ctx.publish(data)` sends anything to the UI as a `processor.output` event.
`ctx.outDir` is a folder of the processor's own.

For `structure`, the first processor that returns a result wins. If none does,
the built-in default splits the reply at its headings or numbered points,
without scores. `src/processors/examples.ts` has `exampleStructurer`, which
scores items by diff size.

Included and on: `redact-secrets`, `auto-approve-reads`, `token-ledger` (CSV per
API call and per turn) and `chat-export` (a Markdown transcript per chat). Also
`sort-replies` (`src/categorize/`), which distills every main-chat reply with the
chat's own agent (or the one picked in ⚙ Settings) and keeps each chat's open
items in `processors/sort-replies/<chatId>.open.json`. It starts the distilling
agent when the turn begins, so its start-up overlaps the chat's work instead
of delaying the distillation. Nothing from the turn is sent until it ends. Each waiting
distiller holds about 100-150 MB of memory while the chat works. Claude Code distills
in a lean read-only session: only Read and Grep, no CLAUDE.md, hooks or MCP
servers, and nothing saved to `~/.claude/projects`.

## Where data goes

App data is in your user-data folder:
- macOS: `~/Library/Application Support/weft/data`
- Windows: `%APPDATA%\weft\data`
- Linux: `~/.config/weft/data`

The CLI uses `~/.weft`.

Weft used to be called Listflow. The first time Weft starts, it moves the old `listflow` folder (and the CLI's
`~/.listflow`) to the new name, so chats and settings stay. Close Listflow first: while it has the folder open, Weft
asks you to close it and quits. On macOS an API key saved by Listflow can't be read after the move; enter it again in
Settings.

```
chats.json                     chat index (title, folder, agent session id)
chats/<chatId>/events.jsonl    every event except stream chunks
chats/<chatId>/api.jsonl       every raw API call: full request as sent (system prompt,
                               tools, history), rebuilt response, SSE, usage, and
                               `rewrite`: how processed history changed it
chats/<chatId>/processed-history.jsonl
                               one entry per finished turn, append-only: what
                               Claude gets of earlier turns
processors/<name>/             your processors' output
project.json, recent-repos.json
```

With the enterprise layer on, `enterprise-state.json` (cached policy, unsent audit and usage events, the encrypted refresh token) sits next to `data/`.

## Enterprise layer (off by default)

Weft can run under a company's enterprise server (`../../enterprise-layer`; its `docs/integration-guide.md` and `docs/plugin-contract.md`). It turns on when an organization's server URL is set, through the `WEFT_ENTERPRISE_URL` environment variable (for IT to set on managed machines) or `enterpriseUrl` in `settings.json`. With neither set, nothing below runs and Weft works as it always did.

When it's on (all in `src/enterprise/`, which wraps the agent adapters; the engine and Claude Code run as before):
- **Sign-in:** Settings, Organization. A short code, confirmed in the browser with the company's single sign-on. The refresh token is encrypted with your OS keychain in `enterprise-state.json` in the user-data folder.
- **Policy before each agent session:** the server checks the agent, model, permission level, repository and limits on the first message of each session (main chats, Side Ask and the distiller). A refused session never starts the agent, and the turn ends with the reason. Later turns re-check the cached policy, so policy changes and sign-out apply from the next message. The permission picker only offers the levels the policy allows, and new chats start at the most it allows.
- **Policy before each command:** a Claude Code `PreToolUse` hook checks every shell command against the policy's blocked commands, in every permission mode including Full access. Antigravity has no such hook, so under the enterprise layer it runs no commands at all (`command(*)` is denied, and Full access runs as Read + Edit). A chat that moves to Antigravity, by hand or at Claude's limit, goes through the same session check, at the most the policy allows for Antigravity.
- **Reply distilling is licensed:** the structurer runs only when the license includes `structurer` (and the org's admin hasn't switched it off).
- **What's sent:** session details only: who signed in, each session's agent, model, permission level, repository id (`host/owner/name` from the git remote, or `local/<folder>`) and outcome, permission and model changes, and per-turn tokens, cost and duration. Never prompts, replies, commands, file paths or file contents, whatever the org's prompt-capture setting is. Token counts leave out cache reads, so a daily token budget measures new work.

Where this departs from the layer's integration guide, and why:
- Commands are checked with the contract's `evaluateCommand`, not the SDK's `checkCommand`: the SDK's version records each blocked command's text in the audit log, which is more than session details.
- The check is a `PreToolUse` hook, not `canUseTool` as the guide suggests: Claude Code skips `canUseTool` in Full access and for tools your settings already allow. The hook still runs when a cloned repo's settings set `disableAllHooks` (tested).
- Weft sends permission levels as ladder names (`read-only` … `full-auto`), because its Antigravity modes don't match the layer's `PERMISSION_MAP`. Antigravity is refused at Full access, since its commands can't be checked first.

Limits: the server URL comes from an environment variable or the user's own `settings.json`, so a user can remove it and switch the layer off; IT-managed config that users can't change (registry, macOS profile) isn't done. A turn is refused when the session is refused, so a daily token budget or the concurrent-session limit stops new sessions, not turns in a running one.

## Antigravity

`src/adapters/antigravity.ts` runs `agy --input-format stream-json
--output-format stream-json -p ""`: one process per chat or side thread, one
turn per stdin line, so follow-ups keep the conversation. It runs Side Ask, the
reply distiller for its own chats, and main chats (picked by hand, or after Claude's limit). agy
can't fork a Claude session, so the engine sends the main chat as a transcript
(`src/core/side-context.ts` for Side Ask, `src/core/handoff.ts` when a chat
moves to another agent). The transcript goes through your processors'
`onPrompt` first, so `redact-secrets` runs over it. That only masks key
patterns (`sk-…`, `AKIA…`). Everything else the main agent saw goes to Google,
including the full output of every file read and command.

agy cuts a message off at about 190 KB before its model sees it. Longer
transcripts are inlined from the newest end (up to 120 KB), and the whole
transcript is saved to `chats/<sideChatId>/main-chat-*.md`; agy is told to read
that file for anything left out.

agy has no live permission prompts here, so permissions are fixed per process
with deny rules in `--settings`. Side Ask, Read-only and Ask before shell deny
`write_file(*)`, `command(*)`, `mcp(*)` and `execute_url(*)` (checked against
agy 1.5.8: new files, edits of existing files, deletes and commands are all
refused), so in Ask before shell Antigravity can only read. Read + Edit runs
`--mode accept-edits` and denies commands, MCP and URLs. Full access runs
`--dangerously-skip-permissions` with no deny rules. File reads and web
searches still work. agy applies deny rules before any allow rules you have.
agy sometimes fails to open a conversation ("empty conversation id"), and the
adapter retries that up to twice. Each answer can take 20–40 s, which is mostly
agy starting up.

### How the switch at Claude's limit works

- **Spotting the limit** (`src/adapters/claude-limits.ts`): the assistant
  message Claude Code writes in place of a reply carries `error: 'rate_limit'`
  or `'billing_error'`; its text is matched against the SDK's own list of usage
  limit messages (`USAGE_LIMIT_ERROR_PREFIXES`) for older versions; the reset
  time comes from the SDK's `rate_limit_event`. Overloaded servers (529) aren't
  limits: Claude Code retries those. The adapter emits `agent.limit`.
- **Moving** (`src/core/engine.ts`): when a main chat's turn ends at a limit,
  the engine closes the Claude session, points the chat at Antigravity, emits
  `agent.switched` and sends the cut-off request again (`turn.start.retryOf`)
  with the chat so far. The cut-off reply isn't distilled. A usage limit with a
  reset time is remembered (store state `agent-limits`), so other chats go to
  Antigravity first until then.
- **Going back**: the first message after the reset time moves the chat back
  to Claude, which resumes its own session with a transcript of what
  Antigravity did meanwhile. A limit with no reset time (an API rate limit) is
  not remembered and the chat stays on Antigravity; pick Claude in the agent
  menu to go back.
- **Permissions**: each agent keeps the chat's mode it had there. Under the
  enterprise layer, Antigravity never runs above what the policy allows it
  (never Full access); the note in the chat says so.

Tested with the fake agy (`test/fake-agy.mjs`), a scripted stand-in for Claude
that reports a usage limit with a reset time, and the real Claude Code runtime
against a fake API that answers 429 (`test/failover.test.mjs`). Not tested
against the real `agy` or a real claude.ai plan limit.

## Processed history

Claude Code sends Claude the whole conversation on every call: every earlier
prompt, reply, tool call and tool result. Weft sends what matters instead.

- **After each turn is distilled** (decided 2026-12-15), it becomes one entry:
  your message, then the distilled items whose importance passes the cutoff for
  their category, grouped as Needs you, Built, Findings and Next steps (title,
  file, evidence and the quote). The cutoff is 4 (scores 4 and 5) for each,
  and can be set per category in ⚙ Settings (`historyMinImportance`). Left
  out entirely: Bugs & fixes (own and preexisting, whatever the score), items
  with no score, the distiller's one-line summary, and everything the distiller
  doesn't make an item of (narration, tool calls and output, thinking). Your
  answers to Claude's questions and plans during the turn stay. Entries are
  appended to `processed-history.jsonl` and never edited, so a new cutoff
  applies to replies distilled after it. A processor's `processTurn` hook can
  replace this.
- **Waiting for the distillation:** a message sent while an earlier reply is still
  being distilled waits for it (the chat shows "waiting"). Undistilled earlier
  replies are queued then too, and a failed distillation gets its second try. After
  5 minutes the message goes anyway, with the raw history. With more than 3
  replies to distill (an old or imported chat), it doesn't wait: it goes with
  the raw history while they're distilled. Stop cancels the waiting message and
  puts it back in the composer, with any messages queued after it, in the
  order you wrote them.
- **A turn that can't be distilled** (no agent can distill, distilling is
  off for the organization, the reply was empty, or both tries failed) goes as
  your message and Claude's final reply, without a work log.
- Entries made before 2026-12-15 (the answer and a work log) are replaced by
  a new entry once, so each chat's cache is rebuilt once.
- **At a turn's first call**, the capture proxy swaps the earlier turns in
  Claude Code's request for the processed entries, one user/assistant pair
  per turn, plain text. Claude Code's own start (the `<system-reminder>`
  blocks with CLAUDE.md and the environment message) is kept, and a short
  note tells Claude that earlier turns are condensed. The history is fixed at
  that moment: every later call of the same turn gets exactly the same
  prefix, and the turn's own messages (tool calls, results, thinking) go
  through untouched. That keeps the cache valid and Claude's thinking blocks
  valid, since they are tied to everything before them.
- **Cache:** a cache marker goes after the processed history, so the next
  call (and the next turn, whose history only grows at the end) reads it from
  cache. The system prompt, the tools and the processed history ask for 1 hour
  (`ttl: "1h"`). The turn's own messages keep the default 5 minutes: the next
  turn sends this turn as its short entry, so its raw messages are never read
  again once it ends, and within the turn most calls read the one before it
  within seconds. A pause of more than 5 minutes inside a turn (a long
  subagent or command, a permission prompt left open) lets the turn's entry
  expire, so the next call writes the turn's messages again (1.25x) instead of
  reading them (0.1x). If Claude Code's request has no marker in the turn's
  own messages, one goes on the newest block that can take one, so the
  5-minute entry follows the turn through its tool calls. At most 4 markers in all, 1-hour ones first.
  Writing a 1-hour entry costs 2x the input price (5 minutes: 1.25x); reading
  costs 0.1x of the input price on most models either way. So each turn pays
  2x once, for its new entry, and 1.25x for its own work:

  | Next turn | Written at 1 hour | Written at 5 minutes |
  | --- | --- | --- |
  | System prompt, earlier entries | nothing (read) | |
  | The entry for the turn just finished | yes | |
  | The new turn's own messages | | yes |

  With processed history off (or on Side Ask), the next turn sends this turn
  as it is, so every marker asks for 1 hour, as before. Turn **Keep Claude's
  cache for an hour** off to go back to 5 minutes, where Claude Code's own
  markers are left as they are.
- **Falls back to the raw history** when an earlier turn's entry isn't
  ready yet (its distillation didn't finish within 5 minutes, or was stopped), when processed history is off, on a chat's first turn, and on
  Side Ask. `turn.end` says which (`history.mode`, `history.reason`).
- Only the main agent's calls are changed. Subagents, compaction's own
  summary call and title calls have a different system prompt and pass
  through untouched.

Choices worth knowing:

- **Resume:** Claude Code's session file still holds the raw history. The
  proxy rewrites every turn, so a resumed chat (after a restart) still sends
  processed history.
- **Claude Code's auto-compaction** runs much less often, because the history
  Claude sees is smaller. If it does run, its summary call passes through
  raw, and the next turn sends the processed history in place of the summary.
- **A turn cut off by a limit** that ran again on Antigravity is left out
  (the retry holds the same request). A turn that was stopped, failed or
  never finished is kept, and its entry says so.
- **Back on Claude after Antigravity:** that first turn also carries the
  Antigravity transcript, as before, so what happened there appears twice on
  that turn only.
- **Not kept in processed history:** images and files Claude read (only
  their paths), and deferred-tool references from earlier turns, so Claude
  may look up a deferred tool again.
- The two settings are read at each turn's start. With traffic recording,
  processed history and the 1-hour cache all off, the proxy doesn't run;
  turning one back on restarts the agents.

Tested with the real Claude Code runtime against a fake API that records what
Claude Code sends (`test/processed-history.e2e.mjs`) and with unit tests
(`test/processed-history.test.mjs`). Not tested against the real API with a
real account, or in the packaged desktop app.

## Adding Codex or Cursor later

Write an adapter in `src/adapters/` that implements `AgentAdapter`
(`src/core/adapter.ts`): start a session, send prompts, and emit the normalized
events. Register it in `src/adapters/index.ts`, and it appears in the agent
picker. Each adapter declares its capabilities. Agents that can't use the
capture proxy (`captureProxy: false`) give you only the token counts they
report. Agents without live permission prompts (`livePermissions: false`) need
their permissions set before they start.

## Changing the design

- Colours, type and spacing come from `tailwind.config.cjs`, made from
  `weft_design_system.md`.
- Components are in `ui/src/components/`.
- After editing, run `npm run build:ui`, or use `npm run ui:preview` and
  refresh the browser.

## Notes

- **Privacy:** the proxy only listens on 127.0.0.1 and never logs headers, so
  your key isn't stored. Request bodies *are* logged, and they contain your code
  and chats. You can turn traffic capture off in ⚙. Processed history is
  stored next to the chat's events and never leaves your machine except as
  part of Claude's requests.
- **Side Ask sends the chat to Google:** with agy installed, every side
  question sends the main chat's transcript (prompts, replies, tool inputs and
  outputs, including file contents) to Antigravity. So does moving a chat to
  Antigravity, by hand or when Claude hits its limit (turn that off in ⚙).
- **Distribution:** before sharing the app, use API-key-only sign-in.
  Anthropic doesn't allow third-party apps to offer claude.ai login unless
  approved. If you package it with electron-builder, unpack the SDK from the
  asar (`asarUnpack: ["node_modules/@anthropic-ai/**"]`) or set
  `WEFT_CLAUDE_EXECUTABLE`.
