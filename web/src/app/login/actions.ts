"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { login, logout } from "@/lib/api";
import { clearSession, readSession, safeNextPath, setSession } from "@/lib/session";

export type LoginState = { error?: string; email?: string };

export async function signIn(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const email = String(formData.get("email") ?? "").trim().slice(0, 254);
  const password = String(formData.get("password") ?? "").slice(0, 128);
  const next = safeNextPath(formData.get("next"));

  if (!email || !password) {
    return { error: "Enter your email and password.", email };
  }

  const clientIp = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || null;
  const result = await login(email, password, clientIp);

  if (!result.ok) {
    return {
      error: result.error.status === 429 ? "Too many attempts. Wait a minute and try again." : "Email or password is incorrect.",
      email,
    };
  }

  await setSession(result.token, result.expiresAt);
  redirect(next);
}

export async function signOut(): Promise<void> {
  const token = await readSession();
  if (token) await logout(token);
  await clearSession();
  redirect("/login");
}
