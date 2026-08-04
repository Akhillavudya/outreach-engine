"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { LEAD_STAGES, leadQueryToHref, leadQuerySchema } from "@/server/leads/filters";

import { stageLabel } from "@/app/leads/chips";

/**
 * The ⌘K command palette — `PLAN.md` §7's first keyboard shortcut.
 *
 * Navigation and filters only. It deliberately cannot *do* anything — no
 * "delete selected", no "suppress" — because a palette that performs
 * destructive actions puts them one fuzzy match away from a typo, and §7 wants
 * every destructive action confirmed rather than accelerated.
 *
 * Composed from `cmdk` for the listbox inside the project's own Base UI dialog,
 * so there is one focus trap on the page rather than two. See `DECISIONS.md`
 * D19.
 */

interface Command {
  id: string;
  label: string;
  hint?: string;
  href: string;
  group: string;
}

function buildCommands(): Command[] {
  const base = leadQuerySchema.parse({});

  return [
    { id: "leads", label: "All leads", href: "/leads", group: "Go to" },
    { id: "import", label: "Import a CSV", href: "/leads/import", group: "Go to" },
    { id: "new", label: "Add a lead by hand", href: "/leads/new", group: "Go to" },
    { id: "campaigns", label: "Campaigns", href: "/campaigns", group: "Go to" },
    {
      id: "campaign-new",
      label: "New campaign",
      hint: "Starts as a draft with four steps",
      href: "/campaigns/new",
      group: "Go to",
    },
    {
      id: "inbox",
      label: "Inbox",
      hint: "Replies, grouped by what the sender meant",
      href: "/inbox",
      group: "Go to",
    },
    {
      id: "drafts",
      label: "Drafts",
      hint: "AI drafts and held sequence steps",
      href: "/drafts",
      group: "Go to",
    },
    {
      id: "tasks",
      label: "Tasks",
      hint: "LinkedIn and WhatsApp messages to send by hand",
      href: "/tasks",
      group: "Go to",
    },
    {
      id: "analytics",
      label: "Analytics",
      hint: "Which sequence step is actually producing replies",
      href: "/analytics",
      group: "Go to",
    },

    ...LEAD_STAGES.map((stage) => ({
      id: `stage-${stage}`,
      label: `Leads at ${stageLabel(stage)}`,
      href: leadQueryToHref({ ...base, stage: [stage] }),
      group: "Filter",
    })),

    {
      id: "filter-no-email",
      label: "Leads with no email address",
      hint: "Nothing can be sent to these",
      href: leadQueryToHref({ ...base, hasEmail: false }),
      group: "Filter",
    },
    {
      id: "filter-invalid",
      label: "Leads with an invalid address",
      href: leadQueryToHref({ ...base, status: ["invalid"] }),
      group: "Filter",
    },
    {
      id: "filter-dnc",
      label: "Do-not-contact leads",
      href: leadQueryToHref({ ...base, dnc: true }),
      group: "Filter",
    },
    {
      id: "filter-untagged",
      label: "Untagged leads",
      href: leadQueryToHref({ ...base, untagged: true }),
      group: "Filter",
    },
    {
      id: "sort-newest",
      label: "Newest leads first",
      href: leadQueryToHref({ ...base, sort: "created", dir: "desc" }),
      group: "Sort",
    },
    {
      id: "sort-score",
      label: "Highest score first",
      href: leadQueryToHref({ ...base, sort: "score", dir: "desc" }),
      group: "Sort",
    },
  ];
}

export function CommandPalette(): React.JSX.Element {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const commands = buildCommands();

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      // Ctrl as well as ⌘: this is a desktop tool and the operator may be on
      // either platform, and `⌘K` in the docs would be a lie on Windows.
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setOpen((current) => !current);
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  const go = useCallback(
    (href: string) => {
      setOpen(false);
      router.push(href);
    },
    [router],
  );

  const groups = [...new Set(commands.map((command) => command.group))];

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
        className="gap-2 text-muted-foreground"
      >
        <span>Search</span>
        <CommandShortcut>⌘K</CommandShortcut>
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent showCloseButton={false} className="p-0 sm:max-w-lg">
          {/* A dialog needs an accessible name even when its visible surface is
              just a search field. */}
          <DialogTitle className="sr-only">Command palette</DialogTitle>
          <DialogDescription className="sr-only">
            Jump to a page or apply a filter.
          </DialogDescription>

          <Command loop>
            <CommandInput placeholder="Jump to a page or a filter…" />
            <CommandList>
              <CommandEmpty>Nothing matches that.</CommandEmpty>
              {groups.map((group, index) => (
                <div key={group}>
                  {index > 0 ? <CommandSeparator /> : null}
                  <CommandGroup heading={group}>
                    {commands
                      .filter((command) => command.group === group)
                      .map((command) => (
                        <CommandItem
                          key={command.id}
                          value={`${command.label} ${command.hint ?? ""}`}
                          onSelect={() => go(command.href)}
                        >
                          <span className="flex-1">{command.label}</span>
                          {command.hint ? (
                            <span className="text-xs text-muted-foreground">
                              {command.hint}
                            </span>
                          ) : null}
                        </CommandItem>
                      ))}
                  </CommandGroup>
                </div>
              ))}
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
    </>
  );
}
