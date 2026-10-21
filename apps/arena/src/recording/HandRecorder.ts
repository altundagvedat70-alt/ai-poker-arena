import { and, eq, inArray, sql } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";
import type { EventEnvelope, HandEvent } from "@arena/protocol";
import { participantFlags } from "@arena/stats";
import type { DecisionRecord } from "@arena/ai";
import type { ArenaTableConfig, HandEndRecord, HandStartRecord, SeatSessionRecord, TableListener } from "../table/types";

const { aiDecisions, arenaTables, handEvents, handParticipants, hands, seatSessions } = schema;
type Tx = Parameters<Parameters<ArenaDb["transaction"]>[0]>[0];

/**
 * Persists a table's hands, events and seat sessions. Listener callbacks only
 * enqueue work: writes run in order on one promise chain per recorder, so the
 * game loop never waits on Postgres. `flush()` waits for the queue to drain.
 *
 * Seeds are written only when a hand completes, so a database reader can
 * never learn the deck of a hand still in progress. Inserts are idempotent
 * (primary keys plus ON CONFLICT DO NOTHING): a repeated write never
 * duplicates a hand, event, seat session or decision.
 */
export class HandRecorder implements TableListener {
  private queue: Promise<void> = Promise.resolve();
  /** Events waiting in the most recently queued batch, if it has not started writing. */
  private openBatch: EventEnvelope[] | null = null;
  readonly errors: unknown[] = [];
  private trackedTable: string | null = null;
  private expectedParticipants = 0;
  private readonly expectedEvents = new Set<string>();
  private readonly expectedDecisions = new Set<string>();
  private readonly sessionConfigs = new Map<string, string | null>();
  private readonly handConfigs = new Map<string, string | null>();

  constructor(
    private readonly db: ArenaDb,
    private readonly onError: (error: unknown) => void = () => {},
    /**
     * Fencing (M4): runs first inside every write transaction and throws if
     * this server no longer owns the table, so a deposed server cannot write.
     */
    private readonly guard?: (tx: Tx) => Promise<void>,
    /** Frozen, actual occupant configuration. Absent on legacy/unconfigured recordings. */
    private readonly configurationFor?: (r: SeatSessionRecord) => string | null,
  ) {}

  /** Register the table row (with its ownership key). Await before the table starts. */
  async registerTable(config: ArenaTableConfig, ownerKey?: string, tracked = false): Promise<void> {
    if (tracked) this.trackedTable = config.tableId;
    await this.write(async (tx) => {
      await tx
        .insert(arenaTables)
        .values({ id: config.tableId, name: config.name, config, ownerKey: ownerKey ?? null, recordingStatus: tracked ? "recording" : "legacy" })
        .onConflictDoUpdate({ target: arenaTables.id, set: { name: config.name, config } });
    });
  }

  /** One write: a transaction, fenced by the guard when there is one. */
  private write(work: (tx: Tx) => Promise<void>): Promise<void> {
    return this.db.transaction(async (tx) => {
      if (this.guard) await this.guard(tx);
      await work(tx);
    });
  }

  flush(): Promise<void> {
    return this.queue;
  }

  async assertHealthy(): Promise<void> {
    await this.flush();
    if (this.errors.length) throw new Error("Recording incomplete");
  }

  async invalidate(reason = "recording incomplete"): Promise<void> {
    if (!this.trackedTable) return;
    const tableId = this.trackedTable;
    await this.write(async tx => {
      await tx.update(arenaTables).set({ recordingStatus: "invalid", invalidReason: reason }).where(eq(arenaTables.id, tableId));
      await tx.update(aiDecisions).set({ rated: false }).where(inArray(aiDecisions.handId, tx.select({ id: hands.id }).from(hands).where(eq(hands.tableId, tableId))));
    });
  }

  /** Publish validity only after every expected hand, participant, event and decision is durable. */
  async complete(expectedHands: number): Promise<void> {
    await this.assertHealthy();
    if (!this.trackedTable) return;
    const id = this.trackedTable;
    await this.write(async tx => {
      const { rows } = await tx.execute<{ hands: number; incomplete: number; participants: number; events: number; decisions: number }>(sql`
        SELECT (SELECT count(*)::int FROM hands WHERE table_id=${id}) AS hands,
          (SELECT count(*)::int FROM hands WHERE table_id=${id} AND status<>'complete') AS incomplete,
          (SELECT count(*)::int FROM hand_participants p JOIN hands h ON h.id=p.hand_id WHERE h.table_id=${id}) AS participants,
          (SELECT count(*)::int FROM hand_events e JOIN hands h ON h.id=e.hand_id WHERE h.table_id=${id}) AS events,
          (SELECT count(*)::int FROM ai_decisions d JOIN hands h ON h.id=d.hand_id WHERE h.table_id=${id}) AS decisions`);
      const r = rows[0]!;
      if (r.hands !== expectedHands || r.incomplete || r.participants !== this.expectedParticipants || r.events !== this.expectedEvents.size || r.decisions !== this.expectedDecisions.size) throw new Error("Recording completeness verification failed");
      await tx.update(arenaTables).set({ recordingStatus: "valid", invalidReason: null }).where(eq(arenaTables.id, id));
    });
  }

  /**
   * Queue a write. Writes run strictly in the order listener callbacks
   * arrived; only consecutive events share a batch, so a hand's events can
   * never be written before the hand's own row.
   */
  private enqueue(work: () => Promise<void>, closeBatch = true, operation = "write"): void {
    if (closeBatch) this.openBatch = null;
    this.queue = this.queue.then(work).catch((error: unknown) => {
      // Driver errors quote the failed query's parameters, which include hole
      // cards. Keep only what is safe to log; never the original error.
      const safe = new RecorderWriteError(operation, error);
      this.errors.push(safe);
      this.onError(safe);
    });
  }

  sessionOpened(r: SeatSessionRecord): void {
    const config = this.configurationFor?.(r) ?? null;
    this.sessionConfigs.set(r.sessionId, config);
    this.enqueue(() => this.write(async (tx) => {
      await tx.insert(seatSessions).values({
        id: r.sessionId,
        tableId: r.tableId,
        seatNo: r.seat,
        occupantKind: r.occupant.kind,
        userId: r.occupant.kind === "human" ? r.occupant.userId : null,
        agentId: r.occupant.kind === "ai" ? r.occupant.agentId : null,
        modelId: r.occupant.kind === "ai" ? r.occupant.modelId : null,
        agentConfigHash: config,
        displayLabel: r.occupant.kind === "ai" ? r.occupant.label : r.occupant.displayName,
        startedAt: new Date(r.startedAt),
        buyInTotal: r.buyInTotal,
      }).onConflictDoNothing();
    }), true, "seat_sessions.open");
  }

  sessionToppedUp(r: SeatSessionRecord): void {
    this.enqueue(() => this.write(async (tx) => {
      await tx.update(seatSessions).set({ buyInTotal: r.buyInTotal }).where(eq(seatSessions.id, r.sessionId));
    }), true, "seat_sessions.top_up");
  }

  sessionClosed(r: SeatSessionRecord): void {
    this.enqueue(() => this.write(async (tx) => {
      await tx
        .update(seatSessions)
        .set({
          buyInTotal: r.buyInTotal,
          cashOut: r.cashOut,
          endedAt: new Date(r.endedAt ?? Date.now()),
          endReason: r.endReason,
        })
        .where(eq(seatSessions.id, r.sessionId));
    }), true, "seat_sessions.close");
  }

  handStarted(r: HandStartRecord): void {
    for (const p of r.participants) this.handConfigs.set(`${r.handId}:${p.seat}`, this.sessionConfigs.get(p.sessionId) ?? null);
    this.expectedParticipants += r.participants.length;
    this.enqueue(() => this.write(async (tx) => {
      {
        await tx.insert(hands).values({
          id: r.handId,
          tableId: r.tableId,
          handNo: r.handNo,
          status: "in_progress",
          startedAt: new Date(r.startedAt),
          buttonSeat: r.buttonSeat,
          smallBlindSeat: r.smallBlindSeat,
          bigBlindSeat: r.bigBlindSeat,
          smallBlind: r.smallBlind,
          bigBlind: r.bigBlind,
          seedCommitment: r.seedCommitment,
          engineId: r.engineId,
        }).onConflictDoNothing();
        await tx.insert(handParticipants).values(
          r.participants.map((p) => ({
            handId: r.handId,
            seatNo: p.seat,
            seatSessionId: p.sessionId,
            agentConfigHash: this.sessionConfigs.get(p.sessionId) ?? null,
            startStack: p.startStack,
            holeCards: p.holeCards,
          })),
        ).onConflictDoNothing();
      }
    }), true, "hands.start");
  }

  event(env: EventEnvelope): void {
    if (!env.handId) return; // membership changes are recorded through seat sessions
    this.expectedEvents.add(`${env.handId}:${env.seq}`);
    if (!this.openBatch) {
      const batch: EventEnvelope[] = [];
      this.openBatch = batch;
      this.enqueue(async () => {
        if (this.openBatch === batch) this.openBatch = null;
        await this.write((tx) => this.writeEvents(tx, batch));
      }, false, "hand_events");
    }
    this.openBatch.push(env);
  }

  private async writeEvents(tx: Tx, batch: EventEnvelope[]): Promise<void> {
    if (batch.length === 0) return;
    await tx.insert(handEvents).values(
      batch.map((env) => ({
        handId: env.handId!,
        seq: env.seq,
        type: env.event.type,
        visibility: env.visibility.kind === "public" ? "public" : `seat:${env.visibility.seat}`,
        stateVersion: env.stateVersion,
        payload: env.event,
        at: new Date(env.at),
      })),
    ).onConflictDoNothing(); // (hand, seq) is the key: a repeated write cannot duplicate an event
  }

  /**
   * One AI decision. Queued behind the hand's own row (decisions only happen
   * during a hand), so the foreign key always holds.
   */
  aiDecision(r: DecisionRecord): void {
    this.expectedDecisions.add(`${r.turnId}:${r.agentId}`);
    this.enqueue(() => this.write(async (tx) => {
      await tx.insert(aiDecisions).values({
        id: `${r.turnId}:${r.agentId}`,
        handId: r.handId,
        seatNo: r.seat,
        modelId: r.modelId,
        agentId: r.agentId,
        agentConfigHash: this.handConfigs.get(`${r.handId}:${r.seat}`) ?? null,
        turnId: r.turnId,
        street: r.street,
        stateVersion: r.stateVersion,
        promptHash: r.promptHash,
        promptVersion: r.promptVersion,
        rawContent: r.rawContent,
        parsed: r.parsed ?? null,
        finalAction: r.finalIntent,
        source: r.source,
        errorClass: r.errorClass,
        attempts: r.attempts,
        latencyMs: r.latencyMs,
        promptTokens: r.promptTokens,
        completionTokens: r.completionTokens,
        reasoningTokens: r.reasoningTokens,
        cachedTokens: r.cachedTokens,
        costUsd: r.reportedCostUsd,
        costEstimated: r.reportedCostUsd === null,
        estimatedCostUsd: r.estimatedCostUsd,
        reservedUsd: r.reservedUsd,
        notes: r.notes,
        publicRationale: r.publicRationale,
        reasoningText: r.reasoningText,
        generationId: r.generationId,
        servedModel: r.servedModel,
        provider: r.provider,
        rated: r.rated,
      }).onConflictDoNothing(); // one row per turn and agent
    }), true, "ai_decisions");
  }

  handEnded(r: HandEndRecord): void {
    this.enqueue(async () => {
      const publicEvents = r.events.filter((e) => e.visibility.kind === "public").map((e) => e.event as HandEvent);
      const flags = new Map(participantFlags(publicEvents).map((f) => [f.seat, f]));
      await this.write(async (tx) => {
        for (const p of r.participants) {
          const f = flags.get(p.seat);
          await tx
            .update(handParticipants)
            .set({
              endStack: p.endStack,
              net: p.net,
              shown: p.shown,
              vpip: f?.vpip ?? null,
              pfr: f?.pfr ?? null,
              sawFlop: f?.sawFlop ?? null,
              wentToShowdown: f?.wentToShowdown ?? null,
              wonAtShowdown: f?.wonAtShowdown ?? null,
              postflopBets: f?.postflop.bets ?? null,
              postflopRaises: f?.postflop.raises ?? null,
              postflopCalls: f?.postflop.calls ?? null,
              postflopChecks: f?.postflop.checks ?? null,
              postflopFolds: f?.postflop.folds ?? null,
            })
            .where(and(eq(handParticipants.handId, r.handId), eq(handParticipants.seatNo, p.seat)));
        }
        await tx
          .update(hands)
          .set({ status: "complete", endedAt: new Date(r.endedAt), seed: r.seed, board: r.board, totalPot: r.totalPot })
          .where(eq(hands.id, r.handId));
      });
    }, true, "hands.settle");
  }
}

/**
 * A failed recorder write, reduced to fields that cannot carry hidden
 * information: the operation and the Postgres error code and constraint.
 */
export class RecorderWriteError extends Error {
  readonly operation: string;
  readonly code: string | null;
  readonly constraint: string | null;

  constructor(operation: string, original: unknown) {
    const pg = findPgError(original);
    super(`Recorder ${operation} failed${pg.code ? ` (Postgres ${pg.code}${pg.constraint ? ` on ${pg.constraint}` : ""})` : ""}`);
    this.name = "RecorderWriteError";
    this.operation = operation;
    this.code = pg.code;
    this.constraint = pg.constraint;
  }
}

function findPgError(error: unknown): { code: string | null; constraint: string | null } {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 5; depth++) {
    const o = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (typeof o.code === "string") return { code: o.code, constraint: typeof o.constraint === "string" ? o.constraint : null };
    e = o.cause;
  }
  return { code: null, constraint: null };
}
