import { redirect } from "next/navigation";

import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getSession } from "@/server/auth";
import { isPriced, pricingFor } from "@/server/clients/llm";
import {
  costByDay,
  costByModel,
  costTotals,
  promptQuality,
} from "@/server/db/queries/generations";

export const metadata = { title: "AI usage" };

/**
 * §8 Phase 4's "cost tracking dashboard".
 *
 * **Tokens lead, dollars follow.** On the free tier every `costUsd` is
 * `0.000000` (`docs/FREE_TIER.md`), so a dashboard built around money would
 * look broken on the exact configuration this project ships with. Tokens are
 * the number that moves while the operator is pre-revenue, and they are also
 * the number that predicts the bill if they later switch to a paid key.
 */
export default async function CostsPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const workspaceId = session.user.workspaceId;
  const [totals, byDay, byModel, quality] = await Promise.all([
    costTotals(workspaceId),
    costByDay(workspaceId),
    costByModel(workspaceId),
    promptQuality(workspaceId),
  ]);

  const unpriced = byModel.filter((row) => !isPriced(row.model));

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-6 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">AI usage</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Every generation is counted here, including the ones that failed — a failed call
          still spent its tokens.
        </p>
      </header>

      <section aria-label="Totals" className="grid gap-3 sm:grid-cols-4">
        <Stat label="Generations" value={totals.generations.toLocaleString()} />
        <Stat label="Input tokens" value={totals.inputTokens.toLocaleString()} />
        <Stat label="Output tokens" value={totals.outputTokens.toLocaleString()} />
        <Stat
          label="Spend (USD)"
          value={`$${Number(totals.costUsd).toFixed(4)}`}
          hint={
            Number(totals.costUsd) === 0 && totals.generations > 0
              ? "free tier — no billing account"
              : undefined
          }
        />
      </section>

      {unpriced.length > 0 ? (
        <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
          ▲ {unpriced.map((row) => row.model).join(", ")}{" "}
          {unpriced.length === 1 ? "has" : "have"} no published rate in this build, so{" "}
          {unpriced.length === 1 ? "its" : "their"} spend is counted as zero rather than
          guessed. Token counts above are still exact.
        </p>
      ) : null}

      <section aria-label="By model" className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">By model</h2>
        {byModel.length === 0 ? (
          <EmptyRow />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Generations</TableHead>
                <TableHead className="text-right">In</TableHead>
                <TableHead className="text-right">Out</TableHead>
                <TableHead className="text-right">USD</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {byModel.map((row) => (
                <TableRow key={row.model}>
                  <TableCell className="font-mono text-xs">
                    {row.model}
                    {pricingFor(row.model)?.note ? (
                      <Badge variant="outline" className="ml-2 font-mono text-[10px]">
                        free
                      </Badge>
                    ) : null}
                  </TableCell>
                  <Num>{row.generations}</Num>
                  <Num>{row.inputTokens}</Num>
                  <Num>{row.outputTokens}</Num>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    ${Number(row.costUsd).toFixed(4)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      <section aria-label="Prompt quality" className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">Prompt versions</h2>
        <p className="max-w-prose text-xs text-muted-foreground">
          Rising edit distance is the signal that a prompt needs a new version. The
          average counts only drafts that were actually edited — including untouched ones
          would flatter a prompt precisely as it started failing.
        </p>
        {quality.length === 0 ? (
          <EmptyRow />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Prompt</TableHead>
                <TableHead className="text-right">Version</TableHead>
                <TableHead className="text-right">Generations</TableHead>
                <TableHead className="text-right">Approved</TableHead>
                <TableHead className="text-right">Edited</TableHead>
                <TableHead className="text-right">Avg edit</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {quality.map((row) => (
                <TableRow key={row.promptId}>
                  <TableCell className="font-mono text-xs">
                    {row.name}
                    {row.active ? (
                      <Badge variant="secondary" className="ml-2 font-mono text-[10px]">
                        active
                      </Badge>
                    ) : null}
                  </TableCell>
                  <Num>{row.version}</Num>
                  <Num>{row.generations}</Num>
                  <Num>{row.accepted}</Num>
                  <Num>{row.edited}</Num>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {row.avgEditDistance === null
                      ? "—"
                      : Math.round(Number(row.avgEditDistance))}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      <section aria-label="By day" className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">Last 30 days</h2>
        {byDay.length === 0 ? (
          <EmptyRow />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Day</TableHead>
                <TableHead className="text-right">Generations</TableHead>
                <TableHead className="text-right">In</TableHead>
                <TableHead className="text-right">Out</TableHead>
                <TableHead className="text-right">USD</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {byDay.map((row) => (
                <TableRow key={row.day}>
                  <TableCell className="font-mono text-xs tabular-nums">
                    {row.day}
                  </TableCell>
                  <Num>{row.generations}</Num>
                  <Num>{row.inputTokens}</Num>
                  <Num>{row.outputTokens}</Num>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    ${Number(row.costUsd).toFixed(4)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>
    </main>
  );
}

function Stat({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}): React.JSX.Element {
  return (
    <div className="rounded-lg border border-border px-3 py-2">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="font-mono text-xl tabular-nums">{value}</p>
      {hint ? (
        <p className="font-mono text-[11px] text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

/** §7: numbers must align in columns. */
function Num({ children }: { children: number }): React.JSX.Element {
  return (
    <TableCell className="text-right font-mono text-xs tabular-nums">
      {children.toLocaleString()}
    </TableCell>
  );
}

function EmptyRow(): React.JSX.Element {
  return (
    <p className="rounded-lg border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
      Nothing generated yet.
    </p>
  );
}
