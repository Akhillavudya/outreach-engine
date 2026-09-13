import { sql } from "drizzle-orm";
import {
  boolean,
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
import { users, workspaceId } from "./identity";

/**
 * Prospect data — `PLAN.md` §4 "Prospects".
 *
 * §3.2 is the reason `source`, `sourceDetail`, `consentBasis` and `acquiredAt`
 * are `notNull` on `leads`: "If you cannot say where a contact came from, you
 * cannot defend the send." A nullable provenance column becomes an empty one.
 */

export const leadStage = pgEnum("lead_stage", [
  "new",
  "researching",
  "ready",
  "contacted",
  "opened",
  "replied",
  "positive",
  "meeting_scheduled",
  "won",
  "lost",
  "unsubscribed",
  "bounced",
]);

export const emailStatus = pgEnum("email_status", [
  "unverified",
  "valid",
  "risky",
  "catch_all",
  "invalid",
]);

/** §3.1: every `LeadSource` adapter, plus `manual` for human-in-the-loop capture. */
export const leadSource = pgEnum("lead_source", [
  "csv",
  "manual",
  "places",
  "apollo",
  "pdl",
  "hunter",
]);

/**
 * Why this contact may lawfully be approached. §3.2 requires it on every row.
 * Not a free-text field: it has to be answerable in an audit.
 */
export const consentBasis = pgEnum("consent_basis", [
  "legitimate_interest",
  "consent",
  "existing_customer",
  "public_listing",
]);

export const importStatus = pgEnum("import_status", [
  "pending",
  "processing",
  "completed",
  "failed",
]);

export const companies = pgTable(
  "companies",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    name: text().notNull(),
    domain: citext(),
    website: text(),
    industry: text(),
    /** Free-form bucket, e.g. `1-10`, `11-50`. Providers disagree on ranges. */
    sizeBucket: text(),
    city: text(),
    country: text(),
    /**
     * The three columns below exist for Phase 4's confidence gate — see
     * `DECISIONS.md` D18. §6 blocks auto-send when the research brief holds
     * "fewer than two concrete facts about this specific business", and
     * `industry` and `sizeBucket` are not that: they are present on every row
     * of any provider export, so a gate keyed on them passes everything.
     *
     * These are. A technology the company actually uses, a sentence describing
     * what it actually does, and the year it was actually founded are facts a
     * mail merge cannot produce.
     */
    description: text(),
    keywords: text().array(),
    foundedYear: integer(),
    /**
     * What this company is currently hiring for, in the operator's words —
     * "two AI engineers", "first data hire", "nobody technical yet".
     *
     * The single most useful fact in the whole row for this kind of outreach,
     * because it is the one that makes the email *timely* rather than merely
     * relevant. A founder who posted a role last week is answering a question
     * they are already asking themselves.
     *
     * Counted as a **specific** fact by `brief.ts`: it is never present on a
     * bought list, and it is only ever here because a human went and looked.
     */
    hiringSignal: text(),
    /**
     * Stage or funding, as stated publicly — "seed", "Series A, raised March
     * 2026", "bootstrapped".
     *
     * Also specific, and it changes what is worth saying: a bootstrapped
     * founder and a freshly-funded one have opposite constraints, and the one
     * thing neither wants is an email that does not know which they are.
     */
    fundingStage: text(),
    source: leadSource(),
    enrichedAt: timestamp({ withTimezone: true }),
    /** Untouched provider response, kept so an enrichment can be re-parsed later. */
    raw: jsonb(),
    ...timestamps,
  },
  (t) => [
    index("companies_workspace_idx").on(t.workspaceId),
    uniqueIndex("companies_workspace_domain_key")
      .on(t.workspaceId, t.domain)
      .where(sql`${t.domain} is not null`),
  ],
);

export const leads = pgTable(
  "leads",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    companyId: uuid().references(() => companies.id, { onDelete: "set null" }),
    firstName: text(),
    lastName: text(),
    title: text(),
    /**
     * The prospect's own one-line self-description, where an export carries one.
     *
     * Distinct from `title` on purpose: "VP Marketing" is a job, "helping DTC
     * brands stop leaking revenue at checkout" is a person telling you what
     * they care about. The first is generic, the second is a specific fact the
     * §6 gate counts — see `DECISIONS.md` D18.
     */
    headline: text(),
    email: citext(),
    emailStatus: emailStatus().notNull().default("unverified"),
    emailVerifiedAt: timestamp({ withTimezone: true }),
    phone: text(),
    /**
     * §3.1: stored as a plain field for every adapter. The operator opens it in
     * their own browser — the application never fetches it.
     */
    linkedinUrl: text(),
    source: leadSource().notNull(),
    /** Which file, search, or provider query produced this row. */
    sourceDetail: text(),
    consentBasis: consentBasis().notNull(),
    acquiredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    city: text(),
    country: text(),
    /** IANA zone. §3.3 sends inside the *lead's* window where this is known. */
    timezone: text(),
    stage: leadStage().notNull().default("new"),
    score: integer().notNull().default(0),
    ownerId: uuid().references(() => users.id, { onDelete: "set null" }),
    doNotContact: boolean().notNull().default(false),
    notes: text(),
    ...timestamps,
  },
  (t) => [
    index("leads_workspace_idx").on(t.workspaceId),
    // §4: unique per workspace where present. `email` is citext, so this
    // already blocks the same address in different casing — no lower() needed.
    uniqueIndex("leads_workspace_email_key")
      .on(t.workspaceId, t.email)
      .where(sql`${t.email} is not null`),
    uniqueIndex("leads_workspace_linkedin_key")
      .on(t.workspaceId, t.linkedinUrl)
      .where(sql`${t.linkedinUrl} is not null`),
    // §4 soft dedupe key. Not unique — Phase 2's import preview surfaces
    // matches as "possible duplicate" for the operator to judge.
    index("leads_soft_dedupe_idx").on(
      t.workspaceId,
      t.companyId,
      sql`lower(coalesce(${t.firstName}, '') || coalesce(${t.lastName}, ''))`,
    ),
    index("leads_workspace_stage_idx").on(t.workspaceId, t.stage),
    index("leads_workspace_company_idx").on(t.workspaceId, t.companyId),
    // Phase 3's default ordering. Without this the grid sorts 10,000 rows on
    // every page request, including page one, which is the one that decides
    // whether the app feels fast.
    index("leads_workspace_created_idx").on(t.workspaceId, t.createdAt.desc()),
  ],
);

export const tags = pgTable(
  "tags",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    name: citext().notNull(),
    /** Hex colour chosen in the UI. */
    color: text().notNull().default("#8b8b8b"),
    ...timestamps,
  },
  (t) => [
    index("tags_workspace_idx").on(t.workspaceId),
    uniqueIndex("tags_workspace_name_key").on(t.workspaceId, t.name),
  ],
);

/**
 * Join table. Carries `workspaceId` even though it is derivable from either
 * side: §0 rule 9 requires every tenant read to filter on it, and a join table
 * without the column forces a join just to apply that filter.
 */
export const leadTags = pgTable(
  "lead_tags",
  {
    // A surrogate id rather than the composite (leadId, tagId) primary key a
    // join table would normally get. §4 requires an `id` on every table, and
    // the scoped data layer addresses every tenant row by a single `id` — a
    // composite key would make this one table the exception.
    id: primaryId(),
    workspaceId: workspaceId(),
    leadId: uuid()
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    tagId: uuid()
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    uniqueIndex("lead_tags_lead_tag_key").on(t.leadId, t.tagId),
    index("lead_tags_workspace_idx").on(t.workspaceId),
    index("lead_tags_tag_idx").on(t.tagId),
  ],
);

/**
 * A named lead-grid query — `PLAN.md` §8 Phase 3, "Saved views".
 *
 * Not in §4's table list; see `DECISIONS.md` D17. The alternative was to keep
 * views in `localStorage`, which would make them invisible to the command
 * palette on the server and lose them on a new machine — a saved view that
 * only exists in one browser is a bookmark, not a feature.
 *
 * `query` holds the filter and sort state only. The page number is deliberately
 * excluded: "everyone who replied" means the same thing on page four, and a
 * view that reopens on page four of a result set that has since shrunk is a
 * view that opens empty.
 */
export const savedViews = pgTable(
  "saved_views",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    name: text().notNull(),
    /** A `LeadQuery` minus pagination. Validated by `leadQuerySchema` on read. */
    query: jsonb().notNull(),
    /** Order in the views bar. Ties break on name so the list never jitters. */
    position: integer().notNull().default(0),
    ...timestamps,
  },
  (t) => [
    index("saved_views_workspace_idx").on(t.workspaceId),
    // §0 rule 7: saving a view twice under one name updates it rather than
    // growing a second identical entry the operator then has to tell apart.
    uniqueIndex("saved_views_workspace_name_key").on(t.workspaceId, t.name),
  ],
);

/**
 * One CSV import run — `PLAN.md` §4, extended for Phase 2. See `DECISIONS.md`
 * D11 for why the four columns beyond §4's list exist.
 *
 * The row is the whole state machine for an import: it holds the file between
 * preview and confirm, the counters the progress UI polls, and the per-row
 * errors the downloadable report is rendered from. Nothing about an import
 * lives in memory between requests.
 */
export const imports = pgTable(
  "imports",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    filename: text().notNull(),
    rowCount: integer().notNull().default(0),
    createdCount: integer().notNull().default(0),
    duplicateCount: integer().notNull().default(0),
    errorCount: integer().notNull().default(0),
    /**
     * §3.2: rows whose address is already suppressed are refused at import.
     * Counted apart from `errorCount` because the row is not malformed — the
     * operator is being told the system protected them, not that they made a
     * mistake.
     */
    suppressedCount: integer().notNull().default(0),
    /** Rows consumed so far. `processedCount / rowCount` is the progress bar. */
    processedCount: integer().notNull().default(0),
    /** Operator's column mapping, replayable for a re-import. */
    mapping: jsonb(),
    /**
     * The uploaded file, held between preview and confirm.
     *
     * Stored here rather than in a blob store (none of the free-tier stack has
     * one) or in the client (a 50k-row file is not a form field). Cleared the
     * moment the run finishes: §3.2's purge cannot be honest while a second,
     * unreferenced copy of every address sits in this column.
     */
    rawCsv: text(),
    /**
     * Per-row rejections, rendered as the downloadable report. Bounded — see
     * `MAX_STORED_ERRORS` in `src/server/leads/import/run.ts` — so that a file
     * that is wrong on every line cannot turn one row into a huge document.
     */
    errors: jsonb(),
    status: importStatus().notNull().default("pending"),
    errorReportUrl: text(),
    ...timestamps,
  },
  (t) => [
    index("imports_workspace_idx").on(t.workspaceId),
    index("imports_workspace_created_idx").on(t.workspaceId, t.createdAt),
  ],
);
