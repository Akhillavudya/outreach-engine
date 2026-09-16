import { stripCodeFence } from "@/server/ai/output";
import { getActivePrompt, promptVariables, renderTemplate } from "@/server/ai/prompts";
import { costUsd, createLlmProvider, type LlmProvider } from "@/server/clients/llm";
import {
  leadDetail,
  leadTimeline,
  type TimelineEntry,
} from "@/server/db/queries/timeline";
import type { ScopedDb } from "@/server/db/scoped";

/**
 * The pre-meeting brief — `PLAN.md` §8 Phase 8: "Pre-meeting brief generated
 * from the lead's timeline."
 *
 * ## Why the timeline and nothing else
 *
 * §6 draws a hard boundary: the AI works from "stored fields only" and "never
 * fetches a LinkedIn profile". That rule is about personalisation, and it
 * applies here with more force, not less — a brief that invented a fact about a
 * business would be read out loud on a call. So the input is exactly what this
 * database already holds: the lead, their company, and `leadTimeline`, which
 * already unions activities, messages, replies, opens, meetings and tasks into
 * one chronological list. Nothing new is queried and nothing is fetched.
 *
 * ## What it is for
 *
 * The operator is about to talk to someone they emailed three weeks ago. The
 * brief answers, in one screen: who is this, what did I say, what did they say
 * back, and what should I open with. It is not a summary of the product's
 * opinion of the lead — it is the last five minutes of reading, done in advance.
 *
 * Follows §6's operational rules like every other model call in the system: the
 * prompt is loaded from `aiPrompts` by name and active version rather than
 * inlined, and every generation is logged to `aiGenerations` with token counts
 * and cost.
 */

/** The prompt name, seeded by `scripts/seed-prompt.ts`. */
export const BRIEF_PROMPT = "meeting.brief";

/** How many timeline entries the model sees. */
const TIMELINE_LIMIT = 40;

/**
 * Generous for prose that runs to a few hundred words, because the cost of
 * being wrong is asymmetric: unused ceiling is free, while a ceiling one token
 * short throws `truncated` and burns the whole generation. The briefs measured
 * on 2026-09-16 landed around 600 characters.
 */
const BRIEF_MAX_OUTPUT_TOKENS = 4_096;

export class BriefError extends Error {
  constructor(
    message: string,
    readonly kind: "meeting_not_found" | "lead_not_found" | "prompt_not_found" | "empty",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "BriefError";
  }
}

export interface BriefOptions {
  now?: Date;
  /** Injected in tests. Defaults to the provider named by `LLM_PROVIDER`. */
  provider?: LlmProvider;
  signal?: AbortSignal;
  /** Regenerate a brief that already exists. Off by default. */
  force?: boolean;
}

export type BriefResult =
  | {
      kind: "generated";
      meetingId: string;
      brief: string;
      usage: {
        inputTokens: number;
        outputTokens: number;
        costUsd: string;
        model: string;
        latencyMs: number;
      };
    }
  /** §0 rule 7's guard: a redelivered job must not spend a second model call. */
  | { kind: "already_generated"; meetingId: string };

/**
 * Renders the timeline for the prompt.
 *
 * Oldest first — the opposite of the UI, which shows newest first. A model
 * reading a story benefits from reading it forwards, and the operator scanning
 * for "what happened last" benefits from the reverse.
 */
export function renderTimeline(entries: TimelineEntry[]): string {
  if (entries.length === 0) return "(nothing has happened with this lead yet)";

  return [...entries]
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
    .map((entry) => {
      const when = entry.occurredAt.toISOString().slice(0, 10);
      const detail = entry.detail?.trim();
      const status = entry.status ? ` [${entry.status}]` : "";
      return detail
        ? `- ${when} · ${entry.title}${status}\n    ${detail.replace(/\s+/g, " ").slice(0, 400)}`
        : `- ${when} · ${entry.title}${status}`;
    })
    .join("\n");
}

export async function generateMeetingBrief(
  data: ScopedDb,
  meetingId: string,
  options: BriefOptions = {},
): Promise<BriefResult> {
  const now = options.now ?? new Date();

  const meeting = await data.meetings.findById(meetingId);
  if (!meeting) {
    throw new BriefError("That meeting no longer exists.", "meeting_not_found");
  }

  if (meeting.brief !== null && !options.force) {
    return { kind: "already_generated", meetingId };
  }

  const lead = await leadDetail(data.workspaceId, meeting.leadId);
  if (!lead) {
    throw new BriefError("That meeting's lead no longer exists.", "lead_not_found");
  }

  const prompt = await getActivePrompt(data, BRIEF_PROMPT);
  const provider = options.provider ?? createLlmProvider();
  const timeline = await leadTimeline(data.workspaceId, meeting.leadId, TIMELINE_LIMIT);

  const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim();

  const userMessage = renderTemplate(prompt.userTemplate, promptVariables(prompt), {
    name: name || lead.email || "the prospect",
    title: lead.title ?? "",
    company: lead.companyName ?? "",
    industry: lead.companyIndustry ?? "",
    notes: lead.notes ?? "",
    meetingTitle: meeting.title ?? "",
    meetingStart: meeting.startAt.toISOString(),
    timeline: renderTimeline(timeline),
  });

  const completion = await provider.complete({
    system: prompt.systemPrompt,
    user: userMessage,
    // A brief is prose. Left as the default `"json"`, the provider returns a
    // JSON string literal and the brief is stored with its newlines and dashes
    // escaped — readable to a parser, not to the operator it is written for.
    responseFormat: "text",
    // Thinking off, not merely bounded. The timeline this prompt summarises is
    // already assembled; there is no reasoning step to buy, and on 2026-09-16
    // thinking was what kept consuming the ceiling and failing the job with
    // `MAX_TOKENS` on roughly a 7% margin. `BRIEF_MAX_OUTPUT_TOKENS` then gives
    // the answer room that no longer has to be shared.
    thinkingBudgetTokens: 0,
    maxOutputTokens: BRIEF_MAX_OUTPUT_TOKENS,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  // Prose, not JSON — so there is no shape to fail to parse and no repair round
  // trip to pay for. The only failure mode is an empty answer, and the fence
  // strip is there because models wrap prose in ``` about one time in twenty.
  const brief = stripCodeFence(completion.text).trim();
  const cost = costUsd(completion.model, completion.inputTokens, completion.outputTokens);

  await data.aiGenerations.insert(
    {
      leadId: meeting.leadId,
      promptId: prompt.id,
      model: completion.model,
      inputTokens: completion.inputTokens,
      outputTokens: completion.outputTokens,
      costUsd: cost,
      latencyMs: completion.latencyMs,
      output: { meetingId: meeting.id, brief },
      accepted: brief.length > 0 ? null : false,
    },
    "ai_generation.meeting_brief",
  );

  if (brief.length === 0) {
    // The tokens are logged above even though the answer is unusable — they
    // were still spent, and §6's cost dashboard must not understate spend.
    throw new BriefError("The model returned an empty brief.", "empty");
  }

  await data.meetings.update(
    meeting.id,
    { brief, briefGeneratedAt: now },
    "meeting.brief_generated",
  );

  return {
    kind: "generated",
    meetingId: meeting.id,
    brief,
    usage: {
      inputTokens: completion.inputTokens,
      outputTokens: completion.outputTokens,
      costUsd: cost,
      model: completion.model,
      latencyMs: completion.latencyMs,
    },
  };
}
