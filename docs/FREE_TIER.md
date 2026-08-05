# Free-tier substitutions

`PLAN.md` §2 names several paid services. This project runs entirely on free
tiers instead. This file records what was swapped, why, and what the swap costs
in capability — so the decision can be reversed deliberately rather than
rediscovered.

Nothing in the table below requires a credit card — with one exception, and it
is the one you cannot skip. **Fly.io now asks for a card at signup** even to run
inside its free allowances. The worker has to live on something always-on, so
this is a real cost of deploying: either a card on Fly, or an equivalent
always-on host of your choosing. Nothing about the worker is Fly-specific
(`Dockerfile.worker` is a plain Node image), so substituting is a deploy
decision, not a code change.

| `PLAN.md` says       | Used instead                                     | Why                                                                                                                            |
| -------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Neon / Supabase      | Docker Postgres 16 locally; Neon free tier in prod | Neon's free tier (0.5 GB, no card) is genuinely enough for one operator's lead database. Local dev needs no hosted DB at all.    |
| Anthropic API        | `LlmProvider` interface, Gemini free tier default | Anthropic is pay-as-you-go from the first token. Google AI Studio issues a key with a standing free quota and no billing account. |
| Google Places API    | OpenStreetMap Overpass + Nominatim                | Places requires a billing account even inside its free quota. OSM needs no key at all.                                          |
| Apollo / PDL / Hunter| Disabled unless a key is present                  | No free tier worth building against. The `csv` and `manual` adapters cover the same ground with operator effort instead of money. |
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
