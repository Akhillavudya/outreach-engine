import type { z } from "zod";

/**
 * The one place `fetch` is called — `PLAN.md` §0 rule 6: "Every external call
 * is fallible. Anything that touches the network goes through a typed client
 * with timeout, retry policy, and error mapping. No bare `fetch` in application
 * code."
 *
 * An ESLint rule bans `fetch` everywhere except `src/server/clients/**`, so
 * this file and its siblings are the whole network surface of the application.
 *
 * What "typed" means here: the response is parsed with the caller's Zod schema
 * before it is returned (§0 rule 8), so a provider that changes its payload
 * produces a named `invalid_response` failure at the boundary rather than an
 * `undefined` three call frames away.
 */

export type HttpErrorKind =
  | "timeout"
  | "network"
  | "rate_limited"
  | "server"
  | "client"
  | "invalid_response"
  | "aborted";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly kind: HttpErrorKind,
    readonly context: {
      url: string;
      status?: number;
      attempts: number;
      retryAfterMs?: number;
      /**
       * The error response body, truncated. Providers put the actionable part
       * of a failure here — Google answers a revoked mailbox grant and a
       * mistyped client secret with the same bare 400, and only the body says
       * which — so a client that maps errors needs to see it.
       */
      body?: string;
    },
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "HttpError";
  }

  /** Whether trying again later could plausibly succeed. */
  get retryable(): boolean {
    return (
      this.kind === "timeout" ||
      this.kind === "network" ||
      this.kind === "rate_limited" ||
      this.kind === "server"
    );
  }
}

export interface RetryPolicy {
  /** Total attempts including the first. `1` disables retrying. */
  attempts: number;
  /** First backoff, doubled each attempt. */
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  attempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
};

export interface HttpClientOptions {
  baseUrl?: string;
  /**
   * Sent on every request. Nominatim's usage policy *requires* an identifying
   * User-Agent, so this is not decoration — see `src/server/clients/nominatim.ts`.
   */
  headers?: Record<string, string>;
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  /**
   * Minimum gap between requests from this client. The public OSM endpoints are
   * shared infrastructure with no SLA (`docs/FREE_TIER.md`); a client that
   * bursts against them gets the whole project blocked, not throttled.
   */
  minIntervalMs?: number;
  /** Injected in tests. Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injected in tests so backoff does not make the suite slow. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * `PATCH` and `DELETE` arrived with Phase 8: Google Calendar's event API is a
 * REST resource and moving an event is a `PATCH`, not a `POST` to an action
 * endpoint. They are here rather than in a second client because §0 rule 6
 * wants one network surface, not one per verb.
 */
export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface RequestOptions<T> {
  path: string;
  method?: HttpMethod;
  query?: Record<string, string | number | undefined>;
  body?: string;
  headers?: Record<string, string>;
  /** Parsed before the value is returned. */
  schema: z.ZodType<T>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** `Retry-After` is either seconds or an HTTP date. Both appear in the wild. */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** Cap on the captured error body — enough to carry a provider error code. */
const ERROR_BODY_LIMIT = 1_000;

/**
 * Reads an error response's body for {@link HttpError.context}.
 *
 * Never throws and never rejects: this runs while an error is already being
 * constructed, and a body that cannot be read must not replace the real
 * failure with a confusing one.
 */
async function readErrorBody(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (text.length === 0) return undefined;
    return text.length > ERROR_BODY_LIMIT ? `${text.slice(0, ERROR_BODY_LIMIT)}…` : text;
  } catch {
    return undefined;
  }
}

/**
 * Full jitter (AWS's term): a random delay in `[0, backoff]` rather than the
 * backoff itself. Fixed backoff synchronises every retrying client onto the
 * same instant, which is how a recovering server gets knocked over again.
 */
function backoffMs(attempt: number, policy: RetryPolicy): number {
  const ceiling = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
  return Math.random() * ceiling;
}

export interface HttpClient {
  request<T>(options: RequestOptions<T>): Promise<T>;
}

export function createHttpClient(options: HttpClientOptions = {}): HttpClient {
  const retry: RetryPolicy = { ...DEFAULT_RETRY, ...options.retry };
  const timeoutMs = options.timeoutMs ?? 15_000;
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const minIntervalMs = options.minIntervalMs ?? 0;

  // Serialises the throttle so concurrent callers queue rather than all read
  // the same `lastRequestAt` and fire together.
  let gate: Promise<void> = Promise.resolve();
  let lastRequestAt = 0;

  async function throttle(): Promise<void> {
    if (minIntervalMs <= 0) return;
    const previous = gate;
    let release = (): void => {};
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const wait = lastRequestAt + minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    release();
  }

  function buildUrl(path: string, query?: RequestOptions<unknown>["query"]): string {
    const url = new URL(path, options.baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /**
   * The URL as it is safe to print.
   *
   * Every error here carries its URL so an operator can see what was called,
   * and a provider that authenticates with a query parameter — Hunter does,
   * `clients/hunter.ts` explains why — puts the key in that URL. A failed
   * request would then write the live credential into the terminal, the
   * `imports.errors` column and any log drain, all of which outlive the
   * request and none of which are the right place for a secret. The key is
   * replaced rather than dropped so the URL still shows that it was sent.
   */
  function safeUrl(raw: string): string {
    try {
      const url = new URL(raw);
      for (const key of [...url.searchParams.keys()]) {
        if (/^(api_?key|key|token|access_token|secret|password)$/i.test(key)) {
          url.searchParams.set(key, "REDACTED");
        }
      }
      return url.toString();
    } catch {
      return raw;
    }
  }

  return {
    async request<T>(request: RequestOptions<T>): Promise<T> {
      const requestUrl = buildUrl(request.path, request.query);
      // Everything below reports `url`; only `doFetch` gets the real one.
      const url = safeUrl(requestUrl);
      const deadline = request.timeoutMs ?? timeoutMs;
      let lastError: HttpError | undefined;

      for (let attempt = 1; attempt <= retry.attempts; attempt += 1) {
        if (request.signal?.aborted) {
          throw new HttpError("Request cancelled.", "aborted", {
            url,
            attempts: attempt,
          });
        }

        await throttle();

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("timeout")), deadline);
        const forward = () => controller.abort(request.signal?.reason);
        request.signal?.addEventListener("abort", forward, { once: true });

        try {
          const response = await doFetch(requestUrl, {
            method: request.method ?? "GET",
            headers: { ...options.headers, ...request.headers },
            body: request.body,
            signal: controller.signal,
          });

          if (!response.ok) {
            const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
            const kind: HttpErrorKind =
              response.status === 429
                ? "rate_limited"
                : response.status >= 500
                  ? "server"
                  : "client";

            lastError = new HttpError(
              `${request.method ?? "GET"} ${url} failed with ${response.status}.`,
              kind,
              {
                url,
                status: response.status,
                attempts: attempt,
                retryAfterMs,
                body: await readErrorBody(response),
              },
            );

            // A 4xx that is not 429 will fail identically next time.
            if (kind === "client") throw lastError;
            if (attempt < retry.attempts) {
              await sleep(retryAfterMs ?? backoffMs(attempt, retry));
              continue;
            }
            throw lastError;
          }

          // A successful response with no body is normal, not a failure: a
          // `DELETE` answers 204, and Google's calendar delete answers 204 with
          // zero bytes. Calling `.json()` on that throws a SyntaxError which the
          // outer catch would misread as a network fault and retry.
          const text = await response.text();
          let payload: unknown;
          if (text.trim().length === 0) {
            payload = undefined;
          } else {
            try {
              payload = JSON.parse(text);
            } catch (cause) {
              throw new HttpError(
                `${url} returned a body that is not JSON.`,
                "invalid_response",
                {
                  url,
                  status: response.status,
                  attempts: attempt,
                  body: text.slice(0, ERROR_BODY_LIMIT),
                },
                { cause },
              );
            }
          }

          const parsed = request.schema.safeParse(payload);
          if (!parsed.success) {
            // Not retryable: the provider answered, the answer was the wrong
            // shape, and asking again gets the same wrong shape.
            throw new HttpError(
              `${url} returned an unexpected payload: ${parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
                .join("; ")}`,
              "invalid_response",
              { url, status: response.status, attempts: attempt },
              { cause: parsed.error },
            );
          }

          return parsed.data;
        } catch (cause) {
          if (cause instanceof HttpError) throw cause;

          if (request.signal?.aborted) {
            throw new HttpError("Request cancelled.", "aborted", {
              url,
              attempts: attempt,
            });
          }

          const timedOut = controller.signal.aborted;
          lastError = new HttpError(
            timedOut
              ? `${url} did not respond within ${deadline}ms.`
              : `${url} could not be reached.`,
            timedOut ? "timeout" : "network",
            { url, attempts: attempt },
            { cause },
          );

          if (attempt < retry.attempts) {
            await sleep(backoffMs(attempt, retry));
            continue;
          }
          throw lastError;
        } finally {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", forward);
        }
      }

      /* c8 ignore next 3 -- the loop always returns or throws; this satisfies
         the compiler's control-flow analysis rather than describing a state. */
      throw (
        lastError ?? new HttpError("Request failed.", "network", { url, attempts: 0 })
      );
    },
  };
}
