import { expect, test } from "@playwright/test";

/**
 * Phase 2's surfaces, checked from the outside.
 *
 * Signed-out only: CI has no OAuth client, so there is no way to reach an
 * authenticated session here. That still leaves the property most worth
 * asserting — the ingestion pages are behind the session, and an unauthenticated
 * visitor is sent to sign in rather than shown an empty console.
 *
 * The full authenticated behaviour is covered by
 * `tests/integration/lead-import.test.ts`, which exercises the same code paths
 * against a real database.
 */
test.describe("phase 2 lead ingestion", () => {
  for (const path of ["/leads", "/leads/import", "/leads/new"]) {
    test(`${path} redirects to sign-in when signed out`, async ({ page }) => {
      await page.goto(path);
      await expect(page).toHaveURL(/\/login$/);
    });
  }

  test("the error report refuses an unauthenticated download", async ({ request }) => {
    const response = await request.get(
      "/api/imports/00000000-0000-7000-8000-000000000000/errors",
    );
    expect(response.status()).toBe(401);
  });

  test("the error report rejects a malformed id", async ({ request }) => {
    const response = await request.get("/api/imports/not-a-uuid/errors");
    // 401 before 400: identity is checked first, so an anonymous caller learns
    // nothing about which ids are well-formed.
    expect([400, 401]).toContain(response.status());
  });
});
