# Weft: what it shows

Coding agents tell you far more than you need. Weft keeps Claude Code exactly as it is (same prompt, same tools, same loop) and changes only how its work is shown.

## 1. Questions from Claude

Claude asks in two ways:

- **In its reply text** ("Want me to start on #1?"). The turn ends and you answer in the composer. Nothing special is needed.
- **With a tool, mid-task.**
  - **`AskUserQuestion`** (1–4 questions, 2–4 options each, sometimes multi-select): shown as a question card with clickable options and an "Other" box. Claude gets the answers back in the tool's `answers` field. "Skip" sends `[No preference]` (plus the `skipped` annotation when the session supports it), so Claude knows the question went unanswered.
  - **`ExitPlanMode`** (plan approval): shown as a plan card with the plan as readable text (read from Claude's plan file, since Claude Code passes the request an empty input). **Approve** ends plan mode; the chat moves to "Ask before shell", so Claude still asks before edits and commands. **Keep planning** sends your feedback back as the reason.

These cards appear the moment Claude asks, and the tab shows a dot while one is waiting. Processors never answer them automatically; only you can.

## 2. Distilled replies

When a turn finishes, the reply appears straight away, split as before. The distiller then reads the **whole turn** and the reply switches to the distilled view (usually 30–40 s later). The whole turn means the prompt, Claude's notes between steps, its tool calls, their results (errors in full, successful output shortened) and the final reply.

The distiller is the chat's own agent (decided 2026-12-15; it used to be Antigravity for every chat), so a user with only Claude Code gets distilled replies. It runs on a cheap model at low effort: Haiku for Claude Code, Gemini 4 Hydrogen (low, `gemini-4-hydrogen-low`) for Antigravity (Google's Flash models are for Enterprise plans only). If the account can't use that model, the distillation is retried once on the agent's own default model. In ⚙ Settings, "Distill replies with" picks one agent for every chat and a model for each agent; left alone, each chat uses its own agent and the cheap model. The distiller is read-only for every agent. Claude Code distills in a lean session: only Read and Grep, a short system prompt instead of Claude Code's own, no CLAUDE.md, hooks or MCP servers, and nothing saved where Weft imports chats from.

Every reply is distilled; there is no switch and no per-reply "distill this" button. A reply that isn't distilled (it finished before distilling existed, or its distillation failed or was cut off) is distilled when its chat is opened:

- Up to the 20 newest undistilled replies per open, oldest first; the next open takes the next ones.
- A distillation that fails is tried twice in all, then the reply keeps its note. A distillation cut off by quitting or a settings change doesn't count as a try.
- One distillation at a time per chat and four across all chats (two before 2026-12-13; raised for importing Claude Code chats). The reply you just got goes ahead of older ones waiting in the same chat.
- An older reply distilled late is shown only the open items of replies before it, so it can't settle questions asked after it.
- A chat whose folder no longer exists isn't distilled.

### Categories (in display order)

| Category | What goes in it | Shown |
|---|---|---|
| **Needs you** | Questions, decisions left to you, assumptions made for you, what wasn't verified or couldn't be done | Items start expanded |
| **What it built** | Changes you asked for, with evidence (tests passed / not run) | Titles listed |
| **Findings** | `answer`: what you asked for. `discovery`: learned along the way | Answers listed; discoveries folded behind a toggle |
| **What's next** | Proposed next steps | Titles listed |
| **Bugs & fixes** | `own`: its own mistakes, fixed on the way. `preexisting`: bugs that were already in the code, including fixes you didn't ask for | Own folded to a count; preexisting listed |

Listed items show their title; click to see the quote.

Narration ("Let me read X…") is left out. Nothing is lost: **See original reply** at the bottom of every reply shows Claude's text exactly as it came back.

### Rules for the distiller's output

- Each item carries a **quote copied exactly from the turn**. Weft checks every quote against the transcript; a quote that isn't found is labelled as the distiller's wording.
- Titles are the distiller's short labels (at most ~10 words).
- Importance runs 1–5.
- The output is JSON and is checked before display. If no agent can distill, the distillation fails or returns something invalid, the reply stays in the plain split view with a short note.

### Two views

- **Replies**: each reply distilled on its own.
- **Whole chat**: a running roll-up made of:
  - **Still open**: Needs you and What's next items that a later turn hasn't settled. The distiller gets the open items with each turn and says which ones the turn resolved.
  - **Built so far**, Findings, and Bugs & fixes, all across turns.

### Filtering

**Importance** is the only filter, with one slider per category. It applies forward only (decided 2026-12-13):

- Each reply keeps the values it was first shown with. Reopening a chat shows every reply with the values it had.
- Moving a slider in a reply changes that reply only. The new value becomes the default for replies shown after it. Earlier replies don't change, and neither do later replies that were already shown.
- The whole-chat view always uses the current defaults. Moving one of its sliders changes the default too.

### Privacy

Distilling sends every finished turn to the distilling agent's vendor (Anthropic for Claude Code, Google for Antigravity), including file contents and command output the agent saw. It is always on (decided 2026-12-13; it used to be opt-in). Opening an older chat sends its undistilled turns too (see the limits above). The distiller starts (and, for agy, signs in and opens a conversation) as each turn begins, so it is ready when the turn ends; nothing from the turn is sent until then, and turns that end up undistilled send nothing. Secrets in the prompt and the tool output are masked only by a simple pattern match. Deleting a chat deletes the distiller's files for it.

## 3. Bringing in your Claude Code chats (decided 2026-12-13)

Weft can show the chats you had with Claude Code before (or beside) Weft, not only the ones started in it. It is offered once per user (per Weft data folder): the first time the app starts and finds Claude Code chats on the computer, it asks.

- **What comes in:** every Claude Code chat on this computer (`~/.claude/projects`). Chats Weft already has (it runs Claude Code itself) are skipped, and so are chats in the system's temp folder (test runs). Chats from the claude.ai website or app aren't on the computer and aren't included.
- **What a chat looks like:** each prompt you typed (or slash command you ran) starts a turn; Claude's notes, tool calls and their results, and its final reply follow, as in a Weft chat. System messages, command output, compaction summaries and subagent work are left out. What Claude does after a background-task notice is a turn of its own, started by Claude (as in a Weft chat, section 4), unless the notice came while Claude was still working on a turn: then it joins that turn. Prompts Claude never answered are left out.
- **Title and folder:** the title you gave the chat in Claude Code (`/rename`), else Claude Code's own title, else the first prompt; its folder, and its dates. They appear in Recent lists.
- **Keep going:** sending a message in an imported chat resumes that Claude Code session in its folder, as `claude --resume` would. New imported chats get the default permission level (Full access).
- **Distilling:** you choose when accepting: distill every reply now, or leave them to be distilled as each chat is opened (as older replies are). Distilling everything sends every imported turn to the distilling agent's vendor (see Privacy). Replies of one chat are distilled in order (each one needs the open items before it); different chats distill side by side, up to four replies at a time. A reply you just got in a live chat never waits for imported ones: older replies use at most three of the four places. Opening an imported chat that is still waiting distills all its replies first, in order. If distilling is turned off meanwhile (organization license), the rest waits ("Distilling paused") and carries on at a later start once it's back; nothing counts as failed. Progress shows in the left rail; quitting pauses it and the next start carries on.
- **Once:** after you import or decline, Weft doesn't ask again. Closing the question without answering asks again at the next start. Chats imported and then deleted in Weft aren't brought back.
- **Kept up to date (decided 2026-12-15):** after you import, Weft keeps up with Claude Code for as long as it runs. A chat you start later in Claude Code (the terminal or the editor) appears in Recent lists by itself, and a chat Weft has (imported, or started in Weft) gets the turns you had with it in Claude Code since, at the end, at their own times; an open chat redraws with them. Turns Weft ran itself aren't added twice (they're known by Claude's message ids). A turn still going on in Claude Code waits until it's finished: until its file has been quiet for 30 seconds and its last step is Claude's answer, not a tool call. After 10 quiet minutes a turn comes in as it is (Claude Code quit midway), unless a tool call still has no result: a long build or test run can be quiet for a long time, so that turn waits for its answer, up to a day. Turns found this way aren't distilled right away, however many there are: they're distilled when you open the chat, the newest 20 first, as for any older reply. Weft notices a change to Claude Code's folder at once and also looks the folder over every two minutes (only files whose size or time changed are read). Deleted chats stay deleted, and a chat that moved to another agent isn't brought in again from its Claude Code session. A chat that's working in Weft gets the turns once it's free; its open agent session is closed then, so the next message resumes the session with those turns in it. After declining, nothing is kept up. With Weft open in several places on one data folder (VS Code windows), one of them keeps up. Someone who imported with a Weft that didn't keep up yet starts keeping up from the upgrade: Claude Code chats from before it that Weft doesn't have stay out (they may be chats deleted in Weft), and the chats Weft has get their turns from Claude Code since.

## 4. Messages sent while Claude works (decided 2026-12-15)

- **Claude carrying on by itself:** when a background task Claude started (a subagent, a background command) finishes after its reply, Claude Code goes on working with no message from you. In Weft that work is a turn of its own: the chat shows as running, a line says Claude carried on by itself, and its reply is distilled like any other. Imported chats show it the same way (section 3).
- **Queued, not mid-work:** a message you send while a reply is running (yours, or one Claude started by itself) waits in a queue, shown under the reply, each with a way to take it back. When the reply ends (finished, stopped or failed), everything queued goes out together as your next message. A message never reaches Claude in the middle of its work.
- **If the agent crashes:** the reply ends as failed and the queue goes out as usual; the next message starts the agent again and carries on the same session. A distiller that crashes fails its distillation at once, so a message waiting for it isn't held.
- **Not kept:** the queue lives only while the chat is open. Closing the chat's tab puts queued messages back in its message box; quitting the app drops them.
- **Side Ask** answers one question at a time and doesn't queue.

## 5. Notifications (decided 2026-12-17)

- **When:** a main chat notifies once when it needs you (a permission, a question, a plan to approve), when its work is done (the turn ended, queued messages sent, any switch to another agent retried), or when it failed (the turn ended with an error, or a queued message or an agent switch couldn't go out). Each request notifies once. A turn you stopped, a Side Ask, and turns cut off by quitting or restarting Weft say nothing.
- **Only when you aren't looking:** no notification while the chat is on screen in the window you're in. Clicking one brings that chat up.
- **Where:** the system's own notification in the desktop app; the editor's notification in VS Code (its extensions can't raise the system's), with an "Open chat" button.
- **Setting:** "Notify me about chats", on by default.

## Enterprise layer (optional)

When an organization's server is set, Weft sends that server session details only: who signed in, each agent session's agent, model, permission level, repository id and outcome, permission and model changes, and tokens, cost and duration. It never sends prompts, replies, commands, file paths or file contents. The organization's policy can refuse a session, a permission level or a shell command, and its license decides whether replies are distilled. Without a server set, none of this happens.

## What Claude gets of earlier turns (decided 2026-12-15)

With processed history on, each earlier turn reaches Claude as your message plus the distilled items scored 4 or 5 (the cutoff is set per category in Settings). Bugs & fixes and everything that isn't an item (narration, tool calls and output) are left out. A message waits until the last replies are distilled (with a longer backlog it goes at once, with the full history, while they're distilled); a reply that can't be distilled goes as its final reply. Details: README, Processed history.

## Out of scope for now

- Summarized thinking: the API returns empty thinking text, and we won't request summaries.
