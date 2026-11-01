# Deploying OutreachEngine

Three pieces, in this order: **database → app → worker**. Each one needs the one
before it to exist, so the order is not a suggestion.

| Piece    | Where     | What it is                                                    |
| -------- | --------- | ------------------------------------------------------------- |
| Database | Neon      | Postgres 16. Both the app and the worker connect to it.       |
| App      | Vercel    | The Next.js site — every page, route handler and Server Action. |
| Worker   | Fly.io    | One always-on Node process that runs the scheduled jobs.       |

All three have a free tier that needs no credit card. `docs/FREE_TIER.md`
records what that costs in capability.

**The one thing to understand before starting:** the app and the worker are two
separate deploys of the same repository, reading the same database. The app
never sends an email — it writes rows. The worker sends. If the worker is down,
the site still works perfectly and nothing goes out. That is by design
(`PLAN.md` §2), and it is also the first thing to check when "nothing is
sending".

Budget about 45 minutes for a first deploy, most of it waiting on Google's OAuth
consent screen.

---

## Before you start

You need, in a text file you can copy from:

```bash
# Generate the three secrets now — you will paste each of them twice.
openssl rand -base64 32   # AUTH_SECRET
openssl rand -base64 32   # ENCRYPTION_KEY
openssl rand -base64 32   # UNSUBSCRIBE_SECRET
```

No `openssl`? On Windows PowerShell:

```powershell
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Max 256 }))
```

**`ENCRYPTION_KEY` is the one that cannot be regenerated later.** It decrypts the
stored Gmail tokens. Change it and every connected mailbox stops working and has
to be reconnected by hand. Put it somewhere you will still have in a year.

`UNSUBSCRIBE_SECRET` is nearly as permanent: it signs the unsubscribe link
inside every email you have ever sent. Rotating it breaks every link already
sitting in someone's inbox, which is a compliance problem, not an inconvenience.

You also need a domain, or at least a decision about one. See
[Pick the URL first](#pick-the-url-first) below — this is the mistake that costs
the most to undo.

---

## Pick the URL first

`NEXT_PUBLIC_APP_URL` is baked into the browser bundle at **build** time and is
used to construct two things that end up inside sent email:

- the one-click unsubscribe link (`src/server/sending/send.ts`)
- the open-tracking pixel

If the value is wrong when a message goes out, that message contains an
unsubscribe link pointing at the wrong host. You cannot fix it afterwards — the
email is in someone's inbox. Changing the variable later only fixes future sends.

So: decide the real domain, set it before the first send, and if you are trying
the system out on a `*.vercel.app` URL first, make sure nothing real has been
sent from it before you move.

No trailing slash. `https://`, not `http://`.

---

## 1. Database — Neon

**Region: Singapore (`ap-southeast-1`), and Postgres 16.** Both are deliberate.

Neon offers no Indian region — the list is US East/West, Singapore, Sydney,
Frankfurt, London and São Paulo — so Singapore is the closest to an operator in
India, and everything else is matched to it. Vercel puts new projects in
Washington (`iad1`) by default, which would put a transcontinental round trip
behind every query on every server-rendered page; this repository's
`vercel.json` pins functions to `sin1` instead. The Hobby plan allows exactly
one region, so that is the choice rather than a preference. Host the database
somewhere else and `vercel.json` has to move with it.

Use an isolated Neon database or native PostgreSQL for development. Docker
Desktop is not required. Use native backup client tools at least as new as the
server. CI's PostgreSQL service runs on GitHub's runner, not on your PC.

1. Sign up at <https://neon.tech> and create a project, with the region and
   Postgres version above.
2. From the dashboard, copy **two** connection strings:
   - the **pooled** one (it has `-pooler` in the host) → `DATABASE_URL`
   - the **direct** one → `DIRECT_DATABASE_URL`

   Migrations need the direct one; pooled connections cannot run the statements
   drizzle-kit issues. If you only set `DATABASE_URL`, migrations will appear to
   work and then fail in confusing ways.
3. Run the migrations from your own machine, once:

   ```bash
   DATABASE_URL='<pooled>' DIRECT_DATABASE_URL='<direct>' npm run db:migrate
   ```

   PowerShell:

   ```powershell
   $env:DATABASE_URL='<pooled>'; $env:DIRECT_DATABASE_URL='<direct>'; npm run db:migrate
   ```

   You should see each migration named as it applies. Run it again — it should
   say there is nothing to do. That is the check that it worked.

4. Do **not** run `npm run db:seed` against production. It is keyed to a
   workspace with the slug `dev` and creates that workspace, an owner and tags
   if they are missing — so against production it silently makes a *second*
   workspace and puts everything in there. It exists for local development only.

5. **Seed the prompts** — after you have signed in once, which is what creates
   your real workspace:

   ```bash
   npm run db:seed-prompts:prod
   ```

   Do not skip this. `outreach.first_touch`, `reply.classify` and
   `meeting.brief` are loaded from the `aiPrompts` table at runtime and none of
   them has a code fallback (`PLAN.md` §6: "never inline a prompt string in
   code"). Without these rows the app looks healthy and sends mail normally,
   then fails only on the paths that need a model:

   ```
   PromptError: No active version of the “reply.classify” prompt.
   ```

   Every reply stays unclassified in `/inbox` for ever, no lead is ever moved to
   `replied`, no follow-up task is raised, and `reply.classify` burns its four
   retries and dead-letters — roughly ten minutes after the reply arrives, out
   of sight. Bookings fail the same way through `meeting.brief`. The script is
   idempotent, creates nothing but prompt rows, and refuses to guess when more
   than one workspace exists (pass `SEED_WORKSPACE_SLUG` then). It prints the
   active version of each prompt so you can see it worked.

**Free-tier note:** Neon suspends an idle database after five minutes. The first
query after a suspension takes a second or two while it wakes. The worker polls
every few minutes, so in practice production never sleeps — but the very first
request after a deploy may be slow, and that is not a fault.

---

## 2. Google OAuth

Both deploys use the same OAuth client. Do this before Vercel, because Vercel
needs the two values it produces.

1. **Sign in as the Google Workspace account that owns the sending domain**, not
   a personal Gmail — the next step depends on it. Then
   <https://console.cloud.google.com/apis/credentials> → create a project.
2. **Enable the Gmail API _and_ the Google Calendar API** on that project.
   Skipping either is the most common failure, and it is silent: sign-in works,
   connecting a mailbox appears to work, and then every send returns 403 (Gmail)
   or every booking fails to reach your calendar (Calendar).
3. On the OAuth consent screen, set **User type: Internal**.

   This is the step worth getting right, and it is only available because the
   project belongs to a Workspace org. Internal means:

   - **No Google verification review**, even though `gmail.readonly` is a
     restricted scope.
   - **No test-user list** to maintain.
   - **No 7-day refresh-token expiry.** This is the real prize. An *External*
     client left in "Testing" publishing status has its refresh tokens revoked
     by Google after seven days — so the mailbox silently disconnects every
     week, and `mailbox.sync` and every scheduled send stop until someone
     presses Connect again. It looks exactly like a bug in this system and is
     not one.

   If you ever must use **External**, publishing status has to move to **In
   production** to escape that 7-day window — which for restricted scopes means
   submitting for verification. Prefer Internal.

4. Create an **OAuth client ID** of type *Web application*. Register **both**
   redirect URIs against your real domain:

   ```
   https://YOUR_DOMAIN/api/auth/callback/google      ← login (identity only)
   https://YOUR_DOMAIN/api/mailboxes/google/callback ← mailbox (Gmail + Calendar)
   ```

   Two URIs because the grants are separate and incremental: signing in asks for
   your identity, and connecting a mailbox asks for `gmail.send`,
   `gmail.readonly` and `calendar.events` on top, only when you press Connect in
   Settings.

   Add the `http://localhost:3000` pair as well if you also want to run the app
   locally against the same client. One client can hold both.

Keep the client ID and secret — they go into **both** Vercel and Fly.

---

## 3. App — Vercel

1. Import the repository at <https://vercel.com/new>. Framework detection
   handles the build; no `vercel.json` is needed.
2. Add the environment variables below **before** the first deploy. Vercel builds
   on import, and `NEXT_PUBLIC_APP_URL` has to be present at build time.

| Variable                | Value                                                    |
| ----------------------- | -------------------------------------------------------- |
| `DATABASE_URL`          | Neon pooled string                                        |
| `DIRECT_DATABASE_URL`   | Neon direct string                                        |
| `NEXT_PUBLIC_APP_URL`   | `https://your-domain.com` — no trailing slash             |
| `AUTH_URL`              | the same value                                            |
| `AUTH_SECRET`           | generated above                                           |
| `AUTH_GOOGLE_ID`        | from step 2                                               |
| `AUTH_GOOGLE_SECRET`    | from step 2                                               |
| `ENCRYPTION_KEY`        | generated above                                           |
| `UNSUBSCRIBE_SECRET`    | generated above                                           |
| `GEMINI_API_KEY`        | free key from <https://aistudio.google.com/apikey>         |
| `GEMINI_API_KEYS`       | optional spares, comma-separated — see the note below      |
| `CALCOM_WEBHOOK_SECRET` | from step 5 — can be added later                          |
| `SENTRY_DSN`            | optional; without it error reporting is a no-op            |
| `OSM_CONTACT_EMAIL`     | your address, if you use OpenStreetMap lead sourcing       |
| `LOG_LEVEL`             | `info`                                                    |

**On `GEMINI_API_KEYS`.** Gemini's free tier caps *requests per day* per
project, not just per minute. A per-minute cap resolves itself — the HTTP
client already backs off and retries. A daily cap does not: once it is reached,
every generation for the rest of the day fails, and a campaign mid-run simply
stops writing emails. `GEMINI_API_KEYS` holds spare keys, separated by commas,
spaces or newlines; the provider works down the list, parks a key it finds
exhausted, and remembers that for the life of the process so the next job does
not re-probe it. Each key must come from a **different Google Cloud project** —
two keys in one project share one quota and buy nothing. Set it in both places
you set `GEMINI_API_KEY`: Vercel, for drafts generated from the web app, and
the worker's environment, for drafts generated by the queue.

3. Deploy. Attach your domain under **Settings → Domains**, and if the domain
   differs from what you set in step 2, go back and fix `NEXT_PUBLIC_APP_URL`,
   `AUTH_URL` and the two Google redirect URIs, then redeploy.
4. Visit `https://your-domain.com/api/health`. Expect `200` and a body listing
   component statuses. `queue: down` at this point is correct — the worker does
   not exist yet, so pg-boss has never installed its schema. `database: down` is
   not correct and means the connection string is wrong.

**What Vercel cannot do:** run the worker. Serverless functions are killed when
the response ends, and a scheduled job that is killed halfway through a send is
exactly the failure this system must not have — an email delivered and not
recorded is an email sent twice. So the worker needs a process that stays alive.
Where that process lives is a deploy decision and nothing more.

---

## 4. Worker

Two options. Both run the identical code against the identical database, so
starting with A and moving to B later changes nothing about the system — the
worker holds no state of its own. See `docs/FREE_TIER.md` for why the shortlist
is this short.

### Option A — your own machine (free, and correct for the first send)

Nothing to install, nothing to sign up for. Put the **production** values in
`.env.production.local` (gitignored, same keys as the secrets block below) and:

```bash
npm run worker:prod
```

That flag-loads `.env.production.local` ahead of `.env.local`, so the worker
talks to Neon while `npm run dev` uses your separate development database. The
precedence is deliberate and documented in `scripts/load-env.ts` — real
environment variables win, and `--env-file` sets them before the loader runs.

The honest limitation: when the machine sleeps, the worker stops. That is safe
rather than damaging. Messages stay queued in Postgres and go out on the next
start; sending windows and daily caps are evaluated at send time, not at
enrolment, so nothing is skipped and nothing floods when it resumes. What you
lose is timeliness — a reply sitting unnoticed, a follow-up going out late.
Fine for a test, not a place to leave a live campaign.

### Option B — Fly.io (~$2–5/month)

Fly withdrew its free allowances for new organisations, so this one costs money.
The repository already contains `Dockerfile.worker`, `.dockerignore` and
`fly.toml`. Change `app` in `fly.toml` to a name of your own first — app names
are globally unique on Fly.

```bash
# Install flyctl: https://fly.io/docs/flyctl/install/
fly auth login
fly launch --no-deploy   # accept the existing fly.toml when asked
```

```bash
fly secrets set \
  DATABASE_URL='<Neon pooled>' \
  AUTH_SECRET='<same as Vercel>' \
  ENCRYPTION_KEY='<same as Vercel>' \
  UNSUBSCRIBE_SECRET='<same as Vercel>' \
  AUTH_GOOGLE_ID='<same as Vercel>' \
  AUTH_GOOGLE_SECRET='<same as Vercel>' \
  NEXT_PUBLIC_APP_URL='https://your-domain.com' \
  GEMINI_API_KEY='<same as Vercel>' \
  GEMINI_API_KEYS='<same as Vercel, if you set spares>' \
  SENTRY_DSN='<optional>'
```

### What the worker needs, either way

Every variable in that block is required, and two of them are surprising:

- **`NEXT_PUBLIC_APP_URL`** — the worker does not serve pages, but `src/env.ts`
  validates the client environment at module load, so *any* import of `@/env`
  needs it. It is also genuinely used: the worker builds the unsubscribe link and
  the tracking pixel URL for each outgoing message
  (`src/server/sending/send.ts`).
- **`AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET`** — the worker refreshes expired
  Gmail access tokens itself (`src/server/sending/mailbox.ts`). Without them,
  sending works for roughly an hour after each mailbox is connected and then
  stops.

`ENCRYPTION_KEY` must be byte-identical to Vercel's. It decrypts tokens the app
wrote. A mismatch shows up as every send failing to decrypt, not as a startup
error.

On Fly, then: `fly deploy --remote-only` and `fly logs`. Remote builds require
no Docker Desktop on your PC.

Healthy startup looks the same in either place — a few JSON lines ending in a
`worker started` message listing the queues it registered. Then reload
`/api/health` on the app: the `worker` component must be `up` with a fresh
heartbeat. `queue: up` only proves database access, not that jobs are being
processed. Confirm the worker is hosted on Fly before relying on processing
while your PC is off.

**`fly.toml` in one paragraph:** exactly one machine, no public HTTP service (the
worker listens on nothing — giving a process that holds decrypted OAuth tokens a
public address buys nothing), restart policy `always` so it never scales to zero,
and a 40-second kill timeout so `boss.stop({ graceful: true })` can finish an
in-flight send before the machine goes away.

---

## 5. Cal.com

Meetings arrive as signed webhooks; the receiver refuses unsigned ones.

1. In the app, open **/settings** and find the **Booking** section. It shows a
   webhook URL containing a per-workspace token, ready to copy.
2. In Cal.com, **Settings → Developer → Webhooks → New**. Paste the URL,
   subscribe to `BOOKING_CREATED`, `BOOKING_RESCHEDULED` and `BOOKING_CANCELLED`,
   and let Cal.com generate a secret.
3. Copy that secret into `CALCOM_WEBHOOK_SECRET` on **Vercel** (the app receives
   the webhook, not the worker) and redeploy.
4. Use Cal.com's *Ping* button. Without the secret set the endpoint answers
   `503` — deliberately, because anyone who found the URL could otherwise write
   bookings into your workspace.

---

## 6. First-run checklist

In order, on the live site:

1. Sign in with Google.
2. **/settings → set the workspace postal address.** Do this before anything
   else. §3.2 makes the CAN-SPAM footer mandatory, so a workspace without one
   fails *every* send with a `FooterError` (`src/server/sending/send.ts:359`) —
   recorded as a failed message with a fixable reason, not a crash, but nothing
   goes out until it is set.
3. **/settings → Mailboxes → Connect.** Grant the Gmail and Calendar scopes. The
   row should show connected with a daily cap and a warm-up day count. Check the
   granted-scopes line names calendar as well — if it does not, the consent
   screen was missing the Calendar API and bookings will not sync.
4. Import a handful of leads — your own addresses.
4. Build a campaign, enrol those leads, and let it send. First delivery is within
   about five minutes: `enrollment.tick` runs on that schedule.
5. Reply to one of them from the receiving account. Within two minutes
   (`mailbox.sync`) the reply should appear in `/inbox` **and** the enrollment
   should have stopped. That round trip is the whole system working; if the reply
   never appears, the `gmail.readonly` scope is missing — see step 2 of the
   Google section.
6. `/api/health` returns `200` with everything `ok`.

Only after that round trip works should you point it at real prospects.

---

## Ongoing

**Backups.** Neon keeps its own point-in-time history on the free tier, but that
is Neon's copy, in Neon's account. Take your own as well:

```bash
DATABASE_URL='<Neon direct>' npm run db:backup
```

Roughly 4 seconds and 4 MB at 80,000 rows. `docs/RUNBOOK.md` has the restore
procedure, which has been performed rather than described.

**Deploying changes.** App: push to the default branch; Vercel builds it.
Worker: `fly deploy --remote-only`. They are independent — but a migration that the new worker
code needs must be applied before that worker starts. Run `npm run db:migrate`
against the direct URL first, then deploy both.

**Logs.** The app's are in Vercel's dashboard, the worker's in `fly logs`. Both
write one JSON object per line, and both carry a `requestId` where one exists, so
a report of "this page broke" can be traced through both halves by that value.
Personal data is stripped before anything is written
(`src/server/observability/redact.ts`).

**When something breaks,** `docs/RUNBOOK.md` covers the five failures worth
having a written procedure for: mailbox disconnected, queue backed up, bounce
spike, provider outage, and restoring from backup.
