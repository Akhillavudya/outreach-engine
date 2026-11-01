import { z } from "zod";

/**
 * Runtime environment contract. Parsed once at module load so a misconfigured
 * deploy fails at boot instead of at the first request that needs the value.
 *
 * Rules:
 *  - Anything required to *start* the process is required here.
 *  - Anything that gates an optional feature is `.optional()`, and the feature
 *    must check for it explicitly rather than assuming it exists.
 *  - Nothing in this file may be imported from a client component. Client-safe
 *    values live in `clientEnv` and must be statically referenced as
 *    `process.env.NEXT_PUBLIC_*` so Next can inline them.
 */

const nodeEnv = z.enum(["development", "test", "production"]);

/** Base64-encoded 32-byte key, used for AES-256-GCM at-rest encryption. */
const base64Key32 = z.string().refine((v) => Buffer.from(v, "base64").length === 32, {
  message: "must be a base64-encoded 32-byte key (generate: openssl rand -base64 32)",
});

const serverSchema = z.object({
  NODE_ENV: nodeEnv.default("development"),

  // --- Database -----------------------------------------------------------
  /** Pooled connection, used by the app. */
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  /** Unpooled connection, used by drizzle-kit migrations. Falls back to DATABASE_URL. */
  DIRECT_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),

  // --- Auth ---------------------------------------------------------------
  AUTH_SECRET: z.string().min(32, "generate with: openssl rand -base64 32"),
  AUTH_GOOGLE_ID: z.string().min(1).optional(),
  AUTH_GOOGLE_SECRET: z.string().min(1).optional(),
  AUTH_URL: z.url().optional(),

  // --- Crypto -------------------------------------------------------------
  /** Encrypts stored OAuth tokens (mailbox access/refresh). */
  ENCRYPTION_KEY: base64Key32,
  /** HMAC key for one-click unsubscribe tokens. */
  UNSUBSCRIBE_SECRET: z.string().min(32),

  // --- LLM provider -------------------------------------------------------
  /**
   * Free-tier default is Gemini: it has a no-credit-card free quota, which
   * Anthropic does not. The personalisation service talks to an `LlmProvider`
   * interface (Phase 4), so this only selects the implementation.
   */
  LLM_PROVIDER: z.enum(["gemini", "anthropic", "ollama"]).default("gemini"),
  GEMINI_API_KEY: z.string().min(1).optional(),
  /**
   * Additional Gemini keys, tried in order when an earlier one is out of quota.
   *
   * Separated by commas, whitespace or newlines, so a list pasted out of a
   * password manager works without reformatting. `GEMINI_API_KEY` stays the
   * first key when both are set, which keeps every existing deployment's
   * behaviour identical until a second key is actually added.
   *
   * This exists because the free tier's ceiling is a *daily* request count per
   * project, not a rate: once it is reached, waiting does not help and every
   * generation for the rest of the day fails. A second project's key is the
   * only thing that does help, so the provider needs more than one to reach
   * for. See `src/server/clients/llm/gemini-keys.ts`.
   */
  GEMINI_API_KEYS: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-2.5-flash"),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5"),
  OLLAMA_BASE_URL: z.url().default("http://localhost:11434"),
  OLLAMA_MODEL: z.string().default("llama3.1:8b"),

  // --- Lead sources (all optional; adapters self-disable without a key) ----
  /*
   * The OpenStreetMap variables left with the `places` adapter: it searched for
   * local businesses by category and city, which is not a question this system
   * asks any more. `lead_source` still carries the enum values below, because
   * the schema keeps that promise even where no adapter does.
   */
  APOLLO_API_KEY: z.string().min(1).optional(),
  HUNTER_API_KEY: z.string().min(1).optional(),

  // --- Email verification -------------------------------------------------
  /**
   * Which {@link EmailVerifier} an import uses when the caller does not name
   * one. `dns` is free and unlimited; `hunter` costs a credit per address and
   * answers questions DNS cannot (`catch_all`, a real mailbox check).
   *
   * Defaults to `dns` on purpose — see `leads/verification/registry.ts` for
   * why setting `HUNTER_API_KEY` must not silently change what an import costs.
   */
  EMAIL_VERIFIER: z.enum(["dns", "hunter"]).default("dns"),

  // --- Transactional email ------------------------------------------------
  /**
   * Must be a different sending domain than outreach (Section 2). Optional:
   * without it, internal alerts degrade to in-app + log only.
   */
  RESEND_API_KEY: z.string().min(1).optional(),
  TRANSACTIONAL_FROM: z.email().optional(),

  // --- Integrations -------------------------------------------------------
  CALCOM_WEBHOOK_SECRET: z.string().min(1).optional(),

  // --- Observability ------------------------------------------------------
  SENTRY_DSN: z.url().optional(),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),

  // --- Worker -------------------------------------------------------------
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
});

const clientSchema = z.object({
  NEXT_PUBLIC_APP_URL: z.url(),
});

/**
 * Cross-field rules that a per-field schema cannot express. Keeping them here
 * means a deploy with LLM_PROVIDER=anthropic and no key fails at boot, not on
 * the first generation job three hours later.
 */
function checkProviderKeys(v: z.infer<typeof serverSchema>, ctx: z.RefinementCtx) {
  // Either variable satisfies this: a deployment may carry its whole pool in
  // GEMINI_API_KEYS and never set the singular form.
  if (
    v.LLM_PROVIDER === "gemini" &&
    !v.GEMINI_API_KEY &&
    !(v.GEMINI_API_KEYS ?? "").trim()
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["GEMINI_API_KEY"],
      message:
        "required when LLM_PROVIDER=gemini — set GEMINI_API_KEY, or several in GEMINI_API_KEYS (free key: https://aistudio.google.com/apikey)",
    });
  }
  if (v.LLM_PROVIDER === "anthropic" && !v.ANTHROPIC_API_KEY) {
    ctx.addIssue({
      code: "custom",
      path: ["ANTHROPIC_API_KEY"],
      message: "required when LLM_PROVIDER=anthropic",
    });
  }
  if (v.EMAIL_VERIFIER === "hunter" && !v.HUNTER_API_KEY) {
    ctx.addIssue({
      code: "custom",
      path: ["HUNTER_API_KEY"],
      message:
        "required when EMAIL_VERIFIER=hunter (key: https://hunter.io/api-keys). Unset EMAIL_VERIFIER to fall back to the free DNS check.",
    });
  }
  if (Boolean(v.AUTH_GOOGLE_ID) !== Boolean(v.AUTH_GOOGLE_SECRET)) {
    ctx.addIssue({
      code: "custom",
      path: ["AUTH_GOOGLE_SECRET"],
      message: "AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET must be set together",
    });
  }
  if (v.RESEND_API_KEY && !v.TRANSACTIONAL_FROM) {
    ctx.addIssue({
      code: "custom",
      path: ["TRANSACTIONAL_FROM"],
      message: "required when RESEND_API_KEY is set",
    });
  }
}

export type ServerEnv = z.infer<typeof serverSchema> & {
  DIRECT_DATABASE_URL: string;
};
export type ClientEnv = z.infer<typeof clientSchema>;

function format(error: z.ZodError): string {
  return error.issues
    .map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("\n");
}

/** Raw, unparsed environment. `process.env` is assignable to this. */
export type RawEnv = Record<string, string | undefined>;

/**
 * A blank line in a .env file (`APOLLO_API_KEY=`) arrives as `""`, not
 * `undefined`, which would make every `.optional()` field fail and every
 * `.default()` field skip its default. Treat blank as absent — that is what
 * the person editing the file meant.
 */
function normalise(raw: RawEnv): RawEnv {
  const out: RawEnv = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" && value.trim() === "") continue;
    out[key] = value;
  }
  return out;
}

/** Exported for tests: parse an arbitrary record instead of `process.env`. */
export function parseServerEnv(raw: RawEnv): ServerEnv {
  const result = serverSchema.superRefine(checkProviderKeys).safeParse(normalise(raw));
  if (!result.success) {
    throw new Error(`Invalid server environment:\n${format(result.error)}`);
  }
  return {
    ...result.data,
    DIRECT_DATABASE_URL: result.data.DIRECT_DATABASE_URL ?? result.data.DATABASE_URL,
  };
}

export function parseClientEnv(raw: RawEnv): ClientEnv {
  const result = clientSchema.safeParse(normalise(raw));
  if (!result.success) {
    throw new Error(`Invalid client environment:\n${format(result.error)}`);
  }
  return result.data;
}

/**
 * Client-safe values. Referenced statically so the Next compiler inlines them
 * into the browser bundle.
 */
export const clientEnv: ClientEnv = parseClientEnv({
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
});

let cached: ServerEnv | null = null;

/**
 * Server-only environment. Lazy so that importing a module that merely
 * *references* server env from a client-rendered path does not throw during
 * the build's static analysis pass.
 */
export function serverEnv(): ServerEnv {
  if (typeof window !== "undefined") {
    throw new Error("serverEnv() was called in the browser. Use clientEnv instead.");
  }
  cached ??= parseServerEnv(process.env);
  return cached;
}

/** Test hook: forget the memoised parse so a new process.env can be read. */
export function resetServerEnvCache(): void {
  cached = null;
}
