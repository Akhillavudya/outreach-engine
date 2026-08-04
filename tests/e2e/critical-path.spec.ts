import { createHmac } from "node:crypto";

import { CALCOM_E2E_SECRET, expect, test } from "./fixtures/critical-path";

/**
 * The critical path — `PLAN.md` §2: "import lead → enrol → send → reply →
 * meeting", and §8 Phase 10: "Playwright e2e covering the critical path".
 *
 * One test, in order, sharing state, which is normally a bad idea and is the
 * point here. Every other suite in this repository proves one thing in
 * isolation; nothing until now has proved that the pieces are wired to each
 * other. A lead imported through the wizard, enrolled from the grid, sent by
 * the real send path and replied to through the real sync path is the only
 * assertion that catches a mapping the campaign builder cannot read or a
 * `providerThreadId` the inbox cannot match.
 *
 * **What is real and what is not.** The browser drives the actual application
 * against a production build. The database is the real one. The two external
 * services — Gmail and Cal.com — are faked, exactly as the integration suite
 * fakes them, because neither can be called from a test.
 *
 * **Why the worker's jobs run in a child process.** The e2e run starts an app,
 * not a worker. `fixtures/job-runner.ts` runs the same handlers the worker
 * would; see the note in that file for why it is a separate process.
 */

const CSV = [
  "first_name,last_name,email,company,title",
  "Nadia,Iqbal,nadia.iqbal@prospect.invalid,Northwind Tools,Head of Operations",
].join("\n");

const LEAD_NAME = "Nadia Iqbal";
const LEAD_EMAIL = "nadia.iqbal@prospect.invalid";

/** Long: the walk is a dozen page loads plus five child processes. */
test.describe.configure({ mode: "serial", timeout: 180_000 });

test("import → enrol → send → reply → meeting", async ({ page, ws }) => {
  /* ---------------------------------------------------------------- import */

  await page.goto("/leads/import");

  await page.getByLabel("CSV file").setInputFiles({
    name: "critical-path.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(CSV, "utf8"),
  });
  await page.getByRole("button", { name: "Read file" }).click();

  await expect(page.getByText("critical-path.csv")).toBeVisible();

  // MX verification off: `prospect.invalid` has no MX record by definition
  // (RFC 2606), so leaving it on would correctly reject the only row.
  await page.getByLabel("Check that addresses can receive mail").uncheck();
  await page.getByRole("button", { name: "Check the file" }).click();

  // The wizard's own summary, which is what the operator decides on.
  await expect(page.getByRole("button", { name: "Import 1 lead" })).toBeVisible();
  await page.getByRole("button", { name: "Import 1 lead" }).click();

  // The run happens after the response, so the progress page polls.
  await expect(page.getByText("Finished")).toBeVisible({ timeout: 30_000 });

  await page.goto("/leads");
  await expect(page.getByText(LEAD_NAME)).toBeVisible();

  /* -------------------------------------------------------------- campaign */

  await page.goto("/campaigns/new");
  await page.getByLabel("Name").fill("Critical path");
  // "Sends from" is pre-selected: the fixture connected exactly one mailbox.
  await page.getByRole("button", { name: "Create campaign" }).click();

  await expect(page.getByRole("heading", { name: "Sequence" })).toBeVisible();
  const campaignUrl = page.url();

  // A new campaign arrives with a four-step skeleton rather than an empty page,
  // so this fills the first step in rather than adding one.
  const step1 = page.getByRole("listitem").filter({ hasText: "Step 1" });
  await step1.getByLabel("Subject").fill("Quick question about {{company}}");
  await step1
    .getByLabel("Body")
    .fill("Hi {{firstName}} — a short note about {{company}}.");
  await step1.getByRole("button", { name: "Save step" }).click();
  await expect(step1.getByText("Saved.")).toBeVisible();

  // The other three are still the skeleton, and a campaign cannot be activated
  // while any step is — deliberately, so nobody receives "TODO: subject".
  // Removing them leaves a one-step campaign, which is all this walk needs.
  for (const index of [4, 3, 2]) {
    const step = page.getByRole("listitem").filter({ hasText: `Step ${index}` });
    await step.getByRole("button", { name: "Remove" }).click();
    await step.getByRole("button", { name: "Confirm remove" }).click();
    await expect(step).toHaveCount(0);
  }

  // A new campaign holds every step for approval, which is the safe default and
  // the wrong one for this test: a held step is a draft, not a send. Turning it
  // off through the same toggle the operator would use.
  await page.getByRole("checkbox", { name: "Hold every step for approval" }).click();
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();

  // Only an active campaign sends, which is the point of the button. The alert
  // is checked first because activation is refused silently otherwise, and
  // "nothing sent" three steps later is a much worse way to learn that.
  await expect(page.getByText("Not ready to activate")).toHaveCount(0);
  await page.getByRole("button", { name: "active", exact: true }).click();
  // The action is in flight; every status button is disabled while it is.
  await expect(page.getByRole("button", { name: "draft", exact: true })).toBeEnabled();

  // Reloaded rather than trusting the button's disabled state: it is also
  // disabled while the action is in flight, so the assertion would pass on a
  // request that then failed.
  await page.reload();
  await expect(page.getByRole("button", { name: "active", exact: true })).toBeDisabled();

  /* ------------------------------------------------------------------ enrol */

  await page.goto("/leads");
  await page.getByRole("checkbox", { name: `Select ${LEAD_NAME}` }).check();

  await page.getByRole("button", { name: "Enrol" }).click();
  await page.getByRole("menuitem", { name: /Critical path/ }).click();

  // A successful bulk action clears the selection, which unmounts the bar.
  await expect(
    page.getByRole("region", { name: "Actions for the selected leads" }),
  ).toBeHidden();

  // Asserted here rather than inferred from the send: an enrolment that silently
  // did not happen and a send path that is broken look identical one step later.
  await page.goto(campaignUrl);
  await expect(page.getByText("Nobody is enrolled yet.")).toHaveCount(0);
  await expect(page.getByText(LEAD_NAME)).toBeVisible();

  /* ------------------------------------------------------------------- send */

  const sent = await ws.jobs<{
    dispatched: number;
    gmailCalls: number;
    sentMessageId: string | null;
    threadId: string | null;
  }>("send");

  expect(sent).toMatchObject({ dispatched: 1, gmailCalls: 1 });
  expect(sent.sentMessageId).not.toBeNull();
  expect(sent.threadId).not.toBeNull();

  // The operator's view of the same fact: the lead's own timeline. Clicking the
  // row opens the drawer, which is how the operator gets there.
  await page.goto("/leads");
  // `j` then Enter — the keyboard path the grid is built around, and the one the
  // console spec uses. The single imported lead is the only row.
  await page.locator("body").click();
  await page.keyboard.press("j");
  await page.keyboard.press("Enter");

  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText(/Email sent from/i)).toBeVisible();

  /* ------------------------------------------------------------------ reply */

  const replied = await ws.jobs<{ repliesStored: number; skipped: string | null }>(
    "reply",
    LEAD_EMAIL,
  );

  // `skipped` non-null would mean the mailbox has no read scope — the failure
  // D38 describes, where sending works forever and nothing is ever read back.
  expect(replied.skipped).toBeNull();
  expect(replied.repliesStored).toBe(1);

  await page.goto("/inbox");
  // `reply.classify` has not run — the runner deliberately does not call an LLM
  // — and an unclassified reply is filed under "needs a read" rather than in the
  // default tab. That is the intended behaviour, not a workaround.
  await page.getByRole("tab", { name: /Needs a read/ }).click();
  await expect(page.getByText(LEAD_EMAIL)).toBeVisible();
  await expect(page.getByText(/can we talk on Thursday/)).toBeVisible();

  /* ---------------------------------------------------------------- meeting */

  const uid = `e2e-booking-${ws.workspaceId}`;
  const body = bookingBody(uid, LEAD_EMAIL);
  const signature = createHmac("sha256", CALCOM_E2E_SECRET)
    .update(body, "utf8")
    .digest("hex");

  const response = await page.request.post(`/api/webhooks/calcom/${ws.calcomToken}`, {
    headers: {
      "content-type": "application/json",
      "x-cal-signature-256": signature,
    },
    data: body,
  });
  // The body is in the message because every failure mode here answers with a
  // different sentence and the status code alone does not say which.
  const receipt = await response.text();
  expect(response.status(), receipt).toBe(200);
  expect(JSON.parse(receipt)).toEqual({ status: "accepted" });

  // The route only records the delivery; the job turns it into a meeting.
  const applied = await ws.jobs<{ pending: number; applied: number }>("webhooks");
  expect(applied.applied).toBe(1);

  await page.goto("/meetings");
  await expect(page.getByText(LEAD_NAME)).toBeVisible();
  await expect(page.getByText("Discovery call")).toBeVisible();
});

/** A Cal.com `BOOKING_CREATED` for `email`, matched by attendee address. */
function bookingBody(uid: string, email: string): string {
  const start = new Date(Date.now() + 2 * 86_400_000);
  const end = new Date(start.getTime() + 30 * 60_000);

  return JSON.stringify({
    triggerEvent: "BOOKING_CREATED",
    createdAt: new Date().toISOString(),
    payload: {
      uid,
      title: "Discovery call",
      startTime: start.toISOString(),
      endTime: end.toISOString(),
      attendees: [{ email, name: LEAD_NAME }],
    },
  });
}
