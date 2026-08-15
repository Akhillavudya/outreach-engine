/**
 * Turns a search result into an Instagram prospect.
 *
 * Deliberately pure. Everything here operates on strings that some *other*
 * module pulled out of a page, which is what makes it unit-testable without a
 * browser — the same split `src/server/leads/validate.ts` uses against CSV
 * cells, and the reason an engine's layout change is a scraper problem rather
 * than a parser problem.
 *
 * ## Two result formats
 *
 * The rich one is Instagram's own `<meta name="description">`, which every
 * engine indexes and DuckDuckGo reproduces verbatim:
 *
 *   `467 Followers, 278 Following, 944 Posts - California Well Done Cleaning
 *    (@californiacleaningservices) on Instagram: "300+ Reviews 5 Rated…"`
 *
 * It carries an exact follower count, the display name, the handle and the bio
 * in one predictable string. That is strictly better than what Google renders
 * for the same account ("460+ followers", bio reflowed into a snippet), so it
 * is tried first.
 *
 * The loose one is a search engine's own prose summary, where the same facts
 * are scattered across a title, a snippet and a stats line in no fixed order.
 * Every field falls back to it, and every field degrades to `null` rather than
 * throwing — borrowed from the Lead Generator's Maps scraper, whose header
 * states the rule plainly: a layout change should cost a blank column, not a
 * failed run.
 */

/**
 * Instagram paths that are not accounts.
 *
 * Without this, `instagram.com/p/Cx4d.../` — a post, which every engine returns
 * plenty of — becomes a prospect whose handle is `p`, and every post in the
 * result set collapses onto that one row via the unique index.
 */
const RESERVED_PATHS = new Set([
  "p",
  "reel",
  "reels",
  "tv",
  "stories",
  "explore",
  // Topic hubs, not accounts. A live scrape returned `instagram.com/popular/`
  // titled "Cleaning Service California • 1.1K reels on Instagram" — it reads
  // exactly like a well-matched business until you try to DM it.
  "popular",
  "topics",
  "locations",
  "accounts",
  "direct",
  "about",
  "developer",
  "legal",
  "directory",
  "privacy",
  "terms",
  "api",
  "graphql",
  "web",
  "session",
  "oauth",
  "challenge",
  "emails",
  "static",
  "ar",
  "s",
]);

/** Instagram's own rules: letters, digits, underscore, full stop, max 30. */
const HANDLE_PATTERN = /^[a-zA-Z0-9._]{1,30}$/;

/* -- the meta-description format ----------------------------------------- */

/** `467 Followers` / `5,958 Followers` / `1.2K Followers`. */
const META_FOLLOWERS = /([\d][\d,.]*)\s*([KMkm])?\s*Followers\b/;

/**
 * `… Posts - California Well Done Cleaning (@handle) on Instagram: "bio"`
 *
 * The name sits between the post count and the parenthesised handle. Anchoring
 * on both ends is what stops a bio containing " - " from being read as a name.
 */
const META_NAME_WITH_BIO =
  /Posts\s*[-–—]\s*(.+?)\s*\(@[a-zA-Z0-9._]+\)\s*on\s+Instagram\s*:/i;

/** The no-bio variant: `… Posts - See Instagram photos and videos from Name (@handle)`. */
const META_NAME_PLAIN =
  /See\s+Instagram\s+photos\s+and\s+videos\s+from\s+(.+?)\s*\(@[a-zA-Z0-9._]+\)/i;

/**
 * The bio, which follows `on Instagram:` and is usually quoted.
 *
 * The closing quote is optional because search engines truncate long snippets
 * mid-sentence — requiring it would drop the bio of exactly the accounts that
 * wrote the most about themselves.
 */
const META_BIO = /on\s+Instagram\s*:\s*["“]?([\s\S]+?)["”]?\s*$/i;

/** Present when the account published no bio at all. Never a bio itself. */
const META_NO_BIO = /See\s+Instagram\s+photos\s+and\s+videos\s+from/i;

/* -- the loose format ----------------------------------------------------- */

/** "460+ followers", "1.3K followers", "15.1K+ followers", "2M followers". */
const LOOSE_FOLLOWERS = /([\d][\d,.]*)\s*([KMkm])?\+?\s*followers/i;

/**
 * The stats preamble some engines prepend to a snippet.
 *
 * Two shapes, needing two patterns because the first is a prefix of the second
 * and a single lazy expression stops at the shorter one:
 *
 *   `1.3K+ followers · 26 following · 72 posts · @handle: "We offer…"`
 *   `500+ followers · Providing a personalised cleaning experience`
 *
 * `[^:]` in the first bounds the search at the handle's colon, so a bio that
 * happens to contain a `·` cannot pull the match past the end of the stats.
 */
const STATS_WITH_HANDLE =
  /^[\d][\d,.]*\s*[KMkm]?\+?\s*followers\b[^:]{0,160}?·\s*@[a-zA-Z0-9._]+\s*:\s*/i;

const STATS_PREFIX =
  /^[\d][\d,.]*\s*[KMkm]?\+?\s*followers\b(?:\s*·\s*[\d][\d,.]*\s*[KMkm]?\+?\s*(?:following|posts)\b)*\s*·?\s*/i;

/** A "Read more" / "More" affordance, glued to the end of the snippet. */
const TRAILING_AFFORDANCE = /\s*(?:Read more|More|…|\.\.\.)\s*$/i;

/** `Instagram · handle` — the source label an engine puts above a result block. */
const ENGINE_PREFIX = /^Instagram\s*[·|—–-]\s*[a-zA-Z0-9._]+\s*/i;

/**
 * A bare domain inside bio text.
 *
 * The leading `(?<![@\w.])` is what stops an Instagram handle mention being
 * read as a website. Observed live: `@icleaning.us` in a bio produced
 * `https://icleaning.us`, because `.us` is a real TLD and nothing marked the
 * `@` as significant. A handle is an account, not a site.
 */
const BIO_URL =
  /(?<![@\w.])((?:https?:\/\/)?(?:www\.)?[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+(?:\/[^\s,)]*)?)/i;

/**
 * A "bio" that is nothing but a link.
 *
 * Observed live: an account with no bio at all yielded the *displayed URL* of
 * its own result — `www.instagram.com/cleaningservicestoca/` — as its bio,
 * because that string is neither a stats line nor Instagram's no-bio
 * placeholder. A real bio is a sentence; a lone token with a dot in it and no
 * whitespace is furniture from the result page.
 */
const BIO_IS_ONLY_A_LINK = /^(?:https?:\/\/)?(?:www\.)?[a-z0-9][\w.-]*\.[a-z]{2,24}\/?\S*$/i;

const NON_WEBSITE_HOSTS = [
  "instagram.com",
  "facebook.com",
  "fb.com",
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "twitter.com",
  "x.com",
  "linkedin.com",
  "wa.me",
  "whatsapp.com",
  "t.me",
  "google.com",
  "goo.gl",
  "duckduckgo.com",
  "bing.com",
];

export interface SerpResult {
  /** The result's link target, as it appeared in the DOM. */
  href: string;
  /** The result's heading, where the scraper found one. */
  title?: string | null;
  /** The result's description element, where the scraper found one. */
  snippet?: string | null;
  /** `innerText` of the whole result block — the fallback for both of the above. */
  blockText?: string | null;
}

export interface ParsedProspect {
  handle: string;
  profileUrl: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  websiteUrl: string | null;
}

/** Collapses runs of whitespace and trims. `null` for anything left empty. */
function clean(value: string | null | undefined): string | null {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text === "" ? null : text;
}

/** "1.3K" → 1300, "5,958" → 5958. */
function toCount(digits: string, unit: string | undefined): number | null {
  const value = Number.parseFloat(digits.replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  const upper = unit?.toUpperCase();
  const multiplier = upper === "M" ? 1_000_000 : upper === "K" ? 1_000 : 1;
  return Math.round(value * multiplier);
}

/**
 * Unwraps a search engine's redirect wrapper.
 *
 * DuckDuckGo routes every result through `duckduckgo.com/l/?uddg=<encoded>`,
 * and Google's logged-out pages still use `/url?q=`. Without this every href
 * would be an engine URL, the Instagram test would fail on all of them, and
 * the run would report "0 profiles" — indistinguishable from a query that
 * genuinely matched nothing.
 */
function unwrapRedirect(href: string): string {
  const match = /[?&](?:uddg|q|url)=([^&]+)/.exec(href);
  if (!match?.[1]) return href;
  if (!/^\/(?:url|l)|^https?:\/\/(?:[a-z0-9-]+\.)?(?:google\.|duckduckgo\.com)/i.test(href)) {
    return href;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return href;
  }
}

/**
 * The account name in an Instagram URL, or `null` if it is not a profile.
 *
 * Exported because the scraper filters links with it before deciding a result
 * block is worth reading at all.
 */
export function handleFromUrl(href: string | null | undefined): string | null {
  const raw = clean(href);
  if (!raw) return null;

  const url = unwrapRedirect(raw);
  const match = /(?:^|\/\/|\.)instagram\.com\/([^/?#]+)/i.exec(url);
  const candidate = match?.[1];
  if (!candidate) return null;

  let handle: string;
  try {
    handle = decodeURIComponent(candidate);
  } catch {
    handle = candidate;
  }
  handle = handle.replace(/^@/, "").trim();

  if (!HANDLE_PATTERN.test(handle)) return null;
  if (RESERVED_PATHS.has(handle.toLowerCase())) return null;
  // A handle cannot be only full stops, and `.` / `..` would form a URL that
  // walks the path rather than naming an account.
  if (!/[a-zA-Z0-9_]/.test(handle)) return null;

  return handle;
}

/**
 * Follower count, from either format. `null` when the text carries none.
 *
 * The meta form is exact (`467 Followers`); the loose form is Instagram's own
 * rounding (`460+ followers`) and the `+` is dropped rather than rounded up.
 * Inventing a more precise number than the source has is how a filter on
 * follower count starts lying.
 */
export function parseFollowers(text: string | null | undefined): number | null {
  const source = clean(text);
  if (!source) return null;

  const meta = META_FOLLOWERS.exec(source);
  if (meta?.[1]) return toCount(meta[1], meta[2]);

  const loose = LOOSE_FOLLOWERS.exec(source);
  if (loose?.[1]) return toCount(loose[1], loose[2]);

  return null;
}

/**
 * The business's own name, as distinct from its handle.
 *
 * The meta format states it unambiguously. The loose format does not: engines
 * write result titles for Instagram profiles four ways, and all four appear in
 * a single page of results —
 *
 *   "Sunny Home Cleaning LLC (@sunny_home_cleaning_)"
 *   "(@bestmaidscleaning) • Instagram photos and videos"
 *   "californiacleaningservices - Instagram"
 *   "innovation.cleaningservices"
 *
 * Only the first carries a name the handle does not already give you, so the
 * rest resolve to `null`. A display name that merely repeats the handle is
 * worse than none: it reads as a real business name in the UI and would be
 * interpolated into a DM as one.
 */
export function parseDisplayName(
  text: string | null | undefined,
  handle: string,
): string | null {
  const source = clean(text);
  if (!source) return null;

  const meta = META_NAME_WITH_BIO.exec(source) ?? META_NAME_PLAIN.exec(source);
  if (meta?.[1]) return acceptName(meta[1], handle);

  let title = source
    .replace(/\s*[•·|]\s*Instagram\b.*$/i, "")
    .replace(/\s*[-–—]\s*Instagram\b.*$/i, "")
    .replace(/\s*\(@[a-zA-Z0-9._]+\)\s*.*$/, "")
    .replace(/\s*[•·|]\s*$/, "")
    .replace(/\s*\.\.\.$/, "");

  // An engine that prefixes the block with the source would otherwise make
  // every display name start with the word "Instagram".
  title = title.replace(/^Instagram\s*[·|-]\s*/i, "");

  return acceptName(title, handle);
}

/** Shared rejection rules for a candidate name. */
function acceptName(candidate: string, handle: string): string | null {
  const name = clean(candidate.replace(/\s*\.\.\.$/, ""));
  if (!name) return null;
  if (/^instagram$/i.test(name)) return null;
  if (name.replace(/^@/, "").toLowerCase() === handle.toLowerCase()) return null;
  return name;
}

/**
 * The account's bio, stripped of the engine's furniture.
 *
 * This is the column the whole channel exists to fill. It is where a business
 * states its service area, its licences and its differentiator in its own
 * words — the "concrete facts about this specific business" that §6 requires
 * before a generated message may claim to know anything.
 */
export function parseBio(
  text: string | null | undefined,
  handle: string,
): string | null {
  let bio = clean(text);
  if (!bio) return null;

  const meta = META_BIO.exec(bio);
  if (meta?.[1]) {
    bio = clean(meta[1]) ?? "";
  } else if (META_NO_BIO.test(bio)) {
    // "See Instagram photos and videos from …" is Instagram's placeholder for
    // an account with no bio. Returning it would hand the model a sentence
    // written by Instagram and let it personalise on boilerplate.
    return null;
  } else {
    // Order matters: the source label sits *before* the stats line, so
    // stripping it first is what lets the stats patterns anchor at `^`.
    bio = bio.replace(ENGINE_PREFIX, "");
    bio = bio.replace(STATS_WITH_HANDLE, "").replace(STATS_PREFIX, "");
  }

  bio = bio.replace(TRAILING_AFFORDANCE, "");

  // The handle is regex-significant only in that it may contain `.`, which
  // would otherwise match any character here.
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  bio = bio.replace(new RegExp(`^@?${escaped}\\s*[:·-]\\s*`, "i"), "");
  bio = bio.replace(/^["“”']+/, "").replace(/["“”']+$/, "");

  const result = clean(bio);
  if (!result) return null;
  // A "bio" that is only the stats line carries nothing about the business.
  if (/^[\d][\d,.]*\s*[KMkm]?\+?\s*followers\b/i.test(result)) return null;
  if (META_NO_BIO.test(result)) return null;
  if (BIO_IS_ONLY_A_LINK.test(result)) return null;

  return result;
}

/**
 * A website mentioned in the bio, where there is one.
 *
 * Search snippets do not include the profile's link-in-bio field, so this only
 * ever finds domains the business typed into the bio *text*. That makes it a
 * bonus rather than a source: most rows will have `null` here, and the scraper
 * does not treat its absence as a failure.
 */
export function parseWebsite(bio: string | null): string | null {
  if (!bio) return null;

  const match = BIO_URL.exec(bio);
  const found = match?.[1];
  if (!found) return null;

  const host = found.replace(/^https?:\/\//i, "").replace(/^www\./i, "").split("/")[0];
  if (!host || !host.includes(".")) return null;
  if (NON_WEBSITE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  // A bare "5.0" or "Mon-Fri" must not become a domain. Require a plausible TLD.
  if (!/\.[a-z]{2,24}$/i.test(host)) return null;

  return found.startsWith("http") ? found : `https://${found}`;
}

/**
 * One result → one prospect, or `null` if the result is not a profile.
 *
 * Which field may answer which question is deliberately restricted, and the
 * restriction is load-bearing. Only the meta-description patterns are safe to
 * run over any text, because they identify themselves — `N Followers, M
 * Following, K Posts` appears in nothing else. The loose patterns are not:
 * they are shape-matchers, so running the title-cleaner over a *snippet*
 * returns the bio as a display name, and running the bio-cleaner over a
 * *title* returns the title as a bio. Both produce a plausible-looking row
 * that is wrong in a way nothing downstream can detect.
 *
 * So: meta first, anywhere. Then the loose title rules on the title only, and
 * the loose bio rules on the description only.
 */
export function parseSerpResult(result: SerpResult): ParsedProspect | null {
  const handle = handleFromUrl(result.href);
  if (!handle) return null;

  const block = clean(result.blockText);
  const snippet = clean(result.snippet);
  const title = clean(result.title);

  /** Where a description may legitimately be found — never the title. */
  const described = [snippet, block].filter((v): v is string => v !== null);
  const everything = [snippet, block, title].filter((v): v is string => v !== null);

  const metaName = firstNonNull(everything, (text) => {
    const match = META_NAME_WITH_BIO.exec(text) ?? META_NAME_PLAIN.exec(text);
    return match?.[1] ? acceptName(match[1], handle) : null;
  });

  const bio = firstNonNull(described, (text) => parseBio(text, handle));

  return {
    handle,
    profileUrl: `https://www.instagram.com/${handle}/`,
    displayName:
      metaName ?? (title === null ? null : parseDisplayName(title, handle)),
    bio,
    // A follower count is unambiguous wherever it appears, so this one field
    // may look everywhere.
    followers: parseFollowers(everything.join(" ")),
    websiteUrl: parseWebsite(bio),
  };
}

function firstNonNull<T>(
  values: readonly string[],
  fn: (value: string) => T | null,
): T | null {
  for (const value of values) {
    const result = fn(value);
    if (result !== null) return result;
  }
  return null;
}

/**
 * Parses a page of results, keeping one row per account.
 *
 * Engines repeat an account across result types (the profile, then individual
 * posts), and the profile result — the one carrying the bio and the follower
 * count — is reliably the first of them. A later duplicate may still fill a
 * gap the first left empty, but never overwrite a value it already had.
 */
export function parseSerpResults(results: readonly SerpResult[]): ParsedProspect[] {
  const byHandle = new Map<string, ParsedProspect>();

  for (const result of results) {
    const parsed = parseSerpResult(result);
    if (!parsed) continue;

    const key = parsed.handle.toLowerCase();
    const existing = byHandle.get(key);
    if (!existing) {
      byHandle.set(key, parsed);
      continue;
    }

    byHandle.set(key, {
      ...existing,
      displayName: existing.displayName ?? parsed.displayName,
      bio: existing.bio ?? parsed.bio,
      followers: existing.followers ?? parsed.followers,
      websiteUrl: existing.websiteUrl ?? parsed.websiteUrl,
    });
  }

  return [...byHandle.values()];
}
