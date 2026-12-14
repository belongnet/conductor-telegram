import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { deflateSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { getDb, closeDb } from "../src/store/db.js";
import { createWorkspace, getDecision, getWorkspace, linkTelegramMessage, updateWorkspaceThreadId } from "../src/store/queries.js";
import { GatewayStore } from "../src/cloud/store.js";
import { FileBridge } from "../src/cloud/bridge.js";
import { CloudEngine } from "../src/cloud/engine.js";
import { CloudGitHub } from "../src/cloud/catalog.js";
import { enqueueProgress, enqueueText, processQueue, TelegramDelivery, type TelegramCall, type TelegramJob } from "../src/cloud/telegram.js";
import { ConductorApiError, type ConductorApiClient } from "../src/integrations/conductor-api.js";
import { ConductorMcpError, type ConductorMcpClient } from "../src/integrations/conductor-mcp.js";
import { CloudCommands } from "../src/cloud/commands.js";
import { MISSION_WIDGET_HTML, encodeWidgetState } from "../src/cloud/mission-widget.js";
import { parseHours } from "../src/cloud/mission.js";
import { recordActivity } from "../src/cloud/activity.js";
import { COMMANDS, helpText, menuCommands } from "../src/cloud/registry.js";
import { applyTelegramFeatures } from "../src/cloud/runtime.js";
import { cardHtml } from "../src/cloud/rich.js";
import { detectIntent, normalizeRequest } from "../src/cloud/intents.js";

const OWNER = 9;
const GROUP = "-1001234";

interface Options { chat?: string; owner?: string | undefined; sync?: string }
type Fixture = ReturnType<typeof createFixture>;
type From = Record<string, unknown> | null;

async function fixture(fn: (f: Fixture) => Promise<void>, options: Options = {}): Promise<void> {
  const f = createFixture(options);
  try { await fn(f); } finally { closeDb(); rmSync(f.dir, { recursive: true, force: true }); }
}

/** A card as the owner reads it: the HTML text Telegram is given, or its rich Markdown where there is no text. */
function text(job: TelegramJob): string {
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

function question(f: Fixture, trackedId: string, text: string, options?: string[]): number {
  return f.bridge.event(trackedId, { id: randomUUID(), type: "human_request", payload: { question: text, ...(options ? { options } : {}) } }).decisionId!;
}

test("the owner's private chat sees all the gateway's work; a synced group sees and controls only its own", () => fixture(async (f) => {
  const mine = await f.launch();
  const secret = question(f, mine, "Rotate the payroll_prod password?", ["Yes", "No"]);
  f.remoteWorkspaces.push({ id: "remote-1", name: "Synced docs", creatorId: "owner", repoUrl: "https://github.com/org/site", deepLink: "conductor://remote-1", state: "ready", createdAt: "" });
  const synced = createWorkspace({ name: "Synced docs", prompt: "Docs", repoPath: "conductor-project:p2", telegramChatId: GROUP });
  updateWorkspaceThreadId(synced.id, 77);
  f.store.bind(synced.id, { ...f.store.binding(mine)!, workspaceId: "remote-1", sessionId: "remote-1-s", projectId: "p2", synced: true });
  f.store.set(`cloud-synced:${synced.id}`, true);
  const asked = question(f, synced.id, "Publish the docs?", ["Publish", "Wait"]);
  const inGroup = { chat: { id: Number(GROUP), type: "supergroup" }, message_thread_id: 77 };
  const groupInbox = await f.say("/inbox", inGroup);
  const seen = text(f.job(`update:${groupInbox}:card`));
  assert.match(seen, /Publish the docs\?/);
  assert.doesNotMatch(seen, /payroll_prod|Fix login/, "the private chat's work stays out of a group others can read");
  const privateInbox = await f.say("/inbox");
  const all = text(f.job(`update:${privateInbox}:card`));
  assert.match(all, /Publish the docs\?/);
  assert.match(all, /payroll_prod/);
  // The private chat answers what its inbox shows; the group cannot answer the private chat's questions.
  const answered = await f.say(`/answer ${asked} Publish`);
  assert.equal(getDecision(asked)?.answer, "Publish");
  assert.equal(text(f.job(`update:${answered}:reply:0`)), "Answer recorded.");
  const refused = await f.say(`/answer ${secret} Yes`, inGroup);
  assert.equal(getDecision(secret)?.answeredAt, null);
  assert.match(text(f.job(`update:${refused}:reply:0`)), /^There is no question \d+ here/);
}, { chat: String(OWNER), owner: String(OWNER), sync: GROUP }));

// ── The dashboard ──────────────────────────────────────────────────────────────────────────────────────────────────

test("/home in a group is a rich card whose buttons carry only opaque ids", () => fixture(async (f) => {
  await f.launch();
  const update = await f.say("/home");
  const card = f.job(`update:${update}:home`);
  assert.equal(card.method, "sendRichMessage");
  assert.equal(card.payload.disable_notification, true);
  assert.match(text(card), /Mission Control/);
  assert.match(text(card), /NEEDS YOUR ATTENTION/);
  for (const b of f.buttons(card)) if (b.callback_data) assert.match(b.callback_data, /^ix:[\w-]{12}$/);
  assert.ok(f.buttons(card).some((b) => b.style === "primary" && /New task/.test(b.text)));
  assert.equal(f.store.get<any>(`home:${GROUP}`).anchorId, `update:${update}:home`);
  // Clients without rich messages get the same buttons on an HTML card.
  assert.equal(card.fallback?.method, "sendMessage");
  assert.deepEqual(card.fallback?.payload.reply_markup, card.payload.reply_markup);
}));

test("/home in a private chat is a live widget, and a card wherever Telegram has no widgets", () => fixture(async (f) => {
  applyTelegramFeatures(f.store, {});
  await f.launch();
  const update = await f.say("/home");
  const homeId = `update:${update}:home`;
  const widget = f.job(homeId);
  assert.equal(widget.method, "sendWidget");
  assert.equal(widget.payload.allow_queries, true);
  assert.equal(widget.payload.html, MISSION_WIDGET_HTML);
  assert.ok(Buffer.byteLength(widget.payload.chat_data) <= 1024);
  assert.equal(JSON.parse(widget.payload.chat_data).v, 1);
  // Telegram says there is no such method: the card goes instead, and later dashboards skip the widget.
  f.failures.set("sendWidget", { response: { error_code: 404, description: "Not Found: method not found" } });
  await f.deliver();
  assert.ok(f.calls.some((c) => c.method === "sendWidget"));
  assert.ok(f.calls.some((c) => c.method === "sendRichMessage" && /Mission Control/.test(c.payload.rich_message.markdown)));
  assert.ok((f.store.get<number>("telegram-unsupported:widget") ?? 0) > Date.now());
  const again = await f.say("/home");
  assert.equal(f.job(`update:${again}:home`).method, "sendRichMessage");
  // The card's buttons work: they were bound to the row, which now holds the card.
  await f.press(homeId, f.button(f.job(homeId), /^Inbox$/));
  assert.match(text(f.latest((j) => j.statusOf === homeId).job), /^Inbox/);
}, { chat: String(OWNER), owner: undefined }));

test("cards fall back to HTML, and a missing method is remembered rather than tried on every card", () => fixture(async (f) => {
  await f.launch();
  f.failures.set("sendRichMessage", { response: { error_code: 404, description: "Not Found: method not found" } });
  const first = await f.say("/inbox");
  await f.deliver();
  const sent = f.calls.filter((c) => c.method === "sendMessage" && /^<b>Inbox<\/b>/.test(c.payload.text));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.parse_mode, "HTML");
  assert.ok(sent[0].payload.reply_markup.inline_keyboard.length);
  assert.equal(f.store.row(`update:${first}:card`)?.state, "done");
  const tries = f.calls.filter((c) => c.method === "sendRichMessage").length;
  const second = await f.say("/inbox");
  assert.equal(f.job(`update:${second}:card`).method, "sendMessage");
  await f.deliver();
  assert.equal(f.calls.filter((c) => c.method === "sendRichMessage").length, tries);
}));

test("a pending question is answered in two taps from the dashboard, once", () => fixture(async (f) => {
  const ws = await f.launch();
  const decisionId = question(f, ws, "Use Postgres or SQLite?", ["Postgres", "SQLite"]);
  const home = await f.say("/home");
  await f.deliver();
  const homeId = `update:${home}:home`;
  assert.match(text(f.job(homeId)), /Use Postgres or SQLite\?/);
  // One: the question, drawn over the dashboard.
  await f.press(homeId, f.button(f.job(homeId), /^Answer · /));
  const asked = f.latest((j) => j.statusOf === homeId).job;
  assert.match(text(asked), /Use Postgres or SQLite\?/);
  // Two: the answer.
  await f.press(homeId, f.button(asked, /^Postgres$/));
  assert.equal(getDecision(decisionId)?.answer, "Postgres");
  assert.match(text(f.latest((j) => j.statusOf === homeId).job), /Answered: Postgres/);
  // The other option cannot overwrite it, and the same button does nothing twice.
  await f.press(homeId, f.button(asked, /^SQLite$/));
  assert.equal(getDecision(decisionId)?.answer, "Postgres");
  await f.press(homeId, f.button(asked, /^Postgres$/));
  assert.equal(f.toast(), "Already done.");
}));

test("strangers' presses are ignored; copied, unknown and expired buttons say why", () => fixture(async (f) => {
  await f.launch();
  const home = await f.say("/home");
  await f.deliver();
  const homeId = `update:${home}:home`;
  const inbox = f.button(f.job(homeId), /^Inbox$/);
  const snapshot = () => ({
    state: f.store.db.prepare("SELECT key,value FROM gateway_state WHERE key!='telegram-offset' ORDER BY key").all(),
    queue: f.store.db.prepare("SELECT id,state FROM gateway_queue WHERE kind!='interaction' ORDER BY id").all(),
  });
  const before = snapshot();
  const calls = f.calls.length;
  for (const from of [{ id: 10 }, { id: 11, is_bot: true }, null]) await f.press(homeId, inbox, from);
  assert.deepEqual(snapshot(), before, "a stranger's press changes nothing");
  assert.equal(f.calls.length, calls, "and is not even answered");
  const raw = async (data: string, messageId: number) => {
    f.store.ingest([{ update_id: f.nextUpdate(), callback_query: { id: `raw-${data}-${messageId}`, from: { id: OWNER }, data,
      message: { message_id: messageId, chat: { id: Number(GROUP) } } } }]);
    await f.work();
    return f.toast();
  };
  const delivered = JSON.parse(f.store.row(homeId)!.result!).message_id as number;
  assert.equal(await raw(inbox, 4242), "This button belongs to another message.");
  assert.equal(await raw("ix:AAAAAAAAAAAA", delivered), "This button no longer works. Send /home for a fresh view.");
  f.store.set(`interaction:${inbox}`, { ...f.store.get<any>(`interaction:${inbox}`), expiresAt: Date.now() - 1 });
  assert.equal(await raw(inbox, delivered), "This button has expired. Send /home for a fresh view.");
}));

test("the dashboard refreshes in place only when what it shows changes, and not while the owner is elsewhere", () => fixture(async (f) => {
  const ws = await f.launch();
  const home = await f.say("/home");
  await f.deliver();
  const homeId = `update:${home}:home`;
  const edits = () => f.store.db.prepare("SELECT id,priority FROM gateway_queue WHERE id LIKE 'home-live:%' ORDER BY rowid").all() as Array<{ id: string; priority: number }>;
  const pushed = (at: number) => f.store.set(`home:${GROUP}`, { ...f.store.get<any>(`home:${GROUP}`), pushedAt: at });
  pushed(0);
  f.commands.mission.tick();
  assert.equal(edits().length, 0, "nothing changed");
  question(f, ws, "Which port?");
  pushed(Date.now());
  f.commands.mission.tick();
  assert.equal(edits().length, 0, "not twice within the refresh interval");
  pushed(0);
  f.commands.mission.tick();
  assert.equal(edits().length, 1);
  assert.equal(edits()[0].priority, 20, "behind anything the owner is waiting for");
  assert.match(text(f.job(edits()[0].id)), /Which port\?/);
  await f.deliver();
  assert.ok(f.calls.some((c) => c.method === "editMessageText" && c.payload.rich_message && /Which port/.test(c.payload.rich_message.markdown)));
  // On another view, the card is left alone.
  await f.press(homeId, f.button(f.job(homeId), /^Activity$/));
  question(f, ws, "Another?");
  pushed(0);
  f.commands.mission.tick();
  assert.equal(edits().length, 1);
  // Back home, it keeps up again.
  await f.press(homeId, f.button(f.latest((j) => j.statusOf === homeId).job, /^← Home$/));
  assert.match(text(f.latest((j) => j.statusOf === homeId).job), /Another\?/);
  assert.equal(f.store.get<any>(`home:${GROUP}`).view, "home");
}));

test("widget requests are answered from local state; strangers and late queries get nothing", () => fixture(async (f) => {
  applyTelegramFeatures(f.store, {});
  const ws = await f.launch();
  const decisionId = question(f, ws, "Ship it?", ["Yes", "No"]);
  const query = async (data: string, from = OWNER, chat = OWNER, age = 0) => {
    const id = f.nextUpdate();
    f.store.ingest([{ update_id: id, widget_query: { id: `wq-${id}`, from: { id: from }, chat: { id: chat, type: "private" }, message_id: 1, data } }]);
    if (age) f.store.db.prepare("UPDATE gateway_queue SET created_at=? WHERE id=?").run(Date.now() - age, `update:${id}`);
    await f.work();
    const answer = f.calls.find((c) => c.method === "answerWidgetQuery" && c.payload.widget_query_id === `wq-${id}`);
    return { id, answer: answer ? JSON.parse(answer.payload.data) : undefined };
  };
  const refresh = (await query("h")).answer;
  assert.equal(refresh.s.c[1], 1);
  assert.equal(refresh.s.a[0][0], `d:${decisionId}`);
  assert.deepEqual((await query(`d:${decisionId}`)).answer.q.slice(2), ["Ship it?", ["Yes", "No"]]);
  const done = (await query(`o:${decisionId}:1`)).answer;
  assert.equal(getDecision(decisionId)?.answer, "No");
  assert.equal(done.ok, "Answered: No");
  assert.equal(done.s.c[1], 0);
  assert.equal((await query(`o:${decisionId}:0`)).answer.ok, "This question was already answered.");
  assert.equal(getDecision(decisionId)?.answer, "No");
  for (const call of f.calls.filter((c) => c.method === "answerWidgetQuery")) assert.ok(Buffer.byteLength(call.payload.data) <= 1024);
  assert.equal((await query("h", 10)).answer, undefined, "a stranger is not answered");
  assert.equal((await query("h", OWNER, 10)).answer, undefined, "nor is another chat");
  assert.equal((await query("h", OWNER, OWNER, 20_000)).answer, undefined, "a query too old to answer in time is left to time out");
  // A row opens its workspace's card below the widget.
  const opened = await query(`w:${ws.slice(0, 13)}`);
  assert.equal(opened.answer.ok, "Opened below.");
  assert.match(text(f.job(`update:${opened.id}:card`)), /Fix login/);
  assert.match((await query("w:00000000")).answer.e, /no longer here/);
}, { chat: String(OWNER), owner: undefined }));

test("the widget answers at once, and what it opens is drawn after, however slow Conductor is", () => fixture(async (f) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const listProjects = f.api.listProjects;
  f.api.listProjects = async () => { await gate; return listProjects(); };
  const id = f.nextUpdate();
  f.store.ingest([{ update_id: id, widget_query: { id: `wq-${id}`, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, message_id: 1, data: "n" } }]);
  await Promise.race([processQueue(f.store, ["widget"], (row) => f.commands.mission.widget(row)),
    new Promise((_, reject) => setTimeout(() => reject(new Error("the widget waited on Conductor")), 2000))]);
  const answered = f.calls.find((c) => c.method === "answerWidgetQuery" && c.payload.widget_query_id === `wq-${id}`);
  assert.deepEqual(JSON.parse(answered!.payload.data), { ok: "Choose a project below." });
  assert.equal(f.store.row(`update:${id}:open`)?.kind, "interaction");
  release();
  await processQueue(f.store, ["interaction"], (row) => f.commands.mission.interaction(row));
  assert.match(text(f.job(`update:${id}:card`)), /^New task/);
  assert.match(text(f.job(`update:${id}:card`)), /Choose a project/);
}, { chat: String(OWNER), owner: undefined }));

test("a widget answer in another script still fits Telegram's 1024 bytes", () => fixture(async (f) => {
  const ws = await f.launch();
  for (let i = 0; i < 15; i++) createWorkspace({ name: `数据迁移任务${i}正在处理所有用户记录和索引重建以及缓存清理与权限检查`, prompt: "p", repoPath: "conductor-project:p1", telegramChatId: f.chat });
  const asked = question(f, ws, "选择哪个数据库？", ["使用新的分布式数据库集群并迁移所有历史数据记录以及索引".repeat(3), "否"]);
  const id = f.nextUpdate();
  f.store.ingest([{ update_id: id, widget_query: { id: `wq-${id}`, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, message_id: 1, data: `o:${asked}:0` } }]);
  await f.work();
  const answered = f.calls.find((c) => c.method === "answerWidgetQuery" && c.payload.widget_query_id === `wq-${id}`)!;
  assert.match(JSON.parse(answered.payload.data).ok, /^Answered: 使用/);
  assert.ok(Buffer.byteLength(answered.payload.data) <= 1024, `${Buffer.byteLength(answered.payload.data)} bytes`);
}, { chat: String(OWNER), owner: undefined }));

test("the widget fits Telegram's limits, and its script draws, filters and answers a question in place", async () => {
  assert.ok(deflateSync(Buffer.from(MISSION_WIDGET_HTML, "utf8"), { level: 9 }).length <= 4096);
  const script = MISSION_WIDGET_HTML.match(/<script>([\s\S]*)<\/script>/)![1];
  class Element {
    children: Element[] = []; className = ""; textContent = ""; style: Record<string, string> = {}; onclick?: () => void; private html = "";
    constructor(readonly tag: string) {}
    appendChild(child: Element) { this.children.push(child); return child; }
    set innerHTML(value: string) { this.html = value; this.children = []; }
    get innerHTML() { return this.html; }
  }
  const nodes = new Map(["r", "c", "v", "f", "m"].map((id) => [id, new Element("div")]));
  const requests: string[] = [];
  const answers: Record<string, unknown> = {};
  const now = Math.floor(Date.now() / 1000);
  const widget = {
    chatData: encodeWidgetState({ v: 1, t: now, c: [1, 1, 0], a: [["d:5", "api", "question", now - 60, "Ship it?"]], r: [["w:abc12345", "web", "fable-5-2", now - 600, "Testing"]] }),
    onEvent: () => {},
    request: (data: string) => { requests.push(data); return Promise.resolve({ result: JSON.stringify(answers[data] ?? {}) }); },
    ready: () => {},
  };
  const context = vm.createContext({ window: { TelegramWidget: widget }, document: { getElementById: (id: string) => nodes.get(id), createElement: (tag: string) => new Element(tag), hidden: false },
    setInterval: () => 0 });
  vm.runInContext(script, context);
  const all = (node: Element): Element[] => [node, ...node.children.flatMap(all)];
  const view = () => all(nodes.get("v")!);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(view().some((n) => n.innerHTML === "NEEDS YOUR ATTENTION"));
  assert.ok(view().some((n) => n.tag === "button" && /web/.test(n.innerHTML) && /Testing/.test(n.innerHTML)));
  assert.deepEqual(requests, ["h"]);
  assert.deepEqual(nodes.get("f")!.children.map((n) => n.innerHTML), ["+ New task", "Workspaces", "Decisions", "Activity"]);
  await settle();
  // A counter asks for its full list.
  answers["f:r"] = { l: [["w:abc12345", "web", "fable-5-2", now - 600, "Testing"], ["w:def67890", "docs", "gpt-6.1-sol", now - 60]] };
  nodes.get("c")!.children[0].onclick!();
  await settle();
  assert.ok(view().some((n) => n.innerHTML === "RUNNING"));
  assert.ok(view().some((n) => /docs/.test(n.innerHTML)));
  nodes.get("c")!.children[0].onclick!();
  // The question opens in place; an option answers it.
  answers["d:5"] = { q: [5, "api", "Ship it?", ["Yes", "No"]] };
  view().find((n) => n.tag === "button" && /Ship it\?/.test(n.innerHTML))!.onclick!();
  await settle();
  assert.deepEqual(view().filter((n) => n.className === "o").map((n) => n.innerHTML), ["Yes", "No"]);
  answers["o:5:0"] = { ok: "Answered: Yes", s: { v: 1, t: now + 1, c: [1, 0, 0], a: [], r: [] } };
  view().find((n) => n.className === "o" && n.innerHTML === "Yes")!.onclick!();
  await settle();
  assert.deepEqual(requests, ["h", "f:r", "d:5", "o:5:0"]);
  assert.equal(nodes.get("m")!.textContent, "Answered: Yes");
  assert.ok(!view().some((n) => n.className === "o"));
  assert.ok(view().some((n) => n.innerHTML === "Nothing waiting for you"));
});

// ── Starting work ──────────────────────────────────────────────────────────────────────────────────────────────────

test("a task starts from the dashboard without a slash command: project, model, then the next message", () => fixture(async (f) => {
  const home = await f.say("/home");
  await f.deliver();
  const homeId = `update:${home}:home`;
  await f.press(homeId, f.button(f.job(homeId), /New task/));
  const projects = f.latest((j) => j.statusOf === homeId).job;
  assert.match(text(projects), /Choose a project/);
  await f.press(homeId, f.button(projects, /^site · org\/site$/));
  const models = f.latest((j) => j.statusOf === homeId).job;
  assert.match(text(models), /Choose a model/);
  assert.match(f.buttons(models)[0].text, /^● claude · fable-5-2/, "the configured default comes first");
  await f.press(homeId, f.button(models, /codex · gpt-6\.1-sol/));
  assert.match(text(f.latest((j) => j.statusOf === homeId).job), /next message/);
  assert.ok(f.commands.mission.wizardPending(GROUP));
  const task = await f.say("Build the pricing page");
  assert.equal(f.commands.mission.wizardPending(GROUP), false);
  const action = JSON.parse(f.store.row(`update:${task}:action`)!.payload);
  assert.equal(action.type, "launch");
  assert.equal(action.projectId, "p2");
  assert.deepEqual(action.provider, { agent: "codex", model: "gpt-6.1-sol", effort: "high" });
  const created = f.mutations.find(([m]) => m === "createWorkspace")![1] as any;
  assert.equal(created.agent, "codex");
  assert.equal(created.model, "gpt-6.1-sol");
  assert.match(text(f.job(`update:${task}:reply:0`)), /Model: codex · gpt-6\.1-sol · high/);
  assert.match(text(f.latest((j) => j.statusOf === homeId).job), /received/);
  // The next message is ordinary again.
  const later = await f.say("Something else entirely");
  assert.equal(f.store.row(`update:${later}:action`), undefined);
  assert.ok(f.store.row(`update:${later}:route`));
}));

test("New agent starts another thread in the same workspace on the chosen model", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  await f.say("/new codex", { message_thread_id: thread });
  const picker = f.latest((j) => /Choose a model/.test(text(j)));
  assert.ok(!f.buttons(picker.job).some((b) => /claude/.test(b.text)));
  await f.deliver();
  await f.press(picker.id, f.button(picker.job, /codex · gpt-6-astra/));
  const task = await f.say("Write the tests", { message_thread_id: thread });
  const action = JSON.parse(f.store.row(`update:${task}:thread`)!.payload);
  assert.equal(action.type, "thread");
  assert.equal(action.trackedId, ws);
  assert.equal(action.provider.model, "gpt-6-astra");
  assert.ok(f.mutations.some(([m, input]) => m === "createSession" && (input as any).model === "gpt-6-astra" && (input as any).agent === "codex"));
  assert.equal(f.mutations.filter(([m]) => m === "createWorkspace").length, 1, "no second workspace");
}));

// ── Controls ───────────────────────────────────────────────────────────────────────────────────────────────────────

test("Stop all asks first; the confirmation becomes its status, and works once", () => fixture(async (f) => {
  const ws = await f.launch();
  f.status.set("s1", "working");
  const status = await f.say("/status", { message_thread_id: f.topic(ws) });
  await f.deliver();
  const cardId = `update:${status}:card`;
  const card = f.job(cardId);
  assert.ok(f.buttons(card).some((b) => b.text === "Cancel turn" && b.style === "danger"));
  await f.press(cardId, f.button(card, /^Stop all$/));
  await f.deliver();
  const confirm = f.latest((j) => j.method === "sendMessage" && /Stop every agent/.test(j.payload.text ?? ""));
  assert.equal(f.store.get(`stop:${ws}`), undefined, "nothing stops before the confirmation");
  const go = f.button(confirm.job, /^Stop all$/);
  assert.equal(f.buttons(confirm.job).find((b) => b.callback_data === go)?.style, "danger");
  await f.press(confirm.id, go);
  assert.equal(f.store.get(`stop:${ws}`), true);
  assert.ok(f.mutations.some(([m, id]) => m === "cancelSession" && id === "s1"));
  await f.deliver();
  const confirmMessage = JSON.parse(f.store.row(confirm.id)!.result!).message_id;
  assert.ok(f.calls.some((c) => c.method === "editMessageText" && c.payload.message_id === confirmMessage && /All cloud threads stopped/.test(c.payload.text)));
  const stops = f.mutations.filter(([m]) => m === "cancelSession").length;
  await f.press(confirm.id, go);
  assert.equal(f.mutations.filter(([m]) => m === "cancelSession").length, stops);
  assert.equal(f.toast(), "Already done.");
}));

test("/cancel ends the current turn only: the workspace and its other agents keep running", () => fixture(async (f) => {
  const ws = await f.launch();
  f.sessions.push({ id: "s2", name: "Docs", deepLink: "conductor://s2", model: "gpt-6.1-sol" });
  f.status.set("s1", "working");
  f.status.set("s2", "working");
  const update = await f.say("/cancel", { message_thread_id: f.topic(ws) });
  assert.equal(JSON.parse(f.store.row(`update:${update}:cancel`)!.payload).type, "cancel");
  assert.deepEqual(f.mutations.filter(([m]) => m === "cancelSession"), [["cancelSession", "s1"]]);
  assert.equal(f.store.get(`stop:${ws}`), undefined);
  assert.equal(f.store.binding(ws)?.stopped, false);
  assert.equal(f.status.get("s2"), "working");
  assert.ok(f.store.db.prepare("SELECT 1 FROM gateway_activity WHERE workspace_id=? AND kind='canceled'").get(ws));
  await f.deliver();
  assert.ok(f.calls.some((c) => c.method === "editMessageText" && /Canceled the current turn in Fix login/.test(c.payload.text)));
}));

test("a message queued behind a canceled turn is reported as not run, not left saying it was sent", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  f.status.set("s1", "working");
  const followUp = await f.say("Also update the changelog", { message_thread_id: thread });
  await f.work();
  await f.deliver();
  const cancelSession = f.api.cancelSession;
  f.api.cancelSession = async (id: string) => ({ ...(await cancelSession(id)), canceledQueuedMessages: 1 });
  const update = await f.say("/cancel", { message_thread_id: thread });
  await f.deliver();
  assert.equal(text(f.job(`update:${update}:cancel:dropped`)), "Not run: canceled with the turn ahead of it. Send it again to continue.");
  assert.equal(f.job(`update:${update}:cancel:dropped`).statusOf, `update:${followUp}:reply:0`);
  assert.match(text(f.job(`update:${update}:cancel:done`)), /^Canceled the current turn in Fix login.* A message queued behind it was dropped too; send it again to continue\./);
}));

test("the Cancel turn button asks which agent when several are working, and cancels only that one", () => fixture(async (f) => {
  const ws = await f.launch();
  f.sessions.push({ id: "s2", name: "Docs", deepLink: "conductor://s2", model: "gpt-6.1-sol" });
  f.status.set("s1", "working");
  f.status.set("s2", "working");
  const status = await f.say("/status", { message_thread_id: f.topic(ws) });
  await f.deliver();
  await f.press(`update:${status}:card`, f.button(f.job(`update:${status}:card`), /^Cancel turn$/));
  const which = f.latest((j) => /Cancel which agent/.test(text(j)));
  assert.equal(which.job.method, "sendMessage");
  assert.equal(f.buttons(which.job).filter((b) => /^Cancel · /.test(b.text)).length, 2);
  await f.deliver();
  await f.press(which.id, f.button(which.job, /^Cancel · Docs/));
  assert.deepEqual(f.mutations.filter(([m]) => m === "cancelSession"), [["cancelSession", "s2"]]);
  assert.equal(f.status.get("s1"), "working");
}));

test("/resume retires work queued before the stop and sends only the explicit continuation", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  await f.say("/stop", { message_thread_id: thread });
  assert.equal(f.store.get(`stop:${ws}`), true);
  f.store.enqueue("cloud", ws, { type: "send", trackedId: ws, prompt: "old queued prompt" }, "stale-send");
  await f.say("/resume carry on with the tests", { message_thread_id: thread });
  assert.equal(f.store.get(`stop:${ws}`), undefined);
  assert.equal(f.store.binding(ws)?.stopped, false);
  assert.deepEqual(JSON.parse(f.store.row("stale-send")!.result!), { suppressed: "Superseded by an explicit resume" });
  const sent = f.mutations.filter(([m]) => m === "sendMessage").map(([, input]) => String((input as any).message));
  assert.ok(sent.some((m) => m.includes("carry on with the tests")));
  assert.ok(!sent.some((m) => m.includes("old queued prompt")));
  assert.ok(f.store.db.prepare("SELECT 1 FROM gateway_activity WHERE workspace_id=? AND kind='stopped'").get(ws));
  // Resuming work that is not stopped says so and sends nothing.
  const count = f.mutations.length;
  const again = await f.say("/resume", { message_thread_id: thread });
  assert.equal(f.mutations.length, count);
  assert.match(text(f.job(`update:${again}:resume-refused`)), /not stopped or sleeping/);
}));

test("/resume waits while a stop is still settling, rather than sending over it", () => fixture(async (f) => {
  const ws = await f.launch();
  f.engine.queue("pending-stop", { type: "stop", trackedId: ws });
  assert.equal(f.engine.resume("early", ws), "busy");
  assert.equal(f.store.row("early"), undefined);
  assert.equal(f.store.get(`stop:${ws}`), true);
}));

test("a refused press leaves its button working, and Review starts one review however often it is pressed", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  // Resume refused while something is still in flight: the button still works once it has settled.
  f.store.set(`stop:${ws}`, true);
  f.store.enqueue("cloud", "in-flight", { type: "send", trackedId: ws }, "in-flight");
  f.store.db.prepare("UPDATE gateway_queue SET state='running' WHERE id='in-flight'").run();
  const status = await f.say("/status", { message_thread_id: thread });
  await f.deliver();
  const resume = f.button(f.job(`update:${status}:card`), /^Resume$/);
  const refused = await f.press(`update:${status}:card`, resume);
  assert.match(text(f.job(`update:${refused}:resume-refused`)), /Still settling the last stop/);
  f.store.finish("in-flight", null);
  const again = await f.press(`update:${status}:card`, resume);
  assert.notEqual(f.toast(), "Already done.");
  assert.equal(JSON.parse(f.store.row(`update:${again}:resume`)!.payload).type, "send");
  assert.equal(f.store.get(`stop:${ws}`), undefined);
  // Review starts a paid agent, so a second press of the same button starts nothing.
  const card = await f.say("/status", { message_thread_id: thread });
  await f.deliver();
  const review = f.button(f.job(`update:${card}:card`), /^Review$/);
  await f.press(`update:${card}:card`, review);
  await f.press(`update:${card}:card`, review);
  assert.equal(f.toast(), "Already done.");
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind='cloud' AND json_extract(payload,'$.type')='review'").get() as { n: number }).n, 1);
}));

test("/sleep ends the turns and puts the workspace to sleep; /resume wakes it", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  f.status.set("s1", "working");
  await f.say("/sleep", { message_thread_id: thread });
  assert.ok(f.mutations.some(([m, id]) => m === "cancelSession" && id === "s1"));
  assert.ok(f.mutations.some(([m]) => m === "sleepWorkspace"));
  assert.ok(f.store.get(`sleeping:${ws}`));
  const sends = f.mutations.filter(([m]) => m === "sendMessage").length;
  await f.say("/resume", { message_thread_id: thread });
  assert.equal(f.mutations.filter(([m]) => m === "sendMessage").length, sends + 1);
  assert.equal(f.store.get(`sleeping:${ws}`), undefined);
}));

test("/restore brings an archived workspace back into its own topic", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  const sent = (method: string) => f.calls.filter((c) => c.method === method).length;
  const topics = () => (f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE json_extract(payload,'$.method')='createForumTopic'").get() as { n: number }).n;
  const opened = topics();
  await f.say("/archive", { message_thread_id: thread });
  assert.ok(getWorkspace(ws)?.archivedAt);
  assert.ok(f.store.row(`retire-topic:${ws}`));
  await f.deliver();
  assert.equal(sent("closeForumTopic"), 1);
  await f.say("/restore", { message_thread_id: thread });
  assert.ok(f.mutations.some(([m]) => m === "unarchiveWorkspace"));
  assert.equal(getWorkspace(ws)?.archivedAt, null);
  assert.equal(getWorkspace(ws)?.telegramThreadId, thread);
  assert.equal(f.store.get(`stop:${ws}`), undefined);
  await f.deliver();
  assert.equal(sent("reopenForumTopic"), 1);
  assert.equal(topics(), opened, "no second topic");
  assert.ok(f.store.db.prepare("SELECT 1 FROM gateway_activity WHERE workspace_id=? AND kind='restored'").get(ws));
  // Archived again, the restored workspace's topic closes again.
  await f.say("/archive", { message_thread_id: thread });
  await f.deliver();
  assert.equal(sent("closeForumTopic"), 2);
  // Restored before its close went out, the topic is simply not closed.
  await f.say("/restore", { message_thread_id: thread });
  await f.deliver();
  await f.say("/archive", { message_thread_id: thread });
  await f.say("/restore", { message_thread_id: thread });
  await f.deliver();
  assert.equal(sent("closeForumTopic"), 2);
  assert.equal(sent("reopenForumTopic"), 2);
  assert.equal(getWorkspace(ws)?.archivedAt, null);
}));

test("a restored workspace whose topic newer work has taken opens a topic of its own", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  await f.say("/archive", { message_thread_id: thread });
  await f.deliver();
  // Newer work moves into the topic, as /run there does.
  const newer = createWorkspace({ name: "Newer work", prompt: "Newer", repoPath: "conductor-project:p1", telegramChatId: f.chat });
  f.store.db.prepare("UPDATE workspaces SET telegram_thread_id=? WHERE id=?").run(thread, newer.id);
  const before = f.calls.filter((c) => c.method === "createForumTopic").length;
  await f.say("/restore", { message_thread_id: thread });
  await f.deliver();
  assert.equal(f.calls.filter((c) => c.method === "createForumTopic").length, before + 1, "a topic of its own");
  const own = getWorkspace(ws)?.telegramThreadId;
  assert.ok(own && own !== thread);
  assert.equal(getWorkspace(newer.id)?.telegramThreadId, thread, "the newer work keeps its topic");
  // Nothing is left waiting for a topic, in its own lane or in General.
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind='telegram' AND state IN ('pending','blocked')").get() as { n: number }).n, 0);
}));

test("/preview sets a port, shows open and copy buttons, and is removed from its card", () => fixture(async (f) => {
  const ws = await f.launch();
  const update = await f.say("/preview 5173", { message_thread_id: f.topic(ws) });
  assert.deepEqual(f.mutations.find(([m]) => m === "setWorkspacePreview"), ["setWorkspacePreview", "w1", 5173]);
  const cardId = `update:${update}:card`;
  const card = f.job(cardId);
  assert.ok(f.buttons(card).some((b) => b.url === "https://preview-5173.conductor.test"));
  assert.ok(f.buttons(card).some((b) => b.copy_text?.text === "https://preview-5173.conductor.test"));
  await f.deliver();
  await f.press(cardId, f.button(card, /^Remove preview$/));
  assert.ok(f.mutations.some(([m]) => m === "deleteWorkspacePreview"));
  assert.equal(f.preview(), null);
  assert.match(text(f.latest((j) => j.statusOf === cardId).job), /Preview removed/);
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_activity WHERE kind='preview'").get() as { n: number }).n, 2);
  const invalid = await f.say("/preview 99999", { message_thread_id: f.topic(ws) });
  assert.match(text(f.job(`update:${invalid}:say:1:0`)), /1 to 65535/);
}));

test("a change interrupted by a Conductor outage finishes on retry, and its button still works only once", () => fixture(async (f) => {
  const ws = await f.launch();
  const update = await f.say("/preview", { message_thread_id: f.topic(ws) });
  const cardId = `update:${update}:card`;
  await f.deliver();
  const port = f.button(f.job(cardId), /^Port 3000$/);
  const set = f.api.setWorkspacePreview;
  let outages = 1;
  f.api.setWorkspacePreview = async (...args: any[]) => {
    if (outages-- > 0) throw new ConductorApiError("Service unavailable", 503, true);
    return set(...args);
  };
  await f.press(cardId, port);
  assert.equal(f.preview()?.port, 3000, "the same press finished after the outage");
  assert.equal(f.mutations.filter(([m]) => m === "setWorkspacePreview").length, 1);
  await f.press(cardId, port);
  assert.equal(f.toast(), "Already done.");
  assert.equal(f.mutations.filter(([m]) => m === "setWorkspacePreview").length, 1);
}));

test("sections: a workspace moves from its card, and a new section is created once and reused by name", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  const list = await f.say("/sections", { message_thread_id: thread });
  const cardId = `update:${list}:card`;
  assert.match(text(f.job(cardId)), /Now in no section/);
  await f.deliver();
  await f.press(cardId, f.button(f.job(cardId), /^Backend$/));
  assert.deepEqual(f.mutations.find(([m]) => m === "setWorkspaceSection"), ["setWorkspaceSection", "w1", "sec-backend"]);
  const receipt = f.latest((j) => j.statusOf === cardId).job;
  assert.match(text(receipt), /Moved Fix login into Backend/);
  assert.ok(f.buttons(receipt).some((b) => b.text === "← Back"));
  await f.say("/sections new Frontend", { message_thread_id: thread });
  await f.say("/sections new frontend", { message_thread_id: thread });
  assert.equal(f.mutations.filter(([m]) => m === "createSection").length, 1);
  assert.ok(f.sections.find((s) => s.name === "Frontend")?.workspaceIds.includes("w1"));
  assert.ok(!f.sections.find((s) => s.name === "Backend")?.workspaceIds.includes("w1"));
}));

test("threads: select, archive with confirmation, and reopen", () => fixture(async (f) => {
  const ws = await f.launch();
  f.sessions.push({ id: "s2", name: "Docs", deepLink: "conductor://s2", model: "gpt-6.1-sol", createdAt: new Date(Date.now() + 1000).toISOString() });
  const status = await f.say("/status", { message_thread_id: f.topic(ws) });
  const cardId = `update:${status}:card`;
  await f.deliver();
  await f.press(cardId, f.button(f.job(cardId), /^Threads$/));
  let list = f.latest((j) => j.statusOf === cardId).job;
  await f.press(cardId, f.button(list, /^Docs/));
  assert.equal(f.store.binding(ws)?.sessionId, "s2");
  assert.equal(f.store.get(`selected-thread:${ws}`), "s2");
  list = f.latest((j) => j.statusOf === cardId).job;
  assert.match(f.buttons(list).find((b) => /Docs/.test(b.text))!.text, /^● /);
  // Archiving asks first, then moves Telegram onto a thread that is still open.
  const archive = f.buttons(list).filter((b) => b.text === "Archive")[1].callback_data!;
  await f.press(cardId, archive);
  assert.ok(!f.mutations.some(([m]) => m === "archiveSession"));
  await f.deliver();
  const confirm = f.latest((j) => /Archive the thread/.test(text(j)));
  await f.press(confirm.id, f.button(confirm.job, /^Archive thread$/));
  assert.deepEqual(f.mutations.filter(([m]) => m === "archiveSession"), [["archiveSession", "s2"]]);
  assert.equal(f.store.binding(ws)?.sessionId, "s1");
  // Reopened from the archived list.
  await f.press(cardId, f.button(f.latest((j) => j.statusOf === cardId).job, /^Archived$/));
  await f.press(cardId, f.button(f.latest((j) => j.statusOf === cardId).job, /^Reopen · Docs/));
  assert.deepEqual(f.mutations.filter(([m]) => m === "unarchiveSession"), [["unarchiveSession", "s2"]]);
}));

test("/workspaces finds work started in the Conductor app and links it without replaying its history", () => fixture(async (f) => {
  f.remoteWorkspaces.push({ id: "remote-1", name: "Started in the app", creatorId: "owner", repoUrl: "https://github.com/org/repo", deepLink: "conductor://remote-1", state: "ready", createdAt: "" });
  f.remoteWorkspaces.push({ id: "remote-2", name: "Someone else's", creatorId: "other", repoUrl: "https://github.com/org/repo", deepLink: "conductor://remote-2", state: "ready", createdAt: "" });
  f.remoteWorkspaces.push({ id: "remote-3", name: "Archived one", creatorId: "owner", repoUrl: "https://github.com/org/repo", deepLink: "conductor://remote-3", state: "archived", createdAt: "" });
  const list = await f.say("/workspaces conductor");
  const cardId = `update:${list}:card`;
  const card = f.job(cardId);
  assert.match(text(card), /Started in the app/);
  assert.doesNotMatch(text(card), /Someone else|Archived one/);
  await f.deliver();
  const link = f.button(card, /^Link · Started in the app$/);
  await f.press(cardId, link);
  const bound = f.store.bindings().find(({ binding }) => binding.workspaceId === "remote-1");
  assert.ok(bound);
  assert.equal(bound.binding.sessionId, "remote-1-s");
  assert.equal(getWorkspace(bound.id)?.telegramChatId, GROUP);
  assert.equal(f.store.get(`cloud-synced:${bound.id}`), undefined, "an owner-linked workspace is not a synced mirror");
  assert.ok(f.store.db.prepare("SELECT 1 FROM gateway_activity WHERE kind='linked'").get());
  assert.ok(!f.mutations.some(([m]) => m === "sendMessage"), "nothing is sent to the workspace");
  const count = f.store.bindings().length;
  await f.press(cardId, link);
  assert.equal(f.store.bindings().length, count);
}));

// ── Views ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test("a topic opened for new work gets a control card that keeps up with the workspace", () => fixture(async (f) => {
  applyTelegramFeatures(f.store, {});
  const ws = await f.launch();
  assert.ok(f.store.get(`control-card-due:${ws}`));
  f.commands.mission.tick();
  const card = f.job(`control:${ws}`);
  assert.equal(card.workspaceId, ws);
  assert.equal(card.payload.message_thread_id, f.topic(ws));
  assert.match(text(card), /Fix login/);
  assert.ok(f.buttons(card).some((b) => b.text === "Stop all"));
  assert.ok(!f.buttons(card).some((b) => /Home/.test(b.text)), "a topic's card stays about its workspace");
  await f.deliver();
  f.store.set(`pulse:${ws}`, { at: Date.now(), sessionId: "s1", text: "Running the test suite" });
  f.store.set(`control-card:${ws}`, { ...f.store.get<any>(`control-card:${ws}`), pushedAt: 0 });
  f.commands.mission.tick();
  assert.match(text(f.latest((j) => j.statusOf === `control:${ws}`).job), /Running the test suite/);
}));

test("activity and models are answered from what the gateway recorded and knows", () => fixture(async (f) => {
  const ws = await f.launch();
  recordActivity(f.store, { key: "a", workspaceId: ws, kind: "finished", at: Date.now() - 3600_000 });
  recordActivity(f.store, { key: "b", workspaceId: ws, kind: "failed", detail: "Build broke", at: Date.now() - 1800_000 });
  recordActivity(f.store, { key: "c", workspaceId: ws, kind: "finished", at: Date.now() - 3 * 24 * 3600_000 });
  const activity = await f.say("/activity overnight");
  const card = text(f.job(`update:${activity}:card`));
  assert.match(card, /last 12 hours/);
  assert.match(card, /1 finished · 1 failed/);
  assert.match(card, /Build broke/);
  const week = await f.say("/activity 7d");
  assert.match(text(f.job(`update:${week}:card`)), /2 finished/);
  const models = await f.say("/models");
  const list = text(f.job(`update:${models}:card`));
  assert.match(list, /configured/);
  assert.match(list, /Default: claude · fable-5-2 · high/);
  assert.equal(parseHours("2d"), 48);
  assert.equal(parseHours("overnight"), 12);
  assert.equal(parseHours("999"), 168);
  assert.equal(parseHours("soon"), undefined);
}));

test("the inbox lists what is waiting, and dismissing a failure clears it", () => fixture(async (f) => {
  const ws = await f.launch();
  recordActivity(f.store, { key: "failed-1", workspaceId: ws, kind: "failed", detail: "Tests failed in CI" });
  const inbox = await f.say("/inbox");
  const cardId = `update:${inbox}:card`;
  assert.match(text(f.job(cardId)), /Tests failed in CI/);
  await f.deliver();
  await f.press(cardId, f.button(f.job(cardId), /^Dismiss$/));
  assert.match(text(f.latest((j) => j.statusOf === cardId).job), /Nothing needs you/);
}));

// ── Access and plumbing ────────────────────────────────────────────────────────────────────────────────────────────

test("foreign identities reach no Mission Control command, button or widget", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  const home = await f.say("/home");
  await f.deliver();
  const homeId = `update:${home}:home`;
  const card = f.job(homeId);
  const snapshot = () => ({
    workspace: getWorkspace(ws), bindings: f.store.bindings(),
    state: f.store.db.prepare("SELECT * FROM gateway_state WHERE key!='telegram-offset' ORDER BY key").all(),
    queue: f.store.db.prepare("SELECT * FROM gateway_queue WHERE kind NOT IN ('update','health-update','interaction','widget') ORDER BY id").all(),
  });
  const before = snapshot();
  const calls = f.calls.length;
  for (const from of [{ id: 10 }, { id: 11, is_bot: true }]) {
    for (const command of ["/home", "/inbox", "/activity", "/models", "/workspaces conductor", "/new", "/cancel", "/sleep", "/resume", "/restore",
      "/preview 3000", "/sections", "/sections new Evil", "/files", "/status", "/setup topics", "what's waiting for me?"]) {
      await f.say(command, { message_thread_id: thread }, from);
    }
    for (const b of f.buttons(card)) if (b.callback_data) await f.press(homeId, b.callback_data, from);
    f.store.ingest([{ update_id: f.nextUpdate(), widget_query: { id: "wq", from, chat: { id: from.id, type: "private" }, message_id: 1, data: "h" } }]);
    await f.work();
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(f.calls.length, calls);
}));

test("widget queries and Mission Control buttons skip the line; other updates keep theirs", () => fixture(async (f) => {
  f.store.ingest([
    { update_id: 1, message: { message_id: 1, chat: { id: Number(GROUP) }, from: { id: OWNER }, text: "hello" } },
    { update_id: 2, callback_query: { id: "c", from: { id: OWNER }, data: "ix:abcdefabcdef", message: { message_id: 3, chat: { id: Number(GROUP) } } } },
    { update_id: 3, callback_query: { id: "d", from: { id: OWNER }, data: "decision:1:0", message: { message_id: 3, chat: { id: Number(GROUP) } } } },
    { update_id: 4, widget_query: { id: "w", from: { id: OWNER }, chat: { id: OWNER }, message_id: 2, data: "h" } },
  ]);
  const rows = Object.fromEntries((f.store.db.prepare("SELECT id,kind,priority,conversation FROM gateway_queue").all() as any[]).map((r) => [r.id, [r.kind, r.priority, r.conversation]]));
  assert.deepEqual(rows["update:1"], ["update", 10, `${GROUP}:0`]);
  assert.deepEqual(rows["update:2"], ["interaction", 0, "ix:2"]);
  assert.deepEqual(rows["update:3"], ["update", 10, `${GROUP}:0`]);
  assert.deepEqual(rows["update:4"], ["widget", 0, "widget:4"]);
  assert.equal(f.store.get("telegram-offset"), 5);
}));

test("the command menu and /help come from one registry, and every command in it is answered", () => fixture(async (f) => {
  const menu = menuCommands();
  assert.ok(menu.length > 10 && menu.length <= 100);
  for (const entry of menu) {
    assert.match(entry.command, /^[a-z0-9_]{1,32}$/);
    assert.ok(entry.description.length > 0 && entry.description.length <= 256);
  }
  assert.equal(new Set(COMMANDS.map((spec) => spec.command)).size, COMMANDS.length);
  const help = helpText();
  for (const spec of COMMANDS) assert.match(help, new RegExp(`/${spec.command}\\b`));
  await f.launch();
  for (const spec of COMMANDS) {
    const update = await f.say(`/${spec.command}`);
    const replies = f.store.db.prepare("SELECT payload FROM gateway_queue WHERE kind='telegram' AND id LIKE ?").all(`update:${update}:%`) as Array<{ payload: string }>;
    assert.ok(!replies.some((r) => /Unknown command/.test(r.payload)), `/${spec.command} is answered`);
    assert.ok(f.store.row(`update:${update}`)?.state !== "blocked", `/${spec.command} does not fail`);
  }
}));

test("rich replies and progress drafts are used where enabled, and fall back to what was sent before", () => fixture(async (f) => {
  applyTelegramFeatures(f.store, {});
  enqueueText(f.store, "answer", String(OWNER), "## Result\n\n| a | b |\n|---|---|\n| 1 | 2 |", { markdown: true });
  const rich = f.job("answer:0");
  assert.equal(rich.method, "sendRichMessage");
  assert.equal(rich.fallback?.method, "sendMessage");
  f.failures.set("sendRichMessage", { response: { error_code: 400, description: "Bad Request: can't parse rich message" } });
  await f.deliver();
  assert.ok(f.calls.some((c) => c.method === "sendMessage" && /Result/.test(c.payload.text)));
  assert.equal(f.store.get("telegram-unsupported:rich"), undefined, "one refused message does not switch rich messages off");
  f.failures.clear();
  enqueueProgress(f.store, "progress", "turn-1", String(OWNER), "Reading the files", { workspaceId: "w", sessionId: "s" });
  const draft = f.job("progress:draft");
  assert.equal(draft.method, "sendRichMessageDraft");
  assert.equal(draft.payload.chat_id, OWNER);
  assert.ok(draft.payload.draft_id > 0);
  f.store.db.prepare("UPDATE gateway_queue SET payload=json_set(payload,'$.expiresAt',1) WHERE id='progress:draft'").run();
  await f.deliver();
  assert.deepEqual(JSON.parse(f.store.row("progress:draft")!.result!), { suppressed: "Expired before delivery" });
  // A draft Telegram refuses still reaches the owner, as the turn's quiet progress message, which keeps the turn.
  const ws = await f.launch();
  await f.deliver();
  f.failures.set("sendRichMessageDraft", { response: { error_code: 400, description: "Bad Request: can't parse rich message" } });
  enqueueProgress(f.store, "progress-r", "turn-r", String(OWNER), "Checking the migration", { workspaceId: ws, sessionId: "s1" });
  assert.equal(f.job("progress-r:draft").method, "sendRichMessageDraft");
  await f.deliver();
  f.failures.clear();
  assert.ok(f.calls.some((c) => c.method === "sendMessage" && /Checking the migration/.test(c.payload.text) && c.payload.disable_notification));
  enqueueProgress(f.store, "progress-r2", "turn-r", String(OWNER), "Running the migration", { workspaceId: ws, sessionId: "s1" });
  assert.equal(f.store.row("progress-r2:draft"), undefined);
  assert.equal(f.job("progress-r2:edit").method, "editMessageText");
  // A long progress report is kept, as messages, rather than shown for a moment as a draft.
  enqueueProgress(f.store, "progress-long", "turn-l", String(OWNER), `Report\n\n${"step done. ".repeat(800)}`, { workspaceId: ws, sessionId: "s1" });
  assert.equal(f.store.row("progress-long:draft"), undefined);
  assert.equal(f.job("progress-long:0").method, "sendMessage");
  assert.ok(f.store.row("progress-long:1"));
  // Switched off by the operator, the gateway sends exactly what it used to.
  applyTelegramFeatures(f.store, { TELEGRAM_RICH_MESSAGES: "off" });
  enqueueText(f.store, "plain", String(OWNER), "## Result", { markdown: true });
  assert.equal(f.job("plain:0").method, "sendMessage");
  enqueueProgress(f.store, "progress-2", "turn-2", String(OWNER), "Reading more", { workspaceId: "w", sessionId: "s" });
  assert.equal(f.store.row("progress-2:draft"), undefined);
  assert.equal(f.job("progress-2:0").method, "sendMessage");
}, { chat: String(OWNER), owner: undefined }));

test("a long rich reply that falls back keeps its parts together, and a question queued again is not repeated", () => fixture(async (f) => {
  applyTelegramFeatures(f.store, {});
  const long = (tag: string) => Array.from({ length: 3 }, (_, i) => `${tag} part ${i + 1}\n\n${"word ".repeat(900)}`).join("\n\n");
  enqueueText(f.store, "first", String(OWNER), long("First"), { markdown: true });
  enqueueText(f.store, "second", String(OWNER), long("Second"), { markdown: true });
  assert.equal(f.job("first:0").method, "sendRichMessage");
  assert.equal(f.job("first:1").partOf, "first:0", "every part is queued with the reply, right behind it");
  // Telegram has no rich messages: each reply arrives as its own parts, in order, never interleaved.
  f.failures.set("sendRichMessage", { response: { error_code: 404, description: "Not Found" } });
  await f.deliver();
  const sent = f.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text).match(/(First|Second) part \d/)?.[0] ?? "");
  assert.deepEqual(sent.filter(Boolean), ["First part 1", "First part 2", "First part 3", "Second part 1", "Second part 2", "Second part 3"]);
  // Queued again once rich messages are known to be missing, the same reply adds nothing.
  const queued = (f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE id LIKE 'first:%'").get() as { n: number }).n;
  enqueueText(f.store, "first", String(OWNER), long("First"), { markdown: true });
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE id LIKE 'first:%'").get() as { n: number }).n, queued);
  // Where Telegram draws it, the reply is one rich message and its parts are not sent again.
  f.failures.clear();
  f.store.clear("telegram-unsupported:rich");
  f.calls.length = 0;
  enqueueText(f.store, "third", String(OWNER), long("Third"), { markdown: true });
  await f.deliver();
  assert.deepEqual(f.calls.map((c) => c.method), ["sendRichMessage"]);
  assert.deepEqual(JSON.parse(f.store.row("third:2")!.result!), { suppressed: "Sent in the rich message" });
}, { chat: String(OWNER), owner: undefined }));

// ── Plain language ─────────────────────────────────────────────────────────────────────────────────────────────────

test("the plan's phrases are recognized as requests about the owner's work", () => {
  assert.deepEqual(detectIntent("What's waiting for me?"), { kind: "inbox" });
  assert.deepEqual(detectIntent("Show me everything running"), { kind: "home", filter: "r" });
  assert.deepEqual(detectIntent("Start a new Codex agent here"), { kind: "new", agent: "codex" });
  assert.deepEqual(detectIntent("Show me the preview"), { kind: "preview" });
  assert.deepEqual(detectIntent("What happened overnight?"), { kind: "activity", hours: 12 });
  assert.deepEqual(detectIntent("Move this into Backend"), { kind: "move", section: "Backend" });
  assert.deepEqual(detectIntent("Stop this agent, not the others"), { kind: "cancel" });
  // The way people actually type and speak them.
  assert.deepEqual(detectIntent("hey, what’s waiting for me?? 🙏"), { kind: "inbox" });
  assert.deepEqual(detectIntent("@conductor_test_bot what is pending"), { kind: "inbox" });
  assert.deepEqual(detectIntent("Can you show me the preview please."), { kind: "preview" });
  assert.deepEqual(detectIntent("What happened in the last 6 hours?"), { kind: "activity", hours: 6 });
  assert.deepEqual(detectIntent("what did I miss this week"), { kind: "activity", hours: 168 });
  assert.deepEqual(detectIntent("Put this into the Frontend Team section"), { kind: "move", section: "Frontend Team" });
  assert.deepEqual(detectIntent("stop everything"), { kind: "stop" });
  assert.deepEqual(detectIntent("spin up another claude agent"), { kind: "new", agent: "claude" });
  assert.equal(normalizeRequest("  OK so,   Show me the PREVIEW!!  "), "show me the preview");
});

test("ordinary work is never mistaken for a request about it", () => {
  for (const text of [
    "Fix the failing login test",
    "Show me the preview of the new pricing page in the README",
    "Move this function into utils.ts and update the imports",
    "Stop using the deprecated API in the billing module",
    "What's waiting for the database lock in the migration script?",
    "Add a new agent configuration section to the docs",
    "cancel that, use Postgres instead",
    "stop",
    "status",
    "Continue",
    "What happened to the tests? They were passing yesterday",
    "show me everything running in the docker compose file and explain each service",
    "What's waiting for me?\nAlso fix the header",
    "x".repeat(200),
  ]) assert.equal(detectIntent(text), undefined, text);
});

test("a typed request is answered by Mission Control and never reaches an agent", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  question(f, ws, "Ship it?", ["Yes", "No"]);
  const sends = () => f.mutations.filter(([m]) => m === "sendMessage").length;
  const before = sends();
  const inbox = await f.say("What's waiting for me?");
  assert.match(text(f.job(`update:${inbox}:card`)), /Ship it\?/);
  assert.equal(f.store.row(`update:${inbox}:route`), undefined, "not routed");
  const running = await f.say("Show me everything running");
  assert.equal(f.store.get<any>(`home:${GROUP}`).anchorId, `update:${running}:home`);
  assert.equal(f.store.get<any>(`home:${GROUP}`).filter, "r");
  const overnight = await f.say("What happened overnight?", { message_thread_id: thread });
  assert.match(text(f.job(`update:${overnight}:card`)), /last 12 hours/);
  const preview = await f.say("Show me the preview", { message_thread_id: thread });
  assert.match(text(f.job(`update:${preview}:card`)), /^Preview · Fix login/);
  const agent = await f.say("Start a new Codex agent here", { message_thread_id: thread });
  const picker = f.job(`update:${agent}:card`);
  assert.match(text(picker), /^New agent · Fix login/);
  assert.ok(f.buttons(picker).every((b) => !/claude|cursor/.test(b.text)));
  assert.equal(sends(), before, "nothing was sent to Conductor");
  assert.equal(f.store.db.prepare("SELECT 1 FROM gateway_queue WHERE kind='cloud' AND state='pending'").get(), undefined);
  // Ordinary words in the same topic still go to the agent, and /send never asks what they mean.
  const work = await f.say("Fix the failing login test", { message_thread_id: thread });
  assert.equal(JSON.parse(f.store.row(`update:${work}:action`)!.payload).type, "send");
  const sent = await f.say("/send what's waiting for me?", { message_thread_id: thread });
  assert.equal(JSON.parse(f.store.row(`update:${sent}:action`)!.payload).prompt, "what's waiting for me?");
  assert.equal(sends(), before + 2);
}));

test("an inferred change asks first: a section move, and cancelling the one agent a reply points at", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  const move = await f.say("Move this into Backend", { message_thread_id: thread });
  const confirm = f.job(`update:${move}:confirm`);
  assert.equal(text(confirm), "Move Fix login into Backend?");
  assert.ok(!f.mutations.some(([m]) => m === "setWorkspaceSection"), "nothing moves before the confirmation");
  await f.deliver();
  await f.press(`update:${move}:confirm`, f.button(confirm, /^Move$/));
  assert.deepEqual(f.mutations.find(([m]) => m === "setWorkspaceSection"), ["setWorkspaceSection", "w1", "sec-backend"]);
  // "Move this into utils.ts" names no section: it is work for the agent.
  const code = await f.say("Move this into utils.ts", { message_thread_id: thread });
  assert.equal(JSON.parse(f.store.row(`update:${code}:action`)!.payload).prompt, "Move this into utils.ts");
  // Nor does a document's own section: only a Conductor section that exists is a move.
  const faq = await f.say("Move this to the FAQ section", { message_thread_id: thread });
  assert.equal(f.store.row(`update:${faq}:confirm`), undefined);
  assert.equal(JSON.parse(f.store.row(`update:${faq}:action`)!.payload).prompt, "Move this to the FAQ section");
  assert.ok(!f.sections.some((s) => s.name === "FAQ"));
  // A reply to one agent's message points at that agent.
  f.sessions.push({ id: "s2", name: "Docs", deepLink: "conductor://s2", model: "gpt-6.1-sol" });
  f.status.set("s1", "working");
  f.status.set("s2", "working");
  linkTelegramMessage(GROUP, "4000", ws, "s2");
  const stop = await f.say("Stop this agent, not the others", { message_thread_id: thread, reply_to_message: { message_id: 4000 } });
  const cancel = f.job(`update:${stop}:confirm`);
  assert.match(text(cancel), /^Cancel the current turn of Docs .* in Fix login\? Other agents keep running\.$/);
  assert.ok(!f.mutations.some(([m]) => m === "cancelSession"));
  await f.deliver();
  await f.press(`update:${stop}:confirm`, f.button(cancel, /^Cancel turn$/));
  assert.deepEqual(f.mutations.filter(([m]) => m === "cancelSession"), [["cancelSession", "s2"]]);
  assert.equal(f.status.get("s1"), "working");
}));

test("a request about a workspace, made where there is none, is handled as before", () => fixture(async (f) => {
  await f.launch();
  const general = await f.say("Show me the preview");
  assert.equal(f.store.row(`update:${general}:card`), undefined);
  assert.ok(f.store.row(`update:${general}:route`), "routed, where Conductor's router can tell which workspace it means");
}));

test("a voice note is a request when its words are one, in a topic or in General", async () => {
  const previousToken = process.env.BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.BOT_TOKEN = "test-only-placeholder";
  globalThis.fetch = (async () => new Response(Buffer.from("ogg"))) as typeof fetch;
  try {
    await fixture(async (f) => {
      const ws = await f.launch();
      const thread = f.topic(ws);
      let heard = "Show me the preview.";
      f.commands.transcribe = async () => heard;
      const sends = f.mutations.filter(([m]) => m === "sendMessage").length;
      const voice = (extra: Record<string, unknown> = {}) => f.say("", { voice: { file_id: `voice-${f.nextUpdate()}` }, text: undefined, ...extra });
      const inTopic = await voice({ message_thread_id: thread });
      await processQueue(f.store, ["media"], (row) => f.commands.media(row));
      await f.work();
      assert.match(text(f.job(`update:${inTopic}:media:card`)), /^Preview · Fix login/);
      assert.deepEqual(JSON.parse(f.store.row(`update:${inTopic}:action`)!.result!), { suppressed: "Handled as a Mission Control request" });
      assert.equal(text(f.job(`update:${inTopic}:media:heard`)), "Heard: “Show me the preview.”");
      heard = "What's waiting for me?";
      const general = await voice();
      await processQueue(f.store, ["media"], (row) => f.commands.media(row));
      assert.match(text(f.job(`update:${general}:media:card`)), /^Inbox/);
      assert.equal(f.store.row(`update:${general}:media:route`), undefined);
      // Anything else spoken is work, as before.
      heard = "Please fix the flaky upload test";
      const work = await voice({ message_thread_id: thread });
      await processQueue(f.store, ["media"], (row) => f.commands.media(row));
      await f.work();
      assert.equal(JSON.parse(f.store.row(`update:${work}:action`)!.payload).prompt, "Please fix the flaky upload test");
      assert.equal(f.mutations.filter(([m]) => m === "sendMessage").length, sends + 1);
      // /send says the note is for the agent, whatever its words.
      heard = "Show me the preview.";
      const sent = await voice({ message_thread_id: thread, caption: "/send" });
      await processQueue(f.store, ["media"], (row) => f.commands.media(row));
      await f.work();
      assert.equal(f.store.row(`update:${sent}:media:card`), undefined);
      assert.equal(JSON.parse(f.store.row(`update:${sent}:action`)!.payload).prompt, "Show me the preview.");
      assert.equal(f.mutations.filter(([m]) => m === "sendMessage").length, sends + 2);
    });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) delete process.env.BOT_TOKEN; else process.env.BOT_TOKEN = previousToken;
  }
});

test("with plain-language requests switched off, the same words are routed as before", () => fixture(async (f) => {
  f.commands.naturalLanguage = false;
  await f.launch();
  const update = await f.say("What's waiting for me?");
  assert.equal(f.store.row(`update:${update}:card`), undefined);
  assert.ok(f.store.row(`update:${update}:route`));
}));

// ── Hardening ──────────────────────────────────────────────────────────────────────────────────────────────────────

test("a restart keeps the dashboard, a guided launch, queued messages, questions and every button", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  const decisionId = question(f, ws, "Use Postgres?", ["Yes", "No"]);
  const home = await f.say("/home");
  await f.deliver();
  const homeId = `update:${home}:home`;
  await f.press(homeId, f.button(f.job(homeId), /New task/));
  await f.press(homeId, f.button(f.latest((j) => j.statusOf === homeId).job, /^site/));
  await f.press(homeId, f.button(f.latest((j) => j.statusOf === homeId).job, /codex · gpt-6\.1-sol/));
  // A follow-up arrives and is stored, and the gateway stops before handling it.
  const pending = f.nextUpdate();
  f.store.ingest([{ update_id: pending, message: { message_id: 900, chat: { id: Number(GROUP) }, from: { id: OWNER }, message_thread_id: thread, text: "Also update the changelog" } }]);
  f.restart();
  await f.work();
  assert.equal(JSON.parse(f.store.row(`update:${pending}:action`)!.payload).prompt, "Also update the changelog");
  assert.ok(f.mutations.some(([m, input]) => m === "sendMessage" && (input as any).message.includes("Also update the changelog")));
  // The guided launch is still waiting for its task.
  assert.ok(f.commands.mission.wizardPending(GROUP));
  const task = await f.say("Build the pricing page");
  assert.deepEqual(JSON.parse(f.store.row(`update:${task}:action`)!.payload).provider, { agent: "codex", model: "gpt-6.1-sol", effort: "high" });
  // The dashboard's buttons work, and it still refreshes itself.
  await f.press(homeId, f.button(f.job(homeId), /^← Home$|^↻$/));
  await f.press(homeId, f.button(f.latest((j) => j.statusOf === homeId).job, /^Answer · /));
  await f.press(homeId, f.button(f.latest((j) => j.statusOf === homeId).job, /^Yes$/));
  assert.equal(getDecision(decisionId)?.answer, "Yes");
}));

test("a rate limit delays a card rather than losing it, and a press still acts when its answer is limited", () => fixture(async (f) => {
  await f.launch();
  f.failures.set("sendRichMessage", { response: { error_code: 429, description: "Too Many Requests: retry after 3", parameters: { retry_after: 3 } } });
  const inbox = await f.say("/inbox");
  const cardId = `update:${inbox}:card`;
  await f.delivery.tick();
  assert.equal(f.store.row(cardId)?.state, "pending");
  assert.ok((f.store.row(cardId)?.available_at ?? 0) > Date.now() + 2000, "it waits as long as Telegram asked");
  assert.ok((f.store.get<number>("telegram-not-before") ?? 0) > Date.now());
  f.failures.clear();
  await f.deliver();
  assert.equal(f.store.row(cardId)?.state, "done");
  assert.equal(f.calls.filter((c) => c.method === "sendRichMessage" && /Inbox/.test(c.payload.rich_message.markdown)).length, 2);
  f.failures.set("answerCallbackQuery", { response: { error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } } });
  await f.press(cardId, f.button(f.job(cardId), /^← Home$/));
  assert.match(text(f.latest((j) => j.statusOf === cardId).job), /Mission Control/);
}));

test("with Conductor's MCP server down, views read from the API and /ping says so", () => fixture(async (f) => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  const down = new Proxy({}, { get: (_target, name) => name === "then" ? undefined : async () => { throw new ConductorMcpError("MCP unavailable", "unavailable"); } });
  f.engine.useHostedMcp(down as unknown as ConductorMcpClient);
  const sections = await f.say("/sections", { message_thread_id: thread });
  assert.match(text(f.job(`update:${sections}:card`)), /Now in no section/);
  const preview = await f.say("/preview", { message_thread_id: thread });
  assert.match(text(f.job(`update:${preview}:card`)), /No preview is shared/);
  const models = await f.say("/models");
  assert.match(text(f.job(`update:${models}:card`)), /^Models · configured/);
  const ping = await f.say("/ping");
  await processQueue(f.store, ["health-update"], (row) => f.commands.handle(row));
  const health = text(f.job(`update:${ping}:reply:0`));
  assert.match(health, /"conductorMcp":\{"state":"degraded"/);
  assert.match(health, /"missionControl":\{"naturalLanguage":true,"commandMenu":"not set"/);
  // Each start records what happened to the command menu; /ping reports the latest.
  f.store.set("command-menu", { state: "refused", at: Date.now() });
  const again = await f.say("/ping");
  await processQueue(f.store, ["health-update"], (row) => f.commands.handle(row));
  assert.match(text(f.job(`update:${again}:reply:0`)), /"commandMenu":"refused"/);
}));

test("a Conductor outage during a lookup retries the press, which then finishes", () => fixture(async (f) => {
  f.remoteWorkspaces.push({ id: "remote-1", name: "Started in the app", creatorId: "owner", repoUrl: "https://github.com/org/repo", deepLink: "conductor://remote-1", state: "ready", createdAt: "" });
  const list = await f.say("/workspaces");
  const cardId = `update:${list}:card`;
  await f.deliver();
  const listWorkspaces = f.api.listWorkspaces;
  let outages = 1;
  f.api.listWorkspaces = async (...args: any[]) => {
    if (outages-- > 0) throw new ConductorApiError("Service unavailable", 503, true);
    return listWorkspaces(...args);
  };
  await f.press(cardId, f.button(f.job(cardId), /In Conductor$/));
  assert.match(text(f.latest((j) => j.statusOf === cardId).job), /Started in the app/);
  assert.equal(outages, -1, "asked twice: once into the outage, once after it");
}));

test("a lookup shown only to the owner falls back to a message where Telegram refuses it", () => fixture(async (f) => {
  applyTelegramFeatures(f.store, {});
  const ws = await f.launch();
  f.store.set(`latest-reply:${ws}`, { at: Date.now(), text: "Fixed the login redirect and added tests." });
  const status = await f.say("/status", { message_thread_id: f.topic(ws) });
  const cardId = `update:${status}:card`;
  await f.deliver();
  const latest = f.button(f.job(cardId), /^Latest reply$/);
  const shown = await f.press(cardId, latest);
  const ephemeral = f.calls.find((c) => c.payload.ephemeral_message_parameters);
  assert.equal(ephemeral?.payload.ephemeral_message_parameters.callback_query_id, `cb-${shown}`);
  assert.match(ephemeral?.payload.rich_message.markdown, /Fixed the login redirect/);
  assert.equal(f.store.row(`update:${shown}:latest`), undefined, "nothing else is posted in the group");
  f.reject = (_method, payload) => payload.ephemeral_message_parameters ? { response: { error_code: 400, description: "Bad Request: EPHEMERAL_NOT_ALLOWED" } } : undefined;
  const refused = await f.press(cardId, latest);
  assert.match(text(f.job(`update:${refused}:latest`)), /Fixed the login redirect/);
}));

test("a long latest reply is cut where Telegram counts, with every tag closed", () => fixture(async (f) => {
  applyTelegramFeatures(f.store, { TELEGRAM_RICH_MESSAGES: "off" });
  const ws = await f.launch();
  // One code block dense with characters HTML escapes: its text is well under Telegram's limit, its HTML well over 4000.
  const reply = `**Done:** a && b < c\n\n\`\`\`ts\n${"x &&= y;\n".repeat(380)}\`\`\`\n\nThat is all.`;
  f.store.set(`latest-reply:${ws}`, { at: Date.now(), text: reply });
  const status = await f.say("/status", { message_thread_id: f.topic(ws) });
  await f.deliver();
  const shown = await f.press(`update:${status}:card`, f.button(f.job(`update:${status}:card`), /^Latest reply$/));
  const html = String(f.job(`update:${shown}:latest`).payload.text);
  assert.match(html, /^<b>Latest reply · Fix login<\/b>/);
  const visible = html.replace(/<[^>]+>/g, "").replace(/&(?:lt|gt|amp|quot);/g, "_");
  assert.ok(visible.length <= 4096, `visible length ${visible.length}`);
  for (const tag of ["b", "i", "code", "pre", "blockquote", "a"]) {
    const opened = (html.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, "g")) ?? []).length;
    assert.equal((html.match(new RegExp(`</${tag}>`, "g")) ?? []).length, opened, `<${tag}> is closed`);
  }
  assert.doesNotMatch(html, /&[a-z#0-9]*$/, "no entity is cut");
}));

test("a long card's text version is cut between chunks, never through a tag", () => {
  const html = cardHtml({ markdown: `**Activity**\n\n\`\`\`\n${"a && b < c;\n".repeat(700)}\`\`\`` });
  assert.ok(html.endsWith("\n…"));
  assert.ok(html.replace(/<[^>]+>/g, "").replace(/&(?:lt|gt|amp|quot);/g, "_").length <= 4096);
  assert.equal((html.match(/<pre>/g) ?? []).length, (html.match(/<\/pre>/g) ?? []).length);
});

test("a dashboard the owner deleted is not brought back by its live refresh", () => fixture(async (f) => {
  const ws = await f.launch();
  const home = await f.say("/home");
  await f.deliver();
  const homeId = `update:${home}:home`;
  f.reject = (method) => method === "editMessageText" ? { response: { error_code: 400, description: "Bad Request: message to edit not found" } } : undefined;
  question(f, ws, "Which port?");
  f.store.set(`home:${GROUP}`, { ...f.store.get<any>(`home:${GROUP}`), pushedAt: 0 });
  f.commands.mission.tick();
  const sends = f.calls.filter((c) => /^send/.test(c.method)).length;
  await f.deliver();
  assert.equal(f.calls.filter((c) => /^send/.test(c.method)).length, sends, "no new message replaces the deleted card");
  assert.ok(f.store.get(`telegram-gone:${homeId}`));
  question(f, ws, "Another?");
  f.store.set(`home:${GROUP}`, { ...f.store.get<any>(`home:${GROUP}`), pushedAt: 0 });
  f.commands.mission.tick();
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE id LIKE 'home-live:%'").get() as { n: number }).n, 1, "and it is not refreshed again");
  // A press on a card the owner can still see is answered as always, even where its edit fails.
  f.reject = undefined;
  const fresh = await f.say("/home");
  await f.deliver();
  assert.equal(f.store.get<any>(`home:${GROUP}`).anchorId, `update:${fresh}:home`);
}));
