/**
 * Finds Instagram business accounts through a search engine, and stores them.
 *
 *   npm run scrape:instagram -- --category "cleaning services" --place "California"
 *   npm run scrape:instagram -- -c dentists -p "Austin, TX" --pages 5
 *   npm run scrape:instagram -- -c salons -p "Miami" --style site --engine google
 *
 * The default engine is DuckDuckGo, and that is a measured choice rather than a
 * preference — Google hard-blocks automated browsers at the IP layer from most
 * networks, and DuckDuckGo returns strictly better data anyway. The reasoning,
 * with what was tried, is in `src/server/instagram/search.ts`.
 *
 * **This is one of two ways to run the same search.** The other is the "Find
 * prospects" form on `/instagram`, which enqueues `instagram.scrape` for the
 * worker. Both call {@link runScrape}, so there is one implementation of the
 * browser work and one place a layout change has to be fixed.
 *
 * Which to use is a question of what is running. The form needs the worker up;
 * this script needs nothing but the database, which makes it the right tool for
 * a first run, for a machine where the worker is stopped, and for watching the
 * browser work — it opens a visible window unless `--headless` is passed, and
 * the job never does.
 *
 * Neither can run on Vercel. Playwright's browsers are glibc builds of ~400MB;
 * Vercel's functions have no persistent Chromium and `Dockerfile.worker`'s
 * Alpine base is musl. The worker that serves the form is therefore the one
 * running on a real machine — see `docs/DEPLOY.md`.
 *
 * **What it touches.** `instagram_prospects` only. Nothing here can reach
 * `leads`, and so nothing found by this script can end up in an email campaign.
 *
 * It is safe to re-run. Accounts already stored are never duplicated and never
 * reset — see `saveProspects` — so an overlapping search costs a few requests
 * and adds only what is new.
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { db } from "../src/server/db";
import { workspaces } from "../src/server/db/schema";
import { scopedDb } from "../src/server/db/scoped";
import { saveProspects } from "../src/server/instagram/repository";
import {
  buildQuery,
  ENGINES,
  searchParamsSchema,
  sourceQueryFor,
  type InstagramSearchParams,
} from "../src/server/instagram/search";
import { runScrape } from "../src/worker/instagram/scrape";

/* -------------------------------------------------------------------------
 * Arguments
 * ---------------------------------------------------------------------- */

interface Options extends InstagramSearchParams {
  headless: boolean;
  workspaceSlug: string | undefined;
  /** Seconds between result pages. Google is being asked for a favour here. */
  pace: number;
}

const USAGE = `
Usage:
  npm run scrape:instagram -- <what> <where> [pages]
  npx tsx --conditions=react-server scripts/scrape-instagram.ts --category <what> --place <where> [options]

  e.g. npm run scrape:instagram -- "cleaning services" "California" 3

Required:
  -c, --category <text>   What the businesses do, e.g. "cleaning services"
  -p, --place <text>      Where they are, e.g. "California" or "Austin, TX"

Options (npx form only — see the note below):
      --engine <name>     "ddg" (default) or "google". Google hard-blocks
                          automated browsers from most IPs — see search.ts
      --pages <n>         Result pages to walk (default 3, max 10)
      --style <name>      "natural" (default) or "site"
      --region <cc>       Country edition, Google only (default "us")
      --pace <seconds>    Delay between pages (default 4)
      --headless          Run without a visible window
      --workspace <slug>  Required only if more than one workspace exists

Note: npm swallows every "--flag" after "--" as its own config, even past the
separator, and passes only the bare values through. So the npm form takes the
three positional arguments above and nothing else; anything further needs npx.
`.trim();

/**
 * Reads flags, and falls back to positional arguments for the three that
 * matter.
 *
 * The positional path is not a convenience — it is the only path npm leaves
 * intact. Measured with npm 10.9.2, `npm run scrape:instagram -- --category
 * "cleaning services" --place "California" --pages 2` reaches this script as
 * `["cleaning services", "California", "2"]`: npm's own option parser claims
 * every `--flag` (and `--flag=value` outright) before the script is spawned,
 * regardless of the `--` separator. Accepting `<category> <place> [pages]`
 * positionally makes the short npm command work and is the reason the empty
 * state on /instagram prints that form.
 */
function parseArgs(argv: readonly string[]): Options {
  const raw = new Map<string, string>();
  const positional: string[] = [];
  let headless = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }

    if (arg === "--headless") {
      headless = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    }

    const key = arg.replace(/^--?/, "");
    const next = argv[i + 1];
    // A flag whose value is missing must not silently swallow the next flag.
    if (next === undefined || next.startsWith("--")) continue;
    raw.set(key, next);
    i += 1;
  }

  const category = raw.get("category") ?? raw.get("c") ?? positional[0];
  const place = raw.get("place") ?? raw.get("p") ?? positional[1];
  // Third positional only counts if it looks like a page count, so a stray
  // word becomes a usage error rather than a silent `NaN` page budget.
  const positionalPages = /^\d+$/.test(positional[2] ?? "") ? positional[2] : undefined;

  if (!category || !place) {
    console.error(`${USAGE}\n\nMissing category and/or place.`);
    process.exit(1);
  }

  const parsed = searchParamsSchema.safeParse({
    category,
    place,
    ...(raw.has("engine") ? { engine: raw.get("engine") } : {}),
    ...(raw.has("style") ? { style: raw.get("style") } : {}),
    ...(raw.has("pages")
      ? { pages: Number(raw.get("pages")) }
      : positionalPages
        ? { pages: Number(positionalPages) }
        : {}),
    ...(raw.has("region") ? { region: raw.get("region") } : {}),
  });

  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    console.error(`${USAGE}\n\n${issue?.path.join(".")}: ${issue?.message}`);
    process.exit(1);
  }

  return {
    ...parsed.data,
    headless,
    workspaceSlug: raw.get("workspace"),
    pace: Number(raw.get("pace") ?? 4),
  };
}

/* -------------------------------------------------------------------------
 * Run
 * ---------------------------------------------------------------------- */

async function resolveWorkspaceId(slug: string | undefined): Promise<string> {
  const all = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces);

  if (all.length === 0) {
    throw new Error("No workspaces exist. Sign in once before scraping.");
  }

  if (slug) {
    const match = all.find((w) => w.slug === slug);
    if (!match) {
      throw new Error(
        `No workspace with slug “${slug}”. Found: ${all.map((w) => w.slug).join(", ")}`,
      );
    }
    return match.id;
  }

  if (all.length > 1) {
    // Same reasoning as `seed-prompts.ts`: picking one would write the
    // prospects into the wrong workspace and look like it worked.
    throw new Error(
      `${all.length} workspaces exist — name one with --workspace. Found: ` +
        all.map((w) => `${w.slug} (${w.name})`).join(", "),
    );
  }

  return all[0]!.id;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const workspaceId = await resolveWorkspaceId(options.workspaceSlug);
  const data = scopedDb(workspaceId);

  console.log(`engine  : ${ENGINES[options.engine].label}`);
  console.log(`query   : ${buildQuery(options)}`);
  console.log(`pages   : ${options.pages}\n`);

  const totals = { created: 0, enriched: 0, unchanged: 0, parsed: 0 };

  const result = await runScrape(
    options,
    async (pageNumber, prospects) => {
      const outcome = await saveProspects(data, prospects, {
        category: options.category,
        place: options.place,
        sourceQuery: sourceQueryFor(options, pageNumber),
      });

      totals.parsed += prospects.length;
      totals.created += outcome.created;
      totals.enriched += outcome.enriched;
      totals.unchanged += outcome.unchanged;

      console.log(
        `page ${pageNumber}: ${prospects.length} profiles — ` +
          `${outcome.created} new, ${outcome.enriched} enriched, ${outcome.unchanged} already known`,
      );
    },
    { headless: options.headless, pace: options.pace },
  );

  if (result.stop === "blocked") {
    console.error(
      `\npage ${result.pagesDone + 1}: ${ENGINES[options.engine].label} served a challenge rather than results.\n` +
        (options.engine === "google"
          ? 'Google blocks automated browsers at the IP layer from most networks — a real Chrome profile does not help. Use the default engine instead:\n  npm run scrape:instagram -- -c "…" -p "…"\n'
          : "Slow down with --pace 10, or try again later.\n"),
    );
  }

  if (result.stop === "exhausted") {
    // Distinguishable from a CAPTCHA, which `runScrape` reports separately.
    // An engine runs out of Instagram results well before page 10 on a narrow
    // query, and that is a reason to stop rather than an error.
    console.log(`page ${result.pagesDone + 1}: no Instagram profiles — stopping.`);
  }

  console.log(
    `\ndone: ${totals.created} new prospects ` +
      `(${totals.parsed} profiles seen, ${totals.enriched} enriched, ${totals.unchanged} unchanged)`,
  );
  console.log("open /instagram to work them.");
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
