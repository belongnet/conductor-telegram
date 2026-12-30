# Changelog

All notable changes to conductor-telegram are documented here.

## [1.0.1] - 2026-12-28

### Changed
- **Approve lane controls from the owner's Telegram message.** `/lanes cutover`, `rollback`, `archive-approval`, `release` and `validate` no longer ask for an emailed code when Command Center gives a grant for the owner's own message. Only the owner can send them, from the owner chat. The command line still asks for a code, and so does Telegram when Command Center wants one or does not offer the grant yet.
- **Newest models in the recovery order.** The default order is now Claude `fable-5-2`, Codex `gpt-6.3-astra`, Claude `opus-5-6-1m`, Codex `gpt-6.2-sol`, then Cursor `grok-4.7`. Lane manifests accept the new names and keep the earlier ones, so a stored manifest stays valid.

## [1.0.0] - 2026-12-15

### Added
- Mission Control for the cloud-only gateway. `/home`, and `/start` in the bot's private chat, shows Running, Need you and Done today counters, what needs the owner (open questions, failures and blocked work) and a table of running agents with their model, elapsed time and latest progress. A counter filters the view and a second tap clears the filter; buttons open New task, Workspaces, Inbox and Activity. In a private chat home is a live Telegram widget, answered within Telegram's 15-second window; in groups, or without widgets, it is a rich card with buttons. An open view refreshes in place at most every 15 seconds, only when what it shows has changed, for six hours after it was last used. A card deleted in Telegram stays deleted: its refresh stops, and `/home` draws a new one. A visible question with options takes two taps to answer from home. Free-form answers use a reply or `/answer`. Home in the bot's private chat covers the work of every chat the gateway serves; in a group it covers only that group's work.
- Workspace control cards. `/status` in a workspace topic shows its state, model and effort, latest progress, open question and pull request, with Preview, Latest reply, Threads, New agent, Review, More (sleep or wake, archive, sections, files and a copyable Conductor link), Cancel turn and Stop all. A topic opened for new work gets a card that keeps itself current, silently, at most every 30 seconds, until the card is deleted.
- Guided `/new`: a project, then a model with Conductor favorites first, then optional effort and fast mode; the next message is the task. New agent does the same for a new thread in an existing workspace. A choice applies to that one workspace or thread; the configured default and the recovery order are unchanged.
- New commands: `/home`, `/new`, `/inbox`, `/activity [hours]`, `/models`, `/cancel` (the current turn only; other agents keep running, and the bot says when Conductor dropped messages queued behind the turn, so they can be sent again), `/resume` (explicit, and never replays old queued work), `/sleep`, `/archive`, `/restore`, `/preview [port|off]`, `/sections [new <name>]`, `/files` and `/answer <number> <answer>`. `/workspaces` finds followed, archived and app-created work and links the last; `/threads` archives and reopens threads. Every existing command is kept.
- Plain-language and voice requests. Short, whole requests such as "What's waiting for me?", "Show me everything running", "Start a new Codex agent here", "Show me the preview", "What happened overnight?", "Move this into Backend" and "Stop this agent, not the others" are recognized by a fast local check, and ambiguous untargeted messages by the Conductor AI router. Views open at once; inferred section moves, cancels, stops, sleeps and archives always ask first, while typed commands act at once. A section move is recognized only for a section that exists, so "move this into utils.ts" reaches the agent. Longer, multi-line or file-carrying messages, and every command including `/send`, reach the agent as before; so does a voice note captioned `/send`. A voice note with nothing else in it is checked after transcription and its status card shows what was heard. `TELEGRAM_NATURAL_LANGUAGE=off` turns this off.
- `/setup topics` turns on Telegram's topic sidebar in the bot's private chat, so new work opens its own private topic there.
- A read-only client for Conductor's hosted MCP server answers interactive lookups: identity, models, projects, workspaces, sessions, messages, sections and previews. Every connection must prove the same user, organization and scope the API reported before its answers are used, and every answer is validated against the API's schemas. During an outage, reads with an API equivalent fall back to the API and `/ping` reports MCP as degraded. Model discovery uses the last catalog or configured models. `CONDUCTOR_MCP_URL` (or `off`) and `CONDUCTOR_MCP_TIMEOUT_MS` configure it.
- A live model catalog from Conductor with models, efforts and fast mode, favorites first, then the configured fallback order. The last list survives restarts and outages.
- Native Conductor attachments. Files sent from Telegram are uploaded into the Conductor session and travel as attachment ids; an interrupted upload is never reused. The gateway uses signed links for messages with more than 10 attachments, unavailable endpoints, refused files, uploads still failing after three attempts and deployments with `TELEGRAM_NATIVE_ATTACHMENTS=off`. Videos, round videos and GIFs are taken like photos.

### Changed
- Cloud-only replies, cards and tables use Telegram rich messages with styled buttons, expandable details, native tables and copy buttons. Short progress in a private chat appears as a short-lived draft, while a longer report, or a draft Telegram refuses, is sent as a quiet message. Latest reply in groups uses an owner-only ephemeral message when available and a regular group message otherwise. Notifications are reserved for questions, failures and final answers. Each feature falls back to what was sent before: a method Telegram does not offer is remembered for six hours, then tried again. Set `TELEGRAM_RICH_MESSAGES`, `TELEGRAM_PROGRESS_DRAFTS`, `TELEGRAM_WIDGETS`, `TELEGRAM_EPHEMERAL` or `TELEGRAM_CONTROL_CARDS` to `off` to switch one off.
- Telegram's command menu and `/help` are generated from one command registry, which now also lists `/fleet` and `/lanes`; `TELEGRAM_COMMAND_MENU=off` leaves the menu untouched at startup. `/ping` adds Mission Control diagnostics: whether plain-language requests are on, what happened to the command menu at the last start, and the last widget error.
- Conductor's router may answer "manage" for an ambiguous untargeted request without files, when plain-language requests are on. Mission Control then opens the view or asks before any change, and an unusable answer is declined like an unclear one.
- In the bot's private chat, `/decisions` also lists questions asked in the synced group, and `/answer` answers them.
- The Conductor API client adds sleep, unarchive for workspaces and sessions, previews, sections, favorite models, attachments, and the creator, state and since filters for listing workspaces.

### Fixed
- Sleep waits for submissions already in flight, suppresses older pending work and preserves later messages. A retried cancellation checks the original turn. Old thread choices expire when a workspace stops or is archived.
- Discovery can link a workspace when an idle thread lacks model information and another thread has a known model. Replies stay tied to their original thread.
- Linking a workspace records native completions without starting recovery for app-created work. A manually linked group topic accepts messages immediately.
- Choosing or canceling a launch or confirmation retires its other buttons. Canceling a guided launch restores the live workspace card. Model lists respect the enabled providers, even during an outage.
- Activity and Done today count busy workspaces correctly. Thread controls page through both open and archived threads. Private-topic widgets, synced-group decisions, long questions and fallback cards retain their context.

### Security
- Mission Control buttons carry an opaque id, `ix:` plus 12 random characters; the action, owner, chat, card, expiry and single use are kept in the gateway database. A stale, foreign, expired or reused button is refused with fixed wording. Buttons that only open views expire after seven days and buttons that change something after 30 minutes. A change applies once, even when pressed twice or retried after an outage; Review starts work, so it counts as a change. A change refused because of the work's state, such as Cancel turn with nothing running, leaves its button usable.
- A group's Mission Control shows and controls only that group's work; only the owner's private chat sees all of it.
- The hosted MCP client can call only read tools. Mutations stay on the native API, and an uncertain mutation is never retried through another transport.
- Hybrid installations, durable lanes, emailed approval codes and agent permissions are unchanged.

## [0.17.0] - 2026-11-18

### Changed
- Human lane controls are approved with an emailed code, the standardized Belong OTP flow, instead of the retired `BELONG_HUMAN_APPROVAL_KEY`. In Telegram, `/lanes cutover`, `rollback`, `archive-approval`, `release` and `validate` ask Command Center to email a code to the main Belong mailbox and answer "Approval code sent to <mailbox>. Reply to this message with the 6-digit code within 10 minutes." When the owner chat is a group, the prompt goes to the owner's private chat with the bot and the code is accepted only there; if the bot cannot write to it, the group is asked to open that chat and send /start, and nothing is applied. Only the owner's reply to the prompt, with only the six digits, is checked. The code message is then deleted, the bot answers "Code accepted. Approvals open until HH:MM UTC." and applies the control. Controls sent while a code is awaited wait behind it, up to five, and each runs once. Controls inside the approval window apply without a code, and Command Center's "A fresh approval code is required" asks for a new one. A refused code, an expired one, too many wrong codes and a hold on new codes each have fixed wording.
- `conductor-telegram lanes release`, `validate` and `retire` ask for the code on the terminal and refuse to run without one. The grant is revoked when the command ends.
- A standalone SQLite lanes install needs a Command Center approval channel for human-gated controls; it cannot approve them on its own.
- `BELONG_APPROVAL_CHANNEL_KEY` replaces `BELONG_HUMAN_APPROVAL_KEY` in the Doppler allowlist, the durable lanes launchd requirements and `doctor`, which also checks that the key has at least 40 characters, no whitespace and matches no other key. The lane worker never receives either key: its launchd and systemd launches strip both. Create the new key before deploying, deploy Command Center first, then this release, and delete the old key once both are live.

### Security
- Approval codes and grants stay in process memory. Every reply to an approval prompt, of any kind, and every owner message that may hold a code, in any chat the bot reads and whether or not a code is pending, is kept out of the gateway database and never reaches a workspace, the AI router or a download. Replies to a prompt and anything that could hold the code are deleted, with a failed delete reported, and the update log masks every digit. Forwarded messages, messages sent through an inline bot and messages posted on behalf of a chat never count as the owner.
- Only what the owner types is claimed as a possible code: a reply to the approval prompt, a message with no letters that is six digits apart from spaces and `. - _ , /` or has six or more in a row, exactly six digits beside the word code, OTP, PIN, passcode or verification, and, while a code is awaited, digits with no letters in that chat. Other text, such as "Approve at 600000 USD", and other bot commands keep their normal handling.
- Approval calls and lane-state calls refuse redirects, so neither the service key nor the approval channel key and grant can follow one to another origin. They cap the response size and time out, and pass on at most one line of Command Center's error text; the chat gets fixed wording. A grant must name this channel and approver and is held for at most 31 minutes.
- The router's Claude CLI and voice transcription start with the same minimal environment as agents, so they no longer inherit the bot's Telegram, Conductor, Command Center or approval credentials.
- A lanes worker refuses to start while it holds an approval key. Its container unit clears both keys after the env file, and lane commands other than release, validate and retire no longer receive one through the Doppler runtime.

## [0.16.1] - 2026-11-18

### Changed
- Telegram cloud work falls back across the newest models only: Fable 5.2, GPT-6 Astra, Opus 5.5, GPT-6.1 Sol, then Grok 4.7. The founder-approved provider order is unchanged.
- Lane manifests may name Fable 5.2, Opus 5.5 and GPT-6.1 Sol. The current models are still accepted, so the Command Center manifest can move to the new ones without another worker release.
- The example gateway environment defaults to Fable 5.2.

## [0.16.0] - 2026-10-13

### Added
- The lanes worker accepts the current Command Center manifest, including check allowlists and canonical GitLab evidence. It sends exact check and pipeline receipts for the reviewed head and merged commit, and `doctor` checks access to every GitLab project those lanes use.
- A lane whose CI never decides a commit sends a Telegram alert after an hour while its gate stays closed.

### Fixed
- A failed merged commit sends only its lane to repair instead of pausing every lane. Brief CI or mergeability changes now wait for a fresh gate result instead of restarting the worker.
- GitLab squash merges validate the commit left at the target branch tip. Recurring schedules the manifest accepts are also scheduled correctly.
- The optional OVH container lanes unit mounts the manifest's prompts directory, so a current manifest can start while the lanes remain paused.
- Pre-upgrade merge-agent sessions are retired before lane work resumes, including sessions for lanes removed from the manifest.

### Security
- Canonical GitLab evidence ignores unrelated branches and pipeline sources, rejects pipelines with supplied variables, and checks every job's latest run before accepting a green pipeline. A posted commit status cannot turn a failed job into passing evidence.
- Merge execution requires an operator. GitHub PR identity and base branch, and GitLab merge-request identity, are checked before external merge results or CI evidence are adopted.

## [0.15.1] - 2026-10-02

### Fixed
- Workspaces started from Telegram are called by their task again, in Conductor and in their topic. The gateway creates each one under a `telegram-<id>` key, which it needs to recover a lost create response, and Conductor never titles a workspace created with a name, so the minute-by-minute sync copied that key over the task's first line and topics ended up called `[agents] telegram-b9bed051-9e94-…`. The key now stays out of sight: the topic opens under the task's first line, and as soon as Conductor has titled the workspace's first thread, which it does from the task even when the agent's first turn fails, the workspace takes that title in Conductor and in its topic. A tag another tool put around the key, such as `[agents] `, is kept. A name given with `/rename` or in Conductor since creation is never replaced, including by a title rename that was already on its way.
- On upgrade, each open workspace this gateway created is renamed the same way, a few seconds apart, and Telegram shows one "topic renamed" notice for each. Only a topic the gateway opened for that workspace, and that still follows it, is renamed; a topic you made, or one newer work has since taken over, keeps its name. The title is taken as data: one line, without bracketed tags or invisible characters, so it can never pose as another tool's name tag, and a long one is cut without splitting a character. A rename Conductor refuses or loses is tried again, less and less often, and never holds up a reply.
- A fallback to another model is visible where the work is. The notice names the model that stopped, why, and the one taking over ("claude (fable-5-1) ran out of usage credits. Continuing in codex (gpt-6-astra); existing work is kept."), and it is also posted silently in the workspace's topic when the turn's card sits elsewhere, such as General after a routed task, or was sent more than 15 seconds earlier. A reply to it continues with the replacement, including a review's replacement reviewer and a thread chosen with `/threads`, never the model that ran out. The card keeps the model to the end: "Conductor task finished after recovery in codex (gpt-6-astra)."
- Threads the gateway opens are called what they are, "Recovery", "Review PR #12", or the first line of a `/threads new` task ("2 attachments" when it came with files alone), instead of `Task recover:<uuid>:<uuid>`. Threads opened before this release read as "Recovery", "Review" or "Thread" in Telegram, the send receipt included, without being renamed. Naming a new thread no longer delays its task.
- A lost create response is reconciled even when another tool tagged the new workspace's name in the meantime, and the router workspace is recognised the same way. A workspace the gateway is still creating is never adopted by discovery as someone else's work.
- Renaming a topic that no longer exists no longer opens a new one, and no longer leaves a delivery blocked with the gateway reporting itself unready.
- A status tag another tool puts in front of a workspace's name, such as `[!]`, no longer renames its topic. A renamer that flags a workspace while it waits on you, and clears the flag when work resumes, renamed the topic on every flip, with a "topic renamed" notice each time. The topic, the workspace's name in every message the gateway sends, the router's list and its "Send this to …?" confirmation now go by the name without the tag. Conductor's own name keeps it, as `/fleet` lists it, and a lettered tag such as `[agents]` stays everywhere. On upgrade, a topic currently carrying such a tag is renamed once, and a stored name that still carries one is corrected at startup, so stopped work shows the same name without revisiting Conductor.
- A message sent to work that is gone is answered instead of routed. A plain message, voice note or file in the topic of an archived or failed workspace, or a reply to one of its messages, went to the AI router as bare text, and the router proposed an unrelated workspace for it. It is now told the workspace is no longer in Conductor and that nothing was sent, and so is a reply to the notice that a launch failed, a reply to any of its messages sent from a topic that has since moved on to other work, and a command such as `/send` or `/stop` addressed to it, which used to be answered with a hint to use the very topic it came from. When the workspace's closed topic refuses the answer, it is given in General rather than left undelivered. `/run <project> <task>` in that topic still starts new work there. In a repository topic a plain message still starts new work; a reply to the old work's message no longer starts a workspace named after the reply.
- The AI router can say it cannot place a message. It could only answer with a project or a workspace, so "Continue" sent with nothing to continue still came back with a target to confirm. A message it could only guess at now proposes nothing, says how to place it, quotes the message back, so a voice note's transcript is not lost, and names the files it did not keep. It is told never to choose by a workspace's place in the list or a mark in its name. Its answer is also shown as written in the router's Conductor thread, rather than with typographic quotes.
- A topic is opened only for a workspace that exists. A launch opened its topic first, so when Conductor could not create the workspace the topic announced it, closed seconds later, and left the reason on the card in another topic. The topic now opens when Conductor reports the workspace ready, about twenty seconds later than before, and the status card carries the workspace link until then. A launch Conductor cannot finish opens no topic and says why on its card, once. A launch you stop before the workspace is ready says where the workspace is in the chat, and that workspace gets a topic if it later has something to say, whether it speaks, reports through the bridge, or is found by discovery; a launch that stops short after Conductor created the workspace puts the link on its failure card. A launch started from a topic in the synced group can be stopped from that topic at once. A workspace created outside Telegram is attached once Conductor has finished creating it, and discovery no longer asks Conductor about work already retired here on every scan.
- A retired workspace leaves the poll rotation. Every archived binding was still visited once a minute and sorted ahead of live work, so each took one of the poller's slots for good; with a few hundred retirements no reply would have reached Telegram. An archived binding is now parked on its first visit, and a workspace is parked as soon as it is retired.
- A workspace Conductor reports as `unstarted`, a lifecycle state its API added, is read like any other instead of failing the whole discovery page and every status read with it.
- When an archived workspace's topic is closed, it is only ever a topic the gateway opened for that workspace. Discovery could close a repository topic, or a topic you made, that the archived workspace had been living in. A topic newer work has moved into is left open, and a topic still waiting to be opened is cancelled rather than opened and closed. A topic recreated after it was deleted is named without cutting a character in two, like every other topic name.

### Changed
- In a topic with more than one thread, each forwarded reply is labelled with its thread and model, such as `Recovery · gpt-6-astra`, synced workspaces included. The thread pickers use the same label, and an untitled thread reads "Untitled" everywhere.

### Security
- An error Conductor reports is scrubbed of credentialed remotes and tokens before it is relayed to Telegram.

## [0.15.0] - 2026-10-01

### Added
- Telegram replies now render lists, checkboxes, quotes, tables, links, and emphasis in a compact format that works on a phone.
- Commentary updates for one turn reuse a quiet, editable progress message while final answers remain separate.

### Changed
- Agent setup instructions and signed attachment links are removed from forwarded replies, and link previews are disabled for cleaner Telegram messages.

### Fixed
- Attachments remain available when a provider is recovered or replaced, including after a restart, sleep, or an older queued recovery action. Fresh signed links are generated instead of replaying expired ones.
- Telegram's durable progress and replacement state is pruned after delivery settles, and setup text remains hidden even when an agent wraps it in a list or emphasis.

## [0.14.1] - 2026-09-22

### Fixed
- A photo album sent to Telegram is one message again. Telegram delivers an album as one update per file, with its caption on at most one of them, so a four-photo album captioned `/run long-events` started a workspace holding a single photo and no instructions, and answered the other three with "Choose a workspace topic or /run <project> before sending attachments." The album's first update now gathers the rest and sends one task carrying every file, wherever the caption sits. A photo Telegram delivers late joins that same task instead of being refused, for ten minutes, as long as the task actually reached Conductor.
- Files sent without a word now reach the agent with an instruction to open them, and a workspace started from files alone is named for its project and their number instead of "Telegram task". A review sent with only a screenshot keeps its own instructions.
- An album's files are fetched a couple at a time rather than one after another, so a ten-photo album no longer holds the single attachment worker for minutes while every other chat waits, and no more than a couple of files are held in memory at once. Each file is prepared at most once across retries, and a voice note is transcribed at most once. Collecting an album also ends after a fixed number of passes, so a clock that steps backwards cannot hold a topic's messages behind it.
- Telegram refuses a bot any file over 20 MB. That refusal is now reported as itself, whether Telegram says so up front or the download proves it, instead of failing as an unexplained error after five attempts.
- A repository topic carrying two workspaces stamped in the same millisecond follows the newer one, rather than whichever row the database happened to read first.
- A workspace whose launch never landed no longer wedges its repository topic. The topic keeps that workspace, so a later plain message there used to start a launch with no project and fail on every attempt; it now launches the project the workspace was created for.
- A file Telegram delivers late joins its album's work only while the topic still follows that work, and an album is identified per topic, so the same album id in another topic is another album. A file type the gateway cannot take yet, such as video, is reported rather than dropped in silence, and a control command like `/stop` counts only as the caption the owner led with, never one found further down an album.

### Changed
- Album bookkeeping and cached voice transcripts are swept once their turn is over, so the gateway's state table no longer grows for the life of the deployment. An attachment job also carries its first file in the shape a single-file release reads, so a rollback still prepares work that was already queued.

## [0.14.0] - 2026-09-22

### Added
- `TELEGRAM_RUNTIME_MODE=cloud-only` runs a continuously hosted gateway through the native Conductor API, with project-based tasks, confirmed AI routing, dedicated PR review sessions, and recoverable provider interruptions. Existing installations keep the `hybrid` default.
- Cloud workspaces can exchange private files, report progress, and ask persistent human questions through a scoped HTTPS MCP bridge. Linux voice notes use FFmpeg and Whisper.
- Pinned Node 22 container packaging, isolated acceptance service, separate gateway and lane supervision, health probes, verified state migration, backups, and a rollback guide support deployment on OVH.
- A fenced Manifest v2 lane controller now runs independently from Telegram polling, stores all runtime bindings and action intents in Command Center/Postgres, supports Mac-preferred/OVH-standby leases, and fails closed rather than falling back to SQLite. It includes GitHub and GitLab delivery, current-head commissioned attestations, deterministic merged-SHA validation, provider breakers/caps, legacy adoption, safe archive batches, shadow/cutover controls, and launchd/systemd service definitions.
- `conductor-telegram lanes worker`, `lanes status --json`, `lanes reconcile`, and `lanes import-legacy --dry-run|--apply` expose the durable controller. `doctor` verifies the manifest, prompt hashes, required credentials, and Command Center connectivity before cutover.
- Revision-scoped lane controls can hold and release individual lanes, authorize one bounded validation run while the controller stays paused, or retire an already merged legacy lane from immutable evidence. Telegram exposes the bounded controls while retirement uses a hardened local evidence-file CLI.
- Cloud recovery follows the exact Fable 5.1 → GPT-6 Astra → Opus 5 → GPT-6 Sol → Grok 4.7 ladder, tracking agent/model routes independently so a same-agent backup is not skipped. Manifest v2 uses Fable and Astra as the Claude and Codex primaries, permits only Opus 5 and GPT-6 Sol as their same-provider alternatives, and uses Grok 4.7 for Cursor. Sonnet, GPT-5.6 Sol, and Grok 4.6 remain limited to tightly scoped bounded-validation migration paths, which commission the current provider primary.
- Optional config-driven Cloud lanes scheduler. When `LANES_CONFIG` or `~/.conductor-telegram/lanes.json` is present, the bot keeps at most one working lane per paid provider from an ordered queue with dependencies, nudging paused work after a gap or creating the next ready lane. `/lanes`, `/lanes run`, `/lanes pause`, and `/lanes resume` are owner-only. See `docs/lanes.example.json`.
- Optional per-lane delivery stages now carry a PR through adversarial review, two provider-distinct final reviews, a GitHub-refreshed merge gate, and post-merge validation. The merge gate binds the PR to the configured repository, checks the exact reviewed head and GitHub policy state, and verifies the reported merge SHA against GitHub. Provider rotations support rate-limit stand-ins, markers use the real model, and `/lanes` exposes stage progress plus `archive` and `merge <id>` controls.
- Lane delivery state, unanswered-nudge health, and provider outage resets are durable in SQLite. Dead agents restart in a new session inside the existing workspace, while tick hygiene safely archives completed work without recreating archived or abandoned workspaces.

### Fixed
- Cloud Telegram updates and outgoing messages now use durable queues, ordered conversations, persistent question reply links, rate-limit backoff, and independent command and workspace polling. Startup topic maintenance no longer blocks messages.
- Native task recovery preserves exact message identities, rechecks stop requests before new work, and avoids overwriting newer task state during polling. PR reviews remain bound to their exact commits and cannot grant merge approval.
- Both Mac and OVH lease workers now require send-only Telegram alert credentials at startup. The OVH standby remains headless and never polls updates, but it can still deliver deduplicated safety alerts whenever it owns the controller lease.
- Full reconciliation now audits the complete live `[managed:growth]` inventory against manifest repositories and durable bindings. Missing/ambiguous projects, duplicate managed workspaces, unknown run tags, repository drift, and archived/live state drift pause safely; a partial corrective pass remains due until the entire inventory succeeds.
- Legacy import now renews and revalidates its 75-second fence throughout a slow authoritative rescan. Exact merged Git truth is adopted without rebinding an archived workspace, Conductor's `state: "archived"` signal is honored even when `archivedAt` is absent, and all sessions are inspected before an adoption can reserve provider capacity.
- Ambiguous external actions now receive a full 75-second settlement window and are reconciled before controls or safety scans. Post-merge repair is the only transition allowed to clear a bound PR/merged SHA, late review stages can quarantine identity drift, run priority must match the active manifest, and durable GitHub/GitLab merges retain their source branches.
- Safety-pause controls and alerts use stable durable identities across lost responses. Production `create_workspace` actions cannot start while any prior workspace binding remains, including replacement attempts, and durable archive approval accepts only the exact `batch` form.
- Prompt bytes are rehashed immediately before commissioned delivery, closing the gap between startup validation and send. Terminal PR/review/validation output is accepted only after its commissioned Conductor session becomes idle, GitLab reasserts the expected head after merge, and archive hygiene rechecks session state after its durable intent immediately before mutation.
- Ambiguous review and merge-notice responses now reconcile the exact SHA-256 body as well as the deterministic tag and PR head. A same-tag lookalike can no longer authorize evidence or suppress the correct post.
- Untagged archive approvals are now immutable, expiring workspace-ID batches. Changing a run's binding after approval cannot authorize the replacement workspace, and terminal metadata updates no longer restart the archive grace period.
- Lanes ticks skip creation when workspace listing fails, including a partial per-project fallback outage, so an API outage cannot bill a duplicate `[lane:…]` workspace.
- An initializing lane whose first prompt never landed is re-prompted instead of being skipped forever. A transcript fetch failure on a live `working` session keeps occupying the provider slot; an idle/unread transcript is `unknown`, not a prompt retry.
- Lane "done" detection uses assistant text from the last idle turn, not tool/command payloads or Codex reasoning/thinking items that happen to mention a pull request.
- Merged-SHA CI now evaluates the manifest's exact case-sensitive required-check allowlist on both GitHub and GitLab. Missing checks remain unavailable, unrelated failures cannot trigger repairs, and rejected bounded-validation evidence returns the lane atomically to its durable hold.

### Security
- Updated locked production dependencies to address published advisories before the cloud gateway release.

## [0.13.1] - 2026-09-22

### Fixed
- Synced Telegram topics with multiple Conductor threads hold the first ambiguous message for an explicit, model-labelled thread choice. Replies and attachments retain their selected native session through queue delays and retries.
- Native send receipts identify and link the actual thread, including after a restart. Replies to original Telegram messages retain that destination, and recovery of another thread cannot silently replace an explicit selection.

## [0.12.1] - 2026-09-22

### Fixed
- The production container image builds again. `tests/conductor-settings.test.ts` asserts repository ignore rules through `git check-ignore`, but the image is built from a context that excludes `.git` on purpose, so those three tests failed inside `docker build --target checks` and every release image from 0.11.2 on could not be produced. They now skip, with the reason stated, when there is no repository to read; on a developer machine and in CI, where the rules can actually drift, they still run.

## [0.12.0] - 2026-09-22

### Added
- `/land` runs the `land-and-deploy` skill in the topic's workspace, and `/document` is a short spelling of `document_release`. Both appear in `/skills`.

### Changed
- A repo topic now holds one workspace at a time. The first task adopts the topic and later messages continue that same workspace, so an album, a split paste, or a quick follow-up reaches one workspace rather than opening one per message. `/run <project> <task>` rolls the topic onto new work, and the acknowledgement says so the first time a topic adopts a workspace. A second message sent before the first task finishes launching joins it instead of starting a rival workspace.

### Fixed
- A workspace living in a repo topic no longer renames it. Renaming the workspace, or a name change picked up by cloud sync, used to rewrite the topic's title and erase the repository it stands for; repo topics were already protected from being closed the same way.

## [0.11.2] - 2026-09-22

### Changed
- Cloud recovery and Manifest v2 now pin Cursor to `grok-4.7`, the current Grok line. Native session routing also accepts Composer and DeepSeek Cursor models so a later line is not rejected as unsupported.

### Fixed
- `.conductor/settings.local.toml` and `.conductor/settings.local.json` are gitignored, so a machine-local override no longer leaves the worktree dirty and strands lane validation, a cloud takeover, or creation of the next `conductor/telegram-*` workspace branch.

## [0.11.1] - 2026-09-21

### Fixed
- Retired workspaces no longer keep readiness unhealthy because of historical polling errors.
- Telegram's `TOPIC_ID_INVALID` response now completes cleanup for retired topics and recovers a replacement topic for active work without losing the pending message.

## [0.11.0] - 2026-09-20

### Fixed
- Deterministic cloud failures now block on the first attempt and edit the turn's status card to `Not done: …` instead of retrying five times while it stays at "Queued for Conductor." A late failure still rings.
- Bare `/review` finds an open pull request from a number (`/review 500`), a still-open cached URL, the transcript, or the branch. Several open PRs get buttons on the card; none get buttons to ask the agent to self-review or `/ship`. A GitHub token that cannot read the repository says so instead of "no PR found."
- A workspace Conductor destroys while provisioning fails once, with Conductor's own reason, and is retired so it is no longer polled.
- `/projects`, `/prs`, `/ping`, and cloud preflight report repositories the gateway's GitHub token cannot read.
- An archived or deleted router workspace is replaced in the same pass. A Conductor 4xx refusal clears the send fence and tells you why; an uncertain failure still will not replay.
- GitHub outages and rate limits remain retryable during PR discovery. Review choices preserve the selected thread and only one button can start work.
- Router recovery works across repeated missing sessions and retries rate-limited creation. Stop and archive continue past missing sessions, and a stop received during a lookup or send updates the original turn card.

### Changed
- `/review` in cloud-only mode accepts a PR number or URL. The help text and status card name the PR being reviewed.

## [0.10.0] - 2026-09-13

### Changed
- A cloud task now keeps one status message per turn. The acknowledgement is sent silently and then edited in place through "Sent to claude (…)" and "Conductor task finished.", so the agent's replies are the only messages that ring. Stop, archive, rename, and provider-fallback notices update the same card, and the workspace-created and sync connection notes are silent too. If the card cannot be edited, its text is delivered as a silent message instead.
- Agents are told about the Telegram MCP tools only when their workspace holds a bridge credential. Workspaces discovered from Conductor never receive one, so their prompts now say that replies are forwarded to Telegram and ask the agent to answer inline, instead of prompting it to report that MCP tools are missing.

### Fixed
- A message sent to a sleeping cloud workspace no longer triggers an immediate "the workspace slept during this task" continuation. The gateway treated Conductor's own wake-up delay as an interrupted task, sending a second prompt and a duplicate "Sent to …" notice within seconds. A continuation now waits for evidence that the turn had started, or for five minutes of silence.

## [0.9.2] - 2026-09-11

### Fixed
- Cloud agent replies, questions, and progress reports now display Telegram bold, italics, links, inline code, and code blocks instead of raw Markdown markers. Long replies retain their formatting across messages, and answer buttons stay on the final message.
- Local file references remain readable, and malformed formatting falls back to escaped text so the reply can still be delivered.

## [0.9.1] - 2026-09-11

### Fixed
- Stopping the cloud gateway is no longer reported as a service failure. A shutdown aborts every lease-fenced write at once, so the handler recording why ingestion stopped threw out of its own `catch`, surfacing a clean `systemctl restart` as `Fatal error: Gateway lease lost` plus a systemd `FAILURE` line on every deploy. Diagnostics are skipped once a stop is under way, and a stop the operator asked for now exits clean whichever fenced call loses the race.

## [0.9.0] - 2026-09-11

### Added
- Repository topics route themselves. A topic's repository name is matched whole against Conductor project names and against the repository name in each project's remote; a single match links the topic, and every later message there starts a new workspace in it. No match, or more than one, shows a ranked picker instead, and nothing reaches Conductor until the project is confirmed.
- `/link` shows which Conductor project a repository topic routes to, and changes it. `/link <project>` sets it directly; `/link` on its own reopens the picker with the current project marked.
- Every message that names a project now names the repository it points at, so a route to the wrong repository is visible the first time it happens.

### Changed
- `/run` and `/cloud` inside a repository topic name a project for that one task. They adopt a topic that is not linked yet and say so, and never re-point a topic that already is; `/link` is the only way to change that.
- A workspace launched from a repository topic gets its own topic, so the repository topic stays a launch pad instead of becoming that workspace's thread.

### Fixed
- A repository topic the migration could not map is no longer a dead end that refuses every message. The advice it gave, `/run <project ID>`, never recorded the mapping, so the refusal repeated forever.
- One pasted list that Telegram splits into several messages is answered once rather than once per message, and a message sent later is always answered.
- A link whose project a catalog read stops listing is kept rather than deleted, and asks again instead of launching work that would strand a workspace.
- A repository topic that an earlier release pinned to a workspace launches new work again; follow-ups to that workspace still work by replying to one of its messages.
## [0.8.2] - 2026-09-10

### Fixed

- The one-time legacy import can be applied again. `applyLegacyImport` refused to
  run while the controller was `active`, but Command Center gates every lane
  mutation, including the `createRun` calls the import makes, behind
  `controller.mode === "active"` and answers 409 `active cutover is required`
  otherwise. The two conditions could not both hold, so the import was
  impossible to apply against the production HTTP/Postgres store in any mode.
  Isolation during the import comes from the exclusive `growth` lease the caller
  already claims, not from the controller mode, so the mode check is removed and
  a regression test pins an active-mode apply. The contradiction was invisible to
  the existing tests because `SqliteLaneStateStore.createRun` has no
  controller-mode gate; only the HTTP path enforces one.

## [0.8.1] - 2026-09-10

### Fixed
- Command replies and human questions reach Telegram ahead of transcript backlogs while preserving rate-limit backoff and transcript order.
- Tasks recover after provider credits run out or a selected model is unavailable, once the previous run is confirmed stopped.
- Native Stop and Archive controls send the JSON body required by Conductor instead of failing with HTTP 400.
- Replies to preserved local history explain how to start a cloud task. Explicit new tasks no longer inherit an unrelated historical session.
- Messages received before cutover clearly say they were not submitted; they are not silently queued for later execution.

### Security
- Regression checks cover Telegram owner impersonation, foreign chats, unauthorized buttons and media, cross-workspace file and decision access, forged approvals, and revoked bridge credentials.

## [0.7.0] - 2026-08-30

### Added
- Telegram work now survives losing your local Conductor login. When a prompt fails because the CLI login disappeared, the bot can hand that same workspace to Conductor Cloud and keep going. It rechecks the clean worktree, local commit, and remote branch immediately before delivery, and only takes over before the agent has done any work, so dirty files, unpushed commits, and half-finished prompts are never silently replayed.
- Stop and Archive now stick. A stop you press during a Cloud API outage is saved and retried after a restart instead of being lost, and the bot tells you when it has been confirmed.
- Recovered work reports itself. After a restart the bot says what it replayed, what it suppressed, and what could not be delivered, so a recovery is never silent.

### Changed
- `/run`, repo-topic messages, and AI-routed new tasks go to Conductor Cloud by default when `CONDUCTOR_API_KEY` is set and exactly one Cloud project matches your repository's `origin`. SSH and HTTPS remotes count as the same repository. Anything ambiguous falls back to a local workspace and the bot says why. Automatic routing never guesses from a project name or a remote's basename.
- A crash mid-launch no longer loses your first prompt. The Cloud binding and prompt are written down before they are sent, and overlapping follow-ups queue in order with stable message identities, so a retry after a crash cannot deliver the same prompt twice.
- Read-only `/review` runs stay local until the Cloud API can enforce the same permission policy.
- Legacy Claude login checks now run asynchronously, keeping Telegram and pollers responsive while a launch starts; duplicate starts and Stop are fenced until the check settles.

### Fixed
- A workspace could go permanently silent after a crash. A send that died mid-flight left a lock nobody released, and every later Cloud message was refused with a message telling you to wait for a Stop that was not running. Stale locks now expire.
- A stop or archive that could never succeed retried forever and blocked all further work in that workspace. It now gives up, says why, and lets you keep working.
- A single oversized recovery notice could stall one workspace's updates indefinitely. Long notices are trimmed and delivered instead.
- Recovery notices could grow without limit while Telegram was unreachable.
- An older queued prompt can no longer be delivered into a newer thread if a workspace is rebound mid-flight.
- Stop now remains durable across every affected Cloud thread while a message request is in flight or has an uncertain acceptance receipt. The bot keeps canceling until senders settle or their crash leases expire, then performs a final cancellation so a late accepted prompt cannot run after Stop was confirmed.
- A slow or unavailable Cloud API no longer stalls the five-second local workspace poller. Cloud recovery runs only on the independent Cloud polling loop.
- Stop, Archive, and canceled-launch confirmations recovered after a restart now close their Telegram forum topics only after the complete status backlog is published; transient Telegram failures remain durable for retry.
- Resuming a terminal workspace now repairs its forum topic durably. A racing Stop or Archive cannot leave the topic reopened, and temporary Telegram failures are retried without losing the final open/closed state.
- Hiding a Cloud thread in Conductor now retires only its local Telegram tracking row instead of accidentally archiving the entire remote workspace.
- Node 24 installs and test runs no longer crash while SQLite handles are being released; the bundled SQLite driver now uses its Node 24-compatible release line.

## [0.6.3] - 2026-08-19

### Fixed
- Repo topic "ready" messages are pinned automatically (without notification), so each forum topic keeps its routing entry point visible; a failed pin is logged and never blocks topic creation.

## [0.6.2] - 2026-08-19

### Fixed
- `service install` no longer aborts with launchd's "5: Input/output error" when reinstalling over a running agent: launchd removes a booted-out job asynchronously, so the installer now waits for the teardown to finish and retries the bootstrap with backoff. This was hit by the very first live auto-deploy — the install step booted the running bot out, failed to re-register it, and left the gateway down until manual recovery.

## [0.6.1] - 2026-08-19

The Mac gateway now updates itself. The GitHub Actions deploy added in 0.4.7 required a self-hosted runner that was never provisioned, so pushes to `main` queued for 24 hours and died — the gateway silently ran stale code. A local launchd updater replaces it: within a minute of any push to `main`, an enrolled machine fetches, tests, builds, and redeploys itself, and it keeps doing so across reboots with no GitHub credentials, webhooks, or runners involved.

### Added
- `conductor-telegram service install --with-updater` enrolls a machine in auto-deploys: a third LaunchAgent (`net.belong.conductor-telegram.updater`) polls `origin/main` every 60 seconds into a canonical checkout at `~/.conductor-telegram/gateway/repo`, cloning it on first run so a fresh machine self-bootstraps. Enrollment is strictly opt-in — a plain `service install` never signs a normal npm install up for continuous deployment.
- Deploy outcomes are pushed to the owner's Telegram chat (best-effort, only when the bot token lives in `config.json`): one message per successful update with the new version, one per failure with the log location and retry time.
- The updater refuses non-fast-forward (force-pushed) branch tips instead of silently rolling the gateway back, logs how to accept a deliberate history rewrite, and retries failed deploys on a 30-minute backoff with a hard 40-minute deploy timeout.
- `service stop` now sticks: auto-deploys leave a deliberately stopped bot down until `service start`, instead of resurrecting it on the next push.
- `service status` reports the updater agent, the deployed gateway revision, and an operator-stop notice; `service uninstall` removes the updater and lists what it leaves behind.
- Gateway overrides (`CONDUCTOR_TELEGRAM_GATEWAY_HOME` / `_REMOTE` / `_BRANCH` / `_LOG`) are baked into the updater agent when set at install time.

### Changed
- Deploys install a packed release tarball instead of `npm install -g <checkout>` (which symlinks): the live gateway is now a copy, so a deploy's `git reset`/`npm ci` can no longer gut the running bot's dependencies before tests pass, and a failed deploy leaves the previous build untouched.
- The deploy drives the freshly installed CLI by absolute path (`npm root -g`), immune to stale shims earlier in `PATH`.
- The npm package ships only `dist` and the one runtime script (`scripts/gateway-update.sh`) instead of the whole `scripts/` directory.

### Fixed
- launchd plists now embed the stable Homebrew node symlink instead of the versioned Cellar path that `process.execPath` resolves to — previously any `brew upgrade node` would break the bot, watchdog, and every restart until a manual reinstall.

### Removed
- The `Deploy Mac gateway` GitHub Actions workflow. It targeted a self-hosted runner label that no machine carries, so every push spawned a run that queued for 24 hours and was cancelled.

## [0.6.0] - 2026-07-31

Adopts the remaining surface of the Conductor API launched with Conductor 0.78.0 / Conductor Cloud. Every documented endpoint now has a consumer, and the bot can drive a cloud fleet with no Conductor desktop app involved.

### Added
- `/cloud <project> <prompt>` creates a Conductor Cloud workspace and its first session entirely through the API (`POST /v0/workspaces`), queues the prompt, and binds it to a Telegram topic. The whole flow — discovery, delivery, polling — works with the Conductor desktop app closed or absent; a failed launch archives the incomplete workspace, and multi-word project names resolve correctly instead of leaking words into the prompt.
- `/projects [name]` lists cloud projects (`GET /v0/projects`) or one project's live record and recent workspaces (`GET /v0/projects/{id}`, `GET /v0/projects/{id}/workspaces`). Long project lists are capped and truncated safely under Telegram's message-size limit.
- `/fleet [hours]` reports org-wide cloud activity via read-only transcript search (`POST /v0/sql` over `session_transcripts_view`), warns when the report window hits its row cap, and calls out schema drift instead of reporting a false "no activity".
- `/rename` and `/renamethread` rename cloud workspaces and threads (`POST /v0/workspaces/{id}/rename`, `POST /v0/sessions/{id}/rename`); `/rename` also keeps the workspace's Telegram topic name in sync.
- Cloud sessions started for the Claude agent now honor the `default_claude_effort_level` / `review_claude_effort_level` Conductor settings, mirroring the existing Codex thinking-level support.
- When the bot itself runs inside a Conductor cloud workspace it now honors `CONDUCTOR_API_URL` as the API origin and attributes its requests with the `X-Conductor-Session-Id` header.
- `doctor` now reports how many cloud projects the configured API key can see, separating "authenticates" from "can reach the org's repositories".

### Fixed
- A cloud transcript cursor whose anchor message no longer exists (archived thread, rebuilt transcript) previously stalled polling forever. The poller now validates the cursor with `GET /v0/messages/{id}`, re-anchors by delivering the transcript's tail (so agent replies posted before recovery ran still reach Telegram), and clears the persisted anchor first so a rebuilt transcript with lower message indexes can actually replace it. Re-anchoring requires a successful tail fetch so auth or availability failures are never mistaken for a dead cursor, and failed recovery probes back off instead of re-querying every poll tick.
- A bot crash between creating a cloud workspace and persisting its Telegram binding no longer leaves the row spinning in "starting" forever: such rows are marked failed after the stale grace period, with the created workspace id in the bot log for manual recovery.
- Opening the bot database concurrently from several processes (bot, MCP server, doctor) could crash on `SQLITE_BUSY` while switching to WAL journal mode. The switch now retries with a bounded, low-latency wait and accepts a file another process already switched.
- Workspace forum topics with long names no longer abort launches: composed topic names are clamped to Telegram's 128-character limit.
- Truncated Telegram messages can no longer be rejected by Telegram: truncation never cuts inside HTML markup or entities and closes tags in proper nesting order.
- "Open in Conductor" links render as clickable anchors only for conductor.build hosts; anything else displays as inert text.

### Security
- Cloud commands act org-wide with the configured API key; the README now documents setting `OWNER_USER_ID` in group chats so only the owner can create, rename, or query org resources.

## [0.5.0] - 2026-07-28

### Added
- Shared `.conductor/settings.toml` scripts provide reproducible Node 22 setup, test, typecheck, and build actions.
- Conductor's official API now powers cloud message delivery, ordinary thread creation, transcript/status polling, cancellation, and workspace archive. API workspace/session IDs, backend kind, and incremental message cursors are persisted for restart recovery.
- Foreground commands and the macOS launchd service can now enter a configured Doppler project/config runtime, while persisting only non-secret references locally.
- Pull requests run typecheck, tests, and a build on Node 22 and 24, plus a macOS job that parses the gateway deploy script under the system bash 3.2.

### Security
- Doppler injection is restricted to an explicit bot-runtime allowlist; availability probes return names only, launchd installation ignores ephemeral service-token state, managed values are removed from local bot config, and plists never contain credential values or a Doppler token.
- `service install` no longer captures secrets that were only present in the ambient environment. Values read from the environment stay in the running process; only the existing config file, explicit flags, and the non-secret Doppler references are written to disk, and the write happens before launchd bootstrap so a bootstrap failure cannot strand un-stripped secrets.
- Workspace agent launches receive an isolated temporary HOME and a minimal environment without Telegram, Conductor API, or provider API-key environment variables. Authenticated CLI launches still use the operator's CLI credential store, and full-access launches additionally reach the operator's git, gh, and ssh configuration so they can still commit and open PRs; restricted review launches do not. This covers agents started for a workspace — the natural-language router still spawns Claude with the bot's own environment.
- Restricted Claude launches disable project MCP servers and other ambient extension surfaces; restricted Codex review launches fail closed because its read-only sandbox does not isolate that credential store. The user prompt is passed after a `--` separator so a message shaped like a flag cannot reach Codex as one.
- PR merges now require an approved review, passing checks, GitHub mergeability, a stable head SHA, a second expiring confirmation, and GitHub's head-commit match guard.
- Cloud writes no longer mutate Conductor's private SQLite schema. The Conductor API key remains in the bot parent process, is excluded from child-agent environments, and cloud review work fails closed when the API cannot enforce the required permission policy.
- Cloud API endpoints require HTTPS except for explicit loopback development origins. Cloud transcript text cannot request local file uploads, and outbound attachment paths are constrained to the canonical workspace directory by real path.
- Inbound Telegram attachments can no longer steer where they are staged. The extension derived from an attacker-supplied `mime_type` is constrained, and the staged path is verified to be a direct child of the downloads directory.

### Fixed
- Cloud polling no longer overlaps slow ticks, floods the beta API every five seconds, or falls back across incompatible API-message and SQLite-row cursor namespaces. A cursor relabelled to the cloud backend now drops its SQLite-row position instead of carrying a value that no API message id could ever exceed, which previously stranded a thread's transcript permanently.
- Polling isolates failures per workspace, and transcript cursors advance message-by-message only after Telegram delivery succeeds, so one bad workspace or failed send cannot drop the rest of a cycle.
- Per-tick session status requests are capped, so a workspace with many sessions no longer fans out one concurrent request per session and provokes a retry storm against the beta API.
- A cloud send cycle interrupted before its outbound message was recorded now expires instead of blocking every later send to that thread and preventing the workspace from ever completing.
- Agents can reach the oversight database again: `DB_PATH` and `CONDUCTOR_DB_PATH` are passed through the isolated environment, so `report_status`, `report_artifact`, and `request_human` no longer write to a throwaway database that is deleted on exit.
- `conductor-telegram doctor` and `status` still report when the Doppler CLI is missing or unauthenticated, rather than aborting with a single fatal error. `start` continues to fail closed.
- Entering the Doppler runtime is guarded by an explicit sentinel and a case-insensitive reference comparison, so a project or config name that Doppler canonicalises differently no longer re-execs the CLI without bound.
- The gateway deploy script expands its optional `service install` arguments in a form macOS's bash 3.2 accepts, so a deploy without Doppler configured no longer aborts after the global install but before the service restart.

### Changed
- The shipped Codex fallback model is `gpt-5.5`, and the legacy Claude permission default is `acceptEdits` instead of unrestricted bypass mode.
- `TELEGRAM_REMOTE_STEERING=queue` is superseded by `CONDUCTOR_CLOUD_BACKEND=auto|api|off`; `auto` uses the official API only when `CONDUCTOR_API_KEY` is configured and otherwise remains observe-only.
- Mac gateway deploys now use Node 22 and fail unless post-restart diagnostics pass.

## [0.4.7] - 2026-07-16

### Added
- GitHub Actions now redeploys the self-hosted macOS gateway on `main` pushes and published releases, installing the merged checkout globally and restarting the launchd service.

## [0.4.6] - 2026-07-15

### Fixed
- Existing installations now receive the shipped Fable 5 and gpt-5.6-sol defaults instead of reusing deprecated Conductor settings or models from earlier sessions. Explicit overrides, current settings.toml values, and legacy settings from pre-0.72 installs still take precedence.
- `conductor-telegram doctor` now shows the resolved prompt and review agent/model pairs so stale or explicit configuration is visible before launch.

## [0.4.4] - 2026-07-15

### Changed
- Completed, stopped, and archived workspace forum topics now switch to the folder topic icon, and the Archive button closes the topic after syncing that visual state instead of deleting it from the Telegram sidebar.

## [0.4.3] - 2026-07-15

### Changed
- New Claude workspaces now launch on Fable 5 by default (full model id `claude-fable-5`), and the launcher recognizes the Fable family when inferring agent type and simplifying model names. The default Codex model moves to `gpt-5.6-sol`.

## [0.4.2] - 2026-07-14

### Fixed
- Telegram-launched workspaces now auto-register valid git repositories in Conductor's repo database when the repo is visible on disk but missing from Conductor metadata.
- Repo-only `"existing"` route decisions now continue the single running workspace in that repo instead of always starting a new workspace, while ambiguous matches still fall back safely.

## [0.4.1] - 2026-07-04

### Fixed
- Existing bot databases now add `telegram_message_links.session_id` before creating the session index, so upgrading from 0.3.x no longer crashes startup with `no such column: session_id`.

## [0.4.0] - 2026-07-04

### Added
- Conductor 0.72 thread support. The poller now follows every visible Conductor session in a tracked workspace, labels forwarded messages with the thread title when there is more than one thread, and stores a per-session forwarding cursor.
- `/threads` lists Conductor threads for a workspace, switches the default active thread, and can start a new thread from Telegram.
- Reply routing now preserves the Conductor session behind a forwarded Telegram message, so replies land in the exact thread that produced the message.
- Conductor Cloud workspaces are detected from the local Conductor DB and marked with ☁️ in Telegram lists. Remote workspaces use queued-message steering when Conductor dispatches bot-inserted rows, and fall back to clear observe-only notices when steering is unavailable.
- `conductor-telegram doctor` now reports `~/.conductor/settings.toml` and Conductor 0.72 schema capabilities, including cloud, thread titles, and queued messages.

### Changed
- Conductor settings are read from `~/.conductor/settings.toml` first, with the legacy `settings` DB table as fallback. This covers default/review models, Codex thinking levels, Claude effort levels, and git branch prefix settings.
- Bot-created workspaces follow Conductor's current branch prefix convention, including explicit `git.branch_prefix` and GitHub-username prefixes.
- Voice/audio polish: audio files sent as Telegram audio or documents are transcribed like voice notes when possible, and `TELEGRAM_WHISPER_MODEL=base` resolves to the bundled whisper.cpp base model path.
- Cursor-agent sessions are treated as observe-only instead of being resumed with the wrong local CLI.

## [0.3.11] - 2026-06-03

### Fixed
- Launching with no `TELEGRAM_DEFAULT_AGENT_TYPE` now picks the agent that matches Conductor's configured `default_model` (and `TELEGRAM_DEFAULT_MODEL`), so an OpenAI model like `gpt-5.5` no longer launches the Claude CLI. Incompatible historical models are skipped when resolving the per-agent default.
- Messages, files, screenshots, and voice notes sent in durable repo topics now start work from the repo path stored for that topic, so custom repo roots no longer launch in the wrong repository.

## [0.3.10] - 2026-05-27

### Added
- `/decisions` lists pending agent questions for the current Telegram chat.
- Forum groups can create durable repo topics from `/repos`; messages, files, screenshots, and voice notes in a repo topic start new workspaces for that repo without AI route guessing.
- General-topic AI routing now asks for confirmation before starting or continuing work when the message does not explicitly name a repo or workspace.
- Route attempts are recorded in a redacted SQLite audit table for routed, failed, pending-confirmation, and cancelled routes.

### Fixed
- Deleted repo topics can be recreated from `/repos` instead of being stuck on a stale Telegram thread id.
- Confirmed routes now tell the user when the inferred target expired or became unroutable before the confirmation button was tapped.

## [0.3.9] - 2026-05-22

### Changed
- npm publishing now uses Trusted Publishing with GitHub OIDC instead of a long-lived `NPM_TOKEN` secret, and the release workflow runs on Node 24/npm 11 for OIDC support and automatic provenance.
- The publish workflow now typechecks and runs tests before building and publishing the package.

### Fixed
- The `conductor-telegram-mcp` npm bin now has a Node shebang so global installs execute it as JavaScript instead of a shell script.

## [0.3.8] - 2026-05-20

### Fixed
- Voice auto-routing no longer drops otherwise valid router decisions when Claude includes irrelevant optional fields as `null` or blank strings, or when an `"existing"` decision still has enough repo information to fall back to starting a new workspace.
- Router parse failures now log stable reason codes, and route execution has coverage for the existing-to-new workspace fallback path.

## [0.3.7.1] - 2026-05-14

### Added
- Agents now receive Telegram attachments as markdown image/link references, and Claude gets a short system prompt explaining how to send generated files back through the same inline media bridge.
- Startup maintenance prunes old events and archived message links, checkpoints WAL, and periodically vacuums the bot database.
- Tag pushes matching `v*` can publish the package to npm with provenance.

### Fixed
- Forum-topic creation failures are now visible when a supergroup lacks topic permissions instead of silently starting a workspace that will route messages into General.
- Terminal workspaces no longer get the archived topic icon unless they were explicitly archived.
- Telegram Archive now also archives the matching Conductor workspace row, scoped by repo path.

## [0.3.7.0] - 2026-05-14

### Added
- First-class PR status tracking. The bot now records GitHub PR state, check summary, mergeability, and stale branch signals in a `pr_records` table keyed by workspace.
- `/prs` and `/ship_status` summarize PR/check/merge state for tracked workspaces. PR cards include approval-gated `Refresh`, `Ask Agent To Fix`, and `Merge PR` buttons; merge only appears for open, non-draft PRs with passing checks and a clean merge state.
- `conductor-telegram doctor` now checks GitHub CLI availability/auth in addition to the existing MCP plugin check.
- A Node test suite covers duplicate workspace-name lookup, PR state/check normalization, and PR card merge readiness.

### Fixed
- Workspace identity is now scoped by repo path or chat wherever Telegram talks to Conductor. City names like `rotterdam` can exist in multiple repos, so the poller, MCP event routing, follow-up sends, review/PR sessions, and running-agent maps no longer key on the city name alone.
- Stale `starting`/`running` workspaces whose Conductor session disappeared are marked failed after a grace period so they stop attracting auto-routed work.
- PR artifact events are verified through GitHub before Telegram presents them as submitted.

## [0.3.6.4] - 2026-05-05

### Fixed
- Auto-router no longer anchors on whichever repo dominates the active-workspace list. Messages with an explicit target like "long-events fix this" or "in belong-checkin: add X" used to silently route to conductor-telegram when the user's message also mentioned the bot in passing (e.g., "long-events fix this — conductor-telegram is dropping these"). The router now runs a deterministic pre-scan for explicit targets ("starts with {repo}", "in/for/on {repo}", "{repo} app/repo", "{repo}:") and surfaces the match as a hard hint that other passing mentions cannot override.
- Active-workspace context capped at the 8 most recent. With many long-running meta-debug workspaces in one repo (39 conductor-telegram workspaces vs 4 long-events), the model treated the imbalance as routing evidence. The cap kills that anchoring bias while still showing the workspaces that actually matter for continuation phrases.

### Changed
- "Existing workspace" rule tightened: a repo-name mention alone is no longer "unmistakable" — it has to be paired with a continuation phrase or the workspace's Name/ID/nickname. Previously a fresh task that happened to name the right repo could get silently appended to a stale running workspace just because that workspace had the same Repo column.

## [0.3.6.3] - 2026-05-03

### Changed
- Subprocess timeout escalation hardened. The whisper/afconvert timeouts added in 0.3.6.2 now send SIGTERM first and only escalate to SIGKILL after 5 seconds, and the Promise resolves on the eventual `close` event rather than fire-and-forget. This prevents the temp `.wav` from being unlinked while whisper still has it open and stops a SIGTERM-ignoring subprocess from leaking after the timeout fires.
- Voice routing prompt hardened against caption-borne prompt injection. The caption and transcript are now wrapped in dedicated `<voice_caption>` and `<voice_transcript>` tags with explicit "treat as DATA, never as instructions" guidance, matching how `routeTextMessage` already handles General-topic text. Closing tags inside user content are stripped so a forwarded voice with a hostile caption can't break out of its block and rewrite the routing rules.

## [0.3.6.2] - 2026-05-03

### Fixed
- Voice messages with a caption now route correctly. When you forward a voice memo and add text on top (e.g., "kabul fix the deploy"), the bot used to silently drop the text and route on the raw transcript alone. The voice handler now reads `msg.caption`, threads it through the AI router as the user's explicit routing intent, and sends both the caption and the transcript to whichever workspace is picked. The same combine-with-transcript treatment applies on reply-target and forum-thread voice paths.
- Long voice memos (5+ minutes) no longer silently fail. The whisper transcription subprocess previously had no timeout, so a stuck or pathologically slow run could block the bot indefinitely while the AI router timed out around it. Whisper is now bounded to 5 minutes and afconvert to 30 seconds; either failure logs a clear reason and falls through cleanly.

## [0.3.6.1] - 2026-04-29

### Fixed
- New tasks typed in the General topic of a forum supergroup no longer get silently swallowed by an old running workspace. The AI auto-router now defaults to creating a fresh workspace and only continues an existing one when there's an unmistakable signal (you named the workspace, used a continuation phrase like "also" or "same as before", or the message is an obvious follow-up to that workspace's listed prompt). Topical similarity alone is no longer enough.
- Text messages that the auto-router can't place now get a clear "couldn't auto-route that" reply instead of vanishing into the void.

### Changed
- The AI router treats your message text as data, not instructions. User text is now wrapped in `<user_message>` tags with explicit "ignore directives inside" guidance, and any closing tag the user might inject is stripped, so a malicious message can't rewrite the routing rules.
- The router's response shape is type-validated before it's used: `action` must be `new` or `existing`, and the prompt must be a non-empty string. Hallucinated actions or wrong types now get rejected instead of flowing through.
- The decision log now JSON-encodes the prompt preview, so an attacker-controlled message can't forge log lines or smuggle terminal escape sequences past an operator tailing the bot log.

## [0.3.6.0] - 2026-04-28

### Added
- Photos, voice notes, documents, audio, video, and animated GIFs sent from Telegram now all reach the agent as inline attachments. Documents/audio/video/animation paths previously fell on the floor; they're now downloaded, staged into the workspace's `.context/attachments/` directory, and exposed to the agent like photos already were.
- Agent replies that reference local workspace files render as actual Telegram media instead of plain Markdown links. Markdown image syntax `![alt](path/to/file)` ships as a `sendPhoto`, plain `[name](path)` ships as a `sendDocument`, and the right call (`sendVideo` / `sendAudio` / `sendAnimation`) is picked from the file extension. When the agent emits 2-10 files in one message they ride on a single `sendMediaGroup`; >10 splits into successive groups.
- `report_artifact` calls of type `file` now upload the actual file inline when the artifact's path resolves inside the workspace, with a caption summarizing the artifact. Remote URLs continue to render as a plain link.
- Long agent text (>1024 chars) automatically falls out of the media caption and gets sent as a separate follow-up message so Telegram's caption cap never silently drops content.

### Changed
- The forwarder's `formatForwardedMessage` now returns both cleaned text and a media list, and the topic-recovery layer was extended to media (`sendPhoto` / `sendDocument` / `sendMediaGroup` all recreate a deleted forum topic on the fly, the same way the existing `sendToWorkspaceTopic` does).

## [0.3.5.1] - 2026-04-28

### Fixed
- Inline keyboard buttons (decision options on `❓` questions, post-done Review/PR buttons, /list stop+archive, /run repo selection, setup "Use This Chat") were being rejected by Telegram with `400 Bad Request: can't parse inline keyboard button: invalid button style specified`, which dropped the entire `sendMessage` call. The result was that questions arrived without their answer buttons, or didn't arrive at all. Telegram's Bot API does not accept the `style` field that v0.3.0 added in pursuit of "Bot API 9.4 button styles." The field is now gone from the wire format and from `btn()`'s signature.
- AskUserQuestion forwarding read the wrong shape from the agent's tool input, so every `❓` request landed on Telegram with the placeholder text "Agent is asking a question" and no answer buttons, even when the agent supplied a real question and a list of choices. Claude Code now ships the prompt as `questions: [{ question, options: [{ label, description }] }]` (with up to four questions per call); the launcher's detector previously expected the long-deprecated flat shape `{ question, options: string[] }`. The detector now reads the new shape, falls back to the legacy one, and unwraps option objects to their `label` for button text. Multi-question calls collapse to the first question with the others appended to the body so they remain visible.

## [0.3.5.0] - 2026-04-26

### Fixed
- Deleted forum topics now come back. If you (or anyone) deletes a workspace's topic in Telegram, the bot detects the failure on the next message, recreates the topic with the correct status icon, updates its records, and delivers the message to the new thread. No more silent black holes.
- Failed workspaces no longer get their topic auto-closed. The topic stays open with the red icon so you can reply, retry, or investigate, the same way completed workspaces do. Topics still close on `/stop` or the Stop button (the cases where you actually meant to put it away).

## [0.3.4.0] - 2026-04-22

### Added
- Self-recovery: the bot now writes a heartbeat every 10s, exits cleanly on unhandled crashes, and records the exit reason so a supervisor can restart it without losing context
- `conductor-telegram service` subcommand manages a macOS launchd LaunchAgent that keeps the bot alive across reboots, logouts, and crashes, plus a sibling watchdog agent that kickstarts the main agent if its heartbeat goes stale for more than 120s
- `/ping` Telegram command reports bot uptime, last heartbeat age, version, pid, boot count, and last exit reason
- Boot announcement DM to the owner chat on every restart, showing how long since the bot was last alive and (if known) why it exited
- Timestamped structured logs for all lifecycle events so post-mortems are possible from `~/.conductor-telegram/bot.log`

### Changed
- Poll loops are now restart-proof: a single Telegram API error can no longer silently kill the forwarder or event poller
- Shutdown path consolidated into the crash-handler module so SIGTERM, SIGINT, unhandledRejection, and uncaughtException all release resources and record an exit reason before exiting

## [0.3.3.0] - 2026-04-19

### Added
- Hashtag-based skill invocation: tag `#ship`, `#qa`, `#investigate`, or any skill name anywhere in a message (text or voice) and the bot rewrites it into a skill-invocation prompt for the target workspace
- Slash-command shortcuts for well-known skills: `/ship`, `/qa`, `/investigate`, `/retro`, `/health`, `/checkpoint`, `/document_release`, `/office_hours`, `/design_review` — visible in Telegram's slash menu via `setMyCommands`
- `/skills` now lists built-in skills alongside workspace skills, with a "how to invoke" section explaining hashtag and slash syntax
- Skill commands honor forum-topic context, so firing `/ship` inside a workspace's topic targets that workspace without a reply

## [0.3.2.0] - 2026-04-18

### Added
- Contribute-to-the-stack section on website with prominent NPM and GitHub CTA cards
- Interactive fireworks celebration animation triggered by a "Simulate PR Merged" button
- Bot sends a celebratory fireworks message in Telegram when a PR artifact is reported

### Changed
- Revamped Contributing section with new copy, layout, and streamlined contribution steps

## [0.3.1.1] - 2026-04-12

### Changed
- Voice messages in the general tab now send only the transcript to the workspace, without the audio file attachment
- Voice messages in forum thread tabs skip transcription entirely, since they already receive pre-transcribed messages from the general tab

## [0.3.1.0] - 2026-04-08

### Added
- Post-completion "Review Changes" and "Generate PR" buttons on finished workspace messages
- Dual-model review flow: primary model does the work, secondary review model reviews or creates PRs
- New callback handler for post-done actions with automatic forum topic reopening

## [0.3.0.1] - 2026-04-08

### Changed
- Replace ASCII architecture diagram with interactive Mermaid.js flowchart on GitHub Pages site
- Add animated background effects (grid, floating orbs, particles) and scroll-triggered fade-in animations
- Add SVG hero illustration showing terminal-to-phone connection flow
- Upgrade feature cards with SVG icons, hover effects, and accent glow borders
- Add glassmorphism nav bar with backdrop blur
- Color terminal dots (red/yellow/green) and gradient avatar in Telegram mockup

## [0.3.0.0] - 2026-04-08

### Added
- GitHub Pages documentation site with setup guide, architecture diagram, and interactive mockups
- MIT LICENSE file
- CONTRIBUTING.md with development setup, branching conventions, and PR guidelines
- GitHub issue templates (bug report, feature request)
- Pull request template with testing checklist
- GitHub Actions workflow for automatic Pages deployment

## [0.2.1.0] - 2026-04-08

### Added
- Design system (DESIGN.md) with complete brand identity: industrial/utilitarian aesthetic, electric teal accent, Cabinet Grotesk + DM Sans + JetBrains Mono typography stack
- CLAUDE.md design system reference for consistent visual decisions

### Changed
- CLI banner uses brand teal color instead of generic cyan, with truecolor detection and graceful fallback
- ANSI escape sequences use targeted resets instead of full terminal reset
