"use client";

import { useActionState } from "react";
import { FormError, FormField, SubmitButton } from "@/components/form-field";
import { type RegisterState, registerAccount } from "./actions";

export function RegisterForm() {
  const [state, action, pending] = useActionState<RegisterState, FormData>(registerAccount, {});
  const errors = state.fieldErrors ?? {};

  return (
    <form action={action} className="flex flex-col gap-4">
      <FormField id="name" label="Your name" required maxLength={120} autoComplete="name" defaultValue={state.name} error={errors.name} />
      <FormField id="email" label="Email" type="email" required maxLength={254} autoComplete="email" defaultValue={state.email} error={errors.email} />
      <FormField
        id="password"
        label="Password"
        type="password"
        required
        maxLength={128}
        autoComplete="new-password"
        hint="At least 10 characters, with letters and numbers."
        error={errors.password}
      />
      <FormError message={state.error} />
      <SubmitButton pending={pending} pendingLabel="Creating account...">
        Create account
      </SubmitButton>
    </form>
  );
}
