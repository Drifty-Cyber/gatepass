"use client";

import { useActionState } from "react";
import { FormError, FormField, SubmitButton } from "@/components/form-field";
import { resendCode, type VerifyState, verifyCode } from "./actions";

export function VerifyForms() {
  const [state, action, pending] = useActionState<VerifyState, FormData>(verifyCode, {});
  const [resendState, resend, resending] = useActionState<VerifyState>(resendCode, {});

  return (
    <div className="flex flex-col gap-4">
      <form action={action} className="flex flex-col gap-4">
        <FormField id="code" label="6-digit code" required inputMode="numeric" pattern="\d{6}" maxLength={6} autoComplete="one-time-code" />
        <FormError message={state.error} />
        <SubmitButton pending={pending} pendingLabel="Checking...">
          Confirm email
        </SubmitButton>
      </form>
      <form action={resend} className="flex flex-col gap-2">
        <button type="submit" disabled={resending} className="self-start text-sm underline underline-offset-4 disabled:opacity-50">
          {resending ? "Sending..." : "Send a new code"}
        </button>
        {resendState.notice && <p className="text-sm text-emerald-700 dark:text-emerald-400">{resendState.notice}</p>}
        {resendState.error && <p className="text-sm text-red-600 dark:text-red-400">{resendState.error}</p>}
      </form>
    </div>
  );
}
