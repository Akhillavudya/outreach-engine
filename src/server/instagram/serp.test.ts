import { describe, expect, it } from "vitest";

import {
  handleFromUrl,
  parseBio,
  parseDisplayName,
  parseFollowers,
  parseSerpResult,
  parseSerpResults,
  parseWebsite,
} from "./serp";

/**
 * Hermetic: every fixture below is text copied from a real result page for
 * `cleaning services California instagram page`, so these tests fail when an
 * engine's *wording* changes without any of them touching the network.
 *
 * Both formats are covered, because the scraper supports both engines:
 *
 *  - the **meta-description** form DuckDuckGo reproduces verbatim, which is
 *    Instagram's own `<meta name="description">` and carries an exact follower
 *    count, the display name and the bio in one string;
 *  - the **loose** form Google renders, where the same facts are spread across
 *    a title, a snippet and a stats line.
 *
 * The negative assertions are the important ones. This parser feeds a table
 * whose unique key is the handle, so a post URL misread as a profile does not
 * produce one bad row — it produces one bad row that then absorbs every other
 * post in the result set.
 */

describe("handleFromUrl", () => {
  it("reads the account name from a profile URL", () => {
    expect(handleFromUrl("https://www.instagram.com/californiacleaningservices/")).toBe(
      "californiacleaningservices",
    );
  });

  it("keeps full stops and underscores, which are legal in handles", () => {
    expect(handleFromUrl("https://instagram.com/sunny_home_cleaning_/")).toBe(
      "sunny_home_cleaning_",
    );
    expect(handleFromUrl("https://instagram.com/innovation.cleaningservices")).toBe(
      "innovation.cleaningservices",
    );
  });

  it("ignores query strings and fragments", () => {
    expect(handleFromUrl("https://www.instagram.com/sparkclean.inc/?hl=en")).toBe(
      "sparkclean.inc",
    );
  });

  it("refuses posts, reels and stories rather than reading them as accounts", () => {
    // The bug this prevents: `/p/` becomes the handle, and every post in the
    // result set collapses onto one prospect row via the unique index.
    expect(handleFromUrl("https://www.instagram.com/p/Cx4dQ1nPqRs/")).toBeNull();
    expect(handleFromUrl("https://www.instagram.com/reel/DA9xY2/")).toBeNull();
    expect(handleFromUrl("https://www.instagram.com/stories/somebody/123/")).toBeNull();
    expect(handleFromUrl("https://www.instagram.com/explore/tags/cleaning/")).toBeNull();
  });

  it("refuses topic hubs, which read like a matching business", () => {
    // From a live scrape: `/popular/` came back titled "Cleaning Service
    // California • 1.1K reels on Instagram" against the query "cleaning
    // services California". Nothing in the text gives it away — only the path.
    expect(handleFromUrl("https://www.instagram.com/popular/")).toBeNull();
    expect(handleFromUrl("https://www.instagram.com/topics/home-cleaning/")).toBeNull();
    expect(handleFromUrl("https://www.instagram.com/locations/12345/california/")).toBeNull();
  });

  it("refuses non-Instagram URLs", () => {
    expect(handleFromUrl("https://www.facebook.com/somebody")).toBeNull();
    expect(handleFromUrl("https://notinstagram.com/somebody")).toBeNull();
  });

  it("unwraps Google's /url?q= redirect", () => {
    expect(
      handleFromUrl(
        "/url?q=https://www.instagram.com/bestmaidscleaning/&sa=U&ved=2ahUKEwi",
      ),
    ).toBe("bestmaidscleaning");
  });

  it("unwraps DuckDuckGo's /l/?uddg= redirect", () => {
    // Every DuckDuckGo result is wrapped in this. Without unwrapping, no href
    // matches instagram.com and a working run reports zero profiles.
    expect(
      handleFromUrl(
        "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.instagram.com%2Ficleaningsvc%2F&rut=abc123",
      ),
    ).toBe("icleaningsvc");
  });

  it("returns null for empty and malformed input", () => {
    expect(handleFromUrl(null)).toBeNull();
    expect(handleFromUrl("")).toBeNull();
    expect(handleFromUrl("https://www.instagram.com/")).toBeNull();
    expect(handleFromUrl("https://www.instagram.com/...")).toBeNull();
  });
});

describe("parseFollowers", () => {
  it("reads the exact count from Instagram's meta description", () => {
    // The meta form is exact where Google's rendering rounds to "460+".
    expect(
      parseFollowers("467 Followers, 278 Following, 944 Posts - California Well Done"),
    ).toBe(467);
    expect(parseFollowers("5,958 Followers, 2,026 Following, 31 Posts")).toBe(5_958);
  });

  it("reads plain counts", () => {
    expect(parseFollowers("460+ followers")).toBe(460);
    expect(parseFollowers("500+ followers")).toBe(500);
  });

  it("expands K and M suffixes", () => {
    expect(parseFollowers("1.3K+ followers")).toBe(1_300);
    expect(parseFollowers("15.1K followers")).toBe(15_100);
    expect(parseFollowers("7.1K+ followers")).toBe(7_100);
    expect(parseFollowers("2M followers")).toBe(2_000_000);
  });

  it("handles comma thousands separators", () => {
    expect(parseFollowers("12,400 followers")).toBe(12_400);
  });

  it("finds the count inside a longer stats line", () => {
    expect(
      parseFollowers("1.3K+ followers · 26 following · 72 posts · @sunny_home_cleaning_"),
    ).toBe(1_300);
  });

  it("returns null rather than zero when there is no count", () => {
    // Null and zero mean different things downstream: the follower filter lets
    // "unknown" through and would wrongly exclude it if this returned 0.
    expect(parseFollowers("Instagram photos and videos")).toBeNull();
    expect(parseFollowers(null)).toBeNull();
  });
});

describe("parseDisplayName", () => {
  it("reads the name out of the meta description", () => {
    expect(
      parseDisplayName(
        '467 Followers, 278 Following, 944 Posts - California Well Done Cleaning (@californiacleaningservices) on Instagram: "300+ Reviews"',
        "californiacleaningservices",
      ),
    ).toBe("California Well Done Cleaning");
  });

  it("reads the name out of the no-bio meta description", () => {
    expect(
      parseDisplayName(
        "154 Followers, 429 Following, 74 Posts - See Instagram photos and videos from Cleaning Services (@cleaningservicestoca)",
        "cleaningservicestoca",
      ),
    ).toBe("Cleaning Services");
  });

  it("takes the business name that precedes the handle", () => {
    expect(
      parseDisplayName(
        "Sunny Home Cleaning LLC (@sunny_home_cleaning_)",
        "sunny_home_cleaning_",
      ),
    ).toBe("Sunny Home Cleaning LLC");
  });

  it("strips Google's Instagram suffixes", () => {
    expect(
      parseDisplayName("SPARKCLEAN CLEANING SERVICES INC. - Instagram", "sparkclean.inc"),
    ).toBe("SPARKCLEAN CLEANING SERVICES INC.");
  });

  it("returns null when the title only repeats the handle", () => {
    // A display name identical to the handle reads in the UI as a real business
    // name and would be interpolated into a DM as one.
    expect(
      parseDisplayName("californiacleaningservices - Instagram", "californiacleaningservices"),
    ).toBeNull();
    expect(
      parseDisplayName("(@bestmaidscleaning) • Instagram photos and videos", "bestmaidscleaning"),
    ).toBeNull();
    expect(parseDisplayName("innovation.cleaningservices", "innovation.cleaningservices")).toBeNull();
  });

  it("returns null for the bare source label", () => {
    expect(parseDisplayName("Instagram", "anything")).toBeNull();
  });
});

describe("parseBio", () => {
  it("extracts the bio from the meta description", () => {
    expect(
      parseBio(
        '467 Followers, 278 Following, 944 Posts - California Well Done Cleaning (@californiacleaningservices) on Instagram: "300+ Reviews 5 Rated Satisfaction Guarantee Serving Los Angeles, all San Gabriel Valley"',
        "californiacleaningservices",
      ),
    ).toBe(
      "300+ Reviews 5 Rated Satisfaction Guarantee Serving Los Angeles, all San Gabriel Valley",
    );
  });

  it("survives a snippet the engine truncated before the closing quote", () => {
    // Long bios are cut mid-sentence. Requiring the closing quote would drop
    // the bio of exactly the accounts that wrote most about themselves.
    expect(
      parseBio(
        '16 Followers, 1 Following, 6 Posts - California Cleaning Co (@calicleaningco) on Instagram: "The premiere commercial & residential cleaning service in LA/OC',
        "calicleaningco",
      ),
    ).toBe("The premiere commercial & residential cleaning service in LA/OC");
  });

  it("returns null for Instagram's own placeholder rather than treating it as a bio", () => {
    // "See Instagram photos and videos from …" is what Instagram emits for an
    // account with no bio. Passing it on would let the model personalise a DM
    // on a sentence Instagram wrote.
    expect(
      parseBio(
        "154 Followers, 429 Following, 74 Posts - See Instagram photos and videos from Cleaning Services (@cleaningservicestoca)",
        "cleaningservicestoca",
      ),
    ).toBeNull();
  });

  it("keeps the business's own words", () => {
    expect(
      parseBio(
        "300+ Reviews 5 Rated Satisfaction Guarantee Serving Los Angeles, all San Gabriel Valley & surroundings. BONDED, LICENSED & INSURED CALL NOW. Read more",
        "californiacleaningservices",
      ),
    ).toBe(
      "300+ Reviews 5 Rated Satisfaction Guarantee Serving Los Angeles, all San Gabriel Valley & surroundings. BONDED, LICENSED & INSURED CALL NOW.",
    );
  });

  it("strips the stats preamble Google prepends to some snippets", () => {
    expect(
      parseBio(
        '1.3K+ followers · 26 following · 72 posts · @sunny_home_cleaning_: "We offer residential and commercial cleaning services (818)475-4696 Los Angeles"',
        "sunny_home_cleaning_",
      ),
    ).toBe(
      "We offer residential and commercial cleaning services (818)475-4696 Los Angeles",
    );
  });

  it("returns null when the snippet is only the stats line", () => {
    expect(parseBio("460+ followers", "californiacleaningservices")).toBeNull();
  });

  it("returns null for an empty snippet", () => {
    expect(parseBio(null, "anyone")).toBeNull();
    expect(parseBio("   ", "anyone")).toBeNull();
  });

  it("refuses a displayed URL that leaked in where the bio should be", () => {
    // Observed live against DuckDuckGo: an account with no bio yielded the
    // result's own displayed URL, which is neither a stats line nor
    // Instagram's placeholder and so passed every other guard.
    expect(
      parseBio("www.instagram.com/cleaningservicestoca/", "cleaningservicestoca"),
    ).toBeNull();
    expect(parseBio("https://linktr.ee/somebody", "somebody")).toBeNull();
  });
});

describe("parseWebsite", () => {
  it("finds a domain mentioned in the bio text", () => {
    expect(parseWebsite("Book in 60 seconds at cleanteam.com today")).toBe(
      "https://cleanteam.com",
    );
  });

  it("ignores social and directory hosts", () => {
    // These are where the business already is, not a site worth pitching about.
    expect(parseWebsite("Follow us on facebook.com/cleaners")).toBeNull();
    expect(parseWebsite("DM us or visit instagram.com/other")).toBeNull();
  });

  it("does not turn ratings or times into domains", () => {
    expect(parseWebsite("Rated 5.0 by our customers")).toBeNull();
    expect(parseWebsite("Open Mon-Fri")).toBeNull();
  });

  it("does not read an Instagram handle mention as a website", () => {
    // Observed live: "@icleaning.us" became "https://icleaning.us" because
    // `.us` is a real TLD. A handle is another account, not a site to pitch.
    expect(parseWebsite("Janitorial & Commercial Cleaning SoCal @icleaning.us")).toBeNull();
    expect(parseWebsite("Bookings via @clean.co team")).toBeNull();
  });

  it("still finds a real domain in a bio that also mentions a handle", () => {
    expect(parseWebsite("Follow @our.other.page or book at cleanteam.com")).toBe(
      "https://cleanteam.com",
    );
  });

  it("returns null for an absent bio", () => {
    expect(parseWebsite(null)).toBeNull();
  });
});

describe("parseSerpResult", () => {
  it("builds a prospect from a real DuckDuckGo result", () => {
    // Copied verbatim from a live run. This is the default engine's shape.
    const result = parseSerpResult({
      href: "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.instagram.com%2Fcaliforniacleaningservices%2F",
      title: "California Well Done Cleaning (@californiacleaningservices ... - Instagram",
      snippet:
        '467 Followers, 278 Following, 944 Posts - California Well Done Cleaning (@californiacleaningservices) on Instagram: "300+ Reviews 5 Rated Satisfaction Guarantee Serving Los Angeles, all San Gabriel Valley"',
    });

    expect(result?.handle).toBe("californiacleaningservices");
    expect(result?.displayName).toBe("California Well Done Cleaning");
    expect(result?.followers).toBe(467);
    expect(result?.bio).toContain("San Gabriel Valley");
  });

  it("builds a prospect from a real result block", () => {
    const result = parseSerpResult({
      href: "https://www.instagram.com/californiacleaningservices/",
      title: "californiacleaningservices - Instagram",
      snippet:
        "300+ Reviews 5 Rated Satisfaction Guarantee Serving Los Angeles, all San Gabriel Valley & surroundings. BONDED, LICENSED & INSURED CALL NOW. Read more",
      blockText:
        "Instagram · californiacleaningservices\n460+ followers\ncaliforniacleaningservices - Instagram\n300+ Reviews 5 Rated Satisfaction Guarantee Serving Los Angeles.",
    });

    expect(result).not.toBeNull();
    expect(result?.handle).toBe("californiacleaningservices");
    expect(result?.profileUrl).toBe("https://www.instagram.com/californiacleaningservices/");
    expect(result?.followers).toBe(460);
    expect(result?.displayName).toBeNull();
    expect(result?.bio).toContain("San Gabriel Valley");
  });

  it("falls back to the block text when the title and snippet selectors miss", () => {
    // The failure mode this covers: a Google redesign renames the description
    // container, and every prospect arrives with a null bio.
    const result = parseSerpResult({
      href: "https://www.instagram.com/bestmaidscleaning/",
      blockText:
        'Instagram · bestmaidscleaning 500+ followers SF,CA "CLEANING WITH MEANING!" Providing a professional and personalized cleaning experience.',
    });

    expect(result?.followers).toBe(500);
    expect(result?.bio).toContain("CLEANING WITH MEANING");
  });

  it("returns null for a result that is not a profile", () => {
    expect(
      parseSerpResult({ href: "https://www.instagram.com/p/Cx4dQ1nPqRs/", title: "A post" }),
    ).toBeNull();
  });
});

describe("parseSerpResults", () => {
  it("keeps one row per account", () => {
    const parsed = parseSerpResults([
      {
        href: "https://www.instagram.com/sparkclean.inc/",
        title: "SPARKCLEAN CLEANING SERVICES INC.",
        blockText: "Instagram · sparkclean.inc 15.1K followers",
      },
      {
        href: "https://www.instagram.com/sparkclean.inc/?hl=en",
        title: "SPARKCLEAN again",
        blockText: "another block",
      },
    ]);

    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.handle).toBe("sparkclean.inc");
    expect(parsed[0]?.followers).toBe(15_100);
  });

  it("lets a later duplicate fill a gap the first row left empty", () => {
    const parsed = parseSerpResults([
      { href: "https://www.instagram.com/xccleaningservices/", title: "XC Cleaning" },
      {
        href: "https://www.instagram.com/xccleaningservices/",
        blockText: "Instagram · xccleaningservices 430+ followers Deep cleaning specialists",
      },
    ]);

    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.followers).toBe(430);
    expect(parsed[0]?.bio).toContain("Deep cleaning");
  });

  it("drops non-profile results without dropping the page", () => {
    const parsed = parseSerpResults([
      { href: "https://www.instagram.com/p/Cx4dQ1/", title: "a post" },
      { href: "https://www.instagram.com/realaccount/", title: "Real Account (@realaccount)" },
      { href: "https://www.facebook.com/someone", title: "facebook" },
    ]);

    expect(parsed.map((p) => p.handle)).toEqual(["realaccount"]);
  });

  it("returns an empty array for an empty page", () => {
    expect(parseSerpResults([])).toEqual([]);
  });
});
