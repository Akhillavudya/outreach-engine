import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * `server-only` throws unless it is resolved under React's `react-server`
 * condition, which Vitest does not set. Aliasing it to a no-op lets server
 * modules be imported directly by tests while the real guard stays in place
 * for the Next build.
 */
const serverOnlyShim = fileURLToPath(
  new URL("./tests/setup/server-only.ts", import.meta.url),
);

const resolve = {
  tsconfigPaths: true,
  alias: { "server-only": serverOnlyShim },
} as const;

/**
 * Two projects, split by what they need to run:
 *
 *  - `unit` is hermetic. It must pass on a clean clone with no Docker, no
 *    database, no network. This is what `npm run test` runs.
 *  - `integration` talks to a real Postgres (Section 2 forbids a mocked DB)
 *    and migrates the throwaway `outreach_test` database first.
 */
export default defineConfig({
  test: {
    globals: false,
    passWithNoTests: false,
    projects: [
      {
        resolve,
        test: {
          name: "unit",
          environment: "node",
          include: ["src/**/*.test.ts", "tests/unit/**/*.test.ts"],
          setupFiles: ["./tests/setup/unit.ts"],
        },
      },
      {
        resolve,
        test: {
          name: "integration",
          environment: "node",
          include: ["tests/integration/**/*.test.ts"],
          globalSetup: ["./tests/setup/integration-global.ts"],
          setupFiles: ["./tests/setup/integration.ts"],
          // One shared database: parallel files would race on truncation.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts", "src/**/*.tsx"],
      exclude: ["src/**/*.test.ts", "src/components/ui/**"],
    },
  },
});
