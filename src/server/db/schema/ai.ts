import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { primaryId, timestamps } from "./_shared";
import { workspaceId } from "./identity";
import { leads } from "./prospects";

/**
 * AI prompts and generations — `PLAN.md` §4 "AI & operations", §6.
 *
 * §6: "Prompt loaded from `aiPrompts` by name + active version. Never inline a
 * prompt string in code." This table is the only home for prompt text; a
 * prompt literal in a `.ts` file is a bug.
 */

export const aiPrompts = pgTable(
  "ai_prompts",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    name: text().notNull(),
    version: smallint().notNull().default(1),
    systemPrompt: text().notNull(),
    userTemplate: text().notNull(),
    /** Declared template variables, so the playground can validate before running. */
    variables: jsonb(),
    /** Exactly one version per name is active; enforced in the service layer. */
    active: boolean().notNull().default(false),
    ...timestamps,
  },
  (t) => [
    index("ai_prompts_workspace_idx").on(t.workspaceId),
    uniqueIndex("ai_prompts_workspace_name_version_key").on(
      t.workspaceId,
      t.name,
      t.version,
    ),
  ],
);

/**
 * One row per model call — §6: "Log every generation to `aiGenerations` with
 * cost."
 *
 * `accepted`, `edited` and `editDistance` are the feedback loop: rising edit
 * distance over time is the signal that a prompt needs a new version.
 */
export const aiGenerations = pgTable(
  "ai_generations",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    leadId: uuid().references(() => leads.id, { onDelete: "cascade" }),
    promptId: uuid().references(() => aiPrompts.id, { onDelete: "set null" }),
    model: text().notNull(),
    inputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    /** numeric, not float: fractions of a cent accumulate and must not drift. */
    costUsd: numeric({ precision: 12, scale: 6 }).notNull().default("0"),
    latencyMs: integer(),
    /** The parsed `{ subject, body, personalisationHook, confidence, missingContext }`. */
    output: jsonb(),
    accepted: boolean(),
    edited: boolean(),
    editDistance: integer(),
    ...timestamps,
  },
  (t) => [
    index("ai_generations_workspace_idx").on(t.workspaceId),
    index("ai_generations_lead_idx").on(t.leadId),
    index("ai_generations_prompt_idx").on(t.promptId),
  ],
);
