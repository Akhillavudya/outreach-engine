import { describe, expect, it } from "vitest";

import { describeBounce, detectBounce } from "./bounce";
import type { InboundMessage } from "./parse";

function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    providerMessageId: "m1",
    providerThreadId: "t1",
    labelIds: ["INBOX"],
    headers: [],
    fromEmail: "sam@acme.com",
    fromName: "Sam Patel",
    toEmails: ["operator@agency.com"],
    subject: "Re: hello",
    receivedAt: new Date("2026-08-04T09:00:00Z"),
    bodyText: "Sounds good",
    rawBodyText: "Sounds good",
    snippet: "Sounds good",
    deliveryStatusText: null,
    ...overrides,
  };
}

/** A Gmail bounce, with the fields real reports carry. */
const HARD_DSN = [
  "Reporting-MTA: dns; googlemail.com",
  "",
  "Final-Recipient: rfc822; sam@acme.com",
  "Action: failed",
  "Status: 5.1.1",
  "Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does not exist.",
].join("\n");

const SOFT_DSN = [
  "Final-Recipient: rfc822; sam@acme.com",
  "Action: failed",
  "Status: 4.2.2",
  "Diagnostic-Code: smtp; 452 4.2.2 The recipient's mailbox is full.",
].join("\n");

describe("detectBounce", () => {
  it("returns null for an ordinary reply", () => {
    expect(detectBounce(inbound())).toBeNull();
  });

  it("returns null for a human writing about a bounce", () => {
    // The word "bounce" in a body must never suppress an address.
    expect(
      detectBounce(
        inbound({ bodyText: "Our emails to you keep bouncing — try my gmail?" }),
      ),
    ).toBeNull();
  });

  it("reads a permanent failure as hard, with the recipient and diagnostic", () => {
    const report = detectBounce(
      inbound({
        fromEmail: "mailer-daemon@googlemail.com",
        headers: [
          {
            name: "Content-Type",
            value: 'multipart/report; report-type=delivery-status; boundary="x"',
          },
        ],
        deliveryStatusText: HARD_DSN,
      }),
    );

    expect(report?.kind).toBe("hard");
    expect(report?.recipient).toBe("sam@acme.com");
    expect(report?.status).toBe("5.1.1");
    expect(report?.diagnostic).toContain("does not exist");
  });

  it("reads a full mailbox as soft — a transient failure is not a dead address", () => {
    const report = detectBounce(
      inbound({
        fromEmail: "mailer-daemon@googlemail.com",
        headers: [
          {
            name: "Content-Type",
            value: "multipart/report; report-type=delivery-status",
          },
        ],
        deliveryStatusText: SOFT_DSN,
      }),
    );

    expect(report?.kind).toBe("soft");
    expect(report?.status).toBe("4.2.2");
  });

  it("recognises Gmail's X-Failed-Recipients marker on its own", () => {
    const report = detectBounce(
      inbound({
        fromEmail: "mailer-daemon@googlemail.com",
        headers: [{ name: "X-Failed-Recipients", value: "sam@acme.com" }],
      }),
    );

    expect(report).not.toBeNull();
    expect(report?.recipient).toBe("sam@acme.com");
  });

  it("recognises a daemon sender carrying a delivery-status part", () => {
    const report = detectBounce(
      inbound({ fromEmail: "postmaster@acme.com", deliveryStatusText: HARD_DSN }),
    );

    expect(report?.kind).toBe("hard");
    expect(report?.evidence).toContain("mailer daemon");
  });

  it("falls back to the SMTP code when there is no Status field", () => {
    const report = detectBounce(
      inbound({
        fromEmail: "mailer-daemon@acme.com",
        deliveryStatusText: [
          "Final-Recipient: rfc822; sam@acme.com",
          "Diagnostic-Code: smtp; 550 No such user here",
        ].join("\n"),
      }),
    );

    expect(report?.kind).toBe("hard");
  });

  it("treats a report it cannot read a code out of as soft, never hard", () => {
    // The conservative error is retrying a dead address. The expensive error is
    // permanently blocking a live one.
    const report = detectBounce(
      inbound({
        fromEmail: "mailer-daemon@acme.com",
        headers: [
          {
            name: "Content-Type",
            value: "multipart/report; report-type=delivery-status",
          },
        ],
        deliveryStatusText: "Final-Recipient: rfc822; sam@acme.com",
      }),
    );

    expect(report?.kind).toBe("soft");
  });

  it("treats Action: delayed as soft", () => {
    const report = detectBounce(
      inbound({
        fromEmail: "mailer-daemon@acme.com",
        headers: [
          {
            name: "Content-Type",
            value: "multipart/report; report-type=delivery-status",
          },
        ],
        deliveryStatusText: "Final-Recipient: rfc822; sam@acme.com\nAction: delayed",
      }),
    );

    expect(report?.kind).toBe("soft");
  });

  it("falls back to Original-Recipient when Final-Recipient is absent", () => {
    const report = detectBounce(
      inbound({
        headers: [
          {
            name: "Content-Type",
            value: "multipart/report; report-type=delivery-status",
          },
        ],
        deliveryStatusText: "Original-Recipient: rfc822; dana@acme.com\nStatus: 5.0.0",
      }),
    );

    expect(report?.recipient).toBe("dana@acme.com");
  });

  it("does not mistake a prospect called postmasterson for a daemon", () => {
    expect(
      detectBounce(
        inbound({ fromEmail: "postmasterson@acme.com", deliveryStatusText: HARD_DSN }),
      ),
    ).toBeNull();
  });
});

describe("describeBounce", () => {
  it("says what happened and what it means for a hard bounce", () => {
    const summary = describeBounce({
      kind: "hard",
      recipient: "sam@acme.com",
      status: "5.1.1",
      diagnostic: "550 No such user",
      evidence: "test",
    });

    expect(summary).toContain("sam@acme.com");
    expect(summary).toContain("550 No such user");
    expect(summary).toContain("suppressed");
  });

  it("makes clear a soft bounce keeps the address", () => {
    const summary = describeBounce({
      kind: "soft",
      recipient: "sam@acme.com",
      status: "4.2.2",
      diagnostic: "Mailbox full",
      evidence: "test",
    });

    expect(summary).toContain("temporarily");
    expect(summary).toContain("kept");
  });
});
