import test from "node:test";
import assert from "node:assert/strict";
import { getDb, closeDb } from "../src/store/db.js";
import { createWorkspace, getWorkspace, updateWorkspaceConductorBinding, updateWorkspaceStatus,
  enqueuePendingCloudMessage, getPendingCloudMessages, persistPendingCloudLaunch,
  getPendingCloudLaunch, upsertThreadCursor, getThreadCursor } from "../src/store/queries.js";
import { GatewayStore, type CloudBinding } from "../src/cloud/store.js";
import { CloudEngine } from "../src/cloud/engine.js";
import type { FileBridge } from "../src/cloud/bridge.js";
import { CloudRouter } from "../src/cloud/router.js";
import { CloudCommands } from "../src/cloud/commands.js";
import { CloudGitHub, GitHubError } from "../src/cloud/catalog.js";
import { restoreLegacyOperations } from "../src/cloud/legacy.js";
import { processQueue } from "../src/cloud/telegram.js";
import { ConductorApiError, type ConductorApiClient } from "../src/integrations/conductor-api.js";

async function fixture(run: (f: ReturnType<typeof makeFixture>) => Promise<void>) {
  closeDb();
  const f = makeFixture();
  try { await run(f); } finally { closeDb(); }
}

function makeFixture() {
  const store = new GatewayStore(getDb(":memory:"));
  const ws = createWorkspace({name: "Task", prompt: "Original task", repoPath: "conductor-project:p1", telegramChatId: "42"});
  const binding: CloudBinding = {workspaceId: "w1", projectId: "p1", repoUrl: "https://github.com/org/repo", repoSlug: "org/repo",
    branch: null, prUrl: null, sessionId: "s1", agent: "claude", model: "model", effort: "high", stopped: false};
  store.bind(ws.id, binding);
  updateWorkspaceConductorBinding(ws.id, {workspaceId: "w1", sessionId: "s1", backendKind: "cloud-api"});
  updateWorkspaceStatus(ws.id, "running");
  const messages: any[] = [];
  const sends: any[] = [];
  const api = {
    listProjects: async () => [{id: "p1", name: "conductor-telegram", gitRemote: binding.repoUrl}],
    listProjectWorkspaces: async (): Promise<any[]> => [],
    createWorkspace: async (_input: any): Promise<any> => ({workspaceId: "router-workspace", sessionId: "router-session"}),
    createSession: async (_input: any): Promise<any> => ({id: "new-router-session"}),
    getWorkspaceStatus: async () => ({workspaceId: "w1", status: "ready"}),
    getSessionStatus: async (id: string) => ({workspaceId: "w1", sessionId: id, status: "idle"}),
    listWorkspaceSessions: async () => [{id: "s1", name: "Task"}],
    getMessage: async (id: string) => {
      const message = messages.find(m => m.id === id);
      if (!message) throw new ConductorApiError("Not found", 404);
      return message;
    },
    sendMessage: async (input: any) => {
      sends.push(input);
      messages.push({id: input.messageId, sessionId: input.sessionId, type: "user", content: input.message, sessionIndex: messages.length, receivedAt: new Date().toISOString()});
      return {messageId: input.messageId, state: "sent"};
    },
    listSessionMessages: async (_input: any): Promise<any[]> => messages.filter(m => m.type === "assistant"),
  };
  const bridge = {refreshQueuedLinks: () => {}} as unknown as FileBridge;
  const engine = new CloudEngine(store, api as unknown as ConductorApiClient, bridge, new CloudGitHub("unused"));
  store.set("router-binding", {workspaceId: "router-workspace", sessionId: "router-session"});
  const router = new CloudRouter(engine, "p1");
  const routeRow = () => {
    store.enqueue("route", "router", {text: "Keep\n  the original request", chatId: "42"}, "route-job");
    return store.row("route-job")!;
  };
  return {store, ws, binding, engine, api, messages, sends, router, routeRow};
}

test("cloud group commands ignore other bot mentions before routing or answering questions", () => fixture(async f => {
  f.store.set("telegram-bot-username", "GatewayBot");
  const commands = new CloudCommands(f.store, f.engine, async () => ({}), "-42", "9");
  for (const [index, text] of ["/run@OtherBot p1 do work", "/ping@OtherBot", "/answer@OtherBot 1 yes"].entries()) {
    const id = index + 100;
    f.store.ingest([{update_id: id, message: {message_id: id, chat: {id: -42}, from: {id: 9}, message_thread_id: 7, text}}]);
    await processQueue(f.store, ["update", "health-update"], row => commands.handle(row));
  }
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind NOT IN ('update','health-update')").get() as any).n, 0);
}));

test("cloud commands accept their own mention case-insensitively and preserve arguments", () => fixture(async f => {
  f.store.set("telegram-bot-username", "GatewayBot");
  const commands = new CloudCommands(f.store, f.engine, async () => ({}), "-42", "9");
  f.store.ingest([{update_id: 100, message: {message_id: 100, chat: {id: -42}, from: {id: 9}, message_thread_id: 7,
    text: "/run@gAtEwAyBoT p1 Keep the exact task"}}]);
  await processQueue(f.store, ["update"], row => commands.handle(row));
  const action = JSON.parse(f.store.row("update:100:action")!.payload);
  assert.equal(action.projectId, "p1");
  assert.equal(action.prompt, "Keep the exact task");
  assert.equal(JSON.parse(f.store.row("update:100:reply:0")!.payload).payload.message_thread_id, 7);
}));

test("cloud addressed commands fail closed until bot identity is available", () => fixture(async f => {
  const commands = new CloudCommands(f.store, f.engine, async () => ({}), "42", "9");
  f.store.ingest([{update_id: 100, message: {message_id: 100, chat: {id: 42}, from: {id: 9}, text: "/run@UnknownBot p1 work"}}]);
  await processQueue(f.store, ["update"], row => commands.handle(row));
  assert.equal(f.store.row("update:100:action"), undefined);
}));

test("native routing preserves the request and requires owner confirmation, with duplicate callbacks deduplicated", () => fixture(async f => {
  const row = f.routeRow();
  await f.router.route(row);
  f.messages.push({type: "assistant", content: JSON.stringify({action: "existing", workspaceId: f.ws.id, prompt: "Model rewrote the request"})});
  await f.router.route(row);
  const confirmation = f.store.row("route-job:confirm:0");
  assert.ok(confirmation, "a valid raw JSON assistant reply must produce a confirmation");
  const key = JSON.parse(confirmation.payload).payload.reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind='cloud'").get() as any).n, 0);
  const commands = new CloudCommands(f.store, f.engine, async () => ({}), "42", "9");
  for (const [id, user] of [[1, 10], [2, 9], [3, 9]]) {
    f.store.ingest([{update_id: id, callback_query: {id: `cb-${id}`, data: key, from: {id: user}, message: {chat: {id: 42}}}}]);
    await processQueue(f.store, ["update"], r => commands.handle(r));
    if (user === 10) assert.equal(f.store.row(`${key}:confirmed:action`), undefined);
  }
  const actions = f.store.db.prepare("SELECT payload FROM gateway_queue WHERE kind='cloud'").all() as any[];
  assert.equal(actions.length, 1);
  assert.equal(JSON.parse(actions[0].payload).prompt, "Keep\n  the original request");
  assert.equal(JSON.parse(actions[0].payload).statusId, "update:2:reply:0", "the confirming tap's acknowledgement is the turn's status card");
  assert.equal(f.sends.length, 1, "only the classifier prompt was sent");
}));

// Extended by /ship coverage audit with the answer that names a project and nothing else.
// Value: protects=an answer naming a project and nothing else, as the classifier is now asked to give it, proposes new work with the owner's own words;
//   fails_when=the new-work choice goes back to requiring a prompt, or any field the classifier is no longer asked for;
//   why_new=every new-work answer in the suite still carries a prompt, so only the workspace choice is read without one; seam=none
test("a routed new task's workspace is named by its first line, and the task is kept whole", () => fixture(async f => {
  const text = "Migrate the billing webhooks to the new event bus\nKeep the old endpoint alive until Friday.";
  f.store.enqueue("route", "router", {text, chatId: "42"}, "route-new");
  const row = f.store.row("route-new")!;
  await f.router.route(row);
  f.messages.push({type: "assistant", content: JSON.stringify({action: "new", projectId: "p1", prompt: "Migrate the billing webhooks"})});
  await f.router.route(row);
  const key = JSON.parse(f.store.row("route-new:confirm:0")!.payload).payload.reply_markup.inline_keyboard[0][0].callback_data;
  const proposed = f.store.get<{action: {trackedId: string; prompt: string}}>(key)!;
  assert.equal(getWorkspace(proposed.action.trackedId)?.name, "Migrate the billing webhooks to the new event bus");
  assert.equal(getWorkspace(proposed.action.trackedId)?.prompt, text);
  assert.equal(proposed.action.prompt, text);
  // The classifier is asked for the project alone. Its answer carries no task, and the owner's is still the one proposed.
  f.store.enqueue("route", "router", {text, chatId: "42"}, "route-new-bare");
  const bare = f.store.row("route-new-bare")!;
  await f.router.route(bare);
  f.messages.push({type: "assistant", content: "```json\n{\"action\":\"new\",\"projectId\":\"p1\"}\n```\n"});
  await f.router.route(bare);
  const offer = JSON.parse(f.store.row("route-new-bare:confirm:0")!.payload).payload;
  assert.equal(offer.text, `Start this task in conductor-telegram?\n\n${text}`);
  const offered = f.store.get<{action: {type: string; projectId: string; prompt: string}}>(offer.reply_markup.inline_keyboard[0][0].callback_data)!;
  assert.deepEqual([offered.action.type, offered.action.projectId, offered.action.prompt], ["launch", "p1", text]);
}));

test("the classifier and the confirmation name a workspace without its status tag", () => fixture(async f => {
  // A stopped record sync no longer revisits can still hold a flag from an earlier release.
  f.store.db.prepare("UPDATE workspaces SET name=? WHERE id=?").run("[!] [events] Source recovery", f.ws.id);
  const row = f.routeRow();
  await f.router.route(row);
  assert.doesNotMatch(f.sends[0].message, /\[!\]/);
  assert.match(f.sends[0].message, /"name":"\[events\] Source recovery"/);
  f.messages.push({type: "assistant", content: JSON.stringify({action: "existing", workspaceId: f.ws.id, prompt: "Keep the request"})});
  await f.router.route(row);
  assert.match(JSON.parse(f.store.row("route-job:confirm:0")!.payload).payload.text, /^Send this to \[events\] Source recovery\?/);
}));

test("a message the classifier cannot place is declined: nothing is proposed, and the owner is told how to place it", () => fixture(async f => {
  f.store.enqueue("route", "router", {text: "Continue", chatId: "42", threadId: 9}, "route-unclear");
  const row = f.store.row("route-unclear")!;
  await f.router.route(row);
  const prompt: string = f.sends[0].message;
  assert.match(prompt, /Answer with one fenced json block/, "so Conductor shows the answer as written");
  assert.match(prompt, /\{"action":"unclear"\} when choosing either would be a guess/);
  assert.match(prompt, /Never choose by a workspace's place in the list or by a mark in its name/);
  assert.match(prompt, /\{"action":"new","projectId":"\.\.\."\}.+\{"action":"existing","workspaceId":"\.\.\."\}/, "the answer is a choice of ID, not an echo of the request");
  f.messages.push({type: "assistant", content: "```json\n{\"action\":\"unclear\"}\n```\n"});
  await f.router.route(row);
  const notice = JSON.parse(f.store.row("route-unclear:unclear:0")!.payload).payload;
  // The message is quoted, as a proposal quotes it: for a voice note this is the only place its transcript is shown.
  assert.equal(notice.text, "I can't tell which project or workspace this is for, so nothing was sent. Use /run &lt;project&gt; &lt;task&gt; or reply in a workspace topic.\n\nContinue");
  assert.equal(notice.message_thread_id, 9, "said where the owner wrote");
  assert.equal(f.store.row("route-unclear:confirm:0"), undefined);
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_state WHERE key LIKE 'route:%'").get() as any).n, 0, "no target is offered for confirmation");
  // Reading the same answer again after a restart says nothing twice.
  await f.router.route(row);
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind='telegram'").get() as any).n, 1);
}));

test("the classifier's answer is read from a fenced block however it is spaced, and as bare JSON", () => fixture(async f => {
  const answer = JSON.stringify({action: "existing", workspaceId: f.ws.id});
  for (const [i, reply] of [`\`\`\`json\n${answer}\n\`\`\`\n`, `\`\`\`JSON\n${answer}\n\`\`\``, `\`\`\`\n${answer}\n\`\`\`  `, `  ${answer}\n`].entries()) {
    f.store.enqueue("route", "router", {text: "Send this on", chatId: "42"}, `route-fenced-${i}`);
    const row = f.store.row(`route-fenced-${i}`)!;
    await f.router.route(row);
    f.messages.push({type: "assistant", content: reply});
    await f.router.route(row);
    assert.ok(f.store.row(`route-fenced-${i}:confirm:0`), JSON.stringify(reply));
  }
}));

test("a classifier answer padded with a long run of whitespace is read without rescanning it", () => fixture(async f => {
  const row = f.routeRow(); await f.router.route(row);
  // Still one of the three choices, so it is accepted. The answer is untrusted: its length must not stall the gateway.
  const padded = JSON.stringify({action: "existing", workspaceId: f.ws.id}).replace(",", "," + " ".repeat(200_000));
  f.messages.push({type: "assistant", content: ["```json", padded, "```"].join("\n")});
  const started = performance.now();
  await f.router.route(row);
  assert.ok(performance.now() - started < 1_000, "the fences are cut off the ends, not searched for");
  assert.ok(f.store.row("route-job:confirm:0"), "and the answer is still read");
}));

test("native router rejects unknown project IDs and workspaces from another chat", () => fixture(async f => {
  const foreign = createWorkspace({name: "Other chat", prompt: "private", repoPath: "x", telegramChatId: "99"});
  f.store.bind(foreign.id, f.binding);
  const row = f.routeRow(); await f.router.route(row);
  for (const result of [{action: "new", projectId: "invented", prompt: "work"}, {action: "existing", workspaceId: foreign.id, prompt: "work"}]) {
    f.messages.push({type: "assistant", content: JSON.stringify(result)});
    await assert.rejects(f.router.route(row), /unknown project|outside this chat/);
  }
  assert.equal(f.store.row("route-job:confirm:0"), undefined);
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind='cloud'").get() as any).n, 0);
}));

// Generated by /ship coverage audit
// Value: protects=an answer that is none of the router's three choices is refused at once, with the two ways to place the message, and proposes nothing;
//   fails_when=the parse failure is swallowed or made retryable, or a looser schema or fence strip lets a non-choice through as a target;
//   why_new=the suite's refused answers are well-formed choices naming bad IDs, so nothing reaches the catch around the answer's parse; seam=none
test("an answer that is none of the classifier's three choices is refused at once, with the two ways to place the message", () => fixture(async f => {
  const row = f.routeRow(); await f.router.route(row);
  const answers = [
    "This reads like a follow-up to the Task workspace.",
    JSON.stringify({action: "guess", workspaceId: f.ws.id}),
    JSON.stringify({action: "existing"}),
    JSON.stringify({action: "new"}),
  ];
  for (const answer of answers) {
    f.messages.push({type: "assistant", content: answer});
    // A terminal error blocks the row on this attempt, and its text is what the owner reads.
    await assert.rejects(f.router.route(row), {name: "TerminalError",
      message: /did not return a usable target\. Use \/run <project> <task> or reply in a workspace topic\.$/}, answer);
  }
  assert.equal(f.store.row("route-job:confirm:0"), undefined);
  assert.equal(f.store.row("route-job:unclear:0"), undefined, "an unreadable answer is a failure, not the router declining");
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_state WHERE key LIKE 'route:%'").get() as any).n, 0, "no target is offered for confirmation");
}));

test("native router reconciles a lost send receipt using the same message ID and exact bytes", () => fixture(async f => {
  const send = f.api.sendMessage;
  f.api.sendMessage = async input => {await send(input); throw new Error("lost response");};
  const row = f.routeRow();
  await assert.rejects(f.router.route(row), /lost response/);
  await f.router.route(row);
  assert.equal(f.sends.length, 1);
  assert.ok(f.store.get("router-sent:route-job"));
  assert.equal(f.store.row("route-job:confirm:0"), undefined);
}));

test("native routing uses the transcript row ID when submission IDs differ", () => fixture(async f => {
  f.api.sendMessage = async input => {
    f.sends.push(input);
    f.messages.push({id: "transcript-command", sessionId: input.sessionId, type: "userMessage", sessionIndex: 1,
      content: {id: input.messageId, message: input.message, turnId: input.messageId}, receivedAt: new Date().toISOString()});
    return {messageId: input.messageId, state: "sent"};
  };
  f.api.listSessionMessages = async input => {
    if (input.after && input.after !== "transcript-command") throw new ConductorApiError("Cursor message not found in this session", 404);
    return input.after ? f.messages.slice(1) : f.messages;
  };
  const row = f.routeRow();
  await f.router.route(row);
  f.messages.push({id: "native-answer", sessionId: "router-session", type: "agent", sessionIndex: 2,
    content: {rawPayload: {type: "assistant", message: {role: "assistant", content: [{type: "text",
      text: JSON.stringify({action: "existing", workspaceId: f.ws.id, prompt: "Keep the request"})}]}}}});
  // A restart may reconcile a completed reply long after the polling timeout.
  f.store.set("router-sent:route-job", {at: Date.now() - 180_000});
  await new CloudRouter(f.engine, "p1").route(row);
  assert.ok(f.store.row("route-job:confirm:0"));
  assert.equal(f.sends.length, 1);
}));

test("native router never recreates an uncertain workspace after a restart", () => fixture(async f => {
  f.store.db.prepare("DELETE FROM gateway_state WHERE key='router-binding'").run();
  let attempts = 0;
  f.api.createWorkspace = async () => {attempts++; throw new Error("lost creation response");};
  const row = f.routeRow();
  await assert.rejects(f.router.route(row), /lost creation response/);
  await assert.rejects(new CloudRouter(f.engine, "p1").route(row), /receipt uncertain/);
  assert.equal(attempts, 1);
}));

test("a lost router create response is reconciled after another tool tagged the router's name", () => fixture(async f => {
  f.store.db.prepare("DELETE FROM gateway_state WHERE key='router-binding'").run();
  f.store.set("conductor-user-id", "owner");
  let attempts = 0;
  f.api.createWorkspace = async () => {attempts++; throw new Error("lost creation response");};
  const row = f.routeRow();
  await assert.rejects(f.router.route(row), /lost creation response/);
  f.api.listProjectWorkspaces = async () => [{id: "router-workspace", name: "[telegram] telegram-routing-unconfigured", creatorId: "owner", deepLink: "x"}];
  f.api.listWorkspaceSessions = async () => [{id: "router-session", name: "Telegram Message Classification"}];
  await new CloudRouter(f.engine, "p1").route(row);
  assert.equal(attempts, 1, "never created twice");
  assert.deepEqual(f.store.get("router-binding"), {workspaceId: "router-workspace", sessionId: "router-session"});
}));

test("legacy message adoption preserves native identity and exact bytes across repeated restoration", () => fixture(async f => {
  enqueuePendingCloudMessage(f.ws.id, {requestId: "legacy-request", sessionId: "s1", messageId: "legacy-native-message",
    prompt: "Original\n  pending bytes", createdAt: new Date().toISOString()});
  restoreLegacyOperations(f.engine); restoreLegacyOperations(f.engine);
  await processQueue(f.store, ["cloud"], r => f.engine.action(r));
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0], {sessionId: "s1", messageId: "legacy-native-message", message: "Original\n  pending bytes"});
  assert.equal(getPendingCloudMessages(f.ws.id).length, 0);
  assert.equal(f.store.row(`legacy-message:${f.ws.id}:legacy-request`)?.state, "done");
  const receipt = JSON.parse(f.store.row(`legacy-message:${f.ws.id}:legacy-request:sent:0`)!.payload);
  assert.equal(receipt.method, "sendMessage"); assert.equal(receipt.payload.disable_notification, true, "an adopted message has no card, so its receipt is a silent message");
}));

test("unresolved legacy creation is retained and fences new task replay", () => fixture(async f => {
  assert.equal(persistPendingCloudLaunch(f.ws.id, {workspaceId: "uncertain-workspace", sessionId: "uncertain-session",
    prompt: "Do not duplicate", messageId: "uncertain-message", phase: "provisioned"}), true);
  restoreLegacyOperations(f.engine);
  assert.equal(f.store.get(`stop:${f.ws.id}`), true);
  assert.ok(getPendingCloudLaunch(f.ws.id));
  f.engine.queue("later-send", {type: "send", trackedId: f.ws.id, prompt: "Must wait"});
  await processQueue(f.store, ["cloud"], r => f.engine.action(r));
  assert.equal(f.sends.length, 0);
  assert.equal(f.store.row("later-send")?.state, "done");
}));

test("invalid transcript cursor reanchors through older pages without replaying already forwarded messages", () => fixture(async f => {
  upsertThreadCursor({workspaceId: f.ws.id, sessionId: "s1", backendKind: "cloud-api", lastForwardedRowid: 150, lastMessageId: "stale-message"});
  f.store.set("session:s1", {trackedId: f.ws.id, agent: "claude", model: "model", effort: "high", role: "task"});
  const calls: any[] = [];
  f.api.listSessionMessages = async input => {
    calls.push(input);
    if (input.after) throw new ConductorApiError("Cursor expired", 404);
    const count = input.offset === 0 ? 100 : 55;
    return Array.from({length: count}, (_, i) => ({id: `m${input.offset + i}`, sessionId: "s1", type: "assistant",
      content: `Reply ${input.offset + i}`, sessionIndex: input.offset + i, receivedAt: new Date().toISOString()}));
  };
  await f.engine.pollWorkspace(f.ws.id, f.binding);
  assert.equal(getThreadCursor(f.ws.id, "s1")?.lastForwardedRowid, 150);
  assert.equal(f.store.get("reanchor:s1"), 100);
  f.store.set(`poll-after:${f.ws.id}`, 0);
  await f.engine.pollWorkspace(f.ws.id, f.binding);
  assert.deepEqual(calls.map(c => c.offset), [undefined, 0, 100]);
  assert.equal(getThreadCursor(f.ws.id, "s1")?.lastMessageId, "m154");
  assert.equal(f.store.get("reanchor:s1"), undefined);
  assert.deepEqual((f.store.db.prepare("SELECT id FROM gateway_queue WHERE id LIKE 'transcript:%' ORDER BY id").all() as any[]).map(r => r.id),
    [151, 152, 153, 154].map(i => `transcript:s1:m${i}:0`));
}));

test("GitHub PR inspection validates repository and commit identities and surfaces HTTP failure", async () => {
  let calls = 0; let status = 200;
  let payload: any = {html_url: "https://github.com/org/repo/pull/1", number: 1, head: {sha: "a".repeat(40), ref: "feature"}, base: {sha: "b".repeat(40)}, state: "open"};
  const github = new CloudGitHub("test-token", (async (url: any, options: any) => {
    calls++; assert.equal(url, "https://api.github.com/repos/org/repo/pulls/1");
    assert.equal(options.headers.Authorization, "Bearer test-token"); assert.equal(options.redirect, "error");
    return new Response(JSON.stringify(payload), {status});
  }) as typeof fetch);
  await assert.rejects(github.pr("org/repo", "https://github.com/other/repo/pull/1"), /another repository/);
  assert.equal(calls, 0);
  assert.equal((await github.pr("org/repo", payload.html_url)).head, "a".repeat(40));
  payload = {...payload, head: {...payload.head, sha: "not-a-commit"}};
  await assert.rejects(github.pr("org/repo", payload.html_url), /invalid PR commit identities/);
  status = 503;
  await assert.rejects(github.pr("org/repo", payload.html_url), /503/);
});

test("GitHub access probes pull requests and treats rate limits as unknown", async () => {
  const replies: Array<{url: string; status: number; headers?: Record<string, string>}> = [];
  const github = new CloudGitHub("test-token", (async (url: any) => {
    const next = replies.shift()!;
    assert.equal(String(url), next.url);
    return new Response("[]", {status: next.status, headers: next.headers});
  }) as typeof fetch);
  replies.push({url: "https://api.github.com/repos/org/repo/pulls?state=open&per_page=1", status: 200});
  assert.deepEqual(await github.access("org/repo"), {readable: true, status: 200});
  replies.push({url: "https://api.github.com/repos/org/private/pulls?state=open&per_page=1", status: 404});
  assert.deepEqual(await github.access("org/private"), {readable: false, status: 404});
  replies.push({url: "https://api.github.com/repos/org/limited/pulls?state=open&per_page=1", status: 403, headers: {"x-ratelimit-remaining": "0"}});
  await assert.rejects(github.access("org/limited"), error => error instanceof GitHubError && error.rateLimited);
});

test("an archived router workspace is replaced in the same pass", () => fixture(async f => {
  f.api.getWorkspaceStatus = async () => {
    const id = f.store.get<{workspaceId: string}>("router-binding")?.workspaceId;
    return {workspaceId: id ?? "router-workspace", status: id === "router-workspace" ? "archived" : "ready"};
  };
  let created = 0;
  f.api.createWorkspace = async () => {
    created++;
    return {workspaceId: "router-workspace-2", sessionId: "router-session-2"};
  };
  const row = f.routeRow();
  await f.router.route(row);
  assert.equal(created, 1);
  assert.equal(f.store.get<{workspaceId: string}>("router-binding")?.workspaceId, "router-workspace-2");
  assert.ok(f.store.get("router-retired:router-workspace"));
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].sessionId, "router-session-2");
}));

test("a second router death within ten minutes stops", () => fixture(async f => {
  f.store.set("router-healed-at", Date.now());
  f.api.getWorkspaceStatus = async () => ({workspaceId: "router-workspace", status: "deleted", errorMessage: "quota exceeded"});
  await assert.rejects(f.router.route(f.routeRow()), /gone \(quota exceeded\).+\/run/);
  assert.equal(f.sends.length, 0);
}));

test("router session recovery works again after a previously recovered session disappears", () => fixture(async f => {
  const missing = new Set(["router-session"]);
  f.api.getSessionStatus = async id => {
    if (missing.has(id)) throw new ConductorApiError("Session gone", 404);
    return {workspaceId: "router-workspace", sessionId: id, status: "idle"};
  };
  f.api.listWorkspaceSessions = async () => [];
  let creates = 0;
  f.api.createSession = async () => ({id: `recovered-${++creates}`});
  await f.router.route(f.routeRow());
  assert.equal(f.store.get("router-session-attempted"), undefined);
  missing.add("recovered-1");
  f.store.enqueue("route", "router", {text: "New request", chatId: "42"}, "second-route");
  await new CloudRouter(f.engine, "p1").route(f.store.row("second-route")!);
  assert.equal(creates, 2);
  assert.deepEqual(f.sends.map(s => s.sessionId), ["recovered-1", "recovered-2"]);
}));

test("router session recovery fences a lost receipt until a unique live session can be adopted", () => fixture(async f => {
  f.api.getSessionStatus = async id => {
    if (id === "router-session") throw new ConductorApiError("Session gone", 404);
    return {workspaceId: "router-workspace", sessionId: id, status: "idle"};
  };
  f.api.listWorkspaceSessions = async () => [];
  let creates = 0;
  f.api.createSession = async () => { creates++; throw new Error("lost response"); };
  const row = f.routeRow();
  await assert.rejects(f.router.route(row), /lost response/);
  await assert.rejects(new CloudRouter(f.engine, "p1").route(row), /receipt uncertain/);
  assert.equal(creates, 1);
  f.api.listWorkspaceSessions = async () => [{id: "recovered", name: "routing"}];
  await new CloudRouter(f.engine, "p1").route(row);
  assert.equal(creates, 1);
  assert.equal(f.store.get("router-session-attempted"), undefined);
  assert.equal(f.sends[0].sessionId, "recovered");
}));

for (const creation of ["workspace", "session"] as const) test(`router ${creation} creation retries after a rate limit`, () => fixture(async f => {
  let creates = 0;
  if (creation === "workspace") {
    f.store.clear("router-binding");
    f.api.createWorkspace = async () => {
      if (++creates === 1) throw new ConductorApiError("Rate limited", 429);
      return {workspaceId: "router-workspace", sessionId: "recovered"};
    };
  } else {
    f.api.getSessionStatus = async id => {
      if (id === "router-session") throw new ConductorApiError("Session gone", 404);
      return {workspaceId: "router-workspace", sessionId: id, status: "idle"};
    };
    f.api.listWorkspaceSessions = async () => [];
    f.api.createSession = async () => {
      if (++creates === 1) throw new ConductorApiError("Rate limited", 429);
      return {id: "recovered"};
    };
  }
  const row = f.routeRow();
  await assert.rejects(f.router.route(row), error => error instanceof ConductorApiError && error.status === 429);
  await new CloudRouter(f.engine, "p1").route(row);
  assert.equal(creates, 2);
  assert.equal(f.sends[0].sessionId, "recovered");
}));

test("a Conductor rejection clears the router send fence and an uncertain failure keeps it", () => fixture(async f => {
  f.api.sendMessage = async () => { throw new ConductorApiError("bad request", 400); };
  const rejected = f.routeRow();
  await assert.rejects(f.router.route(rejected), /refused this message: bad request/);
  assert.equal(f.store.get("router-send-attempted:route-job"), false);
  f.store.enqueue("route", "router", {text: "Keep\n  the original request", chatId: "42"}, "route-uncertain");
  f.api.sendMessage = async () => { throw new Error("network down"); };
  await assert.rejects(f.router.route(f.store.row("route-uncertain")!), /network down/);
  assert.equal(f.store.get("router-send-attempted:route-uncertain"), true);
  await assert.rejects(f.router.route(f.store.row("route-uncertain")!), /receipt is uncertain.+network down/);
  assert.equal(f.sends.length, 0);
}));

test("the router's decline names the files it did not keep", () => fixture(async f => {
  f.router.manage = async () => true;
  f.store.enqueue("route", "router", {text: "these two", chatId: "42", media: {files: [{fileId: "a", fileName: "a.pdf"}, {fileId: "b", fileName: "b.pdf"}]}}, "route-files");
  const row = f.store.row("route-files")!;
  await f.router.route(row);
  assert.doesNotMatch(f.sends[0].message, /"manage"/, "files are work, so a message with them is never offered as a request");
  f.messages.push({type: "assistant", content: "{\"action\":\"unclear\"}"});
  await f.router.route(row);
  assert.match(JSON.parse(f.store.row("route-files:unclear:0")!.payload).payload.text,
    /so nothing was sent\. The 2 attached files were not kept: send them again with a target\. Use \/run/);
  f.store.enqueue("route", "router", {text: "one", chatId: "42", media: {fileId: "legacy", fileName: "legacy.pdf"}}, "route-legacy-file");
  const legacy = f.store.row("route-legacy-file")!;
  await f.router.route(legacy);
  f.messages.push({type: "assistant", content: "{\"action\":\"unclear\"}"});
  await f.router.route(legacy);
  assert.match(JSON.parse(f.store.row("route-legacy-file:unclear:0")!.payload).payload.text,
    /The attached file was not kept: send it again with a target/);
}));

test("a routed message about the owner's work is answered by Mission Control, never proposed as a task", () => fixture(async f => {
  const handled: Array<[unknown, string | undefined]> = [];
  f.router.manage = async (intent, ctx) => { handled.push([intent, ctx.target?.id]); return true; };
  f.store.enqueue("route", "router", {text: "which of my agents are still busy?", chatId: "42", statusId: "status-card"}, "route-manage");
  const row = f.store.row("route-manage")!;
  await f.router.route(row);
  assert.match(f.sends[0].message, /\{"action":"manage","request":"\.\.\."\}/, "the classifier may say the message is about the owner's work");
  f.messages.push({type: "assistant", content: "```json\n{\"action\":\"manage\",\"request\":\"running\"}\n```\n"});
  await f.router.route(row);
  assert.deepEqual(handled, [[{kind: "home", filter: "r"}, undefined]]);
  assert.equal(f.store.row("route-manage:confirm:0"), undefined, "nothing is proposed as work");
  assert.equal(JSON.parse(f.store.row("route-manage:managed")!.payload).payload.text, "Understood as a request about your work. Nothing was sent to an agent.");
  assert.equal((f.store.db.prepare("SELECT count(*) AS n FROM gateway_queue WHERE kind='cloud'").get() as any).n, 0);
}));

test("a routed request about one workspace names one this chat follows, or is declined", () => fixture(async f => {
  const handled: Array<[unknown, string | undefined]> = [];
  f.router.manage = async (intent, ctx) => { handled.push([intent, ctx.target?.id]); return true; };
  for (const [id, answer] of [["route-scoped", {action: "manage", request: "stop", workspaceId: f.ws.id}],
    ["route-stranger", {action: "manage", request: "preview", workspaceId: "someone-elses"}],
    ["route-unnamed", {action: "manage", request: "cancel"}]] as const) {
    f.store.enqueue("route", "router", {text: "stop the login work", chatId: "42"}, id);
    const row = f.store.row(id)!;
    await f.router.route(row);
    f.messages.push({type: "assistant", content: JSON.stringify(answer)});
    await f.router.route(row);
    f.messages.length = 0;
    f.sends.length = 0;
  }
  assert.deepEqual(handled, [[{kind: "stop"}, f.ws.id]], "only the request naming a followed workspace reaches Mission Control");
  for (const id of ["route-stranger", "route-unnamed"]) assert.match(JSON.parse(f.store.row(`${id}:unclear:0`)!.payload).payload.text, /^I can't tell which project or workspace/);
}));

test("without Mission Control, a routed request about the owner's work is declined like an unclear one", () => fixture(async f => {
  f.store.enqueue("route", "router", {text: "what's going on", chatId: "42"}, "route-alone");
  const row = f.store.row("route-alone")!;
  await f.router.route(row);
  assert.doesNotMatch(f.sends[0].message, /"manage"/, "a request about the owner's work is not offered when nothing answers it");
  f.messages.push({type: "assistant", content: JSON.stringify({action: "manage", request: "inbox"})});
  await f.router.route(row);
  assert.ok(f.store.row("route-alone:unclear:0"));
  assert.equal(f.store.row("route-alone:confirm:0"), undefined);
}));
