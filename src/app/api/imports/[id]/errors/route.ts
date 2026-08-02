import { NextResponse } from "next/server";
import { z } from "zod";

import { getSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";
import { toCsv } from "@/server/leads/csv/parse";
import { storedErrorsSchema } from "@/server/leads/import/run";

/**
 * The downloadable error report — `PLAN.md` §8 Phase 2.
 *
 * §2 confines route handlers to "webhooks, the tracking pixel, and the
 * unsubscribe endpoint", and this is a deliberate fourth. A Server Action
 * returns a value to React; it cannot set `Content-Disposition`, and a
 * client-side blob would mean shipping every rejected row into the browser and
 * re-serialising it there. A file download needs a response, so it gets a
 * route. See `docs/DECISIONS.md` D12.
 *
 * It is authenticated and workspace-scoped like everything else: the id in the
 * URL is looked up through `scopedDb`, so an id belonging to another workspace
 * matches zero rows and 404s rather than leaking one operator's rejected
 * prospects to another.
 */

const KIND_LABELS: Record<string, string> = {
  invalid: "Not imported — invalid",
  duplicate: "Not imported — duplicate",
  suppressed: "Not imported — suppressed",
  warning: "Imported with a warning",
  possible_duplicate: "Imported — review, possible duplicate",
};

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const session = await getSession();
  if (!session?.user?.workspaceId || !session.user.id) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const { id } = await context.params;
  const parsedId = z.uuid().safeParse(id);
  if (!parsedId.success) {
    return NextResponse.json({ error: "Invalid import id." }, { status: 400 });
  }

  const data = scopedDb(session.user.workspaceId, { userId: session.user.id });
  const row = await data.imports.findById(parsedId.data);
  if (!row) {
    return NextResponse.json({ error: "Import not found." }, { status: 404 });
  }

  const stored = storedErrorsSchema.safeParse(row.errors);
  const issues = stored.success ? stored.data.issues : [];

  const table: string[][] = [
    ["line", "outcome", "name", "email", "detail"],
    ...issues.map((issue) => [
      String(issue.line),
      KIND_LABELS[issue.kind] ?? issue.kind,
      issue.name ?? "",
      issue.email ?? "",
      issue.detail,
    ]),
  ];

  if (stored.success && stored.data.truncated) {
    table.push([
      "",
      "",
      "",
      "",
      `Only the first ${issues.length} problems are listed. The counts on the import summary are complete.`,
    ]);
  }

  // The BOM is not decoration: without it Excel opens a UTF-8 CSV as the local
  // codepage and mangles every non-ASCII name in the report.
  const body = `﻿${toCsv(table)}`;
  const safeName = row.filename.replace(/[^A-Za-z0-9._-]/g, "_");

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="import-report-${safeName}.csv"`,
      // Row-level personal data. It must not sit in a shared cache.
      "Cache-Control": "no-store, private",
    },
  });
}
