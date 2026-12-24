import "server-only";
import { AppError } from "@/server/errors";

/** Stops reading as soon as the body is too big, whatever Content-Length claims. */
export async function readLimited(request: Request, max: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw new AppError(413, "Payload too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The parsed body, or null when it is not JSON. Whoever uses it validates it. */
export async function readJson(request: Request, max: number): Promise<unknown> {
  const raw = await readLimited(request, max);
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
}
