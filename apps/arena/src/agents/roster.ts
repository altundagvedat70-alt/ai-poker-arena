import { PokerAgent, type AgentTelemetry, type BudgetManager, type ModelRegistry, type OpenRouterClient } from "@arena/ai";
import type { OccupantSpec } from "../table/types";

export interface RosterOptions {
  registry: ModelRegistry;
  client: OpenRouterClient;
  budget: BudgetManager;
  telemetry: AgentTelemetry;
  timeoutMs: number;
  dataCollection: "deny" | "allow";
}

export interface Roster {
  /** Seat i holds the i-th configured model. */
  occupants: Extract<OccupantSpec, { kind: "ai" }>[];
  agents: Map<string, PokerAgent>;
  agentFor(occupant: Extract<OccupantSpec, { kind: "ai" }>): PokerAgent;
}

/**
 * One PokerAgent per configured model, each with its own model ID and no
 * shared conversation state. They share only the HTTP client, the budget
 * and telemetry, none of which carry game information between agents.
 */
export function buildRoster(o: RosterOptions): Roster {
  const occupants = o.registry.models.map((m) => ({
    kind: "ai" as const,
    agentId: `agent-${m.family.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    modelId: m.id,
    label: m.label,
  }));
  const agents = new Map(
    occupants.map((occ) => [
      occ.agentId,
      new PokerAgent(occ.agentId, o.registry.get(occ.modelId), {
        client: o.client,
        budget: o.budget,
        telemetry: o.telemetry,
        timeoutMs: o.timeoutMs,
        dataCollection: o.dataCollection,
      }),
    ]),
  );
  return {
    occupants,
    agents,
    agentFor(occupant) {
      const agent = agents.get(occupant.agentId);
      if (!agent || agent.model.id !== occupant.modelId) throw new Error(`No agent ${occupant.agentId} for ${occupant.modelId}`);
      return agent;
    },
  };
}
