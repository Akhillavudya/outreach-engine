# Metrics

Every number on `/analytics`, what it means, and the SQL that reproduces it.

This document is Phase 9's Definition of Done: *"Every displayed number is
reproducible by a documented SQL query in `docs/metrics.md`."* If a figure on
the page cannot be reconstructed from the query below it, one of the two is
wrong, and this file is the one that says which.

Run any of these in `npm run db:studio` or `psql`, substituting the parameters.

---

## The parameters

Every query takes the same filter state — §7: *"Every metric is filterable by
campaign, date range, and segment."*

| Parameter | Meaning |
|---|---|
| `$ws` | The workspace id. **Never optional.** |
| `$since`, `$until` | Inclusive calendar days, `YYYY-MM-DD`, UTC. |
| `$since_at`, `$until_at` | The same bounds as instants: `$since 00:00:00Z` and `$until 23:59:59.999Z`. |
| `$campaign` | One campaign id, or unfiltered. |
| `$tags` | Tag ids for the segment; a lead matches if it carries **any** of them. |

The date presets resolve in `src/server/analytics/window.ts`. Weeks start on
Monday, matching Postgres `date_trunc('week', …)`.

---

## Where the numbers come from

Two rules, applied mechanically. Everything else follows from them.

**1. Anything attributed to a sent message is read from `mv_message_facts`.**
That is one row per sent outbound message, carrying its campaign, sequence step,
and whether it was opened, clicked, bounced, replied to or followed by a
booking. Sends, opens, replies, positive replies, and every per-step, per-campaign
and per-cohort figure come from it. The view is defined in
`drizzle/0009_analytics_views.sql` and rebuilt by the `metrics.rollup` job every
fifteen minutes; the page prints how old it is.

**2. Anything that is a plain count of a thing that can exist without a send is
counted live on its own table.** Leads added and meetings booked, because a lead
can be imported and never emailed, and a call can be booked from a link shared
by hand.

### The two anchors

A message-derived number is dated either by when the message went out or by when
the answer arrived. Both readings are legitimate and the page labels which one
each section uses.

- **Send-anchored** — the funnel, reply rate, the step table, the cohort table.
  *"Of what we sent in this range, what came back."* This is the only honest
  anchor for judging a step: dating replies by arrival would credit step 1's
  opener for an answer to step 3's follow-up whenever the two straddled a
  Monday.
- **Reply-anchored** — positive replies, replies, meetings booked. *"What landed
  in this range."* This is what §7's headline means by "positive replies **this
  week**".

### What is never counted as a reply

`intent IN ('auto_reply', 'out_of_office')`. §5: *"Auto-replies and
out-of-office do not count as replies in analytics and do not stop the
sequence."* They are excluded in the view itself, before attribution runs, so no
query downstream can accidentally include them.

Replies with `intent IS NULL` **are** counted. That is a real inbound message
whose classification has not landed yet, and dropping it would make the number
sag for two minutes after every reply.

### How a reply is attributed to a step

The newest send to that lead at or before the reply arrived, preferring one in
the same provider thread. Ties break on message id so the number is stable
between refreshes. Meetings attach the same way, by `meetings.created_at`. See
`DECISIONS.md` D45.

---

## The filter, in SQL

Every fact-view query below starts from this. It is written out once here and
referred to as `«filter»` afterwards.

```sql
-- «filter», send-anchored
  f.workspace_id = $ws
  and ($campaign is null or f.campaign_id = $campaign)
  and ($tags is null or exists (
        select 1 from lead_tags lt
        where lt.lead_id = f.lead_id
          and lt.workspace_id = f.workspace_id
          and lt.tag_id = any($tags)))
  and ($since is null or f.sent_day >= $since)
  and ($until is null or f.sent_day <= $until)
```

The reply-anchored variant replaces the last two lines with:

```sql
  and ($since_at is null or f.replied_at >= $since_at)
  and ($until_at is null or f.replied_at <= $until_at)
```

---

## Headline

Shown in §7's order: positive replies → meetings booked → reply rate → sends →
leads → open rate.

### Positive replies

Replies that **arrived** in range and were classified `positive`. Reply-anchored.

```sql
select count(*) filter (where f.is_positive)::int as positive_replies,
       count(*)::int                              as replies
from mv_message_facts f
where «filter, reply-anchored»;
```

Drills to: `/leads?metric=positive&by=replied&from=$since&to=$until`.

### Meetings booked

Bookings **created** in range, cancellations excluded. Counted on `meetings`, so
it includes a call booked from a link the operator shared by hand — those are
real meetings and a number that hid them would be wrong.

```sql
select count(*)::int as meetings
from meetings m
where m.workspace_id = $ws
  and m.status <> 'cancelled'
  and ($since_at is null or m.created_at >= $since_at)
  and ($until_at is null or m.created_at <= $until_at)
  and ($tags is null or exists (
        select 1 from lead_tags lt
        where lt.lead_id = m.lead_id and lt.workspace_id = m.workspace_id
          and lt.tag_id = any($tags)))
  and ($campaign is null or exists (
        select 1 from mv_message_facts f
        where f.lead_id = m.lead_id and f.workspace_id = m.workspace_id
          and f.campaign_id = $campaign));
```

This tile links to `/meetings`, not to a lead list, because bookings with no
preceding send have no step to drill into. The funnel's **Meeting booked** row
is the send-attributed figure and drills to a lead list that matches it exactly.

### Reply rate

Leads that replied ÷ leads contacted, both send-anchored. In people, not
messages: a four-step sequence sends four times to one prospect, and a rate over
messages would be four times too small.

```sql
select count(distinct f.lead_id)::int as leads_contacted,
       count(distinct f.lead_id)
         filter (where f.replied_at is not null)::int as leads_replied
from mv_message_facts f
where «filter»;
```

### Sends

```sql
select count(*)::int as sends
from mv_message_facts f
where «filter»;
```

### Leads added

Leads created in range. Counted on `leads`, because a lead that has never been
emailed has no row in the fact view and an acquisition number that silently
excluded the ones not yet contacted would be the most misleading figure on the
page.

```sql
select count(*)::int as leads_added
from leads l
where l.workspace_id = $ws
  and ($since_at is null or l.created_at >= $since_at)
  and ($until_at is null or l.created_at <= $until_at)
  and ($tags is null or exists (
        select 1 from lead_tags lt
        where lt.lead_id = l.id and lt.workspace_id = l.workspace_id
          and lt.tag_id = any($tags)))
  and ($campaign is null or exists (
        select 1 from mv_message_facts f
        where f.lead_id = l.id and f.workspace_id = l.workspace_id
          and f.campaign_id = $campaign));
```

### Open rate — unreliable, and shown last

§7 puts it last and in muted text, and §3.2 makes open tracking **opt-in per
campaign and off by default**. So the denominator is not "sends": it is "sends
whose campaign had tracking switched on". Reporting opens against every send
would understate the rate by however much of the range was untracked, and
reporting `0%` where nothing was tracked reads as "nobody opened anything".

When `trackable_sends` is zero the page prints *not tracked*, never a percentage.

```sql
select count(*) filter (where c.track_opens)::int as trackable_sends,
       count(*) filter (where f.opened_at is not null and c.track_opens)::int
         as opened_sends
from mv_message_facts f
left join campaigns c
  on c.id = f.campaign_id and c.workspace_id = f.workspace_id
where «filter»;
```

Even at its best this number is soft: Apple Mail Privacy Protection and similar
proxies fetch the pixel whether or not a human looked at the message. It is on
the page because its *movement* is occasionally informative, not because its
level is.

---

## Funnel

Send-anchored, counted in people. Each row drills to a lead list of exactly its
own size.

```sql
select count(distinct f.lead_id)::int as contacted,
       count(distinct f.lead_id) filter (where f.opened_at is not null)::int  as opened,
       count(distinct f.lead_id) filter (where f.replied_at is not null)::int as replied,
       count(distinct f.lead_id) filter (where f.is_positive)::int            as positive,
       count(distinct f.lead_id) filter (
         where f.meeting_id is not null and f.meeting_status <> 'cancelled')::int
         as meeting
from mv_message_facts f
where «filter»;
```

The percentage beside each row is that row ÷ `contacted`.

---

## By step

§10's sentence: *"tells them on Friday exactly which sequence step produced this
week's meetings."* This is that query.

```sql
select f.campaign_id,
       c.name as campaign_name,
       f.step_index,
       f.channel,
       s.subject_template,
       count(*)::int                                                          as sends,
       count(distinct f.lead_id)::int                                         as leads,
       count(distinct f.lead_id) filter (where f.opened_at is not null)::int  as opened,
       count(distinct f.lead_id) filter (where f.replied_at is not null)::int as replied,
       count(distinct f.lead_id) filter (where f.is_positive)::int            as positive,
       count(distinct f.lead_id) filter (
         where f.meeting_id is not null and f.meeting_status <> 'cancelled')::int
         as meetings,
       count(distinct f.lead_id) filter (where f.bounced_at is not null)::int as bounced
from mv_message_facts f
left join campaigns c
  on c.id = f.campaign_id and c.workspace_id = f.workspace_id
left join sequence_steps s
  on s.id = f.step_id and s.workspace_id = f.workspace_id
where «filter»
group by f.campaign_id, c.name, f.step_index, f.channel, s.subject_template
order by c.name, f.step_index;
```

`step_index` is **0-based** in the database. The screen and the CSV both show
`step_index + 1`, because the sequence builder calls the first email "step 1".

A step that sent nothing in range has no row, rather than a row of zeros: the
question this table answers is "what did the sends do", and a step that sent
nothing has no answer.

**By campaign** is the identical query with `f.step_index`, the step join and
the two step columns removed from both the SELECT and the GROUP BY, ordered by
`count(*) desc`.

---

## Weekly cohorts

Leads grouped by the week they were **first** contacted, and what has become of
them since. A lead stays in its cohort forever, so a reply to a follow-up sent
three weeks later still counts for the week the conversation started — which is
what makes a sliding reply rate visible instead of smeared across the weeks the
follow-ups landed in.

Two deliberate differences from every other query here:

- It ignores `$since`. The table always reads back twelve weeks from `$until`,
  because the default range is *this week* and a cohort table showing one row
  cannot show a trend. The page says so above the table.
- The newest row is always incomplete — its follow-ups have not been sent yet.
  The page labels it *still running*.

```sql
select f.cohort_week,
       count(*) filter (where f.is_first_send)::int                           as cohort_size,
       count(*)::int                                                          as sends,
       count(distinct f.lead_id)::int                                         as leads,
       count(distinct f.lead_id) filter (where f.replied_at is not null)::int as replied,
       count(distinct f.lead_id) filter (where f.is_positive)::int            as positive,
       count(distinct f.lead_id) filter (
         where f.meeting_id is not null and f.meeting_status <> 'cancelled')::int
         as meetings
from mv_message_facts f
where f.workspace_id = $ws
  and f.cohort_week >= ($until::date - interval '12 weeks')
  and f.cohort_week <= $until
  and ($campaign is null or f.campaign_id = $campaign)
  and ($tags is null or exists (
        select 1 from lead_tags lt
        where lt.lead_id = f.lead_id and lt.workspace_id = f.workspace_id
          and lt.tag_id = any($tags)))
group by f.cohort_week
order by f.cohort_week desc;
```

**One known approximation.** A cohort row's drill link filters on *sends* in
that week, while the row itself includes follow-ups sent later to leads first
reached in it. For a cohort whose sequence finished inside its week the list and
the number match exactly; for one still running, the list is a subset. This is
the only place on the page where the two can differ, and it is flagged rather
than hidden.

---

## Drill-through

Every figure links to `/leads` with the filters that produced it — `campaign`,
`step`, `metric`, `by`, `from`, `to`, and the segment's `tag`. The grid resolves
them with a single `EXISTS` against the same `mv_message_facts` the number came
from (`src/server/db/queries/leads.ts`), so a list cannot disagree with the
figure above it.

A zero is deliberately not a link. A link that lands on an empty table is a
small lie about there being something to see.

| Metric | Predicate on the fact row |
|---|---|
| `contacted` | (none — the row's existence is the send) |
| `opened` | `opened_at is not null` |
| `replied` | `replied_at is not null` |
| `positive` | `is_positive` |
| `meeting` | `meeting_id is not null and meeting_status <> 'cancelled'` |
| `bounced` | `bounced_at is not null` |

`by=sent` bounds `sent_day`; `by=replied` bounds `replied_at`.

---

## CSV export

`GET /api/analytics/export` with the same query parameters as the page. It calls
the identical functions the page does — not a similar query, the same ones — so
the file and the screen cannot disagree. One file with five labelled sections,
because the operator is taking it to a spreadsheet to look at everything at
once.

---

## Freshness and the rollup budget

`metrics.rollup` rebuilds the view with `REFRESH MATERIALIZED VIEW
CONCURRENTLY`, so page loads are never blocked by it. The last run's timestamp,
duration and row count are in `metrics_rollups`:

```sql
select view_name, refreshed_at, duration_ms, row_count from metrics_rollups;
```

Phase 9's budget is **under 30 seconds on 100k messages**. Measure it with:

```
npm run bench:analytics
```

which seeds a throwaway workspace to the target size, times a refresh, and
removes it again.
