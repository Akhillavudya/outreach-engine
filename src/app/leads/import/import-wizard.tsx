"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  LEAD_FIELDS,
  LEAD_FIELD_LABELS,
  type ColumnMapping,
  type LeadField,
} from "@/server/leads/csv/mapping";
import {
  confirmImportAction,
  previewImportAction,
  uploadCsvAction,
  type UploadResult,
} from "@/server/leads/import/actions";
import type { ImportPreview, RowVerdict } from "@/server/leads/import/preview";

/**
 * The import wizard — `PLAN.md` §8 Phase 2: "upload → column mapping UI →
 * validation preview showing new / duplicate / invalid counts → confirm".
 *
 * Three steps, one screen, no navigation between them. The operator does this
 * on Monday morning with a file they just exported (§10), and a wizard that
 * loses their mapping to a back button is a wizard they will stop using.
 *
 * §7's rules are load-bearing here rather than decorative:
 *  - every verdict carries a glyph as well as a colour, so the counts are
 *    readable without colour vision;
 *  - emails and numbers are tabular mono, because this is a table-heavy screen;
 *  - the empty state is an instruction, not an illustration.
 */

type Step = "upload" | "map" | "preview";

/** §7: "never colour alone, always colour plus a glyph or label." */
const VERDICT_STYLE: Record<
  RowVerdict,
  { glyph: string; label: string; className: string }
> = {
  new: { glyph: "+", label: "New", className: "text-positive" },
  duplicate: { glyph: "=", label: "Duplicate", className: "text-muted-foreground" },
  possible_duplicate: {
    glyph: "?",
    label: "Possible duplicate",
    className: "text-warning",
  },
  suppressed: { glyph: "⦸", label: "Suppressed", className: "text-warning" },
  invalid: { glyph: "×", label: "Invalid", className: "text-destructive" },
};

function Count({
  value,
  label,
  hint,
  tone,
}: {
  value: number;
  label: string;
  hint: string;
  tone: string;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-0.5 border-l border-border pl-3">
      <span className={`font-mono text-2xl tabular-nums ${tone}`}>{value}</span>
      <span className="text-xs font-medium">{label}</span>
      <span className="text-xs text-muted-foreground">{hint}</span>
    </div>
  );
}

export function ImportWizard(): React.JSX.Element {
  const router = useRouter();
  const fileInputId = useId();
  const tagsInputId = useId();
  const verifyInputId = useId();

  const [step, setStep] = useState<Step>("upload");
  const [error, setError] = useState<string | null>(null);
  const [upload, setUpload] = useState<UploadResult | null>(null);
  const [mapping, setMapping] = useState<ColumnMapping>([]);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [verifyEmails, setVerifyEmails] = useState(true);
  const [tagsText, setTagsText] = useState("");
  const [pending, startTransition] = useTransition();

  const tags = tagsText
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);

  function onUpload(formData: FormData): void {
    setError(null);
    startTransition(async () => {
      const result = await uploadCsvAction(formData);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setUpload(result.data);
      setMapping(result.data.mapping as ColumnMapping);
      setPreview(null);
      setStep("map");
    });
  }

  function onPreview(): void {
    if (!upload) return;
    setError(null);
    startTransition(async () => {
      const result = await previewImportAction({
        importId: upload.importId,
        mapping,
        verifyEmails,
        tags,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setPreview(result.data);
      setStep("preview");
    });
  }

  function onConfirm(): void {
    if (!upload) return;
    setError(null);
    startTransition(async () => {
      const result = await confirmImportAction(upload.importId);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.push(`/leads/import/${result.data.importId}`);
    });
  }

  return (
    <div className="flex flex-col gap-8">
      {error ? (
        <Alert variant="destructive">
          <AlertTitle>That didn&rsquo;t work</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {/* ---------------------------------------------------------- step 1 */}
      <section aria-labelledby="step-upload" className="flex flex-col gap-3">
        <h2 id="step-upload" className="text-sm font-medium tracking-tight">
          <span className="mr-2 font-mono text-xs text-muted-foreground">01</span>
          Choose a file
        </h2>

        {step === "upload" ? (
          <form action={onUpload} className="flex flex-col gap-3">
            <Label htmlFor={fileInputId} className="sr-only">
              CSV file
            </Label>
            <Input
              id={fileInputId}
              name="file"
              type="file"
              accept=".csv,text/csv,text/plain"
              required
              className="max-w-md"
            />
            <p className="max-w-prose text-xs text-muted-foreground">
              Any spreadsheet export works — commas, semicolons or tabs. Nothing is
              imported until you have seen the validation summary.
            </p>
            <Button type="submit" disabled={pending} className="w-fit">
              {pending ? "Reading…" : "Read file"}
            </Button>
          </form>
        ) : upload ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="font-mono">{upload.filename}</span>
            <Badge variant="outline">
              <span className="font-mono tabular-nums">{upload.rowCount}</span>&nbsp;rows
            </Badge>
            <Badge variant="outline">
              <span className="font-mono tabular-nums">{upload.headers.length}</span>
              &nbsp;columns
            </Badge>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setStep("upload");
                setUpload(null);
                setPreview(null);
              }}
            >
              Choose a different file
            </Button>
          </div>
        ) : null}

        {upload?.truncated ? (
          <Alert variant="warning">
            <AlertTitle>Only part of this file was read</AlertTitle>
            <AlertDescription>
              The file is longer than the 100,000-row limit. Split it and import the
              remainder separately.
            </AlertDescription>
          </Alert>
        ) : null}

        {upload?.encodingNote ? (
          <Alert variant="warning">
            <AlertTitle>This file was not saved as UTF-8</AlertTitle>
            <AlertDescription>{upload.encodingNote}</AlertDescription>
          </Alert>
        ) : null}
      </section>

      {/* ---------------------------------------------------------- step 2 */}
      {upload ? (
        <>
          <Separator />
          <section aria-labelledby="step-map" className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 id="step-map" className="text-sm font-medium tracking-tight">
                <span className="mr-2 font-mono text-xs text-muted-foreground">02</span>
                Match the columns
              </h2>
              <p className="max-w-prose text-xs text-muted-foreground">
                We guessed from the header names. Check them — a wrong guess here is
                hundreds of leads with a phone number in the job-title field.
              </p>
            </div>

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-56">Column in your file</TableHead>
                    <TableHead className="w-56">Import as</TableHead>
                    <TableHead>First values</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {upload.headers.map((header, index) => {
                    const selectId = `map-${index}`;
                    const samples = upload.sampleCells
                      .map((row) => row[index])
                      .filter((value): value is string => Boolean(value?.trim()))
                      .slice(0, 3);

                    return (
                      <TableRow key={`${header}-${index}`}>
                        <TableCell className="font-mono text-xs">
                          {header || (
                            <span className="text-muted-foreground">
                              (column {index + 1}, no header)
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          <label htmlFor={selectId} className="sr-only">
                            Import column {header || index + 1} as
                          </label>
                          {/*
                           * A native select rather than a custom listbox: 18
                           * options across up to 128 rows, and the operator is
                           * driving this from the keyboard. Type-ahead comes
                           * free and there is nothing to trap focus.
                           */}
                          <select
                            id={selectId}
                            value={mapping[index] ?? "ignore"}
                            onChange={(event) => {
                              const next = [...mapping];
                              next[index] = event.target.value as LeadField;
                              setMapping(next);
                              setPreview(null);
                            }}
                            className="h-8 w-full rounded-md border border-border bg-transparent px-2 text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                          >
                            {LEAD_FIELDS.map((field) => (
                              <option key={field} value={field}>
                                {LEAD_FIELD_LABELS[field]}
                              </option>
                            ))}
                          </select>
                        </TableCell>
                        <TableCell className="max-w-md truncate font-mono text-xs text-muted-foreground">
                          {samples.length > 0 ? samples.join("  ·  ") : "—"}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            <fieldset className="flex flex-col gap-3">
              <legend className="sr-only">Import options</legend>

              <div className="flex items-start gap-2">
                <input
                  id={verifyInputId}
                  type="checkbox"
                  checked={verifyEmails}
                  onChange={(event) => setVerifyEmails(event.target.checked)}
                  className="mt-0.5 size-4 accent-primary"
                />
                <div className="flex flex-col">
                  <Label htmlFor={verifyInputId}>
                    Check that addresses can receive mail
                  </Label>
                  <span className="text-xs text-muted-foreground">
                    Looks up each domain&rsquo;s MX record. Catches dead domains before
                    they bounce; slower on files with many distinct companies.
                  </span>
                </div>
              </div>

              <div className="flex max-w-md flex-col gap-1.5">
                <Label htmlFor={tagsInputId}>Tag every lead from this file</Label>
                <Input
                  id={tagsInputId}
                  value={tagsText}
                  onChange={(event) => setTagsText(event.target.value)}
                  placeholder="e.g. q3-list, bengaluru"
                />
                <span className="text-xs text-muted-foreground">
                  Comma-separated. Tags that don&rsquo;t exist yet are created.
                </span>
              </div>
            </fieldset>

            <Button
              type="button"
              onClick={onPreview}
              disabled={pending}
              className="w-fit"
            >
              {pending && step === "map" ? "Checking…" : "Check the file"}
            </Button>
          </section>
        </>
      ) : null}

      {/* ---------------------------------------------------------- step 3 */}
      {preview && upload ? (
        <>
          <Separator />
          <section aria-labelledby="step-preview" className="flex flex-col gap-4">
            <h2 id="step-preview" className="text-sm font-medium tracking-tight">
              <span className="mr-2 font-mono text-xs text-muted-foreground">03</span>
              What will happen
            </h2>

            {preview.mappingProblems.map((problem) => (
              <Alert key={problem} variant="warning">
                <AlertDescription>{problem}</AlertDescription>
              </Alert>
            ))}

            <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
              <Count
                value={preview.counts.new}
                label="New leads"
                hint="will be created"
                tone="text-positive"
              />
              <Count
                value={preview.counts.duplicate}
                label="Duplicates"
                hint="already in this workspace"
                tone="text-muted-foreground"
              />
              <Count
                value={preview.counts.possibleDuplicate}
                label="Possible duplicates"
                hint="same name and company"
                tone="text-warning"
              />
              <Count
                value={preview.counts.suppressed}
                label="Suppressed"
                hint="unsubscribed or bounced"
                tone="text-warning"
              />
              <Count
                value={preview.counts.invalid}
                label="Invalid"
                hint="cannot be imported"
                tone={
                  preview.counts.invalid > 0
                    ? "text-destructive"
                    : "text-muted-foreground"
                }
              />
            </div>

            {preview.counts.possibleDuplicate > 0 ? (
              <p className="max-w-prose text-xs text-muted-foreground">
                Possible duplicates share a name and company with an existing lead but no
                email or LinkedIn URL in common. They <strong>will</strong> be imported —
                two people with the same name at one company is unusual but real, and that
                is your call rather than ours.
              </p>
            ) : null}

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-16">Line</TableHead>
                    <TableHead className="w-44">Outcome</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Email</TableHead>
                    <TableHead>Company</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.sample.map((row) => {
                    const style = VERDICT_STYLE[row.verdict];
                    return (
                      <TableRow key={row.line}>
                        <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                          {row.line}
                        </TableCell>
                        <TableCell className={`text-xs ${style.className}`}>
                          <span aria-hidden="true">{style.glyph}</span> {style.label}
                        </TableCell>
                        <TableCell className="text-sm">
                          {row.summary.name ?? "—"}
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          {row.summary.email ?? "—"}
                        </TableCell>
                        <TableCell className="text-sm">
                          {row.summary.company ?? "—"}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            {preview.counts.total > preview.sample.length ? (
              <p className="text-xs text-muted-foreground">
                Showing the first{" "}
                <span className="font-mono tabular-nums">{preview.sample.length}</span> of{" "}
                <span className="font-mono tabular-nums">{preview.counts.total}</span>{" "}
                rows. The counts above cover the whole file.
              </p>
            ) : null}

            {preview.invalidSample.length > 0 ? (
              <details className="rounded-md border border-border p-3">
                <summary className="cursor-pointer text-sm font-medium">
                  <span className="text-destructive" aria-hidden="true">
                    ×
                  </span>{" "}
                  {preview.counts.invalid} row
                  {preview.counts.invalid === 1 ? "" : "s"} cannot be imported
                </summary>
                <ul className="mt-3 flex flex-col gap-2">
                  {preview.invalidSample.map((row) => (
                    <li key={row.line} className="text-xs">
                      <span className="font-mono text-muted-foreground tabular-nums">
                        line {row.line}
                      </span>{" "}
                      {row.issues.map((issue) => issue.message).join(" ")}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}

            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                onClick={onConfirm}
                disabled={pending || preview.counts.new === 0}
              >
                {pending && step === "preview"
                  ? "Starting…"
                  : `Import ${preview.counts.new} lead${preview.counts.new === 1 ? "" : "s"}`}
              </Button>
              {preview.counts.new === 0 ? (
                <span className="text-xs text-muted-foreground">
                  Nothing here is new. Adjust the mapping, or import a different file.
                </span>
              ) : null}
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
