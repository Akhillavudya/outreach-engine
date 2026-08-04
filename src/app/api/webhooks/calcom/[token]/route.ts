import { serverEnv } from "@/env";
import {
  calcomEventKey,
  CALCOM_SIGNATURE_HEADER,
  parseCalcomWebhook,
  verifyCalcomSignature,
} from "@/server/clients/calcom";
import { verifyWorkspaceToken } from "@/server/crypto/links";
import { CALCOM_PROVIDER, claimWebhookEvent } from "@/server/db/queries/webhooks";
import { clientIp, createRateLimiter } from "@/server/http/rate-limit";
import { enqueueCalcomWebhook } from "@/server/jobs/queue";

/**
 * The Cal.com webhook receiver — `PLAN.md` §8 Phase 8: "Cal.com webhook receiver
 * with signature verification and `webhookEvents` idempotency."
 *
 * One of the route handlers §2 permits, and like the unsubscribe endpoint it has
 * no session and must not: the caller is Cal.com's servers. Two independent
 * things authorise the request, and **neither is trusted alone**:
 *
 *  - the **HMAC signature** over the exact bytes, which proves the payload came
 *    from an account holding `CALCOM_WEBHOOK_SECRET`;
 *  - the **signed token in the URL**, which says which workspace those bookings
 *    belong to. A shared secret alone cannot say that, and guessing the tenant
 *    from the attendee's email address would let anyone with the secret write
 *    into any workspace.
 *
 * ## What this handler does *not* do
 *
 * It does not read a meeting, move a lead, or call Google. §2 forbids job
 * execution in a route handler, and there is a sharper reason here: Cal.com
 * treats a slow or failed response as a delivery to retry. Everything that can
 * be slow happens in `webhook.calcom`, and this returns 200 the moment the
 * delivery is safely recorded.
 *
 * ## Order of operations, and why it is this order
 *
 * 1. Read the **raw body first**. The HMAC is over exact bytes; anything that
 *    parses and re-serialises first would produce a different digest for a
 *    genuine request.
 * 2. Verify the signature — before any database work, so an unsigned flood costs
 *    one HMAC rather than one insert.
 * 3. Verify the URL token.
 * 4. **Claim** the delivery in `webhookEvents`. `on conflict do nothing` on the
 *    unique index is what makes §8 Phase 8's "a replayed webhook creates exactly
 *    one meeting" true — see `src/server/db/queries/webhooks.ts`.
 * 5. Enqueue, and answer 200.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Generous, and not the real defence — the signature is. This exists so an
 * attacker who has the URL but not the secret cannot turn it into an unbounded
 * stream of HMAC computations.
 */
const limiter = createRateLimiter({ limit: 120, windowMs: 60_000 });

type Params = { params: Promise<{ token: string }> };

/** Cal.com only ever POSTs. Everything else is answered by Next as a 405. */
export async function POST(request: Request, context: Params): Promise<Response> {
  const rate = limiter.check(clientIp(request));
  if (!rate.allowed) {
    return json(429, { error: "Too many requests." }, rate.retryAfterSeconds);
  }

  const secret = serverEnv().CALCOM_WEBHOOK_SECRET;
  if (!secret) {
    // 503 rather than accepting the post unverified. An unsigned booking is a
    // booking anyone on the internet can write into this workspace, and the
    // honest answer to "the operator has not configured this yet" is that the
    // endpoint is not available — not that it will take anything it is given.
    return json(503, {
      error: "This endpoint is not configured. Set CALCOM_WEBHOOK_SECRET.",
    });
  }

  // Step 1: exact bytes, before anything parses them.
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return json(400, { error: "Could not read the request body." });
  }

  // Step 2.
  if (
    !verifyCalcomSignature(rawBody, request.headers.get(CALCOM_SIGNATURE_HEADER), secret)
  ) {
    // Deliberately terse and identical for a missing header and a forged one:
    // nothing about which check failed is useful to a legitimate caller, and it
    // is useful to an illegitimate one.
    return json(401, { error: "Invalid signature." });
  }

  // Step 3.
  const { token } = await context.params;
  const verified = verifyWorkspaceToken("calcom_webhook", token);
  if (!verified.ok) {
    return json(404, { error: "Unknown webhook endpoint." });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json(400, { error: "Body is not JSON." });
  }

  // Read here only to derive the idempotency key. The full interpretation
  // happens in the worker, against the stored payload.
  const parsed = parseCalcomWebhook(payload);
  const trigger = readTrigger(payload);
  const uid = parsed.ok ? parsed.event.uid : "";

  // Step 4.
  let claim;
  try {
    claim = await claimWebhookEvent({
      provider: CALCOM_PROVIDER,
      externalId: calcomEventKey(trigger, uid, rawBody),
      payload,
    });
  } catch {
    // 500 on purpose: Cal.com retries a 500, and a delivery this system failed
    // to record is one it genuinely wants to receive again.
    return json(500, { error: "Could not record the delivery." });
  }

  if (!claim.claimed) {
    // The replay. Answered 200 so Cal.com stops retrying — the delivery *has*
    // been received; it was received the first time.
    return json(200, { status: "duplicate" });
  }

  // Step 5.
  try {
    await enqueueCalcomWebhook({
      workspaceId: verified.workspaceId,
      webhookEventId: claim.id,
    });
  } catch {
    // The delivery is recorded but not queued. 500 so Cal.com re-delivers; the
    // replay guard will find the existing row, and the worker's own sweep of
    // unprocessed rows is Phase 10's backstop.
    return json(500, { error: "Could not queue the booking." });
  }

  return json(200, { status: "accepted" });
}

/** Cal.com's trigger name, for the idempotency key. `unknown` if unreadable. */
function readTrigger(payload: unknown): string {
  if (typeof payload === "object" && payload !== null && "triggerEvent" in payload) {
    const value = (payload as { triggerEvent: unknown }).triggerEvent;
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "unknown";
}

function json(
  status: number,
  body: Record<string, string>,
  retryAfterSeconds?: number,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(retryAfterSeconds === undefined
        ? {}
        : { "retry-after": String(retryAfterSeconds) }),
    },
  });
}
