ALTER TABLE "arena_tables" ADD COLUMN "owner_key" text;--> statement-breakpoint
CREATE TABLE "table_leases" (
	"key" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"epoch" integer NOT NULL,
	"acquired_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "player_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "player_sessions" ADD CONSTRAINT "player_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "player_sessions_token_idx" ON "player_sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "player_sessions_user_idx" ON "player_sessions" USING btree ("user_id");
