# OutreachEngine — Production Build Prompt for Claude Code

> **How to use this file:** Do not paste the whole thing at once. Paste **Section 0 + Section 1 + Section 2 + Section 3** first as the project brief, let Claude Code produce a plan and Phase 0, then paste **one phase at a time** from Section 8. Each phase has its own Definition of Done and commit message.

---

## 0. Instructions to Claude Code

You are building a production system, not a demo. Follow these rules for the entire project:

1. **Always enter plan mode first.** Before writing code for any phase, output a written plan: files to create, files to modify, migrations, and risks. Wait for my approval.
2. **Do not skip ahead.** Build only the phase I give you. If a later phase's code is needed as a stub, write the stub with a `// TODO(phase-N)` marker and a typed interface — never a silent placeholder.
3. **Run `npm run build` and `npm run test` before every commit.** If either fails, fix it before committing.
4. **Commit at the end of every phase** with the exact commit message given in that phase. One phase = one commit unless the phase says otherwise.
5. **Never invent data.** No fake seed data outside `scripts/seed-dev.ts`, no hardcoded example leads in application code, no placeholder API responses that look real.
6. **Every external call is fallible.** Anything that touches the network goes through a typed client with timeout, retry policy, and error mapping. No bare `fetch` in application code.
7. **Every background job is idempotent.** Assume it will run twice. Use idempotency keys and unique constraints, not "check then write."
8. **Type safety is non-negotiable.** TypeScript `strict: true`, no `any`, no `as` casts except at validated boundaries. All external input parsed with Zod before it touches business logic.
9. **Every write is workspace-scoped.** There is no query in this codebase that reads or writes tenant data without a `workspaceId` filter enforced by the data layer, not by the caller remembering to add it.
10. **Ask me before adding a paid third-party service** that isn't listed in Section 2.

---

## 1. What this product is

A single-operator outreach system for a freelancer/agency. It finds and stores prospects, researches them, writes personalised first-touch messages with AI, sends them from the operator's real mailbox on a schedule, detects and classifies replies, books meetings, and reports on conversion — so the operator spends their time on calls, not on prospecting admin.

Primary user: one person (the agency owner). Design for a single active workspace but model multi-tenancy correctly from day one, because the same codebase will later run for a small team.

**The metric the whole product optimises:** positive replies per week. Everything else — opens, sends, lead count — is diagnostic, not a goal. The UI must reflect this.

---

## 2. Architecture decisions (these are fixed — do not substitute)

**Framework:** Next.js 15 (App Router), TypeScript strict, React Server Components by default. Client components only where interactivity requires it.

**Database:** PostgreSQL 16. Hosted on Neon or Supabase. **Drizzle ORM** with `drizzle-kit` migrations. No raw SQL in app code except in clearly named repository functions under `src/server/db/queries/`.

**Background jobs:** `pg-boss` running in a **separate long-lived worker process** (`apps/worker` or `src/worker/index.ts` run via `tsx`). Do not put job execution in Next.js route handlers or serverless functions — scheduled follow-ups and mailbox sync need a real worker with guaranteed execution. pg-boss uses the same Postgres instance, so there is no Redis dependency.

**Auth:** Auth.js v5 (NextAuth) with Google OAuth as the only provider. The same Google grant is reused for Gmail and Calendar scopes (incremental authorisation, requested separately at mailbox-connect time — not at login).

**Email sending:** Gmail API on the operator's own Google Workspace mailbox. This is deliberate: 1:1 outreach at freelancer volume has far better deliverability from a real mailbox than from an ESP, and replies land in a real inbox. Transactional email (magic links, internal alerts) goes through Resend and must use a *different* sending domain than outreach.

**AI:** Anthropic SDK, `claude-sonnet-4-6`. All prompts versioned in the database, all generations logged with token counts and cost.

**Validation:** Zod at every boundary. **Data access:** typed Server Actions for mutations from the UI; REST route handlers under `/api/` only for webhooks, the tracking pixel, and the unsubscribe endpoint.

**UI:** Tailwind CSS v4, shadcn/ui, TanStack Table for the lead grid, Recharts for charts, `nuqs` for URL-state filters, `cmdk` for the command palette, `next-themes` for dark mode.

**Testing:** Vitest (unit + integration against a real Postgres via Testcontainers or a `test` schema), Playwright (e2e on the critical path: import lead → enrol → send → reply → meeting).

**Observability:** Sentry (errors + traces), `pino` structured logging with request IDs, `/api/health` returning DB + queue + mailbox status.

**Deployment:** Next.js app on Vercel. Worker on Railway or Fly.io as a separate always-on service. Both read the same `DATABASE_URL`.

---

## 3. Non-negotiable constraints (build these in from Phase 1 — retrofitting is not possible)

These are not optional polish. They are what separates a system that runs for two years from one that gets the operator's domain blacklisted in six weeks.

### 3.1 Lead sourcing must be pluggable, and must not automate LinkedIn

**Do not build a LinkedIn scraper, headless-browser automation, or anything that logs into LinkedIn programmatically.** It violates LinkedIn's terms, and in practice it gets the account permanently restricted — which for a freelancer means losing the professional identity the whole business runs on. Scrapers also break every few weeks when the DOM changes, so the maintenance cost is real and permanent.

Instead, build a `LeadSource` adapter interface with these implementations:

```ts
interface LeadSource {
  readonly id: string;
  readonly name: string;
  readonly consentBasis: ConsentBasis;
  search(params: SearchParams, ctx: Ctx): AsyncIterable<RawLead>;
}
```

| Adapter | How it works |
|---|---|
| `csv` | Column-mapping importer with preview, per-row validation, dedupe report. The workhorse — everything can be exported to CSV. |
| `apollo` / `pdl` | Licensed B2B data providers with real, paid APIs. Filter by title, headcount, industry, geo, keywords — exactly the filters the operator wants, legitimately. |
| `hunter` | Email discovery + verification from a company domain. |
| `places` | Google Places API — for local-business prospecting (name, category, rating, review count, phone, area). |
| `manual` | Single-lead capture form. The operator is browsing LinkedIn themselves, sees a good fit, and saves them in one paste. Human-in-the-loop, no automation. |

`LinkedInProfileUrl` is stored as a plain field on the lead for every adapter. The operator opens it in their own browser. The app never fetches it.

For LinkedIn messaging: build it as a **manual-assist channel**. The system generates the message, shows a copy button and a deep link to the conversation, and the operator logs the send with one click. Same for WhatsApp (`wa.me` click-to-chat + manual log) — automated WhatsApp cold outreach gets numbers banned by Meta, and in India that's the operator's business line.

Design the interface so a hosted provider can be swapped in later without touching anything downstream of `RawLead`.

### 3.2 Compliance layer

Every lead row stores `source`, `sourceDetail`, `consentBasis`, and `acquiredAt`. If you cannot say where a contact came from, you cannot defend the send.

- **Suppression list**, checked in `message.send` immediately before the API call — not at enrolment time. Reasons: `unsubscribed`, `hard_bounce`, `complaint`, `manual`, `competitor`.
- **Unsubscribe link in every outbound email**, HMAC-signed token, one-click, no login, writes to suppression within the same request. Also emit `List-Unsubscribe` and `List-Unsubscribe-Post` headers.
- **Physical postal address** in the footer of every outbound email, from workspace settings. Required by CAN-SPAM; sensible everywhere.
- **Hard bounce → immediate suppression + stop all enrolments** for that address. Two soft bounces in a campaign → same treatment.
- **Data-subject deletion**: a `deleteLead(workspaceId, leadId)` operation that genuinely purges the lead, messages, replies, and AI generations, while leaving an anonymised suppression hash so the address is never re-imported. India's DPDP Act and GDPR both need this to actually work, not to be a TODO.
- **Open tracking is opt-in per campaign, defaults off.** Apple Mail Privacy Protection makes open rates mostly noise anyway; the UI must label open rate as unreliable and never use it as a headline metric.

### 3.3 Sending safety

- **Per-mailbox daily cap** enforced by an atomic counter row (`SELECT ... FOR UPDATE` on `daily_send_counters`), not by counting messages.
- **Warm-up ramp**: day 1 = 10 sends, +5/day, until the configured cap. Stored as a function of `mailbox.warmupStartedAt` so it cannot be bypassed by editing one field.
- **Sending window** per campaign: weekdays and hours in the *lead's* timezone where known, falling back to the mailbox timezone.
- **Randomised jitter** of 45–240 seconds between sends from the same mailbox. Never a fixed interval.
- **Stop-on-reply** is on by default and cancels every pending step for that lead across all campaigns, not just the current one.
- **Global kill switch** in workspace settings that pauses all sending immediately and is respected by the worker within one tick.

---

## 4. Data model

Write this as Drizzle schema in `src/server/db/schema/`, one file per domain area, re-exported from `index.ts`. Every table has `id` (uuid v7), `createdAt`, `updatedAt`. Every tenant table has `workspaceId` with an index.

**Identity & tenancy**
- `workspaces` — name, slug, timezone, postalAddress, sendingPaused (bool), createdAt
- `users` — workspaceId, email, name, image, role (`owner` | `member`)
- Auth.js tables: `accounts`, `sessions`, `verificationTokens`
- `mailboxes` — workspaceId, userId, provider (`gmail`), email, encryptedAccessToken, encryptedRefreshToken, tokenExpiresAt, historyId, dailyCap, warmupStartedAt, windowStart, windowEnd, sendingDays (int[]), timezone, status (`healthy` | `degraded` | `disconnected`), lastError, lastSyncedAt

**Prospects**
- `companies` — workspaceId, name, domain (citext), website, industry, sizeBucket, city, country, source, enrichedAt, raw (jsonb)
- `leads` — workspaceId, companyId, firstName, lastName, title, email (citext), emailStatus (`unverified` | `valid` | `risky` | `catch_all` | `invalid`), emailVerifiedAt, phone, linkedinUrl, source, sourceDetail, consentBasis, acquiredAt, city, country, timezone, stage, score (int), ownerId, doNotContact (bool), notes
  - `unique (workspaceId, lower(email)) where email is not null`
  - `unique (workspaceId, linkedinUrl) where linkedinUrl is not null`
  - Soft dedupe key: `(workspaceId, companyDomain, lower(firstName || lastName))` surfaced in the import preview as "possible duplicate"
- `leadStage` enum: `new`, `researching`, `ready`, `contacted`, `opened`, `replied`, `positive`, `meeting_scheduled`, `won`, `lost`, `unsubscribed`, `bounced`
- `tags` (workspaceId, name, color) + `leadTags` join table
- `imports` — workspaceId, filename, rowCount, createdCount, duplicateCount, errorCount, mapping (jsonb), status, errorReportUrl

**Campaigns & sending**
- `campaigns` — workspaceId, name, status (`draft` | `active` | `paused` | `archived`), mailboxId, dailyCap, sendingDays, windowStart, windowEnd, stopOnReply, requireApproval (bool), trackOpens (bool)
- `sequenceSteps` — campaignId, stepIndex, channel (`email` | `linkedin_manual` | `whatsapp_manual`), delayDays, delayHours, subjectTemplate, bodyTemplate, useAi, aiPromptId
- `enrollments` — campaignId, leadId, status (`active` | `paused` | `completed` | `stopped_replied` | `stopped_bounced` | `stopped_unsubscribed` | `stopped_manual`), currentStep, nextRunAt, enrolledAt, completedAt — `unique (campaignId, leadId)`, index on `(status, nextRunAt)`
- `messages` — workspaceId, leadId, enrollmentId, stepId, channel, direction (`outbound` | `inbound`), status (`draft` | `queued` | `scheduled` | `sent` | `failed` | `skipped`), skipReason, subject, bodyHtml, bodyText, providerMessageId, providerThreadId, scheduledAt, sentAt, error, aiGenerationId, approvedBy, approvedAt, idempotencyKey (unique)
- `emailEvents` — messageId, type (`delivered` | `open` | `click` | `bounce` | `complaint` | `unsubscribe`), occurredAt, ip, userAgent, url, raw — dedupe opens by `(messageId, type, date_trunc('minute', occurredAt))`
- `threads` — workspaceId, providerThreadId (unique per workspace), leadId, subject, lastMessageAt
- `replies` — messageId, leadId, threadId, fromEmail, snippet, bodyText, receivedAt, intent (`positive` | `interested_later` | `neutral` | `objection` | `not_interested` | `out_of_office` | `unsubscribe_request` | `wrong_person` | `auto_reply`), confidence (numeric), classifiedAt
- `dailySendCounters` — mailboxId, date, sentCount — `unique (mailboxId, date)`
- `suppressions` — workspaceId, emailHash (sha256), domain, reason, notes — `unique (workspaceId, emailHash)`

**Meetings & work**
- `meetings` — workspaceId, leadId, provider (`cal_com` | `google`), externalId, startAt, endAt, attendeeEmail, status (`scheduled` | `rescheduled` | `cancelled` | `completed` | `no_show`), googleEventId, bookingUrl
- `tasks` — workspaceId, leadId, userId, type, title, dueAt, completedAt
- `activities` — workspaceId, leadId, actor (`system` | `user` | `ai`), type, summary, metadata (jsonb) — this is the "last interaction" timeline; **every state change in the system writes here**

**AI & operations**
- `aiPrompts` — workspaceId, name, version, systemPrompt, userTemplate, variables (jsonb), active — `unique (workspaceId, name, version)`
- `aiGenerations` — workspaceId, leadId, promptId, model, inputTokens, outputTokens, costUsd, latencyMs, output (jsonb), accepted (bool), edited (bool), editDistance
- `webhookEvents` — provider, externalId (unique), payload, processedAt, error — idempotency guard for all inbound webhooks
- `auditLog` — workspaceId, userId, action, entity, entityId, before, after, ip

Write a `scripts/seed-dev.ts` that creates one workspace, one user, three tags, and **no fake leads** — the operator imports their own.

---

## 5. Background jobs

All registered in `src/worker/jobs/`, one file per job, each exporting a Zod-validated payload schema and a handler. Retries: exponential backoff, 5 attempts, then dead-letter with a Sentry alert.

| Job | Trigger | Responsibility |
|---|---|---|
| `enrollment.tick` | cron `*/5 * * * *` | Find `active` enrollments with `nextRunAt <= now()` inside their campaign's sending window. Create a `messages` row with status `scheduled` and an idempotency key of `${enrollmentId}:${stepIndex}`. Fan out to `message.render`. |
| `message.render` | fan-out | If the step uses AI, call the personalisation service. Render templates. If `campaign.requireApproval`, set status `draft` and create a task. Otherwise emit `message.send`. |
| `message.send` | fan-out | In order: check kill switch → check `doNotContact` → check suppression → check warm-up + daily cap (atomic) → apply jitter delay → send via Gmail API → store `providerMessageId` / `providerThreadId` → increment counter → advance `enrollment.nextRunAt` to the next step → write activity. Any check failing writes status `skipped` with a `skipReason`, never a silent drop. |
| `mailbox.sync` | cron `*/2 * * * *` | Gmail History API delta sync from stored `historyId`. Match inbound messages to threads → create `replies`, detect bounces from DSN messages. Fan out to `reply.classify`. Full re-sync fallback if the history ID has expired. |
| `reply.classify` | fan-out | Claude classifies intent + confidence. Update lead stage, stop enrolments if `stopOnReply`, create a follow-up task for the operator. Auto-replies and out-of-office **do not** count as replies in analytics and **do not** stop the sequence — they reschedule it. |
| `lead.enrich` | on demand | Run the configured provider adapter + email verification. Rate-limited per provider. |
| `webhook.calcom` | webhook | Booking created/rescheduled/cancelled → upsert `meetings` → move lead stage → sync to Google Calendar. |
| `metrics.rollup` | cron `0 3 * * *` | Refresh materialised views for analytics. |
| `mailbox.healthcheck` | cron `0 * * * *` | Refresh OAuth tokens before expiry, mark mailboxes degraded on repeated failure, alert the operator in-app. |

---

## 6. AI personalisation service

`src/server/services/personalisation.ts`.

Input: the lead, their company, and a `researchBrief` assembled from stored fields only (title, company, industry, size, website copy the operator pasted, notes, Places category and review themes). **The service never fetches a LinkedIn profile.** If the operator wants profile context, they paste it into the lead's notes field — that's the human-in-the-loop boundary.

Behaviour:
- Prompt loaded from `aiPrompts` by name + active version. Never inline a prompt string in code.
- Returns structured JSON: `{ subject, body, personalisationHook, confidence, missingContext[] }`. Parse with Zod; on parse failure, retry once with a repair instruction, then fail the job.
- **If `researchBrief` has fewer than two concrete facts about this specific business, return `confidence: "low"` and populate `missingContext`.** The UI must block auto-send on low confidence and route to manual review. Generic personalisation is worse than no personalisation — it reads as a mail merge and burns the prospect.
- Log every generation to `aiGenerations` with cost. Track whether the operator edited the output and by how much — edit distance over time is the signal for whether the prompt needs a new version.
- Hard rules in the system prompt: no invented facts about the business, no claimed mutual connections, no fake urgency, no "I came across your profile and was impressed", under 120 words, one clear ask, plain sentence case subject line.

Build a **prompt playground** page: pick a real lead, run the active prompt and a draft version side by side, compare, promote the draft to active. This is how the operator improves reply rate over time and it is worth building properly.

---

## 7. UI direction

Dark mode is the default, not an afterthought — this is a tool someone stares at for hours.

**Design brief:** an operator's console, not a marketing SaaS dashboard. The reference points are trading terminals and flight-ops displays: dense, fast, keyboard-first, information-rich without being decorative. Reject the standard analytics-dashboard look of four pastel stat cards over a gradient area chart.

- **Type:** one characterful grotesque for UI (Inter Tight, Geist, or Söhne-alike), one tabular-figure mono for all numbers, timestamps, and email addresses (Berkeley Mono, JetBrains Mono, Geist Mono). Numbers must align in columns — this is a table-heavy product and misaligned figures make it feel amateur.
- **Palette:** near-black base with two elevation steps, one desaturated accent for interactive elements, and a semantic set (positive reply, bounced, suppressed) that is legible to colour-blind users — never colour alone, always colour plus a glyph or label.
- **Signature element:** the lead detail view is a single vertical activity timeline that merges every message, open, reply, task, and stage change into one chronological column with the AI's reasoning inlined where relevant. One screen answers "what is going on with this person" completely. Build this well and the rest of the app can be quiet.
- **Density:** the lead table shows 50 rows without scrolling on a laptop. Compact row height, no avatars, no card grids for tabular data.
- **Keyboard:** `⌘K` command palette, `j`/`k` row navigation, `e` to enrol, `/` to focus search. Every destructive action confirms.
- **Empty states are instructions**, not illustrations: "No leads yet. Import a CSV or add one manually." with the action inline.
- **Errors say what happened and what to do.** "Gmail disconnected — reconnect to resume sending" with a reconnect button, not "Something went wrong."

**Analytics page** ordering, which encodes what matters: positive replies this week → meetings booked → reply rate → sends → leads. Open rate appears last, in muted text, labelled as unreliable due to mail privacy protection. Every metric is filterable by campaign, date range, and segment, and clickable through to the underlying lead list.

---

## 8. Build phases

Give me a plan before each. Run build + tests before each commit.

### Phase 0 — Foundation
Next.js 15 + TypeScript strict + Tailwind v4 + shadcn/ui. ESLint + Prettier. Vitest + Playwright configured. Dockerised Postgres for local dev. Drizzle configured with an initial empty migration. `/api/health`. GitHub Actions CI running lint, typecheck, build, test. `.env.example` with every variable from Section 9, and a runtime env parser (`src/env.ts`) using Zod that fails fast at boot.
**DoD:** `npm run dev`, `npm run build`, `npm run test`, and CI all pass on a clean clone.
**Commit:** `chore: scaffold next.js 15 app with drizzle, testing, and CI`

### Phase 1 — Data model, tenancy, auth
Full schema from Section 4. Auth.js with Google. Workspace creation on first login. A `scopedDb(workspaceId)` data-access layer that makes it impossible to query tenant tables without a workspace filter — enforce it in types, not conventions. `auditLog` writes on every mutation. Seed script.
**DoD:** An integration test proves a user in workspace A cannot read a lead in workspace B through any exported query function.
**Commit:** `feat: data model, workspace tenancy, and google auth`

### Phase 2 — Lead ingestion
`LeadSource` interface plus `csv`, `manual`, and `places` adapters. CSV importer: upload → column mapping UI → validation preview showing new / duplicate / invalid counts → confirm → background import with progress → downloadable error report. Dedupe on email, LinkedIn URL, and the soft key. Email verification adapter interface with one implementation. Suppression list checked at import time.
**DoD:** Importing the same 500-row CSV twice creates 500 leads and reports 500 duplicates. Malformed rows are reported, never silently dropped.
**Commit:** `feat: lead ingestion with csv import, dedupe, and verification`

### Phase 3 — Lead database UI
TanStack Table grid with server-side pagination, sorting, and filtering via URL state. Saved views. Tag management. Bulk actions (tag, stage, enrol, suppress, delete). Lead detail drawer with the merged activity timeline. Command palette. Dark mode.
**DoD:** 10,000 seeded leads filter and paginate in under 300ms server time. Full keyboard navigation works.
**Commit:** `feat: lead database with filtering, tags, and activity timeline`

### Phase 4 — AI personalisation
Prompt storage and versioning. Personalisation service per Section 6. Generation review UI with side-by-side edit and diff tracking. Prompt playground. Cost tracking dashboard.
**DoD:** Low-confidence generations are blocked from auto-send. Every generation appears in `aiGenerations` with accurate token counts and cost.
**Commit:** `feat: ai personalisation service with prompt versioning and review`

### Phase 5 — Sending engine
Worker process with pg-boss. Gmail OAuth mailbox connect with encrypted token storage (AES-256-GCM, key from env). `message.send` with the full check chain. Daily counters, warm-up ramp, sending windows, jitter, kill switch. Tracking pixel endpoint (rate-limited, opt-in per campaign). HMAC unsubscribe endpoint. Postal address footer.
**DoD:** A test proves the daily cap holds under 20 concurrent send jobs. Suppressed addresses are never sent to. The kill switch halts sending within one worker tick.
**Commit:** `feat: gmail sending engine with rate limiting, warm-up, and suppression`

### Phase 6 — Campaigns and sequences
Campaign builder. Multi-step sequences with per-step delays and channels. Enrolment (single and bulk). `enrollment.tick`. Follow-ups at configurable intervals — default 3, 7, and 14 days. Stop-on-reply across all campaigns. Manual-assist channel UI for LinkedIn and WhatsApp: copy button, deep link, one-click "mark as sent".
**DoD:** An integration test runs a 4-step sequence end to end against a mock Gmail client with a simulated clock, and proves a reply at step 2 cancels steps 3 and 4.
**Commit:** `feat: campaigns, sequences, and automated follow-ups`

### Phase 7 — Inbox sync and reply classification
Gmail History API delta sync with expiry fallback. Thread matching. Bounce detection from DSN messages with immediate suppression. `reply.classify` with Claude. Unified inbox view showing replies grouped by intent, with the AI's classification visible and correctable — corrections are logged as training signal.
**DoD:** Replies appear within 2 minutes. Out-of-office reschedules rather than stopping. A hard bounce suppresses the address and stops every enrolment for it.
**Commit:** `feat: mailbox sync with reply detection and ai intent classification`

### Phase 8 — Meetings
Cal.com webhook receiver with signature verification and `webhookEvents` idempotency. Google Calendar two-way sync. Auto stage transition to `meeting_scheduled`. Pre-meeting brief generated from the lead's timeline. Reminder tasks. No-show handling.
**DoD:** A replayed webhook creates exactly one meeting. Cancellation reverts the lead stage and reopens follow-up.
**Commit:** `feat: meeting scheduling with cal.com and google calendar sync`

### Phase 9 — Analytics
Materialised views for the funnel. Metrics per Section 7. Campaign and step-level breakdown showing which sequence step actually produces replies. Weekly cohort view. Every number drills through to its lead list. CSV export.
**DoD:** Every displayed number is reproducible by a documented SQL query in `docs/metrics.md`. Rollup completes in under 30 seconds on 100k messages.
**Commit:** `feat: analytics with funnel metrics and step-level attribution`

### Phase 10 — Hardening and launch
Sentry. Structured logging with request IDs and no PII. Rate limiting on all public endpoints. Playwright e2e covering the critical path. Backup and restore procedure, tested. `docs/RUNBOOK.md` covering: mailbox disconnected, queue backed up, bounce spike, provider outage, restore from backup. Deployment for both app and worker. Load test at 5,000 leads and 500 sends/day.
**DoD:** A restore from backup into a clean database succeeds and the runbook is accurate enough for someone else to follow.
**Commit:** `chore: production hardening, observability, and deployment`

---

## 9. Environment variables

```
DATABASE_URL=
DIRECT_DATABASE_URL=
AUTH_SECRET=
AUTH_GOOGLE_ID=
AUTH_GOOGLE_SECRET=
ENCRYPTION_KEY=            # 32-byte base64, for OAuth token encryption
ANTHROPIC_API_KEY=
RESEND_API_KEY=            # transactional only, separate domain
UNSUBSCRIBE_SECRET=        # HMAC signing key
CALCOM_WEBHOOK_SECRET=
GOOGLE_PLACES_API_KEY=
APOLLO_API_KEY=            # optional
HUNTER_API_KEY=            # optional
EMAIL_VERIFIER=dns         # dns (free) or hunter (one credit per address)
SENTRY_DSN=
NEXT_PUBLIC_APP_URL=
WORKER_CONCURRENCY=5
```

---

## 10. What "done" means

The system is finished when the operator can: import 200 prospects on Monday morning, review 200 AI-drafted messages in under 40 minutes, approve them, and then not touch the system again except to answer replies and take calls — while it sends at a safe rate, stops on every reply, suppresses everyone who asks, and tells them on Friday exactly which sequence step produced this week's meetings.

Anything that requires the operator to babysit a queue, manually check for replies, or remember to stop a sequence is not done.