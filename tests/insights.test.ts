import { describe, expect, it } from "vitest";
import { hours, makeDevice, makeEvent, makeStaff, makeTickets, makeUser } from "./support/factories";
import { issueToken } from "@/server/auth/sessions";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { eventOrders, eventStats, scanConflicts } from "@/server/events/insights";

const signedIn = async (userId: number) => (await issueToken(db, { userId, name: "web", ability: "*", expiresAt: hours(1) })).token;

async function scanned(result: "admitted" | "conflict", eventId: number, ticketId: string, deviceId: number) {
  await db.run(sql`
    INSERT INTO ${T.scans} (event_id, ticket_id, device_id, result, scanned_at, device_scanned_at)
    VALUES (${eventId}, ${ticketId}, ${deviceId}, ${result}, now(), now())`);
}

describe("insights", () => {
  it("reports sales, revenue, admissions and refunds to owners", async () => {
    const event = await makeEvent();
    const { tickets, order } = await makeTickets(event, 3);
    const device = await makeDevice(event);
    await db.run(sql`UPDATE ${T.order_items} SET unit_price_kobo = 1000 WHERE order_id = ${order.id}`);
    await db.run(sql`UPDATE ${T.tickets} SET status = 'used', used_at = now(), used_by_device_id = ${device.id} WHERE id = ${tickets[0].id}`);
    await scanned("admitted", event.id, tickets[0].id, device.id);

    const stats = await eventStats(await signedIn(event.organiser_id), event.id);
    expect(stats.totals).toEqual({
      capacity: 100, sold: 3, reserved: 0, admitted: 1, revenue_kobo: 3000,
      orders_paid: 1, orders_pending: 0, refunds: 0, refunds_waiting: 0, refunds_failed: 0, needs_review: 0, scan_conflicts: 0,
    });
    expect(stats.ticket_types[0]).toMatchObject({ sold: 3, admitted: 1, revenue_kobo: 3000 });
    expect(stats.admissions_per_minute).toEqual([{ minute: expect.stringMatching(/:00\.000Z$/), admitted: 1 }]);
  });

  it("lists and searches orders, treating search text literally", async () => {
    const event = await makeEvent();
    const { order } = await makeTickets(event, 2);
    await makeTickets(event, 1, "Someone Else");
    const token = await signedIn(event.organiser_id);

    const all = await eventOrders(token, event.id);
    expect(all.meta).toEqual({ total: 2, page: 1, per_page: 25 });
    const found = await eventOrders(token, event.id, { q: order.reference.toLowerCase() });
    expect(found.data).toHaveLength(1);
    expect(found.data[0]).toMatchObject({ reference: order.reference, tickets: 2, status: "paid" });
    expect((await eventOrders(token, event.id, { q: "someone", status: "paid" })).data).toHaveLength(1);
    for (const q of ["%", "_", "\\", "' OR 1=1 --"]) expect((await eventOrders(token, event.id, { q })).data).toHaveLength(0);
    expect((await eventOrders(token, event.id, { q: "", status: "", page: "2" })).meta).toMatchObject({ total: 2, page: 2 });
    for (const bad of [{ status: "made_up" }, { q: "x".repeat(101) }, { q: "a\u0000" }]) {
      await expect(eventOrders(token, event.id, bad)).rejects.toMatchObject({ status: 422 });
    }
  });

  it("shows tickets that let two people in", async () => {
    const event = await makeEvent();
    const { tickets, order } = await makeTickets(event, 1);
    const first = await makeDevice(event, { name: "Gate A" });
    const second = await makeDevice(event, { name: "Gate B" });
    await db.run(sql`UPDATE ${T.tickets} SET status = 'used', used_at = now(), used_by_device_id = ${first.id} WHERE id = ${tickets[0].id}`);
    await scanned("conflict", event.id, tickets[0].id, second.id);
    const token = await signedIn(event.organiser_id);

    expect(await scanConflicts(token, event.id)).toEqual([
      expect.objectContaining({
        ticket_id: tickets[0].id, ticket_type: "Regular", order_reference: order.reference,
        holder: "Chidi Goodluck", first_admitted_by: "Gate A", second_admitted_by: "Gate B",
      }),
    ]);
    expect((await eventStats(token, event.id)).totals.scan_conflicts).toBe(1);
  });

  it("keeps money and buyers from scanners, strangers and gate phones", async () => {
    const event = await makeEvent();
    const scanner = await makeUser();
    await makeStaff(event, scanner, "scanner");
    const manager = await makeUser();
    await makeStaff(event, manager, "manager");
    const other = await makeEvent();
    const phone = await issueToken(db, { userId: event.organiser_id, name: "Gate", ability: `scan:${event.id}`, expiresAt: hours(1) });

    for (const read of [eventStats, eventOrders, scanConflicts]) {
      await expect(read(await signedIn(scanner.id), event.id)).rejects.toMatchObject({ status: 403 });
      await expect(read(await signedIn(other.organiser_id), event.id)).rejects.toMatchObject({ status: 404 });
      await expect(read(phone.token, event.id)).rejects.toMatchObject({ status: 401 });
      await expect(read(await signedIn(manager.id), event.id)).resolves.toBeDefined();
    }
  });

  it("limits how fast one account can read", async () => {
    const event = await makeEvent();
    const token = await signedIn(event.organiser_id);
    for (let i = 0; i < 120; i++) await eventStats(token, event.id);
    await expect(eventStats(token, event.id)).rejects.toMatchObject({ status: 429 });
  });
});
