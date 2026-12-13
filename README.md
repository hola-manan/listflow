# Listflow

A desktop app around Claude Code. Claude runs exactly as it does in the
terminal; Listflow changes only what you see. Each reply is sorted into what
needs you, what was built, findings, next steps and fixes, and every token
that goes in or out is yours to process. What it shows and why: `docs/spec.md`.

```
┌ ui/ ─────────────────────────────────────────────────────────────┐
│ Your Listflow screens (Preact + htm, Tailwind with your tokens)   │
│ talks only to window.claude  (API.md)                             │
└───────────────┬──────────────────────────────────────────────────┘
                │ events ↑  commands ↓        (src/electron/)
┌ src/core/ Engine ─────────────────────────────────────────────────┐
│ many chats at once · Side Ask branches · JSONL logs               │
│ ├─ src/adapters/   claude.ts (Agent SDK), antigravity.ts (agy)    │
│ ├─ capture proxy per chat ──► api.anthropic.com (raw traffic)     │
│ ├─ src/processors/ YOUR logic: structure replies, tokens, memory  │
│ └─ src/categorize/ sorts finished replies with agy (always)        │
└───────────────────────────────────────────────────────────────────┘
```

## Run it

You need Node 20+ and git. For Side Ask on Antigravity and for sorted replies,
have the Antigravity CLI (`agy`) on your PATH and signed in when the app
starts. Without it, Side Ask runs on a read-only fork of the Claude session
instead, and replies stay as a plain split list.

```bash
npm install
npm run dev          # builds, then opens the app
```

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
| **Sorted replies** | When a turn ends, its reply shows straight away as a split list. Antigravity then reads the whole turn (prompt, notes between steps, tool calls, their results, final reply) and the reply switches to categories: **Needs you**, **What it built**, **Findings** (discoveries folded), **What's next**, **Bugs & fixes** (its own fixed mistakes folded to a count). Each item quotes the turn; a quote not found word for word is labelled. **See original reply** is always at the bottom. Every reply is sorted whenever agy is installed; replies that finished unsorted (or whose sort failed) are sorted when you open their chat. Sorting sends each turn to Google. |
| **Importance sliders** | One per category in every reply, 1–5. They apply forward only: moving one changes that reply, and the value becomes the default for replies after it; earlier replies keep theirs. The whole-chat view shows and sets the current defaults. Items without a score always show. |
| **Whole chat** | Switch at the top of a chat: everything built and found so far, plus the questions and next steps no later turn has settled. |
| **Composer** | Attach files from the connected folder, pick model and effort, set permissions (Full access / Read + Edit / Ask before shell / Read-only), Send or Stop. New chats start in Full access unless the connected folder's access level says otherwise; with no folder they run in your home folder. |
| **Permission card** | In Read + Edit, Ask before shell or Read-only mode, when Claude wants to run a command or edit a file, you get Allow / Always allow / Deny, right in the chat. |
| **Question and plan cards** | When Claude asks mid-task (`AskUserQuestion`), pick an option, type your own, or Skip; your answer goes back to Claude. When it asks to approve a plan (`ExitPlanMode`), read the plan, then Approve or Keep planning with feedback. Only you answer these, in every permission mode. |
| **Side Ask** | Off-record questions in the right drawer, answered by Antigravity (`agy`). Its first question carries the chat's whole transcript (prompts, replies, tool calls and results); follow-ups carry only what the chat added since. It runs read-only, and nothing goes back into the chat. |
| **Connect folder** | Sets the folder new chats work in, with ignore patterns and an access level (Full access by default). |
| **Connect Git** | Clones from GitHub, GitLab, Bitbucket or SSH using your own git credentials, into `~/Listflow/repos/<name>`. You choose the branch, and recent repos are remembered. |
| **Claude Code chats** | The first time the app starts, it offers (once) to bring in the chats you had in Claude Code (`~/.claude/projects`). They appear in Recent lists with their titles and folders, and sending a message continues one where it left off. You choose whether every imported reply is sorted right away (three replies at a time across chats, so your live chats keep a free place; progress in the left rail) or as you open each chat. |
| **Recent lists** | Saved chats. Reopening one redraws it from the logs and resumes its Claude session. |

## Your processing (the point of all this)

Processors live in `src/processors/` and are listed in `src/processors/index.ts`.
Each one is an object with any of these hooks (`src/core/processor.ts`):

| Hook | Gets | Can |
|---|---|---|
| `structure(turn)` | the finished turn: final text, all events, raw API calls, files changed, tokens | **return the list to display** right away: items, facts, `scores.importance` |
| `refine(turn, ctx, shown)` | the same, after the list is shown and the chat is free | **return a better list** (e.g. sorted by another model); `shouldRefine(turn)` says whether to run |
| `onPrompt(prompt)` | your prompt before sending | rewrite it (e.g. inject project memory) |
| `onEvent(event)` | every event live, including stream chunks | observe |
| `onApiExchange(ex)` | every raw API request and response, with token usage | observe |
| `onTurnEnd(turn)` | the whole turn, after structuring | observe (e.g. update project memory) |
| `onToolRequest(req)` | a permission request (not Claude's questions or plan approval) | return `'allow'` / `'deny'` |

`ctx.publish(data)` sends anything to the UI as a `processor.output` event.
`ctx.outDir` is a folder of the processor's own.

For `structure`, the first processor that returns a result wins. If none does,
the built-in default splits the reply at its headings or numbered points,
without scores. `src/processors/examples.ts` has `exampleStructurer`, which
scores items by diff size.

Included and on: `redact-secrets`, `auto-approve-reads`, `token-ledger` (CSV per
API call and per turn) and `chat-export` (a Markdown transcript per chat). With
`agy` installed: `sort-replies` (`src/categorize/`), which sorts every
main-chat reply and keeps each chat's open items in
`processors/sort-replies/<chatId>.open.json`. It starts its `agy` when Claude's
turn begins, so agy's start-up (about 8 s) overlaps Claude's work instead of
delaying the sort. Nothing from the turn is sent until it ends. Each waiting
agy holds about 140 MB of memory while Claude works.

## Where data goes

App data is in your user-data folder:
- macOS: `~/Library/Application Support/listflow/data`
- Windows: `%APPDATA%\listflow\data`
- Linux: `~/.config/listflow/data`

The CLI uses `~/.listflow`.

```
chats.json                     chat index (title, folder, agent session id)
chats/<chatId>/events.jsonl    every event except stream chunks
chats/<chatId>/api.jsonl       every raw API call: full request (system prompt,
                               tools, history), rebuilt response, SSE, usage
processors/<name>/             your processors' output
project.json, recent-repos.json
```

With the enterprise layer on, `enterprise-state.json` (cached policy, unsent audit and usage events, the encrypted refresh token) sits next to `data/`.

## Enterprise layer (off by default)

Listflow can run under a company's enterprise server (`../../enterprise-layer`; its `docs/integration-guide.md` and `docs/plugin-contract.md`). It turns on when an organization's server URL is set, through the `LISTFLOW_ENTERPRISE_URL` environment variable (for IT to set on managed machines) or `enterpriseUrl` in `settings.json`. With neither set, nothing below runs and Listflow works as it always did.

When it's on (all in `src/enterprise/`, which wraps the agent adapters; the engine and Claude Code run as before):
- **Sign-in:** Settings, Organization. A short code, confirmed in the browser with the company's single sign-on. The refresh token is encrypted with your OS keychain in `enterprise-state.json` in the user-data folder.
- **Policy before each agent session:** the server checks the agent, model, permission level, repository and limits on the first message of each session (main chats, Side Ask and the sorter). A refused session never starts the agent, and the turn ends with the reason. Later turns re-check the cached policy, so policy changes and sign-out apply from the next message. The permission picker only offers the levels the policy allows, and new chats start at the most it allows.
- **Policy before each command:** a Claude Code `PreToolUse` hook checks every shell command against the policy's blocked commands, in every permission mode including Full access. Antigravity always runs read-only in Listflow, so it can't run commands.
- **Reply sorting is licensed:** the structurer runs only when the license includes `structurer` (and the org's admin hasn't switched it off).
- **What's sent:** session details only: who signed in, each session's agent, model, permission level, repository id (`host/owner/name` from the git remote, or `local/<folder>`) and outcome, permission and model changes, and per-turn tokens, cost and duration. Never prompts, replies, commands, file paths or file contents, whatever the org's prompt-capture setting is. Token counts leave out cache reads, so a daily token budget measures new work.

Where this departs from the layer's integration guide, and why:
- Commands are checked with the contract's `evaluateCommand`, not the SDK's `checkCommand`: the SDK's version records each blocked command's text in the audit log, which is more than session details.
- The check is a `PreToolUse` hook, not `canUseTool` as the guide suggests: Claude Code skips `canUseTool` in Full access and for tools your settings already allow. The hook still runs when a cloned repo's settings set `disableAllHooks` (tested).
- Listflow sends permission levels as ladder names (`read-only` … `full-auto`), because its Antigravity modes don't match the layer's `PERMISSION_MAP`. Antigravity is refused at Full access, since its commands can't be checked first.

Limits: the server URL comes from an environment variable or the user's own `settings.json`, so a user can remove it and switch the layer off; IT-managed config that users can't change (registry, macOS profile) isn't done. A turn is refused when the session is refused, so a daily token budget or the concurrent-session limit stops new sessions, not turns in a running one.

## Antigravity (Side Ask)

`src/adapters/antigravity.ts` runs `agy --input-format stream-json
--output-format stream-json -p ""`: one process per side thread, one turn per
stdin line, so follow-ups keep the conversation. agy can't fork a Claude
session, so the engine sends the main chat as a transcript
(`src/core/side-context.ts`). The transcript goes through your processors'
`onPrompt` first, so `redact-secrets` runs over it. That only masks key
patterns (`sk-…`, `AKIA…`). Everything else the main agent saw goes to Google,
including the full output of every file read and command.

agy cuts a message off at about 190 KB before its model sees it. Longer
transcripts are inlined from the newest end (up to 120 KB), and the whole
transcript is saved to `chats/<sideChatId>/main-chat-*.md`; agy is told to read
that file for anything left out.

agy has no live permission prompts here, so permissions are fixed per process
with deny rules in `--settings`. Side Ask denies `write_file(*)`, `command(*)`,
`mcp(*)` and `execute_url(*)` (checked against agy 1.5.8: new files, edits
of existing files, deletes and commands are all refused). File reads and web
searches still work. agy applies deny rules before any allow rules you have.
agy sometimes fails to open a conversation ("empty conversation id"), and the
adapter retries that up to twice. Each answer can take 20–40 s, which is mostly
agy starting up.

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
  `listflow_design_system.md`.
- Components are in `ui/src/components/`.
- After editing, run `npm run build:ui`, or use `npm run ui:preview` and
  refresh the browser.

## Notes

- **Privacy:** the proxy only listens on 127.0.0.1 and never logs headers, so
  your key isn't stored. Request bodies *are* logged, and they contain your code
  and chats. You can turn traffic capture off in ⚙.
- **Side Ask sends the chat to Google:** with agy installed, every side
  question sends the main chat's transcript (prompts, replies, tool inputs and
  outputs, including file contents) to Antigravity.
- **Distribution:** before sharing the app, use API-key-only sign-in.
  Anthropic doesn't allow third-party apps to offer claude.ai login unless
  approved. If you package it with electron-builder, unpack the SDK from the
  asar (`asarUnpack: ["node_modules/@anthropic-ai/**"]`) or set
  `LISTFLOW_CLAUDE_EXECUTABLE`.
