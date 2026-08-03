# The business the prompt is written for

Phase 4 is the first phase whose output is words sent to a stranger under a real
name, so it is the first that needs to know what that person sells. This file
records what was supplied, so that when reply data later contradicts one of
these assumptions, it is clear which assumption is being revised.

Recorded 2026-08-03, before the first email was ever sent.

---

## The operator

**Akhil**, trading as **Frontage** (`byfrontage.com`). An independent web
developer — one person, not a team. Studying at IIT Guwahati, with a full-stack
and AI background.

Every email is written in the first person. "We" is banned in the prompt: there
is no we, and a solo operator writing as a company reads as either a lie or a
shell.

## What is sold

Modern, mobile-friendly websites, for founders, small companies, and busy
developers who need a reliable second pair of hands on client work.

No price is ever stated in outreach. That is a later conversation, and quoting
into a vacuum anchors it wrongly.

## Who is targeted

US and Canada, B2B, sourced from Apollo.io exports imported as CSV.

The operator deliberately pulls the **wider** Apollo field set — company
keywords/technologies, short description, city/state, founded year, and the
prospect's headline — rather than the minimal one. This is the decision the
whole confidence gate rests on; see `DECISIONS.md` D18 and the reasoning in
`src/server/ai/brief.ts`.

## The pain the email leads with

Businesses lose customers to competitors who simply *look* more professional
online. Someone searches, finds nothing or something dated, and quietly goes
with the rival who looks more legitimate. The owner never sees the deal they
lost.

**The email never claims anything about the prospect's own website.** A domain
in the export proves a domain exists and nothing else. The prompt forbids "I
noticed your site is outdated" and every variant, because it is a claim that
cannot be backed and is frequently wrong — and being wrong about it in the first
sentence ends the conversation.

## The ask

Soft interest, a one-word reply. "Worth a look?" — not a call, not a calendar
link.

Email #1 contains **no URL** in the prose. The demo goes in the follow-up, after
they say yes. The sign-off block (`byfrontage.com`) is the single permitted
exception, and the prompt says so explicitly, because otherwise the two rules
contradict each other.

Email #2 — the one carrying the demo — is a sequence step and belongs to Phase 6.
`aiPrompts` already supports it as a second named prompt.

## Proof discipline

There are **no clients yet**. Every website example is a demo built to show
quality.

The rule the prompt encodes is **silence**, in both directions:

- Never claim clients or results — no "my client", no "I helped X increase
  bookings", no testimonials, no numbers attached to a real business.
- Never volunteer their absence either — no "I'm just starting out", no "I don't
  have clients yet", no "I'm building my portfolio".

These are opposite failure modes and both lose the reply. The second one matters
more than it looks: a model told it has zero clients will reach for the
self-deprecating hedge unless it is explicitly forbidden, so it is on the banned
list beside the overclaiming phrases.

IIT Guwahati and the technical background are real and usable as quiet
credibility — support, never the opening line.

## Voice

Warm, direct, specific, low-pressure, human. Founder to founder. Someone who did
a little homework, not a marketer.

Three short paragraphs, under 120 words. Sentence-case subject line. No emoji, no
hype adjectives, English only.

**Banned openers**, because they identify the sender as bulk mail before the
second line: "I came across your profile", "I hope this finds you well", "quick
question", "just following up".

## Review mode

`requireApproval` is on. A human reads every email before it sends. Low-confidence
drafts cannot be auto-sent at all — see `PLAN.md` §8 Phase 4's Definition of Done
and `autoSendDecision` in `src/server/ai/personalise.ts`.

## Provider

Gemini free tier (`LLM_PROVIDER=gemini`), per `docs/FREE_TIER.md`. Anthropic is a
one-variable switch when there is revenue to justify it; `aiGenerations` records
the repair-retry rate that would make the case.

Cost is displayed in USD.

---

## Open, as of writing

- **No sent emails yet.** v1 of the prompt is written from the specification
  above rather than from anything that has actually earned a reply. After the
  first ~20 sends, v2 should be tuned from real reply data in the playground.
- **No voice sample.** A WhatsApp message was named as the voice anchor but was
  not supplied, so v1 works from the described voice only.
- **The real Apollo header row has not been seen.** Column mapping is built
  against Apollo's documented field names and is data-driven
  (`src/server/leads/csv/mapping.ts`), so adjusting it is a mapping change rather
  than a code change.
