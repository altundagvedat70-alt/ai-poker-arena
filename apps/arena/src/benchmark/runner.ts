import type { ArenaDb } from "@arena/db";
import { AgentTelemetry, OpenRouterClient, agentIdentity, type PokerMode } from "@arena/ai";
import { createDecisionMaker } from "../agents/factory";
import { startMockOpenRouter, type MockOptions } from "@arena/mock-openrouter";
import { seedCommitment } from "@arena/engine-adapter";
import { AgentManager } from "../agents/AgentManager";
import { PostgresBudget } from "../accounting/PostgresBudget";
import { HandRecorder } from "../recording/HandRecorder";
import { recoverAfterRestart } from "../recording/recovery";
import { TableLease } from "../server/ownership";
import { TableActor } from "../table/TableActor";
import { RealScheduler, type Scheduler } from "../table/scheduler";
import { DEFAULT_TABLE_CONFIG } from "../table/types";
import type { BlindPlan } from "@arena/engine-adapter";
import type { AgentView, TournamentHandContext } from "@arena/protocol";
import { attachTournamentContext, CONTEXT_SCHEMA, tournamentContextEnabled } from "../championship/context";
import { InformationCheck } from "../runs/shared";
import { blockSeed, digest, type ExperimentManifest, type TrialPlan } from "./plan";
import { buildTrialResult, type TrialResult } from "./result";
import { ExperimentStore } from "./store";
import { assertExperimentVersions } from "./versions";

export interface BenchmarkRunOptions {
  seedKey: string;
  /** Bounded stepping is resumable; a started trial is never automatically replayed. */
  maxTrials?: number;
  signal?: AbortSignal;
  /** Local mock failure injection only. No URL, API key, or live-provider option exists. */
  mock?: Pick<MockOptions, "behavior" | "costPerRequest" | "seed">;
}

/** Headless coordinator. No actor, mutation controls, seeds or DB handle are exposed to agents. */
export async function runExperiment(db: ArenaDb, id: string, options: BenchmarkRunOptions): Promise<void> {
  const store = new ExperimentStore(db), { manifest, master } = await store.unlock(id, options.seedKey);
  assertExperimentVersions(manifest.config.versions);
  if(manifest.config.championship)throw new Error("Use the championship director for this experiment");
  if (options.maxTrials !== undefined && (!Number.isInteger(options.maxTrials) || options.maxTrials < 0)) throw new Error("Invalid trial limit");
  const lease = new TableLease(db, `benchmark:${id}`);
  let stopped = options.signal?.aborted ?? false;
  const stop = () => { stopped = true; };
  options.signal?.addEventListener("abort", stop);
  try {
    await lease.start({ onAcquired: async () => {
      await PostgresBudget.reconcileOrphans(db, lease);
      await recoverAfterRestart(db, "benchmark interrupted", { ownerKey: lease.key, includeUnkeyed: false, guard: tx => lease.guard(tx) });
      await store.recover(id, lease);
    }, onLost: stop });
    if (!lease.isOwner) throw new Error("Experiment is already owned by another coordinator");
    for (let n = 0; !stopped && n < (options.maxTrials ?? Infinity); n++) {
      const trial = await store.claim(id, lease); if (!trial) break;
      try { await runTrial(db, manifest, trial, blockSeed(master, trial.block, manifest.id), lease, options, () => stopped); }
      catch {
        // Keep the exception private: it could include database cards/seed parameters.
        throw new Error("Benchmark stopped; interrupted trial will be invalidated on fenced recovery");
      }
    }
  } finally { options.signal?.removeEventListener("abort", stop); await lease.release(); }
}

/** Verified state carried into the next single-hand table. A zero stack is an eliminated entrant's empty seat. */
export interface HandBoundary { stacks:number[];button:number;smallBlind:number;bigBlind:number;positions?:BlindPlan;
  /** Authoritative hand-start tournament context, for context-aware prompts only. */
  context?:TournamentHandContext }
/** The single-hand table for a planned trial. Live play and the decision audit build it here, identically. */
export function trialTable(manifest: ExperimentManifest, trial: TrialPlan, seed: string, scheduler: Scheduler, boundary?: HandBoundary) {
  const c = manifest.config; let seq = 0;
  const seated = boundary ? boundary.stacks.flatMap((n, seat) => n > 0 ? [seat] : []) : trial.seats.map((_, seat) => seat);
  const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, maxSeats:trial.seats.length, tableId: trial.tableId, name: "Private benchmark", smallBlind: boundary?.smallBlind??c.rules.smallBlind, bigBlind: boundary?.bigBlind??c.rules.bigBlind,
    buyIn: c.rules.stack, agentTimeoutMs: c.rules.timeoutMs, agentGraceMs: c.rules.graceMs, interHandMs: 60000, holeCamAllowed: false, aiAutoRebuy: false,elimination:c.championship?.mode==="elimination"||undefined },
  { scheduler, seeds: () => seed, ids: () => seq++ < seated.length ? `${trial.tableId}/session/${seq-1}` : trial.handId,
    initialStacks:boundary?.stacks,initialBlinds:boundary?boundary.positions??{buttonSeat:boundary.button,smallBlindSeat:boundary.button,bigBlindSeat:1-boundary.button}:undefined });
  const configs = trial.seats.map(id => c.agents.find(a => a.id === id)!);
  configs.forEach((a, seat) => actor.setSeatPolicy(seat, { refill: seated.includes(seat) ? { kind: "ai", agentId: a.id, modelId: agentIdentity(a).modelId, label: "Private benchmark agent" } : null, claimable: false }));
  return { actor, seated, configs };
}
/** The prompt mode a planned experiment's agents use. */
export function gameModeOf(manifest: ExperimentManifest): PokerMode | undefined {
  const c = manifest.config;
  return c.rules.variant==="heads-up-nlhe"?c.championship?.mode==="elimination"?"heads-up-elimination":"heads-up-cash":c.championship?.format==="sit-and-go"?tournamentContextEnabled(manifest)?"six-max-tournament-context":"six-max-tournament":undefined;
}

export async function runTrial(db: ArenaDb, manifest: ExperimentManifest, trial: TrialPlan, seed: string, lease: TableLease, options: BenchmarkRunOptions, stopped: () => boolean, boundary?:HandBoundary): Promise<TrialResult> {
  const c = manifest.config;
  if (seedCommitment(seed, trial.handId) !== trial.commitment) throw new Error("Seed does not match immutable plan");
  if (tournamentContextEnabled(manifest) !== !!boundary?.context) throw new Error("Tournament context does not match the prompt version");
  const handContext = boundary?.context;
  const budget = await PostgresBudget.open(db, lease, c.budget.capNano / 1e9, c.budget.perDecisionNano / 1e9, c.budget.accountId, manifest.id);
  let actor: TableActor | undefined, manager: AgentManager | undefined, recorder: HandRecorder | undefined;
  let mock: Awaited<ReturnType<typeof startMockOpenRouter>> | undefined;
  let failed = false, ended = false;
  let wake!: () => void;
  const done = new Promise<void>(resolve => { wake = resolve; });
  const fail = () => { failed = true; actor?.stop(); manager?.stop(); wake(); };
  const abort = () => fail(); options.signal?.addEventListener("abort", abort);
  // Poll the same conservative lease/stopping state even if inference never returns.
  const monitor = setInterval(() => { if (stopped() || !lease.isOwner) fail(); }, 50);
  try {
    await new ExperimentStore(db).bindBudget(manifest.id, trial.index, budget.sessionId, lease);
    mock = await startMockOpenRouter({ apiKey: "benchmark-local-mock", costPerRequest: 0.0001, seed: trial.index + 1, ...options.mock });
    const scheduler = new RealScheduler(), table = trialTable(manifest, trial, seed, scheduler, boundary), { seated, configs } = table;
    actor = table.actor;
    const localActor = actor;
    recorder = new HandRecorder(db, fail, tx => lease.guard(tx), r => {
      const a = configs[r.seat];
      return r.occupant.kind === "ai" && r.occupant.agentId === a?.id && r.occupant.modelId === agentIdentity(a).modelId ? digest(a) : null;
    });
    await recorder.registerTable(actor.config, lease.key, true);
    actor.subscribe(recorder);
    actor.subscribe({ handEnded: () => { ended = true; queueMicrotask(() => { localActor.stop(); wake(); }); }, engineFault: fail, integrityViolation: fail });
    const info = new InformationCheck(actor), telemetry = new AgentTelemetry();
    let audits: Promise<void> = Promise.resolve();
    telemetry.onRecord(r => {
      // Decision-local legacy flags are not certification of a paired experiment.
      r.rated = false;
      recorder!.aiDecision(r); audits = audits.then(() => budget.recordDecision(r)).catch(() => fail());
    });
    const client = new class extends OpenRouterClient {
      override chat(...args: Parameters<OpenRouterClient["chat"]>): ReturnType<OpenRouterClient["chat"]> {
        info.prompt(args[0].messages);
        if (info.leaks.length) { fail(); return Promise.reject(new Error("Information isolation failed before inference")); }
        return super.chat(...args);
      }
    }({ apiKey: "benchmark-local-mock", baseUrl: mock.url });
    const ready = async () => {
      if (failed || stopped()) throw new Error("Experiment infrastructure unavailable");
      await audits; await recorder!.assertHealthy(); await lease.assertOwner();
      if (failed || stopped()) throw new Error("Experiment infrastructure unavailable");
      if (info.leaks.length) { fail(); throw new Error("Information isolation failed"); }
    };
    const agents = new Map(configs.map(a => [a.id, createDecisionMaker(a, { telemetry, timeoutMs: c.rules.timeoutMs,
      llm: { gameMode:gameModeOf(manifest),client, budget, telemetry, timeoutMs: c.rules.timeoutMs, dataCollection: "deny", beforeDispatch: ready, onInfrastructureFailure: fail } })]));
    manager = new AgentManager({ actor, scheduler, agentFor: occupant => {
      const a = agents.get(occupant.agentId); if (!a || a.modelId !== occupant.modelId) throw new Error("Unplanned participant"); return a.maker;
    }, minThinkDisplayMs: 0,
      // Each decision snapshot gains this hand's context; an inconsistent snapshot stops the hand before dispatch.
      ...(handContext ? { prepareView: (view: AgentView) => attachTournamentContext(view, handContext), onViewFailure: fail } : {}) });
    manager.start(); await ready(); actor.start(); await done;
    manager.stop(); actor.stop(); await manager.idle();
    await audits; await recorder.assertHealthy(); await lease.assertOwner();
    if (failed || stopped() || !ended || info.leaks.length) throw new Error("Experiment recording incomplete");
    await budget.close();
    await recorder.complete(1);
    const result = await buildTrialResult(db, manifest, trial, seated, handContext ? { schema: CONTEXT_SCHEMA, digest: digest(handContext) } : undefined);
    if(boundary && result.participants.some(p=>p.startStack!==boundary.stacks[p.seat]))throw new Error("Boundary stack snapshot mismatch");
    await new ExperimentStore(db).finish(manifest.id, trial.index, result, lease);
    return result;
  } finally {
    clearInterval(monitor); options.signal?.removeEventListener("abort", abort);
    manager?.stop(); actor?.stop(); await manager?.idle();
    await recorder?.flush();
    // close() conservatively settles every uncertain hold, without requiring an active owner.
    await budget.close().catch(() => undefined);
    await mock?.close();
  }
}
