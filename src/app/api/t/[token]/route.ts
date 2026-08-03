import { verifyLinkToken } from "@/server/crypto/links";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { clientIp, createRateLimiter } from "@/server/http/rate-limit";
import { TRANSPARENT_GIF } from "@/server/mail/tracking";
import { recordOpen } from "@/server/sending/opens";

/**
 * The open-tracking pixel — `PLAN.md` §8 Phase 5: "Tracking pixel endpoint
 * (rate-limited, opt-in per campaign)."
 *
 * Two rules govern everything below, and they are not negotiable:
 *
 * 1. **It always returns the image.** Bad token, unknown message, rate-limited,
 *    database on fire — the response is 200 and a 1x1 GIF. Anything else turns
 *    the endpoint into an oracle: a broken image in a recipient's mail client
 *    would tell them, and anyone probing tokens, which ones are real. A pixel
 *    that fails to load is also a visible artefact in the message, which is the
 *    one thing a tracker must never be.
 *
 * 2. **It never blocks on the write.** The recipient is waiting on this request
 *    to finish rendering their mail. Recording an open is bookkeeping, and it
 *    happens before the response only because doing it after would mean holding
 *    a serverless invocation open — but a failure is swallowed, not surfaced.
 *
 * Opt-in is enforced upstream, not here: `deliver()` in `../sending/send.ts`
 * only mints a pixel URL when the campaign set `trackOpens`, so a message from a
 * campaign that did not opt in has no token in existence to fetch.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Tighter than the unsubscribe limiter. A pixel is fetched once or twice by a
 * mail client rendering a message; a hundred fetches a minute from one address
 * is a loop, and §4's dedupe index would collapse them into nothing anyway.
 */
const limiter = createRateLimiter({ limit: 60, windowMs: 60_000 });

const GIF_HEADERS: Record<string, string> = {
  "Content-Type": "image/gif",
  "Content-Length": String(TRANSPARENT_GIF.length),
  // Every layer, because mail clients and their proxies cache aggressively and
  // a cached pixel is an open that is never recorded again.
  "Cache-Control": "no-store, no-cache, must-revalidate, private, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
};

type Params = { params: Promise<{ token: string }> };

export async function GET(request: Request, context: Params): Promise<Response> {
  const { token } = await context.params;

  try {
    await record(request, token);
  } catch {
    // Rule 1. Nothing that happens on the write path may change what the
    // recipient's mail client sees.
  }

  return pixel();
}

/**
 * Some clients issue `HEAD` before fetching an image. Answering it identically
 * costs nothing; recording an open for it would double-count every such client.
 */
export function HEAD(): Response {
  return new Response(null, { status: 200, headers: GIF_HEADERS });
}

async function record(request: Request, rawToken: string): Promise<void> {
  // The URL ends `.gif` so mail clients and proxies treat it as an image; the
  // suffix is decoration and is not part of the signed payload.
  const token = rawToken.endsWith(".gif") ? rawToken.slice(0, -".gif".length) : rawToken;

  const ip = clientIp(request);
  if (!limiter.check(ip).allowed) return;

  const verified = verifyLinkToken("open", token);
  if (!verified.ok) return;

  const data = scopedDb(verified.claims.workspaceId, SYSTEM_ACTOR);

  await recordOpen(data, verified.claims, {
    ip,
    // Capped: the column is for telling "iPhone Mail" from "Apple's proxy"
    // apart, and an unbounded header is an unbounded write.
    userAgent: request.headers.get("user-agent")?.slice(0, 512) ?? null,
  });
}

function pixel(): Response {
  // A fresh view per response: `Buffer` is a view over an `ArrayBuffer`, and
  // handing the same instance to two concurrent responses lets one detach it.
  return new Response(new Uint8Array(TRANSPARENT_GIF), {
    status: 200,
    headers: GIF_HEADERS,
  });
}
