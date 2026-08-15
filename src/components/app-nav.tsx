"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { CommandPalette } from "@/components/command-palette";
import { ThemeToggle } from "@/components/theme-toggle";
import { cn } from "@/lib/utils";

/**
 * The console shell's top bar — `PLAN.md` §7's "operator's console".
 *
 * Deliberately thin. §7's reference points are trading terminals: the chrome
 * should take as little vertical space as it can, because every row it costs is
 * a row of the lead table the operator does not see, and the density target is
 * fifty of them on a laptop.
 *
 * Every link here points at a page that exists — §0 rule 2 — because a nav full
 * of dead links would make the app look broken rather than unfinished.
 */

const LINKS = [
  { href: "/leads", label: "Leads" },
  { href: "/campaigns", label: "Campaigns" },
  // A channel of its own, sitting beside the email surfaces rather than inside
  // them: nothing on it shares a table, a prompt or a send path with email.
  { href: "/instagram", label: "Instagram" },
  { href: "/inbox", label: "Inbox" },
  { href: "/drafts", label: "Drafts" },
  { href: "/tasks", label: "Tasks" },
  { href: "/meetings", label: "Meetings" },
  // After the working surfaces and before the settings: §1's operator spends
  // their day in the first six and visits this one on a Friday.
  { href: "/analytics", label: "Analytics" },
  { href: "/ai/playground", label: "Playground" },
  { href: "/ai/costs", label: "Usage" },
  { href: "/settings", label: "Sending" },
];

export function AppNav({ workspaceName }: { workspaceName: string }): React.JSX.Element {
  const pathname = usePathname();

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur-sm">
      <div className="mx-auto flex w-full max-w-[110rem] items-center gap-4 px-4 py-2 sm:px-6">
        <Link
          href="/leads"
          className="flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight"
        >
          <span aria-hidden="true" className="font-mono text-primary">
            ◆
          </span>
          <span className="hidden sm:inline">{workspaceName}</span>
        </Link>

        {/*
          The section list is wider than a phone from about eight entries on,
          and it has ten. `min-w-0` lets this flex child shrink below its
          content, and `overflow-x-auto` puts the scroll *here* rather than on
          the document — the global rule is that nothing scrolls the page
          sideways at 320px, not that every row fits.

          `whitespace-nowrap` on the items, so they slide out of view intact
          rather than wrapping "Playground" onto two lines.
        */}
        <nav
          aria-label="Sections"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {LINKS.map((link) => {
            const active = pathname === link.href || pathname.startsWith(`${link.href}/`);
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "shrink-0 rounded-md px-2 py-1 text-xs whitespace-nowrap transition-colors",
                  active
                    ? "bg-secondary text-secondary-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {link.label}
              </Link>
            );
          })}
        </nav>

        <div className="flex shrink-0 items-center gap-2">
          <CommandPalette />
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
