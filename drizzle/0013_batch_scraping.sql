CREATE TYPE "public"."instagram_batch_status" AS ENUM('running', 'paused', 'blocked', 'done', 'stopped');--> statement-breakpoint
ALTER TYPE "public"."instagram_scrape_status" ADD VALUE 'pending' BEFORE 'queued';--> statement-breakpoint
ALTER TYPE "public"."instagram_scrape_status" ADD VALUE 'cancelled';--> statement-breakpoint
CREATE TABLE "instagram_scrape_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"city" text NOT NULL,
	"category_ids" jsonb NOT NULL,
	"localities" jsonb NOT NULL,
	"engine" text NOT NULL,
	"style" text NOT NULL,
	"region" text NOT NULL,
	"pages" integer NOT NULL,
	"status" "instagram_batch_status" DEFAULT 'running' NOT NULL,
	"total_runs" integer NOT NULL,
	"finished_runs" integer DEFAULT 0 NOT NULL,
	"new_prospects" integer DEFAULT 0 NOT NULL,
	"profiles_seen" integer DEFAULT 0 NOT NULL,
	"consecutive_blocks" integer DEFAULT 0 NOT NULL,
	"note" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD COLUMN "search_term" text;--> statement-breakpoint
ALTER TABLE "instagram_scrape_runs" ADD COLUMN "batch_id" uuid;--> statement-breakpoint
ALTER TABLE "instagram_scrape_runs" ADD COLUMN "position" integer;--> statement-breakpoint
ALTER TABLE "instagram_scrape_runs" ADD COLUMN "search_term" text;--> statement-breakpoint
ALTER TABLE "instagram_scrape_runs" ADD COLUMN "locality" text;--> statement-breakpoint
ALTER TABLE "instagram_scrape_batches" ADD CONSTRAINT "instagram_scrape_batches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "instagram_scrape_batches_workspace_idx" ON "instagram_scrape_batches" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "instagram_scrape_batches_workspace_created_idx" ON "instagram_scrape_batches" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "instagram_scrape_batches_status_idx" ON "instagram_scrape_batches" USING btree ("status");--> statement-breakpoint
CREATE INDEX "instagram_scrape_runs_batch_position_idx" ON "instagram_scrape_runs" USING btree ("batch_id","status","position");