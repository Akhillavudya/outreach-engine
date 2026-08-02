/**
 * Slug generation for workspace URLs.
 *
 * Kept deliberately conservative: a slug ends up in URLs and in operator-facing
 * copy, so it must be ASCII, lowercase, and free of anything that would need
 * escaping.
 */

const MAX_LENGTH = 48;

/**
 * Converts arbitrary text to a URL-safe slug.
 *
 * Accented Latin characters are folded to their base letter rather than
 * dropped, so "Café Ltd" becomes `cafe-ltd` and not `caf-ltd`. Scripts with no
 * ASCII equivalent (Devanagari, Han, emoji) have no meaningful fold and are
 * removed — which can leave an empty string, so callers must supply a fallback.
 *
 * @returns The slug, or `""` if nothing survived.
 */
export function slugify(input: string): string {
  return (
    input
      .normalize("NFKD")
      // Strip combining marks left behind by NFKD, folding é to e.
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_LENGTH)
      .replace(/-+$/g, "")
  );
}

/**
 * Derives a workspace slug from whatever identity the sign-in gave us.
 *
 * Falls back through name → email local part → a fixed stem, because a Google
 * account can legitimately have no display name and an email local part can
 * legitimately be all digits or non-Latin script.
 */
export function workspaceSlugBase(name: string | null, email: string): string {
  const fromName = name ? slugify(name) : "";
  if (fromName) return fromName;

  const localPart = email.split("@")[0] ?? "";
  const fromEmail = slugify(localPart);
  if (fromEmail) return fromEmail;

  return "workspace";
}
