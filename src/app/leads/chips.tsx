import { cn } from "@/lib/utils";

/**
 * Status chips for the lead grid — `PLAN.md` §7.
 *
 * "A semantic set (positive reply, bounced, suppressed) that is legible to
 * colour-blind users — never colour alone, always colour plus a glyph or
 * label."
 *
 * Every chip here therefore carries its word. The colour is a scanning aid for
 * people who can use it, and removing it entirely would still leave the grid
 * fully readable — which is the test these have to pass.
 */

/** Stage → tone and glyph. The glyph is what survives when colour does not. */
const STAGE_STYLE: Record<string, { tone: string; glyph: string }> = {
  new: { tone: "text-muted-foreground", glyph: "·" },
  researching: { tone: "text-muted-foreground", glyph: "◦" },
  ready: { tone: "text-foreground", glyph: "▸" },
  contacted: { tone: "text-primary", glyph: "→" },
  opened: { tone: "text-primary", glyph: "◔" },
  replied: { tone: "text-positive", glyph: "↩" },
  positive: { tone: "text-positive", glyph: "★" },
  meeting_scheduled: { tone: "text-positive", glyph: "◆" },
  won: { tone: "text-positive", glyph: "✓" },
  lost: { tone: "text-muted-foreground", glyph: "×" },
  unsubscribed: { tone: "text-suppressed", glyph: "⊘" },
  bounced: { tone: "text-bounced", glyph: "!" },
};

export function stageLabel(stage: string): string {
  return stage.replace(/_/g, " ");
}

export function StageChip({ stage }: { stage: string }): React.JSX.Element {
  const style = STAGE_STYLE[stage] ?? { tone: "text-muted-foreground", glyph: "·" };
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", style.tone)}>
      {/* Fixed-width and `shrink-0` so the labels line up down the column. The
          glyphs are not all in Geist Mono — the arrows come from a fallback
          face and are noticeably wider — so a slot sized for `·` lets `→`
          overflow into the word next to it. */}
      <span
        aria-hidden="true"
        className="inline-block w-3.5 shrink-0 text-center font-mono"
      >
        {style.glyph}
      </span>
      {stageLabel(stage)}
    </span>
  );
}

/**
 * Email status.
 *
 * `valid` is deliberately muted rather than green. `DECISIONS.md` D14: the DNS
 * verifier proves an address *cannot* receive mail and never that it can, so a
 * confident green tick here would be the UI overstating what was checked.
 */
const EMAIL_STYLE: Record<string, { tone: string; glyph: string; title: string }> = {
  unverified: {
    tone: "text-muted-foreground",
    glyph: "·",
    title: "Not checked yet.",
  },
  valid: {
    tone: "text-foreground",
    glyph: "✓",
    title: "The domain accepts mail. The mailbox itself is unproven.",
  },
  risky: {
    tone: "text-warning",
    glyph: "?",
    title: "Deliverable but likely to bounce or be a role address.",
  },
  catch_all: {
    tone: "text-warning",
    glyph: "~",
    title: "The domain accepts everything, so nothing is proven.",
  },
  invalid: {
    tone: "text-destructive",
    glyph: "×",
    title: "This address cannot receive mail.",
  },
};

export function EmailStatusChip({ status }: { status: string }): React.JSX.Element {
  const style = EMAIL_STYLE[status] ?? EMAIL_STYLE["unverified"]!;
  return (
    <span
      className={cn("font-mono text-xs", style.tone)}
      title={style.title}
      aria-label={`Email status: ${status.replace(/_/g, " ")}`}
    >
      {style.glyph}
    </span>
  );
}

export function TagChip({
  name,
  color,
  onRemove,
}: {
  name: string;
  color: string;
  onRemove?: () => void;
}): React.JSX.Element {
  return (
    <span className="inline-flex max-w-40 items-center gap-1 rounded-full border border-border px-1.5 py-px text-xs">
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: color }}
      />
      <span className="truncate">{name}</span>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          // 44px is the tap-target floor; the visual chip is smaller, so the
          // hit area is grown with a pseudo-element rather than the box.
          className="relative -mr-0.5 text-muted-foreground after:absolute after:-inset-2 hover:text-foreground"
          aria-label={`Remove tag ${name}`}
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

/**
 * Timestamps as elapsed time, with the exact value in the title.
 *
 * §7 wants a dense table. "3d" scans; "3 August 2026, 14:22" does not — but the
 * operator sometimes needs the real thing, so it stays one hover away rather
 * than being thrown out.
 */
/** `{ under: seconds this unit covers, per: seconds in one of it, unit }`. */
const SCALE = [
  { under: 60, per: 1, unit: "s" },
  { under: 3_600, per: 60, unit: "m" },
  { under: 86_400, per: 3_600, unit: "h" },
  { under: 604_800, per: 86_400, unit: "d" },
  { under: 2_629_800, per: 604_800, unit: "w" },
  { under: 31_557_600, per: 2_629_800, unit: "mo" },
] as const;

export function relativeTime(value: Date | string | null): string {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  const abs = Math.abs(seconds);

  const step = SCALE.find((entry) => abs < entry.under);
  const text = step
    ? `${Math.max(1, Math.floor(abs / step.per))}${step.unit}`
    : `${Math.floor(abs / 31_557_600)}y`;

  // A scheduled message or an upcoming meeting is genuinely in the future, and
  // rendering that as "3d" would read as "three days ago".
  return seconds < 0 ? `in ${text}` : text;
}

/**
 * The exact timestamp behind the hover.
 *
 * Pinned to a locale and a time zone rather than using `toLocaleString()`,
 * which asks the *runtime* for both. The server and the browser answer
 * differently — Node renders `30/07/2026, 02:25:04` where Chrome renders
 * `30/7/2026, 2:25:04 am` — and React reports that as a hydration mismatch on
 * every row of the table.
 *
 * UTC rather than the viewer's zone, and labelled as such. An outreach tool
 * schedules sends against the *lead's* timezone (§4 stores one per lead), so
 * there is no single local zone that would be right here; a canonical one that
 * says what it is beats a local one that quietly is not.
 */
const EXACT = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

export function TimeAgo({ value }: { value: Date | string | null }): React.JSX.Element {
  if (!value) return <span className="text-muted-foreground">—</span>;
  const date = value instanceof Date ? value : new Date(value);

  return (
    <time
      dateTime={date.toISOString()}
      title={`${EXACT.format(date)} UTC`}
      // The elapsed text is measured against "now", and the server's now is a
      // few hundred milliseconds before the browser's. Almost always that
      // rounds to the same string; across a boundary it does not, and React
      // has no way to tell that difference from a real bug. This is the case
      // `suppressHydrationWarning` exists for — the client's value is the
      // correct one and it keeps it.
      suppressHydrationWarning
      className="font-mono text-xs"
    >
      {relativeTime(date)}
    </time>
  );
}

export function fullName(lead: {
  firstName: string | null;
  lastName: string | null;
}): string {
  const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
  return name || "(no name)";
}
