/**
 * Pulls a phone number and a neighbourhood out of an Instagram bio.
 *
 * Deliberately pure, for the same reason `serp.ts` is: everything here operates
 * on a string some other module fetched, which is what makes it testable without
 * a browser and what keeps a bad extraction a parser bug rather than a scraper
 * bug.
 *
 * ## Why mine at all
 *
 * A Maps-sourced lead arrives with an area and a phone attached. An
 * Instagram-sourced one arrives with a handle, a bio, and the city the *search*
 * was pointed at — so "Police Bazar" and "+91 70850 55299" exist nowhere in the
 * pipeline unless they are read out of the prose the business wrote about
 * itself. Business accounts publish both constantly, because publishing them is
 * the point of having the account.
 *
 * ## The standard both functions are held to
 *
 * A blank column beats a wrong one. Everything below returns `null` rather than
 * guessing, and the guards exist because the failure mode here is not "we missed
 * one" — it is an operator dialling a number that was actually a price, or
 * routing a morning around a neighbourhood that was actually a hashtag. Recall
 * is worth trading away for that; a bio the miner declines to read still shows
 * its business, its maps link and its web status.
 */

/* -------------------------------------------------------------------------
 * Phone numbers
 * ---------------------------------------------------------------------- */

/**
 * Runs of digits with the punctuation people actually type between them.
 *
 * Intentionally loose — the filtering happens in {@link minePhone} against the
 * digit count, not here. A regex tight enough to reject a follower count would
 * also reject `+91 70850-55299` and `(555) 123 4567`, which are the two shapes
 * this most needs to catch.
 */
const CANDIDATE = /\+?\(?\s*\d[\d\s().\-–—/]{6,}\d/g;

/**
 * Phone-number lengths that exist in the world.
 *
 * E.164 caps a subscriber number at 15 digits and no national scheme goes below
 * 7. Those two bounds do almost all the work of separating a number from the
 * other digits in a bio: follower counts, "since 2019", "50% off", "5⭐",
 * postcodes and prices all fall outside them.
 */
const MIN_DIGITS = 7;
const MAX_DIGITS = 15;

/**
 * Words that mean the digits after them are not a phone number.
 *
 * Checked against the run-up to the match rather than the match itself, because
 * the number in "WhatsApp 70850 55299" and the number in "over 70850 happy
 * customers" are character-for-character identical and only the preceding word
 * tells them apart.
 */
const NOT_A_PHONE =
  /\b(?:followers?|following|posts?|likes?|views?|subscribers?|clients?|customers?|reviews?|rated|rating|stars?|off|discount|since|est|estd|established|₹|rs\.?|inr|usd|eur|gbp|price|from|only|starting)\s*$/i;

/**
 * Currency and percent signs immediately after the digits.
 *
 * The mirror of {@link NOT_A_PHONE} for the suffix side: "5000/- onwards" and
 * "1234567 followers" are both disqualified by what *follows* them.
 */
const NOT_A_PHONE_AFTER = /^\s*(?:%|\/-|\+?\s*(?:followers?|posts?|likes?|reviews?|off))/i;

/**
 * A phone number as the business published it, or `null`.
 *
 * The returned string is trimmed of surrounding punctuation but otherwise
 * verbatim. Normalising to E.164 was considered and rejected: a bare ten-digit
 * number carries no country, the search's `place` is a free-text string that may
 * be a city or a state or a country, and inferring `+1` from "California" would
 * be right often enough to be trusted and wrong often enough to matter. The
 * digits the business wrote are the digits the operator dials.
 */
export function minePhone(bio: string | null | undefined): string | null {
  const text = (bio ?? "").trim();
  if (!text) return null;

  for (const match of text.matchAll(CANDIDATE)) {
    const raw = match[0];
    const index = match.index;

    const digits = raw.replace(/\D/g, "");
    if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) continue;

    // A leading `+` is near-proof of a phone number, so it is allowed to skip
    // the context checks — nothing else in a bio is written that way.
    if (!raw.trimStart().startsWith("+")) {
      const before = text.slice(Math.max(0, index - 24), index);
      if (NOT_A_PHONE.test(before)) continue;
      if (NOT_A_PHONE_AFTER.test(text.slice(index + raw.length))) continue;
      // A date range or a measurement: "2019-2024", "10.5.2023".
      if (/^\d{4}\s*[-–—]\s*\d{4}$/.test(raw.trim())) continue;
    }

    return raw.trim().replace(/^[\s.\-–—/]+|[\s.\-–—/]+$/g, "");
  }

  return null;
}

/* -------------------------------------------------------------------------
 * Neighbourhoods
 * ---------------------------------------------------------------------- */

/**
 * How a business signals its location in a bio, in the two forms that actually
 * occur.
 *
 * The pin emoji is overwhelmingly the commonest and is why this works at all —
 * it is a convention Instagram bios adopted on their own, and it marks the
 * location unambiguously in a line of text that is otherwise prose.
 */
const PIN =
  // Alternation, not a character class. `[📍🗺️]` looks equivalent and is not:
  // `🗺️` is `🗺` followed by U+FE0F, and inside a class those become two
  // independent members — so the class matches a *bare variation selector*,
  // which appears in a huge share of Instagram bios as invisible punctuation
  // after an emoji. Against real scraped data that made "️ Residential and
  // Commercial Cleaning" match, and "Residential" became a neighbourhood.
  /(?:📍|📌|🏠|🏡|🗺️?)[\s|:•\-–—]*([^\n|·•,]{2,60})/u;
const PREPOSITION =
  /\b(?:based\s+in|located\s+in|located\s+at|serving|we\s+serve|visit\s+us\s+at|find\s+us\s+(?:at|in)|now\s+(?:in|at)|studio\s+in|clinic\s+in|salon\s+in)\s+([^\n|·•,.]{2,60})/i;

/**
 * Words that can open the text after a pin without it being a location.
 *
 * Two kinds, both found in real bios on the first pass over live data:
 *
 *  - **Lead-ins.** "📍 Serving Bay Area" — the place is there, the first word is
 *    not part of it. These are stripped and what follows is kept.
 *  - **Calls to action.** "…located in Antioch, CA📍 Give us a call" — the pin
 *    is decoration in front of an instruction, and there is no location after it
 *    at all. These reject the whole match.
 *
 * The distinction matters: stripping a CTA verb would leave "us a call" and
 * confidently file a business under it.
 */
const LEAD_IN = /^(?:serving|serves|servicing|located\s+(?:in|at)|based\s+in|in|at|near|around)\s+/i;
const CALL_TO_ACTION =
  /^(?:give|call|book|visit|email|e-mail|dm|message|text|order|shop|click|tap|follow|send|get|see|check|contact|whatsapp|swipe|link|open|come|drop|ask|hit|grab)\b/i;

/**
 * Text that looks like a location but is not one.
 *
 * A pin emoji is used for a street address as often as for a neighbourhood, and
 * an address is not what this column is for — the board groups by area, and
 * "Shop 4, 2nd Floor" is a group of one. Handles, URLs and hashtags follow pins
 * too, and none of them is a place.
 */
const NOT_AN_AREA =
  /^(?:@|#|https?:|www\.|\d+\s*(?:st|nd|rd|th)\b|(?:shop|flat|unit|suite|no\.?|#)\s*\d)/i;

/**
 * Articles and quantifiers, which place names do not begin with.
 *
 * One cheap test that disposes of the whole class of prose the preposition
 * pattern otherwise swallows — "serving the entire greater metropolitan region",
 * "based in all of North India". A neighbourhood is a proper noun; it starts
 * with itself.
 */
const NOT_A_PROPER_NOUN = /^(?:the|a|an|all|any|every|entire|whole|our|your|most|both)\b/i;

/**
 * Trailing decoration people put after a place name.
 *
 * Includes emoji: "📍| SoCal 🏝️" is a real bio, the island is not part of the
 * name, and an area column reading "SoCal 🏝️" would never group with the
 * "SoCal" mined from the account next to it.
 */
const TRAILING_NOISE = /[\s\-–—·•|,.:;\p{Extended_Pictographic}️‍]+$/u;

/**
 * Where the place name ends and the next clause begins.
 *
 * Bios do not punctuate. "based in Demthring since 2019" and "📍 Bandra West
 * open 7 days" are one run of text with no comma in sight, and without this the
 * captured "area" is the rest of the sentence. Cutting on the words that start
 * the *next* thing a business says is more reliable than trying to describe what
 * a place name looks like — place names look like anything.
 */
const CLAUSE_BREAK =
  /\s+(?:since|est\.?|estd|established|serving|serves|open|opens|opening|call|calls|dm|dms|whatsapp|book|booking|bookings|appointments?|order|orders|delivery|available|now|only|and|&|for|we|our)\b.*$/i;

/**
 * The neighbourhood a bio names, or `null`.
 *
 * @param bio   The account's bio text.
 * @param place What the search was pointed at — "Shillong", "California".
 *
 * `place` is passed in for one reason: to be *subtracted*. A bio reading
 * "📍 Shillong" has told us nothing the row did not already record, and
 * repeating the city in the area column would give the board a group named after
 * the tab it already sits under. Only a location narrower than the search
 * survives, which is exactly the case the column exists to capture.
 */
export function mineArea(
  bio: string | null | undefined,
  place: string | null | undefined,
): string | null {
  const text = (bio ?? "").trim();
  if (!text) return null;

  // Both patterns are tried and each is validated on its own, rather than
  // picking whichever matched first and validating that. A bio ending
  // "…located in Antioch, CA📍 Give us a call" matches both — the pin, on the
  // call to action, and the preposition, on the town — and taking the pin
  // because it appears first would throw away the only location in the string.
  for (const pattern of [PIN, PREPOSITION]) {
    const found = pattern.exec(text)?.[1];
    if (!found) continue;
    const area = cleanArea(found, place);
    if (area) return area;
  }

  return null;
}

/** Trims one candidate down to a place name, or rejects it. */
function cleanArea(found: string, place: string | null | undefined): string | null {
  // A call to action is rejected before anything is stripped: "Give us a call"
  // has no location in it, and trimming the verb would leave "us a call".
  if (CALL_TO_ACTION.test(found.trim())) return null;

  let area = found
    .trim()
    .replace(LEAD_IN, "")
    .replace(CLAUSE_BREAK, "")
    .replace(TRAILING_NOISE, "");

  // Re-checked after stripping: "📍 Serving the whole of Kerala" only reveals
  // its article once "Serving" is gone.
  if (CALL_TO_ACTION.test(area)) return null;
  if (NOT_AN_AREA.test(area)) return null;
  if (NOT_A_PROPER_NOUN.test(area)) return null;

  // "Police Bazar, Shillong" — keep the part that is not the city we searched.
  const city = (place ?? "").trim().toLowerCase();
  if (city) {
    const withoutCity = area
      .split(/\s*[,/]\s*/)
      .filter((part) => part.trim().toLowerCase() !== city)
      .join(", ")
      .replace(TRAILING_NOISE, "");
    // If stripping the city left nothing, the bio only named the city — which
    // the row already knows. That is a `null`, not an empty string.
    if (!withoutCity) return null;
    area = withoutCity;
  }

  // Long enough to be prose rather than a place name. "We serve the entire
  // greater metropolitan region and surrounding districts" is a sentence.
  if (area.length < 2 || area.length > 40) return null;
  if (area.split(/\s+/).length > 5) return null;

  return area;
}

/**
 * Both fields for one bio.
 *
 * Returned as a pair because both callers — the scraper's save path and the
 * backfill — want both, and because a single entry point is one place to add a
 * third field rather than two call sites to keep in step.
 */
export function mineBio(
  bio: string | null | undefined,
  place: string | null | undefined,
): { phone: string | null; area: string | null } {
  return { phone: minePhone(bio), area: mineArea(bio, place) };
}
