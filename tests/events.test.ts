import { describe, expect, it } from "vitest";
import { countRows, fresh, hours, makeDevice, makeEvent, makeOrder, makeStaff, makeType, makeUser } from "./support/factories";
import { issueToken } from "@/server/auth/sessions";
import { db, T } from "@/server/db/client";
import type { StaffRole, TicketTypeRow, UserRow } from "@/server/db/rows";
import { sql } from "@/server/db/sql";
import { requireRole } from "@/server/events/access";
import { cancelEvent, createEvent, deleteEvent, getEvent, listEvents, publishEvent, updateEvent } from "@/server/events/events";
import { addTicketType, deleteTicketType, updateTicketType } from "@/server/events/ticket-types";

const signedIn = async (userId: number) => (await issueToken(db, { userId, name: "web", ability: "*", expiresAt: hours(1) })).token;
const person = async (values: Partial<UserRow> = {}) => {
  const user = await makeUser(values);
  return { user, token: await signedIn(user.id) };
};
const staffOn = async (event: { id: number }, role: StaffRole) => {
  const member = await person();
  await makeStaff(event, member.user, role);
  return member;
};
async function owned(values: Parameters<typeof makeEvent>[0] = {}) {
  const event = await makeEvent({ status: "draft", ...values });
  return { event, token: await signedIn(event.organiser_id) };
}
const payload = (values: Record<string, unknown> = {}) => ({
  title: "Lagos Tech Fest 2026",
  description: "A day of talks.\nAnd more.",
  venue_name: "Landmark Centre",
  venue_address: "Victoria Island, Lagos",
  starts_at: hours(24 * 30).toISOString(),
  ends_at: hours(24 * 30 + 8).toISOString(),
  timezone: "Africa/Lagos",
  ...values,
});

describe("creating events", () => {
  it("creates a draft owned by the caller, ignoring protected fields", async () => {
    const { user, token } = await person();
    const other = await makeUser();
    const event = await createEvent(token, payload({ organiser_id: other.id, status: "published", slug: "chosen", currency: "USD" }));
    expect(event).toMatchObject({ status: "draft", currency: "NGN", my_role: "owner", ticket_types: [] });
    expect(event.slug).toMatch(/^lagos-tech-fest-2026-[a-z0-9]{6}$/);
    expect((await fresh<{ organiser_id: number }>("events", event.id)).organiser_id).toBe(user.id);
  });

  it("treats blank optional fields as none and survives an odd title", async () => {
    const { token } = await person();
    const event = await createEvent(token, payload({ title: "¡¡¡", description: "", venue_address: "  " }));
    expect(event).toMatchObject({ description: null, venue_address: null });
    expect(event.slug).toMatch(/^event-[a-z0-9]{6}$/);
  });

  it("validates dates, timezone and text", async () => {
    const { token } = await person();
    await expect(createEvent(token, payload({ starts_at: hours(-24).toISOString(), timezone: "Mars/Olympus" }))).rejects.toMatchObject({
      status: 422,
      fieldErrors: { starts_at: expect.anything(), timezone: expect.anything() },
    });
    for (const bad of [{ ends_at: hours(24 * 30 - 1).toISOString() }, { ends_at: "tomorrow" }, { title: "ab" }, { title: "a\nb c" }, { description: "x\u0000" }, { timezone: "+01:00" }]) {
      await expect(createEvent(token, payload(bad))).rejects.toMatchObject({ status: 422 });
    }
    expect(await countRows("events")).toBe(0);
  });

  it("requires a session and limits how many can be made", async () => {
    await expect(createEvent("", payload())).rejects.toMatchObject({ status: 401 });
    const { token } = await person();
    for (let i = 0; i < 30; i++) await createEvent(token, {}).catch(() => undefined);
    await expect(createEvent(token, payload())).rejects.toMatchObject({ status: 429 });
  });
});

describe("access control", () => {
  it("lists only events the caller owns or staffs, with their role", async () => {
    const { user, token } = await person();
    const mine = await makeEvent({ organiser_id: user.id, starts_at: hours(100), ends_at: hours(101) });
    const staffed = await makeEvent();
    await makeStaff(staffed, user, "scanner");
    await makeEvent();
    const list = await listEvents(token);
    expect(list.data.map((e) => [e.id, e.my_role])).toEqual([[staffed.id, "scanner"], [mine.id, "owner"]]);
    expect(list.meta).toEqual({ total: 2, page: 1, per_page: 20 });
    expect((await listEvents(token, "2")).data).toEqual([]);
    expect((await listEvents(token, "-5")).meta.page).toBe(1);
  });

  it("answers 404 to strangers on every function, and changes nothing", async () => {
    const event = await makeEvent({ status: "draft", title: "Original" });
    const type = await makeType(event);
    const { token } = await person();
    const calls = [
      () => getEvent(token, event.id),
      () => updateEvent(token, event.id, { title: "Hijacked" }),
      () => deleteEvent(token, event.id),
      () => publishEvent(token, event.id),
      () => cancelEvent(token, event.id),
      () => addTicketType(token, event.id, { name: "X", price_kobo: 0, capacity: 1 }),
      () => updateTicketType(token, event.id, type.id, { capacity: 1 }),
      () => deleteTicketType(token, event.id, type.id),
      () => getEvent(token, 999_999),
      () => getEvent(token, "1 OR 1=1" as unknown as number),
      () => getEvent(token, true as unknown as number),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 404 });
    expect(await fresh("events", event.id)).toMatchObject({ title: "Original", status: "draft" });
    expect(await fresh("ticket_types", type.id)).toMatchObject({ capacity: 100 });
  });

  it("refuses a scanner device token on every function", async () => {
    const event = await makeEvent({ status: "draft" });
    const type = await makeType(event);
    await makeDevice(event);
    const { token } = await issueToken(db, { userId: event.organiser_id, name: "Gate", ability: `scan:${event.id}`, expiresAt: hours(1) });
    const calls = [
      () => listEvents(token),
      () => getEvent(token, event.id),
      () => createEvent(token, payload()),
      () => updateEvent(token, event.id, { title: "Nope" }),
      () => deleteEvent(token, event.id),
      () => publishEvent(token, event.id),
      () => cancelEvent(token, event.id),
      () => addTicketType(token, event.id, { name: "X", price_kobo: 0, capacity: 1 }),
      () => updateTicketType(token, event.id, type.id, {}),
      () => deleteTicketType(token, event.id, type.id),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 401 });
  });

  it("lets scanners view but not change", async () => {
    const event = await makeEvent();
    const type = await makeType(event);
    const { token } = await staffOn(event, "scanner");
    expect((await getEvent(token, event.id)).my_role).toBe("scanner");
    expect((await requireRole(token, event.id, "staff")).role).toBe("scanner");
    for (const call of [
      () => updateEvent(token, event.id, { title: "Changed" }),
      () => publishEvent(token, event.id),
      () => cancelEvent(token, event.id),
      () => deleteEvent(token, event.id),
      () => addTicketType(token, event.id, { name: "X", price_kobo: 0, capacity: 1 }),
      () => updateTicketType(token, event.id, type.id, { capacity: 1 }),
      () => deleteTicketType(token, event.id, type.id),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
  });

  it("lets managers edit but not cancel or delete", async () => {
    const event = await makeEvent({ status: "draft" });
    const { token } = await staffOn(event, "manager");
    expect((await updateEvent(token, event.id, { title: "New title" })).title).toBe("New title");
    await expect(cancelEvent(token, event.id)).rejects.toMatchObject({ status: 403 });
    await expect(deleteEvent(token, event.id)).rejects.toMatchObject({ status: 403 });
  });
});

describe("event lifecycle", () => {
  it("needs a ticket type before publishing, once, and not in the past", async () => {
    const { event, token } = await owned();
    await expect(publishEvent(token, event.id)).rejects.toMatchObject({ status: 422, fieldErrors: { ticket_types: expect.anything() } });
    await makeType(event);
    expect((await publishEvent(token, event.id)).status).toBe("published");
    await expect(publishEvent(token, event.id)).rejects.toMatchObject({ status: 422, fieldErrors: { status: expect.anything() } });

    const past = await owned({ starts_at: hours(-2), ends_at: hours(2) });
    await makeType(past.event);
    await expect(publishEvent(past.token, past.event.id)).rejects.toMatchObject({ fieldErrors: { starts_at: expect.anything() } });
  });

  it("keeps the end after the start on partial updates", async () => {
    const { event, token } = await owned();
    await expect(updateEvent(token, event.id, { ends_at: new Date(event.starts_at.getTime() - 3_600_000).toISOString() })).rejects.toMatchObject({
      status: 422,
      fieldErrors: { ends_at: expect.anything() },
    });
    await expect(updateEvent(token, event.id, { starts_at: hours(24 * 90).toISOString() })).rejects.toMatchObject({ fieldErrors: { ends_at: expect.anything() } });
    await expect(updateEvent(token, event.id, { title: null })).rejects.toMatchObject({ status: 422 });
    const unchanged = await updateEvent(token, event.id, {});
    expect(unchanged.starts_at).toBe(event.starts_at.toISOString());
  });

  it("freezes cancelled events", async () => {
    const { event, token } = await owned({ status: "published" });
    const type = await makeType(event);
    expect((await cancelEvent(token, event.id)).status).toBe("cancelled");
    for (const call of [
      () => updateEvent(token, event.id, { title: "Back on" }),
      () => cancelEvent(token, event.id),
      () => publishEvent(token, event.id),
      () => updateTicketType(token, event.id, type.id, { capacity: 5 }),
      () => addTicketType(token, event.id, { name: "X", price_kobo: 0, capacity: 1 }),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
  });

  it("deletes only drafts without sales", async () => {
    const { event: draft, token } = await owned();
    await makeType(draft);
    const published = await makeEvent({ organiser_id: draft.organiser_id });
    const withSales = await makeEvent({ organiser_id: draft.organiser_id, status: "draft" });
    await makeType(withSales, { sold: 1 });
    await expect(deleteEvent(token, published.id)).rejects.toMatchObject({ status: 403 });
    await expect(deleteEvent(token, withSales.id)).rejects.toMatchObject({ status: 403 });
    await deleteEvent(token, draft.id);
    expect(await countRows("events")).toBe(2);
    expect(await countRows("ticket_types")).toBe(1);
  });
});

describe("ticket types", () => {
  const input = { name: "Early Bird", price_kobo: 500_000, capacity: 50 };

  it("creates one and never takes sold or reserved from the caller", async () => {
    const { event, token } = await owned();
    const type = await addTicketType(token, event.id, { ...input, per_order_limit: "4", sold: 10, reserved: 5 });
    expect(type).toMatchObject({ remaining: 50, sold: 0, reserved: 0, per_order_limit: 4 });
    await updateTicketType(token, event.id, type.id, { sold: 9, reserved: 9, name: "Renamed" });
    expect(await fresh("ticket_types", type.id)).toMatchObject({ name: "Renamed", sold: 0, reserved: 0 });
  });

  it("enforces limits", async () => {
    const { event, token } = await owned();
    for (const bad of [{ price_kobo: -1 }, { price_kobo: 10_000_000_001 }, { price_kobo: 1.5 }, { capacity: 0 }, { capacity: 100_001 }, { capacity: true }, { per_order_limit: 51 }, { sort_order: 1001 }, { name: "x".repeat(101) }]) {
      await expect(addTicketType(token, event.id, { ...input, ...bad })).rejects.toMatchObject({ status: 422 });
    }
    await expect(addTicketType(token, event.id, {})).rejects.toMatchObject({ status: 422 });
  });

  it("stops at twenty, even when requests arrive together", async () => {
    const { event, token } = await owned();
    for (let i = 0; i < 19; i++) await makeType(event);
    const results = await Promise.allSettled([1, 2, 3].map(() => addTicketType(token, event.id, input)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await countRows("ticket_types")).toBe(20);
  });

  it("will not lower capacity below committed tickets", async () => {
    const { event, token } = await owned();
    const type = await makeType(event, { sold: 30, reserved: 10 });
    await expect(updateTicketType(token, event.id, type.id, { capacity: 39 })).rejects.toMatchObject({ status: 422, fieldErrors: { capacity: expect.anything() } });
    expect((await updateTicketType(token, event.id, type.id, { capacity: 40 })).remaining).toBe(0);
  });

  it("never loses or oversells stock when capacity drops during a checkout", async () => {
    const { event, token } = await owned({ status: "published" });
    const type = await makeType(event, { capacity: 10 });
    await Promise.allSettled([makeOrder(event, { [type.id]: 4 }), makeOrder(event, { [type.id]: 4 }), updateTicketType(token, event.id, type.id, { capacity: 4 })]);
    const row = await fresh<TicketTypeRow>("ticket_types", type.id);
    expect(row.reserved).toBeLessThanOrEqual(row.capacity);
    expect(row.reserved % 4).toBe(0);
  });

  it("is backed by a database constraint against overselling", async () => {
    const event = await makeEvent();
    const type = await makeType(event, { capacity: 10, sold: 8 });
    await expect(db.run(sql`UPDATE ${T.ticket_types} SET reserved = 3 WHERE id = ${type.id}`)).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps the sales window inside the event, using stored values on update", async () => {
    const { event, token } = await owned();
    const late = new Date(event.ends_at.getTime() + 86_400_000).toISOString();
    await expect(addTicketType(token, event.id, { ...input, sales_ends_at: late })).rejects.toMatchObject({ fieldErrors: { sales_ends_at: expect.anything() } });
    const type = await addTicketType(token, event.id, { ...input, sales_starts_at: hours(48).toISOString() });
    await expect(updateTicketType(token, event.id, type.id, { sales_ends_at: hours(24).toISOString() })).rejects.toMatchObject({ status: 422 });
    await updateTicketType(token, event.id, type.id, { sales_starts_at: null, sales_ends_at: hours(24).toISOString() });
    expect(await fresh("ticket_types", type.id)).toMatchObject({ sales_starts_at: null });
  });

  it("does not reach another event's ticket type", async () => {
    const { event, token } = await owned();
    const other = await owned();
    const foreign = await makeType(other.event);
    await expect(updateTicketType(token, event.id, foreign.id, { capacity: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(deleteTicketType(token, event.id, foreign.id)).rejects.toMatchObject({ status: 404 });
    expect(await fresh("ticket_types", foreign.id)).toMatchObject({ capacity: 100 });
  });

  it("deletes an unused type but not one with sales or order history", async () => {
    const { event, token } = await owned({ status: "published" });
    const unused = await makeType(event);
    const held = await makeType(event, { reserved: 1 });
    const lapsed = await makeType(event);
    await makeOrder(event, { [lapsed.id]: 1 });
    await db.run(sql`UPDATE ${T.ticket_types} SET reserved = 0 WHERE id = ${lapsed.id}`);
    await deleteTicketType(token, event.id, unused.id);
    for (const type of [held, lapsed]) await expect(deleteTicketType(token, event.id, type.id)).rejects.toMatchObject({ status: 422 });
    expect(await countRows("ticket_types")).toBe(2);
  });
});
