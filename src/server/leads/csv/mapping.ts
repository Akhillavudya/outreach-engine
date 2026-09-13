import { z } from "zod";

import type { RawLead } from "../sources/types";
import type { CsvRecord } from "./parse";

/**
 * Column mapping: which CSV column feeds which lead field.
 *
 * The operator always confirms the mapping — {@link autoMapColumns} only
 * proposes one. Auto-detection that silently guessed wrong would put phone
 * numbers in the `title` column of a few hundred rows and nobody would notice
 * until the first message went out addressed to "+91 98…".
 */

/** Every field a CSV column can be pointed at. `ignore` is a real choice. */
export const LEAD_FIELDS = [
  "firstName",
  "lastName",
  "fullName",
  "email",
  "title",
  "headline",
  "phone",
  "linkedinUrl",
  "companyName",
  "companyDomain",
  "companyWebsite",
  "companyIndustry",
  "companySize",
  "companyDescription",
  "companyKeywords",
  "companyFoundedYear",
  "companyHiringSignal",
  "companyFundingStage",
  "city",
  "country",
  "timezone",
  "notes",
  "tags",
  "rawContext",
  "ignore",
] as const;

export type LeadField = (typeof LEAD_FIELDS)[number];

export const leadFieldSchema = z.enum(LEAD_FIELDS);

/**
 * `columnMapping[i]` is the field that CSV column `i` feeds.
 *
 * Positional rather than keyed by header name: duplicate and blank headers are
 * ordinary in exported files, and a `Record<headerName, field>` cannot address
 * the second of two columns both called "Email".
 */
export const columnMappingSchema = z.array(leadFieldSchema);

export type ColumnMapping = z.infer<typeof columnMappingSchema>;

/** Human labels for the mapping UI. */
export const LEAD_FIELD_LABELS: Record<LeadField, string> = {
  firstName: "First name",
  lastName: "Last name",
  fullName: "Full name",
  email: "Email",
  title: "Job title",
  headline: "Headline",
  phone: "Phone",
  linkedinUrl: "LinkedIn URL",
  companyName: "Company",
  companyDomain: "Company domain",
  companyWebsite: "Company website",
  companyIndustry: "Industry",
  companySize: "Company size",
  companyDescription: "Company description",
  companyKeywords: "Keywords / technologies",
  companyFoundedYear: "Founded year",
  companyHiringSignal: "Hiring for",
  companyFundingStage: "Stage / funding",
  city: "City",
  country: "Country",
  timezone: "Timezone",
  notes: "Notes",
  tags: "Tags",
  rawContext: "— Keep as context —",
  ignore: "— Don't import —",
};

/**
 * Header spellings seen in real exports, per field.
 *
 * Matched after {@link normaliseHeader} strips punctuation and case, so
 * `"Company Name"`, `company_name` and `COMPANYNAME` all reduce to
 * `companyname` and need one entry.
 */
const HEADER_ALIASES: Record<
  Exclude<LeadField, "ignore" | "rawContext">,
  readonly string[]
> = {
  firstName: ["firstname", "first", "givenname", "forename", "fname", "vorname"],
  lastName: ["lastname", "last", "surname", "familyname", "lname", "nachname"],
  fullName: ["fullname", "name", "contactname", "personname", "leadname", "contact"],
  email: [
    "email",
    "emailaddress",
    "workemail",
    "businessemail",
    "primaryemail",
    "mail",
    "emailid",
    "epost",
  ],
  title: ["title", "jobtitle", "position", "role", "designation", "jobrole"],
  /**
   * `headline` used to be an alias of `title`, which put the wrong value in the
   * field the email's opening line is built from: "VP Marketing" is a job,
   * "helping DTC brands stop leaking revenue at checkout" is a person saying
   * what they care about. Exports carry both columns, and only the second is a
   * fact §6's gate can count — see `DECISIONS.md` D18.
   */
  headline: ["headline", "linkedinheadline", "personheadline", "profileheadline"],
  phone: [
    "phone",
    "phonenumber",
    "mobile",
    "mobilenumber",
    "telephone",
    "tel",
    "contactnumber",
    "whatsapp",
    "cell",
  ],
  linkedinUrl: [
    "linkedin",
    "linkedinurl",
    "linkedinprofile",
    "linkedinlink",
    "profileurl",
    "linkedinprofileurl",
    "personlinkedinurl",
  ],
  companyName: [
    "company",
    "companyname",
    "organisation",
    "organization",
    "employer",
    "account",
    "accountname",
    "businessname",
    "firm",
  ],
  companyDomain: ["domain", "companydomain", "websitedomain", "emaildomain"],
  companyWebsite: ["website", "companywebsite", "url", "site", "weburl", "homepage"],
  companyIndustry: ["industry", "sector", "vertical", "companyindustry", "category"],
  companySize: [
    "companysize",
    "size",
    "employees",
    "employeecount",
    "headcount",
    "numemployees",
    "employeerange",
  ],
  /*
   * Deliberately narrow. `notes` already claims the ambiguous spellings
   * ("description", "about"), and both feed §6's brief as specific facts, so
   * there is nothing to win by fighting it for them — only a regression to
   * cause. These are the unambiguous company-level spellings, which is what an
   * Apollo export actually emits.
   */
  companyDescription: [
    "shortdescription",
    "seodescription",
    "companydescription",
    "companyshortdescription",
    "companyoverview",
  ],
  companyKeywords: [
    "keywords",
    "companykeywords",
    "technologies",
    "companytechnologies",
    "techstack",
    "technology",
  ],
  companyFoundedYear: [
    "foundedyear",
    "founded",
    "yearfounded",
    "companyfoundedyear",
    "inceptionyear",
  ],
  /*
   * The two columns an operator building a founder list writes by hand. No
   * provider emits them, so the aliases are the spellings a person types into
   * a spreadsheet header rather than anything seen in an export.
   */
  companyHiringSignal: [
    "hiring",
    "hiringfor",
    "hiringsignal",
    "roles",
    "openroles",
    "openings",
    "jobposting",
    "rolesopen",
  ],
  companyFundingStage: [
    "stage",
    "funding",
    "fundingstage",
    "companystage",
    "round",
    "lastround",
    "raised",
  ],
  city: ["city", "town", "location", "locality", "personcity"],
  country: ["country", "countryname", "personcountry", "region"],
  timezone: ["timezone", "tz", "ianatimezone", "timezoneid"],
  notes: ["notes", "note", "comment", "comments", "description", "about", "research"],
  tags: ["tags", "tag", "labels", "segment", "list", "lists"],
};

/** Lowercases and strips everything that varies between exports. */
export function normaliseHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Proposes a mapping from header names.
 *
 * A field is claimed by at most one column — the first that matches. Without
 * that rule a file with both `Name` and `First Name` would map two columns to
 * `fullName`, and the second would silently overwrite the first.
 *
 * `city` and `country` are exceptions worth noting: a file often carries both a
 * person's and a company's location. Only one pair is modelled per §4, and the
 * person's is the one that matters for §3.3's sending window, so the first
 * match wins and the operator can repoint it.
 */
export function autoMapColumns(headers: readonly string[]): ColumnMapping {
  const claimed = new Set<LeadField>();

  return headers.map((header) => {
    const key = normaliseHeader(header);
    if (!key) return "ignore";

    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      const typed = field as Exclude<LeadField, "ignore" | "rawContext">;
      if (claimed.has(typed)) continue;
      if (!aliases.includes(key)) continue;
      claimed.add(typed);
      return typed;
    }
    return "ignore";
  });
}

/**
 * Whether a mapping can produce identifiable leads at all.
 *
 * The rule is one line of §3.2's spirit: a row that identifies nobody cannot be
 * contacted and cannot be defended, so importing it is pure noise. An email, a
 * LinkedIn profile, or a name plus a company are the three ways a row can carry
 * an identity; requiring at least one of those *columns* to be mapped catches
 * the whole-file mistake before 5,000 useless rows are created.
 */
export function mappingProblems(mapping: ColumnMapping): string[] {
  const mapped = new Set(mapping);
  const problems: string[] = [];

  const identifies =
    mapped.has("email") ||
    mapped.has("linkedinUrl") ||
    ((mapped.has("fullName") || mapped.has("firstName")) &&
      (mapped.has("companyName") ||
        mapped.has("companyDomain") ||
        mapped.has("companyWebsite")));

  if (!identifies) {
    problems.push(
      "Map at least an Email or a LinkedIn URL column — or a name column together with a company column. Without one of those a row identifies nobody.",
    );
  }

  if (mapped.has("fullName") && (mapped.has("firstName") || mapped.has("lastName"))) {
    problems.push(
      "Full name is mapped alongside First/Last name. First and Last take precedence; set the Full name column to “Don't import” if that is not what you want.",
    );
  }

  return problems;
}

/** Splits a tags cell on the separators spreadsheets actually use. */
function parseTags(value: string): string[] {
  return value
    .split(/[;,|]/)
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

/**
 * Projects one CSV record through the mapping into a {@link RawLead}.
 *
 * Nothing is normalised or validated here — that is the next stage. This step
 * only decides which cell means what, and it must not lose a value: an
 * unexpected extra cell is left for the validator to report as a shape error.
 *
 * @param sourceDetail Provenance recorded on the lead, e.g. `"leads.csv:42"`.
 * @param headers Header cells, used to name `rawContext` columns. Optional
 *   because the field is opt-in; a column kept as context without a header name
 *   falls back to its position, which is still better than dropping it.
 */
export function mapRecord(
  record: CsvRecord,
  mapping: ColumnMapping,
  sourceDetail: string,
  headers: readonly string[] = [],
): RawLead {
  const lead: RawLead = { sourceDetail };
  const company: NonNullable<RawLead["company"]> = {};
  const tags: string[] = [];
  const context: Record<string, string> = {};
  let hasCompany = false;

  for (let i = 0; i < mapping.length; i += 1) {
    const field = mapping[i];
    if (!field || field === "ignore") continue;

    const cell = record.cells[i];
    if (cell === undefined) continue;
    const value = cell.trim();
    if (value.length === 0) continue;

    switch (field) {
      case "firstName":
        lead.firstName = value;
        break;
      case "lastName":
        lead.lastName = value;
        break;
      case "fullName":
        lead.fullName = value;
        break;
      case "email":
        lead.email = value;
        break;
      case "title":
        lead.title = value;
        break;
      case "headline":
        lead.headline = value;
        break;
      case "phone":
        lead.phone = value;
        break;
      case "linkedinUrl":
        lead.linkedinUrl = value;
        break;
      case "city":
        lead.city = value;
        break;
      case "country":
        lead.country = value;
        break;
      case "timezone":
        lead.timezone = value;
        break;
      case "notes":
        lead.notes = value;
        break;
      case "tags":
        tags.push(...parseTags(value));
        break;
      case "companyName":
        company.name = value;
        hasCompany = true;
        break;
      case "companyDomain":
        company.domain = value;
        hasCompany = true;
        break;
      case "companyWebsite":
        company.website = value;
        hasCompany = true;
        break;
      case "companyIndustry":
        company.industry = value;
        hasCompany = true;
        break;
      case "companySize":
        company.sizeBucket = value;
        hasCompany = true;
        break;
      case "companyDescription":
        company.description = value;
        hasCompany = true;
        break;
      case "companyKeywords":
        // Same separators as tags: exports delimit these lists identically.
        company.keywords = parseTags(value);
        hasCompany = true;
        break;
      case "companyFoundedYear":
        // Left as the raw cell. This function decides what a cell *means*;
        // deciding whether "n/a" is a year is the validator's job, and it has
        // somewhere to report the answer.
        company.foundedYear = value;
        hasCompany = true;
        break;
      case "companyHiringSignal":
        company.hiringSignal = value;
        hasCompany = true;
        break;
      case "companyFundingStage":
        company.fundingStage = value;
        hasCompany = true;
        break;
      case "rawContext":
        context[headers[i]?.trim() || `column ${i + 1}`] = value;
        break;
    }
  }

  if (hasCompany) lead.company = company;
  if (tags.length > 0) lead.tags = tags;
  // Lands on `companies.raw`, so it survives only alongside a company — which
  // is right: this is context *about the business*, and there is nothing to
  // attach it to otherwise.
  if (Object.keys(context).length > 0) lead.raw = context;
  return lead;
}
