import { readLimited } from "@/server/http/body";
import { clientIp } from "@/server/http/client-ip";
import { respond } from "@/server/http/respond";
import { MAX_WEBHOOK_BYTES, receivePaystackWebhook } from "@/server/payments/webhook";

/** Paystack is answered at once; the rest is for the work and its quick retries. */
export const maxDuration = 180;

export async function POST(request: Request) {
  return respond(async () => {
    // The signature covers the exact bytes sent, so they are read before any parsing.
    const raw = await readLimited(request, MAX_WEBHOOK_BYTES);
    await receivePaystackWebhook(raw, request.headers.get("x-paystack-signature"), clientIp(request.headers));
    return { status: "ok" };
  });
}
