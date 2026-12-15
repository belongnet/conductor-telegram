// Regression coverage for the 22 review findings.
// The fixture is adapted from tests/mission-control.test.ts. Each assertion describes the expected behavior.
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

import { buildSnapshot } from "../src/cloud/mission-snapshot.js";
import { getWorkspaceMessageTarget,updateWorkspaceStatus } from "../src/store/queries.js";

// src/cloud/engine.ts:471
test("Wake and continue when Conductor reports sleeping",()=>fixture(async f=>{
 const ws=await f.launch();
 f.api.getWorkspace=async()=>({id:"w1",state:"sleeping"});
 f.api.getWorkspaceStatus=async()=>({workspaceId:"w1",status:"sleeping"});
 const cardId="update:"+await f.say("/status",{message_thread_id:f.topic(ws)})+":card";
 await f.deliver();
 await f.press(cardId,f.button(f.job(cardId),/^More/)); await f.deliver();
 const wake=f.button(f.latest(j=>j.statusOf===cardId).job,/^Wake/);
 const id=await f.press(cardId,wake);
 assert.equal(f.store.row("update:"+id+":resume-refused") && text(f.job("update:"+id+":resume-refused")),undefined);
}));

// src/cloud/engine.ts:1095
test("idle /cancel while final reply is awaiting poll",()=>fixture(async f=>{
 const ws=await f.launch();
 f.messages.push({id:"final",sessionId:"s1",type:"assistant",content:"Finished",sessionIndex:1,receivedAt:new Date(Date.now()+10).toISOString()});
 const id=await f.say("/cancel",{message_thread_id:f.topic(ws)});
 await f.engine.pollWorkspace(ws,f.store.binding(ws)!);
 assert.equal(buildSnapshot(f.store,[GROUP]).counts.done,1);
}));

// src/cloud/engine.ts:273
test("A pending retry of a send immediately wakes /sleep",()=>fixture(async f=>{
 const ws=await f.launch();
 f.engine.queue("old-send",{type:"send",trackedId:ws,prompt:"earlier work"});
 f.store.retry("old-send","Waiting on API",60000);
 f.engine.queue("sleep",{type:"sleep",trackedId:ws});
 await processQueue(f.store,["cloud"],row=>f.engine.action(row));
 assert.ok(f.store.get("sleeping:"+ws));
 await f.work();
 assert.ok(f.store.get("sleeping:"+ws),JSON.stringify(f.mutations.map(([k])=>k)));
}));

// src/cloud/mission-snapshot.ts:131
test("Repeated completions use the most recent finish time",()=>fixture(async f=>{
 const ws=await f.launch();
 const now=Date.now();
 for(const hours of [10,1]) recordActivity(f.store,{key:"t"+hours,workspaceId:ws,kind:"finished",at:now-hours*3600000});
 updateWorkspaceStatus(ws,"done");
 const done=buildSnapshot(f.store,[GROUP],now).done[0];
 assert.equal((now-done.since!)/3600000,1);
}));

// src/cloud/mission.ts:1325
test("all working sessions are available to cancel",()=>fixture(async f=>{
 const ws=await f.launch();
 for(let i=2;i<10;i++)f.sessions.push({id:"s"+i,name:"worker "+i,model:"gpt-6.1-sol"});
 f.status.set("s9","working");
 const id="update:"+await f.say("/status",{message_thread_id:f.topic(ws)})+":card";
 await f.deliver();
 const click=await f.press(id,f.button(f.job(id),/^Cancel turn/));
 assert.equal(f.store.row("update:"+click+":say:1:0")&&text(f.job("update:"+click+":say:1:0")),undefined);
}));

// src/cloud/mission.ts:875
test("Change model > Back leaves a thread launch armed",()=>fixture(async f=>{
 const ws=await f.launch();const thread=f.topic(ws);
 const id="update:"+await f.say("/new",{message_thread_id:thread})+":card";
 await f.deliver();
 await f.press(id,f.button(f.job(id),/codex/)); await f.deliver();
 await f.press(id,f.button(f.latest(j=>j.statusOf===id).job,/Change model/)); await f.deliver();
 await f.press(id,f.button(f.latest(j=>j.statusOf===id).job,/Back/)); await f.deliver();
 const msg=await f.say("Follow up on it",{message_thread_id:thread});
 assert.equal(f.store.row("update:"+msg+":thread") ? "new agent":"ordinary follow-up","ordinary follow-up");
}));

// src/cloud/mission.ts:808
test("a control card returns after a guided launch",()=>fixture(async f=>{
 applyTelegramFeatures(f.store,{});
 const ws=await f.launch();const id="control:"+ws;
 f.commands.mission.tick();await f.deliver();
 await f.press(id,f.button(f.job(id),/New agent/));await f.deliver();
 await f.press(id,f.button(f.latest(j=>j.statusOf===id).job,/codex/));await f.deliver();
 await f.say("work",{message_thread_id:f.topic(ws)});await f.deliver();
 f.store.set("control-card:"+ws,{...f.store.get<any>("control-card:"+ws),pushedAt:0});
 f.commands.mission.tick();
 assert.equal(f.store.get<any>("control-card:"+ws).view,"card",text(f.latest(j=>j.statusOf===id).job));
}));

// src/cloud/mission.ts:1102
test("group Link follows in the group",()=>fixture(async f=>{
 const ws=createWorkspace({name:"Group",prompt:"Group",repoPath:"conductor-project:p2",telegramChatId:GROUP});
 updateWorkspaceThreadId(ws.id,77); f.store.set("cloud-synced:"+ws.id,true);
 f.remoteWorkspaces.push({id:"remote-1",name:"Remote",creatorId:"owner",repoUrl:"https://github.com/org/repo",deepLink:"conductor://remote-1",state:"ready",createdAt:""});
 const id="update:"+await f.say("/workspaces conductor",{chat:{id:Number(GROUP),type:"supergroup"},message_thread_id:77})+":card";
 await f.deliver();
 const data=f.button(f.job(id),/^Link/);
 f.store.ingest([{update_id:f.nextUpdate(),callback_query:{id:"cb-link",from:{id:OWNER},data,message:{message_id:JSON.parse(f.store.row(id)!.result!).message_id,chat:{id:Number(GROUP)},message_thread_id:77}}}]);
 await f.work();
 const tracked=f.store.bindings().find(b=>b.binding.workspaceId==="remote-1")!.id;
 assert.equal(getWorkspace(tracked)!.telegramChatId,GROUP,text(f.latest(j=>j.statusOf===id).job));
 assert.equal(f.store.get("cloud-synced:"+tracked), true);
 await f.deliver();
 await f.say("immediate follow-up", {chat:{id:Number(GROUP),type:"supergroup"},message_thread_id:f.topic(tracked)});
 assert.ok(f.messages.some(m => m.sessionId === "remote-1-s" && m.content.includes("immediate follow-up")));
},{chat:String(OWNER),sync:GROUP}));

// src/cloud/commands.ts:479
test("a new agent started from a DM preserves reply routing for the DM and the synced group",()=>fixture(async f=>{
 const ws=createWorkspace({name:"Group",prompt:"Group",repoPath:"conductor-project:p1",telegramChatId:GROUP});
 updateWorkspaceThreadId(ws.id,77); f.store.set("cloud-synced:"+ws.id,true);
 f.store.bind(ws.id,{workspaceId:"w1",sessionId:"s1",agent:"claude",model:"fable-5-2",effort:"high",synced:true,stopped:false,projectId:"p1",repoUrl:"",repoSlug:"",prUrl:null,branch:null});
 const id="update:"+await f.say("/workspaces")+":card";await f.deliver();
 await f.press(id,f.button(f.job(id),/Group/));await f.deliver();
 await f.press(id,f.button(f.latest(j=>j.statusOf===id).job,/New agent/));await f.deliver();
 await f.press(id,f.button(f.latest(j=>j.statusOf===id).job,/codex/));await f.deliver();
 linkTelegramMessage(GROUP,"505",ws.id,"s1");
 const turn=await f.say("new task");
 const msg=String(turn+500);
 assert.deepEqual([getWorkspaceMessageTarget(String(OWNER),msg)?.sessionId,getWorkspaceMessageTarget(GROUP,msg)?.sessionId],["s2","s1"]);
},{chat:String(OWNER),sync:GROUP}));
// src/cloud/engine.ts:474
test("old saved message choice after resume",()=>fixture(async f=>{
 const ws=await f.launch();
 f.store.bind(ws,{...f.store.binding(ws)!,synced:true});
 f.sessions.push({id:"s2",name:"Second",model:"gpt-6.1-sol"});
 const thread={message_thread_id:f.topic(ws)};
 const id=await f.say("obsolete prompt",thread);
 const anchor="update:"+id+":action:choose-thread:0";
 await f.deliver();
 const data=f.button(f.job(anchor),/Second/);
 await f.say("/stop",thread);
 linkTelegramMessage(GROUP,"700",ws,"s1");
 await f.say("/resume new task",{...thread,reply_to_message:{message_id:700}});
 await f.press(anchor,data);
 assert.ok(!f.messages.some(m=>m.content.includes("obsolete prompt")),f.messages.map(m=>m.content.split("\n")[0]).join(" | "));
}));

// src/cloud/engine.ts:1085
test("cancel keeps its original session on API retry",()=>fixture(async f=>{
 const ws=await f.launch();
 f.sessions.push({id:"s2",name:"Second",model:"gpt-6.1-sol"});
 f.status.set("s1","working"); f.status.set("s2","working");
 const status=f.api.getSessionStatus;
 f.api.getSessionStatus=async()=>{ throw new ConductorApiError("Temporary outage",503,true);};
 f.engine.queue("cancel-one",{type:"cancel",trackedId:ws});
 await processQueue(f.store,["cloud"],row=>f.engine.action(row));
 assert.equal(f.store.row("cancel-one")!.state,"pending");
 f.api.getSessionStatus=status;
 f.store.bind(ws,{...f.store.binding(ws)!,sessionId:"s2"});f.store.set("selected-thread:"+ws,"s2");
 await f.work();
 assert.deepEqual(f.mutations.filter(([m])=>m==="cancelSession"),[["cancelSession","s1"]]);
}));

// src/cloud/engine.ts:1386
test("latest reply reflects transcript time across sessions",()=>fixture(async f=>{
 const ws=await f.launch();
 f.sessions.push({id:"s2",name:"Second",model:"gpt-6.1-sol"});
 f.store.set("session:s2",{trackedId:ws,agent:"codex",model:"gpt-6.1-sol",role:"task",effort:"high"});
 const now=Date.now();
 for(const i of [1,2]) f.messages.push({id:"final"+i,sessionId:"s"+i,type:"assistant",content:i===1?"Latest":"Older",sessionIndex:2,receivedAt:new Date(now-i*1000).toISOString()});
 await f.engine.pollWorkspace(ws,f.store.binding(ws)!);
 assert.equal(f.store.get<any>("latest-reply:"+ws).text,"Latest");
}));

// src/cloud/engine.ts:1427
test("a session created in Conductor and finished after linking shows in Done today",()=>fixture(async f=>{
 f.remoteWorkspaces.push({id:"remote-1",name:"Remote",creatorId:"owner",repoUrl:"https://github.com/org/repo",deepLink:"conductor://remote-1",state:"ready",createdAt:""});
 f.status.set("remote-1-s","working");
 const id="update:"+await f.say("/workspaces conductor")+":card";
 await f.deliver();
 await f.press(id,f.button(f.job(id),/^Link/));
 const ws=f.store.bindings()[0].id;
 assert.equal(getWorkspace(ws)?.status,"running");
 f.messages.push({id:"final",sessionId:"remote-1-s",type:"assistant",content:"Done",sessionIndex:1,receivedAt:new Date().toISOString()});
 f.status.set("remote-1-s","idle");
 await f.engine.pollWorkspace(ws,f.store.binding(ws)!);
 assert.equal(getWorkspace(ws)?.status,"done");
 assert.equal(buildSnapshot(f.store,[GROUP]).counts.done,1);
}));

// src/cloud/rich.ts:42
test("a question near the bridge limit fits the HTML fallback",()=>fixture(async f=>{
 applyTelegramFeatures(f.store,{TELEGRAM_RICH_MESSAGES:"off"});
 const ws=await f.launch();
 f.store.db.prepare("UPDATE workspaces SET name=?,conductor_workspace_name=? WHERE id=?").run("A".repeat(75),"A".repeat(75),ws);
 const d=question(f,ws,"Q".repeat(4000),["ok"]);
 const id="update:"+await f.say("/home")+":home";
 await f.deliver();
 await f.press(id,f.button(f.job(id),/Answer/));
 const job=f.latest(j=>j.statusOf===id).job;
 const visible=text(job).length;
 assert.ok(visible<=4096,visible+" characters after HTML parsing");
}));

// src/cloud/mission.ts:846
test("a task already submitted is not relaunched by a retry of the model button",()=>fixture(async f=>{
 const ws=await f.launch();
 const id="update:"+await f.say("/new",{message_thread_id:f.topic(ws)})+":card";
 await f.deliver();
 const button=f.button(f.job(id),/codex/);
 await f.press(id,button);
 await f.say("task one",{message_thread_id:f.topic(ws)});
 await f.press(id,button);
 await f.say("follow up",{message_thread_id:f.topic(ws)});
 assert.equal(f.mutations.filter(([k])=>k==="createSession").length,1);
}));

// src/cloud/mission-widget.ts:70
test("filtered question list is refreshed after answering", async () => {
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
  answers["f:a"] = {l: JSON.parse(widget.chatData).a};
  nodes.get("c")!.children[1].onclick!();
  await settle();
  answers["d:5"] = { q: [5, "api", "Ship it?", ["Yes", "No"]] };
  view().find((n) => n.tag === "button" && /Ship it\?/.test(n.innerHTML))!.onclick!();
  await settle();
  assert.deepEqual(view().filter((n) => n.className === "o").map((n) => n.innerHTML), ["Yes", "No"]);
  answers["o:5:0"] = { ok: "Answered: Yes", s: { v: 1, t: now + 1, c: [1, 0, 0], a: [], r: [] } };
  view().find((n) => n.className === "o" && n.innerHTML === "Yes")!.onclick!();
  await settle();
  assert.deepEqual(requests, ["h", "f:r", "f:a", "d:5", "o:5:0"]);
  assert.equal(nodes.get("m")!.textContent, "Answered: Yes");
  assert.ok(!view().some((n) => n.className === "o"));
  assert.ok(!view().some((n) => n.innerHTML.includes("Ship it?")));
});
// src/cloud/mission.ts:1031
test("move confirmation cannot create a section if the original one is gone",()=>fixture(async f=>{
 const ws=await f.launch();
 const move=await f.say("Move this into Backend",{message_thread_id:f.topic(ws)});
 const id="update:"+move+":confirm"; const confirm=f.job(id);
 assert.equal(text(confirm),"Move Fix login into Backend?");
 await f.deliver();f.sections.shift();
 await f.press(id,f.button(confirm,/^Move$/));
 assert.ok(!f.mutations.some(([op])=>op==="createSection"),JSON.stringify(f.mutations.slice(-2)));
}));
// src/cloud/mission-snapshot.ts:54
test("running list gives model of working agent, even if another thread is selected",()=>fixture(async f=>{
 const ws=await f.launch();
 const id="update:"+await f.say("/new",{message_thread_id:f.topic(ws)})+":card";
 await f.deliver();await f.press(id,f.button(f.job(id),/codex/));await f.deliver();
 await f.say("work",{message_thread_id:f.topic(ws)});
 f.status.set("s1","working"); f.status.set("s2","idle");
 f.messages.push({id:"finished",sessionId:"s2",type:"assistant",content:"done",sessionIndex:2,receivedAt:new Date(Date.now()+5).toISOString()});
 await f.engine.pollWorkspace(ws,f.store.binding(ws)!);
 const running=buildSnapshot(f.store,[GROUP]).running;
 assert.deepEqual(running.map(i=>i.model),["fable-5-2"]);
}));
// src/cloud/mission.ts:216
test("widget actions stay in private chat topic",()=>fixture(async f=>{
 applyTelegramFeatures(f.store,{TELEGRAM_WIDGETS:"on"});
 await f.say("/setup topics");
 const ws=await f.launch();const thread=f.topic(ws);
 const homeId="update:"+await f.say("/home",{message_thread_id:thread})+":home";
 await f.deliver(); assert.equal(f.job(homeId).method,"sendWidget");
 assert.equal(f.job(homeId).payload.message_thread_id,thread);
 const id=f.nextUpdate();
 f.store.ingest([{update_id:id,widget_query:{id:"widget",from:{id:OWNER},chat:{id:OWNER,type:"private"},message_id:JSON.parse(f.store.row(homeId)!.result!).message_id,data:"n"}}]);
 await f.work();
 const picker=f.latest(j=>text(j).includes("Choose a project"));
 assert.equal(picker.job.payload.message_thread_id,thread);
},{chat:String(OWNER),owner:undefined}));
// src/cloud/commands.ts:398
test("free-text reply to a group question opened from the private widget",()=>fixture(async f=>{
 applyTelegramFeatures(f.store,{});
 const mine=await f.launch();
 const synced=createWorkspace({name:"Synced docs",prompt:"Docs",repoPath:"conductor-project:p2",telegramChatId:GROUP});
 updateWorkspaceThreadId(synced.id,77);
 f.store.bind(synced.id,{...f.store.binding(mine)!,workspaceId:"remote-1",sessionId:"remote-1-s",projectId:"p2",synced:true});
 f.store.set("cloud-synced:"+synced.id,true);
 const asked=question(f,synced.id,"Which region?");
 const homeId="update:"+await f.say("/home")+":home";
 await f.deliver();
 const id=f.nextUpdate();
 f.store.ingest([{update_id:id,widget_query:{id:"widget",from:{id:OWNER},chat:{id:OWNER,type:"private"},message_id:JSON.parse(f.store.row(homeId)!.result!).message_id,data:"D:"+asked}}]);
 await f.work();await f.deliver();
 const card="update:"+id+":card";
 assert.match(text(f.job(card)),/reply to this message/);
 const msg=JSON.parse(f.store.row(card)!.result!).message_id;
 assert.equal(f.store.decisionForMessage(String(OWNER),msg),asked);
 const turn=await f.say("Use Europe",{reply_to_message:{message_id:msg}});
 assert.equal(getDecision(asked)?.answer,"Use Europe",text(f.job("update:"+turn+":reply:0")));
},{chat:String(OWNER),owner:String(OWNER),sync:GROUP}));
// src/cloud/mission-render.ts:70
test("a multi-line question shows the question at the end",()=>fixture(async f=>{
 const ws=await f.launch();
 const q="Context\n".repeat(12)+"Which option should I use?";
 const d=question(f,ws,q,["First","Second"]);
 const id="update:"+await f.say("/home")+":home";
 await f.deliver();await f.press(id,f.button(f.job(id),/Answer/));
 assert.match(text(f.latest(j=>j.statusOf===id).job),/Which option should I use/);
}));
// src/cloud/mission-snapshot.ts:85
test("an active question remains visible after later tasks have been closed",()=>fixture(async f=>{
 const ws=await f.launch();const original=question(f,ws,"Help!");
 const another=createWorkspace({name:"Later",prompt:"Docs",repoPath:"conductor-project:p2",telegramChatId:GROUP});
 for(let i=0;i<50;i++)question(f,another.id,"Later question "+i);
 updateWorkspaceStatus(another.id,"stopped");
 assert.ok(buildSnapshot(f.store,[GROUP]).attention.some(d=>d.decisionId===original));
}));

async function linkWorking(f: Fixture): Promise<string> {
  f.remoteWorkspaces.push({ id: "remote-1", name: "Remote", creatorId: "owner", repoUrl: "https://github.com/org/repo",
    deepLink: "conductor://remote-1", state: "ready", createdAt: "" });
  f.status.set("remote-1-s", "working");
  const card = `update:${await f.say("/workspaces conductor")}:card`;
  await f.deliver();
  await f.press(card, f.button(f.job(card), /^Link/));
  return f.store.bindings()[0].id;
}

async function poll(f: Fixture, ws: string): Promise<void> {
  f.store.set(`poll-after:${ws}`, 0);
  await f.engine.pollWorkspace(ws, f.store.binding(ws)!);
}

test("discovered work never starts recovery or wakes a sleeping workspace before a Telegram send", () => fixture(async f => {
  const ws = await linkWorking(f);
  const sessionId = "remote-1-s";
  const status = f.api.getSessionStatus;
  f.api.getSessionStatus = async id => ({ ...await status(id), errorMessage: "usage limit exceeded" });
  f.status.set(sessionId, "error");
  f.restart();
  await poll(f, ws);
  await f.work();
  assert.equal(f.mutations.length, 0);
  assert.equal(getWorkspace(ws)?.status, "done");
  assert.equal(f.store.db.prepare("SELECT kind FROM gateway_activity ORDER BY id DESC").pluck().get(), "failed");
  f.status.set(sessionId, "working");
  await poll(f, ws);
  f.api.getWorkspaceStatus = async () => ({ workspaceId: "remote-1", status: "sleeping" });
  f.status.set(sessionId, "idle");
  await poll(f, ws);
  await f.work();
  assert.equal(f.mutations.length, 0);
  f.engine.queue("explicit", { type: "send", trackedId: ws, sessionId, prompt: "continue" });
  await f.work();
  assert.equal(f.store.get<any>(`session:${sessionId}`).observationId, undefined);
  assert.equal(f.mutations.filter(([name]) => name === "sendMessage").length, 1);
}));

test("linked turns with native ids finish once each, even across restarts", () => fixture(async f => {
  const sessionId = "remote-1-s";
  const event = (turnId: string, sessionIndex: number, completed: boolean) => ({
    id: `row-${sessionIndex}`, sessionId, sessionIndex, receivedAt: new Date().toISOString(), type: "agent",
    content: { turnId, rawPayload: completed ? { event: { type: "turn.completed" } } : { type: "progress" } },
  });
  f.messages.push(event("first", 0, false));
  const ws = await linkWorking(f);
  assert.equal(f.store.get<any>(`session:${sessionId}`).turnId, "first");
  for (const turn of ["first", "second"]) {
    if (turn === "second") {
      f.status.set(sessionId, "working");
      f.messages.push(event(turn, 2, false));
      await poll(f, ws);
      assert.equal(getWorkspace(ws)?.status, "running");
    }
    f.messages.push(event(turn, f.messages.length, true));
    f.status.set(sessionId, "idle");
    await poll(f, ws);
    assert.equal(getWorkspace(ws)?.status, "done");
    f.restart();
    await poll(f, ws);
  }
  assert.equal(f.store.db.prepare("SELECT count(*) FROM gateway_activity WHERE kind='finished'").pluck().get(), 2);
}));

function pauseCall(f: Fixture, method: string) {
  const original = f.api[method];
  let started!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  f.api[method] = async (...args) => {
    f.api[method] = original;
    started();
    await released;
    return original(...args);
  };
  return { waiting, release };
}

const cloudStep = (f: Fixture) => processQueue(f.store, ["cloud"], row => f.engine.action(row));

test("sleep wins over an in-flight transcript lookup and preserves the next request", () => fixture(async f => {
  const ws = await f.launch();
  const lookup = pauseCall(f, "getMessage");
  f.engine.queue("old", { type: "send", trackedId: ws, prompt: "obsolete" });
  const sending = cloudStep(f);
  await lookup.waiting;
  const sleep = pauseCall(f, "sleepWorkspace");
  f.engine.queue("sleep", { type: "sleep", trackedId: ws });
  const sleeping = cloudStep(f);
  await sleep.waiting;
  f.engine.queue("new", { type: "send", trackedId: ws, prompt: "later" });
  sleep.release();
  await sleeping;
  lookup.release();
  await sending;
  assert.ok(f.store.get(`sleeping:${ws}`));
  assert.equal(f.messages.length, 1);
  f.restart();
  await f.work();
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1].content, /^later/);
}));

test("sleep waits for a submitted message and reconciles a lost receipt after restart", () => fixture(async f => {
  const ws = await f.launch();
  const post = f.api.sendMessage;
  f.api.sendMessage = async input => {
    await post(input);
    f.status.set("s1", "working");
    throw new Error("lost receipt");
  };
  const call = pauseCall(f, "sendMessage");
  f.engine.queue("sent", { type: "send", trackedId: ws, prompt: "submitted" });
  const sending = cloudStep(f);
  await call.waiting;
  f.engine.queue("sleep", { type: "sleep", trackedId: ws });
  await cloudStep(f);
  assert.equal(f.mutations.some(([op]) => op === "sleepWorkspace"), false);
  call.release();
  await sending;
  f.restart();
  await f.work();
  assert.equal(f.store.row("sent")?.state, "done");
  assert.equal(f.store.get<any>("session:s1").sentMessageId, f.messages[1].id);
  assert.deepEqual(f.mutations.slice(-3).map(([op]) => op), ["sendMessage", "cancelSession", "sleepWorkspace"]);
  assert.ok(f.store.get(`sleeping:${ws}`));
}));

for (const control of ["cancel", "sleep"] as const) {
  test(`a rejected ${control} leaves an active session nonterminal`, () => fixture(async f => {
    const ws = await f.launch();
    f.status.set("s1", "working");
    f.api.cancelSession = async () => { throw new ConductorApiError("unavailable", 503, true); };
    f.engine.queue("control", { type: control, trackedId: ws });
    await cloudStep(f);
    assert.equal(f.store.get<any>("session:s1").terminal, false);
    assert.equal(f.store.get<any>("session:s1").stopped, false);
    assert.equal(f.store.get(`sleeping:${ws}`), undefined);
  }));
}

test("an idle session stays live after a refused sleep and settles after a lost sleep response", () => fixture(async f => {
  const ws = await f.launch();
  f.api.sleepWorkspace = async () => { throw new Error("connection lost"); };
  f.engine.queue("sleep", { type: "sleep", trackedId: ws });
  await cloudStep(f);
  assert.equal(f.store.get<any>("session:s1").terminal, false);
  f.api.getWorkspaceStatus = async () => ({ workspaceId: "w1", status: "sleeping" });
  await f.work();
  assert.ok(f.store.get(`sleeping:${ws}`));
  assert.equal(f.store.get<any>("session:s1").terminal, true);
}));

test("a retried cancellation never follows a newer submission in the same session", () => fixture(async f => {
  const ws = await f.launch();
  f.status.set("s1", "working");
  const status = f.api.getSessionStatus;
  f.api.getSessionStatus = async () => { throw new ConductorApiError("unavailable", 503, true); };
  f.engine.queue("cancel", { type: "cancel", trackedId: ws });
  await cloudStep(f);
  f.api.getSessionStatus = status;
  f.engine.queue("next", { type: "send", trackedId: ws, prompt: "newer" });
  await cloudStep(f);
  assert.equal(f.messages.length, 2);
  f.restart();
  await f.work();
  assert.equal(f.status.get("s1"), "working");
  assert.equal(f.mutations.some(([op]) => op === "cancelSession"), false);
}));

test("a cancel confirmation binds the native turn when a session is reused outside Telegram", () => fixture(async f => {
  const ws = await f.launch();
  f.status.set("s1", "working");
  let turnId = "original";
  f.api.getSessionMessageTail = async () => [{ type: "agent", content: { turnId } }];
  const card = `update:${await f.say("/status", { message_thread_id: f.topic(ws) })}:card`;
  await f.deliver();
  await f.press(card, f.button(f.job(card), /^Cancel turn/));
  const confirm = f.latest((_, id) => id.endsWith(":confirm"));
  await f.deliver();
  turnId = "newer";
  await f.press(confirm.id, f.button(confirm.job, /^Cancel turn/));
  assert.equal(f.status.get("s1"), "working");
  assert.equal(f.mutations.some(([op]) => op === "cancelSession"), false);
}));

for (const operation of ["stop", "external archive"]) {
  test(`a thread choice waiting on Conductor cannot survive ${operation} and restoration`, () => fixture(async f => {
    const ws = await f.launch();
    f.store.bind(ws, { ...f.store.binding(ws)!, synced: true });
    f.sessions.push({ id: "s2", name: "Second", model: "gpt-6.1-sol" });
    const id = await f.say("obsolete", { message_thread_id: f.topic(ws) });
    const anchor = `update:${id}:action:choose-thread:0`;
    await f.deliver();
    const paused = pauseCall(f, "getSession");
    const choosing = f.press(anchor, f.button(f.job(anchor), /Second/));
    await paused.waiting;
    if (operation === "stop") {
      f.engine.queue("stop", { type: "stop", trackedId: ws });
      await cloudStep(f);
      assert.equal(f.engine.resume("resume", ws, { sessionId: "s1" }), "queued");
    } else {
      f.engine.retire(ws, "archived");
      f.engine.queue("restore", { type: "restore", trackedId: ws });
      await cloudStep(f);
      assert.equal(getWorkspace(ws)?.archivedAt, null);
    }
    paused.release();
    await choosing;
    assert.equal(f.store.row(`update:${id}:action:selected`), undefined);
    assert.ok(!f.messages.some(m => m.content.includes("obsolete")));
  }));
}

test("a completed launch invalidates sibling models and tuning buttons after restart", () => fixture(async f => {
  const ws = await f.launch();
  const topic = { message_thread_id: f.topic(ws) };
  const card = `update:${await f.say("/new", topic)}:card`;
  await f.deliver();
  const sibling = f.button(f.job(card), /claude/);
  await f.press(card, f.button(f.job(card), /codex/));
  const change = f.button(f.latest(j => j.statusOf === card).job, /Change model/);
  await f.say("new task", topic);
  f.restart();
  for (const stale of [sibling, change]) {
    await f.press(card, stale);
    assert.equal(f.toast(), "Already done.");
  }
  await f.say("follow-up", topic);
  assert.equal(f.mutations.filter(([op]) => op === "createSession").length, 1);
}));

test("concurrent alternative model presses have a single winner, and a later picker supersedes it", () => fixture(async f => {
  const ws = await f.launch();
  const thread = f.topic(ws);
  const card = `update:${await f.say("/new", { message_thread_id: thread })}:card`;
  await f.deliver();
  const data = [/claude/, /codex/].map(pattern => f.button(f.job(card), pattern));
  const message = { message_id: JSON.parse(f.store.row(card)!.result!).message_id, chat: { id: Number(GROUP) }, message_thread_id: thread };
  f.store.ingest(data.map((button, i) => ({ update_id: f.nextUpdate(), callback_query: { id: "sim-" + i, data: button, from: { id: OWNER }, message } })));
  await f.work();
  assert.equal(f.store.get<any>(`wizard:${GROUP}:${thread}`).provider.agent, "claude");
  assert.ok(f.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === "Already done."));
  const previous = f.button(f.latest(j => j.statusOf === card).job, /Change model/);
  await f.say("/new", { message_thread_id: thread });
  await f.press(card, previous);
  assert.equal(f.toast(), "Already done.");
  assert.equal(f.commands.mission.wizardPending(GROUP, thread), false);
}));

test("Never mind and a newer confirmation each invalidate the old Stop all button", () => fixture(async f => {
  const ws = await f.launch();
  const card = `update:${await f.say("/status", { message_thread_id: f.topic(ws) })}:card`;
  await f.deliver();
  const stop = f.button(f.job(card), /^Stop all/);
  const open = async () => {
    await f.press(card, stop);
    await f.deliver();
    return f.latest((_, id) => id.endsWith(":confirm"));
  };
  const first = await open(), second = await open();
  await f.press(first.id, f.button(first.job, /^Stop all/));
  await f.press(second.id, f.button(second.job, /Never mind/));
  f.restart();
  await f.press(second.id, f.button(second.job, /^Stop all/));
  assert.equal(f.store.get(`stop:${ws}`), undefined);
  assert.ok(!f.mutations.some(([op]) => op === "cancelSession"));
}));

test("canceling a guided launch redraws the original live controls immediately", () => fixture(async f => {
  applyTelegramFeatures(f.store, {});
  const ws = await f.launch();
  const card = `control:${ws}`;
  f.commands.mission.tick();
  await f.deliver();
  await f.press(card, f.button(f.job(card), /New agent/));
  await f.deliver();
  const picker = f.latest(j => j.statusOf === card).job;
  await f.press(card, f.button(picker, /^Cancel$/));
  assert.equal(f.store.get<any>(`control-card:${ws}`).view, "card");
  assert.ok(f.button(f.latest(j => j.statusOf === card).job, /New agent/));
  await f.press(card, f.button(picker, /codex/));
  assert.equal(f.commands.mission.wizardPending(GROUP, f.topic(ws)), false);
}));

test("busy activity windows retain completions and respect visible chats before applying limits", () => fixture(async f => {
  const ws = await f.launch();
  const now = Date.now();
  recordActivity(f.store, { key: "done", workspaceId: ws, kind: "finished", at: now - 5000 });
  f.store.db.transaction(() => {
    for (let i = 0; i < 1100; i++) {
      recordActivity(f.store, { key: `sent-${i}`, workspaceId: ws, kind: "sent", at: now - 2000 });
      recordActivity(f.store, { key: `other-${i}`, workspaceId: "other", kind: "failed", at: now - 1000 });
    }
  })();
  updateWorkspaceStatus(ws, "done");
  assert.equal(buildSnapshot(f.store, [GROUP]).counts.done, 1);
  const summary = text(f.job(`update:${await f.say("/activity")}:card`));
  assert.match(summary, /1 finished/);
  assert.match(summary, /1100 follow-ups/);
  assert.doesNotMatch(summary, /failed/);
}));

test("thread controls page through open and archived threads and reopen older ones", () => fixture(async f => {
  const ws = await f.launch();
  for (let i = 2; i <= 20; i++) f.sessions.push({ id: `s${i}`, name: `Agent ${i}`, model: "gpt-6.1-sol",
    archivedAt: i > 10 ? new Date().toISOString() : null });
  const card = `update:${await f.say("/status", { message_thread_id: f.topic(ws) })}:card`;
  await f.deliver();
  await f.press(card, f.button(f.job(card), /^Threads$/));
  const latest = () => f.latest(j => j.statusOf === card).job;
  const press = async (label: RegExp) => { await f.deliver(); await f.press(card, f.button(latest(), label)); };
  await press(/Next/);
  assert.ok(f.button(latest(), /Agent 10/));
  await press(/Prev/);
  await press(/^Archived$/);
  await press(/Next/);
  await press(/Reopen.*Agent 20/);
  assert.ok(f.mutations.some(([op, id]) => op === "unarchiveSession" && id === "s20"));
}));
