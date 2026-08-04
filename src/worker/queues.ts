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
