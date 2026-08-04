// The test process needs the environment too, not only the app it drives: the
// spec signs a Cal.com webhook with the same secret the receiver verifies
// against. Next loads `.env.local` for the server; nothing loads it here.
import "../../../scripts/load-env";

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { test as base, type BrowserContext } from "@playwright/test";
import postgres from "postgres";

import { uuidv7 } from "../../../src/lib/uuid";

/**
 * The fixture for `critical-path.spec.ts`.
 *
 * Separate from `console.ts` because it seeds the opposite thing: that fixture
 * hands the console five ready-made leads to look at, and this one hands it an
 * empty workspace, because the first step of the critical path is importing a
 * lead and a workspace that already had one would prove nothing.
 *
 * What it does provide is everything the operator would have set up before
 * their first campaign and which no test should re-walk: a workspace with a
 * postal address (§3.2 refuses to send without one), a session, and a connected
 * mailbox with both Gmail scopes.
 */

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://outreach:outreach@localhost:5433/outreach";

const execFileAsync = promisify(execFile);

/**
 * The secret the Cal.com receiver verifies against during the e2e run.
 *
 * Falls back to a fixed value rather than requiring one to be configured: the
 * receiver answers 503 without a secret — deliberately, because an unsigned
 * booking is one anyone on the internet could write into the workspace — so
 * without this the meeting step could only ever run on a machine that happened
 * to have Cal.com set up. `playwright.config.ts` passes the same value to the
 * server it starts, which is what makes the signature verify.
 *
 * A real secret in the environment wins, so this never overrides one.
 */
export const CALCOM_E2E_SECRET =
  process.env.CALCOM_WEBHOOK_SECRET || "e2e-cal-com-signing-secret";

export interface CriticalPathWorkspace {
  workspaceId: string;
  userId: string;
  mailboxEmail: string;
  /** The token in the Cal.com webhook URL, as `/settings` would show it. */
  calcomToken: string;
  /** Runs one of `job-runner.ts`'s commands and returns its JSON. */
  jobs: <T>(command: string, ...args: string[]) => Promise<T>;
}

/**
 * Runs a `job-runner.ts` command in a child process.
 *
 * `--conditions=react-server` is not optional: without it `server-only`
 * resolves to the module that throws. It is the same invocation as
 * `npm run worker`.
 */
async function runJob<T>(command: string, args: string[]): Promise<T> {
  // `process.execPath` and tsx's own entry rather than `npx tsx`: Node refuses
  // to spawn a `.cmd` without a shell since 20.12 (`EINVAL`), and going through
  // a shell on Windows would put the arguments back through cmd.exe quoting.
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      "node_modules/tsx/dist/cli.mjs",
      "--conditions=react-server",
      "tests/e2e/fixtures/job-runner.ts",
      command,
      ...args,
    ],
    { cwd: process.cwd(), timeout: 60_000, windowsHide: true },
  );

  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line) as T;
  } catch {
    throw new Error(
      `job-runner ${command} printed no JSON.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
}

export const test = base.extend<{ ws: CriticalPathWorkspace }>({
  ws: async ({ context }, use, testInfo) => {
    const sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 10 });
    const key = `e2e-cp-${testInfo.testId}-${Date.now()}`;

    const workspaceId = uuidv7();
    const userId = uuidv7();

    try {
      await sql`
        insert into workspaces (id, name, slug, timezone, postal_address, sending_paused)
        values (${workspaceId}, ${`E2E ${key}`}, ${key}, 'UTC',
                'Acme Ltd, 12 Example Street, London EC1A 1AA', false)
      `;

      await sql`
        insert into users (id, workspace_id, email, name, role)
        values (${userId}, ${workspaceId}, ${`${key}@example.test`}, 'E2E Operator', 'owner')
      `;

      const token = `e2e-session-${key}`;
      await sql`
        insert into sessions (session_token, user_id, expires)
        values (${token}, ${userId}, ${new Date(Date.now() + 3_600_000)})
      `;
      await addSessionCookie(context, token);

      // pg-boss's schema and queues, so the Cal.com route can enqueue. On a
      // database a worker has already run against this is a no-op.
      await runJob("queues", []);

      // The mailbox is created by the runner rather than by SQL: its tokens are
      // encrypted with `ENCRYPTION_KEY` by the application's own code, and a
      // fixture that wrote them any other way would be testing its own crypto.
      const mailbox = await runJob<{ mailboxEmail: string; calcomToken: string }>(
        "setup",
        [workspaceId, userId],
      );

      await use({
        workspaceId,
        userId,
        mailboxEmail: mailbox.mailboxEmail,
        calcomToken: mailbox.calcomToken,
        jobs: <T>(command: string, ...args: string[]) =>
          runJob<T>(command, [workspaceId, ...args]),
      });
    } finally {
      // In `finally`, not after `use`: a failing test throws out of `use`, and
      // cleanup written below it would be skipped exactly when it is needed —
      // leaving a workspace whose enrolments the *global* `enrollment.tick`
      // then walks on every later run.
      //
      // Cascades through users, leads, campaigns, messages and sessions.
      await sql`delete from workspaces where id = ${workspaceId}`;
      // `webhook_events` is provider-global rather than workspace-scoped, so it
      // does not cascade. The booking uid carries the workspace id for exactly
      // this reason — see the spec's `uid`.
      await sql`delete from webhook_events where external_id like ${`%${workspaceId}%`}`;
      await sql.end({ timeout: 5 });
    }
  },
});

/** Same cookie the console fixture sets — see the note there. */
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

export { expect } from "@playwright/test";
