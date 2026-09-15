import type {
  calendarStatus,
  campaignStatus,
  enrollmentStatus,
  leadStage,
  mailboxStatus,
  messageStatus,
  replyIntent,
  sequenceChannel,
  skipReason,
  suppressionReason,
} from "./schema";

/**
 * The schema's enums as plain string-literal unions.
 *
 * Application code needs to *name* these values constantly — a skip reason, a
 * lead stage, a mailbox status — while the lint rule in `eslint.config.mjs`
 * deliberately stops it importing `@/server/db/schema`, because that module is
 * also the door to every table object.
 *
 * This file is the narrow opening in that wall. It lives under `src/server/db/`
 * where schema imports are permitted, exports **types only**, and carries no
 * runtime value at all — so it cannot become a route around the data layer.
 *
 * The types are derived rather than restated. A value added to a `pgEnum`
 * appears here automatically, and a `switch` that no longer covers every case
 * fails to compile — which is the point of deriving them.
 */

type Values<T extends { enumValues: readonly string[] }> = T["enumValues"][number];

/** Why a send did not happen — `PLAN.md` §5. */
export type SkipReason = Values<typeof skipReason>;
export type MessageStatus = Values<typeof messageStatus>;
export type LeadStage = Values<typeof leadStage>;
export type MailboxStatus = Values<typeof mailboxStatus>;
/** Whether Google Calendar works for a mailbox. Never read by the send path. */
export type CalendarStatus = Values<typeof calendarStatus>;
export type CampaignStatus = Values<typeof campaignStatus>;
export type EnrollmentStatus = Values<typeof enrollmentStatus>;
export type SequenceChannel = Values<typeof sequenceChannel>;
export type SuppressionReason = Values<typeof suppressionReason>;
export type ReplyIntent = Values<typeof replyIntent>;
