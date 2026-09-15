import type { SkipReason } from "@/server/db/enums";

import { isWithinWindow, resolveTimezone, type SendingWindow } from "./window";

/**
 * The pre-send check chain — `PLAN.md` §5's `message.send`:
 *
 * "In order: check kill switch → check `doNotContact` → check suppression →
 * check warm-up + daily cap (atomic) … Any check failing writes status
 * `skipped` with a `skipReason`, never a silent drop."
 *
 * Everything here is a pure function of values already read from the database.
 * The counter check is not: it *mutates*, so it lives in `./counters.ts` and is
 * applied by `./send.ts` after these pass. Splitting them that way is what
 * makes the ordering testable without a database — this file is where a
 * reordering bug would be catastrophic and invisible.
 *
 * Four checks are additions to §5's list rather than departures from it:
 * `no_email` (nothing to send to), `mailbox_unhealthy` (nothing to send from),
 * `low_confidence` (Phase 4's gate, which §8 requires the send path to obey),
 * and `outside_window` (§3.3). None of them reorders the four §5 names.
 */

export type { SkipReason };

export type SendDecision =
  { allowed: true } | { allowed: false; reason: SkipReason; message: string };

const ALLOWED: SendDecision = { allowed: true };

export interface SendCheckInput {
  workspace: {
    /** §3.3's global kill switch. */
    sendingPaused: boolean;
  };
  mailbox: {
    /**
     * Gmail health *only*.
     *
     * This field is the reason `mailboxes` has a separate `calendarStatus`
     * column. The check below refuses anything that is not `healthy`, so
     * whatever writes here decides whether the operator's outreach runs. A
     * Google Calendar failure used to write here, and stopped every send for an
     * account that had simply never opened Calendar. Nothing outside the
     * *sending* path may set this — see `markCalendarBlocked` in `./mailbox.ts`.
     */
    status: "healthy" | "degraded" | "disconnected";
    timezone: string;
    sendingDays: readonly number[];
    windowStart: number;
    windowEnd: number;
  } | null;
  lead: {
    email: string | null;
    doNotContact: boolean;
    /** §3.3: the window runs on the lead's clock where it is known. */
    timezone: string | null;
  };
  /** From `findSuppressed` — checked here, immediately before the send. */
  suppressed: boolean;
  /**
   * Phase 4's gate, or `null` for a message with no AI generation behind it.
   * `allowed: false` carries the operator-facing reason from `autoSendDecision`.
   */
  autoSend: { allowed: boolean; reason: string } | null;
  /**
   * Campaign overrides for the window (§4: null inherits the mailbox's
   * schedule). Populated from Phase 6 onwards; a one-off send passes `null`.
   */
  campaignWindow: CampaignWindow | null;
  now: Date;
}

export interface CampaignWindow {
  sendingDays: readonly number[] | null;
  windowStart: number | null;
  windowEnd: number | null;
}

export interface WindowInput {
  mailbox: {
    timezone: string;
    sendingDays: readonly number[];
    windowStart: number;
    windowEnd: number;
  } | null;
  campaignWindow: CampaignWindow | null;
  /** §3.3: the window runs on the lead's clock where it is known. */
  leadTimezone: string | null;
}

/**
 * Builds the window actually in force, layering the campaign over the mailbox.
 *
 * Shared rather than reimplemented, and that sharing is load-bearing:
 * `enrollment.tick` checks the window *before creating a message* (otherwise an
 * out-of-hours tick turns every step into a permanent `outside_window` skip),
 * and `message.send` checks it again immediately before the API call. If the
 * two resolved the window differently — say, one honouring the lead's timezone
 * and the other not — sequences would stall overnight in a way no test that
 * runs at 11am would ever catch.
 *
 * Also exported for the settings and campaign screens, which must show the
 * operator the same window the worker enforces.
 */
export function resolveSendingWindow(input: WindowInput): SendingWindow | null {
  if (!input.mailbox) return null;

  return {
    timezone: resolveTimezone(input.leadTimezone, input.mailbox.timezone),
    sendingDays: input.campaignWindow?.sendingDays ?? input.mailbox.sendingDays,
    windowStart: input.campaignWindow?.windowStart ?? input.mailbox.windowStart,
    windowEnd: input.campaignWindow?.windowEnd ?? input.mailbox.windowEnd,
  };
}

/** The window for a send that is already holding a full check input. */
export function effectiveWindow(input: SendCheckInput): SendingWindow | null {
  return resolveSendingWindow({
    mailbox: input.mailbox,
    campaignWindow: input.campaignWindow,
    leadTimezone: input.lead.timezone,
  });
}

/**
 * Runs the chain and returns the first failure.
 *
 * First failure, not all failures: the operator needs to know why this message
 * did not go out, and a suppressed address that is also outside its window is
 * suppressed — the second fact would only obscure the first.
 */
export function evaluateSendChecks(input: SendCheckInput): SendDecision {
  // 1. Kill switch. §3.3: "respected by the worker within one tick" — which is
  //    why it is read on every send rather than cached at worker start.
  if (input.workspace.sendingPaused) {
    return {
      allowed: false,
      reason: "kill_switch",
      message: "Sending is paused for this workspace. Resume it in Settings.",
    };
  }

  // 2. Do not contact.
  if (input.lead.doNotContact) {
    return {
      allowed: false,
      reason: "do_not_contact",
      message: "This lead is marked do-not-contact.",
    };
  }

  if (!input.lead.email || input.lead.email.trim().length === 0) {
    return {
      allowed: false,
      reason: "no_email",
      message: "This lead has no email address.",
    };
  }

  // 3. Suppression. §3.2 places this check "immediately before the API call —
  //    not at enrolment time", because the list changes in between.
  if (input.suppressed) {
    return {
      allowed: false,
      reason: "suppressed",
      message:
        "This address is on the suppression list — unsubscribed, bounced, complained, or blocked by hand.",
    };
  }

  if (!input.mailbox) {
    return {
      allowed: false,
      reason: "mailbox_unhealthy",
      message: "No mailbox is connected to send from. Connect one in Settings.",
    };
  }

  // Strictly `healthy`: `degraded` means the last attempt to get a Gmail token
  // failed, and sending on a mailbox whose credentials are in doubt is worse
  // than not sending. That strictness is only defensible because `degraded` now
  // means one thing — see the comment on `status` above.
  if (input.mailbox.status !== "healthy") {
    return {
      allowed: false,
      reason: "mailbox_unhealthy",
      message:
        input.mailbox.status === "disconnected"
          ? "Gmail disconnected — reconnect the mailbox to resume sending."
          : "The mailbox is degraded and is not sending. Check it in Settings.",
    };
  }

  // Phase 4's gate. §8 Phase 4's DoD — "Low-confidence generations are blocked
  // from auto-send" — is only actually true because of this line.
  if (input.autoSend && !input.autoSend.allowed) {
    return {
      allowed: false,
      reason: "low_confidence",
      message: input.autoSend.reason,
    };
  }

  const window = effectiveWindow(input);
  if (!window || !isWithinWindow(window, input.now)) {
    return {
      allowed: false,
      reason: "outside_window",
      message: `Outside the sending window for ${window?.timezone ?? "this mailbox"}.`,
    };
  }

  // 4. Warm-up and daily cap are applied by the caller, atomically, because
  //    they consume a slot rather than merely inspect one.
  return ALLOWED;
}
