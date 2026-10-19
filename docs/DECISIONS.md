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

**Superseded 2026-10-02:** local Docker Compose and its startup commands were
removed. Development/tests use native PostgreSQL or separate Neon databases.
Production continues using Neon. GitHub CI containers and Fly remote builds
run in the cloud and do not require Docker Desktop. See `NO_DOCKER.md`.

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

`scripts/init-db.sql` optionally installs `citext` and `pgcrypto` for native
development setup. A hosted database (Neon, a CI service container) never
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

---

## D7 — Workspace isolation is enforced in the data layer, not by Postgres RLS

**`PLAN.md` §8 Phase 1 says:** "enforce it in types, not conventions."

**Built:** `scopedDb(workspaceId)` in `src/server/db/scoped.ts`. Row-level
security is **not** enabled.

The type system carries the guarantee: `TenantInsert<K>` omits `workspaceId`,
so there is no parameter through which a caller could write into another
workspace; `FindOptions.where` is ANDed with the scope and cannot replace it;
and `no-restricted-imports` keeps the unscoped `db` handle inside
`src/server/db/`. `tests/integration/tenancy.test.ts` enumerates all 22 tenant
tables and every read method — deleting the scope filter fails 28 of its 37
assertions.

RLS would add a second barrier below the application, so that a bug in this
layer still could not leak across tenants. It was deferred rather than
rejected: it costs a `SET LOCAL` on every transaction and a policy per table
forever, to defend against a multi-tenant scenario that does not exist while
the product has one operator. It can be added later as pure migration work
without changing `scopedDb`'s surface — the decision is reversible, which is
why it is safe to defer. Revisit before the first workspace that is not the
owner's.

---

## D8 — `users.email` is `text`, not `citext`

Every other address column in the schema (`leads`, `mailboxes`, `replies`,
`suppressions`, `meetings`) is `citext`. `users.email` cannot be:
`@auth/drizzle-adapter` constrains that column to `PgText | PgVarchar`, and a
Drizzle custom type does not satisfy it.

Case-insensitivity is preserved by other means — a unique index on
`lower(email)`, and an adapter wrapper that lowercases on write and matches on
`lower(...)` in `getUserByEmail`. Without the lookup override, an address
arriving in different casing would miss the existing user, drive Auth.js into
`createUser`, and fail the index — a hard login failure rather than a silent
duplicate.

---

## D9 — uuid v7 is generated in the application

`PLAN.md` §4 specifies uuid v7 primary keys. Postgres 16 has no `uuidv7()`
function — it arrives in Postgres 18 — so `src/lib/uuid.ts` implements RFC 9562
§5.7 and Drizzle's `$defaultFn` supplies it on insert.

The generator is monotonic within a process: ids issued in the same millisecond
increment a 12-bit counter, and a backwards clock jump borrows from the next
millisecond rather than emit an id that sorts before its predecessor.

---

## D10 — The scoped data layer erases Drizzle's per-table types internally

§0 rule 8 forbids `as` casts "except at validated boundaries". `scoped.ts`
contains several, all inside `buildRepository`, and they are worth naming
rather than hiding.

Drizzle types its query builders against a *concrete* table. Selecting a table
at runtime from a generic key erases that typing, so the internal query core
works with `Record<string, unknown>` rows and restores the concrete type at the
public boundary, where `ScopedRepository<K>` gives callers full inference.

This is type erasure, not unvalidated input: the rows come from Drizzle
against a schema the compiler already checked, and nothing in the erased region
can bypass the workspace filter, which is applied by `scopeWhere` on the same
erased handle. The alternative — 22 hand-written repositories — would triple
the surface area that has to be kept correct as tables are added.

---

## D11 — `imports` carries four columns beyond §4's list

**`PLAN.md` §4 says:** `imports` — workspaceId, filename, rowCount,
createdCount, duplicateCount, errorCount, mapping, status, errorReportUrl.

**Built:** those, plus `rawCsv`, `errors`, `processedCount` and
`suppressedCount` (migration `0002`).

Each exists because §8 Phase 2 asks for something the original column list
cannot express:

- **`rawCsv`** — "upload → column mapping UI → validation preview → confirm"
  spans several requests, so the file has to survive between them. The
  alternatives were a blob store (nothing in the free-tier stack has one) or
  posting the parsed rows back from the browser on confirm, which would let the
  confirmed content differ from the previewed content. It is set to `null` the
  moment the run ends: §3.2's purge cannot be honest while a second, unindexed
  copy of every address sits in a column no lead deletion reaches.
- **`errors`** — "downloadable error report". The report is rendered from this;
  `errorReportUrl` only points at the route that renders it. Bounded by
  `MAX_STORED_ERRORS` so a file that is wrong on every line cannot turn one row
  into a huge document. The *counts* stay exact when it truncates.
- **`processedCount`** — "background import with progress". `processedCount /
  rowCount` is the progress bar; the four outcome counters cannot supply it,
  because a row that is still being worked on has not landed in any of them.
- **`suppressedCount`** — §3.2 refusals are not errors. Folding them into
  `errorCount` would tell the operator they made a mistake when in fact the
  system protected them, and that distinction is the whole point of the
  suppression list.

---

## D12 — The error report is a route handler, not a Server Action

**`PLAN.md` §2 says:** REST route handlers under `/api/` only for webhooks, the
tracking pixel, and the unsubscribe endpoint.

**Built:** a fourth — `GET /api/imports/[id]/errors`.

A Server Action returns a value to React. It cannot set `Content-Disposition`,
and a file download is a response, not a value. The alternative — shipping every
rejected row to the browser and building a Blob there — would move personal data
into client memory for no gain.

It is not a loophole in the tenancy rule: the handler authenticates, resolves
the id through `scopedDb`, and therefore 404s on an id belonging to another
workspace rather than leaking one operator's rejected prospects to another. The
response is `Cache-Control: no-store, private`.

---

## D13 — The CSV parser is written here rather than taken from npm

Phase 2's Definition of Done requires that "malformed rows are reported, never
silently dropped". That needs a parser that reports the *physical line* of every
record — including records containing quoted newlines, where the line number and
the record ordinal diverge — and that hands back a ragged row intact so the
validator can say "expected 6 columns, got 4".

The popular libraries either renumber after multi-line fields, silently pad or
drop ragged rows, or surface them through an out-of-band error callback that is
awkward to pair back to the row it came from. `src/server/leads/csv/parse.ts` is
about 150 lines, covered by 20 unit tests, and has no dependencies.

**Revisited, and the reasoning above is weaker than it was written.** `csv-parse`
does expose both properties — `info: true` gives `record.info.lines`, and
`relax_column_count` preserves ragged rows. The parser stays because it is
written, tested, and passing, not because it is the only thing that could work;
if it ever needs changes beyond a bug fix, swapping to `csv-parse` is the right
move rather than extending it.

What the review of this decision did surface is that the risk was never in the
parser. See D15.

---

## D15 — Encoding is decided on the bytes, before the parser

`uploadCsvAction` originally called `File.text()`, which decodes as UTF-8
unconditionally. Excel for Windows' "Unicode Text" export is UTF-16LE, and older
CRM exports are windows-1252; neither survives that.

The UTF-16 failure is the dangerous one because it is quiet. NUL is valid UTF-8,
so the file still parses and the column count is still right — every header and
cell simply carries a NUL between each character. `email` stops auto-mapping, and
any address mapped by hand is rejected as malformed. The operator is told their
export is broken when it is not, which is worse than a rejection.

No parser can fix this, including a replacement for D13's: by the time anything
sees a `string`, the bytes are gone. So `src/server/leads/csv/decode.ts` decides
first, on the buffer — BOM, then a UTF-16 NUL-density sniff, then strict UTF-8,
then windows-1252 as the fallback that cannot fail. windows-1252 is last and
never guessed *at*: being wrong there costs a few odd accents, whereas being
wrong the other way rejects the file.

A guessed encoding is reported to the upload screen, because a guess that guessed
wrong shows up as mangled names in the sample rows and the operator can only
connect the two if they are told a guess was made.

---

## D16 — The soft dedupe key is reported at import time, not only in the preview

§4's third key — same company domain, same normalised name — was computed and
surfaced as a "possible duplicate" count on the preview screen, and nowhere else.
The count was therefore unusable: the preview's row-level table shows the first
25 rows, so "3 possible duplicates" in a 500-row file named none of them.

`ingestBatch` now evaluates the soft key for every admitted lead and returns
`possibleDuplicate` on the `created` outcome, which `runImport` records as a
`possible_duplicate` issue. Those rows appear in the downloadable report labelled
"Imported — review, possible duplicate".

It stays reported and never enforced, per §4. Two people called Priya Sharma at
one company is unusual but real, and the system cannot distinguish that from one
person entered twice under different addresses. Only the operator can, and they
need the rows to do it.

The count is deliberately *not* persisted to an `imports` column. These rows
imported successfully, so a fifth stat next to "Created / Duplicates /
Suppressed / Rejected" would need explaining; the report link already appears
whenever the report has anything in it, which is the condition that matters.

---

## D17 — `savedViews` is a table, not `localStorage`

**`PLAN.md` §4 does not list it.** §8 Phase 3 asks for "saved views", and this
is where they live.

`src/server/db/schema/prospects.ts` has cited this entry since Phase 3; the
entry itself was never written. Recording it now rather than deleting the
reference, because the reasoning is still the reasoning.

Views could have lived in `localStorage`. They do not, for two reasons: the
command palette resolves them on the server, where browser storage does not
exist, and a view that only exists in one browser is lost on a new machine —
which makes it a bookmark rather than a feature.

`query` holds filter and sort state only. The page number is deliberately
excluded: "everyone who replied" means the same thing on page four, and a view
that reopens on page four of a result set that has since shrunk is a view that
opens empty.

---

## D18 — Four typed columns for the facts the confidence gate counts

**`PLAN.md` §4's column list does not have them.** Migration `0004` adds
`companies.description`, `companies.keywords`, `companies.foundedYear`, and
`leads.headline`.

§6 blocks auto-send when the research brief holds "fewer than two concrete facts
about this **specific business**", because "generic personalisation is worse than
no personalisation — it reads as a mail merge and burns the prospect."

The gate cannot be built on §4's existing columns. Job title, company name,
industry and headcount are present on *every row* of any provider export, so a
gate counting those passes every lead and gates nothing — while producing exactly
the output §6 exists to prevent. "As Head of Ops at Northwind Logistics, a
30-person freight company…" is a sentence that can be sent to five hundred people
with a find-and-replace.

So the operator pulls the wider Apollo export, and these four columns hold what
it carries that a mail merge cannot fake. `src/server/ai/brief.ts` tiers facts
into `generic` and `specific` on exactly this line, and high confidence requires
at least one `specific`.

**Typed columns rather than jsonb.** The alternative was to sweep unmapped
columns into `companies.raw` and have the brief probe it by key name. That was
rejected for the reason the gate exists: a check keyed on an unvalidated shape,
whose key names vary between exports and would silently stop matching if Apollo
renamed a column, is a gate that fails open. These four are columns the compiler
knows about.

### `rawContext` is an explicit choice, not a sweep

The wider export carries more than four useful columns, so `mapRecord` gained a
fifth new option — **"Keep as context"** — which stores a column into
`companies.raw` under its header name.

It is a deliberate mapping choice rather than an automatic sweep of everything
set to "Don't import". Sweeping would store data the operator explicitly said not
to store, and would put a second, unindexed copy of personal data outside the
reach of §3.2's purge — the same argument D11 makes about `rawCsv`. `ignore`
keeps meaning ignore.

### One behaviour change

`headline` was an alias of `title` in `HEADER_ALIASES`. A wide export carries
both columns, and the two were fighting for one slot. "VP Marketing" is a job;
"helping DTC brands stop leaking revenue at checkout" is a person telling you
what they care about — and only the second is a fact the gate counts.

### Existing companies are backfilled

`resolveCompanies` now fills blank fact columns on companies the workspace
already had (`backfillCompanyFacts`). Without it, the operator's first wide
export would be wasted on every company an earlier narrow import created: the
row would be found, its id returned, and the description discarded.

**Blank columns only.** A value already on the row was imported from a source
the operator chose or typed by them, and a later CSV is not evidence that it is
wrong. Overwriting would make re-importing an old file a destructive act.

---

## D19 — The generation schema is a superset, and "one active version" is enforced in the service layer

Two smaller decisions about Phase 4's contracts.

**The output schema.** The operator's prompt specification asks the model for
`{subject, body, confidence, reason_if_low}`. §6 specifies
`{subject, body, personalisationHook, confidence, missingContext[]}`.
`src/server/ai/output.ts` accepts both and stores the union: `reason_if_low` is
folded into `missingContext`, because the review queue needs a *list* to show
beside the notes box rather than a sentence, and `personalisationHook` is what
makes §10's "review 200 messages in under 40 minutes" possible — twelve seconds
per draft only works if the list says why the email is personal without the
operator opening it.

**One active version per name.** `aiPrompts` carries the comment "enforced in
the service layer", and `src/server/ai/prompts.ts` is that layer. Postgres could
do it with a partial unique index on `(workspaceId, name) where active` — which
would be the better home — except that `promoteVersion` has to *move* the flag,
and a non-deferrable partial unique index rejects the intermediate state where
two rows are briefly active inside the transaction. Making it deferrable is the
right fix if this ever needs a second enforcement layer; it was not worth the
migration for a table one person writes to from one screen.

---

## D20 — Confidence is computed in code; the model can only downgrade

`resolveConfidence(gate, modelReported)` returns `high` only when **both** say
`high`.

The model may downgrade itself — it has read the actual brief text and can see
that the one specific fact present is unusable ("Keywords: n/a, none"), which
the gate cannot. It may never upgrade.

This is the whole point of having a gate. A model instructed to "return high
confidence when you have two facts" will count "is a company" as one, and a gate
the generated text can talk its way past is not a gate — it is a suggestion. The
computed tier is stored on the generation as `gateTier`, and the resolved value
as `resolvedConfidence`, which is what `autoSendDecision` reads.

**The gate also decides whether the model is called at all.** A closed gate
returns `blocked` without a request, because generating would spend tokens to
produce a mail merge and then show the operator a plausible-looking email they
are not allowed to send. The playground passes `force` to override this, since
comparing two prompt versions on a thin lead is a legitimate experiment.

---

## D21 — The LLM providers are HTTP clients, not SDKs

`PLAN.md` §2 names the Anthropic SDK. `src/server/clients/llm/` uses
`createHttpClient` for all three providers instead.

§0 rule 6: "Anything that touches the network goes through a typed client with
timeout, retry policy, and error mapping. No bare `fetch` in application code" —
and an ESLint rule enforces it by banning `fetch` outside
`src/server/clients/**`.

An SDK satisfies neither half. It brings its own retry behaviour, which this
codebase cannot see, tune, or test with an injected clock; and it moves the
actual request out of the one directory where network calls are meant to be
reviewable. The request bodies here are four fields each — the dependency would
not be earning its place.

The concrete gain: every provider is testable by injecting an `HttpClient`, so
`gemini.test.ts` covers response mapping, token accounting, truncation and
safety blocks with no API key and no network.

---

## D14 — Verification never returns `catch_all`

`emailStatus` carries `catch_all` per §4, and the DNS verifier
(`src/server/leads/verification/dns.ts`) never produces it.

Detecting a catch-all domain requires an SMTP `RCPT TO` probe against a
deliberately fake address — opening a connection to a stranger's mail server and
pretending to send. That is how a source IP gets blocklisted, which is the exact
outcome §3.3 exists to prevent. A commercial verifier does this from its own
infrastructure, and that is a large part of what the money buys.

The verifier's honest claim is therefore one-sided: it proves an address
**cannot** receive mail, never that it can. `valid` means "the domain accepts
mail; the mailbox is unproven", and the reason string says so. The enum value
stays in the schema for when a paid verifier is installed behind the same
`EmailVerifier` interface.

---

## D22 — The daily cap is one atomic upsert, not `SELECT ... FOR UPDATE`

**`PLAN.md` §3.3 says:** "Per-mailbox daily cap enforced by an atomic counter
row (`SELECT ... FOR UPDATE` on `daily_send_counters`), not by counting
messages."

**Built:** the counter row is exactly as specified, but the lock is taken by a
single `INSERT … ON CONFLICT DO UPDATE … WHERE sent_count < limit`
(`reserveSendSlot`, `src/server/db/queries/sending.ts`).

The two give the same guarantee — the conflict path takes the same row-level
exclusive lock, and concurrent callers serialise on it. The single statement is
the safer shape for one reason: **the lock must not be held across the Gmail API
call.** A read-modify-write spanning `SELECT FOR UPDATE` → network → `UPDATE`
keeps a transaction open for the duration of an HTTP request, serialising every
send from the mailbox behind the slowest one and holding a connection hostage to
a 45-second timeout.

So the slot is reserved first, the send happens outside any transaction, and
`releaseSendSlot` returns the slot only when the send *provably* did not happen.
The consequence is deliberate and documented at the call site: an **ambiguous**
failure keeps its slot, because counting a message that may already be in the
prospect's inbox is the conservative error.

One case the upsert cannot express alone: a limit of zero has no row to conflict
with on the first send of the day, so the insert would grant it. That is guarded
explicitly, and covered by a test.

---

## D23 — `GET /api/u/<token>` shows a page; `POST` unsubscribes

**`PLAN.md` §3.2 says:** "Unsubscribe link in every outbound email, HMAC-signed
token, one-click, no login."

**Built:** one click, over `POST`. `GET` renders a page with a single button.

"One-click" reads like the link should act on sight, and RFC 8058's one-click
does — but over `POST`, which is why the header pair is `List-Unsubscribe` plus
`List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Corporate link scanners
(Outlook SafeLinks, Barracuda, every security gateway) fetch every URL in every
inbound message before the human sees it. A `GET` that unsubscribed would
silently suppress a meaningful share of recipients who never touched the link,
and the operator would read the result as their copy being disliked.

RFC 7231 §4.2.1 requires `GET` to be safe anyway. The recipient still clicks once
from the mail; the scanner clicks nothing. The mail client acting on the header
never sees the page — it `POST`s and gets a 204.

Both methods are rate-limited by IP, and an invalid token gets the same page as
a forged one, so nothing about which failed leaks.

---

## D24 — The rate limiter is in-process

**`PLAN.md`** asks for the tracking pixel endpoint to be rate-limited and does
not say how.

**Built:** an in-memory sliding window (`src/server/http/rate-limit.ts`), not
Redis.

This is a single-operator system running as one app instance (§1). A shared
store would be a second piece of infrastructure to run, monitor and pay for in
order to rate-limit traffic that one process already sees all of.

The trade-off is explicit rather than hidden: **behind more than one instance
the effective limit multiplies by the instance count.** That is acceptable for
requests that are cheap and idempotent, which is why the limiter guards only the
two public endpoints and nothing that spends money or sends mail. Memory is
bounded by an LRU cap that prefers to evict keys *below* their limit, so a flood
of throwaway keys cannot buy an attacker a reset.

**Phase 10 widened the scope.** §8 Phase 10 asks for "rate limiting on all public
endpoints", so `src/middleware.ts` now applies the same limiter to everything
under `/api/` that has no session — 20/min on `/api/auth/*`, 60/min on
`/api/health`, 120/min as the backstop. Doing it in middleware rather than route
by route means a route added later is covered by default rather than by someone
remembering.

Three paths are deliberately **excluded** and keep only their own per-route
limiter: `/api/t/`, `/api/u/` and `/api/webhooks/`. The tracking pixel is the
reason. Gmail proxies every recipient's images through a small pool of Google
IPs, so one campaign's opens all arrive from a handful of addresses — a per-IP
limit in front of it would refuse legitimate traffic from the second recipient
onwards. The pixel's own rule is that it always returns the image whatever
happens, and a 429 there would break that. The unsubscribe endpoint and the
webhook receiver are excluded for the same shape of reason: both are called by
someone else's infrastructure, and both already limit on something better than an
IP — a signed token, verified before any work.

---

## D25 — Phase 4's confidence gate does not apply to a human-approved message

**`PLAN.md` §8 Phase 4's DoD says:** "Low-confidence generations are blocked
from auto-send."

**Built:** `message.send` consults `autoSendDecision` only for a message with no
`approvedBy`.

The gate is on *auto*-send, and its own refusal text names the escape hatch:
"Add context and regenerate, **or send it by hand**." A draft the operator
opened, read, edited and pressed Send on is not an auto-send, and blocking it
would leave that sentence describing something the system does not allow.

Phase 4's DoD stays true because the distinction is structural rather than a
flag: a message created by Phase 6's `enrollment.tick` has no approver, so it is
still blocked. Only the manual path in `sendDraftAction` sets `approvedBy`, and
only after `acceptDraftAction` has recorded a human verdict.

---

## D26 — The unsubscribe suppression is written outside the transaction, and first

`recordUnsubscribe` does four things: write a `suppressions` row, mark the lead
`doNotContact`, stop every running enrolment, and write an activity. Writes 2–4
are one transaction. Write 1 is deliberately outside it, and before it.

**Postgres aborts a transaction on any statement error**, including the unique
violation that §0 rule 7 relies on to make this idempotent. Absorbing that
conflict inside the transaction leaves every subsequent statement failing with
`25P02` — the `catch` swallows the error and the transaction is dead anyway.
Outside, the conflict is recoverable, which is what "the constraint is the
idempotency mechanism" actually requires.

The ordering also puts the failure window on the safe side. If the process dies
between the suppression and the rest, the address is on the list — and §3.2
checks that list immediately before every send, so the scheduled follow-up is
refused regardless of the enrolment still looking active. The opposite order
would leave a stopped enrolment beside a contactable address.

---

## D27 — `enrollment.nextRunAt` advances in the tick, not in `message.send`

**`PLAN.md` §5 lists:** "advance `enrollment.nextRunAt`" among `message.send`'s
responsibilities.

**Built:** `enrollment.tick` derives the next due time by reading the previous
step's `sentAt`. `send.ts` learns nothing about sequences beyond one guard that
refuses a message with no subject or body.

`deliver()` calls Gmail, then writes the message row, then the activity. A
fourth non-atomic write *after* an irreversible external side effect means a
crash at the wrong instant leaves a sent email beside an enrollment that never
advances — a silently stalled sequence, which §10 names as "not done". Deriving
the time instead of storing it is idempotent and self-healing: the tick
recomputes the same answer every five minutes until it lands.

It also costs nothing. The delay is `previousStep.sentAt + delay` (D28), and the
tick already has to read the previous step's message to decide whether it is
still in flight.

Manual channels settle the argument. "Mark as sent" writes `sentAt` without
going anywhere near `send.ts`, and the tick picks it up by the identical rule —
so a LinkedIn step at index 1 schedules step 2 with no special case anywhere.

The accepted cost: `nextRunAt` lags by up to one recheck interval (15 minutes)
plus one tick (5 minutes), on delays measured in days.

---

## D28 — Step delays are relative to the previous step, and the UI says so

**`PLAN.md`** specifies per-step delays and does not say what they are measured
from.

**Built:** `nextRunAt = anchor + delay`, where the anchor is the previous step's
`sentAt` — or `enrolledAt` for step 0, which is the same rule if enrolment is
read as "step −1's send". The defaults of 0/3/7/14 therefore land on days 0, 3,
10 and 24.

Relative is the only definition that survives reality. Absolute offsets from
enrolment mean a step held two days for approval, or delayed by a closed sending
window, silently compresses the gap to the next one — and a mailbox that was
down for a week fires four emails in an afternoon when it comes back.

The cost is that "3, 7, 14" no longer reads as the calendar. So the sequence
editor prints the cumulative schedule above the steps — `day 0 · day 3 · day 10
· day 24` — because the number the operator cares about is when the prospect
hears from them, not the arithmetic.

---

## D29 — A manual-assist step can never be sent by the system

**`PLAN.md` §3.1 says:** do not build a LinkedIn scraper or anything that logs
into LinkedIn programmatically. LinkedIn and WhatsApp are manual-assist: the
system writes the message, the operator sends it.

**Built:** the guarantee is structural rather than a setting. `renderMessage`
leaves any non-email channel as a `draft` and never calls `onReadyToSend`, so
there is no path from a rendered LinkedIn step to `message.send`. `markManualSent`
refuses the `email` channel from the other direction, so the manual "log it"
button cannot be used to mark an email sent without passing suppression, the
daily cap and the warm-up ramp.

A flag would have been one careless UI toggle away from automated outreach on an
account the whole business depends on. Two functions that each refuse the other's
channel cannot be switched off by mistake.

The visible consequence is that a manual step has to be *findable*. `/tasks`
shows the rendered body, a copy button and a deep link — and when the lead has no
LinkedIn URL or no international phone number, it shows the task anyway with the
reason and a link to fix it. A hidden unactionable task is a touch that silently
never happens.

---

## D30 — One approval queue, split by tab; manual steps are not in it

**`PLAN.md` §8 Phase 6 asks for:** approval of sequence steps, and a way to work
manual-assist channels.

**Built:** `/drafts` gains All / AI drafts / Sequences tabs over a discriminated
list, and manual steps go to `/tasks` instead.

They share `/drafts` because they are the same job — read the words, then
decide — and a second inbox is an inbox that gets forgotten. They divide at
`/tasks` because the verbs genuinely differ: a held email step is "approve and
send", which the system then does; a LinkedIn step is "copy, open, send it
yourself, log it", which the system cannot do at all. Putting a message with no
Send button into a queue whose primary action is Send would be a button that
lies.

Because that split is invisible until you go looking for a draft that is not
there, both the `/drafts` empty state and the queue's footer say where manual
steps went, and link to it.

---

## D31 — After dispatching a step, the tick parks rather than scheduling the next

**The plan's own worked example** asserted `nextRunAt === T0+10d` on the same
tick that sends step 2, while its engine spec said to park at `now + 15 min`.

**Built:** the engine spec. `advanceEnrollment` increments `currentStep`, sets
`nextRunAt` to `now + 15 minutes`, and lets the following tick compute the real
due time from the step's `sentAt` once it exists.

The two cannot both be true, because at the moment the tick creates a message it
does not yet know when — or whether — it will be sent. The send may sit in the
queue, land outside the sending window, be held for approval, or be skipped.
Writing a due time then would be recording a guess as a fact.

So `nextRunAt` is a recheck timer, not a promise, and everything downstream
follows from that: a step in flight parks 15 minutes, one awaiting approval an
hour, a stalled one gives up after 48 hours. `retryPlanFor` gained a `pause`
outcome alongside `proceed`/`stop`/`revive` for the two cases where waiting
longer cannot help — a low-confidence draft nobody has read, and a sending window
that can never open — and pausing raises a task instead of retrying forever.

The integration test asserts this shape directly: it sends step 2 at `T0+3d`,
then checks `nextRunAt === T0+10d` on a later tick rather than the same one.

---

## D32 — A reply is stored in `replies`, not as an inbound `messages` row

**§4 defines both**, and `messages.direction` has an `inbound` value that
nothing has ever written.

**Built:** `mailbox.sync` writes `replies` only. `messages` stays outbound.

`src/server/db/queries/timeline.ts` reads both tables into one union, so a reply
written to both would appear on the lead's timeline twice — once as a message
and once as a reply, with the same words under two different headings. §7 makes
that timeline the product's signature element and says one screen should answer
"what is going on with this person" completely; the same sentence twice is the
opposite of that.

`replies` is also the richer table for the job: it carries `intent`,
`confidence` and `classifiedAt`, which is what `/inbox` groups by. The `inbound`
direction stays in the enum for a future channel that has no reply semantics.

---

## D33 — Inbox mail that matches no lead is discarded, never stored

**§5 says** "match inbound messages to threads → create `replies`".

**Built:** `matchInbound` resolves through four strategies and returns `null`
when none hit; the sync counts that message as discarded and stores nothing.

This is not an optimisation. `mailbox.sync` reads the operator's **real
mailbox** — their accountant, their bank, their family are in it — and the only
thing standing between that and this database is the match. So the match is
written as a filter with no fallback: it never creates a lead from an unknown
sender, and there is no "unmatched" table for those messages to accumulate in.

The consequence is accepted: a reply from an address we have never seen, in a
thread we never sent, is invisible to the app. It is also, from the data's point
of view, indistinguishable from personal mail — and the operator still has it in
Gmail, where it arrived.

An integration test asserts the negative directly: an unrelated message
increases neither `leads` nor `replies`.

---

## D34 — Out-of-office is decided by headers, before any model runs

**§5 requires** that "auto-replies and out-of-office do not count as replies in
analytics and do not stop the sequence — they reschedule it", and §8 Phase 7
makes it a Definition of Done.

**Built:** `detectAutoReply` in `src/server/inbox/parse.ts` reads RFC 3834's
`Auto-Submitted`, plus `X-Autoreply`, `X-Autorespond` and `Precedence`. A
positive verdict is applied at confidence 1.0 and `reply.classify` is never
enqueued.

Three reasons, in order of weight:

1. **It is definitive.** `Auto-Submitted: auto-replied` is a machine stating
   that it is a machine. A language model reading the same message is guessing
   at something already declared.
2. **A DoD that depends on a probability is not a DoD.** "Out-of-office
   reschedules rather than stopping" has to hold every time, and a model that is
   right 97% of the time ends one sequence in thirty-three by mistake.
3. **It is free.** An operator sending 200 emails a week collects a great many
   vacation responders, and none of them should cost a token.

A subject line is a *weak* signal and never decides on its own — a human writing
"sorry, I was out of office last week" is a reply, and treating it as a
responder would leave their sequence running. The classifier keeps
`out_of_office` and `auto_reply` in its label set anyway, for responders that
omit the headers.

When the model *does* return `out_of_office` below the confidence floor,
`apply.ts` converts the reschedule into a stop. Guessing "just a responder" and
being wrong means continuing to mail someone who actually replied; guessing the
other way costs a follow-up the operator can send by hand.

---

## D35 — A hard bounce suppresses; a soft bounce does not

**§3.2 lists** `hard_bounce` as a suppression reason. §8 Phase 7: "A hard bounce
suppresses the address and stops every enrolment for it."

**Built:** `detectBounce` reads the SMTP status out of the
`message/delivery-status` part. `5.x.x` suppresses and calls `stopOnBounce`;
`4.x.x` writes an `emailEvents` row and nothing else. Three soft bounces to the
same address within 90 days escalate to a suppression.

The distinction is the difference between two very different facts. A 5.x.x is
"this mailbox does not exist" — sending again fails again forever, and repeatedly
trying is exactly what wrecks a domain's reputation. A 4.x.x is "the mailbox is
full" or "the server was busy", which describes a real person who will read
their mail on Thursday. Suppressing them would silently delete a live prospect,
and §3.2's suppression is permanent by design.

A report whose status cannot be read is treated as **soft**. The conservative
error is retrying a dead address once more; the expensive error is permanently
blocking a live one.

Bounces have no unique index to collide on, because they are not stored in
`replies`. The `bounce_detected` activity row carries the provider message id
and doubles as the idempotency guard — which is why it is written even when
there is no outbound message to attach the `emailEvents` row to.

---

## D36 — Corrections are logged on `aiGenerations`, not in a new table

**§8 Phase 7** requires that "corrections are logged as training signal".

**Built:** correcting a reply's intent sets `accepted: false`, `edited: true`
and writes `correctedFrom`/`correctedTo` into the generation's `output`.

Phase 4 already built exactly this mechanism for the personalisation prompt, and
§6 already reads it: "Track whether the operator edited the output and by how
much — edit distance over time is the signal for whether the prompt needs a new
version." A classification is a generation, a correction is an edit, and the
question being asked of both is identical — *is the active prompt version still
good enough?* A second table would split one answer across two places and give
the cost dashboard and the playground different views of the same prompt's
health.

A reply classified from headers has no generation, so nothing is written.
Correcting one of those says something about the sender's mail server, not about
a prompt.

---

## D37 — A correction applies the new intent, but never un-stops a sequence

**Built:** `correctReplyIntent` runs the same `applyIntent` the classifier does,
so relabelling a reply as `unsubscribe_request` really does suppress the address.
There is no inverse: relabelling `positive` as `auto_reply` does not resume the
stopped sequence.

Both halves matter, and they point in opposite directions on purpose.

Applying the correction is what makes the label mean something. A dropdown that
only edited a word in a table would let an operator mark a reply "unsubscribe
request" and still leave the address mailable — §3.2 says an unsubscribe in a
reply is honoured the same as clicking the link, and "the same" has to be
literal.

Not resuming is the other side of the same care. Resuming a sequence means
sending a stranger another cold email, and doing that as a *side effect* of
someone tidying up a label is the one mistake in this system that reaches a real
person and cannot be taken back. Re-enrolling the lead is one click and is
unambiguously a decision.

The dropdown says both of these in a footnote, because neither is guessable.

---

## D38 — The `gmail.readonly` scope, and the reconnect it forces

**Phase 5 requested** `gmail.send` only, and said so in a comment: "Reading the
mailbox is Phase 7's job and asking now for a restricted scope nothing uses
would be the kind of consent screen that makes an operator close the tab."

**Built:** `MAILBOX_SCOPES` now also requests `gmail.readonly`, and
`mailboxes.grantedScopes` records what Google actually issued.

Google cannot widen an existing grant retroactively, so **every mailbox
connected before Phase 7 must be reconnected once**. That cost was accepted when
Phase 5 chose the narrow scope, and the narrow scope was still right: a first-run
consent screen asking to read the operator's entire mailbox, for an app that at
the time could only send, is how a trial ends.

What matters is that the state is *visible*. A send-only mailbox sends perfectly
and finds no replies — the worst kind of failure, because nothing appears
broken. So the granted scope is stored rather than assumed, `mailbox.sync` skips
such a mailbox with a named warning instead of generating a 403 every two
minutes, and the settings screen shows "Reply detection is off — reconnect to
turn it on" with the button beside it, per §7's rule that errors say what
happened and what to do.

`readonly` rather than `modify`: nothing in this system labels, archives or
deletes anything in the operator's mailbox, and asking for a permission it does
not exercise is how an app loses both an operator's trust and Google's
restricted-scope review.

---

## D39 — The Cal.com idempotency key is derived from the body

**`PLAN.md` §4 says:** `webhookEvents` — provider, externalId (unique) —
"idempotency guard for all inbound webhooks", and §8 Phase 8's Definition of
Done is "a replayed webhook creates exactly one meeting".

**The problem:** Cal.com sends no per-delivery identifier. There is no
`X-Delivery-Id` header and no id in the envelope, so there is nothing to store
in `externalId` directly.

**Built:** the key is `${triggerEvent}:${uid}:${sha256(rawBody)}`.

The hash is what does the work. A genuine retry replays byte-identical content,
so it collides with the row already stored and `on conflict do nothing` returns
nothing — which is the whole of the Definition of Done, enforced by an index
rather than by a check in the handler. A different lifecycle event for the same
booking (created, then cancelled) differs in both the trigger and the body, so
it does not collide and is processed.

The trigger and uid sit in front of the hash in the clear because the alternative
— a bare 64-character digest — is unreadable when someone is looking at
`webhook_events` trying to work out what happened at 09:14.

The rejected alternative was keying on `(trigger, uid)` alone. That is stable and
short, and it silently drops the *second* legitimate change to a booking: a
prospect who reschedules twice would have the third payload discarded as a
duplicate of the second.

---

## D40 — The workspace travels in the webhook URL, not in the payload

**`PLAN.md` §0 rule 9 says:** every write is workspace-scoped, enforced by the
data layer.

**The problem:** a webhook receiver runs before any session exists. The request
is bytes from Cal.com's servers, and something has to say which tenant those
bookings belong to.

**Built:** the endpoint is `/api/webhooks/calcom/[token]`, where the token is an
HMAC-signed value naming the workspace — the same construction the unsubscribe
link and the tracking pixel already use, extended with a workspace-only arity
(`signWorkspaceToken`). The settings screen renders the exact URL with a copy
button.

The alternative was resolving the workspace from the attendee's email address by
searching leads across every tenant. That is a cross-tenant read on unauthenticated
input, performed *in order to decide* which tenant the caller is — exactly the
shape §0 rule 9 exists to forbid. It also fails on the common case of someone
booking from a personal address.

Two independent things authorise a delivery and neither is trusted alone: the
Cal.com signature proves the payload came from an account holding the shared
secret, and the URL token says which workspace it is for. A leaked secret without
the URL, or the URL without the secret, gets nothing.

Arity keeps the two token families apart: a workspace token has two payload
parts and `verifyLinkToken` requires three or four, so a booking link's token
cannot be replayed as a webhook URL or the reverse — before the purpose code is
even compared.

---

## D41 — Google Calendar event ids are chosen by this system

**`PLAN.md` §0 rule 7 says:** every background job is idempotent — "use
idempotency keys and unique constraints, not 'check then write'".

**Built:** every event written to Google carries a client-supplied id derived
from the meeting's uuid (`oe` + the hex digits, which is inside Google's
base32hex id alphabet). A retried insert therefore collides with the event it
created last time; Google answers `409`, and the client maps that to a patch of
the existing event.

This is why `calendar.push` may retry when `gmail.ts` deliberately may not. A
retried Gmail send delivers a second cold email to a stranger; a retried calendar
write overwrites one row on the operator's own calendar with identical content.

The same decision solves the **two-way sync loop**. Push writes an event,
Google's next incremental list reports it as changed, and a handler that cannot
distinguish its own writes from the operator's pushes again — forever.
`meetings.googleSyncedAt` records when this system last wrote, and
`pullCalendarChanges` ignores any remote change whose `updated` timestamp is not
strictly newer.

`sendUpdates=none` on every write: Cal.com has already emailed the attendee its
own confirmation, and a prospect who booked once should not receive two
invitations from two systems.

---

## D42 — A cancellation raises a task and never resumes the sequence

**`PLAN.md` §8 Phase 8's Definition of Done says:** "Cancellation reverts the
lead stage and reopens follow-up."

**Built:** the lead moves `meeting_scheduled` → `positive`, a task appears
("They cancelled — offer another time"), and **nothing touches `enrollments`**.

"Reopens follow-up" is read as the operator following up, not as the cold
sequence restarting. §3.3's stop-on-reply cancelled those enrolments because the
prospect became a conversation, and cancelling a call does not make them a cold
lead again. Dropping someone back into an automated drip minutes after they
cancelled is the most tone-deaf thing this product could do, and it is the kind
of thing a recipient screenshots.

The stage reversal is deliberately narrow, and it is the **only** reversal in
the system. Only a lead still sitting at `meeting_scheduled` moves, and only one
step, to `positive` rather than `replied` — the booking happened, and that
remains evidence of interest after its cancellation. A lead who has since reached
`won` is left alone: a deal that closed on the call, followed by the calendar
entry being tidied up, must not quietly delete a customer.

The integration test asserts this on the `enrollments` rows themselves — status,
`currentStep` and `nextRunAt` all unchanged — rather than on a log line, because
a guarantee about what did *not* happen has to be checked against the table.

---

## D43 — The booking link is a merge field, not a prompt variable

**`PLAN.md` §6 says:** prompts are versioned in the database and the
personalisation service works from stored fields only.

**Built:** `{{bookingLink}}` is added to `MERGE_FIELDS` in
`campaigns/merge.ts`, and is **not** offered to the AI personalisation prompt.

The seeded `outreach.first_touch` prompt forbids any URL in the first email —
"the demo goes in the follow-up, only after they say yes." Handing the model a
booking link is an invitation to put one straight back in, and a rule enforced by
a paragraph of prompt text is a rule that holds until the next prompt version.

A merge field appears only where an operator typed it, which is the later,
hand-written follow-up step where a booking link actually belongs. The
restriction is structural rather than instructional, in the same spirit as
`render.ts` having no branch that could enqueue a LinkedIn send.

The link is built per *message* rather than per campaign, because the signed
`metadata[ref]` inside it names one lead — which is what lets a booking made from
a personal address still resolve to the right prospect.

---

## D44 — One materialised view is the source of every attributed number

**`PLAN.md` §8 Phase 9 says:** "Materialised views for the funnel." §5 schedules
`metrics.rollup` on `0 3 * * *`.

**Built:** one view, `mv_message_facts`, refreshed every fifteen minutes.

The obvious reading of a nightly rollup is that the fast-moving headline numbers
are queried live and only the expensive attribution comes from the view. That
was the first design and it is wrong, for a reason that only shows up once the
page exists: the same word then has two implementations. "Replied" computed live
from `replies` and "replied" computed from the view's attribution rule are
different sets — the live one counts a reply the view has not attributed to any
step, and the view's one excludes an out-of-office the live query would have to
remember to exclude. Two implementations of one word drift, and when they drift
the operator gets a headline of 12 above a step table summing to 9 with nothing
on screen to say which is true.

So the rule is mechanical instead. **Anything attributed to a sent message is
read from the view.** **Anything that is a plain row count of a thing that can
exist without a send — leads added, meetings booked — is counted live on its own
table**, because a lead can be imported and never emailed and a call can be
booked from a link shared by hand, and a number that hid those would be wrong in
the other direction.

The cost of one source is that the view has to be current, which is why the cron
is `*/15 * * * *` rather than §5's `0 3 * * *`. That schedule *includes* 03:00,
so the nightly rebuild §5 asks for still happens; the extra passes exist because
§7's first metric is "positive replies **this week**" and a view rebuilt only at
03:00 answers that question about yesterday every time it is asked on a Friday
afternoon. Each pass is `REFRESH ... CONCURRENTLY`, so no page load ever blocks
behind one, and the Phase 9 bench puts it at 1.8 seconds against 100k messages —
a duty cycle of roughly 0.2%, which the free tier does not notice.

What remains is that the page can be up to fifteen minutes behind, and that is
made visible rather than hidden: every screen prints "counted as of" with the
last refresh, and offers a button that enqueues another.

---

## D45 — A reply belongs to the last message sent before it

**`PLAN.md` §8 Phase 9 says:** "step-level breakdown showing which sequence step
actually produces replies."

**Built:** a reply is attributed to the newest send to that lead at or before it
arrived, preferring one in the same provider thread. Ties break on message id.

Nothing in a reply names the step it answers. Gmail gives a thread, and a thread
usually contains one campaign's whole sequence, so the thread alone cannot pick
between step 1 and step 3. Recency can, and "the last thing they saw before they
wrote back" is also what actually happened.

The thread preference sits *above* recency rather than replacing it because of
one real case: a lead enrolled in two campaigns at once can receive a message
from the other one between the send and the answer. Ordering on recency alone
would credit the interloper. Ordering on thread alone would fail whenever the
thread is unknown, which it is for any reply the sync matched by address.

Auto-replies and out-of-office are removed *before* attribution runs, not
filtered out afterwards. §5 requires they not count, and doing it early means a
lead whose autoresponder fired on Tuesday and who answered properly on Thursday
has their real answer attributed to the right step — filtering downstream would
have let the autoresponder consume the attribution slot.

Ties break deterministically because the alternative is a number that changes
between two refreshes of unchanged data, which is the fastest way to make an
operator stop trusting a page.

---

## D46 — Drill-through extends the lead grid rather than building a second one

**`PLAN.md` §8 Phase 9 says:** "Every number drills through to its lead list."

**Built:** five parameters on the existing `/leads` query — `campaign`, `step`,
`metric`, `by`, and an event date range — resolved by one `EXISTS` against
`mv_message_facts`.

The alternative was a dedicated results page per metric. It would have been
easier to write and worse to use: the operator who has just found that step 3
produced nine replies wants to tag those nine, enrol them somewhere, or open one
— and all three of those already exist on the grid. A second list would have to
grow its own bulk actions, its own saved views, its own keyboard handling, and
would still be a different table to learn.

The `EXISTS` reads the same view the number came from. Recomputing "replied to
step 3" from `messages` and `replies` would be a second implementation of D45's
attribution rule, and the first time the two drifted the operator would click a
9 and land on a list of 7.

`by` exists because the page dates some metrics by the send and others by the
arrival, and a link that dropped the distinction would land on a list whose size
did not match the figure that was clicked.

---

## D47 — Open rate names its own denominator

**`PLAN.md` §7 says:** "Open rate appears last, in muted text, labelled as
unreliable due to mail privacy protection." §3.2 makes tracking opt-in per
campaign.

**Built:** the denominator is sends whose campaign had tracking on, not all
sends; and where that is zero the page prints "not tracked" instead of a
percentage.

Two failures avoided. Dividing opens by *every* send understates the rate by
however much of the range was untracked, which on the default configuration —
tracking off — is all of it. And rendering `0%` where nothing was tracked reads
as "nobody opened anything", which is a claim the system is in no position to
make.

The numerator is restricted to the same trackable set as the denominator. Without
that, a send whose campaign later switched tracking off keeps its recorded open
and the rate can exceed 100% — the kind of number that makes an operator
distrust the entire page rather than the one row it appears in.

---

## D48 — The logger is hand-rolled, not pino

**`PLAN.md` §2 names** pino for structured logging, and §8 Phase 10 asks for
"structured logging with request IDs and no PII".

**Built:** `src/server/observability/log.ts` — about a hundred lines writing one
JSON object per line to stdout, with `child()`, a level threshold from
`LOG_LEVEL`, and a redaction pass. `src/worker/log.ts` is now a one-line
re-export so the twelve job handlers did not have to change.

The interface was already pino's subset, written in Phase 5 and unit tested. What
pino would have added is redaction and transports. Redaction is the one thing
that had to exist, and it is twenty lines here because it is doing something
pino's `redact` cannot: matching by **key name and by value**, so an address
someone interpolated into a message string is caught as well as one passed under
a key called `email`.

Transports are the argument for pino and the reason against it here. Its speed
comes from a worker thread doing the serialising, which needs a Node runtime it
controls. This logger is imported by Next server components, route handlers,
Server Actions **and** the worker; the app half runs inside Next's bundler, where
`pino-pretty` and thread transports are a known source of "works in dev, silent
in production". Both destinations — Vercel's log drain and Fly's — read stdout
and parse JSON lines. There is nothing left for a transport to do.

**What this gives up:** pino's serialisers, its ecosystem (`pino-http`,
`pino-roll`), and its performance under sustained load. The last one is real and
irrelevant at this volume: 500 sends a day is a few thousand log lines, not a few
million.

The redaction module is deliberately shared with the Sentry client (D49), so a
field that is too sensitive to log cannot be reported.

---

## D49 — Sentry is an HTTP client, not the SDK

**`PLAN.md` §2 and §8 Phase 10** both say "Sentry" and neither says how.

**Built:** `src/server/clients/sentry/` — `parseDsn`, an envelope encoder, and a
reporter over the same `createHttpClient` every other integration uses (D21).
`@sentry/nextjs` is not installed.

Sentry's wire format for an error is one POST of an NDJSON envelope. Writing it
is ninety lines. Installing `@sentry/nextjs` instead would have put a build
plugin into `next.config.ts`, wrapped the bundler, and added instrumentation to
both the client and server bundles — for a single-operator application whose
error volume is measured in events per week.

Keeping it a typed client also keeps it under §0 rule 3: every external call goes
through `src/server/clients/**`, has a Zod-validated response, a timeout and a
retry policy, and is testable by injection. The SDK is exempt from all of that by
being a black box.

**What this gives up, precisely:**

- **Source maps.** A stack trace points at bundled output, not at `send.ts:274`.
  The frame's `in_app` flag still separates this code from `node_modules`.
- **Tracing and performance.** No spans, no transactions, no web vitals.
- **Session replay and breadcrumbs.** No automatic context about what happened
  before the error.
- **Automatic instrumentation.** Every capture site is explicit. In practice that
  is three: `onRequestError`, the worker's process handlers, and
  `logger.error`/`fatal`, which reports without the call site asking.

It is capped at 30 events a minute, never throws, and never blocks the caller.
Its own failures go straight to `process.stderr` — routing them through the
logger would be a cycle, because `logger.error` reports to Sentry.

Without `SENTRY_DSN` every entry point returns immediately, which is the default
configuration and the path that gets the test. A GlitchTip DSN works unchanged:
the envelope endpoint is the same protocol.

---

## D50 — Restore requires an explicit target database

**§8 Phase 10 asks for** "backup and restore procedure, tested", with the phase's
Definition of Done being "a restore from backup into a clean database succeeds".

**Built:** `npm run db:backup` writes a `pg_dump -Fc` archive.
`npm run db:restore` **requires `--target <database>`**, refuses a target equal to
the database in `DATABASE_URL`, and drops and recreates whatever it is given.

The refusal is the whole design. A restore script that defaults to the current
database is one tab-completion away from replacing a live system with last
night's copy, and the moment it is needed is the moment nobody is at their best.
Requiring the target to be typed makes the destructive act explicit, and the
name is validated against `^[a-z_][a-z0-9_]*$` — which is also the injection
guard, since a database name cannot be a bind parameter in `CREATE DATABASE`.

Restoring **beside** the live database rather than over it is also what makes the
drill runnable at any time: the script restores into a scratch database, compares
row counts table by table against the source, exits non-zero on a mismatch, and
prints the command to drop it. That comparison is what caught the first two
attempts — a `pg_restore` flag that takes no argument, and an archive path a
container could not see — both of which reported success and restored nothing.

Measured on the development database: 4.1 s to back up 4.4 MB across 29 tables
and 80,096 rows; 5.9 s to restore, every table matching. Those numbers are in
`docs/RUNBOOK.md` so an operator can tell "still working" from "hung".

The archive always travels over a pipe rather than as a path argument, because
`pg_dump` may be running inside the Postgres container and cannot see a host
path. Deleting a dump matters: `backups/` is in `.gitignore`, since a dump is a
complete copy of every lead's personal data and §3.2's deletion right cannot
reach into git history.

## D51 — Apollo and Hunter spend money per row, so the defaults never do

The two adapters landed together (`src/server/leads/sources/apollo.ts`,
`hunter.ts`) once there were keys to run them with, and everything downstream of
`RawLead` took them unchanged — which is the whole claim §3.1's seam was making.
Three decisions inside them are worth writing down, because all three are about
cost, and cost is the thing a provider adapter gets wrong quietly.

**A locked Apollo email is dropped, never imported.** A search result the plan
has not unlocked carries the literal string `email_not_unlocked@domain.com`. It
is syntactically valid, it survives normalisation, and the DNS verifier calls it
`valid` because `domain.com` genuinely accepts mail — so nothing between the
adapter and the send path would catch it. It would hard-bounce, which §3.3 names
as the fastest way to damage a sending domain. The placeholder is recognised in
the client (`isLockedEmail`) and the row yields with `email: null`, keeping the
name, title and LinkedIn URL that are still worth having.

**Revealing an email is opt-in per run.** `people/match` costs an export credit
per person whether or not it finds anything. `--reveal-emails` is off by default,
and the CLI prints what the run will spend before it spends it.

**Setting `HUNTER_API_KEY` does not change what an import costs.** Hunter's
verifier answers questions the DNS one cannot — `catch_all`, a real mailbox check
— and costs a credit per address. Selecting it automatically because a key
happened to be present would mean configuring a *lead source* silently made every
CSV import spend verification credits: a 500-row file is ten times Hunter's free
monthly allowance, discovered halfway through a run. So `EMAIL_VERIFIER` selects
it explicitly, defaults to `dns`, and `src/env.ts` refuses `hunter` without a key.

### Why the entry point is a script and not a page

`scripts/source-leads.ts`, not a search screen. A provider search is not a
mid-flow action like a CSV upload: it spends money per run, it wants to be
edited and re-run, and a half-right query in a UI costs credits with nothing to
show for them. The script is ~200 lines against a page's several hundred, and it
calls `runSourceImport` — the same path a page will call when there is one.

`runSourceImport` is a second runner beside `runImport` rather than a branch
inside it, because the two differ where it matters: a file exists in full before
the run starts, so it can be previewed, counted and replayed from
`imports.rawCsv`. A provider search cannot be replayed — the same query run twice
costs twice and may answer differently — so there is no preview, no stored
payload, and no total to show progress against. What they share is everything
after `RawLead`, and neither re-implements any of it.
