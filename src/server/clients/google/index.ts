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
  calendarEventId,
  CALENDAR_SCOPE,
  CalendarError,
  createCalendarClient,
  type CalendarChanges,
  type CalendarClient,
  type CalendarErrorKind,
  type CalendarEvent,
  type CalendarEventInput,
  type ListChangedOptions,
} from "./calendar";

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
