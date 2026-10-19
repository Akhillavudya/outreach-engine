import "./load-env";

import postgres from "postgres";

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to Neon or native PostgreSQL.");
  const target = new URL(url);
  console.log(`Database: ${target.hostname}:${target.port || "5432"}${target.pathname}`);
  const sql = postgres(url, { max: 1, connect_timeout: 15 });
  try {
    const [result] =
      await sql`select current_database() as database, version() as version`;
    console.log(result);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Database check failed");
  process.exitCode = 1;
});
