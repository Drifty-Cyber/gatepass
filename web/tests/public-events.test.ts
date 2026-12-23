import { describe, expect, it, vi } from "vitest";
import { db } from "@/server/db/client";
import { listPublicEvents, publicEvent } from "@/server/events/public";
import { fresh, hours, makeEvent, makeType, makeUser } from "./support/factories";

describe("public events", () => {
  it("hides draft events", async () => {
    const event = await makeEvent({ status: "draft" });
    expect(await publicEvent(event.slug)).toBeNull();
    expect((await listPublicEvents()).data).toEqual([]);
  });

  it("shows a published event without internal numbers", async () => {
    const organiser = await makeUser({ name: "Ngozi" });
    const event = await makeEvent({ organiser_id: organiser.id });
    await makeType(event, { name: "Regular", capacity: 500, sold: 100 });
    const shown = (await publicEvent(event.slug))!;

    expect(shown).toMatchObject({ title: event.title, organiser_name: "Ngozi", status: "published", payments_available: true });
    expect(shown.ticket_types[0]).toMatchObject({ name: "Regular", sales_state: "on_sale", remaining: null, max_per_order: 10 });
    for (const hidden of ["id", "organiser_id", "published_at"]) expect(shown).not.toHaveProperty(hidden);
    for (const hidden of ["sold", "capacity", "reserved", "event_id"]) expect(shown.ticket_types[0]).not.toHaveProperty(hidden);
    expect(JSON.stringify(shown)).not.toContain(organiser.email);
  });

  it("shows the remaining count only when stock is low", async () => {
    const event = await makeEvent();
    await makeType(event, { capacity: 100, sold: 90, reserved: 3, sort_order: 1 });
    await makeType(event, { capacity: 20, sort_order: 2 });
    await makeType(event, { capacity: 21, sort_order: 3 });
    const types = (await publicEvent(event.slug))!.ticket_types;
    expect(types.map((t) => t.remaining)).toEqual([7, 20, null]);
    expect(types[0].max_per_order).toBe(7);
  });

  it("reports sold out, not started and ended states in sort order", async () => {
    const event = await makeEvent();
    await makeType(event, { sales_starts_at: hours(-72), sales_ends_at: hours(-24), sort_order: 3 });
    await makeType(event, { capacity: 10, sold: 10, sort_order: 1 });
    await makeType(event, { sales_starts_at: hours(24), sort_order: 2 });
    const types = (await publicEvent(event.slug))!.ticket_types;
    expect(types.map((t) => t.sales_state)).toEqual(["sold_out", "not_started", "ended"]);
  });

  it("shows cancelled events as cancelled", async () => {
    const event = await makeEvent({ status: "cancelled" });
    await makeType(event);
    const shown = (await publicEvent(event.slug))!;
    expect(shown.status).toBe("cancelled");
    expect(shown.ticket_types[0]).toMatchObject({ sales_state: "cancelled", remaining: null });
    expect((await fresh("events", event.id)).status).toBe("cancelled");
  });

  it("lists only published upcoming events, soonest first", async () => {
    const later = await makeEvent({ starts_at: hours(200), ends_at: hours(201) });
    const sooner = await makeEvent({ starts_at: hours(1), ends_at: hours(2) });
    await makeEvent({ starts_at: hours(-48), ends_at: hours(-24) });
    await makeEvent({ status: "cancelled" });
    await makeEvent({ status: "draft" });
    const list = await listPublicEvents();
    expect(list.data.map((e) => e.slug)).toEqual([sooner.slug, later.slug]);
    expect(list).toMatchObject({ current_page: 1, last_page: 1, total: 2 });
    expect(list.data[0]).not.toHaveProperty("id");
  });

  it("pages 20 at a time and treats a nonsense page as the first", async () => {
    const organiser = await makeUser();
    for (let i = 0; i < 21; i++) await makeEvent({ organiser_id: organiser.id });
    expect((await listPublicEvents(1)).data).toHaveLength(20);
    expect(await listPublicEvents(2)).toMatchObject({ current_page: 2, last_page: 2, total: 21 });
    expect((await listPublicEvents(2)).data).toHaveLength(1);
    for (const page of [0, -1, 1.5, NaN, Infinity, "2; DROP" as unknown as number]) {
      expect((await listPublicEvents(page)).current_page).toBe(1);
    }
    expect((await listPublicEvents(999_999)).data).toEqual([]);
  });

  it("rejects malformed slugs before touching the database", async () => {
    const row = vi.spyOn(db, "row");
    for (const slug of ["a".repeat(81), "DROP TABLE", "../x", "", "UPPER", null as unknown as string]) {
      expect(await publicEvent(slug)).toBeNull();
    }
    expect(row).not.toHaveBeenCalled();
    row.mockRestore();
  });
});
