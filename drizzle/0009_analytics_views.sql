-- Custom migration: Phase 9's analytics fact view.
--
-- Hand-written because drizzle-kit does not model materialised views. It sits
-- alongside the generated migrations for the same reason 0000 does: every
-- environment has to arrive here, and a view created by hand on one database
-- is a view that does not exist on the next one.
--
-- ## What this view is
--
-- One row per *sent outbound message*, carrying the campaign and sequence step
-- it belongs to and whether it was opened, clicked, bounced, replied to, or
-- followed by a booking. That is the grain PLAN.md §8 Phase 9 asks for:
-- "campaign and step-level breakdown showing which sequence step actually
-- produces replies". Aggregating it by step answers that in one GROUP BY.
--
-- Created WITH NO DATA: the migration must be instant on a database that
-- already holds a hundred thousand messages, and `metrics.rollup` populates it
-- on its first run. Until then the analytics page reports itself as never
-- rolled up, which is true and is what the operator needs to see.
--
-- ## Attribution rule (DECISIONS.md D45)
--
-- A reply belongs to the message it is most plausibly answering: the newest
-- send to that lead at or before the reply arrived, preferring one in the same
-- provider thread. Auto-replies and out-of-office are excluded outright — §5
-- says they "do not count as replies in analytics", and an autoresponder
-- credited to a step would make the whole page recommend the wrong opener.
--
-- ## Why this shape and not the obvious one
--
-- The laterals below read `messages` directly rather than the `sent` CTE, and
-- they run once per *reply* and per *meeting* — thousands of rows, each an
-- index seek on `messages_lead_idx`. Pointing them at the CTE instead would
-- reread an unindexed hundred-thousand-row result for every reply, which is
-- the difference between a rollup that fits Phase 9's thirty-second budget and
-- one that does not. Everything joined into the main body is pre-aggregated to
-- one row per message first, so the wide pass is a hash join, never a loop.

CREATE MATERIALIZED VIEW mv_message_facts AS
WITH sent AS (
  SELECT
    m.id                                    AS message_id,
    m.workspace_id,
    m.lead_id,
    m.channel,
    m.sent_at,
    m.step_id,
    st.step_index,
    -- The enrolment is the authority on which campaign a message belongs to;
    -- the step is the fallback for a message whose enrolment was since
    -- deleted (`enrollment_id` is ON DELETE SET NULL).
    COALESCE(e.campaign_id, st.campaign_id) AS campaign_id
  FROM messages m
  LEFT JOIN enrollments e
    ON e.id = m.enrollment_id AND e.workspace_id = m.workspace_id
  LEFT JOIN sequence_steps st
    ON st.id = m.step_id AND st.workspace_id = m.workspace_id
  WHERE m.direction = 'outbound'
    AND m.status    = 'sent'
    AND m.sent_at IS NOT NULL
),

-- §5: auto-replies and out-of-office are not replies. `intent IS NULL` is kept
-- — that is a real inbound message whose classification has not landed yet,
-- and dropping it would make the number sag for two minutes after every reply.
countable_replies AS (
  SELECT
    r.id AS reply_id,
    r.workspace_id,
    r.lead_id,
    r.received_at,
    r.intent,
    t.provider_thread_id
  FROM replies r
  LEFT JOIN threads t
    ON t.id = r.thread_id AND t.workspace_id = r.workspace_id
  WHERE r.intent IS NULL
     OR r.intent NOT IN ('auto_reply', 'out_of_office')
),

attributed_replies AS (
  SELECT cr.reply_id, cr.received_at, cr.intent, a.message_id
  FROM countable_replies cr
  CROSS JOIN LATERAL (
    SELECT m.id AS message_id
    FROM messages m
    WHERE m.workspace_id = cr.workspace_id
      AND m.lead_id      = cr.lead_id
      AND m.direction    = 'outbound'
      AND m.status       = 'sent'
      AND m.sent_at IS NOT NULL
      AND m.sent_at     <= cr.received_at
    ORDER BY
      -- Same thread first. A lead in two campaigns at once can receive a
      -- newer message from the other one between the send and the answer;
      -- without this the answer would be credited to a step it never saw.
      (cr.provider_thread_id IS NOT NULL
        AND m.provider_thread_id = cr.provider_thread_id) DESC,
      m.sent_at DESC,
      -- Deterministic tiebreak. Two sends in the same second would otherwise
      -- swap credit between refreshes and make the step table flicker.
      m.id DESC
    LIMIT 1
  ) a
),

-- One reply per message: the earliest. A thread with four answers in it is one
-- prospect responding once, not four replies to one step.
reply_per_message AS (
  SELECT DISTINCT ON (message_id)
    message_id, received_at, intent
  FROM attributed_replies
  ORDER BY message_id, received_at, reply_id
),

-- Meetings attach the same way, by when the booking landed. A meeting with no
-- preceding send is credited to no step, which is correct — it came from
-- somewhere this view cannot see. The headline "meetings booked" number is a
-- live count over `meetings` and still includes it.
attributed_meetings AS (
  SELECT mt.id AS meeting_id, mt.created_at AS booked_at, mt.status, a.message_id
  FROM meetings mt
  CROSS JOIN LATERAL (
    SELECT m.id AS message_id
    FROM messages m
    WHERE m.workspace_id = mt.workspace_id
      AND m.lead_id      = mt.lead_id
      AND m.direction    = 'outbound'
      AND m.status       = 'sent'
      AND m.sent_at IS NOT NULL
      AND m.sent_at     <= mt.created_at
    ORDER BY m.sent_at DESC, m.id DESC
    LIMIT 1
  ) a
),

meeting_per_message AS (
  SELECT DISTINCT ON (message_id)
    message_id, meeting_id, booked_at, status
  FROM attributed_meetings
  ORDER BY message_id, booked_at, meeting_id
),

-- Aggregated in one pass rather than looked up per message: opens and clicks
-- are the highest-volume table in the system and this is the only place the
-- whole of it is read.
events_per_message AS (
  SELECT
    message_id,
    MIN(occurred_at) FILTER (WHERE type = 'open')   AS opened_at,
    MIN(occurred_at) FILTER (WHERE type = 'click')  AS clicked_at,
    MIN(occurred_at) FILTER (WHERE type = 'bounce') AS bounced_at
  FROM email_events
  GROUP BY message_id
)

SELECT
  s.message_id,
  s.workspace_id,
  s.lead_id,
  s.campaign_id,
  s.step_id,
  s.step_index,
  s.channel,
  s.sent_at,
  -- Calendar days and weeks in UTC. Every date filter in the analytics layer
  -- is expressed against these, so the page and `docs/metrics.md` cannot
  -- disagree about which day a 23:40 send belongs to.
  (s.sent_at AT TIME ZONE 'UTC')::date                        AS sent_day,
  (date_trunc('week', s.sent_at AT TIME ZONE 'UTC'))::date    AS sent_week,
  -- The week this lead was *first* contacted — the weekly cohort view's key.
  -- Carried on every row so a cohort's later steps stay with their cohort.
  (date_trunc(
    'week',
    (MIN(s.sent_at) OVER (PARTITION BY s.workspace_id, s.lead_id)) AT TIME ZONE 'UTC'
  ))::date                                                    AS cohort_week,
  -- ROW_NUMBER rather than `sent_at = MIN(sent_at)`: two sends sharing a
  -- timestamp would both claim to be the first and double-count the lead.
  (ROW_NUMBER() OVER (
    PARTITION BY s.workspace_id, s.lead_id
    ORDER BY s.sent_at, s.message_id
  ) = 1)                                                      AS is_first_send,
  ev.opened_at,
  ev.clicked_at,
  ev.bounced_at,
  rpm.received_at                                             AS replied_at,
  rpm.intent                                                  AS reply_intent,
  (rpm.intent = 'positive')                                   AS is_positive,
  mpm.meeting_id,
  mpm.booked_at                                               AS meeting_booked_at,
  mpm.status                                                  AS meeting_status
FROM sent s
LEFT JOIN events_per_message  ev  ON ev.message_id  = s.message_id
LEFT JOIN reply_per_message   rpm ON rpm.message_id = s.message_id
LEFT JOIN meeting_per_message mpm ON mpm.message_id = s.message_id
WITH NO DATA;
--> statement-breakpoint
-- Required for REFRESH ... CONCURRENTLY, which is what keeps the analytics
-- page readable while the nightly rollup runs. Without a unique index the
-- refresh takes an ACCESS EXCLUSIVE lock and the page blocks behind it.
CREATE UNIQUE INDEX mv_message_facts_message_key
  ON mv_message_facts (message_id);
--> statement-breakpoint
-- Every read is workspace-first: the view is one object shared by every
-- tenant, so `workspace_id` leads each index the way it leads each query.
CREATE INDEX mv_message_facts_workspace_sent_idx
  ON mv_message_facts (workspace_id, sent_at);
--> statement-breakpoint
CREATE INDEX mv_message_facts_workspace_campaign_step_idx
  ON mv_message_facts (workspace_id, campaign_id, step_index);
--> statement-breakpoint
CREATE INDEX mv_message_facts_workspace_cohort_idx
  ON mv_message_facts (workspace_id, cohort_week);
--> statement-breakpoint
-- Drill-through: "show me the leads behind this number" filters on the lead.
CREATE INDEX mv_message_facts_workspace_lead_idx
  ON mv_message_facts (workspace_id, lead_id);
