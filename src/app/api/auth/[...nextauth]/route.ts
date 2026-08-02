import { handlers } from "@/server/auth";

/**
 * Auth.js request handlers.
 *
 * The Google redirect URI registered in the Google Cloud console must point at
 * `/api/auth/callback/google`, which this catch-all serves.
 */
export const { GET, POST } = handlers;
