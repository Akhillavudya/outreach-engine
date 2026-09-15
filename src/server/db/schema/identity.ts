import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { citext, primaryId, timestamps } from "./_shared";

/**
 * Identity and tenancy — `PLAN.md` §4 "Identity & tenancy".
 *
 * The workspace is the tenancy root. Every other tenant table carries
 * `workspaceId` and cascades from here, so purging a workspace is one
 * statement rather than a hand-maintained deletion order.
 */

export const userRole = pgEnum("user_role", ["owner", "member"]);
export const mailboxProvider = pgEnum("mailbox_provider", ["gmail"]);
export const mailboxStatus = pgEnum("mailbox_status", [
  "healthy",
  "degraded",
  "disconnected",
]);

/**
 * Calendar health, kept separate from {@link mailboxStatus} on purpose.
 *
 * They used to be one column, and that was a bug with teeth: a Google Calendar
 * failure marked the whole mailbox `degraded`, and the pre-send chain in
 * `src/server/sending/checks.ts` refuses anything that is not `healthy` — so a
 * calendar the operator had simply never opened silently stopped all outreach.
 * The comment at the `markDegraded` call site said that must not happen; the
 * check said otherwise, and the check won.
 *
 * Two columns make the intent enforceable rather than aspirational. `status`
 * answers "can this mailbox send", `calendarStatus` answers "can this mailbox
 * write meetings to a calendar", and nothing in the send path reads the second.
 *
 * `unknown` is the starting state: no calendar write has been attempted yet, so
 * neither "healthy" nor "blocked" would be true.
 */
export const calendarStatus = pgEnum("calendar_status", [
  "unknown",
  "healthy",
  "blocked",
]);

export const workspaces = pgTable("workspaces", {
  id: primaryId(),
  name: text().notNull(),
  slug: citext().notNull().unique(),
  /** IANA zone, e.g. `Asia/Kolkata`. Fallback when a lead's own zone is unknown. */
  timezone: text().notNull().default("UTC"),
  /** §3.2: required in the footer of every outbound email. Null until configured. */
  postalAddress: text(),
  /** §3.3 global kill switch. The worker re-reads this every tick. */
  sendingPaused: boolean().notNull().default(false),
  /**
   * The operator's Cal.com booking page — §8 Phase 8.
   *
   * Workspace-level rather than per-campaign: it is one person's calendar, and
   * a per-campaign link would be four places to update when the event type is
   * renamed. `{{bookingLink}}` in a sequence step renders this with the lead's
   * details prefilled — see `src/server/meetings/booking-link.ts`.
   */
  bookingUrl: text(),
  ...timestamps,
});

/**
 * The tenant foreign key, defined once.
 *
 * `onDelete: "cascade"` is deliberate: §3.2 requires data-subject deletion to
 * genuinely purge, and a workspace deletion must not strand orphan rows that
 * still hold personal data.
 */
export function workspaceId() {
  return uuid()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });
}

export const users = pgTable(
  "users",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    /**
     * `text`, not `citext` as elsewhere in the schema: `@auth/drizzle-adapter`
     * constrains this column to `PgText | PgVarchar`, and a custom type does
     * not satisfy it. Case-insensitivity is restored by the functional unique
     * index below, and the adapter wrapper lowercases on write and on lookup —
     * see `src/server/auth/adapter.ts`.
     */
    email: text().notNull(),
    /** Auth.js writes this; Google accounts arrive already verified. */
    emailVerified: timestamp({ withTimezone: true, mode: "date" }),
    name: text(),
    image: text(),
    role: userRole().notNull().default("member"),
    ...timestamps,
  },
  (t) => [
    // Globally unique, not per-workspace: one email belongs to one workspace.
    // Auth.js looks users up by email alone, before a workspace is known.
    uniqueIndex("users_email_key").on(sql`lower(${t.email})`),
    index("users_workspace_idx").on(t.workspaceId),
  ],
);

/**
 * Auth.js adapter tables.
 *
 * Column names here follow the adapter's expectations rather than this
 * codebase's conventions — `@auth/drizzle-adapter` addresses these columns by
 * property name, so `refresh_token` cannot be renamed to `refreshToken`.
 * They are not tenant tables: an account belongs to a user, and the user
 * carries the workspace.
 */
export const accounts = pgTable(
  "accounts",
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text().$type<"oauth" | "oidc" | "email" | "webauthn">().notNull(),
    provider: text().notNull(),
    providerAccountId: text().notNull(),
    refresh_token: text(),
    access_token: text(),
    expires_at: integer(),
    token_type: text(),
    scope: text(),
    id_token: text(),
    session_state: text(),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.providerAccountId] }),
    index("accounts_user_idx").on(t.userId),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    sessionToken: text().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expires: timestamp({ withTimezone: true, mode: "date" }).notNull(),
    ...timestamps,
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const verificationTokens = pgTable(
  "verification_tokens",
  {
    identifier: text().notNull(),
    token: text().notNull(),
    expires: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.identifier, t.token] })],
);

/**
 * A connected sending mailbox — §4 and §3.3.
 *
 * Tokens are stored encrypted (AES-256-GCM, key from `ENCRYPTION_KEY`); the
 * columns are named `encrypted*` so a plaintext write is visibly wrong at the
 * call site. Nothing writes to this table until Phase 5.
 */
export const mailboxes = pgTable(
  "mailboxes",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: mailboxProvider().notNull().default("gmail"),
    email: citext().notNull(),
    encryptedAccessToken: text(),
    encryptedRefreshToken: text(),
    tokenExpiresAt: timestamp({ withTimezone: true }),
    /**
     * The space-separated scopes Google actually granted, as returned by the
     * token endpoint.
     *
     * Phase 5 asked for `gmail.send` only; Phase 7 also needs `gmail.readonly`,
     * and Google cannot widen an existing grant retroactively — the operator has
     * to reconnect once. Storing what was granted lets the app *say* that on the
     * settings screen, instead of `mailbox.sync` discovering it as a 403 every
     * two minutes.
     */
    grantedScopes: text(),
    /** Gmail History API cursor for delta sync (Phase 7). */
    historyId: text(),
    /**
     * Which Google calendar meetings are written to (Phase 8).
     *
     * `primary` is the operator's own calendar and the only sane default; the
     * column exists so a workspace that keeps client calls on a separate
     * calendar does not have to fork the code to say so.
     */
    calendarId: text().notNull().default("primary"),
    /**
     * Google Calendar's incremental-sync cursor — the calendar analogue of
     * `historyId`. Null until the first sync, and cleared when Google expires
     * it (410), which forces the bounded full re-list.
     */
    calendarSyncToken: text(),
    calendarSyncedAt: timestamp({ withTimezone: true }),
    /**
     * Whether Google Calendar is usable for this mailbox — see
     * {@link calendarStatus} for why this is not folded into `status`.
     *
     * Never consulted by the send path. A blocked calendar costs the operator
     * meeting sync, and nothing else.
     */
    calendarStatus: calendarStatus().notNull().default("unknown"),
    /** Why the calendar is blocked, in the operator's words. Null when it is not. */
    calendarError: text(),
    dailyCap: integer().notNull().default(50),
    /** §3.3: the ramp is a function of this timestamp, so it cannot be bypassed. */
    warmupStartedAt: timestamp({ withTimezone: true }),
    /** Minutes from midnight in `timezone`, e.g. 540 = 09:00. */
    windowStart: smallint().notNull().default(540),
    windowEnd: smallint().notNull().default(1020),
    /** ISO weekdays, 1 = Monday. Defaults to weekdays only. */
    sendingDays: smallint().array().notNull().default([1, 2, 3, 4, 5]),
    timezone: text().notNull().default("UTC"),
    status: mailboxStatus().notNull().default("disconnected"),
    lastError: text(),
    lastSyncedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("mailboxes_workspace_idx").on(t.workspaceId),
    uniqueIndex("mailboxes_workspace_email_key").on(t.workspaceId, t.email),
  ],
);
