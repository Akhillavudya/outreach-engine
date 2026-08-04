import { describe, expect, it } from "vitest";

import { HttpError, type HttpClient, type RequestOptions } from "../http";
import { createGmailClient, GmailError } from "./gmail";

interface Captured {
  body: string | undefined;
  headers: Record<string, string> | undefined;
}

function stubHttp(reply: unknown | (() => never)): {
  http: HttpClient;
  calls: Captured[];
} {
  const calls: Captured[] = [];
  const http: HttpClient = {
    async request<T>(options: RequestOptions<T>): Promise<T> {
      calls.push({ body: options.body, headers: options.headers });
      if (typeof reply === "function") (reply as () => never)();
      return options.schema.parse(reply);
    },
  };
  return { http, calls };
}

function httpFailure(status: number, body?: string): () => never {
  return () => {
    throw new HttpError(`failed with ${status}`, status >= 500 ? "server" : "client", {
      url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      status,
      attempts: 1,
      ...(body === undefined ? {} : { body }),
    });
  };
}

function timeout(): () => never {
  return () => {
    throw new HttpError("did not respond within 45000ms.", "timeout", {
      url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      attempts: 1,
    });
  };
}

function client(reply: unknown | (() => never)) {
  const { http, calls } = stubHttp(reply);
  return { gmail: createGmailClient({ http }), calls };
}

const request = { accessToken: "ya29.access", raw: "UmVjZWl2ZWQ6..." };

describe("send", () => {
  it("returns the provider ids Gmail assigned", async () => {
    const { gmail } = client({ id: "1908a", threadId: "1908t" });
    await expect(gmail.send(request)).resolves.toEqual({
      messageId: "1908a",
      threadId: "1908t",
    });
  });

  it("sends the raw message with a bearer token", async () => {
    const { gmail, calls } = client({ id: "a", threadId: "t" });
    await gmail.send(request);

    expect(calls[0]?.headers?.["authorization"]).toBe("Bearer ya29.access");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ raw: "UmVjZWl2ZWQ6..." });
  });

  it("threads a follow-up when a thread id is given", async () => {
    const { gmail, calls } = client({ id: "a", threadId: "t" });
    await gmail.send({ ...request, threadId: "1908t" });

    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({ threadId: "1908t" });
  });

  it("omits threadId entirely rather than sending null", async () => {
    const { gmail, calls } = client({ id: "a", threadId: "t" });
    await gmail.send({ ...request, threadId: undefined });

    expect(Object.keys(JSON.parse(calls[0]?.body ?? "{}"))).toEqual(["raw"]);
  });
});

describe("error mapping", () => {
  it("marks an expired access token as safe to retry", async () => {
    const { gmail } = client(httpFailure(401));
    const error = await gmail.send(request).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GmailError);
    expect((error as GmailError).kind).toBe("unauthorized");
    // The request never reached the send stage, so a retry cannot duplicate.
    expect((error as GmailError).safeToRetry).toBe(true);
  });

  it("surfaces Gmail's own message on a 403", async () => {
    const { gmail } = client(
      httpFailure(
        403,
        '{"error":{"code":403,"message":"Daily user sending quota exceeded."}}',
      ),
    );
    const error = await gmail.send(request).catch((e: unknown) => e);

    expect((error as GmailError).kind).toBe("forbidden");
    expect((error as GmailError).message).toContain("Daily user sending quota exceeded.");
  });

  it("marks a 429 as retryable", async () => {
    const { gmail } = client(httpFailure(429));
    await expect(gmail.send(request)).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GmailError && e.kind === "rate_limited" && e.safeToRetry,
    );
  });

  it("marks a definite rejection as rejected, not unknown", async () => {
    const { gmail } = client(
      httpFailure(400, '{"error":{"code":400,"message":"Invalid to header"}}'),
    );
    const error = await gmail.send(request).catch((e: unknown) => e);

    expect((error as GmailError).kind).toBe("rejected");
    expect((error as GmailError).message).toContain("Invalid to header");
  });

  it("refuses to call a timeout safe to retry", async () => {
    // The whole reason this client does not retry: Gmail may have accepted the
    // message before the connection died, and a retry would send the same cold
    // email twice.
    const { gmail } = client(timeout());
    const error = await gmail.send(request).catch((e: unknown) => e);

    expect((error as GmailError).kind).toBe("unknown");
    expect((error as GmailError).safeToRetry).toBe(false);
    expect((error as GmailError).message).toContain("Sent folder");
  });

  it("treats a 5xx as ambiguous rather than retryable", async () => {
    const { gmail } = client(httpFailure(503));
    await expect(gmail.send(request)).rejects.toSatisfy(
      (e: unknown) => e instanceof GmailError && e.kind === "unknown" && !e.safeToRetry,
    );
  });

  it("survives an error body that is not JSON", async () => {
    const { gmail } = client(httpFailure(502, "<html>Bad Gateway</html>"));
    await expect(gmail.send(request)).rejects.toBeInstanceOf(GmailError);
  });
});
