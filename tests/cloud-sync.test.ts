import test from "node:test";
import assert from "node:assert/strict";
import {getDb, closeDb} from "../src/store/db.js";
import {createWorkspace, getWorkspace, getWorkspaceMessageTarget, getThreadCursor, updateWorkspaceThreadId, linkTelegramMessage,
  updateWorkspaceConductorBinding, upsertRepoTopic} from "../src/store/queries.js";
import {GatewayStore, type CloudBinding} from "../src/cloud/store.js";
import {CloudEngine} from "../src/cloud/engine.js";
import {CloudCommands} from "../src/cloud/commands.js";
import {CloudWorkspaceSync} from "../src/cloud/sync.js";
import {nativeSessionProvider} from "../src/cloud/messages.js";
import {CloudGitHub} from "../src/cloud/catalog.js";
import type {FileBridge} from "../src/cloud/bridge.js";
import {ConductorApiError, type ConductorApiClient} from "../src/integrations/conductor-api.js";
import {processQueue, enqueueText, TelegramDelivery} from "../src/cloud/telegram.js";

async function fixture(run: (f: ReturnType<typeof makeFixture>) => Promise<void>) {
  closeDb(); const f = makeFixture();
  try { await run(f); } finally { closeDb(); }
}
function makeFixture() {
  const store = new GatewayStore(getDb(":memory:"));
  const workspaces: any[] = [{id: "native-1", name: "Existing task", repoUrl: "https://github.com/org/repo", deepLink: "conductor://workspace?id=native-1", state: "ready"}];
  const sessions: any[] = [{id: "old", name: "Earlier", model: "fable-5-1"}, {id: "recent", name: "Current", model: "gpt-5.6-sol", effort: "max"}];
  const messages: any[] = [{id: "baseline", sessionId: "recent", sessionIndex: 4, type: "assistant", content: "Existing response", receivedAt: "2026-01-01T00:00:00Z"}];
  const sends: any[] = [];
  const api = {
    listProjects: async () => [{id: "project", name: "repo", gitRemote: "git@github.com:org/repo.git"}],
    listWorkspaces: async () => workspaces,
    listWorkspaceSessions: async () => sessions,
    getWorkspaceStatus: async () => ({workspaceId: "native-1", status: "ready"}),
    getSession: async (id: string) => sessions.find(s => s.id === id),
    getSessionStatus: async (id: string) => ({sessionId: id, workspaceId: "native-1", status: "idle", updatedAt: id === "recent" ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z"}),
    getSessionMessageTail: async (id: string) => messages.filter(m => m.sessionId === id),
    getLatestSessionMessage: async (id: string) => messages.filter(m => m.sessionId === id).at(-1) ?? null,
    getMessage: async (id: string) => {const m = messages.find(m => m.id === id); if (!m) throw new ConductorApiError("Not found", 404); return m;},
    listSessionMessages: async ({sessionId, after}: any) => {const rows = messages.filter(m => m.sessionId === sessionId); return after ? rows.slice(rows.findIndex(m => m.id === after) + 1) : rows;},
    sendMessage: async (input: any) => {sends.push(input); return {messageId: input.messageId, state: "sent"};},
    createAttachment: async (input: any) => ({attachment: {id: input.attachmentId, path: `.context/attachments/${input.filename}`},
      upload: {url: `https://uploads.test/${input.attachmentId}`, headers: {}, expiresAt: ""}}),
    uploadAttachment: async () => {},
    createWorkspace: async () => {throw new Error("Discovery must not create native work");},
    cancelSession: async () => {throw new Error("Discovery must not stop native work");},
  };
  const engine = new CloudEngine(store, api as unknown as ConductorApiClient, {refreshQueuedLinks: () => {}} as unknown as FileBridge, new CloudGitHub("unused"));
  const sync = new CloudWorkspaceSync(engine, "-42");
  const commands = () => new CloudCommands(new GatewayStore(store.db), engine, async () => ({}), "42", "9", "-42");
  return {store, engine, sync, commands, api, workspaces, sessions, messages, sends};
}

test("discovery attaches one topic per native workspace without sending or replaying historical work", () => fixture(async f => {
  await f.sync.sync();
  const [{id, binding}] = f.store.bindings();
  assert.equal(binding.workspaceId, "native-1"); assert.equal(binding.projectId, "project");
  assert.equal(binding.sessionId, "recent"); assert.equal(binding.agent, "codex"); assert.equal(binding.effort, "max");
  assert.equal(getThreadCursor(id, "recent")?.lastMessageId, "baseline");
  assert.equal(getThreadCursor(id, "old")?.lastForwardedRowid, -1);
  assert.equal(f.store.get("session:recent"), undefined, "existing work is observed without initiating recovery");
  await new CloudWorkspaceSync(f.engine, "-42").sync();
  assert.equal(f.store.bindings().length, 1);
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE id LIKE 'create-topic:%'").get() as {n: number}).n, 1);
  assert.equal(f.sends.length, 0);
  assert.equal(JSON.parse(f.store.row("sync-intro:native-1:0")!.payload).payload.disable_notification, true);
  assert.equal(JSON.parse(f.store.row("sync-snapshot:native-1:0")!.payload).payload.disable_notification, true);
}));

test("an idle thread without a model keeps its own context while a known sibling anchors discovery", () => fixture(async f => {
  delete f.sessions[1].model;
  await f.sync.sync();
  assert.equal(f.store.get<{failures: number}>("cloud-sync-status")?.failures, 0);
  const [{id, binding}] = f.store.bindings();
  assert.equal(binding.sessionId, "old");
  assert.equal(binding.model, "fable-5-1");
  assert.equal(f.store.get(`selected-thread:${id}`), undefined);
  assert.equal(getThreadCursor(id, "recent")?.lastMessageId, "baseline");
  assert.equal(getThreadCursor(id, "old")?.lastForwardedRowid, -1);
  const intro = JSON.parse(f.store.row("sync-intro:native-1:0")!.payload);
  assert.match(intro.payload.text, /Current \(unknown model\)/);
  assert.equal(intro.sessionId, "recent");
  const snapshot = JSON.parse(f.store.row("sync-snapshot:native-1:0")!.payload);
  assert.equal(snapshot.sessionId, "recent");
  assert.match(snapshot.payload.text, /Existing response/);
  await new CloudWorkspaceSync(f.engine, "-42").sync();
  assert.equal(f.store.bindings().length, 1);
  f.engine.queue("plain", {type: "send", trackedId: id, prompt: "continue"});
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.ok(f.store.row("plain:choose-thread:0"));
  f.engine.queue("reply", {type: "send", trackedId: id, sessionId: "recent", prompt: "continue here"});
  await assert.rejects(f.engine.action(f.store.row("reply")!), /model is unavailable/);
  assert.equal(f.sends.length, 0);
}));

test("discovery refuses an unknown working model or a workspace with no known model", () => fixture(async f => {
  delete f.sessions[1].model;
  const status = f.api.getSessionStatus;
  f.api.getSessionStatus = async id => ({...await status(id), status: id === "recent" ? "working" : "idle"});
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 0);
  f.api.getSessionStatus = status;
  delete f.sessions[0].model;
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 0);
  assert.equal(f.store.get<{failures: number}>("cloud-sync-status")?.failures, 1);
  assert.equal(f.sends.length, 0);
}));

test("discovery does not attach a workspace returned outside the authenticated owner", () => fixture(async f => {
  f.store.set("conductor-user-id", "owner");
  f.workspaces[0].creatorId = "someone-else";
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 0);
  assert.equal(f.store.get<any>("cloud-sync-status")?.discovered, 0);
}));

test("new messages in an initially empty native session forward and replies retain that exact session after restart", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.messages.push({id: "first-old", sessionId: "old", sessionIndex: 0, type: "assistant", content: "A new reply", receivedAt: new Date().toISOString()});
  await f.engine.pollWorkspace(id, binding);
  const row = f.store.row("transcript:old:first-old") ?? f.store.row("transcript:old:first-old:0");
  assert.ok(row);
  assert.equal(JSON.parse(row.payload).sessionId, "old");
  linkTelegramMessage("-42", "1000", id, "old");
  f.store.ingest([{update_id: 1, message: {message_id: 1001, chat: {id: -42}, from: {id: 9}, message_thread_id: 7,
    reply_to_message: {message_id: 1000}, text: "Continue this thread"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.equal(f.sends.length, 1); assert.equal(f.sends[0].sessionId, "old");
  assert.match(f.sends[0].message, /^Continue this thread/);
  // A discovered workspace holds no bridge credential, so its agent answers inline instead of looking for MCP tools.
  assert.match(f.sends[0].message, /forwarded to Telegram/);
  assert.doesNotMatch(f.sends[0].message, /conductor-telegram-mcp|TELEGRAM_BRIDGE/);
  assert.equal(JSON.parse(f.store.row("update:1:action")!.payload).statusId, "update:1:reply:0");
  assert.equal(JSON.parse(f.store.row("update:1:action:sent")!.payload).method, "editMessageText");
  assert.equal(f.store.get<any>("session:old")?.agent, "claude", "replies use the target session's model, not the default thread's model");
}));

test("a synced topic follows its binding until a linked conversation arrives", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  const post = async (n: number, message: object) => {
    f.store.ingest([{update_id: n, message: {message_id: n, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, ...message}}]);
    await processQueue(f.store, ["update"], row => f.commands().handle(row));
    await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  };
  await post(9, {text: "go"});
  assert.deepEqual(f.sends.map(s => s.sessionId), ["recent"]);
  for (const [n, topic, session] of [[10, 7, "old"], [11, 8, "recent"], [15, 7, "recent"]] as const) {
    enqueueText(f.store, `reply-${n}`, "-42", "response", {threadId: topic, workspaceId: id, sessionId: session});
    f.store.finish(`reply-${n}:0`, {message_id: n, message_thread_id: topic});
    linkTelegramMessage("-42", String(n), id, session);
  }
  await post(12, {voice: {file_id: "voice-note"}});
  const reserved = JSON.parse(f.store.row("update:12:media")!.payload).action;
  assert.equal(reserved.sessionId, "old");
  assert.equal(reserved.mediaPending, true);
  f.store.set(`selected-thread:${id}`, "recent");
  f.store.set("media-transcript:update:12:media:0", "Send your voice note now");
  await processQueue(f.store, ["media"], row => f.commands().media(row));
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.deepEqual(f.sends.map(s => s.sessionId), ["recent", "old"]);
  assert.match(f.sends[1].message, /^Send your voice note now/);
  assert.equal(f.store.row("update:12:action:choose-thread:0"), undefined);
}));

test("a delivered discovery snapshot keeps its thread even when a sibling anchors the binding", () => fixture(async f => {
  delete f.sessions[1].model;
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.store.finish("sync-snapshot:native-1:0", {message_id: 8, message_thread_id: 7});
  linkTelegramMessage("-42", "8", id, "recent");
  f.store.ingest([{update_id: 9, message: {message_id: 9, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "continue"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  assert.equal(JSON.parse(f.store.row("update:9:action")!.payload).sessionId, "recent");
  await assert.rejects(f.engine.action(f.store.row("update:9:action")!), /model is unavailable/);
  assert.equal(f.sends.length, 0);
}));

test("an archived topic destination cannot silently redirect a message to a sibling", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.sessions[1].archivedAt = "2026-01-03T00:00:00Z";
  f.store.ingest([{update_id: 9, message: {message_id: 9, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "go"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  await assert.rejects(f.engine.action(f.store.row("update:9:action")!), /thread was archived/);
  assert.equal(f.sends.length, 0);
}));

test("topic commands honor an explicit selection and direct replies override it", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.store.set(`selected-thread:${id}`, "recent");
  linkTelegramMessage("-42", "8", id, "old");
  for (const n of [9, 10]) {
    f.store.ingest([{update_id: n, message: {message_id: n, chat: {id: -42}, from: {id: 9}, message_thread_id: 7,
      text: "/send go", ...(n === 10 ? {reply_to_message: {message_id: 8}} : {})}}]);
    await processQueue(f.store, ["update"], row => f.commands().handle(row));
    await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  }
  assert.deepEqual(f.sends.map(s => s.sessionId), ["recent", "old"]);
}));

test("a conflicting saved selection still asks before sending to another thread", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.store.set(`selected-thread:${id}`, "old");
  f.store.ingest([{update_id: 10, message: {message_id: 10, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "go"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.equal(f.sends.length, 0, "no prompt may reach the old default before a thread is chosen");
  const offer = JSON.parse(f.store.row("update:10:action:choose-thread:0")!.payload).payload;
  assert.match(offer.text, /choose.*thread/i);
  const buttons = offer.reply_markup.inline_keyboard.flat();
  const fable = buttons.find((b: any) => b.text.includes("fable-5-1"));
  assert.ok(fable, "same-named threads must be distinguishable by model");
  const click = (updateId: number, data: string) => {
    f.store.ingest([{update_id: updateId, callback_query: {id: String(updateId), from: {id: 9}, data,
      message: {message_id: 20, chat: {id: -42}, message_thread_id: 7}}}]);
    return processQueue(f.store, ["update"], row => f.commands().handle(row));
  };
  // New commands/store instances exercise persistence across restarts.
  await click(11, fable.callback_data);
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].sessionId, "old");
  assert.match(f.sends[0].message, /^go\n/);
  assert.equal(f.store.binding(id)!.model, "fable-5-1");
  const receipt = JSON.parse(f.store.row("update:10:action:selected:sent")!.payload);
  assert.equal(receipt.method, "editMessageText");
  assert.equal(receipt.statusOf, "update:10:reply:0");
  assert.equal(receipt.sessionId, "old");
  assert.match(receipt.payload.text, /Earlier.*fable-5-1/);
  assert.match(receipt.payload.text, /workspace\?id=native-1&amp;session=old/);
  f.messages.push({id: f.sends[0].messageId, sessionId: "old", type: "user", content: f.sends[0].message});
  f.store.db.prepare("DELETE FROM gateway_queue WHERE id=?").run("update:10:action:selected:sent");
  f.store.retry("update:10:action:selected", "simulated restart after send state", 0);
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.deepEqual(JSON.parse(f.store.row("update:10:action:selected:sent")!.payload), receipt,
    "a restart must restore the exact native thread receipt without resending");
  assert.equal(f.sends.length, 1);
  assert.equal(getWorkspaceMessageTarget("-42", "10")?.sessionId, "old", "replies to the user's own message retain its actual thread");
  await click(12, buttons.find((b: any) => b !== fable).callback_data);
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  await f.engine.action(f.store.row("update:10:action")!);
  assert.equal(f.sends.length, 1, "a second choice must not replay work or change the selected thread");
  assert.equal(f.store.binding(id)!.sessionId, "old");
}));

async function tapThread(f: ReturnType<typeof makeFixture>, data: string, updateId = 50): Promise<void> {
  f.store.ingest([{update_id: updateId, callback_query: {id: String(updateId), from: {id: 9}, data,
    message: {message_id: 20, chat: {id: -42}, message_thread_id: 7}}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
}

test("explicit thread selection survives queue delays, model refresh and retries", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.store.ingest([{update_id: 1, message: {message_id: 1, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "/threads"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  const keyboard = JSON.parse(f.store.row("update:1:threads:0")!.payload).payload.reply_markup.inline_keyboard.flat();
  assert.ok(keyboard.every((b: any) => !b.text.startsWith("●")), "discovery is not an explicit selection");
  await tapThread(f, keyboard.find((b: any) => b.text.includes("fable")).callback_data);
  f.engine.queue("pinned", {type: "send", trackedId: id, prompt: "preserve me"});
  await tapThread(f, keyboard.find((b: any) => b.text.includes("gpt")).callback_data, 51);
  f.sessions[0].model = "fable-5-1-1m";
  f.sessions[0].deepLink = "conductor://workspace?id=native-1&session=old";
  const send = f.api.sendMessage;
  let attemptedSession: string | undefined;
  f.api.sendMessage = async input => {attemptedSession = input.sessionId; throw new ConductorApiError("Wait", 429);};
  await assert.rejects(f.engine.action(f.store.row("pinned")!), /Wait/);
  assert.equal(attemptedSession, "old");
  f.api.sendMessage = send;
  await f.engine.action(f.store.row("pinned")!);
  assert.equal(f.sends[0].sessionId, "old");
  assert.equal(f.store.get<any>("session:old").model, "fable-5-1-1m", "use current native model, never the stale binding or a global default");
  assert.equal(f.store.row("pinned:choose-thread:0"), undefined);
  assert.match(JSON.parse(f.store.row("pinned:sent:0")!.payload).payload.text, /workspace\?id=native-1&amp;session=old/);
}));

test("one visible native thread routes directly and a later thread does not redirect retries", () => fixture(async f => {
  f.sessions.splice(1);
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.engine.queue("single", {type: "send", trackedId: id, prompt: "one thread"});
  const send = f.api.sendMessage;
  f.api.sendMessage = async () => {throw new ConductorApiError("Wait", 429);};
  await assert.rejects(f.engine.action(f.store.row("single")!), /Wait/);
  assert.equal(JSON.parse(f.store.row("single")!.payload).sessionId, "old");
  f.sessions.push({id: "later", model: "gpt-6-astra"});
  f.store.bind(id, {...f.store.binding(id)!, sessionId: "later"});
  f.api.sendMessage = send;
  await f.engine.action(f.store.row("single")!);
  assert.equal(f.sends[0].sessionId, "old");
}));

test("pre-upgrade attempted sends without a frozen thread require reconciliation", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings();
  f.engine.queue("uncertain", {type: "send", trackedId: id, prompt: "already attempted"});
  f.store.set("send-attempted:uncertain", true);
  await assert.rejects(f.engine.action(f.store.row("uncertain")!), /no recorded thread/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.store.row("uncertain:choose-thread:0"), undefined);
  assert.deepEqual(f.store.binding(id), binding);
}));

for (const selected of ["old", "recent"]) {
  test(`recovery only transfers Telegram selection when replacing its selected thread (${selected})`, () => fixture(async f => {
    await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
    f.store.bind(id, {...f.store.binding(id)!, sessionId: selected});
    f.store.set(`selected-thread:${id}`, selected);
    const status = f.api.getSessionStatus;
    f.api.getSessionStatus = async sid => ({...await status(sid), status: sid === "recent" ? "error" : "idle"});
    Object.assign(f.api, {createSession: async (input: any) => {
      const session = {id: "replacement", ...input}; f.sessions.push(session); return session;
    }});
    f.engine.queue("recover", {type: "thread", trackedId: id, prompt: "resume", recovery: true, previousSessionId: "recent"});
    await f.engine.action(f.store.row("recover")!);
    assert.equal(f.sends[0].sessionId, "replacement");
    assert.equal(f.store.get(`selected-thread:${id}`), selected === "recent" ? "replacement" : "old");
    f.engine.queue("next", {type: "send", trackedId: id, prompt: "next task"});
    await f.engine.action(f.store.row("next")!);
    if (selected === "recent") assert.equal(f.sends[1].sessionId, "replacement");
    else {
      assert.equal(f.sends.length, 1, "recovering another thread cannot silently redirect the next message");
      assert.ok(f.store.row("next:choose-thread:0"));
    }
  }));
}

test("a new thread command records its native target for replies after selection changes", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  Object.assign(f.api, {createSession: async (input: any) => {
    const session = {id: "new-thread", ...input}; f.sessions.push(session); return session;
  }});
  f.store.ingest([{update_id: 1, message: {message_id: 1, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "/threads new task"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.equal(getWorkspaceMessageTarget("-42", "1")?.sessionId, "new-thread");
  f.store.bind(id, {...f.store.binding(id)!, sessionId: "old"}); f.store.set(`selected-thread:${id}`, "old");
  f.store.ingest([{update_id: 2, message: {message_id: 2, chat: {id: -42}, from: {id: 9}, message_thread_id: 7,
    text: "continue", reply_to_message: {message_id: 1}}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.equal(f.sends[1].sessionId, "new-thread");
}));

test("stop arriving during thread validation prevents selection and dispatch", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.engine.queue("choice", {type: "send", trackedId: id, prompt: "hold"});
  await f.engine.action(f.store.row("choice")!);
  const key = JSON.parse(f.store.row("choice:choose-thread:0")!.payload).payload.reply_markup.inline_keyboard[0][0].callback_data;
  const status = f.api.getSessionStatus;
  f.api.getSessionStatus = async sid => {f.engine.queue("stop", {type: "stop", trackedId: id}); return status(sid);};
  await tapThread(f, key);
  assert.equal(f.store.row("choice:selected"), undefined);
  assert.equal(f.store.get(`selected-thread:${id}`), undefined);
  assert.deepEqual(f.store.binding(id), {...binding, stopped: true});
  assert.equal(f.sends.length, 0);
}));

test("thread choices preserve prepared attachments and cannot send after stop", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  Object.assign(f.engine.bridge, {file: () => ({name: "screenshot.png"}), read: () => Buffer.from("png"), link: () => "https://bridge.test/file"});
  f.engine.queue("attached", {type: "send", trackedId: id, prompt: "Read this\n  exact spacing", fileIds: ["image-1"]});
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  const keyboard = JSON.parse(f.store.row("attached:choose-thread:0")!.payload).payload.reply_markup.inline_keyboard.flat();
  await tapThread(f, keyboard[0].callback_data);
  assert.deepEqual(JSON.parse(f.store.row("attached:selected")!.payload).fileIds, ["image-1"]);
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.match(f.sends[0].message, /^Read this\n  exact spacing\n/);
  assert.match(f.sends[0].message, /Attached files: \.context\/attachments\/screenshot\.png/);
  assert.equal(f.sends[0].attachments.length, 1, "the prepared file travels into the chosen thread");

  f.store.clear(`selected-thread:${id}`);
  f.engine.queue("stopped-choice", {type: "send", trackedId: id, prompt: "must not run"});
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  const stopKey = JSON.parse(f.store.row("stopped-choice:choose-thread:0")!.payload).payload.reply_markup.inline_keyboard[0][0].callback_data;
  f.engine.queue("stop", {type: "stop", trackedId: id});
  await tapThread(f, stopKey, 51);
  assert.equal(f.store.row("stopped-choice:selected"), undefined);
  assert.equal(f.sends.length, 1);
}));

test("media preparation retains the thread selected when the attachment arrived", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.store.bind(id, {...f.store.binding(id)!, sessionId: "old"});
  f.store.set(`selected-thread:${id}`, "old");
  Object.assign(f.engine.bridge, {save: () => "image-1", file: () => ({name: "photo.png"}), read: () => Buffer.from("image bytes"), link: () => "https://bridge.test/file"});
  const previousFetch = globalThis.fetch, previousToken = process.env.BOT_TOKEN;
  globalThis.fetch = async () => new Response("image bytes");
  process.env.BOT_TOKEN = "test-placeholder";
  try {
    const commands = new CloudCommands(f.store, f.engine, async () => ({file_path: "photo.png", file_size: 11}), "42", "9", "-42");
    f.store.ingest([{update_id: 1, message: {message_id: 1, chat: {id: -42}, from: {id: 9}, message_thread_id: 7,
      caption: "inspect", document: {file_id: "photo", file_name: "photo.png"}}}]);
    await processQueue(f.store, ["update"], row => commands.handle(row));
    f.store.bind(id, {...f.store.binding(id)!, sessionId: "recent"});
    f.store.set(`selected-thread:${id}`, "recent");
    await processQueue(f.store, ["media"], row => commands.media(row));
    assert.equal(JSON.parse(f.store.row("update:1:action")!.payload).sessionId, "old");
    await processQueue(f.store, ["cloud"], row => f.engine.action(row));
    assert.equal(f.sends[0].sessionId, "old");
    assert.match(f.sends[0].message, /photo.png/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) delete process.env.BOT_TOKEN; else process.env.BOT_TOKEN = previousToken;
  }
}));

test("stale and foreign thread buttons cannot rebind or dispatch the saved message", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.engine.queue("stale-choice", {type: "send", trackedId: id, prompt: "hold this"});
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  const key = JSON.parse(f.store.row("stale-choice:choose-thread:0")!.payload).payload.reply_markup.inline_keyboard[0][0].callback_data;
  f.sessions[0].archivedAt = "2026-01-03T00:00:00Z";
  await tapThread(f, key);
  assert.equal(f.store.row("stale-choice:selected"), undefined);
  assert.equal(f.store.binding(id)!.sessionId, binding.sessionId);
  delete f.sessions[0].archivedAt;
  f.api.getSessionStatus = async sid => ({sessionId: sid, workspaceId: "foreign", status: "idle", updatedAt: "2026-01-03T00:00:00Z"});
  await tapThread(f, key, 51);
  assert.equal(f.store.row("stale-choice:selected"), undefined);
  assert.equal(f.store.binding(id)!.sessionId, binding.sessionId);
  assert.equal(f.sends.length, 0);
}));

test("sync group access is limited to the owner and explicitly synced topics; service events never become tasks", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  for (const [index, from, thread, extra] of [[1, 10, 7, {text: "intruder"}], [2, 9, 8, {text: "unrelated topic"}], [3, 9, 7, {forum_topic_closed: {}}]] as const) {
    f.store.ingest([{update_id: index, message: {message_id: index, chat: {id: -42}, from: {id: from}, message_thread_id: thread, ...extra}}]);
    await processQueue(f.store, ["update"], row => f.commands().handle(row));
    assert.equal(f.store.row(`update:${index}:action`), undefined);
  }
}));

test("sync voice replies reserve the correct session while transcription runs separately", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  linkTelegramMessage("-42", "1000", id, "old");
  f.store.ingest([{update_id: 1, message: {message_id: 1001, chat: {id: -42}, from: {id: 9}, message_thread_id: 7,
    reply_to_message: {message_id: 1000}, voice: {file_id: "voice-file"}}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  const action = JSON.parse(f.store.row("update:1:action")!.payload);
  assert.equal(action.sessionId, "old"); assert.equal(action.mediaPending, true);
  const media = JSON.parse(f.store.row("update:1:media")!.payload);
  assert.equal(media.action.sessionId, "old"); assert.equal(media.files[0].voice, true);
  assert.equal(f.sends.length, 0);
}));

test("ambiguous repository identities and unavailable sessions do not create guessed destinations", () => fixture(async f => {
  f.api.listProjects = async () => [{id: "a", name: "one", gitRemote: "https://github.com/org/repo"}, {id: "b", name: "two", gitRemote: "git@github.com:org/repo.git"}];
  await f.sync.sync(); assert.equal(f.store.bindings().length, 0);
  assert.equal(f.store.get<any>("cloud-sync-status")?.failures, 1);
  f.api.listProjects = async () => [{id: "a", name: "one", gitRemote: "https://github.com/org/repo"}];
  f.api.getSessionStatus = async () => {throw new ConductorApiError("Unavailable", 503);};
  await f.sync.sync(); assert.equal(f.store.bindings().length, 0);
}));

test("discovery skips its router, archived native work and stopped bindings", () => fixture(async f => {
  f.store.set("router-binding", {workspaceId: "native-1"}); await f.sync.sync(); assert.equal(f.store.bindings().length, 0);
  f.store.set("router-binding", null); f.workspaces[0].state = "archived"; await f.sync.sync(); assert.equal(f.store.bindings().length, 0);
  f.workspaces[0].state = "ready"; await f.sync.sync(); const [{id}] = f.store.bindings();
  f.store.set(`stop:${id}`, true); f.workspaces[0].name = "Changed externally";
  await f.sync.sync(); assert.equal(getWorkspace(id)?.name, "Existing task"); assert.equal(f.sends.length, 0);
}));

// Extended by /ship coverage audit with the status the archived record is left in.
// Value: protects=work Conductor archives is recorded as archived, not as failed, when discovery is what finds it gone;
//   fails_when=discovery's close hands the shared retirement the wrong status, so archived work lists as failed in /workspaces;
//   why_new=the discovery tests check only that the record is archived at all; its status is asserted on the poller's path alone; seam=none
test("native rename cycles retain unique operations and archived work closes its topic without deleting history", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  for (const name of ["Renamed", "Existing task", "Renamed"]) {f.workspaces[0].name = name; await f.sync.sync();}
  assert.ok(f.store.row(`sync-rename:${id}:3`));
  f.workspaces.length = 0;
  f.api.getWorkspaceStatus = async () => ({workspaceId: "native-1", status: "archived"});
  await f.sync.sync(); assert.ok(getWorkspace(id)?.archivedAt);
  assert.equal(getWorkspace(id)?.status, "archived", "archived in Conductor is not a failure");
  assert.equal(JSON.parse(f.store.row(`retire-topic:${id}`)!.payload).method, "closeForumTopic");
  assert.equal(f.store.bindings().length, 1); assert.equal(getThreadCursor(id, "recent")?.lastMessageId, "baseline");
}));

test("a workspace Conductor no longer has is retired instead of failing discovery on every scan", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.workspaces.length = 0;
  f.api.getWorkspaceStatus = async () => { throw new ConductorApiError("Conductor API request failed: Workspace not found", 404); };
  await f.sync.sync();
  assert.ok(getWorkspace(id)?.archivedAt);
  assert.equal(getWorkspace(id)?.status, "archived");
  assert.equal(f.store.get<any>("cloud-sync-status")?.failures, 0);
  assert.equal(getThreadCursor(id, "recent")?.lastMessageId, "baseline");
  await f.sync.sync();
  assert.equal(f.store.get<any>("cloud-sync-status")?.failures, 0, "a retired workspace is not asked about again");
}));

test("polling a missing Conductor workspace retires it", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings();
  f.api.getWorkspaceStatus = async () => { throw new ConductorApiError("Conductor API request failed: Workspace not found", 404); };
  await f.engine.pollWorkspace(id, binding);
  assert.ok(getWorkspace(id)?.archivedAt);
  assert.equal(getWorkspace(id)?.status, "archived");
  assert.equal(f.store.get<number>(`poll-after:${id}`), Number.MAX_SAFE_INTEGER);
}));

test("a temporary Conductor status error leaves the workspace in place", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings();
  f.api.getWorkspaceStatus = async () => { throw new ConductorApiError("timed out", 503, true); };
  await assert.rejects(() => f.engine.pollWorkspace(id, binding), (error: ConductorApiError) => error.status === 503);
  assert.equal(getWorkspace(id)?.archivedAt ?? null, null);
}));

/** Conductor no longer lists the workspace, and says it is archived. */
function archiveInConductor(f: ReturnType<typeof makeFixture>): void {
  f.workspaces.length = 0;
  f.api.getWorkspaceStatus = async () => ({workspaceId: "native-1", status: "archived"});
}
const closes = (f: ReturnType<typeof makeFixture>) =>
  (f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE json_extract(payload,'$.method')='closeForumTopic'").get() as {n: number}).n;

test("a workspace Conductor is still creating is not attached, so one that never exists leaves no topic behind", () => fixture(async f => {
  f.workspaces[0].state = "initializing";
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 0);
  assert.equal(f.store.db.prepare("SELECT 1 FROM gateway_queue WHERE kind='telegram'").get(), undefined, "no topic, no connection note");
  // Conductor could not create it after all.
  const failed = f.workspaces.pop();
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 0);
  assert.equal(f.store.db.prepare("SELECT 1 FROM gateway_queue WHERE kind='telegram'").get(), undefined);
  // One that does come up is attached on the next scan.
  f.workspaces.push({...failed, state: "ready"});
  await f.sync.sync();
  const [{id}] = f.store.bindings();
  assert.ok(f.store.row(`create-topic:${id}`));
}));

test("discovery leaves a workspace this gateway is still launching to its launch: no topic, no rename, no close", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Fix the login bug");
  f.engine.queue("launching", {type: "launch", trackedId: ws.id, projectId: "project", prompt: "Fix the login bug"});
  f.workspaces[0].name = "Named by Conductor";
  await f.sync.sync();
  assert.equal(f.store.get(`cloud-synced:${ws.id}`), true, "its topic takes the owner's input from the first scan");
  assert.equal(f.store.row(`create-topic:${ws.id}`), undefined, "its launch opens the topic once the workspace exists");
  assert.equal(getWorkspace(ws.id)?.name, "Fix the login bug");
  // Conductor destroys it before its launch has looked again. The launch reports that, with Conductor's reason.
  archiveInConductor(f);
  await f.sync.sync();
  assert.equal(getWorkspace(ws.id)?.archivedAt, null);
  assert.equal(closes(f), 0);
}));

test("a launch started in the synced group can be stopped there while Conductor is still preparing it", () => fixture(async f => {
  // This fixture's layout: the owner chat is private (42) and the forum (-42) is the synced group only.
  // Conductor may list it as still initializing, or as ready with the launch not yet finished: either way it can be stopped.
  for (const [update, state] of ["initializing", "ready"].entries()) {
    const thread = 7 + update;
    const {ws} = gatewayWorkspace(f, `Fix the login bug (${state})`, thread);
    f.engine.queue(`launching-${state}`, {type: "launch", trackedId: ws.id, projectId: "project", prompt: "Fix the login bug"});
    f.workspaces[0] = {...f.workspaces[0], state};
    await f.sync.sync();
    f.store.ingest([{update_id: update, message: {message_id: 10 + update, chat: {id: -42}, from: {id: 9}, message_thread_id: thread, text: "/stop"}}]);
    await processQueue(f.store, ["update"], row => f.commands().handle(row));
    assert.ok(f.store.row(`update:${update}:reply:0`), `${state}: the /stop is acknowledged, not dropped in silence`);
    assert.equal(f.store.get(`stop:${ws.id}`), true, `${state}: stopped from the only chat that can address it`);
    f.store.db.prepare("DELETE FROM gateway_bindings WHERE workspace_id=?").run(ws.id);
  }
}));

test("discovery leaves a launching workspace to its launch even when an earlier release already marked it synced", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Fix the login bug");
  f.engine.queue("launching", {type: "launch", trackedId: ws.id, projectId: "project", prompt: "Fix the login bug"});
  f.store.set(`cloud-synced:${ws.id}`, true); // Written by the previous release's scan, mid-launch.
  archiveInConductor(f);
  await f.sync.sync();
  assert.equal(getWorkspace(ws.id)?.archivedAt, null, "its launch reports why Conductor could not create it");
}));

test("once its launch is over, a gateway workspace is followed like any other", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Fix the login bug");
  f.engine.queue("launching", {type: "launch", trackedId: ws.id, projectId: "project", prompt: "Fix the login bug"});
  f.store.finish("launching");
  await f.sync.sync();
  assert.equal(f.store.get(`cloud-synced:${ws.id}`), true);
  assert.ok(f.store.row(`create-topic:${ws.id}`), "bound work with no topic gets one");
}));

// Generated by /ship coverage audit
// Value: protects=discovery opens no topic for a bound workspace Conductor is still creating, and mirrors no rename onto it, when no launch is pending for it;
//   fails_when=the still-creating check on the bound branch is dropped or left to launching(), so a workspace that may never exist gets a topic;
//   why_new=every bound workspace the suite lists as initializing also has a pending launch, which alone makes discovery wait; seam=none
test("a bound workspace Conductor is still creating waits for its topic even when no launch is pending for it", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Fix the login bug");
  // Its launch gave up while Conductor was still creating the workspace, so nothing here is launching it any more.
  f.engine.queue("launching", {type: "launch", trackedId: ws.id, projectId: "project", prompt: "Fix the login bug"});
  f.store.retry("launching", "fetch failed", 0, true);
  f.workspaces[0] = {...f.workspaces[0], name: "Named by Conductor", state: "initializing"};
  await f.sync.sync();
  assert.equal(f.store.get(`cloud-synced:${ws.id}`), true);
  assert.equal(f.store.row(`create-topic:${ws.id}`), undefined, "one that never comes up leaves no topic behind");
  assert.equal(getWorkspace(ws.id)?.name, "Fix the login bug");
  // Once Conductor has it ready it is followed like any other.
  f.workspaces[0] = {...f.workspaces[0], state: "ready"};
  await f.sync.sync();
  assert.equal(JSON.parse(f.store.row(`create-topic:${ws.id}`)!.payload).payload.name, "Named by Conductor");
  assert.equal(getWorkspace(ws.id)?.name, "Named by Conductor");
}));

test("an archived workspace living in a repository topic, or in one the gateway did not open, closes nothing", () => fixture(async f => {
  upsertRepoTopic({chatId: "-42", repoPath: "/Users/legacy/repos/repo", repoName: "repo", telegramThreadId: 7});
  const {ws} = gatewayWorkspace(f, "Fix the login bug", 7);
  await f.sync.sync();
  assert.equal(f.store.get(`cloud-synced:${ws.id}`), true);
  archiveInConductor(f);
  await f.sync.sync();
  assert.ok(getWorkspace(ws.id)?.archivedAt);
  assert.equal(closes(f), 0, "the repository's topic stays open");
}));

test("an archived workspace living in a topic the owner made closes nothing", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Fix the login bug");
  updateWorkspaceThreadId(ws.id, 9); // Started with /run inside a topic the owner created.
  await f.sync.sync();
  archiveInConductor(f);
  await f.sync.sync();
  assert.ok(getWorkspace(ws.id)?.archivedAt);
  assert.equal(closes(f), 0);
}));

test("a discovered workspace's topic name is cut at Telegram's limit without splitting a character", () => fixture(async f => {
  f.workspaces[0].name = `${"a".repeat(127)}\u{1F680} launch`;
  await f.sync.sync(); const [{id}] = f.store.bindings();
  assert.equal(JSON.parse(f.store.row(`create-topic:${id}`)!.payload).payload.name, "a".repeat(127));
}));

test("a discovered workspace archived before its topic opened never gets one", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings();
  assert.equal(f.store.row(`create-topic:${id}`)!.state, "pending");
  archiveInConductor(f);
  await f.sync.sync();
  assert.ok(getWorkspace(id)?.archivedAt);
  assert.match(f.store.row(`create-topic:${id}`)!.result!, /suppressed/, "the topic is cancelled, not opened and then closed");
  assert.match(f.store.row("sync-intro:native-1:0")!.result!, /suppressed/, "and nothing is left waiting for it");
  assert.equal(closes(f), 0);
}));

test("a gateway workspace's creation key is never shown as its name, whatever tag surrounds it", () => fixture(async f => {
  // A workspace this gateway launched: its own record, bound to the Conductor workspace it created.
  const ws = createWorkspace({name: "Fix the login bug", prompt: "Fix the login bug", repoPath: "conductor-project:project", telegramChatId: "-42"});
  updateWorkspaceThreadId(ws.id, 7);
  f.store.bind(ws.id, {workspaceId: "native-1", projectId: "project", repoUrl: "git@github.com:org/repo.git", repoSlug: "org/repo",
    branch: null, prUrl: null, sessionId: "recent", agent: "claude", model: "fable-5-1", effort: "high", stopped: false});
  f.workspaces[0].name = `[agents] telegram-${ws.id}`;
  await f.sync.sync();
  assert.equal(getWorkspace(ws.id)?.name, "Fix the login bug");
  assert.equal(f.store.row(`sync-rename:${ws.id}:1`), undefined);
  f.workspaces[0].name = "[agents] Login fix";
  await f.sync.sync();
  assert.equal(getWorkspace(ws.id)?.name, "[agents] Login fix");
  assert.equal(JSON.parse(f.store.row(`sync-rename:${ws.id}:1`)!.payload).payload.name, "[agents] Login fix");
}));

test("a status tag another tool flips on a name is not a rename, so the topic keeps its name", () => fixture(async f => {
  f.workspaces[0].name = "[agents] Media acquisition strategy";
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  for (const name of ["[!] [agents] Media acquisition strategy", "[agents] Media acquisition strategy", "[!] [agents] Media acquisition strategy"]) {
    f.workspaces[0].name = name; await f.sync.sync();
  }
  assert.equal(f.store.db.prepare("SELECT 1 FROM gateway_queue WHERE id LIKE 'sync-rename:%'").get(), undefined);
  assert.equal(getWorkspace(id)?.name, "[agents] Media acquisition strategy");
  // A real rename is still mirrored, without the status in front of it.
  f.workspaces[0].name = "[!] [agents] Media acquisition plan";
  await f.sync.sync();
  assert.equal(getWorkspace(id)?.name, "[agents] Media acquisition plan");
  assert.equal(getWorkspace(id)?.conductorWorkspaceName, "[agents] Media acquisition plan");
  assert.equal(JSON.parse(f.store.row(`sync-rename:${id}:1`)!.payload).payload.name, "[agents] Media acquisition plan");
}));

test("a workspace discovered while flagged is connected under its name, and a record that kept a flag is corrected once", () => fixture(async f => {
  f.workspaces[0].name = "[!] [events] Source recovery";
  await f.sync.sync(); const [{id}] = f.store.bindings();
  assert.equal(getWorkspace(id)?.name, "[events] Source recovery");
  assert.equal(getWorkspace(id)?.conductorWorkspaceName, "[events] Source recovery");
  assert.equal(JSON.parse(f.store.row(`create-topic:${id}`)!.payload).payload.name, "[events] Source recovery");
  assert.match(JSON.parse(f.store.row("sync-intro:native-1:0")!.payload).payload.text, /^Connected to \[events\] Source recovery\n/);
  // A record written by an earlier release still holds the flag.
  updateWorkspaceThreadId(id, 7);
  f.store.db.prepare("UPDATE workspaces SET name=?,conductor_workspace_name=? WHERE id=?").run("[!] [events] Source recovery", "[!] [events] Source recovery", id);
  await f.sync.sync(); await f.sync.sync();
  const renames = f.store.db.prepare("SELECT json_extract(payload,'$.payload.name') AS name FROM gateway_queue WHERE id LIKE 'sync-rename:%'").all() as Array<{name: string}>;
  assert.deepEqual(renames.map(rename => rename.name), ["[events] Source recovery"]);
}));

/** A workspace this gateway launched, not one discovery found: bound to the Conductor workspace it created, "recent" its first thread. */
function gatewayWorkspace(f: ReturnType<typeof makeFixture>, name: string, threadId?: number) {
  const ws = createWorkspace({name, prompt: name, repoPath: "conductor-project:project", telegramChatId: "-42"});
  if (threadId) {
    // Its launch opened the topic, which Telegram then numbered.
    f.store.enqueue("telegram", "-42:0:topics", {method: "createForumTopic", workspaceId: ws.id, payload: {chat_id: "-42", name}}, `create-topic:${ws.id}`, 0);
    f.store.finish(`create-topic:${ws.id}`, {message_thread_id: threadId});
    updateWorkspaceThreadId(ws.id, threadId);
  }
  updateWorkspaceConductorBinding(ws.id, {workspaceId: "native-1", sessionId: "recent", backendKind: "cloud-api"});
  const binding: CloudBinding = {workspaceId: "native-1", projectId: "project", repoUrl: "git@github.com:org/repo.git", repoSlug: "org/repo",
    branch: null, prUrl: null, sessionId: "recent", agent: "claude", model: "fable-5-1", effort: "high", stopped: false};
  f.store.bind(ws.id, binding);
  return {ws, binding};
}

test("a Conductor rename of a workspace living in a repo topic leaves the repository's topic name alone", () => fixture(async f => {
  upsertRepoTopic({chatId: "-42", repoPath: "/Users/legacy/repos/repo", repoName: "repo", telegramThreadId: 7});
  const {ws} = gatewayWorkspace(f, "Fix the login bug", 7);
  f.workspaces[0].name = "Login fix";
  await f.sync.sync();
  assert.equal(getWorkspace(ws.id)?.name, "Login fix");
  assert.equal(getWorkspace(ws.id)?.conductorWorkspaceName, "Login fix");
  assert.equal(f.store.row(`sync-rename:${ws.id}:1`), undefined, "the topic keeps its repository's name");
}));

test("after an upgrade, a workspace still called by its creation key takes its first thread's title on its next poll, and sync keeps it", () => fixture(async f => {
  const {ws, binding} = gatewayWorkspace(f, "Fix the login bug", 7);
  // Before this release, launch recorded the key as the Conductor name and sync copied it over the task's name.
  // Another tool has tagged it since.
  const key = `telegram-${ws.id}`;
  f.store.db.prepare("UPDATE workspaces SET name=?,conductor_workspace_name=? WHERE id=?").run(key, key, ws.id);
  f.workspaces[0].name = `[agents] ${key}`;
  f.sessions[1].name = "Login fix"; // Conductor titled the first thread from the task.
  const renames: string[] = [];
  Object.assign(f.api, {
    getWorkspace: async () => ({...f.workspaces[0]}),
    renameWorkspace: async (_id: string, name: string) => { renames.push(name); f.workspaces[0].name = name; return {...f.workspaces[0]}; },
  });
  await f.sync.sync();
  assert.equal(getWorkspace(ws.id)?.name, key, "sync never spreads the tagged key");
  assert.equal(f.store.row(`sync-rename:${ws.id}:1`), undefined);
  await f.engine.pollWorkspace(ws.id, binding);
  assert.deepEqual(renames, ["[agents] Login fix"]);
  assert.equal(getWorkspace(ws.id)?.name, "[agents] Login fix");
  assert.equal(getWorkspace(ws.id)?.conductorWorkspaceName, "[agents] Login fix");
  assert.equal(JSON.parse(f.store.row(`title-topic:${ws.id}`)!.payload).payload.name, "[agents] Login fix");
  await f.sync.sync();
  assert.equal(f.store.row(`sync-rename:${ws.id}:1`), undefined, "the adopted name is already Conductor's");
  assert.equal(renames.length, 1);
}));

test("polling a discovered workspace never reads or renames its Conductor name", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  let naming = 0;
  Object.assign(f.api, {
    getWorkspace: async () => { naming++; return f.workspaces[0]; },
    renameWorkspace: async () => { naming++; throw new Error("Discovery must not rename native work"); },
  });
  await f.engine.pollWorkspace(id, binding);
  assert.equal(naming, 0, "discovery stays read-only in Conductor");
  assert.equal(f.store.get(`workspace-titled:${id}`), undefined);
  assert.ok(f.store.get(`poll-success:${id}`));
}));

test("a thread named by a creation key reads as what it is, with its model, wherever Telegram names it", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  // A recovery thread a gateway opened before threads were renamed, beside one Conductor has not titled.
  Object.assign(f.sessions[0], {name: undefined, model: undefined, resolvedModel: "claude-fable-5-1"});
  f.sessions[1].name = "Task recover:s1:m1";
  const at = new Date().toISOString();
  f.messages.push({id: "untitled-reply", sessionId: "old", sessionIndex: 0, type: "assistant", content: "Checked the logs.", receivedAt: at},
    {id: "recovery-reply", sessionId: "recent", sessionIndex: 5, type: "assistant", content: "Recovered result.", receivedAt: at});
  await f.engine.pollWorkspace(id, binding);
  const text = (row: string) => JSON.parse(f.store.row(row)!.payload).payload.text;
  assert.match(text("transcript:old:untitled-reply:0"), /^Untitled · claude-fable-5-1\n/, "as the pickers below call it");
  assert.match(text("transcript:recent:recovery-reply:0"), /^Recovery · gpt-5\.6-sol\n/);
  const labels = (row: string) => JSON.parse(f.store.row(row)!.payload).payload.reply_markup.inline_keyboard.flat().map((b: any) => b.text);
  f.store.ingest([{update_id: 1, message: {message_id: 1, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "/threads"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  assert.deepEqual(labels("update:1:threads:0"), ["Untitled · claude-fable-5-1", "Recovery · gpt-5.6-sol"]);
  await tapThread(f, JSON.parse(f.store.row("update:1:threads:0")!.payload).payload.reply_markup.inline_keyboard[1][0].callback_data);
  assert.equal(text("update:50:reply:0"), "Telegram now targets Recovery (gpt-5.6-sol).");
  f.store.ingest([{update_id: 51, message: {message_id: 51, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "/threads"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  assert.deepEqual(labels("update:51:threads:0"), ["Untitled · claude-fable-5-1", "● Recovery · gpt-5.6-sol"]);
  // A message waiting for a thread choice names them the same way.
  f.store.clear(`selected-thread:${id}`);
  f.engine.queue("plain", {type: "send", trackedId: id, prompt: "go on"});
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.deepEqual(labels("plain:choose-thread:0"), ["Untitled · claude-fable-5-1", "Recovery · gpt-5.6-sol"]);
}));

test("the send receipt and the connection note call a keyed thread what it is", () => fixture(async f => {
  f.sessions[1].name = "Task recover:s1:m1";
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  assert.match(JSON.parse(f.store.row("sync-intro:native-1:0")!.payload).payload.text, /Latest context: Recovery \(gpt-5\.6-sol\)/);
  f.store.set(`selected-thread:${id}`, "recent");
  f.engine.queue("plain", {type: "send", trackedId: id, prompt: "go on"});
  await processQueue(f.store, ["cloud"], row => f.engine.action(row));
  assert.match(JSON.parse(f.store.row("plain:sent:0")!.payload).payload.text, /^Sent to Recovery \(gpt-5\.6-sol\)\./);
}));

test("discovery leaves this gateway's own workspace to its launch, even before the launch has bound it", () => fixture(async f => {
  // The launch's create response was lost: its record exists, its binding waits for reconciliation.
  const ws = createWorkspace({name: "Fix the login bug", prompt: "Fix the login bug", repoPath: "conductor-project:project", telegramChatId: "-42"});
  f.workspaces[0].name = `[agents] telegram-${ws.id}`;
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 0, "no second record is bound to the workspace the launch will reconcile");
  assert.equal(f.store.db.prepare("SELECT 1 FROM gateway_queue WHERE id LIKE 'create-topic:%'").get(), undefined);
}));

test("the router stays out of discovery when another tool tags its name", () => fixture(async f => {
  f.workspaces[0].name = "[telegram] telegram-routing-unconfigured";
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 0);
}));

test("native session provider resolution preserves exact models and rejects unknown providers", () => {
  assert.deepEqual(nativeSessionProvider({id: "s", deepLink: "x", model: "opus-5-1m", resolvedModel: "claude-opus-5[1m]", effort: "max"}), {agent: "claude", model: "opus-5-1m", effort: "max"});
  assert.equal(nativeSessionProvider({id: "s", deepLink: "x", model: "grok-4.7"}).agent, "cursor");
  assert.equal(nativeSessionProvider({id: "s", deepLink: "x", model: "grok-4.6"}).agent, "cursor");
  assert.equal(nativeSessionProvider({id: "s", deepLink: "x", model: "composer-2.5"}).agent, "cursor");
  assert.equal(nativeSessionProvider({id: "s", deepLink: "x", model: "deepseek-v3.2"}).agent, "cursor");
  assert.throws(() => nativeSessionProvider({id: "s", deepLink: "x", model: "unrecognized"}), /unsupported/);
});

test("a session created in Conductor after discovery forwards its very first reply", () => fixture(async f => {
  await f.sync.sync(); const [{id, binding}] = f.store.bindings();
  f.sessions.push({id: "new-thread", model: "gpt-5.6-sol"});
  f.messages.push({id: "new-first", sessionId: "new-thread", sessionIndex: 0, type: "assistant", content: "New native thread", receivedAt: new Date().toISOString()});
  await f.engine.pollWorkspace(id, binding);
  assert.ok(f.store.row("transcript:new-thread:new-first:0"));
  assert.equal(getThreadCursor(id, "new-thread")?.lastMessageId, "new-first");
}));

test("discovery includes workspaces beyond 100 and limits simultaneous workspace reads to four", () => fixture(async f => {
  f.workspaces.length = 0;
  for (let i = 0; i < 105; i++) f.workspaces.push({id: `native-${i}`, name: `Task ${i}`, repoUrl: "https://github.com/org/repo", deepLink: "conductor://test", state: "sleeping"});
  let active = 0, maximum = 0;
  f.api.listWorkspaceSessions = async (...args: any[]) => {
    active++; maximum = Math.max(maximum, active);
    await new Promise(resolve => setImmediate(resolve)); active--;
    return [{id: args[0], name: "Task", model: "fable-5-1"}];
  };
  f.api.getSessionStatus = async id => ({workspaceId: id, sessionId: id, status: "idle", updatedAt: "2026-01-01T00:00:00Z"});
  f.api.getSessionMessageTail = async () => [];
  await f.sync.sync();
  assert.equal(f.store.bindings().length, 105); assert.equal(maximum, 4); assert.equal(f.sends.length, 0);
}));

test("migration group mode permits addressed commands but holds plain text and voice", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.store.set("telegram-bot-username", "GatewayBot");
  const commands = new CloudCommands(f.store, f.engine, async () => ({}), "42", "9", "-42", "commands");
  for (const [index, payload] of [{text: "plain follow-up"}, {voice: {file_id: "voice"}}, {text: "/send@OtherBot ignore"}, {text: "/send@GatewayBot continue"}].entries()) {
    const uid=index+1;
    f.store.ingest([{update_id: uid, message: {message_id: uid, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, ...payload}}]);
    await processQueue(f.store, ["update"], row => commands.handle(row));
    assert.equal(!!f.store.row(`update:${uid}:action`), uid === 4);
    assert.equal(f.store.row(`update:${uid}:media`), undefined);
    if (uid <= 2) {
      const notice = JSON.parse(f.store.row(`update:${uid}:reply:0`)!.payload).payload.text;
      assert.match(notice, /awaiting cutover/i);
      assert.match(notice, /not sent to Conductor/i);
      assert.doesNotMatch(notice, /replies are waiting|during migration/i);
    }
  }
}));

test("an addressed command acknowledgement precedes queued transcripts without losing their order", () => fixture(async f => {
  await f.sync.sync(); const [{id}] = f.store.bindings(); updateWorkspaceThreadId(id, 7);
  f.store.db.prepare("UPDATE gateway_queue SET state='done' WHERE kind='telegram'").run();
  f.store.set("telegram-bot-username", "GatewayBot");
  for (let i = 0; i < 3; i++) enqueueText(f.store, `backlog:${i}`, "-42", `Earlier transcript ${i}`, {threadId: 7, workspaceId: id, sessionId: "old"});
  const commands = new CloudCommands(f.store, f.engine, async () => ({}), "42", "9", "-42", "commands");
  f.store.ingest([{update_id: 1, message: {message_id: 100, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "/send@GatewayBot continue"}}]);
  await processQueue(f.store, ["update"], row => commands.handle(row));
  const texts: string[] = [];
  const sender = new TelegramDelivery(f.store, async (_method, payload) => {texts.push(payload.text); return {message_id: 200 + texts.length};});
  await sender.tick();
  assert.deepEqual(texts, ["Queued for Conductor."]);
  assert.equal(JSON.parse(f.store.row("update:1:reply:0")!.payload).payload.disable_notification, true);
  assert.equal(f.store.row("update:1:action")?.state, "pending");
  for (let i = 0; i < 3; i++) {
    assert.equal(f.store.row(`backlog:${i}:0`)?.state, "pending");
    f.store.set("telegram-chat-after:-42", 0); await sender.tick();
  }
  assert.deepEqual(texts.slice(1), ["Earlier transcript 0", "Earlier transcript 1", "Earlier transcript 2"]);
}));

// Review fixes: discovery says where a workspace is when it opens its topic, and leaves retired work alone.
test("a gateway workspace whose topic discovery opens is told where it is there", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Fix the login bug");
  // Its launch created the workspace and held its link, then gave up before anything was sent.
  f.engine.queue("launching", {type: "launch", trackedId: ws.id, projectId: "project", prompt: "Fix the login bug"});
  f.store.retry("launching", "Session belongs to another cloud workspace", 0, true);
  f.store.set(`created-link:${ws.id}`, "conductor://workspace?id=native-1");
  await f.sync.sync();
  assert.ok(f.store.row(`create-topic:${ws.id}`), "discovery opens its topic");
  assert.equal(JSON.parse(f.store.row(`created:${ws.id}:0`)!.payload).payload.text, "Conductor workspace created: conductor://workspace?id=native-1");
  assert.equal(f.store.get(`created-link:${ws.id}`), undefined);
}));

test("work already retired here is not asked about again on every scan", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Fix the login bug", 7);
  f.store.set(`cloud-synced:${ws.id}`, true);
  f.workspaces.length = 0;
  let reads = 0; f.api.getWorkspaceStatus = async () => { reads++; return {workspaceId: "native-1", status: "archived"}; };
  await f.sync.sync();
  assert.equal(reads, 1); assert.ok(getWorkspace(ws.id)?.archivedAt, "found gone once");
  await f.sync.sync(); await f.sync.sync();
  assert.equal(reads, 1, "and not asked about again");
}));

test("a launch started from a synced-group topic takes /stop before discovery has scanned it", () => fixture(async f => {
  const {ws} = gatewayWorkspace(f, "Earlier work", 7);
  f.store.set(`cloud-synced:${ws.id}`, true);
  f.store.ingest([{update_id: 1, message: {message_id: 10, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "/run project Fix the login bug"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  const started = JSON.parse(f.store.row("update:1:action")!.payload).trackedId;
  assert.notEqual(started, ws.id);
  assert.equal(f.store.get(`cloud-synced:${started}`), true, "its topic takes the owner's input at once");
  f.store.ingest([{update_id: 2, message: {message_id: 11, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text: "/stop"}}]);
  await processQueue(f.store, ["update"], row => f.commands().handle(row));
  assert.equal(JSON.parse(f.store.row("update:2:action")!.payload).type, "stop");
}));
