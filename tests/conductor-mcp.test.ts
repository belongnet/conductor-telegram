import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  CONDUCTOR_MCP_READ_TOOLS,
  ConductorMcpClient,
  ConductorMcpError,
  conductorMcpConfigFromEnv,
} from "../src/integrations/conductor-mcp.js";

const IDENTITY = { userId: "user-1", organizationId: "org-1", authMethod: "api-key", apiKey: { id: "key-1" } };
const WORKSPACE = { id: "ws-1", name: "alpha", createdAt: "2026-12-01T00:00:00Z", deepLink: "conductor://ws-1", state: "ready" };

type Json = Record<string, unknown>;
type Handler = (args: Json) => Json | Promise<Json>;

const ok = (value: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value });

/** A stand-in for Conductor's hosted server: stateful Streamable HTTP, bearer auth, and tools defined per test. */
async function hostedMcp(tools: Record<string, Handler>, options: { token?: string } = {}) {
  const token = options.token ?? "secret";
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer }>();
  const calls: string[] = [];
  const headers: IncomingMessage["headers"][] = [];
  let notificationStream: ServerResponse | undefined;
  let down = false;
  const servers: McpServer[] = [];
  const register = (server: McpServer, name: string, handler: Handler): void => {
    server.registerTool(name, { description: name, inputSchema: { projectId: z.string().optional(), workspaceId: z.string().optional(),
      sessionId: z.string().optional(), messageId: z.string().optional(), limit: z.number().optional(), offset: z.number().optional(),
      after: z.string().optional(), message: z.string().optional() } }, async (args) => {
      calls.push(name);
      return await handler(args as Json) as any;
    });
  };
  const http = createServer(async (req, res) => {
    headers.push(req.headers);
    if (down) { res.writeHead(503).end("maintenance"); return; }
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end("unauthorized"); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const id = req.headers["mcp-session-id"];
    let session = typeof id === "string" ? sessions.get(id) : undefined;
    if (!session) {
      if (typeof id === "string") { res.writeHead(404).end(); return; }
      const server = new McpServer({ name: "conductor-api", version: "test" }, { capabilities: { tools: { listChanged: true } } });
      for (const [name, handler] of Object.entries(tools)) register(server, name, handler);
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sessionId) => { sessions.set(sessionId, { transport, server }); },
      });
      servers.push(server);
      await server.connect(transport);
      session = { transport, server };
    }
    if (req.method === "GET") notificationStream = res;
    await session.transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  return {
    url, calls, headers, servers,
    setDown(value: boolean) { down = value; },
    async addTool(name: string, handler: Handler) {
      // The SDK opens the notification stream independently of the initial tools/list POST.
      // This server has no event store, so a notification sent before GET connects is lost.
      for (let attempt = 0; attempt < 100 && !notificationStream?.headersSent; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(notificationStream?.headersSent && notificationStream.statusCode === 200, "MCP notification stream did not open");
      for (const server of servers) register(server, name, handler);
    },
    async close() {
      for (const server of servers) await server.close().catch(() => undefined);
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

const client = (url: string, extra: { timeoutMs?: number; apiKey?: string; identity?: Json | null } = {}) => new ConductorMcpClient(
  { url, apiKey: extra.apiKey ?? "secret", timeoutMs: extra.timeoutMs ?? 2_000 },
  { expectedIdentity: () => extra.identity === null ? undefined : (extra.identity ?? { userId: "user-1", organizationId: "org-1" }) as any },
);

test("MCP config follows the API origin, stays HTTPS, and can be switched off", () => {
  assert.equal(conductorMcpConfigFromEnv({}), null);
  assert.equal(conductorMcpConfigFromEnv({ CONDUCTOR_API_KEY: "k" })?.url, "https://api.conductor.build/mcp");
  assert.equal(conductorMcpConfigFromEnv({ CONDUCTOR_API_KEY: "k", CONDUCTOR_API_BASE_URL: "https://api.example.test/v0/" })?.url,
    "https://api.example.test/mcp");
  assert.equal(conductorMcpConfigFromEnv({ CONDUCTOR_API_TOKEN: "k", CONDUCTOR_MCP_URL: "http://127.0.0.1:9/mcp" })?.url, "http://127.0.0.1:9/mcp");
  assert.equal(conductorMcpConfigFromEnv({ CONDUCTOR_API_KEY: "k", TELEGRAM_CONDUCTOR_MCP: "off" }), null);
  assert.equal(conductorMcpConfigFromEnv({ CONDUCTOR_API_KEY: "k", CONDUCTOR_MCP_URL: "off" }), null);
  for (const url of ["http://mcp.example.test/mcp", "https://user:pw@mcp.example.test/mcp", "https://mcp.example.test/mcp?x=1", "nope"]) {
    assert.throws(() => conductorMcpConfigFromEnv({ CONDUCTOR_API_KEY: "k", CONDUCTOR_MCP_URL: url }), ConductorMcpError);
  }
  assert.equal(conductorMcpConfigFromEnv({ CONDUCTOR_API_KEY: "k", CONDUCTOR_MCP_TIMEOUT_MS: "999999" })?.timeoutMs, 10_000);
});

test("MCP reads are typed, identity-checked, and limited to read tools", async () => {
  const server = await hostedMcp({
    whoami: () => ok(IDENTITY),
    list_models: () => ok({ agents: [{ agent: "claude", configured: true, models: ["opus-5-5-1m"], efforts: ["high"], fastModeModels: [], defaultModel: "opus-5-5-1m" }] }),
    list_projects: ({ offset }) => ok(offset ? { data: [{ id: "p-2", name: "two", gitRemote: "g2" }], offset: 1, hasMore: false }
      : { data: [{ id: "p-1", name: "one", gitRemote: "g1" }], offset: 0, hasMore: true }),
    get_workspace: ({ workspaceId }) => ok({ ...WORKSPACE, id: workspaceId as string }),
    send_message: () => ok({ messageId: "m-1", state: "queued" }),
    create_workspace: () => ok({ workspaceId: "ws-9", sessionId: "s-9", deepLink: "x" }),
  });
  try {
    const mcp = client(server.url);
    assert.deepEqual(await mcp.availableTools(), ["whoami", "list_models", "list_projects", "get_workspace"]);
    assert.equal((await mcp.listModels())[0]?.defaultModel, "opus-5-5-1m");
    assert.deepEqual((await mcp.listProjects()).map((project) => project.id), ["p-1", "p-2"]);
    assert.equal((await mcp.getWorkspace("ws-7")).id, "ws-7");
    // Mutation tools are invisible and uncallable, even when the server offers them.
    await assert.rejects((mcp as any).call("send_message", { sessionId: "s", message: "hi" }, z.unknown()),
      (error: ConductorMcpError) => error.kind === "unsupported");
    assert.ok(!server.calls.includes("send_message") && !server.calls.includes("create_workspace"));
    assert.ok(!CONDUCTOR_MCP_READ_TOOLS.some((tool) => /create|send|cancel|archive|rename|set_|delete/.test(tool)));
    assert.ok(server.headers.every((header) => header["user-agent"] === "conductor-telegram"));
    assert.equal(server.calls.filter((name) => name === "whoami").length, 1, "identity is checked once per connection");
    await mcp.close();
  } finally {
    await server.close();
  }
});

test("MCP answers that break the contract or belong to someone else are refused", async () => {
  const server = await hostedMcp({
    whoami: () => ok(IDENTITY),
    get_workspace: () => ok({ ...WORKSPACE, id: "ws-other" }),
    get_session_status: () => ok({ workspaceId: "ws-1", sessionId: "s-1", status: "sleepy", updatedAt: "now" }),
    get_workspace_status: () => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ userMessage: "Workspace not found", code: "NOT_FOUND" }) }] }),
    list_messages: () => ok({ data: [{ id: "m", sessionId: "s-other", sessionIndex: 0, type: "assistant", content: "x", receivedAt: "now" }], offset: 0, hasMore: false }),
  });
  try {
    const mcp = client(server.url);
    await assert.rejects(mcp.getWorkspace("ws-1"), (error: ConductorMcpError) => error.kind === "contract");
    await assert.rejects(mcp.getSessionStatus("s-1"), (error: ConductorMcpError) => error.kind === "contract");
    await assert.rejects(mcp.listMessages({ sessionId: "s-1" }), (error: ConductorMcpError) => error.kind === "contract");
    await assert.rejects(mcp.getWorkspaceStatus("ws-1"),
      (error: ConductorMcpError) => error.kind === "rejected" && error.code === "NOT_FOUND" && /Workspace not found/.test(error.message));
    await mcp.close();

    const stranger = client(server.url, { identity: { userId: "user-2", organizationId: "org-1" } });
    await assert.rejects(stranger.getWorkspace("ws-1"), (error: ConductorMcpError) => error.kind === "identity");
    const scoped = client(server.url, { identity: { userId: "user-1", organizationId: "org-1", workspaceId: "ws-1" } });
    await assert.rejects(scoped.getWorkspace("ws-1"), (error: ConductorMcpError) => error.kind === "identity");
  } finally {
    await server.close();
  }
});

test("MCP outages are reported as unavailable and the next call reconnects", async () => {
  let slow = false;
  const server = await hostedMcp({
    whoami: () => ok(IDENTITY),
    get_workspace: async ({ workspaceId }) => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 1_000));
      return ok({ ...WORKSPACE, id: workspaceId as string });
    },
  });
  try {
    const mcp = client(server.url, { timeoutMs: 300 });
    assert.equal((await mcp.getWorkspace("ws-1")).id, "ws-1");
    server.setDown(true);
    await assert.rejects(mcp.getWorkspace("ws-1"), (error: ConductorMcpError) => error.kind === "unavailable");
    server.setDown(false);
    assert.equal((await mcp.getWorkspace("ws-2")).id, "ws-2");
    assert.equal(mcp.connections, 2);
    slow = true;
    await assert.rejects(mcp.getWorkspace("ws-3"), (error: ConductorMcpError) => error.kind === "unavailable");
    slow = false;
    await mcp.close();

    const unauthorized = client(server.url, { apiKey: "wrong" });
    await assert.rejects(unauthorized.whoami(), (error: ConductorMcpError) => error.kind === "unavailable");
  } finally {
    await server.close();
  }
});

test("MCP tool discovery follows the server's list_changed notifications", async () => {
  const server = await hostedMcp({ whoami: () => ok(IDENTITY) });
  const mcp = client(server.url, { identity: null });
  try {
    assert.deepEqual(await mcp.availableTools(), ["whoami"]);
    await server.addTool("list_sections", () => ok({ data: [{ id: "sec-1", name: "Backend", workspaceIds: ["ws-1"] }], offset: 0, hasMore: false }));
    for (let attempt = 0; attempt < 50 && !(await mcp.supports("list_sections")); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(await mcp.supports("list_sections"));
    assert.equal((await mcp.listSections())[0]?.name, "Backend");
  } finally {
    await mcp.close();
    await server.close();
  }
});
