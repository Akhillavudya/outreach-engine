/**
 * The IANA timezone a provider's two-letter country code implies.
 *
 * ## Why this exists
 *
 * `leads.timezone` is the field that decides *what hour it is where the
 * recipient works*. `resolveTimezone` (`src/server/sending/window.ts:30`) reads
 * it and falls back to the mailbox's zone when it is null, so a lead imported
 * without one is sent to as though they sat in the same city as the mailbox.
 * For a domestic list that is harmless — it is the same zone either way. For a
 * list of London companies written to from an `Asia/Kolkata` mailbox it is the
 * difference between arriving at 09:30 their morning and arriving at 04:00.
 *
 * Hunter's `domain-search` answers with the company's country (`"GB"`, `"IN"`)
 * and nothing finer, so a country is the most precise thing there is to map
 * from. That is the whole scope of this file.
 *
 * ## The compromise, stated plainly
 *
 * A country is not a timezone. For the roughly thirty single-zone countries
 * below the mapping is exact; for the handful that span several — the US,
 * Canada, Australia, Brazil, Russia, Mexico, Indonesia — it names the zone
 * holding most of the country's commercial activity and is therefore a *guess*
 * that can be out by up to five hours. A guess is still a large improvement on
 * the fallback, which is out by the whole distance to the mailbox, but it is
 * why the US entry is `America/New_York` rather than anything cleverer: a lead
 * that needs to be exact wants its `timezone` column set from a city, and the
 * CSV importer already accepts one.
 *
 * Nothing here is a political statement about borders; it is a lookup table for
 * deciding when to send an email.
 */

/**
 * Countries whose commercial life sits in one zone, plus the seven that do not
 * and are mapped to their principal business zone.
 *
 * Deliberately not exhaustive. An unlisted country returns null, which leaves
 * the lead on the mailbox's zone — the behaviour before this file existed — and
 * that is the right failure: inventing a zone for a country nobody checked
 * would send mail at an hour chosen by a typo.
 */
const ZONE_BY_COUNTRY: Readonly<Record<string, string>> = {
  // --- Europe: single-zone, so these are exact -----------------------------
  GB: "Europe/London",
  IE: "Europe/Dublin",
  PT: "Europe/Lisbon",
  IS: "Atlantic/Reykjavik",
  FR: "Europe/Paris",
  DE: "Europe/Berlin",
  NL: "Europe/Amsterdam",
  BE: "Europe/Brussels",
  LU: "Europe/Luxembourg",
  CH: "Europe/Zurich",
  AT: "Europe/Vienna",
  ES: "Europe/Madrid",
  IT: "Europe/Rome",
  MT: "Europe/Malta",
  DK: "Europe/Copenhagen",
  SE: "Europe/Stockholm",
  NO: "Europe/Oslo",
  FI: "Europe/Helsinki",
  PL: "Europe/Warsaw",
  CZ: "Europe/Prague",
  SK: "Europe/Bratislava",
  HU: "Europe/Budapest",
  SI: "Europe/Ljubljana",
  HR: "Europe/Zagreb",
  RO: "Europe/Bucharest",
  BG: "Europe/Sofia",
  GR: "Europe/Athens",
  CY: "Asia/Nicosia",
  EE: "Europe/Tallinn",
  LV: "Europe/Riga",
  LT: "Europe/Vilnius",
  UA: "Europe/Kyiv",
  TR: "Europe/Istanbul",

  // --- Asia-Pacific and Middle East: single-zone ---------------------------
  IN: "Asia/Kolkata",
  SG: "Asia/Singapore",
  HK: "Asia/Hong_Kong",
  JP: "Asia/Tokyo",
  KR: "Asia/Seoul",
  MY: "Asia/Kuala_Lumpur",
  TH: "Asia/Bangkok",
  VN: "Asia/Ho_Chi_Minh",
  PH: "Asia/Manila",
  PK: "Asia/Karachi",
  BD: "Asia/Dhaka",
  LK: "Asia/Colombo",
  NP: "Asia/Kathmandu",
  AE: "Asia/Dubai",
  SA: "Asia/Riyadh",
  QA: "Asia/Qatar",
  IL: "Asia/Jerusalem",
  NZ: "Pacific/Auckland",

  // --- Africa and the Americas: single-zone --------------------------------
  ZA: "Africa/Johannesburg",
  NG: "Africa/Lagos",
  KE: "Africa/Nairobi",
  EG: "Africa/Cairo",
  MA: "Africa/Casablanca",
  AR: "America/Argentina/Buenos_Aires",
  CL: "America/Santiago",
  CO: "America/Bogota",
  PE: "America/Lima",

  /*
   * --- Multi-zone: the principal business zone, and a real approximation ---
   *
   * Each of these spans several zones, so the entry is the one holding the
   * largest share of commercial activity. Worst-case error in hours, against a
   * company at the far edge of the country: US 3, CA 4.5, AU 3, BR 2, RU 9,
   * MX 2, ID 2, CN 0 (China runs one legal zone nationwide).
   */
  US: "America/New_York",
  CA: "America/Toronto",
  AU: "Australia/Sydney",
  BR: "America/Sao_Paulo",
  MX: "America/Mexico_City",
  RU: "Europe/Moscow",
  ID: "Asia/Jakarta",
  CN: "Asia/Shanghai",
};

/**
 * `"gb"` → `"Europe/London"`. Anything unrecognised → `null`.
 *
 * Accepts the code in any case and with surrounding whitespace, because it
 * arrives from a provider's JSON rather than from a form. Only two-letter
 * codes are considered: a full country *name* is deliberately not matched, so
 * that a provider which starts answering `"United Kingdom"` fails visibly as a
 * missing timezone instead of being half-handled by a name table that would
 * then need maintaining in two spellings.
 */
export function timezoneForCountry(country: string | null | undefined): string | null {
  if (!country) return null;
  const code = country.trim().toUpperCase();
  if (code.length !== 2) return null;
  return ZONE_BY_COUNTRY[code] ?? null;
}
