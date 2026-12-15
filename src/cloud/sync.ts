import {ConductorApiError, type ConductorApiProject, type ConductorApiWorkspace, type ConductorApiSession, type ConductorApiSessionStatus, type ConductorApiMessage} from "../integrations/conductor-api.js";
import {repositoryRemoteIdentity} from "../lanes/repository-identity.js";
import {createWorkspace, getWorkspace, updateWorkspaceConductorBinding, upsertThreadCursor} from "../store/queries.js";
import {CloudEngine, transcriptText} from "./engine.js";
import {nativeSessionProvider, nativeTurnId} from "./messages.js";
import {clip, creationKey, threadName, workspaceName} from "./names.js";
import {enqueueTelegram, nextRowId} from "./telegram.js";

/** Discovery only attaches existing work; it never sends, wakes, cancels, or creates native work. */
export class CloudWorkspaceSync {
  private running?: Promise<void>;
  constructor(readonly engine: CloudEngine, readonly chatId: string, readonly concurrency = 4) {
    if (!/^-[1-9]\d*$/.test(chatId)) throw new Error("Cloud workspace sync requires a Telegram forum group ID");
  }

  tick(now = Date.now()): void {
    if (this.running || (this.engine.store.get<number>("cloud-sync-after") ?? 0) > now) return;
    this.running = this.sync().catch(() => {
      this.engine.store.set("cloud-sync-error-at", Date.now());
    }).catch(() => { /* Lease loss already fences the runtime. */ }).finally(() => { this.running = undefined; });
  }
  async settled(): Promise<void> { await this.running; }

  async sync(): Promise<void> {
    const {store, api} = this.engine;
    store.set("cloud-sync-after", Date.now() + 60_000);
    const [projects, workspaces] = await Promise.all([this.engine.catalog.projects(true), api.listWorkspaces({mine: true})]);
    const routerId = store.get<{workspaceId: string}>("router-binding")?.workspaceId;
    const routerName = `telegram-routing-${store.get<number>("telegram-bot-id") ?? "unconfigured"}`;
    // `mine` is an API filter, not a trust boundary: older servers may ignore
    // it and the response schema keeps creatorId optional for compatibility.
    // Once runtime identity is known, only that identity may be attached to a
    // shared Telegram group; an absent identity keeps legacy test/offline mode
    // from changing behavior before API startup has completed.
    const ownerId = store.get<string>("conductor-user-id");
    // Matched as a word, so the router stays excluded when another tool tags its name.
    const active = workspaces.filter(w => w.id !== routerId && (!ownerId || w.creatorId === ownerId) && !w.name.split(/\s+/).includes(routerName) && !w.archivedAt && !["archived", "deleted"].includes(w.state ?? ""));
    const seen = new Set(active.map(w => w.id));
    const jobs: Array<{id: string; run: () => Promise<void>}> = active.map(w => ({id: w.id, run: () => this.attach(w, projects)}));
    for (const {id, binding} of store.bindings()) {
      // Work already retired here is not asked about again: that was one status read a minute for good.
      const local = getWorkspace(id);
      if (local?.telegramChatId !== this.chatId || local.archivedAt || !store.get(`cloud-synced:${id}`) || seen.has(binding.workspaceId)) continue;
      jobs.push({id: binding.workspaceId, run: async () => {
        try {
          const lifecycle = await api.getWorkspaceStatus(binding.workspaceId);
          if (["archived", "deleted"].includes(lifecycle.status)) this.close(id);
        } catch (error) {
          // Conductor returns 404, not a deleted status, once a workspace is gone. Counting that as a
          // sync failure retries it every minute and leaves readiness false for work that cannot return.
          if (error instanceof ConductorApiError && error.status === 404) this.close(id);
          else throw error;
        }
      }});
    }
    let index = 0;
    const errors: Array<{workspaceId: string; message: string}> = [];
    await Promise.all(Array.from({length: Math.min(this.concurrency, jobs.length)}, async () => {
      while (index < jobs.length) {
        const job = jobs[index++];
        try { await job.run(); } catch (error) {
          errors.push({workspaceId: job.id, message: error instanceof Error ? error.message.replace(/bot\d+:[\w-]+/g, "bot[redacted]").slice(0, 500) : "Workspace sync failed"});
        }
      }
    }));
    store.set("cloud-sync-errors", errors);
    store.set("cloud-sync-status", {at: Date.now(), discovered: active.length, failures: errors.length,
      linked: store.bindings().filter(({id}) => getWorkspace(id)?.telegramChatId === this.chatId && store.get(`cloud-synced:${id}`)).length});
    if (!errors.length) store.set("cloud-sync-last-success", Date.now());
  }

  private async attach(remote: ConductorApiWorkspace, projects: ConductorApiProject[]): Promise<void> {
    const {store, api} = this.engine;
    const identity = repositoryRemoteIdentity(remote.repoUrl ?? "");
    const candidates = projects.filter(p => identity && repositoryRemoteIdentity(p.gitRemote) === identity && (!remote.projectId || remote.projectId === p.id));
    if (candidates.length !== 1) throw new Error("Workspace requires a unique verified native project and repository identity");
    const project = candidates[0];
    // What the workspace is called here: a status tag another tool flips is not a rename, so it is never mirrored.
    const name = workspaceName(remote.name);
    const matches = store.bindings().filter(({binding}) => binding.workspaceId === remote.id);
    if (matches.length > 1) throw new Error("Workspace has multiple persisted bindings; reconcile before syncing");
    if (matches.length) {
      const {id} = matches[0], ws = getWorkspace(id);
      if (!ws || ws.telegramChatId !== this.chatId || store.get(`stop:${id}`) || ws.archivedAt) return;
      // Its topic takes the owner's input from the first scan, so a launch can be stopped from where it was started.
      store.set(`cloud-synced:${id}`, true);
      // The rest waits for a workspace Conductor is still creating, or this gateway is still launching: its launch
      // opens its topic, and reports it if Conductor destroys it first.
      if (remote.state === "initializing" || this.engine.launching(id)) return;
      // A workspace the gateway created is called by its creation key until it takes its first thread's title.
      // The key is never a name to show, whatever tag an outside renamer put around it.
      const keyed = remote.name.includes(creationKey(id));
      if (!keyed && ws.name !== name) {
        store.db.transaction(() => {
          const revision = (store.get<number>(`sync-revision:${id}`) ?? 0) + 1;
          store.set(`sync-revision:${id}`, revision);
          // A rename made in Conductor is mirrored into the record and the topic.
          this.engine.retitle(id, name, `sync-rename:${id}:${revision}`);
        })();
      }
      // Opened through the engine, which also says where the workspace is: a launch that gave up after Conductor
      // created the workspace still holds its link, and this is the topic it was waiting for.
      this.engine.openTopic(id);
      return;
    }
    // A workspace this gateway created carries its creation key until it is titled. Its launch binds it, even after a
    // lost create response; discovery never adopts it as someone else's work.
    const own = remote.name.match(/telegram-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1];
    if (own && getWorkspace(own)) return;
    // Conductor is still creating it. It is followed once it exists, and one that never does leaves no topic behind.
    if (remote.state === "initializing") return;
    const input = store.get("cloud-sync-input") === "commands"
      ? `During migration use /send@${store.get<string>("telegram-bot-username")} <text> and /threads@${store.get<string>("telegram-bot-username")} to select a thread. Ordinary text and voice replies activate after the old gateway is disabled.`
      : "Messages here follow the latest linked conversation. Use /threads to set a default, or reply to a specific message to reach its thread.";
    await adoptWorkspace(this.engine, remote, project, this.chatId, {guidance: input, synced: true, topic: (id, name) => this.topic(id, name)});
  }

  private topic(id: string, name: string): void {
    const ws = getWorkspace(id);
    if (!ws || ws.telegramThreadId) return;
    this.engine.store.set(`topic-required:${id}`, true);
    enqueueTelegram(this.engine.store, nextRowId(this.engine.store, `create-topic:${id}`), {method: "createForumTopic", workspaceId: id,
      payload: {chat_id: this.chatId, name: clip(name, 128)}}, 20);
  }

  /**
   * Retired as the engine retires any workspace, so only a topic the gateway opened for it, and still its own, is
   * closed. A workspace destroyed while it is still being launched is left to its launch, which says why.
   */
  private close(id: string): void {
    const ws = getWorkspace(id);
    if (!ws || ws.archivedAt || this.engine.store.get(`stop:${id}`) || this.engine.launching(id)) return;
    this.engine.retire(id, "archived");
  }
}

/**
 * Follows a Conductor workspace this gateway did not start: a record, a binding at each thread's newest message, a topic
 * where the chat has them, and one introduction. Nothing already in Conductor is forwarded again, and nothing is sent to
 * the workspace. Returns the new record's id, or nothing when there is no thread to follow yet or it is followed already.
 */
export async function adoptWorkspace(engine: CloudEngine, remote: ConductorApiWorkspace, project: ConductorApiProject, chatId: string,
  options: {guidance: string; synced: boolean; topic: (id: string, name: string) => void}): Promise<string | undefined> {
  const {store, api} = engine;
  const identity = repositoryRemoteIdentity(remote.repoUrl ?? project.gitRemote);
  if (!identity) throw new Error("Workspace requires a verified repository identity");
  const name = workspaceName(remote.name);
  const sessions = (await api.listWorkspaceSessions(remote.id)).filter(s => !s.archivedAt);
  if (!sessions.length) return undefined; // Provisioning may not have created the first session yet.
  const snapshots: Array<{session: ConductorApiSession; status: ConductorApiSessionStatus; tail: ConductorApiMessage[]}> = [];
  for (const session of sessions) {
    const status = await api.getSessionStatus(session.id);
    if (status.workspaceId !== remote.id) throw new Error("Native session belongs to another workspace");
    const tail = await api.getSessionMessageTail(session.id, 20);
    snapshots.push({session, status, tail});
  }
  snapshots.sort((a, b) => Number(b.status.status === "working") - Number(a.status.status === "working") ||
    (Date.parse(b.status.updatedAt) || 0) - (Date.parse(a.status.updatedAt) || 0) || a.session.id.localeCompare(b.session.id));
  // Conductor can omit both model fields on an idle thread that still has a transcript.
  // Keep its replies attached to that thread. Only the workspace binding needs a known provider.
  const context = snapshots[0];
  const selected = snapshots.find(({session, status}) =>
    status.status !== "idle" || session.model || session.resolvedModel) ?? context;
  const provider = nativeSessionProvider(selected.session);
  // Network reads can overlap a gateway launch. Recheck the canonical identity before inserting.
  if (store.bindings().some(({binding}) => binding.workspaceId === remote.id)) return undefined;
  return store.db.transaction(() => {
    const ws = createWorkspace({name, prompt: "Existing Conductor cloud workspace", repoPath: `conductor-project:${project.id}`, telegramChatId: chatId});
    store.bind(ws.id, {workspaceId: remote.id, projectId: project.id, repoUrl: project.gitRemote,
      repoSlug: identity.replace(/^github.com\//, ""), branch: null, prUrl: null, sessionId: selected.session.id, ...provider, stopped: false, synced: true});
    updateWorkspaceConductorBinding(ws.id, {workspaceId: remote.id, sessionId: selected.session.id, backendKind: "cloud-api"});
    store.db.prepare("UPDATE workspaces SET conductor_workspace_name=?,status=? WHERE id=?")
      .run(name, snapshots.some(s => s.status.status === "working") ? "running" : "done", ws.id);
    if (options.synced) store.set(`cloud-synced:${ws.id}`, true);
    for (const {session, status, tail} of snapshots) {
      const last = tail.at(-1);
      upsertThreadCursor({workspaceId: ws.id, sessionId: session.id, backendKind: "cloud-api",
        lastForwardedRowid: last?.sessionIndex ?? -1, lastMessageId: last?.id ?? null, title: session.name});
      // A turn already running in Conductor has to be remembered, or the poll that sees it finish never records Done today.
      if (status.status !== "working") continue;
      let running;
      try { running = nativeSessionProvider(session); } catch { continue; }
      const sentAt = Date.parse(status.updatedAt);
      const turnId = tail.map(nativeTurnId).filter(Boolean).at(-1);
      store.set(`session:${session.id}`, { trackedId: ws.id, ...running, role: "task", seenWorking: true,
        observationId: turnId ?? `linked:${last?.id ?? status.updatedAt}`, turnId,
        sentAt: Number.isFinite(sentAt) ? sentAt : Date.now() });
    }
    options.topic(ws.id, name);
    const model = context.session.model ?? context.session.resolvedModel ?? "unknown model";
    engine.notify(`sync-intro:${remote.id}`, ws.id,
      `Connected to ${name}\n${remote.deepLink}\n\nLatest context: ${threadName(context.session.name, context.session.id)} (${model})\n${options.guidance}\nExisting work continues unchanged.`, context.session.id, {silent: true});
    const latest = [...context.tail].reverse().find(m => transcriptText(m));
    if (latest) engine.notify(`sync-snapshot:${remote.id}`, ws.id, `Latest Conductor reply\n\n${transcriptText(latest)}`, context.session.id, {silent: true});
    return ws.id;
  })();
}
