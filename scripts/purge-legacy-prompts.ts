/**
 * Deletes prompt versions written for the **retired website-selling business**.
 *
 * ## Why deletion, when prompts are supposed to be immutable
 *
 * The immutability rule exists to protect the audit trail: a row in
 * `aiGenerations` points at the prompt version whose exact words produced it,
 * and rewriting that version would make the log lie. That reasoning applies to
 * history worth keeping.
 *
 * These rows are not that. They are the prompt for a business that no longer
 * exists — they open "on behalf of Akhil, an independent web developer (brand:
 * Frontage)" and sign off `Akhil / Frontage / byfrontage.com`. The outreach is
 * now a person asking founders for work, from a domain deliberately stripped of
 * that brand. A stale version sitting in the table is one mis-click in the
 * playground away from being promoted back into production.
 *
 * `aiGenerations.promptId` is `onDelete: "set null"`, so deleting a prompt
 * never deletes a generation — it only clears the pointer. The generation row,
 * its cost, its output and its accept/edit feedback all survive.
 *
 * ## Safety
 *
 * - **Dry run by default.** Pass `--write` to apply.
 * - **Every deleted row is written to a JSON backup first**, next to the
 *   script's output, so a mistake is recoverable by hand.
 * - **Refuses to leave a prompt this codebase reads without an active
 *   version.** `personalise.ts`, `classify.ts` and the meeting brief have no
 *   fallback, so a managed name with nothing active is a hard runtime failure
 *   (`PromptError: No active version of the "…" prompt`). Promote the new
 *   version first — `npm run db:promote-prompts -- --write`.
 * - Names this codebase does **not** read (`instagram.dm`, which moved to its
 *   own application in `de7096d`) are only removed with `--purge-unmanaged`,
 *   because the row may belong to a database another app shares.
 *
 *   npm run db:purge-legacy-prompts
 *   npm run db:purge-legacy-prompts -- --write --purge-unmanaged
 *   npm run db:purge-legacy-prompts:prod -- --write
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { eq, inArray } from "drizzle-orm";

import { db } from "../src/server/db";
import { aiPrompts } from "../src/server/db/schema";

const WRITE = process.argv.includes("--write");
const PURGE_UNMANAGED = process.argv.includes("--purge-unmanaged");

/**
 * Phrases that only ever appeared in the website-selling prompts.
 *
 * Deliberately narrow. "website" alone would match a legitimate future prompt
 * that happens to mention one; these are the brand and the sales pitch itself.
 * The same list guards the seed text in `tests/unit/seed-prompt.test.ts`.
 */
const LEGACY_MARKERS = [
  "independent web developer",
  "brand: Frontage",
  "byfrontage.com",
  "lose customers to competitors",
  "mobile-friendly websites",
] as const;

/** Prompt names this codebase loads at runtime and cannot start without. */
const MANAGED = ["outreach.first_touch", "reply.classify", "meeting.brief"] as const;

function isLegacy(text: string): string[] {
  return LEGACY_MARKERS.filter((m) => text.includes(m));
}

async function main(): Promise<void> {
  const all = await db
    .select({
      id: aiPrompts.id,
      workspaceId: aiPrompts.workspaceId,
      name: aiPrompts.name,
      version: aiPrompts.version,
      active: aiPrompts.active,
      systemPrompt: aiPrompts.systemPrompt,
      userTemplate: aiPrompts.userTemplate,
      variables: aiPrompts.variables,
    })
    .from(aiPrompts);

  const flagged = all
    .map((row) => ({ row, markers: isLegacy(row.systemPrompt) }))
    .filter((entry) => entry.markers.length > 0);

  if (flagged.length === 0) {
    console.log("purge-legacy-prompts: nothing matches the legacy markers — already clean.");
    return;
  }

  const lines = [`purge-legacy-prompts: mode ${WRITE ? "WRITE" : "dry run — pass --write to apply"}`];
  const doomed: typeof flagged = [];
  const problems: string[] = [];

  for (const entry of flagged) {
    const { row, markers } = entry;
    const managed = (MANAGED as readonly string[]).includes(row.name);
    const label = `${row.name} v${row.version}${row.active ? " (ACTIVE)" : ""}`;

    if (managed && row.active) {
      problems.push(
        `${label} is the active version of a prompt this app loads at runtime. ` +
          `Deleting it would break sending outright. Run ` +
          `\`npm run db:promote-prompts -- --write\` first, then re-run this.`,
      );
      continue;
    }

    if (!managed && !PURGE_UNMANAGED) {
      lines.push(
        `purge-legacy-prompts:   ${label} — SKIPPED, nothing in this repo reads "${row.name}". ` +
          `Pass --purge-unmanaged to remove it.`,
      );
      continue;
    }

    doomed.push(entry);
    lines.push(`purge-legacy-prompts:   ${label} — will delete [${markers.join(", ")}]`);
  }

  if (problems.length > 0) {
    throw new Error(`Refusing to purge:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }

  if (doomed.length === 0) {
    console.log([...lines, "purge-legacy-prompts: nothing to delete."].join("\n"));
    return;
  }

  if (!WRITE) {
    console.log([...lines, `purge-legacy-prompts: ${doomed.length} row(s) would be deleted.`].join("\n"));
    return;
  }

  // Backup before the delete, not after: if the write fails halfway the file is
  // still the record of what was there.
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, "..", ".backups");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `legacy-prompts-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(doomed.map((d) => d.row), null, 2), "utf8");
  lines.push(`purge-legacy-prompts: backup written to ${file}`);

  const ids = doomed.map((d) => d.row.id);
  const deleted = await db
    .delete(aiPrompts)
    .where(inArray(aiPrompts.id, ids))
    .returning({ name: aiPrompts.name, version: aiPrompts.version });

  lines.push(`purge-legacy-prompts: deleted ${deleted.length} row(s).`);

  // Say what the runtime will now find, which is the question that matters.
  for (const name of MANAGED) {
    const active = await db
      .select({ version: aiPrompts.version })
      .from(aiPrompts)
      .where(eq(aiPrompts.name, name));
    const live = active.length;
    lines.push(`purge-legacy-prompts:   ${name} — ${live} version(s) remain`);
  }

  console.log(lines.join("\n"));
}

// Not top-level `await`: tsx transforms these scripts to CJS, which rejects it.
main()
  .then(async () => {
    const { sql: connection } = await import("../src/server/db");
    await connection.end({ timeout: 5 });
  })
  .catch((error: unknown) => {
    console.error("purge-legacy-prompts failed:", error);
    process.exitCode = 1;
  });
