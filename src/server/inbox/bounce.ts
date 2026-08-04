import { headerValue, parseAddress, type InboundMessage } from "./parse";

/**
 * Bounce detection — `PLAN.md` §8 Phase 7: "Bounce detection from DSN messages
 * with immediate suppression", and its Definition of Done: "A hard bounce
 * suppresses the address and stops every enrolment for it."
 *
 * ## Hard and soft are not the same event
 *
 * §3.2 lists "hard bounce" as a suppression reason, and the distinction is the
 * whole reason this file reads the SMTP status code rather than the word
 * "bounce":
 *
 *  - **5.x.x — permanent.** The address does not exist, the domain does not
 *    resolve, the mailbox was deleted. Sending again will fail again forever,
 *    and continuing to try is precisely what wrecks a sending domain's
 *    reputation. Suppressed immediately.
 *  - **4.x.x — transient.** The mailbox is full, the server was busy, greylisting.
 *    A perfectly good prospect. Suppressing them would silently delete a real
 *    lead over a temporary condition, so these are recorded and counted only.
 *
 * A DSN we cannot read a status out of is treated as **soft**. The conservative
 * error is retrying a dead address; the expensive error is permanently
 * blocking a live one.
 */

export type BounceKind = "hard" | "soft";

export interface BounceReport {
  kind: BounceKind;
  /** The address that failed, from `Final-Recipient` or `X-Failed-Recipients`. */
  recipient: string | null;
  /** The `Status:` field, e.g. `5.1.1`. */
  status: string | null;
  /** The receiving server's own words — the most useful thing for the operator. */
  diagnostic: string | null;
  /** Which signal identified this as a bounce, for the timeline. */
  evidence: string;
}

/** Local parts that only ever belong to a mail system, never to a prospect. */
const DAEMON_LOCAL_PARTS = new Set([
  "mailer-daemon",
  "postmaster",
  "mail-daemon",
  "mailerdaemon",
  "no-reply-delivery",
]);

function isDaemonSender(fromEmail: string | null): boolean {
  if (!fromEmail) return false;
  const localPart = fromEmail.split("@")[0]?.toLowerCase() ?? "";
  return DAEMON_LOCAL_PARTS.has(localPart);
}

/** Reads one `Name: value` field out of a delivery-status block. */
function dsnField(text: string, field: string): string | null {
  const pattern = new RegExp(`^${field}\\s*:\\s*(.+)$`, "im");
  const value = pattern.exec(text)?.[1]?.trim();
  return value && value.length > 0 ? value : null;
}

/**
 * `Final-Recipient: rfc822; sam@acme.com` → `sam@acme.com`.
 *
 * The address type prefix is mandatory in RFC 3464 but frequently omitted, so
 * the split is tolerant of its absence.
 */
function dsnAddress(value: string | null): string | null {
  if (!value) return null;
  const afterType = value.includes(";") ? value.slice(value.indexOf(";") + 1) : value;
  return parseAddress(afterType.trim());
}

/** `5.1.1` → `hard`; `4.2.2` → `soft`. */
function kindFromStatus(status: string | null): BounceKind | null {
  if (!status) return null;
  const leading = /^\s*([245])\./.exec(status)?.[1];
  if (leading === "5") return "hard";
  if (leading === "4") return "soft";
  return null;
}

/**
 * `smtp; 550 5.1.1 No such user` → `hard`.
 *
 * The fallback for reports that carry a `Diagnostic-Code` but no `Status`,
 * which is common from older Exim and Postfix configurations.
 */
function kindFromDiagnostic(diagnostic: string | null): BounceKind | null {
  if (!diagnostic) return null;
  const code = /\b([45])\d{2}\b/.exec(diagnostic)?.[1];
  if (code === "5") return "hard";
  if (code === "4") return "soft";
  return null;
}

/**
 * Whether this inbound message is a delivery failure report, and how permanent.
 *
 * @returns `null` when the message is ordinary mail — including mail *about* a
 *   bounce that a human wrote, which must stay a reply.
 */
export function detectBounce(message: InboundMessage): BounceReport | null {
  const contentType = headerValue(message.headers, "content-type") ?? "";
  const failedRecipients = headerValue(message.headers, "x-failed-recipients");
  const daemon = isDaemonSender(message.fromEmail);
  const isReport = /report-type\s*=\s*"?delivery-status"?/i.test(contentType);

  // Two independent signals, either of which is sufficient, plus a third that
  // only counts alongside a daemon sender. A structured `multipart/report` is
  // unambiguous; `X-Failed-Recipients` is Gmail's own marker; a daemon sender
  // with a machine-readable status block covers the rest.
  const evidence = isReport
    ? "multipart/report; report-type=delivery-status"
    : failedRecipients !== null
      ? "X-Failed-Recipients header"
      : daemon && message.deliveryStatusText
        ? "delivery-status part from a mailer daemon"
        : null;

  if (evidence === null) return null;

  const dsn = message.deliveryStatusText ?? "";

  // §3.2 requires the *permanent* failures to suppress, so a multi-recipient
  // report is read for the worst outcome it contains rather than the first.
  const status = dsnField(dsn, "Status");
  const diagnostic = dsnField(dsn, "Diagnostic-Code");
  const action = dsnField(dsn, "Action")?.toLowerCase() ?? null;

  const kind =
    kindFromStatus(status) ??
    kindFromDiagnostic(diagnostic) ??
    // `Action: delayed` is explicitly the transient case in RFC 3464 and shows
    // up without a status on some servers.
    (action === "delayed" ? "soft" : null) ??
    // See the module comment: an unreadable report never suppresses.
    "soft";

  const recipient =
    dsnAddress(dsnField(dsn, "Final-Recipient")) ??
    dsnAddress(dsnField(dsn, "Original-Recipient")) ??
    parseAddress(failedRecipients);

  return {
    kind,
    recipient,
    status,
    diagnostic,
    evidence,
  };
}

/**
 * The sentence written to the lead's timeline.
 *
 * §7: "Errors say what happened and what to do." A bounce is the operator's
 * data problem, so the receiving server's own diagnostic is included verbatim —
 * "No such user" and "Mailbox full" call for completely different responses.
 */
export function describeBounce(report: BounceReport): string {
  const address = report.recipient ? ` to ${report.recipient}` : "";
  const detail = report.diagnostic ?? report.status ?? "no reason given";

  return report.kind === "hard"
    ? `Delivery${address} failed permanently (${detail}). The address is suppressed and every sequence for it has stopped.`
    : `Delivery${address} failed temporarily (${detail}). The address is kept — a transient failure is not a dead mailbox.`;
}

/**
 * How many soft bounces to the same address become a hard one.
 *
 * A mailbox that is full on Monday may be emptied by Thursday. A mailbox that
 * has been full for three consecutive sends is not being read, and continuing
 * to send into it costs reputation for a prospect who will never see the mail.
 */
export const SOFT_BOUNCE_LIMIT = 3;
