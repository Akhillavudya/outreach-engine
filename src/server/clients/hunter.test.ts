import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createHunterClient } from "./hunter";
import { createHttpClient, HttpError, type HttpClient } from "./http";

/**
 * Two behaviours that only show up against a real plan, so they are pinned
 * here rather than discovered again by a failed import: the per-plan `limit`
 * ceiling, and keeping the API key out of anything that gets logged.
 */

const PAGINATION_400 = JSON.stringify({
  errors: [
    {
      id: "pagination_error",
      code: 400,
      details:
        "The search results are limited to 10 email addresses on your current plan.",
    },
  ],
});

function paginationError(): HttpError {
  return new HttpError("GET domain-search failed with 400.", "client", {
    url: "https://api.hunter.io/v2/domain-search",
    status: 400,
    attempts: 1,
    body: PAGINATION_400,
  });
}

describe("hunterClient.domainSearch limit", () => {
  it("never asks for more than every plan allows, so nothing is billed twice", async () => {
    // The rejected call is itself billed: twelve domains asking 100, being
    // refused and retrying at 10 cost 24 credits of a 50/month allowance.
    const asked: number[] = [];
    const http: HttpClient = {
      request: vi.fn(async (options: { query?: Record<string, unknown> }) => {
        asked.push(Number(options.query?.limit));
        return { data: { domain: "acme.dev", emails: [] } };
      }) as unknown as HttpClient["request"],
    };

    await createHunterClient({ apiKey: "k", http }).domainSearch({
      domain: "acme.dev",
      limit: 100,
    });

    expect(asked).toEqual([10]);
  });

  it("retries at the ceiling the plan allows when asked for more", async () => {
    const asked: number[] = [];
    const http: HttpClient = {
      request: vi.fn(async (options: { query?: Record<string, unknown> }) => {
        const limit = Number(options.query?.limit);
        asked.push(limit);
        if (limit > 10) throw paginationError();
        return { data: { domain: "acme.dev", emails: [] } };
      }) as unknown as HttpClient["request"],
    };

    const client = createHunterClient({ apiKey: "k", http, maxPerCall: 100 });
    await client.domainSearch({ domain: "acme.dev", limit: 100 });

    expect(asked).toEqual([100, 10]);
  });

  it("remembers the ceiling instead of failing once per domain", async () => {
    const asked: number[] = [];
    const http: HttpClient = {
      request: vi.fn(async (options: { query?: Record<string, unknown> }) => {
        const limit = Number(options.query?.limit);
        asked.push(limit);
        if (limit > 10) throw paginationError();
        return { data: { domain: "acme.dev", emails: [] } };
      }) as unknown as HttpClient["request"],
    };

    const client = createHunterClient({ apiKey: "k", http, maxPerCall: 100 });
    await client.domainSearch({ domain: "one.dev", limit: 100 });
    await client.domainSearch({ domain: "two.dev", limit: 100 });

    // One rejection total, not one per domain — the second call starts at 10.
    expect(asked).toEqual([100, 10, 10]);
  });

  it("does not swallow a 400 that is about something else", async () => {
    const http: HttpClient = {
      request: vi.fn(async () => {
        throw new HttpError("bad request", "client", {
          url: "https://api.hunter.io/v2/domain-search",
          status: 400,
          attempts: 1,
          body: JSON.stringify({ errors: [{ id: "wrong_params", code: 400 }] }),
        });
      }) as unknown as HttpClient["request"],
    };

    await expect(
      createHunterClient({ apiKey: "k", http }).domainSearch({ domain: "acme.dev" }),
    ).rejects.toThrow(/bad request/);
  });
});

describe("http error urls", () => {
  it("never carries the api key into an error", async () => {
    // Hunter authenticates with a query parameter, so a failed request would
    // otherwise write the live key into the terminal and `imports.errors`.
    const http = createHttpClient({
      baseUrl: "https://api.hunter.io/v2/",
      retry: { attempts: 1 },
      fetchImpl: (async () =>
        new Response("nope", { status: 500 })) as unknown as typeof fetch,
    });

    const error = await http
      .request({
        path: "domain-search",
        schema: z.unknown(),
        query: { api_key: "SUPER-SECRET", domain: "a.dev" },
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpError);
    const serialised = `${(error as HttpError).message} ${JSON.stringify((error as HttpError).context)}`;
    expect(serialised).not.toContain("SUPER-SECRET");
    expect(serialised).toContain("REDACTED");
    expect(serialised).toContain("domain=a.dev");
  });
});
