import { expect, test } from "@playwright/test";

test.describe("phase 0 shell", () => {
  test("sign-in page renders dark by default with one h1", async ({ page }) => {
    await page.goto("/login");

    await expect(page.getByRole("heading", { level: 1 })).toHaveText("OutreachEngine");
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    // Dark mode is the product default, not a preference (Section 7).
    await expect(page.locator("html")).toHaveClass(/dark/);
  });

  test("health endpoint reports component status", async ({ request }) => {
    const response = await request.get("/api/health");
    const body = await response.json();

    expect(["ok", "degraded", "error"]).toContain(body.status);
    expect(body.components).toHaveProperty("database");
    expect(body.components).toHaveProperty("queue");
    expect(body.components).toHaveProperty("mailboxes");
    expect(response.headers()["cache-control"]).toContain("no-store");
  });

  test("page does not scroll horizontally at 320px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto("/");

    const overflows = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflows).toBe(false);
  });
});
