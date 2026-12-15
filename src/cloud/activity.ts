import type Database from "better-sqlite3";
import type { GatewayStore } from "./store.js";

/**
 * What happened to each workspace, in order: the record Mission Control counts from and summaries read.
 *
 * Each entry is written once, keyed by what caused it, so a retried step or a replayed poll records nothing twice.
 * It is a log of what the gateway did and saw, never a source of truth for Conductor's state.
 */
export type ActivityKind =
  | "started" | "sent" | "resumed" | "recovered" | "finished" | "failed" | "canceled" | "stopped"
  | "archived" | "restored" | "slept" | "linked" | "moved" | "preview" | "thread";

export interface ActivityEntry {
  id: number;
  at: number;
  workspaceId: string;
  sessionId: string | null;
  kind: ActivityKind;
  detail: string | null;
}

const RETENTION_MS = 30 * 24 * 3600_000;

export function ensureActivitySchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, at INTEGER NOT NULL,
      workspace_id TEXT NOT NULL, session_id TEXT, kind TEXT NOT NULL, detail TEXT
    );
    CREATE INDEX IF NOT EXISTS gateway_activity_at ON gateway_activity(at);
    CREATE INDEX IF NOT EXISTS gateway_activity_workspace ON gateway_activity(workspace_id, at);
  `);
}

export function recordActivity(store: GatewayStore, input: { key: string; workspaceId: string; sessionId?: string | null; kind: ActivityKind;
  detail?: string | null; at?: number }): void {
  store.assertWriter?.();
  store.db.prepare("INSERT OR IGNORE INTO gateway_activity(key,at,workspace_id,session_id,kind,detail) VALUES(?,?,?,?,?,?)")
    .run(input.key, input.at ?? Date.now(), input.workspaceId, input.sessionId ?? null, input.kind, input.detail ? input.detail.slice(0, 300) : null);
}

/** Filter in SQLite so traffic from other chats can never crowd out the owner's results. */
export function activitySince(store: GatewayStore, since: number,
  options: { workspaceIds?: string[]; kind?: ActivityKind; limit?: number } = {}): ActivityEntry[] {
  const ids = options.workspaceIds ? JSON.stringify(options.workspaceIds) : null;
  return store.db.prepare(`SELECT id,at,workspace_id AS workspaceId,session_id AS sessionId,kind,detail FROM gateway_activity
    WHERE at>=? AND (? IS NULL OR workspace_id IN (SELECT value FROM json_each(?))) AND (? IS NULL OR kind=?)
    ORDER BY at DESC, id DESC LIMIT ?`)
    .all(since, ids, ids, options.kind ?? null, options.kind ?? null, Math.max(1, Math.min(options.limit ?? 500, 2000))) as ActivityEntry[];
}

/** One row per workspace and event kind, regardless of how many turns ran during the window. */
export function activityTotals(store: GatewayStore, since: number, workspaceIds: string[], kind?: ActivityKind) {
  return store.db.prepare(`SELECT workspace_id AS workspaceId, kind, count(*) AS total, max(at) AS at FROM gateway_activity
    WHERE at>=? AND workspace_id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR kind=?)
    GROUP BY workspace_id,kind ORDER BY at DESC`)
    .all(since, JSON.stringify(workspaceIds), kind ?? null, kind ?? null) as Array<{ workspaceId: string; kind: ActivityKind; total: number; at: number }>;
}

/** The latest entry of the given kinds for one workspace. */
export function lastActivity(store: GatewayStore, workspaceId: string, kinds?: ActivityKind[]): ActivityEntry | undefined {
  const filter = kinds?.length ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : "";
  const row = store.db.prepare(`SELECT id,at,workspace_id,session_id,kind,detail FROM gateway_activity WHERE workspace_id=?${filter} ORDER BY at DESC, id DESC LIMIT 1`)
    .get(workspaceId, ...(kinds ?? [])) as { id: number; at: number; workspace_id: string; session_id: string | null; kind: ActivityKind; detail: string | null } | undefined;
  return row ? { id: row.id, at: row.at, workspaceId: row.workspace_id, sessionId: row.session_id, kind: row.kind, detail: row.detail } : undefined;
}

export function pruneActivity(store: GatewayStore, now = Date.now()): void {
  store.assertWriter?.();
  store.db.prepare("DELETE FROM gateway_activity WHERE at<?").run(now - RETENTION_MS);
}
