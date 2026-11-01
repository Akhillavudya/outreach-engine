/**
 * Sources prospects from Apollo or Hunter into the lead database.
 *
 *   npm run leads:check
 *   npm run leads:source -- --source apollo --titles "Founder,CTO" --person-locations "India" --limit 25 --dry-run
 *   npm run leads:source -- --source apollo --titles "Founder" --employees "1,10;11,50" --reveal-emails --limit 25
 *   npm run leads:source -- --source hunter --domains acme.com,foo.io --seniority executive --limit 25
 *   npm run leads:source -- --source hunter --discover "B2B services for small businesses" \
 *       --headcount 1-10,11-50 --country IN --hiring --limit 25
 *   npm run leads:source -- --source hunter --country GB --hiring --per-company 1 --limit 22
 *   npm run leads:source:prod -- --source hunter --domains acme.com --limit 10
 *
 * ## Why a script and not a page
 *
 * Every other adapter's entry point is a screen, because a CSV upload and a
 * one-lead paste are things an operator does mid-flow. A provider search is
 * not: it spends money per run, it is the kind of query that wants to be
 * edited and re-run, and getting it wrong in a UI costs credits with nothing
 * to show. The search UI belongs in the app eventually; what belongs here
 * first is the thing that makes the adapters real, and this is 200 lines
 * against a page's several hundred.
 *
 * Nothing in this file knows how to import a lead. It parses flags, prints
 * what a run will cost, asks, and hands over to `runSourceImport` — the same
 * path a future page will call.
 *
 * ## Two protections worth knowing about
 *
 *   `--dry-run`  searches and prints, writes nothing. Search credits are still
 *                spent (the provider was asked), but no export credit is, and
 *                no lead is created. Use it to see what a query actually
 *                returns before committing to it.
 *   `--yes`      skips the confirmation. Without it, every run that would
 *                spend an export credit or write rows asks first.
 *
 * ## A warning about which database this writes to
 *
 * `npm run leads:source` writes to the *local* database; `:prod` writes to the
 * production one, and those are different workspaces holding different leads.
 * A run against prod puts real people in front of a real sending pipeline, so
 * the script prints which database and which workspace it is about to write to
 * before it writes anything.
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { createInterface } from "node:readline/promises";

import { eq } from "drizzle-orm";

import { createApolloClient, describeApolloError } from "../src/server/clients/apollo";
import { createHunterClient, describeHunterError } from "../src/server/clients/hunter";
import { db } from "../src/server/db";
import { scopedDb } from "../src/server/db/scoped";
import { users, workspaces } from "../src/server/db/schema";
import { serverEnv } from "../src/env";
import { runSourceImport } from "../src/server/leads/import/run-source";
import { selectDiscoverable } from "../src/server/leads/sources/hunter";
import { getSource, prepareSearch } from "../src/server/leads/sources/registry";
import { createVerifier } from "../src/server/leads/verification/registry";

const SLUG = process.env.SEED_WORKSPACE_SLUG?.trim();

/** Reads `--flag value`, or undefined when the flag is absent. */
function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} needs a value.`);
  }
  return value.trim();
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** `"Founder, CTO"` → `["Founder", "CTO"]`. Undefined stays undefined. */
function listOption(name: string): string[] | undefined {
  const raw = option(name);
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : undefined;
}

function numberOption(name: string, fallback: number): number {
  const raw = option(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`--${name} must be a positive whole number.`);
  }
  return value;
}

async function confirm(question: string): Promise<boolean> {
  if (flag("yes")) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return answer.trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

/** Where `DATABASE_URL` points, without printing the password. */
function databaseLabel(): string {
  try {
    const url = new URL(serverEnv().DATABASE_URL);
    return `${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

/**
 * Proves both keys work, and reports what is left to spend.
 *
 * Deliberately the cheapest possible pair of calls: Apollo's is a one-record
 * search, Hunter's `account` endpoint is free. Running this after pasting a key
 * is the difference between finding out now and finding out halfway through a
 * run that has already spent credits.
 */
async function check(): Promise<void> {
  const env = serverEnv();
  console.log(`\nDatabase:       ${databaseLabel()}`);
  console.log(`Email verifier: ${env.EMAIL_VERIFIER}\n`);

  if (!env.APOLLO_API_KEY) {
    console.log("Apollo   not configured — set APOLLO_API_KEY in .env.local");
  } else {
    try {
      const result = await createApolloClient({ apiKey: env.APOLLO_API_KEY }).ping();
      const total = result.totalEntries;
      console.log(
        `Apollo   OK — the key authenticates${
          total === null
            ? ""
            : ` and its unfiltered database holds ${total.toLocaleString()} people`
        }`,
      );
    } catch (error) {
      console.log(`Apollo   FAILED — ${describeApolloError(error)}`);
    }
  }

  if (!env.HUNTER_API_KEY) {
    console.log("Hunter   not configured — set HUNTER_API_KEY in .env.local");
  } else {
    try {
      const account = await createHunterClient({ apiKey: env.HUNTER_API_KEY }).account();
      const searches = account.requests?.searches;
      const verifications = account.requests?.verifications;
      const calls = account.calls;
      const quota = searches
        ? `searches ${searches.used ?? "?"}/${searches.available ?? "?"}, verifications ${verifications?.used ?? "?"}/${verifications?.available ?? "?"}`
        : calls
          ? `calls ${calls.used ?? "?"}/${calls.available ?? "?"}`
          : "quota not reported";
      console.log(
        `Hunter   OK — ${account.plan_name ?? "plan unknown"}, ${quota}${
          account.reset_date ? `, resets ${account.reset_date}` : ""
        }`,
      );
    } catch (error) {
      console.log(`Hunter   FAILED — ${describeHunterError(error)}`);
    }
  }

  console.log("");
}

/** Builds Apollo's parameters from the flags. */
function apolloParams(limit: number): Record<string, unknown> {
  return {
    titles: listOption("titles"),
    seniorities: listOption("seniorities"),
    personLocations: listOption("person-locations"),
    organizationLocations: listOption("company-locations"),
    domains: listOption("domains"),
    // Semicolons, because each range already contains a comma: "1,10;11,50".
    employeeRanges: option("employees")
      ?.split(";")
      .map((range) => range.trim())
      .filter((range) => range.length > 0),
    keywords: option("keywords"),
    revealEmails: flag("reveal-emails"),
    requireEmail: flag("require-email"),
    limit,
  };
}

/**
 * Builds Hunter's parameters from the flags.
 *
 * Either `--domains` (companies already known) or the discovery flags
 * (`--discover`, `--headcount`, `--country`, `--industry`, `--keywords`,
 * `--hiring`), never both — the schema enforces it and says so.
 */
function hunterParams(limit: number): Record<string, unknown> {
  const domains = listOption("domains");
  const discovering =
    option("discover") !== undefined ||
    listOption("headcount") !== undefined ||
    listOption("country") !== undefined ||
    listOption("industry") !== undefined ||
    listOption("keywords") !== undefined ||
    listOption("company-type") !== undefined ||
    listOption("exclude-type") !== undefined ||
    flag("hiring");

  return {
    ...(domains?.length ? { domains } : {}),
    ...(discovering
      ? {
          discover: {
            ...(option("discover") ? { query: option("discover") } : {}),
            ...(listOption("headcount") ? { headcount: listOption("headcount") } : {}),
            ...(listOption("country")
              ? { countries: listOption("country")!.map((c) => c.toUpperCase()) }
              : {}),
            ...(listOption("industry") ? { industries: listOption("industry") } : {}),
            ...(listOption("keywords") ? { keywords: listOption("keywords") } : {}),
            ...(listOption("company-type")
              ? { companyTypes: listOption("company-type") }
              : {}),
            ...(listOption("exclude-type")
              ? { excludeCompanyTypes: listOption("exclude-type") }
              : {}),
            ...(flag("hiring") ? { hiring: true } : {}),
            maxCompanies: numberOption("max-companies", 25),
          },
        }
      : {}),
    seniority: listOption("seniority"),
    department: listOption("department"),
    // Absent leaves the adapter's default, which is to keep everybody Hunter
    // holds at the domain — see `perCompany` in sources/hunter.ts.
    ...(option("per-company") ? { perCompany: numberOption("per-company", 1) } : {}),
    includeGeneric: flag("include-generic"),
    minConfidence: option("min-confidence") ? Number(option("min-confidence")) : 0,
    limit,
  };
}

/**
 * Prints the companies a discovery query matches, and stops.
 *
 * Separate from `--dry-run` on purpose: a dry run still calls `domain-search`
 * and so still spends credits, whereas `discover` is free. This is the mode
 * that answers "who would this even find" for nothing, which is what an
 * operator wants before committing a month's allowance of fifty.
 *
 * `emails_count` is Hunter's own count of what it holds, and it is printed
 * because it is the number that decides whether a company is worth a credit.
 */
async function listCompanies(params: Record<string, unknown>): Promise<void> {
  const discover = params.discover as Record<string, unknown> | undefined;
  if (!discover) {
    throw new Error(
      '--list-companies needs discovery flags, e.g. --discover "B2B services" --country IN',
    );
  }

  const maxCompanies = Number(discover.maxCompanies ?? 25);

  const hunter = createHunterClient({ apiKey: serverEnv().HUNTER_API_KEY! });
  /*
   * `limit` has to be set from `maxCompanies` here, exactly as `discoverDomains`
   * does it. The discovery params carry the operator's ceiling as
   * `maxCompanies`, which is this script's name for it; `discover()` reads
   * `limit` and nothing else, so handing it the params object unchanged sent no
   * limit at all and let Hunter apply its own default page size. The preview
   * then listed a different number of companies than the run it is previewing —
   * which defeats the only reason this mode exists, since the operator budgets
   * credits against the count printed below.
   */
  const companies = await hunter.discover({ ...discover, limit: maxCompanies });

  console.log("");
  console.log("Discovery is free — no credits were spent.");
  console.log("");
  if (companies.length === 0) {
    console.log("No companies matched. Try loosening a filter.");
    return;
  }

  // The same selection the real run makes, so the estimate below is the truth.
  const willSearch = selectDiscoverable(companies, {
    includeGeneric: Boolean(params.includeGeneric),
    maxCompanies,
  });
  const chosen = new Set(willSearch.map((c) => c.domain));

  console.log(`    ${"domain".padEnd(32)} ${"company".padEnd(28)} personal  generic`);
  console.log("-".repeat(82));
  /*
   * Printed in Hunter's own order, which is also the order a run consumes.
   * Re-sorting here would have made the ">" marks discontiguous for no reason
   * and hidden the fact that Hunter itself ranks by how many addresses it
   * holds — which is why the first page skews towards bodies with a large
   * published web presence rather than small founder-led companies.
   */
  for (const c of companies) {
    // A leading marker on the rows a real run would pay for.
    const mark = chosen.has(c.domain) ? "  > " : "    ";
    console.log(
      `${mark}${(c.domain ?? "?").padEnd(32)} ${(c.organization ?? "").slice(0, 28).padEnd(28)} ` +
        `${String(c.emails_count?.personal ?? 0).padStart(8)}  ${String(
          c.emails_count?.generic ?? 0,
        ).padStart(7)}`,
    );
  }

  console.log("");
  console.log(`${companies.length} companies matched.`);
  console.log(
    `A real run would search the ${willSearch.length} marked ">" — ` +
      `${willSearch.length} search credit(s), one per company.`,
  );
  console.log("Raise or lower that with --max-companies.");
}

/**
 * Searches without writing.
 *
 * Reaches into the adapter directly rather than through `runSourceImport`,
 * because the whole point is to stop before anything is persisted.
 */
async function dryRun(
  sourceId: "apollo" | "hunter",
  params: Record<string, unknown>,
  workspaceId: string,
): Promise<void> {
  const prepared = prepareSearch(sourceId, params);

  console.log("\nDry run — searching, writing nothing.\n");

  let count = 0;
  for await (const lead of prepared.run({ workspaceId })) {
    count += 1;
    const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ") || "(no name)";
    console.log(
      `${String(count).padStart(3)}. ${name.padEnd(28)} ${(lead.email ?? "— no email —").padEnd(34)} ${
        lead.title ?? ""
      }`,
    );
    console.log(
      `     ${lead.company?.name ?? "(no company)"}${
        lead.company?.domain ? ` · ${lead.company.domain}` : ""
      }${lead.company?.sizeBucket ? ` · ${lead.company.sizeBucket}` : ""}  [${lead.sourceDetail ?? ""}]`,
    );
  }

  console.log(
    `\n${count} prospect${count === 1 ? "" : "s"} found. Nothing was written.${
      count === 0 ? " Try widening the filters." : ""
    }\n`,
  );
}

async function main(): Promise<void> {
  if (flag("check")) {
    await check();
    return;
  }

  const sourceId = option("source");
  if (sourceId !== "apollo" && sourceId !== "hunter") {
    throw new Error(
      "--source must be apollo or hunter. Run with --check to test the keys instead.",
    );
  }

  const source = getSource(sourceId);
  const availability = source.availability();
  if (!availability.configured) {
    throw new Error(availability.reason ?? `${source.name} is not configured.`);
  }

  const limit = numberOption("limit", 25);
  const params = sourceId === "apollo" ? apolloParams(limit) : hunterParams(limit);

  if (sourceId === "hunter" && !params.domains && !params.discover) {
    throw new Error(
      "Hunter needs either companies or a description of them." +
        "\n" +
        "  --domains acme.com,foo.io\n" +
        '  --discover "B2B services" --headcount 1-10,11-50 --country IN --hiring' +
        "\n" +
        "Add --per-company 1 to keep one person per company, which is what" +
        "\n" +
        "makes a search credit buy one lead rather than twenty.",
    );
  }

  // --- Which workspace ------------------------------------------------------
  const all = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces);
  if (all.length === 0) throw new Error("No workspaces exist.");

  let workspace = all[0]!;
  if (SLUG) {
    const match = all.find((w) => w.slug === SLUG);
    if (!match) {
      throw new Error(
        `SEED_WORKSPACE_SLUG is "${SLUG}" but no workspace has that slug. Found: ${all
          .map((w) => w.slug)
          .join(", ")}`,
      );
    }
    workspace = match;
  }

  const [owner] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.workspaceId, workspace.id))
    .limit(1);

  if (flag("list-companies")) {
    await listCompanies(params);
    return;
  }

  if (flag("dry-run")) {
    await dryRun(sourceId, params, workspace.id);
    return;
  }

  // --- What this is about to do --------------------------------------------
  const verifierFlag = option("verify");
  if (
    verifierFlag !== undefined &&
    verifierFlag !== "none" &&
    verifierFlag !== "dns" &&
    verifierFlag !== "hunter"
  ) {
    throw new Error("--verify must be none, dns or hunter.");
  }
  const verifier =
    verifierFlag === undefined
      ? undefined
      : verifierFlag === "none"
        ? null
        : createVerifier(verifierFlag);

  const tags = listOption("tag") ?? [];

  console.log(`\nSource:     ${source.name}`);
  console.log(`Database:   ${databaseLabel()}`);
  console.log(`Workspace:  ${workspace.name} (${workspace.slug})`);
  console.log(`Owner:      ${owner?.email ?? "(none — leads will be unassigned)"}`);
  console.log(`Limit:      ${limit} prospects`);
  console.log(`Tags:       ${tags.length > 0 ? tags.join(", ") : "(none)"}`);
  console.log(
    `Verify:     ${
      verifier === null
        ? "off — every address stays unverified"
        : (verifier?.id ?? `${serverEnv().EMAIL_VERIFIER} (default)`)
    }`,
  );
  if (sourceId === "apollo" && params.revealEmails === true) {
    console.log(
      `\n  --reveal-emails is on: this spends one Apollo export credit per\n  prospect whose email is locked, up to ${limit} of them.`,
    );
  }
  if (
    verifier?.id === "hunter" ||
    (verifier === undefined && serverEnv().EMAIL_VERIFIER === "hunter")
  ) {
    console.log(
      `\n  Verification is Hunter's: this spends one verification credit per\n  address that reaches the verifier.`,
    );
  }

  if (!(await confirm("\nRun it?"))) {
    console.log("Cancelled. Nothing was searched or written.");
    return;
  }

  const data = scopedDb(workspace.id);
  const startedAt = Date.now();

  const summary = await runSourceImport(data, sourceId, params, {
    ...(verifier === undefined ? {} : { verifier }),
    ownerId: owner?.id ?? null,
    tags,
    label: `${source.name} search — ${new Date().toISOString().slice(0, 10)}`,
    onProgress: ({ processed, created }) => {
      console.log(`  … ${processed} seen, ${created} created`);
    },
  });

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `\n${summary.status === "completed" ? "Done" : "Failed"} in ${seconds}s.\n`,
  );
  console.log(`  found        ${summary.rowCount}`);
  console.log(`  created      ${summary.createdCount}`);
  console.log(`  duplicates   ${summary.duplicateCount}`);
  console.log(`  suppressed   ${summary.suppressedCount}`);
  console.log(`  rejected     ${summary.errorCount}`);
  if (summary.possibleDuplicateCount > 0) {
    console.log(`  to review    ${summary.possibleDuplicateCount} possible duplicates`);
  }
  if (summary.error) console.log(`\n  error: ${summary.error}`);
  console.log(`\n  Import ${summary.importId} — see /leads/import/${summary.importId}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
