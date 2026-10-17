ALTER TABLE "ai_decisions" ADD COLUMN "model_id" text;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD COLUMN "agent_id" text;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD COLUMN "turn_id" text;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD COLUMN "estimated_cost_usd" real;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD COLUMN "reserved_usd" real;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD COLUMN "notes" jsonb;--> statement-breakpoint
ALTER TABLE "ai_decisions" ADD COLUMN "public_rationale" text;--> statement-breakpoint
CREATE INDEX "ai_decisions_model_idx" ON "ai_decisions" USING btree ("model_id","created_at");