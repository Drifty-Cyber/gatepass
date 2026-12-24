import { describe, expect, it } from "vitest";
import { decideOffline, type LocalTicket } from "./decide";

const ticket = (status: LocalTicket["status"]): LocalTicket => ({
  id: "t1",
  typeId: 1,
  status,
  usedAt: status === "used" ? "2026-12-14T19:42:00Z" : null,
  usedBy: status === "used" ? "Gate A" : null,
  holder: "Chidi G.",
});

describe("decideOffline", () => {
  it("admits a valid ticket and queues it", () => {
    expect(decideOffline({ ok: true, ticketId: "t1" }, ticket("valid"))).toMatchObject({ result: "admitted", queue: true, unknownTicket: false });
  });

  it("turns away a ticket this phone has seen used, and still reports it", () => {
    expect(decideOffline({ ok: true, ticketId: "t1" }, ticket("used"))).toMatchObject({ result: "already_used", queue: true });
  });

  it("admits a genuine ticket bought after the last download, flagged", () => {
    expect(decideOffline({ ok: true, ticketId: "new" }, undefined)).toMatchObject({ result: "admitted", unknownTicket: true, queue: true });
  });

  it("refuses void tickets without queueing", () => {
    expect(decideOffline({ ok: true, ticketId: "t1" }, ticket("void"))).toMatchObject({ result: "void", queue: false });
  });

  it("rejects bad signatures and other events without queueing", () => {
    expect(decideOffline({ ok: false, reason: "invalid" }, undefined)).toMatchObject({ result: "invalid", queue: false });
    expect(decideOffline({ ok: false, reason: "wrong_event" }, undefined)).toMatchObject({ result: "wrong_event", queue: false });
  });
});
