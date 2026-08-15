import { z } from "zod";

/**
 * The queue registry — `PLAN.md` §5's job table.
 *
 * Names and payload schemas live here, apart from the handlers, because both
 * processes need them: the Next.js app *sends* to these queues and the worker
 * *works* them, and a name that drifted between the two would produce jobs that
 * are enqueued successfully and never run.
 *
 * Every payload is a Zod schema (§0 rule 8). A job payload is external input —
 * it was serialised to JSON, stored in a table, and possibly written by an older
 * deploy of this application.
 */

export const QUEUES = {
  /** §5 `enrollment.tick`, on a five-minute cron. Walks enrolments forward. */
  enrollmentTick: "enrollment.tick",
  /** §5 `message.render`. Personalises or merges one step, then routes it. */
  messageRender: "message.render",
  /** §5 `message.send`. One message, all the way to Gmail or to a skip. */
  messageSend: "message.send",
  /** §5 `mailbox.healthcheck`, cron `0 * * * *`. */
  mailboxHealthcheck: "mailbox.healthcheck",
  /** §5 `mailbox.sync`, every two minutes. Gmail History API delta sync. */
  mailboxSync: "mailbox.sync",
  /** §5 `reply.classify`. One reply, one intent. */
  replyClassify: "reply.classify",
  /** §5 `webhook.calcom`. One claimed delivery, applied. */
  webhookCalcom: "webhook.calcom",
  /** §8 Phase 8. One meeting, written to or removed from Google Calendar. */
  calendarPush: "calendar.push",
  /** §8 Phase 8, cron. Reads changes made in Google Calendar back. */
  calendarSync: "calendar.sync",
  /** §8 Phase 8. One pre-meeting brief. */
  meetingBrief: "meeting.brief",
  /** §8 Phase 8, cron. Reminder tasks and post-meeting outcome prompts. */
  meetingTick: "meeting.tick",
  /** §5 `metrics.rollup`, cron. Rebuilds the analytics materialised view. */
  metricsRollup: "metrics.rollup",
  /**
   * One Instagram prospect search, driven from `/instagram`.
   *
   * The only job here that needs a real browser, which is precisely why it is a
   * job at all: the page that starts it runs on Vercel, where Chromium cannot
   * exist, and the worker runs on a machine where it does.
   */
  instagramScrape: "instagram.scrape",
  /**
   * Probes the bio link on Instagram prospects that have never been checked.
   *
   * Separate from `instagram.scrape` rather than folded into it, for two
   * reasons. It has to run for rows the scrape never touched — everything found
   * before the column existed — and it has to run *again*, because a domain
   * that lapses next month turns a `live` row into the best prospect on the
   * board. A scrape happens once; this is a standing question.
   */
  instagramWebcheck: "instagram.webcheck",
  /**
   * Advances every live prospecting batch by at most one search.
   *
   * A tick rather than a long-running job, and that shape is the whole design.
   * A batch is seven hundred browser searches spread over a night; holding that
   * in one job would mean a laptop that slept, a worker that restarted or a
   * pg-boss expiry silently ended the night's work with no way to tell how far
   * it got. Instead the plan lives in `instagram_scrape_runs` and this job asks
   * one question — "may another search start yet?" — which is safe to ask
   * repeatedly, safe to miss, and picks up exactly where it left off.
   */
  instagramBatchTick: "instagram.batch.tick",
  /**
   * Where a job goes after its retries are exhausted.
   *
   * §5: "then dead-letter with a Sentry alert." A single dead-letter queue for
   * everything, rather than one per job, so the operator has one place to look
   * and so Phase 10's alert has one subscription to make.
   */
  deadLetter: "dead-letter",
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * `message.send`'s payload.
 *
 * The workspace id travels with the job rather than being looked up from the
 * message: the handler needs it to open a `scopedDb` *before* it reads
 * anything, which is what keeps §0 rule 9 true inside the worker.
 */
export const messageSendPayload = z.object({
  workspaceId: z.uuid(),
  messageId: z.uuid(),
});

export type MessageSendPayload = z.infer<typeof messageSendPayload>;

/** `mailbox.healthcheck` runs across every workspace, so it takes no arguments. */
export const mailboxHealthcheckPayload = z.object({}).loose();

export type MailboxHealthcheckPayload = z.infer<typeof mailboxHealthcheckPayload>;

/**
 * `enrollment.tick` serves every workspace, like the healthcheck, so it too
 * takes no arguments. Loose rather than strict: pg-boss's own cron payload is
 * `{}` and a future scheduling option must not fail validation on old jobs.
 */
export const enrollmentTickPayload = z.object({}).loose();

export type EnrollmentTickPayload = z.infer<typeof enrollmentTickPayload>;

/**
 * `mailbox.sync` serves every workspace from one cron, like the healthcheck and
 * the tick, so it too takes no arguments.
 */
export const mailboxSyncPayload = z.object({}).loose();

export type MailboxSyncPayload = z.infer<typeof mailboxSyncPayload>;

/**
 * `reply.classify`'s payload.
 *
 * The workspace id travels with the job for the same reason `message.send`'s
 * does: the handler opens a `scopedDb` before it reads anything, which is what
 * keeps §0 rule 9 true inside the worker.
 */
export const replyClassifyPayload = z.object({
  workspaceId: z.uuid(),
  replyId: z.uuid(),
});

export type ReplyClassifyPayload = z.infer<typeof replyClassifyPayload>;

/**
 * `webhook.calcom`'s payload.
 *
 * The delivery has already been claimed and stored by the route handler, so
 * only its id travels — the payload itself is on `webhookEvents.payload`, where
 * it is also the diagnostic record if the handler cannot make sense of it.
 */
export const webhookCalcomPayload = z.object({
  workspaceId: z.uuid(),
  webhookEventId: z.uuid(),
});

export type WebhookCalcomPayload = z.infer<typeof webhookCalcomPayload>;

/** `calendar.push`'s payload — one meeting, made to match in Google. */
export const calendarPushPayload = z.object({
  workspaceId: z.uuid(),
  meetingId: z.uuid(),
});

export type CalendarPushPayload = z.infer<typeof calendarPushPayload>;

/** `calendar.sync` serves every workspace from one cron, like `mailbox.sync`. */
export const calendarSyncPayload = z.object({}).loose();

export type CalendarSyncPayload = z.infer<typeof calendarSyncPayload>;

/**
 * `meeting.brief`'s payload.
 *
 * `force` is what the operator's "write it again" button sets — without it the
 * job is a no-op for a meeting that already has a brief, which is exactly what
 * a redelivered job should be.
 */
export const meetingBriefPayload = z.object({
  workspaceId: z.uuid(),
  meetingId: z.uuid(),
  force: z.boolean().default(false),
});

export type MeetingBriefPayload = z.infer<typeof meetingBriefPayload>;

/** `meeting.tick` serves every workspace from one cron. */
export const meetingTickPayload = z.object({}).loose();

export type MeetingTickPayload = z.infer<typeof meetingTickPayload>;

/**
 * `metrics.rollup` takes no arguments and never will.
 *
 * A materialised view is one object spanning every workspace and Postgres
 * refreshes it whole — there is no per-tenant rollup to ask for. The operator's
 * "Refresh" button on `/analytics` therefore sends the same empty payload the
 * cron does, and pg-boss's singleton key collapses the two into one run.
 */
export const metricsRollupPayload = z.object({}).loose();

export type MetricsRollupPayload = z.infer<typeof metricsRollupPayload>;

/**
 * `instagram.scrape`'s payload.
 *
 * Only the run id travels, not the search terms. They are already on the
 * `instagram_scrape_runs` row — which the handler has to read anyway to report
 * progress back — and duplicating them into the payload would create two
 * answers to "what was this run searching for?" that a retry could disagree on.
 */
export const instagramScrapePayload = z.object({
  workspaceId: z.uuid(),
  runId: z.uuid(),
});

export type InstagramScrapePayload = z.infer<typeof instagramScrapePayload>;

/**
 * `instagram.webcheck`'s payload.
 *
 * Takes no workspace, like the crons above, and that is the point: the job's
 * claim query walks every workspace's unprobed rows in one statement and opens a
 * correctly-scoped handle per row before writing. A per-workspace payload would
 * mean the cron first had to enumerate workspaces to know what to enqueue.
 *
 * `limit` exists so the operator's "check them now" button can ask for a small
 * batch that finishes while they are looking at the page, while the cron asks
 * for a large one. Loose, so a payload written by an older deploy still parses.
 */
export const instagramWebcheckPayload = z
  .object({
    limit: z.number().int().positive().max(500).default(200),
  })
  .loose();

export type InstagramWebcheckPayload = z.infer<typeof instagramWebcheckPayload>;

/**
 * `instagram.batch.tick`'s payload.
 *
 * Takes no workspace, like the other crons: the tick sweeps every live batch in
 * one query and opens a correctly-scoped handle per batch before writing.
 *
 * `batchId` narrows it to one batch, which is what an action sends when the
 * operator presses Start or Resume — a batch that waits up to a minute for the
 * next cron before doing anything looks broken, however correct it is. Loose,
 * so a payload written by an older deploy still parses.
 */
export const instagramBatchTickPayload = z
  .object({
    batchId: z.uuid().optional(),
  })
  .loose();

export type InstagramBatchTickPayload = z.infer<typeof instagramBatchTickPayload>;

/** `message.render`'s payload — the same shape and the same reasoning as send. */
export const messageRenderPayload = z.object({
  workspaceId: z.uuid(),
  messageId: z.uuid(),
});

export type MessageRenderPayload = z.infer<typeof messageRenderPayload>;

/**
 * §5: "Retries: exponential backoff, 5 attempts, then dead-letter."
 *
 * `retryLimit` counts retries *after* the first attempt, so 4 gives five runs
 * in total.
 */
export const RETRY_POLICY = {
  retryLimit: 4,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 900,
} as const;
