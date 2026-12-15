import { createHash, randomBytes } from "node:crypto";
import type { GatewayStore } from "./store.js";

/**
 * Opaque button ids. A Mission Control button carries `ix:` and twelve random characters; what it does lives here,
 * bound to who may press it, the chat and card it was sent with, and when it stops working. A button that changes
 * something works once.
 */
export interface Interaction<A> {
  action: A;
  chatId: string;
  /** The Telegram user allowed to press it. Absent where only the owner can reach the chat at all. */
  userId?: string;
  /** Queue row of the card that carries it, so a copy of the id on another message is refused. */
  cardId?: string;
  workspaceId?: string;
  sessionId?: string;
  /** All alternatives on one step compete for the same durable claim. */
  group?: InteractionGroup;
  /** A button that changes something is consumed by its first press. */
  mutation: boolean;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
  /** The queue row that used it. That row may retry what it started; nothing else may. */
  consumedBy?: string;
}

export interface InteractionGroup { scope: string; generation: string }
interface GroupState { generation: string; claimedBy?: string; expiresAt: number }

export type InteractionRefusal = "unknown" | "expired" | "foreign" | "consumed";

const PREFIX = "ix:";
export const NAVIGATION_TTL_MS = 7 * 24 * 3600_000;
export const MUTATION_TTL_MS = 30 * 60_000;

export class Interactions<A> {
  constructor(private readonly store: GatewayStore, private readonly now: () => number = Date.now) {}

  /** Only the first attempt can replace another picker. Retries must still own their original generation. */
  opening(scope: string, generation: string): InteractionGroup {
    return this.store.db.transaction(() => {
      const key = `interaction-ref:opening:${generation}`;
      if (this.store.get(key)) return { scope, generation };
      this.store.set(key, { expiresAt: this.now() + MUTATION_TTL_MS });
      return this.begin(scope, generation);
    })();
  }

  begin(scope: string, generation: string): InteractionGroup {
    this.store.set(`interaction-group:${scope}`, { generation, expiresAt: this.now() + MUTATION_TTL_MS });
    return { scope, generation };
  }

  current(group: InteractionGroup, by?: string): boolean {
    const state = this.store.get<GroupState>(`interaction-group:${group.scope}`);
    return state?.generation === group.generation && (!state.claimedBy || state.claimedBy === by);
  }

  close(group: InteractionGroup): void {
    if (this.current(group)) this.store.clear(`interaction-group:${group.scope}`);
  }

  issue(action: A, options: { chatId: string; userId?: string; cardId?: string; workspaceId?: string; sessionId?: string;
    mutation?: boolean; ttlMs?: number; reuse?: boolean; group?: InteractionGroup }): string {
    const now = this.now();
    const mutation = !!options.mutation || !!options.group;
    // A card redrawn in place keeps its buttons: the same action on the same card is the same button, until it expires.
    const ref = options.reuse && options.cardId && !mutation
      ? `interaction-ref:${options.cardId}:${createHash("sha256").update(JSON.stringify(action)).digest("base64url").slice(0, 16)}` : undefined;
    if (ref) {
      const existing = this.store.get<{ id: string; expiresAt: number }>(ref);
      if (existing && existing.expiresAt - now > 24 * 3600_000 && this.store.get(`interaction:${existing.id}`)) return existing.id;
    }
    const id = `${PREFIX}${randomBytes(9).toString("base64url")}`;
    const expiresAt = now + (options.ttlMs ?? (mutation ? MUTATION_TTL_MS : NAVIGATION_TTL_MS));
    this.store.set(`interaction:${id}`, {
      action, chatId: options.chatId, userId: options.userId, cardId: options.cardId, workspaceId: options.workspaceId,
      sessionId: options.sessionId, group: options.group, mutation, createdAt: now, expiresAt,
    } satisfies Interaction<A>);
    if (ref) this.store.set(ref, { id, expiresAt });
    return id;
  }

  /** Checks a press against what the button was issued for. It neither consumes nor changes anything. */
  open(data: string, context: { chatId: string; userId?: string; messageId?: number; by?: string }):
    { ok: true; id: string; interaction: Interaction<A> } | { ok: false; reason: InteractionRefusal } {
    if (!data.startsWith(PREFIX) || data.length > 64) return { ok: false, reason: "unknown" };
    const interaction = this.store.get<Interaction<A>>(`interaction:${data}`);
    if (!interaction) return { ok: false, reason: "unknown" };
    if (interaction.chatId !== context.chatId || (interaction.userId && interaction.userId !== context.userId)) return { ok: false, reason: "foreign" };
    if (interaction.cardId && context.messageId !== undefined) {
      const sent = this.cardMessageId(interaction.cardId);
      if (sent !== undefined && sent !== context.messageId) return { ok: false, reason: "foreign" };
    }
    if (interaction.group && !this.current(interaction.group, context.by)) return { ok: false, reason: "consumed" };
    if (interaction.consumedAt !== undefined) {
      return interaction.consumedBy === context.by ? { ok: true, id: data, interaction } : { ok: false, reason: "consumed" };
    }
    if (interaction.expiresAt <= this.now()) return { ok: false, reason: "expired" };
    return { ok: true, id: data, interaction };
  }

  /**
   * Marks a mutation used, atomically: of two presses racing, exactly one gets `true`. The row that used it gets `true`
   * again when it retries, so an attempt cut short by an outage finishes instead of being refused as a repeat.
   */
  consume(id: string, by: string): boolean {
    return this.store.db.transaction(() => {
      const interaction = this.store.get<Interaction<A>>(`interaction:${id}`);
      if (!interaction) return false;
      const group = interaction.group;
      if (group && !this.current(group, by)) return false;
      if (interaction.consumedAt !== undefined) return interaction.consumedBy === by;
      if (interaction.expiresAt <= this.now()) return false;
      if (group) this.store.set(`interaction-group:${group.scope}`, { generation: group.generation, claimedBy: by, expiresAt: interaction.expiresAt });
      this.store.set(`interaction:${id}`, { ...interaction, consumedAt: this.now(), consumedBy: by });
      return true;
    })();
  }

  /** Gives a used mutation back when its press was refused and changed nothing, so the button works once the state allows. */
  release(id: string, by: string): void {
    this.store.db.transaction(() => {
      const interaction = this.store.get<Interaction<A>>(`interaction:${id}`);
      if (!interaction?.consumedAt || interaction.consumedBy !== by || interaction.group) return;
      const { consumedAt: _at, consumedBy: _by, ...unused } = interaction;
      this.store.set(`interaction:${id}`, unused);
    })();
  }

  /** Expired buttons are forgotten a day after they stop working, so a late press still reads as expired, not unknown. */
  prune(): void {
    this.store.assertWriter?.();
    const cutoff = this.now() - 24 * 3600_000;
    this.store.db.prepare("DELETE FROM gateway_state WHERE (key LIKE 'interaction:ix:%' OR key LIKE 'interaction-ref:%' OR key LIKE 'interaction-group:%') AND json_extract(value,'$.expiresAt')<?").run(cutoff);
  }

  private cardMessageId(cardId: string): number | undefined {
    const replaced = this.store.get<{ message_id: number }>(`telegram-replacement:${cardId}`);
    if (replaced?.message_id) return replaced.message_id;
    const row = this.store.row(cardId);
    if (row?.state !== "done" || !row.result) return undefined;
    try { const result = JSON.parse(row.result); return typeof result?.message_id === "number" ? result.message_id : undefined; } catch { return undefined; }
  }
}
