/**
 * Human lane controls (cutover, rollback, archive approval, release, validate)
 * are approved by the owner's own Telegram message: the sender's user id in
 * Telegram's update is the owner's, and Command Center gives a short grant for
 * that message without a code.
 *
 * When Command Center asks for a code instead (codes switched back on, or an
 * older server), the standardized Belong OTP flow applies. A control with no
 * live grant asks for an emailed code, posts a prompt in the owner chat (in the
 * owner's private chat with the bot when the owner chat is a group, where other
 * bots can read everything), and waits. Only the owner's own reply to that
 * prompt consisting of exactly six digits is relayed for verification. The code
 * message is then deleted (best effort), the grant is kept in memory, and the
 * waiting controls run with the two approval headers. Later controls inside the
 * grant run directly; a 401 asking for a fresh code drops the grant and asks
 * again. Anything the owner types that may hold a code is kept out of storage,
 * routing and logs wherever the bot reads it. Codes and grants are never written
 * to disk or logs.
 */
import { createHash } from "node:crypto";
import type { Context } from "telegraf";
import {
  APPROVAL_CODE_PATTERN,
  ApprovalChannelError,
  approvalChannelFromEnv,
  type ApprovalChallenge,
  type ApprovalChannelClient,
} from "../lanes/approval-channel.js";
import { LaneStateStoreError, type LaneHumanApproval } from "../lanes/state-store.js";

export const APPROVAL_PROMPT_PREFIX = "Approval code sent to ";
/** How many controls may wait behind one emailed code. */
export const MAX_WAITING_CONTROLS = 5;
const DELETE_ATTEMPTS = 3;
/** A command older than this, held back by downtime, is not applied without a code: it is sent again. */
export const MAX_COMMAND_AGE_MS = 5 * 60_000;
const DELETE_RETRY_MS = 500;

/** The chat a control or a code reply came from, as the approval flow needs it. */
export interface ApprovalChat {
  chatId: string;
  /** The account that sent the message. */
  userId?: string;
  /** Forwarded, sent through an inline bot or on behalf of a chat: never the owner, whoever pressed send. */
  relayed?: boolean;
  /** When Telegram received the message, in milliseconds. */
  sentAt?: number;
  reply(text: string): Promise<void>;
  /** Posts the code prompt as a forced reply to the triggering message; returns its message id. */
  prompt(text: string): Promise<number>;
  /** Fails unless the bot can write to this user's private chat, that is, the user has started it. */
  reachPrivately?(userId: string): Promise<void>;
  /** Posts the code prompt in this user's private chat with the bot; returns its message id. */
  promptPrivately?(userId: string, text: string): Promise<number>;
  deleteMessage(messageId: number): Promise<void>;
}

/** A message that may answer an approval prompt. */
export interface ApprovalMessage {
  messageId: number;
  /** Its text or caption. Undefined when withheld text did not survive a restart. */
  text: string | undefined;
  /** A photo, file, voice note or other attachment rather than plain text. */
  media?: boolean;
  /** The message it replies to; a forum topic's opening message does not count. */
  replyToMessageId?: number;
  /** It replies to one of this bot's approval prompts, current or not. */
  repliesToPrompt: boolean;
  /** Forwarded, sent through an inline bot or on behalf of a chat. */
  relayed?: boolean;
  /** Sent by a bot account. */
  fromBot?: boolean;
  /** Durable ingestion kept its text out of storage, so nothing else may handle it. */
  withheld?: boolean;
}

/** A human-gated lane control waiting for a grant. */
export interface HumanLaneControl {
  /** Names the control in messages, such as `cutover growth-v2-…`. */
  label: string;
  /** Submits the control with the human proof and returns the confirmation to show. */
  submit(approval: LaneHumanApproval): Promise<string>;
}

interface Pending {
  chatId: string;
  userId: string;
  promptMessageId: number;
  challengeId: string;
  expiresAt: number;
  controls: HumanLaneControl[];
}

interface Ready {
  ownerChatId: string;
  ownerUserId: string;
  client: ApprovalChannelClient;
}

export interface LaneApprovalsOptions {
  /** Read on every use, so a changed owner or key takes effect without a restart. */
  env?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Fixed wording, so a refusal never carries provider text. */
export const APPROVAL_TEXT = {
  prompt: (hint: string, minutes: number) =>
    `${APPROVAL_PROMPT_PREFIX}${hint}. Reply to this message with the 6-digit code within ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
  accepted: (until: string) => `Code accepted. Approvals open until ${until} UTC.`,
  waiting:
    "An approval code is already waiting. Reply to the approval prompt with it; this control runs once the code is accepted.",
  queueFull:
    "Too many lane controls are waiting for approval. This control was not queued; reply to the approval prompt first.",
  expiredUnused: (count: number) =>
    `The previous approval code expired unused, so ${count} waiting lane ${count === 1 ? "control was" : "controls were"} not applied.`,
  promptFailed:
    "The approval code was emailed, but the prompt could not be posted. Nothing was applied; send the lane control again.",
  sendWait: (minutes?: number) =>
    `Too many approval codes were requested. ${minutes ? `Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}` : "Try again later"}. Nothing was applied.`,
  sendAttempts: "Approvals are paused after too many wrong codes. Try again later. Nothing was applied.",
  keyRefused: "Command Center refused the approval channel key. Check BELONG_APPROVAL_CHANNEL_KEY. Nothing was applied.",
  sendUnavailable: "The approval code service is unavailable. Nothing was applied; try again shortly.",
  notAsked: "Command Center could not be asked just now. Nothing was applied; send the lane control again.",
  tooOld: "That lane control was sent more than 5 minutes ago, so it was not applied. Send it again if you still want it.",
  invalid: "That code was not accepted. Reply to the approval prompt with the latest 6-digit code.",
  expired: "That code has expired. Nothing was applied; send the lane control again for a new code.",
  attempts: "Too many wrong codes. Nothing was applied; send the lane control again later for a new code.",
  verifyWait: (minutes?: number) =>
    `Too many tries right now. ${minutes ? `Wait ${minutes} ${minutes === 1 ? "minute" : "minutes"}` : "Wait a little"}, then reply to the approval prompt with the code again.`,
  verifyUnavailable:
    "The approval service did not answer. Nothing was applied yet; reply to the approval prompt with the code again.",
  digitsOnly: "Reply with only the 6-digit code.",
  bareCode: "To approve, reply to the approval prompt with the code. That message was not used.",
  bareCodeElsewhere:
    "To approve, reply to the approval prompt in your private chat with this bot. That message was not used.",
  sixDigits:
    "That message looks like an approval code, so it was removed and not sent anywhere. To send it, add words that say what the number is, without calling it a code.",
  relayed: "A forwarded message, or one sent through another bot, never counts as an approval code. That message was not used.",
  openPrivateChat: "To approve, open a private chat with this bot, send /start, then send the lane control again.",
  privateChatUnavailable:
    "Telegram did not let me reach your private chat just now. Nothing was applied; try again shortly.",
  promptSentPrivately: "The approval prompt is in your private chat with this bot.",
  stale: "That approval request is no longer pending. Send the lane control again for a new code.",
  alreadyOpen: (until: string) => `Approvals are already open until ${until} UTC. No code is needed.`,
  deleteFailed: "Telegram did not let me delete your code message. Delete it yourself.",
  ownerOnly: "Only the owner can approve lane controls.",
  ownerChatOnly: "Send lane controls that need approval from the owner chat.",
  needsOwner: "Lane approvals need OWNER_USER_ID so approvals are bound to you. Nothing was applied.",
  notSetUp: (problem: string) => `Lane approvals are not set up: ${problem}. Nothing was applied.`,
  controlRefused: (label: string) =>
    `Command Center refused the approval for lane control ${label}. Check BELONG_APPROVAL_CHANNEL_KEY. Nothing was applied.`,
  controlFailed: (label: string, reason: string) => `Lane control ${label} was not applied: ${reason}.`,
  controlUnknown: (label: string) =>
    `Command Center did not confirm lane control ${label}, so it may or may not have been applied. Check /lanes before sending it again.`,
  freshRefused: (count: number) =>
    `Command Center asked for a fresh code again, so ${count} lane ${count === 1 ? "control was" : "controls were"} not applied. Send the lane control again.`,
  unexpected: "Lane approval stopped on an unexpected error. Check /lanes before trying again.",
} as const;

export class LaneApprovals {
  private pending: Pending | undefined;
  private cached: { key: string; client: ApprovalChannelClient } | undefined;
  private turn: Promise<void> = Promise.resolve();
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: LaneApprovalsOptions = {}) {
    this.env = options.env ?? (() => process.env);
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Runs a human-gated control the owner sent: with the live grant of an emailed code, or with the one
   * Command Center gives for the message itself. Asks for a code only when Command Center wants one.
   */
  async submit(chat: ApprovalChat, control: HumanLaneControl): Promise<void> {
    await this.exclusive(async () => {
      const ready = this.ready();
      if ("problem" in ready) return say(chat, ready.problem);
      if (chat.userId !== ready.ownerUserId || chat.relayed) return say(chat, APPROVAL_TEXT.ownerOnly);
      if (chat.chatId !== ready.ownerChatId) return say(chat, APPROVAL_TEXT.ownerChatOnly);
      let approval = ready.client.approval();
      // Telegram holds messages while the bot is down, and the lanes may have moved on since.
      if (!approval && chat.sentAt !== undefined && this.now() - chat.sentAt > MAX_COMMAND_AGE_MS) {
        return say(chat, APPROVAL_TEXT.tooOld);
      }
      try {
        approval ??= await ready.client.codeFreeApproval();
      } catch (error) {
        const keyRefused = error instanceof ApprovalChannelError && error.channelKeyRefused;
        return say(chat, keyRefused ? APPROVAL_TEXT.keyRefused : APPROVAL_TEXT.notAsked);
      }
      // A grant the control route refuses falls back to the code (see `run`), so neither way can loop.
      if (approval) return this.run(chat, ready, [control], approval, false);
      return this.ask(chat, ready, [control]);
    }, chat);
  }

  /**
   * Whether the approval flow owns this message. When it does, the message is
   * handled here and must not be routed, stored or logged anywhere else.
   *
   * Only what the owner typed counts: sent from the owner's account, not by a
   * bot, and not forwarded, sent through an inline bot or posted on behalf of a
   * chat. Of that, the flow owns a reply to an approval prompt, whatever it
   * says, a command included; a text or caption that holds a code
   * (`holdsApprovalCode`) in any chat, pending or not; and, in the chat where a
   * code is awaited and until it expires, digits with no letters, an attempt at
   * that code. Everything else, every other bot command and text with letters
   * but no code word included, goes to its normal handling.
   */
  claims(chat: Pick<ApprovalChat, "chatId" | "userId">, message: ApprovalMessage): boolean {
    if (message.withheld) return true;
    const owner = ownerIdentity(this.env()).userId;
    if (owner === undefined || chat.userId !== owner || message.fromBot || message.relayed) return false;
    // Anything that answers an approval prompt, of any kind, is the flow's.
    if (message.repliesToPrompt) return true;
    const pending = this.pending;
    if (pending && chat.chatId === pending.chatId && message.replyToMessageId === pending.promptMessageId) return true;
    if (message.text === undefined) return false;
    if (holdsApprovalCode(message.text)) return true;
    return !!pending && chat.chatId === pending.chatId && this.now() < pending.expiresAt && isCodeAttempt(message.text);
  }

  /** Handles a possible code reply. Returns false when the message is not the flow's. */
  async handleReply(chat: ApprovalChat, message: ApprovalMessage): Promise<boolean> {
    if (!this.claims(chat, message)) return false;
    await this.exclusive(() => this.answer(chat, message), chat);
    return true;
  }

  /** For durable ingestion: whether this raw Telegram message may carry a code. */
  mayCarryCode(message: TelegramMessageLike, botId?: number): boolean {
    const normalized = approvalMessageFrom(message, botId);
    return !!normalized && this.claims({ chatId: String(message.chat?.id), userId: senderOf(message) }, normalized);
  }

  private async answer(chat: ApprovalChat, message: ApprovalMessage): Promise<void> {
    const owner = ownerIdentity(this.env());
    // Anyone else's message is dropped unread; it is not ours to delete.
    if (!owner.userId || chat.userId !== owner.userId) return;
    const relayed = chat.relayed === true || message.relayed === true;
    const pending = this.pending;
    const text = message.text?.trim();
    const toCurrentPrompt =
      !!pending && chat.chatId === pending.chatId && message.replyToMessageId === pending.promptMessageId;
    const answersPrompt = toCurrentPrompt || message.repliesToPrompt;
    // Whatever the flow claims could be the code or hold it, so it is removed wherever it is.
    const finish = async (reply: string): Promise<void> => {
      const removed = await this.removeCode(chat, message.messageId);
      await say(chat, reply);
      if (!removed) await say(chat, APPROVAL_TEXT.deleteFailed);
    };
    if (relayed) return finish(APPROVAL_TEXT.relayed);
    if (!pending || !toCurrentPrompt) {
      const live = !!pending && this.now() < pending.expiresAt;
      // While a code is awaited, a code or an attempt that does not answer its prompt is not used.
      if (live && chat.chatId === pending!.chatId) return finish(APPROVAL_TEXT.bareCode);
      if (live) return finish(APPROVAL_TEXT.bareCodeElsewhere);
      if (answersPrompt || text === undefined || APPROVAL_CODE_PATTERN.test(text)) {
        const grantUntil = this.cached?.client.grantExpiresAt();
        return finish(grantUntil ? APPROVAL_TEXT.alreadyOpen(clock(grantUntil)) : APPROVAL_TEXT.stale);
      }
      return finish(APPROVAL_TEXT.sixDigits);
    }
    if (this.now() >= pending.expiresAt) {
      this.pending = undefined;
      return finish(APPROVAL_TEXT.expired);
    }
    if (message.media || text === undefined || !APPROVAL_CODE_PATTERN.test(text)) {
      // A caption, a file, lost text or a code in another shape is never relayed.
      return finish(APPROVAL_TEXT.digitsOnly);
    }
    const ready = this.ready();
    if ("problem" in ready || this.pending !== pending) {
      // The key or owner changed under this code; it belongs to the old setup.
      return finish("problem" in ready ? ready.problem : APPROVAL_TEXT.stale);
    }
    let grantExpiresAt: number;
    try {
      ({ expiresAt: grantExpiresAt } = await ready.client.verifyCode(pending.challengeId, text));
    } catch (error) {
      if (error instanceof ApprovalChannelError && (error.reason === "expired" || error.reason === "attempts")) {
        this.pending = undefined;
      }
      return finish(verifyRefusalText(error));
    }
    this.pending = undefined;
    const deleted = await this.removeCode(chat, message.messageId);
    await say(chat, APPROVAL_TEXT.accepted(clock(grantExpiresAt)));
    if (!deleted) await say(chat, APPROVAL_TEXT.deleteFailed);
    const approval = ready.client.approval();
    if (!approval) return say(chat, APPROVAL_TEXT.freshRefused(pending.controls.length));
    await this.run(chat, ready, pending.controls, approval, true);
  }

  /** Emails a code and posts the prompt, or queues behind the code already on its way. */
  private async ask(chat: ApprovalChat, ready: Ready, controls: HumanLaneControl[]): Promise<void> {
    const pending = this.pending;
    if (pending && this.now() < pending.expiresAt) {
      if (pending.controls.length + controls.length > MAX_WAITING_CONTROLS) return say(chat, APPROVAL_TEXT.queueFull);
      pending.controls.push(...controls);
      return say(chat, APPROVAL_TEXT.waiting);
    }
    if (pending) {
      this.pending = undefined;
      if (pending.controls.length) await say(chat, APPROVAL_TEXT.expiredUnused(pending.controls.length));
    }
    // Other bots in a group can read and keep every message, so a group owner gets the prompt,
    // and answers it, in their private chat with this bot. That chat is checked before a code is spent.
    const privately = ready.ownerChatId !== ready.ownerUserId;
    if (privately) {
      if (!chat.reachPrivately || !chat.promptPrivately) return say(chat, APPROVAL_TEXT.openPrivateChat);
      try {
        await chat.reachPrivately(ready.ownerUserId);
      } catch (error) {
        return say(chat, privateChatUnreachable(error) ? APPROVAL_TEXT.openPrivateChat : APPROVAL_TEXT.privateChatUnavailable);
      }
    }
    let challenge: ApprovalChallenge;
    try {
      challenge = await ready.client.sendCode();
    } catch (error) {
      return say(chat, sendRefusalText(error));
    }
    const promptText = APPROVAL_TEXT.prompt(challenge.emailHint, Math.max(1, Math.round(challenge.expiresInSeconds / 60)));
    let promptMessageId: number;
    try {
      promptMessageId = privately
        ? await chat.promptPrivately!(ready.ownerUserId, promptText)
        : await chat.prompt(promptText);
      if (!Number.isSafeInteger(promptMessageId) || promptMessageId <= 0) throw new Error("no prompt id");
    } catch (error) {
      return say(chat, privately && privateChatUnreachable(error) ? APPROVAL_TEXT.openPrivateChat : APPROVAL_TEXT.promptFailed);
    }
    this.pending = {
      // A user's private chat with the bot has the user's own id.
      chatId: privately ? ready.ownerUserId : chat.chatId,
      userId: ready.ownerUserId,
      promptMessageId,
      challengeId: challenge.challengeId,
      expiresAt: challenge.expiresAt,
      controls: [...controls],
    };
    if (privately) await say(chat, APPROVAL_TEXT.promptSentPrivately);
  }

  /** Submits controls in order. Each is applied at most once; a stale grant asks for a new code. */
  private async run(
    chat: ApprovalChat,
    ready: Ready,
    controls: HumanLaneControl[],
    approval: LaneHumanApproval,
    freshGrant: boolean
  ): Promise<void> {
    for (let index = 0; index < controls.length; index++) {
      const control = controls[index];
      let confirmation: string;
      try {
        confirmation = await control.submit(approval);
      } catch (error) {
        if (error instanceof LaneStateStoreError && error.freshApprovalRequired) {
          ready.client.dropGrant();
          const rest = controls.slice(index);
          // A grant verified moments ago that is already refused will not get
          // better with another code; asking again would only loop.
          if (freshGrant) return say(chat, APPROVAL_TEXT.freshRefused(rest.length));
          return this.ask(chat, ready, rest);
        }
        await say(
          chat,
          error instanceof LaneStateStoreError && error.status === 401
            ? APPROVAL_TEXT.controlRefused(control.label)
            : answeredNo(error)
              ? APPROVAL_TEXT.controlFailed(control.label, controlFailureReason(error))
              : APPROVAL_TEXT.controlUnknown(control.label)
        );
        continue;
      }
      await say(chat, confirmation);
    }
  }

  /** Deletes a message that may hold a code: up to three tries, best effort. */
  private async removeCode(chat: ApprovalChat, messageId: number): Promise<boolean> {
    for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt++) {
      try {
        await chat.deleteMessage(messageId);
        return true;
      } catch {
        if (attempt < DELETE_ATTEMPTS) await this.sleep(DELETE_RETRY_MS * attempt);
      }
    }
    return false;
  }

  private ready(): Ready | { problem: string } {
    const env = this.env();
    const owner = ownerIdentity(env);
    if (!owner.chatId || !owner.userId) return { problem: APPROVAL_TEXT.needsOwner };
    const subject = `telegram:${owner.userId}`;
    const cacheKey = createHash("sha256")
      .update([env.COMMAND_CENTER_API_BASE_URL ?? "", env.BELONG_APPROVAL_CHANNEL_KEY ?? "", env.COMMAND_CENTER_API_KEY ?? "", subject].join("\n"))
      .digest("hex");
    if (this.cached?.key !== cacheKey) {
      const setup = approvalChannelFromEnv(env, subject, { fetchImpl: this.fetchImpl, now: this.now });
      if ("problem" in setup) {
        this.cached = undefined;
        return { problem: APPROVAL_TEXT.notSetUp(setup.problem) };
      }
      // A changed key or owner starts over: the old grant belonged to the old setup.
      this.cached = { key: cacheKey, client: setup.client };
      this.pending = undefined;
    }
    return { ownerChatId: owner.chatId, ownerUserId: owner.userId, client: this.cached.client };
  }

  /** One approval step at a time; a code reply never races the send it answers. */
  private exclusive(step: () => Promise<void>, chat: ApprovalChat): Promise<void> {
    const run = this.turn.then(async () => {
      try {
        await step();
      } catch {
        await say(chat, APPROVAL_TEXT.unexpected);
      }
    });
    this.turn = run.catch(() => undefined);
    return run;
  }
}

let shared: LaneApprovals | undefined;

/** The process's one approval flow: grants and the pending code are per process. */
export function laneApprovals(): LaneApprovals {
  return (shared ??= new LaneApprovals());
}

/** Replaces the shared flow; for tests and runtime wiring. */
export function setLaneApprovals(next: LaneApprovals | undefined): void {
  shared = next;
}

export interface TelegramMessageLike {
  message_id?: number;
  text?: unknown;
  caption?: unknown;
  chat?: { id?: number | string };
  from?: { id?: number | string; is_bot?: boolean };
  reply_to_message?: TelegramMessageLike;
  [key: string]: unknown;
}

/** One of this bot's approval prompts, recognised even after a restart forgot it. */
export function isApprovalPrompt(message: TelegramMessageLike | undefined, botId?: number): boolean {
  return (
    !!message &&
    message.from?.is_bot === true &&
    (botId === undefined || Number(message.from.id) === botId) &&
    typeof message.text === "string" &&
    message.text.startsWith(APPROVAL_PROMPT_PREFIX)
  );
}

/** The approval view of a Telegram text message, or undefined when it has no id. */
export function approvalMessageFrom(
  message: TelegramMessageLike | undefined,
  botId?: number,
  overrides: Partial<Pick<ApprovalMessage, "text" | "withheld">> = {}
): ApprovalMessage | undefined {
  if (!message || !Number.isSafeInteger(message.message_id)) return undefined;
  return {
    messageId: message.message_id!,
    text: "text" in overrides ? overrides.text : ownText(message),
    media: typeof message.text !== "string",
    replyToMessageId: replyTarget(message),
    repliesToPrompt: isApprovalPrompt(message.reply_to_message, botId),
    relayed: isRelayed(message),
    fromBot: message.from?.is_bot === true,
    withheld: overrides.withheld,
  };
}

/** Forwarded, sent through an inline bot, or posted on behalf of a chat: never its sender's own words. */
export function isRelayed(message: TelegramMessageLike | undefined): boolean {
  if (!message) return false;
  return Object.entries(message).some(
    ([field, value]) =>
      value !== undefined &&
      value !== null &&
      (field.startsWith("forward_") || field === "via_bot" || field === "sender_chat" || field === "is_automatic_forward")
  );
}

/** Telegram's refusals for a user who never started the bot, blocked it, or does not exist. */
function privateChatUnreachable(error: unknown): boolean {
  const failure = error as { code?: unknown; description?: unknown; message?: unknown; response?: { error_code?: unknown; description?: unknown } } | undefined;
  const code = failure?.response?.error_code ?? failure?.code;
  const description = String(failure?.response?.description ?? failure?.description ?? failure?.message ?? "");
  return code === 403 || /chat not found|user not found|can't initiate conversation|blocked by the user|deactivated/i.test(description);
}

/** Whether the approval flow owns this Telegraf message; the owner's private chat lets only that through. */
export function claimedForApproval(ctx: Context): boolean {
  const message = approvalMessageFrom(ctx.message as TelegramMessageLike | undefined, ctx.botInfo?.id);
  return !!message && laneApprovals().claims({ chatId: String(ctx.chat?.id ?? ""), userId: ctx.from?.id === undefined ? undefined : String(ctx.from.id) }, message);
}

function ownText(message: TelegramMessageLike): string | undefined {
  return typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : undefined;
}

/** In a forum topic every message points at the topic's opening message; that is not a reply. */
function replyTarget(message: TelegramMessageLike): number | undefined {
  const reply = message.reply_to_message;
  if (!reply || !Number.isSafeInteger(reply.message_id)) return undefined;
  if (reply.forum_topic_created !== undefined) return undefined;
  if (message.is_topic_message === true && reply.message_id === message.message_thread_id) return undefined;
  return reply.message_id;
}

/** The approval flow's view of a Telegraf chat. */
export function telegrafApprovalChat(ctx: Context): ApprovalChat {
  const chatId = String(ctx.chat?.id ?? "");
  const messageId = (ctx.message as { message_id?: number } | undefined)?.message_id;
  return {
    chatId,
    userId: ctx.from?.id === undefined ? undefined : String(ctx.from.id),
    relayed: isRelayed(ctx.message as TelegramMessageLike | undefined),
    sentAt: sentAt(ctx.message as TelegramMessageLike | undefined),
    reply: async (text) => {
      await ctx.reply(text);
    },
    reachPrivately: async (userId) => {
      await ctx.telegram.sendChatAction(userId, "typing");
    },
    promptPrivately: async (userId, text) => {
      const sent = await ctx.telegram.sendMessage(userId, text, { reply_markup: { force_reply: true } });
      return sent.message_id;
    },
    prompt: async (text) => {
      const sent = await ctx.reply(text, {
        ...(messageId ? { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } } : {}),
        reply_markup: { force_reply: true, selective: true },
      });
      return sent.message_id;
    },
    deleteMessage: async (id) => {
      await ctx.telegram.deleteMessage(chatId, id);
    },
  };
}

/** A Telegram message's `date` (seconds) in milliseconds. */
export function sentAt(message: TelegramMessageLike | undefined): number | undefined {
  return typeof message?.date === "number" ? message.date * 1000 : undefined;
}

/** Durable ingestion keeps a possible code's text here, in memory only, until it is handled. */
const WITHHELD_TTL_MS = 15 * 60_000;
const WITHHELD_LIMIT = 16;
const WITHHELD_FIELD = "approval_text_withheld";
export const WITHHELD_APPROVAL_TEXT = "[approval reply withheld]";
const withheld = new Map<string, { text: string; at: number }>();

/**
 * Returns the update to persist. A message that may carry an approval code, of
 * any kind, is stored without its text or caption, which stay in this process's
 * memory for its handler.
 */
export function withholdApprovalText<T extends { [key: string]: unknown }>(update: T, botId?: number, now = Date.now()): T {
  const message = update.message as TelegramMessageLike | undefined;
  if (!message || !laneApprovals().mayCarryCode(message, botId)) return update;
  for (const [key, entry] of withheld) if (now - entry.at > WITHHELD_TTL_MS) withheld.delete(key);
  const original = ownText(message);
  if (original !== undefined) withheld.set(withheldKey(message.chat?.id, message.message_id), { text: original, at: now });
  while (withheld.size > WITHHELD_LIMIT) withheld.delete(withheld.keys().next().value!);
  const { text, caption: _caption, entities: _entities, caption_entities: _captionEntities, ...rest } = message;
  return {
    ...update,
    message: { ...rest, ...(typeof text === "string" ? { text: WITHHELD_APPROVAL_TEXT } : {}), [WITHHELD_FIELD]: true },
  };
}

export function isWithheldApprovalMessage(message: unknown): boolean {
  return typeof message === "object" && message !== null && (message as Record<string, unknown>)[WITHHELD_FIELD] === true;
}

/** Hands a withheld text to its handler once; undefined after a restart or expiry. */
export function takeWithheldApprovalText(chatId: unknown, messageId: unknown, now = Date.now()): string | undefined {
  const key = withheldKey(chatId, messageId);
  const entry = withheld.get(key);
  withheld.delete(key);
  return entry && now - entry.at <= WITHHELD_TTL_MS ? entry.text : undefined;
}

/** What the update log may show of a message: never a digit, so never a code in any shape. */
export function loggableMessagePreview(message: TelegramMessageLike | undefined): string {
  if (!message) return "";
  if (isApprovalPrompt(message.reply_to_message)) return "[text withheld]";
  if (typeof message.text === "string") return message.text.slice(0, 50).replace(DIGITS, "#");
  return message.photo ? "[photo]" : message.voice ? "[voice]" : "";
}

const DIGIT = /\p{Nd}/u;
const DIGITS = /\p{Nd}/gu;
const LETTER = /\p{L}/u;
/** Exactly six decimal digits in a row, in any script, with no digit on either side. */
const CODE_RUN = /(?<!\p{Nd})\p{Nd}{6}(?!\p{Nd})/u;
/** Six or more decimal digits in a row. */
const DIGIT_RUN = /\p{Nd}{6}/u;
const BARE_CODE = /^\p{Nd}{6}$/u;
/** What may sit between the digits of a code: whitespace and . - _ , / */
const CODE_SEPARATORS = /[\s._,\/-]/gu;
/** A word that names a code, whole: no letter of any script right before or after it, so not "barcode". */
const CODE_WORD = /(?<!\p{L})(?:codes?|otp|pin|passcode|verification)(?!\p{L})/iu;

/**
 * Whether a text or caption holds an approval code, fullwidth forms folded (NFKC). A bot command never does.
 * With no letters in any script: exactly six digits once whitespace and `. - _ , /` are removed ("482 913",
 * "48-29-13"), or six or more digits in a row ("+44 4829137"). With letters: one of the words code, codes, otp,
 * pin, passcode or verification, in any case, and exactly six digits in a row, as typed or once those separators
 * are removed ("the code is 482913", "OTP: 482-913"). Other text, such as "Approve at 600000 USD", holds none.
 */
function holdsApprovalCode(text: string): boolean {
  const folded = text.normalize("NFKC");
  if (isBotCommand(folded)) return false;
  const joined = folded.replace(CODE_SEPARATORS, "");
  if (!LETTER.test(folded)) return BARE_CODE.test(joined) || DIGIT_RUN.test(folded);
  return CODE_WORD.test(folded) && (CODE_RUN.test(folded) || CODE_RUN.test(joined));
}

/** Digits with no letters and no command, fullwidth forms folded: where a code is awaited, an attempt at it. */
function isCodeAttempt(text: string): boolean {
  const folded = text.normalize("NFKC");
  return !isBotCommand(folded) && !LETTER.test(folded) && DIGIT.test(folded);
}

/** A bot command, such as "/status 482913", is never a code. */
function isBotCommand(text: string): boolean {
  return text.trimStart().startsWith("/");
}

/** Whether Command Center answered no. Without an answer, or on a server error, it may have stored the control. */
function answeredNo(error: unknown): error is LaneStateStoreError & { status: number } {
  return error instanceof LaneStateStoreError && error.status !== undefined && error.status < 500;
}

/** Fixed wording by status: Command Center's own words never reach the chat. */
function controlFailureReason(error: LaneStateStoreError & { status: number }): string {
  if (error.status === 409) return "it conflicts with the current lane state; check /lanes";
  if (error.status === 400 || error.status === 422) return "Command Center found the request invalid";
  if (error.status === 403) return "Command Center refused it";
  if (error.status === 404) return "Command Center did not find what it names";
  return `Command Center refused it (HTTP ${error.status})`;
}

function withheldKey(chatId: unknown, messageId: unknown): string {
  return `${String(chatId)}:${String(messageId)}`;
}

function senderOf(message: TelegramMessageLike): string | undefined {
  return message.from?.id === undefined ? undefined : String(message.from.id);
}

/** OWNER_USER_ID, or the private owner chat, which is the owner's own id. */
function ownerIdentity(env: NodeJS.ProcessEnv): { chatId?: string; userId?: string } {
  const chatId = env.OWNER_CHAT_ID?.trim();
  const userId = env.OWNER_USER_ID?.trim() || (chatId && /^[1-9]\d*$/.test(chatId) ? chatId : undefined);
  return {
    chatId: chatId && chatId !== "0" ? chatId : undefined,
    userId: userId && /^[1-9]\d*$/.test(userId) ? userId : undefined,
  };
}

function clock(at: number): string {
  return new Date(at).toISOString().slice(11, 16);
}

function minutes(seconds?: number): number | undefined {
  return seconds === undefined ? undefined : Math.max(1, Math.ceil(seconds / 60));
}

function sendRefusalText(error: unknown): string {
  if (!(error instanceof ApprovalChannelError)) return APPROVAL_TEXT.sendUnavailable;
  if (error.reason === "wait") return APPROVAL_TEXT.sendWait(minutes(error.retryAfterSeconds));
  if (error.reason === "attempts") return APPROVAL_TEXT.sendAttempts;
  return error.channelKeyRefused ? APPROVAL_TEXT.keyRefused : APPROVAL_TEXT.sendUnavailable;
}

function verifyRefusalText(error: unknown): string {
  if (!(error instanceof ApprovalChannelError)) return APPROVAL_TEXT.verifyUnavailable;
  switch (error.reason) {
    case "invalid":
      return APPROVAL_TEXT.invalid;
    case "expired":
      return APPROVAL_TEXT.expired;
    case "attempts":
      return APPROVAL_TEXT.attempts;
    case "wait":
      return APPROVAL_TEXT.verifyWait(minutes(error.retryAfterSeconds));
    default:
      return error.channelKeyRefused ? APPROVAL_TEXT.keyRefused : APPROVAL_TEXT.verifyUnavailable;
  }
}

async function say(chat: ApprovalChat, text: string): Promise<void> {
  try {
    await chat.reply(text);
  } catch {
    // A lost acknowledgement must not undo or repeat an approval step.
  }
}
