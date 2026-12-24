import { beforeEach, describe, expect, it } from "vitest";
import { reserveTickets as reserveAction } from "@/app/e/[slug]/actions";
import { UUID_PATTERN } from "@/lib/types";
import { cancelOrder, createOrder, getOrder, payForOrder, verifyOrder } from "@/server/checkout/orders";
import { expireReservations, releaseReservation } from "@/server/checkout/release";
import { db, T } from "@/server/db/client";
import type { EventRow, OrderRow, TicketTypeRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { clientIp } from "@/server/http/client-ip";
import { countRows, fresh, hours, makeEvent, makeType } from "./support/factories";
import { lapse, refused, fakePaystack } from "./support/paystack";

fakePaystack();

let ips = 0;
let keys = 0;
const newKey = () => `checkout-key-${String(++keys).padStart(10, "0")}`;
const buy = (
  event: EventRow,
  items: Record<string, unknown>[],
  options: { key?: unknown; ip?: string | null; input?: Record<string, unknown> } = {},
) =>
  createOrder(
    event.slug,
    { buyer_name: "Tolu Buyer", buyer_email: "Tolu@Example.com", items, ...options.input },
    "key" in options ? options.key : newKey(),
    "ip" in options ? options.ip! : `198.51.100.${++ips % 250}`,
  );
const one = (type: TicketTypeRow, quantity = 1) => [{ ticket_type_id: type.id, quantity }];
const stock = (type: TicketTypeRow) => fresh<TicketTypeRow>("ticket_types", type.id);
/** Clears the limiter so a test about something else can make many calls. */
const forgetLimits = () => db.run(sql`DELETE FROM ${T.rate_limits}`);

describe("reserving tickets", () => {
  it("holds tickets, prices them on the server and returns an access token", async () => {
    const event = await makeEvent();
    const regular = await makeType(event, { price_kobo: 1_000_000, capacity: 10 });
    const vip = await makeType(event, { price_kobo: 5_000_000, capacity: 5 });

    const { order, replayed } = await buy(
      event,
      [{ ticket_type_id: regular.id, quantity: 2, unit_price_kobo: 1 }, { ticket_type_id: vip.id, quantity: 1 }],
      { input: { total_kobo: 1 } },
    );

    expect(replayed).toBe(false);
    expect(order).toMatchObject({ status: "pending", total_kobo: 7_000_000, buyer_email: "tolu@example.com", payment_status: null, tickets: [] });
    expect(order.items.map((i) => i.unit_price_kobo).sort()).toEqual([1_000_000, 5_000_000]);
    expect(order.id).toMatch(UUID_PATTERN);
    expect(order.access_token).toMatch(/^[a-f0-9]{64}$/);
    expect(order.reference).toMatch(/^GP-[2-9A-HJ-NP-Z]{8}$/);
    expect((await stock(regular)).reserved).toBe(2);
    expect((await stock(vip)).reserved).toBe(1);
    expect(Math.abs(Date.parse(order.expires_at) - Date.now() - 15 * 60_000)).toBeLessThan(60_000);
  });

  it("stores the access token encrypted", async () => {
    const event = await makeEvent();
    const { order } = await buy(event, one(await makeType(event)));
    const row = await fresh<OrderRow>("orders", order.id);
    expect(row.access_token.startsWith("v1.")).toBe(true);
    expect(row.access_token).not.toContain(order.access_token);
  });

  it("is all or nothing when one ticket type is short", async () => {
    const event = await makeEvent();
    const plenty = await makeType(event, { capacity: 100 });
    const scarce = await makeType(event, { capacity: 3, sold: 2 });

    const error = await refused(buy(event, [{ ticket_type_id: plenty.id, quantity: 4 }, { ticket_type_id: scarce.id, quantity: 2 }]));

    expect(error).toMatchObject({ status: 409, code: "sold_out", details: { ticket_type_id: scarce.id, remaining: 1 } });
    expect((await stock(plenty)).reserved).toBe(0);
    expect((await stock(scarce)).reserved).toBe(0);
    expect(await countRows("orders")).toBe(0);
  });

  it("enforces per-order limits and sales windows", async () => {
    const event = await makeEvent();
    const limited = await makeType(event, { per_order_limit: 2 });
    const later = await makeType(event, { sales_starts_at: hours(24) });
    const over = await makeType(event, { sales_starts_at: hours(-48), sales_ends_at: hours(-24) });

    expect(await refused(buy(event, one(limited, 3)))).toMatchObject({ status: 422, code: "over_per_order_limit" });
    expect(await refused(buy(event, one(later)))).toMatchObject({ status: 409, code: "not_on_sale" });
    expect(await refused(buy(event, one(over)))).toMatchObject({ status: 409, code: "not_on_sale" });
  });

  it("caps the whole order at 20 tickets across types", async () => {
    const event = await makeEvent();
    const a = await makeType(event, { per_order_limit: 20 });
    const b = await makeType(event, { per_order_limit: 20 });
    expect(await refused(buy(event, [...one(a, 11), ...one(b, 10)]))).toMatchObject({ status: 422, code: "order_too_large" });
  });

  it("rejects ticket types from another event and duplicate lines", async () => {
    const event = await makeEvent();
    const mine = await makeType(event);
    const foreign = await makeType(await makeEvent());

    expect(await refused(buy(event, one(foreign)))).toMatchObject({ status: 422, code: "unknown_ticket_type" });
    const duplicate = await refused(buy(event, [...one(mine), ...one(mine)]));
    expect(duplicate.status).toBe(422);
    expect(duplicate.fieldErrors).toHaveProperty("items");
    expect((await stock(foreign)).reserved).toBe(0);
  });

  it("refuses nonsense quantities, names, emails and bodies without holding anything", async () => {
    const event = await makeEvent();
    const type = await makeType(event);
    const bad: Record<string, unknown>[] = [
      { items: [{ ticket_type_id: type.id, quantity: 0 }] },
      { items: [{ ticket_type_id: type.id, quantity: -5 }] },
      { items: [{ ticket_type_id: type.id, quantity: 1.5 }] },
      { items: [{ ticket_type_id: type.id, quantity: "1e9" }] },
      { items: [{ ticket_type_id: -1, quantity: 1 }] },
      { items: [{ ticket_type_id: `${type.id} OR 1=1`, quantity: 1 }] },
      { items: [] },
      { items: "all" },
      { buyer_name: "Eve\r\nBcc: x@example.com" },
      { buyer_email: "not-an-email" },
      { buyer_email: ["a@example.com"] },
    ];
    for (const input of bad) {
      await forgetLimits();
      expect((await refused(buy(event, one(type), { input }))).status).toBe(422);
    }
    expect((await refused(createOrder(event.slug, null, newKey(), "1.1.1.1"))).status).toBe(422);
    expect((await stock(type)).reserved).toBe(0);
    expect(await countRows("orders")).toBe(0);
  });

  it("does not sell tickets for draft, cancelled or unknown events", async () => {
    const draft = await makeEvent({ status: "draft" });
    const cancelled = await makeEvent({ status: "cancelled" });

    expect((await refused(buy(draft, one(await makeType(draft))))).status).toBe(404);
    expect(await refused(buy(cancelled, one(await makeType(cancelled))))).toMatchObject({ status: 409, code: "event_not_on_sale" });
    expect((await refused(buy({ ...draft, slug: "x' OR '1'='1" }, [{ ticket_type_id: 1, quantity: 1 }]))).status).toBe(404);
  });

  it("limits how many open checkouts one buyer can hold", async () => {
    const event = await makeEvent();
    const type = await makeType(event);
    await buy(event, one(type));
    await buy(event, one(type));
    expect(await refused(buy(event, one(type)))).toMatchObject({ status: 429, code: "too_many_open_orders" });
    expect((await stock(type)).reserved).toBe(2);
  });

  it("rate limits checkout attempts per email from any address", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 1, sold: 1 });
    for (let i = 1; i <= 5; i++) expect((await refused(buy(event, one(type), { ip: `10.0.0.${i}` }))).status).toBe(409);
    const error = await refused(buy(event, one(type), { ip: "10.0.0.99", input: { buyer_email: " TOLU@example.com " } }));
    expect(error.status).toBe(429);
    expect(error.details?.retry_after).toBeGreaterThan(0);
  });

  it("frees a lapsed hold itself rather than saying sold out", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 2 });
    const first = await buy(event, one(type, 2), { input: { buyer_email: "first@example.com" } });
    await lapse(first.order.id);

    const second = await buy(event, one(type, 2), { input: { buyer_email: "second@example.com" } });

    expect(second.order.status).toBe("pending");
    expect((await fresh<OrderRow>("orders", first.order.id)).status).toBe("expired");
    expect((await stock(type)).reserved).toBe(2);
  });
});

describe("client IP for rate limits", () => {
  const headers = (value: string) => new Headers({ "x-forwarded-for": value });
  const soldOut = async () => {
    const event = await makeEvent();
    return { event, type: await makeType(event, { capacity: 1, sold: 1 }) };
  };

  it("ignores X-Forwarded-For when no proxy is trusted", async () => {
    process.env.TRUSTED_PROXY_HOPS = "0";
    const { event, type } = await soldOut();
    const attempt = (i: number) => buy(event, one(type), { ip: clientIp(headers(`203.0.113.${i}`)), input: { buyer_email: `b${i}@example.com` } });
    for (let i = 1; i <= 10; i++) expect((await refused(attempt(i))).status).toBe(409);
    expect((await refused(attempt(200))).status).toBe(429);
  });

  it("gives each buyer their own budget behind the trusted web server", async () => {
    const { event, type } = await soldOut();
    for (let i = 1; i <= 12; i++) {
      const ip = clientIp(headers(`203.0.113.${i}`));
      expect((await refused(buy(event, one(type), { ip, input: { buyer_email: `c${i}@example.com` } }))).status).toBe(409);
    }
  });
});

describe("idempotency", () => {
  it("requires a well formed Idempotency-Key", async () => {
    const event = await makeEvent();
    const type = await makeType(event);
    for (const key of [undefined, null, "", "short", "x".repeat(101), "has spaces in the key!!", ["a".repeat(20)]]) {
      await forgetLimits();
      const error = await refused(buy(event, one(type), { key }));
      expect(error.status).toBe(422);
      expect(error.fieldErrors).toHaveProperty("idempotency_key");
    }
    expect((await stock(type)).reserved).toBe(0);
  });

  it("returns the same order when a checkout is retried", async () => {
    const event = await makeEvent();
    const type = await makeType(event);
    const first = await buy(event, one(type, 2), { key: "retry-key-0000000001" });
    const second = await buy(event, one(type, 2), { key: "retry-key-0000000001" });

    expect([first.replayed, second.replayed]).toEqual([false, true]);
    expect(second.order.id).toBe(first.order.id);
    expect(second.order.access_token).toBe(first.order.access_token);
    expect((await stock(type)).reserved).toBe(2);
    expect(await countRows("orders")).toBe(1);
  });

  it("refuses to reuse a key for a different request", async () => {
    const event = await makeEvent();
    const type = await makeType(event);
    await buy(event, one(type), { key: "reused-key-000000001" });
    for (const [items, input] of [
      [one(type), { buyer_email: "someone-else@example.com" }],
      [one(type, 2), {}],
    ] as const) {
      const error = await refused(buy(event, items, { key: "reused-key-000000001", input }));
      expect(error).toMatchObject({ status: 409, code: "idempotency_key_reused" });
    }
    expect((await stock(type)).reserved).toBe(1);
  });
});

describe("buyer access to orders", () => {
  let event: EventRow;
  let type: TicketTypeRow;
  beforeEach(async () => {
    event = await makeEvent();
    type = await makeType(event);
  });

  it("needs the order token for every action", async () => {
    const { order } = await buy(event, one(type));
    const other = await buy(event, one(type));
    for (const [id, token] of [
      [order.id, ""],
      [order.id, "0".repeat(64)],
      [order.id, other.order.access_token!],
      [order.id, undefined as unknown as string],
      ["not-a-uuid", order.access_token!],
    ]) {
      for (const action of [getOrder, cancelOrder, payForOrder, verifyOrder]) {
        expect((await refused(action(id, token, "1.1.1.1"))).status).toBe(404);
      }
      await forgetLimits();
    }
    const mine = await getOrder(order.id, order.access_token!, "1.1.1.1");
    expect(mine).toMatchObject({ reference: order.reference, status: "pending" });
    expect(mine.items[0].name).toBe(type.name);
    expect(mine).not.toHaveProperty("access_token");
    expect((await fresh<OrderRow>("orders", order.id)).status).toBe("pending");
  });

  it("rate limits guesses at order tokens", async () => {
    const { order } = await buy(event, one(type));
    for (let i = 0; i < 30; i++) await refused(getOrder(order.id, "guess", "2.2.2.2"));
    expect((await refused(getOrder(order.id, order.access_token!, "2.2.2.2"))).status).toBe(429);
  });

  it("lets the buyer cancel and gives the tickets back once", async () => {
    const { order } = await buy(event, one(type, 3));
    expect((await cancelOrder(order.id, order.access_token!, null)).status).toBe("cancelled");
    expect((await cancelOrder(order.id, order.access_token!, null)).status).toBe("cancelled");
    await lapse(order.id);
    expect(await expireReservations()).toBe(0);
    expect((await stock(type)).reserved).toBe(0);
  });

  it("will not cancel a paid order", async () => {
    const free = await makeType(event, { price_kobo: 0 });
    const { order } = await buy(event, one(free));
    await payForOrder(order.id, order.access_token!, null);
    expect(await refused(cancelOrder(order.id, order.access_token!, null))).toMatchObject({ status: 409, code: "order_not_pending" });
    expect((await stock(free)).sold).toBe(1);
  });

  it("shows a lapsed hold as expired before the job runs", async () => {
    const { order } = await buy(event, one(type));
    await lapse(order.id);
    expect((await getOrder(order.id, order.access_token!, null)).status).toBe("expired");
  });
});

describe("expiring holds", () => {
  it("releases only holds that have lapsed", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 10 });
    const old = await buy(event, one(type, 3), { input: { buyer_email: "old@example.com" } });
    const young = await buy(event, one(type, 2), { input: { buyer_email: "new@example.com" } });
    await lapse(old.order.id);

    expect(await expireReservations()).toBe(1);
    expect(await expireReservations()).toBe(0);
    expect((await fresh<OrderRow>("orders", old.order.id)).status).toBe("expired");
    expect((await fresh<OrderRow>("orders", young.order.id)).status).toBe("pending");
    expect((await stock(type)).reserved).toBe(2);
  });

  it("does not expire a hold that was extended after it was picked", async () => {
    const event = await makeEvent();
    const type = await makeType(event);
    const { order } = await buy(event, one(type));
    expect(await releaseReservation(order.id, "expired")).toBe(false);
    expect((await stock(type)).reserved).toBe(1);
  });

  it("puts released stock back on sale", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 2 });
    const first = await buy(event, one(type, 2), { input: { buyer_email: "first@example.com" } });
    expect((await refused(buy(event, one(type), { input: { buyer_email: "second@example.com" } }))).status).toBe(409);
    await lapse(first.order.id);
    await expireReservations();
    await buy(event, one(type, 2), { input: { buyer_email: "second@example.com" } });
    expect((await stock(type)).reserved).toBe(2);
  });
});

describe("the checkout form's action", () => {
  it.each([undefined, null, "x", {}, [1]])("answers with a form error when the form is %j", async (form) => {
    expect(await reserveAction("some-event", { status: "idle" }, form as unknown as FormData)).toMatchObject({ status: "error", keepKey: false });
  });

  it("does not accept a slug that is not text", async () => {
    const form = new FormData();
    form.set("idempotency_key", "a".repeat(20));
    expect(await reserveAction(undefined as unknown as string, { status: "idle" }, form)).toMatchObject({ status: "error", keepKey: false });
  });
});
