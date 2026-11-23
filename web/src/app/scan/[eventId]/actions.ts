"use server";

import { refresh } from "next/cache";
import { registerScannerDevice, scannerSignOut } from "@/lib/api";
import { clearDeviceToken, readDeviceToken, readSession, setDeviceToken } from "@/lib/session";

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

  const result = await registerScannerDevice(session, eventId, name);
  if (!result.ok) {
    return { error: Object.values(result.error.fieldErrors ?? {})[0]?.[0] ?? result.error.message };
  }

  await setDeviceToken(eventId, result.deviceToken, result.expiresAt);
  refresh();
  return {};
}

export async function forgetDevice(eventId: number): Promise<void> {
  if (Number.isSafeInteger(eventId) && eventId > 0) {
    // Revoke on the server too, so a copied cookie is useless.
    const token = await readDeviceToken(eventId);
    if (token) await scannerSignOut(token);
    await clearDeviceToken(eventId);
  }
  refresh();
}
