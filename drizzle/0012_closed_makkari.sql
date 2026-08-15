CREATE TYPE "public"."instagram_web_status" AS ENUM('unknown', 'none', 'live', 'dead', 'parked');--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD COLUMN "web_status" "instagram_web_status" DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD COLUMN "web_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD COLUMN "web_status_code" integer;--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD COLUMN "area" text;--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "instagram_prospects" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "instagram_prospects_workspace_place_category_idx" ON "instagram_prospects" USING btree ("workspace_id","place","category");--> statement-breakpoint
CREATE INDEX "instagram_prospects_workspace_web_checked_idx" ON "instagram_prospects" USING btree ("workspace_id","web_checked_at");--> statement-breakpoint
-- Every prospect discovered before this migration defaulted to 'unknown', but a
-- row that carries no bio link is not unknown — it is 'none', and no amount of
-- probing will discover otherwise. Settling that here rather than letting the
-- webcheck job work it out means the board's most valuable column is already
-- populated for the no-site case the moment this deploys, and it takes a few
-- hundred rows off the job's queue before it ever runs.
--
-- `web_checked_at` stays null deliberately: nothing was checked. If one of these
-- accounts later adds a link, the enrich path resets the status and the job
-- picks it up.
UPDATE "instagram_prospects"
   SET "web_status" = 'none'
 WHERE "web_status" = 'unknown'
   AND ("website_url" IS NULL OR btrim("website_url") = '');