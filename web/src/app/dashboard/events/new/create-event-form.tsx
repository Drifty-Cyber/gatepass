"use client";

import { useActionState } from "react";
import { FormError, FormField, SubmitButton } from "@/components/form-field";
import { type CreateEventState, createEvent } from "./actions";

const TIMEZONES = ["Africa/Lagos", "Africa/Accra", "Africa/Nairobi", "Africa/Johannesburg", "Europe/London", "UTC"];

export function CreateEventForm() {
  const [state, action, pending] = useActionState<CreateEventState, FormData>(createEvent, {});
  const errors = state.fieldErrors ?? {};
  const v = state.values ?? {};

  return (
    <form action={action} className="flex max-w-xl flex-col gap-4">
      <FormField id="title" label="Event name" required maxLength={150} defaultValue={v.title} error={errors.title} />
      <div className="flex flex-col gap-1.5">
        <label htmlFor="description" className="text-sm font-medium">
          Description
        </label>
        <textarea
          id="description"
          name="description"
          rows={4}
          maxLength={5000}
          defaultValue={v.description}
          className="rounded-lg border border-neutral-300 bg-transparent px-3 py-2 dark:border-neutral-700"
        />
      </div>
      <FormField id="venue_name" label="Venue" required maxLength={150} defaultValue={v.venue_name} error={errors.venue_name} />
      <FormField id="venue_address" label="Address" maxLength={255} defaultValue={v.venue_address} error={errors.venue_address} />
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="starts_at" label="Starts" type="datetime-local" required defaultValue={v.starts_at} error={errors.starts_at} />
        <FormField id="ends_at" label="Ends" type="datetime-local" required defaultValue={v.ends_at} error={errors.ends_at} />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="timezone" className="text-sm font-medium">
          Timezone
        </label>
        <select id="timezone" name="timezone" defaultValue={v.timezone ?? "Africa/Lagos"} className="h-11 rounded-lg border border-neutral-300 bg-transparent px-3 dark:border-neutral-700">
          {TIMEZONES.map((tz) => (
            <option key={tz} value={tz} className="text-black">
              {tz}
            </option>
          ))}
        </select>
      </div>
      <FormError message={state.error} />
      <SubmitButton pending={pending} pendingLabel="Creating...">
        Create draft
      </SubmitButton>
      <p className="text-sm text-neutral-500">Events start as drafts. Add ticket types, then publish when you are ready.</p>
    </form>
  );
}
