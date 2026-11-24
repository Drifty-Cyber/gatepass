"use client";

import { useActionState, useState, useTransition } from "react";
import { FormError, FormField, SubmitButton } from "@/components/form-field";
import type { FormState } from "./actions";

type FormAction = (prev: FormState, formData: FormData) => Promise<FormState>;

function Feedback({ state }: { state: FormState }) {
  return (
    <>
      <FormError message={state.error} />
      {state.notice && <p className="text-sm text-emerald-700 dark:text-emerald-400">{state.notice}</p>}
    </>
  );
}

export function AddTicketTypeForm({ action }: { action: FormAction }) {
  const [state, formAction, pending] = useActionState(action, {});

  return (
    <form action={formAction} className="grid gap-3 rounded-xl border border-neutral-200 p-4 sm:grid-cols-5 sm:items-end dark:border-neutral-800">
      <div className="sm:col-span-2">
        <FormField id="name" label="Name" required maxLength={100} placeholder="Regular" />
      </div>
      <FormField id="price" label="Price (₦)" required inputMode="decimal" placeholder="10000" />
      <FormField id="capacity" label="Capacity" type="number" required min={1} max={100000} />
      <SubmitButton pending={pending} pendingLabel="Adding...">
        Add
      </SubmitButton>
      <div className="sm:col-span-5">
        <Feedback state={state} />
      </div>
    </form>
  );
}

export function InviteForm({ action }: { action: FormAction }) {
  const [state, formAction, pending] = useActionState(action, {});

  return (
    <form action={formAction} className="grid gap-3 sm:grid-cols-4 sm:items-end">
      <div className="sm:col-span-2">
        <FormField id="email" label="Email" type="email" required maxLength={254} />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="role" className="text-sm font-medium">
          Role
        </label>
        <select id="role" name="role" defaultValue="scanner" className="h-11 rounded-lg border border-neutral-300 bg-transparent px-3 dark:border-neutral-700">
          <option value="scanner" className="text-black">
            Scanner (gate only)
          </option>
          <option value="manager" className="text-black">
            Manager (edit and reports)
          </option>
        </select>
      </div>
      <SubmitButton pending={pending} pendingLabel="Sending...">
        Invite
      </SubmitButton>
      <div className="sm:col-span-4">
        <Feedback state={state} />
      </div>
    </form>
  );
}

/** A button for one-click actions, with an optional confirmation prompt. */
export function ActionButton({
  action,
  label,
  confirm,
  tone = "neutral",
}: {
  action: () => Promise<FormState>;
  label: string;
  confirm?: string;
  tone?: "neutral" | "danger" | "primary";
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const styles = {
    neutral: "border border-neutral-300 dark:border-neutral-700",
    danger: "border border-red-300 text-red-700 dark:border-red-900 dark:text-red-300",
    primary: "bg-neutral-900 text-white dark:bg-white dark:text-neutral-900",
  }[tone];

  return (
    <span className="inline-flex flex-col gap-1">
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          start(async () => setError((await action()).error ?? null));
        }}
        className={`h-9 rounded-lg px-3 text-sm font-medium disabled:opacity-50 ${styles}`}
      >
        {pending ? "Working..." : label}
      </button>
      {error && <span className="text-xs text-red-600 dark:text-red-400">{error}</span>}
    </span>
  );
}
