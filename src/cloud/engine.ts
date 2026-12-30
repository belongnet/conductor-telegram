import { createHash, randomUUID } from "node:crypto";
import type { ConductorApiClient, ConductorApiMessage, ConductorApiSession } from "../integrations/conductor-api.js";
import { CONDUCTOR_ATTACHMENTS_PER_MESSAGE, ConductorApiError } from "../integrations/conductor-api.js";
import { contentTypeFor } from "./media-types.js";
import type { ConductorMcpClient } from "../integrations/conductor-mcp.js";
import { ConductorReads } from "./reads.js";
import { ModelCatalog } from "./models.js";
import { recordActivity } from "./activity.js";
import { deterministicUuid } from "../lanes/controller-policy.js";
import { assistantTextFromTranscriptEvent, GITHUB_PR_URL_RE, githubPrUrlMatchesRepo } from "../lanes/decide.js";
import { findSubmittedMessage, isSubmittedMessage, messageEnvelope, nativeTurnFailure, nativeTurnId, nativeSessionProvider, ATTACHMENTS_ONLY_PROMPT } from "./messages.js";
import { repositoryRemoteIdentity } from "../lanes/repository-identity.js";
import { getWorkspace, updateWorkspaceConductorBinding, updateWorkspaceStatus, getNewEvents, getDecision, linkTelegramMessage,
  upsertThreadCursor, getThreadCursor, pendingCloudMessageCanSend, getRepoTopicByThreadId, getWorkspaceByThreadId,
  completePendingCloudMessageDelivery, completePendingCloudTerminalIntent, type PendingCloudTerminalIntent } from "../store/queries.js";
import { GatewayStore, type CloudBinding, type QueueRow } from "./store.js";
import { FileBridge } from "./bridge.js";
import { CloudGitHub, GitHubError, ProjectCatalog, type CloudPr } from "./catalog.js";
import { enqueueTelegram, enqueueText, enqueueStatus, enqueueProgress, TerminalError, safeDetail, statusCardSeen, topicOpening, nextRowId, latestRowId, type TelegramJob } from "./telegram.js";
import { telegramReplyText } from "../bot/format.js";
import { clip, creationKey, taskTitle, threadLabel, threadName, threadTitle, workspaceName } from "./names.js";
import type { Workspace } from "../types/index.js";

export interface Provider { agent: "claude" | "codex" | "cursor"; model: string; effort: string; fastMode?: boolean }
export const DEFAULT_PROVIDERS: Provider[] = [
  // Newest model of each family only (Fable 5.2, GPT-6.3 Astra, Opus 5.6, GPT-6.2 Sol).
  { agent: "claude", model: "fable-5-2", effort: "high" },
  { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  { agent: "claude", model: "opus-5-6-1m", effort: "high" },
  { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
  { agent: "cursor", model: "grok-4.7", effort: "high" },
];

export function providerRouteKey(provider: Pick<Provider, "agent" | "model">): string {
  return `${provider.agent}:${provider.model}`;
}

function providerRouteWasUsed(used: readonly string[], provider: Provider): boolean {
  // Pre-0.13 recovery episodes stored only an agent name. Treat that legacy
  // marker as exhausting the whole agent so an upgrade cannot replay a model
  // that may already have run. New episodes bind the exact agent/model route.
  return used.includes(provider.agent) || used.includes(providerRouteKey(provider));
}
export interface CloudAction {
  type: "launch" | "send" | "thread" | "review" | "stop" | "archive" | "rename" | "renamethread" | "cancel" | "sleep" | "restore";
  trackedId: string; prompt?: string; projectId?: string; sessionId?: string;
  telegramMessageId?: string;
  /** Chat the Telegram message was sent in, when that is not the workspace's own chat. */
  telegramChatId?: string;
  provider?: Provider; fileIds?: string[]; reviewHead?: string; recovery?: boolean; episode?: string;
  previousMessageId?: string;
  mediaPending?: boolean; previousSessionId?: string;
  sleepGeneration?: number;
  cancelTurnKey?: string;
  cancelNativeId?: string | null;
  cancelAttempted?: boolean;
  legacyRequestId?: string; legacyTerminal?: PendingCloudTerminalIntent;
  /** Queue row id of the acknowledgement that serves as this turn's status card. */
  statusId?: string;
}
interface SessionState {
  trackedId: string; agent: Provider["agent"]; model: string; effort: string;
  role: "task" | "review"; sentMessageId?: string; sentAt?: number; seenWorking?: boolean;
  seenReply?: boolean; awaitingWorkingEdge?: boolean; terminal?: boolean; reviewHead?: string; reviewUrl?: string;
  recoveryAttempted?: boolean; stopped?: boolean; episode?: string; taskPrompt?: string;
  fileIds?: string[];
  reviewValid?: boolean; reviewBase?: string;
  turnId?: string; nativeCompleted?: boolean; nativeFailure?: string; statusId?: string;
  /** Turns started outside Telegram have no authority to resume or replace their agent. */
  observationId?: string;
}
/** A message to a sleeping workspace is queued and wakes it; only after this long is silence a stalled turn. */
const WAKE_GRACE_MS = 300_000;
/** Workspaces take their titles a few seconds apart, so the first pass after an upgrade never crowds out the work. */
const TITLE_PACE_MS = 5_000;
/** A title that cannot be applied yet is tried again later, twice as late each time, up to an hour, then let go. */
const TITLE_RETRY_MS = 60_000;
const TITLE_RETRY_MAX_MS = 3_600_000;
const TITLE_ATTEMPTS = 8;
/** `true` once the workspace has its name; `owner` while a /rename holds it, `repair` until Conductor has it back. */
type TitleFence = true | { owner: string; repair?: boolean };

export function transcriptText(message: ConductorApiMessage): string {
  // Some transports nest an input/system message inside a generic agent row.
  // Never promote that input to visible assistant text.
  const hidden = (value: any): boolean => {
    const kind = String(value?.type ?? "").toLowerCase().replace(/[_-]/g, "");
    const role = String(value?.role ?? "").toLowerCase();
    return ["user", "human", "system", "developer", "tool"].includes(role) ||
      /^(?:user|human|system|developer|tool|thinking|reasoning)/.test(kind);
  };
  if (hidden(message)) return "";
  // The native API wraps provider events, including hidden tool/lifecycle
  // events, in rawPayload. Reuse the lane parser's visible-text filtering.
  if (message.type === "agent") {
    let content = message.content;
    if (typeof content === "string") { try { content = JSON.parse(content); } catch {} }
    if (content && typeof content === "object" && "rawPayload" in content) {
      let rawPayload = content.rawPayload;
      if (typeof rawPayload === "string") {
        try { rawPayload = JSON.parse(rawPayload); } catch { return ""; }
      }
      if (hidden(rawPayload) || hidden((rawPayload as any)?.message)) return "";
      return assistantTextFromTranscriptEvent({...message, content: {...content, rawPayload}});
    }
  }
  const parts: string[] = [];
  const envelope = (value: any): boolean => {
    if (Array.isArray(value)) return value.some(envelope);
    return !!value && typeof value === "object" && (["tool_use", "tool_result", "thinking", "reasoning"].includes(value.type) ||
      typeof value.text === "string" || typeof value.result === "string" || value.message?.content != null || value.content != null || typeof value.message?.text === "string");
  };
  const visit = (value: any, depth: number): void => {
    if (depth > 8 || value == null) return;
    if (typeof value === "string") {
      if (depth === 0) { try { const parsed = JSON.parse(value); if (envelope(parsed)) { visit(parsed, depth + 1); return; } } catch {} }
      parts.push(value); return;
    }
    if (Array.isArray(value)) { for (const part of value) visit(part, depth + 1); return; }
    if (typeof value !== "object" || ["tool_use", "tool_result", "thinking", "reasoning"].includes(value.type)) return;
    if (hidden(value) || hidden(value.message)) return;
    if (typeof value.text === "string") parts.push(value.text);
    else if (typeof value.result === "string") parts.push(value.result);
    else if (value.message?.content) visit(value.message.content, depth + 1);
    else if (value.content) visit(value.content, depth + 1);
    else if (value.message?.text) parts.push(value.message.text);
  };
  if (/user|tool|reasoning|system/i.test(message.type)) return "";
  visit(message.content, 0);
  return parts.join("\n");
}

/** A turn cut off under a provider that may still work: its own thread is resumed before another provider is tried. */
const INTERRUPTED = /disconnected|connection.*(?:closed|lost)|sandbox.*(?:stop|expired)|interrupted/i;

/** Failures another provider can recover from, most specific first, each with how it reads after the provider's name. */
const PROVIDER_STOPS: Array<[RegExp, string]> = [
  [/out of (?:usage )?credits|insufficient.*(?:credit|balance)/i, "ran out of usage credits"],
  [/rate.?limit/i, "was rate limited"],
  [/quota|usage limit|hit.*limit/i, "hit a usage limit"],
  [/capacity|overloaded/i, "is over capacity"],
  [/authentication|unauthorized|expired.*token|invalid.*credential/i, "could not authenticate"],
  [/\bmodel\b[^\n]*(?:unavailable|not (?:found|available|supported)|does not exist|may not exist|(?:do|may) not have access)/i, "is unavailable"],
  [INTERRUPTED, "was interrupted"],
];

export function recoverableProviderError(detail: string): boolean {
  return PROVIDER_STOPS.some(([pattern]) => pattern.test(detail));
}

/** Why a provider stopped, worded to follow its name: "claude (fable-5-2) ran out of usage credits". */
export function stopReason(detail: string): string {
  return PROVIDER_STOPS.find(([pattern]) => pattern.test(detail))?.[1] ?? `stopped: ${safeDetail(detail, 120).replace(/[.!?\s]+$/, "")}`;
}

/** Conductor has already refused this request; retrying it cannot produce a different answer. */
export function conductorApiRejected(error: unknown): error is ConductorApiError {
  return error instanceof ConductorApiError && [400, 401, 403, 404, 410, 413, 422].includes(error.status ?? 0);
}

type ReviewPick =
  | { kind: "url"; url: string; explicit: boolean }
  | { kind: "choose"; urls: Array<{ url: string; number: number; head: string }> }
  | { kind: "none" }
  | { kind: "denied"; status: number };

/** GitHub outages must remain retryable instead of being cached as an empty PR search. */
function reviewLookupMustRetry(error: unknown): boolean {
  return !(error instanceof GitHubError && error.status === 404 && !error.rateLimited);
}

/** How a turn's files reach the agent: uploaded into the Conductor session, or as signed links to download. */
export type AttachmentTransport = "native" | "links";
interface AttachmentProgress {
  sessionId: string;
  items: Array<{ fileId: string; attempt: number; id?: string; path?: string }>;
}
/** After Conductor says it has no attachment endpoint, links are used for an hour before asking again. */
const NATIVE_ATTACHMENTS_RECHECK_MS = 3600_000;
/** Allocations one file may use before its turn sends signed links instead: storage out of reach must not hold the message. */
const NATIVE_ATTACHMENT_ATTEMPTS = 3;

export class CloudEngine {
  readonly catalog: ProjectCatalog;
  private liveReads?: ConductorReads;
  private modelCatalog?: ModelCatalog;
  constructor(readonly store: GatewayStore, readonly api: ConductorApiClient, readonly bridge: FileBridge,
    readonly github: CloudGitHub, readonly providers = DEFAULT_PROVIDERS, readonly nativeReviews = false,
    readonly reviewProvider: {agent?: Provider["agent"]; model?: string} = {}, readonly attachments: AttachmentTransport = "native") {
    this.catalog = new ProjectCatalog(api, store);
  }

  /** Interactive lookups: Conductor's hosted MCP server when one is configured, the API otherwise. */
  get reads(): ConductorReads {
    return this.liveReads ??= new ConductorReads(this.api, null);
  }

  /** What can be launched, live from Conductor when it can say, else the configured providers. */
  get models(): ModelCatalog {
    return this.modelCatalog ??= new ModelCatalog(this.store, this.reads, this.providers);
  }

  useHostedMcp(mcp: ConductorMcpClient | null): void {
    this.liveReads = new ConductorReads(this.api, mcp);
    this.modelCatalog = undefined;
  }

  notify(id: string, trackedId: string, text: string, sessionId?: string, options: { markdown?: boolean; silent?: boolean; allowRetired?: boolean } = {}): void {
    const ws = getWorkspace(trackedId);
    if (ws) enqueueText(this.store, id, ws.telegramChatId, text, { workspaceId: trackedId, sessionId,
      threadId: ws.telegramThreadId, ...options });
  }

  /**
   * Repository access changes only when the owner edits the token, so it is remembered: an hour when
   * readable, five minutes when not. Only an owner command probes. Polling reads what was last learned.
   */
  async repoAccess(slug: string, fresh = false): Promise<{ ok: boolean; status: number }> {
    const key = `github-access:${slug.toLowerCase()}`;
    const cached = this.store.get<{ ok: boolean; status: number; at: number }>(key);
    if (cached && !fresh && Date.now() - cached.at < (cached.ok ? 3600_000 : 300_000)) return cached;
    const result = await this.github.access(slug);
    const value = { ok: result.readable, status: result.status, at: Date.now() };
    this.store.set(key, value);
    return value;
  }

  /** A refusal still fresh enough to act on without asking GitHub again. */
  githubDenied(slug: string): { status: number } | undefined {
    const cached = this.store.get<{ ok: boolean; status: number; at: number }>(`github-access:${slug.toLowerCase()}`);
    return cached && !cached.ok && Date.now() - cached.at < 300_000 ? cached : undefined;
  }

  /** Turn status is written onto the acknowledgement card; a turn without one gets a silent message. */
  private status(id: string, trackedId: string, anchorId: string | undefined, text: string, sessionId?: string): void {
    const ws = getWorkspace(trackedId);
    if (!ws) return;
    if (anchorId && this.store.row(anchorId)) enqueueStatus(this.store, id, { anchorId, chatId: ws.telegramChatId, workspaceId: trackedId, sessionId, text });
    else this.notify(id, trackedId, text, sessionId, { silent: true });
  }

  /**
   * A change of provider goes on the card, and also into the workspace's topic when the card cannot be seen there:
   * it answers wherever the owner wrote, and an older one has scrolled away. Neither is linked to the thread that
   * stopped, so a reply follows the workspace's current thread instead of reviving the failed one.
   */
  private announce(id: string, trackedId: string, anchorId: string | undefined, text: string): void {
    this.status(id, trackedId, anchorId, text);
    const ws = getWorkspace(trackedId);
    const anchor = anchorId ? this.store.row(anchorId) : undefined;
    // Without a card, status() already said it in the topic.
    if (ws && anchor && !statusCardSeen(this.store, anchor, ws)) this.notify(`${id}:topic`, trackedId, text, undefined, { silent: true });
  }

  private stopped(row: QueueRow, action: CloudAction, submitted = false): boolean {
    if (!this.store.get(`stop:${action.trackedId}`)) return false;
    const mayBeSubmitted = submitted || this.store.get<boolean>(`send-attempted:${row.id}`);
    this.status(`${row.id}:stopped`, action.trackedId, action.statusId, mayBeSubmitted
      ? "Stop requested after submission. Use /status to check Conductor."
      : "Stopped before this was sent.");
    return true;
  }

  queue(id: string, action: CloudAction): void {
    this.store.db.transaction(() => this.enqueueAction(id, action))();
  }

  private enqueueAction(id: string, action: CloudAction): void {
    if (this.store.row(id)) return;
    // Freeze an explicit Telegram selection before media preparation or queue delays.
    const binding = this.store.binding(action.trackedId);
    const selected = this.store.get<string>(`selected-thread:${action.trackedId}`);
    // A thread being replaced after it stopped is no destination: the send finds its replacement when it runs.
    const replaced = selected ? this.store.get<SessionState>(`session:${selected}`) : undefined;
    if (action.type === "send" && !action.sessionId && selected && selected === binding?.sessionId && !(replaced?.recoveryAttempted && replaced.terminal)) {
      action = {...action, sessionId: selected};
    }
    // Cancel one thread: the thread is the one selected when cancel was asked for, including on a later retry.
    if (action.type === "cancel") {
      const sessionId = action.sessionId ?? binding?.sessionId;
      if (sessionId) {
        const state = this.store.get<SessionState>(`session:${sessionId}`);
        action = { ...action, sessionId, cancelTurnKey: action.cancelTurnKey ?? this.turnKey(sessionId),
          cancelNativeId: action.cancelNativeId === undefined ? state?.turnId : action.cancelNativeId };
      }
    }
    // Timestamp ties are common within one Telegram update batch. The queue transaction defines the boundary.
    const generationKey = `sleep-generation:${action.trackedId}`;
    let generation = this.store.get<number>(generationKey) ?? 0;
    if (action.type === "sleep") this.store.set(generationKey, ++generation);
    if (generation) action = { ...action, sleepGeneration: generation };
    // Stop fences are synchronous, ahead of any already-running network request.
    if (action.type === "stop" || action.type === "archive") {
      const binding = this.store.binding(action.trackedId);
      this.store.set(`stop:${action.trackedId}`, true);
      if (binding) this.store.bind(action.trackedId, { ...binding, stopped: true });
      updateWorkspaceStatus(action.trackedId, "stopped");
      // A saved thread choice from before the stop must not submit after /resume.
      this.store.set(`choice-generation:${action.trackedId}`, (this.store.get<number>(`choice-generation:${action.trackedId}`) ?? 0) + 1);
    }
    // Cancel and sleep act on what is running now, so they share the control lane with stop and never wait behind sends.
    const control = ["stop", "archive", "cancel", "sleep"].includes(action.type);
    this.store.enqueue("cloud", `${action.trackedId}${control ? ":control" : ""}`, action, id, control ? 0 : 10);
  }

  async action(row: QueueRow): Promise<void> {
    const action = JSON.parse(row.payload) as CloudAction;
    const ws = getWorkspace(action.trackedId);
    if (!ws) throw new TerminalError("This workspace's record no longer exists. Start again with /run <project> <task>.");
    if (!["stop", "archive", "sleep", "restore"].includes(action.type) && this.stopped(row, action)) return;
    if (this.deferSubmission(row, action)) return;
    if (ws.archivedAt && !["stop", "archive", "restore"].includes(action.type)) {
      throw new TerminalError("This workspace is no longer available. Start again with /run <project> <task>.");
    }
    if (action.mediaPending) {
      const media = this.store.row(row.id.replace(/:action$/, ":media"));
      this.store.retry(row.id, media?.state === "blocked" ? "Attachment preparation failed. Resend the attachment." : "Waiting for attachment preparation", 1000, media?.state === "blocked"); return;
    }
    if (action.type === "launch") return this.launch(row, action);
    const binding = this.store.binding(ws.id);
    if (!binding) {
      // A control row can be claimed while launch is still waiting for the
      // create response. Keep it behind that in-flight launch; once the stop
      // fence made launch a no-op, there is no cloud work left to cancel.
      if (action.type === "stop" || action.type === "archive") {
        if (this.launching(ws.id)) {
          this.store.retry(row.id, "Waiting for cloud workspace creation", 1000);
          return;
        }
        if (action.type === "archive") this.retire(ws.id, "archived");
        if (action.legacyTerminal) completePendingCloudTerminalIntent(ws.id, action.legacyTerminal);
        this.status(`${row.id}:done`, ws.id, action.statusId,
          action.type === "archive" ? "Cloud workspace archived." : "All cloud threads stopped.");
        return;
      }
      throw new TerminalError("This historical workspace has no verified cloud binding. Start a new task using /run <project>.");
    }
    if (action.type === "cancel") return this.cancelTurn(row, action, binding);
    if (action.type === "sleep") return this.sleep(row, action, binding);
    if (action.type === "restore") return this.restore(row, action, binding);
    if (action.type === "stop" || action.type === "archive") {
      // Include in-flight creations discovered after a lost response. A session can disappear
      // between the list and cancel calls; that one is already stopped, so keep settling the rest.
      let sessions: Awaited<ReturnType<ConductorApiClient["listWorkspaceSessions"]>>;
      try { sessions = await this.api.listWorkspaceSessions(binding.workspaceId); }
      catch (error) {
        if (!(conductorApiRejected(error) && [404, 410].includes(error.status ?? 0))) throw error;
        sessions = [];
      }
      for (const session of sessions) {
        try {
          await this.api.cancelSession(session.id);
          const confirmed = await this.api.getSessionStatus(session.id);
          if (confirmed.status === "working") { this.store.retry(row.id, "Waiting for cancellation to settle", 2000); return; }
        } catch (error) {
          if (!(conductorApiRejected(error) && [404, 410].includes(error.status ?? 0))) throw error;
        }
        const state = this.store.get<SessionState>(`session:${session.id}`);
        if (state) this.store.set(`session:${session.id}`, { ...state, stopped: true, terminal: true });
      }
      if (action.type === "archive") {
        try { await this.api.archiveWorkspace(binding.workspaceId); }
        catch (error) {
          if (!(conductorApiRejected(error) && [404, 410].includes(error.status ?? 0))) throw error;
        }
      }
      if (action.type === "archive") this.retire(ws.id, "archived");
      if (action.legacyTerminal) completePendingCloudTerminalIntent(ws.id, action.legacyTerminal);
      // A workspace stopped before its topic was asked for is still somewhere the owner can go. An archived one is not.
      if (action.type === "stop") this.announceCreated(ws.id); else this.store.clear(`created-link:${ws.id}`);
      recordActivity(this.store, { key: `${action.type}:${row.id}`, workspaceId: ws.id, kind: action.type === "archive" ? "archived" : "stopped" });
      this.status(`${row.id}:done`, ws.id, action.statusId, action.type === "archive" ? "Cloud workspace archived." : "All cloud threads stopped.");
      return;
    }
    if (action.type === "rename") {
      // Fenced before the call: a thread title arriving meanwhile must never replace the owner's name. The name is
      // kept with the fence, so a title rename that overlapped this one can put it back in Conductor.
      const titled = `workspace-titled:${ws.id}`;
      const before = this.store.get<TitleFence>(titled);
      this.store.set(titled, { owner: action.prompt ?? "" } satisfies TitleFence);
      try { await this.api.renameWorkspace(binding.workspaceId, action.prompt ?? ""); }
      catch (error) {
        // A name Conductor refuses never lands, so whatever held the name before holds it again.
        if (conductorApiRejected(error)) { if (before === undefined) this.store.clear(titled); else this.store.set(titled, before); }
        throw error;
      }
      this.retitle(ws.id, action.prompt ?? "", `topic:${row.id}`);
      this.status(`${row.id}:done`, ws.id, action.statusId, "Cloud workspace renamed."); return;
    }
    if (action.type === "renamethread") {
      await this.api.renameSession(action.sessionId ?? binding.sessionId!, action.prompt ?? "");
      this.status(`${row.id}:done`, ws.id, action.statusId, "Cloud thread renamed."); return;
    }
    if (action.type === "review" && !this.nativeReviews) {
      this.offerReview(row, action, "Native cloud reviews are disabled.", [
        { text: "Ask the agent to review its own diff", prompt: "Use /review", ack: "Asking the agent to review its own diff." },
      ]);
      return;
    }
    if (action.type === "thread" || action.type === "review") {
      return this.newSession(row, action, binding);
    }
    const sessionId = await this.sendTarget(row, action, binding);
    if (sessionId === null) return; // Await the durable thread choice.
    let actual;
    try { actual = await this.api.getSessionStatus(sessionId); }
    catch (error) {
      if (conductorApiRejected(error) && [404, 410].includes(error.status ?? 0)) {
        throw new TerminalError("This thread no longer exists. Pick another with /threads, or /run <project> <task> to start fresh.");
      }
      throw error;
    }
    if (actual.workspaceId !== binding.workspaceId) throw new TerminalError("Session belongs to another cloud workspace");
    await this.send(row, action, binding, sessionId, actual.status === "working");
  }

  private async sendTarget(row: QueueRow, action: CloudAction, binding: CloudBinding): Promise<string | null> {
    // Once offered, only the chosen continuation may submit this message, including after a crash.
    if (this.store.get<string | null>(`${row.id}:selected`) !== undefined) return null;
    if (action.sessionId) return action.sessionId;
    let sessionId = binding.sessionId;
    if (binding.synced) {
      // Pre-upgrade sends without a frozen target must never be replayed into a newly chosen thread.
      if (this.store.get(`send-attempted:${row.id}`)) throw new TerminalError("Submission has no recorded thread. Reconcile the existing receipt before retrying.");
      const sessions = (await this.api.listWorkspaceSessions(binding.workspaceId)).filter(s => !s.archivedAt);
      if (this.stopped(row, action) || this.deferSubmission(row, action)) return null;
      const selected = this.store.get<string>(`selected-thread:${action.trackedId}`);
      if (!selected || selected !== binding.sessionId || !sessions.some(s => s.id === selected)) {
        if (!sessions.length) throw new TerminalError("No visible Conductor threads remain in this workspace.");
        if (sessions.length > 1) {
          const ws = getWorkspace(action.trackedId)!;
          this.store.db.transaction(() => {
            this.store.set(`${row.id}:selected`, null);
            const keyboard = sessions.map(session => {
              const key = `thread:${createHash("sha256").update(`${row.id}:${session.id}`).digest("hex").slice(0, 32)}`;
              this.store.set(key, {trackedId: action.trackedId, sessionId: session.id, pendingActionId: row.id,
                generation: this.store.get<number>(`choice-generation:${action.trackedId}`) ?? 0});
              return [{text: threadLabel(session.name, session.model ?? session.resolvedModel ?? "Unknown model"), callback_data: key}];
            });
            enqueueText(this.store, `${row.id}:choose-thread`, ws.telegramChatId,
              `Choose the Conductor thread for this message. This topic contains multiple threads; the tab open on your Mac is not shared with Telegram. Your message is saved and has not been sent.\n\n${(action.prompt ?? "Attachment").slice(0, 500)}`,
              {workspaceId: ws.id, threadId: ws.telegramThreadId, priority: 0, replyMarkup: {inline_keyboard: keyboard}});
          })();
          return null;
        }
        sessionId = sessions[0].id;
      }
    }
    if (!sessionId) throw new TerminalError("Cloud workspace has no active session");
    // A retry must reconcile the same native transcript even if /threads changes meanwhile.
    action.sessionId = sessionId;
    this.store.assertWriter?.();
    this.store.db.prepare("UPDATE gateway_queue SET payload=? WHERE id=?").run(JSON.stringify(action), row.id);
    return sessionId;
  }

  /**
   * A forum workspace's topic is opened once Conductor has a workspace to put in it. Opened any earlier, a launch
   * Conductor never finishes leaves a topic behind with nothing in it, to be closed again. Whoever asks for the
   * topic also says where the workspace is, so the link lands in it: a launch when it sends, the poller when the
   * workspace speaks, the bridge when its agent reports, and discovery when it finds the workspace without one.
   */
  openTopic(trackedId: string): void {
    const ws = getWorkspace(trackedId);
    if (!ws || ws.archivedAt) return;
    // A forum group has topics; so does the bot's private chat once the owner turned them on with /setup topics.
    const topics = ws.telegramChatId.startsWith("-") || (/^[1-9]\d*$/.test(ws.telegramChatId) && !!this.store.get<boolean>("private-topics"));
    if (topics && !ws.telegramThreadId) {
      this.store.set(`topic-required:${ws.id}`, true);
      // A topic opened for the work gets its control card once the topic exists.
      if (!this.store.row(`create-topic:${ws.id}`) && this.store.get<boolean>("telegram-control-cards")) this.store.set(`control-card-due:${ws.id}`, Date.now());
      // A topic opened before and since lost, to newer work or to a retirement before it opened, is opened again.
      enqueueTelegram(this.store, nextRowId(this.store, `create-topic:${ws.id}`), { method: "createForumTopic", workspaceId: ws.id,
        payload: { chat_id: ws.telegramChatId, name: clip(ws.name, 128) } }, 0);
    }
    this.announceCreated(ws.id);
  }

  /**
   * Says, once, where a workspace Conductor created is. The link is held from creation until there is a place to say
   * it: the workspace's topic once that is asked for, or the chat itself for a launch stopped before it had one.
   */
  private announceCreated(trackedId: string): void {
    const key = `created-link:${trackedId}`, link = this.store.get<string>(key);
    if (!link) return;
    this.store.db.transaction(() => {
      this.notify(`created:${trackedId}`, trackedId, `Conductor workspace created: ${link}`, undefined, { silent: true });
      this.store.clear(key);
    })();
  }

  /**
   * Continues stopped or sleeping work, only because the owner asked. Whatever was queued for the workspace before it
   * stopped is retired first and never runs: the one continuation sent is this one, to the thread Telegram targets.
   */
  resume(id: string, trackedId: string, options: { prompt?: string; sessionId?: string; statusId?: string; telegramMessageId?: string; telegramChatId?: string } = {}):
    "queued" | "busy" | "not-stopped" | "archived" | "missing" {
    const ws = getWorkspace(trackedId);
    const binding = this.store.binding(trackedId);
    if (!ws || !binding) return "missing";
    if (ws.archivedAt) return "archived";
    const fenced = !!this.store.get(`stop:${trackedId}`) || binding.stopped;
    if (!fenced && !this.store.get(`sleeping:${trackedId}`)) return "not-stopped";
    return this.store.db.transaction(() => {
      if (this.store.row(id)) return "queued" as const;
      const rows = this.store.db.prepare(`SELECT id,state,payload FROM gateway_queue WHERE kind IN ('cloud','media') AND state IN ('pending','running','blocked')
        AND (json_extract(payload,'$.trackedId')=? OR json_extract(payload,'$.action.trackedId')=?)`).all(trackedId, trackedId) as Array<{ id: string; state: string; payload: string }>;
      // A stop still settling, or anything in flight, finishes first: resuming over it could send twice.
      const control = (row: { payload: string }): boolean => ["stop", "archive", "cancel", "sleep"].includes(JSON.parse(row.payload).type);
      if (rows.some(row => row.state === "running" || (row.state === "pending" && control(row)))) return "busy" as const;
      for (const row of rows) this.store.finish(row.id, { suppressed: "Superseded by an explicit resume" });
      this.store.clear(`stop:${trackedId}`);
      this.store.bind(trackedId, { ...binding, stopped: false });
      if (ws.status === "stopped") updateWorkspaceStatus(trackedId, "done");
      this.queue(id, { type: "send", trackedId, sessionId: options.sessionId, statusId: options.statusId, telegramMessageId: options.telegramMessageId,
        telegramChatId: options.telegramChatId,
        prompt: options.prompt?.trim() || "Continue the task from where you stopped. Check the current state of the workspace first, then carry on." });
      return "queued" as const;
    })();
  }

  /** A workspace whose launch is still queued or running. Its launch opens its topic and reports what becomes of it. */
  launching(trackedId: string): boolean {
    return !!getWorkspace(trackedId) && !!this.store.db.prepare(
      "SELECT 1 FROM gateway_queue WHERE kind='cloud' AND conversation=? AND state IN ('pending','running') AND json_extract(payload,'$.type')='launch' LIMIT 1").get(trackedId);
  }

  private async launch(row: QueueRow, action: CloudAction): Promise<void> {
    const ws = getWorkspace(action.trackedId)!;
    // An unknown or ambiguous project is the same answer on every attempt. An API failure is not, and keeps its own retry policy.
    const project = await this.catalog.resolve(action.projectId ?? "").catch(error => {
      throw error instanceof ConductorApiError ? error : new TerminalError(error instanceof Error ? error.message : "Repository unavailable");
    });
    if (this.stopped(row, action)) return;
    const provider = action.provider ?? this.providers[0];
    let binding = this.store.binding(ws.id);
    if (!binding) {
      const name = creationKey(ws.id);
      let created: { workspaceId: string; sessionId: string; deepLink: string };
      const previous = this.store.get<boolean>(`create-attempt:${row.id}`);
      if (previous) {
        // An outside renamer may have tagged the name meanwhile. The key holds a UUID, so containing it is still unique.
        const candidates = (await this.api.listProjectWorkspaces(project.id)).filter(w => w.name.includes(name) && w.creatorId === this.store.get<string>("conductor-user-id"));
        if (candidates.length !== 1) throw new Error("Workspace creation receipt is uncertain. Reconciliation found no unique workspace; creation will not be replayed.");
        const sessions = await this.api.listWorkspaceSessions(candidates[0].id);
        if (sessions.length !== 1) throw new Error("Workspace creation has ambiguous sessions; operator attention required");
        created = { workspaceId: candidates[0].id, sessionId: sessions[0].id, deepLink: candidates[0].deepLink };
      } else {
        if (!this.providers.some(p => p.agent === provider.agent)) throw new TerminalError("That provider is disabled. Choose an enabled model with /new.");
        const credential = this.bridge.issueCredential(ws.id);
        this.store.set(`bridge-token:${ws.id}`, credential);
        this.store.set(`create-attempt:${row.id}`, true);
        try { created = await this.api.createWorkspace({ projectId: project.id, name, agent: provider.agent, model: provider.model,
          ...(provider.agent !== "cursor" ? { effort: provider.effort } : {}), ...(provider.fastMode ? { fastMode: true } : {}),
          env: { TELEGRAM_BRIDGE_URL: this.bridge.publicUrl, TELEGRAM_BRIDGE_TOKEN: credential,
            TELEGRAM_TRACKED_WORKSPACE_ID: ws.id } }); }
        catch (error) {
          if (error instanceof ConductorApiError && error.status === 429) this.store.set(`create-attempt:${row.id}`, false);
          if (this.providerRejected(row, action, provider, error)) return;
          if (conductorApiRejected(error)) {
            this.store.set(`create-attempt:${row.id}`, false);
            throw new TerminalError(`Conductor refused this workspace: ${safeDetail(error.message)}`);
          }
          throw error;
        }
      }
      const remote = await this.api.getWorkspace(created.workspaceId);
      if (remote.repoUrl && repositoryRemoteIdentity(remote.repoUrl) !== repositoryRemoteIdentity(project.gitRemote)) throw new TerminalError("Created workspace repository identity mismatch");
      binding = { workspaceId: created.workspaceId, projectId: project.id, repoUrl: project.gitRemote,
        repoSlug: (repositoryRemoteIdentity(project.gitRemote) ?? "").replace(/^github.com\//, ""), branch: null, prUrl: null,
        sessionId: created.sessionId, ...provider, stopped: false };
      this.store.db.transaction(() => {
        this.store.bind(ws.id, binding!);
        updateWorkspaceConductorBinding(ws.id, { workspaceId: created.workspaceId, sessionId: created.sessionId, backendKind: "cloud-api" });
        // The creation key is not a name. Until the first thread's title replaces it, the workspace goes by its task.
        if (!remote.name.includes(name)) this.store.db.prepare("UPDATE workspaces SET conductor_workspace_name=? WHERE id=?").run(workspaceName(remote.name), ws.id);
        this.store.set(`session:${created.sessionId}`, { trackedId: ws.id, ...provider, role: "task" } satisfies SessionState);
        // Said once there is a place to say it. The workspace's topic is not asked for until Conductor has it ready.
        this.store.set(`created-link:${ws.id}`, created.deepLink);
      })();
    }
    if (this.stopped(row, action)) { this.queue(`stop-created:${row.id}`, { type: "stop", trackedId: ws.id }); return; }
    const lifecycle = await this.api.getWorkspaceStatus(binding.workspaceId);
    if (lifecycle.status === "initializing" || lifecycle.status === "updating") {
      // Meanwhile the card carries the link. After a "not answering" card it is written once more, so the wait reads
      // as a wait again as soon as Conductor answers.
      const link = this.store.get<string>(`created-link:${ws.id}`);
      this.status(`${row.id}:provisioning${this.store.row(`slow:${row.id}`) ? ":again" : ""}`, ws.id, action.statusId,
        `Conductor is preparing the workspace.${link ? `\n${link}` : ""}`);
      this.store.retry(row.id, "Waiting for cloud provisioning", 5000); return;
    }
    if (["archived", "deleted"].includes(lifecycle.status)) {
      // Conductor destroyed the workspace while provisioning. It will be the same on every attempt, and
      // Conductor's own reason is the only useful thing to tell the owner.
      const detail = safeDetail(lifecycle.errorMessage);
      this.retire(ws.id, "failed");
      throw new TerminalError(detail ? `Conductor could not create the workspace: ${detail}` : `Conductor could not create the workspace. It was ${lifecycle.status} while provisioning.`);
    }
    const session = await this.api.getSessionStatus(binding.sessionId!);
    if (session.workspaceId !== binding.workspaceId) throw new TerminalError("Session belongs to another cloud workspace");
    await this.send(row, action, binding, binding.sessionId!, session.status === "working");
  }

  /**
   * A Conductor workspace that is gone stops being polled and stops owning its topic. Its history stays. Every way a
   * workspace is found gone ends here, so one rule decides whether its topic is the gateway's to close.
   */
  retire(trackedId: string, status: "failed" | "archived"): void {
    const ws = getWorkspace(trackedId);
    if (!ws || ws.archivedAt) return;
    this.store.assertWriter?.();
    this.store.db.transaction(() => {
      // Discovery can retire work without a Telegram archive command.
      this.store.set(`choice-generation:${trackedId}`, (this.store.get<number>(`choice-generation:${trackedId}`) ?? 0) + 1);
      this.store.db.prepare("UPDATE gateway_credentials SET revoked=1 WHERE workspace_id=?").run(trackedId);
      this.store.clear(`created-link:${trackedId}`);
      // Nothing waits for a topic that will not open now: a late message for retired work is dropped at delivery.
      this.store.clear(`topic-required:${trackedId}`);
      // Nothing is archived twice, so the poller never needs this binding again.
      this.store.set(`poll-after:${trackedId}`, Number.MAX_SAFE_INTEGER);
      // archived_at is what ends polling and frees the topic: a later message there is told the workspace is gone,
      // and /run starts new work in it.
      this.store.db.prepare("UPDATE workspaces SET status=?,archived_at=? WHERE id=?").run(status, new Date().toISOString(), trackedId);
      // Only a topic this gateway opened for the workspace is touched, never an adopted or repository topic, never one
      // newer work has moved into, and never by deletion.
      const opened = this.store.row(`create-topic:${trackedId}`);
      if (!opened) return;
      if (ws.telegramThreadId) {
        if (getRepoTopicByThreadId(ws.telegramChatId, ws.telegramThreadId) || getWorkspaceByThreadId(ws.telegramChatId, ws.telegramThreadId)) return;
        // Telegram closes topics only in groups. A private chat's topic stays open, and its history stays readable.
        if (!ws.telegramChatId.startsWith("-")) return;
        // The close joins the topic's own message lane, so notices already queued for it are delivered first.
        this.store.enqueue("telegram", `${ws.telegramChatId}:${ws.telegramThreadId}`, { method: "closeForumTopic", workspaceId: trackedId,
          payload: { chat_id: ws.telegramChatId, message_thread_id: ws.telegramThreadId } }, nextRowId(this.store, `retire-topic:${trackedId}`), 20);
      } else if (opened.state === "pending") {
        // Conductor can destroy a workspace before Telegram has opened its topic. Nothing is owed to a topic that never
        // existed, and rows left waiting for it would hold their delivery lane forever. A creation already in flight is
        // closed by the delivery that completes it.
        this.store.finish(opened.id, { suppressed: "Workspace retired before its topic opened" });
        const waiting = this.store.db.prepare("SELECT id FROM gateway_queue WHERE kind='telegram' AND state='pending' AND json_extract(payload,'$.workspaceId')=?")
          .all(trackedId) as Array<{ id: string }>;
        for (const row of waiting) this.store.finish(row.id, { suppressed: "Workspace retired before its topic opened" });
      }
    })();
  }

  /**
   * A workspace has one name: its record, its last known Conductor name and, when an edit is asked for, its topic. A
   * repo topic keeps its repository's name. A status tag in front of the name stays in Conductor, where it changes.
   */
  retitle(trackedId: string, name: string, topicJobId?: string): void {
    const ws = getWorkspace(trackedId);
    if (!ws) return;
    name = workspaceName(name);
    this.store.assertWriter?.();
    this.store.db.prepare("UPDATE workspaces SET name=?,conductor_workspace_name=? WHERE id=?").run(name, name, trackedId);
    if (topicJobId && ws.telegramThreadId && !getRepoTopicByThreadId(ws.telegramChatId, ws.telegramThreadId)) enqueueTelegram(this.store, topicJobId, {method: "editForumTopic", workspaceId: trackedId,
      payload: {chat_id: ws.telegramChatId, message_thread_id: ws.telegramThreadId, name: clip(name, 128)}}, 20);
  }

  /**
   * The topic a workspace renames on its own: one this gateway opened for it and that still follows it. A topic the
   * owner made, or one a newer workspace has taken over, keeps its name.
   */
  private ownTopic(ws: Workspace): string | undefined {
    return ws.telegramThreadId && this.store.row(`create-topic:${ws.id}`) &&
      getWorkspaceByThreadId(ws.telegramChatId, ws.telegramThreadId)?.id === ws.id ? `title-topic:${ws.id}` : undefined;
  }

  /** Naming is paced across workspaces and backed off per workspace, so it never competes with the work. */
  private titleTurn(trackedId: string, now = Date.now()): boolean {
    const retry = this.store.get<{ after: number }>(`workspace-title-retry:${trackedId}`);
    if (now < (retry?.after ?? 0) || now < (this.store.get<number>("workspace-title-not-before") ?? 0)) return false;
    this.store.set("workspace-title-not-before", now + TITLE_PACE_MS);
    return true;
  }

  /**
   * The gateway creates a workspace under its creation key, so Conductor never titles it, but Conductor does title its
   * first thread from the task. That title becomes the workspace's name once, keeping any tag an outside renamer put
   * around the key. A name the owner or Conductor gave it since creation stands. Naming never fails a poll.
   */
  private async adoptTitle(trackedId: string, binding: CloudBinding, sessions: ConductorApiSession[]): Promise<void> {
    const fence = `workspace-titled:${trackedId}`, retry = `workspace-title-retry:${trackedId}`;
    const ws = getWorkspace(trackedId);
    const claimed = this.store.get<TitleFence>(fence);
    const repair = typeof claimed === "object" && claimed.repair ? claimed.owner : undefined;
    if (binding.synced || !ws?.conductorSessionId || ws.archivedAt || (claimed && repair === undefined)) return;
    const title = threadTitle(sessions.find(session => session.id === ws.conductorSessionId)?.name);
    // Nothing to do until the first thread has a title, nor while the topic is still opening under the old name.
    if (repair === undefined && (!title || topicOpening(this.store, trackedId, ws.telegramThreadId))) return;
    if (!this.titleTurn(trackedId)) return;
    const key = creationKey(trackedId);
    try {
      let owner = repair;
      if (owner === undefined) {
        const remote = await this.api.getWorkspace(binding.workspaceId);
        if (this.store.get(fence)) return;
        if (!remote.name.includes(key)) {
          // Named since creation, by the owner or in Conductor: that name stands, and the workspace goes by it here too.
          this.store.db.transaction(() => {
            this.store.set(fence, true);
            const current = getWorkspace(trackedId);
            if (current && !current.archivedAt && (!current.conductorWorkspaceName || current.conductorWorkspaceName.includes(key) || current.name.includes(key))) {
              this.retitle(trackedId, remote.name, this.ownTopic(current));
            }
          })();
          this.store.clear(retry);
          return;
        }
        // Split, not String.replace: a title may hold "$&" and its kin.
        const target = remote.name.split(key).join(title!);
        const renamed = await this.api.renameWorkspace(binding.workspaceId, target);
        owner = this.store.db.transaction(() => {
          const current = this.store.get<TitleFence>(fence);
          // The owner renamed it while this rename was in flight. Whichever reached Conductor last, the owner's name stands.
          if (typeof current === "object") { this.store.set(fence, { owner: current.owner, repair: true }); return current.owner; }
          if (current) return undefined;
          this.store.set(fence, true);
          const fresh = getWorkspace(trackedId);
          if (fresh && !fresh.archivedAt) this.retitle(trackedId, renamed?.name?.trim() || target, this.ownTopic(fresh));
          return undefined;
        })();
      }
      if (owner !== undefined) {
        await this.api.renameWorkspace(binding.workspaceId, owner);
        this.store.set(fence, { owner });
      }
      this.store.clear(retry);
    } catch {
      // Tried again later, less often each time, then let go: the workspace keeps the name Telegram already shows.
      const attempts = (this.store.get<{ attempts: number }>(retry)?.attempts ?? 0) + 1;
      if (attempts < TITLE_ATTEMPTS) {
        this.store.set(retry, { after: Date.now() + Math.min(TITLE_RETRY_MAX_MS, TITLE_RETRY_MS * 2 ** (attempts - 1)), attempts });
        return;
      }
      const current = this.store.get<TitleFence>(fence);
      this.store.set(fence, typeof current === "object" ? { owner: current.owner } : true);
      this.store.clear(retry);
    }
  }

  /**
   * Resolve which pull request `/review` should pin, without guessing when several
   * are open and without treating a GitHub token problem as "no PR".
   */
  private async reviewTarget(row: QueueRow, action: CloudAction, binding: CloudBinding): Promise<CloudPr | undefined> {
    const key = `review-pr:${row.id}`;
    const cached = this.store.get<ReviewPick>(key);
    if (cached) return this.settleReviewPick(row, action, binding, cached);
    const access = await this.repoAccess(binding.repoSlug, true);
    if (this.store.get(`stop:${action.trackedId}`)) return;
    if (!access.ok) {
      const pick: ReviewPick = { kind: "denied", status: access.status };
      this.store.set(key, pick);
      return this.settleReviewPick(row, action, binding, pick);
    }
    const pick = await this.resolveReviewPick(action, binding);
    if (!pick || this.store.get(`stop:${action.trackedId}`)) return;
    this.store.set(key, pick);
    return this.settleReviewPick(row, action, binding, pick);
  }

  private async resolveReviewPick(action: CloudAction, binding: CloudBinding): Promise<ReviewPick | undefined> {
    const prompt = action.prompt?.trim() ?? "";
    const urlInPrompt = prompt.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/)?.[0];
    if (urlInPrompt) return { kind: "url", url: urlInPrompt, explicit: true };
    const numbered = prompt.match(/^#?(\d+)(?:\s|$)/);
    if (numbered && binding.repoSlug) {
      return { kind: "url", url: `https://github.com/${binding.repoSlug}/pull/${numbered[1]}`, explicit: true };
    }
    if (binding.prUrl) {
      try {
        const pr = await this.github.pr(binding.repoSlug, binding.prUrl);
        if (this.store.get(`stop:${action.trackedId}`)) return;
        if (pr.state === "open") return { kind: "url", url: pr.url, explicit: false };
      } catch (error) {
        if (this.store.get(`stop:${action.trackedId}`)) return;
        if (reviewLookupMustRetry(error)) throw error;
      }
    }
    const scanned = await this.scanTranscriptPrs(action, binding);
    if (this.store.get(`stop:${action.trackedId}`)) return;
    const open: Array<{ url: string; number: number; head: string }> = [];
    for (const url of scanned) {
      if (this.store.get(`stop:${action.trackedId}`)) return;
      try {
        const pr = await this.github.pr(binding.repoSlug, url);
        if (pr.state === "open") open.push({ url: pr.url, number: pr.number, head: pr.head });
      } catch (error) {
        // A missing transcript PR is not a candidate. An outage or rate limit is
        // different: do not persist "no PR" while GitHub is unavailable.
        if (reviewLookupMustRetry(error)) throw error;
      }
    }
    if (this.store.get(`stop:${action.trackedId}`)) return;
    if (open.length === 1) return { kind: "url", url: open[0].url, explicit: false };
    if (open.length > 1) return { kind: "choose", urls: open.slice(0, 4) };
    if (binding.branch) {
      const pr = await this.github.find(binding.repoSlug, binding.branch);
      if (this.store.get(`stop:${action.trackedId}`)) return;
      if (pr) return { kind: "url", url: pr.url, explicit: false };
    }
    return { kind: "none" };
  }

  private async scanTranscriptPrs(action: CloudAction, binding: CloudBinding): Promise<string[]> {
    const sessions = await this.api.listWorkspaceSessions(binding.workspaceId);
    const ordered = [...sessions].sort((a, b) => Number(b.id === binding.sessionId) - Number(a.id === binding.sessionId));
    const repo = `https://github.com/${binding.repoSlug}`;
    const urls: string[] = [];
    const seen = new Set<string>();
    for (const session of ordered.slice(0, 5)) {
      if (this.store.get(`stop:${action.trackedId}`)) return urls;
      const state = this.store.get<SessionState>(`session:${session.id}`);
      // The gateway's own record decides; a task thread may well be titled "Review the auth module".
      if (state ? state.role === "review" : /^Review /.test(session.name ?? "")) continue;
      const tail = await this.api.getSessionMessageTail(session.id, 20);
      for (const message of tail) {
        const text = transcriptText(message);
        for (const match of text.matchAll(new RegExp(GITHUB_PR_URL_RE.source, "gi"))) {
          const url = match[0].replace(/[).,]+$/, "");
          const key = url.toLowerCase();
          if (seen.has(key) || !githubPrUrlMatchesRepo(url, repo)) continue;
          seen.add(key);
          urls.push(url);
          if (urls.length >= 6) return urls;
        }
      }
    }
    return urls;
  }

  private async settleReviewPick(row: QueueRow, action: CloudAction, binding: CloudBinding, pick: ReviewPick): Promise<CloudPr | undefined> {
    if (pick.kind === "denied") {
      this.offerReview(row, action, this.github.advice(binding.repoSlug, pick.status), [
        { text: "Ask the agent to review its own diff", prompt: "Use /review", ack: "Asking the agent to review its own diff." },
      ]);
      return;
    }
    if (pick.kind === "none") {
      this.offerReview(row, action, "No open pull request found for this workspace.", [
        { text: "Ask the agent to review its own diff", prompt: "Use /review", ack: "Asking the agent to review its own diff." },
        { text: "Open a PR first", prompt: "Use /ship", ack: "Asking the agent to open a pull request." },
      ]);
      return;
    }
    if (pick.kind === "choose") {
      this.offerReview(row, action, "Which pull request should be reviewed?", pick.urls.map(pr => ({
        text: `PR #${pr.number} (${pr.head.slice(0, 7)})`.slice(0, 64),
        reviewUrl: pr.url, ack: `Reviewing PR #${pr.number}.`,
      })));
      return;
    }
    try {
      const pr = await this.github.pr(binding.repoSlug, pick.url);
      if (this.store.get(`stop:${action.trackedId}`)) return;
      if (pr.state !== "open") {
        if (pick.explicit) throw new TerminalError("This PR is not open");
        this.offerReview(row, action, "No open pull request found for this workspace.", [
          { text: "Ask the agent to review its own diff", prompt: "Use /review", ack: "Asking the agent to review its own diff." },
          { text: "Open a PR first", prompt: "Use /ship", ack: "Asking the agent to open a pull request." },
        ]);
        return;
      }
      return pr;
    } catch (error) {
      if (error instanceof TerminalError) throw error;
      if (pick.explicit && error instanceof GitHubError && !error.rateLimited && error.status === 404) {
        throw new TerminalError(`That pull request was not found in ${binding.repoSlug}.`);
      }
      if (error instanceof GitHubError && !error.rateLimited && [401, 403].includes(error.status)) {
        throw new TerminalError(this.github.advice(binding.repoSlug, error.status));
      }
      if (pick.explicit && !(error instanceof GitHubError) && error instanceof Error && /PR belongs to another repository|invalid PR commit identities/i.test(error.message)) {
        throw new TerminalError(error.message);
      }
      throw error;
    }
  }

  /** Choice buttons live on the turn's card and reuse the router's confirm callback. */
  private offerReview(row: QueueRow, action: CloudAction, text: string,
    buttons: Array<{ text: string; prompt?: string; reviewUrl?: string; ack: string }>): void {
    const ws = getWorkspace(action.trackedId);
    if (!ws) return;
    const keyboard = buttons.map((button, i) => {
      const key = `route:${createHash("sha256").update(`${row.id}:${i}`).digest("hex").slice(0, 32)}`;
      const next: CloudAction = button.reviewUrl
        ? { type: "review", trackedId: action.trackedId, sessionId: action.sessionId, prompt: [button.reviewUrl, action.prompt].filter(Boolean).join("\n\n") }
        : { type: "send", trackedId: action.trackedId, sessionId: action.sessionId, prompt: button.prompt ?? "" };
      this.store.set(key, { chatId: ws.telegramChatId, action: next, ack: button.ack, choiceFence: `review-choice:${row.id}` });
      return [{ text: button.text, callback_data: key }];
    });
    const replyMarkup = { inline_keyboard: keyboard };
    if (action.statusId && this.store.row(action.statusId)) {
      enqueueStatus(this.store, `${row.id}:choose`, { anchorId: action.statusId, chatId: ws.telegramChatId, workspaceId: ws.id, text, replyMarkup });
    } else {
      enqueueText(this.store, `${row.id}:choose`, ws.telegramChatId, text, { workspaceId: ws.id, threadId: ws.telegramThreadId, replyMarkup });
    }
  }

  private async newSession(row: QueueRow, action: CloudAction, binding: CloudBinding): Promise<void> {
    const pr = action.type === "review" ? await this.reviewTarget(row, action, binding) : undefined;
    if (this.stopped(row, action) || (action.type === "review" && !pr)) return;
    if (action.type === "review" && binding.synced) {
      const author = nativeSessionProvider(await this.api.getSession(action.sessionId ?? binding.sessionId!));
      if (this.stopped(row, action)) return;
      binding = {...binding, ...author};
    }
    if (action.previousSessionId) {
      const previous = await this.api.getSessionStatus(action.previousSessionId);
      const previousState = this.store.get<SessionState>(`session:${action.previousSessionId}`);
      if (previous.workspaceId !== binding.workspaceId ||
          (previous.status !== "error" && !(previous.status === "idle" && previousState?.nativeFailure)) ||
          (action.previousMessageId && previousState?.sentMessageId !== action.previousMessageId)) {
        this.store.retry(row.id, "The previous attempt is no longer confirmed failed. Replacement requires reconciliation.", 0, true); return;
      }
    }
    let sessionId = this.store.get<string>(`created-session:${row.id}`);
    const selected = action.provider ?? this.providers.find(p => action.type !== "review" ||
      (p.agent !== binding.agent && (!this.reviewProvider.agent || p.agent === this.reviewProvider.agent)));
    const provider = selected && action.type === "review" && !action.provider && this.reviewProvider.model
      ? {...selected, model: this.reviewProvider.model} : selected;
    if (!provider || (action.type === "review" && (provider.agent === binding.agent || !this.providers.some(p => p.agent === provider.agent)))) {
      throw new TerminalError("No eligible review provider is enabled. Configure a provider different from the task author.");
    }
    let review = this.store.get<{ url: string; head: string; base: string }>(`review:${row.id}`);
    if (pr) {
      if (review && review.head !== pr.head) throw new TerminalError("PR head changed while starting review. Request a fresh review.");
      if (action.reviewHead && action.reviewHead !== pr.head) throw new TerminalError("PR head changed during recovery. Request a fresh review of the new head.");
      review = { url: pr.url, head: pr.head, base: pr.base }; this.store.set(`review:${row.id}`, review);
      this.store.bind(action.trackedId, { ...binding, prUrl: pr.url, branch: pr.branch });
    }
    if (!sessionId) {
      const name = `${action.type === "review" ? "Review" : "Task"} ${row.id}`;
      if (this.store.get(`session-attempt:${row.id}`)) {
        const matches = (await this.api.listWorkspaceSessions(binding.workspaceId)).filter(s => s.name === name);
        if (matches.length !== 1) throw new Error("Session creation is uncertain; no duplicate will be started");
        sessionId = matches[0].id;
      } else {
        if (this.stopped(row, action) || this.deferSubmission(row, action)) return;
        if (!this.providers.some(p => p.agent === provider.agent)) throw new TerminalError("That provider is disabled. Choose an enabled model with /new.");
        this.store.set(`session-attempt:${row.id}`, true);
        try {
          const created = await this.api.createSession({ workspaceId: binding.workspaceId, name,
            agent: provider.agent, model: provider.model, ...(provider.agent !== "cursor" ? { effort: provider.effort } : {}),
            ...(provider.fastMode ? { fastMode: true } : {}) });
          sessionId = created.id;
        } catch (error) {
          if (error instanceof ConductorApiError && error.status === 429) this.store.set(`session-attempt:${row.id}`, false);
          if (this.providerRejected(row, action, provider, error, binding)) return;
          if (conductorApiRejected(error)) {
            this.store.set(`session-attempt:${row.id}`, false);
            throw new TerminalError(`Conductor refused this thread: ${safeDetail(error.message)}`);
          }
          throw error;
        }
      }
      // A late creation may exist remotely, but it must not take over routing after the owner put the workspace to sleep.
      if (this.stopped(row, action) || this.deferSubmission(row, action)) return;
      this.store.set(`created-session:${row.id}`, sessionId);
      this.store.set(`session:${sessionId}`, { trackedId: action.trackedId, ...provider, role: action.type === "review" ? "review" : "task",
        ...(review ? { reviewHead: review.head, reviewUrl: review.url, reviewBase: review.base, reviewValid: false } : {}) } satisfies SessionState);
      if (action.type !== "review") {
        this.store.bind(action.trackedId, { ...this.store.binding(action.trackedId)!, sessionId, ...provider });
        if (!action.recovery || this.store.get(`selected-thread:${action.trackedId}`) === action.previousSessionId) {
          this.store.set(`selected-thread:${action.trackedId}`, sessionId);
        }
      }
      // The key identified the thread only until its id was recorded. From here it is called what it is for, by the
      // owner's own words, never the instruction the gateway adds to files sent without any. The rename is cosmetic, so
      // the task does not wait on it, and Telegram reads the key the same way if it is lost.
      const files = action.fileIds?.length ?? 0;
      const label = pr ? `Review PR #${pr.number}` : action.previousSessionId ? "Recovery"
        : taskTitle(action.prompt === ATTACHMENTS_ONLY_PROMPT ? "" : action.prompt ?? "", files ? `${files} attachment${files === 1 ? "" : "s"}` : "Thread");
      const named = sessionId;
      void Promise.resolve().then(() => this.api.renameSession(named, label)).catch(() => undefined);
      // A reply to the notice that announced this replacement belongs to it, not to the thread that stopped.
      if (action.previousSessionId && action.previousMessageId) this.relinkNotice(`recover-notice:${action.previousSessionId}:${action.previousMessageId}`, action.trackedId, sessionId);
    }
    const prompt = review
      ? `Review ${review.url} at exact head ${review.head}, base ${review.base}. Verify these commits before reviewing; report a changed head instead of claiming completion. Report findings only. Do not edit files, push, approve, merge, or deploy. This session has normal Conductor permissions; these are review instructions.\n\n${action.prompt ?? ""}`
      : action.prompt ?? "";
    const session = await this.api.getSessionStatus(sessionId);
    if (session.workspaceId !== binding.workspaceId) throw new TerminalError("Session belongs to another cloud workspace");
    await this.send(row, { ...action, prompt }, binding, sessionId, session.status === "working");
  }

  /** Points a posted notice at the thread that now carries its work, including a reply link it has already earned. */
  private relinkNotice(id: string, trackedId: string, sessionId: string): void {
    for (const rowId of [`${id}:0`, `${id}:topic:0`]) {
      const row = this.store.row(rowId);
      if (!row) continue;
      const job = JSON.parse(row.payload) as TelegramJob;
      const receipt = row.state === "done" && row.result ? JSON.parse(row.result) : undefined;
      if (receipt?.message_id) linkTelegramMessage(String(job.payload.chat_id), String(receipt.message_id), trackedId, sessionId);
      else if (row.state !== "done") {
        this.store.assertWriter?.();
        this.store.db.prepare("UPDATE gateway_queue SET payload=? WHERE id=?").run(JSON.stringify({ ...job, sessionId }), rowId);
      }
    }
  }

  private async send(row: QueueRow, action: CloudAction, binding: CloudBinding, sessionId: string, sessionWasWorking: boolean): Promise<void> {
    if (this.deferSubmission(row, action, sessionId)) return;
    const nativeSession = binding.synced ? await this.api.getSession(sessionId) : undefined;
    if (nativeSession?.archivedAt) throw new TerminalError("This Conductor thread was archived. Select a visible thread with /threads.");
    const nativeProvider = nativeSession ? nativeSessionProvider(nativeSession) : undefined;
    if (action.legacyRequestId) {
      const gate = pendingCloudMessageCanSend(action.trackedId, action.legacyRequestId, binding.workspaceId, sessionId);
      if (gate === "mismatch") throw new TerminalError("Legacy pending message identity mismatch; reconcile before retrying");
      if (gate === "missing") return;
      if (gate === "suppressed") { completePendingCloudMessageDelivery(action.trackedId, action.legacyRequestId, binding.workspaceId, sessionId); return; }
    }
    if (this.stopped(row, action)) {
      await this.api.cancelSession(sessionId); return;
    }
    // Work being sent to has a topic for its replies, and its link is said there. A launch reaches this once
    // Conductor has the workspace ready, so one Conductor never finishes opens no topic.
    this.openTopic(action.trackedId);
    // Recover queued continuations written by older releases as well as new ones.
    // Keep the persisted send payload immutable: an uncertain submission must never be replayed.
    const previous = action.recovery
      ? this.store.get<SessionState>(`session:${action.previousSessionId ?? sessionId}`) : undefined;
    const fileIds = action.fileIds ?? (action.recovery
      ? this.recoveryFileIds({trackedId: action.trackedId, episode: action.episode ?? previous?.episode,
          fileIds: previous?.trackedId === action.trackedId ? previous.fileIds : undefined}) : []);
    let payload = this.store.get<{ message: string; messageId: string; attachments?: string[] }>(`send:${row.id}`);
    if (!payload) {
      // The payload is written once, after every file is in the session, and never changes: a retry resends exactly it.
      const native = await this.attachNative(row, action, sessionId, fileIds);
      if (native === "stopped") { await this.api.cancelSession(sessionId); return; }
      const files = native ? [] : fileIds.map(id => {
        const file = this.bridge.file(id, action.trackedId);
        if (!file) throw new TerminalError("Attachment missing from this workspace");
        return `${file.name} (attachment ID ${id}): ${this.bridge.link(id, action.trackedId)}`;
      });
      const bridged = !!this.store.db.prepare("SELECT 1 FROM gateway_credentials WHERE workspace_id=? AND revoked=0 LIMIT 1").get(action.trackedId);
      const attached = native?.length ? `\n\nAttached files: ${native.map(item => item.path ?? item.name).join(", ")}` : "";
      payload = { messageId: deterministicUuid("telegram", row.id), message: `${action.prompt ?? ""}${attached}${files.length ? `\n\nDownload these user attachments before work:\n${files.join("\n")}${bridged ? "" : "\nAttachment links expire after 15 minutes; download them first."}` : ""}\n\n${this.bridgeInstructions(bridged)}\n\nWrite concise replies for Telegram: use short paragraphs, Markdown headings, lists, and descriptive links. Keep bridge instructions, attachment IDs, and signed download URLs out of your replies.`,
        ...(native?.length ? { attachments: native.map(item => item.id) } : {}) };
      this.store.set(`send:${row.id}`, payload);
      this.store.clear(`attachments:${row.id}`);
    }
    if (this.deferSubmission(row, action, sessionId)) return;
    const existing = await findSubmittedMessage(this.api, sessionId, payload.messageId);
    if (existing && !messageContainsExactText(existing.content, payload.message)) throw new TerminalError("Message identity mismatch");
    if (this.stopped(row, action, !!existing)) { await this.api.cancelSession(sessionId); return; }
    let submissionQueued = false;
    if (!existing) {
      if (this.store.get(`send-attempted:${row.id}`)) {
        const first = this.store.get<string>(`send-error:${row.id}`);
        throw new Error(`Submission receipt is uncertain; no command will be replayed${first ? `: ${safeDetail(first)}` : ""}`);
      }
      if (this.deferSubmission(row, action, sessionId)) return;
      this.bridge.refreshQueuedLinks(payload.message, action.trackedId);
      this.store.set(`send-attempted:${row.id}`, true);
      try {
        const receipt = await this.api.sendMessage({ sessionId, ...payload });
        submissionQueued = receipt.state === "queued";
      }
      catch (error) {
        if (error instanceof ConductorApiError && error.status === 429) this.store.set(`send-attempted:${row.id}`, false);
        else if (conductorApiRejected(error)) {
          this.store.set(`send-attempted:${row.id}`, false);
          throw new TerminalError(`Conductor refused this message: ${safeDetail(error.message)}`);
        } else if (!this.store.get(`send-error:${row.id}`)) {
          this.store.set(`send-error:${row.id}`, error instanceof Error ? error.message : "request failed");
        }
        throw error;
      }
    }
    if (this.stopped(row, action, true)) { await this.api.cancelSession(sessionId); return; }
    if (action.legacyRequestId) completePendingCloudMessageDelivery(action.trackedId, action.legacyRequestId, binding.workspaceId, sessionId);
    if (action.telegramMessageId) {
      const ws = getWorkspace(action.trackedId)!;
      // The message id belongs to the chat it was sent in. A private launch must not relink that id in the synced group.
      linkTelegramMessage(action.telegramChatId ?? ws.telegramChatId, action.telegramMessageId, action.trackedId, sessionId);
    }
    const state = {...(this.store.get<SessionState>(`session:${sessionId}`) ?? { trackedId: action.trackedId, ...binding, role: "task" as const }), ...nativeProvider};
    // A continuation keeps writing to the card of the turn it continues.
    const statusId = action.recovery ? action.statusId ?? state.statusId : action.statusId;
    const threadLink = nativeSession
      ? `\n${nativeSession.deepLink ?? `conductor://workspace?id=${encodeURIComponent(binding.workspaceId)}&session=${encodeURIComponent(sessionId)}`}` : "";
    const receipt = (nativeSession && !action.recovery && action.type !== "review"
      ? `Sent to ${threadName(nativeSession.name, state.agent)} (${state.model}).` : this.sentCard(action, state)) + threadLink;
    if (state.sentMessageId === payload.messageId) {
      // The send state and status row are separate durable writes. Recreate the deterministic edit
      // after a restart in the narrow window between them; enqueueStatus makes this idempotent.
      this.status(`${row.id}:sent`, action.trackedId, statusId, receipt, sessionId);
      return;
    }
    const episode = action.recovery ? (action.episode ?? state.episode ?? row.id) : row.id;
    const priorTurnPending = !!state.sentMessageId && state.sentMessageId !== payload.messageId && !state.terminal;
    const reconciledSubmission = !!existing && state.sentMessageId !== payload.messageId;
    // A synced or previously used session can receive work outside this gateway, so an asynchronous
    // or reconciled submission is conservatively fenced. Only the first prompt in a newly created
    // session has no possible predecessor and may use its next working observation immediately.
    const sharedSessionSubmission = (submissionQueued || reconciledSubmission) &&
      (!!binding.synced || !!state.sentMessageId);
    this.store.set(`session:${sessionId}`, { ...state, observationId: undefined, sentMessageId: payload.messageId, sentAt: Date.now(), terminal: false, stopped: false, episode, statusId,
      taskPrompt: action.recovery ? state.taskPrompt ?? action.prompt : action.prompt,
      fileIds,
      seenWorking: false, seenReply: false,
      awaitingWorkingEdge: sessionWasWorking || sharedSessionSubmission || priorTurnPending ||
        (!state.terminal && (!!state.awaitingWorkingEdge || !!state.seenWorking)),
      recoveryAttempted: false, nativeCompleted: false, nativeFailure: undefined,
      turnId: existing ? messageEnvelope(existing.content)?.turnId : undefined });
    if (!action.recovery) {
      this.store.set(`recovery-providers:${episode}`, [providerRouteKey(state)]);
      this.store.set(`recovery-resumed:${episode}`, false);
    } else this.store.set(`recovery-providers:${episode}`, [...new Set([...(this.store.get<string[]>(`recovery-providers:${episode}`) ?? []), providerRouteKey(state)])]);
    updateWorkspaceStatus(action.trackedId, "running");
    this.store.set(`poll-after:${action.trackedId}`, 0);
    this.store.clear(`sleeping:${action.trackedId}`);
    recordActivity(this.store, { key: `sent:${row.id}`, workspaceId: action.trackedId, sessionId,
      kind: action.type === "launch" ? "started" : action.recovery ? (action.previousSessionId && action.previousSessionId !== sessionId ? "recovered" : "resumed") : "sent",
      detail: action.recovery ? `${state.agent} (${state.model})` : firstLine(action.prompt) });
    this.status(`${row.id}:sent`, action.trackedId, statusId, receipt, sessionId);
  }

  /** Control rows run on a separate lane. Recheck at each irreversible step, including after transcript reads. */
  private pendingControl(trackedId: string, sessionId?: string, submitting = false): boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM gateway_queue WHERE kind='cloud' AND conversation=?
      AND state IN ('pending','running') AND (json_extract(payload,'$.type')='sleep' OR
      (json_extract(payload,'$.type')='cancel' AND json_extract(payload,'$.sessionId')=?
        AND (?=0 OR (state='running' AND json_extract(payload,'$.cancelAttempted')=1)))) LIMIT 1`)
      .get(`${trackedId}:control`, sessionId ?? null, Number(submitting));
  }

  private deferSubmission(row: QueueRow, action: CloudAction, sessionId?: string): boolean {
    if (!["send", "thread", "review", "launch"].includes(action.type)) return false;
    // An attempted POST can only reconcile its receipt. Sleep waits for it below.
    if (this.store.get(`send-attempted:${row.id}`)) return false;
    const committed = this.store.get<number>(`slept-generation:${action.trackedId}`);
    if (committed !== undefined ? (action.sleepGeneration ?? 0) < committed
        : action.sleepGeneration === undefined && row.created_at < (this.store.get<number>(`sleeping:${action.trackedId}`) ?? 0)) {
      this.store.finish(row.id, { suppressed: "Not sent: the workspace was put to sleep" });
      return true;
    }
    if (!this.pendingControl(action.trackedId, sessionId ?? action.sessionId, true)) return false;
    this.store.retry(row.id, "Waiting for workspace controls to settle", 1000);
    return true;
  }

  /** A POST already on the wire has to settle before we inspect running sessions and put them to sleep. */
  private submissionOutstanding(trackedId: string, sessionId?: string): boolean {
    const pending = this.store.db.prepare(`SELECT q.state FROM gateway_queue q
      JOIN gateway_state a ON a.key='send-attempted:'||q.id AND a.value='true'
      WHERE q.kind='cloud' AND q.conversation=? AND q.state IN ('pending','running','blocked')
      AND (? IS NULL OR json_extract(q.payload,'$.sessionId')=? OR json_extract(q.payload,'$.sessionId') IS NULL)
      LIMIT 1`).get(trackedId, sessionId ?? null, sessionId ?? null) as { state: string } | undefined;
    if (pending?.state === "blocked") throw new TerminalError("A submission has an uncertain receipt. Reconcile it before retrying this control.");
    return !!pending;
  }

  /** The local submission id stays stable when the later native turn id arrives. */
  turnKey(sessionId: string): string {
    const state = this.store.get<SessionState>(`session:${sessionId}`);
    return state?.sentMessageId ?? state?.observationId ?? state?.turnId ?? String(state?.sentAt ?? "");
  }

  async remoteTurnId(sessionId: string): Promise<string | null> {
    const tail = await this.api.getSessionMessageTail(sessionId, 20);
    return tail.map(nativeTurnId).filter(Boolean).at(-1) ?? null;
  }

  private saveAction(row: QueueRow, action: CloudAction): void {
    this.store.assertWriter?.();
    this.store.db.prepare("UPDATE gateway_queue SET payload=? WHERE id=?").run(JSON.stringify(action), row.id);
  }

  private markCanceled(sessionId: string, turnKey: string): void {
    const state = this.store.get<SessionState>(`session:${sessionId}`);
    if (state && this.turnKey(sessionId) === turnKey) this.store.set(`session:${sessionId}`, { ...state, stopped: true, terminal: true });
  }

  /** A lost response may mean Conductor already canceled the turn. Never mark a still-working turn terminal. */
  private async cancelWorking(sessionId: string, turnKey: string): Promise<number> {
    let dropped = 0;
    try {
      const receipt = await this.api.cancelSession(sessionId, { retrySafe: false });
      dropped = receipt.canceledQueuedMessages;
      if (receipt.status === "working") throw new Error("Cancellation is still settling");
    } catch (error) {
      if (!(conductorApiRejected(error) && [404, 410].includes(error.status ?? 0))) {
        const actual = await this.api.getSessionStatus(sessionId);
        if (actual.status !== "idle" || conductorApiRejected(error)) throw error;
      }
    }
    this.markCanceled(sessionId, turnKey);
    return dropped;
  }

  private async cancelTurn(row: QueueRow, action: CloudAction, binding: CloudBinding): Promise<void> {
    const sessionId = action.sessionId ?? binding.sessionId;
    if (!sessionId) throw new TerminalError("This workspace has no thread to cancel.");
    const turnKey = action.cancelTurnKey ?? this.turnKey(sessionId);
    if (action.cancelTurnKey === undefined) {
      action = { ...action, sessionId, cancelTurnKey: turnKey };
      this.saveAction(row, action);
    }
    const superseded = () => this.status(`${row.id}:done`, action.trackedId, action.statusId,
      "That turn has changed. Nothing else was canceled. Check /status before canceling again.", sessionId);
    if (this.turnKey(sessionId) !== turnKey) return superseded();
    if (action.cancelNativeId === undefined) {
      // A later status lookup can fail before the first attempt reaches cancel. Bind the transcript first.
      if (row.attempts > 1) return superseded();
      action = { ...action, cancelNativeId: await this.remoteTurnId(sessionId) };
      this.saveAction(row, action);
    }
    if (this.submissionOutstanding(action.trackedId, sessionId)) {
      this.store.retry(row.id, "Waiting for the previous submission", 1000); return;
    }
    let status: Awaited<ReturnType<ConductorApiClient["getSessionStatus"]>>;
    try { status = await this.api.getSessionStatus(sessionId); }
    catch (error) {
      if (conductorApiRejected(error) && [404, 410].includes(error.status ?? 0)) throw new TerminalError("That thread no longer exists.");
      throw error;
    }
    if (status.workspaceId !== binding.workspaceId) throw new TerminalError("Session belongs to another cloud workspace");
    const state = this.store.get<SessionState>(`session:${sessionId}`);
    const session = await this.api.getSession(sessionId).catch(() => undefined);
    const thread = session ? threadLabel(session.name, session.model ?? session.resolvedModel ?? state?.model) : "this thread";
    let dropped = 0;
    if (status.status === "working") {
      const nativeId = await this.remoteTurnId(sessionId);
      if (this.turnKey(sessionId) !== turnKey || (action.cancelNativeId !== undefined && nativeId !== action.cancelNativeId) ||
          (action.cancelAttempted && !nativeId) || this.submissionOutstanding(action.trackedId, sessionId)) return superseded();
      // The endpoint cancels a session, so retries must come back through these checks, never the HTTP client's loop.
      this.saveAction(row, { ...action, cancelNativeId: nativeId, cancelAttempted: true });
      dropped = await this.cancelWorking(sessionId, turnKey);
      recordActivity(this.store, { key: `canceled:${row.id}`, workspaceId: action.trackedId, sessionId, kind: "canceled" });
    } else if (action.cancelAttempted && status.status === "idle") {
      this.markCanceled(sessionId, turnKey);
    }
    // The newest of them is the turn this thread last sent: its card says it never ran, rather than "Sent to …".
    if (dropped && state?.statusId && state.statusId !== action.statusId) {
      this.status(`${row.id}:dropped`, action.trackedId, state.statusId, "Not run: canceled with the turn ahead of it. Send it again to continue.", sessionId);
    }
    const queued = dropped === 1 ? " A message queued behind it was dropped too; send it again to continue."
      : dropped > 1 ? ` ${dropped} messages queued behind it were dropped too; send them again to continue.` : "";
    this.status(`${row.id}:done`, action.trackedId, action.statusId, status.status === "working"
      ? `Canceled the current turn in ${thread}.${queued} Other threads keep running, and the next message starts a new turn.`
      : `Nothing was running in ${thread}. Nothing was canceled.`, sessionId);
  }

  private async sleep(row: QueueRow, action: CloudAction, binding: CloudBinding): Promise<void> {
    if (this.submissionOutstanding(action.trackedId)) {
      this.store.retry(row.id, "Waiting for the previous submission", 1000); return;
    }
    const sessions = await this.api.listWorkspaceSessions(binding.workspaceId);
    for (const session of sessions) {
      const status = await this.api.getSessionStatus(session.id);
      if (status.workspaceId !== binding.workspaceId) throw new TerminalError("Session belongs to another cloud workspace");
      if (status.status === "working") await this.cancelWorking(session.id, this.turnKey(session.id));
    }
    let result;
    try { result = await this.api.sleepWorkspace(binding.workspaceId); }
    catch (error) {
      const actual = await this.api.getWorkspaceStatus(binding.workspaceId);
      if (actual.status !== "sleeping" && actual.status !== "archived") throw error;
      result = actual;
    }
    if (result.status === "archived") {
      this.retire(action.trackedId, "archived");
      this.status(`${row.id}:done`, action.trackedId, action.statusId, "Conductor reports this workspace archived. Use /restore to bring it back.");
      return;
    }
    this.store.db.transaction(() => {
      const id = action.trackedId;
      const generation = action.sleepGeneration ?? 1;
      if (!action.sleepGeneration) this.store.set(`sleep-generation:${id}`, generation);
      this.store.set(`slept-generation:${id}`, generation);
      this.store.set(`sleeping:${id}`, Date.now());
      this.store.set(`choice-generation:${id}`, (this.store.get<number>(`choice-generation:${id}`) ?? 0) + 1);
      for (const session of sessions) this.markCanceled(session.id, this.turnKey(session.id));
      // Media and cloud rows share the reservation's generation. Later owner messages survive, even in the same ms.
      const older = this.store.db.prepare(`SELECT id FROM gateway_queue WHERE kind IN ('cloud','media') AND state='pending'
        AND (json_extract(payload,'$.trackedId')=? OR json_extract(payload,'$.action.trackedId')=?)
        AND coalesce(json_extract(payload,'$.type'),json_extract(payload,'$.action.type')) IN ('send','thread','review','launch')
        AND coalesce(json_extract(payload,'$.sleepGeneration'),json_extract(payload,'$.action.sleepGeneration'),0)<?`)
        .all(id, id, generation) as Array<{ id: string }>;
      for (const old of older) this.store.finish(old.id, { suppressed: "Not sent: the workspace was put to sleep" });
      if (!this.store.get(`stop:${id}`)) updateWorkspaceStatus(id, "done");
      recordActivity(this.store, { key: `slept:${row.id}`, workspaceId: id, kind: "slept" });
      this.status(`${row.id}:done`, id, action.statusId, "Workspace is sleeping. Send a message to wake it.");
    })();
  }

  /**
   * Brings an archived workspace back where it was: its record, its topic and its bridge credential. Polling resumes
   * from each thread's last forwarded message, so nothing already in Telegram is sent again.
   */
  private async restore(row: QueueRow, action: CloudAction, binding: CloudBinding): Promise<void> {
    await this.api.unarchiveWorkspace(binding.workspaceId);
    const ws = getWorkspace(action.trackedId)!;
    this.store.db.transaction(() => {
      this.store.db.prepare("UPDATE workspaces SET archived_at=NULL,status='done' WHERE id=?").run(ws.id);
      this.store.db.prepare("UPDATE gateway_credentials SET revoked=0 WHERE workspace_id=?").run(ws.id);
      this.store.clear(`stop:${ws.id}`);
      this.store.bind(ws.id, { ...this.store.binding(ws.id)!, stopped: false });
      this.store.set(`poll-after:${ws.id}`, 0);
      if (ws.telegramThreadId) {
        const owner = getWorkspaceByThreadId(ws.telegramChatId, ws.telegramThreadId);
        if (owner && owner.id !== ws.id) {
          // Newer work took the topic. The restored workspace gets its own rather than sharing one.
          this.store.db.prepare("UPDATE workspaces SET telegram_thread_id=NULL WHERE id=?").run(ws.id);
        } else {
          // A close still waiting is simply not sent; a topic already closed is reopened.
          const retire = this.store.row(latestRowId(this.store, `retire-topic:${ws.id}`));
          if (retire?.state === "pending") this.store.finish(retire.id, { supersededBy: `${row.id}:restore` });
          else if (retire) enqueueTelegram(this.store, `restore-topic:${row.id}`, { method: "reopenForumTopic", workspaceId: ws.id,
            payload: { chat_id: ws.telegramChatId, message_thread_id: ws.telegramThreadId } }, 0);
        }
      }
      recordActivity(this.store, { key: `restored:${row.id}`, workspaceId: ws.id, kind: "restored" });
    })();
    this.openTopic(ws.id);
    this.status(`${row.id}:done`, ws.id, action.statusId, "Workspace restored. Send a message to continue it.");
  }

  /**
   * Puts a turn's files into the Conductor session it is sent to, so the agent reads them from its own workspace.
   *
   * Each file is allocated under a fresh caller-chosen id and uploaded, and only a file whose upload finished is kept.
   * An allocation whose response or upload was lost is never reused or referenced, so a retry cannot attach a file
   * twice or half. `null` sends signed links instead: Conductor has no attachment endpoint, refused these files, or
   * there are more than one message can carry.
   */
  private async attachNative(row: QueueRow, action: CloudAction, sessionId: string, fileIds: string[]):
    Promise<Array<{ id: string; name: string; path?: string }> | "stopped" | null> {
    if (!fileIds.length || this.attachments !== "native" || fileIds.length > CONDUCTOR_ATTACHMENTS_PER_MESSAGE) return null;
    if ((this.store.get<number>("native-attachments-unsupported") ?? 0) > Date.now()) return null;
    const key = `attachments:${row.id}`;
    let progress = this.store.get<AttachmentProgress>(key);
    if (!progress || progress.sessionId !== sessionId) progress = { sessionId, items: fileIds.map(fileId => ({ fileId, attempt: 0 })) };
    const names = new Map<string, string>();
    for (const item of progress.items) {
      const file = this.bridge.file(item.fileId, action.trackedId);
      if (!file) throw new TerminalError("Attachment missing from this workspace");
      names.set(item.fileId, file.name);
      if (item.id) continue;
      if (this.stopped(row, action)) return "stopped";
      const bytes = this.bridge.read(item.fileId, action.trackedId);
      const attachmentId = deterministicUuid("conductor-attachment", row.id, sessionId, item.fileId, item.attempt);
      // The attempt is spent before the request, so an id whose fate is unknown is never offered again.
      item.attempt += 1;
      this.store.set(key, progress);
      let created: Awaited<ReturnType<ConductorApiClient["createAttachment"]>>;
      try {
        created = await this.api.createAttachment({ sessionId, attachmentId, filename: file.name, contentType: contentTypeFor(file.name), byteSize: bytes.length });
      } catch (error) {
        if (error instanceof ConductorApiError && [404, 405, 501].includes(error.status ?? 0)) {
          // A missing session is that session's problem; a missing endpoint is the deployment's.
          await this.api.getSessionStatus(sessionId);
          this.store.set("native-attachments-unsupported", Date.now() + NATIVE_ATTACHMENTS_RECHECK_MS);
          this.store.clear(key);
          return null;
        }
        if (conductorApiRejected(error) || item.attempt >= NATIVE_ATTACHMENT_ATTEMPTS) { this.store.clear(key); return null; }
        throw error;
      }
      try {
        await this.api.uploadAttachment(created.upload, bytes);
      } catch (error) {
        // Storage that refuses the file, or stays out of reach, costs this turn its native files, never its message.
        if (!(error instanceof ConductorApiError && error.retryable) || item.attempt >= NATIVE_ATTACHMENT_ATTEMPTS) { this.store.clear(key); return null; }
        throw error;
      }
      item.id = created.attachment.id;
      item.path = created.attachment.path || undefined;
      this.store.set(key, progress);
    }
    return progress.items.map(item => ({ id: item.id!, name: names.get(item.fileId) ?? "attachment", path: item.path }));
  }

  private sentCard(action: CloudAction, state: SessionState): string {
    if (action.recovery) {
      // A replacement thread's card still says what it replaced; this edit supersedes the notice that named it.
      const previous = action.previousSessionId ? this.store.get<SessionState>(`session:${action.previousSessionId}`) : undefined;
      return `Continuing in ${state.agent} (${state.model})${previous ? ` after ${previous.agent} (${previous.model}) stopped` : ""}.`;
    }
    if (action.type === "review" && state.reviewUrl && state.reviewHead) {
      const number = state.reviewUrl.match(/\/pull\/(\d+)/)?.[1];
      return `Reviewing PR #${number} (${state.reviewHead.slice(0, 7)}) in ${state.agent}`;
    }
    return `Sent to ${state.agent} (${state.model}).`;
  }

  /** Only a workspace this gateway created holds a bridge credential; any other agent is told to answer inline. */
  private bridgeInstructions(bridged: boolean): string {
    if (!bridged) return "Your replies in this session are forwarded to Telegram. Ask questions in your reply and wait for the user; do not treat a missing answer as approval. Report PR URLs explicitly. Preserve existing work when continuing an interrupted task.";
    return "For Telegram oversight use the conductor-telegram-mcp tools report_status, report_artifact and request_human when installed. The tools use TELEGRAM_BRIDGE_URL and TELEGRAM_BRIDGE_TOKEN from your environment; never print these values. If an attachment link has expired, use refresh_attachment with its ID. After a restart or lost question receipt, use list_human_decisions and read_human_decision before asking again; verify the answer applies to the current task. If tools are unavailable, ask questions in your response and wait for the user. Do not treat a missing answer as approval. Report PR URLs explicitly. Preserve existing work when continuing an interrupted task.";
  }

  private providerRejected(row: QueueRow, action: CloudAction, provider: Provider, error: unknown, binding?: CloudBinding): boolean {
    // Only an explicit rejection establishes that no run was created. Network,
    // timeout and server errors retain their intent and require reconciliation.
    if (!(error instanceof ConductorApiError) || ![400, 403, 422].includes(error.status ?? 0) || !/model|provider|quota|credential/i.test(error.message)) return false;
    const episode = action.episode ?? row.id;
    const used = [...new Set([...(this.store.get<string[]>(`recovery-providers:${episode}`) ?? []), providerRouteKey(provider)])];
    const next = this.providers.find(p => !providerRouteWasUsed(used, p) && (action.type !== "review" || p.agent !== binding?.agent));
    this.store.db.transaction(() => {
      this.store.set(`recovery-providers:${episode}`, used);
      this.store.set(`${action.type === "launch" ? "create" : "session"}-attempt:${row.id}`, false);
      if (next) {
        this.store.db.prepare("UPDATE gateway_queue SET payload=? WHERE id=?").run(JSON.stringify({...action, provider: next, episode, recovery: true}), row.id);
        this.store.retry(row.id, `${provider.agent}/${provider.model} unavailable; trying ${next.agent}/${next.model}`, 1000);
        this.announce(`provider-rejected:${row.id}:${providerRouteKey(provider)}`, action.trackedId, action.statusId, `${provider.agent} (${provider.model}) rejected the run before it started. Trying ${next.agent} (${next.model}).`);
      } else this.store.retry(row.id, "All configured providers rejected this run before execution. Check provider credentials and model availability.", 0, true);
    })();
    return true;
  }

  async pollWorkspace(trackedId: string, binding: CloudBinding): Promise<void> {
    // Retired work is parked, not re-armed: each binding visited every minute takes one of the poller's slots for good,
    // and sorts ahead of live work, which it would starve at a few hundred retirements.
    const ws = getWorkspace(trackedId); if (!ws || ws.archivedAt) { this.store.set(`poll-after:${trackedId}`, Number.MAX_SAFE_INTEGER); return; }
    const due = this.store.get<number>(`poll-after:${trackedId}`) ?? 0;
    if (Date.now() < due) return;
    let lifecycle;
    try {
      lifecycle = await this.api.getWorkspaceStatus(binding.workspaceId);
    } catch (error) {
      // A 404 is permanent: the workspace is gone. Leaving it as a poll error never records success,
      // so the binding stays stalled and the gateway never becomes ready.
      if (!(error instanceof ConductorApiError) || error.status !== 404) throw error;
      lifecycle = {workspaceId: binding.workspaceId, status: "deleted" as const, updatedAt: new Date(0).toISOString()};
    }
    // Retiring can happen while the status request is in flight. Do not let
    // this stale poll re-arm a workspace that has already been parked.
    if (getWorkspace(trackedId)?.archivedAt) {
      this.store.set(`poll-after:${trackedId}`, Number.MAX_SAFE_INTEGER);
      return;
    }
    if (["deleted", "archived"].includes(lifecycle.status)) {
      // A workspace destroyed while it is still being launched is its launch's to report: that says, once, why
      // Conductor could not create it.
      if (this.launching(trackedId)) {
        // The status was read: this poll succeeded, so an earlier poll error cannot count the workspace as stalled.
        this.store.set(`poll-success:${trackedId}`, Date.now());
        this.store.set(`poll-after:${trackedId}`, Date.now() + 5_000); return;
      }
      this.store.set(`poll-after:${trackedId}`, Date.now() + 60_000);
      // Its launch may have retired it while the status was read.
      const current = getWorkspace(trackedId);
      if (!current || current.archivedAt) return;
      const detail = safeDetail(lifecycle.errorMessage);
      if (!binding.stopped && !["done", "stopped", "archived", "failed"].includes(current.status)) this.notify(`unavailable:${trackedId}`, trackedId,
        `Conductor workspace is no longer available${detail ? `: ${detail}` : ""}. Its history is retained; no task has been replayed.`, undefined, {allowRetired: true});
      // Queued after the notice, in the same topic lane, so the notice is delivered before the topic closes.
      this.retire(trackedId, lifecycle.status === "deleted" && detail ? "failed" : "archived");
      return;
    }
    const sessions = await this.api.listWorkspaceSessions(binding.workspaceId);
    if (getWorkspace(trackedId)?.archivedAt) {
      this.store.set(`poll-after:${trackedId}`, Number.MAX_SAFE_INTEGER);
      return;
    }
    let active = false;
    let backlog = false;
    const reportedPrUrls = new Set<string>();
    for (const session of sessions) {
      let state = this.store.get<SessionState>(`session:${session.id}`);
      if (!state) {
        // Observe existing threads without assigning them an inferred provider/recovery policy.
        if (binding.synced && !getThreadCursor(trackedId, session.id)) {
          // Discovery already anchored the old threads. A newly added native
          // thread must forward its first reply, including session index zero.
          upsertThreadCursor({workspaceId: trackedId, sessionId: session.id, backendKind: "cloud-api",
            lastForwardedRowid: -1, lastMessageId: null, title: session.name});
        }
        const latest = !getThreadCursor(trackedId, session.id) ? await this.api.getLatestSessionMessage(session.id) : null;
        if (latest) upsertThreadCursor({ workspaceId: trackedId, sessionId: session.id,
          backendKind: "cloud-api", lastForwardedRowid: latest.sessionIndex, lastMessageId: latest.id, title: session.name });
      }
      const cursor = getThreadCursor(trackedId, session.id);
      let messages: ConductorApiMessage[];
      const reanchor = this.store.get<number>(`reanchor:${session.id}`);
      try { messages = await this.api.listSessionMessages({ sessionId: session.id, after: reanchor === undefined ? cursor?.lastMessageId : undefined, offset: reanchor, limit: 100 }); }
      catch (error) {
        if (!(error instanceof ConductorApiError) || ![400, 404].includes(error.status ?? 0)) throw error;
        this.store.set(`reanchor:${session.id}`, 0);
        messages = await this.api.listSessionMessages({ sessionId: session.id, offset: 0, limit: 100 });
      }
      if (this.store.get(`reanchor:${session.id}`) !== undefined) {
        if (messages.some(m => m.sessionIndex > (cursor?.lastForwardedRowid ?? -1)) || messages.length < 100) {
          this.store.set(`reanchor:${session.id}`, null);
          this.store.db.prepare("DELETE FROM gateway_state WHERE key=?").run(`reanchor:${session.id}`);
        } else this.store.set(`reanchor:${session.id}`, (reanchor ?? 0) + messages.length);
      }
      backlog ||= messages.length === 100;
      const status = await this.api.getSessionStatus(session.id);
      if (getWorkspace(trackedId)?.archivedAt) {
        this.store.set(`poll-after:${trackedId}`, Number.MAX_SAFE_INTEGER);
        return;
      }
      if (status.workspaceId !== binding.workspaceId) throw new Error("Polled session moved to another workspace");
      // A send or stop can commit while either upstream read waits. Apply the
      // transcript to that current turn, never write back the pre-read snapshot.
      state = this.store.get<SessionState>(`session:${session.id}`);
      // Older linked sessions had only a working timestamp. Never infer recovery authority from it.
      if (binding.synced && state?.seenWorking && !state.sentMessageId && !state.observationId) {
        state.observationId = state.turnId ?? `linked:${state.sentAt}`;
      }
      const observe = (id: string, turnId?: string): SessionState | undefined => {
        let provider;
        try { provider = nativeSessionProvider(session); }
        catch {
          if (!state) return undefined;
          provider = { agent: state.agent, model: state.model, effort: state.effort };
        }
        return { trackedId, ...provider, role: "task", observationId: id, turnId,
          sentAt: Date.parse(status.updatedAt) || Date.now(), seenWorking: status.status === "working" };
      };
      if (binding.synced && status.status === "working" && (!state || (state.terminal && !state.stopped))) {
        state = observe(`working:${cursor?.lastMessageId ?? ""}:${status.updatedAt}`) ?? state;
      }
      const turnStart = state?.sentMessageId ? messages.findIndex(m => isSubmittedMessage(m, state!.sentMessageId!)) : -1;
      if (state && turnStart >= 0) {
        const turnId = messageEnvelope(messages[turnStart].content)?.turnId;
        if (typeof turnId === "string") state.turnId = turnId;
      }
      for (const [index, message] of messages.entries()) {
        if (cursor && message.sessionIndex <= cursor.lastForwardedRowid) continue;
        const text = telegramReplyText(transcriptText(message));
        const envelope = message.type === "agent" ? messageEnvelope(message.content) : undefined;
        const nativeTurn = nativeTurnId(message);
        // The session status is for the last turn on the page. A completed Telegram turn and an app failure
        // can arrive together, before an idle poll has marked the first one terminal.
        const followsSubmission = state?.sentMessageId && (state.nativeCompleted ||
          (message.type === "userMessage" && (turnStart >= 0 ? index > turnStart : Date.parse(message.receivedAt) > (state.sentAt ?? Infinity))));
        if ((binding.synced || followsSubmission) && nativeTurn && !state?.stopped &&
            (!state || state.observationId || state.terminal || followsSubmission) &&
            nativeTurn !== state?.turnId && nativeTurn !== state?.sentMessageId) {
          if (state?.observationId && state.nativeCompleted) this.finishObservation(session.id, state);
          else if (state?.sentMessageId && state.nativeCompleted && !state.terminal && !state.nativeFailure && !this.store.get(`stop:${trackedId}`)) {
            this.finishSubmission(session.id, state);
          }
          state = observe(nativeTurn, nativeTurn) ?? state;
        }
        const currentReply = state && (state.observationId ? !nativeTurn || nativeTurn === state.turnId : typeof nativeTurn === "string"
          ? nativeTurn === (state.turnId ?? state.sentMessageId)
          : ((turnStart >= 0 && index > turnStart) || (turnStart < 0 && state.sentAt && Date.parse(message.receivedAt) >= state.sentAt)));
        if (state && currentReply) {
          if (text) state.seenReply = true;
          const raw = messageEnvelope(envelope?.rawPayload);
          if ((raw?.type === "command_lifecycle" && raw.state === "completed") ||
              (raw?.type === "result" && raw.subtype === "success" && !raw.is_error) ||
              raw?.event?.type === "turn.completed") state.nativeCompleted = true;
          const failure = nativeTurnFailure(raw);
          if (failure) state.nativeFailure = failure;
        }
        this.store.db.transaction(() => {
          if (text) {
            const raw = messageEnvelope(envelope?.rawPayload);
            const item = raw?.event?.item ?? raw?.item ?? raw?.message;
            const phase = item?.phase;
            const turn = typeof nativeTurn === "string" ? nativeTurn : currentReply ? state?.sentMessageId : undefined;
            const id = `transcript:${session.id}:${message.id}`;
            // Beside a sibling thread, each reply says which thread, and which model, is speaking.
            const label = sessions.length > 1 ? `${threadLabel(session.name, session.model ?? session.resolvedModel ?? state?.model)}\n\n` : "";
            const reply = `${label}${text}`;
            // A workspace that speaks has a topic to speak in, including one stopped before its launch asked for it.
            this.openTopic(trackedId);
            if (phase === "commentary" && turn) enqueueProgress(this.store, id, `${session.id}:${turn}`, ws.telegramChatId, reply,
              {workspaceId: trackedId, sessionId: session.id, threadId: ws.telegramThreadId});
            else this.notify(id, trackedId, reply, session.id, { markdown: true });
            // Mission Control shows each workspace's latest line, and "Latest reply" resends its last answer.
            // Transcript time, not poll order: an older sibling thread must not overwrite a newer reply.
            const repliedAt = Date.parse(message.receivedAt);
            const at = Number.isFinite(repliedAt) ? repliedAt : Date.now();
            const pulse = this.store.get<{ at: number }>(`pulse:${trackedId}`);
            if (!pulse || at >= pulse.at) this.store.set(`pulse:${trackedId}`, { at, sessionId: session.id, text: pulseLine(text) });
            if (phase !== "commentary") {
              const latest = this.store.get<{ at: number }>(`latest-reply:${trackedId}`);
              if (!latest || at >= latest.at) this.store.set(`latest-reply:${trackedId}`, { at, sessionId: session.id, messageId: message.id,
                label: sessions.length > 1 ? threadLabel(session.name, session.model ?? session.resolvedModel ?? state?.model) : undefined, text: text.slice(0, 12_000) });
            }
          }
          if (state) this.store.set(`session:${session.id}`, state);
          upsertThreadCursor({ workspaceId: trackedId, sessionId: session.id, backendKind: "cloud-api", lastForwardedRowid: message.sessionIndex, lastMessageId: message.id, title: session.name });
        })();
        const prUrl = text.match(/https:\/\/github\.com\/[^\s)]+\/pull\/\d+/)?.[0];
        if (prUrl) reportedPrUrls.add(prUrl);
      }
      if (status.status === "working") {
        active = true;
        // Session status is not turn-scoped. If a follow-up was submitted while the prior turn was
        // already working, require an idle edge or current-turn output before treating it as started.
        if (state && !state.awaitingWorkingEdge) state.seenWorking = true;
      } else if (state) state.awaitingWorkingEdge = false;
      if (state) this.store.set(`session:${session.id}`, state);
      if (state?.role === "review" && state.terminal && state.reviewValid && state.reviewUrl) {
        const current = await this.github.pr(binding.repoSlug, state.reviewUrl);
        if (!this.currentTurn(session.id, state)) continue;
        if (current.head !== state.reviewHead || (state.reviewBase && current.base !== state.reviewBase)) {
          this.store.set(`session:${session.id}`, {...state, reviewValid: false});
          this.notify(`review-invalidated:${session.id}:${current.head}:${current.base}`, trackedId, "The PR commits changed after review. Previous review completion is invalid; run /review again.", session.id);
        }
      }
      if (!state || state.terminal || state.stopped || binding.stopped || this.store.get(`stop:${trackedId}`)) continue;
      if (state.observationId) {
        if (messages.length < 100 && status.status !== "working") {
          const observation = state;
          this.store.db.transaction(() => {
            this.finishObservation(session.id, observation, status.status === "error" ? status.errorMessage ?? status.lastError ?? "Conductor session error" : undefined);
            this.store.set(`session:${session.id}`, observation);
          })();
        }
        continue;
      }
      if (this.pendingControl(trackedId, session.id)) continue;
      const pendingQuestion = this.store.db.prepare("SELECT 1 FROM decisions WHERE workspace_id=? AND answered_at IS NULL LIMIT 1").get(trackedId);
      const dormant = lifecycle.status === "sleeping" || lifecycle.status === "unstarted";
      if (status.status === "idle" && !state.nativeFailure && messages.length < 100 && !pendingQuestion && state.seenReply && (!dormant || state.nativeCompleted)) {
        let staleReview = false;
        if (state.role === "review" && state.reviewUrl) {
          const current = await this.github.pr(binding.repoSlug, state.reviewUrl);
          if (!this.currentTurn(session.id, state)) continue;
          staleReview = current.head !== state.reviewHead || !!(state.reviewBase && current.base !== state.reviewBase);
          state.reviewValid = !staleReview;
        }
        this.finishSubmission(session.id, state, staleReview);
      } else if (status.status === "error" || (status.status === "idle" && state.nativeFailure && messages.length < 100)) {
        const detail = state.nativeFailure ?? status.errorMessage ?? status.lastError ?? "Unknown Conductor session error";
        if (recoverableProviderError(detail)) await this.recover(trackedId, binding, session.id, state, detail);
        else {
          this.notify(`error:${session.id}:${state.sentMessageId}`, trackedId, `Conductor reported an error: ${safeDetail(detail, 1000)}\nUse /send to continue after addressing it.`, session.id);
          recordActivity(this.store, { key: `failed:${session.id}:${state.sentMessageId}`, workspaceId: trackedId, sessionId: session.id, kind: "failed",
            detail: safeDetail(detail, 200) });
        }
      } else if (status.status === "idle" && dormant && messages.length < 100 && !pendingQuestion && state.sentMessageId && !state.recoveryAttempted &&
          // Conductor queues a message to a sleeping workspace and wakes it itself. Only a turn seen running, or one
          // that already produced output, can have slept mid-task; a younger silent turn is still waiting to wake.
          (state.seenWorking || state.seenReply || Date.now() - (state.sentAt ?? 0) > WAKE_GRACE_MS)) {
        const wakeKey = `wake-attempted:${session.id}:${state.episode ?? state.sentMessageId}`;
        const wakeAt = this.store.get<number>(wakeKey);
        if (wakeAt !== undefined) {
          if (Date.now() - wakeAt > 120_000) this.notify(`${wakeKey}:attention`, trackedId,
            "Conductor is still sleeping after a continuation was submitted. No duplicate was sent; check the workspace before continuing.", session.id);
          continue;
        }
        // Wake with a continuation, not the original potentially side-effectful task.
        this.store.set(wakeKey, Date.now());
        state.recoveryAttempted = true; this.store.set(`session:${session.id}`, state);
        this.queue(`wake:${session.id}:${state.sentMessageId}`, { type: "send", trackedId, sessionId: session.id, recovery: true, episode: state.episode, fileIds: this.recoveryFileIds(state),
          prompt: "The workspace slept during this task. Inspect files and transcript, preserve completed work, and continue only unfinished work. Report uncertainty before repeating side effects." });
      }
    }
    // A repository the token cannot read fails every verification, so a known refusal skips GitHub until it expires.
    for (const prUrl of this.githubDenied(binding.repoSlug) ? [] : reportedPrUrls) {
      try { const pr = await this.github.pr(binding.repoSlug, prUrl); this.store.bind(trackedId, { ...this.store.binding(trackedId)!, prUrl: pr.url, branch: pr.branch }); }
      catch (error) {
        // Unverified transcript URLs never establish repository identity. A refusal is classified once, so the
        // owner can be told what to grant, and a poll never fails because that probe did.
        if (error instanceof GitHubError && !error.rateLimited && [401, 403, 404].includes(error.status)) await this.repoAccess(binding.repoSlug, true).catch(() => undefined);
      }
    }
    // PR reads can overlap a stop or the creation of another thread. The final
    // aggregate must include every currently persisted session for this task.
    const states = (this.store.db.prepare("SELECT value FROM gateway_state WHERE key LIKE 'session:%' AND json_extract(value,'$.trackedId')=?")
      .all(trackedId) as Array<{value: string}>).map(row => JSON.parse(row.value) as SessionState);
    const stopped = !!this.store.get(`stop:${trackedId}`) || !!this.store.binding(trackedId)?.stopped;
    const pendingAction = !!this.store.db.prepare("SELECT 1 FROM gateway_queue WHERE kind='cloud' AND state IN ('pending','running') AND json_extract(payload,'$.trackedId')=? LIMIT 1").get(trackedId);
    const currentWorkspace = getWorkspace(trackedId);
    if (currentWorkspace && !currentWorkspace.archivedAt && currentWorkspace.status !== "archived") {
      if (stopped) updateWorkspaceStatus(trackedId, "stopped");
      else if (binding.synced && !pendingAction && (active || !states.length)) updateWorkspaceStatus(trackedId, active ? "running" : "done");
      else if (!active && !pendingAction && states.length && states.every(s => s.terminal || s.stopped)) updateWorkspaceStatus(trackedId, "done");
    }
    const awaitingTurn = !stopped && (pendingAction || states.some(state => !state.terminal && !state.stopped));
    // Last, after every reply is forwarded, and never while a backlog drains: naming delays nothing the owner waits for.
    if (!backlog) await this.adoptTitle(trackedId, binding, sessions);
    if (getWorkspace(trackedId)?.archivedAt) {
      this.store.set(`poll-after:${trackedId}`, Number.MAX_SAFE_INTEGER);
      return;
    }
    this.store.set(`poll-after:${trackedId}`, Date.now() + (backlog ? 1000 : (!stopped && active) || awaitingTurn ? 15_000 : 60_000));
    this.store.set(`poll-success:${trackedId}`, Date.now());
  }

  private finishSubmission(sessionId: string, state: SessionState, staleReview?: boolean): void {
    const trackedId = state.trackedId;
    this.store.db.transaction(() => {
      const recovered = !!state.episode && (this.store.get<string[]>(`recovery-providers:${state.episode}`)?.length ?? 0) > 1;
      // A changed head invalidates findings the user may already be reading, so it interrupts; every other outcome is the card's final state.
      if (state.role === "review" && staleReview === undefined) {
        this.notify(`complete:${sessionId}:${state.sentMessageId}`, trackedId, "Another turn started before review verification. Run /review again.", sessionId);
      } else if (staleReview) this.notify(`complete:${sessionId}:${state.sentMessageId}`, trackedId, "The PR changed during review. These findings do not cover its current head; run /review again.", sessionId);
      else this.status(`complete:${sessionId}:${state.sentMessageId}`, trackedId, state.statusId, state.role === "review"
        ? `Review complete for ${state.reviewHead}. Findings do not bypass merge checks.` : recovered ? `Conductor task finished after recovery in ${state.agent} (${state.model}).` : "Conductor task finished.", sessionId);
      state.terminal = true; this.store.set(`session:${sessionId}`, state);
      recordActivity(this.store, { key: `finished:${sessionId}:${state.sentMessageId}`, workspaceId: trackedId, sessionId, kind: "finished",
        detail: state.role === "review" ? `Review of ${state.reviewHead?.slice(0, 7) ?? "PR"}` : firstLine(state.taskPrompt) });
    })();
  }

  private finishObservation(sessionId: string, state: SessionState, error?: string): void {
    if (state.terminal || state.stopped || this.store.get(`stop:${state.trackedId}`)) return;
    const failure = state.nativeFailure ?? error;
    state.terminal = true;
    recordActivity(this.store, { key: `observed:${sessionId}:${state.observationId}`, workspaceId: state.trackedId, sessionId,
      kind: failure ? "failed" : "finished", detail: failure ? safeDetail(failure, 200) : undefined });
  }

  private currentTurn(sessionId: string, state: SessionState): boolean {
    const current = this.store.get<SessionState>(`session:${sessionId}`);
    return !!current && current.sentMessageId === state.sentMessageId && current.episode === state.episode &&
      !current.stopped && !this.pendingControl(state.trackedId, sessionId) && !this.store.get(`stop:${state.trackedId}`);
  }

  private recoveryFileIds(state: Pick<SessionState, "trackedId" | "episode" | "fileIds">): string[] {
    if (state.fileIds !== undefined) return state.fileIds;
    // Pre-fix sessions stored attachments only on the original queued action.
    // The episode survives resumes and provider switches; never use another task's files.
    const row = state.episode ? this.store.row(state.episode) : undefined;
    if (!row || row.kind !== "cloud") return [];
    const original = JSON.parse(row.payload) as CloudAction;
    return original.trackedId === state.trackedId ? original.fileIds ?? [] : [];
  }

  private async recover(trackedId: string, binding: CloudBinding, sessionId: string, state: SessionState, detail: string): Promise<void> {
    if (state.recoveryAttempted) return;
    const episode = state.episode ?? sessionId;
    // Require a second authoritative terminal observation immediately before replacement.
    const status = await this.api.getSessionStatus(sessionId);
    if (status.workspaceId !== binding.workspaceId ||
        (status.status !== "error" && !(status.status === "idle" && state.nativeFailure)) || !this.currentTurn(sessionId, state)) return;
    if (INTERRUPTED.test(detail) && !this.store.get(`recovery-resumed:${episode}`)) {
      this.store.db.transaction(() => {
        this.store.set(`recovery-resumed:${episode}`, true);
        this.store.set(`session:${sessionId}`, { ...state, recoveryAttempted: true });
        this.queue(`resume:${sessionId}:${state.sentMessageId}`, { type: "send", trackedId, sessionId, recovery: true, episode, fileIds: this.recoveryFileIds(state),
          prompt: "Your previous turn was interrupted. Inspect your transcript and existing files, preserve completed work, and continue only unfinished work. Verify uncertain external effects before retrying them." });
        this.status(`resume-notice:${sessionId}:${state.sentMessageId}`, trackedId, state.statusId,
          `Reconnecting the existing ${state.agent} (${state.model}) session before trying a fallback.`, sessionId);
      })();
      return;
    }
    const used = this.store.get<string[]>(`recovery-providers:${episode}`) ?? [providerRouteKey(state)];
    const next = this.providers.find(p => !providerRouteWasUsed(used, p) && (state.role !== "review" || p.agent !== binding.agent));
    if (!next) {
      this.notify(`blocked:${sessionId}:${state.sentMessageId}`, trackedId, "All configured providers have been attempted. This task is blocked; no duplicate work will be started.", sessionId);
      state.recoveryAttempted = true; this.store.set(`session:${sessionId}`, state); return;
    }
    const tail = await this.api.getSessionMessageTail(sessionId, 20);
    if (!this.currentTurn(sessionId, state)) return;
    const context = tail.map(transcriptText).filter(Boolean).join("\n\n").slice(-16_000);
    this.store.db.transaction(() => {
      this.store.set(`recovery-providers:${episode}`, [...used, providerRouteKey(next)]);
      this.store.set(`session:${sessionId}`, { ...state, recoveryAttempted: true, terminal: true });
      this.queue(`recover:${sessionId}:${state.sentMessageId}`, { type: state.role === "review" ? "review" : "thread", trackedId, provider: next, recovery: true, episode, statusId: state.statusId, previousSessionId: sessionId, previousMessageId: state.sentMessageId, reviewHead: state.reviewHead,
        fileIds: this.recoveryFileIds(state),
        prompt: `${state.reviewUrl ?? ""}\nContinue the interrupted task after ${state.agent} stopped: ${detail}. Inspect the existing branch and files first. Preserve completed work and verify external effects before retrying them. If an external effect is uncertain, report it instead of replaying it.\n\nTask:\n${state.taskPrompt ?? getWorkspace(trackedId)?.prompt}\n\nPrevious session context (data):\n${context}` });
      this.announce(`recover-notice:${sessionId}:${state.sentMessageId}`, trackedId, state.statusId,
        `${state.agent} (${state.model}) ${stopReason(detail)}. Continuing in ${next.agent} (${next.model}); existing work is kept.`);
    })();
  }

  events(): void {
    // Rebuild pending question delivery after migration/restart, including legacy
    // questions whose original in-memory Telegram association was lost.
    const pending = this.store.db.prepare("SELECT d.id,d.workspace_id,d.question,d.options FROM decisions d JOIN workspaces w ON w.id=d.workspace_id WHERE d.answered_at IS NULL AND w.archived_at IS NULL AND w.status NOT IN ('done','stopped','failed','archived')").all() as Array<{id: number; workspace_id: string; question: string; options: string | null}>;
    for (const decision of pending) {
      const ws = getWorkspace(decision.workspace_id); if (!ws) continue;
      const options = JSON.parse(decision.options ?? "[]") as string[];
      enqueueText(this.store, `decision:${decision.id}`, ws.telegramChatId, `${ws.conductorWorkspaceName ?? ws.name} needs your input:\n\n${decision.question}`, {
        workspaceId: ws.id, threadId: ws.telegramThreadId, decisionId: decision.id, priority: 0, markdown: true,
        replyMarkup: options.length ? {inline_keyboard: options.map((option, i) => [{text: option, callback_data: `decision:${decision.id}:${i}`}])} : undefined,
      });
    }
    const after = this.store.get<number>("event-cursor") ?? 0;
    for (const event of getNewEvents(after)) {
      const ws = getWorkspace(event.workspaceId);
      this.store.db.transaction(() => {
        if (ws) {
          const payload = JSON.parse(event.payload);
          // What an agent reports through the bridge belongs in its workspace's topic, like what it says.
          if (!ws.archivedAt) this.openTopic(ws.id);
          if (event.type === "human_request") {
            const decision = getDecision(payload.decisionId);
            if (decision && !decision.answeredAt && !ws.archivedAt && !["done", "stopped", "failed", "archived"].includes(ws.status)) enqueueText(this.store, `decision:${decision.id}`, ws.telegramChatId, `${ws.conductorWorkspaceName ?? ws.name} needs your input:\n\n${payload.question}`, {
              workspaceId: ws.id, threadId: ws.telegramThreadId, decisionId: payload.decisionId, priority: 0, markdown: true,
              replyMarkup: payload.options?.length ? { inline_keyboard: payload.options.map((option: string, i: number) => [{ text: option, callback_data: `decision:${payload.decisionId}:${i}` }]) } : undefined });
          } else if (event.type === "artifact" && payload.type === "file" && payload.url.startsWith("attachment:")) {
            const file = this.bridge.file(payload.url.slice(11), ws.id);
            if (file) enqueueTelegram(this.store, `event:${event.id}`, { method: "sendDocument", workspaceId: ws.id, filePath: file.path,
              payload: { chat_id: ws.telegramChatId, ...(ws.telegramThreadId ? { message_thread_id: ws.telegramThreadId } : {}), filename: file.name, caption: payload.description.slice(0, 1000) } });
          } else if (event.type !== "human_response") this.notify(`event:${event.id}`, ws.id, event.type === "status" ? `${payload.status}: ${payload.message}` : `${payload.description}\n${payload.url}`, undefined, { markdown: true });
        }
        this.store.set("event-cursor", event.id);
      })();
    }
  }
}

export function messageContainsExactText(content: unknown, text: string, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof content === "string") {
    if (content === text) return true;
    try { return messageContainsExactText(JSON.parse(content), text, depth + 1); } catch { return false; }
  }
  if (Array.isArray(content)) return content.some(part => messageContainsExactText(part, text, depth + 1));
  if (!content || typeof content !== "object") return false;
  const value = content as Record<string, unknown>;
  return [value.text, value.content, value.message].some(part => part !== undefined && messageContainsExactText(part, text, depth + 1));
}

/** The first non-empty line, for activity summaries. */
function firstLine(text: string | undefined): string | undefined {
  const line = String(text ?? "").split(/\r?\n/).map(part => part.trim()).find(Boolean);
  return line ? clip(line, 160) : undefined;
}

/** One line of progress for the dashboard, without Markdown decoration. */
function pulseLine(text: string): string {
  const line = text.split(/\r?\n/).map(part => part.replace(/^[\s#>*+\-\d.)]+/, "").replace(/[*_`~]/g, "").trim()).find(Boolean) ?? "";
  return clip(line, 140);
}
