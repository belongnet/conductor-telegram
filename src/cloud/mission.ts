import { createHash } from "node:crypto";
import type { GatewayStore, QueueRow } from "./store.js";
import type { CloudEngine, Provider } from "./engine.js";
import { Interactions, type InteractionGroup, type InteractionRefusal } from "./interactions.js";
import { buildSnapshot, decisionOptions, resolveWorkspaceRef, sqliteTime, workItem, type AttentionItem, type Snapshot, type WorkItem } from "./mission-snapshot.js";
import { MISSION_WIDGET_HTML, encodeWidgetState, type WidgetItem, type WidgetState } from "./mission-widget.js";
import { Doc, age, clipText, statusWord } from "./mission-render.js";
import { anchorMethod, cardJob, enqueueAnchored, enqueueCard, enqueueCardEdit, type Button, type Card, type Keyboard } from "./rich.js";
import { enqueueStatus, enqueueTelegram, enqueueText, telegramFeatureAvailable, type TelegramCall } from "./telegram.js";
import { activitySince, activityTotals, recordActivity, type ActivityKind } from "./activity.js";
import { providerLabel, sameProvider, supportedAgent } from "./models.js";
import { adoptWorkspace } from "./sync.js";
import type { Intent } from "./intents.js";
import { threadLabel } from "./names.js";
import { nativeSessionProvider } from "./messages.js";
import { repositoryRemoteIdentity } from "../lanes/repository-identity.js";
import { ConductorApiError, type ConductorApiProject, type ConductorApiSession } from "../integrations/conductor-api.js";
import { markdownToTelegramChunks, telegramReplyText } from "../bot/format.js";
import { answerDecision, getAllWorkspacesForChat, getDecision, getWorkspace } from "../store/queries.js";
import type { Workspace } from "../types/index.js";

/**
 * Mission Control: the owner's view of every workspace and the controls for them, from one place.
 *
 * Commands, buttons, the dashboard widget and plain-language requests all end up as the same typed actions, run by
 * one method. A button carries only an opaque id; what it does, who may press it, and on which card, live in the
 * gateway's own state. Views are drawn from local state, so the dashboard never waits on Conductor; lookups that need
 * Conductor ask it when the owner asks for them.
 */

export type Lifecycle = "cancel" | "stop" | "resume" | "sleep" | "archive" | "restore";
export type HomeFilter = "r" | "a" | "d";
export type ListFilter = "active" | "archived" | "conductor";

export type MissionAction =
  | { k: "home"; f?: HomeFilter; card?: boolean }
  | { k: "inbox" }
  | { k: "activity"; h?: number }
  | { k: "workspaces"; f?: ListFilter; p?: number; q?: string }
  | { k: "card"; w: string }
  | { k: "more"; w: string }
  | { k: "decision"; d: number }
  | { k: "answer"; d: number; o: number }
  | { k: "latest"; w: string }
  | { k: "threads"; w: string; arc?: boolean; pg?: number }
  | { k: "thread"; w: string; s: string; op: "select" | "archive" | "reopen"; go?: boolean }
  | { k: "new"; p?: string; w?: string; m?: Provider; ag?: Provider["agent"]; step?: "effort"; pg?: number }
  | { k: "life"; w: string; op: Lifecycle; s?: string; go?: boolean; prompt?: string; cancelTurnKey?: string; cancelNativeId?: string | null }
  | { k: "review"; w: string }
  | { k: "preview"; w: string; port?: number | null }
  | { k: "sections"; w?: string }
  | { k: "move"; w: string; sec?: string | null; name?: string; go?: boolean }
  | { k: "files"; w: string }
  | { k: "file"; w: string; f: string }
  | { k: "models"; fresh?: boolean }
  | { k: "link"; c: string }
  | { k: "dismiss"; r: string }
  | { k: "abort" }
  | { k: "confirm"; a: MissionAction; say: string };

export interface MissionContext {
  chatId: string;
  threadId?: number;
  userId?: string;
  /** The queue row this request arrived in. Every id it produces derives from it, so a retry produces nothing twice. */
  rowId: string;
  /** The card whose button was pressed. Navigation redraws that card in place. */
  cardId?: string;
  callbackId?: string;
  group?: InteractionGroup;
  via: "command" | "button" | "widget" | "intent";
  /** The workspace the request is about: the topic it was sent in, or the message it replies to. */
  target?: Workspace;
  sessionId?: string;
  telegramMessageId?: string;
  seq?: number;
  /** Set when the request was refused and changed nothing, so a button pressed for it can be used again. */
  refused?: boolean;
}

export interface MissionAccess {
  ownerChatId: string;
  ownerUserId?: string;
  syncChatId?: string;
}

/** A guided launch waiting for its task: the next message in its chat and topic is the task. */
export interface Wizard {
  group?: InteractionGroup;
  kind: "workspace" | "thread";
  projectId?: string;
  trackedId?: string;
  provider: Provider;
  cardId: string;
  chatId: string;
  threadId?: number;
  at: number;
}

interface HomeRecord {
  anchorId: string;
  chatId: string;
  threadId?: number;
  /** `away` while the owner has navigated the card elsewhere: a live refresh never pulls it back. */
  view: "home" | "away";
  filter?: HomeFilter;
  sig?: string;
  pushedAt: number;
  touchedAt: number;
}

interface Surface { cardId: string; inPlace: boolean }

const WIZARD_TTL_MS = 30 * 60_000;
/** A widget waits 15 seconds for its answer. A query older than this is left to time out rather than answered late. */
const WIDGET_ANSWER_MS = 13_000;
/** The dashboard refreshes itself while the owner has looked at it recently, at most this often. */
const LIVE_FOR_MS = 6 * 3600_000;
const REFRESH_EVERY_MS = 15_000;
const PAGE = 6;
const DISRUPTIVE = new Set<Lifecycle>(["cancel", "stop", "sleep", "archive"]);

const REFUSED: Record<InteractionRefusal, string> = {
  unknown: "This button no longer works. Send /home for a fresh view.",
  expired: "This button has expired. Send /home for a fresh view.",
  foreign: "This button belongs to another message.",
  consumed: "Already done.",
};

const wizardKey = (chatId: string, threadId?: number): string => `wizard:${chatId}:${threadId ?? 0}`;
/** The short workspace reference a widget row carries: enough of the id to be unique among the owner's workspaces. */
export const widgetRef = (trackedId: string): string => trackedId.toLowerCase().slice(0, 13);

export class MissionControl {
  readonly interactions: Interactions<MissionAction>;

  constructor(readonly store: GatewayStore, readonly engine: CloudEngine, readonly telegram: TelegramCall,
    readonly access: MissionAccess, private readonly now: () => number = Date.now) {
    this.interactions = new Interactions<MissionAction>(store, now);
  }

  /** The chats Mission Control serves. */
  chats(): string[] {
    return [...new Set([this.access.ownerChatId, this.access.syncChatId].filter((chat): chat is string => !!chat))];
  }

  /**
   * The chats whose workspaces a view in this chat shows and controls. The owner's private chat is headquarters and
   * sees all of the gateway's work; any other chat, such as a synced forum others can read, sees only its own.
   */
  visibleChats(chatId: string): string[] {
    return isPrivate(chatId) && chatId === this.access.ownerChatId ? this.chats() : this.chats().filter((chat) => chat === chatId);
  }

  /** Only the owner, and only in the chats this gateway serves. A private owner chat admits exactly its own user. */
  allowed(chatId: string | undefined, userId: string | undefined): boolean {
    if (!chatId || !this.chats().includes(chatId)) return false;
    if (this.access.ownerUserId) return userId === this.access.ownerUserId;
    return !isPrivate(this.access.ownerChatId) || userId === this.access.ownerChatId;
  }

  // ── Entry points ────────────────────────────────────────────────────────────────────────────────────────────────

  /** A Mission Control button. Answered at once; refused presses change nothing. */
  async interaction(row: QueueRow): Promise<void> {
    const update = JSON.parse(row.payload);
    // What a widget request opens in the chat, after the widget was answered.
    if (update.open) {
      const { action, chatId, userId, rowId, threadId } = update.open as { action: MissionAction; chatId: string; userId?: string; rowId: string; threadId?: number };
      if (!this.allowed(chatId, userId)) return;
      const ctx: MissionContext = { chatId, threadId, userId, rowId, via: "widget" };
      try { await this.run(action, ctx); }
      catch (error) {
        if (error instanceof ConductorApiError && error.retryable) throw error;
        this.problem(ctx, error);
      }
      return;
    }
    const callback = update.callback_query;
    const message = callback?.message;
    const userId = callback?.from?.id === undefined ? undefined : String(callback.from.id);
    const chatId = message?.chat?.id === undefined ? undefined : String(message.chat.id);
    if (!callback?.id || !this.allowed(chatId, userId)) return;
    const opened = this.interactions.open(String(callback.data ?? ""), { chatId: chatId!, userId, messageId: message?.message_id, by: row.id });
    if (!opened.ok) { await this.answer(callback.id, REFUSED[opened.reason]); return; }
    const { interaction } = opened;
    if (interaction.mutation && !this.interactions.consume(opened.id, row.id)) { await this.answer(callback.id, REFUSED.consumed); return; }
    await this.answer(callback.id);
    if (interaction.group && !this.interactions.current(interaction.group, row.id)) return;
    const ctx: MissionContext = { chatId: chatId!, threadId: message?.message_thread_id, userId, rowId: row.id, cardId: interaction.cardId,
      callbackId: callback.id, group: interaction.group, via: "button", target: interaction.workspaceId ? getWorkspace(interaction.workspaceId) : undefined,
      sessionId: interaction.sessionId };
    try { await this.run(interaction.action, ctx); }
    catch (error) {
      if (error instanceof ConductorApiError && error.retryable) throw error;
      this.problem(ctx, error);
    }
    if (ctx.refused && interaction.mutation) this.interactions.release(opened.id, row.id);
  }

  /**
   * A request from the dashboard widget. Always answered, within Telegram's 15 seconds or not at all, from what the
   * gateway already holds. What it opens in the chat is drawn afterwards by the button workers, so a slow lookup
   * never costs the deadline or holds up the next widget request.
   */
  async widget(row: QueueRow): Promise<void> {
    const update = JSON.parse(row.payload);
    const query = update.widget_query ?? update.shared_widget_query;
    if (!query?.id) return;
    const userId = query.from?.id === undefined ? undefined : String(query.from.id);
    const chatId = query.chat?.id === undefined ? undefined : String(query.chat.id);
    // A forward has no chat. Mission Control answers only where it was sent, to the owner.
    if (!this.allowed(chatId, userId)) return;
    if (this.now() - row.created_at > WIDGET_ANSWER_MS) return;
    let answer: string;
    try {
      const topic = this.dashboardThread(chatId!, query.message_id);
      const reply = topic === null ? { answer: JSON.stringify({ e: "This dashboard is out of date. Open /home." }) }
        : this.widgetAnswer(String(query.data ?? ""), { chatId: chatId!, userId, rowId: row.id, via: "widget" });
      answer = reply.answer;
      if (reply.open) this.store.enqueue("interaction", `widget-open:${row.id}`,
        { open: { action: reply.open, chatId, userId, rowId: row.id, threadId: topic } }, `${row.id}:open`, 0);
    } catch (error) {
      this.store.set("mission-widget-error", { at: this.now(), message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
      answer = JSON.stringify({ e: "That did not work. Try again." });
    }
    try { await this.telegram("answerWidgetQuery", { widget_query_id: query.id, data: answer }); }
    catch { /* The widget shows a timeout; nothing else depends on this answer. */ }
  }

  /**
   * Mission Control's slash commands. `false` means the command is not one of these, and the caller carries on.
   * Typed commands are explicit, so they act at once; only buttons and inferred requests ask first.
   */
  async command(name: string, args: string, ctx: MissionContext): Promise<boolean> {
    const target = ctx.target;
    switch (name) {
      case "home": case "dashboard":
        await this.run({ k: "home", card: /^(text|card)$/i.test(args) || undefined }, ctx); return true;
      case "inbox": await this.run({ k: "inbox" }, ctx); return true;
      case "activity": await this.run({ k: "activity", h: parseHours(args) }, ctx); return true;
      case "models": await this.run({ k: "models", fresh: /^(refresh|fresh|reload)$/i.test(args) || undefined }, ctx); return true;
      case "workspaces": {
        const word = args.trim().toLowerCase();
        const f: ListFilter | undefined = word === "archived" ? "archived" : ["conductor", "app", "unlinked", "all"].includes(word) ? "conductor" : undefined;
        await this.run({ k: "workspaces", f, q: f || !word ? undefined : args.trim().slice(0, 60) }, ctx); return true;
      }
      case "new": {
        const agent = args.trim().toLowerCase();
        if (target) await this.run({ k: "new", w: target.id, ag: supportedAgent(agent) ? agent : undefined }, ctx);
        else await this.newFromArgs(args, ctx);
        return true;
      }
    }
    if (!["cancel", "sleep", "resume", "restore", "preview", "sections", "files", "card"].includes(name)) return false;
    if (name === "sections" && !target && !/^new\s/i.test(args)) { await this.run({ k: "sections" }, ctx); return true; }
    if (!target) {
      this.say(ctx, `Use /${name} in a workspace topic, reply to one of its messages, or name it: /${name} <workspace>.`);
      return true;
    }
    if (name === "card") { await this.run({ k: "card", w: target.id }, ctx); return true; }
    if (name === "files") { await this.run({ k: "files", w: target.id }, ctx); return true; }
    if (name === "sections") {
      const created = args.match(/^new\s+(.+)$/i)?.[1]?.trim();
      await this.run(created ? { k: "move", w: target.id, name: created.slice(0, 60), go: true } : { k: "sections", w: target.id }, ctx); return true;
    }
    if (name === "preview") {
      const word = args.trim().toLowerCase();
      const port = /^\d{1,5}$/.test(word) ? Number(word) : undefined;
      if (word && port === undefined && !["off", "remove", "stop", "none"].includes(word)) { this.say(ctx, "Usage: /preview, /preview <port>, or /preview off."); return true; }
      if (port !== undefined && (port < 1 || port > 65535)) { this.say(ctx, "A preview port is a number from 1 to 65535."); return true; }
      await this.run({ k: "preview", w: target.id, port: port ?? (word ? null : undefined) }, ctx); return true;
    }
    await this.run({ k: "life", w: target.id, op: name as Lifecycle, go: true, s: ctx.sessionId, prompt: name === "resume" ? args.trim() || undefined : undefined }, ctx);
    return true;
  }

  /**
   * A request in the owner's own words: typed, spoken, or recognized by Conductor's router. Views open at once; any
   * change asks first, because words are not a command. `false` when the request is about a workspace and none is
   * targeted, or names a section that does not exist: the message is then ordinary work, handled as before.
   */
  async intent(intent: Intent, ctx: MissionContext): Promise<boolean> {
    const live = ctx.target ? this.workspace(ctx, ctx.target.id) : undefined;
    const ws = live && this.store.binding(live.id) ? live : undefined;
    let action: MissionAction | undefined;
    switch (intent.kind) {
      case "inbox": action = { k: "inbox" }; break;
      case "home": action = { k: "home", f: intent.filter }; break;
      case "activity": action = { k: "activity", h: intent.hours }; break;
      case "workspaces": action = { k: "workspaces", f: intent.filter }; break;
      case "models": action = { k: "models" }; break;
      case "new": action = ws ? { k: "new", w: ws.id, ag: intent.agent } : { k: "new", ag: intent.agent }; break;
      case "threads": action = ws ? { k: "threads", w: ws.id } : { k: "home", f: "r" }; break;
      case "status": if (ws) action = { k: "card", w: ws.id }; break;
      case "preview": if (ws) action = { k: "preview", w: ws.id }; break;
      case "latest": if (ws) action = { k: "latest", w: ws.id }; break;
      case "cancel": if (ws) action = { k: "life", w: ws.id, op: "cancel", s: ctx.sessionId }; break;
      case "stop": case "sleep": case "archive": if (ws) action = { k: "life", w: ws.id, op: intent.kind }; break;
      case "move": {
        if (!ws) break;
        // "Move this into Backend" is a section move only where Backend is a section. "Move this into utils.ts" and
        // "move this to the FAQ section" of a document are work for the agent; /sections new creates a section.
        const sections = await this.engine.reads.sections().catch(() => []);
        if (!sections.some((section) => section.name.trim().toLowerCase() === intent.section.toLowerCase())) break;
        action = { k: "move", w: ws.id, name: intent.section.slice(0, 60) };
        break;
      }
    }
    if (!action) return false;
    await this.run(action, { ...ctx, via: "intent", cardId: undefined });
    return true;
  }

  /** Runs one typed action. Every surface ends here. */
  async run(action: MissionAction, ctx: MissionContext): Promise<void> {
    switch (action.k) {
      case "home": return this.home(ctx, action);
      case "inbox": return this.inbox(ctx);
      case "activity": return this.activity(ctx, action.h ?? 12);
      case "workspaces": return this.workspaces(ctx, action);
      case "card": return this.workspaceCard(ctx, action.w);
      case "more": return this.more(ctx, action.w);
      case "decision": return this.decision(ctx, action.d);
      case "answer": return this.answerDecision(ctx, action.d, action.o);
      case "latest": return this.latest(ctx, action.w);
      case "threads": return this.threads(ctx, action.w, !!action.arc, action.pg);
      case "thread": return this.thread(ctx, action);
      case "new": return this.wizard(ctx, action);
      case "life": return this.lifecycle(ctx, action);
      case "review": return this.review(ctx, action.w);
      case "preview": return this.preview(ctx, action);
      case "sections": return this.sections(ctx, action.w);
      case "move": return this.move(ctx, action);
      case "files": return this.files(ctx, action.w);
      case "file": return this.file(ctx, action.w, action.f);
      case "models": return this.models(ctx, !!action.fresh);
      case "link": return this.link(ctx, action.c);
      case "dismiss": return this.dismiss(ctx, action.r);
      case "abort": return this.abort(ctx);
      case "confirm": return this.confirm(ctx, action.a, action.say);
    }
  }

  /**
   * The guided launch's task, if one is waiting in this chat and topic. Taken once: a retry of the same message gets
   * the same answer, and any later message is ordinary again.
   */
  takeWizard(chatId: string, threadId: number | undefined, rowId: string): Wizard | undefined {
    const taken = this.store.get<Wizard>(`wizard-taken:${rowId}`);
    if (taken) return taken;
    const key = wizardKey(chatId, threadId);
    const wizard = this.store.get<Wizard>(key);
    if (!wizard || (wizard.group && !this.interactions.current(wizard.group))) return undefined;
    if (this.now() - wizard.at > WIZARD_TTL_MS) { this.store.clear(key); return undefined; }
    this.store.db.transaction(() => {
      this.store.clear(key);
      if (wizard.group) this.interactions.close(wizard.group);
      this.store.set(`wizard-taken:${rowId}`, { ...wizard, at: this.now() });
      enqueueCardEdit(this.store, `${rowId}:wizard-taken`, wizard.cardId, chatId,
        new Doc().title("New task", "received").p("Your task is on its way. Its card follows below.").card(), { priority: 0 });
      // The control card was showing the wizard. The task has been taken, so live updates of the workspace resume.
      const tracked = this.store.get<string>(`control-anchor:${wizard.cardId}`);
      const live = tracked ? this.store.get<{ anchorId: string; view: string; sig: string; pushedAt: number }>(`control-card:${tracked}`) : undefined;
      if (tracked && live) this.store.set(`control-card:${tracked}`, { ...live, view: "card" });
    })();
    return wizard;
  }

  /** Whether a guided launch is waiting for its task here. */
  wizardPending(chatId: string, threadId?: number): boolean {
    const wizard = this.store.get<Wizard>(wizardKey(chatId, threadId));
    return !!wizard && (!wizard.group || this.interactions.current(wizard.group)) && this.now() - wizard.at <= WIZARD_TTL_MS;
  }

  /**
   * Keeps the live dashboard current: the widget's state, or the home card's text, rewritten in place when what it
   * shows has changed. Edits are silent, coalesced, and queued behind anything the owner is waiting for.
   */
  tick(): void {
    const now = this.now();
    const built = new Map<string, Snapshot>();
    const snapshotFor = (chat: string) => built.get(chat) ?? built.set(chat, buildSnapshot(this.store, this.visibleChats(chat), now)).get(chat)!;
    this.controlCards(now, (chat) => snapshotFor(chat));
    for (const chat of this.chats()) {
      const snapshot = () => snapshotFor(chat);
      const record = this.store.get<HomeRecord>(`home:${chat}`);
      if (!record || record.view !== "home" || now - record.touchedAt > LIVE_FOR_MS || now - record.pushedAt < REFRESH_EVERY_MS) continue;
      const anchor = this.store.row(record.anchorId);
      if (anchor?.state !== "done" || this.store.get(`telegram-gone:${record.anchorId}`)) continue;
      const sig = signature(snapshot(), record.filter);
      if (sig === record.sig) continue;
      const id = `home-live:${record.anchorId}:${now}`;
      if (anchorMethod(this.store, record.anchorId) === "sendWidget") {
        enqueueAnchored(this.store, id, record.anchorId, { method: "editMessageWidgetData", feature: "widget", live: true,
          payload: { chat_id: chat, chat_data: encodeWidgetState(widgetState(snapshot())) } }, 20);
      } else {
        const ctx: MissionContext = { chatId: chat, threadId: record.threadId, rowId: id, cardId: record.anchorId, via: "button" };
        enqueueCardEdit(this.store, id, record.anchorId, chat, this.homeCard(ctx, { cardId: record.anchorId, inPlace: true }, snapshot(), record.filter), { priority: 20, live: true });
      }
      this.store.set(`home:${chat}`, { ...record, sig, pushedAt: now });
    }
  }

  prune(): void {
    this.interactions.prune();
    this.store.assertWriter?.();
    const cutoff = this.now() - 24 * 3600_000;
    this.store.db.prepare("DELETE FROM gateway_state WHERE (key LIKE 'wizard:%' OR key LIKE 'wizard-taken:%') AND CAST(json_extract(value,'$.at') AS INTEGER)<?").run(cutoff);
  }

  // ── Views ───────────────────────────────────────────────────────────────────────────────────────────────────────

  private home(ctx: MissionContext, action: { f?: HomeFilter; card?: boolean }): void {
    const now = this.now();
    const snapshot = buildSnapshot(this.store, this.visibleChats(ctx.chatId), now);
    const record = this.store.get<HomeRecord>(`home:${ctx.chatId}`);
    if (ctx.cardId && !action.card) {
      const surface = { cardId: ctx.cardId, inPlace: true };
      this.draw(ctx, surface, this.homeCard(ctx, surface, snapshot, action.f), { view: "home", filter: action.f });
      if (record?.anchorId === ctx.cardId) this.store.set(`home:${ctx.chatId}`, { ...record, view: "home", filter: action.f, sig: signature(snapshot, action.f), pushedAt: now, touchedAt: now });
      return;
    }
    const surface = { cardId: `${ctx.rowId}:home`, inPlace: false };
    const card = this.homeCard(ctx, surface, snapshot, action.f);
    // In a private chat the dashboard is a live widget. Everywhere else, wherever Telegram cannot draw one, and for a
    // filtered view, which the widget's counters do on their own, it is the same dashboard as a card.
    if (isPrivate(ctx.chatId) && !action.card && !action.f && this.store.get<boolean>("telegram-widgets") && telegramFeatureAvailable(this.store, "widget")) {
      const fallback = cardJob(this.store, ctx.chatId, card, { threadId: ctx.threadId, silent: true });
      enqueueTelegram(this.store, surface.cardId, { method: "sendWidget", feature: "widget", fallback,
        payload: { chat_id: ctx.chatId, html: MISSION_WIDGET_HTML, chat_data: encodeWidgetState(widgetState(snapshot)), allow_queries: true,
          caption: `Mission Control · ${snapshot.counts.running} running · ${snapshot.counts.attention} need you · ${snapshot.counts.done} done today`,
          disable_notification: true, ...(ctx.threadId ? { message_thread_id: ctx.threadId } : {}),
          reply_markup: { inline_keyboard: [[this.button(ctx, surface.cardId, "Text view", { k: "home", card: true })]] } } }, 0);
    } else {
      enqueueCard(this.store, surface.cardId, ctx.chatId, card, { threadId: ctx.threadId, silent: true, priority: 0 });
    }
    this.store.set(`home:${ctx.chatId}`, { anchorId: surface.cardId, chatId: ctx.chatId, threadId: ctx.threadId, view: "home", filter: action.f,
      sig: signature(snapshot, action.f), pushedAt: now, touchedAt: now } satisfies HomeRecord);
  }

  private homeCard(ctx: MissionContext, surface: Surface, snapshot: Snapshot, filter?: HomeFilter): Card {
    const { counts, attention, running, done } = snapshot;
    const doc = new Doc().title("Mission Control");
    doc.p({ b: String(counts.running) }, " running · ", { b: String(counts.attention) }, " need you · ", { b: String(counts.done) }, " done today");
    const b = (text: string, action: MissionAction, style?: Button["style"]) => this.button(ctx, surface.cardId, text, action, { style });
    const keyboard: Keyboard = [[
      b(`${filter === "r" ? "● " : ""}Running ${counts.running}`, filter === "r" ? { k: "home" } : { k: "home", f: "r" }),
      b(`${filter === "a" ? "● " : ""}Need you ${counts.attention}`, filter === "a" ? { k: "home" } : { k: "home", f: "a" }),
      b(`${filter === "d" ? "● " : ""}Done ${counts.done}`, filter === "d" ? { k: "home" } : { k: "home", f: "d" }),
    ]];
    if (!filter || filter === "a") {
      doc.h("Needs your attention");
      if (!attention.length) doc.p({ m: "Nothing waiting for you." });
      const shown = attention.slice(0, filter ? 10 : 4);
      for (const item of shown) doc.li({ b: item.name }, ` · ${attentionWord(item)} · ${age(item.at, snapshot.at)} — `, clipText(item.text, 140));
      if (attention.length > shown.length) doc.p({ m: `${attention.length - shown.length} more in the inbox.` });
      pairs(shown.slice(0, filter ? 8 : 3).map((item) => item.kind === "decision"
        ? b(`Answer · ${clipText(item.name, 24)}`, { k: "decision", d: item.decisionId! }, "primary")
        : b(`${item.kind === "failed" ? "Failed" : "Blocked"} · ${clipText(item.name, 22)}`, { k: "card", w: item.trackedId }))).forEach((row) => keyboard.push(row));
    }
    if (!filter || filter === "r") {
      doc.h("Running");
      if (!running.length) doc.p({ m: "No agents running." });
      const shown = running.slice(0, filter ? 12 : 5);
      doc.table(["Workspace", "Model", "For", "Latest"], shown.map((item) => [item.name, item.model ?? item.agent ?? "", age(item.since, snapshot.at), clipText(item.pulse, 70)]));
      if (running.length > shown.length) doc.p({ m: `${running.length - shown.length} more running.` });
      pairs(shown.slice(0, filter ? 10 : 4).map((item) => b(clipText(item.name, 28), { k: "card", w: item.trackedId }))).forEach((row) => keyboard.push(row));
    }
    if ((!filter && done.length) || filter === "d") {
      doc.h("Done today");
      if (!done.length) doc.p({ m: "Nothing finished in the last 24 hours." });
      const shown = done.slice(0, filter ? 12 : 3);
      for (const item of shown) doc.li({ b: item.name }, ` · ${age(item.since, snapshot.at)} ago`);
      if (filter) pairs(shown.slice(0, 10).map((item) => b(clipText(item.name, 28), { k: "card", w: item.trackedId }))).forEach((row) => keyboard.push(row));
    }
    keyboard.push([b("+ New task", { k: "new" }, "primary"), b("Workspaces", { k: "workspaces" })]);
    keyboard.push([b("Inbox", { k: "inbox" }), b("Activity", { k: "activity" }), b("↻", filter ? { k: "home", f: filter } : { k: "home" })]);
    return doc.card(keyboard);
  }

  private inbox(ctx: MissionContext): void {
    const snapshot = buildSnapshot(this.store, this.visibleChats(ctx.chatId), this.now());
    const surface = this.surface(ctx);
    const b = (text: string, action: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) => this.button(ctx, surface.cardId, text, action, options);
    const doc = new Doc().title("Inbox", snapshot.attention.length ? `${snapshot.attention.length} waiting` : "clear");
    if (!snapshot.attention.length) doc.p({ m: "Nothing needs you. Questions, failures and blocked work show up here." });
    const keyboard: Keyboard = [];
    for (const item of snapshot.attention.slice(0, 8)) {
      doc.li({ b: item.name }, ` · ${attentionWord(item)} · ${age(item.at, snapshot.at)} — `, clipText(item.text, 160));
      keyboard.push(item.kind === "decision"
        ? [b(`Answer · ${clipText(item.name, 28)}`, { k: "decision", d: item.decisionId! }, { style: "primary" })]
        : [b(`Open · ${clipText(item.name, 22)}`, { k: "card", w: item.trackedId }), b("Dismiss", { k: "dismiss", r: item.rowId! }, { mutation: true })]);
    }
    if (snapshot.attention.length > 8) doc.p({ m: `${snapshot.attention.length - 8} more. Answer or dismiss these to see them.` });
    keyboard.push([b("← Home", { k: "home" })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private activity(ctx: MissionContext, hours: number): void {
    const now = this.now();
    const surface = this.surface(ctx);
    const visible = new Map(this.cloudWorkspaces(ctx, true).map((ws) => [ws.id, ws]));
    const since = now - hours * 3600_000;
    const workspaceIds = [...visible.keys()];
    const entries = activityTotals(this.store, since, workspaceIds);
    const doc = new Doc().title("Activity", `last ${hoursLabel(hours)}`);
    const count = (kinds: ActivityKind[]) => entries.reduce((sum, entry) => sum + (kinds.includes(entry.kind) ? entry.total : 0), 0);
    const totals = [[count(["finished"]), "finished"], [count(["failed"]), "failed"], [count(["started"]), "started"],
      [count(["sent", "resumed", "recovered"]), "follow-ups"], [count(["canceled", "stopped"]), "stopped"]] as const;
    const said = totals.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`);
    doc.p(said.length ? said.join(" · ") : "Nothing happened in this window.");
    const byWorkspace = new Map<string, typeof entries>();
    for (const entry of entries) byWorkspace.set(entry.workspaceId, [...(byWorkspace.get(entry.workspaceId) ?? []), entry]);
    const rows = [...byWorkspace.entries()].sort((a, b) => b[1][0].at - a[1][0].at).slice(0, 12).map(([id, list]) => {
      const ws = visible.get(id)!;
      const summary = list.map(({ kind, total }) => total > 1 ? `${total} ${kind}` : kind).join(", ");
      return [ws.conductorWorkspaceName ?? ws.name, summary, `${age(list[0].at, now)} ago`];
    });
    doc.table(["Workspace", "What happened", "Last"], rows);
    const failures = activitySince(this.store, since, { workspaceIds, kind: "failed", limit: 5 }).filter(entry => entry.detail)
      .map((entry) => `${visible.get(entry.workspaceId)?.name ?? "workspace"}: ${clipText(entry.detail, 160)}`);
    doc.details("Failures", failures);
    // What each workspace last said in the window: the summary in the agents' own words.
    const replies = [...byWorkspace.keys()].map((id) => ({ ws: visible.get(id)!, reply: this.store.get<{ at: number; text: string }>(`latest-reply:${id}`) }))
      .filter(({ reply }) => reply && reply.at >= now - hours * 3600_000 && telegramReplyText(reply.text))
      .sort((a, b) => b.reply!.at - a.reply!.at).slice(0, 6)
      .map(({ ws, reply }) => `${ws.conductorWorkspaceName ?? ws.name}: ${clipText(telegramReplyText(reply!.text), 180)}`);
    doc.details("Latest replies", replies);
    const b = (text: string, action: MissionAction) => this.button(ctx, surface.cardId, text, action);
    this.draw(ctx, surface, doc.card([
      [b(`${hours === 6 ? "● " : ""}6h`, { k: "activity", h: 6 }), b(`${hours === 24 ? "● " : ""}24h`, { k: "activity", h: 24 }), b(`${hours === 168 ? "● " : ""}7d`, { k: "activity", h: 168 })],
      [b("← Home", { k: "home" })],
    ]));
  }

  private async workspaces(ctx: MissionContext, action: { f?: ListFilter; p?: number; q?: string }): Promise<void> {
    const filter = action.f ?? "active";
    const surface = this.surface(ctx);
    const b = (text: string, next: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) => this.button(ctx, surface.cardId, text, next, options);
    const query = action.q?.toLowerCase();
    const matches = (name: string) => !query || name.toLowerCase().includes(query);
    type Row = { label: string; detail: string; action: MissionAction; mutation?: boolean; verb?: string };
    let rows: Row[] = [];
    let note: string | undefined;
    if (filter === "archived") {
      rows = this.archivedWorkspaces(ctx).filter((ws) => matches(ws.conductorWorkspaceName ?? ws.name)).map((ws) => ({
        label: ws.conductorWorkspaceName ?? ws.name, detail: `archived ${age(Date.parse(ws.archivedAt ?? "") || undefined, this.now())} ago`,
        action: { k: "life", w: ws.id, op: "restore" }, mutation: true, verb: "Restore" }));
    } else if (filter === "conductor") {
      try {
        const followed = new Set(this.store.bindings().map(({ binding }) => binding.workspaceId));
        const me = this.store.get<string>("conductor-user-id");
        const routerId = this.store.get<{ workspaceId: string }>("router-binding")?.workspaceId;
        const remote = (await this.engine.api.listWorkspaces({ creator: me }))
          .filter((ws) => (!me || ws.creatorId === me) && ws.id !== routerId && !followed.has(ws.id) && !ws.archivedAt && !["archived", "deleted"].includes(ws.state ?? ""));
        rows = remote.filter((ws) => matches(ws.name)).map((ws) => ({ label: ws.name, detail: ws.state ?? "in Conductor",
          action: { k: "link", c: ws.id }, mutation: true, verb: "Link" }));
        note = "Workspaces you started in the Conductor app that this chat does not follow yet. Link one to follow and control it here.";
      } catch (error) {
        if (error instanceof ConductorApiError && error.retryable && ctx.via !== "widget") throw error;
        note = "Conductor did not answer, so only workspaces followed here are listed.";
      }
    } else {
      rows = this.cloudWorkspaces(ctx).map((ws) => workItem(this.store, ws)).filter((item) => matches(item.name))
        .sort((a, c) => rank(a) - rank(c) || (c.pulseAt ?? c.since ?? 0) - (a.pulseAt ?? a.since ?? 0))
        .map((item) => ({ label: item.name, detail: [statusWord(item.status, !!this.store.get(`sleeping:${item.trackedId}`)), item.model].filter(Boolean).join(" · "),
          action: { k: "card", w: item.trackedId } }));
    }
    const pages = Math.max(1, Math.ceil(rows.length / 8));
    const page = Math.min(Math.max(0, action.p ?? 0), pages - 1);
    const shown = rows.slice(page * 8, page * 8 + 8);
    const doc = new Doc().title("Workspaces", `${filter === "active" ? "followed" : filter === "archived" ? "archived" : "in Conductor"}${query ? ` · “${action.q}”` : ""}`);
    if (note) doc.p({ m: note });
    if (!rows.length) doc.p({ m: query ? "Nothing matches." : filter === "archived" ? "Nothing archived." : filter === "conductor" ? "Every workspace you started is followed here." : "No workspaces yet. Start one with + New task." });
    doc.table(["Workspace", "State"], shown.map((row) => [row.label, row.detail]));
    if (pages > 1) doc.p({ m: `Page ${page + 1} of ${pages}` });
    const keyboard: Keyboard = shown.map((row) => [b(`${row.verb ? `${row.verb} · ` : ""}${clipText(row.label, 34)}`, row.action, { mutation: row.mutation })]);
    const nav: Button[] = [];
    if (page > 0) nav.push(b("‹ Prev", { k: "workspaces", f: filter, p: page - 1, q: action.q }));
    if (page < pages - 1) nav.push(b("Next ›", { k: "workspaces", f: filter, p: page + 1, q: action.q }));
    if (nav.length) keyboard.push(nav);
    keyboard.push([b(`${filter === "active" ? "● " : ""}Followed`, { k: "workspaces" }), b(`${filter === "archived" ? "● " : ""}Archived`, { k: "workspaces", f: "archived" }),
      b(`${filter === "conductor" ? "● " : ""}In Conductor`, { k: "workspaces", f: "conductor" })]);
    keyboard.push([b("← Home", { k: "home" })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private workspaceCard(ctx: MissionContext, trackedId: string): void {
    const surface = this.surface(ctx);
    const ws = this.workspace(ctx, trackedId, true);
    if (!ws) { this.gone(ctx, surface); return; }
    const attention = buildSnapshot(this.store, this.visibleChats(ctx.chatId), this.now()).attention.filter((entry) => entry.trackedId === ws.id);
    const control = !!this.store.get<string>(`control-anchor:${surface.cardId}`);
    this.draw(ctx, surface, this.renderWorkspace(ctx, surface, ws, attention, control), { view: "card" });
  }

  /** The workspace control card: what runs, what it last said, and every control for it. */
  private renderWorkspace(ctx: MissionContext, surface: Surface, ws: Workspace, attention: AttentionItem[], control = false): Card {
    const item = workItem(this.store, ws);
    const binding = this.store.binding(ws.id);
    const sleeping = !!this.store.get(`sleeping:${ws.id}`);
    const stopped = !!this.store.get(`stop:${ws.id}`) || !!binding?.stopped;
    const status = ws.archivedAt ? "archived" : stopped && ws.status !== "running" ? "stopped" : ws.status;
    const doc = new Doc().title(item.name, statusWord(status, sleeping));
    const model = item.model ? providerLabel({ agent: (item.agent ?? "claude") as Provider["agent"], model: item.model, effort: item.effort, fastMode: item.fastMode }) : undefined;
    doc.p(model ?? "No model yet", item.since ? ` · ${ws.status === "running" ? "running for" : "last turn"} ${age(item.since, this.now())}` : "");
    if (item.pulse) doc.quote(item.pulse);
    for (const entry of attention.slice(0, 2)) doc.p({ b: entry.kind === "decision" ? "Question: " : `${attentionWord(entry)}: ` }, clipText(entry.text, 200));
    if (item.prUrl) doc.p({ a: "Pull request", href: item.prUrl });
    const b = (text: string, action: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) =>
      this.button(ctx, surface.cardId, text, action, { ...options, workspaceId: ws.id });
    const keyboard: Keyboard = [];
    for (const entry of attention.filter((d) => d.kind === "decision").slice(0, 1)) keyboard.push([b("Answer the question", { k: "decision", d: entry.decisionId! }, { style: "primary" })]);
    if (ws.archivedAt) {
      keyboard.push([b("Restore", { k: "life", w: ws.id, op: "restore" }, { style: "success", mutation: true })]);
    } else if (binding) {
      keyboard.push([b("Preview", { k: "preview", w: ws.id }), b("Latest reply", { k: "latest", w: ws.id })]);
      keyboard.push([b("Threads", { k: "threads", w: ws.id }), b("New agent", { k: "new", w: ws.id })]);
      keyboard.push([b("Review", { k: "review", w: ws.id }, { mutation: true }), b("More ›", { k: "more", w: ws.id })]);
      keyboard.push(stopped || sleeping
        ? [b("Resume", { k: "life", w: ws.id, op: "resume" }, { style: "success", mutation: true })]
        : [b("Cancel turn", { k: "life", w: ws.id, op: "cancel" }, { style: "danger" }), b("Stop all", { k: "life", w: ws.id, op: "stop" }, { style: "danger" })]);
    } else {
      doc.p({ m: "This is preserved local history with no Conductor cloud session." });
    }
    // A topic's own card stays about its workspace; elsewhere the card leads back to the dashboard and into the topic.
    if (!control) {
      const topic = topicLink(ws, this.store.get<string>("telegram-bot-username"));
      keyboard.push(topic ? [b("← Home", { k: "home" }), { text: "Open topic", url: topic }] : [b("← Home", { k: "home" })]);
    }
    return doc.card(keyboard);
  }

  /**
   * A workspace topic opened for new work gets its control card, and the card keeps up with the workspace: its state,
   * model and latest progress, rewritten in place, silently, at most every half minute.
   */
  private controlCards(now: number, snapshot: (chat: string) => Snapshot): void {
    const due = this.store.db.prepare("SELECT key,value FROM gateway_state WHERE key LIKE 'control-card-due:%'").all() as Array<{ key: string; value: string }>;
    for (const { key, value } of due) {
      const ws = this.known(key.slice("control-card-due:".length));
      if (!ws || now - Number(JSON.parse(value)) > 24 * 3600_000) { this.store.clear(key); continue; }
      if (!ws.telegramThreadId) continue; // Its topic is still being opened.
      const cardId = `control:${ws.id}`;
      const ctx: MissionContext = { chatId: ws.telegramChatId, threadId: ws.telegramThreadId, rowId: cardId, via: "button" };
      this.store.db.transaction(() => {
        this.store.set(`control-anchor:${cardId}`, ws.id);
        const surface = { cardId, inPlace: false };
        const attention = snapshot(ws.telegramChatId).attention.filter((entry) => entry.trackedId === ws.id);
        enqueueCard(this.store, cardId, ws.telegramChatId, this.renderWorkspace(ctx, surface, ws, attention, true),
          { threadId: ws.telegramThreadId, workspaceId: ws.id, silent: true, priority: 20 });
        this.store.set(`control-card:${ws.id}`, { anchorId: cardId, view: "card", sig: workspaceSignature(this.store, ws, attention), pushedAt: now });
        this.store.clear(key);
      })();
    }
    const cards = this.store.db.prepare("SELECT key,value FROM gateway_state WHERE key LIKE 'control-card:%'").all() as Array<{ key: string; value: string }>;
    for (const { key, value } of cards) {
      const record = JSON.parse(value) as { anchorId: string; view: "card" | "away"; sig: string; pushedAt: number };
      const ws = this.known(key.slice("control-card:".length));
      if (!ws) { this.store.clear(key); this.store.clear(`control-anchor:${record.anchorId}`); continue; }
      if (record.view !== "card" || now - record.pushedAt < 30_000 || this.store.row(record.anchorId)?.state !== "done" || this.store.get(`telegram-gone:${record.anchorId}`)) continue;
      const attention = snapshot(ws.telegramChatId).attention.filter((entry) => entry.trackedId === ws.id);
      const sig = workspaceSignature(this.store, ws, attention);
      if (sig === record.sig) continue;
      const id = `control-live:${ws.id}:${now}`;
      const ctx: MissionContext = { chatId: ws.telegramChatId, threadId: ws.telegramThreadId ?? undefined, rowId: id, cardId: record.anchorId, via: "button" };
      enqueueCardEdit(this.store, id, record.anchorId, ws.telegramChatId, this.renderWorkspace(ctx, { cardId: record.anchorId, inPlace: true }, ws, attention, true),
        { priority: 20, workspaceId: ws.id, live: true });
      this.store.set(key, { ...record, sig, pushedAt: now });
    }
  }

  private async more(ctx: MissionContext, trackedId: string): Promise<void> {
    const surface = this.surface(ctx);
    const ws = this.workspace(ctx, trackedId);
    const binding = ws ? this.store.binding(ws.id) : undefined;
    if (!ws || !binding) { this.gone(ctx, surface); return; }
    const remote = await this.engine.reads.workspace(binding.workspaceId).catch(() => undefined);
    const doc = new Doc().title(ws.conductorWorkspaceName ?? ws.name, "more");
    if (remote) doc.p(`Conductor: ${remote.state ?? "ready"}`, remote.lifecycleStep ? ` · ${remote.lifecycleStep}` : "");
    const b = (text: string, action: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) =>
      this.button(ctx, surface.cardId, text, action, { ...options, workspaceId: ws.id });
    const sleeping = remote?.state === "sleeping" || !!this.store.get(`sleeping:${ws.id}`);
    const keyboard: Keyboard = [
      [sleeping ? b("Wake and continue", { k: "life", w: ws.id, op: "resume" }, { style: "success", mutation: true }) : b("Sleep", { k: "life", w: ws.id, op: "sleep" }),
        b("Archive", { k: "life", w: ws.id, op: "archive" }, { style: "danger" })],
      [b("Sections", { k: "sections", w: ws.id }), b("Files", { k: "files", w: ws.id })],
    ];
    if (remote?.deepLink) keyboard.push([{ text: "Copy Conductor link", copy_text: { text: remote.deepLink.slice(0, 256) } }]);
    keyboard.push([b("← Back", { k: "card", w: ws.id })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private decision(ctx: MissionContext, decisionId: number): void {
    const surface = this.surface(ctx);
    const decision = getDecision(decisionId);
    const ws = decision ? this.workspace(ctx, decision.workspaceId, true) : undefined;
    if (!decision || !ws) { this.gone(ctx, surface, "That question is no longer here."); return; }
    const name = ws.conductorWorkspaceName ?? ws.name;
    const doc = new Doc().title("Question", name).quote(decision.question);
    const b = (text: string, action: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) =>
      this.button(ctx, surface.cardId, text, action, { ...options, workspaceId: ws.id });
    const keyboard: Keyboard = [];
    if (decision.answeredAt) doc.p({ b: "Answered: " }, clipText(decision.answer, 300));
    else {
      const asked = sqliteTime(decision.createdAt);
      doc.p({ m: `Asked ${asked ? `${age(asked, this.now())} ago` : "earlier"}. ${surface.inPlace ? `Tap an answer, or send /answer ${decision.id} <your answer>.` : "Tap an answer, or reply to this message with your own."}` });
      for (const [i, option] of decisionOptions(decision).slice(0, 10).entries()) keyboard.push([b(clipText(option, 40), { k: "answer", d: decision.id, o: i }, { mutation: true })]);
    }
    keyboard.push([b("Open workspace", { k: "card", w: ws.id }), b("← Inbox", { k: "inbox" })]);
    this.draw(ctx, surface, doc.card(keyboard), { decisionId: decision.answeredAt ? undefined : decision.id });
  }

  private answerDecision(ctx: MissionContext, decisionId: number, option: number): void {
    const { result } = this.recordAnswer(ctx, decisionId, option);
    if (result === "gone") { this.gone(ctx, this.surface(ctx), "That question is no longer here."); return; }
    this.decision(ctx, decisionId);
  }

  /** Records a tapped answer once. An answer already given stands. */
  private recordAnswer(ctx: { chatId: string }, decisionId: number, option: number): { result: "answered" | "already" | "gone"; choice?: string } {
    const decision = getDecision(decisionId);
    if (!decision || !this.workspace(ctx, decision.workspaceId)) return { result: "gone" };
    if (decision.answeredAt) return { result: "already", choice: decision.answer ?? undefined };
    const choice = decisionOptions(decision)[option];
    if (choice === undefined) return { result: "gone" };
    answerDecision(decision.id, choice);
    return { result: "answered", choice };
  }

  private async latest(ctx: MissionContext, trackedId: string): Promise<void> {
    const ws = this.workspace(ctx, trackedId, true);
    if (!ws) { this.gone(ctx, this.surface(ctx, true, "latest")); return; }
    const latest = this.store.get<{ at: number; text: string; label?: string }>(`latest-reply:${ws.id}`);
    const name = ws.conductorWorkspaceName ?? ws.name;
    const text = latest ? telegramReplyText(latest.text) : "";
    const when = latest ? ` · ${age(latest.at, this.now())} ago` : "";
    // The heading is part of the Markdown, so the text version is cut where Telegram counts, with every tag closed.
    const markdown = `**Latest reply · ${clipText(name, 80).replace(/[*_`[\]]/g, "")}**${when}\n\n${text}`;
    const card: Card = text
      ? { markdown: markdown.slice(0, 30_000), html: markdownToTelegramChunks(markdown)[0] ?? "" }
      : new Doc().title("Latest reply", name).p({ m: "No reply from this workspace yet." }).card();
    // A lookup in a group is shown only to the owner, where Telegram can; anywhere else it is a message of its own.
    if (await this.ephemeral(ctx, card)) return;
    const surface = this.surface(ctx, true, "latest");
    this.draw(ctx, surface, { ...card, keyboard: [[this.button(ctx, surface.cardId, "Open workspace", { k: "card", w: ws.id })]] });
  }

  private async threads(ctx: MissionContext, trackedId: string, archived: boolean, requestedPage = 0): Promise<void> {
    const surface = this.surface(ctx);
    const ws = this.workspace(ctx, trackedId);
    const binding = ws ? this.store.binding(ws.id) : undefined;
    if (!ws || !binding) { this.gone(ctx, surface); return; }
    const sessions = archived ? (await this.engine.reads.sessions(binding.workspaceId, { includeArchived: true })).filter((s) => s.archivedAt)
      : (await this.engine.reads.sessions(binding.workspaceId)).filter((s) => !s.archivedAt);
    const selected = this.store.get<string>(`selected-thread:${ws.id}`) ?? binding.sessionId;
    const doc = new Doc().title(ws.conductorWorkspaceName ?? ws.name, archived ? "archived threads" : "threads");
    doc.p({ m: archived ? "Reopen a thread to continue it." : "● marks the thread your messages go to. This choice is separate from the tab open in Conductor." });
    const b = (text: string, action: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) =>
      this.button(ctx, surface.cardId, text, action, { ...options, workspaceId: ws.id });
    const keyboard: Keyboard = [];
    const pages = Math.ceil(sessions.length / PAGE);
    const page = Math.max(0, Math.min(requestedPage, pages - 1));
    for (const session of sessions.slice(page * PAGE, (page + 1) * PAGE)) {
      const label = threadLabel(session.name, session.model ?? session.resolvedModel);
      doc.li(session.id === selected ? "● " : "", { b: label });
      keyboard.push(archived
        ? [b(`Reopen · ${clipText(label, 30)}`, { k: "thread", w: ws.id, s: session.id, op: "reopen" }, { mutation: true })]
        : [b(`${session.id === selected ? "● " : ""}${clipText(label, 30)}`, { k: "thread", w: ws.id, s: session.id, op: "select" }, { mutation: true }),
          b("Archive", { k: "thread", w: ws.id, s: session.id, op: "archive" })]);
    }
    const nav: Button[] = [];
    if (page > 0) nav.push(b("‹ Prev", { k: "threads", w: ws.id, arc: archived, pg: page - 1 }));
    if (page + 1 < pages) nav.push(b("Next ›", { k: "threads", w: ws.id, arc: archived, pg: page + 1 }));
    if (nav.length) {
      doc.p({ m: `Page ${page + 1} of ${pages}` });
      keyboard.push(nav);
    }
    if (!sessions.length) doc.p({ m: archived ? "No archived threads." : "No open threads." });
    keyboard.push([b("+ New agent", { k: "new", w: ws.id }, { style: "primary" }), archived ? b("Open threads", { k: "threads", w: ws.id }) : b("Archived", { k: "threads", w: ws.id, arc: true })]);
    keyboard.push([b("← Back", { k: "card", w: ws.id })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private async thread(ctx: MissionContext, action: { w: string; s: string; op: "select" | "archive" | "reopen"; go?: boolean }): Promise<void> {
    const ws = this.workspace(ctx, action.w);
    const binding = ws ? this.store.binding(ws.id) : undefined;
    if (!ws || !binding) { this.gone(ctx, this.surface(ctx)); return; }
    const session = await this.engine.reads.session(action.s);
    const status = await this.engine.reads.sessionStatus(action.s);
    if (status.workspaceId !== binding.workspaceId) throw new Error("That thread belongs to another workspace.");
    const label = threadLabel(session.name, session.model ?? session.resolvedModel);
    if (action.op === "archive" && !action.go) {
      this.confirm(ctx, { k: "thread", ...action, go: true }, `Archive the thread ${label} in ${ws.conductorWorkspaceName ?? ws.name}? Anything queued for it is canceled. You can reopen it later.`);
      return;
    }
    if (action.op === "select") {
      if (session.archivedAt) { this.say(ctx, "That thread is archived. Reopen it first."); return; }
      const provider = binding.synced ? nativeSessionProvider(session) : undefined;
      this.store.db.transaction(() => {
        this.store.bind(ws.id, { ...this.store.binding(ws.id)!, ...provider, sessionId: session.id });
        this.store.set(`selected-thread:${ws.id}`, session.id);
      })();
    } else if (action.op === "archive") {
      await this.engine.api.archiveSession(session.id);
      const state = this.store.get<Record<string, unknown>>(`session:${session.id}`);
      if (state) this.store.set(`session:${session.id}`, { ...state, stopped: true, terminal: true });
      // Telegram never keeps pointing at a thread that is gone: the newest open one takes over.
      if ((this.store.get<string>(`selected-thread:${ws.id}`) ?? binding.sessionId) === session.id) {
        const next = (await this.engine.reads.sessions(binding.workspaceId)).filter((s) => !s.archivedAt && s.id !== session.id)
          .sort((a, b) => (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0))[0];
        if (next) this.store.db.transaction(() => {
          this.store.bind(ws.id, { ...this.store.binding(ws.id)!, ...(binding.synced ? safeProvider(next) : {}), sessionId: next.id });
          this.store.set(`selected-thread:${ws.id}`, next.id);
        })();
      }
    } else {
      await this.engine.api.unarchiveSession(session.id);
    }
    recordActivity(this.store, { key: `thread:${ctx.rowId}`, workspaceId: ws.id, sessionId: session.id, kind: "thread", detail: `${action.op} ${label}` });
    // A confirmation card becomes the receipt; a thread list redraws itself.
    if (action.go && ctx.cardId) { this.receipt(ctx, `Archived the thread ${label}.`, ws.id); return; }
    await this.threads(ctx, ws.id, false);
  }

  private async wizard(ctx: MissionContext, action: { p?: string; w?: string; m?: Provider; ag?: Provider["agent"]; step?: "effort"; pg?: number }): Promise<void> {
    // Only the last step, which asks for the task, leaves a launch armed. Change model and Back must not.
    const scope = wizardKey(ctx.chatId, ctx.threadId);
    // Reserve an opening request once. An older lookup retry must never replace a more recent picker.
    const previous = ctx.group ?? this.interactions.opening(scope, ctx.rowId);
    const current = () => this.interactions.current(previous, ctx.rowId);
    if (!current()) return;
    this.store.clear(scope);
    const group = { scope, generation: ctx.rowId };
    const surface = this.surface(ctx);
    const b = (text: string, next: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) => this.button(ctx, surface.cardId, text, next, { ...options, group });
    const ws = action.w ? this.workspace(ctx, action.w) : undefined;
    if (action.w && (!ws || !this.store.binding(ws.id))) { this.gone(ctx, surface); return; }
    const projects = await this.engine.catalog.projects();
    if (!current()) return;
    const project = action.p ? projects.find((p) => p.id === action.p) : ws ? projects.find((p) => p.id === this.store.binding(ws.id)!.projectId) : undefined;
    const title = ws ? `New agent · ${ws.conductorWorkspaceName ?? ws.name}` : `New task${project ? ` · ${project.name}` : ""}`;
    const doc = new Doc().title(title);
    // Step 1: where.
    if (!ws && !project) {
      this.interactions.begin(scope, ctx.rowId);
      const ordered = this.recentProjects(ctx, projects);
      const page = Math.max(0, action.pg ?? 0);
      const shown = ordered.slice(page * PAGE, page * PAGE + PAGE);
      doc.p("Choose a project.");
      if (!projects.length) doc.p({ m: "This Conductor key cannot see any projects." });
      const keyboard: Keyboard = pairs(shown.map((p) => b(clipText(projectLabel(p), 30), { k: "new", p: p.id })));
      const nav: Button[] = [];
      if (page > 0) nav.push(b("‹ Prev", { k: "new", pg: page - 1 }));
      if ((page + 1) * PAGE < ordered.length) nav.push(b("More ›", { k: "new", pg: page + 1 }));
      if (nav.length) keyboard.push(nav);
      keyboard.push([b("Cancel", { k: "abort" })]);
      this.draw(ctx, surface, doc.card(keyboard));
      return;
    }
    const catalog = this.engine.models;
    const snapshot = await catalog.snapshot();
    if (!current()) return;
    this.interactions.begin(scope, ctx.rowId);
    // Step 2: which model.
    if (!action.m) {
      const choices = catalog.choices(snapshot).filter((choice) => !action.ag || choice.agent === action.ag);
      const page = Math.max(0, action.pg ?? 0);
      const shown = choices.slice(page * PAGE, page * PAGE + PAGE);
      doc.p("Choose a model. Favorites from Conductor come first, then the gateway's configured order.");
      if (snapshot.stale) doc.p({ m: "Conductor's model list could not be refreshed; this is the last one it gave." });
      if (snapshot.source === "gateway") doc.p({ m: "Conductor's live model list is unavailable, so only the configured models are offered." });
      if (!choices.length) doc.p({ m: action.ag ? `${action.ag} has no models available here.` : "No models are available." });
      const keyboard: Keyboard = shown.map((choice) => {
        const provider: Provider = { agent: choice.agent, model: choice.model, effort: choice.effort, ...(choice.fastMode ? { fastMode: true } : {}) };
        const tag = choice.favorite ? "★ " : sameProvider(provider, catalog.primary) ? "● " : "";
        return [b(`${tag}${providerLabel(provider)}`, { k: "new", p: project?.id, w: ws?.id, m: provider }, { mutation: true })];
      });
      const nav: Button[] = [];
      if (page > 0) nav.push(b("‹ Prev", { k: "new", p: project?.id, w: ws?.id, ag: action.ag, pg: page - 1 }));
      if ((page + 1) * PAGE < choices.length) nav.push(b("More models ›", { k: "new", p: project?.id, w: ws?.id, ag: action.ag, pg: page + 1 }));
      if (nav.length) keyboard.push(nav);
      keyboard.push([ws ? b("← Back", { k: "card", w: ws.id }) : b("← Projects", { k: "new" }), b("Cancel", { k: "abort" })]);
      this.draw(ctx, surface, doc.card(keyboard));
      return;
    }
    const checked = catalog.validate(snapshot, action.m);
    if (!checked.ok) {
      doc.p(checked.reason);
      this.draw(ctx, surface, doc.card([[b("Choose another model", { k: "new", p: project?.id, w: ws?.id })], [b("Cancel", { k: "abort" })]]));
      return;
    }
    const provider = checked.provider;
    const agent = catalog.agent(snapshot, provider.agent);
    // Step 2b: effort, when asked for.
    if (action.step === "effort" && agent?.efforts.length) {
      doc.p(`How hard should ${provider.model} think?`);
      const keyboard = pairs(agent.efforts.map((effort) => b(`${effort === provider.effort ? "● " : ""}${effort}`, { k: "new", p: project?.id, w: ws?.id, m: { ...provider, effort } }, { mutation: true })));
      keyboard.push([b("← Back", { k: "new", p: project?.id, w: ws?.id, m: provider })]);
      this.draw(ctx, surface, doc.card(keyboard));
      return;
    }
    // Step 3: the task itself, as the next message.
    const wizard: Wizard = { group, kind: ws ? "thread" : "workspace", projectId: project?.id, trackedId: ws?.id, provider, cardId: surface.cardId,
      chatId: ctx.chatId, threadId: ctx.threadId, at: this.now() };
    this.store.set(wizardKey(ctx.chatId, ctx.threadId), wizard);
    doc.p({ b: "Model: " }, providerLabel(provider));
    doc.p(ws ? "Send the new agent's task as your next message here." : "Send the task as your next message here.", " Text, voice notes, photos, videos and files all work.");
    const keyboard: Keyboard = [];
    const tune: Button[] = [];
    if (provider.agent !== "cursor" && (agent?.efforts.length ?? 0) > 1) tune.push(b(`Effort: ${provider.effort}`, { k: "new", p: project?.id, w: ws?.id, m: provider, step: "effort" }));
    if (agent?.fastModeModels.includes(provider.model)) tune.push(b(`Fast mode: ${provider.fastMode ? "on" : "off"}`, { k: "new", p: project?.id, w: ws?.id, m: { ...provider, fastMode: !provider.fastMode } }, { mutation: true }));
    if (tune.length) keyboard.push(tune);
    keyboard.push([b("Change model", { k: "new", p: project?.id, w: ws?.id }), b("Cancel", { k: "abort" })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private async lifecycle(ctx: MissionContext, action: { w: string; op: Lifecycle; s?: string; go?: boolean; prompt?: string; cancelTurnKey?: string; cancelNativeId?: string | null }): Promise<void> {
    const ws = this.workspace(ctx, action.w, action.op === "restore");
    const binding = ws ? this.store.binding(ws.id) : undefined;
    if (!ws) { this.gone(ctx, this.surface(ctx, true, "life")); return; }
    if (!binding) { this.refuse(ctx, "This workspace has no Conductor cloud session to control."); return; }
    const name = ws.conductorWorkspaceName ?? ws.name;
    if (action.op === "restore" && !ws.archivedAt) { this.refuse(ctx, `${name} is not archived.`); return; }
    if (action.op !== "restore" && ws.archivedAt) { this.refuse(ctx, `${name} is archived. Restore it first.`); return; }
    if (DISRUPTIVE.has(action.op) && !action.go) {
      if (action.op === "cancel" && action.s) {
        // A named thread: the reply was to its message. Its own name goes in the question.
        const thread = (await this.threadStates(binding.workspaceId)).find((entry) => entry.id === action.s);
        if (!thread?.working) { this.refuse(ctx, `Nothing is running in ${thread?.label ?? "this thread"}. Nothing was canceled.`); return; }
        this.confirm(ctx, { k: "life", ...action, ...thread.turn, go: true }, `Cancel the current turn of ${thread.label} in ${name}? Other agents keep running.`);
        return;
      }
      if (action.op === "cancel") {
        // Which agent: one cancel names one thread, and the others keep running.
        const threads = await this.threadStates(binding.workspaceId);
        const working = threads.filter((thread) => thread.working);
        if (!working.length) { this.refuse(ctx, `Nothing is running in ${name}. Nothing was canceled.`); return; }
        if (working.length > 1) {
          const surface = this.surface(ctx, true, "confirm");
          const group = this.interactions.begin(`confirm:${ctx.chatId}:${ws.id}:cancel`, ctx.rowId);
          const doc = new Doc().title("Cancel which agent?", name).p("Only the turn you pick is canceled. The other agents keep running.");
          const keyboard = working.map((thread) => [this.button(ctx, surface.cardId, `Cancel · ${clipText(thread.label, 34)}`,
            { k: "life", w: ws.id, op: "cancel", s: thread.id, ...thread.turn, go: true }, { group, style: "danger", mutation: true, workspaceId: ws.id })]);
          keyboard.push([this.button(ctx, surface.cardId, "Keep them running", { k: "abort" }, { group })]);
          this.draw(ctx, surface, doc.card(keyboard), { plain: true });
          return;
        }
        action = { ...action, s: working[0].id, ...working[0].turn };
        this.confirm(ctx, { k: "life", ...action, go: true }, `Cancel the current turn of ${working[0].label} in ${name}? Other agents keep running.`);
        return;
      }
      const question = {
        cancel: `Cancel the current turn in ${name}? Other agents keep running.`,
        stop: `Stop every agent in ${name}? Running turns are canceled. Nothing is deleted, and /resume continues later.`,
        sleep: `Put ${name} to sleep? Running turns are canceled. The next message wakes it.`,
        archive: `Archive ${name}? Its agents stop and its topic closes. /restore brings it back.`,
      }[action.op as "cancel" | "stop" | "sleep" | "archive"];
      this.confirm(ctx, { k: "life", ...action, go: true }, question);
      return;
    }
    const acknowledgement = {
      cancel: "Canceling the current turn.", stop: "Stop requested. Confirming with Conductor.", sleep: "Putting the workspace to sleep.",
      archive: "Archiving. Confirming with Conductor.", restore: "Restoring the workspace.", resume: "Resuming.",
    }[action.op];
    const statusId = this.acknowledge(ctx, acknowledgement, !!action.go);
    const id = `${ctx.rowId}:${action.op}`;
    if (action.op === "resume") {
      // Wake is offered when Conductor itself reports sleeping, even if this gateway did not put the workspace to sleep.
      const locallyAsleep = !!this.store.get(`stop:${ws.id}`) || !!binding.stopped || !!this.store.get(`sleeping:${ws.id}`);
      if (!locallyAsleep) {
        const remote = await this.engine.reads.workspace(binding.workspaceId).catch(() => undefined);
        if (remote?.state === "sleeping") this.store.set(`sleeping:${ws.id}`, this.now());
      }
      const result = this.engine.resume(id, ws.id, { prompt: action.prompt, sessionId: action.s, statusId, telegramMessageId: ctx.telegramMessageId, telegramChatId: ctx.chatId });
      const said = { queued: undefined, busy: "Still settling the last stop. Try again in a moment.",
        "not-stopped": `${name} is not stopped or sleeping. Send it a message to continue.`, archived: `${name} is archived. Restore it first.`,
        missing: "This workspace has no Conductor cloud session to resume." }[result];
      if (said) {
        ctx.refused = true;
        enqueueStatus(this.store, `${ctx.rowId}:resume-refused`, { anchorId: statusId, chatId: ctx.chatId, text: said });
      }
      return;
    }
    this.engine.queue(id, { type: action.op, trackedId: ws.id, sessionId: action.op === "cancel" ? action.s : undefined,
      cancelTurnKey: action.cancelTurnKey, cancelNativeId: action.cancelNativeId, statusId });
  }

  private review(ctx: MissionContext, trackedId: string): void {
    const ws = this.workspace(ctx, trackedId);
    if (!ws || !this.store.binding(ws.id)) { this.gone(ctx, this.surface(ctx, true, "review")); return; }
    const statusId = this.acknowledge(ctx, "Review requested. Finding the pull request.", false);
    this.engine.queue(`${ctx.rowId}:review`, { type: "review", trackedId: ws.id, statusId });
  }

  private async preview(ctx: MissionContext, action: { w: string; port?: number | null }): Promise<void> {
    const surface = this.surface(ctx);
    const ws = this.workspace(ctx, action.w);
    const binding = ws ? this.store.binding(ws.id) : undefined;
    if (!ws || !binding) { this.gone(ctx, surface); return; }
    let changed: string | undefined;
    if (action.port !== undefined) {
      // Both calls set an end state, so repeating one after an outage changes nothing twice.
      if (action.port === null) await this.engine.api.deleteWorkspacePreview(binding.workspaceId);
      else await this.engine.api.setWorkspacePreview(binding.workspaceId, action.port);
      changed = action.port === null ? "Preview removed." : `Preview now shows port ${action.port}.`;
      recordActivity(this.store, { key: `preview:${ctx.rowId}`, workspaceId: ws.id, kind: "preview", detail: changed });
    }
    const preview = action.port === null ? null : await this.engine.reads.preview(binding.workspaceId).catch((error) => {
      if (error instanceof ConductorApiError && error.status === 404) return null;
      throw error;
    });
    const doc = new Doc().title("Preview", ws.conductorWorkspaceName ?? ws.name);
    if (changed) doc.p({ b: changed });
    const b = (text: string, next: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) =>
      this.button(ctx, surface.cardId, text, next, { ...options, workspaceId: ws.id });
    const keyboard: Keyboard = [];
    if (preview) {
      doc.p("Port ", { c: String(preview.port) }, " · ", { a: preview.url, href: preview.url });
      const open: Button[] = [];
      if (/^https:\/\//i.test(preview.url)) open.push({ text: "Open preview", url: preview.url });
      open.push({ text: "Copy link", copy_text: { text: preview.url.slice(0, 256) } });
      keyboard.push(open);
      keyboard.push([b("Remove preview", { k: "preview", w: ws.id, port: null }, { style: "danger", mutation: true })]);
    } else {
      doc.p({ m: "No preview is shared. Pick the port the dev server listens on, or send /preview <port>." });
    }
    keyboard.push([3000, 5173, 8080].filter((port) => port !== preview?.port)
      .map((port) => b(`Port ${port}`, { k: "preview", w: ws.id, port }, { mutation: true })));
    keyboard.push([b("← Back", { k: "card", w: ws.id })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private async sections(ctx: MissionContext, trackedId?: string): Promise<void> {
    const surface = this.surface(ctx);
    const ws = trackedId ? this.workspace(ctx, trackedId) : undefined;
    const binding = ws ? this.store.binding(ws.id) : undefined;
    if (trackedId && (!ws || !binding)) { this.gone(ctx, surface); return; }
    const sections = await this.engine.reads.sections();
    const b = (text: string, next: MissionAction, options: { style?: Button["style"]; mutation?: boolean } = {}) =>
      this.button(ctx, surface.cardId, text, next, { ...options, workspaceId: ws?.id });
    const keyboard: Keyboard = [];
    const doc = new Doc().title("Sections", ws ? ws.conductorWorkspaceName ?? ws.name : undefined);
    if (!ws || !binding) {
      doc.table(["Section", "Workspaces"], sections.map((section) => [`${section.emoji ? `${section.emoji} ` : ""}${section.name}`, String(section.workspaceIds.length)]));
      if (!sections.length) doc.p({ m: "No sections in Conductor yet." });
      doc.p({ m: "In a workspace, /sections moves it; /sections new <name> creates a section and moves it there." });
      keyboard.push([b("← Home", { k: "home" })]);
      this.draw(ctx, surface, doc.card(keyboard));
      return;
    }
    const current = sections.find((section) => section.workspaceIds.includes(binding.workspaceId));
    doc.p("Now in ", { b: current ? current.name : "no section" }, ". Move it to:");
    pairs(sections.filter((section) => section.id !== current?.id).slice(0, 10)
      .map((section) => b(clipText(`${section.emoji ? `${section.emoji} ` : ""}${section.name}`, 30), { k: "move", w: ws.id, sec: section.id, go: true }, { mutation: true })))
      .forEach((row) => keyboard.push(row));
    if (current) keyboard.push([b("No section", { k: "move", w: ws.id, sec: null, go: true }, { mutation: true })]);
    keyboard.push([b("← Back", { k: "card", w: ws.id })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private async move(ctx: MissionContext, action: { w: string; sec?: string | null; name?: string; go?: boolean }): Promise<void> {
    const ws = this.workspace(ctx, action.w);
    const binding = ws ? this.store.binding(ws.id) : undefined;
    if (!ws || !binding) { this.gone(ctx, this.surface(ctx)); return; }
    const sections = await this.engine.api.listSections();
    let section = action.sec ? sections.find((s) => s.id === action.sec) : action.name ? sections.find((s) => s.name.trim().toLowerCase() === action.name!.trim().toLowerCase()) : undefined;
    const name = ws.conductorWorkspaceName ?? ws.name;
    if (!action.go) {
      // A move into a section that already exists names that section. If it is gone by the time this is confirmed,
      // the move stops; it does not create a replacement the owner never approved.
      const confirmed: MissionAction = section
        ? { k: "move", w: action.w, sec: section.id, go: true }
        : action.sec === null
          ? { k: "move", w: action.w, sec: null, go: true }
          : { k: "move", w: action.w, name: action.name, go: true };
      this.confirm(ctx, confirmed, section || action.sec === null
        ? `Move ${name} into ${section ? section.name : "no section"}?`
        : `Create the section ${action.name} and move ${name} into it?`);
      return;
    }
    if (action.sec && !section) { this.say(ctx, "That section no longer exists."); return; }
    if (!section && action.name) {
      // Creating is the one step that is not safe to repeat, so it is attempted once per request, and a section that
      // appeared meanwhile under the same name is used instead.
      const attempt = `section-create:${ctx.rowId}`;
      if (this.store.get(attempt)) throw new Error("Creating the section may not have finished. Check Conductor, then try again.");
      this.store.set(attempt, true);
      section = await this.engine.api.createSection({ name: action.name.slice(0, 60) });
    }
    await this.engine.api.setWorkspaceSection(binding.workspaceId, section?.id ?? null);
    recordActivity(this.store, { key: `moved:${ctx.rowId}`, workspaceId: ws.id, kind: "moved", detail: section?.name ?? "no section" });
    const done = `Moved ${name} into ${section ? section.name : "no section"}.`;
    if (ctx.cardId) this.receipt(ctx, done, ws.id);
    else this.say(ctx, done);
  }

  private files(ctx: MissionContext, trackedId: string): void {
    const surface = this.surface(ctx);
    const ws = this.workspace(ctx, trackedId);
    if (!ws) { this.gone(ctx, surface); return; }
    const rows = this.store.db.prepare("SELECT id,name,size,created_at FROM gateway_files WHERE workspace_id=? ORDER BY created_at DESC LIMIT 8")
      .all(ws.id) as Array<{ id: string; name: string; size: number; created_at: number }>;
    const doc = new Doc().title("Files", ws.conductorWorkspaceName ?? ws.name);
    if (!rows.length) doc.p({ m: "No files have passed through Telegram for this workspace yet." });
    doc.table(["File", "Size", "When"], rows.map((row) => [row.name, size(row.size), `${age(row.created_at, this.now())} ago`]));
    const b = (text: string, next: MissionAction) => this.button(ctx, surface.cardId, text, next, { workspaceId: ws.id });
    const keyboard: Keyboard = rows.map((row) => [b(`Send · ${clipText(row.name, 30)}`, { k: "file", w: ws.id, f: row.id })]);
    keyboard.push([b("← Back", { k: "card", w: ws.id })]);
    this.draw(ctx, surface, doc.card(keyboard));
  }

  private file(ctx: MissionContext, trackedId: string, fileId: string): void {
    const ws = this.workspace(ctx, trackedId);
    const file = ws ? this.engine.bridge.file(fileId, ws.id) : undefined;
    if (!ws || !file) { this.say(ctx, "That file is no longer available."); return; }
    enqueueTelegram(this.store, `${ctx.rowId}:file`, { method: "sendDocument", filePath: file.path,
      payload: { chat_id: ctx.chatId, filename: file.name, disable_notification: true, ...(ctx.threadId ? { message_thread_id: ctx.threadId } : {}) } }, 0);
  }

  private async models(ctx: MissionContext, fresh: boolean): Promise<void> {
    const surface = this.surface(ctx);
    const catalog = this.engine.models;
    const snapshot = await catalog.snapshot({ fresh });
    const doc = new Doc().title("Models", snapshot.source === "conductor" ? snapshot.stale ? "from Conductor, not refreshed" : "live from Conductor" : "configured");
    doc.p({ b: "Default: " }, providerLabel(catalog.primary));
    doc.p({ b: "Fallback order: " }, catalog.providers.map((provider) => `${provider.agent} · ${provider.model}`).join(" → "));
    if (snapshot.favorites.length) doc.details("Favorites", snapshot.favorites.map((provider) => providerLabel(provider)));
    doc.table(["Agent", "Models", "Efforts", "Fast"], snapshot.agents.map((agent) => [agent.agent, agent.models.join(", "),
      agent.efforts.join(", ") || "—", agent.fastModeModels.join(", ") || "—"]));
    doc.p({ m: "A choice applies to the new workspace or agent it is made for. Running agents keep their model." });
    const b = (text: string, next: MissionAction, style?: Button["style"]) => this.button(ctx, surface.cardId, text, next, { style });
    this.draw(ctx, surface, doc.card([[b("+ New task", { k: "new" }, "primary"), b("↻ Refresh", { k: "models", fresh: true })], [b("← Home", { k: "home" })]]));
  }

  private async link(ctx: MissionContext, remoteId: string): Promise<void> {
    const surface = this.surface(ctx);
    const existing = this.store.bindings().find(({ binding }) => binding.workspaceId === remoteId);
    if (existing && this.workspace(ctx, existing.id)) { await this.workspaceCard(ctx, existing.id); return; }
    const remote = await this.engine.api.getWorkspace(remoteId);
    const me = this.store.get<string>("conductor-user-id");
    if (me && remote.creatorId !== me) { this.refuse(ctx, "Only workspaces you started can be linked here."); return; }
    if (remote.archivedAt || ["archived", "deleted"].includes(remote.state ?? "")) { this.refuse(ctx, "That workspace is archived in Conductor."); return; }
    const identity = repositoryRemoteIdentity(remote.repoUrl ?? "");
    const projects = await this.engine.catalog.projects(true);
    const candidates = projects.filter((p) => identity && repositoryRemoteIdentity(p.gitRemote) === identity && (!remote.projectId || remote.projectId === p.id));
    if (candidates.length !== 1) { this.refuse(ctx, "This workspace's repository does not match exactly one Conductor project, so it cannot be linked safely."); return; }
    // Follow it in the chat that asked, so a link tapped in the synced group does not land in the private chat.
    const chatId = ctx.chatId;
    const trackedId = await adoptWorkspace(this.engine, remote, candidates[0], chatId, { synced: chatId === this.access.syncChatId,
      guidance: "Messages you send in its topic, or as replies to its messages, go to its selected thread. /threads chooses another.",
      topic: (id) => this.engine.openTopic(id) });
    if (!trackedId) { this.refuse(ctx, "Conductor has not finished creating its first thread yet. Try again in a minute."); return; }
    recordActivity(this.store, { key: `linked:${remoteId}`, workspaceId: trackedId, kind: "linked" });
    await this.workspaceCard({ ...ctx, cardId: surface.inPlace ? surface.cardId : undefined }, trackedId);
  }

  private dismiss(ctx: MissionContext, rowId: string): void {
    const dismissed = this.store.get<string[]>("inbox-dismissed") ?? [];
    if (!dismissed.includes(rowId)) this.store.set("inbox-dismissed", [...dismissed, rowId].slice(-200));
    this.inbox(ctx);
  }

  private abort(ctx: MissionContext): void {
    const wizard = this.store.get<Wizard>(wizardKey(ctx.chatId, ctx.threadId));
    if (wizard && (!ctx.cardId || wizard.cardId === ctx.cardId)) this.store.clear(wizardKey(ctx.chatId, ctx.threadId));
    if (!ctx.cardId) return;
    const control = this.store.get<string>(`control-anchor:${ctx.cardId}`);
    if (control) return this.workspaceCard(ctx, control);
    if (anchorMethod(this.store, ctx.cardId) === "sendMessage") enqueueStatus(this.store, `${ctx.rowId}:aborted`, { anchorId: ctx.cardId, chatId: ctx.chatId, text: "Canceled. Nothing changed." });
    else enqueueCardEdit(this.store, `${ctx.rowId}:aborted`, ctx.cardId, ctx.chatId, new Doc().p({ m: "Canceled. Nothing changed." }).card(), { priority: 0 });
  }

  /** Asks before a change the owner did not type out: a disruptive button, or a request inferred from their words. */
  private confirm(ctx: MissionContext, action: MissionAction, question: string): void {
    const surface = this.surface(ctx, true, "confirm");
    const disruptive = action.k === "life" && DISRUPTIVE.has(action.op) || action.k === "thread";
    const label = action.k === "life" ? { cancel: "Cancel turn", stop: "Stop all", sleep: "Sleep", archive: "Archive", restore: "Restore", resume: "Resume" }[action.op]
      : action.k === "thread" ? "Archive thread" : action.k === "move" ? "Move" : "Confirm";
    const workspaceId = "w" in action && typeof action.w === "string" ? action.w : undefined;
    const purpose = action.k === "life" ? action.op : action.k === "thread" ? `thread:${action.s}` : action.k;
    const group = this.interactions.begin(`confirm:${ctx.chatId}:${workspaceId}:${purpose}`, ctx.rowId);
    const keyboard: Keyboard = [[
      this.button(ctx, surface.cardId, label, action, { group, style: disruptive ? "danger" : "primary", mutation: true, workspaceId }),
      this.button(ctx, surface.cardId, "Never mind", { k: "abort" }, { group }),
    ]];
    // A plain message, so the confirmation itself becomes the status of what it started.
    this.draw(ctx, surface, new Doc().p(question).card(keyboard), { plain: true });
  }

  // ── Widget ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The topic the dashboard widget was sent in. Widget queries do not carry a topic, so a follow-up card would
   * otherwise land in General. A superseded widget cannot open controls in General or in the newer dashboard’s topic.
   */
  private dashboardThread(chatId: string, messageId: unknown): number | null | undefined {
    const record = this.store.get<HomeRecord>(`home:${chatId}`);
    if (!record) return undefined;
    if (messageId === undefined) return record.threadId;
    const anchor = this.store.row(record.anchorId);
    if (!anchor?.result) return record.threadId;
    try {
      const delivered = JSON.parse(anchor.result) as { message_id?: number };
      if (delivered.message_id !== undefined && Number(delivered.message_id) !== Number(messageId)) return null;
    } catch { /* The dashboard's topic is still the best place for what the widget opens. */ }
    return record.threadId;
  }

  /** The widget's answer, from what the gateway holds, and what it opens in the chat, if anything. */
  private widgetAnswer(data: string, ctx: MissionContext): { answer: string; open?: MissionAction } {
    const now = this.now();
    const record = this.store.get<HomeRecord>(`home:${ctx.chatId}`);
    if (record) this.store.set(`home:${ctx.chatId}`, { ...record, touchedAt: now });
    const snapshot = () => buildSnapshot(this.store, this.visibleChats(ctx.chatId), now);
    if (data === "h") return { answer: `{"s":${encodeWidgetState(widgetState(snapshot()), 1018)}}` };
    const filter = data.match(/^f:([rad])$/)?.[1] as HomeFilter | undefined;
    if (filter) {
      const state = widgetState(snapshot(), 40);
      return { answer: encodeList(filter === "r" ? state.r : filter === "a" ? state.a : state.d ?? []) };
    }
    const opened = JSON.stringify({ ok: "Opened below." });
    const workspace = data.match(/^w:([0-9a-f-]{8,36})$/)?.[1];
    if (workspace) {
      const ws = resolveWorkspaceRef(this.visibleChats(ctx.chatId), workspace);
      if (!ws) return { answer: JSON.stringify({ e: "That workspace is no longer here." }) };
      return { answer: opened, open: { k: "card", w: ws.id } };
    }
    const asked = data.match(/^d:(\d{1,12})$/)?.[1];
    if (asked) {
      const decision = getDecision(Number(asked));
      const ws = decision ? this.workspace(ctx, decision.workspaceId) : undefined;
      if (!decision || !ws) return { answer: JSON.stringify({ e: "That question is no longer here." }) };
      if (decision.answeredAt) return { answer: JSON.stringify({ ok: `Already answered: ${clipText(decision.answer, 80)}` }) };
      return { answer: encodeQuestion(decision.id, ws.conductorWorkspaceName ?? ws.name, decision.question, decisionOptions(decision)) };
    }
    const chosen = data.match(/^o:(\d{1,12}):(\d{1,2})$/);
    if (chosen) {
      const { result, choice } = this.recordAnswer(ctx, Number(chosen[1]), Number(chosen[2]));
      const text = JSON.stringify(result === "answered" ? `Answered: ${clipText(choice, 60)}` : result === "already" ? "This question was already answered." : "That question is no longer here.");
      // The budget is in bytes, as Telegram counts it: an answer in another script takes more than its length.
      return { answer: `{"ok":${text},"s":${encodeWidgetState(widgetState(snapshot()), 1018 - Buffer.byteLength(text) - 12)}}` };
    }
    const open = data.match(/^D:(\d{1,12})$/)?.[1];
    if (open) return { answer: opened, open: { k: "decision", d: Number(open) } };
    const routes: Record<string, [MissionAction, string]> = {
      n: [{ k: "new" }, "Choose a project below."], ws: [{ k: "workspaces" }, "Opened below."],
      i: [{ k: "inbox" }, "Opened below."], a: [{ k: "activity" }, "Opened below."],
    };
    const route = routes[data];
    if (route) return { answer: JSON.stringify({ ok: route[1] }), open: route[0] };
    return { answer: JSON.stringify({ e: "Unknown request." }) };
  }

  // ── Plumbing ────────────────────────────────────────────────────────────────────────────────────────────────────

  private button(ctx: MissionContext, cardId: string | undefined, text: string, action: MissionAction,
    options: { style?: Button["style"]; mutation?: boolean; workspaceId?: string; sessionId?: string; group?: InteractionGroup } = {}): Button {
    const id = this.interactions.issue(action, { chatId: ctx.chatId, userId: this.access.ownerUserId ?? (isPrivate(ctx.chatId) ? ctx.chatId : undefined),
      cardId, group: options.group, workspaceId: options.workspaceId, sessionId: options.sessionId, mutation: options.mutation, reuse: !options.mutation });
    return { text: clipText(text, 60), callback_data: id, ...(options.style ? { style: options.style } : {}) };
  }

  /** A press redraws its own card; anything else, or a view that must not replace its card, is a new message. */
  private surface(ctx: MissionContext, fresh = false, suffix = "card"): Surface {
    return ctx.cardId && !fresh ? { cardId: ctx.cardId, inPlace: true } : { cardId: `${ctx.rowId}:${suffix}`, inPlace: false };
  }

  private draw(ctx: MissionContext, surface: Surface, card: Card, options: { plain?: boolean; decisionId?: number; view?: "home" | "card"; filter?: HomeFilter } = {}): void {
    if (surface.inPlace) {
      ctx.seq = (ctx.seq ?? 0) + 1;
      enqueueCardEdit(this.store, `${ctx.rowId}:draw:${ctx.seq}`, surface.cardId, ctx.chatId, card, { priority: 0 });
      // A live card stops refreshing while the owner has it on another view, and resumes when they come back to it.
      const record = this.store.get<HomeRecord>(`home:${ctx.chatId}`);
      if (record?.anchorId === surface.cardId && options.view !== "home") this.store.set(`home:${ctx.chatId}`, { ...record, view: "away", touchedAt: this.now() });
      const control = this.store.get<string>(`control-anchor:${surface.cardId}`);
      const live = control ? this.store.get<{ view: string; pushedAt: number }>(`control-card:${control}`) : undefined;
      if (control && live) this.store.set(`control-card:${control}`, { ...live, view: options.view === "card" ? "card" : "away", pushedAt: this.now() });
      return;
    }
    enqueueCard(this.store, surface.cardId, ctx.chatId, card, { threadId: ctx.threadId, silent: true, priority: 0, plain: options.plain, decisionId: options.decisionId });
  }

  /** A one-line answer where the owner asked. */
  private say(ctx: MissionContext, text: string): void {
    ctx.seq = (ctx.seq ?? 0) + 1;
    enqueueText(this.store, `${ctx.rowId}:say:${ctx.seq}`, ctx.chatId, text, { threadId: ctx.threadId, priority: 0, silent: true });
  }

  /** Says why nothing was done. A button whose press is refused like this still works once the state allows it. */
  private refuse(ctx: MissionContext, text: string): void {
    ctx.refused = true;
    this.say(ctx, text);
  }

  /**
   * The card a queued change reports on. A confirmation card turns into it; otherwise it is a new message. Either way
   * it is plain text, which the engine's status edits can replace.
   */
  private acknowledge(ctx: MissionContext, text: string, confirmed: boolean): string {
    if (confirmed && ctx.cardId && anchorMethod(this.store, ctx.cardId) === "sendMessage") {
      enqueueStatus(this.store, `${ctx.rowId}:ack`, { anchorId: ctx.cardId, chatId: ctx.chatId, text });
      return ctx.cardId;
    }
    enqueueText(this.store, `${ctx.rowId}:ack`, ctx.chatId, text, { threadId: ctx.threadId, priority: 0, silent: true });
    return `${ctx.rowId}:ack:0`;
  }

  /**
   * What a finished change says on the card that started it, with the way back to its workspace. A plain card is
   * rewritten as text, a rich one as a card, so either kind of anchor takes the edit.
   */
  private receipt(ctx: MissionContext, text: string, workspaceId: string): void {
    if (!ctx.cardId) { this.say(ctx, text); return; }
    const back = [[this.button(ctx, ctx.cardId, "← Back", { k: "card", w: workspaceId }, { workspaceId })]];
    if (anchorMethod(this.store, ctx.cardId) === "sendMessage") {
      enqueueStatus(this.store, `${ctx.rowId}:done`, { anchorId: ctx.cardId, chatId: ctx.chatId, text, replyMarkup: { inline_keyboard: back } });
    } else {
      enqueueCardEdit(this.store, `${ctx.rowId}:done`, ctx.cardId, ctx.chatId, new Doc().p({ b: text }).card(back), { priority: 0 });
    }
    // The card now shows a receipt rather than a live view.
    const record = this.store.get<HomeRecord>(`home:${ctx.chatId}`);
    if (record?.anchorId === ctx.cardId) this.store.set(`home:${ctx.chatId}`, { ...record, view: "away", touchedAt: this.now() });
  }

  private gone(ctx: MissionContext, surface: Surface, text = "That workspace is no longer here."): void {
    this.draw(ctx, surface, new Doc().p({ m: text }).card([[this.button(ctx, surface.cardId, "← Home", { k: "home" })]]));
  }

  private problem(ctx: MissionContext, error: unknown): void {
    const message = error instanceof Error ? error.message : "Something went wrong.";
    this.say(ctx, `That did not work: ${clipText(message.replace(/bot\d+:[\w-]+/g, "bot[redacted]"), 300)}`);
  }

  private async answer(callbackId: string, text?: string): Promise<void> {
    try { await this.telegram("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text } : {}) }); }
    catch { /* An unanswered press only spins a little longer. */ }
  }

  /** Shows a lookup to the owner alone, in a group, as Telegram's reply to their press. */
  private async ephemeral(ctx: MissionContext, card: Card): Promise<boolean> {
    if (!ctx.callbackId || isPrivate(ctx.chatId) || !this.store.get<boolean>("telegram-ephemeral") || !telegramFeatureAvailable(this.store, "rich")) return false;
    try {
      await this.telegram("sendRichMessage", { chat_id: ctx.chatId, ...(ctx.threadId ? { message_thread_id: ctx.threadId } : {}),
        rich_message: { markdown: card.markdown, skip_entity_detection: true }, ephemeral_message_parameters: { callback_query_id: ctx.callbackId } });
      return true;
    } catch { return false; }
  }

  /** A workspace this gateway serves, still live unless an archived one is acceptable here. */
  /** A workspace this chat may see and control. */
  private workspace(ctx: { chatId: string }, trackedId: string, archivedToo = false): Workspace | undefined {
    const ws = this.known(trackedId, archivedToo);
    return ws && this.visibleChats(ctx.chatId).includes(ws.telegramChatId) ? ws : undefined;
  }

  /** A workspace in any chat this gateway serves, for upkeep that writes only into the workspace's own chat. */
  private known(trackedId: string, archivedToo = false): Workspace | undefined {
    const ws = getWorkspace(trackedId);
    if (!ws || !this.chats().includes(ws.telegramChatId) || (ws.archivedAt && !archivedToo)) return undefined;
    return ws;
  }

  /** The cloud workspaces followed here; preserved local history is not Mission Control's to show. */
  private cloudWorkspaces(ctx: { chatId: string }, includeArchived = false): Workspace[] {
    const live = this.visibleChats(ctx.chatId).flatMap((chat) => getAllWorkspacesForChat(chat, -1));
    const all = includeArchived ? [...live, ...this.archivedWorkspaces(ctx)] : live;
    return [...new Map(all.map((ws) => [ws.id, ws])).values()]
      .filter((ws) => !!this.store.binding(ws.id) || ws.repoPath.startsWith("conductor-project:"));
  }

  private archivedWorkspaces(ctx: { chatId: string }, limit = 50): Workspace[] {
    const chats = this.visibleChats(ctx.chatId);
    const rows = this.store.db.prepare(`SELECT id FROM workspaces WHERE archived_at IS NOT NULL AND telegram_chat_id IN (${chats.map(() => "?").join(",")})
      ORDER BY archived_at DESC LIMIT ?`).all(...chats, limit) as Array<{ id: string }>;
    return rows.map((row) => getWorkspace(row.id)).filter((ws): ws is Workspace => !!ws && !!this.store.binding(ws.id));
  }

  /** Projects in the order the owner last used them, then the rest by name. */
  private recentProjects(ctx: { chatId: string }, projects: ConductorApiProject[]): ConductorApiProject[] {
    const order: string[] = [];
    for (const ws of this.cloudWorkspaces(ctx, true).sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
      const id = this.store.binding(ws.id)?.projectId ?? (ws.repoPath.startsWith("conductor-project:") ? ws.repoPath.slice("conductor-project:".length) : undefined);
      if (id && !order.includes(id)) order.push(id);
    }
    return [...projects].sort((a, b) => {
      const ra = order.indexOf(a.id), rb = order.indexOf(b.id);
      return (ra < 0 ? Infinity : ra) - (rb < 0 ? Infinity : rb) || a.name.localeCompare(b.name);
    });
  }

  private async threadStates(workspaceId: string) {
    const sessions = (await this.engine.reads.sessions(workspaceId)).filter((session) => !session.archivedAt);
    return Promise.all(sessions.map(async session => {
      const cancelTurnKey = this.engine.turnKey(session.id);
      const status = await this.engine.reads.sessionStatus(session.id).catch(() => undefined);
      const working = status?.status === "working" && status.workspaceId === workspaceId;
      return { id: session.id, label: threadLabel(session.name, session.model ?? session.resolvedModel), working,
        turn: working ? { cancelTurnKey, cancelNativeId: await this.engine.remoteTurnId(session.id) } : undefined };
    }));
  }

  /** Starts a guided launch from `/new [project]`. A project that does not resolve falls back to the picker. */
  private async newFromArgs(args: string, ctx: MissionContext): Promise<void> {
    const word = args.trim().split(/\s+/)[0] ?? "";
    if (!word) { await this.run({ k: "new" }, ctx); return; }
    const agent = word.toLowerCase();
    if (supportedAgent(agent)) { await this.run({ k: "new", ag: agent }, ctx); return; }
    const project = await this.engine.catalog.resolve(word).catch(() => undefined);
    await this.run(project ? { k: "new", p: project.id } : { k: "new" }, ctx);
  }
}

// ── Pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

function isPrivate(chatId: string): boolean {
  return /^[1-9]\d*$/.test(chatId);
}

function pairs(buttons: Button[]): Keyboard {
  const rows: Keyboard = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
}

function attentionWord(item: AttentionItem): string {
  return item.kind === "decision" ? "question" : item.kind;
}

function rank(item: WorkItem): number {
  return item.status === "running" || item.status === "starting" ? 0 : item.status === "done" ? 1 : 2;
}

function projectLabel(project: ConductorApiProject): string {
  const identity = repositoryRemoteIdentity(project.gitRemote);
  const repo = identity ? identity.split("/").slice(1).join("/") : "";
  return repo && repo.toLowerCase() !== project.name.toLowerCase() ? `${project.name} · ${repo}` : project.name;
}

function safeProvider(session: ConductorApiSession): Partial<Provider> {
  try { return nativeSessionProvider(session); } catch { return {}; }
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function hoursLabel(hours: number): string {
  return hours % 24 === 0 && hours >= 24 ? `${hours / 24} day${hours === 24 ? "" : "s"}` : `${hours} hour${hours === 1 ? "" : "s"}`;
}

/** `12`, `12h`, `2d`, `overnight`, `today`, `week`. Anything else is the default half day. */
export function parseHours(text: string): number | undefined {
  const word = text.trim().toLowerCase();
  if (!word) return undefined;
  if (/overnight|last night/.test(word)) return 12;
  if (/today|day/.test(word) && !/\d/.test(word)) return 24;
  if (/week/.test(word) && !/\d/.test(word)) return 168;
  const match = word.match(/^(\d{1,3})\s*(h|hours?|d|days?)?$/);
  if (!match) return undefined;
  const hours = Number(match[1]) * (match[2]?.startsWith("d") ? 24 : 1);
  return Math.min(Math.max(hours, 1), 168);
}

/** A topic's link: into a supergroup's topic, or into a topic of the bot's private chat. */
function topicLink(ws: Workspace, botUsername?: string): string | undefined {
  if (!ws.telegramThreadId) return undefined;
  const internal = ws.telegramChatId.match(/^-100(\d+)$/)?.[1];
  if (internal) return `https://t.me/c/${internal}/${ws.telegramThreadId}`;
  return isPrivate(ws.telegramChatId) && botUsername && /^\w{3,64}$/.test(botUsername) ? `https://t.me/${botUsername}/${ws.telegramThreadId}` : undefined;
}

/** What the dashboard shows, without the clock: a refresh is due only when this changes. */
function signature(snapshot: Snapshot, filter?: HomeFilter): string {
  const parts = [filter ?? "", snapshot.counts,
    snapshot.attention.map((item) => [item.kind, item.trackedId, item.decisionId ?? "", item.text.slice(0, 80)]),
    snapshot.running.map((item) => [item.trackedId, item.model ?? "", item.since ?? 0, (item.pulse ?? "").slice(0, 80)]),
    snapshot.done.map((item) => [item.trackedId, item.since ?? 0])];
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 16);
}

/** What a workspace's control card shows, without ages: its refresh is due only when this changes. */
function workspaceSignature(store: GatewayStore, ws: Workspace, attention: AttentionItem[]): string {
  const item = workItem(store, ws);
  const parts = [ws.status, ws.archivedAt ?? "", !!store.get(`stop:${ws.id}`), !!store.get(`sleeping:${ws.id}`), item.model ?? "", item.effort ?? "",
    item.since ?? 0, (item.pulse ?? "").slice(0, 120), item.prUrl ?? "", attention.map((entry) => [entry.kind, entry.decisionId ?? "", entry.text.slice(0, 80)])];
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 16);
}

/** The widget's chat state: counters and the first rows of each list, by reference rather than by id. */
export function widgetState(snapshot: Snapshot, rows = 8): WidgetState {
  const seconds = (ms?: number) => (ms ? Math.floor(ms / 1000) : undefined);
  return {
    v: 1,
    t: Math.floor(snapshot.at / 1000),
    c: [snapshot.counts.running, snapshot.counts.attention, snapshot.counts.done],
    a: snapshot.attention.slice(0, rows).map((item): WidgetItem => item.kind === "decision"
      ? [`d:${item.decisionId}`, item.name, "question", seconds(item.at), item.text]
      : [`w:${widgetRef(item.trackedId)}`, item.name, item.kind, seconds(item.at), item.text]),
    r: snapshot.running.slice(0, rows).map((item): WidgetItem => [`w:${widgetRef(item.trackedId)}`, item.name, item.model ?? item.agent ?? "", seconds(item.since), item.pulse]),
    d: snapshot.done.slice(0, rows).map((item): WidgetItem => [`w:${widgetRef(item.trackedId)}`, item.name, item.model ?? "", seconds(item.since)]),
  };
}

/** One full list for a counter, as long as fits an answer. */
function encodeList(items: WidgetItem[], limit = 1024): string {
  for (const [name, note] of [[28, 60], [22, 36], [18, 0]] as const) {
    const list = items.map((item) => {
      const out: WidgetItem = [item[0], clipText(item[1], name), clipText(item[2] ?? "", 22), item[3] ?? 0];
      if (note && item[4]) out.push(clipText(item[4], note));
      return out;
    });
    while (list.length && Buffer.byteLength(JSON.stringify({ l: list })) > limit) list.pop();
    if (list.length === items.length || note === 0) return JSON.stringify({ l: list });
  }
  return JSON.stringify({ l: [] });
}

/** A question and its options, for the widget to answer in place. */
function encodeQuestion(id: number, name: string, question: string, options: string[], limit = 1024): string {
  for (const [q, o] of [[400, 60], [240, 40], [120, 28], [60, 20]] as const) {
    const encoded = JSON.stringify({ q: [id, clipText(name, 40), clipText(question, q), options.slice(0, 8).map((option) => clipText(option, o))] });
    if (Buffer.byteLength(encoded) <= limit) return encoded;
  }
  return JSON.stringify({ q: [id, clipText(name, 20), clipText(question, 40), []] });
}
