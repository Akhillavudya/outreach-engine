/**
 * Sends one real email to an address you control, through the whole machine:
 * merge engine -> pg-boss queue -> worker -> Gmail API -> your inbox.
 *
 * It drives the same service functions the UI's server actions call, so what it
 * builds is indistinguishable from what a person would build by clicking.
 *
 *   npm run send-test-email:prod -- --to you@example.com
 *   npm run send-test-email:prod -- --to you@example.com --write
 *
 * **It refuses to send while the workspace is misconfigured.** A test send is
 * the last cheap moment to catch a footer that still carries a placeholder
 * address or a prompt that still pitches the old business — after that the next
 * send is to a stranger. Every check below failed for real at least once during
 * the pivot, which is why they are checks and not comments.
 *
 * `--to` is required and has no default: a test that silently mails a
 * hard-coded address is how a stale address survives a rename.
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { eq } from "drizzle-orm";

import { db } from "../src/server/db";
import { mailboxes, users, workspaces, aiPrompts } from "../src/server/db/schema";
import { scopedDb, SYSTEM_ACTOR } from "../src/server/db/scoped";
import {
  createCampaignWithDefaultSequence,
  setCampaignStatus,
  updateCampaignSettings,
} from "../src/server/campaigns/campaign";
import { deleteStep, listSteps, updateStep } from "../src/server/campaigns/steps";
import { enrolLead } from "../src/server/campaigns/enrol";

const SLUG = process.env.SEED_WORKSPACE_SLUG?.trim();
const WRITE = process.argv.includes("--write");

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`--${name} needs a value.`);
  }
  return value.trim();
}

const TO = option("to")?.toLowerCase();

/**
 * Strings that must never appear in a footer or an active prompt again.
 *
 * "Frontage" is the retired brand: the pivot's whole point is that a founder
 * reading this email sees a person asking about work, not an agency selling
 * websites. The rest are the placeholders the throwaway harnesses left behind.
 */
const POISON = [
  "Frontage",
  "example.com",
  "your address here",
  "TODO",
  "lose customers",
  "independent web developer",
  "mobile-friendly websites",
];

const SUBJECT = "Test send — {{firstName}}";
const BODY = `Hi {{firstName}},

This is a configuration test, not outreach. It was written as a campaign step, rendered through the merge engine, queued in Postgres, picked up by the worker, and delivered through the Gmail API.

Three things to check in what you are reading:

  1. The From address and display name at the top.
  2. The postal address in the footer below — it must be somewhere real mail would actually reach you.
  3. That the unsubscribe link resolves rather than 404s.

{{senderName}}`;

function fail(message: string): never {
  throw new Error(message);
}

async function main(): Promise<void> {
  if (!TO) {
    fail(
      "No recipient. Usage: npm run send-test-email:prod -- --to you@example.com --write",
    );
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(TO)) fail(`"${TO}" is not an email address.`);

  const all = await db
    .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug })
    .from(workspaces);
  if (all.length === 0) fail("No workspaces exist.");

  let workspace = all[0]!;
  if (SLUG) {
    const match = all.find((w) => w.slug === SLUG);
    if (!match) fail(`No workspace with slug “${SLUG}”.`);
    workspace = match;
  } else if (all.length > 1) {
    fail(`${all.length} workspaces exist — name one with SEED_WORKSPACE_SLUG.`);
  }

  const data = scopedDb(workspace.id, SYSTEM_ACTOR);

  // ------------------------------------------------------------- preflight ---

  const problems: string[] = [];

  const [settings] = await db
    .select({
      postalAddress: workspaces.postalAddress,
      sendingPaused: workspaces.sendingPaused,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspace.id));

  const postal = settings?.postalAddress?.trim() ?? "";
  if (!postal) {
    problems.push("workspace.postalAddress is empty — every send fails with FooterError.");
  } else {
    for (const bad of POISON) {
      if (postal.toLowerCase().includes(bad.toLowerCase())) {
        problems.push(
          `workspace.postalAddress still contains “${bad}” — it goes in the CAN-SPAM footer of every email.`,
        );
      }
    }
  }

  if (settings?.sendingPaused) problems.push("Sending is paused for this workspace.");

  const box = (
    await db
      .select({
        id: mailboxes.id,
        email: mailboxes.email,
        userId: mailboxes.userId,
        status: mailboxes.status,
        warmupStartedAt: mailboxes.warmupStartedAt,
        refresh: mailboxes.encryptedRefreshToken,
      })
      .from(mailboxes)
      .where(eq(mailboxes.workspaceId, workspace.id))
  ).find((m) => m.status !== "disconnected" && m.refresh);

  if (!box) {
    problems.push("No connected mailbox with stored credentials — press Connect in Settings.");
  }

  // The active prompts are not used by this plain-template send, but a stale one
  // means the *next* send — the real one — is the old pitch. Better to learn now.
  const active = await db
    .select({ name: aiPrompts.name, version: aiPrompts.version, system: aiPrompts.systemPrompt })
    .from(aiPrompts)
    .where(eq(aiPrompts.workspaceId, workspace.id));

  for (const prompt of active.filter((p) => p.name === "outreach.first_touch")) {
    for (const bad of POISON) {
      if (prompt.system.toLowerCase().includes(bad.toLowerCase())) {
        problems.push(
          `active prompt ${prompt.name} v${prompt.version} still contains “${bad}” — run db:promote-prompts first.`,
        );
        break;
      }
    }
  }

  const owner = box ? await db.select({ name: users.name }).from(users).where(eq(users.id, box.userId)) : [];
  const senderName = owner[0]?.name?.trim();
  if (box && !senderName) {
    problems.push("users.name is empty — the From header would have no display name.");
  }

  console.log(`\nworkspace     ${workspace.name} (${workspace.slug})`);
  console.log(`from          ${box ? `${senderName} <${box.email}>` : "(no mailbox)"}`);
  console.log(`to            ${TO}`);
  console.log(`footer        ${postal.replace(/\n/g, " / ") || "(empty)"}`);
  console.log(
    `warm-up       ${box?.warmupStartedAt ? `on since ${box.warmupStartedAt.toISOString().slice(0, 10)}` : "OFF"}`,
  );

  if (problems.length > 0) {
    console.log("\nREFUSING TO SEND — fix these first:");
    for (const problem of problems) console.log(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log("\npreflight     all checks passed");

  if (!WRITE) {
    console.log("\ndry run — pass --write to actually build the campaign and send.");
    return;
  }

  // ------------------------------------------------------------------ send ---

  let lead = await data.leads.findFirst({ where: (t) => eq(t.email, TO) });
  lead ??= await data.leads.insert(
    {
      firstName: TO.split("@")[0]!,
      email: TO,
      emailStatus: "valid",
      source: "manual",
      // This is the operator's own address, tested with their knowledge.
      consentBasis: "consent",
    },
    "lead.create",
  );

  const campaign = await createCampaignWithDefaultSequence(data, {
    name: `Config test — ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
    mailboxId: box!.id,
  });

  // Write step 1 for real and drop the rest: the skeleton steps carry a TODO
  // marker and `activationBlocker` refuses to activate while any remain.
  const steps = await listSteps(data, campaign.id);
  const [first, ...rest] = steps;
  if (!first) fail("Campaign was created without steps.");

  const written = await updateStep(data, first.id, {
    channel: "email",
    delayDays: 0,
    delayHours: 0,
    subjectTemplate: SUBJECT,
    bodyTemplate: BODY,
    useAi: false,
    aiPromptId: null,
  });
  if (!written.ok) fail(`Step rewrite refused: ${written.message}`);

  for (const step of rest) {
    const removed = await deleteStep(data, step.id);
    if (!removed.ok) fail(`Step delete refused: ${removed.message}`);
  }

  // The window is deliberately wide open — the point of this run is the Gmail
  // path, and "outside_window" would only delay it.
  const configured = await updateCampaignSettings(data, campaign.id, {
    name: campaign.name,
    mailboxId: box!.id,
    dailyCap: null,
    sendingDays: [1, 2, 3, 4, 5, 6, 7],
    windowStart: 0,
    windowEnd: 24 * 60,
    stopOnReply: true,
    requireApproval: false,
    trackOpens: true,
  });
  if (!configured.ok) fail(`Settings refused: ${configured.message}`);

  const activated = await setCampaignStatus(data, campaign.id, "active");
  if (!activated.ok) fail(`Activation refused: ${activated.message}`);

  const enrolled = await enrolLead(data, { leadId: lead.id, campaignId: campaign.id });

  console.log(`\ncampaign      ${campaign.name}`);
  console.log(`enrolment     ${enrolled.kind}${"message" in enrolled ? ` — ${enrolled.message}` : ""}`);
  console.log(
    "\nQueued. The worker sends it on its next tick — it must be running:" +
      "\n  local  npm run worker" +
      "\n  prod   the Fly.io worker service (fly.toml), or `npm run worker:prod` from here.",
  );
}

// Not top-level `await`: tsx transforms these scripts to CJS, which rejects it.
main()
  .then(async () => {
    const { sql: connection } = await import("../src/server/db");
    await connection.end({ timeout: 5 });
  })
  .catch((error: unknown) => {
    console.error("\nsend-test-email failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
