# Runbook

What to do when something is wrong. Written for the person on call, which for
this system is usually the person who built it, at an hour when nothing is
obvious.

Each procedure is **symptom → check → fix → confirm**. The confirm step is not
optional: several of these failures look identical whether or not the fix
worked, and the difference is an email campaign that is silently dead.

Deployment layout is in `docs/DEPLOY.md`. The short version: **app** on Vercel,
**worker** on Fly.io, **database** on Neon. The app never sends anything; the
worker does.

---

## First five minutes

Before diagnosing anything, three checks. They take a minute and they eliminate
most of this document.

**1. Is the app up?**

```bash
curl -s https://YOUR_DOMAIN/api/health | jq
```

`200` with `"status": "ok"` means the app, the database and at least one mailbox
are all fine. `"degraded"` is still `200` — read `components` to see which one is
unhappy. `503` means the database is unreachable and nothing else matters until
that is fixed.

**2. Is the worker running?**

```bash
curl -s https://YOUR_DOMAIN/api/health | jq .components.worker
```

`up` means a worker wrote a heartbeat within the last two minutes. `down` means
it has not, and the detail says for how long:

```json
{ "status": "down", "detail": "no worker heartbeat for 31d — jobs are queued but nothing is running them" }
```

That is the check to trust. `fly logs -a outreach-worker` is still the place to
find out *why*, but absence of logs is easy to misread and the heartbeat is not:
the worker is never idle for long — `mailbox.sync` runs every 2 minutes and
`enrollment.tick` every 5 — and it writes a heartbeat every 30 seconds
regardless.

**`components.queue` answers a different question and must not be read as this
one.** It is the *app's* view of pg-boss: `queue: down` means the app cannot
reach the queue tables. `queue: up` means only that it can — the tables are
readable whether or not anything is consuming them. In the 15 August incident
the worker was dead for a month while `queue` stayed `up` the entire time; the
`worker` component exists because of that month.

**3. Did anything actually go out today?**

Open `/analytics`. Sends today at zero, with active campaigns and leads enrolled,
is the symptom that most often brings someone to this file. Work through
[Queue backed up](#queue-backed-up-or-nothing-is-sending).

The most common cause of "nothing is sending" is the least alarming one: the
**global kill switch** on `/settings` is on, or `sendingPaused` was left set
after an earlier incident. Check it before you check anything else.

---

## Mailbox disconnected

**Symptom.** `/settings` shows a mailbox as *disconnected* or *degraded*.
`/api/health` reports `mailboxes: degraded`. Messages stop going out and pile up
as `skipped` with the reason `mailbox_unhealthy` — the send path refuses before
it tries, because anything but `healthy` is refused by the pre-send checks. In
the worker log: `mailbox.healthcheck` warnings, or send failures mentioning
`invalid_grant` or `401`.

A mailbox has three states: `healthy`, `degraded`, `disconnected`.
`mailbox.healthcheck` runs hourly and moves it between them.

**Calendar faults are not mailbox faults.** `calendarStatus` is a separate
column and the send path never reads it, so a mailbox showing *Calendar sync is
off* on `/settings` is still sending. If you are here because nothing is going
out, a blocked calendar is not the cause — see
[Calendar sync is off](#calendar-sync-is-off).

**Check.**

```bash
fly logs -a outreach-worker | grep -i "mailbox"
```

The distinction that matters:

- **`invalid_grant` / `disconnected`** — Google revoked the refresh token. Causes:
  the password changed, the operator removed the app at
  <https://myaccount.google.com/permissions>, an admin policy revoked it, or the
  OAuth client is still *Testing* and the 7-day grant expiry ran out. Only a
  human can fix it, by reconnecting.
- **`403` on send with a valid token** — the Gmail API is not enabled on the
  Google Cloud project, or the daily quota is spent. Nothing to reconnect.
- **`degraded`** — recent failures but the grant is intact. Often transient;
  give it one healthcheck cycle before touching anything.

**Fix.** Open `/settings`, find the mailbox, press **Connect** and complete the
Google consent screen with the *same* Google account. The new tokens overwrite
the old ones and the status returns to `healthy` on the next healthcheck.

> **The trap (D38).** A mailbox connected before the `gmail.readonly` scope
> existed keeps *sending* perfectly, and reads nothing back — no replies, no
> bounces, no out-of-office. Google cannot widen a grant retroactively. If replies
> stopped appearing but sending is fine, this is why, and one reconnect fixes it.
> On the consent screen you should see **both** "Send email on your behalf" and
> "Read your email"; if the second is missing, the scope is not being requested
> and the deployment's OAuth configuration is wrong, not the mailbox.

**Confirm.**

1. `/settings` shows the mailbox `healthy`.
2. `curl -s https://YOUR_DOMAIN/api/health | jq .components.mailboxes` → `up`.
3. Send a real test: enrol one lead you control and watch it arrive.
4. Reply to that email from the receiving account. Within about two minutes it
   should appear in `/inbox`. **This is the step people skip**, and it is the only
   one that proves the read scope came back.

Messages skipped while the mailbox was down are not lost. A skipped message is
revived by a later `enrollment.tick` and sent, subject to the daily cap — so a
long outage means a backlog that drains over several days rather than all at
once. That is the cap working, not a fault.

---

## Queue backed up, or nothing is sending

**Symptom.** Enrollments are due, nothing sends, `/analytics` shows zero today.
Or messages sit at `scheduled` or `queued` and the count grows.

**Check, in this order.** Each of these is a *different* fault with the same
symptom, so do not skip ahead.

**a. The kill switch.** `/settings` → the Workspace panel at the top. If it says
sending is paused, that is your answer. §3.3's switch stops everything within one
tick, by design.

**b. Is the worker alive?**

```bash
curl -s https://YOUR_DOMAIN/api/health | jq .components.worker
```

`down` is conclusive — the heartbeat is written every 30 seconds and the detail
carries its age. Then:

```bash
fly status -a outreach-worker
fly logs -a outreach-worker
fly apps restart -a outreach-worker
```

This is the fault that produced the 15 August incident, and it is worth knowing
its shape. `fly.toml` gives the worker no HTTP listener on purpose, so Fly cannot
health-check it and `[[restart]] policy = "always"` only covers a process that
*exits* — not a machine that was stopped, suspended, or never came back from a
failed deploy. The heartbeat is the only thing that catches that class. If
`worker` is `down` and `fly status` shows the machine running, the process is
wedged rather than gone: restart it and read the logs from before the last
heartbeat, which the health detail dates for you.

**c. Is the queue actually deep?** Against the database:

```sql
select name, state, count(*)
from pgboss.job
group by name, state
order by count(*) desc;
```

Read it like this:

- **`created` climbing, `active` at zero** — nothing is consuming. The worker is
  down or cannot reach the database.
- **`active` stuck at the concurrency limit (5) for minutes** — jobs are hanging,
  most likely on a provider call that is not timing out. Restart the worker; the
  jobs return to `created` and are retried.
- **`retry` large** — jobs are failing and backing off. The reason is in the
  worker log; usually a mailbox or a provider problem, not a queue problem.
- **`failed` non-zero** — those exhausted five attempts. See dead letters below.
- **Everything at `completed` and nothing pending** — the queue is fine, and the
  problem is upstream: no enrollments are *due*, or every one of them is being
  refused by a sending rule.

**d. Is it a rule, not a backlog?** If the queue is empty and campaigns are
active, `enrollment.tick` is running and declining to send. The refusals are
counted in the tick's log line, and the usual reasons are all deliberate: outside
the sending window, daily cap reached, warm-up ramp, suppressed address, awaiting
approval, or the workspace is paused.

**Is it backed up, or is that just what 500/day looks like?** Measured by
`npm run loadtest` at the size §8 Phase 10 asks for, on one machine against local
Postgres:

| Measure                    | Value                                          |
| -------------------------- | ---------------------------------------------- |
| Leads enrolled             | 5,000, all due at once                         |
| Daily cap                  | 500                                            |
| Sends on day one           | **exactly 500** — the cap holds                 |
| The other 4,499            | `skipped`, reason `daily_cap` — not dropped     |
| The remaining 1            | `skipped`, reason `suppressed` — never sent to  |
| Tick passes to settle      | 11                                             |
| Time to walk all 5,000     | 333 s — about **67 ms per enrolment considered** |
| Same walk, next day        | 246 s                                          |

Read the timing carefully: 67 ms is per enrolment *considered*, and on this run
4,500 of the 5,000 were considered and refused. A real day at a 500 cap does 500
sends and a much shorter walk. What the number sizes is the backlog: 5,000
enrolments all due at once takes the tick about five minutes to work through,
which is inside the five-minute cron — so a backlog that large keeps the worker
busy continuously until it drains.

The important part is the second row, and it is the thing most likely to be
misread at 2am. **A capped send is recorded as `skipped`, not left `scheduled`.**
It is not lost: the next day's tick revives skipped messages and sends them,
which is how a backlog of 5,000 drains over ten days at 500 a day.

So thousands of `skipped / daily_cap` rows are **normal and correct**, and so is
a tick that runs a dozen passes before it settles. What is *not* normal is
`pgboss.job` filling with `created` or `retry` rows — that is about the worker,
not the cap.

To tell the two apart:

```sql
select status, skip_reason, count(*)
from messages
where created_at > now() - interval '24 hours'
group by 1, 2 order by 3 desc;
```

`skipped / daily_cap` is the cap working. `failed` with an `error` is not.

**Fix.**

```bash
fly apps restart outreach-worker
```

Restarting is safe. Every job is idempotent (§0 rule 10), pg-boss returns
in-flight jobs to the queue, and the shutdown is graceful — `fly.toml` allows 40
seconds so an in-flight send finishes before the machine goes.

If it will not stay up, read the first ten log lines after a restart. The worker
calls `pingDatabase()` before registering anything specifically so a bad
`DATABASE_URL` fails loudly at boot instead of looking healthy and doing nothing.

**Dead letters.** After five attempts a job goes to the `dead-letter` queue and
is reported to Sentry. To see what died:

```sql
select name, data, output, created_on
from pgboss.job
where state = 'failed'
order by created_on desc
limit 20;
```

A dead-lettered job is not retried automatically — that is the point of it. Fix
the cause, then re-enqueue by hand or, for `message.send`, let the next tick pick
the message up again once its blocking condition is gone.

**Confirm.**

1. `fly logs` shows `worker started` with its twelve queue names.
2. `/api/health` → `components.queue: up`.
3. Within five minutes, an `enrollment.tick` line appears in the log.
4. Within fifteen, `/analytics` shows sends today above zero — assuming anything
   was due.

---

## Calendar sync is off

**Symptom.** `/settings` shows *Calendar sync is off — sending is unaffected* on
a mailbox. Meetings are not appearing in Google Calendar, and changes made there
are not read back. In the worker log: `calendar push skipped` with
`reason: calendar_blocked`.

**This does not stop email.** Worth stating plainly, because it used to. A
calendar failure marked the whole mailbox `degraded`, and the pre-send chain
refuses anything that is not `healthy` — so an account that had never opened
Google Calendar had all of its outreach silently stopped. Calendar health now
lives in its own `calendarStatus` column that the send path does not read. If
nothing is sending, the cause is elsewhere: go back to
[Queue backed up](#queue-backed-up-or-nothing-is-sending).

**Two causes, two different fixes.** The message on the card tells you which.

*"This Google account has never opened Google Calendar."* — Google answers
`403 notACalendarUser`. The grant is correct and **reconnecting will not help**.
Sign in at <https://calendar.google.com> once as the sending account and accept
the terms. The next `calendar.push` or `calendar.sync` clears the warning by
itself; nothing has to be dismissed.

*"Google refused the calendar request … Reconnect the mailbox if this
persists."* — the grant predates Phase 8 and has no `calendar.events` scope.
Google cannot widen an existing grant, so reconnect the mailbox from `/settings`.
Nothing already sent is affected.

**Confirm.** `/settings` no longer shows the notice, and:

```sql
select email, status, calendar_status, calendar_error from mailboxes;
```

`status` should be `healthy` and `calendar_status` `healthy`. If `status` is
`degraded` while `calendar_status` is `healthy`, that is a genuine Gmail problem
— see [Mailbox disconnected](#mailbox-disconnected).

---

## Bounce spike

**Symptom.** Bounces climbing on `/analytics`, several in an hour rather than
the occasional one. This is the one on this page that gets worse while you read
about it: sustained bounces damage the sending domain's reputation, and that
damage is slow to undo.

**Check.**

```sql
select date_trunc('hour', occurred_at) as hour, count(*)
from email_events
where type = 'bounce'
  and occurred_at > now() - interval '24 hours'
group by 1 order by 1 desc;
```

Then decide which kind (D35):

- **Hard, `5.x.x`** — "this address does not exist". Already handled: the address
  is suppressed permanently and every enrollment for it stopped. A cluster of
  these means a bad list, not a broken system.
- **Soft, `4.x.x`** — mailbox full, server busy, greylisted. Not suppressed;
  three within 90 days escalate to a suppression. A spike of *soft* bounces from
  one provider is usually rate-limiting or a reputation signal aimed at you, and
  is more serious than the same number of hard bounces.

Look at the domains:

```sql
select domain, count(*) from suppressions
where reason = 'hard_bounce' and created_at > now() - interval '7 days'
group by 1 order by 2 desc limit 20;
```

Concentrated in one domain → that domain is blocking you, and the message is
about your sender reputation. Spread across many → the list is bad. Different
problems, different fixes.

**Fix.**

1. **Stop sending.** `/settings` → the kill switch. Do this before diagnosing
   anything else; every further send while bounces are elevated costs
   reputation. It takes effect within one tick.
2. Identify the source. Which import run did these leads come from? A list bought
   or scraped without verification is the usual answer, and §3.1's rules exist to
   prevent exactly this.
3. Remove the rest of that batch — pause the campaign, or mark the unverified
   leads so they are not enrolled.
4. Do **not** clear the suppression list. It is permanent by design (§3.2), and
   re-sending to addresses that already hard-bounced is the single fastest way to
   get a domain blocked.
5. Resume gradually. Turn the kill switch off, and consider lowering the mailbox
   daily cap for a week. If the domain's reputation took a real hit, restarting
   the warm-up ramp is cheaper than being filtered for a month.

**Confirm.**

1. The kill switch shows sending paused, and `/analytics` shows no new sends.
2. The hourly bounce query is flat for the following hour.
3. After resuming, bounces for the next 200 sends are back to background level.
   If they are not, pause again — the list is still bad.

---

## Provider outage

Four external services, and they fail differently. Google
(<https://www.google.com/appsstatus>), Gemini, Cal.com
(<https://status.cal.com>), and Neon (<https://neonstatus.com>).

| Provider           | What breaks                    | On its own?                                                    |
| ------------------ | ------------------------------ | -------------------------------------------------------------- |
| **Gmail send**     | `message.send` fails           | **Yes** — 5 attempts, exponential backoff to 15 min             |
| **Gmail read**     | `mailbox.sync` fails           | **Yes** — the History API cursor does not advance, so nothing is missed |
| **Gemini**         | personalisation stalls         | **Partly** — the message stays unrendered rather than sending unpersonalised |
| **Cal.com**        | new bookings do not arrive     | **Partly** — Cal.com retries its webhook; long outages lose deliveries |
| **Google Calendar**| `calendar.push` / `sync` fail  | **Yes** — the meeting row is already correct; the calendar catches up |
| **Neon**           | everything                     | **No** — see below                                              |

**The general shape.** Retries are exponential with 5 attempts and a 15-minute
ceiling, so an outage under about half an hour resolves with no intervention and
no data loss. What survives is not luck: every job is idempotent, the Gmail sync
cursor only advances on success, and Cal.com deliveries are deduplicated by a key
derived from the body (D39).

**What needs a hand:**

- **An outage longer than the retry budget** dead-letters jobs. Once the provider
  is back, re-enqueue them — see [dead letters](#queue-backed-up-or-nothing-is-sending).
- **A Cal.com outage past its own retry budget** loses bookings silently, which is
  the worst case here because the prospect believes they have a meeting. Compare
  Cal.com's own bookings list against `/meetings` afterwards.
- **Neon down** takes the whole system down: the app 503s and the worker cannot
  poll. Nothing to do but wait; nothing is lost, because nothing can be written.
  Neon free-tier databases also *suspend* when idle, which looks like a slow first
  query, not an outage.

**Confirm.** After the provider recovers: `/api/health` all `ok`, `pgboss.job`
draining rather than growing, one real test send and one real test reply.

---

## Restore from backup

This procedure has been performed, not just written. The numbers below are
measured, so you can tell "it is working" from "it has hung".

### Taking a backup

```bash
npm run db:backup:prod  # Neon, using .env.production.local
```

Uses `DIRECT_DATABASE_URL` with native PostgreSQL client tools (PG_BIN or
PG_DUMP can override discovery). `npm run db:backup` instead uses development
settings. Neither command falls back to Docker or redirects the destination.

Writes `backups/<database>-<timestamp>.dump` (custom format, compressed) and prints
the size and a row count per table. It refuses to overwrite an existing file and
refuses to write a zero-byte one.

Measured on the development database:

| Measure  | Value                            |
| -------- | -------------------------------- |
| Duration | 4.1 s                            |
| Size     | 4.4 MB                           |
| Contents | 29 tables, 80,096 rows           |

`backups/` is in `.gitignore` deliberately: a dump is a complete copy of every
lead's personal data, and §3.2's deletion right cannot reach into git history.
Keep dumps somewhere you can delete from.

### Restoring

**Read this first: `npm run db:restore` requires an explicit `--target` and will
not infer one.** It drops and recreates the target database. A restore script
that defaults to the live database is a loaded gun (D50), so it refuses to run
against the database in `DATABASE_URL`.

**Drill — verify a backup without touching anything real:**

```bash
npm run db:restore -- --file backups/outreach-<timestamp>.dump --target outreach_restore_check
```

`--file` may be omitted, in which case it takes the newest dump in `backups/`.

It creates the target, restores the archive including extensions, then compares
row counts table by table against the source and **exits non-zero on any
mismatch**. Measured: **5.9 s**, all 29 tables matching. It leaves the scratch
database in place — deliberately, so you can look inside it — and prints the
name to remove in pgAdmin when you are done. Restore errors fail immediately.
The maintenance connection prefers `DIRECT_DATABASE_URL`; explicitly configure
the intended destination before a drill. See `docs/NO_DOCKER.md`.

Against Neon: `npm run db:restore:prod -- --target neondb_restore_check`.
Drilled 2026-10-19 from `neondb-2026-10-18T17-14-48.dump`: 37.5 s, 30 tables,
1,723 rows, every table matching except one new login in `sessions`.

The restore is `pg_restore --file=- | psql --set=ON_ERROR_STOP=1`, in one
transaction, so it needs `psql` as well as `pg_restore`. It is a pipe rather
than `pg_restore --dbname` because `pg_restore` 17+ always emits
`SET transaction_timeout = 0`, which Neon's PostgreSQL 16 rejects. When the
target is older than 17 that one line is dropped from the script.

A mismatch is only a failure if the source has not changed since the dump was
taken; against a live system, compare with the counts the *backup* printed rather
than with today's.

Do this monthly. An untested backup is a belief, not a backup.

**Real recovery, after data loss:**

1. **Stop the worker first.** `fly scale count 0 -a outreach-worker`. A worker
   running against a half-restored database will send from stale state — which
   means sending the same email twice.
2. Restore into a *new* database:
   ```bash
   npm run db:restore -- --file backups/<latest>.dump --target outreach_recovered
   ```
3. Check the row counts it prints, then look at the data: does `/analytics` for
   that period match what you remember? A restore that succeeds mechanically can
   still be the wrong dump.
4. Point `DATABASE_URL` at the restored database — on Neon, rename it, or update
   the variable on both Vercel and Fly.
5. `npm run db:migrate` against the direct URL, in case the dump predates a
   schema change.
6. Bring the worker back: `fly scale count 1 -a outreach-worker`.

**Confirm.**

1. `/api/health` → `200`, `database: up`.
2. Sign in. Lead counts and campaign list match what you expect.
3. `/settings` shows the mailboxes. **They will need reconnecting if
   `ENCRYPTION_KEY` differs from the one in force when the tokens were written** —
   the tokens are in the dump, but encrypted.
4. One test send and one test reply, end to end.
5. Watch the first `enrollment.tick` after the restore closely. Anything sent
   between the dump and the loss is not recorded in the restored database, so a
   small number of duplicate sends is possible. That is the real cost of the
   recovery window, and it is a good reason to back up before anything risky.

---

## Reading the logs

Both halves write one JSON object per line — Vercel's dashboard for the app,
`fly logs` for the worker.

```bash
fly logs -a outreach-worker | grep '"level":"error"'
```

Every app request carries an `x-request-id` header, echoed in the response and
attached to every log line from that request. When a user reports a broken page,
the request id from their network tab finds every line behind it.

**Personal data is not in the logs.** Addresses, names, subjects and message
bodies are stripped before anything is written
(`src/server/observability/redact.ts`), by key name *and* by scanning values for
anything email-shaped. This is deliberate and it has a cost: you cannot grep the
logs for a prospect's address. Use the database for that.

If `SENTRY_DSN` is set, every `error` and `fatal` line is also reported there,
with the same redaction applied first. If it is not set, error reporting is a
silent no-op — which is the default, and is not itself a fault.
