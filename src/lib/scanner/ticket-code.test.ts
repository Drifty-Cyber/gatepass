import * as ed from "@noble/ed25519";
import { describe, expect, it } from "vitest";
import { checkTicketCode } from "./ticket-code";

/**
 * Signed by the PHP API's TicketSigner (sodium). If this verifies here, the
 * browser and the server agree on the format and the signature bytes.
 * Public data only: the private key never leaves the API.
 */
const FROM_PHP = {
  eventId: 1,
  key: { keyId: "pmzmal5wd6", publicKey: "MYRSOnL3NEcyv7gh+HfU16ijypyZm+ug0r7VKseIXaM=" },
  ticketId: "01a208d0-6d33-7aed-951f-dda2df2d65e6",
  payload: "GP1.AaII0G0zeu2VH92i3y1l5g.1.pmzmal5wd6.oSlHcEigFyRex5onP7A0oN1Y2iLjWBSNIT-yDhGSAFxjq03m7-4asURwouqQjbLsFhj2tON0b_vjVRM-4OOAAg",
};

describe("checkTicketCode", () => {
  it("accepts a ticket signed by the PHP API", async () => {
    await expect(checkTicketCode(FROM_PHP.payload, FROM_PHP.eventId, FROM_PHP.key)).resolves.toEqual({
      ok: true,
      ticketId: FROM_PHP.ticketId,
    });
  });

  it("rejects a changed ticket id, signature or key id", async () => {
    const parts = FROM_PHP.payload.split(".");
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);

    for (const index of [1, 4]) {
      const tampered = [...parts];
      tampered[index] = flip(tampered[index]);
      await expect(checkTicketCode(tampered.join("."), FROM_PHP.eventId, FROM_PHP.key)).resolves.toEqual({ ok: false, reason: "invalid" });
    }

    await expect(checkTicketCode(FROM_PHP.payload, FROM_PHP.eventId, { ...FROM_PHP.key, keyId: "otherkey00" })).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("calls a genuine code for another event the wrong event", async () => {
    await expect(checkTicketCode(FROM_PHP.payload, 2, FROM_PHP.key)).resolves.toEqual({ ok: false, reason: "wrong_event" });
  });

  it("rejects codes signed with a different key", async () => {
    const forgerKey = ed.utils.randomPrivateKey();
    const message = FROM_PHP.payload.split(".").slice(0, 4).join(".");
    const signature = await ed.signAsync(new TextEncoder().encode(message), forgerKey);
    const forged = `${message}.${Buffer.from(signature).toString("base64url")}`;

    await expect(checkTicketCode(forged, FROM_PHP.eventId, FROM_PHP.key)).resolves.toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects junk without throwing", async () => {
    for (const junk of ["", "hello", "GP1....", "x".repeat(10_000), `${FROM_PHP.payload}extra`]) {
      await expect(checkTicketCode(junk, FROM_PHP.eventId, FROM_PHP.key)).resolves.toMatchObject({ ok: false });
    }
  });
});
