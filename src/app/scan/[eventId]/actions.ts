"use server";

import { refresh } from "next/cache";
import { clearDeviceToken, readDeviceToken, readSession, setDeviceToken } from "@/lib/session";
import { firstError } from "@/lib/types";
import { attempt } from "@/server/errors";
import { registerDevice as register, signOutDevice } from "@/server/scanning/devices";

export async function registerDevice(eventId: number, _prev: { error?: string }, formData: FormData): Promise<{ error?: string }> {
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    return { error: "Unknown event." };
  }

  const session = await readSession();
  if (!session) {
    return { error: "Your sign-in has expired. Sign in again." };
  }

  const name = String(formData.get("name") ?? "").trim().slice(0, 60);
  if (!name) {
    return { error: "Give this device a name, such as Gate A." };
  }

  const result = await attempt(() => register(session, eventId, { name }));
  if (!result.ok) {
    return { error: firstError(result.error) };
  }

  await setDeviceToken(eventId, result.data.token, result.data.expires_at);
  refresh();
  return {};
}

export async function forgetDevice(eventId: number): Promise<void> {
  if (Number.isSafeInteger(eventId) && eventId > 0) {
    // Revoke on the server too, so a copied cookie is useless.
    const token = await readDeviceToken(eventId);
    if (token) await signOutDevice(token).catch(() => undefined);
    await clearDeviceToken(eventId);
  }
  refresh();
}
