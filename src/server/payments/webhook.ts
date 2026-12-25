import "server-only";
import { config } from "@/server/config";
import { sha256 } from "@/server/crypto";
import { db, T, transaction } from "@/server/db/client";
import type { PaymentRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError } from "@/server/errors";
import { enqueue, runJobsAfterResponse } from "@/server/jobs/queue";
import { validSignature } from "@/server/payments/paystack";
import { recordRefundResult } from "@/server/payments/refunds";
import { verifyPayment } from "@/server/payments/verify";
import { limits, rateLimit } from "@/server/rate-limit";

export const MAX_WEBHOOK_BYTES = 100_000;

/**
 * Accepts a Paystack webhook: checks it, stores it once and queues it, so
 * Paystack gets a fast answer and its retries are harmless.
 */
export async function receivePaystackWebhook(raw: Uint8Array, signature: string | null, ip: string | null): Promise<void> {
  await rateLimit(...limits.webhook(ip));
  if (raw.byteLength > MAX_WEBHOOK_BYTES) throw new AppError(413, "Payload too large.");

  const { webhookIps } = config.paystack();
  if (webhookIps.length > 0 && (!ip || !webhookIps.includes(ip))) {
    console.warn("Paystack webhook from an unexpected address.");
    throw new AppError(403, "Forbidden.");
  }
  if (!validSignature(raw, signature)) {
    console.warn("Paystack webhook with an invalid signature.");
    throw new AppError(401, "Invalid signature.");
  }

  const payload = parseJson(raw);
  if (!isRecord(payload) || typeof payload.event !== "string" || !isRecord(payload.data)) {
    throw new AppError(400, "Malformed payload.");
  }

  const data = keep(payload.data);
  if ([payload.event, ...Object.values(data)].some((value) => value !== undefined && UNSTORABLE.test(value))) {
    throw new AppError(400, "Malformed payload.");
  }

  const hash = sha256(raw);
  await transaction(async (tx) => {
    await tx.run(sql`
      INSERT INTO ${T.webhook_events} (provider, event_type, body_hash, payload)
      VALUES ('paystack', ${String(payload.event).slice(0, 60)}, ${hash}, ${JSON.stringify({ data })}::jsonb)
      ON CONFLICT (body_hash) DO NOTHING`);
    // A repeat of something already processed is ignored. A repeat of
    // something still waiting makes sure a job exists for it.
    const waiting = await tx.row<{ id: number }>(sql`SELECT id FROM ${T.webhook_events} WHERE body_hash = ${hash} AND processed_at IS NULL`);
    if (waiting) await enqueue(tx, "webhook.paystack", { webhook_event_id: waiting.id }, `webhook:${waiting.id}`);
  });
  runJobsAfterResponse();
}

/** Runs from the queue. Safe to repeat: everything it calls handles each payment once. */
export async function processPaystackWebhook(webhookEventId: number): Promise<void> {
  const event = await db.row<{ event_type: string; payload: { data?: Record<string, unknown> }; processed_at: Date | null }>(sql`
    SELECT event_type, payload, processed_at FROM ${T.webhook_events} WHERE id = ${webhookEventId}`);
  if (!event || event.processed_at) return;
  const data = event.payload.data ?? {};

  try {
    if (event.event_type === "charge.success") await chargeSucceeded(String(data.reference ?? ""));
    if (event.event_type === "refund.processed") await recordRefundResult(refundReference(data), "processed");
    if (event.event_type === "refund.failed") await recordRefundResult(refundReference(data), "failed");
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    await db.run(sql`UPDATE ${T.webhook_events} SET processing_error = ${message}, updated_at = now() WHERE id = ${webhookEventId}`);
    throw error;
  }
  await db.run(sql`
    UPDATE ${T.webhook_events} SET processed_at = now(), processing_error = NULL, updated_at = now() WHERE id = ${webhookEventId}`);
}

/**
 * A signed webhook is trusted to say "go and check"; Paystack's verify answer
 * is still what decides (defence in depth).
 */
async function chargeSucceeded(reference: string): Promise<void> {
  const payment = await db.row<PaymentRow>(sql`SELECT * FROM ${T.payments} WHERE reference = ${reference}`);
  if (!payment) {
    console.info("Paystack charge.success for an unknown reference.", { reference: reference.slice(0, 40) });
    return;
  }
  // Paid, but Paystack's verify does not say so yet: try again shortly.
  if ((await verifyPayment(payment)) === "not_paid") throw new Error("Charge not confirmed by Paystack yet.");
}

function refundReference(data: Record<string, unknown>): string {
  const nested = isRecord(data.transaction) ? data.transaction.reference : undefined;
  return String(data.transaction_reference ?? nested ?? "");
}

/**
 * Only what processing needs. The full body carries card and customer details,
 * and we ask Paystack for the facts anyway.
 */
function keep(data: Record<string, unknown>): { reference?: string; transaction_reference?: string } {
  const nested = isRecord(data.transaction) ? data.transaction.reference : undefined;
  return { reference: text(data.reference), transaction_reference: text(data.transaction_reference) ?? text(nested) };
}

const text = (value: unknown): string | undefined => (typeof value === "string" || typeof value === "number" ? String(value) : undefined);
/** Valid in JSON, but Postgres cannot store them: the NUL character and half of a surrogate pair. */
const UNSTORABLE = /[\0\p{Cs}]/u;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return null;
  }
}
