# What the outreach is for

Phase 4 is the first phase whose output is words sent to a stranger under a real
name, so it is the first that needs to know what that person is asking for. This
file records what was supplied, so that when reply data later contradicts one of
these assumptions, it is clear which assumption is being revised.

Originally recorded 2026-08-03, for a business that no longer exists.
**Rewritten 2026-09-14**, after the pivot.

---

## The pivot

The first version of this file described Akhil **trading as Frontage**, selling
"modern, mobile-friendly websites" to founders in the US and Canada.

**That business is retired.** Selling websites still happens, but by *cold
calling*, through a separate system, and never from here. This engine now does
exactly one thing:

> Ask founders of startups for work — a full-time role first, a contract or
> project second.

Commit `72d8abf` made the change in the prompt. This file was the last place the
old positioning survived.

Two consequences that are easy to miss:

- **Nothing is being sold**, so nothing may be priced, quoted, or packaged. The
  "no price in outreach" rule is no longer a negotiating tactic — a rate in a
  job-seeking email is simply a category error.
- **The proof changed with the ask.** A website buyer wants to see websites; a
  founder considering hiring wants to see shipped systems. The inventory in
  `src/server/ai/positioning.ts` is engineering work, not design work, and the
  old "here are some sites I made" framing is gone with it.

## The operator

**Akhil Lavudya**. Final-year B.Tech at **IIT Guwahati**, building and shipping
AI systems — agents that use tools, retrieval pipelines, ML models in
production, and the backend underneath them.

Every email is written in the first person. "We" is banned in the prompt: there
is no we, and this is explicitly *not* a company writing.

### The domain is a personal domain now

Mail sends from **`akhil@byfrontage.com`** (`identity.email`). The domain was
registered as a trading name; it is reused as a plain personal domain rather
than retired, because buying a second one was not worth it.

**This works because the word "Frontage" never appears in an email.** The
sign-off block is the person's name and a single link from `signOffLink()` —
the portfolio when it exists, GitHub until then. The domain survives only
inside the `From` address, where a reader sees a person who owns a domain.
`tests/unit/seed-prompt.test.ts` enforces the absence: "byfrontage", "Frontage",
"web developer" and "independent developer" are asserted *not* to appear in the
system prompt.

The one thing that can still betray it: **whatever is served at
`byfrontage.com` itself**. A curious founder types the bare domain into a
browser, and if a web-design sales page loads, the email is retroactively a
pitch. The domain must serve a personal portfolio or nothing at all. The
application is deployed on the `app.` subdomain, which keeps the apex free.

A brand-new sending domain also has **no reputation**, which is the thing spam
filters distrust most. The warm-up ramp (`mailbox.warmup_started_at`) is
therefore mandatory here in a way it was not on an aged personal Gmail.

## Who is targeted

Founders and technical leaders at **startups**. Sourced from Apollo and Hunter.

Region is resolved in code before the model sees anything (`resolveRegion`),
because the *offer itself* differs and must never be blended:

| Region | What may be promised |
|---|---|
| India | On-site, in their office, available to start now |
| Everywhere else | Remote, working their hours, full overlap with their team |

The operator deliberately pulls the **wider** Apollo field set — company
keywords/technologies, short description, city/state, founded year, and the
prospect's headline. This is the decision the whole confidence gate rests on;
see `DECISIONS.md` D18 and `src/server/ai/brief.ts`.

## The ask

**Start a conversation.** One question, at the end, answerable in a word.

Not a call. Not a calendar link. Not "are you hiring?" — a closed question whose
default answer is no. The booking link belongs to the reply, once there is one.

Email #1 contains **no URL in the prose**. The sign-off link is the single
permitted exception and appears exactly once — the test above enforces that too.

## Proof discipline

There are **no clients and no employment** beyond the IIT Guwahati research
internship. Every claim the email may make is inventoried in
`src/server/ai/positioning.ts`, with its evidence next to it, and
`assertPositioning()` fails the seed rather than shipping a prompt that can cite
something that does not resolve.

The rule is **silence in both directions**:

- Never claim clients, employment, results, or a number not in the inventory.
- Never volunteer their absence either — no "just starting out", no "building my
  portfolio".

These are opposite failure modes and both lose the reply. The second matters
more than it looks: a model that knows the sender is a student will reach for a
self-deprecating hedge unless it is explicitly forbidden, so it sits on the
banned list beside the overclaiming phrases.

Two assets are under **embargo** until publication (the materials-simulation
platform, the Bayesian-optimisation research). They may be described in words
and never pointed at.

## The compliance footer — a known tension

Every email carries a postal address and an unsubscribe link
(`src/server/mail/footer.ts`). Neither is configurable per campaign.

On a 1:1 job-seeking email this is the strongest remaining "bulk mail" tell —
stronger than the domain. It is kept anyway, because the `List-Unsubscribe`
header is what makes a recipient click *unsubscribe* instead of *spam*, and on a
domain with no sending history that protection is worth more than the tell
costs. The footer is deliberately small and sits below a `-- ` separator, which
most clients collapse when quoting a reply.

## Voice

Direct, concrete, unhurried, specific to the reader. An engineer who has shipped
the thing being described — not a candidate reciting a CV, not a marketer, never
eager. Confidence is quiet: name one real system and one real number, then stop.

Three short paragraphs, under 130 words. Sentence-case subject. No emoji, no
exclamation marks, no hype adjectives, English only — and the *same* English for
every region.

**Banned openers**, because they identify the sender as bulk mail before the
second line: "I came across your profile", "I hope this finds you well", "quick
question", "just following up".

## Review mode

`requireApproval` is on. A human reads every email before it sends, and
low-confidence drafts cannot be auto-sent at all — `autoSendDecision` in
`src/server/ai/personalise.ts`.

## Provider

Gemini free tier (`LLM_PROVIDER=gemini`), per `docs/FREE_TIER.md`. Anthropic is a
one-variable switch. Cost is displayed in USD.

---

## Open, as of writing

- **The apex domain has no portfolio on it.** `identity.portfolio` is empty, so
  the sign-off falls back to GitHub and a founder lands on a repository list
  rather than a page that explains the work. This is now the highest-value open
  item: it is also what stops the bare domain reading as an agency.
- **No sent emails under the new positioning.** The prompt is written from the
  specification above, not from anything that has earned a reply. After the
  first ~20 sends, tune v2 from real reply data in the playground.
- **The real Apollo header row has not been seen.** Column mapping is built
  against Apollo's documented field names and is data-driven
  (`src/server/leads/csv/mapping.ts`).
