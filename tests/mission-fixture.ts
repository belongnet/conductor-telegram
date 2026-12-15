import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { getDb, closeDb } from "../src/store/db.js";
import { createWorkspace, getWorkspace } from "../src/store/queries.js";
import { GatewayStore } from "../src/cloud/store.js";
import { FileBridge } from "../src/cloud/bridge.js";
import { CloudEngine } from "../src/cloud/engine.js";
import { CloudGitHub } from "../src/cloud/catalog.js";
import { processQueue, TelegramDelivery, type TelegramCall, type TelegramJob } from "../src/cloud/telegram.js";
import { ConductorApiError, type ConductorApiClient } from "../src/integrations/conductor-api.js";
import { CloudCommands } from "../src/cloud/commands.js";

export const OWNER = 9;
export const GROUP = "-1001234";

interface Options { chat?: string; owner?: string | undefined; sync?: string }
export type Fixture = ReturnType<typeof createFixture>;
type From = Record<string, unknown> | null;

export async function fixture(fn: (f: Fixture) => Promise<void>, options: Options = {}): Promise<void> {
  const f = createFixture(options);
  try { await fn(f); } finally { closeDb(); rmSync(f.dir, { recursive: true, force: true }); }
}

/** A card as the owner reads it: the HTML text Telegram is given, or its rich Markdown where there is no text. */
export function text(job: TelegramJob): string {
  let current: TelegramJob | undefined = job;
  while (current && current.payload.text === undefined && current.fallback) current = current.fallback;
  const html = String(current?.payload.text ?? job.payload.rich_message?.markdown ?? job.payload.caption ?? "");
  return html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function createFixture(options: Options) {
  closeDb();
  const dir = mkdtempSync(path.join(os.tmpdir(), "ct-mission-"));
  const store = new GatewayStore(getDb(path.join(dir, "state.db")));
  const chat = options.chat ?? GROUP;
  const owner = "owner" in options ? options.owner : String(OWNER);
  const bridge = new FileBridge(store, "http://127.0.0.1", path.join(dir, "files"));
  const calls: Array<{ method: string; payload: any }> = [];
  const failures = new Map<string, unknown>();
  /** A refusal decided per call, for features Telegram refuses only in some forms. */
  let reject: ((method: string, payload: any) => unknown) | undefined;
  let messageId = 1000;
  let topicId = 70;
  const telegram: TelegramCall = async (method, payload) => {
    calls.push({ method, payload });
    const failure = failures.get(method) ?? reject?.(method, payload);
    if (failure) throw failure;
    if (method === "createForumTopic") return { message_thread_id: ++topicId };
    if (method === "getFile") return { file_path: `voice/${payload.file_id}`, file_size: 10 };
    if (/^send/.test(method)) return { message_id: ++messageId };
    return true;
  };
  const sessions: any[] = [{ id: "s1", name: "Fix login", deepLink: "conductor://s1", model: "fable-5-2" }];
  const status = new Map<string, "idle" | "working" | "error">();
  const messages: any[] = [];
  const mutations: Array<[string, ...unknown[]]> = [];
  let preview: { port: number; url: string } | null = null;
  const sections = [{ id: "sec-backend", name: "Backend", workspaceIds: [] as string[] }, { id: "sec-web", name: "Web", workspaceIds: [] as string[] }];
  const remoteWorkspaces: any[] = [];
  const api: Record<string, (...args: any[]) => Promise<any>> = {
    listProjects: async () => [{ id: "p1", name: "repo", gitRemote: "git@github.com:org/repo.git" }, { id: "p2", name: "site", gitRemote: "git@github.com:org/site.git" }],
    getIdentity: async () => ({ userId: "owner" }),
    createWorkspace: async (input: any) => { mutations.push(["createWorkspace", input]); return { workspaceId: "w1", sessionId: "s1", deepLink: "conductor://w1" }; },
    getWorkspace: async (id: string) => remoteWorkspaces.find((w) => w.id === id) ?? { id: "w1", name: "Fix login", repoUrl: "https://github.com/org/repo", deepLink: "conductor://w1", state: "ready" },
    getWorkspaceStatus: async () => ({ workspaceId: "w1", status: "ready" }),
    listProjectWorkspaces: async () => [],
    listWorkspaces: async () => remoteWorkspaces,
    listWorkspaceSessions: async (id: string) => id === "w1" ? sessions : [{ id: `${id}-s`, name: "App thread", deepLink: "conductor://app", model: "gpt-6.1-sol" }],
    getSession: async (id: string) => sessions.find((s) => s.id === id) ?? { id, name: "App thread", deepLink: "conductor://app", model: "gpt-6.1-sol" },
    createSession: async (input: any) => {
      mutations.push(["createSession", input]);
      const session = { id: `s${sessions.length + 1}`, name: input.name, deepLink: "conductor://session", model: input.model };
      sessions.push(session);
      return session;
    },
    renameSession: async (id: string, name: string) => ({ id, name }),
    getSessionStatus: async (sessionId: string) => ({ workspaceId: sessionId.startsWith("remote") ? sessionId.replace(/-s$/, "") : "w1", sessionId,
      status: status.get(sessionId) ?? "idle", updatedAt: new Date().toISOString() }),
    getMessage: async (id: string) => { const found = messages.find((m) => m.id === id); if (!found) throw new ConductorApiError("Not found", 404); return found; },
    sendMessage: async (input: any) => {
      mutations.push(["sendMessage", input]);
      messages.push({ id: input.messageId, sessionId: input.sessionId, type: "user", content: input.message, sessionIndex: messages.length, receivedAt: new Date().toISOString() });
      return { messageId: input.messageId, state: "sent" };
    },
    listSessionMessages: async ({ sessionId }: any) => messages.filter((m) => m.sessionId === sessionId),
    getSessionMessageTail: async (id: string) => messages.filter((m) => m.sessionId === id),
    getLatestSessionMessage: async () => null,
    cancelSession: async (id: string) => { mutations.push(["cancelSession", id]); status.set(id, "idle"); return { workspaceId: "w1", sessionId: id, status: "idle", canceledQueuedMessages: 0 }; },
    archiveWorkspace: async (id: string) => { mutations.push(["archiveWorkspace", id]); return { workspaceId: id, status: "archived" }; },
    sleepWorkspace: async (id: string) => { mutations.push(["sleepWorkspace", id]); return { workspaceId: id, status: "sleeping" }; },
    unarchiveWorkspace: async (id: string) => { mutations.push(["unarchiveWorkspace", id]); return { workspaceId: id, status: "ready" }; },
    archiveSession: async (id: string) => {
      mutations.push(["archiveSession", id]);
      const session = sessions.find((s) => s.id === id);
      if (session) session.archivedAt = new Date().toISOString();
      return { sessionId: id, status: "archived", canceledQueuedMessages: 0 };
    },
    unarchiveSession: async (id: string) => {
      mutations.push(["unarchiveSession", id]);
      const session = sessions.find((s) => s.id === id);
      if (session) session.archivedAt = null;
      return { sessionId: id, status: "unarchived" };
    },
    getWorkspacePreview: async () => preview,
    setWorkspacePreview: async (id: string, port: number) => {
      mutations.push(["setWorkspacePreview", id, port]);
      preview = { port, url: `https://preview-${port}.conductor.test` };
      return preview;
    },
    deleteWorkspacePreview: async (id: string) => { mutations.push(["deleteWorkspacePreview", id]); preview = null; return null; },
    listSections: async () => sections,
    createSection: async (input: any) => {
      mutations.push(["createSection", input]);
      const section = { id: `sec-${sections.length + 1}`, name: input.name, workspaceIds: [] as string[] };
      sections.push(section);
      return section;
    },
    setWorkspaceSection: async (id: string, sectionId: string | null) => {
      mutations.push(["setWorkspaceSection", id, sectionId]);
      for (const section of sections) section.workspaceIds = section.workspaceIds.filter((w) => w !== id);
      if (sectionId) sections.find((s) => s.id === sectionId)?.workspaceIds.push(id);
    },
    listFavoriteModels: async () => [],
    runSql: async () => ({ columns: [], rows: [] }),
    createAttachment: async () => { throw new ConductorApiError("Not found", 404); },
  };
  const boot = () => {
    const engine = new CloudEngine(store, api as unknown as ConductorApiClient, bridge, new CloudGitHub("test"), undefined, true);
    engine.github.access = async () => ({ readable: true, status: 200 });
    return { engine, commands: new CloudCommands(store, engine, telegram, chat, owner, options.sync), delivery: new TelegramDelivery(store, telegram) };
  };
  store.set("conductor-user-id", "owner");
  store.set("telegram-bot-username", "conductor_test_bot");
  let { engine, commands, delivery } = boot();
  /** A gateway restart: everything in memory is new, and only what SQLite holds carries over. */
  const restart = () => {
    store.db.prepare("UPDATE gateway_queue SET state='pending' WHERE state='running'").run();
    ({ engine, commands, delivery } = boot());
  };
  let update = 0;
  const nextUpdate = () => ++update;

  /** Delivers everything queued for Telegram, without waiting out pacing. */
  async function deliver(rounds = 200): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      store.db.prepare("DELETE FROM gateway_state WHERE key LIKE 'telegram-chat-after:%' OR key='telegram-not-before'").run();
      store.db.prepare("UPDATE gateway_queue SET available_at=0 WHERE kind='telegram' AND state='pending'").run();
      const pending = store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind='telegram' AND state='pending'").get() as { n: number };
      if (!pending.n) return;
      await delivery.tick();
    }
  }

  /** Runs the gateway's own queues: updates, buttons, widget queries and Conductor actions. */
  async function work(): Promise<void> {
    for (let i = 0; i < 6; i++) {
      store.db.prepare("UPDATE gateway_queue SET available_at=0 WHERE state='pending' AND kind!='telegram'").run();
      await processQueue(store, ["update"], (row) => commands.handle(row));
      await processQueue(store, ["interaction"], (row) => commands.mission.interaction(row));
      await processQueue(store, ["widget"], (row) => commands.mission.widget(row));
      await processQueue(store, ["cloud"], (row) => engine.action(row));
    }
  }

  /** Someone, the owner by default, writes in the chat. Returns the update id. */
  async function say(body: string, extra: Record<string, unknown> = {}, from: From = { id: OWNER }): Promise<number> {
    const id = nextUpdate();
    store.ingest([{ update_id: id, message: { message_id: 500 + id, chat: { id: Number(chat), type: chat.startsWith("-") ? "supergroup" : "private" },
      ...(from ? { from } : {}), date: Math.floor(Date.now() / 1000), text: body, ...extra } }]);
    await work();
    return id;
  }

  function job(id: string): TelegramJob {
    const row = store.row(id);
    assert.ok(row, `no row ${id}`);
    return JSON.parse(row.payload) as TelegramJob;
  }

  function buttons(card: TelegramJob): Array<{ text: string; callback_data?: string; url?: string; style?: string; copy_text?: { text: string } }> {
    return (card.payload.reply_markup?.inline_keyboard ?? []).flat();
  }

  function button(card: TelegramJob, label: RegExp): string {
    const found = buttons(card).find((b) => label.test(b.text));
    assert.ok(found?.callback_data, `no button ${label} in: ${buttons(card).map((b) => b.text).join(" | ")}`);
    return found.callback_data!;
  }

  /** Someone, the owner by default, presses a button on the delivered card queued under this row id. */
  async function press(cardId: string, data: string, from: From = { id: OWNER }): Promise<number> {
    const id = nextUpdate();
    const row = store.row(cardId);
    const result = row?.result ? JSON.parse(row.result) : undefined;
    const replaced = store.get<{ message_id: number }>(`telegram-replacement:${cardId}`);
    const card = row ? JSON.parse(row.payload) as TelegramJob : undefined;
    store.ingest([{ update_id: id, callback_query: { id: `cb-${id}`, ...(from ? { from } : {}), data, message: {
      message_id: replaced?.message_id ?? result?.message_id ?? 1, chat: { id: Number(chat) },
      ...(card?.payload.message_thread_id ? { message_thread_id: card.payload.message_thread_id } : {}) } } }]);
    await work();
    return id;
  }

  /** What the last answered press was told. */
  function toast(): string | undefined {
    return calls.filter((c) => c.method === "answerCallbackQuery").at(-1)?.payload.text;
  }

  /** The newest queued Telegram job matching a predicate. */
  function latest(predicate: (job: TelegramJob, id: string) => boolean): { id: string; job: TelegramJob } {
    const rows = store.db.prepare("SELECT id,payload FROM gateway_queue WHERE kind='telegram' ORDER BY rowid DESC").all() as Array<{ id: string; payload: string }>;
    for (const row of rows) { const parsed = JSON.parse(row.payload) as TelegramJob; if (predicate(parsed, row.id)) return { id: row.id, job: parsed }; }
    assert.fail("no matching Telegram job");
  }

  /** Launches one workspace and delivers what that sends, so it has its topic where the chat has topics. */
  async function launch(): Promise<string> {
    const ws = createWorkspace({ name: "Fix login", prompt: "Fix the login", repoPath: "conductor-project:p1", telegramChatId: chat });
    engine.queue(`launch-${ws.id}`, { type: "launch", trackedId: ws.id, projectId: "p1", prompt: "Fix the login" });
    await work();
    await deliver();
    return ws.id;
  }

  const topic = (trackedId: string): number => {
    const thread = getWorkspace(trackedId)?.telegramThreadId;
    assert.ok(thread, "the workspace has a topic");
    return thread;
  };

  return { dir, store, chat, bridge, api, calls, failures, sessions, status, messages, mutations, sections, remoteWorkspaces,
    get engine() { return engine; }, get commands() { return commands; }, get delivery() { return delivery; },
    set reject(fn: ((method: string, payload: any) => unknown) | undefined) { reject = fn; },
    restart, nextUpdate, deliver, work, say, job, buttons, button, press, toast, latest, launch, topic, preview: () => preview };
}

export function question(f: Fixture, trackedId: string, text: string, options?: string[]): number {
  return f.bridge.event(trackedId, { id: randomUUID(), type: "human_request", payload: { question: text, ...(options ? { options } : {}) } }).decisionId!;
}
