/**
 * Development seed.
 *
 * Section 0 rule 5: this is the only file in the repo allowed to write data
 * that did not come from the operator. Even here it creates one workspace, one
 * user, and three tags — and **no leads**. The operator imports their own,
 * because fake prospects in a dev database eventually get emailed.
 *
 * Idempotent by design (§0 rule 7): running it twice leaves the same rows, so
 * it is safe to re-run after a migration rather than being a one-shot that has
 * to be remembered about.
 *
 *   npm run db:seed
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { eq, sql } from "drizzle-orm";

import { db } from "../src/server/db";
import { aiPrompts, tags, users, workspaces } from "../src/server/db/schema";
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

const WORKSPACE_SLUG = "dev";

/**
 * The seeded owner's address.
 *
 * Overridable so that signing in with Google as yourself adopts the seeded
 * workspace instead of creating a second one:
 *
 *   SEED_OWNER_EMAIL=you@example.com npm run db:seed
 */
const OWNER_EMAIL = (process.env.SEED_OWNER_EMAIL ?? "owner@localhost").toLowerCase();

/**
 * Three starter tags. Chosen to be operationally meaningful rather than
 * decorative — these are the distinctions a first import actually needs.
 */
const STARTER_TAGS = [
  { name: "priority", color: "#d97757" },
  { name: "warm-intro", color: "#5b9dd9" },
  { name: "local", color: "#7fa87f" },
] as const;

async function main(): Promise<void> {
  const summary = await db.transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.slug, WORKSPACE_SLUG))
      .limit(1);

    let workspace = existing[0];
    if (!workspace) {
      const [created] = await tx
        .insert(workspaces)
        .values({
          name: "Development",
          slug: WORKSPACE_SLUG,
          timezone: "Asia/Kolkata",
          // §3.2 requires a postal address in every outbound footer. Left null
          // deliberately: Phase 5 must refuse to send until it is set, and a
          // placeholder here would hide that.
          postalAddress: null,
        })
        .returning();
      if (!created) throw new Error("workspace insert returned no row");
      workspace = created;
    }

    const existingUser = await tx
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${OWNER_EMAIL}`)
      .limit(1);

    let ownerCreated = false;
    if (!existingUser[0]) {
      await tx.insert(users).values({
        workspaceId: workspace.id,
        email: OWNER_EMAIL,
        name: "Development owner",
        role: "owner",
      });
      ownerCreated = true;
    }

    // onConflictDoNothing against the (workspaceId, name) unique index, rather
    // than select-then-insert: §0 rule 7 wants the constraint to be the
    // idempotency mechanism, not a check that a concurrent run can race.
    const insertedTags = await tx
      .insert(tags)
      .values(STARTER_TAGS.map((tag) => ({ ...tag, workspaceId: workspace.id })))
      .onConflictDoNothing()
      .returning({ name: tags.name });

    // Phase 4: v1 of the personalisation prompt. `personalise.ts` loads the
    // active version from this table and has no fallback, so without this row
    // there is nothing to generate with.
    //
    // onConflictDoNothing against (workspaceId, name, version): re-running the
    // seed must not overwrite a v1 the operator has since edited, and must not
    // demote a v2 they promoted in the playground.
    //
    // Phase 7 adds `reply.classify` on the same terms: `classify.ts` loads the
    // active version and has no fallback either, so without this row every
    // reply stays unclassified in `/inbox`.
    //
    // Phase 8 adds `meeting.brief`, again on the same terms — without it every
    // booking arrives with no brief and `meeting.brief` dead-letters.
    const insertedPrompts = await tx
      .insert(aiPrompts)
      .values([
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
      ])
      .onConflictDoNothing()
      .returning({ id: aiPrompts.id });

    return {
      workspaceId: workspace.id,
      workspaceExisted: Boolean(existing[0]),
      ownerCreated,
      tagsCreated: insertedTags.length,
      promptsCreated: insertedPrompts.length,
    };
  });

  console.info(
    [
      `seed-dev: workspace ${summary.workspaceId} (${WORKSPACE_SLUG}) ` +
        `${summary.workspaceExisted ? "already existed" : "created"}`,
      `seed-dev: owner ${OWNER_EMAIL} ${summary.ownerCreated ? "created" : "already existed"}`,
      `seed-dev: ${summary.tagsCreated} of ${STARTER_TAGS.length} tags created`,
      `seed-dev: ${summary.promptsCreated} of 2 prompts created and activated (outreach.first_touch, reply.classify)`,
      "seed-dev: no leads seeded, by design — import your own.",
    ].join("\n"),
  );
}

main()
  .then(async () => {
    const { sql: connection } = await import("../src/server/db");
    await connection.end({ timeout: 5 });
  })
  .catch((error: unknown) => {
    console.error("seed-dev failed:", error);
    process.exitCode = 1;
  });
