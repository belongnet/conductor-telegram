import type { ConductorAgentModels } from "../integrations/conductor-mcp.js";
import type { ConductorApiFavoriteModel } from "../integrations/conductor-api.js";
import type { Provider } from "./engine.js";
import type { ConductorReads } from "./reads.js";
import type { GatewayStore } from "./store.js";

/** The agents this gateway knows how to launch, recover, and review with. Conductor may offer more. */
export const SUPPORTED_AGENTS: ReadonlyArray<Provider["agent"]> = ["claude", "codex", "cursor"];
const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_KEY = "model-catalog";

export interface AgentCatalog {
  agent: Provider["agent"];
  models: string[];
  efforts: string[];
  fastModeModels: string[];
  defaultModel?: string;
  defaultEffort?: string;
}

export interface ModelCatalogSnapshot {
  /** `conductor` when the list came from Conductor; `gateway` when only the configured providers are known. */
  source: "conductor" | "gateway";
  at: number;
  /** A Conductor list that could not be refreshed is still served, and says how old it is. */
  stale?: boolean;
  agents: AgentCatalog[];
  favorites: Provider[];
}

export const supportedAgent = (agent: string): agent is Provider["agent"] => (SUPPORTED_AGENTS as readonly string[]).includes(agent);

/** `claude · opus-5-5-1m · high · fast`: how a model reads on cards, pickers, and confirmations. */
export function providerLabel(provider: Pick<Provider, "agent" | "model"> & { effort?: string; fastMode?: boolean }): string {
  return [provider.agent, provider.model, provider.agent === "cursor" ? "" : provider.effort ?? "", provider.fastMode ? "fast" : ""]
    .filter(Boolean).join(" · ");
}

export function sameProvider(a: Pick<Provider, "agent" | "model" | "effort"> & { fastMode?: boolean },
  b: Pick<Provider, "agent" | "model" | "effort"> & { fastMode?: boolean }): boolean {
  return a.agent === b.agent && a.model === b.model && (a.agent === "cursor" || a.effort === b.effort) && !!a.fastMode === !!b.fastMode;
}

/**
 * What can be launched, discovered live from Conductor and remembered across restarts.
 *
 * Choosing a model changes only the new workspace or thread it is chosen for. The gateway's configured default and
 * its fallback order stay as configured, and recovery still walks that order when a chosen model cannot run.
 */
export class ModelCatalog {
  private refreshing?: Promise<ModelCatalogSnapshot>;

  constructor(
    private readonly store: GatewayStore,
    private readonly reads: ConductorReads,
    readonly providers: Provider[],
    private readonly now: () => number = Date.now
  ) {}

  /** The configured default: what a launch uses unless the owner picks something else. */
  get primary(): Provider {
    return this.providers[0];
  }

  private enabled(agent: string): boolean {
    return this.providers.some(provider => provider.agent === agent);
  }

  /** A restart can narrow the provider allowlist while a previous catalog is still fresh. */
  private cached(): ModelCatalogSnapshot | undefined {
    const snapshot = this.store.get<ModelCatalogSnapshot>(CATALOG_KEY);
    if (!snapshot) return undefined;
    if (snapshot.source === "gateway") return this.gatewaySnapshot(snapshot.favorites, snapshot.at);
    return { ...snapshot, agents: snapshot.agents.filter(a => this.enabled(a.agent)),
      favorites: snapshot.favorites.filter(f => this.enabled(f.agent)) };
  }

  async snapshot(options: { fresh?: boolean } = {}): Promise<ModelCatalogSnapshot> {
    const cached = this.cached();
    if (cached && !options.fresh && this.now() - cached.at < CATALOG_TTL_MS) return cached;
    this.refreshing ??= this.refresh(cached).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  /** The last known list without asking anyone; for renders that must not wait on the network. */
  peek(): ModelCatalogSnapshot {
    return this.cached() ?? this.gatewaySnapshot([], 0);
  }

  /**
   * The picker's order: Conductor favorites first, then the configured providers in their fallback order, then the
   * rest of each agent's models. Each appears once, with the effort it would run at.
   */
  choices(snapshot: ModelCatalogSnapshot): Array<Provider & { favorite?: boolean; configured?: boolean }> {
    const seen = new Set<string>();
    const out: Array<Provider & { favorite?: boolean; configured?: boolean }> = [];
    const add = (provider: Provider, tag: { favorite?: boolean; configured?: boolean }): void => {
      const key = `${provider.agent}:${provider.model}:${provider.agent === "cursor" ? "" : provider.effort}:${provider.fastMode ? 1 : 0}`;
      if (seen.has(key) || !this.validate(snapshot, provider).ok) return;
      seen.add(key);
      out.push({ ...provider, ...tag });
    };
    for (const favorite of snapshot.favorites) add(favorite, { favorite: true });
    for (const provider of this.providers) add(provider, { configured: true });
    for (const agent of snapshot.agents) {
      for (const model of agent.models) add({ agent: agent.agent, model, effort: this.defaultEffort(agent, model) }, {});
    }
    return out;
  }

  agent(snapshot: ModelCatalogSnapshot, agent: string): AgentCatalog | undefined {
    return this.enabled(agent) ? snapshot.agents.find((entry) => entry.agent === agent) : undefined;
  }

  /** The effort a model runs at when none is chosen: the configured one for a configured provider, else Conductor's. */
  defaultEffort(agent: AgentCatalog, model: string): string {
    const configured = this.providers.find((provider) => provider.agent === agent.agent && provider.model === model)?.effort;
    if (configured && (!agent.efforts.length || agent.efforts.includes(configured))) return configured;
    if (agent.defaultEffort && agent.efforts.includes(agent.defaultEffort)) return agent.defaultEffort;
    return agent.efforts.includes("high") ? "high" : agent.efforts[0] ?? "high";
  }

  /** Whether Conductor can run this choice as given. A refusal names what to change. */
  validate(snapshot: ModelCatalogSnapshot, choice: { agent: string; model: string; effort?: string; fastMode?: boolean }):
    { ok: true; provider: Provider } | { ok: false; reason: string } {
    if (!supportedAgent(choice.agent)) return { ok: false, reason: `${choice.agent} is not an agent this gateway can run.` };
    const agent = this.agent(snapshot, choice.agent);
    if (!agent) return { ok: false, reason: `${choice.agent} is not set up in Conductor.` };
    if (!agent.models.includes(choice.model)) return { ok: false, reason: `${choice.agent} does not offer ${choice.model}.` };
    const effort = choice.effort ?? this.defaultEffort(agent, choice.model);
    if (agent.efforts.length && !agent.efforts.includes(effort)) {
      return { ok: false, reason: `${choice.model} does not take ${effort} effort. Choose ${agent.efforts.join(", ")}.` };
    }
    if (choice.fastMode && !agent.fastModeModels.includes(choice.model)) return { ok: false, reason: `${choice.model} has no fast mode.` };
    return { ok: true, provider: { agent: agent.agent, model: choice.model, effort, ...(choice.fastMode ? { fastMode: true } : {}) } };
  }

  private async refresh(cached: ModelCatalogSnapshot | undefined): Promise<ModelCatalogSnapshot> {
    const [live, favorites] = await Promise.all([
      this.reads.models().catch(() => null),
      this.reads.api.listFavoriteModels().catch(() => null),
    ]);
    let snapshot: ModelCatalogSnapshot;
    if (live) {
      snapshot = { source: "conductor", at: this.now(), agents: agentsFrom(live).filter(a => this.enabled(a.agent)), favorites: [] };
      snapshot.favorites = favoritesFrom(snapshot, favorites ?? cached?.favorites ?? [], this);
    } else if (cached?.source === "conductor") {
      // Conductor's last answer beats the static list, even late. It refreshes again on the next look.
      return { ...cached, stale: true };
    } else {
      snapshot = this.gatewaySnapshot(favorites ?? [], this.now());
    }
    this.store.set(CATALOG_KEY, snapshot);
    return snapshot;
  }

  /** Without Conductor's list, exactly the configured providers can be chosen, at their configured efforts. */
  private gatewaySnapshot(favorites: ConductorApiFavoriteModel[] | Provider[], at: number): ModelCatalogSnapshot {
    const agents = new Map<Provider["agent"], AgentCatalog>();
    for (const provider of this.providers) {
      const entry = agents.get(provider.agent) ?? { agent: provider.agent, models: [], efforts: [], fastModeModels: [] };
      if (!entry.models.includes(provider.model)) entry.models.push(provider.model);
      if (provider.agent !== "cursor" && !entry.efforts.includes(provider.effort)) entry.efforts.push(provider.effort);
      entry.defaultModel ??= provider.model;
      entry.defaultEffort ??= provider.agent === "cursor" ? undefined : provider.effort;
      agents.set(provider.agent, entry);
    }
    const snapshot: ModelCatalogSnapshot = { source: "gateway", at, agents: [...agents.values()], favorites: [] };
    snapshot.favorites = favoritesFrom(snapshot, favorites, this);
    return snapshot;
  }
}

function agentsFrom(live: ConductorAgentModels[]): AgentCatalog[] {
  return live.filter((entry) => entry.configured && supportedAgent(entry.agent) && entry.models.length).map((entry) => ({
    agent: entry.agent as Provider["agent"],
    models: [...new Set(entry.models)],
    efforts: [...new Set(entry.efforts)],
    fastModeModels: entry.fastModeModels.filter((model) => entry.models.includes(model)),
    ...(entry.defaultModel && entry.models.includes(entry.defaultModel) ? { defaultModel: entry.defaultModel } : {}),
    ...(entry.defaultEffort && entry.efforts.includes(entry.defaultEffort) ? { defaultEffort: entry.defaultEffort } : {}),
  }));
}

function favoritesFrom(snapshot: ModelCatalogSnapshot, favorites: Array<ConductorApiFavoriteModel | Provider>, catalog: ModelCatalog): Provider[] {
  const out: Provider[] = [];
  for (const favorite of favorites) {
    const checked = catalog.validate(snapshot, favorite);
    if (checked.ok && !out.some((existing) => sameProvider(existing, checked.provider))) out.push(checked.provider);
  }
  return out;
}
