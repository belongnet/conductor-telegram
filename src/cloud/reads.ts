import {
  ConductorApiError,
  type ConductorApiClient,
  type ConductorApiMessage,
  type ConductorApiPreview,
  type ConductorApiProject,
  type ConductorApiSection,
  type ConductorApiSession,
  type ConductorApiSessionStatus,
  type ConductorApiWorkspace,
  type ConductorApiWorkspaceStatus,
} from "../integrations/conductor-api.js";
import { ConductorMcpError, type ConductorAgentModels, type ConductorMcpClient } from "../integrations/conductor-mcp.js";

export interface McpHealth {
  state: "off" | "ok" | "degraded" | "disabled";
  /** Until when reads skip MCP and go straight to the API. */
  until?: number;
  error?: string;
  since?: number;
  reads: number;
  fallbacks: number;
}

const OUTAGE_COOLDOWN_MS = 60_000;
const CONTRACT_COOLDOWN_MS = 10 * 60_000;
const IDENTITY_COOLDOWN_MS = 30 * 60_000;

/**
 * Interactive lookups: the hosted MCP server first, the native API when MCP is out.
 *
 * Both answer from the same Conductor state, so a fallback changes latency, never meaning. A clean "not found" from MCP
 * is Conductor's answer and is raised as the API would raise it; only an outage, a broken contract, or a server that
 * cannot prove it serves this gateway's organization sends the read to the API, and the latter two set MCP aside for a
 * while instead of retrying it on every tap.
 */
export class ConductorReads {
  private health: McpHealth;

  constructor(
    readonly api: ConductorApiClient,
    private readonly mcp: ConductorMcpClient | null,
    private readonly now: () => number = Date.now
  ) {
    this.health = { state: mcp ? "ok" : "off", reads: 0, fallbacks: 0 };
  }

  status(): McpHealth {
    if (this.health.until && this.health.until <= this.now() && this.health.state !== "ok" && this.health.state !== "off") {
      return { ...this.health, state: "ok", until: undefined };
    }
    return { ...this.health };
  }

  workspace(workspaceId: string): Promise<ConductorApiWorkspace> {
    return this.read((mcp) => mcp.getWorkspace(workspaceId), (api) => api.getWorkspace(workspaceId));
  }

  workspaceStatus(workspaceId: string): Promise<ConductorApiWorkspaceStatus> {
    return this.read((mcp) => mcp.getWorkspaceStatus(workspaceId), (api) => api.getWorkspaceStatus(workspaceId));
  }

  /** Archived threads only come from the API, which can list them; MCP lists the open ones. */
  sessions(workspaceId: string, options: { includeArchived?: boolean } = {}): Promise<ConductorApiSession[]> {
    if (options.includeArchived) return this.api.listWorkspaceSessions(workspaceId, { includeArchived: true });
    return this.read((mcp) => mcp.listWorkspaceSessions(workspaceId), (api) => api.listWorkspaceSessions(workspaceId));
  }

  session(sessionId: string): Promise<ConductorApiSession> {
    return this.read((mcp) => mcp.getSession(sessionId), (api) => api.getSession(sessionId));
  }

  sessionStatus(sessionId: string): Promise<ConductorApiSessionStatus> {
    return this.read((mcp) => mcp.getSessionStatus(sessionId), (api) => api.getSessionStatus(sessionId));
  }

  messages(input: { sessionId: string; after?: string; limit?: number; offset?: number }): Promise<ConductorApiMessage[]> {
    return this.read((mcp) => mcp.listMessages(input), (api) => api.listSessionMessages(input));
  }

  projects(): Promise<ConductorApiProject[]> {
    return this.read((mcp) => mcp.listProjects(), (api) => api.listProjects());
  }

  sections(): Promise<ConductorApiSection[]> {
    return this.read((mcp) => mcp.listSections(), (api) => api.listSections());
  }

  preview(workspaceId: string): Promise<ConductorApiPreview> {
    return this.read((mcp) => mcp.getWorkspacePreview(workspaceId), (api) => api.getWorkspacePreview(workspaceId));
  }

  /** Live model discovery has no API equivalent; `null` means "use what you know". */
  async models(): Promise<ConductorAgentModels[] | null> {
    if (!this.mcp || !this.usable()) return null;
    try {
      const agents = await this.mcp.listModels();
      this.recovered();
      return agents;
    } catch (error) {
      if (!(error instanceof ConductorMcpError)) throw error;
      if (error.kind !== "rejected" && error.kind !== "unsupported") this.setAside(error);
      return null;
    }
  }

  async read<T>(viaMcp: (mcp: ConductorMcpClient) => Promise<T>, viaApi: (api: ConductorApiClient) => Promise<T>): Promise<T> {
    if (this.mcp && this.usable()) {
      try {
        const value = await viaMcp(this.mcp);
        this.health.reads += 1;
        this.recovered();
        return value;
      } catch (error) {
        if (!(error instanceof ConductorMcpError)) throw error;
        if (error.kind === "rejected" && error.code === "NOT_FOUND") {
          this.health.reads += 1;
          throw new ConductorApiError(`Conductor: ${error.message.replace(/^Conductor MCP [a-z_]+: /, "")}`, 404, false);
        }
        // Any other refusal is checked against the API, which is authoritative for every read here.
        if (error.kind !== "rejected" && error.kind !== "unsupported") this.setAside(error);
        this.health.fallbacks += 1;
      }
    }
    return viaApi(this.api);
  }

  private usable(): boolean {
    if (this.health.state === "ok") return true;
    if (this.health.state === "off") return false;
    return (this.health.until ?? 0) <= this.now();
  }

  private recovered(): void {
    if (this.health.state === "ok") return;
    this.health = { state: "ok", reads: this.health.reads, fallbacks: this.health.fallbacks };
  }

  private setAside(error: ConductorMcpError): void {
    const now = this.now();
    const cooldown = error.kind === "identity" ? IDENTITY_COOLDOWN_MS : error.kind === "contract" ? CONTRACT_COOLDOWN_MS : OUTAGE_COOLDOWN_MS;
    this.health = {
      state: error.kind === "identity" ? "disabled" : "degraded",
      until: now + cooldown,
      error: `${error.kind}: ${error.message}`.slice(0, 300),
      since: this.health.state === "ok" ? now : this.health.since ?? now,
      reads: this.health.reads,
      fallbacks: this.health.fallbacks,
    };
  }
}
