"use client";

import { useState, useTransition } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import {
  createPromptVersionAction,
  promotePromptAction,
  runPlaygroundAction,
  type PlaygroundRun,
} from "@/server/ai/actions";
import type { PlaygroundLead } from "@/server/db/queries/generations";
import type { PromptVariable } from "@/server/ai/prompts";

export interface PlaygroundVersion {
  id: string;
  version: number;
  active: boolean;
  systemPrompt: string;
  userTemplate: string;
  variables: PromptVariable[];
}

/**
 * Side-by-side prompt comparison — §6.
 *
 * Both sides run against the same lead, and both run with the gate forced open
 * so a thin lead still produces two emails to compare. The gate's real verdict
 * is shown on each result, so "this version writes better copy" and "this lead
 * is not sendable either way" stay separate facts.
 */
export function Playground({
  leads,
  versions,
}: {
  leads: PlaygroundLead[];
  versions: PlaygroundVersion[];
}): React.JSX.Element {
  const active = versions.find((version) => version.active) ?? versions[0];

  const [leadId, setLeadId] = useState(leads[0]?.id ?? "");
  const [leftId, setLeftId] = useState(active?.id ?? "");
  const [rightId, setRightId] = useState(versions[1]?.id ?? active?.id ?? "");

  const [left, setLeft] = useState<PlaygroundRun | null>(null);
  const [right, setRight] = useState<PlaygroundRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function runBoth() {
    setError(null);
    setLeft(null);
    setRight(null);

    startTransition(async () => {
      // Sequential, not parallel: the free-tier provider rate-limits per
      // minute, and two simultaneous calls is the fastest way to see a 429.
      const first = await runPlaygroundAction({ leadId, promptId: leftId });
      if (!first.ok) {
        setError(first.error);
        return;
      }
      setLeft(first.run);

      const second = await runPlaygroundAction({ leadId, promptId: rightId });
      if (!second.ok) {
        setError(second.error);
        return;
      }
      setRight(second.run);
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border p-3">
        <div className="flex min-w-56 flex-1 flex-col gap-1">
          <Label htmlFor="playground-lead" className="text-xs">
            Lead
          </Label>
          <select
            id="playground-lead"
            value={leadId}
            onChange={(event) => setLeadId(event.target.value)}
            className="h-8 w-full rounded-md border border-border bg-transparent px-2 text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {leads.map((lead) => (
              <option key={lead.id} value={lead.id}>
                {[lead.name || "Unnamed", lead.title, lead.companyName]
                  .filter(Boolean)
                  .join(" · ")}
              </option>
            ))}
          </select>
        </div>

        <VersionPicker
          id="playground-left"
          label="Version A"
          value={leftId}
          onChange={setLeftId}
          versions={versions}
        />
        <VersionPicker
          id="playground-right"
          label="Version B"
          value={rightId}
          onChange={setRightId}
          versions={versions}
        />

        <Button type="button" size="sm" onClick={runBoth} disabled={pending || !leadId}>
          {pending ? "Running…" : "Run both"}
        </Button>
      </div>

      <div aria-live="polite">
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <RunPane
          title="Version A"
          version={versions.find((v) => v.id === leftId)}
          run={left}
          pending={pending}
        />
        <RunPane
          title="Version B"
          version={versions.find((v) => v.id === rightId)}
          run={right}
          pending={pending}
        />
      </div>

      <Separator />
      <NewVersionForm base={active} />
    </div>
  );
}

function VersionPicker({
  id,
  label,
  value,
  onChange,
  versions,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  versions: PlaygroundVersion[];
}): React.JSX.Element {
  return (
    <div className="flex w-40 flex-col gap-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 w-full rounded-md border border-border bg-transparent px-2 font-mono text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        {versions.map((version) => (
          <option key={version.id} value={version.id}>
            v{version.version}
            {version.active ? " (active)" : ""}
          </option>
        ))}
      </select>
    </div>
  );
}

function RunPane({
  title,
  version,
  run,
  pending,
}: {
  title: string;
  version: PlaygroundVersion | undefined;
  run: PlaygroundRun | null;
  pending: boolean;
}): React.JSX.Element {
  const [promoting, startPromote] = useTransition();
  const [promoted, setPromoted] = useState<string | null>(null);

  return (
    <section
      aria-label={title}
      className="flex flex-col gap-3 rounded-lg border border-border p-4"
    >
      <header className="flex items-center justify-between gap-2">
        <h2 className="font-mono text-xs text-muted-foreground">
          {title} — v{version?.version ?? "?"}
          {version?.active ? " (active)" : ""}
        </h2>
        {version && !version.active ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={promoting}
            onClick={() =>
              startPromote(async () => {
                const result = await promotePromptAction({ promptId: version.id });
                setPromoted(
                  result.ok ? `v${result.version} is now active` : result.error,
                );
              })
            }
          >
            Promote
          </Button>
        ) : null}
      </header>

      {promoted ? (
        <p aria-live="polite" className="text-xs text-muted-foreground">
          {promoted}
        </p>
      ) : null}

      {pending && !run ? (
        <p className="py-8 text-center text-sm text-muted-foreground">Generating…</p>
      ) : run ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={run.confidence === "high" ? "secondary" : "outline"}
              className="font-mono text-[10px]"
            >
              {run.confidence === "high" ? "● sendable" : "▲ not sendable"}
            </Badge>
            <span className="font-mono text-[11px] text-muted-foreground">
              gate {run.gateTier} · model {run.modelConfidence} ·{" "}
              {run.inputTokens + run.outputTokens} tok · ${run.costUsd} · {run.latencyMs}
              ms{run.repaired ? " · repaired" : ""}
            </span>
          </div>

          {run.personalisationHook ? (
            <p className="rounded-md bg-muted px-3 py-2 text-xs">
              <span className="font-mono text-muted-foreground">hook:</span>{" "}
              {run.personalisationHook}
            </p>
          ) : null}

          <p className="font-mono text-sm font-medium">{run.subject}</p>
          <p className="text-sm leading-relaxed whitespace-pre-wrap">{run.body}</p>

          {run.missingContext.length > 0 ? (
            <ul className="list-disc pl-4 text-xs text-muted-foreground">
              {run.missingContext.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <p className="py-8 text-center text-sm text-muted-foreground">Nothing run yet.</p>
      )}
    </section>
  );
}

/**
 * A new version is written, never an edit of an existing one — see
 * `createVersion`. Prefilled from the active version because the usual change
 * is a sentence, not a rewrite.
 */
function NewVersionForm({
  base,
}: {
  base: PlaygroundVersion | undefined;
}): React.JSX.Element {
  const [systemPrompt, setSystemPrompt] = useState(base?.systemPrompt ?? "");
  const [userTemplate, setUserTemplate] = useState(base?.userTemplate ?? "");
  const [status, setStatus] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <details className="rounded-lg border border-border p-4">
      <summary className="cursor-pointer text-sm font-medium">
        Write a new version
      </summary>

      <div className="mt-3 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Saved as the next version, inactive. Run it against a lead above, compare, then
          promote. Existing versions are never edited — the generations logged against
          them were produced by words that must stay readable.
        </p>

        <div className="flex flex-col gap-1">
          <Label htmlFor="new-system" className="text-xs">
            System prompt
          </Label>
          <Textarea
            id="new-system"
            value={systemPrompt}
            onChange={(event) => setSystemPrompt(event.target.value)}
            rows={12}
            className="font-mono text-xs"
          />
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor="new-template" className="text-xs">
            User template
          </Label>
          <Textarea
            id="new-template"
            value={userTemplate}
            onChange={(event) => setUserTemplate(event.target.value)}
            rows={6}
            className="font-mono text-xs"
          />
          <p className="font-mono text-[11px] text-muted-foreground">
            variables:{" "}
            {(base?.variables ?? []).map((v) => `{{${v.name}}}`).join(" ") || "—"}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={pending || !systemPrompt.trim() || !userTemplate.trim()}
            onClick={() =>
              startTransition(async () => {
                const result = await createPromptVersionAction({
                  systemPrompt,
                  userTemplate,
                  variables: base?.variables ?? [],
                });
                setStatus(
                  result.ok
                    ? `Saved as v${result.version}. Reload to select it above.`
                    : result.error,
                );
              })
            }
          >
            Save version
          </Button>
          <span aria-live="polite" className="text-xs text-muted-foreground">
            {status}
          </span>
        </div>
      </div>
    </details>
  );
}
