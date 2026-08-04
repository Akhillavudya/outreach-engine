import { verifyLinkToken } from "@/server/crypto/links";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import {
  htmlResponse,
  renderPublicPage,
  PUBLIC_HEADERS,
} from "@/server/http/public-page";
import { clientIp, createRateLimiter } from "@/server/http/rate-limit";
import { recordUnsubscribe } from "@/server/sending/unsubscribe";

/**
 * The unsubscribe endpoint — `PLAN.md` §3.2: "Unsubscribe link in every
 * outbound email, HMAC-signed token, one-click, no login."
 *
 * One of the three route handlers §2 permits. It has no session, and it must
 * not: the person using it is a recipient, not a user, and requiring anything of
 * them to stop receiving mail is both a compliance failure and a complaint
 * waiting to happen. The HMAC in the URL is the entire authorisation.
 *
 * **Why `GET` shows a page instead of unsubscribing.** "One-click, no login"
 * reads like the link should act on sight, and RFC 8058's one-click *does* —
 * but over `POST`. Corporate link scanners (Outlook SafeLinks, Barracuda, every
 * security gateway) fetch every URL in every inbound message before the human
 * sees it. A `GET` that unsubscribes would silently suppress a meaningful share
 * of recipients who never touched the link, and the operator would read the
 * result as their copy being disliked. So `GET` renders one button and `POST`
 * does the work — which is what RFC 7231 §4.2.1 requires of a safe method
 * anyway. The recipient still clicks once from the mail; the scanner clicks
 * nothing. See `docs/DECISIONS.md` D23.
 *
 * `POST` serves both callers: the mail client acting on `List-Unsubscribe-Post`
 * (RFC 8058, which sends `List-Unsubscribe=One-Click` as a form body), and the
 * button on the page below.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Generous by design. The limit is here to stop a replayed token becoming an
 * unbounded write stream, not to police recipients — someone unsubscribing from
 * an office behind one NAT address must not be told to come back later.
 */
const limiter = createRateLimiter({ limit: 30, windowMs: 60_000 });

type Params = { params: Promise<{ token: string }> };

export async function GET(request: Request, context: Params): Promise<Response> {
  const { token } = await context.params;

  const rate = limiter.check(clientIp(request));
  if (!rate.allowed) return tooManyRequests(rate.retryAfterSeconds);

  const verified = verifyLinkToken("unsubscribe", token);
  if (!verified.ok) return invalidLinkPage();

  const sender = await senderName(verified.claims.workspaceId);

  return htmlResponse(
    renderPublicPage({
      title: "Unsubscribe",
      heading: "Unsubscribe from these emails",
      body: [
        `Confirm below and ${sender} will stop emailing you. Any messages already scheduled are cancelled.`,
        "You will not need to do this again, and there is nothing to sign in to.",
      ],
      action: {
        // Same URL, and the token is already in it — nothing about the
        // recipient needs to travel in the form body.
        url: `/api/u/${encodeURIComponent(token)}`,
        label: "Confirm unsubscribe",
      },
    }),
  );
}

export async function POST(request: Request, context: Params): Promise<Response> {
  const { token } = await context.params;

  const rate = limiter.check(clientIp(request));
  if (!rate.allowed) return tooManyRequests(rate.retryAfterSeconds);

  const verified = verifyLinkToken("unsubscribe", token);
  if (!verified.ok) return invalidLinkPage();

  const oneClick = await isOneClickPost(request);

  // The system actor, with no ip: the audit row records that an unsubscribe
  // happened, and §3.2 gives no reason to keep a recipient's address alongside
  // the record of them asking to be forgotten.
  const data = scopedDb(verified.claims.workspaceId, SYSTEM_ACTOR);

  try {
    await recordUnsubscribe(
      data,
      verified.claims,
      oneClick ? "one_click" : "confirmed_link",
    );
  } catch {
    // Deliberately opaque. The recipient cannot act on the reason, and the
    // details would describe another person's data.
    return htmlResponse(
      renderPublicPage({
        title: "Unsubscribe",
        heading: "Something went wrong",
        body: [
          "We could not complete your request just now. Please try the link again in a few minutes.",
          "If it keeps failing, replying to the email with the word “unsubscribe” also works — a person reads those.",
        ],
      }),
      500,
    );
  }

  // RFC 8058: the mail client wants a status code, not a document. Answering
  // with HTML is harmless but pointless, and some clients log the body.
  if (oneClick) {
    return new Response(null, { status: 204, headers: PUBLIC_HEADERS });
  }

  const workspace = await workspaceFooter(verified.claims.workspaceId);

  return htmlResponse(
    renderPublicPage({
      title: "Unsubscribed",
      heading: "You have been unsubscribed",
      body: [
        `${workspace.name} will not email you again. Anything already scheduled has been cancelled.`,
        "You can close this page.",
      ],
      footnote: workspace.postalAddress ?? undefined,
    }),
  );
}

/**
 * Distinguishes RFC 8058's automated one-click from the button on the page.
 *
 * Only used to label the suppression row, so a body this cannot parse is not an
 * error — it falls back to treating the request as a human click, which is the
 * reading that assumes less.
 */
async function isOneClickPost(request: Request): Promise<boolean> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/x-www-form-urlencoded")) return false;

  try {
    const body = new URLSearchParams(await request.text());
    return body.get("List-Unsubscribe") === "One-Click";
  } catch {
    return false;
  }
}

/**
 * A bad token gets a page, not a 404.
 *
 * The response is identical for a forged signature, a token for a deleted
 * workspace and a link the mail client wrapped and broke — so nothing about
 * which one it was leaks, and a recipient with a mangled link is told the one
 * thing that actually helps them.
 */
function invalidLinkPage(): Response {
  return htmlResponse(
    renderPublicPage({
      title: "Unsubscribe",
      heading: "This link is not valid",
      body: [
        "The link may have been shortened or broken by your email program. Try opening it from the original message.",
        "Replying to the email with the word “unsubscribe” works too — a person reads those.",
      ],
    }),
    400,
  );
}

function tooManyRequests(retryAfterSeconds: number): Response {
  return new Response("Too many requests. Please try again shortly.\n", {
    status: 429,
    headers: {
      ...PUBLIC_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      "Retry-After": String(retryAfterSeconds),
    },
  });
}

/** Never throws: the page has to render even if the workspace row is gone. */
async function senderName(workspaceId: string): Promise<string> {
  return (await workspaceFooter(workspaceId)).name;
}

async function workspaceFooter(
  workspaceId: string,
): Promise<{ name: string; postalAddress: string | null }> {
  try {
    const workspace = await getWorkspaceSendingContext(workspaceId);
    return { name: workspace.name, postalAddress: workspace.postalAddress };
  } catch {
    return { name: "the sender", postalAddress: null };
  }
}
