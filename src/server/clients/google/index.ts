export {
  createGoogleOAuthClient,
  GoogleAuthError,
  MAILBOX_SCOPES,
  type ConsentUrlOptions,
  type GoogleIdentity,
  type GoogleOAuthClient,
  type GoogleOAuthConfig,
  type GoogleTokens,
} from "./oauth";

export {
  createGmailClient,
  GmailError,
  type GmailClient,
  type GmailErrorKind,
  type GmailSendRequest,
  type GmailSendResult,
} from "./gmail";

export {
  createGmailReadClient,
  MAX_PAGE_SIZE,
  type GmailHistoryPage,
  type GmailMessage,
  type GmailMessageRef,
  type GmailPart,
  type GmailProfile,
  type GmailReadClient,
} from "./gmail-read";
