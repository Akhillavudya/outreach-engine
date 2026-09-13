import {
  emailDomain,
  normaliseDomain,
  normaliseEmail,
  normaliseFoundedYear,
  normaliseLinkedInUrl,
  normalisePhone,
  normaliseText,
  normaliseTimezone,
  normaliseWebsite,
  softDedupeKey,
  splitFullName,
} from "./normalise";
import type { RawLead } from "./sources/types";

/**
 * Turns an adapter's {@link RawLead} into something insertable, or explains why
 * it cannot.
 *
 * `PLAN.md` §8 Phase 2's Definition of Done: "Malformed rows are reported,
 * never silently dropped." That is why this returns a discriminated result
 * instead of throwing or returning `null` — every rejection carries a field, a
 * code, and a sentence the operator can act on, and those travel all the way to
 * the downloadable error report.
 *
 * The error/warning split matters. A row whose email column contains
 * `jane@@example` is *rejected*: importing it would create a lead that can
 * never be contacted and would quietly mask a broken export. A row whose phone
 * column contains `n/a` is *imported with a warning*: the phone is incidental,
 * and refusing the prospect over it would be the system being pedantic with the
 * operator's money.
 */

export type IssueSeverity = "error" | "warning";

export interface RowIssue {
  severity: IssueSeverity;
  /** Stable machine code, for grouping in the preview. */
  code:
    | "no_identity"
    | "invalid_email"
    | "invalid_linkedin"
    | "invalid_phone"
    | "invalid_timezone"
    | "invalid_domain"
    | "invalid_founded_year"
    | "too_few_columns"
    | "too_many_columns";
  /** The lead field, or the CSV column, the issue is about. */
  field: string | null;
  /** Written for the operator, not for a log. */
  message: string;
}

export interface NormalisedCompany {
  name: string | null;
  domain: string | null;
  website: string | null;
  industry: string | null;
  sizeBucket: string | null;
  city: string | null;
  country: string | null;
  description: string | null;
  keywords: string[];
  foundedYear: number | null;
  hiringSignal: string | null;
  fundingStage: string | null;
  raw: unknown;
}

export interface NormalisedLead {
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  headline: string | null;
  email: string | null;
  phone: string | null;
  linkedinUrl: string | null;
  city: string | null;
  country: string | null;
  timezone: string | null;
  notes: string | null;
  tags: string[];
  company: NormalisedCompany | null;
  sourceDetail: string | null;
  /**
   * The three keys dedupe is decided on, computed once here so that the
   * in-batch check and the database check cannot disagree about what "same
   * lead" means.
   */
  dedupe: {
    email: string | null;
    linkedinUrl: string | null;
    soft: string | null;
  };
}

export type ValidationResult =
  | { ok: true; lead: NormalisedLead; warnings: RowIssue[] }
  | { ok: false; issues: RowIssue[] };

function error(code: RowIssue["code"], field: string | null, message: string): RowIssue {
  return { severity: "error", code, field, message };
}

function warning(
  code: RowIssue["code"],
  field: string | null,
  message: string,
): RowIssue {
  return { severity: "warning", code, field, message };
}

/**
 * Reports a record whose cell count disagrees with the header.
 *
 * Extra cells that are *empty* are a trailing-comma artefact and only warn.
 * Extra cells with content mean the row is misaligned — every value after the
 * offending column is under the wrong header — so the row is rejected rather
 * than imported with, say, a phone number in the job-title field.
 */
export function checkShape(cells: readonly string[], headerCount: number): RowIssue[] {
  if (cells.length === headerCount) return [];

  if (cells.length < headerCount) {
    return [
      warning(
        "too_few_columns",
        null,
        `Row has ${cells.length} columns but the header has ${headerCount}. Missing values were treated as blank.`,
      ),
    ];
  }

  const extras = cells.slice(headerCount);
  const hasContent = extras.some((cell) => cell.trim().length > 0);
  const issue = hasContent ? error : warning;

  return [
    issue(
      "too_many_columns",
      null,
      hasContent
        ? `Row has ${cells.length} columns but the header has ${headerCount}, and the extra columns contain data — the row is misaligned, so its values would land under the wrong fields.`
        : `Row has ${cells.length} columns but the header has ${headerCount}. The extras were empty and were ignored.`,
    ),
  ];
}

/**
 * Normalises and validates one prospect.
 *
 * @param carried Issues already found for this row (shape problems from
 *   {@link checkShape}), folded into the result so the caller reports once.
 */
export function normaliseRawLead(
  raw: RawLead,
  carried: readonly RowIssue[] = [],
): ValidationResult {
  const issues: RowIssue[] = [...carried];

  // --- Identity ------------------------------------------------------------
  let firstName = normaliseText(raw.firstName);
  let lastName = normaliseText(raw.lastName);
  if (!firstName && !lastName) {
    const split = splitFullName(raw.fullName);
    firstName = split.firstName;
    lastName = split.lastName;
  }

  let email: string | null = null;
  const rawEmail = normaliseText(raw.email);
  if (rawEmail) {
    email = normaliseEmail(rawEmail);
    if (!email) {
      issues.push(
        error("invalid_email", "email", `“${rawEmail}” is not a valid email address.`),
      );
    }
  }

  let linkedinUrl: string | null = null;
  const rawLinkedIn = normaliseText(raw.linkedinUrl);
  if (rawLinkedIn) {
    linkedinUrl = normaliseLinkedInUrl(rawLinkedIn);
    if (!linkedinUrl) {
      issues.push(
        error(
          "invalid_linkedin",
          "linkedinUrl",
          `“${rawLinkedIn}” is not a LinkedIn profile or company URL.`,
        ),
      );
    }
  }

  // --- Company -------------------------------------------------------------
  const rawCompany = raw.company ?? null;
  const companyName = normaliseText(rawCompany?.name);
  // A domain column and a website column describe the same thing; either can be
  // the one the export happened to fill in.
  const domain =
    normaliseDomain(rawCompany?.domain) ?? normaliseDomain(rawCompany?.website);
  const website = normaliseWebsite(rawCompany?.website) ?? normaliseWebsite(domain);

  const rawDomainCell =
    normaliseText(rawCompany?.domain) ?? normaliseText(rawCompany?.website);
  if (rawDomainCell && !domain) {
    issues.push(
      warning(
        "invalid_domain",
        "companyDomain",
        `“${rawDomainCell}” is not a usable domain, so the company was recorded without one.`,
      ),
    );
  }

  // --- Optional fields, warn-and-drop --------------------------------------
  let phone: string | null = null;
  const rawPhone = normaliseText(raw.phone);
  if (rawPhone) {
    phone = normalisePhone(rawPhone);
    if (!phone) {
      issues.push(
        warning(
          "invalid_phone",
          "phone",
          `“${rawPhone}” is not a usable phone number and was left blank.`,
        ),
      );
    }
  }

  // A founding year is only useful to §6's brief if it is actually a year.
  // Warn-and-drop rather than reject: the prospect is still worth contacting,
  // they just contribute one fewer specific fact.
  let foundedYear: number | null = null;
  const rawFoundedYear = normaliseText(rawCompany?.foundedYear);
  if (rawFoundedYear) {
    foundedYear = normaliseFoundedYear(rawFoundedYear);
    if (foundedYear === null) {
      issues.push(
        warning(
          "invalid_founded_year",
          "companyFoundedYear",
          `“${rawFoundedYear}” is not a four-digit year and was left blank.`,
        ),
      );
    }
  }

  let timezone: string | null = null;
  const rawTimezone = normaliseText(raw.timezone);
  if (rawTimezone) {
    timezone = normaliseTimezone(rawTimezone);
    if (!timezone) {
      issues.push(
        warning(
          "invalid_timezone",
          "timezone",
          `“${rawTimezone}” is not an IANA timezone (e.g. Asia/Kolkata) and was left blank.`,
        ),
      );
    }
  }

  // --- Can this row identify anybody? --------------------------------------
  //
  // §3.2 again: a row that names nobody cannot be contacted and cannot be
  // defended. Note this is checked on the *normalised* values, so a row whose
  // only identity was a malformed email fails here as well as above — and the
  // operator sees both reasons, which is more useful than the first alone.
  const identified = Boolean(
    email ?? linkedinUrl ?? ((firstName ?? lastName) && (companyName ?? domain)),
  );
  if (!identified) {
    issues.push(
      error(
        "no_identity",
        null,
        "The row has no email, no LinkedIn URL, and no name-plus-company, so it does not identify a prospect.",
      ),
    );
  }

  const errors = issues.filter((issue) => issue.severity === "error");
  if (errors.length > 0) return { ok: false, issues };

  const company: NormalisedCompany | null =
    (companyName ?? domain)
      ? {
          name: companyName ?? domain,
          domain,
          website,
          industry: normaliseText(rawCompany?.industry),
          sizeBucket: normaliseText(rawCompany?.sizeBucket),
          city: normaliseText(rawCompany?.city),
          country: normaliseText(rawCompany?.country),
          description: normaliseText(rawCompany?.description),
          keywords: [
            ...new Set(
              (rawCompany?.keywords ?? [])
                .map((keyword) => normaliseText(keyword))
                .filter(isString),
            ),
          ],
          foundedYear,
          hiringSignal: normaliseText(rawCompany?.hiringSignal),
          fundingStage: normaliseText(rawCompany?.fundingStage),
          raw: raw.raw ?? null,
        }
      : null;

  // Falls back to the email's domain so that a row with an address but no
  // company column still participates in soft dedupe and company grouping.
  const dedupeDomain = domain ?? (email ? emailDomain(email) : null);

  const lead: NormalisedLead = {
    firstName,
    lastName,
    title: normaliseText(raw.title),
    headline: normaliseText(raw.headline),
    email,
    phone,
    linkedinUrl,
    city: normaliseText(raw.city),
    country: normaliseText(raw.country),
    timezone,
    notes: normaliseText(raw.notes),
    tags: [
      ...new Set((raw.tags ?? []).map((tag) => normaliseText(tag)).filter(isString)),
    ],
    company,
    sourceDetail: normaliseText(raw.sourceDetail),
    dedupe: {
      email,
      linkedinUrl,
      soft: softDedupeKey({ companyDomain: dedupeDomain, firstName, lastName }),
    },
  };

  return { ok: true, lead, warnings: issues };
}

function isString(value: string | null): value is string {
  return value !== null;
}
