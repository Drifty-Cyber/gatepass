import "server-only";
import { createHmac } from "node:crypto";
import { isPaystackCheckoutUrl } from "@/lib/types";
import { config, isProduction } from "@/server/config";
import { safeEqual } from "@/server/crypto";

export class PaystackError extends Error {
  override name = "PaystackError";
}

/** What Paystack's verify endpoint says. This, never the browser redirect, decides whether tickets are issued. */
export type VerifiedTransaction = {
  reference: string;
  /** success, failed, abandoned, ongoing, pending, processing, queued or reversed */
  status: string;
  amountKobo: number;
  currency: string;
  transactionId: string | null;
  channel: string | null;
  paidAt: Date | null;
};

const TIMEOUT_MS = 15_000;

/**
 * False when no usable key is set. Paid checkout is then refused up front
 * rather than holding seats for an order that can never be paid.
 */
export function paystackConfigured(): boolean {
  const { secretKey } = config.paystack();
  return !!secretKey && (isProduction() || secretKey.startsWith("sk_test_"));
}

/** Starts a hosted checkout and returns the URL to send the buyer to. */
export async function initializeTransaction(input: {
  reference: string;
  email: string;
  amountKobo: number;
  currency: string;
  callbackUrl: string;
  metadata: Record<string, string>;
}): Promise<string> {
  const response = await send("POST", "/transaction/initialize", {
    reference: input.reference,
    email: input.email,
    amount: input.amountKobo,
    currency: input.currency,
    callback_url: input.callbackUrl,
    metadata: input.metadata,
  });
  const url = field(response.body.data, "authorization_url");
  if (!response.ok || !response.body.status || typeof url !== "string") throw failure("initialize", response);
  // The buyer is redirected here, so refuse anything that is not Paystack's own checkout.
  if (!isPaystackCheckoutUrl(url)) throw new PaystackError("Paystack returned an unexpected checkout URL host.");
  return url;
}

/** Null when Paystack has no transaction with this reference yet. */
export async function verifyTransaction(reference: string): Promise<VerifiedTransaction | null> {
  const path = `/transaction/verify/${encodeURIComponent(reference)}`;
  // Reading is safe to repeat, so one brief hiccup does not delay a buyer.
  let response = await send("GET", path).catch(() => null);
  if (!response || response.status >= 500) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    response = await send("GET", path);
  }
  const data = response.body.data;
  if (response.status === 404 || (response.ok && (data === null || data === undefined))) return null;
  if (!response.ok || !response.body.status || typeof data !== "object") throw failure("verify", response);

  const paidAt = field(data, "paid_at");
  const paid = typeof paidAt === "string" ? new Date(paidAt) : null;
  const transactionId = field(data, "id");
  const channel = field(data, "channel");
  return {
    reference: String(field(data, "reference") ?? ""),
    status: String(field(data, "status") ?? "unknown"),
    amountKobo: Number(field(data, "amount") ?? 0),
    currency: String(field(data, "currency") ?? "").toUpperCase(),
    transactionId: transactionId === undefined || transactionId === null ? null : String(transactionId).slice(0, 40),
    channel: typeof channel === "string" ? channel.slice(0, 30) : null,
    paidAt: paid && !Number.isNaN(paid.getTime()) ? paid : null,
  };
}

/** Asks Paystack to refund a transaction in full. Returns Paystack's refund id. */
export async function refundTransaction(reference: string, amountKobo: number): Promise<string | null> {
  const response = await send("POST", "/refund", { transaction: reference, amount: amountKobo });
  if (!response.ok || !response.body.status) throw failure("refund", response);
  const id = field(response.body.data, "id");
  return id === undefined || id === null ? null : String(id).slice(0, 40);
}

/** Paystack signs the raw body with HMAC-SHA512 using the secret key. */
export function validSignature(rawBody: Uint8Array, signature: string | null): boolean {
  const { secretKey } = config.paystack();
  if (!secretKey || !signature) return false;
  return safeEqual(createHmac("sha512", secretKey).update(rawBody).digest("hex"), signature.toLowerCase());
}

type Answer = { ok: boolean; status: number; body: { status?: unknown; message?: unknown; data?: unknown } };

async function send(method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
  const { secretKey, baseUrl } = config.paystack();
  if (!secretKey) throw new PaystackError("PAYSTACK_SECRET_KEY is not set.");
  // A live key on a laptop or preview server can move real money.
  if (!paystackConfigured()) throw new PaystackError("Only Paystack test keys (sk_test_...) are allowed outside production.");

  try {
    const response = await fetch(baseUrl.replace(/\/+$/, "") + path, {
      method,
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${secretKey}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json: unknown = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body: json && typeof json === "object" ? json : {} };
  } catch (error) {
    throw new PaystackError(`Could not reach Paystack: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

const field = (data: unknown, name: string): unknown =>
  data && typeof data === "object" ? (data as Record<string, unknown>)[name] : undefined;

/** Paystack's message is safe to log. The request is not: it holds the key. */
const failure = (what: string, response: Answer): PaystackError =>
  new PaystackError(`Paystack ${what} failed: ${response.status} ${String(response.body.message ?? "").slice(0, 200)}`);
