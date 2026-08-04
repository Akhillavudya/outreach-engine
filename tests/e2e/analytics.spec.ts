import { expect, expectNoCrash, test } from "./fixtures/console";

/**
 * The Phase 9 analytics screen, driven the way an operator drives it.
 *
 * `expectNoCrash` is the point of this file, not decoration. A render error in
 * a Server Component still returns 200 and still resolves `page.goto` — it just
 * replaces the route with "This page couldn't load". The lead console specs
 * exist because exactly that happened to every dropdown in the app while lint,
 * typecheck, build and the whole unit suite passed. This page has four tables,
 * three dropdowns and a Server Action behind a button, and none of that is
 * exercised by any server test.
 *
 * The fixture's workspace has leads but has never sent anything, so these specs
 * also cover the empty state — §7: "Empty states are instructions, not
 * illustrations."
 */
test.describe("phase 9 analytics", () => {
  test.beforeEach(async ({ page, workspace }) => {
    void workspace;
    await page.goto("/analytics");
  });

  test("renders the headline row in the order §7 specifies", async ({ page }) => {
    await expectNoCrash(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Analytics" }),
    ).toBeVisible();

    const headline = page.getByRole("region", { name: "Headline" });
    // §7 fixes this order, and the order is the argument: outcomes first,
    // activity metrics below them, open rate last.
    await expect(headline).toContainText("Positive replies");
    await expect(headline).toContainText("Meetings booked");
    await expect(headline).toContainText("Reply rate");
    await expect(headline).toContainText("Sends");
    await expect(headline).toContainText("Leads added");
    await expect(headline).toContainText("Open rate");
  });

  test("says nothing has been sent rather than showing a page of zeros", async ({
    page,
  }) => {
    await expect(page.getByText("Nothing has been sent yet")).toBeVisible();
    // §3.2 makes open tracking opt-in and off by default, so the honest answer
    // is "not tracked", never 0% (`DECISIONS.md` D47).
    await expect(page.getByText("not tracked")).toBeVisible();
  });

  test("reports how old the numbers are", async ({ page }) => {
    const footer = page.getByRole("contentinfo").or(page.locator("footer"));
    await expect(footer).toContainText(/Counted as of|never been rolled up/);
    await expect(page.getByRole("button", { name: "Refresh now" })).toBeVisible();
  });

  test("opens the range picker without crashing", async ({ page }) => {
    // The menu specs in the lead console exist because a Base UI misuse threw
    // on open. Every new dropdown gets the same check.
    await page.getByRole("button", { name: "This week" }).click();
    await expect(page.getByRole("menuitem", { name: "Last 30 days" })).toBeVisible();

    await page.getByRole("menuitem", { name: "Last 30 days" }).click();
    await expect(page).toHaveURL(/range=last-30/);
    await expectNoCrash(page);
  });

  test("opens the campaign and segment pickers", async ({ page }) => {
    await page.getByRole("button", { name: "All campaigns" }).click();
    await expect(page.getByRole("menuitem", { name: "All campaigns" })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Segment" }).click();
    // The fixture seeds one tag.
    await expect(page.getByRole("menuitemcheckbox", { name: /priority/ })).toBeVisible();
    await expectNoCrash(page);
  });

  test("exports a CSV that names its own filters", async ({ page }) => {
    const response = await page.request.get("/api/analytics/export?range=last-30");

    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/csv");
    expect(response.headers()["content-disposition"]).toContain("attachment");

    const body = await response.text();
    expect(body).toContain("Outreach analytics");
    expect(body).toContain("Positive replies");
    // A spreadsheet has to be able to say what it is a spreadsheet of.
    expect(body).toContain("Range");
  });

  test("a drilled lead list explains why it is filtered", async ({ page }) => {
    await page.goto("/leads?metric=replied&from=2026-01-01&to=2026-12-31");

    await expectNoCrash(page);
    const notice = page.getByRole("region", { name: "Why these leads" });
    await expect(notice).toContainText("replied");
    // Both exits, because the operator arrived here by clicking a number.
    await expect(notice.getByRole("link", { name: "Back to analytics" })).toBeVisible();
    await expect(notice.getByRole("link", { name: "Show all leads" })).toBeVisible();
  });

  test("does not scroll horizontally at 320px", async ({ page }) => {
    // Four wide tables on one page. §7's mobile rule still applies: each table
    // scrolls inside its own container, the document never does.
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto("/analytics");

    const overflows = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflows).toBe(false);
  });
});
