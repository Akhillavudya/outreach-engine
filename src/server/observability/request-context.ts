import "server-only";

import { headers } from "next/headers";

import { createLogger, type Logger } from "./log";
import { REQUEST_ID_HEADER } from "./request-id";

/**
 * Reading the request id back inside a request.
 *
 * Split from `./request-id.ts` because that module is imported by
 * `src/middleware.ts`, which runs on the edge runtime — `server-only` and
 * `next/headers` cannot travel there. The constant is shared; these two
 * functions are not.
 */

/**
 * The current request's id, or `null` outside a request.
 *
 * `headers()` throws when there is no request — during a static render, or in a
 * script that imports a server module. That is not an error worth propagating
 * to a caller who only wanted to tag a log line, so it degrades to `null`.
 */
export async function requestId(): Promise<string | null> {
  try {
    return (await headers()).get(REQUEST_ID_HEADER);
  } catch {
    return null;
  }
}

/**
 * A logger whose every line carries the current request id.
 *
 * Prefer this to the bare `logger` anywhere inside a request. The bare one is
 * correct for module-level and startup lines, which belong to no request.
 */
export async function requestLogger(
  fields: Record<string, unknown> = {},
): Promise<Logger> {
  const id = await requestId();
  return createLogger("app").child({ ...(id ? { requestId: id } : {}), ...fields });
}
