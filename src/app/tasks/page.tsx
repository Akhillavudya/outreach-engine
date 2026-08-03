import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { linkedinDeepLink, whatsappDeepLink } from "@/server/campaigns/deeplink";
import { listOpenTasks, type OpenTask } from "@/server/db/queries/campaigns";

import { TaskList, type TaskView } from "./task-list";

export const metadata = { title: "Tasks" };

/**
 * Everything the system cannot do by itself — `PLAN.md` §3.1 and §8 Phase 6.
 *
 * LinkedIn and WhatsApp are manual-assist channels: the app writes the message
 * and builds the link, and a person sends it. That is a deliberate limit, not a
 * missing feature — anything that logs into LinkedIn on the operator's behalf
 * risks the account the whole business runs on.
 *
 * The deep links are built here, on the server, so the page can also render the
 * *reason* a link could not be built. A task the operator cannot act on is
 * still shown, with the fix spelled out, because a hidden unactionable task is
 * simply a step that never happens.
 */
export default async function TasksPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const open = await listOpenTasks(session.user.workspaceId);
  const tasks = open.map(toView);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Tasks</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          The work that needs your hands. LinkedIn and WhatsApp messages are written for
          you but sent by you — copy the text, open the conversation, then log it here so
          the sequence knows to schedule the next step.
        </p>
      </header>

      <TaskList tasks={tasks} />
    </main>
  );
}

/** Row → what the client component renders, with the deep link already resolved. */
function toView(task: OpenTask): TaskView {
  const name = [task.firstName, task.lastName].filter(Boolean).join(" ").trim();

  return {
    taskId: task.taskId,
    type: task.type,
    title: task.title,
    dueAt: task.dueAt,
    leadId: task.leadId,
    leadName: name || task.email || "Unnamed lead",
    companyName: task.companyName,
    messageId: task.messageId,
    channel: task.channel,
    subject: task.subject,
    bodyText: task.bodyText,
    messageStatus: task.messageStatus,
    campaignId: task.campaignId,
    campaignName: task.campaignName,
    stepIndex: task.stepIndex,
    deepLink:
      task.type === "send_linkedin"
        ? linkedinDeepLink(task.linkedinUrl)
        : task.type === "send_whatsapp"
          ? whatsappDeepLink(task.phone, task.bodyText ?? "")
          : null,
  };
}
