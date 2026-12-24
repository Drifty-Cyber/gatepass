"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { readSession } from "@/lib/session";
import { sendCode, verifyCode as verify } from "@/server/auth/accounts";
import { attempt } from "@/server/errors";
import { clientIp } from "@/server/http/client-ip";

export type VerifyState = { error?: string; notice?: string };

export async function verifyCode(_prev: VerifyState, formData: FormData): Promise<VerifyState> {
  const token = await readSession();
  if (!token) redirect("/login?next=/verify-email");

  const code = String(formData.get("code") ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) {
    return { error: "Enter the 6-digit code from the email." };
  }

  const ip = clientIp(await headers());
  const result = await attempt(() => verify(token, { code }, ip));
  if (!result.ok) {
    return { error: result.error.status === 429 && !result.error.code ? "Too many tries. Wait a minute." : result.error.message };
  }

  redirect("/dashboard");
}

export async function resendCode(): Promise<VerifyState> {
  const token = await readSession();
  if (!token) redirect("/login?next=/verify-email");

  const result = await attempt(() => sendCode(token));
  if (!result.ok) {
    return { error: result.error.status === 429 ? "You have asked for several codes. Wait a few minutes." : result.error.message };
  }

  return { notice: result.data.status === "already_verified" ? "Your email is already confirmed." : "We sent a new code." };
}
