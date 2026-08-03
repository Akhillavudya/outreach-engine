import type { NextConfig } from "next";

/**
 * The CSV importer posts the file through a Server Action, and Next caps a
 * Server Action body at 1 MB by default. `CSV_LIMITS.maxBytes` promises 10 MB
 * and `uploadCsvAction` rejects anything larger with an instruction to split
 * the file — but that check never ran for a file over 1 MB, because the request
 * died at the framework boundary first. A 10,000-row export is about 1.4 MB, so
 * the ceiling the operator actually hit was a tenth of the advertised one, and
 * it surfaced as an unstyled "This page couldn't load" rather than the sentence
 * §7 requires ("errors say what happened and what to do").
 *
 * Set slightly above `CSV_LIMITS.maxBytes` on purpose: the limit applies to the
 * whole multipart body, so a file at exactly 10 MB arrives a little larger than
 * 10 MB once the form encoding is counted. The headroom keeps the application's
 * message the one the operator sees, instead of a 413 a megabyte before it.
 *
 * Not imported from `csv/parse.ts`: this file is loaded by the Next CLI outside
 * the app's module graph, where the `server-only` chain that module pulls in
 * will not resolve. The duplication is deliberate and the two are pinned
 * together by `tests/unit/config.test.ts`.
 */
const CSV_MAX_BYTES = 10 * 1024 * 1024;

const nextConfig: NextConfig = {
  experimental: {
    serverActions: { bodySizeLimit: CSV_MAX_BYTES + 1024 * 1024 },
  },
};

export default nextConfig;
