import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ApiMessageSchema,
  IdentitySchema,
  MessagePageSchema,
  PreviewSchema,
  ProjectPageSchema,
  ProjectSchema,
  SectionPageSchema,
  SessionPageSchema,
  SessionSchema,
  SessionStatusSchema,
  WorkspacePageSchema,
  WorkspaceSchema,
  WorkspaceStatusSchema,
  type ConductorApiIdentity,
  type ConductorApiMessage,
  type ConductorApiPreview,
  type ConductorApiProject,
  type ConductorApiSection,
  type ConductorApiSession,
  type ConductorApiSessionStatus,
  type ConductorApiWorkspace,
  type ConductorApiWorkspaceStatus,
} from "./conductor-api.js";

/**
 * Conductor's hosted MCP server, used only for reads.
 *
 * The gateway mutates Conductor through the native API alone, whose retry rules it already reconciles against. A
 * mutation whose response is lost is never retried through another transport, and the surest way to keep that true is
 * for this client to be unable to send one: only the tools below can be called, whatever the server offers.
 */
export const CONDUCTOR_MCP_READ_TOOLS = [
  "whoami",
  "list_models",
  "list_projects",
  "get_project",
  "list_project_workspaces",
  "get_workspace",
  "get_workspace_status",
  "list_workspace_sessions",
  "get_session",
  "get_session_status",
  "list_messages",
  "get_message",
  "list_sections",
  "get_workspace_preview",
] as const;
export type ConductorMcpReadTool = (typeof CONDUCTOR_MCP_READ_TOOLS)[number];

const DEFAULT_MCP_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/** One agent's models as `list_models` reports them. Only agents with `configured: true` can run. */
export const AgentModelsSchema = z.object({
  agent: z.string().min(1),
  configured: z.boolean().default(false),
  models: z.array(z.string().min(1)).default([]),
  efforts: z.array(z.string().min(1)).default([]),
  fastModeModels: z.array(z.string().min(1)).default([]),
  defaultModel: z.string().optional(),
  defaultEffort: z.string().optional(),
});
export const ModelListSchema = z.object({ agents: z.array(AgentModelsSchema) });
export type ConductorAgentModels = z.infer<typeof AgentModelsSchema>;

/**
 * Why a call failed, in the terms a caller acts on: `unavailable` is an outage, and an equivalent API read may stand
 * in; `rejected` is Conductor's own answer (a missing workspace stays missing over the API); `contract` and
 * `identity` mean the server cannot be trusted for this gateway, so it is set aside rather than retried.
 */
export type ConductorMcpFailure = "unavailable" | "rejected" | "contract" | "identity" | "unsupported";

export class ConductorMcpError extends Error {
  constructor(
    message: string,
    readonly kind: ConductorMcpFailure,
    readonly code?: string
  ) {
    super(message);
    this.name = "ConductorMcpError";
  }
}

export interface ConductorMcpConfig {
  url: string;
  apiKey: string;
  timeoutMs?: number;
  /** Requests are attributed like the API client's when the gateway itself runs in a Conductor session. */
  attributedSessionId?: string;
}

/** Who the native API says this key belongs to. Every MCP connection must prove the same identity before it is used. */
export interface ExpectedConductorIdentity { userId: string; organizationId?: string | null; workspaceId?: string | null }

/** The hosted server lives beside the API: `https://api.conductor.build/mcp`. An explicit URL wins; `off` disables it. */
export function conductorMcpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ConductorMcpConfig | null {
  const explicit = env.CONDUCTOR_MCP_URL?.trim();
  if (explicit?.toLowerCase() === "off" || env.TELEGRAM_CONDUCTOR_MCP?.trim().toLowerCase() === "off") return null;
  const apiKey = env.CONDUCTOR_API_KEY?.trim() || env.CONDUCTOR_API_TOKEN?.trim() || "";
  if (!apiKey) return null;
  let url: URL;
  try {
    url = new URL(explicit || `${new URL(env.CONDUCTOR_API_BASE_URL?.trim() || env.CONDUCTOR_API_URL?.trim() || "https://api.conductor.build").origin}/mcp`);
  } catch {
    throw new ConductorMcpError("CONDUCTOR_MCP_URL is not a valid URL", "contract");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new ConductorMcpError("CONDUCTOR_MCP_URL must be an HTTPS URL without credentials, query, or fragment", "contract");
  }
  const timeout = Number(env.CONDUCTOR_MCP_TIMEOUT_MS ?? DEFAULT_MCP_TIMEOUT_MS);
  return {
    url: url.toString(),
    apiKey,
    timeoutMs: Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 60_000 ? timeout : DEFAULT_MCP_TIMEOUT_MS,
    attributedSessionId: env.CONDUCTOR_SESSION_ID?.trim() || undefined,
  };
}

interface Connection {
  client: Client;
  tools: Set<string>;
}

export interface ConductorMcpClientOptions {
  /** Read at each connection, so a gateway that learns its identity after startup still verifies the first session. */
  expectedIdentity?: () => ExpectedConductorIdentity | undefined;
  connector?: (config: ConductorMcpConfig) => Promise<Client>;
}

/** A typed, validated, read-only client for Conductor's hosted MCP server. */
export class ConductorMcpClient {
  private connection?: Promise<Connection>;
  private readonly timeoutMs: number;
  private readonly connector: (config: ConductorMcpConfig) => Promise<Client>;
  /** Connections opened so far; diagnostics use it to show reconnect churn. */
  connections = 0;

  constructor(private readonly config: ConductorMcpConfig, private readonly options: ConductorMcpClientOptions = {}) {
    this.timeoutMs = config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    this.connector = options.connector ?? connectStreamableHttp;
  }

  /** The read tools this server offers right now. Discovered at connection and refreshed when the server says so. */
  async availableTools(): Promise<ConductorMcpReadTool[]> {
    const { tools } = await this.connect();
    return CONDUCTOR_MCP_READ_TOOLS.filter((name) => tools.has(name));
  }

  async supports(tool: ConductorMcpReadTool): Promise<boolean> {
    return (await this.connect()).tools.has(tool);
  }

  whoami(): Promise<ConductorApiIdentity> {
    return this.call("whoami", {}, IdentitySchema);
  }

  async listModels(): Promise<ConductorAgentModels[]> {
    return (await this.call("list_models", {}, ModelListSchema)).agents;
  }

  listProjects(): Promise<ConductorApiProject[]> {
    return this.walk("list_projects", {}, ProjectPageSchema);
  }

  async getProject(projectId: string): Promise<ConductorApiProject> {
    return expectIdentity("project", projectId, await this.call("get_project", { projectId }, ProjectSchema));
  }

  listProjectWorkspaces(projectId: string): Promise<ConductorApiWorkspace[]> {
    return this.walk("list_project_workspaces", { projectId }, WorkspacePageSchema);
  }

  async getWorkspace(workspaceId: string): Promise<ConductorApiWorkspace> {
    return expectIdentity("workspace", workspaceId, await this.call("get_workspace", { workspaceId }, WorkspaceSchema));
  }

  async getWorkspaceStatus(workspaceId: string): Promise<ConductorApiWorkspaceStatus> {
    const status = await this.call("get_workspace_status", { workspaceId }, WorkspaceStatusSchema);
    if (status.workspaceId !== workspaceId) throw new ConductorMcpError("Conductor MCP returned another workspace's status", "contract");
    return status;
  }

  listWorkspaceSessions(workspaceId: string): Promise<ConductorApiSession[]> {
    return this.walk("list_workspace_sessions", { workspaceId }, SessionPageSchema);
  }

  async getSession(sessionId: string): Promise<ConductorApiSession> {
    return expectIdentity("session", sessionId, await this.call("get_session", { sessionId }, SessionSchema));
  }

  async getSessionStatus(sessionId: string): Promise<ConductorApiSessionStatus> {
    const status = await this.call("get_session_status", { sessionId }, SessionStatusSchema);
    if (status.sessionId !== sessionId) throw new ConductorMcpError("Conductor MCP returned another session's status", "contract");
    return status;
  }

  async listMessages(input: { sessionId: string; after?: string; limit?: number; offset?: number }): Promise<ConductorApiMessage[]> {
    const page = await this.call("list_messages", {
      sessionId: input.sessionId,
      limit: Math.max(1, Math.min(input.limit ?? PAGE_SIZE, PAGE_SIZE)),
      ...(input.after ? { after: input.after } : {}),
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
    }, MessagePageSchema);
    if (page.data.some((message) => message.sessionId !== input.sessionId)) {
      throw new ConductorMcpError("Conductor MCP returned a message from a different session", "contract");
    }
    return page.data;
  }

  async getMessage(messageId: string): Promise<ConductorApiMessage> {
    return expectIdentity("message", messageId, await this.call("get_message", { messageId }, ApiMessageSchema));
  }

  listSections(): Promise<ConductorApiSection[]> {
    return this.walk("list_sections", {}, SectionPageSchema);
  }

  async getWorkspacePreview(workspaceId: string): Promise<ConductorApiPreview> {
    return (await this.call("get_workspace_preview", { workspaceId }, PreviewSchema)).preview;
  }

  async close(): Promise<void> {
    const pending = this.connection;
    this.connection = undefined;
    if (!pending) return;
    try { await (await pending).client.close(); } catch { /* Already closed or never opened. */ }
  }

  private async walk<T>(tool: ConductorMcpReadTool, args: Record<string, unknown>,
    schema: z.ZodType<{ data: T[]; offset: number; hasMore: boolean }, z.ZodTypeDef, unknown>): Promise<T[]> {
    const items: T[] = [];
    for (let page = 0, offset = 0; page < MAX_PAGES; page += 1) {
      const result = await this.call(tool, { ...args, limit: PAGE_SIZE, offset }, schema);
      items.push(...result.data);
      if (!result.hasMore || !result.data.length) return items;
      offset += result.data.length;
    }
    throw new ConductorMcpError(`Conductor MCP ${tool} pagination exceeded ${MAX_PAGES} pages`, "contract");
  }

  /** Calls one allowlisted read tool and validates what it returns against the API's own contract. */
  async call<T>(tool: ConductorMcpReadTool, args: Record<string, unknown>, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
    if (!(CONDUCTOR_MCP_READ_TOOLS as readonly string[]).includes(tool)) {
      throw new ConductorMcpError(`${tool} is not a read tool; Conductor mutations use the native API`, "unsupported");
    }
    const connection = await this.connect();
    if (!connection.tools.has(tool)) throw new ConductorMcpError(`Conductor MCP does not offer ${tool}`, "unsupported");
    let result: Awaited<ReturnType<Client["callTool"]>>;
    try {
      result = await connection.client.callTool({ name: tool, arguments: args }, undefined, { timeout: this.timeoutMs });
    } catch (error) {
      // A broken session is rebuilt on the next call rather than reused.
      this.reset(connection);
      throw new ConductorMcpError(`Conductor MCP ${tool} failed: ${safeMessage(error)}`, "unavailable");
    }
    if (result.isError) {
      const detail = toolError(result.content);
      throw new ConductorMcpError(`Conductor MCP ${tool}: ${detail.message}`, detail.transient ? "unavailable" : "rejected", detail.code);
    }
    const payload = result.structuredContent ?? parseTextContent(result.content);
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new ConductorMcpError(`Conductor MCP ${tool} response did not match its contract: ${parsed.error.issues
        .slice(0, 3).map((issue) => `${issue.path.join(".") || "response"}: ${issue.message}`).join("; ")}`, "contract");
    }
    return parsed.data;
  }

  private connect(): Promise<Connection> {
    if (!this.connection) {
      const pending = (async (): Promise<Connection> => {
        let client: Client;
        try { client = await this.connector(this.config); }
        catch (error) { throw new ConductorMcpError(`Conductor MCP unreachable: ${safeMessage(error)}`, "unavailable"); }
        const connection: Connection = { client, tools: new Set() };
        try {
          connection.tools = await listToolNames(client, this.timeoutMs);
        } catch (error) {
          await client.close().catch(() => undefined);
          throw new ConductorMcpError(`Conductor MCP tool discovery failed: ${safeMessage(error)}`, "unavailable");
        }
        const expected = this.options.expectedIdentity?.();
        if (expected) {
          try { await verifyIdentity(client, connection.tools, expected, this.timeoutMs); }
          catch (error) { await client.close().catch(() => undefined); throw error; }
        }
        this.connections += 1;
        // The server says when its tools change. A failed refresh keeps the last list: a tool that disappeared fails
        // on its own call, and one that appeared waits for the next connection.
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          try { connection.tools = await listToolNames(client, this.timeoutMs); } catch { /* Keep the last list. */ }
        });
        client.onclose = () => this.reset(connection);
        return connection;
      })();
      this.connection = pending;
      pending.catch(() => { if (this.connection === pending) this.connection = undefined; });
    }
    return this.connection;
  }

  private reset(connection: Connection): void {
    void this.connection?.then((current) => {
      if (current !== connection) return;
      this.connection = undefined;
      connection.client.close().catch(() => undefined);
    }, () => undefined);
  }
}

/** A server that cannot say who it is, or says someone else, is never read from: its answers would cross organizations. */
async function verifyIdentity(client: Client, tools: Set<string>, expected: ExpectedConductorIdentity, timeout: number): Promise<void> {
  if (!tools.has("whoami")) throw new ConductorMcpError("Conductor MCP cannot confirm which organization it serves", "identity");
  let result: Awaited<ReturnType<Client["callTool"]>>;
  try { result = await client.callTool({ name: "whoami", arguments: {} }, undefined, { timeout }); }
  catch (error) { throw new ConductorMcpError(`Conductor MCP whoami failed: ${safeMessage(error)}`, "unavailable"); }
  const parsed = IdentitySchema.safeParse(result.isError ? undefined : result.structuredContent ?? parseTextContent(result.content));
  if (!parsed.success) throw new ConductorMcpError("Conductor MCP whoami did not return an identity", "identity");
  const actual = parsed.data;
  if (actual.userId !== expected.userId || (actual.workspaceId ?? null) !== (expected.workspaceId ?? null)
    || (expected.organizationId && actual.organizationId !== expected.organizationId)) {
    throw new ConductorMcpError("Conductor MCP identity differs from the API identity", "identity");
  }
}

async function listToolNames(client: Client, timeout: number): Promise<Set<string>> {
  const names = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await client.listTools(cursor ? { cursor } : {}, { timeout });
    for (const tool of result.tools) names.add(tool.name);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return names;
}

async function connectStreamableHttp(config: ConductorMcpConfig): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: {
      redirect: "error",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "User-Agent": "conductor-telegram",
        ...(config.attributedSessionId ? { "X-Conductor-Session-Id": config.attributedSessionId } : {}),
      },
    },
    // Reads are short and retried by the caller's fallback, so a dropped notification stream is not chased forever.
    reconnectionOptions: { maxReconnectionDelay: 30_000, initialReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 2, maxRetries: 2 },
  });
  const client = new Client({ name: "conductor-telegram", version: "1.0.0" });
  await client.connect(transport, { timeout: config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS });
  return client;
}

function parseTextContent(content: unknown): unknown {
  const text = Array.isArray(content) ? content.find((part: any) => part?.type === "text")?.text : undefined;
  if (typeof text !== "string") return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Conductor reports a tool failure as JSON text: `{userMessage, code}`. A rate limit or server fault is an outage. */
function toolError(content: unknown): { message: string; code?: string; transient: boolean } {
  const parsed = parseTextContent(content) as { userMessage?: unknown; code?: unknown; message?: unknown } | undefined;
  const code = typeof parsed?.code === "string" ? parsed.code : undefined;
  const raw = typeof parsed?.userMessage === "string" ? parsed.userMessage
    : typeof parsed?.message === "string" ? parsed.message
    : Array.isArray(content) ? String((content as any[]).find((part) => part?.type === "text")?.text ?? "tool error") : "tool error";
  return {
    message: raw.slice(0, 300),
    code,
    transient: /RATE_LIMIT|TOO_MANY|UNAVAILABLE|TIMEOUT|INTERNAL/i.test(code ?? "") || /rate limit|temporarily|timed out/i.test(raw),
  };
}

function expectIdentity<T extends { id: string }>(kind: string, expected: string, value: T): T {
  if (value.id !== expected) throw new ConductorMcpError(`Conductor MCP returned mismatched ${kind} identity`, "contract");
  return value;
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/\s+/g, " ").slice(0, 300);
}
