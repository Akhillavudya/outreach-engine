# OutreachEngine — Final Plan to Real Production Sending

Written 2026-09-19. Seven phases, worked one per session.

> **How every session using this file must start.**
> Do **not** begin a phase by editing code. Begin by reading that phase's
> **Ask first** block, putting those questions to the operator, and waiting for
> the answers. Then re-verify the phase's preconditions against the live
> system — this file records what was true on 2026-09-19, not what is true
> today. Only then start the work.
>
> Two reasons this rule exists. The facts here decay: quotas reset, the worker
> dies, a deploy lands. And several phases spend real money or send real mail to
> real strangers, which cannot be undone by reverting a commit.

---

## Decisions already made — do not re-ask these

| Question | Decision (2026-09-19) |
|---|---|
| Worker host | **Laptop now**, Oracle Cloud ARM always-free from the week of 2026-09-22. `fly.toml` and `Dockerfile.worker` stay in the repo, unused, as the paid fallback. Do not delete them. |
| Hunter API key | **Env-only.** No key-management UI. Swap the key by editing `.env.local`. When Hunter runs dry, use the Apollo web app → CSV export → `/leads/import`. |
| Multiple free Hunter keys | **No.** Stacking free accounts breaks Hunter's terms and risks the account that already holds the sourcing history. |
| Portfolio link | A live URL exists. The operator supplies it in Phase 3. |
| UI scope | The **5 daily screens** only: `/leads`, `/drafts`, `/inbox`, `/campaigns`, `/settings`. |

---

## State verified on 2026-09-19

**Green — re-check, don't redo:**

- `lint`, `typecheck`, `build` pass; 827 unit tests in 56 files pass.
- 17/17 Drizzle migrations applied to Neon, no drift.
- Email authentication on `byfrontage.com` is correct: SPF `include:_spf.google.com`,
  Google DKIM published, DMARC present, MX Google, `app.byfrontage.com` → Vercel.
- App live at `https://app.byfrontage.com`; database, queue and mailbox all `up`.
- Mailbox `akhil@byfrontage.com` healthy, calendar healthy, warm-up started
  2026-09-14, cap 50. Workspace postal address set. `sending_paused: false`.
- Prompts `outreach.first_touch`, `reply.classify`, `meeting.brief` all v2 and active.
- 30 real Hunter-sourced AI-founder leads in production (27 valid, 2 catch_all, 1 invalid).

**Open:**

- ~~6 unpushed commits~~ — pushed; working tree clean as of Phase 4.
- ~~Worker down since 2026-09-16~~ — ran on the laptop through Phase 4. It is
  **not** a service: it dies with the terminal that started it. Check
  `/api/health` before assuming otherwise.
- All 30 **real** leads sit at stage `new`. Zero enrollments. No real campaign
  exists. (Phase 4's own fixtures are the only enrolments, and they are marked
  for teardown.)
- Mailbox timezone is `UTC`; window 09:00–17:00 UTC = **14:30–22:30 IST**.
  31 of 32 leads have `timezone: null`, so the mailbox clock governs.
- The Sage demo link in the active prompt redirect-loops for logged-out visitors.
- 8 test campaigns, 2 manual test leads and August test messages pollute analytics.
- Hunter free tier: **20 searches / 40 verifications left**, resets 2026-10-16.
- 20 `scripts/__*` scratch probes, untracked, marked for deletion by their own headers.

---

## Phase 1 — Push, so production matches the repository

**Preconditions:** working tree clean.

**Ask first:**

1. Anything in the 6 unpushed commits you do *not* want live yet?

**Do:** `git push origin main`, watch the Vercel build, sign in on the live site.

**Done when:** sign-in works on the live site and `/api/health` returns 200.

---

## Phase 2 — Worker on the laptop

**Preconditions:** Phase 1 done.

**Ask first:**

1. Which hours are you reliably at this machine? The answer sets the sending
   window in Phase 3 and it is not cosmetic — see the trap below.
2. Is Docker Postgres or `npm run dev` running right now? This is a 7.4 GB
   machine and the worker has died silently under RAM pressure before.

**Do:**

```bash
npm run worker:prod
```

Leave the terminal open. Watch the first minute: two jobs have been queued since
2026-09-16 — a Cal.com `MEETING_ENDED` webhook and a `dead-letter` alert. Both
should complete. **If the dead-letter handler throws, stop and report it** —
that is a real bug, not residue.

**Done when:** `curl https://app.byfrontage.com/api/health` shows `worker: up`
with a heartbeat advancing every 30 s.

**The trap, verified in code:** `src/server/campaigns/tick.ts:386` *parks* an
enrollment until the next window opening rather than creating a message outside
it. So a sleeping laptop loses nothing, skips nothing, and floods nothing on
resume — but if the laptop's waking hours never overlap the sending window,
every tick parks the enrollment again and **nothing ever sends, with no error
and no visible difference from a healthy campaign.** Cal.com bookings are
received by Vercel and persisted before queueing, so a booking made while the
worker is down is processed late, never lost.

---

## Phase 2b — Worker on Oracle Cloud ARM (week of 2026-09-22)

**Preconditions:** Phase 5 under way or complete. This is a host move, not a
rewrite — the worker holds no state of its own.

**Ask first:**

1. Did the Oracle account verify, and is it upgraded to Pay As You Go? Always
   Free compute that idles under ~20% for 7 days can be **reclaimed**, and this
   worker is idle by nature. PAYG keeps always-free resources free and exempts
   them; set a budget alert at ₹1.
2. Which region and shape did you get? "Out of host capacity" on ARM is normal —
   retry across availability domains.

**Do:** VM.Standard.A1.Flex, 2 OCPU / 12 GB, **Ubuntu 24.04 aarch64**, SSH key
uploaded, **no inbound ports opened** — the worker serves nothing.

```bash
sudo apt update && sudo apt -y upgrade
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git
node -v                                    # v22.x aarch64

ssh-keygen -t ed25519 -C "oci-worker" -f ~/.ssh/deploy_key -N ""
cat ~/.ssh/deploy_key.pub                  # -> GitHub repo -> Deploy keys, READ-ONLY
printf 'Host github.com\n  IdentityFile ~/.ssh/deploy_key\n' >> ~/.ssh/config

sudo mkdir -p /opt/outreach && sudo chown ubuntu:ubuntu /opt/outreach
git clone git@github.com:Akhillavudya/outreach-engine.git /opt/outreach
cd /opt/outreach
npm ci                                     # FULL install - tsx is a devDependency
nano .env.production.local                 # paste from the laptop
chmod 600 .env.production.local
```

```ini
# /etc/systemd/system/outreach-worker.service
[Unit]
Description=OutreachEngine worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/outreach
Environment=NODE_ENV=production
Environment=LOG_LEVEL=info
Environment=FLY_MACHINE_ID=oci-worker-1
Environment=FLY_REGION=oci-mumbai
ExecStart=/usr/bin/npm run worker:prod
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now outreach-worker
journalctl -u outreach-worker -f
```

`FLY_MACHINE_ID` is not optional. `instanceId()` (`src/worker/heartbeat.ts:57`)
otherwise falls back to `local-<random-uuid>` **per process**, so a
crash-looping worker writes a brand-new heartbeat row on every restart and looks
healthy instead of looking like one machine flapping. `--dns-result-order=ipv4first`
is *not* needed — `scripts/worker.mts:46` sets it in code for exactly this case.

**Done when:** `/api/health` shows `worker: up` with `instance_id: oci-worker-1`,
the instance survives a reboot unattended, and the laptop worker is stopped.

---

## Phase 3 — Content and send-time fixes

**Preconditions:** a worker is running.

**Ask first — this phase cannot start without these three answers:**

1. **The portfolio URL.** It must load for a logged-out stranger; verify in a
   private window before it ships.
2. **The extra claims** for the email. The prompt is written so the model can
   say nothing outside its inventory, which today is: Sage (LangGraph/Qdrant
   agent, with its retrieval numbers), the NFL Draft model, the Online Judge,
   the GitHub profile, and the line about building the lead-gen system and
   making the 313 calls personally. Anything new must be added explicitly.
3. **The sending window hours**, from Phase 2's first question.

**Do:**

- `/settings` → mailbox timezone `UTC` → **`Asia/Kolkata`**, and set the window
  to hours the laptop is actually on. A narrow window you cover beats a wide one
  you don't.
- Publish prompt `outreach.first_touch` **v3** with the portfolio link and the
  new claims.
- Fix or drop the Streamlit link — make the app public in Streamlit Cloud, or
  replace it with the portfolio URL.
- Delete the 8 test campaigns, the 2 manual test leads and the August test
  messages so analytics mean something.

**Done when:** v3 is active, the send preflight passes, and every link in the
email opens for a logged-out stranger.

---

## Phase 4 — Prove the loop on yourself — **DONE 2026-09-19**

**Ask first:**

1. Which two of your own addresses should receive it?
2. Is the receiving account one you can reply from immediately?

**Do:** import the two addresses, build a 2-step campaign, enrol, let the worker
send, reply to one.

**Done when:** mail arrives with the correct footer and a working unsubscribe
link; the reply appears in `/inbox` within ~2 minutes; the enrollment shows
`stopped_replied`.

### What was proven, 2026-09-19

Every link in the chain ran against production: source → enrol → AI draft →
approval gate → send → reply sync → classify → stop-on-reply → booking link →
Cal.com webhook → meeting → brief → Google Calendar.

- Four emails sent to three addresses the operator controls, across two
  providers — `a.lavudya@iitg.ac.in` (Microsoft 365) and two Gmail accounts.
- Footer and unsubscribe correct in every one. `GET` on the unsubscribe link
  returns 200 and a confirm button for a logged-out stranger, and suppresses
  nobody — only `POST` acts (D23).
- Replies synced in 52–130 s and classified `positive` at 0.98–0.99;
  enrolments went `stopped_replied` and cancelled the pending step 2.
- `{{bookingLink}}` rendered the Cal.com URL with both prefills and the signed
  `metadata[ref]`; a real booking came back through the webhook 52 s later,
  matched to the right lead, wrote an accurate brief (gemini-2.5-flash, $0.00)
  and pushed a Google Calendar event.
- The worker survived a 46-second loss of its Postgres connection at 21:18 UTC
  — 97 queue errors, heartbeat writes failing, then pg-boss retried and the
  pending send went out 4 minutes late. Nothing lost, nothing duplicated. This
  is the failure that used to kill it silently; `Restart=always` in Phase 2b
  turns surviving it from luck into a guarantee.

### What Phase 4 found that Phase 5 must fix first

**1. Every one of the 30 real leads is blocked by the §6 gate.** All 30 have a
title and a company and **zero specific facts**, and `brief.ts:141` needs one.
Phase 5 as written would produce 5 `needs_context` tasks and 0 emails. Filling
`notes` by hand on the 5 chosen leads is not optional extra polish; it is the
price of the phase. The test leads only generated because the fixture invented
their companies.

**2. The writing is not good enough to send.** The operator's verdict on the
generated drafts was "did not like 1% at all". The faults, in order: no
salutation; the formulaic "I saw X" opener; a proof paragraph that reads as a CV
bullet with benchmark numbers nobody asked for; a limp "Would it be worth
discussing?"; a bare URL under the signature. It also matched proof to prospect
badly — it offered the NFL Draft model to a computer-vision retail company,
because relevance ranking is not in the prompt, only an inventory to pick from.
The hand-written booking email in the same test read like a person. **Write the
target email by hand first, then make the prompt reproduce it.**

**3. Two different filters, two different fixes.** Gmail put the first message
in **spam** and the second in **Promotions**; Microsoft 365 inboxed both.

- *Spam* — the portfolio URL is a free-hosting subdomain
  (`blanchedalmond-hippopotamus-540741.hostingersite.com`), which carries no
  reputation of its own, on a sending domain 4 days into warm-up. **The operator
  will move this to a `byfrontage.com` subdomain before any real send. This is
  the one Phase 4 item still open.**
- *Promotions* — caused by `List-Unsubscribe` and `List-Unsubscribe-Post`
  (`footer.ts:102`), the 1×1 tracking pixel, and the HTML part. All three are
  deliberate and correct for a bulk sender; all three say "bulk" to Gmail's
  categoriser. Changing the URL will not move mail to Primary. For 5–30 mails a
  day the better trade is to drop all three on the first touch and keep the
  visible unsubscribe line — **not yet agreed, and it touches the one path that
  has been stable since 09-14, so get an explicit yes.**

### Teardown still owed

- ~~Sending window widened to `00:00–23:59, all 7 days` for the test~~ —
  **reverted 2026-09-19 to `10:00–22:00, Mon–Fri`.** Saturday was not a sending
  day either, which is the half of the Phase 2 trap this file had not recorded:
  widening the *hours* alone would still have parked every tick. To widen it
  again for a test: `npm run db:sending-window:prod -- --window 00:00-23:59
  --days 1,2,3,4,5,6,7 --write`.
- **Fixtures deliberately kept** (operator's call, 2026-09-19): 3 leads and 3
  companies marked `(self-test)` / `source_detail = 'phase 4 self-test'`, the 3
  `Phase 4 …` campaigns, and the six `scripts/__phase4-*` probes. They are the
  harness for re-testing a rewritten prompt. Delete them once the copy is
  settled, before Phase 5's numbers start to matter — and note they pollute
  analytics until then.

---

## Phase 5 — First real campaign: 5 of the 30

**This phase sends real mail to real strangers. Confirm explicitly before running it.**

**Ask first:**

1. Which 5 leads? Most established first — Predis.ai, Orbo.ai, Skcript,
   Automaton AI, RoadVision AI. Keep the 1 `invalid` and 2 `catch_all`
   addresses out of the first batch.
2. Have you read all 5 drafts in `/drafts` and approved them by hand?
3. What should a positive reply trigger — the Cal.com booking link, or a manual
   answer from you first?

**Do:** enrol 5. Not 30. The domain began warming 2026-09-14, so the ramp allows
more, but on a domain this young the right sequence is 5, then 10, then the rest.

**Done when:** 5 sent, 0 hard bounces, replies classified correctly, and you have
watched the suppression table for 48 hours. Its first entry will tell you
something real.

---

## Phase 6 — Scale, and refill the lead pool

**Ask first:**

1. How did the first 5 land — replies, bounces, spam complaints?
2. Am I authorised to spend Hunter credits on this run? Check the live balance
   first with `npm run leads:check`; it costs nothing.

**Do:**

```bash
# free - browses only, spends nothing
npm run leads:source -- --source hunter --list-companies --country IN \
  --headcount 1-10,11-50 --company-type "privately held" \
  --exclude-type "educational,government agency,non profit" \
  --keywords "artificial intelligence,ai agents,chatbot,machine learning"

# then hand-pick genuine founder-led companies and spend only on those
npm run leads:source:prod -- --source hunter --domains <picked> \
  --seniority executive --limit 30 --verify hunter --tag ai-companies-2
```

Hand-picking is **not optional**: Hunter ranks by published email count, so the
top of that list is NGOs, universities and hotels, not startups. `--seniority
executive` is what spreads the limit across domains instead of letting one
company eat the run.

When Hunter runs dry: Apollo web app → search → save to list → export CSV →
`/leads/import`. Free, unlimited, and `src/server/leads/csv/mapping.ts` already
aliases Apollo's own export headers, so the mapping is automatic. This is the
path that scales; Hunter enriches domains you already know.

**Done when:** the remaining 25 are enrolled on a steady daily volume and the
lead pool has been refilled.

---

## Phase 7 — UI pass on the 5 daily screens

Runs **alongside** Phases 5–6; waiting on replies is dead time. Last on purpose:
after Phase 5 you know which screen actually annoys you.

**Ask first:**

1. Which screen annoyed you most during Phase 5? Start there.
2. Any reference product whose feel you want? Without one I will choose a
   direction and show it on one screen before touching the other four.
3. Dark mode first, light first, or both equally?

**Do:** `/leads`, `/drafts`, `/inbox`, `/campaigns`, `/settings`. This is
typography, density, hierarchy, empty states and keyboard flow — not a rebuild.
The stack is already shadcn/ui + Geist with a real token system in
`src/app/globals.css`, and the project's own tokens win over any style skill.
`/drafts` gets the most attention: it is where the 40 minutes a week go.

**Done when:** all five screens read as one system in both themes, WCAG 2.2 AA
contrast holds, focus states are visible, and nothing scrolls horizontally at
320px.

---

## Standing items — not a phase, but do not skip

- **Run the backup drill before real prospect data accumulates**, not after:
  `npm run db:backup`, then `npm run db:restore -- --target outreach_restore_check`.
- **DMARC is at `p=none`** — reporting only, enforcing nothing. After ~2 weeks of
  clean `rua` reports, move it to `p=quarantine`.
- **Delete the 20 `scripts/__*` scratch probes** once Phase 5 is done. Their own
  headers say to.
- **`/api/health` is the daily signal.** `worker: up` with a fresh heartbeat is
  the only proof the loop is alive.
