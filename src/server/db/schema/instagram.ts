import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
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
    /** What was searched for, e.g. "cleaning services". */
    category: text(),
    /** Where, e.g. "California". */
    place: text(),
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
  "queued",
  "running",
  "done",
  "blocked",
  "failed",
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
export const instagramScrapeRuns = pgTable(
  "instagram_scrape_runs",
  {
    id: primaryId(),
    workspaceId: workspaceId(),

    /* -- what was asked for ------------------------------------------------ */

    /** "cleaning services". */
    category: text().notNull(),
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
  ],
);
