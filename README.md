# OutreachEngine

A single-operator outreach system: it finds and stores prospects, researches them,
writes personalised first-touch messages, sends them from the operator's real
mailbox on a schedule, detects and classifies replies, books meetings, and reports
on conversion.

The metric this product optimises is **positive replies per week**. Everything
else — opens, sends, lead count — is diagnostic.

The full specification is in [`PLAN.md`](./PLAN.md). Deviations from it are
recorded in [`docs/DECISIONS.md`](./docs/DECISIONS.md).

## Status

| Phase | Scope                              | State       |
| ----- | ---------------------------------- | ----------- |
| 0     | Foundation                         | shipped     |
| 1     | Data model, tenancy, auth          | in progress |
| 2–10  | See `PLAN.md` §8                   | not started |

## Requirements

- Node.js 22+
- Docker Desktop (for local Postgres; must be running before `npm run db:up`)

Nothing else. Every external service this project uses has a free tier that does
not require a credit card — see [`docs/FREE_TIER.md`](./docs/FREE_TIER.md).

## Getting started

```bash
npm ci
cp .env.example .env.local
```

Fill in the three secrets in `.env.local`:

```bash
openssl rand -base64 32   # AUTH_SECRET
openssl rand -base64 32   # ENCRYPTION_KEY
openssl rand -base64 32   # UNSUBSCRIBE_SECRET
```

Set `LLM_PROVIDER=ollama` for now if you have no API key — nothing calls the LLM
until Phase 4, and `ollama` is the one provider that needs no key at boot.

Then:

```bash
npm run db:up        # postgres 16 on localhost:5433, plus outreach_test
npm run db:migrate   # apply migrations
npm run dev          # http://localhost:3000
```

`GET /api/health` reports database, queue, and mailbox status. It returns 503
only when the database is unreachable — a degraded queue still returns 200 so a
load balancer does not pull the app for a transient hiccup.

## Commands

| Command                    | What it does                                             |
| -------------------------- | -------------------------------------------------------- |
| `npm run dev`              | Next dev server                                          |
| `npm run build`            | Production build                                         |
| `npm run verify`           | lint → typecheck → build → unit tests (run before commit) |
| `npm run test`             | Unit tests. Hermetic: no Docker, no DB, no network        |
| `npm run test:integration` | Integration tests against real Postgres. Needs `db:up`    |
| `npm run test:e2e`         | Playwright, against a production build                    |
| `npm run format`           | Prettier write                                            |
| `npm run db:up` / `db:down`| Start / stop local Postgres                              |
| `npm run db:generate`      | Generate a migration from schema changes                 |
| `npm run db:migrate`       | Apply pending migrations                                 |
| `npm run db:studio`        | Drizzle Studio                                           |
| `npm run db:seed`          | Seed one workspace, one user, three tags — and no leads   |

## Architecture

- **Next.js 16** (App Router, RSC by default), TypeScript `strict`
- **PostgreSQL 16** + **Drizzle ORM** with `drizzle-kit` migrations
- **Zod** at every boundary, including a fail-fast env parser (`src/env.ts`)
- **Vitest** for unit + integration, **Playwright** for e2e
- Background jobs run in a separate long-lived worker process (Phase 5), never
  in a route handler

### Rules enforced by tooling, not by memory

- `@typescript-eslint/no-explicit-any` is an **error**.
- Bare `fetch` is banned outside `src/server/clients/` — every network call goes
  through a typed client with a timeout, a retry policy, and error mapping.
- The unit test project has no database and an unroutable `DATABASE_URL`, so a
  test that quietly reaches for Postgres fails loudly.

## Testing

Unit tests must pass on a clean clone with nothing running:

```bash
npm run test
```

Integration tests migrate and run against the throwaway `outreach_test`
database, which is created by `scripts/init-db.sql` on first `db:up`:

```bash
npm run db:up
npm run test:integration
```

## Known advisories

`npm audit` reports transitive advisories in `drizzle-kit` → `esbuild`
(dev-server only) and in Next's own pinned `postcss` / `sharp`. Neither is
reachable in production, and `npm audit fix --force` would downgrade Next
several majors. Revisit when upstream bumps.
