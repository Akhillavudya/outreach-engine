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
    },
  },
  {
    // Typed clients are where fetch is allowed to live.
    files: ["src/server/clients/**/*.ts"],
    rules: { "no-restricted-syntax": "off" },
  },
  prettier,
]);

export default eslintConfig;
