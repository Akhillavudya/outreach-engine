/**
 * Promotes the prompt text in `scripts/seed-prompt.ts` to a **new active
 * version** in an existing workspace.
 *
 * ## Why this exists separately from `seed-prompts.ts`
 *
 * `seed-prompts.ts` inserts with `onConflictDoNothing()` against
 * `(workspaceId, name, version)` and only ever writes **version 1**. That is
 * deliberate — the generations logged against v1 were produced by v1's exact
 * words, so a seed must never rewrite one. The consequence is that once v1
 * exists, re-running the seed reports "0 of 3 prompts created" and exits
 * successfully while changing nothing.
 *
 * So there was no path from "the prompt text in the repo changed" to "the
 * running system uses it" except pasting ~12KB into the playground by hand.
 * This is that path. It never edits a row; it appends the next version and
 * moves the `active` flag, which preserves the audit trail the immutability
 * rule is protecting.
 *
 * ## What it does
 *
 * For each prompt, compares the repo text against the **currently active**
 * version. If they already match, it does nothing and says so — safe to run
 * repeatedly. Otherwise it inserts `max(version) + 1` as active and clears the
 * flag on the previous one, in a transaction, so there is never a moment with
 * two active versions or none (the "exactly one version per name is active"
 * invariant on `aiPrompts`).
 *
 *   npm run db:promote-prompts           # local, dry run unless --write
 *   npm run db:promote-prompts -- --write
 *   npm run db:promote-prompts:prod -- --write
 *   SEED_WORKSPACE_SLUG=acme npm run db:promote-prompts -- --write
 *
 * Prompts not exported by `seed-prompt.ts` are left alone — `instagram.dm`
 * belongs to a separate application and is not managed here.
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { and, desc, eq } from "drizzle-orm";

import { db } from "../src/server/db";
import { aiPrompts, workspaces } from "../src/server/db/schema";
import {
  BRIEF_SYSTEM_PROMPT,
  BRIEF_USER_TEMPLATE,
  BRIEF_VARIABLES,
  CLASSIFY_SYSTEM_PROMPT,
  CLASSIFY_USER_TEMPLATE,
  CLASSIFY_VARIABLES,
  OUTREACH_SYSTEM_PROMPT,
  OUTREACH_USER_TEMPLATE,
  OUTREACH_VARIABLES,
} from "./seed-prompt";

const SLUG = process.env.SEED_WORKSPACE_SLUG?.trim();
const WRITE = process.argv.includes("--write");

const MANAGED = [
  {
    name: "outreach.first_touch",
    systemPrompt: OUTREACH_SYSTEM_PROMPT,
    userTemplate: OUTREACH_USER_TEMPLATE,
    variables: OUTREACH_VARIABLES,
  },
  {
    name: "reply.classify",
    systemPrompt: CLASSIFY_SYSTEM_PROMPT,
    userTemplate: CLASSIFY_USER_TEMPLATE,
    variables: CLASSIFY_VARIABLES,
  },
  {
    name: "meeting.brief",
    systemPrompt: BRIEF_SYSTEM_PROMPT,
    userTemplate: BRIEF_USER_TEMPLATE,
    variables: BRIEF_VARIABLES,
  },
] as const;

async function resolveWorkspace() {
  const all = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces);

  if (all.length === 0) {
    throw new Error(
      "No workspaces exist. Sign in once to create one before promoting prompts.",
    );
  }
  if (SLUG) {
    const match = all.find((w) => w.slug === SLUG);
    if (!match) {
      throw new Error(
        `No workspace with slug “${SLUG}”. Found: ${all.map((w) => w.slug).join(", ")}`,
      );
    }
    return match;
  }
  if (all.length > 1) {
    // Promoting into the wrong workspace would look successful and change
    // nothing the runtime reads.
    throw new Error(
      `${all.length} workspaces exist — name the one to promote with ` +
        `SEED_WORKSPACE_SLUG. Found: ${all.map((w) => `${w.slug} (${w.name})`).join(", ")}`,
    );
  }
  return all[0]!;
}

async function main(): Promise<void> {
  const workspace = await resolveWorkspace();
  const lines = [
    `promote-prompts: workspace ${workspace.name} (${workspace.slug})`,
    `promote-prompts: mode ${WRITE ? "WRITE" : "dry run — pass --write to apply"}`,
  ];

  for (const prompt of MANAGED) {
    const [active] = await db
      .select({
        id: aiPrompts.id,
        version: aiPrompts.version,
        systemPrompt: aiPrompts.systemPrompt,
        userTemplate: aiPrompts.userTemplate,
      })
      .from(aiPrompts)
      .where(
        and(
          eq(aiPrompts.workspaceId, workspace.id),
          eq(aiPrompts.name, prompt.name),
          eq(aiPrompts.active, true),
        ),
      )
      .limit(1);

    if (
      active &&
      active.systemPrompt === prompt.systemPrompt &&
      active.userTemplate === prompt.userTemplate
    ) {
      lines.push(`promote-prompts:   ${prompt.name} — v${active.version} already matches the repo, nothing to do`);
      continue;
    }

    const [highest] = await db
      .select({ version: aiPrompts.version })
      .from(aiPrompts)
      .where(
        and(
          eq(aiPrompts.workspaceId, workspace.id),
          eq(aiPrompts.name, prompt.name),
        ),
      )
      .orderBy(desc(aiPrompts.version))
      .limit(1);

    const next = (highest?.version ?? 0) + 1;
    const from = active ? `v${active.version}` : "nothing active";

    if (!WRITE) {
      lines.push(
        `promote-prompts:   ${prompt.name} — WOULD create v${next} (from ${from}), ` +
          `${active?.systemPrompt.length ?? 0} -> ${prompt.systemPrompt.length} chars`,
      );
      continue;
    }

    await db.transaction(async (tx) => {
      // Clear first: the invariant is "exactly one active version per name",
      // and inserting the new one first would briefly break it.
      if (active) {
        await tx
          .update(aiPrompts)
          .set({ active: false })
          .where(eq(aiPrompts.id, active.id));
      }
      await tx.insert(aiPrompts).values({
        workspaceId: workspace.id,
        name: prompt.name,
        version: next,
        systemPrompt: prompt.systemPrompt,
        userTemplate: prompt.userTemplate,
        variables: prompt.variables,
        active: true,
      });
    });

    lines.push(`promote-prompts:   ${prompt.name} — v${next} is now active (was ${from})`);
  }

  console.log(lines.join("\n"));
}

// Not top-level `await`: tsx transforms these scripts to CJS, which rejects it.
main()
  .then(async () => {
    const { sql: connection } = await import("../src/server/db");
    await connection.end({ timeout: 5 });
  })
  .catch((error: unknown) => {
    console.error("promote-prompts failed:", error);
    process.exitCode = 1;
  });
