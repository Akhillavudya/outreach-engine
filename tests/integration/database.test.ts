import { afterAll, describe, expect, it } from "vitest";

import { buildHealthReport } from "@/server/health";

/**
 * Proves the Phase 0 database wiring against a real Postgres — not a mock.
 * Section 2 requires integration tests to run against real Postgres, and the
 * things being checked here (citext, extension availability, the migration
 * ledger) have no meaningful mocked equivalent.
 */

const { sql } = await import("@/server/db");

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

describe("database", () => {
  it("connects and answers a trivial query", async () => {
    const rows = await sql<{ answer: number }[]>`select 1 as answer`;
    expect(rows[0]?.answer).toBe(1);
  });

  it("has the extensions the data model depends on", async () => {
    const rows = await sql<{ extname: string }[]>`
      select extname from pg_extension where extname in ('citext', 'pgcrypto')
    `;
    const names = rows.map((r) => r.extname).sort();
    expect(names).toEqual(["citext", "pgcrypto"]);
  });

  it("compares citext case-insensitively, which lead dedupe relies on", async () => {
    const rows = await sql<{ same: boolean }[]>`
      select ('Ops@Example.com'::citext = 'ops@example.com'::citext) as same
    `;
    expect(rows[0]?.same).toBe(true);
  });

  it("records applied migrations in the drizzle ledger", async () => {
    const rows = await sql<{ count: string }[]>`
      select count(*)::text as count from drizzle.__drizzle_migrations
    `;
    expect(Number(rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(1);
  });

  it("reports a healthy database through the health probe", async () => {
    const report = await buildHealthReport({
      pingDatabase: async () => {
        await sql`select 1`;
      },
      pingQueue: async () => ({ status: "not_configured" }),
      pingWorker: async () => ({ status: "not_configured" }),
      pingMailboxes: async () => ({ status: "not_configured" }),
    });

    expect(report.status).toBe("ok");
    expect(report.components.database.status).toBe("up");
  });
});
