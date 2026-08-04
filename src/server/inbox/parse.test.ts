import { describe, expect, it } from "vitest";

import type { GmailMessage, GmailPart } from "@/server/clients/google";

import {
  decodeBody,
  detectAutoReply,
  headerValue,
  htmlToText,
  parseAddress,
  parseAddressList,
  parseDisplayName,
  parseInboundMessage,
  parseReturnDate,
  stripQuotedReply,
} from "./parse";

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

function message(overrides: Partial<GmailMessage> = {}): GmailMessage {
  return {
    id: "m1",
    threadId: "t1",
    labelIds: ["INBOX"],
    snippet: "snippet",
    receivedAt: new Date("2026-08-04T09:00:00Z"),
    payload: null,
    ...overrides,
  };
}

describe("headerValue", () => {
  const headers = [
    { name: "Subject", value: "Re: quick question" },
    { name: "AUTO-SUBMITTED", value: "auto-replied" },
  ];

  it("matches case-insensitively, as RFC 5322 requires", () => {
    expect(headerValue(headers, "subject")).toBe("Re: quick question");
    expect(headerValue(headers, "Auto-Submitted")).toBe("auto-replied");
  });

  it("returns null rather than undefined for a missing header", () => {
    expect(headerValue(headers, "x-nope")).toBeNull();
    expect(headerValue(undefined, "subject")).toBeNull();
  });
});

describe("parseAddress", () => {
  it("pulls the address out of an angle-bracket form and lowercases it", () => {
    expect(parseAddress('"Sam Patel" <Sam@Acme.com>')).toBe("sam@acme.com");
  });

  it("accepts a bare address", () => {
    expect(parseAddress("sam@acme.com")).toBe("sam@acme.com");
  });

  it("refuses something that is not an address", () => {
    expect(parseAddress("Sam Patel")).toBeNull();
    expect(parseAddress(null)).toBeNull();
  });
});

describe("parseDisplayName", () => {
  it("returns the name without quotes", () => {
    expect(parseDisplayName('"Sam Patel" <sam@acme.com>')).toBe("Sam Patel");
  });

  it("returns null when there is only an address", () => {
    expect(parseDisplayName("sam@acme.com")).toBeNull();
  });
});

describe("parseAddressList", () => {
  it("splits on commas", () => {
    expect(parseAddressList("a@x.com, b@y.com")).toEqual(["a@x.com", "b@y.com"]);
  });

  it("ignores a comma inside a quoted display name", () => {
    expect(parseAddressList('"Patel, Sam" <sam@acme.com>, ops@acme.com')).toEqual([
      "sam@acme.com",
      "ops@acme.com",
    ]);
  });
});

describe("decodeBody", () => {
  it("prefers text/plain", () => {
    const payload: GmailPart = {
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/plain", body: { data: b64("plain wins") } },
        { mimeType: "text/html", body: { data: b64("<p>html loses</p>") } },
      ],
    };

    expect(decodeBody(payload)).toBe("plain wins");
  });

  it("falls back to flattened HTML when there is no plain part", () => {
    const payload: GmailPart = {
      mimeType: "text/html",
      body: { data: b64("<p>Hello</p><p>Tuesday works</p>") },
    };

    expect(decodeBody(payload)).toBe("Hello\n\nTuesday works");
  });

  it("reaches a body nested two levels down", () => {
    const payload: GmailPart = {
      mimeType: "multipart/mixed",
      parts: [
        {
          mimeType: "multipart/alternative",
          parts: [{ mimeType: "text/plain", body: { data: b64("nested") } }],
        },
      ],
    };

    expect(decodeBody(payload)).toBe("nested");
  });

  it("skips a text/plain attachment — that is a file, not the message", () => {
    const payload: GmailPart = {
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "text/plain", filename: "cv.txt", body: { data: b64("MY CV") } },
        { mimeType: "text/plain", body: { data: b64("see attached") } },
      ],
    };

    expect(decodeBody(payload)).toBe("see attached");
  });

  it("returns an empty string for a message with no body at all", () => {
    expect(decodeBody(null)).toBe("");
    expect(decodeBody({ mimeType: "multipart/mixed" })).toBe("");
  });

  it("uses the HTML when the plain part exists but is empty", () => {
    const payload: GmailPart = {
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/plain", body: { data: b64("   ") } },
        { mimeType: "text/html", body: { data: b64("<p>real content</p>") } },
      ],
    };

    expect(decodeBody(payload)).toBe("real content");
  });
});

describe("htmlToText", () => {
  it("turns block tags into line breaks rather than running words together", () => {
    expect(htmlToText("<p>One</p><p>Two</p>")).toBe("One\n\nTwo");
  });

  it("drops script and style content entirely", () => {
    expect(htmlToText("<style>p{color:red}</style><p>Hi</p>")).toBe("Hi");
  });

  it("decodes the entities that actually appear in mail", () => {
    expect(htmlToText("<p>Tom &amp; Jerry&nbsp;&quot;quoted&quot;</p>")).toBe(
      'Tom & Jerry "quoted"',
    );
  });
});

describe("stripQuotedReply", () => {
  it("drops an On-wrote trailer and everything under it", () => {
    const text = [
      "Tuesday works, 2pm?",
      "",
      "On Mon, 3 Aug 2026 at 09:12, Alex <alex@agency.com> wrote:",
      "> Hi Sam, I noticed your new location…",
    ].join("\n");

    expect(stripQuotedReply(text)).toBe("Tuesday works, 2pm?");
  });

  it("drops a plain angle-quoted block", () => {
    expect(stripQuotedReply("No thanks.\n\n> original pitch here")).toBe("No thanks.");
  });

  it("drops an Outlook original-message separator", () => {
    const text = "Not interested.\n\n-----Original Message-----\nFrom: Alex";
    expect(stripQuotedReply(text)).toBe("Not interested.");
  });

  it("drops a forwarded From: header block", () => {
    expect(stripQuotedReply("Passing to Dana.\n\nFrom: Alex <alex@agency.com>")).toBe(
      "Passing to Dana.",
    );
  });

  it("keeps the whole message when stripping would leave nothing", () => {
    // A reply that is *only* a quote block still has to reach the classifier —
    // an empty body would be classified as noise.
    const text = "> what do you think?";
    expect(stripQuotedReply(text)).toBe(text);
  });

  it("leaves an ordinary reply untouched", () => {
    const text = "Happy to chat.\n\nSam";
    expect(stripQuotedReply(text)).toBe(text);
  });
});

describe("detectAutoReply", () => {
  it("treats RFC 3834 Auto-Submitted as definitive", () => {
    const verdict = detectAutoReply([{ name: "Auto-Submitted", value: "auto-replied" }]);

    expect(verdict.automatic).toBe(true);
    expect(verdict.kind).toBe("auto_reply");
  });

  it("does not treat Auto-Submitted: no as automatic", () => {
    // The header's whole purpose is to let a human-sent message say so.
    expect(detectAutoReply([{ name: "Auto-Submitted", value: "no" }]).automatic).toBe(
      false,
    );
  });

  it("calls it out_of_office when the subject names an absence", () => {
    const verdict = detectAutoReply([
      { name: "Auto-Submitted", value: "auto-replied" },
      { name: "Subject", value: "Automatic reply: Out of Office until 14 August" },
    ]);

    expect(verdict.kind).toBe("out_of_office");
  });

  it("recognises the older X-Autoreply and Precedence markers", () => {
    expect(detectAutoReply([{ name: "X-Autoreply", value: "yes" }]).automatic).toBe(true);
    expect(detectAutoReply([{ name: "Precedence", value: "bulk" }]).automatic).toBe(true);
    expect(detectAutoReply([{ name: "X-Autorespond", value: "1" }]).automatic).toBe(true);
  });

  it("recognises an Exchange out-of-office that omits Auto-Submitted", () => {
    const verdict = detectAutoReply([
      { name: "X-Auto-Response-Suppress", value: "All" },
      { name: "Subject", value: "Out of office" },
    ]);

    expect(verdict.automatic).toBe(true);
    expect(verdict.kind).toBe("out_of_office");
  });

  it("never classifies a human message from its subject alone", () => {
    // "I was out of office last week" is a person writing back, and treating it
    // as a responder would leave their sequence running.
    const verdict = detectAutoReply([
      { name: "Subject", value: "Re: sorry — was out of office last week" },
    ]);

    expect(verdict.automatic).toBe(false);
  });
});

describe("parseReturnDate", () => {
  const now = new Date("2026-08-04T09:00:00Z");

  it("reads a day-then-month return date", () => {
    const parsed = parseReturnDate("I am back on 14 August and will reply then.", now);
    expect(parsed?.toISOString().slice(0, 10)).toBe("2026-08-14");
  });

  it("reads a month-then-day return date", () => {
    const parsed = parseReturnDate("Returning August 14th.", now);
    expect(parsed?.toISOString().slice(0, 10)).toBe("2026-08-14");
  });

  it("rolls a past month into next year", () => {
    const parsed = parseReturnDate("Back on 4 January.", now);
    expect(parsed?.toISOString().slice(0, 10)).toBe("2027-01-04");
  });

  it("returns null when no date is promised", () => {
    expect(parseReturnDate("I am away from my desk.", now)).toBeNull();
  });

  it("refuses a date more than six months out as a parse artefact", () => {
    expect(parseReturnDate("Back on 1 March", now)).toBeNull();
  });
});

describe("parseInboundMessage", () => {
  it("flattens a real-shaped reply into the fields the sync needs", () => {
    const parsed = parseInboundMessage(
      message({
        payload: {
          mimeType: "multipart/alternative",
          headers: [
            { name: "From", value: '"Sam Patel" <sam@acme.com>' },
            { name: "To", value: "operator@agency.com" },
            { name: "Subject", value: "Re: your new Shoreditch site" },
          ],
          parts: [
            {
              mimeType: "text/plain",
              body: { data: b64("Tuesday works.\n\nOn Mon Alex wrote:\n> pitch") },
            },
          ],
        },
      }),
    );

    expect(parsed.fromEmail).toBe("sam@acme.com");
    expect(parsed.fromName).toBe("Sam Patel");
    expect(parsed.toEmails).toEqual(["operator@agency.com"]);
    expect(parsed.subject).toBe("Re: your new Shoreditch site");
    expect(parsed.bodyText).toBe("Tuesday works.");
    expect(parsed.rawBodyText).toContain("> pitch");
    expect(parsed.deliveryStatusText).toBeNull();
  });

  it("extracts the delivery-status part when there is one", () => {
    const parsed = parseInboundMessage(
      message({
        payload: {
          mimeType: "multipart/report",
          parts: [
            { mimeType: "text/plain", body: { data: b64("Delivery failed") } },
            {
              mimeType: "message/delivery-status",
              body: { data: b64("Status: 5.1.1\n") },
            },
          ],
        },
      }),
    );

    expect(parsed.deliveryStatusText).toContain("5.1.1");
  });

  it("falls back to a real date when Gmail gives no internalDate", () => {
    const parsed = parseInboundMessage(message({ receivedAt: null }));
    expect(parsed.receivedAt.getTime()).toBeGreaterThan(0);
  });
});
