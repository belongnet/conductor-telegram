import { escHtml, markdownToTelegramChunks, TELEGRAM_MAX_TEXT, truncateHtml } from "../bot/format.js";
import type { GatewayStore } from "./store.js";
import { enqueueTelegram, telegramFeatureAvailable, type TelegramJob } from "./telegram.js";

/** An inline button. `style` colors it where Telegram supports it; older clients draw it plain. */
export interface Button {
  text: string;
  callback_data?: string;
  url?: string;
  copy_text?: { text: string };
  style?: "primary" | "success" | "danger";
}
export type Keyboard = Button[][];

/**
 * A Mission Control card: rich Markdown for clients that draw rich messages (native tables, task lists, collapsible
 * details, code blocks), and the same content as HTML text for every other client.
 */
export interface Card {
  markdown: string;
  /** The HTML text sent when rich messages are unavailable. Derived from the Markdown when absent. */
  html?: string;
  keyboard?: Keyboard;
}

export interface CardOptions {
  threadId?: number | null;
  workspaceId?: string;
  sessionId?: string;
  decisionId?: number;
  about?: string;
  priority?: number;
  silent?: boolean;
  allowRetired?: boolean;
  /** Plain HTML only: a card the engine later rewrites with status text must be one editMessageText can replace. */
  plain?: boolean;
}

const RICH_TEXT_LIMIT = 30_000;

/** Characters the owner reads. Telegram's 4096 limit is applied after entities are parsed, not to the markup. */
function visibleTextLength(html: string): number {
  return html.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").length;
}

export function cardHtml(card: Card): string {
  const fromMarkdown = (): string => {
    const chunks = markdownToTelegramChunks(card.markdown);
    const first = chunks[0] ?? escHtml(card.markdown);
    // Telegram counts the text the owner reads, not the markup. The first chunk always fits and closes every tag it
    // opens, so a long card is cut there rather than through a tag or an entity.
    return chunks.length > 1 ? `${first}\n…` : first;
  };
  if (!card.html) return fromMarkdown();
  if (visibleTextLength(card.html) <= TELEGRAM_MAX_TEXT) return card.html;
  const shortened = fromMarkdown();
  return visibleTextLength(shortened) <= TELEGRAM_MAX_TEXT ? shortened : truncateHtml(card.html, TELEGRAM_MAX_TEXT);
}

function markup(keyboard: Keyboard | undefined): Record<string, unknown> {
  return keyboard?.length ? { reply_markup: { inline_keyboard: keyboard } } : {};
}

function htmlJob(chatId: string, card: Card, options: CardOptions): TelegramJob {
  return {
    method: "sendMessage",
    payload: { chat_id: chatId, text: cardHtml(card), parse_mode: "HTML", link_preview_options: { is_disabled: true },
      ...(options.threadId ? { message_thread_id: options.threadId } : {}), ...(options.silent ? { disable_notification: true } : {}),
      ...markup(card.keyboard) },
    workspaceId: options.workspaceId, sessionId: options.sessionId, decisionId: options.decisionId, about: options.about, allowRetired: options.allowRetired,
  };
}

/** The job that sends a card: rich where Telegram can, HTML otherwise. The keyboard rides on whichever is delivered. */
export function cardJob(store: GatewayStore, chatId: string, card: Card, options: CardOptions = {}): TelegramJob {
  const fallback = htmlJob(chatId, card, options);
  if (options.plain || !telegramFeatureAvailable(store, "rich") || card.markdown.length > RICH_TEXT_LIMIT) return fallback;
  return {
    ...fallback,
    method: "sendRichMessage",
    feature: "rich",
    payload: { chat_id: chatId, rich_message: { markdown: card.markdown, skip_entity_detection: true },
      ...(options.threadId ? { message_thread_id: options.threadId } : {}), ...(options.silent ? { disable_notification: true } : {}),
      ...markup(card.keyboard) },
    fallback,
  };
}

/** Queues a card. Its row id is what its buttons are bound to and what later edits of it target. */
export function enqueueCard(store: GatewayStore, id: string, chatId: string, card: Card, options: CardOptions = {}): string {
  enqueueTelegram(store, id, cardJob(store, chatId, card, options), options.priority ?? 10);
  return id;
}

/**
 * Rewrites a delivered card in place. A newer edit replaces one still waiting, so a busy dashboard sends only its
 * latest state. The edit lands in the card's own lane, after the card itself.
 */
export function enqueueCardEdit(store: GatewayStore, id: string, anchorId: string, chatId: string, card: Card,
  options: { priority?: number; workspaceId?: string; about?: string; live?: boolean } = {}): void {
  const html: TelegramJob = { method: "editMessageText", statusOf: anchorId, workspaceId: options.workspaceId, about: options.about,
    ...(options.live ? { live: true } : {}),
    payload: { chat_id: chatId, text: cardHtml(card), parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...markup(card.keyboard) } };
  const rich = anchorMethod(store, anchorId) === "sendRichMessage" && telegramFeatureAvailable(store, "rich");
  enqueueAnchored(store, id, anchorId, rich ? { ...html, feature: "rich", fallback: html,
    payload: { chat_id: chatId, rich_message: { markdown: card.markdown, skip_entity_detection: true }, ...markup(card.keyboard) } } : html,
  options.priority ?? 10);
}

/** How a delivered anchor was actually sent, after any fallback. */
export function anchorMethod(store: GatewayStore, anchorId: string): string | undefined {
  const row = store.row(anchorId);
  if (!row) return undefined;
  try { return (JSON.parse(row.payload) as TelegramJob).method; } catch { return undefined; }
}

/** Queues an edit of an anchor, superseding any edit of the same anchor still waiting. */
export function enqueueAnchored(store: GatewayStore, id: string, anchorId: string, job: TelegramJob, priority: number): void {
  store.db.transaction(() => {
    if (store.row(id)) return;
    store.assertWriter?.();
    const anchor = store.row(anchorId);
    const pending = store.db.prepare("SELECT id FROM gateway_queue WHERE kind='telegram' AND state='pending' AND json_extract(payload,'$.statusOf')=?")
      .all(anchorId) as Array<{ id: string }>;
    for (const prior of pending) store.finish(prior.id, { supersededBy: id });
    store.enqueue("telegram", anchor?.conversation ?? `${job.payload.chat_id}:0:control`, { ...job, statusOf: anchorId }, id, priority);
  })();
}
