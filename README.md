# conductor-telegram

Remote oversight for [Conductor](https://conductor.build) workspaces via Telegram. Run AI agents, approve decisions, and monitor progress from your phone.

Built by [Belong.net](https://belong.net)

For an independently hosted gateway using only Conductor's native API, use the [OVH cloud-only deployment and migration guide](docs/ovh-native-gateway.md). Existing installations continue to default to hybrid mode.

## Quickstart

```bash
npm i -g conductor-telegram
conductor-telegram setup
conductor-telegram
```

That's it. The setup wizard walks you through Telegram bot creation, configuration, and MCP plugin installation.

## How it works

```
┌──────────────┐     ┌─────────────────┐     ┌─────────────────────┐
│   Telegram   │◄───►│  conductor-     │◄───►│  Local Conductor    │
│   (you)      │     │  telegram bot   │     │  workspaces/agents  │
└──────────────┘     └──────┬────┬─────┘     └──────────┬──────────┘
                            │    │                      │
              official API │    │   ┌──────────────┐   │
                            │    └──►│ SQLite (WAL) │◄──┘
                            ▼        └──────────────┘
                    Conductor Cloud
```

The bot polls local Conductor sessions every 5 seconds and Cloud sessions every 15 seconds, forwarding agent messages to Telegram. When an agent uses the MCP server to ask a question, the bot surfaces it as an interactive Telegram message with buttons or free-form reply.

In cloud-only mode, agent replies, questions, progress reports, and artifact links render Markdown as Telegram rich text, including bold, italics, strikethrough, inline code, code blocks, and clickable web links. Long replies keep their formatting across messages; answer buttons appear on the last message of a long question. Local file links remain readable as a label and path, and formatting that cannot be rendered safely falls back to literal text.

Lists, checkboxes, and quotes use Telegram formatting; Markdown tables become compact labelled records for phone screens. Link previews are disabled. Known bridge setup instructions and signed attachment download links are filtered from agent replies.

When Conductor identifies a message as commentary, updates for that turn reuse one quiet progress bubble. Pending edits coalesce and follow the usual Telegram pacing and rate-limit retries; final answers arrive separately. This updates on the Cloud polling cadence, not token by token: the current Conductor worker does not forward Codex text deltas. Replies without a commentary phase and long progress reports retain normal delivery.

Each message that starts, continues, or controls Cloud work gets one status card. The acknowledgement arrives silently and is edited in place as the task is handed to the agent and when it finishes. Failures update the card to `Not done: …`; a failure reported more than 15 seconds after the acknowledgement also sends a notification. A fallback to another model names the model that stopped, why, and the one taking over, and is also posted silently in the workspace's topic when the card is elsewhere or more than 15 seconds old. Agents in workspaces the gateway created are told about the Telegram MCP tools; agents in workspaces discovered from Conductor are asked to answer inline instead.

## Architecture

```
src/
├── cli/               # CLI entry points
│   ├── index.ts       # Command parser and dispatcher
│   ├── setup.ts       # Interactive configuration wizard
│   ├── config.ts      # Config loading (flags > env > config.json > defaults)
│   ├── doctor.ts      # System validation and diagnostics
│   └── install-plugin.ts  # MCP plugin installer
├── bot/               # Telegram bot
│   ├── index.ts       # Bot init, polling loops, message forwarding
│   ├── commands.ts    # All command and callback handlers
│   ├── launcher.ts    # Agent spawning and session management
│   ├── polling-policy.ts  # Cloud recovery scheduling and notice publication
│   ├── middleware.ts  # Authentication guard
│   ├── format.ts      # Markdown→HTML, styled buttons, escaping
│   ├── forum.ts       # Forum topic lifecycle
│   ├── github.ts      # GitHub PR and commit-check reads
│   ├── gitlab.ts      # GitLab MR and pipeline reads
│   └── callback-server.ts  # Webhook/callback handling
├── cloud/             # Cloud-only gateway (TELEGRAM_RUNTIME_MODE=cloud-only)
│   ├── runtime.ts     # Gateway startup, lease, and worker wiring
│   ├── commands.ts    # Commands, repo topic routing, and callbacks
│   ├── mission.ts     # Mission Control: home, inbox, cards, guided launch, controls
│   ├── mission-*.ts   # Dashboard snapshot, card rendering, and the private-chat widget
│   ├── intents.ts     # Plain-language and voice requests about your work
│   ├── interactions.ts  # Opaque, owner-bound, single-use button ids
│   ├── registry.ts    # One command list for Telegram's menu and /help
│   ├── rich.ts        # Rich messages, progress drafts, and their fallbacks
│   ├── activity.ts    # Durable activity log for /activity
│   ├── reads.ts       # Interactive lookups: hosted MCP first, API fallback
│   ├── models.ts      # Live model catalog, favorites first
│   ├── engine.ts      # Workspace launch, delivery, provider recovery
│   ├── catalog.ts     # Conductor project catalog lookups
│   ├── sync.ts        # Discovery of Cloud workspaces created elsewhere
│   ├── poller.ts      # Independent session pollers
│   ├── telegram.ts    # Durable outbound Telegram queue and sender
│   ├── bridge.ts      # Scoped HTTPS file/MCP bridge and health probes
│   └── store.ts       # Additive gateway queue and state tables
├── mcp/               # MCP server (runs inside workspaces)
│   └── server.ts      # report_status, report_artifact, request_human
├── store/             # Database layer
│   ├── db.ts          # SQLite init, schema, migrations
│   └── queries.ts     # CRUD operations
├── integrations/
│   ├── conductor-api.ts  # Supported Conductor Cloud API transport
│   └── conductor-mcp.ts  # Read-only client for Conductor's hosted MCP server
├── lanes/
│   ├── config.ts          # Optional lanes.json loading
│   ├── decide.ts          # Pure queue/nudge/create decisions
│   ├── pipeline.ts        # Review, finals, merge, validation, and hygiene
│   ├── scheduler.ts       # Backwards-compatible in-process scheduler
│   ├── manifest.ts        # Strict Manifest v2 loader and prompt hashing
│   ├── check-evidence.ts  # Canonical check receipts and gate decisions
│   ├── controller.ts      # Fenced deterministic delivery controller
│   ├── state-store*.ts    # Command Center HTTP + explicit test SQLite seams
│   └── worker.ts          # Independent fenced lease worker
└── types/
    └── index.ts       # TypeScript interfaces
```

## Mission Control (cloud-only mode)

In cloud-only mode, Telegram is the mobile control surface for Conductor: one place to see what is running, what is waiting for you, and to start, steer, or stop work.

**Home.** `/home` (and `/start` in the bot's private chat) opens Mission Control: counters for Running, Need you, and Done today; what needs your attention (open questions, failures, blocked work); and a table of running agents with their model, how long they have run, and their latest progress. Tap a counter to filter the view and tap it again to clear the filter. Buttons below open **+ New task**, **Workspaces**, **Inbox**, and **Activity**. In a private chat, home is a live widget where Telegram supports widgets; in a group, or where widgets are unavailable, it is a card with buttons. An open view refreshes in place at most every 15 seconds, only when what it shows has changed, for six hours after you last used it. A visible question with options takes two taps to answer from home. For a free-form answer, reply to the question or use `/answer`. Home in the bot's private chat covers your work in every chat the gateway serves; in a group it covers only that group's work.

**Workspace cards.** In a workspace's topic, `/status` shows its control card: state, model and effort, latest progress, any open question, and its pull request. Its buttons are Preview, Latest reply, Threads, New agent, Review, More (sleep or wake, archive, sections, files, and a copyable Conductor link), Cancel turn, and Stop all. A topic opened for new work gets a card that keeps itself current, silently, at most every 30 seconds. Elsewhere, the same card leads back home and into the topic.

**Guided launch.** `/new` (or **+ New task**) asks for a project, then a model, with your Conductor favorites first, then optional effort and fast mode; the next message you send is the task. **New agent** on a workspace card does the same for a new thread in that workspace. The picker and saved favorites follow `TELEGRAM_CLOUD_PROVIDERS`, including when the live catalog is offline. A choice applies to one workspace or thread and leaves the configured default and recovery order unchanged. Starting another picker in the same topic retires the old choices. Cancel returns a live workspace card to its controls.

**Plain language and voice.** Short, whole requests about your work are understood without a command, typed or spoken:

| You say | Mission Control |
|---------|-----------------|
| "What's waiting for me?" | Opens the inbox |
| "Show me everything running" | Opens home filtered to running work |
| "Start a new Codex agent here" | Starts guided selection for a new agent in this workspace |
| "Show me the preview" | Shows this workspace's preview |
| "What happened overnight?" | Summarizes recent activity |
| "Move this into Backend" | Proposes moving the workspace into your Backend section; a name that is not a section goes to the agent |
| "Stop this agent, not the others" | Asks before canceling the turn of the agent you replied to, or asks which agent; the others keep running |

A fast local check runs first; anything longer, multi-line, carrying files, or merely mentioning those words is ordinary work and goes to the agent unchanged. Ambiguous requests in General can be recognized by the Conductor AI router instead. Views open at once; anything inferred that changes state (section moves, cancel, stop, sleep, archive) always asks first, while typed commands act at once. `/send` and every other command skip the check, and so does a voice note captioned `/send`. A voice note with nothing else in it is checked after transcription and its status card shows what was heard. Set `TELEGRAM_NATURAL_LANGUAGE=off` to turn this off.

**Presentation.** Replies, cards, and tables use Telegram rich messages with styled buttons, expandable details, native tables, and copy buttons. Short progress in a private chat appears as a short-lived draft; a report too long for one message, or one Telegram will not draft, arrives as a quiet message instead. Final answers arrive as messages of their own. In groups, Latest reply uses an owner-only ephemeral message when available. If Telegram refuses it or the feature is off, the reply appears as a regular group message. Notifications are reserved for questions, failures, and final answers; acknowledgements, progress, and card updates are silent. Every rich feature has a fallback: a Telegram method the bot cannot use is remembered for six hours and then tried again, and meanwhile the same content is sent in a simpler form (formatted HTML for rich messages, a card instead of the widget, a quiet message instead of a draft). `/setup topics` in the bot's private chat turns on Telegram's topic sidebar there, so new work opens its own private topic.

**Safety.** Buttons carry an opaque id bound to the owner, chat, and card; the action, expiry, and single use are kept in the gateway database. A stale, foreign, or reused button is refused with a short explanation, and a change applies once even when pressed twice or retried after an outage. A change refused because of the work's state, such as Cancel turn with nothing running, leaves its button usable. Hosted MCP is used for reads only: every mutation goes through the native API, and an uncertain mutation is never retried through another transport. Hybrid installs, durable lanes, emailed approval codes, and agent permissions are unchanged.

## Telegram bot commands

| Command | Usage | Description |
|---------|-------|-------------|
| `/setup` | `/setup` | Check setup diagnostics and apply current chat |
| `/run` | `/run <repo> <prompt>` | Start a Cloud-first workspace with a local fallback |
| `/cloud` | `/cloud <project> <prompt>` | Start a ☁️ Conductor Cloud workspace via the API (no local checkout needed) |
| `/projects` | `/projects [name]` | List cloud projects, or one project's recent workspaces |
| `/link` | `/link [project]` (inside a repo topic, cloud-only mode) | Show or change the Conductor project a repo topic routes to |
| `/fleet` | `/fleet [hours]` | Org-wide cloud activity report from transcript search (default 24h, max 168) |
| `/lanes` | `/lanes [pause\|resume\|hold\|release\|validate\|retry\|provider-disable\|archive-approval\|shadow\|cutover\|rollback]` | Durable lane status and audited controls when Manifest v2 is configured; legacy scheduler controls otherwise. Cutover, rollback, archive approval, release and validate are [approved by the owner's own message](#approving-lane-controls). Retirement evidence is accepted only by the local CLI. |
| `/rename` | `/rename <name>` (inside a topic or as a reply) | Rename the current cloud workspace via the API |
| `/renamethread` | `/renamethread <name>` (inside a topic or as a reply) | Rename the current cloud thread via the API |
| `/review` | `/review <workspace> [instructions]` (hybrid mode) | Launch a local code review session |
| `/review` | `/review [PR number or URL]` (inside a topic, cloud-only mode) | With native reviews enabled, review that workspace's pull request. Bare `/review` finds the PR; `/review 500` and a GitHub URL also work |
| `/send` | `/send <workspace> <message>` | Send a follow-up message to a running agent |
| `/threads` | `/threads [workspace]` | List Conductor threads, choose the thread for Telegram replies, or start a new thread |
| `/skills` | `/skills [workspace]` | List built-in gstack skills plus workspace skills parsed from CLAUDE.md or AGENTS.md |
| `/skill` | `/skill <workspace> <name> [instructions]` | Invoke a specific workspace skill |
| `/gstack` | `/gstack <workspace> [instructions]` | Use GStack skills (ship, qa, browse, etc.) |
| `/ship`, `/qa`, `/investigate`, `/retro`, `/health`, `/checkpoint`, `/document_release`, `/land_and_deploy`, `/office_hours`, `/design_review` | `/ship [instructions]` (reply or use inside a topic) | Both modes accept these gstack shortcuts. Hybrid mode also registers them in the menu. `/land` and `/document` abbreviate `/land_and_deploy` and `/document_release` |
| `/workspaces` | `/workspaces` | List all tracked workspaces |
| `/prs`, `/ship_status` | `/prs` | Show PR, check, merge, and stale-branch status for tracked workspaces |
| `/decisions` | `/decisions` | Show unanswered agent questions for this chat; in cloud-only mode the bot's private chat also lists those asked in the synced group |
| `/status` | `/status` | Show active workspace summary |
| `/ping` | `/ping` | Bot liveness check (uptime, heartbeat, version) |
| `/stop` | `/stop <name>` | Stop a running workspace |
| `/repos` | `/repos` | List available repositories (tap to select) |
| `/help` | `/help` | Show help message |

In cloud-only mode, `/help` lists the [registered commands](src/cloud/registry.ts). Telegram’s menu shows a subset. Skill shortcuts also work when absent from both lists. The following commands are available in Mission Control.

| Command | Usage | Description |
|---------|-------|-------------|
| `/home` | `/home` | Mission Control: everything running and waiting (also `/dashboard`, and `/start` in the private chat) |
| `/new` | `/new [project]` or `/new [agent]` in a workspace | Choose a model and send the task. A workspace topic opens the new-thread picker. An unoccupied repo topic uses its linked project |
| `/inbox` | `/inbox` | Questions, failures, and blocked work waiting for you |
| `/workspaces` | `/workspaces [archived\|conductor\|search]` | Find followed work, restore archived work, or link workspaces started in the Conductor app |
| `/activity` | `/activity [hours]` | What happened recently, including each workspace's latest reply: hours, days, `overnight`, or `week` (default 12 hours, max 7 days) |
| `/models` | `/models [refresh]` | List enabled models, favorites first. Use `refresh` to request a fresh catalog. During an outage the gateway uses its last catalog or configured models |
| `/threads` | `/threads [new <prompt>\|archived]` | Choose, start, archive, or reopen agent threads |
| `/cancel` | `/cancel` | Cancel the current turn only; other agents keep running. A reply to one agent's message cancels only that agent. Conductor drops messages queued behind the turn, and the bot says so, so they can be sent again |
| `/stop` | `/stop` | Stop every agent in the workspace |
| `/resume` | `/resume [instructions]` | Explicitly continue stopped or sleeping work; old queued work is never replayed |
| `/sleep` | `/sleep` | Wait for submissions already underway, discard older pending sends and sleep. A later message wakes the workspace |
| `/archive` | `/archive` | Archive the workspace and close its workspace topic. Repository topics stay open |
| `/restore` | `/restore [workspace]` | Bring an archived workspace back |
| `/preview` | `/preview [port\|off]` | Show, share, change, or remove the workspace preview |
| `/sections` | `/sections [new <name>]` | Move the workspace between Conductor sections |
| `/files` | `/files` | Files exchanged with the workspace |
| `/answer` | `/answer <question number> <answer>` | Answer an open question by its number from `/decisions` |
| `/setup` | `/setup topics` | In the bot's private chat, open each new task in its own topic |

Ways to target work from Telegram:

1. **Reply** to any forwarded workspace message with text, media, `/send`, `/review`, `/skills`, `/skill`, `/gstack`, or any skill shortcut. If that message came from a specific Conductor thread, the reply goes back to that exact thread.
2. **Send inside the workspace's forum topic** — skill shortcuts and `/skill` / `/gstack` pick up the topic's workspace automatically. Plain messages use the topic's Telegram thread selection. Without an explicit selection, synced topics follow the last linked reply delivered there, falling back to the workspace’s bound thread.
3. **Send inside a repo topic** — in forum mode, tap **Topic** beside a repo in `/repos` to create a durable repo topic. Text, photos, screenshots, generic files, and voice notes sent there start a new workspace for that repo without guessing from the message. In cloud-only mode the topic routes itself: its repository name is matched against the Conductor project catalog by project name or by the repository name in each project's remote, and a single match is recorded so every later message in that topic goes straight there. No match or more than one match asks with a picker instead of guessing, and says plainly that the message was not sent. Every message that names a project names the repository it points at, so a wrong route is visible the first time it happens. Use `/link` to see or change where a topic routes. One topic is one workspace: the first task adopts the topic, and later messages continue that same workspace instead of opening another, so an album or a split paste reaches one workspace rather than one per message. `/run <project> <task>` rolls the topic onto new work. A workspace living in a repo topic never renames or closes it, so the topic keeps its repository's name.
4. **Hashtag a skill** in hybrid mode anywhere in a message (text or voice) — e.g. `#ship fix the failing test` or `can you #qa this flow please`. The bot rewrites the message into a skill-invocation prompt for the target workspace. Voice transcripts are scanned for hashtags too.

Conductor 0.72+ threads are mirrored into the same Telegram workspace topic. When a workspace has multiple visible Conductor sessions, forwarded messages include a `🧵` thread label. Use `/threads` in the topic to choose the thread for Telegram replies or `/threads new <prompt>` to start a new one. In cloud-only mode, the picker shows each thread's model, and so does the label on each forwarded reply, such as `Recovery · gpt-6-astra`; Telegram's selection is separate from the tab open in the Conductor app. A workspace started from Telegram in cloud-only mode opens its topic under the task's first line, then takes the title Conductor gives its first thread, in Conductor and in the topic. `/rename` overrides it.

In cloud-only mode, the bot can also discover Cloud workspaces created in Conductor or through another integration and attach each one to a Telegram forum topic. Set `TELEGRAM_CLOUD_SYNC_CHAT_ID` to the forum group ID. Existing transcript history is not replayed; the topic receives a connection note, the latest visible reply, and then new activity. Replies preserve the exact Conductor session and model. See the [Cloud workspace sync specification](docs/cloud-workspace-sync.md) for behavior, setup, migration, and the planned guided onboarding flow.

The gateway observes work started in Conductor and records its outcome. A failure in that work cannot trigger a replacement agent. Sending a task from Telegram enables recovery for that turn. The Threads card pages through open and archived sessions.

In synced topics, text and voice notes follow the latest linked reply unless you set a default with `/threads`. If a saved selection conflicts with the binding and several threads remain, Telegram holds your message and attachments for a choice. Queued messages and media keep their chosen session through preparation, retries, and later `/threads` changes. The send receipt names the actual thread and model and includes a Conductor link. Once delivered, replies to your original Telegram message, including `/threads new <prompt>`, return to that same thread.

Conductor Cloud workspaces use [Conductor's official API](https://www.conductor.build/docs/api) when `CONDUCTOR_API_KEY` is configured. Telegram can create cloud workspaces (`/cloud`), browse projects (`/projects`), send messages, create ordinary threads, poll transcripts/status, rename workspaces and threads, search org-wide transcripts (`/fleet`), cancel sessions, and archive workspaces without writing Conductor's private database. Without an API key, cloud workspaces remain observe-only through the desktop app's local mirror.

Cloud workspaces created with `/cloud` are driven entirely over the API — discovery, prompt delivery, and polling work even when the Conductor desktop app is closed or absent. Project arguments to `/cloud` and `/projects` accept a list number from `/projects`, a project id, an exact name, or a unique name prefix. When the bot itself runs inside a Conductor cloud workspace, it honors `CONDUCTOR_API_URL` and attributes its requests via an `X-Conductor-Session-Id` header taken from `CONDUCTOR_SESSION_ID` — both injected by the cloud workspace environment, not user config.

Repo-targeted Telegram launches are Cloud-first. `/run`, repo-topic messages, and AI-routed new tasks use Cloud automatically when `CONDUCTOR_API_KEY` is configured and exactly one Cloud project matches the local repository's `origin` URL (SSH and HTTPS forms are treated as the same repository). Missing or ambiguous origins always fall back locally; in that hybrid mode automatic routing never guesses from a project name or remote basename. The cloud-only gateway has no local checkout to read an `origin` from, so repo topics there route on the topic's own repository name instead, matched whole against project names and against the repository name in each project's remote, and ask whenever that is not unique. `/run` and `/cloud` name a project for a single task there: they adopt an unlinked topic and say so, and never re-point a topic that is already linked. `/link` is the one way to change it. The bot states when it falls back to a local workspace because Cloud is unconfigured, project lookup failed, no project matched, or Telegram attachments require the local file bridge. `/cloud` remains available when you want to choose a Cloud project explicitly.

If a local prompt later fails because its CLI login disappeared, the bot can take the same Telegram workspace over through Cloud. Automatic replay is limited to launcher-confirmed startup authentication failures before any assistant or tool activity. The worktree must be clean and its exact commit must already exist on an `origin` branch; the bot rechecks that branch after Cloud provisioning and before it sends work. Because the public Cloud API does not expose the provisioned checkout SHA, the handoff carries the expected SHA and tells the Cloud agent to verify HEAD before any side effect. Dirty files, unpushed commits, and partially executed prompts are never silently replayed. The Cloud binding and first prompt are persisted as a recoverable pending launch before delivery; later overlapping requests use a durable, ordered outbox with stable message identities. Stop intent and uncertain cleanup also survive restarts, so a canceled pending launch cannot be replayed later. A Stop or Archive the API rejects is retried across restarts, but only until it is clearly hopeless: because a pending terminal request blocks later sends, one that cannot succeed is retired with an explanatory message rather than gating the workspace forever. Restricted read-only reviews remain local until the public Cloud API exposes equivalent permission-policy enforcement.

Cloud commands act on your whole Conductor organization with the configured `CONDUCTOR_API_KEY`. In a group chat, set `OWNER_USER_ID` so only you can create (`/cloud`), rename, query (`/projects`, `/fleet`), or run the lanes scheduler (`/lanes`) — without it, every member of the configured group shares that privilege.

The official API is still beta. Cloud operations therefore use runtime response and resource-identity validation, bounded retries only for idempotent requests, throttled non-overlapping polls, and persisted message-ID cursors that are never mixed with desktop SQLite row IDs. Enforced review permission policies are not exposed by the API, so hybrid-mode cloud `/review` attempts fail closed. Cloud-only mode can opt into [native reviews](docs/ovh-native-gateway.md#native-tasks-reviews-and-recovery), which use normal Conductor permissions.

Photos, screenshots, voice notes, and audio files sent as replies are staged or transcribed for the agent. An album counts as one message: every file in it goes to the same task, whichever photo carries the caption. A photo Telegram delivers late joins that same task for ten minutes, provided the task reached Conductor. Cloud-only mode also accepts videos, round videos and GIFs. Files sent without a caption reach the agent with an instruction to open them, and Telegram lets bots download files up to 20 MB. General-topic messages that the bot can only infer now ask for confirmation before starting or routing work.

## Durable lanes controller (Manifest v2)

Manifest v2 is the production orchestration path. It is disabled by default and runs as an independent `conductor-telegram lanes worker` process, so Telegram polling failures cannot stop delivery. Runtime workspace/session IDs and PR URLs live only in Command Center/Postgres. The versioned manifest contains repositories, prompt paths and hashes, dependency milestones, provider policy, merge policy, and deterministic validation only.

The OVH lanes service uses a 75-second renewable fenced lease. Its 20-second heartbeat, 30-second active poll, 3-minute idle poll, and 15-minute full reconciliation ensure that only one worker mutates Conductor or a Git host. Every external mutation is preceded by a deterministic durable action intent; messages, attestations, and notices bind their exact SHA-256 body. A lost response must reconcile the exact external payload before it can retry, so a lookalike tag cannot be mistaken for the commissioned result.

Copy [docs/lanes.manifest-v2.example.json](docs/lanes.manifest-v2.example.json) to `~/.conductor-telegram/lanes.manifest.v2.json`. Manifest v2 accepts only the approved provider/model/cap map (`claude/fable-5-1` primary or `claude/opus-5-1m` backup at 3, `codex/gpt-6-astra` primary or `codex/gpt-6-sol` backup at 2, `cursor/grok-4.7` at 2), rejects Sonnet, legacy Sol/Grok identifiers, cross-provider models, runtime IDs, and dependency cycles, and verifies every prompt SHA-256 both on startup and immediately before a commissioned delivery. Recurring schedules are `daily`, `weekly`, or `every <positive integer><m|h|d>` of at most a year. Validation probes must be public HTTP(S) GETs; local names, cloud metadata hosts and private, loopback or other non-public addresses are refused, as Command Center refuses them. Recurring lanes are inert unless `enabled` is explicitly `true`, and they may never auto-merge. The worker currently starts no automatic merges until GitHub and GitLab can bind the target branch in the merge mutation; an operator merges the reviewed PR, then the worker adopts and validates it. Stop legacy merge-agent sessions commissioned by older workers before resuming service.

Production workers require `LANES_STATE_BACKEND=http`, `COMMAND_CENTER_API_BASE_URL`, `COMMAND_CENTER_API_KEY`, `CONDUCTOR_API_KEY`, `BOT_TOKEN`, and `OWNER_CHAT_ID`. The OVH service is headless—it never polls or consumes Telegram updates—but it retains send-only credentials so the active lease holder can always emit a deduplicated safety alert. The Telegram control process receives the separate `BELONG_APPROVAL_CHANNEL_KEY`, which lets it ask Command Center for the owner's approval of a lane control; the lane worker never receives it, nor the retired `BELONG_HUMAN_APPROVAL_KEY`. `LANES_MANIFEST_SOURCE_REF` may carry the canonical Git revision; when omitted, workers identify the manifest by its content-addressed SHA-256 rather than a host-specific file path. Add `GITLAB_TOKEN` when a lane uses the GitLab adapter (`api` scope: it posts merge-request notes) or `canonical_evidence` with `kind: gitlab` (read API is enough); the worker refuses to start without it. For each such project, `doctor` checks pipeline listing and, when a pipeline exists, access to its variables endpoint. SQLite requires both `LANES_STATE_BACKEND=sqlite` and `LANES_STANDALONE=1`; it is intended only for standalone tests and is never an HTTP fallback. A standalone SQLite install cannot approve human-gated controls on its own: grants come only from a Command Center approval channel, so cutover, rollback, archive approval, release, validate and retire need `COMMAND_CENTER_API_BASE_URL` and `BELONG_APPROVAL_CHANNEL_KEY` there too.

The production HTTP/Postgres schema and transaction contract are maintained by the pinned Command Center implementation documented in [the lanes integration contract](docs/lanes-command-center-integration.md). Apply and verify that control-plane slice before enabling this worker; this repository does not run ad-hoc SQL against Command Center.

The durable CLI is:

```bash
conductor-telegram lanes worker
conductor-telegram lanes status --json
conductor-telegram lanes reconcile
conductor-telegram lanes hold <lane> --reason "operator reason"
conductor-telegram lanes release <lane>
conductor-telegram lanes validate <lane>
conductor-telegram lanes retire <lane> --merged-sha <full-sha> --evidence-json /path/to/evidence.json
conductor-telegram lanes import-legacy --source /path/to/legacy-queue.json --dry-run
conductor-telegram lanes import-legacy --source /path/to/legacy-queue.json --apply
```

Run the dry-run first. Pinned legacy IDs are candidates only: the importer prefers the workspace linked to the current PR head, then the newest unarchived candidate with verified progress, and quarantines ambiguity. If an exact merged PR is the only authoritative truth and all of its old workspace candidates are archived, the importer adopts the merged SHA without reviving or binding an archived workspace. An apply requires the controller lease to be free and the exact manifest revision already active; it renews that lease during the authoritative rescan and revalidates the fence immediately before writing. Untagged adopted workspaces remain untrusted for hygiene and need one exact, 24-hour Telegram archive batch approval (`/lanes archive-approval batch`).

Lane controls are scoped to the exact active manifest revision. `hold` atomically records the precise run status/stage and pauses only that lane; a queued `release` is human-approved, binds the exact current hold control, and restores that exact state only if the hold has not been replaced. `validate` is a human-approved, one-run permit bound to the exact current hold, run, and merged SHA for an already merged, held one-shot lane while the controller remains globally paused; rejected merged-CI or deterministic-validation evidence atomically fails its active attempt, releases capacity, and returns it to a durable hold without opening repair work. `retire` is human-approved, accepts only a regular bounded evidence file whose documents exactly name the active revision/lane/latest run/merged SHA, and atomically records immutable legacy-adoption evidence before ending the run as `validated`. A retirement packet must contain both a `merge_record` whose payload has `merged:true` and at least one successful validation receipt: fully green `required_checks` with empty missing/non-passing lists, `deterministic_validation` with `passed:true`, or `canonical_replay` with both `verified:true` and `passed:true` plus a non-empty verdict or receipt summary. Merge-only, failed, and empty packets are rejected. Direct recurring dependents must already be held or terminal. Retirement is intentionally unavailable through Telegram so a chat message cannot act as a large privileged evidence packet.

### Approving lane controls

Cutover, rollback, archive approval, release, validate and retire are human-gated, through Command Center's approval channel. The retired `BELONG_HUMAN_APPROVAL_KEY` approves nothing and is never sent; Command Center refuses a request that still carries it.

In Telegram, `cutover`, `rollback`, `archive-approval`, `release` and `validate` work from the owner's message alone. The bot checks the sender's user id in Telegram's update against the owner's, then asks Command Center for a short grant for that message, which covers only these controls and is not kept. No code is emailed. A command that reaches the bot more than 5 minutes after it was sent, because the bot was down, is not applied; send it again. Command Center decides whether it gives such a grant; for any other approver, or once codes are switched back on there, the owner approves with the standardized Belong emailed code (OTP) as described next. The same happens with a Command Center that does not offer the grant yet.

When a code is needed and there is no live approval, the bot asks Command Center to email one to the main Belong mailbox and answers the command, naming the masked mailbox, for example:

> Approval code sent to j\*\*\*@belong.net. Reply to this message with the 6-digit code within 10 minutes.

When the owner chat is a group, other bots there can read and keep every message, so the prompt goes to the owner's private chat with the bot instead, and the code is accepted only there; the group is told where the prompt went. If the bot cannot write to that chat, the group is told "To approve, open a private chat with this bot, send /start, then send the lane control again." and nothing is applied. Reply to the prompt with only the six digits. The bot relays the code, deletes your code message (up to three tries; delete it yourself if Telegram refuses), answers `Code accepted. Approvals open until HH:MM UTC.`, and then applies the control. Controls sent while a code is awaited wait behind it, up to five, and run once in order. Until that time, further controls apply without a code. When Command Center answers `A fresh approval code is required`, for instance after it restarted, the bot asks for a new code and the control waits for it. Only the owner (`OWNER_USER_ID`, or the private owner chat) can approve, from the owner chat, and only a six-digit reply to the current prompt counts. Any other reply to the prompt, a photo, file or command included, is deleted and not used. In every chat the bot reads, whether or not a code is pending, a message the owner types that may hold a code is deleted (up to three tries; a failed delete is reported), kept out of storage and never routed: text or a caption with no letters that is six digits apart from spaces and `. - _ , /` (`482 913`, `48-29-13`) or has six or more digits in a row, or text with exactly six digits in a row beside the word code, OTP, PIN, passcode or verification (`the code is 482913`). While a code is awaited, the owner's digits with no letters in that chat count as an attempt at it and are deleted too. Other text, such as `Approve at 600000 USD`, and other bot commands keep their normal handling. Forwarded messages, messages sent through an inline bot and messages posted on behalf of a chat never count as the owner. Refusals have fixed wording: a wrong code can be tried again, an expired code or too many wrong codes end the request, and a hold on new codes says when to try again.

`conductor-telegram lanes release|validate|retire` always ask for the code on the terminal, and refuse to run without a terminal to type it in. The CLI revokes its grant when it is done.

Codes and grants exist only in process memory: they are never logged, stored in the gateway database or written to disk. The cloud gateway stores a possible code reply without its text or caption, and the update log masks every digit. Approval and lane-state calls refuse redirects, so neither the service key nor the approval channel key and grant can follow one to another server. The channel key lets this service ask for a grant for the owner's own message, so keep it as closely as the owner's approval itself.

To switch over, in this order:

1. Create `BELONG_APPROVAL_CHANNEL_KEY` (48 random characters, no whitespace, distinct from every service key) for Command Center and in the Doppler config, or env file, this service reads.
2. Deploy Command Center (belong-agents) with the approval channel routes, then this service. A Mac gateway enrolled with `--with-updater` deploys `main` within a minute, so merge this change only after Command Center is live; until then human controls fail closed with "The approval code service is unavailable".
3. Run `conductor-telegram doctor`, then delete `BELONG_HUMAN_APPROVAL_KEY` from Doppler and every env file.

For the native OVH standby installation, run the lanes worker using [the systemd unit](packaging/systemd/conductor-telegram-lanes.service). Set its root-owned `/etc/conductor-telegram/lanes.env` to the approved HTTP state plane and manifest revision, then run `conductor-telegram doctor` in a foreground session with that environment before enabling the unit. The service is headless and does not run Telegram polling.

The worker stages a deterministic revision such as `growth-v2-<20 hex>` and logs it. Start with `/lanes shadow <revision>`. A shadow full reconciliation is read-only and reports missing/ambiguous projects, managed/duplicate workspace names, binding drift, exact PR/head drift, and read errors. Active full reconciliation applies the same inventory checks to every manifest repository and managed workspace, including unknown run tags and archived/live drift; an early corrective action does not postpone the unfinished sweep for another 15 minutes. After that comparison, credential doctor, legacy import report, disposable canary, and CI all pass, the single human cutover is `/lanes cutover <revision>`. `/lanes rollback` disables dispatch without deleting state or workspaces; it never enables the legacy Python shepherd. `/lanes resume` can recover only a safety pause that originated in active mode; shadow and rollback require their explicit cutover sequence. A manifest revision cannot replace the active policy while an older revision still has nonterminal work.

Delivery requires an adversarial reviewer distinct from the author, then two current-head final attestations from distinct providers. Attestations are accepted only from commissioned attempts with the exact nonce, run, stage, provider, head SHA, tag, and body hash, and terminal PR/review/validation output is not consumed until its Conductor session is idle. Merge is bound to owner/repository/base/head branch/head SHA and requires the configured case-sensitive named checks (`required_checks`) to pass; unrelated failing checks do not fail that gate when named checks are configured (the Git host's own mergeability, such as GitHub's `UNSTABLE`, can still hold the merge), and a missing required check remains unavailable rather than becoming a repair signal. A lane without named checks keeps the Git host's aggregate gate, and a red merged commit sends it to repair rather than pausing every lane. A lane with `canonical_evidence` is gated only on that host and project; see [the Command Center integration](docs/lanes-command-center-integration.md#check-receipts-and-canonical-ci-evidence). Both Git hosts reassert the expected head after a merge response. Completion requires the same named checks on CI for the stored merged SHA and the manifest's exact command/probe evidence; GitLab legacy evidence must use canonical GitLab repository/MR identity and can never be repaired through a guessed SHA mapping. Commentary markers alone do not count. Terminal workspace grace starts at the original terminal transition, and an untagged archive approval is bound to an immutable, expiring list containing the current workspace ID. Archive hygiene performs a second live-session preflight after recording its intent and immediately before mutation; a newly working session pauses the controller instead of being archived. The controller observes repository-native CI but never deploys, publishes, performs outreach, spends money, or changes secrets.

## Legacy lanes scheduler

An optional in-process scheduler keeps at most one working Cloud lane per configured provider, using that provider's model, from an ordered queue with dependencies. It is inert unless a config file is present at `LANES_CONFIG` or `~/.conductor-telegram/lanes.json`. Copy `docs/lanes.example.json` and replace the placeholders (`L1`, `https://github.com/example-org/example-repo`, example model ids).

Each tick (every `intervalMinutes`, and on `/lanes run`) looks up matching workspaces **including archived workspaces** by `[lane:<id>:…]` name containment, or by an explicit `sessionId` / `workspaceId`; names containing `[abandoned` are ignored. A listing outage — including a partial per-project fallback outage — skips the tick instead of creating a duplicate workspace. A lane is **working** when its newest session is `working` (even if the transcript is empty or unread), **done** when the last idle-turn assistant text contains a GitHub pull-request URL (tool payloads and reasoning/thinking items are ignored), **initializing** when no user message has been recorded yet, **paused** when it exists and is idle or in `error` but not done, **unknown** when status cannot be read or an idle transcript cannot be read, and **not created** otherwise. Providers under `maxActive` resume or create dependency-ready work. `/lanes pause` suppresses scheduled Cloud walks before any listing.

Each lane may add an optional `delivery` object, with any combination of `review`, `finals`, `merge`, and `validation`. `merge` requires `finals`, and `validation` requires `merge`, so the scheduler can prove its preconditions:

- `review` creates one adversarial reviewer on the first free provider in `rotation` other than the author, waits for its GitHub review, then messages the author once.
- `finals` runs two sequential final reviewers on distinct non-author providers. Their GitHub review body starts with `FINAL-REVIEW (<real model>): {"verdict":"approve"|"changes", ...}`. A change verdict returns the lane to its author and starts a fresh round after the next pushed turn.
- `merge` refreshes GitHub directly and requires a repo-bound open PR, the exact reviewed head, two commissioned approving GitHub attestations from distinct providers on that head, passing checks, and a conflict-free merge state. It does not depend on GitHub's aggregate approval state, so same-account validators remain verifiable. It uses `method` (`squash`, `merge`, or `rebase`) and accepts `MERGED BY AGENTS` only when its full SHA matches GitHub's merge commit. Conflicts go back to the author for a rebase.
- `validation` runs the exact configured `verification` once against the merged base on a provider distinct from the author and merge executor. A `VALIDATED (<real model>)` or `VALIDATION FAILED (<real model>)` marker is advisory until a matching terminal Conductor command/tool receipt is present; passing completion also requires green CI on the merged SHA. Failed validation may open a narrowly scoped repair PR but never deploys directly.

Stage prompts are paths relative to `lanes.json` and support `{{laneId}}`, `{{laneTitle}}`, `{{prUrl}}`, `{{round}}`, `{{slot}}`, `{{model}}`, `{{previousFinalReview}}`, `{{mergeMethod}}`, `{{mergeHeadSha}}`, `{{deployNotes}}`, `{{replayNotes}}`, and `{{verification}}`. Required safety/marker instructions are appended by the scheduler. The example config and prompt templates live in `docs/lanes.example.json` and `docs/prompts/`.

The scheduler keeps its delivery and nudge ledger in SQLite. Two nudges without a newer assistant response mark a session dead; recovery starts a **new session in the same workspace** and always targets that workspace's newest session. Rate-limit reset timestamps found in assistant transcripts suppress work until the reset, and the next available provider in a stage rotation acts as the stand-in using its real model in markers.

Hygiene runs after each active tick. It archives finished review/final/merge/validation workspaces and all lane workspaces after merge, never archives a working newest session, and never recreates a matching archived workspace. `/lanes archive` runs the same hygiene immediately. `/lanes merge <id>` forces a policy check but cannot bypass final approvals or dependency/conflict rules. `/lanes` shows `author → review → finals → merge → validation` progress per lane. All `/lanes` forms remain owner-only through the existing middleware; merges, validations, and archive batches send one-line Telegram notices.

Prompt paths in the config are relative to the config file's directory.

## Manual Telegram setup

If you want to configure the bot manually instead of using the CLI wizard, the bot supports two operating modes:

- Private chat mode: talk to the bot directly in a one-on-one chat.
- Forum topic mode: run the bot in a Telegram supergroup with Topics enabled so each workspace gets its own topic.

### Private chat mode

1. Create a bot with BotFather and copy the token into `BOT_TOKEN`.
2. Temporarily set `OWNER_CHAT_ID=0`.
3. Start the bot.
4. Open a direct chat with the bot and send `/start` or `/setup`.
5. If the bot shows a `Use This Chat` button, tap it. The bot will save this private chat automatically.
6. Leave `OWNER_USER_ID` empty.
7. Restart the bot only if you are running it with hardcoded env vars outside the CLI.

In cloud-only mode, send `/setup topics` in the private chat to turn on Telegram's topic sidebar there. New work then opens its own private topic, listed in the sidebar; existing work stays where it is.

### Forum topic mode

Add the bot to your target group, make it admin, then run setup in that group.

1. Create a Telegram supergroup.
2. Enable `Topics` in the supergroup settings.
3. Add the bot to the supergroup.
4. Promote the bot to admin with permission to create/manage topics and send messages.
5. Temporarily set `OWNER_CHAT_ID=0` and `OWNER_USER_ID=0`.
6. Start the bot.
7. Send `/setup` in the target supergroup.
8. If the bot shows a `Use This Chat` button, tap it. The bot will save this supergroup and your Telegram user automatically.
9. Restart the bot only if you are running it with hardcoded env vars outside the CLI.

New workspaces will create one forum topic per workspace automatically. Repo topics can also be created from `/repos` and reused as the stable home for that repository's current workspace. If topic creation fails because the chat is not a forum or the bot lacks permissions, the bot falls back to normal chat messages.

If the bot is already configured for your private chat, you can also add it to a new group and send `/setup` there from the same Telegram account. The bot will show what is missing and can switch itself into group/forum mode from that chat without first resetting `OWNER_CHAT_ID`.

### Bootstrap mode

When `OWNER_CHAT_ID=0`, the bot temporarily allows `/start`, `/help`, and `/setup` before auth is configured. This is the intended bootstrap mode for letting the bot configure the active chat for you.

## CLI commands

```
conductor-telegram              Start the bot (foreground)
conductor-telegram setup        Interactive configuration wizard
conductor-telegram doctor       Validate config, token, paths, and connectivity
conductor-telegram status       Show configuration health
conductor-telegram lanes worker Run the independent fenced lane controller
conductor-telegram lanes status --json  Read the durable control-plane snapshot
conductor-telegram lanes reconcile      Run one full reconciliation pass
conductor-telegram lanes import-legacy  Plan/apply the one-time legacy adoption
conductor-telegram install-plugin  Install MCP server into Claude Code
conductor-telegram help         Show all commands
conductor-telegram --version    Show version
```

## Configuration

Config is stored at `~/.conductor-telegram/config.json` (created by `setup`).

**Precedence:** CLI flags > environment variables > config.json > defaults

| Flag | Env Var | Description |
|------|---------|-------------|
| `--token` | `BOT_TOKEN` | Telegram bot token |
| `--chat-id` | `OWNER_CHAT_ID` | Your Telegram chat ID |
| `--db-path` | `DB_PATH` | SQLite database path |
| `--doppler-project` | `CONDUCTOR_TELEGRAM_DOPPLER_PROJECT` | Doppler project used by foreground and launchd runtimes |
| `--doppler-config` | `CONDUCTOR_TELEGRAM_DOPPLER_CONFIG` | Doppler config used by foreground and launchd runtimes |
| | `OWNER_USER_ID` | Your Telegram user ID (required for forum mode) |
| | `TELEGRAM_CLOUD_SYNC_CHAT_ID` | Forum group that receives Cloud workspaces created outside Telegram (cloud-only mode) |
| | `TELEGRAM_CLOUD_SYNC_INPUT` | `commands` during gateway coexistence, or `all` for ordinary text and voice replies (default: `all`) |
| | `CONDUCTOR_WORKSPACES_DIR` | Conductor workspaces directory |
| | `CONDUCTOR_REPOS_DIR` | Repository directory |
| | `CONDUCTOR_DB_PATH` | Conductor's own database path |
| | `TELEGRAM_DEFAULT_AGENT_TYPE` | Default agent: `claude` or `codex` |
| | `TELEGRAM_DEFAULT_MODEL` | Default model for agents |
| | `TELEGRAM_REVIEW_AGENT_TYPE` | Agent type for `/review` sessions |
| | `TELEGRAM_REVIEW_MODEL` | Model for `/review` sessions |
| | `TELEGRAM_AGENT_PERMISSION_MODE` | Legacy Claude permission mode (default: `acceptEdits`) |
| | `CONDUCTOR_API_BASE_URL` | Conductor API origin (default: `https://api.conductor.build`) |
| | `CONDUCTOR_API_KEY` | Bearer API key for supported Conductor Cloud operations |
| | `CONDUCTOR_CLOUD_BACKEND` | `auto` (use API when keyed), `api` (require key), or `off` |
| | `LANES_CONFIG` | Path to the optional lanes scheduler JSON (default `~/.conductor-telegram/lanes.json`) |
| | `LANES_MANIFEST` | Path to strict Manifest v2 (default `~/.conductor-telegram/lanes.manifest.v2.json`) |
| | `LANES_MANIFEST_SOURCE_REF` | Optional canonical Git source revision; defaults to the cross-host manifest SHA-256 |
| | `LANES_STATE_BACKEND` | Durable state backend: production must be `http`; `sqlite` is explicit standalone/test only |
| | `COMMAND_CENTER_API_BASE_URL` | Command Center origin for the durable lane state API |
| | `COMMAND_CENTER_API_KEY` | Service credential for the durable lane state API |
| | `BELONG_APPROVAL_CHANNEL_KEY` | Approval channel key (at least 40 characters): lets Telegram and the CLI ask Command Center for an emailed approval code for human lane controls; never given to the worker. Replaces the retired `BELONG_HUMAN_APPROVAL_KEY` |
| | `GITLAB_TOKEN` | GitLab API token, required by manifests with GitLab-delivered lanes or canonical GitLab evidence |
| | `TELEGRAM_WHISPER_MODEL` | whisper.cpp model name or path (default: `base`) |
| | `TELEGRAM_RICH_MESSAGES` | Cloud-only: `off` sends formatted HTML instead of Telegram rich messages (default: on) |
| | `TELEGRAM_PROGRESS_DRAFTS` | Cloud-only: `off` shows private-chat progress as a quiet message instead of a draft (default: on) |
| | `TELEGRAM_WIDGETS` | Cloud-only: `off` shows Mission Control as a card in private chats instead of a live widget (default: on) |
| | `TELEGRAM_EPHEMERAL` | Cloud-only: `off` posts quick lookups in groups as normal messages (default: on) |
| | `TELEGRAM_CONTROL_CARDS` | Cloud-only: `off` stops new workspace topics from getting a self-updating control card (default: on) |
| | `TELEGRAM_COMMAND_MENU` | Cloud-only: `off` leaves Telegram's command menu untouched at startup (default: set from the command registry) |
| | `TELEGRAM_NATURAL_LANGUAGE` | Cloud-only: `off` disables plain-language and voice requests to Mission Control (default: on) |
| | `TELEGRAM_NATIVE_ATTACHMENTS` | Cloud-only: `off` sends files as signed links instead of native Conductor attachments (default: on). The gateway uses signed links when the endpoint is unavailable, a message has over 10 attachments, storage or Conductor refuses a file, or the upload still fails after three attempts |
| | `CONDUCTOR_MCP_URL` | Cloud-only: hosted Conductor MCP endpoint for read-only lookups (default: the API origin's `/mcp`); `off` uses the API alone |
| | `TELEGRAM_CONDUCTOR_MCP` | Set to `off` to disable hosted MCP lookups, even with an explicit endpoint |
| | `CONDUCTOR_MCP_TIMEOUT_MS` | Hosted MCP call timeout in milliseconds. Use an integer from `1` through `60000`. Missing or invalid values use `10000` |

Conductor app settings are read from `~/.conductor/settings.toml` first, with the legacy Conductor DB `settings` table as fallback. The bot uses Conductor's default/review model settings, Codex thinking levels, Claude effort levels, and git branch prefix settings when Telegram-specific env vars are not set.

To keep runtime secrets in Doppler, persist only the non-secret project/config references:

```bash
conductor-telegram service install \
  --doppler-project <project> \
  --doppler-config <config>
conductor-telegram doctor
```

The installer verifies the persistent Doppler identity available to launchd, removes each Doppler-managed value from `config.json`, and writes a plist containing only the Doppler executable, project/config references, and an explicit allowlist of environment names—not values or a Doppler service token. The allowed names are `BOT_TOKEN`, `OWNER_CHAT_ID`, `OWNER_USER_ID`, `TELEGRAM_CLOUD_SYNC_CHAT_ID`, `TELEGRAM_CLOUD_SYNC_INPUT`, `CONDUCTOR_API_BASE_URL`, `CONDUCTOR_API_KEY`, `CONDUCTOR_CLOUD_BACKEND`, `COMMAND_CENTER_API_BASE_URL`, `COMMAND_CENTER_API_KEY`, `BELONG_APPROVAL_CHANNEL_KEY`, `GITLAB_TOKEN`, `LANES_MANIFEST`, and `LANES_MANIFEST_SOURCE_REF`. The lane worker deliberately receives every applicable value except `BELONG_APPROVAL_CHANNEL_KEY`, and its launch strips both that and the retired `BELONG_HUMAN_APPROVAL_KEY` from an inherited environment; only the Telegram process can ask for human-gated controls. Use `BOT_TOKEN` exactly; `TELEGRAM_BOT_TOKEN` is not an alias.

`start`, `status`, and `doctor` automatically re-enter the configured Doppler runtime. Run `service install` again after adding a new allowed secret name. A value-only rotation needs only a service restart.

If Doppler is not configured, keep `CONDUCTOR_API_KEY` only in the bot's mode-`0600` config file or service environment. It is excluded from child-agent environments and must not be copied into repositories, Conductor workspace environment variables, prompts, or MCP configuration.

Existing `.env` files are auto-detected and can be imported during setup.

## MCP server

The MCP server runs inside Conductor workspaces and gives agents these tools:

| Tool | Description |
|------|-------------|
| `report_status` | Report progress back to Telegram (status label + message) |
| `report_artifact` | Report a deliverable: PR, commit, or file |
| `request_human` | Ask the operator a question, optionally with button choices |

The `request_human` tool blocks (polls for up to 5 minutes) until the operator answers via Telegram — either by tapping a button or replying with free-form text.

Install with `conductor-telegram install-plugin` or during setup.

## Database

SQLite database at `~/.conductor-telegram/conductor-telegram.db` with WAL mode for concurrent writes from the bot and multiple MCP server instances.

**Tables:**

| Table | Purpose |
|-------|---------|
| `workspaces` | Tracked workspace state, status, repo path, Telegram thread |
| `events` | Status updates, artifacts, and human requests from MCP |
| `decisions` | Questions posed to the operator with answers |
| `telegram_message_links` | Maps Telegram messages to workspaces for reply routing |
| `thread_cursors` | Per-Conductor-session forwarding cursors for thread fan-out |
| `bot_heartbeat` | Process liveness, boot count, and last exit details |
| `meta` | Durable Cloud launches, ordered messages, stop/archive intents, work leases, recovery notices, and the lanes pause flag |
| `pr_records` | GitHub PR/check/merge state verified by repo + branch |
| `merge_intents` | Expiring requester-bound confirmations for an exact PR head SHA |
| `repo_topics` | Durable Telegram forum topics mapped to repos for no-guess launch routing |
| `route_attempts` | Redacted routing audit log for routed, failed, confirmed, and cancelled attempts |
| `lane_actions` | Create/nudge history for the optional lanes scheduler |
| `lane_delivery_state` | Durable per-lane review, final, merge, and validation stage state |
| `lane_session_health` | Unanswered-nudge and reset-time ledger for lane sessions |
| `lane_provider_outages` | Provider rate-limit reset times used by stage rotations |

## Development

```bash
git clone https://github.com/belongnet/conductor-telegram.git
cd conductor-telegram
npm install

# Run in development mode
npm run dev           # CLI entry point
npm run dev:bot       # Bot directly
npm run dev:mcp       # MCP server

# Build
npm run build

# Type check
npm run typecheck

# Run tests
npm test
```

Requires Node.js v22+. See [CONTRIBUTING.md](CONTRIBUTING.md) for branching, commit style, and PR guidelines. Intentionally deferred repository work is tracked in [TODOS.md](TODOS.md).

## Troubleshooting

Run `conductor-telegram doctor` to check all components:

```
$ conductor-telegram doctor

  Node.js     ✓ v22.14.0 (required >=22)
  Config      ✓ ~/.conductor-telegram/config.json (0600)
  Bot token   ✓ @MyBot connected
  Database    ✓ ~/.conductor-telegram/conductor-telegram.db
  Conductor   ✓ ~/Library/Application Support/com.conductor.app/conductor.db
  Conductor Cloud API  ✓ api-key authenticated; 3 cloud project(s) visible
  GitHub CLI  ✓ gh version 2.x.x
  MCP Plugin  ✓ ~/.claude/plugins/conductor-telegram-mcp installed
  Repos       ✓ ~/conductor/repos (4 repositories)
```

**Common issues:**

- **"Bot token is invalid"**: Token may be revoked. Create a new one with @BotFather and run `conductor-telegram setup`.
- **"better-sqlite3 failed to load"**: Run `npm rebuild better-sqlite3`. If that fails, install Xcode CLI tools: `xcode-select --install`.
- **"Conductor DB not found"**: Install [Conductor](https://conductor.build) or set `conductorDbPath` in config.

## Upgrading

```bash
npm i -g conductor-telegram@latest
conductor-telegram doctor
```

Config is preserved across upgrades. The `doctor` command validates everything still works. Release notes live in [CHANGELOG.md](CHANGELOG.md).

## Mac gateway deployment

A gateway host keeps itself current. Enrolling is opt-in:

```bash
conductor-telegram service install --with-updater
```

This registers a third LaunchAgent, `net.belong.conductor-telegram.updater`, alongside the bot and its watchdog (plus the independent lanes job when `--with-lanes` is selected). A plain `service install` never enrolls the updater, so published-package users keep the normal `npm i -g conductor-telegram@latest` upgrade contract. Every minute the agent fetches `origin/main` into a canonical checkout at `~/.conductor-telegram/gateway/repo` (cloning it on first run, so a fresh machine self-bootstraps), and whenever the remote moves it redeploys:

```bash
scripts/gateway-update.sh       # the poller — copied to ~/.conductor-telegram/bin/ at install
scripts/deploy-mac-gateway.sh   # the deploy it triggers
```

Each deploy runs the Node 22 typecheck/tests/build in the checkout, then packs a release tarball and installs *that* globally — the live gateway is a copy, so nothing the deploy does to the checkout (git reset, `npm ci`) can touch running code before all gates pass. Only then does it reinstall and restart the launchd service and run `doctor` as a configuration/connectivity gate. A failure before the install step leaves the previous gateway untouched and running; a failure at the doctor stage means the new build is already live and gets retried. Failed revisions retry on a 30-minute backoff until a new push lands. Deploys have a hard 40-minute timeout, refuse non-fast-forward (force-pushed) branch tips, and report success/failure straight to the owner's Telegram chat when the bot token is in `config.json`. All three agents are `RunAtLoad`, so a reboot restarts the bot and immediately catches up on any pushes it slept through. Progress lands in `~/.conductor-telegram/update.log`; `service status` shows the deployed revision; `service stop` is respected — auto-deploys will not resurrect a bot the operator stopped.

Polling means no self-hosted runner, no inbound webhook, and no GitHub credentials on the machine — the repo is public, so the updater fetches anonymously. Note the flip side: enrolling a machine means anyone who can push to `main` can run code on it within a minute. Saved Doppler project/config references survive each reinstall, so deployment never needs to materialize secret values in the checkout or launchd plist.

Updater environment overrides, baked into the agent when set at `service install --with-updater` time: `CONDUCTOR_TELEGRAM_GATEWAY_HOME` (state + checkout root, default `~/.conductor-telegram/gateway`), `CONDUCTOR_TELEGRAM_GATEWAY_REMOTE` (git URL), `CONDUCTOR_TELEGRAM_GATEWAY_BRANCH` (default `main`), `CONDUCTOR_TELEGRAM_GATEWAY_LOG` (default `~/.conductor-telegram/update.log`).

## License

MIT - Built by [Belong.net](https://belong.net)
