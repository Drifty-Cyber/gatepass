"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { setSession } from "@/lib/session";

export type RegisterState = { error?: string; fieldErrors?: Record<string, string>; name?: string; email?: string };

export async function registerAccount(_prev: RegisterState, formData: FormData): Promise<RegisterState> {
  const name = String(formData.get("name") ?? "").trim().slice(0, 120);
  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  const password = String(formData.get("password") ?? "").slice(0, 128);

  const clientIp = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || null;
  const apiUrl = process.env.GATEPASS_API_URL?.replace(/\/+$/, "");
  if (!apiUrl) {
    throw new Error("GATEPASS_API_URL is not set");
  }
  const response = await fetch(`${apiUrl}/auth/register`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(clientIp ? { "X-Forwarded-For": clientIp } : {}),
    },
    body: JSON.stringify({ name, email, password, device_name: "gatepass-web" }),
    cache: "no-store",
  });

  const body = (await response.json().catch(() => ({}))) as {
    token?: string;
    expires_at?: string;
    message?: string;
    errors?: Record<string, string[]>;
  };

  if (!response.ok || !body.token || !body.expires_at) {
    const fieldErrors: Record<string, string> = {};
    for (const [field, messages] of Object.entries(body.errors ?? {})) fieldErrors[field] = messages[0];
    return {
      error: response.status === 429 ? "Too many sign-ups from this network. Try again later." : "Please check the highlighted fields.",
      fieldErrors,
      name,
      email,
    };
  }

  await setSession(body.token, body.expires_at);
  redirect("/verify-email");
}
