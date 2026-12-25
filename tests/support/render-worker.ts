/**
 * Renders components with React's real server renderer, which only runs in a
 * process started for it. Each render stands for one page view: the layout's
 * check of the person plus everything the event page reads. Prints how many
 * hits the account's limit has counted after each view.
 */
import { createRequire } from "node:module";
import { createElement, Fragment } from "react";
import { me } from "@/server/auth/accounts";
import { closeDb, db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { getEvent } from "@/server/events/events";
import { eventOrders, eventStats, scanConflicts } from "@/server/events/insights";
import { listInvitations, listStaff } from "@/server/events/staff";

const { renderToPipeableStream } = createRequire(import.meta.url)("next/dist/compiled/react-server-dom-webpack/server.node") as {
  renderToPipeableStream: (node: unknown, map: object, options: { onError: (error: unknown) => void }) => { pipe: (to: NodeJS.WritableStream) => void };
};
const { PassThrough } = await import("node:stream");

/** The user id each reader saw, so a session shared between people would show. */
async function view(token: string, eventId: number): Promise<number> {
  let userId = 0;
  const failures: unknown[] = [];
  const Layout = async () => {
    userId = (await me(token)).id;
    return null;
  };
  const Page = async () => {
    await getEvent(token, eventId);
    await Promise.all([eventStats, eventOrders, listStaff, listInvitations, scanConflicts].map((read) => read(token, eventId)));
    return null;
  };
  const out = new PassThrough();
  renderToPipeableStream(createElement(Fragment, null, createElement(Layout), createElement(Page)), {}, { onError: (error) => void failures.push(error) }).pipe(out);
  for await (const chunk of out) void chunk;
  if (failures.length > 0) throw failures[0];
  return userId;
}

const views = JSON.parse(process.argv[2]) as { token: string; eventId: number }[];
const seen: { userId: number; hits: number }[] = [];
for (const { token, eventId } of views) {
  const userId = await view(token, eventId);
  const total = await db.row<{ hits: number }>(sql`SELECT coalesce(sum(hits), 0)::int AS hits FROM ${T.rate_limits}`);
  seen.push({ userId, hits: total!.hits });
}
console.log(JSON.stringify(seen));
await closeDb();
