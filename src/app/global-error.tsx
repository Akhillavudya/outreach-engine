"use client";

import { useEffect } from "react";

/**
 * The last resort — a crash in the root layout itself, which no other boundary
 * can catch. It replaces the whole document, so it renders its own `<html>` and
 * `<body>` and cannot rely on anything from `layout.tsx`, including the fonts
 * and the theme class. Hence the inline styles: at this point the stylesheet
 * may be exactly what failed.
 *
 * §7's rule still applies here, and applies hardest: "Errors say what happened
 * and what to do." The digest is on screen because it is the one thing that
 * connects what the operator is looking at to the line in the logs, and asking
 * someone to read it out of a console they cannot open is not a plan.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}): React.JSX.Element {
  useEffect(() => {
    // `onRequestError` in `src/instrumentation.ts` covers the server. This is
    // the client half, and it has no import of the Sentry client on purpose —
    // that module is server-side (it reads `serverEnv()` and posts a DSN that
    // must not reach the browser). The console is where a browser crash is
    // read from, and the digest below is how it is matched to the server line.
    console.error("[global-error]", error.digest ?? "", error.message);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#0b0d10",
          color: "#e6e8ea",
          fontFamily: "ui-sans-serif, system-ui, sans-serif",
          padding: "1.5rem",
        }}
      >
        <main style={{ maxWidth: "34rem" }}>
          <h1 style={{ fontSize: "1.125rem", fontWeight: 600, margin: "0 0 0.75rem" }}>
            OutreachEngine failed to start this page
          </h1>
          <p style={{ margin: "0 0 1rem", lineHeight: 1.6, color: "#a5abb3" }}>
            Nothing was sent and nothing was lost — the worker keeps running independently
            of this screen. Try again, and if it keeps happening, check{" "}
            <code>/api/health</code> and the runbook.
          </p>
          {error.digest ? (
            <p
              style={{
                margin: "0 0 1.5rem",
                fontFamily: "ui-monospace, monospace",
                fontSize: "0.8125rem",
                color: "#a5abb3",
              }}
            >
              Error reference: {error.digest}
            </p>
          ) : null}
          <button
            type="button"
            onClick={reset}
            style={{
              font: "inherit",
              fontSize: "0.875rem",
              padding: "0.5rem 0.875rem",
              borderRadius: "0.5rem",
              border: "1px solid #2a2f36",
              background: "#151920",
              color: "#e6e8ea",
              cursor: "pointer",
              // §7 and the global accessibility rules: 44px tap target.
              minHeight: "44px",
              minWidth: "44px",
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
