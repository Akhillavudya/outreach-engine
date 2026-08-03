ALTER TYPE "public"."skip_reason" ADD VALUE 'replied';--> statement-breakpoint
ALTER TYPE "public"."skip_reason" ADD VALUE 'bounced';--> statement-breakpoint
ALTER TYPE "public"."skip_reason" ADD VALUE 'operator_skipped';--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "message_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tasks_message_idx" ON "tasks" USING btree ("message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_message_type_key" ON "tasks" USING btree ("message_id","type") WHERE message_id is not null;