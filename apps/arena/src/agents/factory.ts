import { digest, PokerAgent, agentIdentity, type AgentTelemetry, type ExperimentAgent, type PokerAgentDeps } from "@arena/ai";
import type { DecisionMaker } from "./AgentManager";
import { HunterAgent } from "./hunter/agent";

export interface BuiltAgent { agentId: string; modelId: string; maker: DecisionMaker }
export interface AgentFactoryDeps {
  /** Dependencies of LLM entrants (client, budget, gates). Local entrants use none of them. */
  llm: PokerAgentDeps;
  telemetry: AgentTelemetry;
  timeoutMs: number;
}

/**
 * One decision maker per configured entrant, independent of provider. LLM entrants are PokerAgents;
 * local entrants are algorithmic policies (the Hunter). Every kind is driven through the same
 * DecisionMaker interface with the same authorized AgentView. A hybrid kind does not exist yet.
 */
export function createDecisionMaker(agent: ExperimentAgent, deps: AgentFactoryDeps): BuiltAgent {
  const { modelId } = agentIdentity(agent);
  if (agent.kind === "llm") return { agentId: agent.id, modelId, maker: new PokerAgent(agent.id, agent.model, deps.llm) };
  return { agentId: agent.id, modelId, maker: new HunterAgent(agent.id, agent.policy.parameters, { telemetry: deps.telemetry, timeoutMs: deps.timeoutMs, configHash: digest(agent) }) };
}
