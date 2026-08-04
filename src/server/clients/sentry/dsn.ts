/**
 * A Sentry DSN, taken apart.
 *
 * The DSN is a URL that encodes three things: where to post, which project, and
 * the public key that authorises the post. `https://<key>@<host>/<projectId>`.
 *
 * Parsed rather than pattern-matched so a malformed value fails here — at the
 * one call that reads it, with a message naming the field — instead of at the
 * first exception of the deploy, when the thing that needed reporting is
 * whatever caused the exception and not the DSN.
 */

export interface ParsedDsn {
  /** Where an envelope is posted. */
  endpoint: string;
  publicKey: string;
  projectId: string;
  /** The DSN with the key stripped, which is what an envelope header carries. */
  publicDsn: string;
}

export function parseDsn(raw: string): ParsedDsn | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  const publicKey = url.username;
  // `/<projectId>`, and nothing sensible has more path than that.
  const projectId = url.pathname.replace(/^\//, "").replace(/\/$/, "");

  if (!publicKey || !projectId || !/^\d+$/.test(projectId)) return null;

  const origin = `${url.protocol}//${url.host}`;

  return {
    endpoint: `${origin}/api/${projectId}/envelope/`,
    publicKey,
    projectId,
    publicDsn: `${origin}/${projectId}`,
  };
}
