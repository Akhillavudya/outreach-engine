"use client";

import { cn } from "@/lib/utils";

/**
 * The two form primitives both search panels use.
 *
 * Pulled out of `scrape-panel.tsx` when the bulk panel needed the same pair.
 * Native `<select>` rather than the Base UI listbox used elsewhere in the app,
 * for the reason the original noted: these are plain forms filled in one pass,
 * and a listbox that has to be opened is slower to fill in than one that does
 * not.
 */

/** A label, its control and a hint, wired together. */
export function Field({
  id,
  label,
  hint,
  className,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      {children}
      {hint ? <span className="text-[0.6875rem] text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

export function NativeSelect({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>): React.JSX.Element {
  return (
    <select
      className={cn(
        "h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
