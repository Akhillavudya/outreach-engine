/**
 * Seeds the three AI prompts into an **existing** workspace.
 *
 * `scripts/seed-dev.ts` also seeds these, but it is keyed to the `dev`
 * workspace and creates that workspace, an owner and tags if they are missing.
 * Run against production it would quietly create a *second* workspace and seed
 * the prompts into that one, leaving the real workspace exactly as broken as
 * before. This script creates nothing but prompt rows, and refuses to guess
 * which workspace it is talking about when there is more than one.
 *
 * The prompts are not optional infrastructure. `personalise.ts`, `classify.ts`
 * and the meeting brief each load the active version from `aiPrompts` and none
 * of them has a fallback (§6: "never inline a prompt string in code"), so a
 * production database without these rows fails as:
 *
 *   PromptError: No active version of the “reply.classify” prompt.
 *
 * — which surfaces as replies sitting unclassified in `/inbox` for ever and
 * `reply.classify` retrying until it dead-letters.
 *
 * Idempotent (§0 rule 7): `onConflictDoNothing` against
 * `(workspaceId, name, version)` so a re-run never overwrites a v1 the operator
 * has edited, and never demotes a v2 they promoted in the playground.
 *
 *   npm run db:seed-prompts                      # local
 *   npm run db:seed-prompts:prod                 # production
 *   SEED_WORKSPACE_SLUG=acme npm run db:seed-prompts
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { and, eq } from "drizzle-orm";

import { db } from "../src/server/db";
import { aiPrompts, workspaces } from "../src/server/db/schema";
import {
  BRIEF_SYSTEM_PROMPT,
  BRIEF_USER_TEMPLATE,
  BRIEF_VARIABLES,
  CLASSIFY_SYSTEM_PROMPT,
  CLASSIFY_USER_TEMPLATE,
  CLASSIFY_VARIABLES,
  INSTAGRAM_DM_SYSTEM_PROMPT,
  INSTAGRAM_DM_USER_TEMPLATE,
  INSTAGRAM_DM_VARIABLES,
  OUTREACH_SYSTEM_PROMPT,
  OUTREACH_USER_TEMPLATE,
  OUTREACH_VARIABLES,
} from "./seed-prompt";

const SLUG = process.env.SEED_WORKSPACE_SLUG?.trim();

async function main(): Promise<void> {
  const all = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces);

  if (all.length === 0) {
    throw new Error(
      "No workspaces exist. Sign in once to create one before seeding prompts.",
    );
  }

  let workspace = all[0]!;
  if (SLUG) {
    const match = all.find((w) => w.slug === SLUG);
    if (!match) {
      throw new Error(
        `No workspace with slug “${SLUG}”. Found: ${all.map((w) => w.slug).join(", ")}`,
      );
    }
    workspace = match;
  } else if (all.length > 1) {
    // Picking one at random would seed the wrong workspace and look successful.
    throw new Error(
      `${all.length} workspaces exist — name the one to seed with ` +
        `SEED_WORKSPACE_SLUG. Found: ${all.map((w) => `${w.slug} (${w.name})`).join(", ")}`,
    );
  }

  const rows = [
    {
      workspaceId: workspace.id,
      name: "outreach.first_touch",
      version: 1,
      systemPrompt: OUTREACH_SYSTEM_PROMPT,
      userTemplate: OUTREACH_USER_TEMPLATE,
      variables: OUTREACH_VARIABLES,
      active: true,
    },
    {
      workspaceId: workspace.id,
      name: "reply.classify",
      version: 1,
      systemPrompt: CLASSIFY_SYSTEM_PROMPT,
      userTemplate: CLASSIFY_USER_TEMPLATE,
      variables: CLASSIFY_VARIABLES,
      active: true,
    },
    {
      workspaceId: workspace.id,
      name: "meeting.brief",
      version: 1,
      systemPrompt: BRIEF_SYSTEM_PROMPT,
      userTemplate: BRIEF_USER_TEMPLATE,
      variables: BRIEF_VARIABLES,
      active: true,
    },
    {
      workspaceId: workspace.id,
      name: "instagram.dm",
      version: 1,
      systemPrompt: INSTAGRAM_DM_SYSTEM_PROMPT,
      userTemplate: INSTAGRAM_DM_USER_TEMPLATE,
      variables: INSTAGRAM_DM_VARIABLES,
      active: true,
    },
  ];

  const inserted = await db
    .insert(aiPrompts)
    .values(rows)
    .onConflictDoNothing()
    .returning({ name: aiPrompts.name });

  const lines = [
    `seed-prompts: workspace ${workspace.name} (${workspace.slug})`,
    `seed-prompts: ${inserted.length} of ${rows.length} prompts created`,
  ];

  // The insert says what was *added*; this says what the runtime will actually
  // find, which is the question that matters and is not the same thing when a
  // row already existed with `active` false.
  for (const row of rows) {
    const active = await db
      .select({ version: aiPrompts.version })
      .from(aiPrompts)
      .where(
        and(
          eq(aiPrompts.workspaceId, workspace.id),
          eq(aiPrompts.name, row.name),
          eq(aiPrompts.active, true),
        ),
      )
      .limit(1);

    lines.push(
      active[0]
        ? `seed-prompts:   ${row.name} — active v${active[0].version}`
        : `seed-prompts:   ${row.name} — NO ACTIVE VERSION, promote one in the playground`,
    );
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
    console.error("seed-prompts failed:", error);
    process.exitCode = 1;
  });
