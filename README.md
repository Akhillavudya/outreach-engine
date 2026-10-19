# OutreachEngine

A single-operator outreach system: it finds and stores prospects, researches them,
writes personalised first-touch messages, sends them from the operator's real
mailbox on a schedule, detects and classifies replies, books meetings, and reports
on conversion.

The metric this product optimises is **positive replies per week**. Everything
else — opens, sends, lead count — is diagnostic.

The full specification is in [`PLAN.md`](./PLAN.md). Deviations from it are
recorded in [`docs/DECISIONS.md`](./docs/DECISIONS.md).

## What it writes

The outreach asks founders for work — a role, or a first project that becomes
one. It does not sell a service, quote a price, or book a call in the first
email; it earns a reply and lets the reply decide what happens next.

Two files hold everything the email is allowed to say, and between them they are
the whole product:

- [`src/server/ai/positioning.ts`](./src/server/ai/positioning.ts) — what is true
  about the **sender**. Every claim carries its evidence, anything under embargo
  or still unbuilt is marked unlinkable, and `assertPositioning()` fails the
  prompt seed rather than let a dead link reach a stranger.
- [`src/server/ai/brief.ts`](./src/server/ai/brief.ts) — what is true about the
  **recipient**, tiered so that facts every bought list carries (title, industry,
  headcount) cannot on their own open the send gate.

Neither the model nor the prompt may add to either. A lead with nothing specific
about it produces a blocked draft, not a worse email.

The offer itself differs by region and is resolved in code, never inferred by the
model: on-site work is available in India and nowhere else, and everywhere else
the email answers the timezone question before it is asked. See `resolveRegion`.

## Status

| Phase | Scope                              | State       |
| ----- | ---------------------------------- | ----------- |
| 0     | Foundation                         | shipped     |
| 1     | Data model, tenancy, auth          | shipped     |
| 2     | Lead ingestion                     | shipped     |
| 3     | Lead database UI                   | shipped     |
| 4     | AI personalisation                 | shipped     |
| 5     | Sending engine                     | shipped     |
| 6     | Campaigns & sequences              | shipped     |
| 7     | Inbox sync & reply classification  | shipped     |
| 8     | Meetings                           | shipped     |
| 9     | Analytics                          | shipped     |
| 10    | Hardening & launch                 | shipped     |

## Requirements

- Node.js 22+
- An isolated Neon development database or native PostgreSQL (no Docker Desktop)
- Native PostgreSQL client tools for backups and restores

Daily use of `https://app.byfrontage.com` needs only a browser. Production data
is in Neon. See [`docs/NO_DOCKER.md`](./docs/NO_DOCKER.md) for setup and the
current worker status. Cloud hosting may incur charges.

## Getting started

```bash
npm ci
cp .env.example .env.local
```

Set `DATABASE_URL` and `DIRECT_DATABASE_URL` to an empty development database
(never production). For a new development environment, fill in these secrets;
preserve the existing secrets when maintaining an existing environment:

```bash
openssl rand -base64 32   # AUTH_SECRET
openssl rand -base64 32   # ENCRYPTION_KEY
openssl rand -base64 32   # UNSUBSCRIBE_SECRET
```

Set `LLM_PROVIDER=ollama` for now if you have no API key — nothing calls the LLM
until Phase 4, and `ollama` is the one provider that needs no key at boot.

Then:

```bash
npm run db:check     # verify your Neon development or native PostgreSQL connection
npm run db:migrate   # apply migrations
npm run dev          # http://localhost:3000
npm run worker       # separate terminal — nothing sends without it
```

The worker is its own always-on process, not a route handler. Sending, token
refresh, scheduled follow-ups, mailbox sync and reply classification all run
there — with the worker down, no reply is detected and no sequence stops itself.
With the app up and the worker down, messages queue and wait; nothing is lost
and nothing goes out.

`GET /api/health` reports database, queue, and mailbox status. It returns 503
only when the database is unreachable — a degraded queue still returns 200 so a
load balancer does not pull the app for a transient hiccup.

## Commands

| Command                    | What it does                                             |
| -------------------------- | -------------------------------------------------------- |
| `npm run dev`              | Next dev server                                          |
| `npm run worker`           | Queue worker. Sends mail; required for anything to send  |
| `npm run build`            | Production build                                         |
| `npm run verify`           | lint → typecheck → build → unit tests (run before commit) |
| `npm run test`             | Unit tests. Hermetic: no Docker, no DB, no network        |
| `npm run test:integration` | Integration tests against a separate PostgreSQL test DB |
| `npm run test:e2e`         | Playwright, against a production build                    |
| `npm run format`           | Prettier write                                            |
| `npm run db:check` / `db:check:prod` | Read-only database connection check |
| `npm run db:generate`      | Generate a migration from schema changes                 |
| `npm run db:migrate`       | Apply pending migrations                                 |
| `npm run db:studio`        | Drizzle Studio                                           |
| `npm run db:seed`          | Seed one workspace, one user, three tags — and no leads   |
| `npm run bench:analytics`  | Time the analytics rollup on 100k messages, then clean up |
| `npm run loadtest`         | 5,000 leads and 500 sends/day; asserts every §3.3 safety rule |
| `npm run leads:check`      | Prove the Apollo and Hunter keys work, and show what quota is left |
| `npm run leads:source`     | Search Apollo or Hunter into the lead database. `--dry-run` first |
| `npm run db:backup`        | `pg_dump -Fc` to `backups/`, with per-table row counts     |
| `npm run db:backup:prod`   | Back up Neon using `.env.production.local` and native tools |
| `npm run db:restore`       | Restore into a **named** target and compare row counts     |

## Architecture

- **Next.js 16** (App Router, RSC by default), TypeScript `strict`
- **PostgreSQL 16** + **Drizzle ORM** with `drizzle-kit` migrations
- **Zod** at every boundary, including a fail-fast env parser (`src/env.ts`)
- **Vitest** for unit + integration, **Playwright** for e2e
- Background jobs run in a separate long-lived worker process (Phase 5), never
  in a route handler

### Workspace tenancy

Every tenant table is reached through `scopedDb(workspaceId)`:

```ts
const data = scopedDb(workspaceId, { userId, ip });
await data.leads.findMany({ where: (t) => eq(t.stage, "ready"), limit: 50 });
await data.leads.update(leadId, { stage: "contacted" });
```

The workspace filter is applied by the query builder, not by the caller.
`where` is ANDed with the scope and cannot replace it, and the insert type has
no `workspaceId` field to pass a wrong value through. Every mutation writes an
`auditLog` row in the same transaction as the change.

`tests/integration/tenancy.test.ts` is the proof: it enumerates all 22 tenant
tables and every read method. Removing the scope filter fails 28 of its 37
assertions.

### Authentication

Google is the only provider. Signing in for the first time creates a workspace
and an owner user in one transaction. Login requests identity scopes only —
the Gmail grants are requested separately at mailbox-connect time, and the
Calendar grant will be, in Phase 8.

Without `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` the app still boots, builds and
tests; `/login` explains what is missing instead of failing on a dead button.

### Lead ingestion

Leads enter through the `LeadSource` interface (`src/server/leads/sources/`).
Three adapters are installed:

| Adapter  | How it works                                                              |
| -------- | ------------------------------------------------------------------------- |
| `csv`    | Upload → column mapping → validation preview → confirm → background import |
| `manual` | One prospect at a time, from `/leads/new`                                  |
| `places` | Local businesses by category and area, via OpenStreetMap                   |

**Nothing reads LinkedIn.** `PLAN.md` §3.1 forbids scraping or headless
automation, so `linkedinUrl` is stored as a plain field on every adapter and the
operator opens it in their own browser. The `manual` adapter is the sanctioned
path for a profile the operator found themselves; profile context reaches the AI
only by being pasted into the lead's notes.

Whichever adapter found them, every lead goes through one pipeline
(`src/server/leads/ingest.ts`):

```
normalise → suppression → duplicates → companies → tags → verification → insert
```

Suppression is first because §3.2 makes it absolute, and verification is last
because it is the only step that costs a network call. Duplicates are decided on
a normalised email and a canonicalised LinkedIn URL — the two columns the schema
makes unique per workspace — so `Ops@Example.com` and
`linkedin.com/in/jane?trk=search` do not become second copies of someone. §4's
soft key (company domain + name) is *reported* as a possible duplicate and never
enforced; that judgement is the operator's.

Every rejected, duplicated or suppressed row is named in a CSV you can download
from the import summary. `tests/integration/lead-import.test.ts` is the proof:
importing the same 500-row file twice creates 500 leads and reports 500
duplicates, and every malformed row comes back with the physical line number it
occupies in the file.

Local-business search needs `OSM_CONTACT_EMAIL` set — OpenStreetMap's usage
policy requires a contact address in every request, and the adapter reports
itself as unconfigured rather than sending an anonymous one.

### Sending

Mail goes out through a Gmail account connected in **Settings → Sending**. The
grant is incremental: signing in asks for identity, connecting a mailbox asks
for `gmail.send`, `gmail.readonly` and `calendar.events` on top. Tokens are stored AES-256-GCM
encrypted, sealed under the mailbox id and column name, so a ciphertext moved
between rows or columns fails to open rather than quietly authorising the wrong
account.

> **Upgrading from before Phase 7 or Phase 8:** Google cannot widen a grant
> retroactively, so a mailbox connected under an earlier phase keeps the scopes
> it was given. A Phase 5 mailbox sends perfectly and finds no replies; a Phase 7
> mailbox finds replies but writes nothing to your calendar. Neither looks
> broken, which is why **Settings → Sending** names the missing capability and
> offers a one-click reconnect. Nothing already sent is affected.

Every send runs the same chain immediately before the API call, never at
enrolment time: kill switch → do-not-contact → suppression → mailbox health →
confidence gate → sending window → warm-up and daily cap. A check that fails
writes `skipped` with a reason on the message *and* on the lead's timeline —
never a silent drop.

Three guarantees have tests rather than comments
(`tests/integration/sending.test.ts`):

- **The daily cap holds under twenty concurrent jobs.** One atomic
  `INSERT … ON CONFLICT DO UPDATE … WHERE sent_count < limit` reserves the slot;
  twenty jobs against a cap of five produce exactly five Gmail calls.
- **A suppressed address is never sent to** — per-address or whole-domain, and
  the check runs after the message was queued, because the list changes in
  between.
- **The kill switch halts the next send**, because the flag is read per send
  rather than cached when the worker started.

Warm-up is a function of `warmupStartedAt` — day 1 is 10 sends, +5/day to the
cap — so it cannot be raised by editing a number. Sends from one mailbox are
spaced by 45–240 seconds of jitter, applied as a *deferral* rather than an
in-process sleep, so a worker restart never leaves a slot consumed by a message
that was not sent.

Every outbound email carries the workspace's postal address and an HMAC-signed
one-click unsubscribe link (RFC 8058). Sending is blocked outright until a
postal address is set. Open tracking is opt-in per campaign, off by default, and
labelled unreliable everywhere it is shown.

### Inbox and replies

The worker polls Gmail's History API every two minutes, matches inbound messages
to leads, and classifies what the sender meant. Replies appear on **Inbox**
grouped by the decision they call for — wants to talk, not now, needs a read,
closed and automatic — with the classifier's label, its confidence and its
reasoning shown on every row.

- **A reply stops every sequence for that lead**, across campaigns, cancelling
  pending steps that were already rendered — not just the enrolment.
- **An out-of-office does not.** It is detected from RFC 3834 headers before any
  model runs, and pushes the follow-up back to the date the responder named, or
  three days if it named none.
- **A hard bounce (SMTP 5.x.x) suppresses the address permanently** and stops
  every enrolment for it. A soft bounce (4.x.x) does not — a full mailbox is not
  a dead one — but three within 90 days escalate.
- **An unsubscribe asked for in a reply** is honoured exactly as clicking the
  link is, on the same code path.
- **Nothing that does not match a known lead is stored.** This reads the
  operator's real mailbox, and the match is the privacy boundary.

Corrections on the Inbox screen are applied, not merely recorded: relabelling a
reply as an unsubscribe request suppresses the address. They are never
reversible in the other direction — a stopped sequence does not restart, because
that would mean mailing a stranger again as a side effect of tidying a label.

### Meetings

Two one-time steps in **Settings → Sending → Booking**: paste your Cal.com link,
and paste the webhook URL shown there into Cal.com (Settings → Developer →
Webhooks, subscribed to booking created, rescheduled and cancelled). Put
`CALCOM_WEBHOOK_SECRET` in the environment — without it the endpoint refuses
every delivery rather than accepting unsigned ones.

After that, `{{bookingLink}}` is available in any sequence step. It renders your
booking page with the prospect's name and email prefilled and a signed reference
that identifies them on the way back, so a booking made from a personal address
still lands on the right lead. Keep it out of the first email — a link in a cold
opener reads as a pitch, which is why the AI prompt is not given access to it.

- **A replayed webhook creates exactly one meeting.** Cal.com sends no delivery
  id, so the key is derived from the body's hash; the unique index on
  `webhook_events` is what enforces it, not a check in the handler.
- **Bookings sync both ways with Google Calendar.** A booking writes an event;
  moving or deleting that event in Google updates the meeting here within five
  minutes. Loops are prevented by comparing Google's `updated` timestamp against
  when this system last wrote.
- **A cancellation moves the lead back to `positive` and raises a task** — and
  never restarts the cold sequence. Someone who booked and cancelled is a warm
  conversation, not a lead to re-drip.
- **The pre-meeting brief is written a day ahead** from the lead's whole
  timeline, and from nothing else. Regenerate it from **Meetings** after adding
  notes.
- **Nothing decides whether a call happened.** Two hours after a meeting ends you
  get a task asking; the system never marks a call held or a no-show on its own,
  because it has no way of knowing.
- **A booking that matches no lead is not stored.** The same privacy boundary the
  inbox sync draws — the operator's dentist uses the same Cal.com account.

### Analytics

**Analytics** answers one question the rest of the app cannot: which sequence
step is actually earning the replies. Every figure is a link to the people behind
it, and every figure is defined by a query in
[`docs/metrics.md`](./docs/metrics.md) — if the page and that document ever
disagree, the document is right.

- **A reply is credited to the last message sent before it**, preferring one in
  the same thread. So an answer to the third follow-up counts for step 3, not for
  the opener that started the thread three weeks earlier.
- **Auto-replies and out-of-office count for nothing.** They are removed before
  attribution runs, so a lead whose autoresponder fired on Tuesday and who
  answered properly on Thursday still has their real answer attributed correctly.
- **Everything is counted in people, not messages**, because a four-step sequence
  emails one prospect four times.
- **The numbers come from a materialised view** rebuilt every fifteen minutes, so
  that no two figures on the page can contradict each other. The page prints how
  old they are and has a button to rebuild now.
- **Open rate is last and muted.** Tracking is opt-in per campaign and off by
  default, so where nothing was tracked the page says "not tracked" rather than
  `0%` — and even where it was, mail privacy protection fetches the pixel
  whether or not a human looked.
- **Weekly cohorts group leads by the week they were first contacted**, and keep
  them there. That is what makes a sliding reply rate visible instead of smeared
  across the weeks the follow-ups happened to land in.

### Rules enforced by tooling, not by memory

- `@typescript-eslint/no-explicit-any` is an **error**.
- Bare `fetch` is banned outside `src/server/clients/` — every network call goes
  through a typed client with a timeout, a retry policy, and error mapping.
- Importing the unscoped `db` handle, or a schema table, from application code
  is banned. Tenant data is reachable only through `scopedDb`.
- The unit test project has no database and an unroutable `DATABASE_URL`, so a
  test that quietly reaches for Postgres fails loudly.

## Testing

Unit tests must pass on a clean clone with nothing running:

```bash
npm run test
```

Integration tests migrate and run against the throwaway `outreach_test`
database. Create it in your native PostgreSQL installation or a separate empty
Neon test project, then set `TEST_DATABASE_URL` in `.env.test.local`. The tests
apply migrations and delete test data; never use a production database:

```bash
npm run test:integration
```

## Deployment

Three pieces: the database on **Neon**, the app on **Vercel**, the worker on
**Fly.io**. Check provider billing before deploying. `docs/DEPLOY.md` walks through it in order, including
the two variables that only the worker needs and the one that has to be right
before the first send.

```bash
docs/DEPLOY.md     # first deploy, step by step
docs/RUNBOOK.md    # when something breaks: five procedures, each tested
```

The worker's image is `Dockerfile.worker` and its machine is `fly.toml`. The app
needs neither — Vercel builds from the repository. Use `fly deploy --remote-only`
to build the worker on Fly without installing Docker Desktop on your PC.

Backups are your own, not just the provider's:

```bash
npm run db:backup:prod  # Neon; native PostgreSQL client tools
npm run db:restore -- --target outreach_restore_check   # verify it, monthly
```

The restore refuses to run without an explicit `--target` and refuses to target
the live database. It compares row counts table by table and exits non-zero on a
mismatch, so "the backup works" is a thing you have observed rather than assumed.

## Known advisories

`npm audit` reports transitive advisories in `drizzle-kit` → `esbuild`
(dev-server only) and in Next's own pinned `postcss` / `sharp`. Neither is
reachable in production, and `npm audit fix --force` would downgrade Next
several majors. Revisit when upstream bumps.
