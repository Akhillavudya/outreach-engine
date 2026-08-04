import { describe, expect, it } from "vitest";

import { HttpError, type HttpClient, type RequestOptions } from "../http";
import { GmailError } from "./gmail";
import { createGmailReadClient } from "./gmail-read";

interface Captured {
  path: string;
  query: Record<string, string | number | undefined> | undefined;
  headers: Record<string, string> | undefined;
}

function stubHttp(reply: unknown | (() => never)): {
  http: HttpClient;
  calls: Captured[];
} {
  const calls: Captured[] = [];
  const http: HttpClient = {
    async request<T>(options: RequestOptions<T>): Promise<T> {
      calls.push({ path: options.path, query: options.query, headers: options.headers });
      if (typeof reply === "function") (reply as () => never)();
      return options.schema.parse(reply);
    },
  };
  return { http, calls };
}

function httpFailure(status: number, body?: string): () => never {
  return () => {
    throw new HttpError(`failed with ${status}`, status >= 500 ? "server" : "client", {
      url: "https://gmail.googleapis.com/gmail/v1/users/me/history",
      status,
      attempts: 1,
      ...(body === undefined ? {} : { body }),
    });
  };
}

function client(reply: unknown | (() => never)) {
  const { http, calls } = stubHttp(reply);
  return { gmail: createGmailReadClient({ http }), calls };
}

const accessToken = "ya29.access";

describe("getProfile", () => {
  it("returns the address and the current history cursor", async () => {
    const { gmail } = client({
      emailAddress: "operator@agency.com",
      historyId: "998877",
      messagesTotal: 42,
    });

    await expect(gmail.getProfile({ accessToken })).resolves.toEqual({
      emailAddress: "operator@agency.com",
      historyId: "998877",
    });
  });
});

describe("listHistory", () => {
  const page = {
    history: [
      {
        id: "1",
        messagesAdded: [{ message: { id: "m1", threadId: "t1", labelIds: ["INBOX"] } }],
      },
      {
        id: "2",
        messagesAdded: [{ message: { id: "m2", threadId: "t2", labelIds: ["SENT"] } }],
      },
    ],
    historyId: "1000",
    nextPageToken: "next",
  };

  it("flattens messagesAdded across history records", async () => {
    const { gmail } = client(page);
    const result = await gmail.listHistory({ accessToken, startHistoryId: "900" });

    expect(result.added.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(result.historyId).toBe("1000");
    expect(result.nextPageToken).toBe("next");
  });

  it("de-duplicates a message Gmail reports in two history records", async () => {
    const { gmail } = client({
      history: [
        {
          id: "1",
          messagesAdded: [{ message: { id: "m1", threadId: "t1", labelIds: [] } }],
        },
        {
          id: "2",
          messagesAdded: [{ message: { id: "m1", threadId: "t1", labelIds: [] } }],
        },
      ],
      historyId: "1000",
    });

    const result = await gmail.listHistory({ accessToken, startHistoryId: "900" });
    expect(result.added).toHaveLength(1);
  });

  it("treats a quiet mailbox — no history key at all — as no changes", async () => {
    const { gmail } = client({ historyId: "900" });
    const result = await gmail.listHistory({ accessToken, startHistoryId: "900" });

    expect(result.added).toEqual([]);
    expect(result.nextPageToken).toBeNull();
  });

  it("asks only for messageAdded, and passes the cursor and page token", async () => {
    const { gmail, calls } = client(page);
    await gmail.listHistory({ accessToken, startHistoryId: "900", pageToken: "p2" });

    expect(calls[0]?.query).toMatchObject({
      startHistoryId: "900",
      historyTypes: "messageAdded",
      pageToken: "p2",
    });
    expect(calls[0]?.headers?.["authorization"]).toBe("Bearer ya29.access");
  });

  it("maps a 404 to history_expired so the caller can re-sync", async () => {
    const { gmail } = client(httpFailure(404));
    const error = await gmail
      .listHistory({ accessToken, startHistoryId: "1" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GmailError);
    expect((error as GmailError).kind).toBe("history_expired");
  });
});

describe("getMessage", () => {
  const message = {
    id: "m1",
    threadId: "t1",
    labelIds: ["INBOX", "UNREAD"],
    snippet: "Sounds good — Tuesday works",
    internalDate: "1754300000000",
    payload: {
      mimeType: "multipart/alternative",
      headers: [{ name: "From", value: "sam@acme.com" }],
      parts: [
        { mimeType: "text/plain", body: { data: "aGVsbG8", size: 5 } },
        { mimeType: "text/html", body: { data: "PHA-aGVsbG88L3A-", size: 12 } },
      ],
    },
  };

  it("requests the full format and converts internalDate to a Date", async () => {
    const { gmail, calls } = client(message);
    const result = await gmail.getMessage({ accessToken, id: "m1" });

    expect(calls[0]?.query).toMatchObject({ format: "full" });
    expect(result.receivedAt).toEqual(new Date(1754300000000));
    expect(result.payload?.parts).toHaveLength(2);
  });

  it("returns a null receivedAt rather than an Invalid Date", async () => {
    const { gmail } = client({ ...message, internalDate: "not-a-number" });
    const result = await gmail.getMessage({ accessToken, id: "m1" });

    expect(result.receivedAt).toBeNull();
  });

  it("parses a deeply nested MIME tree", async () => {
    const { gmail } = client({
      ...message,
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "multipart/alternative",
            parts: [{ mimeType: "text/plain", body: { data: "aGk" } }],
          },
        ],
      },
    });

    const result = await gmail.getMessage({ accessToken, id: "m1" });
    expect(result.payload?.parts?.[0]?.parts?.[0]?.mimeType).toBe("text/plain");
  });

  it("maps a 404 to not_found, not history_expired", async () => {
    // A message deleted between the history page and the fetch is routine. If
    // this mapped to `history_expired` it would trigger a seven-day re-sync.
    const { gmail } = client(httpFailure(404));
    const error = await gmail
      .getMessage({ accessToken, id: "gone" })
      .catch((e: unknown) => e);

    expect((error as GmailError).kind).toBe("not_found");
  });
});

describe("error mapping", () => {
  it("names the missing scope on a 403", async () => {
    const { gmail } = client(
      httpFailure(
        403,
        '{"error":{"code":403,"message":"Request had insufficient authentication scopes."}}',
      ),
    );
    const error = await gmail.getProfile({ accessToken }).catch((e: unknown) => e);

    expect((error as GmailError).kind).toBe("forbidden");
    expect((error as GmailError).message).toContain("Reconnect the mailbox");
  });

  it("marks an expired token retryable so the sync refreshes and continues", async () => {
    const { gmail } = client(httpFailure(401));
    const error = await gmail.getProfile({ accessToken }).catch((e: unknown) => e);

    expect((error as GmailError).kind).toBe("unauthorized");
    expect((error as GmailError).safeToRetry).toBe(true);
  });

  it("survives an error body that is not JSON", async () => {
    const { gmail } = client(httpFailure(502, "<html>Bad Gateway</html>"));
    await expect(gmail.getProfile({ accessToken })).rejects.toBeInstanceOf(GmailError);
  });
});

describe("listMessages", () => {
  it("returns ids for the re-sync fallback and tolerates an empty result", async () => {
    const { gmail, calls } = client({ resultSizeEstimate: 0 });
    const result = await gmail.listMessages({
      accessToken,
      query: "in:inbox newer_than:2d",
    });

    expect(result.messages).toEqual([]);
    expect(result.nextPageToken).toBeNull();
    expect(calls[0]?.query).toMatchObject({ q: "in:inbox newer_than:2d" });
  });

  it("defaults labelIds to an empty array — list returns ids only", async () => {
    const { gmail } = client({ messages: [{ id: "m1", threadId: "t1" }] });
    const result = await gmail.listMessages({ accessToken, query: "in:inbox" });

    expect(result.messages[0]).toEqual({ id: "m1", threadId: "t1", labelIds: [] });
  });
});
