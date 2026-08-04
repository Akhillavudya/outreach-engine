import { NextResponse, type NextRequest } from "next/server";

import { clientIp, createRateLimiter, type RateLimiter } from "@/server/http/rate-limit";
import {
  newRequestId,
  REQUEST_ID_HEADER,
  sanitiseRequestId,
} from "@/server/observability/request-id";

/**
 * Two pieces of Phase 10 that have to happen before anything else runs —
 * `PLAN.md` §8 Phase 10: "Structured logging with request IDs ... Rate limiting
 * on all public endpoints."
 *
 * Middleware rather than a wrapper around each handler, for opposite reasons:
 *
 *  - The **request id** has to exist before the handler does, because the point
 *    of it is to tie together every line the handler goes on to write.
 *  - The **rate limit** has to be somewhere a route added next month inherits
 *    by default. A per-handler limiter protects the handlers someone remembered
 *    to add it to, which is the set that does not include the one that gets
 *    attacked.
 *
 * The limiter is the in-process one from `src/server/http/rate-limit.ts`, with
 * the consequence D24 already records: behind more than one instance the
 * effective limit multiplies by the instance count. That is accepted here for
 * the same reason it was accepted there — this is a single-operator system (§1),
 * and everything expensive sits behind a session anyway.
 */

/* -------------------------------------------------------------------------
 * Budgets
 * ---------------------------------------------------------------------- */

const WINDOW_MS = 60_000;

/**
 * Sign-in. Tight, because this is the endpoint an attacker would use to grind
 * against the identity provider, and a human signs in perhaps twice a day.
 *
 * The Google callback is *not* under `/api/auth/callback` alone — Auth.js
 * routes it through the same prefix — so this budget has to leave room for a
 * real sign-in round trip, which is three requests.
 */
const authLimiter: RateLimiter = createRateLimiter({ limit: 20, windowMs: WINDOW_MS });

/**
 * The health probe. Cheap per call, but it opens a database connection, pings
 * pg-boss and counts mailboxes, so it is not free enough to leave unbounded on
 * a public URL.
 *
 * A platform health check runs every 10–30 seconds; 60/min is an order of
 * magnitude above that.
 */
const healthLimiter: RateLimiter = createRateLimiter({ limit: 60, windowMs: WINDOW_MS });

/**
 * Everything else under `/api/`. A backstop, set well above any legitimate use
 * so that it never shapes normal traffic and only ever stops a loop.
 */
const apiLimiter: RateLimiter = createRateLimiter({ limit: 120, windowMs: WINDOW_MS });

/**
 * Routes that must keep control of their own response, and already limit
 * themselves.
 *
 * This is not an oversight and it is the most important line in the file. The
 * tracking pixel's first rule is that **it always returns the image** — bad
 * token, rate-limited, database on fire, the answer is a 200 and a 1x1 GIF,
 * because a pixel that fails to load is a visible broken image in a stranger's
 * inbox. A 429 from here would put one there. The unsubscribe endpoint has the
 * same shape of requirement (D23): every failure renders the same page, so that
 * nothing about which token was invalid leaks.
 *
 * Both already call `createRateLimiter` themselves, keyed per token as well as
 * per address, and both are strictly tighter than the backstop above would be.
 * The webhook receiver likewise answers Cal.com in the format Cal.com retries
 * on.
 */
const SELF_LIMITED = ["/api/t/", "/api/u/", "/api/webhooks/"];

function limiterFor(pathname: string): RateLimiter | null {
  if (!pathname.startsWith("/api/")) return null;
  if (SELF_LIMITED.some((prefix) => pathname.startsWith(prefix))) return null;

  if (pathname.startsWith("/api/auth/")) return authLimiter;
  if (pathname === "/api/health") return healthLimiter;
  return apiLimiter;
}

/* -------------------------------------------------------------------------
 * Middleware
 * ---------------------------------------------------------------------- */

export function middleware(request: NextRequest): NextResponse {
  const id = sanitiseRequestId(request.headers.get(REQUEST_ID_HEADER)) ?? newRequestId();

  const limiter = limiterFor(request.nextUrl.pathname);
  if (limiter) {
    const verdict = limiter.check(clientIp(request));
    if (!verdict.allowed) {
      // §7: "Errors say what happened and what to do." Even here, where the
      // reader is more likely to be a script than a person.
      return NextResponse.json(
        {
          error: "rate_limited",
          message: `Too many requests. Try again in ${verdict.retryAfterSeconds}s.`,
        },
        {
          status: 429,
          headers: {
            "retry-after": String(verdict.retryAfterSeconds),
            "cache-control": "no-store",
            [REQUEST_ID_HEADER]: id,
          },
        },
      );
    }
  }

  // Forwarded so the handler, the RSC render and every Server Action beneath it
  // read the same id out of `headers()`.
  const forwarded = new Headers(request.headers);
  forwarded.set(REQUEST_ID_HEADER, id);

  const response = NextResponse.next({ request: { headers: forwarded } });
  // Echoed so the id is in the operator's network tab when they report a fault.
  response.headers.set(REQUEST_ID_HEADER, id);
  return response;
}

/**
 * Everything except static assets.
 *
 * Pages are included on purpose: a request id is most useful on the request
 * that rendered the screen someone is complaining about, and that is a page,
 * not an endpoint. Static files are excluded because tagging an image costs a
 * middleware invocation and buys nothing.
 */
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp|woff2?)$).*)",
  ],
};
