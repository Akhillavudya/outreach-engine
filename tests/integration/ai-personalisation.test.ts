import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LlmProvider, LlmRequest, LlmResponse } from "@/server/clients/llm";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import {
  assertAutoSendable,
  autoSendDecision,
  generateForLead,
  GenerationError,
} from "@/server/ai/personalise";
import {
  createVersion,
  getActivePrompt,
  listVersions,
  OUTREACH_PROMPT,
  promoteVersion,
} from "@/server/ai/prompts";

import { dropWorkspace, seedWorkspace } from "./fixtures";

/**
 * Phase 4's Definition of Done, against a real database:
 *
 *  - "Low-confidence generations are blocked from auto-send."
 *  - "Every generation appears in `aiGenerations` with accurate token counts
 *    and cost."
 */

/** A provider that returns scripted replies and records what it was asked. */
function scriptedProvider(replies: string[]): LlmProvider & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  let index = 0;

  return {
    id: "gemini",
    model: "claude-sonnet-5",
    calls,
    async complete(request: LlmRequest): Promise<LlmResponse> {
      calls.push(request);
      const text = replies[index] ?? replies.at(-1) ?? "";
      index += 1;
      return {
        text,
        inputTokens: 1_000,
        outputTokens: 500,
        model: "claude-sonnet-5",
        latencyMs: 42,
      };
    },
  };
}

function reply(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    subject: "checkout leaks",
    body: "Hi Jane,\n\nShort note.\n\nAkhil\nFrontage\nbyfrontage.com",
    personalisationHook: "uses Shopify and Klaviyo",
    confidence: "high",
    missingContext: [],
    ...overrides,
  });
}

const SYSTEM = "You write one cold outreach email. Return JSON.";
const TEMPLATE = "Write to {{firstName}}, {{title}} at {{company}}.\n\n{{brief}}";
const VARIABLES = [
  { name: "firstName" },
  { name: "title" },
  { name: "company" },
  { name: "brief" },
];

describe("AI personalisation", () => {
  let workspaceId: string;
  let data: ScopedDb;
  let leadId: string;
  let companyId: string;

  beforeAll(async () => {
    const fixture = await seedWorkspace("ai");
    workspaceId = fixture.workspaceId;
    data = scopedDb(workspaceId, fixture.actor);
    leadId = fixture.ids.leads;
    companyId = fixture.ids.companies;

    await data.leads.update(leadId, { title: "Head of Operations" });

    await createVersion(data, OUTREACH_PROMPT, {
      systemPrompt: SYSTEM,
      userTemplate: TEMPLATE,
      variables: VARIABLES,
      activate: true,
    });
  });

  afterAll(async () => {
    await dropWorkspace(workspaceId);
  });

  /** Puts a specific fact on the company, opening the gate. */
  async function makeSpecific(): Promise<void> {
    await data.companies.update(companyId, { keywords: ["shopify", "klaviyo"] });
  }

  /** Strips every specific fact, closing the gate. */
  async function makeGeneric(): Promise<void> {
    await data.companies.update(companyId, {
      keywords: null,
      description: null,
      foundedYear: null,
    });
    await data.leads.update(leadId, { notes: null, headline: null });
  }

  describe("the confidence gate", () => {
    it("refuses to call the model at all when nothing is specific", async () => {
      await makeGeneric();
      const provider = scriptedProvider([reply()]);

      const result = await generateForLead(data, leadId, { provider });

      expect(result.kind).toBe("blocked");
      // The point of blocking before the call: no tokens spent producing a
      // mail merge the operator is not allowed to send anyway.
      expect(provider.calls).toHaveLength(0);
      if (result.kind !== "blocked") return;
      expect(result.missingContext.join(" ")).toContain("notes");
    });

    it("generates once a company keyword is present", async () => {
      await makeSpecific();
      const provider = scriptedProvider([reply()]);

      const result = await generateForLead(data, leadId, { provider });

      expect(result.kind).toBe("generated");
      if (result.kind !== "generated") return;
      expect(result.confidence).toBe("high");
      expect(result.gateTier).toBe("high");
      expect(result.output.subject).toBe("checkout leaks");
    });

    it("generates on a thin lead when the playground forces it", async () => {
      await makeGeneric();
      const provider = scriptedProvider([reply()]);

      const result = await generateForLead(data, leadId, { provider, force: true });

      expect(result.kind).toBe("generated");
      if (result.kind !== "generated") return;
      // Forced past the *call*, but not past the gate: still not sendable.
      expect(result.confidence).toBe("low");
    });

    it("never lets the model talk its way past a closed gate", async () => {
      await makeGeneric();
      const provider = scriptedProvider([reply({ confidence: "high" })]);

      const result = await generateForLead(data, leadId, { provider, force: true });

      expect(result.kind).toBe("generated");
      if (result.kind !== "generated") return;
      expect(result.modelConfidence).toBe("high");
      expect(result.gateTier).toBe("low");
      expect(result.confidence).toBe("low");
    });

    it("honours the model downgrading itself", async () => {
      await makeSpecific();
      const provider = scriptedProvider([
        reply({ confidence: "low", missingContext: ["keywords are all 'n/a'"] }),
      ]);

      const result = await generateForLead(data, leadId, { provider });

      expect(result.kind).toBe("generated");
      if (result.kind !== "generated") return;
      expect(result.gateTier).toBe("high");
      expect(result.confidence).toBe("low");
    });
  });

  describe("auto-send", () => {
    it("blocks a low-confidence generation — Phase 4 DoD", async () => {
      await makeGeneric();
      const provider = scriptedProvider([reply({ confidence: "high" })]);
      const result = await generateForLead(data, leadId, { provider, force: true });
      if (result.kind !== "generated") throw new Error("expected a generation");

      const row = await data.aiGenerations.findById(result.generationId);
      if (!row) throw new Error("expected the generation to be stored");

      expect(autoSendDecision(row).allowed).toBe(false);
      expect(() => assertAutoSendable(row)).toThrow(/Confidence is low/);
    });

    it("allows a high-confidence generation", async () => {
      await makeSpecific();
      const provider = scriptedProvider([reply()]);
      const result = await generateForLead(data, leadId, { provider });
      if (result.kind !== "generated") throw new Error("expected a generation");

      const row = await data.aiGenerations.findById(result.generationId);
      if (!row) throw new Error("expected the generation to be stored");

      expect(autoSendDecision(row).allowed).toBe(true);
      expect(() => assertAutoSendable(row)).not.toThrow();
    });

    it("refuses a row whose output has no confidence at all", async () => {
      // Covers failure rows and anything written before the field existed.
      // An unknown confidence is not a high one.
      const row = await data.aiGenerations.insert({
        leadId,
        model: "test-model",
        output: { subject: "s", body: "b" },
      });

      expect(autoSendDecision(row).allowed).toBe(false);
    });
  });

  describe("aiGenerations logging — Phase 4 DoD", () => {
    it("records the provider's token counts and the matching cost", async () => {
      await makeSpecific();
      const provider = scriptedProvider([reply()]);
      const result = await generateForLead(data, leadId, { provider });
      if (result.kind !== "generated") throw new Error("expected a generation");

      const row = await data.aiGenerations.findById(result.generationId);
      if (!row) throw new Error("expected the generation to be stored");

      expect(row.inputTokens).toBe(1_000);
      expect(row.outputTokens).toBe(500);
      expect(row.model).toBe("claude-sonnet-5");
      expect(row.latencyMs).toBe(42);
      // 1,000 in at $3/M = $0.003; 500 out at $15/M = $0.0075.
      expect(row.costUsd).toBe("0.010500");
    });

    it("writes an activity row, because §4 says every state change does", async () => {
      await makeSpecific();
      const before = await data.activities.count();

      const provider = scriptedProvider([reply()]);
      await generateForLead(data, leadId, { provider });

      expect(await data.activities.count()).toBe(before + 1);
    });
  });

  describe("the repair retry", () => {
    it("recovers from a malformed first reply without a second row", async () => {
      await makeSpecific();
      const before = await data.aiGenerations.count();
      const provider = scriptedProvider(["Sure! Here you go:", reply()]);

      const result = await generateForLead(data, leadId, { provider });

      expect(result.kind).toBe("generated");
      if (result.kind !== "generated") return;
      expect(result.repaired).toBe(true);
      expect(provider.calls).toHaveLength(2);
      expect(await data.aiGenerations.count()).toBe(before + 1);
    });

    it("quotes the parse failure back to the model", async () => {
      await makeSpecific();
      const provider = scriptedProvider(["not json at all", reply()]);

      await generateForLead(data, leadId, { provider });

      expect(provider.calls[1]?.user).toContain("not json at all");
      expect(provider.calls[1]?.user).toContain("could not be parsed");
    });

    it("bills both attempts, because both spent tokens", async () => {
      await makeSpecific();
      const provider = scriptedProvider(["garbage", reply()]);

      const result = await generateForLead(data, leadId, { provider });
      if (result.kind !== "generated") throw new Error("expected a generation");

      const row = await data.aiGenerations.findById(result.generationId);
      expect(row?.inputTokens).toBe(2_000);
      expect(row?.outputTokens).toBe(1_000);
    });

    it("fails after one repair, and still logs what was spent", async () => {
      await makeSpecific();
      const before = await data.aiGenerations.count();
      const provider = scriptedProvider(["garbage", "still garbage"]);

      await expect(generateForLead(data, leadId, { provider })).rejects.toBeInstanceOf(
        GenerationError,
      );

      // §6 stops at one retry — three calls would mean it kept going.
      expect(provider.calls).toHaveLength(2);

      // A failed generation still burned tokens; a cost dashboard that counted
      // only successes would understate spend.
      expect(await data.aiGenerations.count()).toBe(before + 1);
      const rows = await data.aiGenerations.findMany({ limit: 100 });
      const failure = rows.find(
        (row) =>
          typeof row.output === "object" &&
          row.output !== null &&
          "error" in row.output,
      );
      expect(failure?.inputTokens).toBe(2_000);
      expect(failure?.accepted).toBe(false);
    });
  });

  describe("prompt versioning", () => {
    it("keeps exactly one version active after a promotion", async () => {
      const draft = await createVersion(data, OUTREACH_PROMPT, {
        systemPrompt: `${SYSTEM} (v2)`,
        userTemplate: TEMPLATE,
        variables: VARIABLES,
      });

      expect(draft.active).toBe(false);
      await promoteVersion(data, draft.id);

      const versions = await listVersions(data, OUTREACH_PROMPT);
      expect(versions.filter((version) => version.active)).toHaveLength(1);
      expect((await getActivePrompt(data, OUTREACH_PROMPT)).id).toBe(draft.id);
    });

    it("numbers versions in sequence rather than reusing one", async () => {
      const versions = await listVersions(data, OUTREACH_PROMPT);
      const numbers = versions.map((version) => version.version).sort((a, b) => a - b);
      expect(new Set(numbers).size).toBe(numbers.length);
    });

    it("generates against a named version rather than the active one", async () => {
      await makeSpecific();
      const versions = await listVersions(data, OUTREACH_PROMPT);
      const older = versions.find((version) => !version.active);
      if (!older) throw new Error("expected an inactive version to exist");

      const provider = scriptedProvider([reply()]);
      const result = await generateForLead(data, leadId, {
        provider,
        promptId: older.id,
      });

      if (result.kind !== "generated") throw new Error("expected a generation");
      expect(result.prompt.id).toBe(older.id);
      expect(provider.calls[0]?.system).toBe(SYSTEM);
    });
  });
});
