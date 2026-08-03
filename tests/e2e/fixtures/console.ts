import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import postgres from "postgres";

import { uuidv7 } from "../../../src/lib/uuid";

/**
 * An authenticated console, for the Phase 3 specs.
 *
 * **Why the session is written straight into the database.** Auth.js is
 * configured with Google as the only provider and `strategy: "database"`, so
 * there is no password to post and no way to complete a real sign-in without
 * Google. But a database session *is* the real thing: the session row and the
 * cookie that names it are exactly what the app checks on every request. This
 * skips the identity provider, not the authentication.
 *
 * The alternative — leaving the console untested, as the earlier specs did —
 * is what allowed a crash in every dropdown menu in the application to pass
 * lint, typecheck, build and 198 unit tests. Phase 3's Definition of Done
 * includes "full keyboard navigation works", and none of that is reachable
 * without a session.
 *
 * Each test gets its own workspace, so specs cannot see each other's leads and
 * can run in parallel. Everything is removed afterwards.
 */

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://outreach:outreach@localhost:5433/outreach";

export interface Workspace {
  workspaceId: string;
  userId: string;
}

/** Names for the leads each workspace is seeded with, in insertion order. */
export const SEEDED_LEADS = [
  { first: "Priya", last: "Sharma", title: "Head of Operations", stage: "new" },
  { first: "Arjun", last: "Rao", title: "Founder", stage: "researching" },
  { first: "Meera", last: "Verma", title: "Marketing Director", stage: "contacted" },
  { first: "Rohan", last: "Patel", title: "VP Engineering", stage: "replied" },
  { first: "Sana", last: "Desai", title: "Analyst", stage: "positive" },
] as const;

export const test = base.extend<{ workspace: Workspace }>({
  workspace: async ({ context }, use, testInfo) => {
    const sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 10 });
    // Unique per test so parallel workers cannot collide on the slug or on the
    // per-workspace unique index over lead email.
    const key = `e2e-${testInfo.testId}-${Date.now()}`;

    // Ids come from the application's own generator: `PLAN.md` §4 specifies
    // uuid v7 and Postgres 16 has no `uuidv7()`, so the column has no database
    // default and an insert that omits it fails on the not-null constraint.
    const workspaceId = uuidv7();
    const userId = uuidv7();
    const companyId = uuidv7();
    const tagId = uuidv7();

    try {
      await sql`
        insert into workspaces (id, name, slug, timezone)
        values (${workspaceId}, ${`E2E ${key}`}, ${key}, 'UTC')
      `;

      await sql`
        insert into users (id, workspace_id, email, name, role)
        values (${userId}, ${workspaceId}, ${`${key}@example.test`}, 'E2E Operator', 'owner')
      `;

      await sql`
        insert into companies (id, workspace_id, name, domain)
        values (${companyId}, ${workspaceId}, 'Acme Robotics', ${`${key}.test`})
      `;

      await sql`
        insert into tags (id, workspace_id, name, color)
        values (${tagId}, ${workspaceId}, 'priority', '#d97757')
      `;

      for (const [index, lead] of SEEDED_LEADS.entries()) {
        const leadId = uuidv7();
        await sql`
          insert into leads (
            id, workspace_id, company_id, first_name, last_name, title, email,
            stage, source, consent_basis, score
          )
          values (
            ${leadId}, ${workspaceId}, ${companyId}, ${lead.first}, ${lead.last},
            ${lead.title}, ${`${lead.first.toLowerCase()}.${index}@${key}.test`},
            ${lead.stage}, 'csv', 'legitimate_interest', ${index * 10}
          )
        `;

        await sql`
          insert into activities (id, workspace_id, lead_id, actor, type, summary)
          values (${uuidv7()}, ${workspaceId}, ${leadId}, 'system', 'lead_created', 'Lead added from csv')
        `;
        // Only the first lead is tagged, so a tag filter is provably selective.
        if (index === 0) {
          await sql`
            insert into lead_tags (id, workspace_id, lead_id, tag_id)
            values (${uuidv7()}, ${workspaceId}, ${leadId}, ${tagId})
          `;
        }
      }

      const token = `e2e-session-${key}`;
      await sql`
        insert into sessions (session_token, user_id, expires)
        values (${token}, ${userId}, ${new Date(Date.now() + 3_600_000)})
      `;

      await addSessionCookie(context, token);
      await use({ workspaceId, userId });

      // Cascades through users, leads, companies, tags and sessions.
      await sql`delete from workspaces where id = ${workspaceId}`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  },
});

/**
 * Auth.js names the cookie `__Secure-authjs.session-token` over HTTPS and
 * `authjs.session-token` otherwise. The suite runs against http://127.0.0.1,
 * so it is the plain name — derived from the base URL rather than hardcoded so
 * this keeps working if the suite is ever pointed at a deployed origin.
 */
async function addSessionCookie(context: BrowserContext, token: string): Promise<void> {
  const baseURL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";
  const url = new URL(baseURL);
  const secure = url.protocol === "https:";

  await context.addCookies([
    {
      name: secure ? "__Secure-authjs.session-token" : "authjs.session-token",
      value: token,
      domain: url.hostname,
      path: "/",
      httpOnly: true,
      secure,
      sameSite: "Lax",
    },
  ]);
}

/**
 * Fails the test if the route rendered Next's error boundary.
 *
 * A thrown render error does not fail a Playwright test on its own — the page
 * still loads, still returns 200, and `page.goto` resolves. It replaces the
 * application with "This page couldn't load", which is exactly what a missing
 * `Menu.Group` did to every menu in the console. Asserting its absence is what
 * makes these specs catch that class of bug rather than walking past it.
 */
export async function expectNoCrash(page: Page): Promise<void> {
  await expect(page.getByText("This page couldn't load")).toHaveCount(0);
}

export { expect };
