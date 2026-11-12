import { expect, test } from "@playwright/test";

/**
 * Sign-in surface.
 *
 * Written to pass in both environments: locally the OAuth client is
 * configured and the button renders, in CI it is not and the page explains
 * what is missing. Asserting one or the other — rather than skipping in CI —
 * keeps the "not configured" path covered, since that is the state a new
 * clone starts in.
 */
test.describe("phase 1 authentication", () => {
  test("login page offers Google, or says why it cannot", async ({ page }) => {
    await page.goto("/login");

    await expect(page.getByRole("heading", { level: 1 })).toHaveText("OutreachEngine");
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);

    const button = page.getByRole("button", { name: /continue with google/i });
    const notice = page.getByText(/google sign-in is not configured/i);

    await expect(button.or(notice).first()).toBeVisible();
  });

  test("auth provider metadata is served", async ({ request }) => {
    const response = await request.get("/api/auth/providers");
    expect(response.ok()).toBe(true);

    const body: Record<string, { callbackUrl?: string }> = await response.json();
    const google = body["google"];

    // Absent without credentials; present and pointing at the registered
    // redirect URI with them. A mismatch here is the single most common cause
    // of a failing Google sign-in.
    if (google) {
      expect(google.callbackUrl).toMatch(/\/api\/auth\/callback\/google$/);
    } else {
      expect(Object.keys(body)).toHaveLength(0);
    }
  });

  test("visiting the console signed out does not leak workspace data", async ({
    page,
  }) => {
    await page.goto("/");

    // The Today page is console-only: a signed-out visitor is sent to sign in.
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole("heading", { name: "Today" })).toHaveCount(0);
  });
});
