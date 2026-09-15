import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import prettier from "eslint-config-prettier/flat";

const eslintConfig = defineConfig([
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
    "drizzle/**",
    "next-env.d.ts",
    // Throwaway probes, gitignored — not application code.
    "scripts/__*",
    // Retired files kept only so a deletion is recoverable. They are snapshots
    // of code that already left the tree, so linting them reports problems
    // nobody can act on without un-retiring the file.
    ".backups/**",
  ]),
  ...nextVitals,
  ...nextTs,
  {
    // Section 0 rule 8: type safety is non-negotiable.
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-restricted-syntax": [
        "error",
        {
          // Section 0 rule 6: no bare fetch in application code.
          selector: "CallExpression[callee.name='fetch']",
          message:
            "No bare fetch. Route network calls through a typed client in src/server/clients/ with timeout, retry, and error mapping.",
        },
      ],
      // Section 0 rule 9: tenant data is reachable only through scopedDb().
      // The unscoped handle exists — it has to, for migrations, auth, and the
      // health probe — so the rule is what keeps it from leaking outward.
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@/server/db",
              importNames: ["db", "sql"],
              message:
                "No unscoped database handle in application code. Use scopedDb(workspaceId) from @/server/db/scoped, which applies the workspace filter for you.",
            },
          ],
          patterns: [
            {
              group: ["@/server/db/schema", "@/server/db/schema/*"],
              message:
                "Import tables through the scoped data layer rather than querying them directly. If you genuinely need the table object (a migration, a repository function), put that code under src/server/db/.",
            },
          ],
        },
      ],
    },
  },
  {
    // Typed clients are where fetch is allowed to live.
    files: ["src/server/clients/**/*.ts"],
    rules: { "no-restricted-syntax": "off" },
  },
  {
    // The data layer itself, the auth adapter, migrations, seeds and tests are
    // the sanctioned holders of the unscoped handle. Everything else goes
    // through scopedDb.
    files: [
      "src/server/db/**/*.ts",
      "src/server/auth/**/*.ts",
      "scripts/**/*.ts",
      "tests/**/*.ts",
      "drizzle.config.ts",
    ],
    rules: { "no-restricted-imports": "off" },
  },
  {
    // Playwright's fixture API hands each fixture a callback named `use`, which
    // the React Hooks rules see as React's `use` and then object to on every
    // count: called inside a try/finally, and from a function that is not a
    // component. There is no React in these files at all — the rule is matching
    // on the name alone.
    files: ["tests/e2e/**/*.ts"],
    rules: { "react-hooks/rules-of-hooks": "off" },
  },
  prettier,
]);

export default eslintConfig;
