"use client";

import {
  CalendarDays,
  Camera,
  ChartLine,
  Coins,
  FileText,
  FlaskConical,
  Inbox,
  ListChecks,
  Megaphone,
  PanelLeft,
  SlidersHorizontal,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

import { CommandPalette } from "@/components/command-palette";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The console chrome — `PLAN.md` §7's "operator's console".
 *
 * A left rail rather than a top bar. §7's density target is fifty lead rows on
 * a laptop, and a bar spends the one axis the table cannot spare: every row of
 * chrome is a row of leads the operator does not see. A rail spends horizontal
 * space instead — of which a lead table with eight narrow columns has plenty —
 * and it collapses to an icon strip when it does not.
 *
 * The rail carries navigation and slow-moving facts. The top bar keeps only
 * what changes minute to minute: today's count against today's ceiling, and
 * whether the worker is allowed to send at all.
 *
 * This component owns the whole chrome, including the slot the page renders
 * into, so that the collapsed and drawer states live in one place. Pages below
 * it are unchanged and unaware — they still render their own `<main>` and are
 * simply handed a narrower box to do it in.
 */

/**
 * Persisted in a cookie rather than `localStorage` so the server knows the
 * width on the first paint. `localStorage` cannot be read during SSR, so the
 * rail would render expanded and snap shut after hydration on every full load.
 *
 * The name is duplicated in `console-shell.tsx`, which reads it. It is not
 * imported from there because that module is server-only, and a `"use client"`
 * file cannot pull it into the browser bundle.
 */
const COLLAPSED_COOKIE = "oe-nav-collapsed";

/**
 * Every link points at a page that exists — §0 rule 2 — because a nav full of
 * dead links would make the app look broken rather than unfinished.
 *
 * The icons are not decoration: they are the entire label when the rail is
 * collapsed, so each one has to be legible at 16px and distinct from its
 * neighbours. `Camera` stands in for Instagram — lucide 1.x dropped its brand
 * glyphs, and a camera is closer to the thing than a generic square.
 */
const LINKS: { href: string; label: string; icon: LucideIcon }[] = [
  { href: "/leads", label: "Leads", icon: Users },
  { href: "/campaigns", label: "Campaigns", icon: Megaphone },
  // A channel of its own, sitting beside the email surfaces rather than inside
  // them: nothing on it shares a table, a prompt or a send path with email.
  { href: "/instagram", label: "Instagram", icon: Camera },
  { href: "/inbox", label: "Inbox", icon: Inbox },
  { href: "/drafts", label: "Drafts", icon: FileText },
  { href: "/tasks", label: "Tasks", icon: ListChecks },
  { href: "/meetings", label: "Meetings", icon: CalendarDays },
  // After the working surfaces and before the settings: §1's operator spends
  // their day in the first six and visits this one on a Friday.
  { href: "/analytics", label: "Analytics", icon: ChartLine },
  { href: "/ai/playground", label: "Playground", icon: FlaskConical },
  { href: "/ai/costs", label: "Usage", icon: Coins },
  { href: "/settings", label: "Sending", icon: SlidersHorizontal },
];

/** What the chrome shows about sending. Assembled by `ConsoleShell`. */
export interface SendingSummary {
  /** Messages sent today, summed across mailboxes in each mailbox's own zone. */
  sentToday: number;
  /** Today's ceiling — the warm-up ramp, not the configured cap. */
  limitToday: number;
  /** §3.3's kill switch, mailbox count and health, collapsed to one state. */
  status: "paused" | "no-mailbox" | "attention" | "ready";
  mailboxCount: number;
  /** Whether any mailbox's sending window is open right now. */
  windowOpen: boolean;
}

const STATUS_LABEL: Record<SendingSummary["status"], string> = {
  paused: "paused",
  "no-mailbox": "no mailbox",
  attention: "needs attention",
  ready: "ready",
};

const STATUS_TONE: Record<SendingSummary["status"], string> = {
  paused: "border-warning/40 text-warning",
  "no-mailbox": "border-border text-muted-foreground",
  attention: "border-destructive/40 text-destructive",
  ready: "border-positive/40 text-positive",
};

/** Segments in the top bar's send meter. Twenty reads as a gauge, not a count. */
const METER_SEGMENTS = 20;

export function AppNav({
  workspaceName,
  defaultCollapsed,
  sending,
  children,
}: {
  workspaceName: string;
  defaultCollapsed: boolean;
  sending: SendingSummary;
  children: React.ReactNode;
}): React.JSX.Element {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Navigating inside the drawer should not leave it covering the page it just
  // opened. Keyed on the path rather than on the click, so a browser Back
  // closes it too.
  //
  // Adjusted during render rather than in an effect: an effect would paint the
  // new page with the drawer still over it for one frame, and React's own
  // guidance is that state derived from a changed prop belongs here.
  const [drawerPath, setDrawerPath] = useState(pathname);
  if (drawerPath !== pathname) {
    setDrawerPath(pathname);
    setDrawerOpen(false);
  }

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  function toggleCollapsed(): void {
    const next = !collapsed;
    setCollapsed(next);
    // A year, so the rail stays how the operator left it. Not `Secure`, because
    // the app is served over plain HTTP in development and a `Secure` cookie
    // would silently never be written there.
    document.cookie = `${COLLAPSED_COOKIE}=${next ? "1" : "0"}; path=/; max-age=31536000; samesite=lax`;
  }

  const filled =
    sending.limitToday > 0
      ? Math.min(
          METER_SEGMENTS,
          Math.round((sending.sentToday / sending.limitToday) * METER_SEGMENTS),
        )
      : 0;

  return (
    <div className="flex min-h-full flex-1">
      {/*
        The drawer's scrim. Rendered only when open so it cannot swallow clicks
        on the page, and `sm:hidden` because above that the rail is in flow and
        there is nothing to dismiss.
      */}
      {drawerOpen ? (
        <button
          type="button"
          aria-label="Close navigation"
          onClick={() => setDrawerOpen(false)}
          className="fixed inset-0 z-40 bg-background/70 backdrop-blur-sm sm:hidden"
        />
      ) : null}

      <aside
        id="app-sidebar"
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width,transform,visibility] duration-200",
          // Off-canvas below `sm`. `invisible` and not just the translate:
          // a rail that is merely shifted out of view is still in the tab
          // order, and keyboard focus would disappear off the left edge.
          drawerOpen ? "visible translate-x-0" : "invisible -translate-x-full",
          // From `sm` up it is a real column of the layout, full-height and
          // sticky so the stats footer sits on the bottom of the viewport
          // rather than the bottom of a long page.
          "sm:visible sm:sticky sm:top-0 sm:h-svh sm:translate-x-0",
          collapsed && "sm:w-14",
        )}
      >
        <div className="flex h-12 shrink-0 items-center gap-1 border-b border-sidebar-border px-2">
          <Link
            href="/leads"
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1",
              collapsed && "sm:flex-none sm:justify-center sm:px-0",
            )}
          >
            <span
              aria-hidden="true"
              className="grid size-7 shrink-0 place-items-center rounded-md bg-sidebar-primary font-mono text-sm font-semibold text-sidebar-primary-foreground"
            >
              {workspaceName.slice(0, 1).toUpperCase()}
            </span>
            <span className={cn("min-w-0 flex-1", collapsed && "sm:hidden")}>
              <span className="block truncate text-xs leading-tight font-semibold tracking-[0.14em] uppercase">
                {workspaceName}
              </span>
              <span className="block truncate text-[0.625rem] leading-tight text-muted-foreground">
                outreach
              </span>
            </span>
          </Link>

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={toggleCollapsed}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            aria-controls="app-sidebar"
            className={cn("hidden shrink-0 sm:inline-flex", collapsed && "sm:hidden")}
          >
            <PanelLeft aria-hidden="true" />
          </Button>

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setDrawerOpen(false)}
            aria-label="Close navigation"
            className="shrink-0 sm:hidden"
          >
            <X aria-hidden="true" />
          </Button>
        </div>

        {/*
          `overflow-y-auto` here rather than on the aside, so the brand block
          and the stats footer stay put while eleven items scroll between them
          on a short window.
        */}
        <nav
          aria-label="Sections"
          className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-2"
        >
          {LINKS.map((link) => {
            const active = pathname === link.href || pathname.startsWith(`${link.href}/`);
            const Icon = link.icon;
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? "page" : undefined}
                // The only label a collapsed rail has. Native `title` rather
                // than a tooltip primitive: it needs no provider, no portal and
                // no JavaScript, and it is what a keyboard user gets anyway.
                title={collapsed ? link.label : undefined}
                className={cn(
                  // 44px of target on a phone, 36 on the desktop rail where
                  // §7's density matters and the pointer is precise.
                  "relative flex min-h-11 items-center gap-3 rounded-md py-1.5 pr-2 pl-3 text-sm transition-colors sm:min-h-9",
                  collapsed && "sm:justify-center sm:px-0",
                  active
                    ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                    : "text-muted-foreground hover:bg-sidebar-accent/50 hover:text-sidebar-foreground",
                )}
              >
                {active ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 bottom-1.5 left-0 w-[3px] rounded-r-full bg-sidebar-primary"
                  />
                ) : null}
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className={cn("truncate", collapsed && "sm:sr-only")}>
                  {link.label}
                </span>
              </Link>
            );
          })}
        </nav>

        <div className="shrink-0 border-t border-sidebar-border px-3 py-2.5">
          <dl className={cn("flex flex-col gap-1", collapsed && "sm:hidden")}>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-[0.6875rem] text-muted-foreground">mailboxes</dt>
              <dd data-numeric className="text-xs">
                {sending.mailboxCount}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-[0.6875rem] text-muted-foreground">window</dt>
              <dd className="text-xs">{sending.windowOpen ? "open" : "closed"}</dd>
            </div>
          </dl>

          {/* Collapsed, there is room for one number. The mailbox count is the
              one that answers "is anything wired up at all". */}
          <p
            data-numeric
            aria-hidden="true"
            className={cn(
              "hidden text-center text-xs text-muted-foreground",
              collapsed && "sm:block",
            )}
          >
            {sending.mailboxCount}
          </p>
        </div>
      </aside>

      {/*
        `min-w-0` is load-bearing: without it this flex child refuses to shrink
        below the width of the widest table inside it, and the *document* scrolls
        sideways at 320px instead of the table doing it.
      */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background/90 px-2 backdrop-blur-sm sm:gap-3 sm:px-4">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation"
            aria-expanded={drawerOpen}
            aria-controls="app-sidebar"
            className="shrink-0 sm:hidden"
          >
            <PanelLeft aria-hidden="true" />
          </Button>

          {/* Expanding the rail from the top bar, for the state where the rail
              itself has no room for the control. */}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={toggleCollapsed}
            aria-label="Expand sidebar"
            title="Expand sidebar"
            aria-expanded={false}
            aria-controls="app-sidebar"
            className={cn("hidden shrink-0", collapsed && "sm:inline-flex")}
          >
            <PanelLeft aria-hidden="true" />
          </Button>

          <p className="flex min-w-0 items-center gap-2">
            <span data-numeric className="text-xs whitespace-nowrap">
              <span className="font-semibold text-foreground">{sending.sentToday}</span>
              <span className="text-muted-foreground">/{sending.limitToday}</span>
            </span>
            <span className="hidden text-[0.6875rem] tracking-wider text-muted-foreground uppercase sm:inline">
              sent today
            </span>
            <span
              aria-hidden="true"
              className="hidden items-center gap-px md:flex"
              // The number above is the accessible version of this; the meter
              // is a second, faster read of the same fact.
            >
              {Array.from({ length: METER_SEGMENTS }, (_, i) => (
                <span
                  key={i}
                  className={cn(
                    "h-3 w-0.5 rounded-full",
                    // Not `bg-muted`: on the light theme that is a hair off the
                    // background and the empty half of the gauge disappears.
                    i < filled ? "bg-primary" : "bg-muted-foreground/25",
                  )}
                />
              ))}
            </span>
          </p>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[0.6875rem] whitespace-nowrap",
                STATUS_TONE[sending.status],
              )}
            >
              {/* Colour is never the only signal — §7. The label carries it. */}
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
              {STATUS_LABEL[sending.status]}
            </span>
            <CommandPalette />
            <ThemeToggle />
          </div>
        </header>

        {children}
      </div>
    </div>
  );
}
