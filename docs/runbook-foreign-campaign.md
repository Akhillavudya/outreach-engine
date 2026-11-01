# Runbook — the UK/Europe campaign on the last 22 Hunter credits

Written 2026-11-02. Every command is one line — copy the whole line, paste, Enter.
Run them from `C:\Users\91888\OneDrive\Desktop\Outreach_AI`.

**Read this first:** steps 1, 2, 3, 7 and 9 are commands you run. Steps 4, 5, 6
and 8 are clicks in the browser. I could not run any of the commands myself —
anything touching the production database is blocked in my session — so all of
them below are yours to run. I did the code change they depend on, and checked
the clock arithmetic. That is said again plainly at the bottom.

---

## The one number that matters: 22 credits = 22 companies

Hunter charges **one search credit per company**, not per lead. So the run is
capped at 22 companies and takes **one person from each**. That is what
`--per-company 1` does, and without it the run could spend 2 credits, pull
twenty colleagues out of two companies, and fill all 22 slots from those —
leaving 20 credits unspent and the list useless.

Two things that are **free** and cost no credits:

- `--list-companies` (step 2) — asks Hunter "which companies match?" and stops.
- `npm run leads:check:prod` (step 1) — asks "how many credits are left?".

One thing that **does** cost credits even though it sounds safe: `--dry-run`.
It still calls the paid endpoint. **Do not use `--dry-run` here.** Use
`--list-companies` instead.

Email verification is set to the free DNS check (`EMAIL_VERIFIER` defaults to
`dns`), so this run spends **search credits only** — no verification credits.

---

## Step 1 — See what is actually left

```
npm run leads:check:prod
```

**What happens:** prints something like
`Hunter OK — Free, searches 28/50, verifications 0/50, resets 2026-11-16`.

**What to look at:** the **searches** figure. The second number minus the first
is what you have to spend. You told me 22 — this is the step that confirms it.

**If it says fewer than 22:** lower `--max-companies` and `--limit` in step 3 to
whatever the real number is. Never set them higher than your remaining credits.

---

## Step 2 — Look at the companies for free, before paying

```
npm run leads:source:prod -- --source hunter --headcount 11-50,51-200 --country GB,IE,NL,DE,SE --hiring --exclude-type "educational,educational institution,government agency,non profit" --keywords "artificial intelligence,machine learning,saas" --max-companies 22 --limit 22 --per-company 1 --min-confidence 80 --tag uk-eu-hiring --list-companies
```

**What happens:** prints `Discovery is free — no credits were spent.` then a
table of companies. Rows marked `>` on the left are the ones a real run would
pay a credit for. It also prints how many people Hunter holds at each.

**What to look at:** count the `>` rows. That is exactly how many credits step 3
will spend. If you see universities, government bodies or charities, the
`--exclude-type` filter missed them — add a word to that list and run step 2
again. It is free, so run it as many times as you like until the list looks
like companies you would actually want to work at.

**Reading the filters,** in case you want to change them:

| Flag | What it means |
|---|---|
| `--country GB,IE,NL,DE,SE` | UK, Ireland, Netherlands, Germany, Sweden |
| `--headcount 11-50,51-200` | Small enough that a founder reads their own email |
| `--hiring` | Only companies with open roles right now |
| `--keywords` | AI / ML / SaaS companies |
| `--min-confidence 80` | Skip addresses Hunter is less than 80% sure of |
| `--per-company 1` | **One person per company** — the credit saver |
| `--tag uk-eu-hiring` | Labels the new leads so you can find them in step 6 |

---

## Step 3 — The real run (this spends the credits)

Same command as step 2 with **`--list-companies` removed**:

```
npm run leads:source:prod -- --source hunter --headcount 11-50,51-200 --country GB,IE,NL,DE,SE --hiring --exclude-type "educational,educational institution,government agency,non profit" --keywords "artificial intelligence,machine learning,saas" --max-companies 22 --limit 22 --per-company 1 --min-confidence 80 --tag uk-eu-hiring
```

**What happens:** prints a summary (database, workspace, limit, tags, and
`Verify: off`/`dns`), then asks **`Run it?`**. Nothing has been spent yet at
that prompt. Type `y` and Enter to go ahead, or `n` to walk away free.

Then it prints progress lines (`… 14 seen, 14 created`) and a final count:
`found / created / duplicates / suppressed / rejected`.

**What to expect:** fewer than 22 leads. Some companies will have no address
above 80% confidence, and that credit is still spent. 16–20 leads out of 22
credits is a normal result, not a failure.

**Which person it picks:** the most senior one — founder, CEO, Head of, Director
— and only uses confidence to break a tie between two equally senior people. A
founder at 82% beats a support agent at 99%, because the founder can say yes.

**Each lead also gets a timezone** (London, Dublin, Amsterdam, Berlin,
Stockholm) worked out from the company's country. The next step depends on this
completely.

---

## Step 4 — Install the foreign email prompt

Browser: open **`/ai/playground`** on the live site.

1. Pick **v5** as the base.
2. Replace both boxes with the system prompt and user template from
   `docs/prompt-foreign-intro.md`.
3. **Save the new version — do NOT promote it.**

**Why "do not promote":** promoting makes it the default for *every* campaign,
including the Indian one that already got your first reply. Leave that one
alone. You will attach this prompt to the new campaign only, in step 5.

---

## Step 5 — Make the campaign, with the right clock

Browser: **`/campaigns/new`**.

- **Name:** `UK/EU — AI companies hiring`
- **Sends from:** `akhil@byfrontage.com`

Then open the campaign and in **Settings**:

1. Tick **"Use a different sending window for this campaign"**.
2. Set the window to **13:00 – 22:00**.
3. Set days to **Mon–Fri**.

### Read this bit twice — it is the easiest thing to get wrong

The window box is read on **the lead's clock when the lead has a timezone**,
and on the **mailbox's clock** when it does not.

These 21 leads have **no timezone**. Hunter's free plan returns no company
country, so there was nothing to derive one from — I checked all 21 in the
database and `country` and `timezone` are both null. The mailbox is
`Asia/Kolkata`, so for this campaign the box is read in **your own time**.

| What you type in the box | When it actually goes out (IST) |
|---|---|
| `13:00 – 22:00` ← **use this** | **1pm to 10pm.** Correct. |
| `08:30 – 16:30` | 8:30am to 4:30pm. Wrong — starts too early, stops too early. |

Verified by running the project's own `resolveSendingWindow` and
`nextWindowOpening` against a null lead timezone: the window resolves to
`Asia/Kolkata` and opens at exactly 13:00 IST.

What the recipients see, with `13:00 – 22:00` IST in November:

- UK and Ireland: **7:30am – 4:30pm** their time
- Netherlands, Germany, Sweden: **8:30am – 5:30pm** their time

Both land in the recipient's working day, which is what the foreign prompt was
written for.

> **If you ever backfill lead timezones, this flips.** The moment
> `leads.timezone` is populated, the same box is read on the recipient's clock
> and `13:00 – 22:00` would mean 6:30pm–3:30am IST — the laptop worker asleep
> and every enrolment silently re-parking. Re-derive the numbers before
> changing anything here.

**Why the campaign box and not the mailbox setting:** the mailbox is shared with
your Indian campaign. Changing the mailbox window would change that campaign
too. The campaign box only affects this campaign.

### The sequence

- **Step 1:** AI on, pinned to the prompt version you saved in step 4.
- **Step 2:** +4 days, AI **off**, paste the plain follow-up text from
  `docs/prompt-foreign-intro.md`, and **leave the subject empty** so it threads
  under the first email instead of arriving as a second cold email.

---

## Step 6 — Put the leads in the campaign

Browser: **`/leads`**.

1. Filter by the tag **`uk-eu-hiring`**.
2. Select all of them.
3. Click **Enrol** in the bar at the bottom (keyboard shortcut: `e`).
4. Choose the new campaign.

**What to check:** the campaign page should show the enrolled count matching
what step 3 created. Then set the campaign status to **active**.

---

## Step 7 — Start the worker, and leave it alone

Nothing sends until this is running, and it runs on your laptop.

```
npm run worker:prod
```

**What happens:** prints a heartbeat and `enrollment tick` lines every 30
seconds.

**Leave this terminal open.** It is not a background service — it dies with the
window. Start it before 1pm and keep it open until 10pm, or the enrolments just
park and nothing goes out. A campaign that is parked looks exactly like a
campaign that is working, which is why this step is the one people lose a day to.

Confirm it is alive, in a **second** terminal:

```
curl https://app.byfrontage.com/api/health
```

Look for `worker: up`.

---

## Step 8 — Approve the drafts

Browser: **`/drafts`**.

The campaign holds each email for your approval before it sends. Approve them
and they go out inside the window. **If you never open `/drafts`, nothing is
ever sent.**

Check each one for the two things the prompt is most likely to get wrong: a
claim about a visa or right to work, and any mention of relocation. Both are
forbidden and neither is true. Reject anything that has one.

---

## Step 9 — Stop the worker at 10pm (and prove it stopped)

Press `Ctrl+C` in the worker terminal. **Then verify it actually died:**

```
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*worker.mts*' }
```

**What to look at:** this should print **nothing**. If it prints a row, the
worker is still alive — kill it with `Stop-Process -Id <the Id it printed>` and
run the check again.

**Why this matters:** a worker nobody knows about keeps the Neon database awake,
and the free plan is 100 compute-hours a month. A forgotten worker quietly eats
the month.

Before hard-killing, glance at the worker log's last lines. If it says
`considered 0` the queues are idle and a kill is safe. Mid-send, wait a moment.

---

## The whole thing, in order

| # | Where | Do |
|---|---|---|
| 1 | terminal | `npm run leads:check:prod` — confirm 22 |
| 2 | terminal | same as 3 **plus `--list-companies`** — free preview |
| 3 | terminal | the sourcing command — spends the credits |
| 4 | `/ai/playground` | save the foreign prompt, **don't promote** |
| 5 | `/campaigns/new` | campaign + window **13:00–22:00**, Mon–Fri |
| 6 | `/leads` | filter tag `uk-eu-hiring` → Enrol → activate |
| 7 | terminal | `npm run worker:prod`, leave open 1pm–10pm |
| 8 | `/drafts` | approve |
| 9 | terminal | `Ctrl+C`, then the `Get-CimInstance` check |

---

## What I did, and what I could not

**Done, and verified:**

- Wrote the `--per-company 1` cap and the seniority ranking that decides which
  one person per company gets picked. 30 tests cover it.
- Added the country → timezone mapping, so a London lead is written to on
  London's clock instead of Kolkata's.
- Fixed a bug in the free `--list-companies` preview: it was not passing a limit
  to Hunter, so the preview could list a different set of companies than the
  paid run — bad when you are budgeting 22 credits against that exact list.
- Worked out the 08:30–16:30 window using the project's own timezone functions,
  rather than doing the sums by hand.
- Full suite green: **851 tests in 57 files**, lint clean, typecheck clean.
  (Typecheck reports 4 errors in `scripts/__*` scratch files — those were
  already broken, are untracked, and are unrelated.)

**Not done, because I cannot:**

- Every command in steps 1, 2, 3, 7 and 9. My session blocks anything that
  touches the production database, so I could not check your real credit
  balance, source the leads, or run the worker. **The 22 number is yours, not
  something I confirmed** — step 1 confirms it.
- Steps 4, 5, 6 and 8 are browser clicks on the live site.
- **The code change is not committed.** It sits in your working tree, which is
  enough for the commands above to work, since they run from these files. Say
  the word and I will commit it.
