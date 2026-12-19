# `window.claude`: the API the screen talks to

The UI is a web page in the Electron window. It never touches the SDK; it calls
these methods (all return promises) and listens for events. In a plain browser
(`npm run ui:preview`), `ui/src/mock.js` provides a fake with the same shape.

## Methods

**App & settings**
| Method | |
|---|---|
| `getAppState()` | `{ settings, project, recentRepos, agents, chats, enterprise, isDev, gitByEditor }`. `gitByEditor`: the host has its own Source Control (the VS Code extension), so a screen offering Connect Git calls `openSourceControl()` instead of showing the clone dialog (the extension's chat tabs have no such button; its Connect Git is the `weft.connectGit` command), and the connected project's `project.git` is the repo and branch that Source Control shows: `{ url, provider?, branch }`, `url` null when the repo has no remote, `provider` left out unless the remote is on GitHub, GitLab or Bitbucket. `isDev`: the app runs from source (not packaged), so `devRestart` exists. `enterprise` is `null` when the enterprise layer is off, else `{ serverUrl, isSignedIn, user?, org?, licenseState?, hasStructurer, allowedPermissionModes, signIn?: { userCode, url }, problem? }` |
| `saveSettings({ apiKey?, userName?, captureTraffic?, autoSwitchToAgy?, switchBackToClaude?, processedHistory?, cacheOneHour?, historyMinImportance?, sortWith? })` → `{ restarted }` | API key is encrypted with your OS keychain. `autoSwitchToAgy` (default on): move a chat to Antigravity when Claude hits its limit. `switchBackToClaude` (default on): move it back on the first message after the limit resets. `processedHistory` (default on): send Claude earlier turns as processed entries. `historyMinImportance` (`{ needs_you?, built?, findings?, next? }`, 1-5, default 4 each): the lowest score of a distilled item Claude gets. `cacheOneHour` (default on): the system prompt, tools and earlier turns are cached for 1 hour instead of 5 minutes (with processed history on, the running turn's own messages stay at 5 minutes, since the next turn sends them processed; a pause of over 5 minutes inside a turn writes them again). These four apply from the next turn, without restarting agents. `sortWith` (`{ agent?, models? }`): `agent` distills every chat's replies (left out: each chat's own agent); `models` maps an agent id to a model id (left out: the agent's cheap model; `agent-default`: the agent's own default). It applies from the next distillation. `restarted`: the agents were restarted (a new key, traffic recording, or the proxy starting or stopping) |
| `enterpriseSignIn()` | Device-flow sign-in to the organization: opens the browser and resolves once approved there (the code arrives in `enterprise.status`). Rejects with `aborted` after `enterpriseCancelSignIn()` |
| `enterpriseCancelSignIn()`, `enterpriseSignOut()` | |
| `devRestart()` | Development only (`isDev`): runs `npm run build`, then closes the window (the usual shutdown) and reopens the app. Rejects with the end of the build output if the build fails, leaving the app running |
| `viewingChat(chatId \| null)` | Desktop app only: the screen says which chat its active tab shows (`null`: a file or no tab). A notification about that chat isn't shown while the window is in front. Notifications follow `notifications` in `settings.json` (default on; `saveSettings({ notifications })` and `getAppState().settings.notifications`, read for every event): a main chat notifies when it asks for a permission, a question or a plan approval, when its work ends (queue sent, no retry pending), and when it fails (a failed turn, a queued message or an agent switch that couldn't go out). Not for Side Ask, a turn you stopped, or turns cut off by a restart. See `src/host/notifications.ts` |

**Project**
| Method | |
|---|---|
| `pickFolder()` | native folder picker → path or `null` |
| `previewFolder(path, ignore[])` | `{ total, ignoredCount, truncated, sample: [{path,size}] }` |
| `connectFolder({ path, ignore?, access? })` | `access`: `'read' \| 'ask' \| 'edit' \| 'full'` (default permission for new chats; default `'full'`) |
| `listBranches(provider, urlOrSlug)` | remote branches, default first |
| `connectGit({ provider, input, branch?, access? })` | clones, or updates an existing clone (fetch, switch branch, fast-forward; uncommitted changes and local commits are never touched). Progress arrives as `git.progress` events. → project plus `warning` (a sentence, or null, when something was left as it was). `access` as for `connectFolder` (default `'full'`) |
| `cancelGit()` | stops the clone in progress; a cancelled new clone leaves no folder |
| `openSourceControl()` | Only where `gitByEditor`: shows the IDE's Source Control view, which offers Clone Repository and Initialize Repository when the folder isn't a repo. Rejects elsewhere |
| `disconnectProject()` | |
| `listFiles()` / `readFile(relPath)` | files of the connected project: `[{ path, size }]` with `/`-separated paths (ignore patterns applied, at most 5,000) / `{ path, size, text, language }`, or `text: null` with a `reason` |

**Chats**
| Method | |
|---|---|
| `createChat({ model?, effort?, permissionMode?, agent? })` | → `ChatInfo` (agent starts on first send). `permissionMode` defaults to the project's access, or `'bypassPermissions'` with no folder |
| `openChat(chatId)` | → `{ chat, events, status, sorting, queued }`. Replay events to redraw. `status`: `'running'` (a turn is still going: show it as running, not cut off), `'waiting'` (a message waits for the earlier replies to be distilled) or `'idle'`. `queued`: messages waiting to go out, as in `queue.updated`. `sorting`: turn ids being distilled, including older undistilled replies (never distilled, failed or cut off) that opening the chat just queued, oldest first. Show those as distilling; any other reply left with `isSorting` was cut off. For an imported chat still waiting in "distill every reply", opening it queues all its undistilled replies, not only the newest 20 |
| `send(chatId, text, attachments?)` | → `{ turnId }`, or `{ queuedId }` when the chat is busy: a turn is running (yours, or one the agent started itself). Queued messages go out together, as one message, when the turn ends (finished, stopped or failed); `queue.updated` tracks them. They aren't saved, so quitting drops them. Side Ask doesn't queue: it rejects while busy. Attachments are project-relative paths, or the absolute path `saveImage` returned for a pasted image (any other absolute path is refused). Claude gets a pasted image inside the message; the text names its path for other agents. `text` may be empty when a pasted image is attached. A message starting with `/name` runs that slash command (see `listCommands`) |
| `cancelQueued(chatId, queuedId)` | take a queued message back |
| `sideAsk(chatId, text, attachments?)` | off-record, read-only question, answered by Antigravity (`agy`, if installed) with the chat's whole transcript as context, otherwise by a fork of the chat's own session; events arrive on a side chat whose `chat.updated` has `kind:'side', parentChatId, agent` |
| `listCommands(chatId)` | → `[{ name, description, argumentHint, isBuiltin }]`: the slash commands the chat's agent runs when a message starts with `/name`. Claude Code's own (`isBuiltin`), and every skill and command it can use: the user's (`~/.claude`), the project's (`.claude`), and those of plugins and MCP servers. Leaves out the ones that change what Weft's own controls show (`/model`, `/effort`, `/clear`, `/rename`) and Claude Code's terminal-only ones. Starts the chat's agent if it isn't running (sends nothing). Antigravity has none: `[]` |
| `saveImage({ data, mediaType })` | Saves a pasted image (`data` base64; PNG, JPEG, GIF or WebP, at most 5 MB) in Weft's data folder → `{ path }`, to pass in `attachments` |
| `readImage(path)` | A pasted image as a `data:` URL, to show it; `null` once the file is gone. Only paths `saveImage` returned |
| `resetSideAsk(chatId)` | |
| `interrupt(chatId)` | stop the current turn (one the agent started included). With no turn running, it cancels the message waiting for earlier replies to be distilled (status `waiting`): its `send` rejects with "Stopped before sending…". Messages queued behind it stay in the queue; the UI takes them back to the composer with `cancelQueued` |
| `respondPermission(chatId, requestId, 'allow' \| 'allow_always' \| 'deny', extra?)` | `extra` for a question card: `{ answers: { [question]: answer }, annotations?: { [question]: { unanswered: 'skipped' } } }` (skipped answers are `'[No preference]'`); for plan feedback: deny with `{ message }` |
| `setModel(chatId, id?)`, `setEffort(chatId, 'low'…'max')`, `setPermissionMode(chatId, mode)` | mode: `'default' \| 'acceptEdits' \| 'plan' \| 'bypassPermissions'` |
| `setAgent(chatId, agentId)` | move a main chat to another agent (`'claude'`, `'antigravity'`) → `ChatInfo`. Rejects while it's replying, or when the organization's policy refuses that agent. The new agent gets the chat so far with the next message; an agent the chat ran on before resumes its session, model and mode |
| `renameChat`, `closeChat`, `deleteChat`, `listChats`, `getTokens(chatId)`, `getExchanges(chatId)` | |
| `getSavings()` | → `{ byChat: { [chatId]: Savings }, total: Savings }`: what processed history saved (src/core/savings.ts). `Savings`: `requests, processedRequests, sentTokens, withoutTokens` (estimated from each request's size as Claude Code built it), `distillTokens, distillCostUsd`. Deleted chats stay in the total |

**Claude Code chats** (offered once per user: docs/spec.md, section 3)
| Method | |
|---|---|
| `getImportOffer()` | `{ status: 'new' \| 'imported' \| 'declined', chatCount, folderCount, replyCount, canSort, progress }`. With `'new'` it reads every Claude Code chat file to count them |
| `importClaudeCodeChats({ isSortingAll })` | → `{ imported }`. Imports every Claude Code chat Weft doesn't have; `isSortingAll` queues all their replies for distilling (progress arrives as `import.progress`). Fails if already imported or declined |
| `declineImport()` | records the answer; the question isn't asked again |
| | After an import, the app keeps up with Claude Code by itself (docs/spec.md, section 3): new chats arrive as `chat.updated`, new turns in chats it has as `chat.synced`. `deleteChat` remembers the chat's Claude Code sessions, so they aren't brought back |

## Events: `on(type | '*', fn)` → unsubscribe

Every event has `type, seq, at, chatId, sessionId`.

| type | fields |
|---|---|
| `chat.updated` | `chat` (ChatInfo) |
| `turn.start` | `turnId, text` (as sent), `originalText`, `attachments`, `handoff?: { fromAgent?, events }` (the prompt carried a transcript of that many events the agent missed), `retryOf?` (the turn id of a request cut off by a limit, sent again on the new agent), `startedBy?: 'agent'` (the agent carried on by itself, e.g. Claude Code after a background task it started finished: `originalText` is empty and `text` says no message came from the user) |
| `queue.updated` | `queued: { queuedId, text, attachments, at }[]`, every message waiting to go out (not saved with the chat's events) |
| `assistant.delta` | `kind: 'text'\|'thinking'\|'tool_input', text, blockIndex, subagent` |
| `assistant.message` | `messageId, model, content[], usage, subagent` |
| `tool.call` / `tool.result` | `toolUseId, name, input` / `toolUseId, content, isError` |
| `permission.request` | `requestId, toolName, input, title?, plan?`. **Answer it**, or the turn waits. `toolName` `AskUserQuestion`: `input.questions`; `ExitPlanMode`: `plan` (found in the turn; Claude Code passes an empty input) |
| `permission.resolved` | `requestId, decision, by: 'ui'\|'processor'\|'auto', answers?, message?` |
| `turn.end` | `turnId, ok, resultText, usage, costUsd, durationMs, numTurns, files: [{path,added,removed}], history?: { mode: 'processed'\|'raw'\|'mixed', entries, calls, reason? }` (how earlier turns were sent; missing when no main-agent call went through the proxy), `saving?: Savings` (the turn's main-agent requests, see `getSavings`) |
| `reply.structured` | `reply: { turnId, summary, items: ListItem[], footer?, by, isSorted?, isSorting?, sortError?, resolves? }`. Can arrive twice per turn: first the quick split (`isSorting: true` when a distiller will run), then the distilled list or the same list with `sortError`. The last one wins. `resolves`: earlier open items this turn settled, as `turnId:itemId` |
| `tokens.update` | `turn, session` (TokenUsage), `sessionCostUsd` |
| `savings.update` | `chat, total` (Savings, see `getSavings`): after each main-agent request and each distilling job. Not saved |
| `api.exchange` | `exchange: { request, response, rawStream?, usage, model, rewrite?, … }`. `request` is what was sent upstream; `rewrite: { history, reason?, messagesIn, messagesSent, bytesIn, bytesSent, ttl }` when processed history or the cache TTL changed it. Not sent while traffic recording is off |
| `processor.output` | `processor, data` |
| `agent.limit` | `kind: 'usage'\|'rate'\|'billing', message, resetsAt?` (ISO). The agent stopped at a limit; arrives before that turn's `turn.end` |
| `agent.switched` | `from, to, reason: 'limit'\|'limit_reset'\|'manual', message?, resetsAt?, permissionMode` (what the new agent runs at), `requestedPermissionMode?` (when the policy lowered it), `isRetrying` (the cut-off request is being sent again) |
| `status` | `state: 'idle'\|'waiting'\|'running'\|'closed'`. `waiting`: a message is held until the chat's earlier replies are distilled (processed history); messages sent meanwhile queue. A chat can be `idle` with messages still queued (a cancelled wait, a failed flush): they go out with the next send. `running` can also arrive with no turn running: between a turn's end and the queued turn's start |
| `error` | `message, where` (`claude-stderr` lines are noisy; the UI logs them to the console; `queue`: the queued messages couldn't go out, and stay queued) |
| `git.progress` | `line` (no chatId) |
| `project.changed` | (no chatId) The IDE's git changed (another branch, a repo opened or closed): call `getAppState()` again for the project. Only where `gitByEditor` |
| `chat.synced` | `turnIds` (not saved): turns the chat had in Claude Code since were added at the end of its events, after the import. Redraw the chat if it's open (calling `openChat` again, which also queues the new replies for distilling). A chat found in Claude Code for the first time arrives as `chat.updated` |
| `import.done` | `imported` (no chatId): `importClaudeCodeChats` brought that many chats in, without a `chat.updated` for each. Read the chat list again |
| `import.progress` | `sorted, failed, skipped, total` (no chatId): imported replies distilled so far, while distilling every imported reply. `skipped`: not tried because distilling was turned off meanwhile (picked up at a later start) |
| `enterprise.status` | `status`, the same shape as `getAppState().enterprise` (no chatId) |
| `host.openChat` | `chatId`. Desktop app: a notification about this chat was clicked; the screen opens it (or brings its tab forward) |

`ChatInfo` also has `agentHistory?: { [agent]: { sessionId?, model?, permissionMode?, seenEvents } }` (where each other agent left off), `handoffFrom?` (events from here go to the agent with the next prompt) and `failover?: { from, at, message, resetsAt? }` (the chat moved because `from` hit its limit).

`ListItem` = `{ id, title, description?, file?, diff?: {added, removed}, facts?: [{label, value}], scores?: {importance?}, category?, kind?, isVerbatim? }`

`category`: `'needs_you' | 'built' | 'findings' | 'next' | 'bugs'`. `kind`: findings `'answer' | 'discovery'`, bugs `'own' | 'preexisting'`. `isVerbatim: false` means the description is the distiller's wording, not a quote found in the turn.
