import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/*
 * Schema v1 (GAME-STATE-DESIGN.md §8). Chip amounts are integers; bigint
 * columns use JS numbers, which are exact far beyond any play-money total.
 */

const chips = (name: string) => bigint(name, { mode: "number" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const userKind = pgEnum("user_kind", ["guest", "operator"]);
export const occupantKind = pgEnum("occupant_kind", ["human", "ai"]);
export const handStatus = pgEnum("hand_status", ["in_progress", "complete", "voided"]);
export const tableStatus = pgEnum("table_status", ["active", "paused", "closed"]);

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  kind: userKind("kind").notNull().default("guest"),
  displayName: text("display_name").notNull(),
  createdAt: createdAt(),
});

export const wallets = pgTable("wallets", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id),
  balance: chips("balance").notNull().default(0),
  lastRefillAt: timestamp("last_refill_at", { withTimezone: true }),
});

export const walletLedger = pgTable(
  "wallet_ledger",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    delta: chips("delta").notNull(),
    reason: text("reason", { enum: ["refill", "buy_in", "cash_out", "void_refund"] }).notNull(),
    refId: text("ref_id"),
    createdAt: createdAt(),
  },
  (t) => [index("wallet_ledger_user_idx").on(t.userId, t.createdAt)],
);

export const aiModels = pgTable("ai_models", {
  id: text("id").primaryKey(), // OpenRouter model ID
  canonicalSlug: text("canonical_slug"),
  displayLabel: text("display_label").notNull(),
  sigilSeed: text("sigil_seed").notNull(),
  contextLength: integer("context_length"),
  pricing: jsonb("pricing"),
  supportedParameters: text("supported_parameters").array(),
  reasoning: jsonb("reasoning"),
  tier: text("tier", { enum: ["A", "B", "C"] }),
  expirationDate: timestamp("expiration_date", { withTimezone: true }),
  refreshedAt: timestamp("refreshed_at", { withTimezone: true }),
});

export const agentProfiles = pgTable("agent_profiles", {
  id: text("id").primaryKey(),
  modelId: text("model_id")
    .notNull()
    .references(() => aiModels.id),
  reasoning: jsonb("reasoning"),
  maxTokens: integer("max_tokens").notNull(),
  temperature: real("temperature"),
  timeoutMs: integer("timeout_ms").notNull(),
  promptVersion: text("prompt_version").notNull(),
  personalityId: text("personality_id"),
  createdAt: createdAt(),
});

export const arenaTables = pgTable("arena_tables", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  config: jsonb("config").notNull(),
  status: tableStatus("status").notNull().default("active"),
  /** The ownership key (table_leases.key) of the arena that ran this table; null rows predate M4. */
  ownerKey: text("owner_key"),
  recordingStatus: text("recording_status").notNull().default("legacy"),
  invalidReason: text("invalid_reason"),
  createdAt: createdAt(),
});

export const seatSessions = pgTable(
  "seat_sessions",
  {
    id: text("id").primaryKey(),
    tableId: text("table_id")
      .notNull()
      .references(() => arenaTables.id),
    seatNo: smallint("seat_no").notNull(),
    occupantKind: occupantKind("occupant_kind").notNull(),
    userId: text("user_id"),
    agentId: text("agent_id"),
    modelId: text("model_id"),
    agentConfigHash: text("agent_config_hash"),
    displayLabel: text("display_label").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    buyInTotal: chips("buy_in_total").notNull(),
    cashOut: chips("cash_out"),
    endReason: text("end_reason"),
  },
  (t) => [
    index("seat_sessions_table_idx").on(t.tableId, t.startedAt),
    index("seat_sessions_open_idx")
      .on(t.tableId)
      .where(sql`${t.endedAt} is null`),
  ],
);

export const hands = pgTable(
  "hands",
  {
    id: text("id").primaryKey(),
    tableId: text("table_id")
      .notNull()
      .references(() => arenaTables.id),
    handNo: integer("hand_no").notNull(),
    status: handStatus("status").notNull().default("in_progress"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    buttonSeat: smallint("button_seat").notNull(),
    smallBlindSeat: smallint("small_blind_seat"),
    bigBlindSeat: smallint("big_blind_seat"),
    smallBlind: chips("small_blind").notNull(),
    bigBlind: chips("big_blind").notNull(),
    seedCommitment: text("seed_commitment").notNull(),
    /** Revealed when the hand completes; never stored while in progress. */
    seed: text("seed"),
    board: text("board").array(),
    totalPot: chips("total_pot"),
    engineId: text("engine_id").notNull(),
    voidReason: text("void_reason"),
  },
  (t) => [
    uniqueIndex("hands_table_hand_no_idx").on(t.tableId, t.handNo, t.startedAt),
    index("hands_status_idx").on(t.status),
  ],
);

export const handParticipants = pgTable(
  "hand_participants",
  {
    handId: text("hand_id")
      .notNull()
      .references(() => hands.id),
    seatNo: smallint("seat_no").notNull(),
    seatSessionId: text("seat_session_id")
      .notNull()
      .references(() => seatSessions.id),
    agentConfigHash: text("agent_config_hash"),
    startStack: chips("start_stack").notNull(),
    endStack: chips("end_stack"),
    net: chips("net"),
    holeCards: text("hole_cards").array().notNull(),
    shown: boolean("shown").notNull().default(false),
    vpip: boolean("vpip"),
    pfr: boolean("pfr"),
    sawFlop: boolean("saw_flop"),
    wentToShowdown: boolean("went_to_showdown"),
    wonAtShowdown: boolean("won_at_showdown"),
    postflopBets: smallint("postflop_bets"),
    postflopRaises: smallint("postflop_raises"),
    postflopCalls: smallint("postflop_calls"),
    postflopChecks: smallint("postflop_checks"),
    postflopFolds: smallint("postflop_folds"),
  },
  (t) => [primaryKey({ columns: [t.handId, t.seatNo] }), index("hand_participants_session_idx").on(t.seatSessionId)],
);

export const handEvents = pgTable(
  "hand_events",
  {
    handId: text("hand_id")
      .notNull()
      .references(() => hands.id),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    /** "public" or "seat:<n>". */
    visibility: text("visibility").notNull(),
    stateVersion: integer("state_version").notNull(),
    payload: jsonb("payload").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.handId, t.seq] })],
);

export const aiDecisions = pgTable(
  "ai_decisions",
  {
    id: text("id").primaryKey(),
    handId: text("hand_id")
      .notNull()
      .references(() => hands.id),
    seatNo: smallint("seat_no").notNull(),
    agentProfileId: text("agent_profile_id").references(() => agentProfiles.id),
    /** The model requested for the seat (servedModel says who answered). */
    modelId: text("model_id"),
    agentId: text("agent_id"),
    agentConfigHash: text("agent_config_hash"),
    turnId: text("turn_id"),
    street: text("street").notNull(),
    stateVersion: integer("state_version").notNull(),
    promptHash: text("prompt_hash").notNull(),
    promptVersion: text("prompt_version").notNull(),
    rawContent: text("raw_content"),
    parsed: jsonb("parsed"),
    finalAction: jsonb("final_action").notNull(),
    source: text("source").notNull(),
    errorClass: text("error_class"),
    attempts: smallint("attempts").notNull().default(1),
    latencyMs: integer("latency_ms"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    cachedTokens: integer("cached_tokens"),
    /** OpenRouter-reported cost (`usage.cost`), summed over attempts. */
    costUsd: real("cost_usd"),
    costEstimated: boolean("cost_estimated").notNull().default(false),
    /** Our estimate from reported tokens and configured prices. */
    estimatedCostUsd: real("estimated_cost_usd"),
    /** Conservative pre-request reservation(s). */
    reservedUsd: real("reserved_usd"),
    notes: jsonb("notes"),
    /** The model's stated rationale: generated text, not internal reasoning. Published only after the hand. */
    publicRationale: text("public_rationale"),
    /** The model's reasoning text when the provider returned it (owner review only; may mention its own cards). */
    reasoningText: text("reasoning_text"),
    generationId: text("generation_id"),
    servedModel: text("served_model"),
    provider: text("provider"),
    rated: boolean("rated").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("ai_decisions_profile_idx").on(t.agentProfileId, t.createdAt), index("ai_decisions_model_idx").on(t.modelId, t.createdAt)],
);

export const adminCommands = pgTable("admin_commands", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status", { enum: ["pending", "applied", "rejected"] }).notNull().default("pending"),
  createdBy: text("created_by"),
  createdAt: createdAt(),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  error: text("error"),
});

/**
 * One authoritative arena per table key. A server owns a key while its lease
 * is unexpired; `epoch` increases on every acquisition and fences writes:
 * a server that lost its lease cannot write (see recording guard).
 */
export const tableLeases = pgTable("table_leases", {
  key: text("key").primaryKey(),
  ownerId: text("owner_id").notNull(),
  epoch: integer("epoch").notNull(),
  acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** Human player sessions. Only a SHA-256 hash of the cookie token is stored. */
export const playerSessions = pgTable(
  "player_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    tokenHash: text("token_hash").notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("player_sessions_token_idx").on(t.tokenHash), index("player_sessions_user_idx").on(t.userId)],
);

/**
 * The owner's AI lineup per table key (models, reasoning effort, output
 * budget, decision timeout, per-decision cap). Each run takes a frozen copy
 * when it starts; editing this changes only later runs.
 */
export const lineupSettings = pgTable("lineup_settings", {
  tableKey: text("table_key").primaryKey(),
  settings: jsonb("settings").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

/** Immutable benchmark manifests; authorizations are bound to one experiment. */
export const benchmarkExperiments = pgTable("benchmark_experiments", {
  id: text("id").primaryKey(), manifest: jsonb("manifest").notNull(), manifestHash: text("manifest_hash").notNull(),
  encryptedMaster: jsonb("encrypted_master").notNull(), createdAt: createdAt(),
}, t => [uniqueIndex("benchmark_authorization_idx").on(sql`(${t.manifest}->'config'->'budget'->>'authorizationId')`)]);

/** Global paid-inference account. Provisioned only by explicit no-clobber ledger import. */
export const budgetAccounts = pgTable("budget_accounts", {
  id: text("id").primaryKey(),
  totalNano: chips("total_nano").notNull(),
  spentNano: chips("spent_nano").notNull().default(0),
  reportedNano: chips("reported_nano").notNull().default(0),
  unreportedNano: chips("unreported_nano").notNull().default(0),
  reservedTotalNano: chips("reserved_total_nano").notNull().default(0),
  overrunNano: chips("overrun_nano").notNull().default(0),
  requests: chips("requests").notNull().default(0),
  refused: chips("refused").notNull().default(0),
  importHash: text("import_hash").notNull(),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
});
export const budgetSessions = pgTable("budget_sessions", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull().references(() => budgetAccounts.id),
  experimentId: text("experiment_id").references(() => benchmarkExperiments.id),
  capNano: chips("cap_nano").notNull(),
  perDecisionNano: chips("per_decision_nano").notNull(),
  ownerKey: text("owner_key").notNull(),
  ownerId: text("owner_id").notNull(),
  epoch: integer("epoch").notNull(),
  closed: boolean("closed").notNull().default(false),
  createdAt: createdAt(),
}, t => [index("budget_sessions_owner_idx").on(t.ownerKey, t.ownerId, t.epoch)]);
export const budgetRequests = pgTable("budget_requests", {
  accountId: text("account_id").notNull().references(() => budgetAccounts.id),
  requestKey: text("request_key").notNull(),
  sessionId: text("session_id").notNull().references(() => budgetSessions.id),
  decisionKey: text("decision_key").notNull(),
  modelId: text("model_id").notNull(),
  reservedNano: chips("reserved_nano").notNull(),
  decisionRecord: jsonb("decision_record"),
  dispatched: boolean("dispatched").notNull().default(false),
  settledNano: chips("settled_nano"),
  costKind: text("cost_kind"),
  createdAt: createdAt(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
}, t => [primaryKey({ columns: [t.accountId, t.requestKey] }), index("budget_requests_session_idx").on(t.sessionId)]);

export const benchmarkTrials = pgTable("benchmark_trials", {
  experimentId: text("experiment_id").notNull().references(() => benchmarkExperiments.id),
  trialIndex: integer("trial_index").notNull(), blockNo: integer("block_no").notNull(), tableId: text("table_id").notNull().unique(),
  status: text("status").notNull().default("pending"), ownerId: text("owner_id"), epoch: integer("epoch"),
  budgetSessionId: text("budget_session_id").unique().references(() => budgetSessions.id),
  result: jsonb("result"), resultHash: text("result_hash"),
}, t => [primaryKey({ columns: [t.experimentId, t.trialIndex] }), index("benchmark_trials_block_idx").on(t.experimentId, t.blockNo, t.status)]);

export const championships = pgTable("championships", {
  experimentId:text("experiment_id").primaryKey().references(()=>benchmarkExperiments.id), status:text("status").notNull().default("running"), result:jsonb("result"),resultHash:text("result_hash"),
});
export const championshipMatches = pgTable("championship_matches", {
  experimentId:text("experiment_id").notNull().references(()=>championships.experimentId),matchNo:integer("match_no").notNull(),status:text("status").notNull().default("pending"),result:jsonb("result"),resultHash:text("result_hash"),
}, t=>[primaryKey({columns:[t.experimentId,t.matchNo]}),index("championship_matches_status_idx").on(t.experimentId,t.status,t.matchNo)]);
