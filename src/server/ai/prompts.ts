import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import type { ScopedDb } from "@/server/db/scoped";

/**
 * Prompt storage and versioning — `PLAN.md` §6: "Prompt loaded from
 * `aiPrompts` by name + active version. Never inline a prompt string in code."
 *
 * `aiPrompts` carries the comment "exactly one version per name is active;
 * enforced in the service layer". This file is that layer. The constraint is
 * not expressible as a unique index without a partial index on
 * `(workspaceId, name) where active` — which Postgres does support, and which
 * would be the better home for it. It is enforced here instead because
 * {@link promoteVersion} has to *move* the flag, and a partial unique index
 * would reject the intermediate state where two rows are briefly active inside
 * the transaction unless the constraint were deferrable. See `DECISIONS.md`
 * D19.
 */

/** The name §6's personalisation service loads. */
export const OUTREACH_PROMPT = "outreach.first_touch";

/**
 * A variable the template may interpolate.
 *
 * Declared rather than inferred so the playground can show the operator what a
 * prompt expects before they run it, and so a typo in a template
 * (`{{compnay}}`) is a named error rather than an empty string in a sent email.
 */
export const promptVariableSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});

export type PromptVariable = z.infer<typeof promptVariableSchema>;

export const promptVariablesSchema = z.array(promptVariableSchema);

export type PromptRow = Awaited<ReturnType<ScopedDb["aiPrompts"]["findFirst"]>>;
export type Prompt = NonNullable<PromptRow>;

/** `{{name}}`, with optional inner whitespace. */
const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export class PromptError extends Error {
  constructor(
    message: string,
    readonly kind: "not_found" | "undeclared_variable" | "missing_value",
  ) {
    super(message);
    this.name = "PromptError";
  }
}

export async function getActivePrompt(data: ScopedDb, name: string): Promise<Prompt> {
  const row = await data.aiPrompts.findFirst({
    where: (t) => and(eq(t.name, name), eq(t.active, true)),
  });

  if (!row) {
    throw new PromptError(
      `No active version of the “${name}” prompt. Seed it or promote a version in the playground.`,
      "not_found",
    );
  }
  return row;
}

/** Newest first, for the playground's version picker. */
export function listVersions(data: ScopedDb, name: string): Promise<Prompt[]> {
  return data.aiPrompts.findMany({
    where: (t) => eq(t.name, name),
    orderBy: (t) => desc(t.version),
  });
}

export function getPromptById(data: ScopedDb, id: string): Promise<Prompt | undefined> {
  return data.aiPrompts.findById(id);
}

export interface NewPromptVersion {
  systemPrompt: string;
  userTemplate: string;
  variables: PromptVariable[];
  /** Promote on creation. A seeded v1 needs this; a playground draft does not. */
  activate?: boolean;
}

/**
 * Writes the next version of a prompt.
 *
 * Never edits an existing row. §6 tracks edit distance per version to decide
 * whether a prompt needs changing — a version whose text can be rewritten in
 * place makes that history a lie, because the generations logged against it
 * were produced by words that no longer exist.
 */
export async function createVersion(
  data: ScopedDb,
  name: string,
  input: NewPromptVersion,
): Promise<Prompt> {
  return data.transaction(async (tx) => {
    const existing = await tx.aiPrompts.findMany({
      where: (t) => eq(t.name, name),
      orderBy: (t) => desc(t.version),
      limit: 1,
    });

    const version = (existing[0]?.version ?? 0) + 1;

    const created = await tx.aiPrompts.insert(
      {
        name,
        version,
        systemPrompt: input.systemPrompt,
        userTemplate: input.userTemplate,
        variables: input.variables,
        active: false,
      },
      "ai_prompt.create",
    );

    if (input.activate) await activateWithin(tx, name, created.id);
    return created;
  });
}

/**
 * Makes one version the active one and every sibling inactive.
 *
 * Both halves in one transaction, so there is no window in which a concurrent
 * `getActivePrompt` sees two active versions or none. "None" is the dangerous
 * one: it would fail every generation for as long as the gap lasted.
 */
export async function promoteVersion(data: ScopedDb, id: string): Promise<Prompt> {
  return data.transaction(async (tx) => {
    const target = await tx.aiPrompts.findById(id);
    if (!target) {
      throw new PromptError("That prompt version no longer exists.", "not_found");
    }

    await activateWithin(tx, target.name, id);

    const updated = await tx.aiPrompts.findById(id);
    if (!updated) {
      throw new PromptError("That prompt version no longer exists.", "not_found");
    }
    return updated;
  });
}

async function activateWithin(tx: ScopedDb, name: string, id: string): Promise<void> {
  const siblings = await tx.aiPrompts.findMany({ where: (t) => eq(t.name, name) });

  for (const sibling of siblings) {
    const shouldBeActive = sibling.id === id;
    if (sibling.active === shouldBeActive) continue;
    await tx.aiPrompts.update(
      sibling.id,
      { active: shouldBeActive },
      shouldBeActive ? "ai_prompt.promote" : "ai_prompt.demote",
    );
  }
}

/**
 * Substitutes `{{variable}}` placeholders, refusing anything it cannot fill.
 *
 * Two refusals, both deliberate:
 *
 * - A placeholder the prompt never declared is an **error**, not an empty
 *   string. `{{compnay}}` would otherwise render as nothing and produce a
 *   grammatical, confident, wrong email — the worst possible failure for a
 *   message going to a stranger under the operator's name.
 * - A declared variable with no value is an **error** for the same reason. The
 *   caller decides what "absent" looks like (§6's brief renders missing facts
 *   explicitly), and that decision must not be made accidentally here.
 */
export function renderTemplate(
  template: string,
  variables: readonly PromptVariable[],
  values: Readonly<Record<string, string>>,
): string {
  const declared = new Set(variables.map((variable) => variable.name));

  const used = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1];
    if (name) used.add(name);
  }

  const undeclared = [...used].filter((name) => !declared.has(name));
  if (undeclared.length > 0) {
    throw new PromptError(
      `The template uses ${undeclared.map((name) => `{{${name}}}`).join(", ")}, which ${
        undeclared.length === 1
          ? "is not a declared variable"
          : "are not declared variables"
      }. Declare ${undeclared.length === 1 ? "it" : "them"} or fix the spelling.`,
      "undeclared_variable",
    );
  }

  const missing = [...used].filter(
    (name) => values[name] === undefined || values[name] === null,
  );
  if (missing.length > 0) {
    throw new PromptError(
      `No value supplied for ${missing.map((name) => `{{${name}}}`).join(", ")}.`,
      "missing_value",
    );
  }

  return template.replace(PLACEHOLDER, (_, name: string) => values[name] ?? "");
}

/** Parses the `variables` jsonb column, which is `unknown` as far as types go. */
export function promptVariables(prompt: Prompt): PromptVariable[] {
  const parsed = promptVariablesSchema.safeParse(prompt.variables ?? []);
  return parsed.success ? parsed.data : [];
}
