import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { pastMeetings, upcomingMeetings } from "@/server/db/queries/meetings";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";

import { MeetingList, type MeetingView } from "./meeting-list";

export const metadata = { title: "Meetings" };

/**
 * The calls — `PLAN.md` §8 Phase 8, and §1's whole point: "so the operator
 * spends their time on calls, not on prospecting admin."
 *
 * §7's rule for a screen like this is that every automated decision must be
 * visible and reversible. So the page does not just list bookings: each one
 * shows the brief the system wrote, and each carries the three buttons that
 * override whatever the system concluded — held, no-show, cancelled — routed
 * through the same `stage.ts` table the webhook uses, so an operator's
 * correction and Cal.com's report cannot diverge.
 *
 * Split into upcoming and past rather than one list sorted by time, because the
 * two are read for opposite reasons: upcoming is "what am I preparing for", past
 * is "what still needs recording".
 */
export default async function MeetingsPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const workspaceId = session.user.workspaceId;
  const now = new Date();

  const [upcoming, past, workspace] = await Promise.all([
    upcomingMeetings(workspaceId, now),
    pastMeetings(workspaceId, now),
    getWorkspaceSendingContext(workspaceId),
  ]);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Meetings</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Every call booked through your link. The brief is written from that lead&rsquo;s
          whole history a day before you speak, so you can read one screen instead of
          scrolling their timeline.
        </p>
      </header>

      {workspace.bookingUrl ? null : (
        <p className="rounded-lg border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
          No booking link is set yet, so nothing can be booked.{" "}
          <a href="/settings" className="text-primary underline underline-offset-2">
            Add your Cal.com link in Sending settings
          </a>
          , then paste the webhook URL shown there into Cal.com.
        </p>
      )}

      <MeetingList
        upcoming={upcoming.map(toView)}
        past={past.map(toView)}
      />
    </main>
  );
}

/** Row → what the client component renders. */
function toView(row: {
  id: string;
  leadId: string;
  title: string | null;
  startAt: Date;
  endAt: Date;
  status: string;
  attendeeEmail: string | null;
  brief: string | null;
  leadFirstName: string | null;
  leadLastName: string | null;
  leadEmail: string | null;
  leadStage: string;
  companyName: string | null;
}): MeetingView {
  const name = [row.leadFirstName, row.leadLastName].filter(Boolean).join(" ").trim();

  return {
    id: row.id,
    leadId: row.leadId,
    title: row.title,
    startAt: row.startAt,
    endAt: row.endAt,
    status: row.status,
    attendeeEmail: row.attendeeEmail,
    brief: row.brief,
    leadName: name || row.leadEmail || "Unnamed lead",
    leadStage: row.leadStage,
    companyName: row.companyName,
  };
}
