import { getAllWorkspacesForChat, getPendingDecisionsForChat, getWorkspace } from "../store/queries.js";
import type { Decision, Workspace } from "../types/index.js";
import { activitySince, lastActivity } from "./activity.js";
import type { GatewayStore } from "./store.js";

/** What the dashboard knows about one workspace, read from local state only: rendering never waits on the network. */
export interface WorkItem {
  trackedId: string;
  name: string;
  status: Workspace["status"];
  chatId: string;
  threadId: number | null;
  agent?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  /** When the current turn was sent. */
  since?: number;
  /** The latest line of progress or reply. */
  pulse?: string;
  pulseAt?: number;
  prUrl?: string | null;
  synced: boolean;
}

export interface AttentionItem {
  kind: "decision" | "blocked" | "failed";
  trackedId: string;
  name: string;
  text: string;
  at: number;
  decisionId?: number;
  options?: string[];
  rowId?: string;
}

export interface Snapshot {
  at: number;
  running: WorkItem[];
  attention: AttentionItem[];
  done: WorkItem[];
  idle: WorkItem[];
  counts: { running: number; attention: number; done: number };
}

const DONE_WINDOW_MS = 24 * 3600_000;
const BLOCKED_WINDOW_MS = 3 * 24 * 3600_000;
const TERMINAL = new Set(["done", "stopped", "failed", "archived"]);

interface SessionStateLike { agent?: string; model?: string; effort?: string; fastMode?: boolean; sentAt?: number; terminal?: boolean; stopped?: boolean; seenWorking?: boolean }

/** The thread the dashboard should describe: a turn that is still running, not an idle thread that happens to be selected. */
function describedSession(store: GatewayStore, trackedId: string, selectedId?: string | null): SessionStateLike | undefined {
  const selected = selectedId ? store.get<SessionStateLike>(`session:${selectedId}`) : undefined;
  const rows = store.db.prepare("SELECT value FROM gateway_state WHERE key LIKE 'session:%' AND json_extract(value,'$.trackedId')=?")
    .all(trackedId) as Array<{ value: string }>;
  const working = rows.map((row) => JSON.parse(row.value) as SessionStateLike)
    .filter((session) => session.seenWorking && !session.terminal && !session.stopped)
    .sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0));
  // The selected thread speaks for the workspace while it is the one working. An idle selection yields to a sibling that is.
  if (selected && !selected.terminal && !selected.stopped && (selected.seenWorking || !working.length)) return selected;
  return working[0] ?? selected;
}

export function workItem(store: GatewayStore, ws: Workspace): WorkItem {
  const binding = store.binding(ws.id);
  const session = describedSession(store, ws.id, binding?.sessionId);
  const pulse = store.get<{ at: number; text: string }>(`pulse:${ws.id}`);
  const started = lastActivity(store, ws.id, ["started", "sent", "resumed", "recovered"]);
  return {
    trackedId: ws.id,
    name: ws.conductorWorkspaceName ?? ws.name,
    status: ws.status,
    chatId: ws.telegramChatId,
    threadId: ws.telegramThreadId,
    // The thread's own model wins: it is what actually runs, including after a provider switch.
    agent: session?.agent ?? binding?.agent,
    model: session?.model ?? binding?.model,
    effort: session?.effort ?? binding?.effort,
    fastMode: session?.fastMode ?? binding?.fastMode,
    since: session?.sentAt ?? started?.at,
    pulse: pulse?.text,
    pulseAt: pulse?.at,
    prUrl: binding?.prUrl ?? null,
    synced: !!binding?.synced,
  };
}

export function decisionOptions(decision: Decision): string[] {
  try { const parsed = JSON.parse(decision.options ?? "[]"); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; }
}

/** A question still owed an answer: its work is live, so its answer can still reach the agent. */
export function openDecisions(chats: string[], limit = 50): Decision[] {
  const seen = new Set<number>();
  const out: Decision[] = [];
  for (const chat of chats) {
    for (const decision of getPendingDecisionsForChat(chat, limit, { liveOnly: true })) {
      if (seen.has(decision.id)) continue;
      const ws = getWorkspace(decision.workspaceId);
      if (!ws || ws.archivedAt || TERMINAL.has(ws.status)) continue;
      seen.add(decision.id);
      out.push(decision);
    }
  }
  return out.sort((a, b) => b.id - a.id).slice(0, limit);
}

export function buildSnapshot(store: GatewayStore, chats: string[], now = Date.now()): Snapshot {
  const workspaces = [...new Map(chats.flatMap((chat) => getAllWorkspacesForChat(chat, -1)).map((ws) => [ws.id, ws])).values()]
    .filter((ws) => !ws.archivedAt && (store.binding(ws.id) || ws.repoPath.startsWith("conductor-project:")));
  const ids = new Set(workspaces.map((ws) => ws.id));
  const items = new Map(workspaces.map((ws) => [ws.id, workItem(store, ws)]));
  const attention: AttentionItem[] = [];
  for (const decision of openDecisions(chats)) {
    const item = items.get(decision.workspaceId);
    attention.push({ kind: "decision", trackedId: decision.workspaceId, name: item?.name ?? "workspace", text: decision.question,
      at: sqliteTime(decision.createdAt) ?? now, decisionId: decision.id, options: decisionOptions(decision) });
  }
  const dismissed = new Set(store.get<string[]>("inbox-dismissed") ?? []);
  const blocked = store.db.prepare("SELECT id,error,payload,created_at FROM gateway_queue WHERE state='blocked' AND kind IN ('cloud','media','route') AND created_at>=? ORDER BY created_at DESC LIMIT 50")
    .all(now - BLOCKED_WINDOW_MS) as Array<{ id: string; error: string | null; payload: string; created_at: number }>;
  for (const row of blocked) {
    if (dismissed.has(row.id)) continue;
    let payload: any; try { payload = JSON.parse(row.payload); } catch { continue; }
    const trackedId: string | undefined = payload.trackedId ?? payload.action?.trackedId;
    if (!trackedId || !ids.has(trackedId)) continue;
    // One blocked item per workspace: the newest says what is wrong now.
    if (attention.some((item) => item.kind === "blocked" && item.trackedId === trackedId)) continue;
    attention.push({ kind: "blocked", trackedId, name: items.get(trackedId)!.name, text: row.error ?? "Operation needs attention", at: row.created_at, rowId: row.id });
  }
  // A turn whose last word was an error waits for the owner until something newer happens in that workspace.
  const failedIds = new Set<string>();
  for (const ws of workspaces) {
    const last = lastActivity(store, ws.id);
    if (last?.kind !== "failed" || now - last.at > DONE_WINDOW_MS || dismissed.has(`failed:${ws.id}:${last.id}`)) continue;
    failedIds.add(ws.id);
    if (attention.some((item) => item.trackedId === ws.id && item.kind !== "decision")) continue;
    attention.push({ kind: "failed", trackedId: ws.id, name: items.get(ws.id)!.name, text: last.detail ?? "Failed", at: last.at, rowId: `failed:${ws.id}:${last.id}` });
  }
  attention.sort((a, b) => Number(b.kind === "decision") - Number(a.kind === "decision") || b.at - a.at);
  const running = [...items.values()].filter((item) => (item.status === "running" || item.status === "starting") && !failedIds.has(item.trackedId))
    .sort((a, b) => (b.pulseAt ?? b.since ?? 0) - (a.pulseAt ?? a.since ?? 0));
  // activitySince is newest first. The first finish for a workspace is the one Done today should show.
  const finished = new Map<string, number>();
  for (const entry of activitySince(store, now - DONE_WINDOW_MS, { workspaceIds: [...ids] })) {
    if (entry.kind === "finished" && !finished.has(entry.workspaceId)) finished.set(entry.workspaceId, entry.at);
  }
  const done = [...items.values()].filter((item) => item.status === "done" && finished.has(item.trackedId))
    .sort((a, b) => (finished.get(b.trackedId) ?? 0) - (finished.get(a.trackedId) ?? 0))
    .map((item) => ({ ...item, since: finished.get(item.trackedId) }));
  const idle = [...items.values()].filter((item) => !running.includes(item) && !done.some((d) => d.trackedId === item.trackedId));
  return { at: now, running, attention, done, idle, counts: { running: running.length, attention: attention.length, done: done.length } };
}

/** The workspaces a reference names, matched by id or by the 8-character prefix the widget carries. */
export function resolveWorkspaceRef(chats: string[], ref: string): Workspace | undefined {
  const id = ref.trim().toLowerCase();
  if (!/^[0-9a-f-]{8,36}$/.test(id)) return undefined;
  const matches = chats.flatMap((chat) => getAllWorkspacesForChat(chat, -1)).filter((ws) => ws.id.toLowerCase().startsWith(id));
  const unique = [...new Map(matches.map((ws) => [ws.id, ws])).values()];
  return unique.length === 1 ? unique[0] : undefined;
}

/** SQLite's datetime('now') is UTC without a zone: "2026-12-14 19:00:00". */
export function sqliteTime(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
  return Number.isFinite(parsed) ? parsed : undefined;
}
