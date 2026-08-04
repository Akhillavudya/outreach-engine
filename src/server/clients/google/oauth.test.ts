import { describe, expect, it, vi } from "vitest";

import { HttpError, type HttpClient, type RequestOptions } from "../http";
import { createGoogleOAuthClient, GoogleAuthError, MAILBOX_SCOPES } from "./oauth";

/**
 * The client is exercised through an injected {@link HttpClient}: these tests
 * cover the request shape and the error mapping — the two places a mistake
 * costs the operator their mailbox connection — with no network and no OAuth
 * client id.
 */

interface Captured {
  path: string;
  method: string | undefined;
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
      calls.push({
        path: options.path,
        method: options.method,
        body: options.body,
        headers: options.headers,
      });
      if (typeof reply === "function") (reply as () => never)();
      return options.schema.parse(reply);
    },
  };
  return { http, calls };
}

function failing(status: number, body?: string): () => never {
  return () => {
    throw new HttpError(`failed with ${status}`, status >= 500 ? "server" : "client", {
      url: "https://oauth2.googleapis.com/token",
      status,
      attempts: 1,
      ...(body === undefined ? {} : { body }),
    });
  };
}

const config = {
  clientId: "client-id.apps.googleusercontent.com",
  clientSecret: "secret",
  redirectUri: "https://app.example.com/api/mailboxes/google/callback",
};

function client(reply: unknown | (() => never)) {
  const { http, calls } = stubHttp(reply);
  return { oauth: createGoogleOAuthClient({ ...config, http }), calls };
}

const tokenReply = {
  access_token: "ya29.access",
  refresh_token: "1//refresh",
  expires_in: 3599,
  scope: MAILBOX_SCOPES.join(" "),
  token_type: "Bearer",
};

describe("consentUrl", () => {
  const { oauth } = client(tokenReply);

  it("asks for offline access so a refresh token is issued", () => {
    const url = new URL(oauth.consentUrl({ state: "abc" }));
    expect(url.searchParams.get("access_type")).toBe("offline");
    // Without prompt=consent, a *reconnect* silently returns no refresh token
    // and the mailbox dies an hour later.
    expect(url.searchParams.get("prompt")).toBe("consent");
  });

  it("requests exactly the two Gmail scopes the app exercises", () => {
    const scopes = new URL(oauth.consentUrl({ state: "abc" })).searchParams
      .get("scope")
      ?.split(" ");

    expect(scopes).toContain("https://www.googleapis.com/auth/gmail.send");
    // Phase 7's `mailbox.sync`. Read-only, not `modify`: nothing in this system
    // labels, archives or deletes anything in the operator's mailbox.
    expect(scopes).toContain("https://www.googleapis.com/auth/gmail.readonly");
    expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.modify");
    // The calendar grant is Phase 8's. Asking now for a scope nothing uses is
    // how a consent screen scares an operator off.
    expect(scopes).not.toContain("https://www.googleapis.com/auth/calendar");
  });

  it("carries the state and keeps earlier grants", () => {
    const url = new URL(oauth.consentUrl({ state: "csrf-value" }));
    expect(url.searchParams.get("state")).toBe("csrf-value");
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
    expect(url.searchParams.get("redirect_uri")).toBe(config.redirectUri);
  });

  it("passes a login hint when the address is already known", () => {
    const url = new URL(oauth.consentUrl({ state: "s", loginHint: "ops@example.com" }));
    expect(url.searchParams.get("login_hint")).toBe("ops@example.com");
  });

  it("omits the login hint when there is none", () => {
    const url = new URL(oauth.consentUrl({ state: "s" }));
    expect(url.searchParams.has("login_hint")).toBe(false);
  });
});

describe("exchangeCode", () => {
  it("posts the code as form data and maps the reply", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T10:00:00Z"));

    const { oauth, calls } = client(tokenReply);
    const tokens = await oauth.exchangeCode("4/auth-code");

    const body = new URLSearchParams(calls[0]?.body ?? "");
    expect(calls[0]?.method).toBe("POST");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("4/auth-code");
    expect(body.get("redirect_uri")).toBe(config.redirectUri);

    expect(tokens.accessToken).toBe("ya29.access");
    expect(tokens.refreshToken).toBe("1//refresh");
    // expires_in is relative to Google's reply, so it must become an instant.
    expect(tokens.expiresAt.toISOString()).toBe("2026-08-03T10:59:59.000Z");

    vi.useRealTimers();
  });
});

describe("refresh", () => {
  it("returns null for the refresh token when Google does not reissue one", async () => {
    // Google omits it on refresh. A caller that wrote this straight back would
    // erase the only credential that keeps the mailbox alive.
    const { oauth } = client({ access_token: "ya29.new", expires_in: 3599, scope: "" });
    const tokens = await oauth.refresh("1//refresh");

    expect(tokens.accessToken).toBe("ya29.new");
    expect(tokens.refreshToken).toBeNull();
  });

  it("maps invalid_grant to a revoked grant the operator must reconnect", async () => {
    const { oauth } = client(failing(400, '{"error":"invalid_grant"}'));

    await expect(oauth.refresh("1//dead")).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof GoogleAuthError &&
        error.kind === "revoked" &&
        error.needsReconnect,
    );
  });

  it("maps invalid_client to a configuration problem, not a revocation", async () => {
    // The two arrive as the same bare 400 and need opposite fixes: one is
    // "reconnect the mailbox", the other is "your env is wrong".
    const { oauth } = client(failing(401, '{"error":"invalid_client"}'));
    const error = await oauth.refresh("1//refresh").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GoogleAuthError);
    expect((error as GoogleAuthError).kind).toBe("misconfigured");
    expect((error as GoogleAuthError).needsReconnect).toBe(false);
  });

  it("treats a 5xx as transient", async () => {
    const { oauth } = client(failing(503));
    await expect(oauth.refresh("1//refresh")).rejects.toMatchObject({
      kind: "transient",
    });
  });

  it("reports a malformed token response rather than returning a broken token", async () => {
    const { oauth } = client({ access_token: "", expires_in: -1 });
    await expect(oauth.refresh("1//refresh")).rejects.toBeInstanceOf(Error);
  });
});

describe("identity", () => {
  it("lowercases the address it learns", async () => {
    const { oauth, calls } = client({ email: "Ops@Example.COM", email_verified: true });
    const identity = await oauth.identity("ya29.access");

    expect(identity).toEqual({ email: "ops@example.com", emailVerified: true });
    expect(calls[0]?.headers?.["authorization"]).toBe("Bearer ya29.access");
  });

  it("treats a 401 as a token that must be refreshed", async () => {
    const { oauth } = client(failing(401));
    await expect(oauth.identity("ya29.expired")).rejects.toMatchObject({
      kind: "revoked",
    });
  });
});

describe("revoke", () => {
  it("never throws, because disconnecting must not depend on Google", async () => {
    const { oauth } = client(failing(500));
    await expect(oauth.revoke("1//refresh")).resolves.toBeUndefined();
  });

  it("posts the token", async () => {
    const { oauth, calls } = client({});
    await oauth.revoke("1//refresh");

    expect(new URLSearchParams(calls[0]?.body ?? "").get("token")).toBe("1//refresh");
  });
});
