# Decisions

Deviations from `PLAN.md` and choices it left open. `PLAN.md` §2 says the
architecture decisions are fixed, so every departure is recorded here with a
reason rather than made silently.

---

## D1 — Next.js 16, not 15

**`PLAN.md` §2 says:** Next.js 15 (App Router).

**Built:** Next.js 16.2.12.

`create-next-app@latest` now ships 16, which is the current stable. Everything
the plan actually pins — App Router, React Server Components by default, client
components only where interactivity requires it — is unchanged between 15 and
16. `next-auth@5.0.0-beta.32` declares `next: ^14 || ^15 || ^16`, so Phase 1's
auth work is unaffected.

Deliberately downgrading to 15 would mean opting into a version that stops
receiving fixes sooner, for no behavioural gain.

---

## D2 — Free-tier services throughout

**`PLAN.md` §2 names:** Neon/Supabase, Anthropic, Google Places, Apollo, Hunter,
Resend, Sentry, Railway/Fly.

**Built:** free equivalents for all of them. Rationale, trade-offs, and the
capability cost of each swap are in [`FREE_TIER.md`](./FREE_TIER.md).

The important structural consequence: the LLM is behind an `LlmProvider`
interface and lead sourcing is behind the `LeadSource` interface `PLAN.md` §3.1
already specifies, so switching to a paid provider later is a config change,
not a rewrite.

---

## D3 — Phase 0 ran before Phase 1

**Requested:** start at Phase 1.

**Built:** Phase 0 first, then Phase 1.

The repository contained only `PLAN.md`. Phase 1 (schema, tenancy, auth) has
nothing to attach to without the Phase 0 scaffold. Both phases are committed
separately, with the commit messages `PLAN.md` §8 specifies.

---

## D4 — Docker Compose instead of Testcontainers

**`PLAN.md` §2 says:** Vitest integration tests against real Postgres via
Testcontainers **or** a `test` schema.

**Built:** a separate `outreach_test` **database** in the same Compose Postgres,
created by `scripts/init-db.sql`, migrated by Vitest's `globalSetup`.

A separate database rather than a schema, so a test run that drops or truncates
cannot reach dev data. Compose rather than Testcontainers because Docker is
already running for local dev — this removes a dependency and several seconds
per run without weakening the guarantee that tests hit real Postgres.

---

## D5 — Extensions live in migration 0000

`scripts/init-db.sql` installs `citext` and `pgcrypto` when the local Docker
volume is first created. A hosted database (Neon, a CI service container) never
runs that file, so migration `0000_init_extensions.sql` installs them again,
idempotently. Every environment reaches the same starting state by the same
path.

---

## D6 — `npm run test` is unit-only

`npm run test` runs the `unit` project alone: no Docker, no database, no
network, and an unroutable `DATABASE_URL` so a test that quietly reaches for
Postgres fails loudly rather than silently hitting dev data.

`PLAN.md` §8 Phase 0's Definition of Done requires `npm run test` to pass on a
clean clone; that is only honest if the command does not require a running
container. Integration tests are `npm run test:integration`, and CI runs both.
