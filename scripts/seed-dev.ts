/**
 * Development seed.
 *
 * Section 0 rule 5: this is the only file in the repo allowed to write data
 * that did not come from the operator. Even here, it creates one workspace,
 * one user, and three tags — and **no leads**. The operator imports their own,
 * because fake prospects in a dev database eventually get emailed.
 */

// TODO(phase-1): create workspace, owner user, and three tags against the real
// schema. Blocked on src/server/db/schema/* existing.

async function main(): Promise<void> {
  console.error(
    "seed-dev: nothing to seed yet — the schema lands in phase 1.\n" +
      "Run `npm run db:migrate` first, then re-run this script.",
  );
  process.exitCode = 1;
}

void main();
