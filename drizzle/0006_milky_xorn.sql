ALTER TABLE "mailboxes" ADD COLUMN "granted_scopes" text;--> statement-breakpoint
ALTER TABLE "replies" ADD COLUMN "provider_message_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "replies_workspace_provider_message_key" ON "replies" USING btree ("workspace_id","provider_message_id") WHERE "replies"."provider_message_id" is not null;--> statement-breakpoint
CREATE INDEX "replies_workspace_received_idx" ON "replies" USING btree ("workspace_id","received_at");