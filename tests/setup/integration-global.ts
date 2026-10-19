import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import { applyTestEnv, TEST_DATABASE_URL } from "./env";

/**
 * Runs once for the whole integration run: brings the test database up to the
 * current migration head.
 *
 * The suite tests migrations as they will actually be applied in production
 * rather than a `push`-ed approximation of the schema, so a migration that is
 * valid in Drizzle's model but invalid as SQL fails here rather than on deploy.
 */
export async function setup(): Promise<void> {
  applyTestEnv();

  const sql = postgres(TEST_DATABASE_URL, { max: 1, connect_timeout: 10 });
  try {
    await sql`select 1`;
  } catch (error) {
    await sql.end({ timeout: 5 });
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Integration tests need a separate PostgreSQL test database.\n` +
        `Set TEST_DATABASE_URL in .env.test.local to native PostgreSQL or an isolated Neon test database.\n` +
        `Underlying error: ${reason}`,
    );
  }

  try {
    await migrate(drizzle(sql), { migrationsFolder: "./drizzle" });
  } finally {
    await sql.end({ timeout: 5 });
  }
}
