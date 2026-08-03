/**
 * Canonical forms for the fields dedupe and suppression are decided on.
 *
 * Dedupe is only as good as the normalisation feeding it: `Ops@Example.com `,
 * `<ops@example.com>` and `ops@example.com` are one prospect, and
 * `linkedin.com/in/jane-doe?trk=search` and
 * `https://www.linkedin.com/in/jane-doe/` are one profile. If these are not
 * folded to a single form before the unique index sees them, the index will
 * happily store all four and the operator will email the same person four
 * times.
 *
 * Every function here is pure and total — it returns `null` for input it cannot
 * canonicalise rather than throwing, because the caller's job is to turn that
 * into a per-row report, not to abort the file.
 */

/** Collapses runs of whitespace and trims. Empty becomes `null`. */
export function normaliseText(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Deliberately conservative. Full RFC 5322 accepts addresses no mail provider
 * will route, and this check exists to keep unsendable rows out of the
 * database, not to be spec-complete.
 */
const EMAIL_PATTERN = /^[^\s@,;<>"]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9-]+)+$/i;

/**
 * Canonicalises an address, or returns `null` if it is not one.
 *
 * Lowercased in full. The local part is technically case-sensitive per RFC
 * 5321, but no provider in practice treats it that way, and the `citext`
 * column plus its unique index already fold case — normalising here keeps the
 * in-batch dedupe agreeing with what the database will decide.
 */
export function normaliseEmail(value: string | null | undefined): string | null {
  const text = normaliseText(value);
  if (!text) return null;

  // `Jane Doe <jane@example.com>` — a mail-client copy-paste, common enough in
  // operator-built spreadsheets to be worth unwrapping rather than rejecting.
  const angled = /<([^>]+)>\s*$/.exec(text);
  const candidate = (angled?.[1] ?? text).trim().toLowerCase();

  if (candidate.length > 254) return null;
  if (!EMAIL_PATTERN.test(candidate)) return null;
  return candidate;
}

/** The domain half of a normalised address. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  return at === -1 ? null : email.slice(at + 1) || null;
}

/**
 * Addresses that reach a function rather than a person.
 *
 * Not rejected — a two-person consultancy genuinely answers `hello@`. Marked
 * `risky` by the verifier so the operator can decide, and so Phase 4 knows not
 * to open with a first name it does not have.
 */
const ROLE_LOCAL_PARTS = new Set([
  "admin",
  "billing",
  "contact",
  "enquiries",
  "hello",
  "help",
  "hi",
  "info",
  "mail",
  "marketing",
  "office",
  "postmaster",
  "sales",
  "support",
  "team",
  "webmaster",
]);

export function isRoleAddress(email: string): boolean {
  const local = email.slice(0, email.indexOf("@"));
  return ROLE_LOCAL_PARTS.has(local);
}

/**
 * Reduces a website or bare domain to its registrable host.
 *
 * `https://WWW.Example.com/about?x=1` and `example.com` both become
 * `example.com`, which is what `companies.domain`'s unique index needs to see
 * for one company not to become three.
 */
export function normaliseDomain(value: string | null | undefined): string | null {
  const text = normaliseText(value);
  if (!text) return null;

  let host = text.toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  host = host.replace(/^[^/@]*@/, "");
  const slash = host.indexOf("/");
  if (slash !== -1) host = host.slice(0, slash);
  host = host.split("?")[0] ?? host;
  host = host.split("#")[0] ?? host;
  host = host.split(":")[0] ?? host;
  host = host.replace(/^www\./, "").replace(/\.+$/, "");

  if (!host || host.length > 253) return null;
  // Must look like a hostname with at least one dot.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9-]+)+$/.test(host)) return null;
  return host;
}

/** Ensures a website is an absolute URL so the UI can link it safely. */
export function normaliseWebsite(value: string | null | undefined): string | null {
  const domain = normaliseDomain(value);
  return domain ? `https://${domain}` : null;
}

/**
 * Reduces a LinkedIn profile URL to one canonical form.
 *
 * §3.1: this is stored as a plain field and opened by the operator in their own
 * browser — the application never fetches it. Canonicalising is purely so the
 * `(workspaceId, linkedinUrl)` unique index catches the same profile arriving
 * with a tracking parameter, a locale subdomain, or no scheme.
 *
 * Only `/in/` and `/company/` paths are recognised. A feed or search URL is not
 * a profile and is rejected rather than stored as though it identified someone.
 */
export function normaliseLinkedInUrl(value: string | null | undefined): string | null {
  const text = normaliseText(value);
  if (!text) return null;

  let candidate = text.toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(candidate)) candidate = `https://${candidate}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }

  // Accepts www., bare, and locale subdomains such as `in.linkedin.com`.
  if (!/(^|\.)linkedin\.com$/.test(url.hostname)) return null;

  const match = /^\/(in|company|school)\/([^/]+)/.exec(url.pathname);
  if (!match) return null;

  const kind = match[1];
  const slug = decodeURIComponent(match[2] ?? "").replace(/\/+$/, "");
  if (!slug) return null;

  return `https://www.linkedin.com/${kind}/${slug}`;
}

/**
 * Keeps digits and a leading `+`.
 *
 * Not parsed to E.164: that needs a region to resolve a national number, and
 * guessing the region from a CSV would silently invent a country code. Phase 6's
 * WhatsApp click-to-chat link is the first thing that needs a real E.164 value,
 * and it can ask then.
 */
export function normalisePhone(value: string | null | undefined): string | null {
  const text = normaliseText(value);
  if (!text) return null;
  const plus = text.trimStart().startsWith("+");
  const digits = text.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  return plus ? `+${digits}` : digits;
}

/** Splits `"Jane Q. Doe"` into first and last. */
export function splitFullName(value: string | null | undefined): {
  firstName: string | null;
  lastName: string | null;
} {
  const text = normaliseText(value);
  if (!text) return { firstName: null, lastName: null };

  // `Doe, Jane` — the ordering spreadsheets and CRMs export.
  const comma = text.indexOf(",");
  if (comma > 0) {
    return {
      firstName: normaliseText(text.slice(comma + 1)),
      lastName: normaliseText(text.slice(0, comma)),
    };
  }

  const parts = text.split(" ");
  if (parts.length === 1) return { firstName: text, lastName: null };
  return {
    firstName: parts[0] ?? null,
    lastName: normaliseText(parts.slice(1).join(" ")),
  };
}

/**
 * Accepts an IANA zone identifier, and only that.
 *
 * `Intl.DateTimeFormat` is necessary but not sufficient: ICU also resolves
 * legacy abbreviations, so `IST` is "valid" — while meaning Indian, Israel, or
 * Irish Standard Time depending on who typed it. §3.3 sends "in the *lead's*
 * timezone where known", and a three-letter guess that lands five and a half
 * hours out is worse than the honest fallback to the mailbox zone. Requiring a
 * `Region/City` identifier (or literal `UTC`) is what makes "known" mean known.
 */
export function normaliseTimezone(value: string | null | undefined): string | null {
  const text = normaliseText(value);
  if (!text) return null;
  if (
    text !== "UTC" &&
    !/^[A-Za-z_+-]+\/[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)?$/.test(text)
  ) {
    return null;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: text });
    return text;
  } catch {
    return null;
  }
}

/**
 * A four-digit founding year, or `null`.
 *
 * Exports put all sorts of things in this column — `1998.0` from a spreadsheet
 * that decided it was a float, `"n/a"`, a full date, an empty string. Only a
 * plausible year survives, because §6's brief states this as fact to a stranger
 * ("you've been at this since 1998") and being wrong there is worse than being
 * silent.
 *
 * The upper bound is next year, not this one: companies announce themselves
 * slightly ahead of incorporating, and a dataset built in December carries a
 * few. Anything further out is a typo or a different number entirely.
 */
export function normaliseFoundedYear(value: string | null | undefined): number | null {
  const text = normaliseText(value);
  if (!text) return null;

  const match = /^(\d{4})(?:\.0+)?$/.exec(text);
  if (!match?.[1]) return null;

  const year = Number(match[1]);
  if (year < 1600 || year > new Date().getFullYear() + 1) return null;
  return year;
}

/**
 * §4's soft dedupe key: `(companyDomain, lower(firstName || lastName))`.
 *
 * Surfaced in the import preview as "possible duplicate" rather than enforced,
 * because two people with the same name at one company is unusual but real, and
 * refusing the second one would be the system overruling the operator on a
 * judgement it cannot make.
 *
 * @returns `null` when there is not enough to judge on — a name with no company
 *   matches half the world and is not evidence of anything.
 */
export function softDedupeKey(input: {
  companyDomain: string | null;
  firstName: string | null;
  lastName: string | null;
}): string | null {
  if (!input.companyDomain) return null;
  const name = `${input.firstName ?? ""}${input.lastName ?? ""}`
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  if (name.length < 3) return null;
  return `${input.companyDomain}|${name}`;
}
