import {
  boolean,
  date,
  pgMaterializedView,
  smallint,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { sequenceChannel } from "./campaigns";
import { meetingStatus } from "./meetings";
import { replyIntent } from "./messaging";

/**
 * The analytics fact view — `PLAN.md` §8 Phase 9's "materialised views for the
 * funnel".
 *
 * One row per *sent outbound message*, with the campaign and sequence step it
 * belongs to and whether it was opened, clicked, bounced, replied to, or
 * followed by a booking. Grouping it by `stepIndex` is the answer to §10's
 * closing requirement: which sequence step produced this week's meetings.
 *
 * **`.existing()` is load-bearing.** The view's body lives in
 * `drizzle/0009_analytics_views.sql`, hand-written because drizzle-kit does not
 * model materialised views. This declaration exists so the query layer is typed
 * and so a column rename in the migration breaks the build rather than
 * producing a runtime error; marking it existing keeps drizzle-kit from trying
 * to own an object it cannot express.
 *
 * **It carries no `id` and is not a tenant table.** `scopedDb` addresses rows
 * by id on registered tables, and neither applies here — the view is one object
 * spanning every workspace. Reads of it therefore carry the §0 rule 9 filter by
 * hand, exactly as `queries/timeline.ts` and `queries/generations.ts` do, and
 * `tests/integration/analytics.test.ts` asserts the isolation holds.
 */
export const mvMessageFacts = pgMaterializedView("mv_message_facts", {
  messageId: uuid().notNull(),
  workspaceId: uuid().notNull(),
  leadId: uuid().notNull(),
  /** Null when the message predates its campaign's deletion. */
  campaignId: uuid(),
  stepId: uuid(),
  /** 0-based, matching `sequenceSteps.stepIndex`. The UI shows `stepIndex + 1`. */
  stepIndex: smallint(),
  channel: sequenceChannel(),
  sentAt: timestamp({ withTimezone: true }).notNull(),
  /** Calendar day and ISO week of the send, in UTC. Every date filter uses these. */
  sentDay: date({ mode: "string" }).notNull(),
  sentWeek: date({ mode: "string" }).notNull(),
  /** The week this lead was *first* contacted — the weekly cohort's key. */
  cohortWeek: date({ mode: "string" }).notNull(),
  /** True on exactly one row per lead: the send that started the conversation. */
  isFirstSend: boolean().notNull(),
  openedAt: timestamp({ withTimezone: true }),
  clickedAt: timestamp({ withTimezone: true }),
  bouncedAt: timestamp({ withTimezone: true }),
  /**
   * When the reply attributed to this message arrived — `DECISIONS.md` D45.
   * Auto-replies and out-of-office never appear here: §5 excludes them from
   * analytics, so they are filtered out before attribution runs.
   */
  repliedAt: timestamp({ withTimezone: true }),
  replyIntent: replyIntent(),
  isPositive: boolean(),
  meetingId: uuid(),
  meetingBookedAt: timestamp({ withTimezone: true }),
  meetingStatus: meetingStatus(),
}).existing();
