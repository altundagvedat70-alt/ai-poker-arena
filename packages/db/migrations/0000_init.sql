CREATE TYPE "public"."hand_status" AS ENUM('in_progress', 'complete', 'voided');--> statement-breakpoint
CREATE TYPE "public"."occupant_kind" AS ENUM('human', 'ai');--> statement-breakpoint
CREATE TYPE "public"."table_status" AS ENUM('active', 'paused', 'closed');--> statement-breakpoint
CREATE TYPE "public"."user_kind" AS ENUM('guest', 'operator');--> statement-breakpoint
CREATE TABLE "admin_commands" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "agent_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"model_id" text NOT NULL,
	"reasoning" jsonb,
	"max_tokens" integer NOT NULL,
	"temperature" real,
	"timeout_ms" integer NOT NULL,
	"prompt_version" text NOT NULL,
	"personality_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"hand_id" text NOT NULL,
	"seat_no" smallint NOT NULL,
	"agent_profile_id" text,
	"street" text NOT NULL,
	"state_version" integer NOT NULL,
	"prompt_hash" text NOT NULL,
	"prompt_version" text NOT NULL,
	"raw_content" text,
	"parsed" jsonb,
	"final_action" jsonb NOT NULL,
	"source" text NOT NULL,
	"error_class" text,
	"attempts" smallint DEFAULT 1 NOT NULL,
	"latency_ms" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"reasoning_tokens" integer,
	"cached_tokens" integer,
	"cost_usd" real,
	"cost_estimated" boolean DEFAULT false NOT NULL,
	"generation_id" text,
	"served_model" text,
	"provider" text,
	"rated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_models" (
	"id" text PRIMARY KEY NOT NULL,
	"canonical_slug" text,
	"display_label" text NOT NULL,
	"sigil_seed" text NOT NULL,
	"context_length" integer,
	"pricing" jsonb,
	"supported_parameters" text[],
	"reasoning" jsonb,
	"tier" text,
	"expiration_date" timestamp with time zone,
	"refreshed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "arena_tables" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"status" "table_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hand_events" (
	"hand_id" text NOT NULL,
	"seq" integer NOT NULL,
	"type" text NOT NULL,
	"visibility" text NOT NULL,
	"state_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "hand_events_hand_id_seq_pk" PRIMARY KEY("hand_id","seq")
);
--> statement-breakpoint
CREATE TABLE "hand_participants" (
	"hand_id" text NOT NULL,
	"seat_no" smallint NOT NULL,
	"seat_session_id" text NOT NULL,
	"start_stack" bigint NOT NULL,
	"end_stack" bigint,
	"net" bigint,
	"hole_cards" text[] NOT NULL,
	"shown" boolean DEFAULT false NOT NULL,
	"vpip" boolean,
	"pfr" boolean,
	"saw_flop" boolean,
	"went_to_showdown" boolean,
	"won_at_showdown" boolean,
	"postflop_bets" smallint,
	"postflop_raises" smallint,
	"postflop_calls" smallint,
	"postflop_checks" smallint,
	"postflop_folds" smallint,
	CONSTRAINT "hand_participants_hand_id_seat_no_pk" PRIMARY KEY("hand_id","seat_no")
);
--> statement-breakpoint
CREATE TABLE "hands" (
	"id" text PRIMARY KEY NOT NULL,
	"table_id" text NOT NULL,
	"hand_no" integer NOT NULL,
	"status" "hand_status" DEFAULT 'in_progress' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"button_seat" smallint NOT NULL,
	"small_blind_seat" smallint,
	"big_blind_seat" smallint,
	"small_blind" bigint NOT NULL,
	"big_blind" bigint NOT NULL,
	"seed_commitment" text NOT NULL,
	"seed" text,
	"board" text[],
	"total_pot" bigint,
	"engine_id" text NOT NULL,
	"void_reason" text
);
--> statement-breakpoint
CREATE TABLE "seat_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"table_id" text NOT NULL,
	"seat_no" smallint NOT NULL,
	"occupant_kind" "occupant_kind" NOT NULL,
	"user_id" text,
	"agent_id" text,
	"model_id" text,
	"display_label" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"buy_in_total" bigint NOT NULL,
	"cash_out" bigint,
	"end_reason" text
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" "user_kind" DEFAULT 'guest' NOT NULL,
	"display_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallet_ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"delta" bigint NOT NULL,
	"reason" text NOT NULL,
	"ref_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"user_id" text PRIMARY KEY NOT NULL,
	"balance" bigint DEFAULT 0 NOT NULL,
	"last_refill_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_model_id_ai_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."ai_models"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD CONSTRAINT "ai_decisions_hand_id_hands_id_fk" FOREIGN KEY ("hand_id") REFERENCES "public"."hands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD CONSTRAINT "ai_decisions_agent_profile_id_agent_profiles_id_fk" FOREIGN KEY ("agent_profile_id") REFERENCES "public"."agent_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hand_events" ADD CONSTRAINT "hand_events_hand_id_hands_id_fk" FOREIGN KEY ("hand_id") REFERENCES "public"."hands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hand_participants" ADD CONSTRAINT "hand_participants_hand_id_hands_id_fk" FOREIGN KEY ("hand_id") REFERENCES "public"."hands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hand_participants" ADD CONSTRAINT "hand_participants_seat_session_id_seat_sessions_id_fk" FOREIGN KEY ("seat_session_id") REFERENCES "public"."seat_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hands" ADD CONSTRAINT "hands_table_id_arena_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."arena_tables"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_sessions" ADD CONSTRAINT "seat_sessions_table_id_arena_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."arena_tables"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_ledger" ADD CONSTRAINT "wallet_ledger_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_decisions_profile_idx" ON "ai_decisions" USING btree ("agent_profile_id","created_at");--> statement-breakpoint
CREATE INDEX "hand_participants_session_idx" ON "hand_participants" USING btree ("seat_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hands_table_hand_no_idx" ON "hands" USING btree ("table_id","hand_no","started_at");--> statement-breakpoint
CREATE INDEX "hands_status_idx" ON "hands" USING btree ("status");--> statement-breakpoint
CREATE INDEX "seat_sessions_table_idx" ON "seat_sessions" USING btree ("table_id","started_at");--> statement-breakpoint
CREATE INDEX "seat_sessions_open_idx" ON "seat_sessions" USING btree ("table_id") WHERE "seat_sessions"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "wallet_ledger_user_idx" ON "wallet_ledger" USING btree ("user_id","created_at");