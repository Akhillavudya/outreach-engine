/**
 * Audits — and optionally changes — everything that decides *who an email
 * appears to come from* and *how fast it may go out*.
 *
 * These facts live in three different tables, which is why moving to a new
 * sending address is easy to do halfway:
 *
 *   users.email          the login identity, and the `From` display name comes
 *                        from `users.name` for `mailbox.userId`
 *                        (`src/server/sending/send.ts:465`)
 *   mailboxes            the address Gmail actually sends from, plus the
 *                        warm-up clock
 *   workspaces           the postal address in the CAN-SPAM footer, and the
 *                        booking URL offered in replies
 *
 * With no flags this only reports, so it is safe to run anywhere.
 *
 *   npm run db:sending-identity
 *   npm run db:sending-identity -- --owner-email akhil@byfrontage.com --write
 *   npm run db:sending-identity -- --retire-mailbox old@gmail.com --write
 *   npm run db:sending-identity -- --postal-address "Line 1\nLine 2" --write
 *   npm run db:sending-identity:prod -- --warmup --write
 *   npm run db:sending-identity:prod -- --clear-mailbox-error --write
 *
 * A note on `--retire-mailbox`: it forgets the stored credentials and marks the
 * row disconnected, but it does **not** call Google's revoke endpoint. The row
 * itself survives on purpose — every message ever sent points at it, and
 * deleting it would orphan the history. To also withdraw the app's access to
 * that Google account, remove it at myaccount.google.com/permissions.
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { eq } from "drizzle-orm";

import { db } from "../src/server/db";
import { mailboxes, users, workspaces } from "../src/server/db/schema";
import { scopedDb, SYSTEM_ACTOR } from "../src/server/db/scoped";
import { updateWorkspaceSettings } from "../src/server/db/queries/workspace";

const SLUG = process.env.SEED_WORKSPACE_SLUG?.trim();
const WRITE = process.argv.includes("--write");

/** Reads `--flag value`, or undefined when the flag is absent. */
function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} needs a value.`);
  }
  // Written on a command line, so "\n" arrives as two characters. The postal
  // address is the only multi-line value here and it is the whole point of it.
  return value.replace(/\\n/g, "\n").trim();
}

const OWNER_EMAIL = option("owner-email")?.toLowerCase();
const RETIRE = option("retire-mailbox")?.toLowerCase();
const POSTAL_ADDRESS = option("postal-address");
const BOOKING_URL = option("booking-url");
const WARMUP = process.argv.includes("--warmup");
const CLEAR_WARMUP = process.argv.includes("--clear-warmup");
const CLEAR_ERROR = process.argv.includes("--clear-mailbox-error");

/** Collected as we go, so a dry run reads exactly like the real thing. */
const planned: string[] = [];
function plan(line: string): void {
  planned.push(line);
}

function indent(value: string): string {
  return value.replace(/\n/g, "\n" + " ".repeat(20));
}

async function main(): Promise<void> {
  if (WARMUP && CLEAR_WARMUP) {
    throw new Error("--warmup and --clear-warmup contradict each other.");
  }

  const all = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces);

  if (all.length === 0) throw new Error("No workspaces exist.");

  let workspace = all[0]!;
  if (SLUG) {
    const match = all.find((w) => w.slug === SLUG);
    if (!match) {
      throw new Error(
        `No workspace with slug “${SLUG}”. Found: ${all.map((w) => w.slug).join(", ")}`,
      );
    }
    workspace = match;
  } else if (all.length > 1) {
    throw new Error(
      `${all.length} workspaces exist — name one with SEED_WORKSPACE_SLUG. ` +
        `Found: ${all.map((w) => `${w.slug} (${w.name})`).join(", ")}`,
    );
  }

  const data = scopedDb(workspace.id, SYSTEM_ACTOR);

  // ---------------------------------------------------------------- audit ---

  const [settings] = await db
    .select({
      postalAddress: workspaces.postalAddress,
      bookingUrl: workspaces.bookingUrl,
      sendingPaused: workspaces.sendingPaused,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspace.id));

  const people = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(eq(users.workspaceId, workspace.id));

  const boxes = await db
    .select({
      id: mailboxes.id,
      email: mailboxes.email,
      userId: mailboxes.userId,
      status: mailboxes.status,
      warmupStartedAt: mailboxes.warmupStartedAt,
      dailyCap: mailboxes.dailyCap,
      refresh: mailboxes.encryptedRefreshToken,
    })
    .from(mailboxes)
    .where(eq(mailboxes.workspaceId, workspace.id));

  console.log(`\nworkspace          ${workspace.name} (${workspace.slug})`);
  console.log(`  postalAddress    ${indent(settings?.postalAddress ?? "(unset — sends will fail)")}`);
  console.log(`  bookingUrl       ${settings?.bookingUrl ?? "(unset)"}`);
  console.log(`  sendingPaused    ${settings?.sendingPaused}`);

  console.log(`\nusers`);
  for (const person of people) {
    console.log(`  ${person.email}  (${person.role}, name “${person.name ?? "—"}”)`);
  }

  console.log(`\nmailboxes`);
  for (const box of boxes) {
    const owner = people.find((p) => p.id === box.userId);
    console.log(`  ${box.email}  status=${box.status}  cap=${box.dailyCap}`);
    console.log(`    From name      “${owner?.name ?? "—"}” (from users.name)`);
    console.log(`    credentials    ${box.refresh ? "stored" : "none"}`);
    console.log(
      `    warm-up        ${
        box.warmupStartedAt
          ? `started ${box.warmupStartedAt.toISOString().slice(0, 10)}`
          : "OFF — full cap from send one, no ramp"
      }`,
    );
  }

  // ----------------------------------------------------------- the changes ---

  if (OWNER_EMAIL) {
    // Resolve through the mailbox, not through `role`. A workspace seeded by
    // `db:seed` and then adopted at first login has *two* owner rows, and the
    // one that matters is whichever the sending mailbox points at — that is
    // the row `users.name` is read from for the `From` header.
    const sending = boxes.find((b) => b.status !== "disconnected") ?? boxes[0];
    const owners = people.filter((p) => p.role === "owner");
    const owner = sending
      ? people.find((p) => p.id === sending.userId)
      : owners.length === 1
        ? owners[0]
        : undefined;
    if (!owner) {
      throw new Error(
        owners.length > 1
          ? `No mailbox to resolve the identity through, and ${owners.length} owner rows ` +
            `exist: ${owners.map((o) => o.email).join(", ")}. Connect a mailbox first.`
          : "This workspace has no owner row.",
      );
    }
    if (owner.email.toLowerCase() === OWNER_EMAIL) {
      plan(`users.email already “${OWNER_EMAIL}” — nothing to do`);
    } else {
      const clash = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, OWNER_EMAIL));
      if (clash.some((row) => row.id !== owner.id)) {
        throw new Error(
          `Another user row already holds “${OWNER_EMAIL}” — users_email_key is global.`,
        );
      }
      plan(`users.email  “${owner.email}” -> “${OWNER_EMAIL}”`);
      if (WRITE) {
        await db
          .update(users)
          .set({ email: OWNER_EMAIL, updatedAt: new Date() })
          .where(eq(users.id, owner.id));
      }
    }
  }

  if (RETIRE) {
    const box = boxes.find((b) => b.email.toLowerCase() === RETIRE);
    if (!box) {
      plan(`no mailbox “${RETIRE}” in this workspace — nothing to retire`);
    } else if (box.status === "disconnected" && !box.refresh) {
      plan(`mailbox “${RETIRE}” is already retired`);
    } else {
      plan(`mailbox “${box.email}” -> disconnected, stored credentials cleared`);
      if (WRITE) {
        await data.mailboxes.update(
          box.id,
          {
            encryptedAccessToken: null,
            encryptedRefreshToken: null,
            tokenExpiresAt: null,
            status: "disconnected",
            lastError: "Retired: replaced by a new sending address.",
          },
          "mailbox.disconnected",
        );
      }
    }
  }

  if (POSTAL_ADDRESS !== undefined || BOOKING_URL !== undefined) {
    if (POSTAL_ADDRESS !== undefined && POSTAL_ADDRESS !== settings?.postalAddress) {
      plan(`workspace.postalAddress -> ${indent(POSTAL_ADDRESS)}`);
    }
    if (BOOKING_URL !== undefined && BOOKING_URL !== settings?.bookingUrl) {
      plan(`workspace.bookingUrl -> ${BOOKING_URL}`);
    }
    if (WRITE) {
      await updateWorkspaceSettings(workspace.id, {
        ...(POSTAL_ADDRESS !== undefined ? { postalAddress: POSTAL_ADDRESS } : {}),
        ...(BOOKING_URL !== undefined ? { bookingUrl: BOOKING_URL } : {}),
      });
    }
  }

  if (CLEAR_ERROR) {
    // Only credentials can make a mailbox sendable again, so this refuses to
    // "fix" a row that has none — otherwise it would flip the status to healthy
    // and the next send would fail for the real reason all over again.
    const stuck = boxes.filter((b) => b.status === "degraded");
    if (stuck.length === 0) plan("no degraded mailbox — nothing to clear");

    for (const box of stuck) {
      if (!box.refresh) {
        plan(`mailbox “${box.email}” is degraded with no stored credentials — reconnect it instead`);
        continue;
      }
      plan(`mailbox “${box.email}” degraded -> healthy, lastError cleared`);
      if (WRITE) {
        await data.mailboxes.update(
          box.id,
          { status: "healthy", lastError: null },
          "mailbox.tokens_stored",
        );
      }
    }
  }

  if (WARMUP || CLEAR_WARMUP) {
    // Only mailboxes that can actually send. Starting the clock on a retired
    // row would mean the ramp had silently "already happened" if it were ever
    // reconnected.
    const live = boxes.filter((b) => b.status !== "disconnected");
    if (live.length === 0) plan("no connected mailbox to set warm-up on");

    for (const box of live) {
      const already = Boolean(box.warmupStartedAt);
      if (WARMUP && already) {
        plan(`mailbox “${box.email}” warm-up already running — left alone`);
        continue;
      }
      if (CLEAR_WARMUP && !already) {
        plan(`mailbox “${box.email}” warm-up already off — nothing to do`);
        continue;
      }
      plan(
        `mailbox “${box.email}” warm-up -> ${WARMUP ? "starts today (day 1 = 10 sends, +5/day)" : "off (full cap)"}`,
      );
      if (WRITE) {
        await data.mailboxes.update(
          box.id,
          { warmupStartedAt: WARMUP ? new Date() : null },
          WARMUP ? "mailbox.warmup_started" : "mailbox.warmup_cleared",
        );
      }
    }
  }

  // ---------------------------------------------------------------- report ---

  console.log("");
  if (planned.length === 0) {
    console.log("No changes requested — audit only.");
    return;
  }
  console.log(WRITE ? "applied:" : "dry run — pass --write to apply:");
  for (const line of planned) console.log(`  ${line}`);
}

// Not top-level `await`: tsx transforms these scripts to CJS, which rejects it.
main()
  .then(async () => {
    const { sql: connection } = await import("../src/server/db");
    await connection.end({ timeout: 5 });
  })
  .catch((error: unknown) => {
    console.error("\nset-sending-identity failed:", error);
    process.exitCode = 1;
  });
