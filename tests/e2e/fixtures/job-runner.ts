// First, and its own statement: `src/env.ts` parses at module load, so the
// environment has to be in place before any import below is even resolved.
// Same shape as `scripts/worker.ts`.
import "../../../scripts/load-env";

import { and, desc, eq, isNull, sql } from "drizzle-orm";

import { renderMessage } from "@/server/campaigns/render";
import { runEnrollmentTick } from "@/server/campaigns/tick";
import { parseCalcomWebhook } from "@/server/clients/calcom";
import { signWorkspaceToken } from "@/server/crypto/links";
import { db } from "@/server/db";
import { getWebhookEvent, markWebhookProcessed } from "@/server/db/queries/webhooks";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { messages, webhookEvents } from "@/server/db/schema";
import { syncMailbox } from "@/server/inbox/sync";
import { applyCalcomEvent } from "@/server/meetings/apply";
import { storeTokens } from "@/server/sending/mailbox";
import { sendMessage } from "@/server/sending/send";
import { createBoss, ensureQueues } from "@/worker/boss";

import { fakeGmail } from "../../integration/gmail";
import { fakeGmailRead } from "../../integration/gmail-read";

/**
 * The half of the critical path that has no user interface.
 *
 * `critical-path.spec.ts` drives the browser; sending, reply detection and
 * applying a booking are done by the worker, and the e2e run does not start a
 * worker. This runs those same handlers directly, against the same database the
 * app under test is reading, with the two external services faked exactly as the
 * integration suite fakes them.
 *
 * **Why a separate process rather than a helper the spec imports.** Every server
 * module here is marked `server-only`, which resolves to a module that throws
 * unless Node is run under the `react-server` condition. Vitest aliases it away;
 * Playwright has no equivalent. Spawning `tsx --conditions=react-server` is the
 * same execution path `npm run worker` uses, so what this proves is what ships —
 * and the alternative, teaching Playwright to shim `server-only`, would make the
 * e2e suite the one place where a client/server boundary violation cannot be
 * caught.
 *
 * Every command prints one line of JSON on stdout and nothing else, so the
 * caller can parse it. Diagnostics go to stderr.
 */

interface Command {
  (args: string[]): Promise<unknown>;
}

/**
 * `queues` — installs pg-boss's schema and declares every queue.
 *
 * The Cal.com route handler *sends* to `webhook.calcom`, and pg-boss refuses to
 * send to a queue that does not exist — so on a database no worker has ever run
 * against, a perfectly good booking gets a 500. A deployment does this at the
 * worker's start-up (`src/worker/index.ts`); the e2e run has no worker, so it
 * does it here. Idempotent, which is why the fixture can call it every time.
 */
const queues: Command = async () => {
  // The `worker` role, because only it may create the schema and migrate it.
  const boss = createBoss("worker");
  try {
    await boss.start();
    await ensureQueues(boss);
    return { installed: true };
  } finally {
    await boss.stop({ graceful: false });
  }
};

/** `setup <workspaceId> <userId>` — a mailbox that can send *and* read. */
const setup: Command = async ([workspaceId, userId]) => {
  if (!workspaceId || !userId) throw new Error("usage: setup <workspaceId> <userId>");
  const data = scopedDb(workspaceId, SYSTEM_ACTOR);

  const mailbox = await data.mailboxes.insert({
    userId,
    provider: "gmail",
    email: `operator-${workspaceId.slice(0, 8)}@e2e.invalid`,
    status: "healthy",
    dailyCap: 50,
    // No ramp: §3.3's warm-up would cap day one at ten, which is correct
    // behaviour and irrelevant to whether the path works end to end.
    warmupStartedAt: null,
    windowStart: 0,
    windowEnd: 1440,
    sendingDays: [1, 2, 3, 4, 5, 6, 7],
    timezone: "UTC",
  });

  await storeTokens(data, mailbox.id, {
    accessToken: "e2e-access-token",
    refreshToken: "e2e-refresh-token",
    expiresAt: new Date(Date.now() + 86_400_000),
    // Both scopes. Without `gmail.readonly` the sync in `reply` below skips the
    // mailbox entirely and the reply step would pass by doing nothing (D38).
    scope: [
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/gmail.readonly",
    ].join(" "),
  });

  return {
    mailboxId: mailbox.id,
    mailboxEmail: mailbox.email,
    // The URL the operator copies out of `/settings` into Cal.com.
    calcomToken: signWorkspaceToken("calcom_webhook", workspaceId),
  };
};

/**
 * `send <workspaceId>` — one pass of `enrollment.tick`, with the render and send
 * it fans out to, inline.
 *
 * The tick is global, exactly as the cron runs it. Other e2e workspaces have no
 * campaign and no mailbox, so they contribute nothing.
 */
const send: Command = async ([workspaceId]) => {
  if (!workspaceId) throw new Error("usage: send <workspaceId>");
  const gmail = fakeGmail();
  const now = new Date();

  const result = await runEnrollmentTick({
    now,
    async onMessageCreated({ workspaceId: ws, messageId }) {
      const scoped = scopedDb(ws, SYSTEM_ACTOR);
      await renderMessage(scoped, messageId, {
        now,
        async onReadyToSend() {
          // `ignoreSpacing`: §3.3's 45–240s jitter would defer this send to a
          // later pass, and the spec has one pass. The cap and the suppression
          // check are untouched.
          await sendMessage(scoped, messageId, { gmail, now, ignoreSpacing: true });
        },
      });
    },
    async onMessageRevived({ workspaceId: ws, messageId }) {
      const scoped = scopedDb(ws, SYSTEM_ACTOR);
      await sendMessage(scoped, messageId, { gmail, now, ignoreSpacing: true });
    },
  });

  const sent = await lastSent(workspaceId);

  return {
    dispatched: result.dispatched,
    gmailCalls: gmail.sent.length,
    sentMessageId: sent?.id ?? null,
    threadId: sent?.providerThreadId ?? null,
    // Printed always, not only on failure: "the tick dispatched nothing" has
    // half a dozen correct-looking causes, and every one of them is visible
    // here — a campaign still in draft, an enrolment parked in the future, a
    // status that is not `active`.
    enrollments: await enrollmentState(workspaceId),
  };
};

/** Why the tick would or would not pick this workspace's enrolments up. */
async function enrollmentState(workspaceId: string) {
  return db.execute<{
    status: string;
    next_run_at: string | null;
    campaign_status: string;
    n: string;
  }>(sql`
    select e.status::text as status,
           max(e.next_run_at)::text as next_run_at,
           c.status::text as campaign_status,
           count(*)::text as n
    from enrollments e
    join campaigns c on c.id = e.campaign_id
    where e.workspace_id = ${workspaceId}
    group by 1, 3
  `);
}

/**
 * `reply <workspaceId> <fromEmail>` — a reply lands in the mailbox and one sync
 * pass runs.
 *
 * Not classified: `reply.classify` needs an LLM, and what the critical path is
 * about is that the reply is *seen* — stored, shown, and the sequence stopped.
 */
const reply: Command = async ([workspaceId, fromEmail]) => {
  if (!workspaceId || !fromEmail) throw new Error("usage: reply <workspaceId> <email>");
  const data = scopedDb(workspaceId, SYSTEM_ACTOR);

  const mailbox = await data.mailboxes.findFirst({});
  if (!mailbox) throw new Error("no mailbox in this workspace");

  const sent = await lastSent(workspaceId);
  if (!sent?.providerThreadId) throw new Error("nothing has been sent yet");

  const gmail = fakeGmailRead();
  gmail.deliver({
    id: `e2e-inbound-${Date.now()}`,
    threadId: sent.providerThreadId,
    from: fromEmail,
    to: mailbox.email,
    subject: "Re: quick question",
    body: "This sounds useful — can we talk on Thursday?",
  });

  const result = await syncMailbox(data, mailbox, { gmail, now: new Date() });
  return { repliesStored: result.repliesStored, skipped: result.skipped };
};

/**
 * `webhooks <workspaceId>` — applies whatever the Cal.com route claimed.
 *
 * The route deliberately does no work beyond recording the delivery: §2 forbids
 * job execution in a route handler, and Cal.com retries anything slow. This is
 * the `webhook.calcom` job's body, minus pg-boss.
 */
const webhooks: Command = async ([workspaceId]) => {
  if (!workspaceId) throw new Error("usage: webhooks <workspaceId>");
  const data = scopedDb(workspaceId, SYSTEM_ACTOR);

  const pending = await db
    .select({ id: webhookEvents.id })
    .from(webhookEvents)
    .where(isNull(webhookEvents.processedAt));

  let applied = 0;
  for (const row of pending) {
    const stored = await getWebhookEvent(row.id);
    if (!stored) continue;

    const parsed = parseCalcomWebhook(stored.payload);
    if (!parsed.ok) {
      await markWebhookProcessed(row.id, parsed.message);
      continue;
    }

    const outcome = await applyCalcomEvent(data, { event: parsed.event });
    await markWebhookProcessed(row.id);
    if (outcome.kind === "applied") applied += 1;
  }

  return { pending: pending.length, applied };
};

/** The most recently sent message in a workspace, which every step keys off. */
async function lastSent(workspaceId: string) {
  const [row] = await db
    .select({ id: messages.id, providerThreadId: messages.providerThreadId })
    .from(messages)
    .where(and(eq(messages.workspaceId, workspaceId), eq(messages.status, "sent")))
    .orderBy(desc(messages.sentAt))
    .limit(1);
  return row;
}

const COMMANDS: Record<string, Command> = { queues, setup, send, reply, webhooks };

async function main(): Promise<void> {
  const [name, ...args] = process.argv.slice(2);
  const command = name ? COMMANDS[name] : undefined;
  if (!command) {
    throw new Error(
      `unknown command ${String(name)} — expected one of ${Object.keys(COMMANDS).join(", ")}`,
    );
  }
  process.stdout.write(`${JSON.stringify(await command(args))}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  });
