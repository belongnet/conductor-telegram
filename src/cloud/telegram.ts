import type { GatewayStore, QueueRow } from "./store.js";
import { linkTelegramMessage, updateWorkspaceThreadId, getWorkspace, getWorkspaceByThreadId } from "../store/queries.js";
import type { Workspace } from "../types/index.js";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { escHtml, markdownToTelegramChunks, telegramReplyText } from "../bot/format.js";
import {ConductorApiError} from "../integrations/conductor-api.js";
import { clip } from "./names.js";

export type TelegramCall = (method: string, payload: Record<string, any>) => Promise<any>;
export interface TelegramJob {
  method: string;
  payload: Record<string, any>;
  workspaceId?: string;
  sessionId?: string;
  decisionId?: number;
  filePath?: string;
  /** Queue row id of the delivered message this edit targets; resolved at delivery time. */
  statusOf?: string;
  /** A replacement message becomes the durable target for later edits to this anchor. */
  replacementOf?: string;
  /** The work this message is about when it is not sent to that work's topic. A reply to it is still about that work. */
  about?: string;
  /** A retirement notice was queued before the workspace became terminal and may finish delivery afterward. */
  allowRetired?: boolean;
  /**
   * A newer Telegram feature this job needs. When Telegram says it has no such method, that is remembered and every
   * later job of the feature goes straight to its fallback, so an older or unusual client never costs a retry each.
   */
  feature?: TelegramFeature;
  /** What is sent instead when Telegram refuses this job: a rich message as HTML text, a widget as its card. */
  fallback?: TelegramJob;
  /** A temporary message, such as a progress draft, is dropped rather than delivered late. */
  expiresAt?: number;
  /** A progress draft's turn and words: if Telegram refuses the draft, the update goes out as the turn's progress message. */
  progress?: { turnKey: string; text: string };
  /**
   * The first part of the long reply this part belongs to. Every part is queued with the reply, right behind it, so a
   * fallback keeps them in order; a part is not sent when the reply went out whole as one rich message.
   */
  partOf?: string;
  /**
   * A refresh nobody asked for, such as a live dashboard's. When its card is gone it is dropped rather than posted
   * again as a new message, and the card is marked so nothing refreshes it again.
   */
  live?: boolean;
}
/** Telegram's word that the message an edit targets no longer exists, or can never change again. */
const MESSAGE_GONE = /message to edit not found|message can't be edited|MESSAGE_ID_INVALID|message not found|message to be edited not found/i;
export type TelegramFeature = "rich" | "widget" | "draft";
/** Telegram's own word that a method does not exist here. Any other refusal is about this one message. */
const MISSING_METHOD = /^(?:Not Found|method not found|unknown method)|METHOD_INVALID|not implemented/i;
const FEATURE_RECHECK_MS = 6 * 3600_000;

/** Whether Telegram has said it cannot take this feature, recently enough to skip asking again. */
export function telegramFeatureAvailable(store: GatewayStore, feature: TelegramFeature, now = Date.now()): boolean {
  // The operator can switch a feature off; Telegram can say it has no such method.
  if (store.get<boolean>(`telegram-disabled:${feature}`)) return false;
  return (store.get<number>(`telegram-unsupported:${feature}`) ?? 0) <= now;
}
/** An edit waits this long for its acknowledgement before it is delivered as a message instead. */
const STATUS_ANCHOR_WAIT_MS = 300_000;
/** A card edit is silent. A failure that lands later than this may arrive after the owner stopped watching the card. */
export const ATTENTION_AFTER_MS = 15_000;

/** Retrying cannot change this outcome, so the row blocks at once and the owner reads why. */
export class TerminalError extends Error {
  constructor(message: string) { super(message); this.name = "TerminalError"; }
}

/** Conductor relays raw git and provider output, which can carry credentialed remotes or tokens. */
export function safeDetail(text: unknown, max = 300): string {
  const cleaned = String(text ?? "")
    .replace(/\/\/[^/\s@]+@/g, "//")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,})\b/g, "[redacted]")
    .replace(/bot\d+:[\w-]+/g, "bot[redacted]")
    .replace(/\s+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

export function telegramFailure(error: unknown): { delayMs: number; permanent: boolean; unchanged: boolean; conflict: boolean; description: string } {
  const e = error as any;
  const response = e?.response ?? e;
  const description = String(response?.description ?? e?.message ?? "Telegram request failed");
  const code = response?.error_code;
  const seconds = Number(response?.parameters?.retry_after);
  return {
    delayMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 + 250 : 5000,
    permanent: code === 400 || code === 401 || code === 403,
    unchanged: /TOPIC_NOT_MODIFIED|message is not modified|topic.*already (?:closed|open)/i.test(description),
    conflict: code === 409,
    description: description.replace(/bot\d+:[\w-]+/g, "bot[redacted]"),
  };
}

export function enqueueTelegram(store: GatewayStore, id: string, job: TelegramJob, priority = 10): void {
  const p = job.payload;
  const topicOperation = /ForumTopic/.test(job.method);
  const conversation = `${p.chat_id}:${p.message_thread_id ?? 0}${topicOperation ? ":topics" : priority === 0 ? ":control" : ""}`;
  if (job.method === "editForumTopic" && !store.row(id)) {
    store.assertWriter?.();
    // Every edit of a topic waits in that topic's own lane, so the lane alone holds each edit this one replaces.
    const edits = store.db.prepare("SELECT id,payload FROM gateway_queue WHERE conversation=? AND kind='telegram' AND state='pending'").all(conversation) as Array<{id: string; payload: string}>;
    for (const edit of edits) {
      const prior = JSON.parse(edit.payload) as TelegramJob;
      if (prior.method === job.method && prior.payload.chat_id === p.chat_id && prior.payload.message_thread_id === p.message_thread_id) store.finish(edit.id, { supersededBy: id });
    }
  }
  store.enqueue("telegram", conversation, job, id, priority);
}

/**
 * The queue row for the next run of a topic operation that can happen again, such as opening a restored workspace's
 * topic or closing it on a second archive. A finished row is history, so the next run takes the next row; a row not
 * yet finished is the same run, so asking again adds nothing.
 */
export function nextRowId(store: GatewayStore, base: string): string {
  const generation = store.get<number>(`generation:${base}`) ?? 0;
  const current = generation ? `${base}:${generation}` : base;
  if (store.row(current)?.state !== "done") return current;
  store.set(`generation:${base}`, generation + 1);
  return `${base}:${generation + 1}`;
}

/** The latest row of a topic operation that can happen again. */
export function latestRowId(store: GatewayStore, base: string): string {
  const generation = store.get<number>(`generation:${base}`) ?? 0;
  return generation ? `${base}:${generation}` : base;
}

/** A forum workspace whose own topic is still being opened has no thread id yet, and neither does General. */
export function topicOpening(store: GatewayStore, workspaceId: string, threadId: number | null | undefined): boolean {
  return !!store.get(`topic-required:${workspaceId}`) && !threadId;
}

/**
 * Whether a turn's status card can be seen from its workspace's topic: delivered there rather than wherever the owner
 * wrote, and recent enough not to have scrolled out of view.
 */
export function statusCardSeen(store: GatewayStore, anchor: QueueRow, ws: Workspace, now = Date.now()): boolean {
  const card = JSON.parse(anchor.payload) as TelegramJob;
  const inTopic = card.workspaceId === ws.id || (!topicOpening(store, ws.id, ws.telegramThreadId) &&
    String(card.payload.chat_id) === ws.telegramChatId && (card.payload.message_thread_id ?? null) === (ws.telegramThreadId ?? null));
  return inTopic && now - anchor.created_at <= ATTENTION_AFTER_MS;
}

const RICH_TEXT_LIMIT = 30_000;

/**
 * An agent's answer as one rich message where Telegram can draw it, with the usual HTML parts as its fallback. Tables,
 * task lists and code blocks then read as written instead of being flattened.
 */
export function richReplyJob(store: GatewayStore, chatId: string, markdown: string, parts: TelegramJob[]): TelegramJob | undefined {
  if (!parts.length || markdown.length > RICH_TEXT_LIMIT || !telegramFeatureAvailable(store, "rich")) return undefined;
  const [first, ...rest] = parts;
  const { text: _text, parse_mode: _mode, link_preview_options: _preview, reply_markup: _markup, ...payload } = first.payload;
  const lastMarkup = (rest.length ? rest[rest.length - 1] : first).payload.reply_markup;
  return {
    ...first,
    method: "sendRichMessage",
    feature: "rich",
    payload: { ...payload, chat_id: chatId, rich_message: { markdown }, ...(lastMarkup ? { reply_markup: lastMarkup } : {}) },
    fallback: first,
  };
}

/** Agent Markdown is rendered before splitting; control messages stay literal. */
export function enqueueText(store: GatewayStore, id: string, chatId: string, text: string,
  options: { threadId?: number | null; workspaceId?: string; sessionId?: string; decisionId?: number; replyMarkup?: unknown; priority?: number; markdown?: boolean; silent?: boolean; about?: string; allowRetired?: boolean; rich?: boolean } = {}): void {
  const chunks: string[] = [];
  if (options.markdown) {
    text = telegramReplyText(text);
    if (!text) return;
    chunks.push(...markdownToTelegramChunks(text));
  } else {
    let current = "";
    for (const character of text || "(empty message)") {
      const escaped = escHtml(character);
      if (current.length + escaped.length > 3900) { chunks.push(current); current = ""; }
      current += escaped;
    }
    if (current) chunks.push(current);
  }
  const parts: TelegramJob[] = chunks.map((chunk, i) => ({
    method: "sendMessage",
    payload: { chat_id: chatId, text: chunk, parse_mode: "HTML", link_preview_options: {is_disabled: true},
      ...(options.threadId ? { message_thread_id: options.threadId } : {}),
      ...(options.silent ? { disable_notification: true } : {}),
      ...(i === chunks.length - 1 && options.replyMarkup ? { reply_markup: options.replyMarkup } : {}) },
    workspaceId: options.workspaceId, sessionId: options.sessionId, decisionId: options.decisionId, about: options.about, allowRetired: options.allowRetired,
  }));
  // Rich replies are switched on by the runtime, so a gateway that has not opted in sends exactly what it always did.
  const rich = options.markdown && options.rich !== false && store.get<boolean>("telegram-rich-replies") ? richReplyJob(store, chatId, text, parts) : undefined;
  // A rich reply's other parts wait right behind it under the ids plain delivery uses, so a fallback keeps every part in
  // order and in one piece, and queueing the same reply again, rich or not, adds nothing.
  parts.forEach((job, i) => enqueueTelegram(store, `${id}:${i}`, i === 0 ? rich ?? job : rich ? { ...job, partOf: `${id}:0` } : job, options.priority));
}

/**
 * A turn has one status card: its acknowledgement, edited in place. The edit is queued in the
 * acknowledgement's own delivery lane, so the per-lane FIFO delivers the card before any edit of
 * it, across pacing retries and restarts alike. A newer state replaces an undelivered older one.
 */
export function enqueueStatus(store: GatewayStore, id: string,
  input: { anchorId: string; chatId: string; workspaceId?: string; sessionId?: string; text: string; replyMarkup?: unknown; about?: string }): void {
  enqueueEdit(store, id, {...input, text: escHtml(input.text)}, 0);
}

/** Only renderer-produced HTML reaches this internal helper. */
function enqueueEdit(store: GatewayStore, id: string,
  input: { anchorId: string; chatId: string; workspaceId?: string; sessionId?: string; text: string; replyMarkup?: unknown; about?: string }, priority: number): void {
  store.db.transaction(() => {
    if (store.row(id)) return;
    store.assertWriter?.();
    const anchor = store.row(input.anchorId);
    const chatId = anchor ? (JSON.parse(anchor.payload) as TelegramJob).payload.chat_id ?? input.chatId : input.chatId;
    const pending = store.db.prepare("SELECT id FROM gateway_queue WHERE kind='telegram' AND state='pending' AND json_extract(payload,'$.statusOf')=?")
      .all(input.anchorId) as Array<{ id: string }>;
    for (const prior of pending) store.finish(prior.id, { supersededBy: id });
    const job: TelegramJob = { method: "editMessageText", statusOf: input.anchorId, workspaceId: input.workspaceId, sessionId: input.sessionId, about: input.about,
      payload: { chat_id: chatId, text: input.text, parse_mode: "HTML", link_preview_options: {is_disabled: true},
        ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {}) } };
    store.enqueue("telegram", anchor?.conversation ?? `${chatId}:0:control`, job, id, priority);
  })();
}

/** A draft lives about 30 seconds in Telegram; one older than this is not worth showing. */
const DRAFT_TTL_MS = 20_000;

/**
 * Progress in a private chat is a temporary draft: Telegram shows it for about 30 seconds, then it is gone, and the
 * final answer arrives as a message of its own. Nothing pretends to stream: each draft is one real progress update.
 */
function enqueueDraft(store: GatewayStore, id: string, turnKey: string, chatId: string, text: string,
  options: {workspaceId: string; sessionId: string; threadId?: number | null}): void {
  const draftId = (parseInt(createHash("sha256").update(turnKey).digest("hex").slice(0, 8), 16) % 2_147_483_646) + 1;
  const conversation = `${chatId}:${options.threadId ?? 0}`;
  store.db.transaction(() => {
    if (store.row(id)) return;
    // Only the newest update of a turn matters; an older one still waiting is dropped.
    const waiting = store.db.prepare("SELECT id FROM gateway_queue WHERE kind='telegram' AND state='pending' AND json_extract(payload,'$.method')='sendRichMessageDraft' AND json_extract(payload,'$.payload.draft_id')=?")
      .all(draftId) as Array<{id: string}>;
    for (const prior of waiting) store.finish(prior.id, { supersededBy: id });
    store.enqueue("telegram", conversation, {
      method: "sendRichMessageDraft", feature: "draft", expiresAt: Date.now() + DRAFT_TTL_MS,
      payload: { chat_id: Number(chatId), draft_id: draftId, rich_message: { markdown: text },
        ...(options.threadId ? { message_thread_id: options.threadId } : {}) },
      workspaceId: options.workspaceId, sessionId: options.sessionId, progress: { turnKey, text },
    } satisfies TelegramJob, id, 10);
  })();
}

/** One quiet progress bubble per short turn update, with paced, coalesced edits and durable receipts. */
export function enqueueProgress(store: GatewayStore, id: string, turnKey: string, chatId: string, text: string,
  options: {workspaceId: string; sessionId: string; threadId?: number | null}): void {
  text = telegramReplyText(text);
  if (!text) return;
  const chunks = markdownToTelegramChunks(text);
  // A short update in a private chat is a draft, unless this turn already fell back to a progress message, which then
  // keeps the rest of the turn. Long progress reports remain complete, as messages.
  if (chunks.length === 1 && /^[1-9]\d*$/.test(chatId) && store.get<boolean>("telegram-progress-drafts") && telegramFeatureAvailable(store, "draft")
    && telegramFeatureAvailable(store, "rich") && !store.get(`telegram-progress:${turnKey}`)) {
    enqueueDraft(store, `${id}:draft`, turnKey, chatId, text, options);
    return;
  }
  progressMessage(store, id, turnKey, chatId, text, chunks, options);
}

/** The turn's quiet progress message, edited as the turn moves on; a long report is sent whole, as messages. */
function progressMessage(store: GatewayStore, id: string, turnKey: string, chatId: string, text: string, chunks: string[],
  options: {workspaceId: string; sessionId: string; threadId?: number | null}): void {
  if (chunks.length !== 1) { enqueueText(store, id, chatId, text, {...options, markdown: true, silent: true, rich: false}); return; }
  store.db.transaction(() => {
    const key = `telegram-progress:${turnKey}`;
    const prior = store.get<{anchorId: string; text: string}>(key);
    if (prior?.text === chunks[0]) return;
    if (!prior) {
      enqueueText(store, id, chatId, text, {...options, markdown: true, silent: true, rich: false});
      store.set(key, {anchorId: `${id}:0`, text: chunks[0], updatedAt: Date.now()});
    } else {
      enqueueEdit(store, `${id}:edit`, {...options, chatId, anchorId: prior.anchorId, text: chunks[0]}, 10);
      store.set(key, {...prior, text: chunks[0], updatedAt: Date.now()});
    }
  })();
}

/** A card that cannot be edited still reports its state: the same text as a silent message, routed like any other. */
function asMessage(job: TelegramJob): TelegramJob {
  const payload: Record<string, any> = { ...job.payload, disable_notification: true };
  delete payload.message_id;
  const message: TelegramJob = { ...job, method: "sendMessage", payload, replacementOf: job.statusOf };
  delete message.statusOf;
  return message;
}

/** Single paced sender; receipts and routing links commit in the same SQLite transaction. */
export class TelegramDelivery {
  constructor(private readonly store: GatewayStore, private readonly call: TelegramCall) {}

  async tick(now = Date.now()): Promise<void> {
    if ((this.store.get<number>("telegram-not-before") ?? 0) > now) return;
    const row = this.store.claim(["telegram"], 1, now)[0];
    if (!row) { this.store.set("delivery-last-success", now); return; }
    const job = JSON.parse(row.payload) as TelegramJob;
    if (job.expiresAt && now > job.expiresAt) { this.store.finish(row.id, { suppressed: "Expired before delivery" }); return; }
    if (job.partOf) {
      const head = this.store.row(job.partOf);
      if (head?.state === "done" && (JSON.parse(head.payload) as TelegramJob).method === "sendRichMessage") {
        this.store.finish(row.id, { suppressed: "Sent in the rich message" }); return;
      }
    }
    if (job.feature && !telegramFeatureAvailable(this.store, job.feature, now)) { this.unsupported(row, job, `Telegram ${job.feature} unavailable`); return; }
    const chatKey = `telegram-chat-after:${job.payload.chat_id}`;
    const wait = (this.store.get<number>(chatKey) ?? 0) - now;
    if (wait > 0) { this.store.retry(row.id, "paced", wait); return; }
    if (job.statusOf) {
      const anchor = this.store.row(job.statusOf);
      const receipt = this.store.get<{message_id: number}>(`telegram-replacement:${job.statusOf}`) ??
        (anchor?.state === "done" && anchor.result ? JSON.parse(anchor.result) : undefined);
      if (receipt?.message_id) job.payload.message_id = receipt.message_id;
      else if (anchor && ["pending", "running"].includes(anchor.state) && now - row.created_at < STATUS_ANCHOR_WAIT_MS) {
        this.store.retry(row.id, "Waiting for the acknowledgement", 1000); return;
      } else if (job.live) { this.store.finish(row.id, { suppressed: "The card was never delivered" }); return; }
      else { this.fallback(row, job, "The acknowledgement was not delivered"); return; }
    }
    try {
      if (job.workspaceId && job.payload.message_thread_id !== undefined) {
        const owner = getWorkspaceByThreadId(String(job.payload.chat_id), Number(job.payload.message_thread_id));
        if (owner && owner.id !== job.workspaceId) {
          this.store.finish(row.id, { suppressed: "Topic was adopted by newer work" }); return;
        }
        if (getWorkspace(job.workspaceId)?.archivedAt && job.method !== "closeForumTopic" && !(job.allowRetired && job.method === "sendMessage")) {
          this.store.finish(row.id, { suppressed: "Workspace retired before topic operation" }); return;
        }
      }
      const payload = { ...job.payload };
      if (job.workspaceId && job.method !== "editMessageText" && !/ForumTopic/.test(job.method)) {
        const workspace = getWorkspace(job.workspaceId);
        if (job.decisionId && (workspace?.archivedAt || ["done", "stopped", "failed", "archived"].includes(workspace?.status ?? ""))) {
          this.store.finish(row.id, {suppressed: "Question belongs to terminal work; retained in decision history"}); return;
        }
        // A workspace-targeted message cannot safely fall back to General after the workspace is retired or missing.
        // Owner replies use `about` instead, so they can still fall back when their closed topic refuses delivery.
        if (!workspace || (workspace.archivedAt && !job.allowRetired)) { this.store.finish(row.id, {suppressed: "Workspace retired before delivery"}); return; }
        if (topicOpening(this.store, job.workspaceId, workspace?.telegramThreadId)) {
          this.store.retry(row.id, "Waiting for workspace topic", 1000); return;
        }
        // A retirement notice may have been queued before this workspace got
        // a topic. Do not retarget that stale notice into a topic adopted by
        // newer work; it remains a General message instead.
        if (workspace?.telegramThreadId && !(job.allowRetired && workspace.archivedAt && job.payload.message_thread_id === undefined)) {
          payload.message_thread_id = workspace.telegramThreadId;
          const owner = getWorkspaceByThreadId(String(payload.chat_id), Number(payload.message_thread_id));
          if (owner && owner.id !== job.workspaceId) {
            this.store.finish(row.id, { suppressed: "Topic was adopted by newer work" }); return;
          }
        }
      }
      if (job.filePath) payload.document = { source: createReadStream(job.filePath), filename: payload.filename };
      delete payload.filename;
      const result = await this.call(job.method, payload);
      this.store.db.transaction(() => {
        // Recovery can retarget a notice while its Telegram request is in
        // flight. relinkNotice updates the durable payload; consult it after
        // the network call so this receipt cannot restore the stale session
        // snapshot captured when the row was claimed.
        const durableJob = JSON.parse(
          this.store.row(row.id)?.payload ?? row.payload,
        ) as TelegramJob;
        this.store.finish(row.id, result);
        const linked = durableJob.workspaceId ?? durableJob.about;
        if (result?.message_id && linked) linkTelegramMessage(
          String(payload.chat_id),
          String(result.message_id),
          linked,
          durableJob.sessionId,
        );
        if (result?.message_id && durableJob.replacementOf) this.store.set(`telegram-replacement:${durableJob.replacementOf}`, {
          message_id: result.message_id, anchorId: durableJob.replacementOf, updatedAt: Date.now(),
        });
        if (result?.message_id && job.decisionId) this.store.linkDecision(String(payload.chat_id), result.message_id, job.decisionId);
        if (result?.message_thread_id && job.method === "createForumTopic" && job.workspaceId) {
          updateWorkspaceThreadId(job.workspaceId, result.message_thread_id);
          // The workspace can be retired while its topic creation is in flight. Close what nobody will use.
          if (getWorkspace(job.workspaceId)?.archivedAt) enqueueTelegram(this.store, nextRowId(this.store, `retire-topic:${job.workspaceId}`), { method: "closeForumTopic",
            workspaceId: job.workspaceId, payload: { chat_id: payload.chat_id, message_thread_id: result.message_thread_id } }, 20);
        }
        this.store.set("delivery-last-success", Date.now());
        this.store.set(chatKey, Date.now() + (String(payload.chat_id).startsWith("-") ? 3100 : 1100));
      })();
    } catch (error) {
      const failure = telegramFailure(error);
      if (failure.unchanged) {
        this.store.db.transaction(() => {
          const durableJob = JSON.parse(
            this.store.row(row.id)?.payload ?? row.payload,
          ) as TelegramJob;
          this.store.finish(row.id, true);
          // Telegram returns an error rather than the edited Message when the prior attempt already
          // applied the same text. Restore the reply association from the resolved anchor receipt.
          const linked = durableJob.workspaceId ?? durableJob.about;
          if (job.payload.message_id && linked) linkTelegramMessage(
            String(job.payload.chat_id),
            String(job.payload.message_id),
            linked,
            durableJob.sessionId,
          );
        })();
        return;
      }
      if (job.live && failure.permanent && (MESSAGE_GONE.test(failure.description) || (job.method === "editMessageText" && !job.fallback))) {
        // Nobody asked for this refresh, so a card the owner deleted stays deleted rather than coming back as a new message.
        this.store.db.transaction(() => {
          this.store.finish(row.id, { suppressed: failure.description });
          if (job.statusOf && MESSAGE_GONE.test(failure.description)) this.store.set(`telegram-gone:${job.statusOf}`, Date.now());
        })();
        return;
      }
      const topicGone = /message thread not found|message_thread_not_found|topic_deleted|TOPIC_ID_INVALID|TOPIC_CLOSED/i.test(failure.description);
      if (job.feature && !topicGone && (MISSING_METHOD.test(failure.description) || (failure.permanent && !/chat not found|bot was blocked|kicked/i.test(failure.description)))) {
        // A missing method is the client's limit and is remembered; any other refusal is this message's alone.
        if (MISSING_METHOD.test(failure.description)) this.store.set(`telegram-unsupported:${job.feature}`, Date.now() + FEATURE_RECHECK_MS);
        this.unsupported(row, job, failure.description);
        return;
      }
      // The card was deleted or cannot be edited; its state still has to reach the topic.
      if (job.method === "editMessageText" && failure.permanent) { this.fallback(row, job, failure.description); return; }
      const topicOf = job.workspaceId ?? job.about;
      if (/message thread not found|message_thread_not_found|topic_deleted|TOPIC_ID_INVALID|TOPIC_CLOSED/i.test(failure.description) && topicOf) {
        // A topic that is gone takes no new name. Opening one only to rename it would bring back a topic the owner
        // deleted, and the edit would still point at the old one. A message that needs the topic opens it, under the
        // workspace's current name.
        if (job.method === "editForumTopic" && !/TOPIC_CLOSED/i.test(failure.description)) {
          this.store.finish(row.id, { suppressed: "Topic no longer exists" }); return;
        }
        // Recover through the same durable topic-operation queue. Do not leak into General.
        const ws = getWorkspace(topicOf);
        if (ws && !ws.archivedAt && ws.status !== "archived" && job.workspaceId) {
          enqueueTelegram(this.store, `topic-recover:${row.id}`, {
            method: /TOPIC_CLOSED/i.test(failure.description) ? "reopenForumTopic" : "createForumTopic",
            payload: { chat_id: ws.telegramChatId, name: clip(ws.conductorWorkspaceName ?? ws.name, 128),
              ...(/TOPIC_CLOSED/i.test(failure.description) ? { message_thread_id: ws.telegramThreadId } : {}) }, workspaceId: ws.id,
          }, 0);
          this.store.retry(row.id, failure.description, 5000, row.attempts > 5);
          return;
        }
        // An answer to the owner, written about retired work, reaches them in General when its closed topic
        // refuses it: the owner asked and is owed a reply. Retired work's own late messages keep their history and
        // are dropped, because a permanently blocked delivery row would hold gateway readiness down for good.
        if (ws && !job.workspaceId && job.method === "sendMessage" && job.payload.message_thread_id) {
          this.fallback(row, { ...job, payload: { ...job.payload, message_thread_id: undefined } }, "Topic closed; answering in General"); return;
        }
        if (ws) { this.store.finish(row.id, { suppressed: "Topic closed for retired work" }); return; }
      }
      this.store.retry(row.id, failure.description, failure.delayMs, failure.permanent);
      if (!failure.permanent) this.store.set("telegram-not-before", Date.now() + failure.delayMs);
    }
  }

  /** What a job Telegram cannot take becomes: its fallback, the turn's progress message for a draft, or nothing. */
  private unsupported(row: QueueRow, job: TelegramJob, reason: string): void {
    if (job.fallback) { this.substitute(row, job.fallback, reason); return; }
    const progress = job.progress;
    this.store.db.transaction(() => {
      if (progress && job.workspaceId && job.sessionId) {
        progressMessage(this.store, `${row.id}:message`, progress.turnKey, String(job.payload.chat_id), progress.text, markdownToTelegramChunks(progress.text),
          { workspaceId: job.workspaceId, sessionId: job.sessionId, threadId: job.payload.message_thread_id });
      }
      this.store.finish(row.id, { suppressed: reason });
    })();
  }

  /** Rewrite the durable row to its fallback, so a restart delivers what Telegram can take. */
  private substitute(row: QueueRow, fallback: TelegramJob, reason: string): void {
    this.store.assertWriter?.();
    this.store.db.transaction(() => {
      this.store.db.prepare("UPDATE gateway_queue SET payload=? WHERE id=?").run(JSON.stringify(fallback), row.id);
      this.store.retry(row.id, reason, 0);
    })();
  }

  /** Rewrite the durable row so a restart delivers the message, not another doomed edit. */
  private fallback(row: QueueRow, job: TelegramJob, reason: string): void {
    this.store.assertWriter?.();
    this.store.db.prepare("UPDATE gateway_queue SET payload=? WHERE id=?").run(JSON.stringify(asMessage(job)), row.id);
    this.store.retry(row.id, reason, 0);
  }
}

/** Telegram ingestion never waits for a Conductor operation or media conversion. */
export async function ingestTelegram(store: GatewayStore, call: TelegramCall, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const updates = await call("getUpdates", { offset: store.get<number>("telegram-offset") ?? 0, timeout: 30,
        allowed_updates: ["message", "callback_query", "widget_query", "shared_widget_query"] });
      store.ingest(updates);
      store.set("ingestion-last-success", Date.now());
    } catch (error) {
      const failure = telegramFailure(error);
      // A shutdown aborts every fenced write at once, so recording why ingestion stopped
      // would itself throw, out of the handler, and turn a clean stop into a failure.
      if (!signal.aborted) store.set("ingestion-error", failure.description);
      // A second poller must be contained rather than repeatedly stealing the token.
      if (failure.conflict || failure.permanent) throw new Error(failure.description);
      await pause(failure.delayMs, signal);
    }
  }
}

/**
 * Blocked work is reported once. The turn's own card says what happened, so it never stays at its
 * acknowledgement. A ringing message follows only when nobody is likely to be watching that card.
 */
export function reportBlocked(store: GatewayStore, ownerChatId: string, now = Date.now()): void {
  const rows = store.db.prepare("SELECT id,kind,error,payload FROM gateway_queue WHERE state='blocked' AND kind!='telegram'")
    .all() as Array<{ id: string; kind: string; error: string | null; payload: string }>;
  for (const row of rows) {
    // The fence key predates the card. Renaming it would report every historical blocked row again.
    if (store.get(`blocked-notified:${row.id}`)) continue;
    const payload = JSON.parse(row.payload);
    const trackedId: string | undefined = payload.trackedId ?? payload.action?.trackedId;
    const anchorId: string | undefined = payload.statusId ?? payload.action?.statusId;
    const anchor = anchorId ? store.row(anchorId) : undefined;
    const ws = trackedId ? getWorkspace(trackedId) : undefined;
    const live = ws && !ws.archivedAt ? ws : undefined;
    const reason = row.error ?? "Operation failed";
    store.db.transaction(() => {
      // Retired work has no topic to follow, yet what is said about it is still about it: a reply is answered as such.
      const about = live ? undefined : ws?.id;
      // A launch that stopped short after Conductor created the workspace still owes the owner the way to it.
      const link = live ? store.get<string>(`created-link:${live.id}`) : undefined;
      if (link) store.clear(`created-link:${live!.id}`);
      if (anchor) enqueueStatus(store, `blocked-card:${row.id}`, { anchorId: anchor.id, chatId: ws?.telegramChatId ?? ownerChatId,
        workspaceId: live?.id, about, text: `Not done: ${reason}${link ? `\n${link}` : ""}` });
      // The anchor's age, not the row's: a system continuation is young when it blocks, yet nobody is watching its card.
      if (!anchor || now - anchor.created_at > ATTENTION_AFTER_MS) {
        // A gateway-built route or media row names the chat it answers. A raw update can come from any chat, so it reports to the owner.
        const chatId = ws?.telegramChatId ?? (row.kind !== "update" && payload.chatId ? String(payload.chatId) : ownerChatId);
        const threadId = ws ? live?.telegramThreadId : row.kind !== "update" && payload.chatId ? payload.threadId : undefined;
        enqueueText(store, `blocked:${row.id}`, chatId, `${ws ? "Operation" : "Telegram operation"} needs attention: ${reason}${!anchor && link ? `\n${link}` : ""}`,
          { workspaceId: live?.id, about, threadId });
      }
      store.set(`blocked-notified:${row.id}`, true);
    })();
  }
}

export async function processQueue(store: GatewayStore, kinds: string[], handler: (row: QueueRow) => Promise<void>, limit = 4): Promise<void> {
  await Promise.all(store.claim(kinds, limit).map(row => processClaimedRow(store, row, handler)));
}

/** Independent workers keep an unrelated slow command from owning a whole batch. */
export class QueueDispatcher {
  private readonly running = new Set<Promise<void>>();
  constructor(private readonly store: GatewayStore, private readonly kinds: string[],
    private readonly handler: (row: QueueRow) => Promise<void>, private readonly concurrency = 4) {}

  tick(): void {
    const remaining = Math.max(0, this.concurrency - this.running.size);
    if (!remaining) return;
    for (const row of this.store.claim(this.kinds, remaining)) {
      const task = Promise.resolve().then(() => processClaimedRow(this.store, row, this.handler))
        // Lost leases fence persistence; the runtime owns lease failure handling.
        .catch(() => {})
        .finally(() => this.running.delete(task));
      this.running.add(task);
    }
  }

  async settled(): Promise<void> { await Promise.all(this.running); }
}

async function processClaimedRow(store: GatewayStore, row: QueueRow, handler: (row: QueueRow) => Promise<void>): Promise<void> {
    try { await handler(row); if (store.row(row.id)?.state === "running") store.finish(row.id); }
    catch (error) {
      if ((error as any)?.response?.error_code === 429) {
        const failure = telegramFailure(error);
        store.set("telegram-not-before", Date.now() + failure.delayMs);
        store.retry(row.id, failure.description, failure.delayMs); return;
      }
      if (error instanceof ConductorApiError && error.retryable) {
        const previous = store.get<number>(`retryable-failures:${row.id}`) ?? 0;
        store.set(`retryable-failures:${row.id}`, previous + 1);
        if (previous + 1 === 3) {
          const payload = JSON.parse(row.payload);
          const trackedId: string | undefined = payload.trackedId ?? payload.action?.trackedId;
          const anchorId: string | undefined = payload.statusId ?? payload.action?.statusId;
          const ws = trackedId ? getWorkspace(trackedId) : undefined;
          if (anchorId && ws && store.row(anchorId)) {
            enqueueStatus(store, `slow:${row.id}`, { anchorId, chatId: ws.telegramChatId, workspaceId: ws.id,
              text: "Conductor is not answering yet. Still trying; nothing was lost." });
          }
        }
        store.retry(row.id, error.message, Math.max(error.retryAfterMs, Math.min(60_000, row.attempts * 5000))); return;
      }
      if (error instanceof TerminalError) {
        store.retry(row.id, error.message.replace(/bot\d+:[\w-]+/g, "bot[redacted]"), 0, true); return;
      }
      const previous = store.get<number>(`queue-failures:${row.id}`) ?? 0;
      store.set(`queue-failures:${row.id}`, previous + 1);
      store.retry(row.id, error instanceof Error ? error.message.replace(/bot\d+:[\w-]+/g, "bot[redacted]") : "Operation failed", Math.min(60_000, (previous + 1) * 5000), previous >= 4);
    }
}

export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
