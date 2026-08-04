import { z } from "zod";

import { createHttpClient, HttpError, type HttpClient } from "../http";

import { GmailError } from "./gmail";

/**
 * Reading the operator's mailbox — `PLAN.md` §5 `mailbox.sync`: "Gmail History
 * API delta sync from stored `historyId` … Full re-sync fallback if the history
 * ID has expired."
 *
 * ## Why this is a separate client from `gmail.ts`
 *
 * The retry policy is the opposite one. `messages.send` deliberately runs on a
 * single attempt because a retried send can deliver the same cold email twice;
 * every call here is a **read**, so a retried request costs a round trip and
 * nothing else. Sharing one client would mean either sends that retry or reads
 * that give up on the first dropped connection, and both are worse than two
 * files.
 *
 * `GmailError` is shared, because a 401 means the same thing to both and the
 * caller should not have to catch two error types to refresh one token.
 *
 * ## The scope
 *
 * These endpoints need `gmail.readonly`, which Phase 5's grant did not request.
 * `mailboxes.grantedScopes` records what Google actually gave, and
 * `mailbox.sync` skips a mailbox that lacks it rather than generating a 403
 * every two minutes.
 */

const API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

/* -------------------------------------------------------------------------
 * Wire shapes
 * ---------------------------------------------------------------------- */

/** One node of a message's MIME tree. `src/server/inbox/parse.ts` walks it. */
export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

const partSchema: z.ZodType<GmailPart> = z.lazy(() =>
  z.object({
    partId: z.string().optional(),
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z
      .array(z.object({ name: z.string(), value: z.string().default("") }))
      .optional(),
    body: z
      .object({
        size: z.number().optional(),
        data: z.string().optional(),
        attachmentId: z.string().optional(),
      })
      .optional(),
    parts: z.array(partSchema).optional(),
  }),
);

const profileSchema = z.object({
  emailAddress: z.string().min(1),
  historyId: z.string().min(1),
});

const messageRefSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  labelIds: z.array(z.string()).default([]),
});

const historySchema = z.object({
  // Absent entirely when nothing changed — the common case on a quiet mailbox.
  history: z
    .array(
      z.object({
        id: z.string().optional(),
        messagesAdded: z.array(z.object({ message: messageRefSchema })).optional(),
      }),
    )
    .optional(),
  historyId: z.string().min(1),
  nextPageToken: z.string().optional(),
});

const messageListSchema = z.object({
  messages: z.array(messageRefSchema.partial({ labelIds: true })).optional(),
  nextPageToken: z.string().optional(),
});

const messageSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  labelIds: z.array(z.string()).default([]),
  snippet: z.string().default(""),
  /** Milliseconds since the epoch, as a string. */
  internalDate: z.string().optional(),
  payload: partSchema.optional(),
});

/* -------------------------------------------------------------------------
 * Public shapes
 * ---------------------------------------------------------------------- */

export interface GmailProfile {
  emailAddress: string;
  historyId: string;
}

export interface GmailMessageRef {
  id: string;
  threadId: string;
  labelIds: string[];
}

export interface GmailHistoryPage {
  /** Messages that appeared in the mailbox, in history order, de-duplicated. */
  added: GmailMessageRef[];
  /** The cursor to store once this page has been *processed*, not before. */
  historyId: string;
  nextPageToken: string | null;
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  receivedAt: Date | null;
  payload: GmailPart | null;
}

export interface GmailReadClient {
  /** Also how a mailbox with no stored cursor gets its first one. */
  getProfile(request: { accessToken: string }): Promise<GmailProfile>;
  listHistory(request: {
    accessToken: string;
    startHistoryId: string;
    pageToken?: string | undefined;
  }): Promise<GmailHistoryPage>;
  listMessages(request: {
    accessToken: string;
    /** Gmail search syntax, e.g. `in:inbox newer_than:2d`. */
    query: string;
    maxResults?: number;
    pageToken?: string | undefined;
  }): Promise<{ messages: GmailMessageRef[]; nextPageToken: string | null }>;
  getMessage(request: { accessToken: string; id: string }): Promise<GmailMessage>;
}

/* -------------------------------------------------------------------------
 * Errors
 * ---------------------------------------------------------------------- */

/** Gmail's error bodies: `{"error": {"code": 404, "message": "...", ...}}`. */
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
    // Not JSON — the status still reaches the message.
  }
  return null;
}

/**
 * Maps a read failure.
 *
 * `operation` matters for exactly one status. A 404 from `history.list` means
 * the *cursor* is too old and the caller must re-sync from scratch; a 404 from
 * `messages.get` means that one message was deleted between the history page
 * and the fetch, and the caller should skip it. Collapsing them would make a
 * routine deletion trigger a seven-day re-sync.
 */
function mapReadError(
  cause: unknown,
  operation: "history" | "message" | "profile" | "list",
): GmailError {
  if (!(cause instanceof HttpError)) {
    return new GmailError("The Gmail read failed unexpectedly.", "unknown", { cause });
  }

  const detail = gmailErrorMessage(cause.context.body);
  const status = cause.context.status;

  if (status === 401) {
    return new GmailError(
      "Gmail rejected the access token. It will be refreshed and the sync retried.",
      "unauthorized",
      { cause },
    );
  }

  if (status === 403) {
    return new GmailError(
      `Gmail refused the read: ${detail ?? "this mailbox's grant does not include permission to read messages"}. Reconnect the mailbox to enable reply detection.`,
      "forbidden",
      { cause },
    );
  }

  if (status === 404) {
    return operation === "history"
      ? new GmailError(
          "The stored history cursor is older than Gmail keeps. A full re-sync is needed.",
          "history_expired",
          { cause },
        )
      : new GmailError("That Gmail message no longer exists.", "not_found", { cause });
  }

  if (status === 429) {
    return new GmailError(
      "Gmail is rate-limiting reads from this mailbox. The sync will be retried.",
      "rate_limited",
      { cause },
    );
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return new GmailError(
      `Gmail rejected the request: ${detail ?? cause.message}`,
      "rejected",
      {
        cause,
      },
    );
  }

  return new GmailError(
    `Gmail could not be read (${detail ?? cause.message}).`,
    "unknown",
    {
      cause,
    },
  );
}

/* -------------------------------------------------------------------------
 * The client
 * ---------------------------------------------------------------------- */

/** Gmail's own ceiling for `history.list` and `messages.list`. */
export const MAX_PAGE_SIZE = 500;

export function createGmailReadClient(
  options: { http?: HttpClient } = {},
): GmailReadClient {
  const http =
    options.http ??
    createHttpClient({
      timeoutMs: 20_000,
      // Reads are idempotent — see the module comment. A dropped connection
      // costs a round trip, not a duplicate email.
      retry: { attempts: 3, baseDelayMs: 500, maxDelayMs: 5_000 },
    });

  const auth = (accessToken: string): Record<string, string> => ({
    authorization: `Bearer ${accessToken}`,
  });

  return {
    async getProfile(request) {
      try {
        return await http.request({
          path: `${API_BASE}/profile`,
          headers: auth(request.accessToken),
          schema: profileSchema,
        });
      } catch (cause) {
        throw mapReadError(cause, "profile");
      }
    },

    async listHistory(request) {
      try {
        const payload = await http.request({
          path: `${API_BASE}/history`,
          query: {
            startHistoryId: request.startHistoryId,
            // Only additions matter: §5 is looking for inbound mail, and a
            // label change or a deletion cannot be a new reply.
            historyTypes: "messageAdded",
            maxResults: MAX_PAGE_SIZE,
            pageToken: request.pageToken,
          },
          headers: auth(request.accessToken),
          schema: historySchema,
        });

        // Gmail repeats a message across history records when it is touched
        // more than once. De-duplicated here so the caller fetches each id at
        // most once per page.
        const seen = new Set<string>();
        const added: GmailMessageRef[] = [];
        for (const record of payload.history ?? []) {
          for (const entry of record.messagesAdded ?? []) {
            if (seen.has(entry.message.id)) continue;
            seen.add(entry.message.id);
            added.push(entry.message);
          }
        }

        return {
          added,
          historyId: payload.historyId,
          nextPageToken: payload.nextPageToken ?? null,
        };
      } catch (cause) {
        throw mapReadError(cause, "history");
      }
    },

    async listMessages(request) {
      try {
        const payload = await http.request({
          path: `${API_BASE}/messages`,
          query: {
            q: request.query,
            maxResults: Math.min(request.maxResults ?? 100, MAX_PAGE_SIZE),
            pageToken: request.pageToken,
          },
          headers: auth(request.accessToken),
          schema: messageListSchema,
        });

        return {
          messages: (payload.messages ?? []).map((message) => ({
            id: message.id,
            threadId: message.threadId,
            // `messages.list` returns ids only; labels arrive with the fetch.
            labelIds: message.labelIds ?? [],
          })),
          nextPageToken: payload.nextPageToken ?? null,
        };
      } catch (cause) {
        throw mapReadError(cause, "list");
      }
    },

    async getMessage(request) {
      try {
        const payload = await http.request({
          path: `${API_BASE}/messages/${encodeURIComponent(request.id)}`,
          // `full` rather than `metadata`: bounce detection has to read the
          // `message/delivery-status` part, and the classifier needs the words
          // the prospect actually wrote.
          query: { format: "full" },
          headers: auth(request.accessToken),
          schema: messageSchema,
        });

        const millis = payload.internalDate ? Number(payload.internalDate) : Number.NaN;

        return {
          id: payload.id,
          threadId: payload.threadId,
          labelIds: payload.labelIds,
          snippet: payload.snippet,
          receivedAt: Number.isFinite(millis) ? new Date(millis) : null,
          payload: payload.payload ?? null,
        };
      } catch (cause) {
        throw mapReadError(cause, "message");
      }
    },
  };
}
