import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb, closeDb } from "../src/store/db.js";
import { GatewayStore } from "../src/cloud/store.js";
import { ConductorReads } from "../src/cloud/reads.js";
import { ModelCatalog, providerLabel } from "../src/cloud/models.js";
import { DEFAULT_PROVIDERS, type Provider } from "../src/cloud/engine.js";
import { ConductorMcpError, type ConductorMcpClient } from "../src/integrations/conductor-mcp.js";
import { ConductorApiError, type ConductorApiClient } from "../src/integrations/conductor-api.js";

const WORKSPACE = { id: "ws-1", name: "alpha", createdAt: "2026-12-01T00:00:00Z", deepLink: "conductor://ws-1" };
const LIVE = [
  { agent: "claude", configured: true, models: ["fable-5-2", "opus-5-5-1m", "haiku-4-5"], efforts: ["low", "medium", "high", "xhigh", "max"],
    fastModeModels: ["opus-5-5-1m"], defaultModel: "opus-5-5-1m", defaultEffort: "high" },
  { agent: "codex", configured: true, models: ["gpt-6.2-sol", "gpt-6.3-astra"], efforts: ["low", "medium", "high", "xhigh"], fastModeModels: [], defaultModel: "gpt-6.2-sol" },
  { agent: "cursor", configured: false, models: ["grok-4.7"], efforts: [], fastModeModels: [] },
  { agent: "antigravity", configured: true, models: ["gemini-4"], efforts: [], fastModeModels: [] },
];

function withStore(fn: (store: GatewayStore) => Promise<void>): Promise<void> {
  closeDb();
  const dir = mkdtempSync(path.join(os.tmpdir(), "ct-models-"));
  const store = new GatewayStore(getDb(path.join(dir, "state.db")));
  return fn(store).finally(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });
}

function fakes(mcp: Partial<Record<keyof ConductorMcpClient, unknown>>, api: Record<string, unknown> = {}) {
  const apiCalls: string[] = [];
  const apiClient = new Proxy(api, {
    get(target, property) {
      if (property in target) return (...args: unknown[]) => { apiCalls.push(String(property)); return (target as any)[property](...args); };
      return undefined;
    },
  }) as unknown as ConductorApiClient;
  return { mcp: mcp as unknown as ConductorMcpClient, api: apiClient, apiCalls };
}

test("reads go to MCP first and fall back to the API only for outages", async () => {
  let now = 1_000;
  let mcpUp = true;
  const mcpCalls: string[] = [];
  const { mcp, api, apiCalls } = fakes({
    getWorkspace: async (id: string) => {
      mcpCalls.push(id);
      if (!mcpUp) throw new ConductorMcpError("Conductor MCP get_workspace failed: fetch failed", "unavailable");
      if (id === "missing") throw new ConductorMcpError("Conductor MCP get_workspace: Workspace not found", "rejected", "NOT_FOUND");
      if (id === "odd") throw new ConductorMcpError("Conductor MCP get_workspace: Invalid input", "rejected", "BAD_REQUEST");
      return { ...WORKSPACE, id, name: "via mcp" };
    },
  }, { getWorkspace: async (id: string) => ({ ...WORKSPACE, id, name: "via api" }) });
  const reads = new ConductorReads(api, mcp, () => now);
  assert.equal((await reads.workspace("ws-1")).name, "via mcp");
  await assert.rejects(reads.workspace("missing"), (error: ConductorApiError) => error.status === 404 && /Workspace not found/.test(error.message));
  assert.deepEqual(apiCalls, [], "Conductor's own 'not found' is an answer, not an outage");
  assert.equal((await reads.workspace("odd")).name, "via api", "other refusals are checked against the API");
  assert.equal(reads.status().state, "ok");

  mcpUp = false;
  assert.equal((await reads.workspace("ws-2")).name, "via api");
  assert.equal(reads.status().state, "degraded");
  const before = mcpCalls.length;
  assert.equal((await reads.workspace("ws-3")).name, "via api");
  assert.equal(mcpCalls.length, before, "a degraded MCP is skipped until its cooldown ends");
  mcpUp = true;
  now += 61_000;
  assert.equal((await reads.workspace("ws-4")).name, "via mcp");
  assert.equal(reads.status().state, "ok");
  assert.ok(reads.status().fallbacks >= 2);
});

test("an MCP server that cannot prove its organization is set aside for longer", async () => {
  let now = 0;
  const { mcp, api } = fakes({
    getWorkspace: async () => { throw new ConductorMcpError("Conductor MCP identity differs from the API identity", "identity"); },
    listModels: async () => LIVE,
  }, { getWorkspace: async (id: string) => ({ ...WORKSPACE, id }) });
  const reads = new ConductorReads(api, mcp, () => now);
  await reads.workspace("ws-1");
  assert.equal(reads.status().state, "disabled");
  now += 5 * 60_000;
  assert.equal(await reads.models(), null, "no model list from a server set aside");
  now += 30 * 60_000;
  assert.equal((await reads.models())?.length, 4);
  assert.equal(new ConductorReads(api, null).status().state, "off");
});

test("the model catalog puts favorites first, then the configured fallback order, and validates choices", () => withStore(async (store) => {
  const { mcp, api } = fakes({ listModels: async () => LIVE }, {
    listFavoriteModels: async () => [
      { agent: "codex", model: "gpt-6.2-sol", effort: "xhigh" },
      { agent: "claude", model: "opus-5-5-1m", effort: "high", fastMode: true },
      { agent: "cursor", model: "grok-4.7" },
      { agent: "claude", model: "retired-model" },
    ],
  });
  const providers: Provider[] = [{ agent: "claude", model: "fable-5-2", effort: "high" }, { agent: "codex", model: "gpt-6.2-sol", effort: "high" }];
  const catalog = new ModelCatalog(store, new ConductorReads(api, mcp), providers);
  const snapshot = await catalog.snapshot();
  assert.equal(snapshot.source, "conductor");
  assert.deepEqual(snapshot.agents.map((agent) => agent.agent), ["claude", "codex"], "unconfigured and unsupported agents are hidden");
  assert.deepEqual(snapshot.favorites.map(providerLabel), ["codex · gpt-6.2-sol · xhigh", "claude · opus-5-5-1m · high · fast"]);
  const choices = catalog.choices(snapshot);
  assert.deepEqual(choices.slice(0, 4).map(providerLabel), [
    "codex · gpt-6.2-sol · xhigh", "claude · opus-5-5-1m · high · fast", "claude · fable-5-2 · high", "codex · gpt-6.2-sol · high",
  ]);
  assert.ok(choices.some((choice) => choice.model === "haiku-4-5"));
  assert.equal(catalog.primary.model, "fable-5-2", "the configured default is untouched by favorites");

  assert.deepEqual(catalog.validate(snapshot, { agent: "claude", model: "opus-5-5-1m", effort: "max", fastMode: true }),
    { ok: true, provider: { agent: "claude", model: "opus-5-5-1m", effort: "max", fastMode: true } });
  assert.match((catalog.validate(snapshot, { agent: "claude", model: "fable-5-2", fastMode: true }) as any).reason, /no fast mode/);
  assert.match((catalog.validate(snapshot, { agent: "codex", model: "gpt-6.2-sol", effort: "max" }) as any).reason, /low, medium, high, xhigh/);
  assert.match((catalog.validate(snapshot, { agent: "cursor", model: "grok-4.7" }) as any).reason, /not set up/);
  assert.match((catalog.validate(snapshot, { agent: "antigravity", model: "gemini-4" }) as any).reason, /not an agent this gateway can run/);
  assert.equal((catalog.validate(snapshot, { agent: "codex", model: "gpt-6.2-sol" }) as any).provider.effort, "high");
}));

test("without MCP the catalog serves Conductor's last list, then the configured providers", () => withStore(async (store) => {
  let now = 0;
  let live: typeof LIVE | null = LIVE;
  const { mcp, api } = fakes({
    listModels: async () => { if (!live) throw new ConductorMcpError("down", "unavailable"); return live; },
  }, { listFavoriteModels: async () => { throw new ConductorApiError("down", 503, true); } });
  const reads = new ConductorReads(api, mcp, () => now);
  const catalog = new ModelCatalog(store, reads, DEFAULT_PROVIDERS, () => now);
  assert.equal((await catalog.snapshot()).source, "conductor");
  live = null;
  now += 11 * 60_000;
  const stale = await catalog.snapshot();
  assert.equal(stale.source, "conductor");
  assert.equal(stale.stale, true);

  store.clear("model-catalog");
  const fallback = await catalog.snapshot({ fresh: true });
  assert.equal(fallback.source, "gateway");
  assert.deepEqual(catalog.choices(fallback).map((choice) => `${choice.agent}:${choice.model}`),
    DEFAULT_PROVIDERS.map((provider) => `${provider.agent}:${provider.model}`), "exactly the configured providers, in order");
  assert.equal(catalog.validate(fallback, { agent: "claude", model: "haiku-4-5" }).ok, false);
}));

test("disabled providers disappear from live, cached, and stale choices, including favorites", () => withStore(async store => {
  const { mcp, api } = fakes({ listModels: async () => LIVE }, {
    listFavoriteModels: async () => [{ agent: "codex", model: "gpt-6.2-sol", effort: "high" }],
  });
  const original = await new ModelCatalog(store, new ConductorReads(api, mcp), DEFAULT_PROVIDERS).snapshot();
  assert.equal(original.favorites.length, 1);
  const providers = DEFAULT_PROVIDERS.filter(p => p.agent === "claude");
  const restricted = new ModelCatalog(store, new ConductorReads(api, mcp), providers);
  const offline = new ModelCatalog(store, new ConductorReads(api, null), providers);
  for (const snapshot of [restricted.peek(), await restricted.snapshot(), await offline.snapshot({ fresh: true }),
    await restricted.snapshot({ fresh: true })]) {
    assert.deepEqual(snapshot.agents.map(a => a.agent), ["claude"]);
    assert.deepEqual(snapshot.favorites, []);
    assert.ok(restricted.choices(snapshot).every(p => p.agent === "claude"));
  }
  assert.equal(restricted.validate(original, original.favorites[0]).ok, false);
}));
