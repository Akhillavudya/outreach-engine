import { defineConfig, devices } from "@playwright/test";

// Also loads `.env.local` into this process — see the note at the top of that
// file. Next loads it for the server it starts; nothing loads it for the suite.
import { CALCOM_E2E_SECRET } from "./tests/e2e/fixtures/critical-path";

const baseURL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";

/**
 * Two layers, and the second is the one Phase 10 added.
 *
 * `smoke`, `auth`, `leads*` and `analytics` guard the shell and the console —
 * that pages render, that the grid works from the keyboard, that a route does
 * not throw. `critical-path.spec.ts` walks `PLAN.md` §2's whole path in one
 * test: import → enrol → send → reply → meeting. The parts with no user
 * interface run through `tests/e2e/fixtures/job-runner.ts`, which executes the
 * worker's own handlers against a faked Gmail.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : [["list"]],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // Runs against a production build so e2e failures reflect what ships.
    command: "npm run start -- --port 3000 --hostname 127.0.0.1",
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // The Cal.com receiver refuses to accept an unsigned booking, so the
    // meeting step needs the server and the suite to agree on one secret.
    env: { CALCOM_WEBHOOK_SECRET: CALCOM_E2E_SECRET },
  },
});
