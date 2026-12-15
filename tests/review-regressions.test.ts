import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { deflateSync } from "node:zlib";
import {
  createWorkspace,
  getDecision,
  getWorkspace,
  getWorkspaceMessageTarget,
  linkTelegramMessage,
  updateWorkspaceStatus,
  updateWorkspaceThreadId,
} from "../src/store/queries.js";
import { processQueue } from "../src/cloud/telegram.js";
import { ConductorApiError } from "../src/integrations/conductor-api.js";
import { MISSION_WIDGET_HTML, encodeWidgetState } from "../src/cloud/mission-widget.js";
import { recordActivity } from "../src/cloud/activity.js";
import { applyTelegramFeatures, registerCommandMenu } from "../src/cloud/runtime.js";
import { fixture, question, text, OWNER, GROUP, type Fixture } from "./mission-fixture.js";
import { buildSnapshot } from "../src/cloud/mission-snapshot.js";

test("Wake and continue when Conductor reports sleeping", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.api.getWorkspace = async () => ({ id: "w1", state: "sleeping" });
    f.api.getWorkspaceStatus = async () => ({ workspaceId: "w1", status: "sleeping" });
    const cardId = "update:" + (await f.say("/status", { message_thread_id: f.topic(ws) })) + ":card";
    await f.deliver();
    await f.press(cardId, f.button(f.job(cardId), /^More/));
    await f.deliver();
    const wake = f.button(f.latest((j) => j.statusOf === cardId).job, /^Wake/);
    const id = await f.press(cardId, wake);
    assert.equal(f.store.row("update:" + id + ":resume-refused") && text(f.job("update:" + id + ":resume-refused")), undefined);
  }));

test("idle /cancel while final reply is awaiting poll", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.messages.push({
      id: "final",
      sessionId: "s1",
      type: "assistant",
      content: "Finished",
      sessionIndex: 1,
      receivedAt: new Date(Date.now() + 10).toISOString(),
    });
    const id = await f.say("/cancel", { message_thread_id: f.topic(ws) });
    await f.engine.pollWorkspace(ws, f.store.binding(ws)!);
    assert.equal(buildSnapshot(f.store, [GROUP]).counts.done, 1);
  }));

test("a pending send retry cannot wake a workspace after /sleep", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.engine.queue("old-send", { type: "send", trackedId: ws, prompt: "earlier work" });
    f.store.retry("old-send", "Waiting on API", 60000);
    f.engine.queue("sleep", { type: "sleep", trackedId: ws });
    await processQueue(f.store, ["cloud"], (row) => f.engine.action(row));
    assert.ok(f.store.get("sleeping:" + ws));
    await f.work();
    assert.ok(f.store.get("sleeping:" + ws), JSON.stringify(f.mutations.map(([k]) => k)));
  }));

test("Repeated completions use the most recent finish time", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const now = Date.now();
    for (const hours of [10, 1])
      recordActivity(f.store, { key: "t" + hours, workspaceId: ws, kind: "finished", at: now - hours * 3600000 });
    updateWorkspaceStatus(ws, "done");
    const done = buildSnapshot(f.store, [GROUP], now).done[0];
    assert.equal((now - done.since!) / 3600000, 1);
  }));

test("all working sessions are available to cancel", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    for (let i = 2; i < 10; i++) f.sessions.push({ id: "s" + i, name: "worker " + i, model: "gpt-6.1-sol" });
    f.status.set("s9", "working");
    const id = "update:" + (await f.say("/status", { message_thread_id: f.topic(ws) })) + ":card";
    await f.deliver();
    const click = await f.press(id, f.button(f.job(id), /^Cancel turn/));
    assert.equal(f.store.row("update:" + click + ":say:1:0") && text(f.job("update:" + click + ":say:1:0")), undefined);
  }));

test("Change model followed by Back disarms a thread launch", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const thread = f.topic(ws);
    const id = "update:" + (await f.say("/new", { message_thread_id: thread })) + ":card";
    await f.deliver();
    await f.press(id, f.button(f.job(id), /codex/));
    await f.deliver();
    await f.press(id, f.button(f.latest((j) => j.statusOf === id).job, /Change model/));
    await f.deliver();
    await f.press(id, f.button(f.latest((j) => j.statusOf === id).job, /Back/));
    await f.deliver();
    const msg = await f.say("Follow up on it", { message_thread_id: thread });
    assert.equal(f.store.row("update:" + msg + ":thread") ? "new agent" : "ordinary follow-up", "ordinary follow-up");
  }));

test("a control card returns after a guided launch", () =>
  fixture(async (f) => {
    applyTelegramFeatures(f.store, {});
    const ws = await f.launch();
    const id = "control:" + ws;
    f.commands.mission.tick();
    await f.deliver();
    await f.press(id, f.button(f.job(id), /New agent/));
    await f.deliver();
    await f.press(id, f.button(f.latest((j) => j.statusOf === id).job, /codex/));
    await f.deliver();
    await f.say("work", { message_thread_id: f.topic(ws) });
    await f.deliver();
    f.store.set("control-card:" + ws, { ...f.store.get<any>("control-card:" + ws), pushedAt: 0 });
    f.commands.mission.tick();
    assert.equal(f.store.get<any>("control-card:" + ws).view, "card", text(f.latest((j) => j.statusOf === id).job));
  }));

test("group Link follows in the group", () =>
  fixture(
    async (f) => {
      const ws = createWorkspace({ name: "Group", prompt: "Group", repoPath: "conductor-project:p2", telegramChatId: GROUP });
      updateWorkspaceThreadId(ws.id, 77);
      f.store.set("cloud-synced:" + ws.id, true);
      f.remoteWorkspaces.push({
        id: "remote-1",
        name: "Remote",
        creatorId: "owner",
        repoUrl: "https://github.com/org/repo",
        deepLink: "conductor://remote-1",
        state: "ready",
        createdAt: "",
      });
      const id =
        "update:" +
        (await f.say("/workspaces conductor", { chat: { id: Number(GROUP), type: "supergroup" }, message_thread_id: 77 })) +
        ":card";
      await f.deliver();
      const data = f.button(f.job(id), /^Link/);
      f.store.ingest([
        {
          update_id: f.nextUpdate(),
          callback_query: {
            id: "cb-link",
            from: { id: OWNER },
            data,
            message: { message_id: JSON.parse(f.store.row(id)!.result!).message_id, chat: { id: Number(GROUP) }, message_thread_id: 77 },
          },
        },
      ]);
      await f.work();
      const tracked = f.store.bindings().find((b) => b.binding.workspaceId === "remote-1")!.id;
      assert.equal(getWorkspace(tracked)!.telegramChatId, GROUP, text(f.latest((j) => j.statusOf === id).job));
      assert.equal(f.store.get("cloud-synced:" + tracked), true);
      await f.deliver();
      await f.say("immediate follow-up", { chat: { id: Number(GROUP), type: "supergroup" }, message_thread_id: f.topic(tracked) });
      assert.ok(f.messages.some((m) => m.sessionId === "remote-1-s" && m.content.includes("immediate follow-up")));
    },
    { chat: String(OWNER), sync: GROUP }
  ));

test("a new agent started from a DM preserves reply routing for the DM and the synced group", () =>
  fixture(
    async (f) => {
      const ws = createWorkspace({ name: "Group", prompt: "Group", repoPath: "conductor-project:p1", telegramChatId: GROUP });
      updateWorkspaceThreadId(ws.id, 77);
      f.store.set("cloud-synced:" + ws.id, true);
      f.store.bind(ws.id, {
        workspaceId: "w1",
        sessionId: "s1",
        agent: "claude",
        model: "fable-5-2",
        effort: "high",
        synced: true,
        stopped: false,
        projectId: "p1",
        repoUrl: "",
        repoSlug: "",
        prUrl: null,
        branch: null,
      });
      const id = "update:" + (await f.say("/workspaces")) + ":card";
      await f.deliver();
      await f.press(id, f.button(f.job(id), /Group/));
      await f.deliver();
      await f.press(id, f.button(f.latest((j) => j.statusOf === id).job, /New agent/));
      await f.deliver();
      await f.press(id, f.button(f.latest((j) => j.statusOf === id).job, /codex/));
      await f.deliver();
      linkTelegramMessage(GROUP, "505", ws.id, "s1");
      const turn = await f.say("new task");
      const msg = String(turn + 500);
      assert.deepEqual(
        [getWorkspaceMessageTarget(String(OWNER), msg)?.sessionId, getWorkspaceMessageTarget(GROUP, msg)?.sessionId],
        ["s2", "s1"]
      );
    },
    { chat: String(OWNER), sync: GROUP }
  ));
test("an old saved message cannot be chosen after resume", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.store.bind(ws, { ...f.store.binding(ws)!, synced: true });
    f.sessions.push({ id: "s2", name: "Second", model: "gpt-6.1-sol" });
    const thread = { message_thread_id: f.topic(ws) };
    const id = await f.say("obsolete prompt", thread);
    const anchor = "update:" + id + ":action:choose-thread:0";
    await f.deliver();
    const data = f.button(f.job(anchor), /Second/);
    await f.say("/stop", thread);
    linkTelegramMessage(GROUP, "700", ws, "s1");
    await f.say("/resume new task", { ...thread, reply_to_message: { message_id: 700 } });
    await f.press(anchor, data);
    assert.ok(!f.messages.some((m) => m.content.includes("obsolete prompt")), f.messages.map((m) => m.content.split("\n")[0]).join(" | "));
  }));

test("cancel keeps its original session on API retry", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.sessions.push({ id: "s2", name: "Second", model: "gpt-6.1-sol" });
    f.status.set("s1", "working");
    f.status.set("s2", "working");
    const status = f.api.getSessionStatus;
    f.api.getSessionStatus = async () => {
      throw new ConductorApiError("Temporary outage", 503, true);
    };
    f.engine.queue("cancel-one", { type: "cancel", trackedId: ws });
    await processQueue(f.store, ["cloud"], (row) => f.engine.action(row));
    assert.equal(f.store.row("cancel-one")!.state, "pending");
    f.api.getSessionStatus = status;
    f.store.bind(ws, { ...f.store.binding(ws)!, sessionId: "s2" });
    f.store.set("selected-thread:" + ws, "s2");
    await f.work();
    assert.deepEqual(
      f.mutations.filter(([m]) => m === "cancelSession"),
      [["cancelSession", "s1"]]
    );
  }));

test("latest reply reflects transcript time across sessions", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.sessions.push({ id: "s2", name: "Second", model: "gpt-6.1-sol" });
    f.store.set("session:s2", { trackedId: ws, agent: "codex", model: "gpt-6.1-sol", role: "task", effort: "high" });
    const now = Date.now();
    for (const i of [1, 2])
      f.messages.push({
        id: "final" + i,
        sessionId: "s" + i,
        type: "assistant",
        content: i === 1 ? "Latest" : "Older",
        sessionIndex: 2,
        receivedAt: new Date(now - i * 1000).toISOString(),
      });
    await f.engine.pollWorkspace(ws, f.store.binding(ws)!);
    assert.equal(f.store.get<any>("latest-reply:" + ws).text, "Latest");
  }));

test("a session created in Conductor and finished after linking shows in Done today", () =>
  fixture(async (f) => {
    f.remoteWorkspaces.push({
      id: "remote-1",
      name: "Remote",
      creatorId: "owner",
      repoUrl: "https://github.com/org/repo",
      deepLink: "conductor://remote-1",
      state: "ready",
      createdAt: "",
    });
    f.status.set("remote-1-s", "working");
    const id = "update:" + (await f.say("/workspaces conductor")) + ":card";
    await f.deliver();
    await f.press(id, f.button(f.job(id), /^Link/));
    const ws = f.store.bindings()[0].id;
    assert.equal(getWorkspace(ws)?.status, "running");
    f.messages.push({
      id: "final",
      sessionId: "remote-1-s",
      type: "assistant",
      content: "Done",
      sessionIndex: 1,
      receivedAt: new Date().toISOString(),
    });
    f.status.set("remote-1-s", "idle");
    await f.engine.pollWorkspace(ws, f.store.binding(ws)!);
    assert.equal(getWorkspace(ws)?.status, "done");
    assert.equal(buildSnapshot(f.store, [GROUP]).counts.done, 1);
  }));

test("a question near the bridge limit fits the HTML fallback", () =>
  fixture(async (f) => {
    applyTelegramFeatures(f.store, { TELEGRAM_RICH_MESSAGES: "off" });
    const ws = await f.launch();
    f.store.db.prepare("UPDATE workspaces SET name=?,conductor_workspace_name=? WHERE id=?").run("A".repeat(75), "A".repeat(75), ws);
    const d = question(f, ws, "Q".repeat(4000), ["ok"]);
    const id = "update:" + (await f.say("/home")) + ":home";
    await f.deliver();
    await f.press(id, f.button(f.job(id), /Answer/));
    const job = f.latest((j) => j.statusOf === id).job;
    const visible = text(job).length;
    assert.ok(visible <= 4096, visible + " characters after HTML parsing");
  }));

test("a task already submitted is not relaunched by a retry of the model button", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const id = "update:" + (await f.say("/new", { message_thread_id: f.topic(ws) })) + ":card";
    await f.deliver();
    const button = f.button(f.job(id), /codex/);
    await f.press(id, button);
    await f.say("task one", { message_thread_id: f.topic(ws) });
    await f.press(id, button);
    await f.say("follow up", { message_thread_id: f.topic(ws) });
    assert.equal(f.mutations.filter(([k]) => k === "createSession").length, 1);
  }));

test("filtered question list is refreshed after answering", async () => {
  assert.ok(deflateSync(Buffer.from(MISSION_WIDGET_HTML, "utf8"), { level: 9 }).length <= 4096);
  const script = MISSION_WIDGET_HTML.match(/<script>([\s\S]*)<\/script>/)![1];
  class Element {
    children: Element[] = [];
    className = "";
    textContent = "";
    style: Record<string, string> = {};
    onclick?: () => void;
    private html = "";
    constructor(readonly tag: string) {}
    appendChild(child: Element) {
      this.children.push(child);
      return child;
    }
    set innerHTML(value: string) {
      this.html = value;
      this.children = [];
    }
    get innerHTML() {
      return this.html;
    }
  }
  const nodes = new Map(["r", "c", "v", "f", "m"].map((id) => [id, new Element("div")]));
  const requests: string[] = [];
  const answers: Record<string, unknown> = {};
  const now = Math.floor(Date.now() / 1000);
  const widget = {
    chatData: encodeWidgetState({
      v: 1,
      t: now,
      c: [1, 1, 0],
      a: [["d:5", "api", "question", now - 60, "Ship it?"]],
      r: [["w:abc12345", "web", "fable-5-2", now - 600, "Testing"]],
    }),
    onEvent: () => {},
    request: (data: string) => {
      requests.push(data);
      return Promise.resolve({ result: JSON.stringify(answers[data] ?? {}) });
    },
    ready: () => {},
  };
  const context = vm.createContext({
    window: { TelegramWidget: widget },
    document: { getElementById: (id: string) => nodes.get(id), createElement: (tag: string) => new Element(tag), hidden: false },
    setInterval: () => 0,
  });
  vm.runInContext(script, context);
  const all = (node: Element): Element[] => [node, ...node.children.flatMap(all)];
  const view = () => all(nodes.get("v")!);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(view().some((n) => n.innerHTML === "NEEDS YOUR ATTENTION"));
  assert.ok(view().some((n) => n.tag === "button" && /web/.test(n.innerHTML) && /Testing/.test(n.innerHTML)));
  assert.deepEqual(requests, ["h"]);
  assert.deepEqual(
    nodes.get("f")!.children.map((n) => n.innerHTML),
    ["+ New task", "Workspaces", "Decisions", "Activity"]
  );
  await settle();
  // A counter asks for its full list.
  answers["f:r"] = {
    l: [
      ["w:abc12345", "web", "fable-5-2", now - 600, "Testing"],
      ["w:def67890", "docs", "gpt-6.1-sol", now - 60],
    ],
  };
  nodes.get("c")!.children[0].onclick!();
  await settle();
  assert.ok(view().some((n) => n.innerHTML === "RUNNING"));
  assert.ok(view().some((n) => /docs/.test(n.innerHTML)));
  nodes.get("c")!.children[0].onclick!();
  answers["f:a"] = { l: JSON.parse(widget.chatData).a };
  nodes.get("c")!.children[1].onclick!();
  await settle();
  answers["d:5"] = { q: [5, "api", "Ship it?", ["Yes", "No"]] };
  view().find((n) => n.tag === "button" && /Ship it\?/.test(n.innerHTML))!.onclick!();
  await settle();
  assert.deepEqual(
    view()
      .filter((n) => n.className === "o")
      .map((n) => n.innerHTML),
    ["Yes", "No"]
  );
  answers["o:5:0"] = { ok: "Answered: Yes", s: { v: 1, t: now + 1, c: [1, 0, 0], a: [], r: [] } };
  view().find((n) => n.className === "o" && n.innerHTML === "Yes")!.onclick!();
  await settle();
  assert.deepEqual(requests, ["h", "f:r", "f:a", "d:5", "o:5:0"]);
  assert.equal(nodes.get("m")!.textContent, "Answered: Yes");
  assert.ok(!view().some((n) => n.className === "o"));
  assert.ok(!view().some((n) => n.innerHTML.includes("Ship it?")));
});
test("move confirmation cannot create a section if the original one is gone", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const move = await f.say("Move this into Backend", { message_thread_id: f.topic(ws) });
    const id = "update:" + move + ":confirm";
    const confirm = f.job(id);
    assert.equal(text(confirm), "Move Fix login into Backend?");
    await f.deliver();
    f.sections.shift();
    await f.press(id, f.button(confirm, /^Move$/));
    assert.ok(!f.mutations.some(([op]) => op === "createSection"), JSON.stringify(f.mutations.slice(-2)));
  }));
test("running list gives model of working agent, even if another thread is selected", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const id = "update:" + (await f.say("/new", { message_thread_id: f.topic(ws) })) + ":card";
    await f.deliver();
    await f.press(id, f.button(f.job(id), /codex/));
    await f.deliver();
    await f.say("work", { message_thread_id: f.topic(ws) });
    f.status.set("s1", "working");
    f.status.set("s2", "idle");
    f.messages.push({
      id: "finished",
      sessionId: "s2",
      type: "assistant",
      content: "done",
      sessionIndex: 2,
      receivedAt: new Date(Date.now() + 5).toISOString(),
    });
    await f.engine.pollWorkspace(ws, f.store.binding(ws)!);
    const running = buildSnapshot(f.store, [GROUP]).running;
    assert.deepEqual(
      running.map((i) => i.model),
      ["fable-5-2"]
    );
  }));
test("widget actions stay in private chat topic", () =>
  fixture(
    async (f) => {
      applyTelegramFeatures(f.store, { TELEGRAM_WIDGETS: "on" });
      await f.say("/setup topics");
      const ws = await f.launch();
      const thread = f.topic(ws);
      const homeId = "update:" + (await f.say("/home", { message_thread_id: thread })) + ":home";
      await f.deliver();
      assert.equal(f.job(homeId).method, "sendWidget");
      assert.equal(f.job(homeId).payload.message_thread_id, thread);
      const id = f.nextUpdate();
      f.store.ingest([
        {
          update_id: id,
          widget_query: {
            id: "widget",
            from: { id: OWNER },
            chat: { id: OWNER, type: "private" },
            message_id: JSON.parse(f.store.row(homeId)!.result!).message_id,
            data: "n",
          },
        },
      ]);
      await f.work();
      const picker = f.latest((j) => text(j).includes("Choose a project"));
      assert.equal(picker.job.payload.message_thread_id, thread);
    },
    { chat: String(OWNER), owner: undefined }
  ));
test("free-text reply to a group question opened from the private widget", () =>
  fixture(
    async (f) => {
      applyTelegramFeatures(f.store, {});
      const mine = await f.launch();
      const synced = createWorkspace({ name: "Synced docs", prompt: "Docs", repoPath: "conductor-project:p2", telegramChatId: GROUP });
      updateWorkspaceThreadId(synced.id, 77);
      f.store.bind(synced.id, {
        ...f.store.binding(mine)!,
        workspaceId: "remote-1",
        sessionId: "remote-1-s",
        projectId: "p2",
        synced: true,
      });
      f.store.set("cloud-synced:" + synced.id, true);
      const asked = question(f, synced.id, "Which region?");
      const homeId = "update:" + (await f.say("/home")) + ":home";
      await f.deliver();
      const id = f.nextUpdate();
      f.store.ingest([
        {
          update_id: id,
          widget_query: {
            id: "widget",
            from: { id: OWNER },
            chat: { id: OWNER, type: "private" },
            message_id: JSON.parse(f.store.row(homeId)!.result!).message_id,
            data: "D:" + asked,
          },
        },
      ]);
      await f.work();
      await f.deliver();
      const card = "update:" + id + ":card";
      assert.match(text(f.job(card)), /reply to this message/);
      const msg = JSON.parse(f.store.row(card)!.result!).message_id;
      assert.equal(f.store.decisionForMessage(String(OWNER), msg), asked);
      const turn = await f.say("Use Europe", { reply_to_message: { message_id: msg } });
      assert.equal(getDecision(asked)?.answer, "Use Europe", text(f.job("update:" + turn + ":reply:0")));
    },
    { chat: String(OWNER), owner: String(OWNER), sync: GROUP }
  ));
test("a multi-line question shows the question at the end", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const q = "Context\n".repeat(12) + "Which option should I use?";
    const d = question(f, ws, q, ["First", "Second"]);
    const id = "update:" + (await f.say("/home")) + ":home";
    await f.deliver();
    await f.press(id, f.button(f.job(id), /Answer/));
    assert.match(text(f.latest((j) => j.statusOf === id).job), /Which option should I use/);
  }));
test("an active question remains visible after later tasks have been closed", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const original = question(f, ws, "Help!");
    const another = createWorkspace({ name: "Later", prompt: "Docs", repoPath: "conductor-project:p2", telegramChatId: GROUP });
    for (let i = 0; i < 50; i++) question(f, another.id, "Later question " + i);
    updateWorkspaceStatus(another.id, "stopped");
    assert.ok(buildSnapshot(f.store, [GROUP]).attention.some((d) => d.decisionId === original));
  }));

async function linkWorking(f: Fixture): Promise<string> {
  f.remoteWorkspaces.push({
    id: "remote-1",
    name: "Remote",
    creatorId: "owner",
    repoUrl: "https://github.com/org/repo",
    deepLink: "conductor://remote-1",
    state: "ready",
    createdAt: "",
  });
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

test("discovered work never starts recovery or wakes a sleeping workspace before a Telegram send", () =>
  fixture(async (f) => {
    const ws = await linkWorking(f);
    const sessionId = "remote-1-s";
    const status = f.api.getSessionStatus;
    f.api.getSessionStatus = async (id) => ({ ...(await status(id)), errorMessage: "usage limit exceeded" });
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

test("linked turns with native ids finish once each, even across restarts", () =>
  fixture(async (f) => {
    const sessionId = "remote-1-s";
    const event = (turnId: string, sessionIndex: number, completed: boolean) => ({
      id: `row-${sessionIndex}`,
      sessionId,
      sessionIndex,
      receivedAt: new Date().toISOString(),
      type: "agent",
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
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.api[method] = async (...args) => {
    f.api[method] = original;
    started();
    await released;
    return original(...args);
  };
  return { waiting, release };
}

const cloudStep = (f: Fixture) => processQueue(f.store, ["cloud"], (row) => f.engine.action(row));

test("sleep wins over an in-flight transcript lookup and preserves the next request", () =>
  fixture(async (f) => {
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

test("sleep waits for a submitted message and reconciles a lost receipt after restart", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const post = f.api.sendMessage;
    f.api.sendMessage = async (input) => {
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
    assert.equal(
      f.mutations.some(([op]) => op === "sleepWorkspace"),
      false
    );
    call.release();
    await sending;
    f.restart();
    await f.work();
    assert.equal(f.store.row("sent")?.state, "done");
    assert.equal(f.store.get<any>("session:s1").sentMessageId, f.messages[1].id);
    assert.deepEqual(
      f.mutations.slice(-3).map(([op]) => op),
      ["sendMessage", "cancelSession", "sleepWorkspace"]
    );
    assert.ok(f.store.get(`sleeping:${ws}`));
  }));

for (const control of ["cancel", "sleep"] as const) {
  test(`a rejected ${control} leaves an active session nonterminal`, () =>
    fixture(async (f) => {
      const ws = await f.launch();
      f.status.set("s1", "working");
      f.api.cancelSession = async () => {
        throw new ConductorApiError("unavailable", 503, true);
      };
      f.engine.queue("control", { type: control, trackedId: ws });
      await cloudStep(f);
      assert.equal(f.store.get<any>("session:s1").terminal, false);
      assert.equal(f.store.get<any>("session:s1").stopped, false);
      assert.equal(f.store.get(`sleeping:${ws}`), undefined);
    }));
}

test("an idle session stays live after a refused sleep and settles after a lost sleep response", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.api.sleepWorkspace = async () => {
      throw new Error("connection lost");
    };
    f.engine.queue("sleep", { type: "sleep", trackedId: ws });
    await cloudStep(f);
    assert.equal(f.store.get<any>("session:s1").terminal, false);
    f.api.getWorkspaceStatus = async () => ({ workspaceId: "w1", status: "sleeping" });
    await f.work();
    assert.ok(f.store.get(`sleeping:${ws}`));
    assert.equal(f.store.get<any>("session:s1").terminal, true);
  }));

test("a retried cancellation never follows a newer submission in the same session", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.status.set("s1", "working");
    const status = f.api.getSessionStatus;
    f.api.getSessionStatus = async () => {
      throw new ConductorApiError("unavailable", 503, true);
    };
    f.engine.queue("cancel", { type: "cancel", trackedId: ws });
    await cloudStep(f);
    f.api.getSessionStatus = status;
    f.engine.queue("next", { type: "send", trackedId: ws, prompt: "newer" });
    await cloudStep(f);
    assert.equal(f.messages.length, 2);
    f.restart();
    await f.work();
    assert.equal(f.status.get("s1"), "working");
    assert.equal(
      f.mutations.some(([op]) => op === "cancelSession"),
      false
    );
  }));

test("a cancel confirmation binds the native turn when a session is reused outside Telegram", () =>
  fixture(async (f) => {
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
    assert.equal(
      f.mutations.some(([op]) => op === "cancelSession"),
      false
    );
  }));

for (const operation of ["stop", "external archive"]) {
  test(`a thread choice waiting on Conductor cannot survive ${operation} and restoration`, () =>
    fixture(async (f) => {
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
      assert.ok(!f.messages.some((m) => m.content.includes("obsolete")));
    }));
}

test("a completed launch invalidates sibling models and tuning buttons after restart", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const topic = { message_thread_id: f.topic(ws) };
    const card = `update:${await f.say("/new", topic)}:card`;
    await f.deliver();
    const sibling = f.button(f.job(card), /claude/);
    await f.press(card, f.button(f.job(card), /codex/));
    const change = f.button(f.latest((j) => j.statusOf === card).job, /Change model/);
    await f.say("new task", topic);
    f.restart();
    for (const stale of [sibling, change]) {
      await f.press(card, stale);
      assert.equal(f.toast(), "Already done.");
    }
    await f.say("follow-up", topic);
    assert.equal(f.mutations.filter(([op]) => op === "createSession").length, 1);
  }));

test("concurrent alternative model presses have a single winner, and a later picker supersedes it", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const thread = f.topic(ws);
    const card = `update:${await f.say("/new", { message_thread_id: thread })}:card`;
    await f.deliver();
    const data = [/claude/, /codex/].map((pattern) => f.button(f.job(card), pattern));
    const message = {
      message_id: JSON.parse(f.store.row(card)!.result!).message_id,
      chat: { id: Number(GROUP) },
      message_thread_id: thread,
    };
    f.store.ingest(
      data.map((button, i) => ({
        update_id: f.nextUpdate(),
        callback_query: { id: "sim-" + i, data: button, from: { id: OWNER }, message },
      }))
    );
    await f.work();
    assert.equal(f.store.get<any>(`wizard:${GROUP}:${thread}`).provider.agent, "claude");
    assert.ok(f.calls.some((c) => c.method === "answerCallbackQuery" && c.payload.text === "Already done."));
    const previous = f.button(f.latest((j) => j.statusOf === card).job, /Change model/);
    await f.say("/new", { message_thread_id: thread });
    await f.press(card, previous);
    assert.equal(f.toast(), "Already done.");
    assert.equal(f.commands.mission.wizardPending(GROUP, thread), false);
  }));

test("Never mind and a newer confirmation each invalidate the old Stop all button", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const card = `update:${await f.say("/status", { message_thread_id: f.topic(ws) })}:card`;
    await f.deliver();
    const stop = f.button(f.job(card), /^Stop all/);
    const open = async () => {
      await f.press(card, stop);
      await f.deliver();
      return f.latest((_, id) => id.endsWith(":confirm"));
    };
    const first = await open(),
      second = await open();
    await f.press(first.id, f.button(first.job, /^Stop all/));
    await f.press(second.id, f.button(second.job, /Never mind/));
    f.restart();
    await f.press(second.id, f.button(second.job, /^Stop all/));
    assert.equal(f.store.get(`stop:${ws}`), undefined);
    assert.ok(!f.mutations.some(([op]) => op === "cancelSession"));
  }));

test("canceling a guided launch redraws the original live controls immediately", () =>
  fixture(async (f) => {
    applyTelegramFeatures(f.store, {});
    const ws = await f.launch();
    const card = `control:${ws}`;
    f.commands.mission.tick();
    await f.deliver();
    await f.press(card, f.button(f.job(card), /New agent/));
    await f.deliver();
    const picker = f.latest((j) => j.statusOf === card).job;
    await f.press(card, f.button(picker, /^Cancel$/));
    assert.equal(f.store.get<any>(`control-card:${ws}`).view, "card");
    assert.ok(f.button(f.latest((j) => j.statusOf === card).job, /New agent/));
    await f.press(card, f.button(picker, /codex/));
    assert.equal(f.commands.mission.wizardPending(GROUP, f.topic(ws)), false);
  }));

test("busy activity windows retain completions and respect visible chats before applying limits", () =>
  fixture(async (f) => {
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

test("thread controls page through open and archived threads and reopen older ones", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    for (let i = 2; i <= 20; i++)
      f.sessions.push({ id: `s${i}`, name: `Agent ${i}`, model: "gpt-6.1-sol", archivedAt: i > 10 ? new Date().toISOString() : null });
    const card = `update:${await f.say("/status", { message_thread_id: f.topic(ws) })}:card`;
    await f.deliver();
    await f.press(card, f.button(f.job(card), /^Threads$/));
    const latest = () => f.latest((j) => j.statusOf === card).job;
    const press = async (label: RegExp) => {
      await f.deliver();
      await f.press(card, f.button(latest(), label));
    };
    await press(/Next/);
    assert.ok(f.button(latest(), /Agent 10/));
    await press(/Prev/);
    await press(/^Archived$/);
    await press(/Next/);
    await press(/Reopen.*Agent 20/);
    assert.ok(f.mutations.some(([op, id]) => op === "unarchiveSession" && id === "s20"));
  }));

test("a status outage cannot retarget cancel to an unpolled native turn", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.status.set("s1", "working");
    let turnId = "a";
    f.api.getSessionMessageTail = async () => [{ type: "agent", content: { turnId } }];
    const status = f.api.getSessionStatus;
    f.api.getSessionStatus = async () => {
      throw new ConductorApiError("outage", 503, true);
    };
    f.engine.queue("cancel", { type: "cancel", trackedId: ws });
    await cloudStep(f);
    assert.equal(JSON.parse(f.store.row("cancel")!.payload).cancelNativeId, "a");
    turnId = "b";
    f.api.getSessionStatus = status;
    f.restart();
    await f.work();
    assert.equal(f.status.get("s1"), "working");
    assert.equal(
      f.mutations.some(([op]) => op === "cancelSession"),
      false
    );
  }));

test("an app failure on the same page as Telegram completion never restarts the completed work", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.store.bind(ws, { ...f.store.binding(ws)!, synced: true });
    const state = f.store.get<any>("session:s1");
    for (const [turnId, event] of [
      [state.sentMessageId, { type: "turn.completed" }],
      ["external", { type: "turn.failed", error: { message: "usage limit exceeded" } }],
    ]) {
      f.messages.push({
        id: randomUUID(),
        sessionId: "s1",
        sessionIndex: f.messages.length,
        type: "agent",
        receivedAt: new Date().toISOString(),
        content: { turnId, rawPayload: { event } },
      });
    }
    f.api.getSessionStatus = async () => ({ workspaceId: "w1", sessionId: "s1", status: "error", errorMessage: "usage limit exceeded" });
    await poll(f, ws);
    assert.equal(f.store.get<any>("session:s1").observationId, "external");
    assert.deepEqual(f.store.db.prepare("SELECT kind FROM gateway_activity ORDER BY id").pluck().all(), ["started", "finished", "failed"]);
    assert.equal(f.store.db.prepare("SELECT count(*) FROM gateway_queue WHERE kind='cloud' AND state='pending'").pluck().get(), 0);
  }));

test("late thread creation cannot steal selection after sleep", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.store.set(`selected-thread:${ws}`, "s1");
    const create = pauseCall(f, "createSession");
    f.engine.queue("thread", { type: "thread", trackedId: ws, prompt: "obsolete" });
    const starting = cloudStep(f);
    await create.waiting;
    f.engine.queue("sleep", { type: "sleep", trackedId: ws });
    await cloudStep(f);
    create.release();
    await starting;
    assert.equal(f.store.binding(ws)?.sessionId, "s1");
    assert.equal(f.store.get(`selected-thread:${ws}`), "s1");
    assert.equal(f.messages.length, 1);
  }));

test("an older opening retry cannot replace a newer wizard", () =>
  fixture(async (f) => {
    const ctx = { chatId: GROUP, rowId: "old", via: "command" as const };
    const projects = f.api.listProjects;
    f.api.listProjects = async () => {
      throw new ConductorApiError("outage", 503, true);
    };
    await assert.rejects(f.commands.mission.run({ k: "new" }, ctx), /outage/);
    f.api.listProjects = projects;
    await f.say("/new p1");
    f.restart();
    await f.commands.mission.run({ k: "new" }, ctx);
    const card = "update:1:card";
    await f.deliver();
    await f.press(card, f.button(f.job(card), /codex/));
    assert.equal(f.commands.mission.wizardPending(GROUP), true);
  }));

test("a newer wizard supersedes a delayed project response", () =>
  fixture(async (f) => {
    const lookup = pauseCall(f, "listProjects");
    const old = f.commands.mission.run({ k: "new" }, { chatId: GROUP, rowId: "old", via: "command" });
    await lookup.waiting;
    await f.say("/new");
    lookup.release();
    await old;
    assert.equal(f.store.row("old:card"), undefined);
    assert.ok(f.store.row("update:1:card"));
  }));

test("an accepted cancel with a lost response settles before sending the next turn", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.status.set("s1", "working");
    const cancel = f.api.cancelSession;
    f.api.cancelSession = async (id) => {
      await cancel(id);
      throw new Error("lost response");
    };
    const paused = pauseCall(f, "cancelSession");
    f.engine.queue("cancel", { type: "cancel", trackedId: ws });
    const canceling = cloudStep(f);
    await paused.waiting;
    f.engine.queue("later", { type: "send", sessionId: "s1", trackedId: ws, prompt: "newer" });
    await cloudStep(f);
    assert.equal(f.messages.length, 1);
    paused.release();
    await canceling;
    assert.equal(f.store.get<any>("session:s1").terminal, true);
    assert.equal(f.store.row("cancel")?.state, "done");
    await f.work();
    assert.equal(f.messages.length, 2);
    assert.equal(f.store.get<any>("session:s1").terminal, false);
  }));

test("sleep suppresses pending media reservations but keeps the following message", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const action = { type: "send" as const, trackedId: ws, mediaPending: true };
    f.engine.queue("file:action", action);
    f.store.enqueue("media", GROUP, { action }, "file:media");
    f.engine.queue("sleep", { type: "sleep", trackedId: ws });
    f.engine.queue("after", { type: "send", trackedId: ws, prompt: "continue" });
    await f.work();
    assert.equal(f.store.row("file:media")?.state, "done");
    assert.equal(f.store.row("file:action")?.state, "done");
    assert.equal(f.messages.length, 2);
    assert.match(f.messages[1].content, /^continue/);
  }));

test("blocked uncertain submissions require reconciliation before sleep or cancel", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.engine.queue("unknown", { type: "send", trackedId: ws, sessionId: "s1" });
    f.store.set("send-attempted:unknown", true);
    f.store.retry("unknown", "receipt unknown", 0, true);
    for (const type of ["sleep", "cancel"] as const) {
      f.engine.queue(type, { type, trackedId: ws });
      await f.work();
      assert.equal(f.store.row(type)?.state, "blocked");
    }
    assert.ok(!f.mutations.some(([op]) => op === "cancelSession" || op === "sleepWorkspace"));
  }));

test("a queued agent cannot start after its provider is disabled", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    f.engine.queue("disabled", { type: "thread", trackedId: ws, provider: { agent: "cursor", model: "grok-4.7", effort: "high" } });
    const all = f.engine.providers;
    const filtered = all.filter((provider) => provider.agent !== "cursor");
    Object.defineProperty(f.engine, "providers", { value: filtered });
    await f.work();
    assert.equal(f.store.row("disabled")?.state, "blocked");
    assert.ok(!f.mutations.some(([op]) => op === "createSession"));
  }));

test("more than ten attachments use signed links for the complete turn", () =>
  fixture(async (f) => {
    const ws = await f.launch();
    const fileIds = Array.from({ length: 11 }, (_, i) => f.bridge.save(ws, `item-${i}.txt`, Buffer.from("file")));
    let allocations = 0;
    f.api.createAttachment = async () => {
      allocations++;
      throw new Error("unexpected upload");
    };
    f.engine.queue("many", { type: "send", trackedId: ws, fileIds });
    await f.work();
    assert.equal(allocations, 0);
    assert.equal(f.messages.length, 2);
    for (const id of fileIds) assert.ok(f.messages[1].content.includes(id));
  }));

test("command menu startup records the Telegram result, including refusal and opt-out", () =>
  fixture(async (f) => {
    for (const state of ["set", "refused", "off"]) {
      let attempts = 0;
      await registerCommandMenu(
        f.store,
        async (method) => {
          attempts++;
          assert.equal(method, "setMyCommands");
          if (state === "refused") throw new Error("unavailable");
        },
        { TELEGRAM_COMMAND_MENU: state === "off" ? "off" : "on" }
      );
      assert.equal(f.store.get<any>("command-menu").state, state);
      assert.equal(attempts, state === "off" ? 0 : 1);
    }
  }));

test("a superseded private widget cannot arm a new task in General or another topic", () =>
  fixture(
    async (f) => {
      applyTelegramFeatures(f.store, {});
      const card = `update:${await f.say("/home", { message_thread_id: 22 })}:home`;
      await f.deliver();
      await f.say("/home", { message_thread_id: 23 });
      await f.deliver();
      const update_id = f.nextUpdate();
      f.store.ingest([
        {
          update_id,
          widget_query: {
            id: "obsolete",
            from: { id: OWNER },
            chat: { id: OWNER },
            message_id: JSON.parse(f.store.row(card)!.result!).message_id,
            data: "n",
          },
        },
      ]);
      await f.work();
      assert.equal(f.store.row(`update:${update_id}:open`), undefined);
      assert.match(f.calls.find((c) => c.method === "answerWidgetQuery")?.payload.data, /out of date/);
    },
    { chat: String(OWNER), owner: undefined }
  ));

test("a guided launch passes the chosen effort and fast mode to exactly one creation", () =>
  fixture(async (f) => {
    f.store.set("model-catalog", {
      source: "conductor",
      at: Date.now(),
      favorites: [],
      agents: [{ agent: "claude", models: ["fable-5-2"], efforts: ["high", "max"], fastModeModels: ["fable-5-2"] }],
    });
    const card = `update:${await f.say("/new p1")}:card`;
    await f.deliver();
    await f.press(card, f.button(f.job(card), /fable/));
    const current = () => f.latest((j) => j.statusOf === card).job;
    await f.press(card, f.button(current(), /Effort/));
    const oldEffort = f.button(current(), /high/);
    await f.press(card, f.button(current(), /max/));
    await f.press(card, f.button(current(), /Fast mode/));
    await f.say("Run selected");
    const created = f.mutations.find(([name]) => name === "createWorkspace")![1] as any;
    assert.equal(created.effort, "max");
    assert.equal(created.fastMode, true);
    await f.press(card, oldEffort);
    assert.equal(f.commands.mission.wizardPending(GROUP), false);
    assert.equal(f.engine.models.primary.effort, "high");
  }));
