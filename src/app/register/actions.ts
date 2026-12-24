"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { setSession } from "@/lib/session";
import { errorsByField } from "@/lib/types";
import { register } from "@/server/auth/accounts";
import { attempt } from "@/server/errors";
import { clientIp } from "@/server/http/client-ip";

export type RegisterState = { error?: string; fieldErrors?: Record<string, string>; name?: string; email?: string };

export async function registerAccount(_prev: RegisterState, formData: FormData): Promise<RegisterState> {
  const name = String(formData.get("name") ?? "").trim().slice(0, 120);
  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  // Not shortened: cutting a long password would save a different one than was typed.
  const password = String(formData.get("password") ?? "");

  const ip = clientIp(await headers());
  const result = await attempt(() => register({ name, email, password }, ip));
  if (!result.ok) {
    return {
      error: result.error.status === 429 ? "Too many sign-ups from this network. Try again later." : "Please check the highlighted fields.",
      fieldErrors: errorsByField(result.error),
      name,
      email,
    };
  }

  await setSession(result.data.token, result.data.expiresAt);
  redirect("/verify-email");
}
