import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { schema } from "@arena/db";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { projectCompletedHand } from "@arena/projector";
import type { HandEvent, Visibility } from "@arena/protocol";
import { HandRecorder, RecorderWriteError, recoverAfterRestart, replayStoredHand, type HandEndRecord } from "../src";
import { Harness, human, mixedPolicy } from "./helpers";

const available = await testDatabaseAvailable();

describe.skipIf(!available)("persistence (Postgres)", () => {
  let dbh: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    dbh = await createTestDatabase();
  });
  afterAll(async () => {
    await dbh?.drop();
  });

  async function recordedTable(tableId: string) {
    const h = new Harness({ tableId, name: tableId }).withAis([0, 1, 2, 4, 5]);
    h.aiPolicy = mixedPolicy(7);
    const recorder = new HandRecorder(dbh.db);
    await recorder.registerTable(h.actor.config);
    h.actor.subscribe(recorder);
    return { h, recorder };
  }

  it("records every hand so that it replays identically from its seed and actions", async () => {
    const { h, recorder } = await recordedTable("rec-1");
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.playHands(40);
    h.actor.leave(3, "after_hand");
    h.playHands(20);
    h.actor.stop();
    await recorder.flush();
    expect(recorder.errors).toEqual([]);

    const { db } = dbh;
    const complete = await db.select().from(schema.hands).where(eq(schema.hands.tableId, "rec-1"));
    const completeHands = complete.filter((x) => x.status === "complete");
    expect(completeHands.length).toBe(h.handsEnded.length);

    // Nets sum to zero in every hand.
    const sums = await db.execute(sql`
      select p.hand_id, sum(p.net)::bigint as total from hand_participants p
      join hands h on h.id = p.hand_id where h.table_id = 'rec-1' and h.status = 'complete'
      group by p.hand_id having sum(p.net) <> 0`);
    expect(sums.rows).toEqual([]);

    for (const hand of completeHands) {
      const result = await replayStoredHand(db, hand.id);
      expect(result.differences).toEqual([]);
      expect(result.seedVerified).toBe(true);
    }

    const ada = await db.select().from(schema.seatSessions).where(eq(schema.seatSessions.userId, "user-ada"));
    expect(ada).toHaveLength(1);
    expect(ada[0]).toMatchObject({ endReason: "left" });
  });

  it("voids an interrupted hand and restores every stack, conserving chips", async () => {
    const { h, recorder } = await recordedTable("rec-2");
    h.actor.start();
    h.playHands(15);
    const interrupted = h.untilHandStarts();
    h.advance(1_500); // a couple of actions into the hand
    h.actor.stop(); // the process "dies" here
    await recorder.flush();

    const { db } = dbh;
    const [row] = await db.select().from(schema.hands).where(eq(schema.hands.id, interrupted.handId));
    expect(row).toMatchObject({ status: "in_progress", seed: null }); // the deck was never written

    const report = await recoverAfterRestart(db);
    expect(report.voidedHands).toContain(interrupted.handId);

    const sessions = await db.select().from(schema.seatSessions).where(eq(schema.seatSessions.tableId, "rec-2"));
    expect(sessions.every((s) => s.endedAt !== null)).toBe(true);
    const buyIns = sessions.reduce((sum, s) => sum + s.buyInTotal, 0);
    const cashOuts = sessions.reduce((sum, s) => sum + (s.cashOut ?? 0), 0);
    expect(cashOuts).toBe(buyIns);

    // Each player of the voided hand leaves with exactly the stack they started it with.
    for (const p of interrupted.participants) {
      const session = sessions.find((s) => s.id === p.sessionId)!;
      expect(session.cashOut).toBe(p.startStack);
    }
  });

  it("voids a hand whose settlement never reached the database (crash during settlement)", async () => {
    class CrashingRecorder extends HandRecorder {
      crashAtSettlement = false;
      override handEnded(r: HandEndRecord): void {
        if (!this.crashAtSettlement) super.handEnded(r);
      }
    }
    const h = new Harness({ tableId: "rec-3", name: "rec-3" }).withAis([0, 1, 2, 4, 5]);
    h.aiPolicy = mixedPolicy(9);
    const recorder = new CrashingRecorder(dbh.db);
    await recorder.registerTable(h.actor.config);
    h.actor.subscribe(recorder);
    h.actor.start();
    h.playHands(10);
    const settling = h.untilHandStarts();
    recorder.crashAtSettlement = true; // the process dies while settling this hand
    h.playHands(1);
    h.actor.stop();
    await recorder.flush();

    const report = await recoverAfterRestart(dbh.db);
    expect(report.voidedHands).toContain(settling.handId);
    const sessions = await dbh.db.select().from(schema.seatSessions).where(eq(schema.seatSessions.tableId, "rec-3"));
    for (const p of settling.participants) {
      expect(sessions.find((s) => s.id === p.sessionId)!.cashOut).toBe(p.startStack);
    }
    expect(sessions.reduce((a, s) => a + (s.cashOut ?? 0), 0)).toBe(sessions.reduce((a, s) => a + s.buyInTotal, 0));
  });

  it("cashes out a leaver correctly when the crash comes after settlement but before the seat was freed", async () => {
    const { h, recorder } = await recordedTable("rec-4");
    h.actor.requestSeat(3, human("ada"));
    h.actor.start();
    h.playHands(3);
    h.untilHandStarts();
    h.actor.leave(3);
    // Die 1 ms after this hand settles: before the hand boundary frees her seat.
    const off = h.actor.subscribe({ handEnded: () => h.scheduler.setTimeout(() => h.actor.stop(), 1) });
    h.playHands(1);
    off();
    await recorder.flush();
    const lastHand = h.handsEnded.at(-1)!;
    const ada = lastHand.participants.find((p) => p.seat === 3)!;

    const report = await recoverAfterRestart(dbh.db);
    const closed = report.closedSessions.find((s) => s.sessionId === ada.sessionId)!;
    expect(closed).toMatchObject({ occupantKind: "human", userId: "user-ada", cashOut: ada.endStack });
  });

  it("never keeps driver error text, which would quote hole cards", async () => {
    const h = new Harness({ tableId: "rec-unregistered", name: "x" }).withAis([0, 1, 2]);
    const recorder = new HandRecorder(dbh.db);
    // No registerTable(): every write violates a foreign key.
    h.actor.subscribe(recorder);
    h.actor.start();
    h.playHands(2);
    h.actor.stop();
    await recorder.flush();
    expect(recorder.errors.length).toBeGreaterThan(0);
    const cards = h.handsStarted.flatMap((r) => r.participants.flatMap((p) => p.holeCards));
    const seeds = h.handsStarted.map((r) => r.seed);
    for (const error of recorder.errors) {
      expect(error).toBeInstanceOf(RecorderWriteError);
      const text = `${(error as Error).message} ${JSON.stringify(error)} ${String((error as Error).stack)}`;
      expect((error as RecorderWriteError).code).toBe("23503");
      for (const c of cards) expect(text).not.toContain(c.length === 2 ? `"${c}"` : c);
      for (const seed of seeds) expect(text).not.toContain(seed);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    }
  });

  it("replays stored hands to each viewer without revealing anyone else's unshown cards", async () => {
    const { h, recorder } = await recordedTable("rec-5");
    h.actor.requestSeat(3, human("ada"));
    h.actor.setSeatPolicy(3, { refill: null });
    h.actor.start();
    h.playHands(30);
    h.actor.stop();
    await recorder.flush();

    const { db } = dbh;
    const done = await db.select().from(schema.hands).where(eq(schema.hands.tableId, "rec-5"));
    let checked = 0;
    for (const hand of done.filter((x) => x.status === "complete")) {
      const rows = await db.select().from(schema.handEvents).where(eq(schema.handEvents.handId, hand.id));
      const parts = await db
        .select()
        .from(schema.handParticipants)
        .innerJoin(schema.seatSessions, eq(schema.seatSessions.id, schema.handParticipants.seatSessionId))
        .where(eq(schema.handParticipants.handId, hand.id));
      const events = rows
        .sort((a, b) => a.seq - b.seq)
        .map((r) => ({
          visibility: (r.visibility === "public" ? { kind: "public" } : { kind: "seat", seat: Number(r.visibility.split(":")[1]) }) as Visibility,
          event: r.payload as HandEvent,
        }));
      const seats = parts.map((p) => ({
        seat: p.hand_participants.seatNo,
        occupant:
          p.seat_sessions.occupantKind === "human"
            ? ({ kind: "human", userId: p.seat_sessions.userId! } as const)
            : ({ kind: "ai" } as const),
      }));
      const shown = new Set(events.flatMap((e) => (e.event.type === "Showdown" ? e.event.hands.map((x) => x.seat) : [])));
      const adaPart = parts.find((p) => p.seat_sessions.userId === "user-ada");
      if (!adaPart) continue;
      const adaCards = adaPart.hand_participants.holeCards;
      const adaShown = shown.has(adaPart.hand_participants.seatNo);

      // Spectators and other users: Ada's cards only if she showed them.
      for (const viewer of [{ userId: null }, { userId: "someone-else" }]) {
        const json = JSON.stringify(projectCompletedHand(events, seats, viewer));
        for (const c of adaCards) {
          if (!adaShown) expect(json).not.toContain(`"${c}"`);
        }
        // AI hole cards are revealed after the hand.
        for (const p of parts.filter((x) => x.seat_sessions.occupantKind === "ai")) {
          for (const c of p.hand_participants.holeCards) expect(json).toContain(`"${c}"`);
        }
      }
      // Ada always sees her own.
      const own = JSON.stringify(projectCompletedHand(events, seats, { userId: "user-ada" }));
      for (const c of adaCards) expect(own).toContain(`"${c}"`);
      checked++;
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("records every AI decision with usage, cost and source, behind its hand row", async () => {
    const { AgentTelemetry, BudgetManager, ModelRegistry, OpenRouterClient } = await import("@arena/ai");
    const { startMockOpenRouter } = await import("@arena/mock-openrouter");
    const { AgentManager, RealScheduler, TableActor, DEFAULT_TABLE_CONFIG, buildRoster } = await import("../src");
    const models = (await import("../../../config/models.json")).default;
    const mock = await startMockOpenRouter({ apiKey: "k", costPerRequest: 0.0002 });
    const telemetry = new AgentTelemetry();
    const roster = buildRoster({
      seats: ModelRegistry.fromJson(models).defaultSeats(),
      client: new OpenRouterClient({ apiKey: "k", baseUrl: mock.url }),
      budget: new BudgetManager({ totalUsd: 5, maxPerDecisionUsd: 0.02 }),
      telemetry,
      timeoutMs: 2_000,
      dataCollection: "deny",
    });
    const scheduler = new RealScheduler();
    const actor = new TableActor({ ...DEFAULT_TABLE_CONFIG, tableId: "rec-ai", name: "rec-ai", interHandMs: 1 }, { scheduler });
    const recorder = new HandRecorder(dbh.db);
    await recorder.registerTable(actor.config);
    actor.subscribe(recorder);
    telemetry.onRecord((r) => recorder.aiDecision(r));
    let ended = 0;
    actor.subscribe({ handEnded: () => void (++ended >= 5 && queueMicrotask(() => actor.pause())) });
    const manager = new AgentManager({ actor, scheduler, agentFor: roster.agentFor, minThinkDisplayMs: 0 });
    manager.start();
    roster.occupants.forEach((o, seat) => actor.setSeatPolicy(seat, { refill: o }));
    actor.start();
    while (actor.tableStatus !== "paused") await new Promise((r) => setTimeout(r, 10));
    manager.stop();
    actor.stop();
    await manager.idle();
    await recorder.flush();
    await mock.close();
    expect(recorder.errors).toEqual([]);

    const rows = await dbh.db.select().from(schema.aiDecisions);
    const ours = rows.filter((r) => telemetry.records.some((t) => t.turnId === r.turnId));
    expect(ours).toHaveLength(telemetry.records.length);
    for (const row of ours) {
      expect(row).toMatchObject({ source: "model", costUsd: 0.0002, costEstimated: false, rated: true, promptVersion: "neutral-v1" });
      expect(row.modelId).toBe(row.servedModel);
      expect(row.reservedUsd).toBeGreaterThan(0);
      expect(row.promptTokens).toBeGreaterThan(0);
      // The prompt itself (with hole cards) is not stored; only its hash.
      expect(JSON.stringify(row)).not.toContain("Hole:");
    }
  });
});
