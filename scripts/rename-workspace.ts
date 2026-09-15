/**
 * Renames a workspace.
 *
 * `workspaces.name` is an internal label only. It is read by
 * `getWorkspaceSendingContext` but never rendered into an email: the `From`
 * display name comes from `users.name` for `mailbox.userId`
 * (`src/server/sending/send.ts:465`), and the footer composes the sender name
 * with the postal address. So this is cosmetic — it changes what the operator
 * sees in the console, nothing a recipient ever sees.
 *
 * There is no field for it in `/settings`, which is why this exists. It goes
 * through `updateWorkspaceSettings` rather than writing the table directly, so
 * the `updatedAt` bump and any future validation stay in one place.
 *
 * The **slug** is deliberately left alone. It is what `SEED_WORKSPACE_SLUG`
 * names in the seed, promote and purge scripts, so changing it would silently
 * break those commands.
 *
 *   npm run db:rename-workspace -- "Akhil Lavudya"
 *   npm run db:rename-workspace -- "Akhil Lavudya" --write
 *   npm run db:rename-workspace:prod -- "Akhil Lavudya" --write
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { eq } from "drizzle-orm";

import { db } from "../src/server/db";
import { workspaces } from "../src/server/db/schema";
import { updateWorkspaceSettings } from "../src/server/db/queries/workspace";

const SLUG = process.env.SEED_WORKSPACE_SLUG?.trim();
const WRITE = process.argv.includes("--write");
const NAME = process.argv.slice(2).find((a) => !a.startsWith("--"))?.trim();

async function main(): Promise<void> {
  if (!NAME) {
    throw new Error(
      'No name given. Usage: npm run db:rename-workspace -- "New Name" --write',
    );
  }

  const all = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces);

  if (all.length === 0) throw new Error("No workspaces exist.");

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
    throw new Error(
      `${all.length} workspaces exist — name the one to rename with ` +
        `SEED_WORKSPACE_SLUG. Found: ${all.map((w) => `${w.slug} (${w.name})`).join(", ")}`,
    );
  }

  if (workspace.name === NAME) {
    console.log(`rename-workspace: already named “${NAME}” — nothing to do.`);
    return;
  }

  if (!WRITE) {
    console.log(
      `rename-workspace: dry run — would rename “${workspace.name}” -> “${NAME}” ` +
        `(slug ${workspace.slug}, unchanged). Pass --write to apply.`,
    );
    return;
  }

  await updateWorkspaceSettings(workspace.id, { name: NAME });

  const [after] = await db
    .select({ name: workspaces.name, slug: workspaces.slug })
    .from(workspaces)
    .where(eq(workspaces.id, workspace.id));

  console.log(
    `rename-workspace: “${workspace.name}” -> “${after?.name}” (slug ${after?.slug}, unchanged)`,
  );
}

// Not top-level `await`: tsx transforms these scripts to CJS, which rejects it.
main()
  .then(async () => {
    const { sql: connection } = await import("../src/server/db");
    await connection.end({ timeout: 5 });
  })
  .catch((error: unknown) => {
    console.error("rename-workspace failed:", error);
    process.exitCode = 1;
  });
