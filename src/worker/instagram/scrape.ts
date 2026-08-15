import { chromium, type Browser, type Page } from "playwright";

import {
  buildSearchUrl,
  containersFor,
  type InstagramSearchParams,
} from "@/server/instagram/search";
import { parseSerpResults, type SerpResult } from "@/server/instagram/serp";

/**
 * Driving a real browser through a search engine's result pages.
 *
 * Lifted out of `scripts/scrape-instagram.ts` when `/instagram` grew a button,
 * so that the CLI and the `instagram.scrape` job run the same code rather than
 * two implementations that drift. Everything engine-specific is still in
 * `src/server/instagram/search.ts` and everything interpretive is still in
 * `serp.ts`; what lives here is only the part that needs Chromium.
 *
 * **This module must never be imported by the Next.js app.** Playwright is a
 * ~400MB native dependency that Vercel's functions cannot host, which is the
 * whole reason the scrape is a job. The app's import of the queue reaches
 * `src/worker/boss.ts`, `queues.ts` and `jobs/define.ts` and stops there — this
 * file is reachable only from `src/worker/jobs/instagram-scrape.ts` and from
 * the CLI script, neither of which Next ever resolves.
 */

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

/** Seconds between result pages when the caller does not say. */
export const DEFAULT_PACE = 4;

async function launch(headless: boolean): Promise<Browser> {
  try {
    // The full browser rather than the stripped headless shell — the same
    // choice `maps_scraper.py` makes, for the same reason: Google serves it
    // the normal page far more often.
    return await chromium.launch({ headless, channel: "chromium" });
  } catch {
    return chromium.launch({ headless });
  }
}

/**
 * Google's cookie wall, which varies by region and A/B bucket.
 *
 * Lifted from `maps_scraper.py::_consent`. Either button is fine — the aim is
 * to get past the interstitial, not to consent to anything.
 */
async function dismissConsent(page: Page): Promise<void> {
  const selectors = [
    'button[aria-label*="Accept all"]',
    'button[aria-label*="Reject all"]',
    'form[action*="consent"] button',
    'button:has-text("Accept all")',
    'button:has-text("Reject all")',
    "#L2AGLb",
  ];

  for (const selector of selectors) {
    try {
      const button = page.locator(selector).first();
      if (await button.isVisible({ timeout: 1_200 })) {
        await button.click({ timeout: 2_500 });
        await page.waitForTimeout(1_200);
        return;
      }
    } catch {
      continue;
    }
  }
}

/**
 * True when the engine served a challenge rather than results.
 *
 * Worth detecting explicitly. A challenge page contains no result blocks, so
 * without this the run would report "0 found" on every page and look like a
 * query that simply had no matches — sending the operator off to debug their
 * search terms instead of switching engine or slowing down.
 */
async function isChallenged(page: Page): Promise<boolean> {
  if (/\/sorry\/|captcha|anomaly/i.test(page.url())) return true;

  try {
    const body = (await page.locator("body").innerText({ timeout: 4_000 })).toLowerCase();
    return (
      body.includes("unusual traffic") ||
      body.includes("systems have detected") ||
      body.includes("not a robot") ||
      body.includes("verify you are human")
    );
  } catch {
    return false;
  }
}

/**
 * Pulls one result page apart, in the page's own context.
 *
 * Every Instagram link in the results area is found first, then each is walked
 * *up* to its enclosing result block. Going link-first rather than block-first
 * is what makes this survive a redesign on either engine: container classes
 * change constantly (`.g`, `.MjjYud`, `.tF2Cxc`, `.result`, …) but "an anchor
 * pointing at instagram.com" does not, and `closest()` over the engine's list
 * of candidate containers degrades to the anchor's own grandparent when none
 * of them match.
 *
 * Returns plain objects. All interpretation happens in `serp.ts`, which is
 * testable without a browser.
 */
async function extractResults(
  page: Page,
  containers: readonly string[],
): Promise<SerpResult[]> {
  return page.evaluate((selectors) => {
    const scope =
      document.querySelector("#links") ??
      document.querySelector("#rso") ??
      document.querySelector("#search") ??
      document.body;

    const anchors = [
      ...scope.querySelectorAll<HTMLAnchorElement>('a[href*="instagram.com"]'),
    ];

    // Everything below is written without named helper functions on purpose.
    // This body is serialised and evaluated in the browser, and the build step
    // that runs this code (esbuild, via tsx) wraps named functions in a
    // `__name()` call for stack traces — a helper that exists in Node and not
    // in the page, where it fails as `__name is not defined`.
    const seen = new Set<Element>();
    const out: {
      href: string;
      title: string | null;
      snippet: string | null;
      blockText: string | null;
    }[] = [];

    for (const anchor of anchors) {
      let block: Element | null = null;
      for (const selector of selectors) {
        const candidate = anchor.closest(selector);
        // A container that swallowed the entire result list is not this
        // result's block — it would give every row the same text.
        if (candidate && candidate.querySelectorAll("h2, h3, .result__a").length <= 1) {
          block = candidate;
          break;
        }
      }
      block ??= anchor.parentElement?.parentElement ?? anchor;

      // Two anchors in one block (the title link and the displayed URL) must
      // not become two prospects with identical text.
      if (seen.has(block)) continue;
      seen.add(block);

      const heading = block.querySelector<HTMLElement>(
        "h2, h3, .result__a, .result__title",
      );
      const blockText = (block as HTMLElement).innerText ?? null;

      // The description: DuckDuckGo names it, Google does not. Try the known
      // class first, then fall back to whichever leaf element holds the most
      // text that is not the heading. Picking it by size rather than by class
      // name is slower to write and far slower to break.
      let snippet: string | null =
        block.querySelector<HTMLElement>(".result__snippet")?.innerText?.trim() ?? null;

      if (!snippet) {
        let longest = 0;
        for (const node of block.querySelectorAll<HTMLElement>("div, span, td")) {
          if (node.querySelector("h2, h3, div")) continue;
          const text = node.innerText?.trim() ?? "";
          if (text.length > longest) {
            longest = text.length;
            snippet = text;
          }
        }
      }

      out.push({
        href: anchor.href,
        title: heading?.innerText?.trim() ?? null,
        snippet,
        blockText,
      });
    }

    return out;
  }, containers);
}

/**
 * Why a run stopped.
 *
 * All three are ordinary outcomes and only one of them is a problem:
 *
 *  - `completed` — every requested page was walked.
 *  - `exhausted` — a page held no Instagram profiles. The engine has run out of
 *    them, which happens well before page 10 on a narrow query, and walking
 *    further would only collect padding.
 *  - `blocked` — a CAPTCHA. Nothing to retry; the answer is another engine or
 *    another time.
 */
export type ScrapeStop = "completed" | "exhausted" | "blocked";

export interface ScrapeOptions {
  /** Run without a visible window. The job always does; the CLI defaults not to. */
  headless?: boolean;
  /** Seconds between result pages. */
  pace?: number;
}

export interface ScrapeResult {
  stop: ScrapeStop;
  /** Pages actually walked, which is the requested count only when `completed`. */
  pagesDone: number;
}

/**
 * Walks the requested result pages, handing each page's prospects to `onPage`.
 *
 * The callback shape rather than a returned array is deliberate: it is what
 * lets the job store a page's findings and update its progress counters *as it
 * goes*, so a five-page scrape shows movement instead of producing everything
 * at the end. It also means a run that is blocked on page 4 keeps what pages
 * 1–3 found, rather than discarding the lot.
 *
 * The browser is always closed, including when `onPage` throws — an orphaned
 * Chromium on the operator's laptop is a real cost, and this runs on a machine
 * somebody is also using for other things.
 */
export async function runScrape(
  params: InstagramSearchParams,
  onPage: (page: number, prospects: ReturnType<typeof parseSerpResults>) => Promise<void>,
  options: ScrapeOptions = {},
): Promise<ScrapeResult> {
  const pace = options.pace ?? DEFAULT_PACE;
  const browser = await launch(options.headless ?? true);
  const context = await browser.newContext({
    locale: "en-US",
    viewport: { width: 1360, height: 900 },
    userAgent: USER_AGENT,
  });
  const page = await context.newPage();

  let pagesDone = 0;

  try {
    for (let pageNumber = 1; pageNumber <= params.pages; pageNumber += 1) {
      await page.goto(buildSearchUrl(params, pageNumber), {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });

      if (pageNumber === 1) await dismissConsent(page);

      if (await isChallenged(page)) return { stop: "blocked", pagesDone };

      const raw = await extractResults(page, containersFor(params.engine));
      const prospects = parseSerpResults(raw);

      if (prospects.length === 0) return { stop: "exhausted", pagesDone };

      await onPage(pageNumber, prospects);
      pagesDone = pageNumber;

      // Paced, like the Maps scraper: partly to avoid being blocked, partly
      // because there is no reason to be rude about it.
      if (pageNumber < params.pages) {
        await page.waitForTimeout(pace * 1_000 + Math.random() * 1_500);
      }
    }

    return { stop: "completed", pagesDone };
  } finally {
    await context.close();
    await browser.close();
  }
}
