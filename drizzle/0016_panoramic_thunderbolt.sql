CREATE TYPE "public"."calendar_status" AS ENUM('unknown', 'healthy', 'blocked');--> statement-breakpoint
CREATE TABLE "worker_heartbeats" (
	"id" uuid PRIMARY KEY NOT NULL,
	"instance_id" text NOT NULL,
	"region" text,
	"version" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"beat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "calendar_status" "calendar_status" DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "calendar_error" text;--> statement-breakpoint
CREATE UNIQUE INDEX "worker_heartbeats_instance_key" ON "worker_heartbeats" USING btree ("instance_id");--> statement-breakpoint
CREATE INDEX "worker_heartbeats_beat_idx" ON "worker_heartbeats" USING btree ("beat_at");--> statement-breakpoint
-- Backfill: release mailboxes that a calendar fault had marked as non-sending.
--
-- Until this migration, a Google Calendar 403 called `markDegraded`, and
-- `evaluateSendChecks` refuses any mailbox that is not `healthy` — so a calendar
-- problem stopped all outreach. That degrade is now recorded on the two columns
-- added above and the mailbox keeps sending.
--
-- The predicate is exact rather than heuristic: `Google refused the calendar
-- request:` is the literal prefix `mapError` in
-- `src/server/clients/google/calendar.ts` gave every 403, and it was the only
-- calendar error that ever reached `markDegraded`. No Gmail failure can produce
-- that string, so no genuinely broken mailbox is silently re-enabled here.
--
-- Restoring `healthy` is safe even if the Gmail grant has since failed too: the
-- next `accessTokenFor` re-marks it within one job.
UPDATE "mailboxes"
SET
  "calendar_status" = 'blocked',
  "calendar_error" = "last_error",
  "status" = 'healthy',
  "last_error" = NULL,
  "updated_at" = now()
WHERE "status" = 'degraded'
  AND "last_error" LIKE 'Google refused the calendar request:%';
