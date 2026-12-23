"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { safeNextPath } from "@/lib/safe-path";
import { clearSession, readSession, setSession } from "@/lib/session";
import { login, logout } from "@/server/auth/accounts";
import { attempt } from "@/server/errors";
import { clientIp } from "@/server/http/client-ip";

export type LoginState = { error?: string; email?: string };

export async function signIn(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  const password = String(formData.get("password") ?? "");
  const next = safeNextPath(formData.get("next"));

  if (!email || !password) {
    return { error: "Enter your email and password.", email };
  }

  const ip = clientIp(await headers());
  const result = await attempt(() => login({ email, password }, ip));

  if (!result.ok) {
    return {
      error: result.error.status === 429 ? "Too many attempts. Wait a minute and try again." : "Email or password is incorrect.",
      email,
    };
  }

  await setSession(result.data.token, result.data.expiresAt);
  redirect(next);
}

export async function signOut(): Promise<void> {
  const token = await readSession();
  if (token) await logout(token);
  await clearSession();
  redirect("/login");
}
