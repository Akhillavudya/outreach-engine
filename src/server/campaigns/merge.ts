/**
 * Merge fields for sequence templates — the `{{firstName}}` in a step's subject
 * and body.
 *
 * **Deliberately not `renderTemplate` from `src/server/ai/prompts.ts`.** That
 * function requires a declared variables list, which `sequenceSteps` has no
 * column for, and it throws on a missing value — both correct for a prompt, and
 * both wrong for an email. A prompt with a hole is a bug the operator sees
 * immediately in the playground; an email that fails to render at 09:00 on day
 * seven is a follow-up that silently never happens. So here a *missing value*
 * degrades to a fallback, and only an *unknown field* — a typo, which is broken
 * for every lead in the campaign, not just this one — is an error.
 *
 * Keeping them separate also keeps them independent: a change to how prompts
 * interpolate must not quietly change what goes out under the operator's name.
 */

/**
 * `{{name}}` or `{{name|fallback}}`, with optional inner whitespace.
 *
 * The fallback runs to the closing brace, so it may contain spaces and
 * punctuation — `{{company|your team}}` is the common shape.
 */
const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_]+)\s*(?:\|([^}]*))?\}\}/g;

interface MergeFieldSpec {
  readonly name: string;
  /** Shown in the editor's legend. */
  readonly description: string;
  /**
   * Used when the lead has no value and the template supplied no fallback.
   *
   * Empty for most fields on purpose: silence is safe. The name fields are the
   * exception, because `Hi ,` is unmistakably a broken mail merge and "Hi
   * there," is simply a slightly less personal greeting.
   */
  readonly fallback: string;
}

/**
 * The closed vocabulary. A field not on this list is a typo, and
 * {@link validateTemplate} rejects it when the step is saved rather than when
 * it reaches a stranger.
 */
export const MERGE_FIELDS: readonly MergeFieldSpec[] = [
  { name: "firstName", description: "Lead's first name", fallback: "there" },
  { name: "lastName", description: "Lead's last name", fallback: "" },
  { name: "fullName", description: "First and last name", fallback: "there" },
  { name: "title", description: "Job title", fallback: "" },
  { name: "company", description: "Company name", fallback: "" },
  { name: "companyDomain", description: "Company domain", fallback: "" },
  { name: "city", description: "Lead's city", fallback: "" },
  { name: "country", description: "Lead's country", fallback: "" },
  { name: "senderName", description: "Your name", fallback: "" },
  { name: "senderEmail", description: "The sending mailbox", fallback: "" },
  /**
   * §8 Phase 8. Your Cal.com link with this lead's name and email prefilled and
   * a signed reference that comes back on the booking webhook.
   *
   * Falls back to empty, like every non-name field: a step written before the
   * link was configured sends without it rather than failing. That is the right
   * trade for a follow-up — see the module note — but it does mean a sentence
   * built around the link can read oddly, so the editor's legend says so.
   */
  {
    name: "bookingLink",
    description: "Your booking link, prefilled for this lead",
    fallback: "",
  },
] as const;

export type MergeField = (typeof MERGE_FIELDS)[number]["name"];

export type MergeValues = Readonly<Partial<Record<string, string | null>>>;

const SPECS = new Map(MERGE_FIELDS.map((field) => [field.name, field]));

/**
 * A template naming a field that does not exist.
 *
 * Carries the offending names so the editor can point at them. `render.ts`
 * turns this into a `failed` message, which pauses the enrollment — right,
 * because a broken template breaks every remaining lead too.
 */
export class MergeFieldError extends Error {
  constructor(
    message: string,
    readonly unknownFields: readonly string[],
  ) {
    super(message);
    this.name = "MergeFieldError";
  }
}

/** Every distinct field named by a template, in order of first appearance. */
export function fieldsUsed(template: string): string[] {
  const seen = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER)) {
    if (match[1]) seen.add(match[1]);
  }
  return [...seen];
}

export type TemplateCheck =
  { ok: true } | { ok: false; unknownFields: string[]; message: string };

/**
 * Whether every `{{field}}` in a template is one this system can fill.
 *
 * Called by the sequence editor's save action — the point of catching
 * `{{compnay}}` is to catch it while the operator is looking at it.
 */
export function validateTemplate(template: string): TemplateCheck {
  const unknown = fieldsUsed(template).filter((name) => !SPECS.has(name));
  if (unknown.length === 0) return { ok: true };

  return {
    ok: false,
    unknownFields: unknown,
    message: `${unknown.map((name) => `{{${name}}}`).join(", ")} ${
      unknown.length === 1 ? "is not a merge field" : "are not merge fields"
    }. Use one of: ${MERGE_FIELDS.map((field) => field.name).join(", ")}.`,
  };
}

/**
 * Substitutes merge fields into a template.
 *
 * @throws {MergeFieldError} when the template names a field that does not
 *   exist. Missing *values* never throw: they fall back, per the module note.
 */
export function renderMergeTemplate(template: string, values: MergeValues): string {
  const check = validateTemplate(template);
  if (!check.ok) throw new MergeFieldError(check.message, check.unknownFields);

  return template.replace(PLACEHOLDER, (_, name: string, fallback?: string) => {
    const value = values[name];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    // An explicit fallback wins over the field's default, including an explicit
    // empty one — `{{title|}}` is how an operator says "leave it blank".
    return fallback ?? SPECS.get(name)?.fallback ?? "";
  });
}

/** The lead-shaped half of the values, assembled where the row is loaded. */
export interface MergeSubject {
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  city: string | null;
  country: string | null;
}

/** Builds the value map from the rows the render job already has in hand. */
export function mergeValuesFor(input: {
  lead: MergeSubject;
  company: { name: string | null; domain: string | null } | null;
  sender: { name: string | null; email: string | null } | null;
  /**
   * Built by `buildBookingLink`, not by this function: minting it needs the
   * HMAC key and the lead's id, and this module is a pure string substituter
   * that the unit tests call without an environment.
   */
  bookingLink?: string | null;
}): MergeValues {
  const fullName = [input.lead.firstName, input.lead.lastName]
    .filter((part) => part && part.trim().length > 0)
    .join(" ");

  return {
    firstName: input.lead.firstName,
    lastName: input.lead.lastName,
    fullName: fullName.length > 0 ? fullName : null,
    title: input.lead.title,
    company: input.company?.name ?? null,
    companyDomain: input.company?.domain ?? null,
    city: input.lead.city,
    country: input.lead.country,
    senderName: input.sender?.name ?? null,
    senderEmail: input.sender?.email ?? null,
    bookingLink: input.bookingLink ?? null,
  };
}
