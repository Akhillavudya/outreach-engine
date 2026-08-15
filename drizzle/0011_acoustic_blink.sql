CREATE TYPE "public"."instagram_scrape_status" AS ENUM('queued', 'running', 'done', 'blocked', 'failed');--> statement-breakpoint
CREATE TABLE "instagram_scrape_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"category" text NOT NULL,
	"place" text NOT NULL,
	"engine" text NOT NULL,
	"style" text NOT NULL,
	"region" text NOT NULL,
	"pages" integer NOT NULL,
	"status" "instagram_scrape_status" DEFAULT 'queued' NOT NULL,
	"pages_done" integer DEFAULT 0 NOT NULL,
	"profiles_seen" integer DEFAULT 0 NOT NULL,
	"new_prospects" integer DEFAULT 0 NOT NULL,
	"enriched_prospects" integer DEFAULT 0 NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instagram_scrape_runs" ADD CONSTRAINT "instagram_scrape_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "instagram_scrape_runs_workspace_idx" ON "instagram_scrape_runs" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "instagram_scrape_runs_workspace_created_idx" ON "instagram_scrape_runs" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "instagram_scrape_runs_workspace_status_idx" ON "instagram_scrape_runs" USING btree ("workspace_id","status");