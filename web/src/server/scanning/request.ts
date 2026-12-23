import "server-only";
import { AppError } from "@/server/errors";

export function eventIdFrom(raw: string): number | null {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** The phone shows its registration form again when it sees this code. */
export const noDevice = (): AppError => new AppError(401, "This device is not registered.", "device_not_registered");
