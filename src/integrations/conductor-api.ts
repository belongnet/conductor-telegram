import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const DEFAULT_BASE_URL = "https://api.conductor.build";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const PAGE_SIZE = 100;
const MAX_PAGES = 100;

const IdSchema = z.string().min(1);

export const ApiMessageSchema = z.object({
  id: IdSchema,
  sessionId: IdSchema,
  sessionIndex: z.number().finite().nonnegative(),
  type: z.string(),
  content: z.unknown(),
  receivedAt: z.string(),
});

export const MessagePageSchema = z.object({
  data: z.array(ApiMessageSchema),
  offset: z.number().finite().nonnegative(),
  hasMore: z.boolean(),
});

export const SessionSchema = z.object({
  id: IdSchema,
  deepLink: z.string(),
  name: z.string().optional(),
  createdAt: z.string().optional(),
  model: z.string().optional(),
  resolvedModel: z.string().optional(),
  effort: z.string().optional(),
  fastMode: z.boolean().optional(),
  archivedAt: z.string().nullable().optional(),
});

export const WorkspaceSchema = z.object({
  id: IdSchema,
  name: z.string(),
  createdAt: z.string(),
  deepLink: z.string(),
  projectId: z.string().optional(),
  repoUrl: z.string().optional(),
  creatorId: z.string().optional(),
  creatorName: z.string().optional(),
  number: z.number().optional(),
  lastActivityAt: z.string().optional(),
  lifecycleStep: z.string().optional(),
  state: z
    .enum([
      "initializing",
      "ready",
      "sleeping",
      "archived",
      "deleted",
      "updating",
      // Created but never started. It exists, so it is followed like a sleeping workspace.
      "unstarted",
    ])
    .optional(),
  archivedAt: z.string().nullable().optional(),
});

export const SessionPageSchema = z.object({
  data: z.array(SessionSchema),
  offset: z.number().finite().nonnegative(),
  hasMore: z.boolean(),
});

export const ProjectSchema = z.object({
  id: IdSchema,
  name: z.string(),
  gitRemote: z.string(),
});

export const ProjectPageSchema = z.object({
  data: z.array(ProjectSchema),
  offset: z.number().finite().nonnegative(),
  hasMore: z.boolean(),
});

export const WorkspacePageSchema = z.object({
  data: z.array(WorkspaceSchema),
  offset: z.number().finite().nonnegative(),
  hasMore: z.boolean(),
});

const SqlResultSchema = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  rowCount: z.number().finite().nonnegative(),
  truncated: z.boolean(),
});

export const SessionStatusSchema = z.object({
  workspaceId: IdSchema,
  sessionId: IdSchema,
  status: z.enum(["idle", "working", "error"]),
  updatedAt: z.string(),
  errorMessage: z.string().optional(),
  lastError: z.string().optional(),
  lastErrorAt: z.string().optional(),
});

export const WorkspaceStatusSchema = z.object({
  workspaceId: IdSchema,
  status: z.enum([
    "initializing",
    "ready",
    "sleeping",
    "archived",
    "deleted",
    "updating",
    "unstarted",
  ]),
  lifecycleStep: z
    .enum(["building_snapshot", "preparing", "setting_up", "updating"])
    .optional(),
  updatedAt: z.string(),
  errorMessage: z.string().optional(),
});

const MessageCreateSchema = z.object({
  messageId: IdSchema,
  state: z.enum(["queued", "sent"]),
  deepLink: z.string().optional(),
});

const SessionCancelSchema = z.object({
  workspaceId: IdSchema,
  sessionId: IdSchema,
  status: z.enum(["idle", "working", "error"]),
  canceledQueuedMessages: z.number().finite().nonnegative(),
});

const SessionArchiveSchema = z.object({
  workspaceId: IdSchema,
  sessionId: IdSchema,
  status: z.literal("archived"),
  canceledQueuedMessages: z.number().finite().nonnegative(),
});

const WorkspaceArchiveSchema = z.object({
  workspaceId: IdSchema,
  status: z.literal("archived"),
});

const WorkspaceCreateSchema = z.object({
  workspaceId: IdSchema,
  sessionId: IdSchema,
  deepLink: z.string(),
});

export const IdentitySchema = z.object({
  userId: IdSchema,
  name: z.string().optional(),
  email: z.string().optional(),
  organizationId: z.string().optional(),
  organizationName: z.string().optional(),
  workspaceId: z.string().optional(),
  authMethod: z.enum(["api-key", "access-jwt", "legacy-api-token"]),
  apiKey: z.object({ id: IdSchema }).optional(),
  requiresToolApprovals: z.boolean().optional(),
});

const WorkspaceSleepSchema = z.object({
  workspaceId: IdSchema,
  status: z.enum(["sleeping", "archived"]),
});

const WorkspaceUnarchiveSchema = z.object({
  workspaceId: IdSchema,
  status: z.literal("ready"),
});

const SessionUnarchiveSchema = z.object({
  workspaceId: IdSchema,
  sessionId: IdSchema,
  status: z.literal("unarchived"),
});

export const PreviewSchema = z.object({
  preview: z.object({ port: z.number().int().min(1).max(65535), url: z.string().url() }).nullable(),
});

export const SectionSchema = z.object({
  id: IdSchema,
  name: z.string(),
  emoji: z.string().optional(),
  kind: z.string().optional(),
  workspaceIds: z.array(z.string()),
});

export const SectionPageSchema = z.object({
  data: z.array(SectionSchema),
  offset: z.number().finite().nonnegative(),
  hasMore: z.boolean(),
});

const SectionEnvelopeSchema = z.object({ section: SectionSchema });

const SectionAssignmentSchema = z.object({ ok: z.literal(true) });

export const FavoriteModelSchema = z.object({
  agent: z.string(),
  model: z.string(),
  effort: z.string().optional(),
  fastMode: z.boolean().optional(),
});

const FavoriteModelsSchema = z.object({ favoriteModels: z.array(FavoriteModelSchema) });

const AttachmentCreateSchema = z.object({
  attachment: z.object({ id: IdSchema, path: z.string() }),
  upload: z.object({
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).default({}),
    expiresAt: z.string(),
  }),
});

const AttachmentGetSchema = z.object({
  attachment: z.object({
    id: IdSchema,
    path: z.string(),
    contentType: z.string().nullable().optional(),
    byteSize: z.number().nullable().optional(),
  }),
  download: z.object({ url: z.string().url(), expiresAt: z.string() }),
});

export type ConductorApiAgent = "claude" | "codex" | "cursor";

export type ConductorApiMessage = z.infer<typeof ApiMessageSchema>;
export type ConductorApiSession = z.infer<typeof SessionSchema>;
export type ConductorApiWorkspace = z.infer<typeof WorkspaceSchema>;
export type ConductorApiSessionStatus = z.infer<typeof SessionStatusSchema>;
export type ConductorApiWorkspaceStatus = z.infer<typeof WorkspaceStatusSchema>;
export type ConductorApiIdentity = z.infer<typeof IdentitySchema>;
export type ConductorApiProject = z.infer<typeof ProjectSchema>;
export type ConductorApiSqlResult = z.infer<typeof SqlResultSchema>;
export type ConductorApiPreview = z.infer<typeof PreviewSchema>["preview"];
export type ConductorApiSection = z.infer<typeof SectionSchema>;
export type ConductorApiFavoriteModel = z.infer<typeof FavoriteModelSchema>;
export type ConductorApiAttachment = z.infer<typeof AttachmentCreateSchema>;
export type ConductorApiAttachmentDownload = z.infer<typeof AttachmentGetSchema>;

/** Native attachments Conductor accepts on one message, and the largest file it accepts. */
export const CONDUCTOR_ATTACHMENTS_PER_MESSAGE = 10;
export const CONDUCTOR_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;

/**
 * The current Cloud API exposes lifecycle state while older deployments used
 * archivedAt. Keep both signals so archived work can never be adopted merely
 * because one response shape omitted its timestamp.
 */
export function conductorWorkspaceIsArchived(
  workspace: Pick<ConductorApiWorkspace, "state" | "archivedAt">
): boolean {
  return (
    workspace.state === "archived" ||
    workspace.state === "deleted" ||
    Boolean(workspace.archivedAt)
  );
}

export type ConductorCloudBackendMode = "auto" | "api" | "off";

export interface ConductorApiConfig {
  /** API origin without the /v0 suffix. */
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  /**
   * Session to attribute requests to via X-Conductor-Session-Id when the bot
   * itself runs inside a Conductor cloud workspace (CONDUCTOR_SESSION_ID).
   */
  attributedSessionId?: string;
}

export class ConductorApiError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
    public readonly retryable = false,
    public readonly retryAfterMs = 0
  ) {
    super(message);
    this.name = "ConductorApiError";
  }
}

export function conductorCloudBackendModeFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ConductorCloudBackendMode {
  const raw = env.CONDUCTOR_CLOUD_BACKEND?.trim().toLowerCase();
  if (!raw) {
    // Preserve the old explicit off switch, but never preserve its private DB
    // queue writer. "queue" now behaves like auto and requires an API key.
    return env.TELEGRAM_REMOTE_STEERING?.trim().toLowerCase() === "off"
      ? "off"
      : "auto";
  }
  if (raw === "auto" || raw === "api" || raw === "off") {
    return raw;
  }
  throw new ConductorApiError(
    "CONDUCTOR_CLOUD_BACKEND must be one of: auto, api, off"
  );
}

export function conductorApiConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ConductorApiConfig | null {
  const mode = conductorCloudBackendModeFromEnv(env);
  if (mode === "off") return null;

  const apiKey = env.CONDUCTOR_API_KEY?.trim() || env.CONDUCTOR_API_TOKEN?.trim() || "";
  if (!apiKey) {
    if (mode === "api") {
      throw new ConductorApiError(
        "CONDUCTOR_CLOUD_BACKEND=api requires CONDUCTOR_API_KEY"
      );
    }
    return null;
  }

  // Cloud workspaces export CONDUCTOR_API_URL; an explicit
  // CONDUCTOR_API_BASE_URL still wins so operators can override it.
  const baseUrl = normalizeApiBaseUrl(
    env.CONDUCTOR_API_BASE_URL?.trim() ||
      env.CONDUCTOR_API_URL?.trim() ||
      DEFAULT_BASE_URL
  );
  const timeoutMs = parsePositiveInteger(
    env.CONDUCTOR_API_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    "CONDUCTOR_API_TIMEOUT_MS"
  );
  const maxRetries = parseNonnegativeInteger(
    env.CONDUCTOR_API_MAX_RETRIES,
    DEFAULT_MAX_RETRIES,
    "CONDUCTOR_API_MAX_RETRIES"
  );
  if (timeoutMs > 120_000) {
    throw new ConductorApiError(
      "CONDUCTOR_API_TIMEOUT_MS must be at most 120000"
    );
  }
  if (maxRetries > 5) {
    throw new ConductorApiError(
      "CONDUCTOR_API_MAX_RETRIES must be at most 5"
    );
  }
  return {
    baseUrl,
    apiKey,
    timeoutMs,
    maxRetries,
    attributedSessionId: env.CONDUCTOR_SESSION_ID?.trim() || undefined,
  };
}

export function isConductorCloudApiConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  try {
    return conductorApiConfigFromEnv(env) !== null;
  } catch {
    return false;
  }
}

export class ConductorApiClient {
  private readonly config: ConductorApiConfig;

  constructor(
    config: ConductorApiConfig,
    private readonly fetcher: typeof fetch = globalThis.fetch
  ) {
    this.config = {
      ...config,
      baseUrl: normalizeApiBaseUrl(config.baseUrl),
    };
  }

  getIdentity(): Promise<ConductorApiIdentity> {
    return this.request("GET", "/me", IdentitySchema);
  }

  async getSession(sessionId: string): Promise<ConductorApiSession> {
    const session = await this.request(
      "GET",
      `/v0/sessions/${encodeURIComponent(sessionId)}`,
      SessionSchema
    );
    assertApiIdentity("session", sessionId, session.id);
    return session;
  }

  async getWorkspace(workspaceId: string): Promise<ConductorApiWorkspace> {
    const workspace = await this.request(
      "GET",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}`,
      WorkspaceSchema
    );
    assertApiIdentity("workspace", workspaceId, workspace.id);
    return workspace;
  }

  async getSessionStatus(sessionId: string): Promise<ConductorApiSessionStatus> {
    const status = await this.request(
      "GET",
      `/v0/sessions/${encodeURIComponent(sessionId)}/status`,
      SessionStatusSchema
    );
    assertApiIdentity("session", sessionId, status.sessionId);
    return status;
  }

  async getWorkspaceStatus(
    workspaceId: string
  ): Promise<ConductorApiWorkspaceStatus> {
    const status = await this.request(
      "GET",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/status`,
      WorkspaceStatusSchema
    );
    assertApiIdentity("workspace", workspaceId, status.workspaceId);
    return status;
  }

  /**
   * Walk a paginated collection to its end. `keep` bounds accumulation so
   * tail reads do not hold an entire transcript in memory.
   */
  private async walkPages<T>(
    pathFor: (offset: number) => string,
    schema: z.ZodType<{ data: T[]; offset: number; hasMore: boolean }>,
    noun: string,
    options: {
      keep?: number;
      validate?: (data: T[]) => void;
      signal?: AbortSignal;
    } = {}
  ): Promise<T[]> {
    const kept: T[] = [];
    let offset = 0;
    for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber += 1) {
      const page = await this.request("GET", pathFor(offset), schema, {
        signal: options.signal,
      });
      options.validate?.(page.data);
      kept.push(...page.data);
      if (options.keep !== undefined && kept.length > options.keep) {
        kept.splice(0, kept.length - options.keep);
      }
      if (!page.hasMore || page.data.length === 0) {
        return kept;
      }
      offset += page.data.length;
    }
    throw new ConductorApiError(
      `Conductor API ${noun} pagination exceeded ${MAX_PAGES} pages`
    );
  }

  listWorkspaceSessions(
    workspaceId: string,
    options: { includeArchived?: boolean } = {}
  ): Promise<ConductorApiSession[]> {
    return this.walkPages(
      (offset) =>
        withQuery(
          `/v0/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
          {
            limit: PAGE_SIZE,
            offset,
            includeArchived:
              options.includeArchived === true ? "true" : undefined,
          }
        ),
      SessionPageSchema,
      "session"
    );
  }

  async listSessionMessages(input: {
    sessionId: string;
    after?: string | null;
    limit?: number;
    offset?: number;
  }): Promise<ConductorApiMessage[]> {
    const limit = Math.max(1, Math.min(input.limit ?? PAGE_SIZE, PAGE_SIZE));
    const page = await this.request(
      "GET",
      withQuery(
        `/v0/sessions/${encodeURIComponent(input.sessionId)}/messages`,
        { limit, after: input.after?.trim() || undefined, offset: input.offset }
      ),
      MessagePageSchema
    );
    assertMessageMembership(input.sessionId, page.data);
    return page.data;
  }

  /**
   * The last `limit` messages of a session's transcript, in transcript
   * order. Used to re-anchor a dead poll cursor without dropping every
   * undelivered message between the dead anchor and the tail.
   */
  async getSessionMessageTail(
    sessionId: string,
    limit: number
  ): Promise<ConductorApiMessage[]> {
    const keep = Math.max(1, Math.floor(limit));
    if (!Number.isSafeInteger(keep) || keep > PAGE_SIZE * MAX_PAGES) {
      throw new ConductorApiError("Transcript tail limit is invalid");
    }
    const pageAt = async (offset: number, size = PAGE_SIZE) => {
      const page = await this.request(
        "GET",
        withQuery(`/v0/sessions/${encodeURIComponent(sessionId)}/messages`, {
          limit: size,
          offset,
        }),
        MessagePageSchema
      );
      assertMessageMembership(sessionId, page.data);
      if (page.offset !== offset) {
        throw new ConductorApiError("Transcript tail offset mismatch");
      }
      return page;
    };
    const first = await pageAt(0);
    if (!first.hasMore || first.data.length === 0) {
      return first.data.slice(-keep);
    }

    // Offset is a row count, not sessionIndex (native indexes may have gaps).
    // Exponential probing and bisection find the last page without scanning
    // the old transcript, including histories beyond the ordinary page cap.
    let lower = 0;
    let upper = first.data.length;
    let end: number | undefined;
    let bisect = false;
    for (let probes = 0; probes < 64; probes += 1) {
      const offset = bisect ? Math.floor((lower + upper) / 2) : upper;
      if (!Number.isSafeInteger(offset) || (bisect && upper - lower <= 1)) {
        break;
      }
      const page = await pageAt(offset);
      if (page.data.length === 0) {
        upper = offset;
        bisect = true;
      } else if (!page.hasMore) {
        end = offset + page.data.length;
        break;
      } else {
        lower = offset;
        if (!bisect) upper *= 2;
      }
    }
    if (end === undefined) {
      throw new ConductorApiError(
        "Transcript changed while locating its tail; retry the read"
      );
    }

    const tail: ConductorApiMessage[] = [];
    for (let offset = Math.max(0, end - keep); offset < end; ) {
      const page = await pageAt(offset, Math.min(PAGE_SIZE, end - offset));
      if (page.data.length === 0) {
        throw new ConductorApiError(
          "Transcript changed while reading its tail; retry the read"
        );
      }
      tail.push(...page.data);
      offset += page.data.length;
    }
    return tail.slice(-keep);
  }

  async getLatestSessionMessage(
    sessionId: string
  ): Promise<ConductorApiMessage | null> {
    const tail = await this.getSessionMessageTail(sessionId, 1);
    return tail[tail.length - 1] ?? null;
  }

  async sendMessage(input: {
    sessionId: string;
    message: string;
    messageId: string;
    /** Native session attachment ids, uploaded to this session beforehand. */
    attachments?: string[];
  }): Promise<z.infer<typeof MessageCreateSchema>> {
    if ((input.attachments?.length ?? 0) > CONDUCTOR_ATTACHMENTS_PER_MESSAGE) {
      throw new ConductorApiError(`A Conductor message carries at most ${CONDUCTOR_ATTACHMENTS_PER_MESSAGE} attachments`);
    }
    const result = await this.request(
      "POST",
      `/v0/sessions/${encodeURIComponent(input.sessionId)}/messages`,
      MessageCreateSchema,
      {
        body: {
          messageId: input.messageId,
          message: input.message,
          ...(input.attachments?.length ? { attachments: input.attachments.map((id) => ({ id })) } : {}),
        },
        // A caller-supplied command ID is not documented as an idempotency key.
        // Reconcile the transcript before another submission after a lost reply.
        retrySafe: false,
      }
    );
    assertApiIdentity("message", input.messageId, result.messageId);
    return result;
  }

  createSession(input: {
    workspaceId: string;
    /** A caller-chosen id, so a lost response can be reconciled by asking for exactly this session. */
    sessionId?: string;
    name?: string;
    agent: ConductorApiAgent;
    model?: string;
    effort?: string;
    fastMode?: boolean;
  }): Promise<ConductorApiSession> {
    return this.request("POST", "/v0/sessions", SessionSchema, {
      body: compactObject(input),
      // The public contract accepts a caller-provided sessionId, but this
      // integration deliberately does not retry creation until Conductor
      // documents idempotency for that field.
      retrySafe: false,
    });
  }

  createWorkspace(input:
    | {
        projectId: string;
        branch?: string;
        name?: string;
        sessionName?: string;
        agent?: ConductorApiAgent;
        model?: string;
        effort?: string;
        fastMode?: boolean;
        env?: Record<string, string>;
      }
    | {
        repositoryUrl: string;
        branch?: string;
        name?: string;
        sessionName?: string;
        agent?: ConductorApiAgent;
        model?: string;
        effort?: string;
        fastMode?: boolean;
        env?: Record<string, string>;
      }
  ): Promise<z.infer<typeof WorkspaceCreateSchema>> {
    return this.request("POST", "/v0/workspaces", WorkspaceCreateSchema, {
      body: compactObject(input),
      retrySafe: false,
    });
  }

  async cancelSession(
    sessionId: string, options: { retrySafe?: boolean } = {}
  ): Promise<z.infer<typeof SessionCancelSchema>> {
    const result = await this.request(
      "POST",
      `/v0/sessions/${encodeURIComponent(sessionId)}/cancel`,
      SessionCancelSchema,
      { body: {}, retrySafe: options.retrySafe ?? true }
    );
    assertApiIdentity("session", sessionId, result.sessionId);
    return result;
  }

  async archiveSession(
    sessionId: string
  ): Promise<z.infer<typeof SessionArchiveSchema>> {
    const result = await this.request(
      "POST",
      `/v0/sessions/${encodeURIComponent(sessionId)}/archive`,
      SessionArchiveSchema,
      { body: {}, retrySafe: true }
    );
    assertApiIdentity("session", sessionId, result.sessionId);
    return result;
  }

  async archiveWorkspace(
    workspaceId: string
  ): Promise<z.infer<typeof WorkspaceArchiveSchema>> {
    const result = await this.request(
      "POST",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/archive`,
      WorkspaceArchiveSchema,
      { body: {}, retrySafe: true }
    );
    assertApiIdentity("workspace", workspaceId, result.workspaceId);
    return result;
  }

  listProjects(options: { signal?: AbortSignal } = {}): Promise<ConductorApiProject[]> {
    return this.walkPages(
      (offset) => withQuery("/v0/projects", { limit: PAGE_SIZE, offset }),
      ProjectPageSchema,
      "project",
      { signal: options.signal }
    );
  }

  async getProject(projectId: string): Promise<ConductorApiProject> {
    const project = await this.request(
      "GET",
      `/v0/projects/${encodeURIComponent(projectId)}`,
      ProjectSchema
    );
    assertApiIdentity("project", projectId, project.id);
    return project;
  }

  listProjectWorkspaces(projectId: string): Promise<ConductorApiWorkspace[]> {
    return this.walkPages(
      (offset) =>
        withQuery(`/v0/projects/${encodeURIComponent(projectId)}/workspaces`, {
          limit: PAGE_SIZE,
          offset,
        }),
      WorkspacePageSchema,
      "workspace"
    );
  }

  /**
   * Org-wide workspace listing. `mine` and `name` are forwarded as query
   * filters when the API supports them; callers still filter by name prefix.
   */
  listWorkspaces(
    options: {
      mine?: boolean;
      /** Conductor user id of the creator. A filter, never a trust boundary: callers still check creatorId. */
      creator?: string;
      name?: string;
      /** Only workspaces whose last activity is on or after this ISO 8601 time. */
      since?: string;
      state?: string[];
      includeArchived?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<ConductorApiWorkspace[]> {
    return this.walkPages(
      (offset) =>
        withQuery("/v0/workspaces", {
          limit: PAGE_SIZE,
          offset,
          mine: options.mine === true ? "true" : undefined,
          creator: options.creator?.trim() || undefined,
          name: options.name?.trim() || undefined,
          since: options.since?.trim() || undefined,
          state: options.state?.length ? options.state.join(",") : undefined,
          includeArchived:
            options.includeArchived === true ? "true" : undefined,
        }),
      WorkspacePageSchema,
      "workspace",
      { signal: options.signal }
    );
  }

  /** Idempotent for a sleeping workspace. A message sent to a sleeping workspace wakes it. */
  async sleepWorkspace(
    workspaceId: string
  ): Promise<z.infer<typeof WorkspaceSleepSchema>> {
    const result = await this.request(
      "POST",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/sleep`,
      WorkspaceSleepSchema,
      { body: {}, retrySafe: true }
    );
    assertApiIdentity("workspace", workspaceId, result.workspaceId);
    return result;
  }

  /** Restores an archived workspace and starts it. Idempotent for a ready workspace. */
  async unarchiveWorkspace(
    workspaceId: string
  ): Promise<z.infer<typeof WorkspaceUnarchiveSchema>> {
    const result = await this.request(
      "POST",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/unarchive`,
      WorkspaceUnarchiveSchema,
      { body: {}, retrySafe: true }
    );
    assertApiIdentity("workspace", workspaceId, result.workspaceId);
    return result;
  }

  async unarchiveSession(
    sessionId: string
  ): Promise<z.infer<typeof SessionUnarchiveSchema>> {
    const result = await this.request(
      "POST",
      `/v0/sessions/${encodeURIComponent(sessionId)}/unarchive`,
      SessionUnarchiveSchema,
      { body: {}, retrySafe: true }
    );
    assertApiIdentity("session", sessionId, result.sessionId);
    return result;
  }

  async getWorkspacePreview(workspaceId: string): Promise<ConductorApiPreview> {
    return (await this.request(
      "GET",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/preview`,
      PreviewSchema
    )).preview;
  }

  /** One preview URL per workspace; sharing another port keeps the URL and points it there. */
  async setWorkspacePreview(workspaceId: string, port: number): Promise<ConductorApiPreview> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ConductorApiError("A preview port must be an integer from 1 to 65535");
    }
    return (await this.request(
      "PUT",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/preview`,
      PreviewSchema,
      { body: { port }, retrySafe: true }
    )).preview;
  }

  async deleteWorkspacePreview(workspaceId: string): Promise<ConductorApiPreview> {
    return (await this.request(
      "DELETE",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/preview`,
      PreviewSchema,
      { retrySafe: true }
    )).preview;
  }

  listSections(): Promise<ConductorApiSection[]> {
    return this.walkPages(
      (offset) => withQuery("/v0/sections", { limit: PAGE_SIZE, offset }),
      SectionPageSchema,
      "section"
    );
  }

  /** Not idempotent: a lost response is reconciled by listing sections, never by creating again. */
  async createSection(input: { name: string; emoji?: string; position?: "top" | "bottom" }): Promise<ConductorApiSection> {
    return (await this.request("POST", "/v0/sections", SectionEnvelopeSchema, {
      body: compactObject(input),
      retrySafe: false,
    })).section;
  }

  async deleteSection(sectionId: string): Promise<ConductorApiSection> {
    const section = (await this.request(
      "DELETE",
      `/v0/sections/${encodeURIComponent(sectionId)}`,
      SectionEnvelopeSchema,
      { retrySafe: true }
    )).section;
    assertApiIdentity("section", sectionId, section.id);
    return section;
  }

  /** Moves a workspace into one of the caller's sections, or clears its section with null. */
  async setWorkspaceSection(workspaceId: string, sectionId: string | null): Promise<void> {
    await this.request(
      "PUT",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/section`,
      SectionAssignmentSchema,
      { body: { sectionId }, retrySafe: true }
    );
  }

  /** The caller's saved model favorites, in picker order. Entries may name models the API does not accept. */
  async listFavoriteModels(): Promise<ConductorApiFavoriteModel[]> {
    return (await this.request("GET", "/v0/favorite-models", FavoriteModelsSchema)).favoriteModels;
  }

  /**
   * Allocates a native attachment in a session and returns its presigned upload. The caller chooses the
   * attachment id, so a retry after a lost response asks for the same attachment rather than a second one.
   */
  async createAttachment(input: {
    sessionId: string;
    attachmentId?: string;
    filename: string;
    contentType: string;
    byteSize: number;
  }): Promise<ConductorApiAttachment> {
    if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 0 || input.byteSize > CONDUCTOR_ATTACHMENT_MAX_BYTES) {
      throw new ConductorApiError("A Conductor attachment must be at most 100 MB");
    }
    const result = await this.request(
      "POST",
      `/v0/sessions/${encodeURIComponent(input.sessionId)}/attachments`,
      AttachmentCreateSchema,
      {
        body: compactObject({
          attachmentId: input.attachmentId,
          filename: input.filename,
          contentType: input.contentType,
          byteSize: input.byteSize,
        }),
        // Safe only with a caller-chosen id: the same id names the same attachment on every attempt.
        retrySafe: !!input.attachmentId,
      }
    );
    if (input.attachmentId) assertApiIdentity("attachment", input.attachmentId, result.attachment.id);
    return result;
  }

  /** PUTs the bytes to a presigned upload. The API key never travels to the storage host. */
  async uploadAttachment(
    upload: ConductorApiAttachment["upload"],
    bytes: Uint8Array
  ): Promise<void> {
    const url = new URL(upload.url);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      throw new ConductorApiError("Conductor returned a non-HTTPS upload URL");
    }
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: "PUT",
        redirect: "error",
        headers: { ...upload.headers },
        // A copy in a plain ArrayBuffer, which every fetch implementation accepts as a body.
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(Math.max(this.config.timeoutMs, 120_000)),
      });
    } catch (error) {
      throw new ConductorApiError(`Attachment upload failed: ${(error as Error).message}`, null, true);
    }
    if (!response.ok) {
      throw new ConductorApiError(`Attachment upload failed: HTTP ${response.status}`, response.status, isRetryableStatus(response.status));
    }
  }

  async getAttachment(sessionId: string, attachmentId: string): Promise<ConductorApiAttachmentDownload> {
    const result = await this.request(
      "GET",
      `/v0/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
      AttachmentGetSchema
    );
    assertApiIdentity("attachment", attachmentId, result.attachment.id);
    return result;
  }

  /** Reads a presigned download, refusing anything larger than `maxBytes`. */
  async downloadAttachment(url: string, maxBytes: number): Promise<Buffer> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
      throw new ConductorApiError("Conductor returned a non-HTTPS download URL");
    }
    const response = await this.fetcher(parsed, { redirect: "error", signal: AbortSignal.timeout(120_000) });
    if (!response.ok) {
      throw new ConductorApiError(`Attachment download failed: HTTP ${response.status}`, response.status, isRetryableStatus(response.status));
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > maxBytes) throw new ConductorApiError("Attachment is too large to forward", 413);
    if (!response.body) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) throw new ConductorApiError("Attachment is too large to forward", 413);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async renameWorkspace(
    workspaceId: string,
    name: string
  ): Promise<ConductorApiWorkspace> {
    const workspace = await this.request(
      "POST",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/rename`,
      WorkspaceSchema,
      // Renaming to the same name twice is a no-op, so retries are safe.
      { body: { name }, retrySafe: true }
    );
    assertApiIdentity("workspace", workspaceId, workspace.id);
    return workspace;
  }

  async renameSession(
    sessionId: string,
    name: string
  ): Promise<ConductorApiSession> {
    const session = await this.request(
      "POST",
      `/v0/sessions/${encodeURIComponent(sessionId)}/rename`,
      SessionSchema,
      { body: { name }, retrySafe: true }
    );
    assertApiIdentity("session", sessionId, session.id);
    return session;
  }

  async getMessage(messageId: string): Promise<ConductorApiMessage> {
    const message = await this.request(
      "GET",
      `/v0/messages/${encodeURIComponent(messageId)}`,
      ApiMessageSchema
    );
    assertApiIdentity("message", messageId, message.id);
    return message;
  }

  runSql(query: string): Promise<ConductorApiSqlResult> {
    // The endpoint only accepts read-only SELECTs over
    // session_transcripts_view, so replaying on failure is safe.
    return this.request("POST", "/v0/sql", SqlResultSchema, {
      body: { query },
      retrySafe: true,
    });
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    apiPath: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    options: {
      body?: unknown;
      retrySafe?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    const retrySafe = method === "GET" || options.retrySafe === true;
    const attempts = retrySafe ? this.config.maxRetries + 1 : 1;
    let lastError: ConductorApiError | null = null;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (options.signal?.aborted) {
        throw new ConductorApiError("Conductor API request canceled");
      }
      const controller = new AbortController();
      const abortFromCaller = () => controller.abort();
      options.signal?.addEventListener("abort", abortFromCaller, { once: true });
      const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
      try {
        const response = await this.fetcher(`${this.config.baseUrl}${apiPath}`, {
          method,
          redirect: "error",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${this.config.apiKey}`,
            "Content-Type": "application/json",
            "User-Agent": "conductor-telegram",
            ...(this.config.attributedSessionId
              ? { "X-Conductor-Session-Id": this.config.attributedSessionId }
              : {}),
          },
          body:
            options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: controller.signal,
        });

        const payload = await readJsonResponse(response);
        if (!response.ok) {
          const retryable = isRetryableStatus(response.status);
          const error = new ConductorApiError(
            conductorApiErrorMessage(payload, response.status),
            response.status,
            retryable,
            retryAfterHeaderMs(response.headers.get("retry-after"))
          );
          if (!retryable || attempt + 1 >= attempts) {
            throw error;
          }
          lastError = error;
          await delay(retryDelayMs(response, attempt), undefined, {
            signal: options.signal,
          });
          continue;
        }

        const parsed = schema.safeParse(payload);
        if (!parsed.success) {
          throw new ConductorApiError(
            `Conductor API response did not match its contract: ${parsed.error.issues
              .slice(0, 3)
              .map((issue) => `${issue.path.join(".") || "response"}: ${issue.message}`)
              .join("; ")}`,
            response.status
          );
        }
        return parsed.data;
      } catch (error) {
        const normalized =
          options.signal?.aborted
            ? new ConductorApiError("Conductor API request canceled")
            : error instanceof ConductorApiError
            ? error
            : (error as Error)?.name === "AbortError"
              ? new ConductorApiError(
                  "Conductor API request timed out",
                  null,
                  true
                )
              : new ConductorApiError(
                  `Conductor API request failed: ${(error as Error).message}`,
                  null,
                  true
                );
        if (!normalized.retryable || attempt + 1 >= attempts) {
          throw normalized;
        }
        lastError = normalized;
        await delay(retryDelayMs(null, attempt), undefined, {
          signal: options.signal,
        });
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abortFromCaller);
      }
    }

    throw lastError ?? new ConductorApiError("Conductor API request failed");
  }
}

export function createConductorApiClientFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ConductorApiClient | null {
  const config = conductorApiConfigFromEnv(env);
  return config ? new ConductorApiClient(config) : null;
}

function normalizeApiBaseUrl(raw: string): string {
  // The value may come from CONDUCTOR_API_BASE_URL or, inside a cloud
  // workspace, the injected CONDUCTOR_API_URL — name both so the error
  // points at whichever the operator actually set.
  const sourceVars = "CONDUCTOR_API_BASE_URL / CONDUCTOR_API_URL";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConductorApiError(`${sourceVars} is not a valid URL`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new ConductorApiError(`${sourceVars} must use http or https`);
  }
  const isLoopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !isLoopback) {
    throw new ConductorApiError(
      `${sourceVars} must use HTTPS except for a loopback development origin`
    );
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (normalizedPath && normalizedPath !== "/v0")
  ) {
    throw new ConductorApiError(
      `${sourceVars} must be an HTTP(S) origin, optionally ending in /v0, without credentials, query, or fragment`
    );
  }
  return parsed.origin;
}

function withQuery(
  apiPath: string,
  values: Record<string, string | number | undefined>
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const suffix = query.toString();
  return suffix ? `${apiPath}?${suffix}` : apiPath;
}

function compactObject<T extends object>(value: T): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined)
  );
}

function assertApiIdentity(
  kind: string,
  expected: string,
  actual: string
): void {
  if (actual !== expected) {
    throw new ConductorApiError(
      `Conductor API returned mismatched ${kind} identity`
    );
  }
}

function assertMessageMembership(
  sessionId: string,
  messages: ConductorApiMessage[]
): void {
  if (messages.some((message) => message.sessionId !== sessionId)) {
    throw new ConductorApiError(
      "Conductor API returned a message from a different session"
    );
  }
}

async function readJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ConductorApiError(
      `Conductor API returned non-JSON (HTTP ${response.status})`,
      response.status,
      isRetryableStatus(response.status)
    );
  }
}

function conductorApiErrorMessage(payload: unknown, status: number): string {
  if (payload && typeof payload === "object") {
    const object = payload as Record<string, unknown>;
    for (const key of ["userMessage", "message", "error", "detail"]) {
      if (typeof object[key] === "string" && object[key]) {
        return `Conductor API request failed: ${object[key].slice(0, 500)}`;
      }
    }
  }
  return `Conductor API request failed: HTTP ${status}`;
}

function isRetryableStatus(status: number): boolean {
  return [408, 425, 429, 500, 502, 503, 504].includes(status);
}

function retryDelayMs(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter && /^\d+$/.test(retryAfter)) {
    return Math.min(Number(retryAfter) * 1000, 5_000);
  }
  return Math.min(250 * 2 ** attempt, 2_000);
}

function retryAfterHeaderMs(value: string | null): number {
  if (!value) return 0;
  const milliseconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 0;
}

function parsePositiveInteger(
  raw: string | undefined,
  fallback: number,
  name: string
): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConductorApiError(`${name} must be a positive integer`);
  }
  return value;
}

function parseNonnegativeInteger(
  raw: string | undefined,
  fallback: number,
  name: string
): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConductorApiError(`${name} must be a nonnegative integer`);
  }
  return value;
}
