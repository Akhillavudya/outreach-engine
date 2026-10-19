import { afterEach, describe, expect, it, vi } from "vitest";

import { Readable } from "node:stream";
import { text } from "node:stream/consumers";

import {
  filterLines,
  isTransactionTimeoutLine,
  maintenanceUrl,
  resolvePgTool,
  supportsTransactionTimeout,
  urlForTool,
} from "../../scripts/pg";

afterEach(() => vi.unstubAllEnvs());

describe("native PostgreSQL maintenance", () => {
  it("preserves a remote host, port and TLS settings when selecting a restore database", () => {
    const result = new URL(
      urlForTool(
        "postgresql://user:password@ep-test.neon.tech:5432/neondb?sslmode=require&channel_binding=require",
        "scratch",
      ),
    );
    expect(result.hostname).toBe("ep-test.neon.tech");
    expect(result.port).toBe("5432");
    expect(result.pathname).toBe("/scratch");
    expect(result.searchParams.get("sslmode")).toBe("require");
    expect(result.searchParams.get("channel_binding")).toBe("require");
  });

  it("requires an explicit direct endpoint for pooled Neon backups", () => {
    expect(() =>
      maintenanceUrl({
        DATABASE_URL: "postgresql://user:password@ep-test-pooler.neon.tech/neondb",
      }),
    ).toThrow("DIRECT_DATABASE_URL");
    expect(
      maintenanceUrl({
        DATABASE_URL: "postgresql://user:password@ep-test-pooler.neon.tech/neondb",
        DIRECT_DATABASE_URL:
          "postgresql://user:password@ep-test.neon.tech/neondb?sslmode=require",
      }),
    ).toContain("@ep-test.neon.tech");
  });

  it("uses the native connection when the optional direct URL is blank", () => {
    expect(
      maintenanceUrl({
        DATABASE_URL: "postgresql://localhost:5432/dev",
        DIRECT_DATABASE_URL: "",
      }),
    ).toBe("postgresql://localhost:5432/dev");
  });

  it("fails for an invalid configured tool instead of falling back to another target", async () => {
    vi.stubEnv("PG_DUMP", "outreach-missing-pg-dump-test-executable");
    await expect(resolvePgTool("pg_dump")).rejects.toThrow(
      "Cannot run configured pg_dump",
    );
  });

  it("drops only the transaction_timeout setting, even when a chunk splits it", async () => {
    const script = [
      "BEGIN;",
      "SET lock_timeout = 0;",
      "SET transaction_timeout = 0;",
      "CREATE TABLE t (note text DEFAULT 'SET transaction_timeout = 0;');",
      "COMMIT;",
    ].join("\n");
    const chunks = [script.slice(0, 40), script.slice(40, 45), script.slice(45)];
    const output = await text(
      Readable.from(chunks.map((chunk) => Buffer.from(chunk))).pipe(
        filterLines((line) => !isTransactionTimeoutLine(line)),
      ),
    );
    expect(output).toBe(
      [
        "BEGIN;",
        "SET lock_timeout = 0;",
        "CREATE TABLE t (note text DEFAULT 'SET transaction_timeout = 0;');",
        "COMMIT;",
      ].join("\n"),
    );
  });

  it("knows transaction_timeout arrived in PostgreSQL 17", () => {
    expect(supportsTransactionTimeout(160015)).toBe(false);
    expect(supportsTransactionTimeout(170000)).toBe(true);
  });
});
