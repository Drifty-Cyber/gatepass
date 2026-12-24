import { z } from "zod";
import { invalid } from "@/server/errors";

/** Parses untrusted input. Unknown keys are dropped, never stored. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields: Record<string, string[]> = {};
  for (const issue of result.error.issues) (fields[issue.path.join(".") || "form"] ??= []).push(issue.message);
  throw invalid(fields);
}

// Control characters have no place in names and titles, and could break email headers.
const CONTROL = /[\u0000-\u001f\u007f]/;

export const line = (label: string, min: number, max: number) =>
  z
    .string({ error: `Enter ${label}.` })
    .trim()
    .min(min, min > 1 ? `Use at least ${min} characters for ${label}.` : `Enter ${label}.`)
    .max(max, `Use at most ${max} characters for ${label}.`)
    .refine((v) => !CONTROL.test(v), `Remove line breaks and special characters from ${label}.`);

/** A person's name. It is printed in emails to addresses they typed, so no links. */
export const personName = (label: string, min: number, max: number) =>
  line(label, min, max).refine((v) => !/:\/\/|www\.|\//i.test(v), `Remove links from ${label}.`);

export const email = z
  .string({ error: "Enter an email address." })
  .trim()
  .toLowerCase()
  .max(254, "That email address is too long.")
  .pipe(z.email("Enter a valid email address."));

export const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
