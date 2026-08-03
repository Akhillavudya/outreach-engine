import type { GmailClient } from "@/server/clients/google";

/**
 * The one thing the sending tests fake.
 *
 * Everything else — the counter's `INSERT … ON CONFLICT`, the status transition
 * that claims a message, the suppression lookup, the enrollment lease — runs
 * against a real Postgres, because those are exactly the parts whose behaviour
 * under concurrency cannot be reasoned about from the code alone. §2 forbids a
 * mocked database for the same reason.
 *
 * Shared by `sending.test.ts` and `campaigns.test.ts`: two fakes that drifted
 * apart would let a change break one path while the other kept passing.
 */
export type FakeGmail = GmailClient & { sent: { raw: string }[] };

/** Records every send and answers like Gmail would. */
export function fakeGmail(): FakeGmail {
  const sent: { raw: string }[] = [];
  return {
    sent,
    async send(request) {
      sent.push({ raw: request.raw });
      const n = sent.length;
      return { messageId: `provider-msg-${n}`, threadId: `provider-thread-${n}` };
    },
  };
}

/**
 * Decodes every base64 body part of a multipart message and joins them.
 *
 * The text and HTML parts are both base64-encoded, so a `toContain` against the
 * raw message can only ever see the headers — and would pass just as happily
 * against a message whose body was empty.
 */
export function decodeParts(raw: string): string {
  const boundary = /boundary="([^"]+)"/.exec(raw)?.[1];
  if (!boundary) return raw;

  return raw
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => {
      const blank = part.indexOf("\r\n\r\n");
      if (blank === -1) return "";
      return Buffer.from(part.slice(blank + 4).replace(/\s+/g, ""), "base64").toString(
        "utf8",
      );
    })
    .join("\n");
}
