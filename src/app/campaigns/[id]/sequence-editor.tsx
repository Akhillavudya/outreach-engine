"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  addStepAction,
  deleteStepAction,
  reorderStepsAction,
  updateStepAction,
} from "@/server/campaigns/actions";
import { MERGE_FIELDS } from "@/server/campaigns/merge";
import {
  cumulativeSchedule,
  describeDayOffset,
  MAX_SEQUENCE_STEPS,
} from "@/server/campaigns/schedule";

/**
 * The sequence editor — one card per step.
 *
 * **The schedule strip above the list is the most valuable thing on this page.**
 * Delays are relative to the previous step (`DECISIONS.md` D27), so an operator
 * typing "3, 7, 14" is describing days 3, 10 and 24 — and would otherwise only
 * find that out from a prospect. `cumulativeSchedule` computes exactly what the
 * worker will do, so the strip cannot drift from the behaviour.
 */

export interface StepView {
  id: string;
  stepIndex: number;
  channel: "email" | "linkedin_manual" | "whatsapp_manual";
  delayDays: number;
  delayHours: number;
  subjectTemplate: string | null;
  bodyTemplate: string | null;
  useAi: boolean;
  aiPromptId: string | null;
}

export interface PromptChoice {
  id: string;
  label: string;
}

const SELECT_CLASS =
  "h-8 w-full rounded-md border border-border bg-transparent px-2 text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none";

const CHANNEL_LABEL: Record<StepView["channel"], string> = {
  email: "Email",
  linkedin_manual: "LinkedIn (manual)",
  whatsapp_manual: "WhatsApp (manual)",
};

export function SequenceEditor({
  campaignId,
  steps,
  prompts,
  midFlight,
}: {
  campaignId: string;
  steps: StepView[];
  prompts: PromptChoice[];
  midFlight: number;
}): React.JSX.Element {
  const router = useRouter();
  const headingId = useId();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const schedule = cumulativeSchedule(steps);

  function addStep(): void {
    setError(null);
    startTransition(async () => {
      const result = await addStepAction({
        campaignId,
        channel: "email",
        delayDays: 7,
        delayHours: 0,
        subjectTemplate: "",
        bodyTemplate: "Hi {{firstName}},\n\n\n\n{{senderName}}",
        useAi: false,
        aiPromptId: null,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function move(index: number, direction: -1 | 1): void {
    const next = [...steps];
    const target = index + direction;
    const a = next[index];
    const b = next[target];
    if (!a || !b) return;
    next[index] = b;
    next[target] = a;

    setError(null);
    startTransition(async () => {
      const result = await reorderStepsAction({
        campaignId,
        orderedIds: next.map((step) => step.id),
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-lg border border-border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={headingId} className="text-sm font-semibold">
          Sequence
        </h2>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={addStep}
          disabled={pending || steps.length >= MAX_SEQUENCE_STEPS}
        >
          Add a step
        </Button>
      </div>

      {midFlight > 0 ? (
        <Alert>
          <AlertTitle>
            {midFlight} {midFlight === 1 ? "lead is" : "leads are"} mid-sequence
          </AlertTitle>
          <AlertDescription>
            Changes apply to steps they have not reached yet. Anything already sent stays
            as it was sent.
          </AlertDescription>
        </Alert>
      ) : null}

      {steps.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted/40 px-3 py-2 font-mono text-xs">
          {schedule.map((days, index) => (
            <span key={steps[index]?.id ?? index} className="flex items-center gap-1.5">
              {index > 0 ? (
                <span aria-hidden="true" className="text-muted-foreground">
                  ·
                </span>
              ) : null}
              <span>{describeDayOffset(days)}</span>
            </span>
          ))}
          <span className="ml-2 font-sans text-muted-foreground">
            when each step lands, counted from enrolment. Delays are measured from the
            previous step, not from day zero.
          </span>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {steps.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No steps. A campaign with no steps sends nothing — add one.
        </p>
      ) : (
        <ol className="flex flex-col gap-3">
          {steps.map((step, index) => (
            <li key={step.id}>
              <StepCard
                campaignId={campaignId}
                step={step}
                prompts={prompts}
                canMoveUp={index > 0}
                canMoveDown={index < steps.length - 1}
                onMove={(direction) => move(index, direction)}
              />
            </li>
          ))}
        </ol>
      )}

      <MergeFieldLegend />
    </section>
  );
}

function StepCard({
  campaignId,
  step,
  prompts,
  canMoveUp,
  canMoveDown,
  onMove,
}: {
  campaignId: string;
  step: StepView;
  prompts: PromptChoice[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (direction: -1 | 1) => void;
}): React.JSX.Element {
  const router = useRouter();
  const daysId = useId();
  const hoursId = useId();
  const channelId = useId();
  const subjectId = useId();
  const bodyId = useId();
  const promptId = useId();

  const [channel, setChannel] = useState(step.channel);
  const [delayDays, setDelayDays] = useState(String(step.delayDays));
  const [delayHours, setDelayHours] = useState(String(step.delayHours));
  const [subject, setSubject] = useState(step.subjectTemplate ?? "");
  const [body, setBody] = useState(step.bodyTemplate ?? "");
  const [useAi, setUseAi] = useState(step.useAi);
  const [prompt, setPrompt] = useState(step.aiPromptId ?? "");

  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, startTransition] = useTransition();

  function save(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setError(null);
    setMessage(null);

    startTransition(async () => {
      const result = await updateStepAction({
        campaignId,
        stepId: step.id,
        channel,
        delayDays: Number(delayDays) || 0,
        delayHours: Number(delayHours) || 0,
        subjectTemplate: subject,
        bodyTemplate: body,
        useAi,
        aiPromptId: prompt === "" ? null : prompt,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setMessage(result.data.message);
      router.refresh();
    });
  }

  function remove(): void {
    setError(null);
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }

    startTransition(async () => {
      const result = await deleteStepAction({ campaignId, stepId: step.id });
      setConfirmDelete(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <form
      onSubmit={save}
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden="true"
          className="inline-flex size-6 items-center justify-center rounded-md bg-secondary font-mono text-xs"
        >
          {step.stepIndex + 1}
        </span>
        <span className="sr-only">Step {step.stepIndex + 1}</span>

        <select
          id={channelId}
          aria-label={`Step ${step.stepIndex + 1} channel`}
          value={channel}
          onChange={(event) => setChannel(event.target.value as StepView["channel"])}
          className={`${SELECT_CLASS} w-auto`}
        >
          {Object.entries(CHANNEL_LABEL).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1.5">
          <Label htmlFor={daysId} className="text-xs text-muted-foreground">
            after
          </Label>
          <Input
            id={daysId}
            type="number"
            min={0}
            max={365}
            value={delayDays}
            onChange={(event) => setDelayDays(event.target.value)}
            className="h-8 w-16"
          />
          <span className="text-xs text-muted-foreground">days</span>
          <Input
            id={hoursId}
            type="number"
            min={0}
            max={23}
            value={delayHours}
            onChange={(event) => setDelayHours(event.target.value)}
            className="h-8 w-16"
            aria-label={`Step ${step.stepIndex + 1} extra hours`}
          />
          <span className="text-xs text-muted-foreground">hours</span>
        </div>

        <div className="ml-auto flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!canMoveUp || pending}
            onClick={() => onMove(-1)}
            aria-label={`Move step ${step.stepIndex + 1} earlier`}
          >
            ↑
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!canMoveDown || pending}
            onClick={() => onMove(1)}
            aria-label={`Move step ${step.stepIndex + 1} later`}
          >
            ↓
          </Button>
        </div>
      </div>

      {channel !== "email" ? (
        <p className="text-xs text-muted-foreground">
          The system never sends this. It writes the message, puts it on Tasks with a copy
          button and a link, and waits for you to log the send.
        </p>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <label className="flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm">
          <Checkbox
            checked={useAi}
            disabled={channel !== "email"}
            onCheckedChange={(checked) => setUseAi(checked === true)}
          />
          Write this one with AI
        </label>

        {useAi ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={promptId} className="text-xs">
              Prompt
            </Label>
            <select
              id={promptId}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              className={`${SELECT_CLASS} sm:max-w-72`}
            >
              <option value="">Active first-touch prompt</option>
              {prompts.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
            <span className="text-xs text-muted-foreground">
              A draft with nothing specific to say is held for review rather than sent,
              whatever this campaign&rsquo;s approval setting says.
            </span>
          </div>
        ) : null}
      </div>

      {!useAi ? (
        <>
          {channel === "email" ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={subjectId} className="text-xs">
                Subject
              </Label>
              <Input
                id={subjectId}
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                maxLength={500}
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={bodyId} className="text-xs">
              Body
            </Label>
            <Textarea
              id={bodyId}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              rows={8}
              className="font-mono text-xs"
            />
          </div>
        </>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? "Saving…" : "Save step"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={confirmDelete ? "destructive" : "ghost"}
          onClick={remove}
          disabled={pending}
        >
          {confirmDelete ? "Confirm remove" : "Remove"}
        </Button>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {message && !error ? (
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
            {message}
          </p>
        ) : null}
      </div>
    </form>
  );
}

/** The closed vocabulary, so nobody has to guess at `{{compnay}}`. */
function MergeFieldLegend(): React.JSX.Element {
  return (
    <details className="rounded-md border border-border/60 px-3 py-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">Merge fields</summary>
      <ul className="mt-2 grid gap-1 sm:grid-cols-2">
        {MERGE_FIELDS.map((field) => (
          <li key={field.name} className="flex items-baseline gap-2">
            <code className="font-mono text-primary">{`{{${field.name}}}`}</code>
            <span className="text-muted-foreground">{field.description}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 max-w-prose text-muted-foreground">
        A missing value falls back rather than failing the send. Write{" "}
        <code className="font-mono">{`{{company|your team}}`}</code> to choose the
        fallback yourself. A field that is not on this list is rejected when you save,
        because it would otherwise render as nothing in a real email.
      </p>
    </details>
  );
}
