import { z } from "zod";
import { CardSchema, PotSchema, SeatNoSchema, StreetSchema } from "./game";
import type { ArenaEvent } from "./events";
import { OccupantSchema, SeatStatusSchema, SeatViewSchema, SpectatorViewSchema, TableStatusSchema } from "./views";

/*
 * Live spectator channel (arena server → browser over WebSocket).
 *
 * Every outbound message is parsed with these strict schemas before it is
 * sent, and the *parsed* value is what goes on the wire, so a field the
 * allow-list did not intend can never reach a browser. Only public events
 * are carried; hole cards appear only once revealed at showdown.
 */

export const LIVE_PROTOCOL_VERSION = 1;

const HoleCards = z.tuple([CardSchema, CardSchema]);
const ActionKindSchema = z.enum(["fold", "check", "call", "bet", "raise"]);
export const ActionSourceSchema = z.enum([
  "human",
  "human_timeout",
  "pre_action",
  "model",
  "corrected",
  "fallback_timeout",
  "fallback_invalid",
  "fallback_error",
  "fallback_budget",
  "leave_now",
  "auto",
  "test",
]);

/** Public events only: `HoleCardsDealt` is seat-private and has no schema here. */
export const PublicEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("HandStarted"),
      handId: z.string(),
      handNo: z.number().int(),
      buttonSeat: SeatNoSchema,
      smallBlindSeat: SeatNoSchema.nullable(),
      bigBlindSeat: SeatNoSchema.nullable(),
      smallBlind: z.number().int(),
      bigBlind: z.number().int(),
      seats: z.array(z.object({ seat: SeatNoSchema, stack: z.number().int() }).strict()),
      seedCommitment: z.string(),
    })
    .strict(),
  z.object({ type: z.literal("BlindsPosted"), posts: z.array(z.object({ seat: SeatNoSchema, blind: z.enum(["small", "big"]), amount: z.number().int() }).strict()) }).strict(),
  z.object({ type: z.literal("TurnStarted"), seat: SeatNoSchema, street: StreetSchema }).strict(),
  z
    .object({
      type: z.literal("ActionTaken"),
      seat: SeatNoSchema,
      action: ActionKindSchema,
      chipsAdded: z.number().int(),
      streetBet: z.number().int(),
      allIn: z.boolean(),
      stackAfter: z.number().int(),
      source: ActionSourceSchema,
    })
    .strict(),
  z.object({ type: z.literal("UncalledBetReturned"), seat: SeatNoSchema, amount: z.number().int() }).strict(),
  z.object({ type: z.literal("StreetDealt"), street: z.enum(["flop", "turn", "river"]), cards: z.array(CardSchema), board: z.array(CardSchema) }).strict(),
  z.object({ type: z.literal("PotsUpdated"), pots: z.array(PotSchema) }).strict(),
  z.object({ type: z.literal("Showdown"), hands: z.array(z.object({ seat: SeatNoSchema, cards: HoleCards }).strict()) }).strict(),
  z
    .object({
      type: z.literal("HandEnded"),
      handId: z.string(),
      winners: z.array(z.object({ seat: SeatNoSchema, amount: z.number().int(), handRank: z.string().nullable(), bestHand: z.array(CardSchema).nullable() }).strict()),
      net: z.array(z.object({ seat: SeatNoSchema, amount: z.number().int() }).strict()),
      stacks: z.array(z.object({ seat: SeatNoSchema, stack: z.number().int() }).strict()),
      /** Revealed after the hand; verifies the commitment published at HandStarted. */
      seed: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SeatChanged"),
      seat: SeatNoSchema,
      status: SeatStatusSchema,
      occupant: OccupantSchema.nullable(),
      stack: z.number().int(),
      cashOut: z.number().int().optional(),
    })
    .strict(),
  z.object({ type: z.literal("TableStatusChanged"), status: TableStatusSchema, reason: z.string() }).strict(),
]);
export type PublicEvent = z.infer<typeof PublicEventSchema>;

// Keep the schema in step with the server's event types.
type _PublicEventsAreArenaEvents = PublicEvent extends ArenaEvent ? true : never;
const _publicEventsAreArenaEvents: _PublicEventsAreArenaEvents = true;
void _publicEventsAreArenaEvents;

/** Public model metadata for a seat. */
export const RosterEntrySchema = z
  .object({
    seat: SeatNoSchema,
    modelId: z.string(),
    label: z.string(),
    family: z.string(),
    /** "provider default", "effort low", "budget 512 tokens", "none". */
    reasoning: z.string(),
    /** USD per million tokens. */
    pricePerMTok: z.object({ input: z.number(), output: z.number() }).strict(),
    /** Completion budget per request (reasoning included). */
    maxTokens: z.number().int().optional(),
  })
  .strict();
export type RosterEntry = z.infer<typeof RosterEntrySchema>;

/* ── AI lineup (owner settings; frozen into each run) ───────────────────── */

export const ReasoningEffortSchema = z.enum(["max", "xhigh", "high", "medium", "low", "minimal", "none"]);
export type ReasoningEffortName = z.infer<typeof ReasoningEffortSchema>;

export const SeatSettingSchema = z
  .object({
    modelId: z.string().max(120),
    /** Omitted: the model's configured default. null: the provider's default. */
    effort: ReasoningEffortSchema.nullable().optional(),
    maxTokens: z.number().int().positive().max(1_000_000).optional(),
  })
  .strict();
export type SeatSetting = z.infer<typeof SeatSettingSchema>;

export const LineupSettingsSchema = z
  .object({
    preset: z.string().max(40).nullable(),
    seats: z.array(SeatSettingSchema).length(6),
    decisionTimeoutMs: z.number().int(),
    maxPerDecisionUsd: z.number(),
  })
  .strict();
export type LineupSettings = z.infer<typeof LineupSettingsSchema>;

/** What a run was started with (frozen). */
export const RunLineupSchema = z
  .object({ hash: z.string(), preset: z.string().nullable(), decisionTimeoutMs: z.number().int(), maxPerDecisionUsd: z.number() })
  .strict();
export type RunLineup = z.infer<typeof RunLineupSchema>;

export const LineupIssueSchema = z.object({ seat: z.number().int().nullable(), level: z.enum(["error", "warning"]), message: z.string() }).strict();
export type LineupIssueView = z.infer<typeof LineupIssueSchema>;

export const SeatEstimateSchema = z
  .object({
    seat: z.number().int(),
    modelId: z.string(),
    label: z.string(),
    tier: z.enum(["economy", "balanced", "frontier"]),
    reasoning: z.string(),
    maxTokens: z.number().int(),
    /** USD: the most one request can cost, and a typical decision. */
    perRequestWorstUsd: z.number(),
    typicalPerDecisionUsd: z.number(),
  })
  .strict();
export type SeatEstimate = z.infer<typeof SeatEstimateSchema>;

export const ModelInfoSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    family: z.string(),
    tier: z.enum(["economy", "balanced", "frontier"]),
    /** USD per million tokens (the higher of configured and live). */
    pricePerMTok: z.object({ input: z.number(), output: z.number(), reasoning: z.number().nullable() }).strict(),
    reasoning: z
      .object({
        supported: z.boolean(),
        mandatory: z.boolean(),
        efforts: z.array(ReasoningEffortSchema),
        providerDefault: ReasoningEffortSchema.nullable(),
        /** The configured default: an effort, a token budget, or the provider's default. */
        configured: z.string(),
      })
      .strict(),
    maxTokens: z.number().int(),
    maxTokensCeiling: z.number().int(),
    availability: z.object({ status: z.enum(["available", "missing", "deprecated", "unsuitable", "unchecked"]), detail: z.string().nullable() }).strict(),
    /** From this arena's own recorded live decisions; null when there are none. */
    observedLatency: z.object({ decisions: z.number().int(), p50Ms: z.number(), p90Ms: z.number() }).strict().nullable(),
    latencyNote: z.string(),
  })
  .strict();
export type ModelInfo = z.infer<typeof ModelInfoSchema>;

export const LineupEvaluationSchema = z
  .object({
    hash: z.string().nullable(),
    issues: z.array(LineupIssueSchema),
    /** No errors, and every seat is available and fits the per-decision cap. */
    liveReady: z.boolean(),
    seats: z.array(SeatEstimateSchema),
    perHandTypicalUsd: z.number(),
    perHandWorstUsd: z.number(),
  })
  .strict();
export type LineupEvaluation = z.infer<typeof LineupEvaluationSchema>;

export const ModelsStateSchema = z
  .object({
    catalog: z.object({ snapshot: z.string(), checkedAt: z.string().nullable(), error: z.string().nullable() }).strict(),
    models: z.array(ModelInfoSchema),
    presets: z.array(z.object({ name: z.string(), label: z.string(), description: z.string(), settings: LineupSettingsSchema }).strict()),
    settings: LineupSettingsSchema,
    evaluation: LineupEvaluationSchema,
    limits: z
      .object({
        decisionTimeoutMs: z.object({ min: z.number(), max: z.number() }).strict(),
        maxPerDecisionUsd: z.object({ min: z.number(), max: z.number() }).strict(),
        maxTokens: z.object({ min: z.number(), max: z.number() }).strict(),
      })
      .strict(),
    /** A run is active: saved changes apply to the next run. */
    runActive: z.boolean(),
    updatedAt: z.string().nullable(),
  })
  .strict();
export type ModelsState = z.infer<typeof ModelsStateSchema>;

export const RunModeSchema = z.enum(["practice", "live"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const RunPhaseSchema = z.enum(["running", "pausing", "paused", "stopping", "finished"]);
export type RunPhase = z.infer<typeof RunPhaseSchema>;

export const RunInfoSchema = z
  .object({
    runId: z.string(),
    mode: RunModeSchema,
    phase: RunPhaseSchema,
    finishReason: z.string().nullable(),
    handsRequested: z.number().int(),
    sessionCapUsd: z.number(),
    startedAt: z.string(),
    roster: z.array(RosterEntrySchema),
    lineup: RunLineupSchema.optional(),
  })
  .strict();
export type RunInfo = z.infer<typeof RunInfoSchema>;

const ModelRunStatsSchema = z
  .object({
    decisions: z.number().int(),
    model: z.number().int(),
    fallbacks: z.number().int(),
    timeouts: z.number().int(),
    errors: z.number().int(),
    meanLatencyMs: z.number(),
    costUsd: z.number(),
    netChips: z.number().int(),
    hands: z.number().int(),
    vpip: z.number().int(),
    pfr: z.number().int(),
    wins: z.number().int(),
    showdowns: z.number().int(),
  })
  .strict();

/** The run status snapshot (allow-listed operational fields, no cards). */
export const LiveStatusSchema = z
  .object({
    runId: z.string(),
    mode: z.enum(["live", "mock"]),
    state: z.enum(["running", "completed", "stopped"]),
    stopReason: z.string().nullable(),
    startedAt: z.string(),
    updatedAt: z.string(),
    handsRequested: z.number().int(),
    completedHands: z.number().int(),
    currentHand: z.object({ handNo: z.number().int(), street: StreetSchema }).strict().nullable(),
    decisions: z.object({ total: z.number().int(), fallbacks: z.number().int(), timeouts: z.number().int(), byModel: z.record(z.string(), ModelRunStatsSchema) }).strict(),
    lastAction: z
      .object({ at: z.string(), handNo: z.number().int(), seat: SeatNoSchema, model: z.string(), action: ActionKindSchema, chipsAdded: z.number().int(), allIn: z.boolean(), source: ActionSourceSchema })
      .strict()
      .nullable(),
    lastDecision: z.object({ model: z.string(), source: ActionSourceSchema, latencyMs: z.number(), errorClass: z.string().nullable() }).strict().nullable(),
    chips: z
      .object({
        audits: z.number().int(),
        allBalanced: z.boolean(),
        last: z.object({ handNo: z.number().int(), expected: z.number().int(), actual: z.number().int(), balanced: z.boolean() }).strict().nullable(),
        integrityViolations: z.number().int(),
      })
      .strict(),
    information: z.object({ viewsChecked: z.number().int(), promptsChecked: z.number().int(), leaks: z.number().int() }).strict().nullable(),
    cost: z
      .object({ reportedUsd: z.number(), estimatedUsd: z.number(), sessionCapUsd: z.number().nullable(), requests: z.number().int(), refused: z.number().int() })
      .strict(),
  })
  .strict();
export type LiveStatus = z.infer<typeof LiveStatusSchema>;

/** One AI decision, as spectators may see it: timing and cost, never the prompt or the model's text. */
export const DecisionSummarySchema = z
  .object({
    seat: SeatNoSchema,
    modelId: z.string(),
    handNo: z.number().int(),
    street: z.string(),
    source: ActionSourceSchema,
    latencyMs: z.number(),
    attempts: z.number().int(),
    promptTokens: z.number().int().nullable(),
    completionTokens: z.number().int().nullable(),
    costUsd: z.number().nullable(),
    costKind: z.enum(["reported", "estimated"]).nullable(),
    errorClass: z.string().nullable(),
  })
  .strict();
export type DecisionSummary = z.infer<typeof DecisionSummarySchema>;

/**
 * Owner insight (owner access mode, owner watching only): one AI decision with the
 * model's stated rationale and, when the provider returned it, its reasoning text.
 * Never broadcast; never sent while the owner is (or was, this run) seated.
 */
export const DecisionInsightSchema = z
  .object({
    runId: z.string(),
    handNo: z.number().int(),
    handId: z.string(),
    seat: SeatNoSchema,
    modelId: z.string(),
    label: z.string(),
    street: z.string(),
    action: z.string(),
    source: ActionSourceSchema,
    latencyMs: z.number(),
    costUsd: z.number().nullable(),
    rationale: z.string(),
    reasoning: z.string().nullable(),
  })
  .strict();
export type DecisionInsight = z.infer<typeof DecisionInsightSchema>;

/** Every seat's hole cards in the hand in progress (owner watching only; see DecisionInsight). */
export const RevealSchema = z
  .object({ handId: z.string().nullable(), handNo: z.number().int(), seats: z.array(z.object({ seat: SeatNoSchema, cards: HoleCards }).strict()) })
  .strict();
export type Reveal = z.infer<typeof RevealSchema>;

/** A completed hand, from its public events. */
export const HandResultSchema = z
  .object({
    handNo: z.number().int(),
    handId: z.string(),
    board: z.array(CardSchema),
    /** `bestHand` is the winning five cards, present only when the hand was shown down. */
    winners: z.array(z.object({ seat: SeatNoSchema, amount: z.number().int(), handRank: z.string().nullable(), bestHand: z.array(CardSchema).nullable() }).strict()),
    shown: z.array(z.object({ seat: SeatNoSchema, cards: HoleCards }).strict()),
    net: z.array(z.object({ seat: SeatNoSchema, amount: z.number().int() }).strict()),
  })
  .strict();
export type HandResult = z.infer<typeof HandResultSchema>;

export const ServerMessageSchema = z.discriminatedUnion("type", [
  /** `epoch` identifies this server process: sequence numbers are only comparable within one epoch. */
  z.object({ type: z.literal("hello"), protocol: z.literal(LIVE_PROTOCOL_VERSION), epoch: z.string(), serverTime: z.number() }).strict(),
  z
    .object({
      type: z.literal("snapshot"),
      seq: z.number().int(),
      run: RunInfoSchema.nullable(),
      view: SpectatorViewSchema.nullable(),
      status: LiveStatusSchema.nullable(),
      recentHands: z.array(HandResultSchema),
      recentDecisions: z.array(DecisionSummarySchema),
    })
    .strict(),
  /**
   * One public event. The engine applies a command as one atomic transition
   * that can emit several events (an all-in runout: three streets, showdown,
   * hand end). `view` is the table after the whole transition and is attached
   * only to its last event; earlier events in the same transition carry null.
   */
  z.object({ type: z.literal("event"), seq: z.number().int(), runId: z.string(), event: PublicEventSchema, view: SpectatorViewSchema.nullable() }).strict(),
  z.object({ type: z.literal("decision"), seq: z.number().int(), runId: z.string(), decision: DecisionSummarySchema }).strict(),
  z.object({ type: z.literal("status"), seq: z.number().int(), runId: z.string(), status: LiveStatusSchema }).strict(),
  z.object({ type: z.literal("run"), seq: z.number().int(), run: RunInfoSchema }).strict(),
  z.object({ type: z.literal("hand_result"), seq: z.number().int(), runId: z.string(), result: HandResultSchema }).strict(),
  /**
   * Private to one authenticated player (never broadcast, no sequence number):
   * their seat state and, when seated, the seat projection with their own hole
   * cards and legal actions, plus the open turn when it is theirs.
   */
  z
    .object({
      type: z.literal("you"),
      displayName: z.string(),
      seat: SeatNoSchema.nullable(),
      pendingSeat: SeatNoSchema.nullable(),
      seatPhase: z.enum(["empty", "reserved", "seated", "sitting_out"]).nullable(),
      leaving: z.enum(["now", "after_hand"]).nullable(),
      sitOutNext: z.boolean(),
      canSeat: z.boolean(),
      view: SeatViewSchema.nullable(),
      turn: z.object({ turnId: z.string(), deadlineAt: z.number(), serverNow: z.number() }).strict().nullable(),
      /** Owner watching (not seated this run): every seat's cards. Null otherwise. */
      reveal: RevealSchema.nullable().optional(),
      /** Why the reveal is off, when the owner could otherwise see it (e.g. seated this game). */
      revealOff: z.string().nullable().optional(),
    })
    .strict(),
  z.object({ type: z.literal("insight"), insights: z.array(DecisionInsightSchema) }).strict(),
  z
    .object({
      type: z.literal("command_result"),
      command: z.string(),
      ok: z.boolean(),
      error: z.string().nullable(),
      actionId: z.string().nullable(),
    })
    .strict(),
  /** The player session ended (signed out, expired or revoked): the connection closes next. */
  z.object({ type: z.literal("session_ended"), reason: z.string() }).strict(),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
/** Messages that carry a sequence number (the spectator stream). */
export type SequencedMessage = Exclude<ServerMessage, { type: "hello" | "you" | "command_result" | "session_ended" | "insight" }>;
/** Messages for one connection only, outside the sequenced stream. */
export type DirectMessage = Extract<ServerMessage, { type: "hello" | "you" | "command_result" | "session_ended" | "insight" }>;

/** What a player may ask to do (only on an authenticated connection). */
export const PlayerIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fold") }).strict(),
  z.object({ kind: z.literal("check") }).strict(),
  z.object({ kind: z.literal("call") }).strict(),
  z.object({ kind: z.literal("bet"), amount: z.number().int().positive().max(1_000_000_000) }).strict(),
  z.object({ kind: z.literal("raise"), amount: z.number().int().positive().max(1_000_000_000) }).strict(),
  z.object({ kind: z.literal("all_in") }).strict(),
]);

export const ClientMessageSchema = z.discriminatedUnion("type", [
  /** Resume after `lastSeq` of `epoch`; anything unknown gets a fresh snapshot. */
  z.object({ type: z.literal("resume"), epoch: z.string().nullable(), lastSeq: z.number().int().nullable() }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
  /** Bind this connection to a player session: a single-use ticket from the web server (never the cookie). */
  z.object({ type: z.literal("auth"), ticket: z.string().min(16).max(200) }).strict(),
  z.object({ type: z.literal("take_seat"), seat: SeatNoSchema }).strict(),
  z.object({ type: z.literal("cancel_seat") }).strict(),
  /** `actionId` makes a resent action idempotent; `turnId` must be the open turn. */
  z.object({ type: z.literal("act"), turnId: z.string().max(200), actionId: z.string().min(8).max(64), intent: PlayerIntentSchema }).strict(),
  z.object({ type: z.literal("leave"), mode: z.enum(["now", "after_hand"]) }).strict(),
  z.object({ type: z.literal("sit_out"), next: z.boolean() }).strict(),
  z.object({ type: z.literal("sit_in") }).strict(),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

/** Phrase an operator must type to start a billable live session. */
export const LIVE_CONFIRMATION_PHRASE = "START LIVE SESSION";

export const StartRequestSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("practice"), hands: z.number().int().min(1).max(100) }).strict(),
  z
    .object({
      mode: z.literal("live"),
      hands: z.number().int().min(1).max(100),
      maxUsd: z.number().positive().max(5),
      /** From GET /api/quote for exactly these settings, within its validity window. */
      quoteId: z.string(),
      confirmation: z.literal(LIVE_CONFIRMATION_PHRASE),
    })
    .strict(),
]);
export type StartRequest = z.infer<typeof StartRequestSchema>;

export const QuoteSchema = z
  .object({
    quoteId: z.string(),
    hands: z.number().int(),
    maxUsd: z.number(),
    expiresAt: z.number(),
    keyConfigured: z.boolean(),
    estimate: z.object({ typicalUsd: z.number(), worstCaseUsd: z.number(), perDecisionCapUsd: z.number() }).strict(),
    ledger: z.object({ spentUsd: z.number(), totalUsd: z.number(), remainingUsd: z.number() }).strict(),
    /** The lineup this quote is for; a live start is refused if the lineup changes. */
    lineup: z.object({ hash: z.string(), preset: z.string().nullable(), decisionTimeoutMs: z.number().int(), seats: z.array(SeatEstimateSchema) }).strict().optional(),
    /**
     * Session cap guidance. Each request reserves its worst case before it is sent, so a
     * cap below `minimumUsd` ends the game during the first hand.
     */
    capGuide: z
      .object({ minimumUsd: z.number(), suggestedUsd: z.number(), largestRequestUsd: z.number(), largestRequestModel: z.string() })
      .strict()
      .optional(),
    /** The lineup can be played live (every seat available and within the per-decision cap). */
    liveReady: z.boolean().optional(),
    issues: z.array(z.string()).optional(),
    notice: z.string(),
  })
  .strict();
export type Quote = z.infer<typeof QuoteSchema>;

/* ── Owner review (owner-only: every card, every decision's reasoning) ───── */

export const ReviewRunSummarySchema = z
  .object({
    runId: z.string(),
    mode: z.enum(["practice", "live", "other"]),
    startedAt: z.string(),
    endedAt: z.string(),
    hands: z.number().int(),
    decisions: z.number().int(),
    fallbacks: z.number().int(),
    costUsd: z.number(),
    players: z.array(z.string()),
  })
  .strict();
export type ReviewRunSummary = z.infer<typeof ReviewRunSummarySchema>;

export const ReviewPlayerStatsSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    modelId: z.string().nullable(),
    seats: z.array(SeatNoSchema),
    hands: z.number().int(),
    vpip: z.number().int(),
    pfr: z.number().int(),
    sawFlop: z.number().int(),
    showdowns: z.number().int(),
    showdownWins: z.number().int(),
    net: z.number().int(),
    decisions: z.number().int(),
    fallbacks: z.number().int(),
    avgLatencyMs: z.number().nullable(),
    costUsd: z.number(),
    actions: z.object({ fold: z.number().int(), check: z.number().int(), call: z.number().int(), bet: z.number().int(), raise: z.number().int(), all_in: z.number().int() }).strict(),
  })
  .strict();
export type ReviewPlayerStats = z.infer<typeof ReviewPlayerStatsSchema>;

export const ReviewActionSchema = z
  .object({
    street: z.string(),
    seat: SeatNoSchema,
    label: z.string(),
    action: z.string(),
    /** The seat's street total after the action (the "to" amount of a bet or raise). */
    streetBet: z.number().int(),
    chipsAdded: z.number().int(),
    allIn: z.boolean(),
    source: z.string(),
    decision: z
      .object({
        rationale: z.string(),
        reasoning: z.string().nullable(),
        latencyMs: z.number().nullable(),
        costUsd: z.number().nullable(),
        attempts: z.number().int(),
        errorClass: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type ReviewAction = z.infer<typeof ReviewActionSchema>;

export const ReviewHandSchema = z
  .object({
    handId: z.string(),
    handNo: z.number().int(),
    board: z.array(CardSchema),
    totalPot: z.number().int(),
    buttonSeat: SeatNoSchema.nullable(),
    winners: z.array(z.object({ seat: SeatNoSchema, amount: z.number().int(), handRank: z.string().nullable() }).strict()),
    seats: z.array(
      z
        .object({ seat: SeatNoSchema, label: z.string(), modelId: z.string().nullable(), cards: z.array(CardSchema), startStack: z.number().int(), net: z.number().int(), showdown: z.boolean() })
        .strict(),
    ),
    actions: z.array(ReviewActionSchema),
  })
  .strict();
export type ReviewHand = z.infer<typeof ReviewHandSchema>;

export const ReviewRunSchema = z
  .object({ run: ReviewRunSummarySchema, players: z.array(ReviewPlayerStatsSchema), hands: z.array(ReviewHandSchema) })
  .strict();
export type ReviewRun = z.infer<typeof ReviewRunSchema>;

/* ── Saved hand history (public: GET /api/hands, GET /api/hands/:id) ───── */

export const HandSummarySchema = z
  .object({
    handId: z.string(),
    runId: z.string(),
    handNo: z.number().int(),
    startedAt: z.string(),
    endedAt: z.string(),
    board: z.array(CardSchema),
    totalPot: z.number().int(),
    winners: z.array(z.object({ seat: SeatNoSchema, amount: z.number().int(), handRank: z.string().nullable() }).strict()),
    seats: z.array(z.object({ seat: SeatNoSchema, label: z.string(), modelId: z.string().nullable(), net: z.number().int() }).strict()),
    /** Σ net = 0 and Σ end stacks = Σ start stacks, checked from the stored rows. */
    chipsConserved: z.boolean(),
  })
  .strict();
export type HandSummary = z.infer<typeof HandSummarySchema>;

/** A completed hand for spectators: public events only (cards appear only if shown down), decision timing and cost. */
export const HandDetailSchema = z
  .object({
    hand: HandSummarySchema,
    events: z.array(PublicEventSchema),
    decisions: z.array(
      z
        .object({
          seat: SeatNoSchema,
          modelId: z.string().nullable(),
          street: z.string(),
          action: z.string(),
          source: ActionSourceSchema,
          latencyMs: z.number().int().nullable(),
          promptTokens: z.number().int().nullable(),
          completionTokens: z.number().int().nullable(),
          costUsd: z.number().nullable(),
          costEstimated: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
export type HandDetail = z.infer<typeof HandDetailSchema>;
