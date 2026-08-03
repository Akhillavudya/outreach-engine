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
 * Note this is the *unscoped* handle, and it stays inside `src/server/db/`.
 * `scopedDb(workspaceId)` in `./scoped` is the only sanctioned path to a
 * tenant table from application code; the `no-restricted-imports` rule in
 * `eslint.config.mjs` is what keeps that true as the codebase grows.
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

/**
 * Liveness probe for `/api/health`.
 *
 * Exported from here so the route handler does not need the raw `sql` tag —
 * the health check is the one caller outside this module that legitimately
 * needs to touch the connection, and it needs exactly this much of it.
 */
export async function pingDatabase(): Promise<void> {
  await sql`select 1`;
}

/**
 * Closes the pool.
 *
 * Exported for the worker's graceful shutdown: it is a long-lived process that
 * owns its exit, unlike the app, and it must not leave a connection open while
 * the platform waits to reap it. Exported from here rather than having the
 * worker reach for the raw `sql` tag, which the lint rule rightly forbids.
 */
export async function closeDatabase(): Promise<void> {
  await sql.end({ timeout: 5 });
}

export type { Database };
export { schema };
