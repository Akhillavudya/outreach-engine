"use client";

import { MoonIcon, SunIcon } from "lucide-react";
import { useTheme } from "next-themes";

import { Button } from "@/components/ui/button";

/**
 * Dark/light switch — `PLAN.md` §8 Phase 3 lists "Dark mode", and §7 says it is
 * "the default, not an afterthought". The provider already defaults to dark;
 * this is the escape hatch for a bright room.
 *
 * **Both icons are rendered and CSS picks one.** The obvious implementation —
 * read the theme, render the matching icon — cannot work during SSR, because
 * the server does not know which theme the browser will apply. The usual patch
 * is a `mounted` flag set in an effect, which trades a hydration mismatch for a
 * cascading render and a frame of wrong icon.
 *
 * `next-themes` puts the class on `<html>` in a blocking inline script, before
 * React hydrates, so a `dark:` variant is already correct on the very first
 * paint. No effect, no flash, no mismatch — the markup is identical on both
 * sides and only the stylesheet resolves it.
 */
export function ThemeToggle(): React.JSX.Element {
  const { resolvedTheme, setTheme } = useTheme();

  return (
    <Button
      variant="ghost"
      size="icon-sm"
      onClick={() => setTheme(resolvedTheme === "light" ? "dark" : "light")}
      // Static, because a label that named the *target* theme would be wrong on
      // the server for the same reason the icon would be.
      aria-label="Toggle dark mode"
      title="Toggle dark mode"
    >
      <MoonIcon aria-hidden="true" className="hidden dark:block" />
      <SunIcon aria-hidden="true" className="block dark:hidden" />
    </Button>
  );
}
