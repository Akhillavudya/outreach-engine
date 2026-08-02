import "server-only";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { serverEnv } from "@/env";
import * as schema from "./schema";

/**
 * Process-wide Postgres connection.
 *
 * Cached on `globalThis` because Next's dev server re-evaluates modules on
 * every hot reload, and a fresh pool per reload exhausts Postgres connections
 * within a few minutes of editing.
 *
 * Note this is the *unscoped* handle. Application code must not import it
 * directly to read tenant data — Phase 1 adds `scopedDb(workspaceId)`, which
 * is the only sanctioned path to a tenant table.
 */

type Sql = ReturnType<typeof postgres>;
type Database = ReturnType<typeof drizzle<typeof schema>>;

const globalForDb = globalThis as unknown as {
  __outreachSql?: Sql;
  __outreachDb?: Database;
};

function createSql(): Sql {
  const env = serverEnv();
  return postgres(env.DATABASE_URL, {
    max: env.NODE_ENV === "production" ? 10 : 3,
    idle_timeout: 20,
    connect_timeout: 10,
    // Section 0 rule 6: nothing that touches the network is allowed to hang.
    max_lifetime: 60 * 30,
    onnotice: () => {},
  });
}

export const sql: Sql = globalForDb.__outreachSql ?? createSql();
export const db: Database =
  globalForDb.__outreachDb ?? drizzle(sql, { schema, casing: "snake_case" });

if (process.env.NODE_ENV !== "production") {
  globalForDb.__outreachSql = sql;
  globalForDb.__outreachDb = db;
}

export type { Database };
export { schema };
