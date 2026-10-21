import { PokerAgent, type PokerMode, type AgentTelemetry, type DecisionBudget, type ModelConfig, type OpenRouterClient } from "@arena/ai";
import type { OccupantSpec } from "../table/types";

export interface RosterOptions {
  gameMode?: PokerMode;
  /** Seat i plays seats[i] (with its lineup settings applied). */
  seats: readonly ModelConfig[];
  client: OpenRouterClient;
  budget: DecisionBudget;
  beforeDispatch?: () => Promise<void>;
  onInfrastructureFailure?: () => void;
  telemetry: AgentTelemetry;
  timeoutMs: number;
  dataCollection: "deny" | "allow";
}

export interface Roster {
  /** Seat i holds seats[i]. */
  occupants: Extract<OccupantSpec, { kind: "ai" }>[];
  agents: Map<string, PokerAgent>;
  agentFor(occupant: Extract<OccupantSpec, { kind: "ai" }>): PokerAgent;
}

/**
 * One PokerAgent per seat, each with its own model ID and no shared
 * conversation state. They share only the HTTP client, the budget and
 * telemetry, none of which carry game information between agents. Agent IDs
 * are per seat, so two seats may play the same model or family.
 */
export function buildRoster(o: RosterOptions): Roster {
  const occupants = o.seats.map((m, seat) => ({
    kind: "ai" as const,
    agentId: `agent-s${seat}-${m.family.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    modelId: m.id,
    label: m.label,
  }));
  const agents = new Map(
    occupants.map((occ, seat) => [
      occ.agentId,
      new PokerAgent(occ.agentId, o.seats[seat]!, {
        client: o.client,
        budget: o.budget,
        telemetry: o.telemetry,
        timeoutMs: o.timeoutMs,
        dataCollection: o.dataCollection,
        gameMode: o.gameMode,
        beforeDispatch: o.beforeDispatch,
        onInfrastructureFailure: o.onInfrastructureFailure,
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
