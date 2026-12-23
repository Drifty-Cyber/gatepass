import { AppError } from "@/server/errors";
import { clientIp } from "@/server/http/client-ip";
import { respond } from "@/server/http/respond";
import { MAX_WEBHOOK_BYTES, receivePaystackWebhook } from "@/server/payments/webhook";

export const maxDuration = 60;

export async function POST(request: Request) {
  return respond(async () => {
    // The signature covers the exact bytes sent, so they are read before any parsing.
    const raw = await readLimited(request, MAX_WEBHOOK_BYTES);
    await receivePaystackWebhook(raw, request.headers.get("x-paystack-signature"), clientIp(request.headers));
    return { status: "ok" };
  });
}

/** Stops reading as soon as the body is too big, whatever Content-Length claims. */
async function readLimited(request: Request, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw new AppError(413, "Payload too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
