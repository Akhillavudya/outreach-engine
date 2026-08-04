import {
  GmailError,
  type GmailMessage,
  type GmailReadClient,
} from "@/server/clients/google";
import type { GmailPart } from "@/server/clients/google";

/**
 * A Gmail mailbox that answers like the real one, driven by messages a test
 * pushes into it.
 *
 * The only thing Phase 7's integration tests fake. Everything else —
 * the unique index that makes a re-processed history page idempotent, the
 * suppression insert, the enrolment stop, the timeline union — runs against a
 * real Postgres, because those are the parts whose behaviour cannot be reasoned
 * about from the code alone. §2 forbids a mocked database for the same reason.
 */

export interface FakeMessageInput {
  id: string;
  threadId: string;
  from: string;
  to?: string;
  subject?: string;
  body?: string;
  /** Extra RFC 5322 headers — how out-of-office and DSN cases are expressed. */
  headers?: { name: string; value: string }[];
  labelIds?: string[];
  receivedAt?: Date;
  /** The `message/delivery-status` part's text, for a bounce. */
  deliveryStatus?: string;
}

export interface FakeGmailRead extends GmailReadClient {
  /** Adds a message and reports it in the next history page. */
  deliver(input: FakeMessageInput): void;
  /** Forces the next `listHistory` to fail as an expired cursor. */
  expireHistory(): void;
  /** Everything currently in the mailbox, for a search to return. */
  readonly calls: { history: number; get: number; list: number; profile: number };
  historyId: string;
}

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

function buildPayload(input: FakeMessageInput): GmailPart {
  const headers = [
    { name: "From", value: input.from },
    { name: "To", value: input.to ?? "operator@agency.test" },
    ...(input.subject ? [{ name: "Subject", value: input.subject }] : []),
    ...(input.headers ?? []),
  ];

  const text: GmailPart = {
    mimeType: "text/plain",
    body: { data: b64(input.body ?? "") },
  };

  if (!input.deliveryStatus) {
    return { mimeType: "multipart/alternative", headers, parts: [text] };
  }

  return {
    mimeType: "multipart/report",
    headers: [
      ...headers,
      {
        name: "Content-Type",
        value: 'multipart/report; report-type=delivery-status; boundary="b"',
      },
    ],
    parts: [
      text,
      { mimeType: "message/delivery-status", body: { data: b64(input.deliveryStatus) } },
    ],
  };
}

export function fakeGmailRead(startHistoryId = "1000"): FakeGmailRead {
  const stored = new Map<string, GmailMessage>();
  // Ids reported by the *next* history call, then cleared — which is what makes
  // a second sync pass see nothing new, exactly as Gmail behaves.
  let pendingHistory: string[] = [];
  let expired = false;
  let historyId = startHistoryId;

  const calls = { history: 0, get: 0, list: 0, profile: 0 };

  const client: FakeGmailRead = {
    calls,
    get historyId() {
      return historyId;
    },

    deliver(input) {
      const message: GmailMessage = {
        id: input.id,
        threadId: input.threadId,
        labelIds: input.labelIds ?? ["INBOX"],
        snippet: (input.body ?? "").slice(0, 100),
        receivedAt: input.receivedAt ?? new Date("2026-08-04T09:00:00Z"),
        payload: buildPayload(input),
      };
      stored.set(input.id, message);
      pendingHistory.push(input.id);
      historyId = String(Number(historyId) + 1);
    },

    expireHistory() {
      expired = true;
    },

    async getProfile() {
      calls.profile += 1;
      return { emailAddress: "operator@agency.test", historyId };
    },

    async listHistory() {
      calls.history += 1;
      if (expired) {
        expired = false;
        throw new GmailError("cursor too old", "history_expired");
      }

      const added = pendingHistory
        .map((id) => stored.get(id))
        .filter((message): message is GmailMessage => message !== undefined)
        .map((message) => ({
          id: message.id,
          threadId: message.threadId,
          labelIds: message.labelIds,
        }));

      pendingHistory = [];
      return { added, historyId, nextPageToken: null };
    },

    async listMessages() {
      calls.list += 1;
      // A search returns everything in the mailbox, newest last — the fallback
      // path has no cursor to narrow by.
      pendingHistory = [];
      return {
        messages: [...stored.values()].map((message) => ({
          id: message.id,
          threadId: message.threadId,
          labelIds: [],
        })),
        nextPageToken: null,
      };
    },

    async getMessage({ id }) {
      calls.get += 1;
      const message = stored.get(id);
      if (!message) throw new GmailError("gone", "not_found");
      return message;
    },
  };

  return client;
}
