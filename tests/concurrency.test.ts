import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { releaseReservation } from "@/server/checkout/release";
import { db, T } from "@/server/db/client";
import type { EventRow, OrderRow, ScannerDeviceRow, TicketTypeRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { issueToken } from "@/server/auth/sessions";
import { settleCancelledEvent } from "@/server/events/cancellation";
import { enqueue } from "@/server/jobs/queue";
import { countRows, fresh, hours, makeDevice, makeEvent, makeOrder, makeTickets, makeType } from "./support/factories";
import { lapse } from "./support/paystack";
import type { Task } from "./support/worker";

/**
 * Real parallel processes, each with its own connections, so these exercise the
 * row locks themselves. Every process is ready before the start time is chosen.
 */
async function race(processes: Task[][]): Promise<string[]> {
  const workers = processes.map((tasks) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--conditions=react-server", "tests/support/worker.ts", JSON.stringify(tasks)], {
      env: { ...process.env, DATABASE_POOL_MAX: String(tasks.length) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let errors = "";
    let ready!: () => void;
    const booted = new Promise<void>((resolve) => (ready = resolve));
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.startsWith("ready")) ready();
    });
    child.stderr.on("data", (chunk) => (errors += chunk));
    const finished = new Promise<string[]>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => {
        ready();
        const line = out.split("\n").find((l) => l.startsWith("["));
        if (code === 0 && line) resolve(JSON.parse(line) as string[]);
        else reject(new Error(`Worker exited ${code}: ${errors}`));
      });
    });
    return { child, booted, finished };
  });
  try {
    await Promise.all(workers.map((w) => w.booted));
    const startAt = Date.now() + 250;
    for (const { child } of workers) child.stdin.end(`${startAt}\n`);
    const outcomes = (await Promise.all(workers.map((w) => w.finished))).flat();
    expect(outcomes.filter((o) => o.startsWith("crash"))).toEqual([]);
    return outcomes;
  } finally {
    for (const { child } of workers) child.kill();
  }
}

const times = <R>(count: number, make: (n: number) => R): R[] => Array.from({ length: count }, (_, n) => make(n));
const tally = (outcomes: string[]) => outcomes.reduce<Record<string, number>>((all, o) => ({ ...all, [o.split(":")[0]]: (all[o.split(":")[0]] ?? 0) + 1 }), {});
const stock = (type: TicketTypeRow) => fresh<TicketTypeRow>("ticket_types", type.id);
const status = async (id: string) => (await fresh<OrderRow>("orders", id)).status;
const buyer = (event: EventRow, items: [number, number][], n: number): Task => ({
  do: "reserve", eventId: event.id, items, email: `buyer${n}@example.com`, key: `race-${randomUUID()}`,
});
const addPayment = async (order: OrderRow) =>
  (await db.row<{ id: number }>(sql`
    INSERT INTO ${T.payments} (order_id, provider, reference, amount_kobo, currency, status)
    VALUES (${order.id}, 'paystack', ${order.reference}, ${order.total_kobo}, ${order.currency}, 'initialized') RETURNING id`))!.id;
/** Orders whose holds were given back, each with a payment that has yet to land. */
async function cancelledButPaying(event: EventRow, type: TicketTypeRow, count: number) {
  const orders: { order: OrderRow; paymentId: number }[] = [];
  for (let n = 0; n < count; n++) {
    const order = await makeOrder(event, { [type.id]: 1 });
    orders.push({ order, paymentId: await addPayment(order) });
    await releaseReservation(order.id, "cancelled");
  }
  return orders;
}

describe.sequential("races between separate processes", { timeout: 60_000 }, () => {
  it("never sells more than capacity when 60 buyers race for 20 tickets", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 20, per_order_limit: 2 });

    const outcomes = tally(await race(times(20, (p) => times(3, (i) => buyer(event, [[type.id, (i % 2) + 1]], p * 3 + i)))));

    const held = await db.row<{ quantity: number }>(sql`SELECT coalesce(sum(quantity), 0)::bigint AS quantity FROM ${T.order_items}`);
    const { reserved } = await stock(type);
    expect(reserved).toBe(held!.quantity);
    expect(reserved).toBeLessThanOrEqual(20);
    expect(reserved).toBeGreaterThanOrEqual(19);
    expect((outcomes.reserved ?? 0) + (outcomes.sold_out ?? 0)).toBe(60);
  });

  it("releases a hold exactly once when expiry and cancel race", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 10 });
    const order = await makeOrder(event, { [type.id]: 4 });
    await lapse(order.id);

    const outcomes = tally(await race(times(10, () => (["cancelled", "expired"] as const).map((to): Task => ({ do: "release", orderId: order.id, to })))));

    expect(outcomes).toEqual({ released: 1, lost: 19 });
    expect((await stock(type)).reserved).toBe(0);
    expect(["expired", "cancelled"]).toContain(await status(order.id));
  });

  it("starts one payment per order when first clicks on Pay race", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 100 });
    const orders = await Promise.all(times(8, () => makeOrder(event, { [type.id]: 1 })));

    const outcomes = tally(await race(times(6, () => orders.map((order): Task => ({ do: "pay", orderId: order.id })))));

    // The rest either lost the claim or came after the page was ready. No crash.
    expect(Object.keys(outcomes).filter((o) => !["started", "existing", "payment_in_progress"].includes(o))).toEqual([]);
    expect(outcomes.started).toBe(8);
    expect(await countRows("payments")).toBe(8);
  });

  it("issues tickets once when 15 confirmations arrive together", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 10 });
    const order = await makeOrder(event, { [type.id]: 3 });
    const paymentId = await addPayment(order);

    const outcomes = tally(await race(times(15, () => [{ do: "confirm", paymentId }])));

    expect(outcomes).toEqual({ issued: 1, already_handled: 14 });
    expect(await countRows("tickets")).toBe(3);
    expect(await countRows("jobs")).toBe(1);
    expect(await stock(type)).toMatchObject({ sold: 3, reserved: 0 });
    expect(await status(order.id)).toBe("paid");
  });

  it("gives the last returned ticket to one late payer or new buyer and refunds the rest", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 30 });
    const late = await cancelledButPaying(event, type, 20);
    await db.run(sql`UPDATE ${T.ticket_types} SET capacity = 3, sold = 2 WHERE id = ${type.id}`);

    const outcomes = tally(
      await race([
        ...times(10, (p) => late.slice(p * 2, p * 2 + 2).map(({ paymentId }): Task => ({ do: "confirm", paymentId }))),
        ...times(3, (p) => times(2, (i) => buyer(event, [[type.id, 1]], 100 + p * 2 + i))),
      ]),
    );

    const { sold, reserved } = await stock(type);
    expect(sold + reserved).toBe(3);
    expect((outcomes.issued ?? 0) + (outcomes.reserved ?? 0)).toBe(1);
    expect(outcomes.refund_started).toBe(20 - (outcomes.issued ?? 0));
    expect(await countRows("tickets")).toBe(outcomes.issued ?? 0);
    expect(await countRows("refunds")).toBe(outcomes.refund_started);
  });

  it("ends with tickets and clean stock when cancel races confirm", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 10 });
    const orders: { order: OrderRow; paymentId: number }[] = [];
    for (let n = 0; n < 10; n++) {
      const order = await makeOrder(event, { [type.id]: 1 });
      orders.push({ order, paymentId: await addPayment(order) });
    }

    const outcomes = tally(
      await race(orders.map(({ order }, n): Task[] => [{ do: "release", orderId: order.id, to: "cancelled" }, { do: "confirm", paymentId: orders[(n + 1) % 10].paymentId }])),
    );

    expect(outcomes.issued).toBe(10);
    expect(await stock(type)).toMatchObject({ sold: 10, reserved: 0 });
    expect(await countRows("tickets")).toBe(10);
    for (const { order } of orders) expect(await status(order.id)).toBe("paid");
  });

  it("refunds every buyer when payments land while the event is being cancelled", async () => {
    for (const afterMs of [0, 15, 40]) {
      const event = await makeEvent();
      const type = await makeType(event, { capacity: 100 });
      const token = (await issueToken(db, { userId: event.organiser_id, name: "web", ability: "*", expiresAt: hours(1) })).token;
      const payments: number[] = [];
      for (let n = 0; n < 30; n++) payments.push(await addPayment(await makeOrder(event, { [type.id]: 1 })));

      const outcomes = tally(
        await race([[{ do: "cancelEvent", token, eventId: event.id, afterMs }], ...times(6, (p) => payments.slice(p * 5, p * 5 + 5).map((paymentId): Task => ({ do: "confirm", paymentId })))]),
      );
      expect(outcomes.cancelled).toBe(1);
      expect((outcomes.issued ?? 0) + (outcomes.refund_started ?? 0)).toBe(30);

      expect(await settleCancelledEvent(event.id)).toBe(outcomes.issued ?? 0);
      const after = await db.row(sql`
        SELECT count(*) FILTER (WHERE o.status = 'refund_pending') AS refunding, count(DISTINCT r.payment_id) AS refunds,
          (SELECT count(*) FROM ${T.tickets} WHERE event_id = ${event.id} AND status = 'valid') AS usable
        FROM ${T.orders} o JOIN ${T.payments} p ON p.order_id = o.id LEFT JOIN ${T.refunds} r ON r.payment_id = p.id WHERE o.event_id = ${event.id}`);
      expect(after).toEqual({ refunding: 30, refunds: 30, usable: 0 });
    }
  });

  it("makes one order when 10 processes send the same Idempotency-Key", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 10 });
    const same = buyer(event, [[type.id, 2]], 1);

    const results = await race(times(10, () => [same]));

    expect(tally(results)).toEqual({ reserved: 1, replayed: 9 });
    expect(new Set(results.map((r) => r.split(":")[1])).size).toBe(1);
    expect(await countRows("orders")).toBe(1);
    expect((await stock(type)).reserved).toBe(2);
  });

  it("never deadlocks when buyers take and return two ticket types at once", async () => {
    const event = await makeEvent();
    const a = await makeType(event, { capacity: 100 });
    const b = await makeType(event, { capacity: 100 });

    const outcomes = await race(times(6, (n) => [{ do: "churn", eventId: event.id, typeIds: n % 2 ? [a.id, b.id] : [b.id, a.id], email: `c${n}@example.com`, rounds: 12 }]));

    expect(tally(outcomes)).toEqual({ done: 6 });
    expect((await stock(a)).reserved).toBe(0);
    expect((await stock(b)).reserved).toBe(0);
  });

  it("runs each job once across parallel job runners", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 100 });
    const references: string[] = [];
    for (let n = 0; n < 40; n++) {
      const order = await makeOrder(event, { [type.id]: 1 });
      const refund = await db.row<{ id: number }>(sql`
        INSERT INTO ${T.refunds} (payment_id, amount_kobo, reason) VALUES (${await addPayment(order)}, ${order.total_kobo}, 'event_cancelled') RETURNING id`);
      await enqueue(db, "refund.submit", { refund_id: refund!.id }, `refund:${refund!.id}`);
      references.push(order.reference);
    }

    const results = (await race(times(6, () => [{ do: "jobs" }]))).map((r) => JSON.parse(r) as { done: number; failed: number; refunded: string[] });

    expect(results.reduce((sum, r) => sum + r.done, 0)).toBe(40);
    expect(results.reduce((sum, r) => sum + r.failed, 0)).toBe(0);
    expect(results.flatMap((r) => r.refunded).sort()).toEqual([...references].sort());
    expect(await countRows("jobs")).toBe(0);
  });

  it("admits a ticket once when 16 gates scan it at the same instant", async () => {
    const event = await makeEvent();
    const { tickets } = await makeTickets(event);
    const devices: ScannerDeviceRow[] = [];
    for (let n = 0; n < 4; n++) devices.push(await makeDevice(event));

    const outcomes = tally(await race(times(16, (n) => [{ do: "scan", deviceId: devices[n % 4].id, payload: tickets[0].payload }])));

    expect(outcomes).toEqual({ admitted: 1, already_used: 15 });
    expect(await db.row(sql`SELECT count(*) AS count FROM ${T.scans} WHERE result = 'admitted'`)).toEqual({ count: 1 });
  });

  it("turns simultaneous offline syncs of one ticket into one admit and seven conflicts", async () => {
    const event = await makeEvent({ starts_at: hours(-1), ends_at: hours(4) });
    const { tickets } = await makeTickets(event);
    const devices: ScannerDeviceRow[] = [];
    for (let n = 0; n < 8; n++) devices.push(await makeDevice(event));

    const outcomes = tally(await race(devices.map((d): Task[] => [{ do: "sync", deviceId: d.id, payload: tickets[0].payload, clientScanId: randomUUID() }])));

    expect(outcomes).toEqual({ admitted: 1, conflict: 7 });
    expect(await db.row(sql`SELECT count(*) AS count FROM ${T.scans} WHERE result = 'conflict'`)).toEqual({ count: 7 });
  });
});
