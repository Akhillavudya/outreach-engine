"use server";

import { after } from "next/server";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";
import { errorFields } from "@/server/observability/log";
import { requestLogger } from "@/server/observability/request-context";

import { decodeCsv, describeEncoding } from "../csv/decode";
import { autoMapColumns, columnMappingSchema } from "../csv/mapping";
import { CSV_LIMITS, CsvParseError, parseCsv } from "../csv/parse";
import { previewImport } from "./preview";
import { importSettingsSchema, runImport } from "./run";
import type { ImportPreview } from "./preview";

/**
 * Server Actions for the CSV import flow — `PLAN.md` §2: "typed Server Actions
 * for mutations from the UI; REST route handlers under `/api/` only for
 * webhooks, the tracking pixel, and the unsubscribe endpoint."
 *
 * Every action re-derives the workspace from the session rather than accepting
 * one from the client. §0 rule 9's guarantee is only as strong as its weakest
 * entry point, and an action that took a `workspaceId` parameter would be that
 * weakness — an id is trivially forgeable in a request body.
 *
 * The four steps map onto the flow §8 Phase 2 describes: **upload → column
 * mapping UI → validation preview → confirm → background import with progress**.
 */

/** Every action returns this shape so the client never has to catch. */
export type ActionResult<T> =
  { ok: true; data: T } | { ok: false; error: string; field?: string };

function failure(error: string, field?: string): ActionResult<never> {
  return field === undefined ? { ok: false, error } : { ok: false, error, field };
}

async function workspace() {
  const session = await requireSession();
  return {
    session,
    data: scopedDb(session.workspaceId, { userId: session.userId }),
  };
}

export interface UploadResult {
  importId: string;
  filename: string;
  headers: string[];
  /** Auto-detected; the operator confirms or corrects it on the next screen. */
  mapping: string[];
  delimiter: string;
  rowCount: number;
  /** First few records, unmapped, so the mapping UI can show real values. */
  sampleCells: string[][];
  truncated: boolean;
  /**
   * Set when the file was not plain UTF-8, so the mapping screen can say what
   * it was read as. A guessed encoding that guessed wrong shows up as mangled
   * names in the sample rows, and the operator can only connect the two if they
   * are told a guess was made.
   */
  encodingNote: string | null;
}

const SAMPLE_ROWS = 5;

/**
 * Step 1 — accept the file, detect its shape, propose a mapping.
 *
 * The file is stored on the `imports` row rather than returned to the client
 * and posted back on confirm. A 10 MB round trip through a form field is slow
 * and would let the confirmed content differ from the previewed content, which
 * is precisely the substitution the preview screen exists to rule out.
 */
export async function uploadCsvAction(
  formData: FormData,
): Promise<ActionResult<UploadResult>> {
  const { data } = await workspace();

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return failure("Choose a CSV file to import.", "file");
  }
  if (file.size > CSV_LIMITS.maxBytes) {
    return failure(
      `That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. The limit is ${CSV_LIMITS.maxBytes / 1024 / 1024} MB — split it and import in parts.`,
      "file",
    );
  }

  // Bytes, not `file.text()`: that decodes as UTF-8 unconditionally and
  // silently corrupts the UTF-16 files Excel for Windows produces. See
  // `csv/decode.ts` for why the failure is worse than an outright rejection.
  const decoded = decodeCsv(await file.arrayBuffer());
  const text = decoded.text;

  let parsed;
  try {
    parsed = parseCsv(text);
  } catch (error) {
    if (error instanceof CsvParseError) return failure(error.message, "file");
    throw error;
  }

  const mapping = autoMapColumns(parsed.headers);

  const row = await data.imports.insert(
    {
      filename: file.name,
      rowCount: parsed.records.length,
      rawCsv: text,
      status: "pending",
      mapping: {
        columns: mapping,
        headers: parsed.headers,
        delimiter: parsed.delimiter,
        verifyEmails: true,
        tags: [],
      },
    },
    "import.upload",
  );

  return {
    ok: true,
    data: {
      importId: row.id,
      filename: file.name,
      headers: [...parsed.headers],
      mapping,
      delimiter: parsed.delimiter,
      rowCount: parsed.records.length,
      sampleCells: parsed.records
        .slice(0, SAMPLE_ROWS)
        .map((record) => [...record.cells]),
      truncated: parsed.truncated,
      encodingNote: describeEncoding(decoded),
    },
  };
}

const previewInputSchema = z.object({
  importId: z.uuid(),
  mapping: columnMappingSchema,
  verifyEmails: z.boolean(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20),
});

/**
 * Step 2 — validate the whole file against the database under this mapping.
 *
 * Saves the mapping first, so the preview the operator is looking at and the
 * settings a confirm would run under cannot drift apart.
 */
export async function previewImportAction(
  input: z.infer<typeof previewInputSchema>,
): Promise<ActionResult<ImportPreview>> {
  const parsedInput = previewInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return failure(parsedInput.error.issues[0]?.message ?? "Invalid request.");
  }

  const { data } = await workspace();
  const row = await data.imports.findById(parsedInput.data.importId);
  if (!row) return failure("That import no longer exists.");
  if (!row.rawCsv) {
    return failure("That file has already been imported. Upload it again to re-run.");
  }

  const previous = importSettingsSchema.safeParse(row.mapping);
  const settings = {
    columns: parsedInput.data.mapping,
    headers: previous.success ? previous.data.headers : [],
    ...(previous.success && previous.data.delimiter
      ? { delimiter: previous.data.delimiter }
      : {}),
    verifyEmails: parsedInput.data.verifyEmails,
    tags: parsedInput.data.tags,
  };

  await data.imports.update(row.id, { mapping: settings }, "import.map");

  const preview = await previewImport(data, {
    csv: row.rawCsv,
    filename: row.filename,
    mapping: parsedInput.data.mapping,
    ...(settings.delimiter ? { delimiter: settings.delimiter } : {}),
  });

  return { ok: true, data: preview };
}

/**
 * Step 3 — start the run and return immediately.
 *
 * `after()` keeps the work alive past the response, which is what makes the
 * import "background" without a queue.
 *
 * TODO(phase-5): move this to a `lead.import` pg-boss job. §2 is explicit that
 * job execution does not belong in request handlers, and the worker does not
 * exist until Phase 5 — `after()` is honest about its limits in the meantime: a
 * deploy mid-import kills the run, and the `imports` row is then left in
 * `processing` rather than lying about having finished. The seam is this one
 * function; nothing else changes when the queue arrives.
 */
export async function confirmImportAction(
  importId: string,
): Promise<ActionResult<{ importId: string }>> {
  const parsedId = z.uuid().safeParse(importId);
  if (!parsedId.success) return failure("Invalid import id.");

  const { session, data } = await workspace();
  const row = await data.imports.findById(parsedId.data);
  if (!row) return failure("That import no longer exists.");
  if (row.status !== "pending") {
    return failure(`This import is already ${row.status}.`);
  }
  if (!row.rawCsv) return failure("The uploaded file is no longer available.");

  const settings = importSettingsSchema.safeParse(row.mapping);
  if (!settings.success) {
    return failure("Set the column mapping before importing.");
  }

  // Resolved here rather than inside `after`, which runs once the response has
  // been sent and is not guaranteed to still see the request's headers. The
  // import runs in the background but stays greppable by the request that
  // started it, which is the only way an operator's "it failed" is traceable.
  const log = (await requestLogger({ workspaceId: session.workspaceId })).child({
    job: "import.run",
  });

  after(async () => {
    // A fresh handle: the request's scope is not guaranteed to outlive the
    // response, and the run must stay attributed to the operator who confirmed.
    const background = scopedDb(session.workspaceId, { userId: session.userId });
    try {
      await runImport(background, parsedId.data, { ownerId: session.userId });
    } catch (error) {
      // runImport already recorded `failed` for anything it could attribute.
      // Reaching here means it could not even start.
      log.error("import run failed", {
        importId: parsedId.data,
        cause: error,
        ...errorFields(error),
      });
    }
  });

  return { ok: true, data: { importId: parsedId.data } };
}

export interface ImportProgress {
  importId: string;
  filename: string;
  status: "pending" | "processing" | "completed" | "failed";
  rowCount: number;
  processedCount: number;
  createdCount: number;
  duplicateCount: number;
  suppressedCount: number;
  errorCount: number;
  errorReportUrl: string | null;
}

/** Step 4 — polled by the progress screen while `status` is not terminal. */
export async function getImportProgressAction(
  importId: string,
): Promise<ActionResult<ImportProgress>> {
  const parsedId = z.uuid().safeParse(importId);
  if (!parsedId.success) return failure("Invalid import id.");

  const { data } = await workspace();
  const row = await data.imports.findById(parsedId.data);
  if (!row) return failure("That import no longer exists.");

  return {
    ok: true,
    data: {
      importId: row.id,
      filename: row.filename,
      status: row.status,
      rowCount: row.rowCount,
      processedCount: row.processedCount,
      createdCount: row.createdCount,
      duplicateCount: row.duplicateCount,
      suppressedCount: row.suppressedCount,
      errorCount: row.errorCount,
      errorReportUrl: row.errorReportUrl,
    },
  };
}
