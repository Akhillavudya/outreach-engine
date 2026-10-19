import { existsSync, readFileSync } from "node:fs";

/**
 * Shared test environment. Used by both the per-worker setup file and the
 * global setup that runs migrations, so the two can never disagree about which
 * database a test run touches.
 */

const FAKE_KEY_32 = Buffer.alloc(32, 7).toString("base64");

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (!key || process.env[key] !== undefined) continue;
    const value = (rawValue ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value !== "") process.env[key] = value;
  }
}

loadEnvFile(".env.test.local");

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://outreach:outreach@127.0.0.1:5432/outreach_test";

/** Points the process at the throwaway test database and fills in fake secrets. */
export function applyTestEnv(): void {
  loadEnvFile(".env.test.local");

  // NODE_ENV is set to "test" by Vitest itself and is read-only in Next's types.
  // Assigned, not defaulted: an integration run must never reach dev data.
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.DIRECT_DATABASE_URL = TEST_DATABASE_URL;
  process.env.AUTH_SECRET ??= FAKE_KEY_32;
  process.env.ENCRYPTION_KEY ??= FAKE_KEY_32;
  process.env.UNSUBSCRIBE_SECRET ??= FAKE_KEY_32;
  // Phase 8's webhook route answers 503 without this, so the integration test
  // that posts a signed Cal.com delivery needs it present.
  process.env.CALCOM_WEBHOOK_SECRET ??= "test-calcom-secret";
  process.env.LLM_PROVIDER ??= "ollama";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
}
