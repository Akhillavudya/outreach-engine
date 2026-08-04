ALTER TABLE "mailboxes" ADD COLUMN "calendar_id" text DEFAULT 'primary' NOT NULL;--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "calendar_sync_token" text;--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "calendar_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "booking_url" text;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "google_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "brief" text;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "brief_generated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "meeting_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meetings_google_event_idx" ON "meetings" USING btree ("workspace_id","google_event_id");--> statement-breakpoint
CREATE INDEX "tasks_meeting_idx" ON "tasks" USING btree ("meeting_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_meeting_type_key" ON "tasks" USING btree ("meeting_id","type") WHERE meeting_id is not null;