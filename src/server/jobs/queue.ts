import "server-only";

import type { PgBoss } from "pg-boss";

import { createBoss, ensureQueues } from "@/worker/boss";
import { SEND_OPTIONS } from "@/worker/jobs/define";
import {
  QUEUES,
  type CalendarPushPayload,
  type InstagramBatchTickPayload,
  type InstagramScrapePayload,
  type InstagramWebcheckPayload,
  type MeetingBriefPayload,
  type MessageRenderPayload,
  type MessageSendPayload,
  type WebhookCalcomPayload,
} from "@/worker/queues";

/**
 * The application's side of the queue — how a Server Action hands work to the
 * worker.
 *
 * §2 is explicit that job *execution* must not happen in a route handler or a
 * serverless function. Enqueueing is the other half of that rule and belongs
 * here: the action writes a row, sends a job, and returns; the worker does the
 * thing that can fail slowly.
 *
 * The producer instance is memoised on `globalThis` for the same reason the
 * database handle is (`src/server/db/index.ts`): Next re-evaluates modules on
 * every hot reload, and a fresh connection pool per reload exhausts Postgres
 * within a few minutes of editing.
 */

const globalForQueue = globalThis as unknown as {
  __outreachBoss?: Promise<PgBoss>;
};

async function connect(): Promise<PgBoss> {
  const boss = createBoss("producer");
  await boss.start();
  // Idempotent, and needed because the app may be deployed before the worker
  // has ever run — a `send` to a queue that does not exist fails.
  await ensureQueues(boss);
  return boss;
}

function producer(): Promise<PgBoss> {
  globalForQueue.__outreachBoss ??= connect().catch((cause: unknown) => {
    // A failed connection must not be memoised, or every later enqueue in this
    // process would replay the same stale rejection.
    delete globalForQueue.__outreachBoss;
    throw cause;
  });
  return globalForQueue.__outreachBoss;
}

export interface EnqueueOptions {
  /** Hold the job until this instant. Used for scheduling, not for pacing. */
  startAfter?: Date;
}

/**
 * Queues one message for sending.
 *
 * The singleton key is the message id, so the same message cannot be queued
 * twice — §0 rule 7's "use idempotency keys and unique constraints, not 'check
 * then write'". It is belt-and-braces with `claimMessageForSend`, which stops a
 * duplicate that slips past this from actually sending; the two guard different
 * halves of the same problem, and neither is sufficient alone.
 *
 * @returns The job id, or `null` when pg-boss deduplicated it against a job
 *   that is already queued for this message.
 */
export async function enqueueMessageSend(
  payload: MessageSendPayload,
  options: EnqueueOptions = {},
): Promise<string | null> {
  const boss = await producer();

  return boss.send(QUEUES.messageSend, payload, {
    ...SEND_OPTIONS,
    singletonKey: `message.send:${payload.messageId}`,
    ...(options.startAfter ? { startAfter: options.startAfter } : {}),
  });
}

/**
 * Queues one message for rendering.
 *
 * The UI's "run this step now" button: the operator has just added the context
 * a blocked draft was waiting for, and wants the message written without
 * waiting up to five minutes for the next tick.
 *
 * Singleton-keyed on the message for the same reason as sending — and more
 * sharply, because a duplicate render of an AI step is a duplicate LLM call.
 */
export async function enqueueMessageRender(
  payload: MessageRenderPayload,
  options: EnqueueOptions = {},
): Promise<string | null> {
  const boss = await producer();

  return boss.send(QUEUES.messageRender, payload, {
    ...SEND_OPTIONS,
    singletonKey: `message.render:${payload.messageId}`,
    ...(options.startAfter ? { startAfter: options.startAfter } : {}),
  });
}

/**
 * Hands a claimed Cal.com delivery to the worker — §8 Phase 8.
 *
 * The singleton key is the `webhookEvents` row, which is already unique per
 * delivery, so a route handler that somehow ran twice for the same claim still
 * produces one job. The claim itself is the primary guard; this is the second
 * one, in the same belt-and-braces spirit as `enqueueMessageSend`.
 */
export async function enqueueCalcomWebhook(
  payload: WebhookCalcomPayload,
): Promise<string | null> {
  const boss = await producer();

  return boss.send(QUEUES.webhookCalcom, payload, {
    ...SEND_OPTIONS,
    singletonKey: `webhook.calcom:${payload.webhookEventId}`,
  });
}

/**
 * Queues one meeting's calendar write.
 *
 * Not singleton-keyed on the meeting alone: a booking that is created and then
 * moved twice in a minute must push all three states, and the last write is the
 * one that has to win. The event id is derived from the meeting so a repeat is
 * an overwrite, never a duplicate event.
 */
export async function enqueueCalendarPush(
  payload: CalendarPushPayload,
): Promise<string | null> {
  const boss = await producer();
  return boss.send(QUEUES.calendarPush, payload, SEND_OPTIONS);
}

/**
 * Queues one pre-meeting brief.
 *
 * Singleton-keyed on the meeting, and more sharply than most: a duplicate brief
 * is a duplicate LLM call against a free-tier quota (`docs/FREE_TIER.md`).
 */
export async function enqueueMeetingBrief(
  payload: MeetingBriefPayload,
): Promise<string | null> {
  const boss = await producer();

  return boss.send(QUEUES.meetingBrief, payload, {
    ...SEND_OPTIONS,
    singletonKey: `meeting.brief:${payload.meetingId}`,
  });
}

/**
 * Rebuilds the analytics view now — the "Refresh" button on `/analytics`.
 *
 * The payload is empty because a materialised view has no per-tenant slice to
 * refresh; the singleton key is a constant for the same reason. Two operators
 * in two workspaces pressing Refresh in the same minute produce one rebuild,
 * which serves both of them.
 *
 * @returns The job id, or `null` when a rebuild was already queued — which is
 *   not a failure and the UI reports as "already refreshing".
 */
export async function enqueueMetricsRollup(): Promise<string | null> {
  const boss = await producer();

  return boss.send(
    QUEUES.metricsRollup,
    {},
    { ...SEND_OPTIONS, singletonKey: "metrics.rollup" },
  );
}

/**
 * Queues one Instagram prospect search.
 *
 * Singleton-keyed on the run row, so a double-clicked button produces one
 * scrape. That guard matters more here than on most queues: the duplicate would
 * not merely waste work, it would double this machine's request rate at a
 * search engine that responds to exactly that by serving a CAPTCHA.
 *
 * Two options depart from {@link SEND_OPTIONS}, and both are about what a retry
 * means for a browser rather than for an HTTP call:
 *
 *  - `retryLimit: 1`. The default five attempts suit a transient API failure.
 *    The realistic failures here are a missing Chromium and an engine that has
 *    decided to challenge this IP, and neither is different on the fifth
 *    attempt than the first. One retry covers a genuine blip; more just delays
 *    the operator reading the reason on the page.
 *  - `expireInSeconds: 1800`. Ten pages paced four seconds apart, each a real
 *    page load, does not fit in the ten minutes a send is allowed.
 */
export async function enqueueInstagramScrape(
  payload: InstagramScrapePayload,
): Promise<string | null> {
  const boss = await producer();

  return boss.send(QUEUES.instagramScrape, payload, {
    ...SEND_OPTIONS,
    retryLimit: 1,
    expireInSeconds: 1_800,
    singletonKey: `instagram.scrape:${payload.runId}`,
  });
}

/**
 * Asks for a pass of the website prober now, rather than at the next cron.
 *
 * The cron already covers this within ten minutes, so the button exists for one
 * moment: the operator has just scraped a city, is looking at a column full of
 * dashes, and does not want to be told to wait. Singleton-keyed on the queue
 * name so pressing it four times produces one pass — and because the job's own
 * claim query is "whatever is unchecked", a second concurrent pass would be two
 * processes racing to probe the same rows.
 *
 * `expireInSeconds` is generous: two hundred probes at eight in flight, each
 * allowed eight seconds, is a job measured in minutes rather than the ten
 * allowed for a send.
 */
export async function enqueueInstagramWebcheck(
  payload: InstagramWebcheckPayload,
): Promise<string | null> {
  const boss = await producer();

  return boss.send(QUEUES.instagramWebcheck, payload, {
    ...SEND_OPTIONS,
    // The next cron pass will pick up anything a failure left behind, so a
    // retry storm against a list of unreachable hosts buys nothing.
    retryLimit: 1,
    expireInSeconds: 900,
    singletonKey: QUEUES.instagramWebcheck,
  });
}

/**
 * Wakes the batch tick now, rather than at the next cron.
 *
 * Sent by Start and Resume. A batch that sits doing nothing for up to a minute
 * after the operator presses a button is a batch they conclude is broken, and
 * they are not wrong to — the difference between "queued" and "not working" is
 * invisible from a page.
 *
 * Singleton-keyed on the batch so a double-click is one tick. The tick itself is
 * safe to run any number of times regardless: it derives everything from the
 * table and its first act is to check whether a search is already in flight.
 */
export async function enqueueInstagramBatchTick(
  payload: InstagramBatchTickPayload = {},
): Promise<string | null> {
  const boss = await producer();

  return boss.send(QUEUES.instagramBatchTick, payload, {
    ...SEND_OPTIONS,
    retryLimit: 1,
    singletonKey: payload.batchId
      ? `instagram.batch.tick:${payload.batchId}`
      : QUEUES.instagramBatchTick,
  });
}

/**
 * Whether the queue is reachable, for `/api/health`.
 *
 * §2 wants health to report "DB + queue + mailbox status"; this is the queue
 * half. It answers whether *this* process can talk to the queue, which is not
 * the same as whether a worker is running — that needs the worker's own
 * heartbeat and belongs to Phase 10's observability work.
 */
export async function pingQueue(): Promise<{ ok: boolean; error?: string }> {
  try {
    const boss = await producer();
    await boss.getQueue(QUEUES.messageSend);
    return { ok: true };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}
