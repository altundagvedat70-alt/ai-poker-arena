import { randomUUID } from "node:crypto";
import {
  ENGINE_ID,
  EngineDisagreementError,
  EngineTable,
  IllegalIntentError,
  generateSeed,
  seedCommitment,
  type EmittedEvent,
  type HandSeed,
  type BlindPlan,
} from "@arena/engine-adapter";
import type {
  ActionIntent,
  ActionSource,
  ArenaEvent,
  EventEnvelope,
  HandEvent,
  Occupant,
  SeatNo,
  SeatStatus,
  TableStatus,
  Visibility,
} from "@arena/protocol";
import type { SourceSeat, TableProjectionSource } from "@arena/projector";
import type { Scheduler, TimerHandle } from "./scheduler";
import type {
  ActionResult,
  ArenaTableConfig,
  HandEndRecord,
  HandStartRecord,
  LeaveMode,
  OccupantSpec,
  SeatSessionRecord,
  SubmitOptions,
  TableListener,
  TurnNotice,
} from "./types";

export type SeatPhase = "empty" | "reserved" | "seated" | "sitting_out";

interface SeatRuntime {
  seat: SeatNo;
  phase: SeatPhase;
  occupant: OccupantSpec | null;
  session: SeatSessionRecord | null;
  leave: LeaveMode | null;
  connected: boolean;
  disconnectedAt: number | null;
  /** Chips held for a sitting-out player, who is not in the engine. */
  heldStack: number;
  sitOutHands: number;
  sitOutSince: number | null;
  returnRequested: boolean;
  /** Occupant to install at the next hand boundary (model swap or human claim). */
  pendingSwap: OccupantSpec | null;
  /** Policy: a human may claim this seat from its AI. */
  claimable: boolean;
  /** Policy: AI to seat here whenever the seat falls empty. */
  refill: OccupantSpec | null;
  /** A seated human asked to sit out from the next hand (M4). */
  sitOutRequested: boolean;
}

interface OpenTurn {
  turnId: string;
  seat: SeatNo;
  deadlineAt: number;
  timer: TimerHandle;
}

export interface TableActorDeps {
  scheduler: Scheduler;
  /** Hand seeds; defaults to 32 bytes from the OS CSPRNG. */
  seeds?: () => HandSeed;
  ids?: () => string;
  /** Verified boundary snapshot for a new heads-up or six-seat elimination hand; cash defaults remain unchanged. */
  initialStacks?: readonly number[];
  initialBlinds?: BlindPlan;
}

/**
 * Single-writer owner of one table. Every public method is a synchronous
 * command; JavaScript's run-to-completion semantics make each one atomic, so
 * human intents, AI decisions, timers and admin commands can never interleave
 * inside a transition. Membership changes apply only between hands.
 */
export class TableActor {
  readonly config: ArenaTableConfig;
  private readonly engine: EngineTable;
  private readonly scheduler: Scheduler;
  private readonly seeds: () => HandSeed;
  private readonly ids: () => string;
  private firstDeal = true;
  private readonly initialStacks?: readonly number[];
  private readonly initialBlinds?: BlindPlan;
  private readonly initialSeated = new Set<number>();
  private readonly eliminatedSeats = new Set<number>();
  private readonly listeners: TableListener[] = [];
  private readonly seats: SeatRuntime[];

  private status: TableStatus = "waiting";
  private paused = false;
  private seq = 0;
  private stateVersion = 0;
  private turnCounter = 0;
  private handId: string | null = null;
  private handLog: EventEnvelope[] = [];
  private handSessions = new Map<SeatNo, string>();
  private turn: OpenTurn | null = null;
  private completedTurns = new Set<string>();
  private boundaryTimer: TimerHandle | null = null;
  private ledgerIn = 0;
  private ledgerOut = 0;
  private stopped = false;
  private inTransition = false;
  /**
   * Connection state per human user, independent of seat phase, so a user who
   * disconnects while reserved or while claiming an AI seat is seated as
   * disconnected (and sat out) rather than being dealt in to time out forever.
   */
  private readonly disconnectedSince = new Map<string, number>();
  /** Set after an engine fault; the table stays frozen until restarted. */
  private faulted = false;

  constructor(config: ArenaTableConfig, deps: TableActorDeps) {
    if(config.elimination && (![2,6].includes(config.maxSeats) || config.aiAutoRebuy))throw new Error("Elimination requires two or six seats and no automatic rebuys");
    this.config = config;
    this.scheduler = deps.scheduler;
    this.seeds = deps.seeds ?? generateSeed;
    this.ids = deps.ids ?? randomUUID;
    // Six-seat snapshots exist only for elimination tournaments: a zero entry is an eliminated, permanently empty seat.
    const sixSeat=config.maxSeats===6 && !!config.elimination;
    if (deps.initialStacks && (deps.initialStacks.length!==config.maxSeats || deps.initialStacks.some(n=>!Number.isSafeInteger(n)||n<(sixSeat?0:1)) || deps.initialStacks.filter(n=>n>0).length<2 || !Number.isSafeInteger(deps.initialStacks.reduce((a,b)=>a+b,0)))) throw new Error("Invalid initial stack snapshot");
    if ((deps.initialStacks || deps.initialBlinds) && config.maxSeats!==2 && !sixSeat) throw new Error("Boundary snapshots are heads-up or elimination-tournament only");
    if (config.maxSeats===2 && deps.initialBlinds && (![0,1].includes(deps.initialBlinds.buttonSeat) || deps.initialBlinds.smallBlindSeat!==deps.initialBlinds.buttonSeat || deps.initialBlinds.bigBlindSeat!==1-deps.initialBlinds.buttonSeat)) throw new Error("Invalid heads-up blind positions");
    if (sixSeat && (deps.initialBlinds || deps.initialStacks)) {
      if (!deps.initialBlinds || !deps.initialStacks) throw new Error("A tournament boundary needs both stacks and blind positions");
      const alive=deps.initialStacks.flatMap((n,seat)=>n>0?[seat]:[]),after=(seat:number)=>alive.find(s=>s>seat)??alive[0]!;
      const {buttonSeat,smallBlindSeat,bigBlindSeat}=deps.initialBlinds;
      const valid=alive.length===2 ? alive.includes(buttonSeat) && smallBlindSeat===buttonSeat && bigBlindSeat===after(buttonSeat)
        : alive.includes(buttonSeat) && smallBlindSeat===after(buttonSeat) && bigBlindSeat===after(smallBlindSeat);
      if (!valid) throw new Error("Invalid tournament blind positions");
      deps.initialStacks.forEach((n,seat)=>{if(n===0)this.eliminatedSeats.add(seat);});
    }
    this.initialStacks=deps.initialStacks ? [...deps.initialStacks] : undefined;
    this.initialBlinds=deps.initialBlinds ? {...deps.initialBlinds} : undefined;
    this.engine = new EngineTable({ smallBlind: config.smallBlind, bigBlind: config.bigBlind, maxSeats: config.maxSeats });
    this.seats = Array.from({ length: config.maxSeats }, (_, seat) => ({
      seat,
      phase: "empty",
      occupant: null,
      session: null,
      leave: null,
      connected: true,
      disconnectedAt: null,
      heldStack: 0,
      sitOutHands: 0,
      sitOutSince: null,
      returnRequested: false,
      pendingSwap: null,
      claimable: false,
      refill: null,
      sitOutRequested: false,
    }));
  }

  // ───────────────────────────── observers ─────────────────────────────

  subscribe(listener: TableListener): () => void {
    this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  get tableStatus(): TableStatus {
    return this.status;
  }

  get version(): number {
    return this.stateVersion;
  }

  get currentHandId(): string | null {
    return this.handId;
  }

  get openTurn(): Readonly<Omit<OpenTurn, "timer">> | null {
    return this.turn ? { turnId: this.turn.turnId, seat: this.turn.seat, deadlineAt: this.turn.deadlineAt } : null;
  }

  /** The seat a human user holds at this table, if any. */
  seatOfUser(userId: string): SeatNo | null {
    const rt = this.seats.find((s) => s.occupant?.kind === "human" && s.occupant.userId === userId);
    return rt ? rt.seat : null;
  }

  // ───────────────────────────── commands ─────────────────────────────

  /** Begin play: seat any configured refills and deal if possible. */
  start(): void {
    this.mutate(() => this.boundaryAndDeal());
  }

  stop(): void {
    this.stopped = true;
    if (this.turn) this.scheduler.clearTimeout(this.turn.timer);
    if (this.boundaryTimer) this.scheduler.clearTimeout(this.boundaryTimer);
    this.turn = null;
    this.boundaryTimer = null;
  }

  /** Operator policy for a seat: AI refill when empty, and whether humans may claim it. */
  setSeatPolicy(seat: SeatNo, policy: { refill?: OccupantSpec | null; claimable?: boolean }): void {
    const rt = this.seatRuntime(seat);
    if (policy.refill !== undefined) rt.refill = policy.refill;
    if (policy.claimable !== undefined) rt.claimable = policy.claimable;
  }

  /**
   * Take a seat from the next hand. An empty seat is reserved; a claimable AI
   * seat is handed over once its AI finishes the current hand.
   */
  requestSeat(seat: SeatNo, occupant: OccupantSpec): { ok: true } | { ok: false; reason: string } {
    if(this.config.elimination)return {ok:false,reason:"Elimination tables do not accept seat changes"};
    const rt = this.seats[seat];
    if (!rt) return { ok: false, reason: "No such seat" };
    if (occupant.kind === "human" && this.seatOfUser(occupant.userId) !== null) {
      return { ok: false, reason: "Already seated at this table" };
    }
    if (occupant.kind === "human" && this.pendingSeatOfUser(occupant.userId) !== null) {
      return { ok: false, reason: "Already waiting for a seat at this table" };
    }
    const claimingAi = rt.phase === "seated" && rt.occupant?.kind === "ai" && rt.claimable && occupant.kind === "human";
    if (rt.phase !== "empty" && !claimingAi) return { ok: false, reason: "Seat is taken" };
    if (rt.pendingSwap) return { ok: false, reason: "Seat is already changing hands" };

    this.mutate(() => {
      if (claimingAi) {
        rt.pendingSwap = occupant;
      } else {
        rt.phase = "reserved";
        rt.occupant = occupant;
        if (occupant.kind === "human") {
          const since = this.disconnectedSince.get(occupant.userId);
          rt.connected = since === undefined;
          rt.disconnectedAt = since ?? null;
        }
        this.emitSeat(rt);
      }
      if (!this.engine.handInProgress && !this.boundaryTimer) this.boundaryAndDeal();
    });
    return { ok: true };
  }

  /**
   * Leave Table. Acknowledged at once (the seat shows "leaving").
   *
   * Between hands, or when not dealt in, the seat is released immediately.
   * Mid-hand, the default "now" asks nothing more of the player: on each of
   * their turns the table checks when checking is free and folds when facing
   * a bet (immediately if it is their turn now). They stay seated until the
   * hand settles, so any pot they are still in is paid to them, and are
   * cashed out and released at the hand boundary. The player is never removed
   * from the engine mid-hand (finding G2). "after_hand" is the opt-in variant
   * that lets them play the hand out themselves.
   */
  leave(seat: SeatNo, mode: LeaveMode = "now"): { ok: true } | { ok: false; reason: string } {
    const rt = this.seats[seat];
    if (!rt || rt.phase === "empty") return { ok: false, reason: "Seat is empty" };
    this.mutate(() => {
      const dealtIn = this.engine.handInProgress && this.handSessions.has(seat);
      if (!dealtIn || rt.phase !== "seated") {
        this.vacate(rt, "left");
        return;
      }
      rt.leave = mode;
      rt.pendingSwap = null;
      this.emitSeat(rt);
      if (mode === "now" && this.turn?.seat === seat) this.applyIntent(seat, this.engine.passiveIntent(), "leave_now");
    });
    return { ok: true };
  }

  /**
   * Connection state of a human user at this table. A seated player keeps
   * playing while disconnected (their clock still runs) and is sat out at the
   * first hand boundary after the grace period. Also tracked for users who
   * are only reserving or claiming a seat.
   */
  setConnected(userId: string, connected: boolean): void {
    // Sockets open and close after a session ends; a stopped table has nothing to update.
    // (Throwing here ran inside a WebSocket event handler and crashed the process.)
    if (this.stopped) return;
    const now = this.scheduler.now();
    if (connected) this.disconnectedSince.delete(userId);
    else if (!this.disconnectedSince.has(userId)) this.disconnectedSince.set(userId, now);
    const seat = this.seatOfUser(userId);
    if (seat === null) return;
    const rt = this.seats[seat]!;
    if (rt.connected === connected) return;
    this.mutate(() => {
      rt.connected = connected;
      rt.disconnectedAt = connected ? null : (this.disconnectedSince.get(userId) ?? now);
      this.emitSeat(rt);
    });
  }

  /** The seat a human is waiting to take over from its AI, if any. */
  pendingSeatOfUser(userId: string): SeatNo | null {
    const rt = this.seats.find((s) => s.pendingSwap?.kind === "human" && s.pendingSwap.userId === userId);
    return rt ? rt.seat : null;
  }

  /** Withdraw a seat claim that has not taken effect yet (the AI keeps the seat). */
  cancelSeatRequest(userId: string): { ok: true } | { ok: false; reason: string } {
    const seat = this.pendingSeatOfUser(userId);
    if (seat === null) return { ok: false, reason: "No pending seat request" };
    this.mutate(() => {
      this.seats[seat]!.pendingSwap = null;
    });
    return { ok: true };
  }

  /**
   * "Sit out next hand": the human keeps the seat and their chips but is not
   * dealt in from the next hand boundary (the M1 sit-out rules then apply,
   * including release after the configured hands or time). Calling it again
   * before the boundary withdraws the request.
   */
  requestSitOut(userId: string, sitOut: boolean): { ok: true } | { ok: false; reason: string } {
    const seat = this.seatOfUser(userId);
    if (seat === null) return { ok: false, reason: "Not seated" };
    const rt = this.seats[seat]!;
    if (rt.phase !== "seated") return { ok: false, reason: "Not playing" };
    this.mutate(() => {
      rt.sitOutRequested = sitOut;
      this.emitSeat(rt);
    });
    return { ok: true };
  }

  /** What a human's seat is doing (for their own client; never broadcast). */
  humanSeatInfo(userId: string): {
    seat: SeatNo | null;
    pendingSeat: SeatNo | null;
    phase: SeatPhase | null;
    leave: LeaveMode | null;
    sitOutRequested: boolean;
    connected: boolean;
  } {
    const seat = this.seatOfUser(userId);
    const rt = seat === null ? null : this.seats[seat]!;
    return {
      seat,
      pendingSeat: this.pendingSeatOfUser(userId),
      phase: rt?.phase ?? null,
      leave: rt?.leave ?? null,
      sitOutRequested: rt?.sitOutRequested ?? false,
      connected: rt?.connected ?? true,
    };
  }

  /** Humans seated, reserved or waiting to take a seat. */
  get humanCount(): number {
    return this.seats.filter((s) => s.occupant?.kind === "human" || s.pendingSwap?.kind === "human").length;
  }

  /** "I'm back": a sitting-out human returns at the next hand. */
  sitIn(userId: string): void {
    const seat = this.seatOfUser(userId);
    if (seat === null) return;
    const rt = this.seats[seat]!;
    if (rt.phase !== "sitting_out") return;
    this.mutate(() => {
      rt.returnRequested = true;
      if (!this.engine.handInProgress && !this.boundaryTimer) this.boundaryAndDeal();
    });
  }

  /** Operator: replace a seat's occupant (typically an AI model) from the next hand. */
  swapOccupant(seat: SeatNo, occupant: OccupantSpec): void {
    const rt = this.seatRuntime(seat);
    this.mutate(() => {
      rt.pendingSwap = occupant;
      if (!this.engine.handInProgress && !this.boundaryTimer) this.boundaryAndDeal();
    });
  }

  pause(reason = "operator"): void {
    this.mutate(() => {
      this.paused = true;
      if (!this.engine.handInProgress) {
        if (this.boundaryTimer) this.scheduler.clearTimeout(this.boundaryTimer);
        this.boundaryTimer = null;
        this.setStatus("paused", reason);
      }
    });
  }

  resume(): void {
    if (!this.paused || this.faulted) return;
    this.mutate(() => {
      this.paused = false;
      if (!this.engine.handInProgress) this.boundaryAndDeal();
    });
  }

  /** A human's or an agent's answer to an open turn. */
  submitAction(seat: SeatNo, intent: ActionIntent, opts: SubmitOptions): ActionResult {
    if (this.completedTurns.has(opts.turnId)) return { ok: true, duplicate: true };
    if (this.faulted) return { ok: false, reason: "NO_HAND", message: "Table is paused after an engine fault" };
    if (!this.engine.handInProgress || !this.turn) return { ok: false, reason: "NO_HAND", message: "No action is pending" };
    if (this.turn.seat !== seat) return { ok: false, reason: "NOT_YOUR_TURN", message: `Seat ${this.turn.seat} is to act` };
    if (this.turn.turnId !== opts.turnId) return { ok: false, reason: "STALE", message: "That turn is over" };
    try {
      this.mutate(() => this.applyIntent(seat, intent, opts.source));
      if (this.faulted) return { ok: false, reason: "NO_HAND", message: "Table is paused after an engine fault" };
      return { ok: true };
    } catch (error) {
      if (error instanceof IllegalIntentError) return { ok: false, reason: "ILLEGAL", message: error.message };
      throw error;
    }
  }

  // ───────────────────────────── projection ─────────────────────────────

  /** Server-internal view for the projectors. Never serialize it. */
  projectionSource(): TableProjectionSource {
    const view = this.engine.view();
    const bySeat = new Map(view.seats.map((s) => [s.seat, s]));
    const legal = this.turn ? this.engine.legalActions() : null;

    const seats: SourceSeat[] = this.seats.map((rt) => {
      const e = rt.phase === "seated" ? bySeat.get(rt.seat) : undefined;
      const dealtIn = !!e && e.dealt && this.handSessions.has(rt.seat);
      const inHand = dealtIn && e!.status !== "folded";
      return {
        seat: rt.seat,
        occupant: occupantWithUser(rt.occupant),
        status: this.seatStatus(rt),
        connected: rt.connected,
        stack: rt.phase === "sitting_out" ? rt.heldStack : (e?.stack ?? 0),
        streetBet: e?.streetBet ?? 0,
        inHand,
        dealtIn,
        holeCards: dealtIn ? e!.holeCards : null,
        shownCards: dealtIn ? e!.shownCards : null,
      };
    });

    return {
      tableId: this.config.tableId,
      tableName: this.config.name,
      status: this.status,
      stateVersion: this.stateVersion,
      handId: this.handId,
      handNo: view.handNo,
      street: view.street,
      buttonSeat: view.buttonSeat,
      smallBlind: this.config.smallBlind,
      bigBlind: this.config.bigBlind,
      board: view.board,
      pots: view.pots,
      actionTo: view.actionTo,
      turnDeadlineAt: this.turn?.deadlineAt ?? null,
      legal,
      holeCamAllowed: this.config.holeCamAllowed,
      seats,
      handEvents: [...this.handLog],
    };
  }

  // ───────────────────────────── internals ─────────────────────────────

  private seatRuntime(seat: SeatNo): SeatRuntime {
    const rt = this.seats[seat];
    if (!rt) throw new Error(`No seat ${seat}`);
    return rt;
  }

  /** Every command runs inside one transition: version bump, then integrity check. */
  private mutate<T>(fn: () => T): T {
    if (this.stopped) throw new Error("Table is stopped");
    // Listeners run inside transitions; a command from one would nest a
    // transition inside another. They must schedule their work instead.
    if (this.inTransition) throw new Error("Reentrant table command: schedule it instead of calling from a listener");
    this.inTransition = true;
    const versionBefore = this.stateVersion;
    try {
      this.stateVersion++;
      const result = fn();
      this.checkIntegrity();
      return result;
    } catch (error) {
      if (error instanceof EngineDisagreementError) {
        // The engine and our rules disagree: a bug, never a player error.
        // Freeze the table rather than continue from a state we cannot
        // vouch for; a restart voids the hand and restores its stacks.
        this.faulted = true;
        this.paused = true;
        if (this.turn) this.scheduler.clearTimeout(this.turn.timer);
        if (this.boundaryTimer) this.scheduler.clearTimeout(this.boundaryTimer);
        this.turn = null;
        this.boundaryTimer = null;
        for (const l of this.listeners) l.engineFault?.({ tableId: this.config.tableId, handId: this.handId, message: error.message });
        this.status = "paused";
        this.emit({ kind: "public" }, { type: "TableStatusChanged", status: "paused", reason: "engine fault" });
        return undefined as T;
      }
      // Commands validate before changing anything (the engine is a pure
      // reducer), so a rejected command must not even advance the version.
      this.stateVersion = versionBefore;
      throw error;
    } finally {
      this.inTransition = false;
    }
  }

  private emit(visibility: Visibility, event: ArenaEvent): void {
    const env: EventEnvelope = {
      seq: ++this.seq,
      tableId: this.config.tableId,
      handId: this.handId,
      stateVersion: this.stateVersion,
      at: this.scheduler.now(),
      visibility,
      event,
    };
    if (this.handId) this.handLog.push(env);
    for (const l of this.listeners) l.event?.(env);
  }

  private publish(events: EmittedEvent[]): void {
    for (const e of events) this.emit(e.visibility, e.event);
  }

  private setStatus(status: TableStatus, reason: string): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ kind: "public" }, { type: "TableStatusChanged", status, reason });
  }

  private seatStatus(rt: SeatRuntime): SeatStatus {
    if (rt.phase === "empty") return "empty";
    if (rt.phase === "reserved") return "reserved";
    if (rt.phase === "sitting_out") return "sitting_out";
    if (rt.leave) return "leaving";
    const e = this.engine.view().seats.find((s) => s.seat === rt.seat);
    if (!e) return "waiting";
    if (this.engine.handInProgress) {
      if (!this.handSessions.has(rt.seat) || !e.dealt) return "waiting";
      return e.status === "all_in" ? "all_in" : e.status === "folded" ? "folded" : "active";
    }
    return e.stack === 0 ? "busted" : "active";
  }

  private emitSeat(rt: SeatRuntime, cashOut?: number): void {
    const stack =
      rt.phase === "sitting_out"
        ? rt.heldStack
        : rt.phase === "seated"
          ? (this.engine.view().seats.find((s) => s.seat === rt.seat)?.stack ?? 0)
          : 0;
    this.emit(
      { kind: "public" },
      {
        type: "SeatChanged",
        seat: rt.seat,
        status: this.seatStatus(rt),
        occupant: publicOccupant(rt.occupant),
        stack,
        ...(cashOut !== undefined ? { cashOut } : {}),
      },
    );
  }

  private applyIntent(seat: SeatNo, intent: ActionIntent, source: ActionSource): void {
    // The engine validates first; an illegal intent throws here and the turn stays open.
    const events = this.engine.act(seat, intent, source, this.scheduler.now());
    const turn = this.turn;
    if (turn) {
      this.scheduler.clearTimeout(turn.timer);
      this.completedTurns.add(turn.turnId);
      this.turn = null;
    }
    this.publish(events);
    this.afterTransition(events);
  }

  private afterTransition(events: EmittedEvent[]): void {
    const last = [...events].reverse().find((e) => e.event.type === "TurnStarted" || e.event.type === "HandEnded");
    if (!last) return;
    if (last.event.type === "HandEnded") this.onHandEnded(last.event);
    else if (last.event.type === "TurnStarted") this.beginTurn(last.event.seat);
  }

  private beginTurn(seat: SeatNo): void {
    const legal = this.engine.legalActions();
    if (!legal || legal.seat !== seat) throw new Error(`Turn for seat ${seat} has no legal actions`);
    const rt = this.seatRuntime(seat);

    if (EngineTable.isNoDecision(legal)) return this.applyIntent(seat, { kind: "check" }, "auto");
    if (rt.leave === "now") return this.applyIntent(seat, this.engine.passiveIntent(), "leave_now");

    const occupant = rt.occupant!;
    const ms = occupant.kind === "human" ? this.config.humanActionMs : this.config.agentTimeoutMs + this.config.agentGraceMs;
    const turnId = `${this.handId}:${++this.turnCounter}`;
    const deadlineAt = this.scheduler.now() + ms;
    const timer = this.scheduler.setTimeout(() => this.onTurnTimeout(turnId), ms);
    this.turn = { turnId, seat, deadlineAt, timer };

    const notice: TurnNotice = {
      tableId: this.config.tableId,
      handId: this.handId!,
      seat,
      occupant,
      legal,
      stateVersion: this.stateVersion,
      turnId,
      deadlineAt,
    };
    for (const l of this.listeners) l.turn?.(notice);
  }

  private onTurnTimeout(turnId: string): void {
    if (this.stopped || this.turn?.turnId !== turnId) return;
    const seat = this.turn.seat;
    const human = this.seats[seat]!.occupant?.kind === "human";
    this.mutate(() => this.applyIntent(seat, this.engine.passiveIntent(), human ? "human_timeout" : "fallback_timeout"));
  }

  private onHandEnded(ended: Extract<HandEvent, { type: "HandEnded" }>): void {
    const view = this.engine.view();
    const shown = new Set<SeatNo>();
    for (const env of this.handLog) if (env.event.type === "Showdown") for (const h of env.event.hands) shown.add(h.seat);
    const record: HandEndRecord = {
      tableId: this.config.tableId,
      handId: ended.handId,
      endedAt: this.scheduler.now(),
      seed: ended.seed,
      board: view.board,
      totalPot: ended.winners.reduce((sum, w) => sum + w.amount, 0),
      participants: ended.stacks.map((s) => ({
        seat: s.seat,
        sessionId: this.handSessions.get(s.seat)!,
        endStack: s.stack,
        net: ended.net.find((n) => n.seat === s.seat)?.amount ?? 0,
        shown: shown.has(s.seat),
      })),
      events: [...this.handLog],
    };
    for (const l of this.listeners) l.handEnded?.(record);

    this.setStatus(this.paused ? "paused" : "between_hands", "hand ended");
    if (this.paused) return;
    this.boundaryTimer = this.scheduler.setTimeout(() => {
      this.boundaryTimer = null;
      if (!this.stopped) this.mutate(() => this.boundaryAndDeal());
    }, this.config.interHandMs);
  }

  /** Apply queued membership changes, then deal if two or more can play. */
  private boundaryAndDeal(): void {
    if (this.engine.handInProgress) return;
    this.handId = null;
    this.handSessions = new Map();
    this.applyBoundary();
    this.tryStartHand();
  }

  private applyBoundary(): void {
    const now = this.scheduler.now();
    for (const rt of this.seats) {
      if (rt.phase === "seated" || rt.phase === "sitting_out") {
        const stack = rt.phase === "seated" ? (this.engine.view().seats.find((s) => s.seat === rt.seat)?.stack ?? 0) : rt.heldStack;
        if (rt.leave) {
          this.vacate(rt, "left");
        } else if (rt.pendingSwap) {
          const next = rt.pendingSwap;
          this.vacate(rt, "swapped");
          this.seatOccupant(rt, next);
          continue;
        } else if (stack === 0) {
          if(this.config.elimination)this.eliminatedSeats.add(rt.seat);
          // Busted: AIs buy back in; a human's session ends (rebuys come with wallets in M4).
          if (rt.phase === "seated" && rt.occupant?.kind === "ai" && this.config.aiAutoRebuy) {
            this.engine.rebuy(rt.session!.sessionId, this.config.buyIn, now);
            rt.session!.buyInTotal += this.config.buyIn;
            this.ledgerIn += this.config.buyIn;
            for (const l of this.listeners) l.sessionToppedUp?.({ ...rt.session! });
            this.emitSeat(rt);
          } else {
            this.vacate(rt, "busted");
          }
        } else if (rt.phase === "seated" && rt.occupant?.kind === "human" && rt.sitOutRequested) {
          this.sitOut(rt);
        } else if (
          rt.phase === "seated" &&
          rt.occupant?.kind === "human" &&
          !rt.connected &&
          now - (rt.disconnectedAt ?? now) >= this.config.disconnectGraceMs
        ) {
          this.sitOut(rt);
        } else if (rt.phase === "sitting_out") {
          if (rt.returnRequested && rt.connected) this.returnFromSitOut(rt);
          else if (
            rt.sitOutHands >= this.config.sitOutHandsBeforeRelease ||
            now - (rt.sitOutSince ?? now) >= this.config.sitOutMsBeforeRelease
          ) {
            this.vacate(rt, "sat_out");
          }
        }
      }

      if (rt.phase === "reserved") this.seatOccupant(rt, rt.occupant!);
      if (rt.phase === "empty" && rt.refill && !this.eliminatedSeats.has(rt.seat)) this.seatOccupant(rt, rt.refill);
    }
  }

  private seatOccupant(rt: SeatRuntime, occupant: OccupantSpec): void {
    if (this.eliminatedSeats.has(rt.seat)) throw new Error("An eliminated seat cannot be reseated");
    const now = this.scheduler.now();
    const buyIn=this.initialStacks && !this.initialSeated.has(rt.seat) ? this.initialStacks[rt.seat]! : this.config.buyIn;
    this.initialSeated.add(rt.seat);
    const session: SeatSessionRecord = {
      sessionId: this.ids(),
      tableId: this.config.tableId,
      seat: rt.seat,
      occupant,
      startedAt: now,
      endedAt: null,
      buyInTotal: buyIn,
      cashOut: null,
      endReason: null,
    };
    this.engine.sit(rt.seat, session.sessionId, buyIn, now);
    this.ledgerIn += buyIn;
    const since = occupant.kind === "human" ? this.disconnectedSince.get(occupant.userId) : undefined;
    Object.assign(rt, freshSeat(rt), {
      phase: "seated",
      occupant,
      session,
      connected: since === undefined,
      disconnectedAt: since ?? null,
    });
    for (const l of this.listeners) l.sessionOpened?.({ ...session });
    this.emitSeat(rt);
  }

  private vacate(rt: SeatRuntime, reason: string): void {
    let cashOut = 0;
    if (rt.phase === "seated") cashOut = this.engine.stand(rt.session!.sessionId, this.scheduler.now())?.cashOut ?? 0;
    else if (rt.phase === "sitting_out") cashOut = rt.heldStack;
    if (rt.session) {
      this.ledgerOut += cashOut;
      const closed = { ...rt.session, endedAt: this.scheduler.now(), cashOut, endReason: reason };
      for (const l of this.listeners) l.sessionClosed?.(closed);
    }
    Object.assign(rt, freshSeat(rt));
    this.emitSeat(rt, cashOut);
    if (rt.refill && reason !== "swapped" && !this.eliminatedSeats.has(rt.seat)) this.seatOccupant(rt, rt.refill);
  }

  private sitOut(rt: SeatRuntime): void {
    const out = this.engine.stand(rt.session!.sessionId, this.scheduler.now());
    rt.phase = "sitting_out";
    rt.heldStack = out?.cashOut ?? 0;
    rt.sitOutHands = 0;
    rt.sitOutSince = this.scheduler.now();
    rt.returnRequested = false;
    rt.sitOutRequested = false;
    this.emitSeat(rt);
  }

  private returnFromSitOut(rt: SeatRuntime): void {
    this.engine.sit(rt.seat, rt.session!.sessionId, rt.heldStack, this.scheduler.now());
    rt.phase = "seated";
    rt.heldStack = 0;
    rt.sitOutHands = 0;
    rt.sitOutSince = null;
    rt.returnRequested = false;
    this.emitSeat(rt);
  }

  private tryStartHand(): void {
    if (this.paused) {
      this.setStatus("paused", "paused");
      return;
    }
    if (!this.engine.canStartHand()) {
      this.setStatus("waiting", "not enough players");
      return;
    }
    const handId = this.ids();
    const seed = this.seeds();
    const now = this.scheduler.now();
    this.handId = handId;
    this.handLog = [];
    this.completedTurns = new Set();
    this.handSessions = new Map(
      this.seats.filter((rt) => rt.phase === "seated").map((rt) => [rt.seat, rt.session!.sessionId] as const),
    );
    for (const rt of this.seats) if (rt.phase === "sitting_out") rt.sitOutHands++;

    const events = this.engine.startHand(handId, seed, now, this.firstDeal && this.initialBlinds ? {blinds:this.initialBlinds} : {});
    this.firstDeal=false;
    const started = events.find((e) => e.event.type === "HandStarted")!.event as Extract<HandEvent, { type: "HandStarted" }>;
    // Only seats actually dealt in belong to this hand.
    for (const seat of [...this.handSessions.keys()]) {
      if (!started.seats.some((s) => s.seat === seat)) this.handSessions.delete(seat);
    }
    const cards = new Map(
      events.flatMap((e) => (e.event.type === "HoleCardsDealt" ? [[e.event.seat, e.event.cards] as const] : [])),
    );
    const record: HandStartRecord = {
      tableId: this.config.tableId,
      handId,
      handNo: started.handNo,
      startedAt: now,
      buttonSeat: started.buttonSeat,
      smallBlindSeat: started.smallBlindSeat,
      bigBlindSeat: started.bigBlindSeat,
      smallBlind: started.smallBlind,
      bigBlind: started.bigBlind,
      seed,
      seedCommitment: seedCommitment(seed, handId),
      engineId: ENGINE_ID,
      participants: started.seats.map((s) => ({
        seat: s.seat,
        sessionId: this.handSessions.get(s.seat)!,
        startStack: s.stack,
        holeCards: cards.get(s.seat)!,
      })),
    };
    for (const l of this.listeners) l.handStarted?.(record);

    this.setStatus("hand_in_progress", "hand started");
    this.publish(events);
    this.afterTransition(events);
  }

  /**
   * Chip ledger: everything bought in minus everything cashed out must equal
   * the chips on the table (stacks, bets and pots, plus stacks held for
   * sitting-out players). Checked after every command.
   */
  chipAudit(): { expected: number; actual: number; balanced: boolean } {
    const held = this.seats.reduce((sum, rt) => sum + (rt.phase === "sitting_out" ? rt.heldStack : 0), 0);
    const actual = this.engine.view().totalChips + held;
    const expected = this.ledgerIn - this.ledgerOut;
    return { expected, actual, balanced: actual === expected };
  }

  private checkIntegrity(): void {
    const { expected, actual, balanced } = this.chipAudit();
    if (balanced) return;
    this.paused = true;
    for (const l of this.listeners) l.integrityViolation?.({ tableId: this.config.tableId, expected, actual });
    this.setStatus("paused", "chip integrity violation");
  }
}

function freshSeat(rt: SeatRuntime): Partial<SeatRuntime> {
  return {
    phase: "empty",
    occupant: null,
    session: null,
    leave: null,
    connected: true,
    disconnectedAt: null,
    heldStack: 0,
    sitOutHands: 0,
    sitOutSince: null,
    returnRequested: false,
    pendingSwap: null,
    sitOutRequested: false,
    // Policy (claimable, refill) survives a change of occupant.
    claimable: rt.claimable,
    refill: rt.refill,
  };
}

function publicOccupant(o: OccupantSpec | null): Occupant | null {
  if (!o) return null;
  return o.kind === "ai" ? { kind: "ai", label: o.label, modelId: o.modelId } : { kind: "human", displayName: o.displayName };
}

function occupantWithUser(o: OccupantSpec | null): SourceSeat["occupant"] {
  if (!o) return null;
  return o.kind === "ai"
    ? { kind: "ai", label: o.label, modelId: o.modelId }
    : { kind: "human", displayName: o.displayName, userId: o.userId };
}
