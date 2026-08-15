CREATE TYPE "public"."instagram_status" AS ENUM('new', 'sent', 'skipped', 'replied', 'won', 'dnc');--> statement-breakpoint
CREATE TABLE "instagram_prospects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"handle" "citext" NOT NULL,
	"profile_url" text,
	"display_name" text,
	"bio" text,
	"followers" integer,
	"website_url" text,
	"category" text,
	"place" text,
	"source_query" text NOT NULL,
	"discovered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" "instagram_status" DEFAULT 'new' NOT NULL,
	"draft_body" text,
	"draft_model" text,
	"drafted_at" timestamp with time zone,
	"sent_body" text,
	"sent_at" timestamp with time zone,
	"notes" text,
	"raw" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD CONSTRAINT "instagram_prospects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "instagram_prospects_workspace_idx" ON "instagram_prospects" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "instagram_prospects_workspace_handle_key" ON "instagram_prospects" USING btree ("workspace_id","handle");--> statement-breakpoint
CREATE INDEX "instagram_prospects_workspace_status_idx" ON "instagram_prospects" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "instagram_prospects_workspace_discovered_idx" ON "instagram_prospects" USING btree ("workspace_id","discovered_at" DESC NULLS LAST);