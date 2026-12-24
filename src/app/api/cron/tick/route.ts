import { connection } from "next/server";
import { requireCronSecret, respond } from "@/server/http/respond";
import { tick } from "@/server/jobs/tick";

/** Each step has its own time budget; this leaves room for a slow Paystack. */
export const maxDuration = 300;

async function run(request: Request) {
  await connection();
  return respond(async () => {
    requireCronSecret(request);
    return tick();
  });
}

/** The scheduled GitHub workflow calls POST every 15 minutes; Vercel Cron calls GET once a day as a backstop. */
export { run as GET, run as POST };
