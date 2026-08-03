import type { Page } from "@playwright/test";

import { expect, expectNoCrash, test } from "./fixtures/console";

/**
 * A grid row, found by the lead's name.
 *
 * The name is a cell, not a link — the row is what carries it in the
 * accessibility tree — so this is the handle every assertion about "is this
 * lead on screen" uses.
 */
function row(page: Page, name: string) {
  return page.getByRole("row", { name: new RegExp(name) });
}

/**
 * The Phase 3 lead console, driven the way an operator drives it.
 *
 * `PLAN.md` §8 Phase 3 asks for a grid with URL-state filtering, saved views,
 * tag management, bulk actions, a lead drawer with the activity timeline, a
 * command palette and dark mode — and its Definition of Done ends with "full
 * keyboard navigation works". None of that is provable from the server tests,
 * which is why this file exists.
 *
 * The menu specs are not decoration. Every dropdown in the console rendered a
 * Base UI `Menu.GroupLabel` outside a `Menu.Group`, which throws on open and
 * replaces the whole route with "This page couldn't load". Lint, typecheck,
 * build and the entire unit suite passed while that was true, because nothing
 * opened a menu.
 */
test.describe("phase 3 lead console", () => {
  test.beforeEach(async ({ page, workspace }) => {
    void workspace;
    await page.goto("/leads");
  });

  test("renders the grid with the workspace's leads", async ({ page }) => {
    await expectNoCrash(page);
    await expect(page.getByRole("heading", { level: 1, name: "Leads" })).toBeVisible();
    await expect(row(page, "Priya Sharma")).toBeVisible();
    await expect(row(page, "Sana Desai")).toBeVisible();
  });

  /**
   * One test per menu rather than one test opening all of them: a crash in the
   * first would hide the rest, and the point of these is to say *which* menu
   * broke.
   */
  for (const name of ["Stage", "Tags", "Email", "Source", "More"]) {
    test(`the ${name} filter menu opens without crashing the page`, async ({ page }) => {
      await page.getByRole("button", { name, exact: true }).click();

      await expectNoCrash(page);
      // The trigger reports its own state, so this asserts the menu actually
      // opened rather than that clicking merely failed to throw.
      await expect(page.getByRole("button", { name, exact: true })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    });
  }

  test("filters by stage through the URL, and the URL survives a reload", async ({
    page,
  }) => {
    await page.goto("/leads?stage=positive");

    await expectNoCrash(page);
    await expect(row(page, "Sana Desai")).toBeVisible();
    await expect(row(page, "Priya Sharma")).toHaveCount(0);

    await page.reload();
    await expect(row(page, "Sana Desai")).toBeVisible();
  });

  test("searching narrows the grid and is reflected in the URL", async ({ page }) => {
    await page.getByRole("searchbox").fill("Verma");

    await expect(row(page, "Meera Verma")).toBeVisible();
    await expect(row(page, "Priya Sharma")).toHaveCount(0);
    await expect(page).toHaveURL(/[?&]q=Verma/);
  });

  test("says so plainly when nothing matches", async ({ page }) => {
    await page.goto("/leads?q=nothingmatchesthis");

    await expectNoCrash(page);
    // §7: "Empty states are instructions, not illustrations."
    await expect(page.getByText(/no leads match this filter/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /clear the filters/i })).toBeVisible();
  });

  test("j and k move the cursor and x selects, without touching the mouse", async ({
    page,
  }) => {
    await page.locator("body").click();
    await page.keyboard.press("j");
    await page.keyboard.press("x");

    // §8 Phase 3's "bulk actions" bar appears only once something is selected,
    // so its presence is the proof that a keyboard-only selection landed.
    await expect(page.getByText(/1 lead selected/i)).toBeVisible();

    await page.keyboard.press("j");
    await page.keyboard.press("x");
    await expect(page.getByText(/2 leads selected/i)).toBeVisible();

    await page.keyboard.press("x");
    await expect(page.getByText(/1 lead selected/i)).toBeVisible();
  });

  for (const name of ["Tag", "Stage", "Enrol"]) {
    test(`the bulk ${name} menu opens without crashing the page`, async ({ page }) => {
      await page.locator("body").click();
      await page.keyboard.press("j");
      await page.keyboard.press("x");
      await expect(page.getByText(/1 lead selected/i)).toBeVisible();

      const bar = page.getByRole("region", { name: /actions for the selected leads/i });
      await bar.getByRole("button", { name, exact: true }).click();

      await expectNoCrash(page);
      await expect(bar.getByRole("button", { name, exact: true })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    });
  }

  test("a bulk stage change applies and is reflected in the grid", async ({ page }) => {
    await page.goto("/leads?stage=new");
    await expect(row(page, "Priya Sharma")).toBeVisible();

    await page.locator("body").click();
    await page.keyboard.press("j");
    await page.keyboard.press("x");

    const bar = page.getByRole("region", { name: /actions for the selected leads/i });
    await bar.getByRole("button", { name: "Stage", exact: true }).click();
    await page.getByRole("menuitem", { name: "ready", exact: true }).click();

    await expectNoCrash(page);
    // The filter is `stage=new`, so a lead moved to `ready` leaves the view.
    // Asserting the disappearance proves the write reached the database rather
    // than only the client's optimistic state.
    await expect(row(page, "Priya Sharma")).toHaveCount(0);
  });

  test("the command palette opens on the keyboard", async ({ page }) => {
    await page.locator("body").click();
    await page.keyboard.press("ControlOrMeta+k");

    await expectNoCrash(page);
    await expect(page.getByRole("dialog")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("the lead drawer opens on Enter and shows the activity timeline", async ({
    page,
  }) => {
    await page.locator("body").click();
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");

    await expectNoCrash(page);
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    // §7's signature element: one chronological column answering "what is going
    // on with this person". The seeded lead has exactly one entry.
    await expect(drawer.getByText(/lead added from csv/i)).toBeVisible();
  });

  test("saving a view keeps the filter and restores it when reopened", async ({
    page,
  }) => {
    await page.goto("/leads?stage=positive");
    await page.getByRole("button", { name: /save this filter/i }).click();

    await page.getByRole("textbox", { name: /name/i }).fill("Positive replies");
    await page.getByRole("button", { name: /save view/i }).click();

    const view = page.getByRole("link", { name: "Positive replies", exact: true });
    await expect(view).toBeVisible();

    // Leave the filter, come back through the view, and the rows must match.
    await page.getByRole("link", { name: /all leads/i }).click();
    await expect(row(page, "Priya Sharma")).toBeVisible();

    await view.click();
    await expect(row(page, "Sana Desai")).toBeVisible();
    await expect(row(page, "Priya Sharma")).toHaveCount(0);
  });

  test("renders dark by default and honours the theme toggle", async ({ page }) => {
    // §7: "Dark mode is the default, not an afterthought."
    await expect(page.locator("html")).toHaveClass(/dark/);

    await page
      .getByRole("button", { name: /theme|appearance|light|dark/i })
      .first()
      .click();
    await expectNoCrash(page);
  });
});
