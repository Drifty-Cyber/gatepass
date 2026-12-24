import type { ApiError } from "@/lib/types";

/** An expected refusal. Its message is safe to show to the person who asked. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
    readonly fieldErrors?: Record<string, string[]>,
  ) {
    super(message);
    this.name = "AppError";
  }

  toApiError(): ApiError {
    return { status: this.status, message: this.message, code: this.code, details: this.details, fieldErrors: this.fieldErrors };
  }
}

export const notFound = (message = "Not found."): AppError => new AppError(404, message);
export const forbidden = (message = "You are not allowed to do this."): AppError => new AppError(403, message);
export const unauthenticated = (): AppError => new AppError(401, "Please sign in again.");

/** 422 with messages per field, as forms expect. */
export function invalid(fieldErrors: Record<string, string[]>): AppError {
  const first = Object.values(fieldErrors)[0]?.[0] ?? "Check the form and try again.";
  return new AppError(422, first, undefined, undefined, fieldErrors);
}

export type Result<R> = { ok: true; data: R } | { ok: false; error: ApiError };

/** Turns expected refusals into values. Anything unexpected still throws. */
export async function attempt<R>(fn: () => Promise<R>): Promise<Result<R>> {
  try {
    return { ok: true, data: await fn() };
  } catch (error) {
    if (error instanceof AppError) return { ok: false, error: error.toApiError() };
    throw error;
  }
}
