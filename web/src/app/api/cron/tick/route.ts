import { connection } from "next/server";
import { requireCronSecret, respond } from "@/server/http/respond";
import { tick } from "@/server/jobs/tick";

export const maxDuration = 60;

async function run(request: Request) {
  await connection();
  return respond(async () => {
    requireCronSecret(request);
    return tick();
  });
}

/** Supabase Cron calls POST every minute; Vercel Cron calls GET once a day as a backstop. */
export { run as GET, run as POST };
