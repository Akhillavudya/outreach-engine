/**
 * Asks an arbitrary URL whether it is still there.
 *
 * A typed client, per §0 rule 6, and an unusual one — every other client in this
 * directory talks to a single known API with a schema and a retry policy. This
 * one talks to *whatever a business put in their Instagram bio*, which changes
 * what a well-behaved client looks like:
 *
 *  - **It never throws.** Everywhere else a failed request is an error to map.
 *    Here the failure *is* the answer: a domain that no longer resolves is the
 *    single most valuable thing this application can learn about a prospect, so
 *    it is returned as data. A client that threw would throw on exactly the rows
 *    worth finding.
 *  - **It never retries.** A retry answers "was that a blip?", and this question
 *    is asked again on a schedule anyway. Retrying would triple the traffic to
 *    hosts that are, by hypothesis, down.
 *  - **It reads a bounded prefix of the body and cancels the rest.** The host is
 *    untrusted and may serve a gigabyte.
 *
 * The judgement about what the result *means* is not here — it is in
 * `src/server/instagram/website.ts`, which is pure and unit-tested. This file
 * only reports what happened on the wire.
 */

/**
 * How long a host gets to answer.
 *
 * Eight seconds is well past the point where a live site has responded and well
 * short of where the operator notices the job is still going. A host that needs
 * longer is, for this purpose, indistinguishable from one that is down — the
 * prospect's own customers would have given up too.
 */
export const PROBE_TIMEOUT_MS = 8_000;

/** How much of the body to read before deciding. */
export const BODY_SAMPLE_BYTES = 16_384;

/**
 * Sent as the User-Agent.
 *
 * Honest about what it is, with a contact link, because the alternative —
 * impersonating a browser — is how a well-behaved probe becomes something a site
 * owner cannot identify or block. A prospect's server has every right to refuse
 * this, and the classifier treats being refused as a sign of life rather than as
 * evidence against the business.
 */
const USER_AGENT =
  "Mozilla/5.0 (compatible; OutreachBot/1.0; +https://byfrontage.com/bot) website-availability-check";

/**
 * What the probe saw.
 *
 * `statusCode: null` with `transportError` set means the request never completed
 * — DNS, TLS, refusal or timeout. That distinction is the whole reason this is
 * an object rather than a number.
 */
export interface ProbeOutcome {
  statusCode: number | null;
  /** The URL the request ended on, after redirects. */
  finalUrl: string | null;
  /** The first {@link BODY_SAMPLE_BYTES} of the response, lowercased. */
  bodySample: string | null;
  /** Set when the request could not complete at all. */
  transportError: string | null;
}

/**
 * Makes the request.
 *
 * `GET` rather than `HEAD`, reluctantly. `HEAD` is the polite choice and is what
 * this started as, but parked pages are indistinguishable from live ones by
 * status line alone — a registrar placeholder is a cheerful `200 OK` — and a
 * meaningful "parked" verdict needs to see some body. The read is capped and the
 * stream is cancelled after it, so this downloads a fraction of a page rather
 * than a page.
 */
export async function probeUrl(
  url: string,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: combined,
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        "accept-language": "en",
      },
    });

    return {
      statusCode: response.status,
      finalUrl: response.url || url,
      bodySample: await readSample(response),
      transportError: null,
    };
  } catch (cause) {
    return {
      statusCode: null,
      finalUrl: null,
      bodySample: null,
      transportError: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

/**
 * Reads the first {@link BODY_SAMPLE_BYTES} and abandons the rest.
 *
 * The cancel is the point. Without it a probe against a host serving a large
 * file would hold the connection and the memory for as long as the transfer
 * took, on a machine that is also the operator's laptop.
 */
async function readSample(response: Response): Promise<string | null> {
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;

  try {
    while (read < BODY_SAMPLE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        read += value.byteLength;
      }
    }
  } catch {
    // A body that fails mid-read still had a status line, which is most of
    // what the classification needs.
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  if (chunks.length === 0) return null;

  const merged = new Uint8Array(read);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8", { fatal: false })
    .decode(merged.subarray(0, BODY_SAMPLE_BYTES))
    .toLowerCase();
}
