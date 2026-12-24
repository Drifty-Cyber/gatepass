import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { ORDER_TOKEN_CONTEXT } from "@/server/checkout/reserve";
import { decrypt } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import type { OrderRow, PaymentRow, TicketTypeRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError } from "@/server/errors";
import { startPayment } from "@/server/payments/start";
import { makeEvent, makeOrder, makeType } from "./factories";

export type Op = "initialize" | "verify" | "refund" | "refunds";
/** One scripted answer. "network" and "timeout" make fetch itself throw. */
export type Answer = "network" | "timeout" | { status?: number; body?: unknown; raw?: string };
export type Call = { op: Op; reference: string; url: string; body: Record<string, unknown> };

/**
 * A stand-in for Paystack behind global fetch. It remembers what was initialised
 * so verify answers truthfully unless told otherwise, and like Paystack it
 * refuses to start or refund the same transaction twice. The op "refunds" is
 * every lookup of existing refunds, with "*" as its reference.
 */
export function fakePaystack() {
  const calls: Call[] = [];
  const violations: string[] = [];
  const started = new Map<string, Record<string, unknown>>();
  const patches = new Map<string, Record<string, unknown>>();
  const scripts = new Map<string, Answer[]>();
  const sticky = new Map<string, Answer>();
  const refunded = new Map<string, { id: number; status: string }>();

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  async function fake(input: unknown, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (headers.get("authorization") !== `Bearer ${process.env.PAYSTACK_SECRET_KEY}`) {
      violations.push(`Missing or wrong Authorization header for ${url.pathname}`);
      return json(401, { status: false, message: "Unauthorised" });
    }
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const verify = url.pathname.match(/^\/transaction\/verify\/(.+)$/);
    const op: Op | null = verify ? "verify" : url.pathname === "/transaction/initialize" ? "initialize" : url.pathname === "/refund" && init.method === "POST" ? "refund" : url.pathname.startsWith("/refund") ? "refunds" : null;
    if (!op) throw new Error(`Unexpected request to ${url.href}`);
    const reference = op === "refunds" ? "*" : verify ? decodeURIComponent(verify[1]) : String(body[op === "refund" ? "transaction" : "reference"]);
    calls.push({ op, reference, url: url.href, body });

    const key = `${op}:${reference}`;
    const scripted = scripts.get(key)?.shift() ?? scripts.get(`${op}:*`)?.shift() ?? sticky.get(key) ?? sticky.get(`${op}:*`);
    if (scripted === "network") throw new TypeError("fetch failed");
    if (scripted === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (scripted) return scripted.raw !== undefined ? new Response(scripted.raw, { status: scripted.status ?? 200 }) : json(scripted.status ?? 200, scripted.body);

    if (op === "initialize") {
      if (started.has(reference)) return json(400, { status: false, message: "Duplicate Transaction Reference", code: "duplicate_reference" });
      started.set(reference, body);
      return json(200, { status: true, data: { authorization_url: `https://checkout.paystack.com/${reference}`, reference } });
    }
    if (op === "refund") {
      if (refunded.has(reference)) return json(400, { status: false, message: "Transaction has been fully reversed" });
      refunded.set(reference, { id: 701 + refunded.size, status: "pending" });
      return json(200, { status: true, data: refunded.get(reference) });
    }
    if (op === "refunds") {
      const all = [...refunded].map(([transaction_reference, refund]) => ({ ...refund, transaction_reference }));
      const id = url.pathname.split("/")[2];
      if (!id) return json(200, { status: true, data: url.searchParams.get("page") === "1" ? all : [] });
      const one = all.find((refund) => String(refund.id) === id);
      return one ? json(200, { status: true, data: one }) : json(404, { status: false, message: "Refund not found" });
    }
    const transaction = started.get(reference);
    if (!transaction) return json(404, { status: false, message: "Transaction reference not found" });
    return json(200, {
      status: true,
      data: { id: 4099260516, status: "success", reference, amount: transaction.amount, currency: transaction.currency, channel: "card", paid_at: new Date().toISOString(), ...patches.get(reference) },
    });
  }

  beforeEach(() => {
    for (const store of [started, patches, scripts, sticky, refunded]) store.clear();
    calls.length = 0;
    violations.length = 0;
    vi.stubGlobal("fetch", vi.fn(fake));
  });
  afterEach(() => expect(violations).toEqual([]));

  return {
    calls,
    count: (op?: Op, reference?: string) => calls.filter((c) => (!op || c.op === op) && (!reference || c.reference === reference)).length,
    /** Changes what verify reports for one transaction. */
    reports: (reference: string, data: Record<string, unknown>) => patches.set(reference, { ...patches.get(reference), ...data }),
    /** What Paystack itself did, whether or not its answer reached us. */
    started: (reference: string, body: Record<string, unknown>) => void started.set(reference, body),
    refundIs: (reference: string, status: string) => void refunded.set(reference, { id: refunded.get(reference)?.id ?? 701 + refunded.size, status }),
    /** Answers the next calls in this order. Reference "*" means any. */
    next: (op: Op, reference: string, ...answers: Answer[]) => scripts.set(`${op}:${reference}`, answers),
    /** Every later call gets this answer until `recover`. */
    always: (op: Op, reference: string, answer: Answer) => sticky.set(`${op}:${reference}`, answer),
    recover: () => {
      scripts.clear();
      sticky.clear();
    },
  };
}

export const tokenOf = (order: Pick<OrderRow, "access_token">): string => decrypt(order.access_token, ORDER_TOKEN_CONTEXT);

export async function heldOrder(options: { quantity?: number; price?: number; capacity?: number } = {}) {
  const event = await makeEvent();
  const type: TicketTypeRow = await makeType(event, { price_kobo: options.price ?? 1_000_000, capacity: options.capacity ?? 10, per_order_limit: 20 });
  const order = await makeOrder(event, { [type.id]: options.quantity ?? 2 });
  return { event, type, order };
}

export async function startedPayment(order: Pick<OrderRow, "id">): Promise<PaymentRow> {
  await startPayment(order.id);
  return (await db.row<PaymentRow>(sql`SELECT * FROM ${T.payments} WHERE order_id = ${order.id}`))!;
}

/** Moves a hold's end into the past, as if the buyer walked away. */
export const lapse = (orderId: string) => db.run(sql`UPDATE ${T.orders} SET expires_at = now() - interval '1 second' WHERE id = ${orderId}`);

/** The refusal a call ends in, for checking status and code. */
export async function refused(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof AppError)) throw new Error(`Expected a refusal, got ${error === null ? "success" : String(error)}`);
  return error;
}

export const sign = (body: string | Uint8Array, secret = process.env.PAYSTACK_SECRET_KEY!): string => createHmac("sha512", secret).update(body).digest("hex");
