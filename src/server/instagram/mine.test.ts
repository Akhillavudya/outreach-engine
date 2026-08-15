import { describe, expect, it } from "vitest";

import { mineArea, minePhone } from "./mine";

/**
 * The miner's contract is asymmetric, and these tests are written to match it:
 * a missed number costs a blank column, a wrong one costs a misdialled call.
 * So the "rejects" blocks carry more weight than the "finds" blocks, and every
 * case in them is a string that a real bio actually contains.
 */

describe("minePhone", () => {
  it("finds an international number", () => {
    expect(minePhone("Book now! +91 70850 55299")).toBe("+91 70850 55299");
  });

  it("finds a bracketed US number", () => {
    expect(minePhone("Call (555) 123-4567 for a quote")).toBe("(555) 123-4567");
  });

  it("finds a bare ten-digit number", () => {
    expect(minePhone("Dental care in Shillong. 9863012345")).toBe("9863012345");
  });

  it("keeps the number as written rather than normalising it", () => {
    // The miner cannot know the country for a bare number, so it must not
    // invent one. See the module header.
    expect(minePhone("WhatsApp 70850-55299")).toBe("70850-55299");
  });

  it("returns null for a bio with no number", () => {
    expect(minePhone("Best salon in town ✂️")).toBeNull();
  });

  it("returns null for empty input", () => {
    expect(minePhone(null)).toBeNull();
    expect(minePhone("")).toBeNull();
    expect(minePhone("   ")).toBeNull();
  });

  describe("rejects digits that are not phone numbers", () => {
    it("follower counts", () => {
      expect(minePhone("1234567 followers")).toBeNull();
      expect(minePhone("Over 70850 happy customers")).toBeNull();
    });

    it("prices", () => {
      expect(minePhone("Haircuts from ₹1500000 onwards")).toBeNull();
      expect(minePhone("Packages starting 2500000/-")).toBeNull();
    });

    it("year ranges", () => {
      expect(minePhone("Serving the city 2019-2024")).toBeNull();
    });

    it("runs that are too short or too long to be a number", () => {
      expect(minePhone("Est. 2019")).toBeNull();
      expect(minePhone("Order id 1234567890123456789")).toBeNull();
    });
  });

  it("still trusts a leading plus over the context guards", () => {
    // "+91…" is not a follower count no matter what precedes it, and the
    // explicit country code is the strongest signal available.
    expect(minePhone("500 reviews +91 9863012345")).toBe("+91 9863012345");
  });
});

describe("mineArea", () => {
  it("reads a pin-marked neighbourhood", () => {
    expect(mineArea("Unisex salon 📍 Laitumkhrah", "Shillong")).toBe("Laitumkhrah");
  });

  it("strips the searched city from a comma-joined location", () => {
    expect(mineArea("📍 Police Bazar, Shillong", "Shillong")).toBe("Police Bazar");
  });

  it("reads a prepositional phrase", () => {
    expect(mineArea("Gym based in Demthring since 2019", "Shillong")).toBe("Demthring");
  });

  it("returns null when the bio only names the city we searched", () => {
    // The row already knows this. Repeating it would create a group named
    // after the tab it sits under.
    expect(mineArea("📍 Shillong", "Shillong")).toBeNull();
  });

  it("returns null for a bio with no location", () => {
    expect(mineArea("Open 7 days a week", "Shillong")).toBeNull();
  });

  it("returns null for empty input", () => {
    expect(mineArea(null, "Shillong")).toBeNull();
    expect(mineArea("", "Shillong")).toBeNull();
  });

  describe("rejects things that follow a pin but are not areas", () => {
    it("street addresses", () => {
      expect(mineArea("📍 Shop 4, Ward's Lake Road", "Shillong")).toBeNull();
      expect(mineArea("📍 2nd Floor, Anjalee Complex", "Shillong")).toBeNull();
    });

    it("links and handles", () => {
      expect(mineArea("📍 www.example.com", "Shillong")).toBeNull();
      expect(mineArea("📍 @ourotherbranch", "Shillong")).toBeNull();
      expect(mineArea("📍 #shillongsalon", "Shillong")).toBeNull();
    });

    it("prose that happens to follow a preposition", () => {
      expect(
        mineArea(
          "We serve the entire greater metropolitan region and surrounding districts",
          "Shillong",
        ),
      ).toBeNull();
    });
  });

  it("works when no place was recorded for the row", () => {
    expect(mineArea("📍 Bandra West", null)).toBe("Bandra West");
  });
});

/**
 * Verbatim bios from the scraper, kept as regressions.
 *
 * Every one of these produced a wrong answer on the first pass over live data,
 * and each is here because the fix for it is the kind that a later tidy-up would
 * quietly undo. They are the reason `mine.ts` looks more defensive than a
 * first reading suggests it needs to be.
 */
describe("against real scraped bios", () => {
  it("does not treat a bare variation selector as a location pin", () => {
    // `[📍🗺️]` as a character class contains U+FE0F as its own member, so this
    // bio's invisible selector matched and "Residential" became a neighbourhood.
    const bio =
      "️ Residential and Commercial Cleaning Service in Los Angeles County ☎️ +1 (323) 712-5196";
    expect(mineArea(bio, "California")).toBeNull();
    expect(minePhone(bio)).toBe("+1 (323) 712-5196");
  });

  it("strips a lead-in word after the pin", () => {
    expect(
      mineArea(
        "Professional Cleaning Services Homes • Offices • Airbnb Deep Clean 📍 Serving Bay Area, CA",
        "California",
      ),
    ).toBe("Bay Area");
  });

  it("skips a pin that decorates a call to action and finds the real location", () => {
    // Both patterns match this string. The pin lands on "Give us a call"; only
    // the preposition lands on the town.
    expect(
      mineArea(
        "We are a family owned cleaning company located in Antioch, CA📍 Give us a call",
        "California",
      ),
    ).toBe("Antioch");
  });

  it("reads a pin written with a separator, and drops trailing emoji", () => {
    expect(
      mineArea("🏢 | Janitorial & Commercial Cleaning 📍| SoCal 🏝️ | Florida", "California"),
    ).toBe("SoCal");
  });

  it("reads a place out of a sentence with no pin at all", () => {
    expect(
      mineArea(
        "300+ Reviews 5 🌟Rated 💯 Satisfaction Guarantee 🧽 Serving Los Angeles, all San Gabriel Valley & surroundings.",
        "California",
      ),
    ).toBe("Los Angeles");
  });

  it("takes no location from a bio that names none", () => {
    expect(
      mineArea(
        "Sarah McAllister Collabs: info@housework.com Cleaning expert plus I do some other stuff",
        "California",
      ),
    ).toBeNull();
  });
});
