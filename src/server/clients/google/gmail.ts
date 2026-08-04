import { z } from "zod";

import { createHttpClient, HttpError, type HttpClient } from "../http";

/**
 * Gmail's `users.messages.send` — `PLAN.md` §2: "Email sending: Gmail API on
 * the operator's own Google Workspace mailbox."
 *
 * ## Why this client never retries
 *
 * §0 rule 7 wants every job to be idempotent, and `messages.send` has no
 * idempotency key. If the request times out or the connection drops, the mail
 * may well have gone out — Gmail accepted it and the acknowledgement was lost.
 * Retrying that sends the prospect the same cold email twice, which is the one
 * failure mode this whole product is built to avoid.
 *
 * So the retry policy is one attempt, and an ambiguous failure is reported as
 * {@link GmailError} with `kind: "unknown"`. The caller records the message as
 * failed with an explicit "this may or may not have been delivered" note and
 * leaves the decision to the operator. A definite rejection (`kind: "rejected"`)
 * is safe to retry; an expired access token (`kind: "unauthorized"`) is safe to
 * retry after a refresh, because the request never reached the send stage.
 */

const SEND_ENDPOINT = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";

export interface GmailSendRequest {
  accessToken: string;
  /** Base64url-encoded RFC 5322 message — see `src/server/mail/mime.ts`. */
  raw: string;
  /** Set to keep a follow-up in the same conversation. */
  threadId?: string | undefined;
}

export interface GmailSendResult {
  messageId: string;
  threadId: string;
}

export type GmailErrorKind =
  | "unauthorized"
  | "forbidden"
  | "rejected"
  | "rate_limited"
  /**
   * The stored `historyId` is older than Gmail's retention window, so the delta
   * is gone. Raised by `gmail-read.ts`, and the documented signal for
   * `mailbox.sync`'s full re-sync fallback (§5) rather than an error to report.
   */
  | "history_expired"
  /** A message id from a history page that has since been deleted. Skippable. */
  | "not_found"
  | "unknown";

export class GmailError extends Error {
  constructor(
    message: string,
    readonly kind: GmailErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GmailError";
  }

  /**
   * Whether re-sending is safe.
   *
   * `unknown` is deliberately excluded. It is the case where the send may have
   * happened, and "probably not sent" is not good enough to justify a second
   * cold email.
   */
  get safeToRetry(): boolean {
    return this.kind === "unauthorized" || this.kind === "rate_limited";
  }
}

const sendResponseSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
});

/** Gmail's error bodies: `{"error": {"code": 403, "message": "...", ...}}`. */
function gmailErrorMessage(body: string | undefined): string | null {
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const error = (parsed as { error: unknown }).error;
      if (typeof error === "object" && error !== null && "message" in error) {
        const message = (error as { message: unknown }).message;
        if (typeof message === "string") return message;
      }
    }
  } catch {
    // Not JSON — the caller still gets the HTTP status in the message.
  }
  return null;
}

function mapError(cause: unknown): GmailError {
  if (!(cause instanceof HttpError)) {
    return new GmailError(
      "The Gmail send failed for an unknown reason. It may or may not have been delivered — check the mailbox's Sent folder before resending.",
      "unknown",
      { cause },
    );
  }

  const detail = gmailErrorMessage(cause.context.body);
  const status = cause.context.status;

  if (status === 401) {
    return new GmailError(
      "Gmail rejected the access token. It will be refreshed and the send retried.",
      "unauthorized",
      { cause },
    );
  }

  if (status === 403) {
    // 403 covers both "this grant lacks gmail.send" and "you have exceeded your
    // sending quota". The message is the only thing that separates them, and
    // both need the operator, so they share a kind.
    return new GmailError(
      `Gmail refused the send: ${detail ?? "the mailbox is out of quota, or the grant no longer includes permission to send"}. Reconnect the mailbox if this persists.`,
      "forbidden",
      { cause },
    );
  }

  if (status === 429) {
    return new GmailError(
      "Gmail is rate-limiting this mailbox. The send will be retried later.",
      "rate_limited",
      { cause },
    );
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return new GmailError(
      `Gmail rejected the message: ${detail ?? cause.message}`,
      "rejected",
      { cause },
    );
  }

  // Timeouts, dropped connections and 5xx all land here: Gmail may have
  // accepted the message before the failure.
  return new GmailError(
    `Gmail did not confirm the send (${detail ?? cause.message}). The email may or may not have been delivered — check the mailbox's Sent folder before resending.`,
    "unknown",
    { cause },
  );
}

export interface GmailClient {
  send(request: GmailSendRequest): Promise<GmailSendResult>;
}

export function createGmailClient(options: { http?: HttpClient } = {}): GmailClient {
  const http =
    options.http ??
    createHttpClient({
      // Generous: a large message over a slow uplink is not a failure, and a
      // timeout here is the ambiguous case that costs the operator a manual
      // check of their Sent folder.
      timeoutMs: 45_000,
      // One attempt. See the module comment — this is the whole reason.
      retry: { attempts: 1 },
    });

  return {
    async send(request) {
      try {
        const payload = await http.request({
          path: SEND_ENDPOINT,
          method: "POST",
          headers: {
            authorization: `Bearer ${request.accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            raw: request.raw,
            ...(request.threadId ? { threadId: request.threadId } : {}),
          }),
          schema: sendResponseSchema,
        });

        return { messageId: payload.id, threadId: payload.threadId };
      } catch (cause) {
        throw mapError(cause);
      }
    },
  };
}
