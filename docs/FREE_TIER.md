# Free-tier substitutions

> Historical hosting notes: the Docker development setup described below was
> retired on 2 October 2026. Use [NO_DOCKER.md](NO_DOCKER.md) for current setup.
> Check providers for current pricing and quotas before provisioning services.

`PLAN.md` §2 names several paid services. This project runs entirely on free
tiers instead. This file records what was swapped, why, and what the swap costs
in capability — so the decision can be reversed deliberately rather than
rediscovered.

Nothing in the table below requires a credit card. **Hosting the worker does**,
and that is the one genuinely unsolved line item — see below.

## The Neon compute budget decides when the worker may run

Neon's free plan is 0.5 GB of storage and **100 CU-hours per project per month**.
The compute suspends after five minutes without a query and cannot be told not
to. At the free plan's floor of 0.25 CU that budget is about 400 running hours a
month, against roughly 730 hours in a month.

The worker polls Postgres continuously — that is how pg-boss both picks up jobs
and evaluates its cron schedules — so a worker left running never lets the
compute suspend. Left on 24/7 it exhausts the month's budget in about **17 days**,
and Neon then suspends the compute until the next billing period. Data is safe;
the application simply stops.

Raising the polling interval does not help. Anything under five minutes keeps
the compute awake regardless, and anything over five minutes gives up the
two-minute reply detection that `mailbox.sync` exists to provide.

So the constraint is when the worker runs, not how it is written: **about ten
hours a day fits comfortably** (10 × 30 × 0.25 = 75 CU-hours). That happens to
match how the system is meant to operate anyway — sending windows are business
hours, and a worker on the operator's own machine is on during the working day
and off overnight. Running it around the clock is what does not fit, and that
only becomes necessary alongside a paid database.

## Where the worker runs

The worker is a long-lived process (`src/worker/index.ts`): it holds pg-boss's
cron schedules, and its tightest one is a two-minute mailbox sync. It serves no
HTTP, so anything that sleeps until a request arrives cannot host it. Checked
2026-08-05:

| Host | Verdict |
| --- | --- |
| **Fly.io** | **No longer free.** Free allowances were withdrawn for new organisations in 2024; new accounts get a 2-VM-hour / 7-day trial, then a card is required. A `shared-cpu-1x` 256 MB machine is roughly $2/month, ~$5 in practice. |
| **Koyeb** | **Ruled out.** The free instance sleeps after an hour without traffic, and the free plan excludes Worker Services outright. |
| **Render** | Free tier is web services only, and they spin down when idle. Background workers are paid. |
| **Oracle Cloud Always Free** | The only genuinely free always-on option. An Ampere A1 ARM VM, free with no expiry; a card is taken for identity checks but not charged unless you upgrade. Costs are non-monetary: signup is often refused for capacity, the A1 allowance halved to 2 OCPU / 12 GB in June 2026, and idle instances can be reclaimed. You administer the box. |
| **Your own machine** | `npm run worker` against the production `DATABASE_URL`. Free and immediate, and correct for a first end-to-end test. Not a deployment: nothing sends while the machine is asleep. Messages queue and wait, so this is safe — just paused. |

Nothing about the worker is host-specific — `Dockerfile.worker` is a plain Node
image and runs on ARM unchanged — so this is a deploy decision, not a code
change, and it can be revisited without touching the application.

| `PLAN.md` says       | Used instead                                     | Why                                                                                                                            |
| -------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Neon / Supabase      | Docker Postgres 16 locally; Neon free tier in prod | Neon's free tier (0.5 GB, no card) is genuinely enough for one operator's lead database. Local dev needs no hosted DB at all.    |
| Anthropic API        | `LlmProvider` interface, Gemini free tier default | Anthropic is pay-as-you-go from the first token. Google AI Studio issues a key with a standing free quota and no billing account. |
| Google Places API    | OpenStreetMap Overpass + Nominatim                | Places requires a billing account even inside its free quota. OSM needs no key at all.                                          |
| Apollo / PDL / Hunter| Installed, disabled unless a key is present       | Both ship as adapters and report themselves unconfigured when the key is absent. **Apollo's API is a paid feature** — on the free plan the key dialog lists `mixed_people/api_search` and `people/match` but will not let you select them, so the free Apollo path is its web app: search there, export CSV, import at `/leads/import`. The CSV mapper's aliases are Apollo's export headers for exactly this reason. **Hunter's free plan does include API access**, so `HUNTER_API_KEY` is worth setting on its own; `npm run leads:check` prints the real remaining quota. `pdl` is still absent. |
| Resend               | Optional; Gmail API covers transactional too      | Resend's free tier is real (3,000/month, no card) but needs a verified domain. Without it, alerts degrade to in-app + logs.     |
| Sentry               | Optional DSN; GlitchTip works with the same field | Sentry's developer tier is free. GlitchTip is Sentry-protocol-compatible and self-hostable if the quota is ever a problem.       |
| Cal.com cloud        | Cal.com free plan or self-hosted                  | Open source. Both emit identical signed webhooks, so the receiver does not care which one is in use.                            |
| Railway / Fly.io     | `tsx` worker; Docker Compose locally              | The worker is a plain long-lived Node process. Where it runs is a deploy decision, not an architectural one.                    |
| Testcontainers       | Docker Compose + a dedicated `outreach_test` DB   | Same guarantee (real Postgres, disposable), one fewer dependency, and it works when Docker is already running for dev.          |

## LLM provider

`LLM_PROVIDER` selects the implementation. All three satisfy the same interface,
so Phase 4's personalisation service is written once.

| Value       | Cost           | Notes                                                                                 |
| ----------- | -------------- | ------------------------------------------------------------------------------------- |
| `gemini`    | Free quota     | **Default.** Free key from <https://aistudio.google.com/apikey>, no card.              |
| `anthropic` | Paid per token | Best quality for this task. Set `ANTHROPIC_API_KEY` and it is used instead.            |
| `ollama`    | Free, local    | Zero cost and zero data egress. Needs ~8 GB RAM and is weaker at strict JSON output.   |

`PLAN.md` §2 pins `claude-sonnet-4-6`, which is not a real model id. When
`LLM_PROVIDER=anthropic`, the default is `claude-sonnet-5`.

## What the swaps actually cost

Being honest about the trade-offs:

- **Gemini vs Claude for personalisation.** The Section 6 contract is strict:
  structured JSON, a confidence score, a `missingContext` array, and hard rules
  against invented facts. Gemini's free tier follows this well enough, but expect
  a higher repair-retry rate. The `aiGenerations` table tracks this, so the cost
  is measurable rather than assumed — switch providers on evidence.
- **OSM vs Google Places.** OSM has excellent coverage of business *names*,
  *categories*, and *addresses*, and effectively none of Places' ratings and
  review counts. `PLAN.md` §3.1 lists "rating, review count" as Places fields;
  those will be null on OSM-sourced leads, and the personalisation service must
  treat them as missing context rather than fabricate them.
- **Overpass rate limits.** The public Overpass endpoint is shared infrastructure
  with no SLA. The adapter throttles itself and must degrade gracefully; bulk
  local-business sourcing is not something to run unattended against it.
- **Nominatim requires attribution.** Its usage policy requires an identifying
  contact in the `User-Agent`. `OSM_CONTACT_EMAIL` is not decoration — without
  it, requests risk being blocked.
