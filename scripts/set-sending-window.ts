/**
 * Audits — and optionally changes — *when* a mailbox is allowed to send.
 *
 * Four fields decide this, and three of them are meaningless without the
 * fourth: `windowStart` and `windowEnd` are minutes from midnight **in
 * `mailboxes.timezone`**, and `sendingDays` are ISO weekdays in that same zone.
 * A mailbox left on the default `UTC` therefore sends at hours nobody chose —
 * "09:00" means 14:30 in Kolkata — and the mistake is invisible, because
 * nothing errors: the enrolment is simply parked until the window opens
 * (`src/server/campaigns/tick.ts:386`).
 *
 * That parking is also why this matters more than it looks. The window has to
 * fall inside the hours the *worker host* is actually awake. If it does not,
 * every tick parks the enrolment again and nothing is ever sent, with no error
 * and no visible difference from a healthy campaign.
 *
 * Campaigns may narrow this further (`campaigns.windowStart`), and a lead with
 * its own `timezone` is evaluated in that zone instead
 * (`src/server/sending/window.ts:31`). This script sets the mailbox default
 * that both of those fall back to.
 *
 * With no flags it only reports, so it is safe to run anywhere.
 *
 *   npm run db:sending-window
 *   npm run db:sending-window:prod -- --timezone Asia/Kolkata --window 10:00-22:00 --write
 *   npm run db:sending-window:prod -- --days 1,2,3,4,5 --daily-cap 50 --write
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { eq } from "drizzle-orm";

import { db } from "../src/server/db";
import { mailboxes, workspaces } from "../src/server/db/schema";
import { scopedDb, SYSTEM_ACTOR } from "../src/server/db/scoped";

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
  return value.trim();
}

/** `10:00` or `600` -> 600. Rejects anything that is not a real time of day. */
function minutes(value: string, label: string): number {
  const clock = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (clock && Number(clock[2]) > 59) {
    throw new Error(`${label} has more than 59 minutes: “${value}”.`);
  }
  const total = clock
    ? Number(clock[1]) * 60 + Number(clock[2])
    : Number.parseInt(value, 10);
  if (!Number.isInteger(total) || total < 0 || total > 1440) {
    throw new Error(
      `${label} must be HH:MM or minutes from midnight, got “${value}”.`,
    );
  }
  return total;
}

/** 600 -> "10:00", for a report an operator can read without arithmetic. */
function asClock(total: number): string {
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

const TIMEZONE = option("timezone");
const WINDOW = option("window");
const DAYS = option("days");
const DAILY_CAP = option("daily-cap");

/** Collected as we go, so a dry run reads exactly like the real thing. */
const planned: string[] = [];
function plan(line: string): void {
  planned.push(line);
}

async function main(): Promise<void> {
  if (TIMEZONE !== undefined) {
    // Node validates against the real tz database, so a typo like "IST" or
    // "Asia/Calcutta " is caught here rather than stored as a string the send
    // path cannot resolve.
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE });
    } catch {
      throw new Error(`“${TIMEZONE}” is not a known IANA time zone.`);
    }
  }

  let start: number | undefined;
  let end: number | undefined;
  if (WINDOW !== undefined) {
    const halves = WINDOW.split("-");
    if (halves.length !== 2) {
      throw new Error(`--window must look like 10:00-22:00, got “${WINDOW}”.`);
    }
    start = minutes(halves[0]!, "--window start");
    end = minutes(halves[1]!, "--window end");
    if (start >= end) {
      throw new Error("The window must end after it starts.");
    }
  }

  let days: number[] | undefined;
  if (DAYS !== undefined) {
    const parsed = DAYS.split(",").map((part) => {
      const day = Number.parseInt(part.trim(), 10);
      if (!Number.isInteger(day) || day < 1 || day > 7) {
        throw new Error(`--days takes ISO weekdays 1-7, got “${DAYS}”.`);
      }
      return day;
    });
    days = [...new Set(parsed)].sort((a, b) => a - b);
    if (days.length === 0) throw new Error("--days needs at least one day.");
  }

  let cap: number | undefined;
  if (DAILY_CAP !== undefined) {
    cap = Number.parseInt(DAILY_CAP, 10);
    // 200 is the ceiling the settings form enforces; a Google Workspace account
    // starts bouncing well below its own published limit.
    if (!Number.isInteger(cap) || cap < 0 || cap > 200) {
      throw new Error(`--daily-cap must be 0-200, got “${DAILY_CAP}”.`);
    }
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
  const boxes = await db
    .select({
      id: mailboxes.id,
      email: mailboxes.email,
      status: mailboxes.status,
      timezone: mailboxes.timezone,
      windowStart: mailboxes.windowStart,
      windowEnd: mailboxes.windowEnd,
      sendingDays: mailboxes.sendingDays,
      dailyCap: mailboxes.dailyCap,
    })
    .from(mailboxes)
    .where(eq(mailboxes.workspaceId, workspace.id));

  console.log(`workspace   ${workspace.name} (${workspace.slug})`);
  console.log("");

  if (boxes.length === 0) {
    console.log(
      "No mailboxes in this workspace — connect one in /settings first.",
    );
    return;
  }

  for (const box of boxes) {
    console.log(`mailbox     ${box.email}  [${box.status}]`);
    console.log(`  timezone  ${box.timezone}`);
    console.log(
      `  window    ${asClock(box.windowStart)}-${asClock(box.windowEnd)}` +
        ` (${box.windowStart}-${box.windowEnd})`,
    );
    console.log(`  days      ${box.sendingDays.join(",")}`);
    console.log(`  dailyCap  ${box.dailyCap}`);
    console.log("");

    const patch: Record<string, unknown> = {};

    if (TIMEZONE !== undefined && TIMEZONE !== box.timezone) {
      plan(`${box.email}: timezone ${box.timezone} -> ${TIMEZONE}`);
      patch.timezone = TIMEZONE;
    }
    if (start !== undefined && end !== undefined) {
      if (start !== box.windowStart || end !== box.windowEnd) {
        plan(
          `${box.email}: window ${asClock(box.windowStart)}-${asClock(box.windowEnd)}` +
            ` -> ${asClock(start)}-${asClock(end)}`,
        );
        patch.windowStart = start;
        patch.windowEnd = end;
      }
    }
    if (days !== undefined && days.join(",") !== box.sendingDays.join(",")) {
      plan(
        `${box.email}: days ${box.sendingDays.join(",")} -> ${days.join(",")}`,
      );
      patch.sendingDays = days;
    }
    if (cap !== undefined && cap !== box.dailyCap) {
      plan(`${box.email}: dailyCap ${box.dailyCap} -> ${cap}`);
      patch.dailyCap = cap;
    }

    if (WRITE && Object.keys(patch).length > 0) {
      await data.mailboxes.update(box.id, patch, "mailbox.settings_updated");
    }
  }

  if (planned.length === 0) {
    console.log("No changes requested — audit only.");
    return;
  }

  console.log(WRITE ? "Written:" : "Would change (re-run with --write):");
  for (const line of planned) console.log(`  ${line}`);
}

main()
  .then(async () => {
    const { sql: connection } = await import("../src/server/db");
    await connection.end();
  })
  .catch(async (error: unknown) => {
    console.error(error);
    const { sql: connection } = await import("../src/server/db");
    await connection.end();
    process.exitCode = 1;
  });
