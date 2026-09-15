import { redirect } from "next/navigation";

import { clientEnv, serverEnv } from "@/env";
import { getSession, isGoogleConfigured } from "@/server/auth";
import { calcomWebhookUrl } from "@/server/crypto/links";
import { sendCountForDate } from "@/server/db/queries/sending";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";
import { scopedDb } from "@/server/db/scoped";
import { canSync } from "@/server/inbox/sync";
import { canSyncCalendar } from "@/server/meetings/calendar";

import { BookingPanel } from "./booking-panel";
import { warmupDaysRemaining, warmupState } from "@/server/sending/warmup";
import { isWithinWindow, nextWindowOpening } from "@/server/sending/window";
import { localDate } from "@/server/sending/zone";

import { ConnectBanner } from "./connect-banner";
import { MailboxPanel, type MailboxView } from "./mailbox-panel";
import { SendingControls } from "./sending-controls";

export const metadata = { title: "Settings" };

/**
 * The sending console — `PLAN.md` §8 Phase 5's operator-facing half.
 *
 * §7's rule for this screen: "Every automated decision must be visible and
 * reversible." So it does not show a form and leave the operator to imagine the
 * consequences. It shows the numbers the worker will actually use — today's
 * count against today's ceiling, which ceiling is in force and why, whether the
 * window is open right now and when it next opens — computed by the same
 * functions `message.send` calls.
 *
 * Everything is recomputed per request. A cached warm-up day would be wrong for
 * most of the day it was cached on.
 */
export default async function SettingsPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const workspaceId = session.user.workspaceId;
  const now = new Date();

  const workspace = await getWorkspaceSendingContext(workspaceId);
  const data = scopedDb(workspaceId, { userId: session.user.id ?? null });
  const rows = await data.mailboxes.findMany({ orderBy: (t) => t.createdAt });

  const mailboxes: MailboxView[] = await Promise.all(
    rows.map(async (mailbox): Promise<MailboxView> => {
      const ramp = warmupState(
        {
          warmupStartedAt: mailbox.warmupStartedAt,
          dailyCap: mailbox.dailyCap,
          timezone: mailbox.timezone,
        },
        now,
      );

      const window = {
        timezone: mailbox.timezone,
        sendingDays: mailbox.sendingDays,
        windowStart: mailbox.windowStart,
        windowEnd: mailbox.windowEnd,
      };

      const sentToday = await sendCountForDate({
        workspaceId,
        mailboxId: mailbox.id,
        date: localDate(now, mailbox.timezone),
      });

      const opensAt = nextWindowOpening(window, now);

      return {
        id: mailbox.id,
        email: mailbox.email,
        status: mailbox.status,
        lastError: mailbox.lastError,
        connected: mailbox.encryptedRefreshToken !== null,
        // Read from the grant Google actually issued, not from what was asked
        // for — a Phase 5 mailbox holds a send-only one until it is reconnected.
        canReadReplies: canSync(mailbox),
        // Reported separately from `status` on purpose — a calendar fault must
        // never read as "this mailbox has stopped sending".
        calendarStatus: canSyncCalendar(mailbox) ? mailbox.calendarStatus : "unknown",
        calendarError: mailbox.calendarError,
        dailyCap: mailbox.dailyCap,
        windowStart: mailbox.windowStart,
        windowEnd: mailbox.windowEnd,
        sendingDays: [...mailbox.sendingDays],
        timezone: mailbox.timezone,
        sentToday,
        todaysLimit: ramp.limit,
        warmupDay: ramp.day,
        warmupComplete: ramp.complete,
        warmupDaysRemaining: warmupDaysRemaining(
          {
            warmupStartedAt: mailbox.warmupStartedAt,
            dailyCap: mailbox.dailyCap,
            timezone: mailbox.timezone,
          },
          now,
        ),
        windowOpen: isWithinWindow(window, now),
        nextWindowOpening: opensAt ? opensAt.toISOString() : null,
      };
    }),
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Sending</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Mailboxes, rate limits and the kill switch. Everything here is what the worker
          reads before each send — the numbers below are the ones it will use, not a copy.
        </p>
      </header>

      <ConnectBanner />

      <SendingControls
        sendingPaused={workspace.sendingPaused}
        postalAddress={workspace.postalAddress}
        timezone={workspace.timezone}
      />

      <BookingPanel
        bookingUrl={workspace.bookingUrl}
        webhookUrl={calcomWebhookUrl(clientEnv.NEXT_PUBLIC_APP_URL, workspaceId)}
        webhookConfigured={serverEnv().CALCOM_WEBHOOK_SECRET !== undefined}
        // Null when nothing is connected: "reconnect for calendar access" is
        // confusing advice to someone who has not connected anything yet.
        calendarConnected={
          rows.length === 0 ? null : rows.every((mailbox) => canSyncCalendar(mailbox))
        }
      />

      <section aria-labelledby="mailboxes-heading" className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="mailboxes-heading" className="text-sm font-semibold tracking-tight">
            Mailboxes
          </h2>
          <p className="max-w-prose text-xs text-muted-foreground">
            Cold outreach is sent from a Gmail account you connect here. Use a domain you
            can afford to burn — never the address your invoices come from.
          </p>
        </div>

        <MailboxPanel
          mailboxes={mailboxes}
          googleConfigured={isGoogleConfigured()}
          workspaceTimezone={workspace.timezone}
        />
      </section>
    </main>
  );
}
