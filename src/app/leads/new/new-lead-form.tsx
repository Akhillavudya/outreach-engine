"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { createLeadAction } from "@/server/leads/actions";
import type { ManualLeadInput } from "@/server/leads/sources/manual";

/**
 * Single-lead capture — §3.1's `manual` adapter.
 *
 * The field order is the order the operator has the information in: they are
 * looking at a LinkedIn profile in another tab, so name and title come first,
 * the profile URL next, and the email — the thing they may have to go and find
 * — after. Notes is deliberately large, because §6 makes it the one channel by
 * which profile context enters the system.
 */

interface FieldProps {
  label: string;
  name: keyof ManualLeadInput;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: string;
  hint?: string;
  invalid?: boolean;
}

function Field({
  label,
  name,
  value,
  onChange,
  placeholder,
  type = "text",
  hint,
  invalid,
}: FieldProps): React.JSX.Element {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        name={name}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-invalid={invalid ?? undefined}
        aria-describedby={hint ? hintId : undefined}
      />
      {hint ? (
        <span id={hintId} className="text-xs text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </div>
  );
}

const EMPTY = {
  firstName: "",
  lastName: "",
  title: "",
  email: "",
  phone: "",
  linkedinUrl: "",
  companyName: "",
  companyWebsite: "",
  companyIndustry: "",
  city: "",
  country: "",
  notes: "",
  tags: "",
};

export function NewLeadForm(): React.JSX.Element {
  const router = useRouter();
  const notesId = useId();
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const set = (key: keyof typeof EMPTY) => (value: string) =>
    setForm((current) => ({ ...current, [key]: value }));

  function onSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setError(null);
    setSaved(null);

    // Blank strings are absent values, not empty ones — sending `""` would
    // store an empty title rather than no title.
    const input: ManualLeadInput = Object.fromEntries(
      Object.entries({
        firstName: form.firstName,
        lastName: form.lastName,
        title: form.title,
        email: form.email,
        phone: form.phone,
        linkedinUrl: form.linkedinUrl,
        companyName: form.companyName,
        companyWebsite: form.companyWebsite,
        companyIndustry: form.companyIndustry,
        city: form.city,
        country: form.country,
        notes: form.notes,
      }).filter(([, value]) => value.trim().length > 0),
    );

    const tags = form.tags
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean);
    if (tags.length > 0) input.tags = tags;

    startTransition(async () => {
      const result = await createLeadAction(input);
      if (!result.ok) {
        setError({
          message: result.error,
          ...(result.field ? { field: result.field } : {}),
        });
        return;
      }
      setSaved(result.leadId);
      setForm(EMPTY);
      router.refresh();
    });
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-6">
      {error ? (
        <Alert variant="destructive">
          <AlertTitle>Not saved</AlertTitle>
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      ) : null}

      {saved ? (
        <Alert>
          <AlertTitle>
            <span className="text-positive" aria-hidden="true">
              ✓
            </span>{" "}
            Lead saved
          </AlertTitle>
          <AlertDescription>
            The form is cleared and ready for the next one.
          </AlertDescription>
        </Alert>
      ) : null}

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="mb-2 text-sm font-medium tracking-tight">Person</legend>
        <Field
          label="First name"
          name="firstName"
          value={form.firstName}
          onChange={set("firstName")}
        />
        <Field
          label="Last name"
          name="lastName"
          value={form.lastName}
          onChange={set("lastName")}
        />
        <Field
          label="Job title"
          name="title"
          value={form.title}
          onChange={set("title")}
          placeholder="Head of Growth"
        />
        <Field
          label="Email"
          name="email"
          type="email"
          value={form.email}
          onChange={set("email")}
          invalid={error?.field === "email"}
          hint="Checked against your suppression list before saving."
        />
        <Field
          label="Phone"
          name="phone"
          value={form.phone}
          onChange={set("phone")}
          invalid={error?.field === "phone"}
        />
        <Field
          label="LinkedIn URL"
          name="linkedinUrl"
          value={form.linkedinUrl}
          onChange={set("linkedinUrl")}
          placeholder="linkedin.com/in/…"
          invalid={error?.field === "linkedinUrl"}
          hint="Stored so you can open it yourself. Nothing is fetched on your behalf."
        />
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="mb-2 text-sm font-medium tracking-tight">Company</legend>
        <Field
          label="Company"
          name="companyName"
          value={form.companyName}
          onChange={set("companyName")}
        />
        <Field
          label="Website"
          name="companyWebsite"
          value={form.companyWebsite}
          onChange={set("companyWebsite")}
          placeholder="example.com"
        />
        <Field
          label="Industry"
          name="companyIndustry"
          value={form.companyIndustry}
          onChange={set("companyIndustry")}
        />
        <Field label="City" name="city" value={form.city} onChange={set("city")} />
        <Field
          label="Country"
          name="country"
          value={form.country}
          onChange={set("country")}
        />
      </fieldset>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={notesId}>Notes</Label>
        <Textarea
          id={notesId}
          value={form.notes}
          onChange={(event) => set("notes")(event.target.value)}
          rows={6}
          placeholder="Paste anything worth knowing — what they posted about, what the company just launched, why now."
        />
        <span className="text-xs text-muted-foreground">
          This is what the AI writes from. Two concrete facts about this specific business
          is the difference between a personalised message and a mail merge.
        </span>
      </div>

      <div className="flex max-w-md flex-col gap-1.5">
        <Label htmlFor="tags">Tags</Label>
        <Input
          id="tags"
          value={form.tags}
          onChange={(event) => set("tags")(event.target.value)}
          placeholder="priority, warm-intro"
        />
        <span className="text-xs text-muted-foreground">Comma-separated.</span>
      </div>

      <div>
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save lead"}
        </Button>
      </div>
    </form>
  );
}
