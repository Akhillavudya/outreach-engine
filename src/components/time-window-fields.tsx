"use client";

import { useId } from "react";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * The sending-window editor, shared by the mailbox settings and the campaign
 * settings — `PLAN.md` §3.3.
 *
 * Extracted rather than copied. Two window editors that render the schedule
 * differently from how the worker enforces it would be worse than one: the
 * operator would have two mental models of the same rule and no way to know
 * which the sends followed.
 */

export const DAYS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 7, label: "Sun" },
] as const;

/** Minutes from midnight → the `<input type="time">` value. */
export function toTimeValue(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** The `<input type="time">` value → minutes from midnight, or `null`. */
export function fromTimeValue(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return Number.isFinite(minutes) ? minutes : null;
}

export interface TimeWindowValue {
  start: string;
  end: string;
  days: number[];
}

export function TimeWindowFields({
  value,
  onChange,
  disabled,
  hint,
}: {
  value: TimeWindowValue;
  onChange: (next: TimeWindowValue) => void;
  disabled?: boolean;
  hint?: string;
}): React.JSX.Element {
  const startId = useId();
  const endId = useId();
  const daysHintId = useId();

  function toggleDay(day: number, checked: boolean): void {
    onChange({
      ...value,
      days: checked
        ? [...value.days, day].sort((a, b) => a - b)
        : value.days.filter((d) => d !== day),
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={startId}>Window opens</Label>
          <Input
            id={startId}
            type="time"
            value={value.start}
            disabled={disabled}
            onChange={(event) => onChange({ ...value, start: event.target.value })}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor={endId}>Window closes</Label>
          <Input
            id={endId}
            type="time"
            value={value.end}
            disabled={disabled}
            onChange={(event) => onChange({ ...value, end: event.target.value })}
          />
        </div>
      </div>

      <fieldset className="flex flex-col gap-2" aria-describedby={daysHintId}>
        <legend className="text-sm font-medium">Sending days</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {DAYS.map((day) => (
            <label
              key={day.value}
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm"
            >
              <Checkbox
                checked={value.days.includes(day.value)}
                disabled={disabled}
                onCheckedChange={(checked) => toggleDay(day.value, checked === true)}
              />
              {day.label}
            </label>
          ))}
        </div>
        <span id={daysHintId} className="text-xs text-muted-foreground">
          {hint ??
            "Hours are measured in the lead's timezone where it is known, and the mailbox's otherwise."}
        </span>
      </fieldset>
    </div>
  );
}
