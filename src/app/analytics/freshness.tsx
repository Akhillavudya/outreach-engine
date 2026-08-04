"use client";

import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { refreshAnalyticsAction } from "@/server/analytics/actions";
import type { RollupFreshness } from "@/server/db/queries/analytics";

/**
 * How old the numbers are, and the button that fixes it — `DECISIONS.md` D44.
 *
 * Every figure above this line comes from a materialised view that a cron
 * rebuilds every fifteen minutes. That is a deliberate trade — one source for
 * every number, so nothing on the page can contradict anything else — and the
 * price is that the page can be a few minutes behind. The price has to be
 * visible: an operator who has just marked a reply positive and does not see it
 * counted needs to know why, or they will conclude the classification did not
 * save.
 *
 * §7: "Errors say what happened and what to do." So does staleness.
 */
export function Freshness({
  freshness,
}: {
  freshness: RollupFreshness;
}): React.JSX.Element {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  const refresh = (): void => {
    startTransition(async () => {
      const result = await refreshAnalyticsAction();
      setMessage(result.ok ? result.message : result.error);
    });
  };

  return (
    <footer className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border pt-3 text-xs text-muted-foreground">
      <span>
        {freshness.refreshedAt === null ? (
          "These numbers have never been rolled up."
        ) : (
          <>
            Counted as of{" "}
            <time
              dateTime={freshness.refreshedAt.toISOString()}
              className="font-mono text-foreground tabular-nums"
            >
              {freshness.refreshedAt.toLocaleString()}
            </time>
            {freshness.rowCount > 0 ? (
              <> · {freshness.rowCount.toLocaleString()} messages measured</>
            ) : null}
          </>
        )}
      </span>

      <Button variant="outline" size="sm" onClick={refresh} disabled={pending}>
        {pending ? "Refreshing…" : "Refresh now"}
      </Button>

      {/* Polite rather than assertive: this is a confirmation, not an
          interruption, and a screen reader user mid-table should not be cut
          off by it. */}
      <span role="status" aria-live="polite">
        {message}
      </span>
    </footer>
  );
}
