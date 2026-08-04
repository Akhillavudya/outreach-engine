import { describe, expect, it } from "vitest";

import type { ReplyIntent } from "@/server/db/enums";

import {
  AUTO_REPLY_DELAY_DAYS,
  CONFIDENCE_FLOOR,
  INTENT_POLICY,
  nextStage,
} from "./intents";

/** Every value of the `reply_intent` enum, so a new one fails these tests. */
const ALL_INTENTS: ReplyIntent[] = [
  "positive",
  "interested_later",
  "neutral",
  "objection",
  "not_interested",
  "out_of_office",
  "unsubscribe_request",
  "wrong_person",
  "auto_reply",
];

describe("INTENT_POLICY", () => {
  it("covers every intent the schema allows", () => {
    for (const intent of ALL_INTENTS) {
      expect(INTENT_POLICY[intent]).toBeDefined();
    }
    expect(Object.keys(INTENT_POLICY).sort()).toEqual([...ALL_INTENTS].sort());
  });

  it("reschedules automatic mail and stops everything else", () => {
    // PLAN.md §5's rule, as a test rather than a comment.
    expect(INTENT_POLICY.out_of_office.effect).toBe("reschedule");
    expect(INTENT_POLICY.auto_reply.effect).toBe("reschedule");

    for (const intent of ALL_INTENTS) {
      if (intent === "out_of_office" || intent === "auto_reply") continue;
      expect(INTENT_POLICY[intent].effect).not.toBe("reschedule");
    }
  });

  it("excludes automatic mail from the reply count and includes everything else", () => {
    expect(INTENT_POLICY.out_of_office.countsAsReply).toBe(false);
    expect(INTENT_POLICY.auto_reply.countsAsReply).toBe(false);

    for (const intent of ALL_INTENTS) {
      if (intent === "out_of_office" || intent === "auto_reply") continue;
      expect(INTENT_POLICY[intent].countsAsReply).toBe(true);
    }
  });

  it("suppresses only on an explicit unsubscribe request", () => {
    // §3.2 keeps the suppression list for people who asked. "No thanks" did not.
    const unsubscribing = ALL_INTENTS.filter(
      (intent) => INTENT_POLICY[intent].effect === "unsubscribe",
    );
    expect(unsubscribing).toEqual(["unsubscribe_request"]);
    expect(INTENT_POLICY.not_interested.effect).toBe("stop");
  });

  it("raises a task for every intent that needs a person, and none that do not", () => {
    expect(INTENT_POLICY.positive.task).not.toBeNull();
    expect(INTENT_POLICY.objection.task).not.toBeNull();
    expect(INTENT_POLICY.wrong_person.task).not.toBeNull();

    // Nothing for the operator to do about these.
    expect(INTENT_POLICY.not_interested.task).toBeNull();
    expect(INTENT_POLICY.unsubscribe_request.task).toBeNull();
    expect(INTENT_POLICY.out_of_office.task).toBeNull();
    expect(INTENT_POLICY.auto_reply.task).toBeNull();
  });

  it("never moves the stage for automatic mail", () => {
    expect(INTENT_POLICY.out_of_office.stage).toBeNull();
    expect(INTENT_POLICY.auto_reply.stage).toBeNull();
  });
});

describe("nextStage", () => {
  it("advances a contacted lead to positive", () => {
    expect(nextStage("contacted", "positive")).toBe("positive");
  });

  it("advances a contacted lead to lost on a clear no", () => {
    expect(nextStage("contacted", "not_interested")).toBe("lost");
  });

  it("refuses to pull a lead back from a stage they earned", () => {
    // A prospect with a meeting booked who sends a neutral note has not
    // regressed, and a classifier may not undo something that happened.
    expect(nextStage("meeting_scheduled", "neutral")).toBeNull();
    expect(nextStage("won", "not_interested")).toBeNull();
    expect(nextStage("positive", "neutral")).toBeNull();
  });

  it("lets an unsubscribe override every stage, including won", () => {
    // Someone asking to be left alone outranks the pipeline.
    expect(nextStage("won", "unsubscribe_request")).toBe("unsubscribed");
    expect(nextStage("meeting_scheduled", "unsubscribe_request")).toBe("unsubscribed");
  });

  it("returns null rather than writing the stage the lead already has", () => {
    expect(nextStage("replied", "neutral")).toBeNull();
    expect(nextStage("positive", "positive")).toBeNull();
  });

  it("never returns a stage for automatic mail", () => {
    for (const stage of ["new", "contacted", "replied", "positive"]) {
      expect(nextStage(stage, "out_of_office")).toBeNull();
      expect(nextStage(stage, "auto_reply")).toBeNull();
    }
  });

  it("advances an untouched lead — a reply can arrive before a send is recorded", () => {
    expect(nextStage("new", "positive")).toBe("positive");
  });
});

describe("thresholds", () => {
  it("keeps the confidence floor within the range a model reports", () => {
    expect(CONFIDENCE_FLOOR).toBeGreaterThan(0);
    expect(CONFIDENCE_FLOOR).toBeLessThan(1);
  });

  it("waits days, not hours, before following up on an absence", () => {
    expect(AUTO_REPLY_DELAY_DAYS).toBeGreaterThanOrEqual(2);
  });
});
