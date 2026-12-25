import { afterEach, describe, expect, it, vi } from "vitest";
import { issueToken } from "@/server/auth/sessions";
import { getOrder } from "@/server/checkout/orders";
import { closeDb, db, pool, T, transaction } from "@/server/db/client";
import type { OrderRow, TicketTypeRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { getEvent } from "@/server/events/events";
import { eventStats } from "@/server/events/insights";
import { publicEvent } from "@/server/events/public";
import { updateTicketType } from "@/server/events/ticket-types";
import { runDueJobs, runJobsAndRetry } from "@/server/jobs/queue";
import type { Mail } from "@/server/mail/send";
import { confirmFreeOrder } from "@/server/payments/confirm";
import { countRows, fresh, hours, jobsOf, makeEvent, makeOrder, makeType } from "./support/factories";
import { fakePaystack, heldOrder, lapse, refused, startedPayment, tokenOf } from "./support/paystack";

/** The tick runs every 30 minutes at best. Nothing in this file ever calls it. */

const outbox = vi.hoisted(() => ({ mails: [] as Mail[], failures: 0 }));
vi.mock("@/server/mail/send", () => ({
  sendMail: async (mail: Mail) => {
    if (outbox.failures > 0) {
      outbox.failures--;
      throw new Error("smtp down");
    }
    outbox.mails.push(mail);
  },
}));

/** What a request leaves to run right after its response. */
const afterwards = vi.hoisted(() => [] as (() => Promise<unknown>)[]);
vi.mock("next/server", async (actual) => ({ ...(await actual<object>()), after: (fn: () => Promise<unknown>) => void afterwards.push(fn) }));
const respondAndFinish = async () => {
  for (const work of afterwards.splice(0)) await work();
};

const paystack = fakePaystack();
afterEach(() => {
  outbox.mails.length = 0;
  outbox.failures = 0;
  afterwards.length = 0;
  vi.restoreAllMocks();
});
const quiet = () => (["warn", "error"] as const).forEach((level) => vi.spyOn(console, level).mockImplementation(() => {}));
const stock = async (type: Pick<TicketTypeRow, "id">) => {
  const { sold, reserved } = await fresh<TicketTypeRow>("ticket_types", type.id);
  return { sold, reserved };
};
const signedIn = async (userId: number) => (await issueToken(db, { userId, name: "web", ability: "*", expiresAt: hours(1) })).token;

describe("a hold that ran out", () => {
  it("is on sale again at once on the public page", async () => {
    const { event, type, order } = await heldOrder({ capacity: 2, quantity: 2 });
    expect((await publicEvent(event.slug))!.ticket_types[0]).toMatchObject({ sales_state: "sold_out" });
    await lapse(order.id);
    expect((await publicEvent(event.slug))!.ticket_types[0]).toMatchObject({ sales_state: "on_sale", remaining: 2, max_per_order: 2 });
    // Reading changed nothing.
    expect(await stock(type)).toEqual({ sold: 0, reserved: 2 });
  });

  it("still counts holds that have time left", async () => {
    const { event, type, order } = await heldOrder({ capacity: 5, quantity: 2 });
    await makeOrder(event, { [type.id]: 1 });
    await lapse(order.id);
    expect((await publicEvent(event.slug))!.ticket_types[0].remaining).toBe(4);
  });

  it("is not shown as held to the organiser", async () => {
    const { event, order } = await heldOrder({ capacity: 5, quantity: 2 });
    const token = await signedIn(event.organiser_id);
    expect((await eventStats(token, event.id)).totals).toMatchObject({ reserved: 2, orders_pending: 1 });
    await lapse(order.id);
    const stats = await eventStats(token, event.id);
    expect(stats.totals).toMatchObject({ reserved: 0, orders_pending: 0 });
    expect((await getEvent(token, event.id)).ticket_types![0]).toMatchObject({ reserved: 0, remaining: 5 });
  });

  it("gives way at checkout for every ticket type in the order", async () => {
    const event = await makeEvent();
    const types = [await makeType(event, { capacity: 1 }), await makeType(event, { capacity: 1 }), await makeType(event, { capacity: 1 })];
    for (const type of types) await lapse((await makeOrder(event, { [type.id]: 1 })).id);
    const order = await makeOrder(event, Object.fromEntries(types.map((type) => [type.id, 1])));
    expect(order.status).toBe("pending");
    for (const type of types) expect(await stock(type)).toEqual({ sold: 0, reserved: 1 });
  });

  it("does not hide what is really left when an order asks for too many", async () => {
    const { event, type, order } = await heldOrder({ capacity: 2, quantity: 2 });
    await lapse(order.id);
    const error = await refused(makeOrder(event, { [type.id]: 3 }));
    expect(error).toMatchObject({ code: "sold_out", details: { remaining: 2 } });
  });

  it("never oversells when buyers race for it", async () => {
    const { event, type, order } = await heldOrder({ capacity: 2, quantity: 2 });
    await lapse(order.id);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => makeOrder(event, { [type.id]: 1 })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await stock(type)).toEqual({ sold: 0, reserved: 2 });
  });

  it("does not cost a buyer who paid late their tickets", async () => {
    const { event, type, order } = await heldOrder({ capacity: 2, quantity: 2 });
    await startedPayment(order);
    await lapse(order.id);
    const other = await makeOrder(event, { [type.id]: 2 });
    await lapse(other.id);
    await db.run(sql`UPDATE ${T.payments} SET created_at = now() - interval '1 minute', last_checked_at = NULL`);

    expect((await getOrder(order.id, tokenOf(order), null)).status).toBe("paid");
    expect(await stock(type)).toEqual({ sold: 2, reserved: 0 });
    expect((await fresh<OrderRow>("orders", other.id)).status).toBe("expired");
    expect(await countRows("refunds")).toBe(0);
  });

  it("does not stop the organiser from lowering the capacity", async () => {
    const { event, type, order } = await heldOrder({ capacity: 10, quantity: 4 });
    const token = await signedIn(event.organiser_id);
    expect(await refused(updateTicketType(token, event.id, type.id, { capacity: 1 }))).toMatchObject({ status: 422 });
    await lapse(order.id);
    await updateTicketType(token, event.id, type.id, { capacity: 1 });
    expect((await fresh<TicketTypeRow>("ticket_types", type.id)).capacity).toBe(1);
  });
});

describe("a payment nobody told us about", () => {
  const settle = () => db.run(sql`UPDATE ${T.payments} SET created_at = now() - interval '1 minute', last_checked_at = NULL`);

  it("is found when the buyer looks at the order", async () => {
    const { order } = await heldOrder();
    await startedPayment(order);
    await settle();
    const shown = await getOrder(order.id, tokenOf(order), null);
    expect(shown.status).toBe("paid");
    expect(shown.tickets).toHaveLength(2);
    await respondAndFinish();
    expect(outbox.mails).toMatchObject([{ to: order.buyer_email }]);
  });

  it("is asked about once per interval, however often the page loads", async () => {
    const { order } = await heldOrder();
    const payment = await startedPayment(order);
    await settle();
    paystack.reports(payment.reference, { status: "ongoing" });
    await Promise.all(Array.from({ length: 5 }, () => getOrder(order.id, tokenOf(order), null)));
    expect(paystack.count("verify")).toBe(1);
  });

  it("is not looked up for someone without the order's token", async () => {
    const { order } = await heldOrder();
    await startedPayment(order);
    await settle();
    expect(await refused(getOrder(order.id, "0".repeat(64), null))).toMatchObject({ status: 404 });
    expect(paystack.count("verify")).toBe(0);
  });

  it("does not break the page when Paystack is down", async () => {
    quiet();
    const { order } = await heldOrder();
    await startedPayment(order);
    await settle();
    paystack.always("verify", "*", "network");
    expect((await getOrder(order.id, tokenOf(order), null)).status).toBe("pending");
  });
});

describe("work queued by a request", () => {
  /** Instead of waiting, moves the queue's clock forward. */
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    await db.run(sql`UPDATE ${T.jobs} SET run_at = run_at - make_interval(secs => ${ms / 1000}::float8)`);
  };

  it("retries a failed tickets email itself, within about a minute", async () => {
    quiet();
    waits.length = 0;
    const { order } = await heldOrder({ price: 0 });
    await confirmFreeOrder(order.id);
    outbox.failures = 2;
    await runJobsAndRetry(sleep);
    expect(outbox.mails).toHaveLength(1);
    expect(await jobsOf("mail.tickets")).toHaveLength(0);
    expect(waits).toHaveLength(2);
    expect(waits.reduce((a, b) => a + b)).toBeLessThan(75_000);
  });

  it("leaves a longer outage to the tick instead of running forever", async () => {
    quiet();
    waits.length = 0;
    const { order } = await heldOrder({ price: 0 });
    await confirmFreeOrder(order.id);
    outbox.failures = 100;
    await runJobsAndRetry(sleep);
    expect(waits).toHaveLength(2);
    expect(await jobsOf("mail.tickets")).toMatchObject([{ status: "queued", attempts: 3 }]);
  });

  it("does not miss a long retry by seconds and wait another half hour for it", async () => {
    quiet();
    const { order } = await heldOrder({ price: 0 });
    await confirmFreeOrder(order.id);
    await db.run(sql`UPDATE ${T.jobs} SET attempts = 3`);
    outbox.failures = 1;
    // One tick fails to send; the next starts a little under 30 minutes later.
    expect(await runDueJobs()).toEqual({ done: 0, failed: 1 });
    await sleep(29 * 60_000);
    expect(await runDueJobs()).toEqual({ done: 1, failed: 0 });
  });

  it("sends a refund at once", async () => {
    const { event, order } = await heldOrder();
    await startedPayment(order);
    await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
    await db.run(sql`UPDATE ${T.payments} SET created_at = now() - interval '1 minute', last_checked_at = NULL`);
    expect((await getOrder(order.id, tokenOf(order), null)).status).toBe("refund_pending");
    expect(paystack.count("refund")).toBe(0);
    await respondAndFinish();
    expect((await db.row<{ status: string }>(sql`SELECT status FROM ${T.refunds}`))?.status).toBe("submitted");
    expect(paystack.count("refund")).toBe(1);
  });
});

describe("a database that was asleep", () => {
  const flaky = (failures: number, code = "ECONNRESET") => {
    const real = pool().connect.bind(pool());
    let left = failures;
    return vi.spyOn(pool(), "connect").mockImplementation((async () => {
      if (left-- > 0) throw Object.assign(new Error("not ready"), { code });
      return real();
    }) as never);
  };

  it("is given time to wake on the first query and the first transaction", async () => {
    flaky(2);
    expect(await db.row(sql`SELECT 1 AS up`)).toEqual({ up: 1 });
    vi.restoreAllMocks();
    flaky(1);
    expect(await transaction((tx) => tx.row(sql`SELECT 2 AS up`))).toEqual({ up: 2 });
  });

  it("is given up on after three tries, or at once when trying again cannot help", async () => {
    const down = flaky(100);
    await expect(db.row(sql`SELECT 1 AS up`)).rejects.toThrow("not ready");
    expect(down).toHaveBeenCalledTimes(3);
    vi.restoreAllMocks();
    const refusedLogin = flaky(100, "28P01");
    await expect(db.row(sql`SELECT 1 AS up`)).rejects.toThrow("not ready");
    expect(refusedLogin).toHaveBeenCalledTimes(1);
  });

  it("does not lose a query to a connection that died while idle", async () => {
    quiet();
    await closeDb();
    await db.row(sql`SELECT 1 AS up`);
    const client = await pool().connect();
    // A frozen function finds out only when it next writes to the socket.
    vi.spyOn(client, "query").mockImplementation((async () => { throw new Error("Connection terminated unexpectedly"); }) as never);
    client.release();
    const later = performance.now() + 60_000;
    vi.spyOn(performance, "now").mockReturnValue(later);
    expect(await db.row(sql`SELECT 3 AS up`)).toEqual({ up: 3 });
  });

  it("does not read the wall clock, which would break Next's prerendering", async () => {
    await db.row(sql`SELECT 1 AS up`);
    const clock = vi.spyOn(Date, "now");
    await db.row(sql`SELECT 1 AS up`);
    await transaction((tx) => tx.row(sql`SELECT 1 AS up`));
    const ours = clock.mock.calls.length;
    vi.restoreAllMocks();
    expect(ours).toBe(0);
  });

  it("never sends a statement twice", async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error("Connection terminated"), { code: "ECONNRESET" }); });
    const release = vi.fn();
    const connect = vi.spyOn(pool(), "connect").mockImplementation((async () => ({ query: run, release })) as never);
    await expect(db.run(sql`SELECT 1`)).rejects.toThrow("Connection terminated");
    expect(connect).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(expect.any(Error));
  });

  it("lets go of idle connections long before it would sleep", () => {
    expect(pool().options.idleTimeoutMillis).toBeLessThanOrEqual(30_000);
  });
});
