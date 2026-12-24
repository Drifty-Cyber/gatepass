import { expect, it } from "vitest";
import { countRows, fresh, makeEvent, makeTickets } from "./support/factories";
import { verifyPayload } from "@/server/scanning/signer";

it("issues signed tickets end to end", async () => {
  const event = await makeEvent();
  const { tickets, order } = await makeTickets(event, 3);
  expect(await verifyPayload(tickets[0].payload)).toEqual({ ticketId: tickets[0].id, eventId: event.id });
  expect((await fresh<{ status: string }>("orders", order.id)).status).toBe("paid");
  expect(await countRows("jobs")).toBe(1);
});
