import type { Instrumentation } from "next";

/**
 * Where the app's unhandled server errors become alerts — `PLAN.md` §8 Phase
 * 10: "Sentry."
 *
 * `onRequestError` is Next's supported hook for this, and it is the only one
 * that sees *everything*: an exception thrown in a React Server Component, in a
 * route handler, in a Server Action, or in a nested layout. A `try/catch` at
 * each of those would be a list that is one new route out of date.
 *
 * The import is dynamic because this file is loaded by the Next runtime before
 * the app's module graph exists, and `@/env` parses at module load — a static
 * import would move an environment failure to a point where nothing can report
 * it. It also keeps the Sentry client out of the edge bundle, since the hook
 * only ever runs in the Node runtime.
 */

export const onRequestError: Instrumentation.onRequestError = async (
  error,
  request,
  context,
) => {
  // The edge runtime has no `process.stderr` and no place to post from; there
  // is nothing useful to do there, and importing the client would pull `node:crypto`
  // into a bundle that cannot have it.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { captureException } = await import("@/server/clients/sentry");
  const { REQUEST_ID_HEADER } = await import("@/server/observability/request-id");

  captureException(error, {
    level: "error",
    service: "app",
    tags: {
      // `request.path` is the route, not the URL — no query string, so no
      // signed token from an unsubscribe or pixel link ends up in an alert.
      path: request.path,
      method: request.method,
      // Which of Next's rendering phases threw. "render" and "action" fail for
      // very different reasons and grouping them together hides that.
      routerKind: context.routerKind,
      routeType: context.routeType,
      requestId: readHeader(request.headers, REQUEST_ID_HEADER),
    },
  });
};

/** Next types the header bag loosely; values can be arrays. */
function readHeader(
  headers: { [key: string]: string | string[] | undefined },
  name: string,
): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}
