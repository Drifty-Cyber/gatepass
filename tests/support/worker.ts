/**
 * One competitor in a race: its own Node process and Postgres pool. It opens its
 * connections, prints "ready", reads the shared start time from stdin, runs all
 * its tasks at that instant and prints their outcomes as one JSON line.
 */
import { createInterface } from "node:readline";
import { releaseReservation } from "@/server/checkout/release";
import { reserveTickets } from "@/server/checkout/reserve";
import { closeDb, db, T } from "@/server/db/client";
import type { EventRow, ScannerDeviceRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { AppError } from "@/server/errors";
import { runDueJobs } from "@/server/jobs/queue";
import { confirmPayment } from "@/server/payments/confirm";
import { startPayment } from "@/server/payments/start";

export type Task =
  | { do: "reserve"; eventId: number; items: [number, number][]; email: string; key: string }
  | { do: "release"; orderId: string; to: "expired" | "cancelled" }
  | { do: "confirm"; paymentId: number }
  | { do: "pay"; orderId: string }
  | { do: "churn"; eventId: number; typeIds: number[]; email: string; rounds: number }
  | { do: "cancelEvent"; token: string; eventId: number; afterMs: number }
  | { do: "jobs" }
  | { do: "scan"; deviceId: number; payload: string }
  | { do: "sync"; deviceId: number; payload: string; clientScanId: string };

const refunded: string[] = [];
const eventRow = async (id: number) => (await db.row<EventRow>(sql`SELECT * FROM ${T.events} WHERE id = ${id}`))!;

const reserve = (event: EventRow, items: [number, number][], email: string, key: string) =>
  reserveTickets({ event, buyerName: "Racer", buyerEmail: email, quantities: new Map(items), idempotencyKey: key });

/** Loads what a task needs before the start, and returns the racing part. */
async function prepare(task: Task): Promise<() => Promise<string>> {
  switch (task.do) {
    case "reserve": {
      const event = await eventRow(task.eventId);
      return async () => {
        const { order, replayed } = await reserve(event, task.items, task.email, task.key);
        return replayed ? `replayed:${order.id}` : `reserved:${order.id}`;
      };
    }
    case "release":
      return async () => ((await releaseReservation(task.orderId, task.to)) ? "released" : "lost");
    case "confirm": {
      const row = (await db.row<{ order_id: string; reference: string; amount_kobo: number; currency: string }>(
        sql`SELECT order_id, reference, amount_kobo, currency FROM ${T.payments} WHERE id = ${task.paymentId}`,
      ))!;
      const paid = { reference: row.reference, status: "success", amountKobo: row.amount_kobo, currency: row.currency, transactionId: "999", channel: "card", paidAt: new Date() };
      return () => confirmPayment(task.paymentId, row.order_id, paid);
    }
    case "pay": {
      const id = `${process.pid}-${task.orderId}`;
      globalThis.fetch = async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response(JSON.stringify({ status: true, data: { authorization_url: `https://checkout.paystack.com/${process.pid}` } }));
      };
      const before = await db.row(sql`SELECT id FROM ${T.payments} WHERE order_id = ${task.orderId}`);
      if (before) throw new Error(`Order already has a payment: ${id}`);
      return async () => ((await startPayment(task.orderId))?.endsWith(`/${process.pid}`) ? "started" : "existing");
    }
    case "churn": {
      const event = await eventRow(task.eventId);
      return async () => {
        for (let i = 0; i < task.rounds; i++) {
          // Given in opposite orders, so only sorting inside prevents a deadlock.
          const ids = i % 2 ? [...task.typeIds].reverse() : task.typeIds;
          const { order } = await reserve(event, ids.map((id) => [id, 1]), task.email, `churn-${task.email}-${i}-0000000000`);
          await releaseReservation(order.id, "cancelled");
        }
        return "done";
      };
    }
    case "cancelEvent": {
      const { cancelEvent } = await import("@/server/events/events");
      return async () => {
        await new Promise((resolve) => setTimeout(resolve, task.afterMs));
        return (await cancelEvent(task.token, task.eventId)).status;
      };
    }
    case "jobs":
      globalThis.fetch = async (_url, init) => {
        refunded.push((JSON.parse(String(init!.body)) as { transaction: string }).transaction);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return new Response(JSON.stringify({ status: true, data: { id: 1 } }));
      };
      return async () => {
        const { done, failed } = await runDueJobs();
        return JSON.stringify({ done, failed, refunded });
      };
    case "scan":
    case "sync": {
      const device = (await db.row<ScannerDeviceRow>(sql`SELECT * FROM ${T.scanner_devices} WHERE id = ${task.deviceId}`))!;
      const event = await eventRow(device.event_id);
      if (task.do === "scan") {
        const { admitTicket } = await import("@/server/scanning/scan");
        return async () => (await admitTicket(device, event, task.payload)).result;
      }
      const { applyOfflineScan } = await import("@/server/scanning/sync");
      const scan = { client_scan_id: task.clientScanId, payload: task.payload, scanned_at: new Date(Date.now() - 120_000).toISOString(), offline_result: "admitted" as const };
      return async () => (await applyOfflineScan(device, event, scan)).result;
    }
  }
}

async function main() {
  const tasks = JSON.parse(process.argv[2]) as Task[];
  // One open connection per task before the start, so nobody is late connecting.
  await Promise.all(tasks.map(() => db.row(sql`SELECT pg_sleep(0.05)`)));
  const runs = await Promise.all(tasks.map(prepare));

  const lines = createInterface({ input: process.stdin });
  console.log("ready");
  const startAt = Number(await new Promise<string>((resolve) => lines.once("line", resolve)));
  lines.close();
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, startAt - Date.now())));

  const outcomes = await Promise.all(
    runs.map((run) => run().catch((error: unknown) => (error instanceof AppError ? String(error.code) : `crash: ${String(error)}`))),
  );
  console.log(JSON.stringify(outcomes));
  await closeDb();
}

await main();
