import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { citext, primaryId, timestamps } from "./_shared";
import { workspaceId } from "./identity";

/**
 * Instagram DM prospecting — a channel of its own, deliberately not `leads`.
 *
 * Two reasons this is a separate table rather than a `channel` column on
 * `leads`:
 *
 *  1. **`leads` is the email pipeline's input.** Enrollments, sequences, the
 *     send worker and the suppression list all read from it. An Instagram
 *     handle with no email address sitting in that table is one missing
 *     `WHERE email IS NOT NULL` away from being enrolled in a campaign that
 *     can never send to it. Separation here is structural, not conventional:
 *     nothing in `src/server/campaigns` or `src/server/messaging` can reach
 *     this table, because it is not in their queries.
 *
 *  2. **`validate.ts`'s identity rule would have to be weakened.** A lead is
 *     required to carry an email, a LinkedIn URL, or a name plus a company
 *     (`no_identity`). An Instagram business account has none of those — it has
 *     a handle and a bio. Relaxing that rule to admit these rows would relax it
 *     for every CSV import too, and the rule is what stops an export with a
 *     misnamed column becoming ten thousand uncontactable leads.
 *
 * Provenance mirrors `leads`: §3.2 requires that every contactable row can say
 * where it came from. Here that is `sourceQuery` — the exact Google search that
 * produced the handle — plus `discoveredAt`. The lawful basis is the same
 * `public_listing` reasoning as the `places` adapter: a business account is a
 * public listing the business published about itself.
 */

/**
 * Where a prospect is in the DM workflow.
 *
 * Shorter than `leadStage` on purpose. Instagram DMs to non-followers land in
 * Message Requests, where there is no open tracking, no bounce, and no
 * delivery receipt — the only transitions this application can *observe* are
 * the ones the operator performs by hand. A status set that promised
 * `opened` or `bounced` would be describing states nothing can ever set.
 */
export const instagramStatus = pgEnum("instagram_status", [
  "new",
  "sent",
  "skipped",
  "replied",
  "won",
  "dnc",
]);

/**
 * What the link in an account's bio actually resolves to.
 *
 * Three of these are pitch-relevant and one is bookkeeping, which is why this is
 * an enum rather than a `hasWebsite` boolean. "No site at all" and "a site that
 * no longer loads" are the two strongest openings this business has — a shop
 * whose domain has lapsed is a shop that is paying for nothing — and collapsing
 * them into `false` would throw away the distinction the operator sorts on.
 *
 *  - `unknown`  — not probed yet. The default, and what every row holds until
 *                 `instagram.webcheck` has been round.
 *  - `none`     — the bio carries no link at all.
 *  - `live`     — the URL answered with a page.
 *  - `dead`     — DNS failure, refused connection, timeout, or a 4xx/5xx.
 *  - `parked`   — it answered, but with a registrar's for-sale placeholder.
 *                 Technically live, commercially identical to `dead`, and worth
 *                 separating because the pitch is different: this one they can
 *                 still be reminded they are paying for.
 */
export const instagramWebStatus = pgEnum("instagram_web_status", [
  "unknown",
  "none",
  "live",
  "dead",
  "parked",
]);

export const instagramProspects = pgTable(
  "instagram_prospects",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    /**
     * The account name, without the `@`. `citext` because Instagram handles are
     * case-insensitive — `@BestMaidsCleaning` and `@bestmaidscleaning` are one
     * account, and the unique index below has to see them as one row.
     */
    handle: citext().notNull(),
    /** The profile URL as Google gave it, for opening in a browser. */
    profileUrl: text(),
    /** "California Well Done Cleaning" — the account's display name. */
    displayName: text(),
    /**
     * The bio text as it appeared in the search result.
     *
     * The single most valuable column here. It is where a business states its
     * own service area, its differentiator and often its phone number, and it
     * is what makes a DM specific rather than a mail merge — the same role the
     * research brief plays for email under §6.
     */
    bio: text(),
    /**
     * Follower count, where the result carried one.
     *
     * Stored as an integer parsed from "1.3K+ followers", so a later filter can
     * order by it. Null means the result did not show one, which is different
     * from zero and must not be flattened into it.
     */
    followers: integer(),
    /** The link in the account's bio. Feeds the website-quality pitch. */
    websiteUrl: text(),
    /**
     * What {@link instagramWebStatus} says about that link, and when it was
     * asked.
     *
     * Stored rather than probed on render for the obvious reason — a page
     * showing two hundred businesses cannot make two hundred HTTP requests
     * while the operator waits — and re-probed on a schedule rather than once,
     * because a domain that lapses next month is a *new* opening, not a stale
     * column. `webCheckedAt` is what makes "re-check the ones nobody has looked
     * at since March" expressible.
     */
    webStatus: instagramWebStatus().notNull().default("unknown"),
    webCheckedAt: timestamp({ withTimezone: true }),
    /**
     * The HTTP status the probe saw, where it got one at all.
     *
     * Null means the request never completed — DNS, TLS or timeout — which is a
     * different kind of dead from a 404 and is the difference between "the
     * domain is gone" and "the domain is fine, that one page is not".
     */
    webStatusCode: integer(),
    /**
     * The board's grouping level — "Painting", "Med spas", "Pest control".
     *
     * A taxonomy category rather than a raw query
     * (`src/server/instagram/taxonomy.ts`), because the two are not the same
     * thing and the difference is the whole reason the taxonomy has three
     * levels. Seventy search phrases produce seventy headings, most holding two
     * rows; the sixteen categories behind them produce a screen an operator can
     * actually work down. A search started by hand still writes whatever the
     * operator typed, which is the honest answer for a row nobody categorised.
     */
    category: text(),
    /**
     * The exact phrase that found this account — "cabinet refinishing".
     *
     * Kept next to `category` rather than derived from `sourceQuery`, which
     * carries the whole engine-and-page provenance string and is not something
     * to parse back out. This is what lets a group header say which phrasings
     * are actually returning businesses, so a night of scraping tells the
     * operator something about the search as well as about the city.
     */
    searchTerm: text(),
    /** Where, e.g. "California". */
    place: text(),
    /**
     * The neighbourhood, where the bio gave one — "Police Bazar", "Laitumkhrah".
     *
     * Mined from the bio by `src/server/instagram/mine.ts` rather than supplied
     * by the search, because the search only ever knew the city it was told to
     * look in. Null is the common case and is honest: most bios do not say.
     *
     * Worth having anyway. Two hundred businesses in one city is a list; the
     * same two hundred split by the part of town they are in is a morning's
     * route, and it is the column that turns the second into the first.
     */
    area: text(),
    /**
     * A phone number found in the bio.
     *
     * Instagram business accounts put one there constantly — it is how a
     * customer is expected to reach them — and it is the only way this channel
     * ever learns one. Kept as written, not normalised to E.164: the miner
     * cannot know the country for a bare ten-digit number, and a wrong `+1`
     * bolted onto an Indian mobile is worse than the digits the business
     * published about itself.
     */
    phone: text(),
    /**
     * Set aside for later, without being deleted or given a status.
     *
     * Distinct from `skipped`, which is a judgement about the *prospect*
     * ("not worth messaging"). This is a judgement about the *list* ("not this
     * week"), and conflating the two would lose the difference between a
     * business you rejected and one you ran out of time for.
     */
    archivedAt: timestamp({ withTimezone: true }),
    /**
     * §3.2's "if you cannot say where a contact came from, you cannot defend
     * the send", for this channel: the verbatim Google query and result page.
     */
    sourceQuery: text().notNull(),
    discoveredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),

    status: instagramStatus().notNull().default("new"),
    /**
     * The drafted DM, held between generating it and sending it.
     *
     * On the same row rather than in a `drafts` table: unlike email, there is
     * exactly one draft per prospect at a time and no sequence of touches to
     * disambiguate them. Cleared when a send is recorded, so a stale draft
     * cannot be re-copied after the real message has gone.
     */
    draftBody: text(),
    draftModel: text(),
    draftedAt: timestamp({ withTimezone: true }),
    /**
     * What was actually put in the DM box, recorded when the operator marks it
     * sent — not `draftBody`, which is what the model proposed before they
     * edited it.
     */
    sentBody: text(),
    sentAt: timestamp({ withTimezone: true }),
    notes: text(),
    /** The untouched parsed search result, so a re-parse never needs a re-scrape. */
    raw: jsonb(),
    ...timestamps,
  },
  (t) => [
    index("instagram_prospects_workspace_idx").on(t.workspaceId),
    // One row per account per workspace. This is what makes the scraper safe to
    // re-run over an overlapping search — the same business found by
    // "cleaning services California" and "cleaning company Los Angeles" is one
    // prospect, not two, and re-running never duplicates work already done.
    uniqueIndex("instagram_prospects_workspace_handle_key").on(t.workspaceId, t.handle),
    index("instagram_prospects_workspace_status_idx").on(t.workspaceId, t.status),
    // The page's default ordering: newest discoveries first.
    index("instagram_prospects_workspace_discovered_idx").on(
      t.workspaceId,
      t.discoveredAt.desc(),
    ),
    // The board's shape: a city tab, then category groups inside it. Both the
    // tab counts and the group counts are aggregates over exactly this prefix,
    // so one index serves the whole page rather than a sequential scan per tab.
    index("instagram_prospects_workspace_place_category_idx").on(
      t.workspaceId,
      t.place,
      t.category,
    ),
    // "Which of these has nobody probed yet?" — the webcheck job's own claim
    // query, run every time it wakes up.
    index("instagram_prospects_workspace_web_checked_idx").on(
      t.workspaceId,
      t.webCheckedAt,
    ),
  ],
);

/**
 * How a scrape ended.
 *
 * `blocked` is separate from `failed` on purpose, and it is the reason this
 * enum exists rather than a boolean. A search engine serving a CAPTCHA is not a
 * bug and retrying it changes nothing — it is the operator's cue to switch
 * engine or wait. Collapsing it into `failed` would put it next to "the browser
 * crashed", which wants the opposite response.
 */
export const instagramScrapeStatus = pgEnum("instagram_scrape_status", [
  /**
   * Planned, but not yet handed to the queue.
   *
   * Only batch runs are ever `pending`, and the distinction is what makes a
   * batch pausable. Seven hundred rows are written the moment the operator
   * presses Start — that is the plan, and it is worth having on disk where it
   * survives a laptop reboot — but sending seven hundred jobs to pg-boss at
   * once would mean pausing had nothing to pause: the queue would already hold
   * every search. So the plan sits here and the batch tick promotes exactly one
   * row at a time to `queued`.
   */
  "pending",
  "queued",
  "running",
  "done",
  "blocked",
  "failed",
  /**
   * Planned, then abandoned — the operator stopped the batch before this search
   * ran. Distinct from `failed`, which is a search that was attempted.
   */
  "cancelled",
]);

/**
 * How an overnight batch is going.
 *
 * `paused` and `stopped` are separate states rather than one, because they have
 * opposite futures: a paused batch keeps its `pending` runs and can be resumed
 * tomorrow night, while a stopped one cancels them. Collapsing the two would
 * mean the only way to interrupt a batch was to discard the rest of it.
 *
 * `blocked` is the state a batch reaches on its own, when the search engine has
 * challenged several searches in a row. It is deliberately not `failed`: the
 * work already done is intact, nothing is wrong with the plan, and the fix is
 * to resume it in a few hours from a different network — which is precisely
 * what `paused` allows and `failed` would not suggest.
 */
export const instagramBatchStatus = pgEnum("instagram_batch_status", [
  "running",
  "paused",
  "blocked",
  "done",
  "stopped",
]);

/**
 * One press of "Find prospects", from queued to finished.
 *
 * The scrape itself cannot run where the button is. Vercel's functions have no
 * browser and cannot install one, so the click enqueues a job and the worker —
 * which runs on the operator's own machine, where Chromium exists — does the
 * work. That split is what this table is for: it is the only thing the two
 * processes share, and the only way the page can say what is happening.
 *
 * The counters are written as the run progresses rather than at the end, so a
 * long scrape shows movement instead of a spinner. `pagesDone` in particular is
 * what distinguishes "walking page 3 of 5" from "wedged".
 */
/**
 * An overnight sweep — one city, many categories, many localities.
 *
 * The row that makes seven hundred searches one thing the operator can start,
 * watch, pause and resume, rather than seven hundred things they have to
 * remember to press. It holds the *plan* and the running totals; the individual
 * searches are `instagram_scrape_runs` rows pointing back at it, which is what
 * lets a batch be resumed on a different night from where it stopped.
 *
 * ## Why the runs are rows and not a queue
 *
 * pg-boss could hold seven hundred jobs perfectly well. The reason it does not
 * is that the queue is not visible to the operator and not durable in a way they
 * can reason about: "how far through is it, and what is left" has to be
 * answerable on a page, survive a laptop that went to sleep, and be editable by
 * a Pause button. That is a table. The queue holds one job at a time, which is
 * all a single browser can run anyway.
 */
export const instagramScrapeBatches = pgTable(
  "instagram_scrape_batches",
  {
    id: primaryId(),
    workspaceId: workspaceId(),

    /* -- what was asked for ------------------------------------------------ */

    /** "Los Angeles" — the city, which is also the board's tab. */
    city: text().notNull(),
    /** Taxonomy category ids, as picked in the UI. */
    categoryIds: jsonb().notNull(),
    /** The locality names searched, in the order they will be searched. */
    localities: jsonb().notNull(),
    engine: text().notNull(),
    style: text().notNull(),
    region: text().notNull(),
    /** Result pages per individual search. */
    pages: integer().notNull(),

    /* -- what is happening -------------------------------------------------- */

    status: instagramBatchStatus().notNull().default("running"),
    /** Searches planned. Fixed at creation; the denominator of the progress bar. */
    totalRuns: integer().notNull(),
    /** Searches that reached a terminal state, however they got there. */
    finishedRuns: integer().notNull().default(0),
    /**
     * Prospects this batch has added, across every search in it.
     *
     * Denormalised deliberately. It is the number the operator actually wants
     * — "was last night worth it?" — and computing it from the runs would mean
     * a seven-hundred-row aggregate every time the page polls, which it does
     * every few seconds for eight hours.
     */
    newProspects: integer().notNull().default(0),
    profilesSeen: integer().notNull().default(0),
    /**
     * Searches challenged by the engine in an unbroken row.
     *
     * The batch's own circuit breaker. One CAPTCHA is noise — a particular query
     * tripping a filter — but five in a row means this IP is being challenged
     * and the next two hundred searches would all fail the same way, wasting the
     * night and deepening the block. Reset by any search that completes.
     */
    consecutiveBlocks: integer().notNull().default(0),
    /**
     * Why it is not running, when it is not running.
     *
     * Holds the reason a batch put *itself* into `blocked` or `paused`, which is
     * the case the operator did not witness and cannot otherwise explain.
     */
    note: text(),

    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
    /**
     * When the last search in this batch finished.
     *
     * The pacing clock. The tick will not start another search until a jittered
     * gap has passed since this instant, which is what keeps a batch looking
     * like a person browsing rather than a script — the single most effective
     * thing available for not getting challenged.
     */
    lastRunAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("instagram_scrape_batches_workspace_idx").on(t.workspaceId),
    index("instagram_scrape_batches_workspace_created_idx").on(
      t.workspaceId,
      t.createdAt.desc(),
    ),
    // The tick's own question, asked every minute across every workspace:
    // "which batches want another search started?"
    index("instagram_scrape_batches_status_idx").on(t.status),
  ],
);

export const instagramScrapeRuns = pgTable(
  "instagram_scrape_runs",
  {
    id: primaryId(),
    workspaceId: workspaceId(),

    /**
     * The batch this search belongs to, or null for a one-off.
     *
     * No foreign key with a cascade: a batch is a record of what was searched
     * and deleting it must not silently take the runs — and through them the
     * provenance of every prospect they found — with it.
     */
    batchId: uuid(),
    /**
     * Position within the batch. Ascending, and the order searches are run in.
     *
     * Stored rather than derived from `createdAt` because the plan is written in
     * one insert, so every row shares a timestamp to the millisecond and there
     * would otherwise be no stable "next".
     */
    position: integer(),

    /* -- what was asked for ------------------------------------------------ */

    /**
     * The board's grouping label — "Painting". For a hand-started search, this
     * is whatever the operator typed, because there is nothing else to use.
     */
    category: text().notNull(),
    /** The exact phrase searched — "cabinet refinishing". */
    searchTerm: text(),
    /**
     * The part of town, where the search was aimed at one.
     *
     * Kept apart from `place` rather than folded into it, because `place` is
     * what the board tabs by and there must be one tab per city, not one per
     * neighbourhood. The two are combined into the query string at search time
     * and the locality is what lands in the prospect's `area` column.
     */
    locality: text(),
    /** "California". */
    place: text().notNull(),
    /** `ddg` or `google` — see `src/server/instagram/search.ts`. */
    engine: text().notNull(),
    /** `natural` or `site`. */
    style: text().notNull(),
    /** Country edition for the Google path, e.g. `us`. */
    region: text().notNull(),
    /** Result pages requested. */
    pages: integer().notNull(),

    /* -- what happened ----------------------------------------------------- */

    status: instagramScrapeStatus().notNull().default("queued"),
    /** Result pages actually walked. Rises during the run. */
    pagesDone: integer().notNull().default(0),
    /** Profiles parsed out of those pages, before de-duplication against the table. */
    profilesSeen: integer().notNull().default(0),
    /** Accounts that were not already in `instagram_prospects`. */
    newProspects: integer().notNull().default(0),
    /** Existing rows that gained a field they did not have. */
    enrichedProspects: integer().notNull().default(0),
    /**
     * Why it stopped, when it stopped badly.
     *
     * Held here rather than left in the worker's log because the operator
     * reading the page is not reading the log, and "it did nothing" with no
     * reason attached is the least actionable outcome available.
     */
    error: text(),

    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("instagram_scrape_runs_workspace_idx").on(t.workspaceId),
    // The page shows the most recent runs, newest first.
    index("instagram_scrape_runs_workspace_created_idx").on(
      t.workspaceId,
      t.createdAt.desc(),
    ),
    // Answers "is anything running right now?", which gates both the submit
    // button and the page's polling.
    index("instagram_scrape_runs_workspace_status_idx").on(t.workspaceId, t.status),
    // The tick's hot query: "the next unstarted search in this batch". Asked
    // once a minute for eight hours, against a table that grows by seven
    // hundred rows a night.
    index("instagram_scrape_runs_batch_position_idx").on(t.batchId, t.status, t.position),
  ],
);
