"use server";

import { redirect } from "next/navigation";
import { call } from "@/lib/organiser-api";
import { readSession } from "@/lib/session";

export type VerifyState = { error?: string; notice?: string };

export async function verifyCode(_prev: VerifyState, formData: FormData): Promise<VerifyState> {
  const token = await readSession();
  if (!token) redirect("/login?next=/verify-email");

  const code = String(formData.get("code") ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) {
    return { error: "Enter the 6-digit code from the email." };
  }

  const result = await call<{ status: string }>(token, "POST", "/auth/email/verify", { code });
  if (!result.ok) {
    return { error: result.error.status === 429 && !result.error.code ? "Too many tries. Wait a minute." : result.error.message };
  }

  redirect("/dashboard");
}

export async function resendCode(): Promise<VerifyState> {
  const token = await readSession();
  if (!token) redirect("/login?next=/verify-email");

  const result = await call<{ status: string }>(token, "POST", "/auth/email/send-code");
  if (!result.ok) {
    return { error: result.error.status === 429 ? "You have asked for several codes. Wait a few minutes." : result.error.message };
  }

  return { notice: result.data.status === "already_verified" ? "Your email is already confirmed." : "We sent a new code." };
}
