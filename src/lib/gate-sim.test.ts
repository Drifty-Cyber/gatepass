import { describe, expect, it } from "vitest";
import { initialSim, SAMPLE_TICKETS, sampleCode, type SimAction, simulate } from "./gate-sim";
import { checkTicketCode } from "./scanner/ticket-code";

const play = (...actions: SimAction[]) => actions.reduce(simulate, initialSim);
const scan = (id: string): SimAction => ({ type: "scan", id });
const signal: SimAction = { type: "toggleSignal" };

describe("landing page gate simulation", () => {
  it("admits a ticket once and refuses the second scan", () => {
    expect(play(scan("ada")).result).toMatchObject({ kind: "admitted", offline: false });
    const again = play(scan("ada"), scan("ada"));
    expect(again.result).toMatchObject({ kind: "already_used" });
    expect(again.usedOnServer).toEqual(["ada"]);
  });

  it("admits offline, tells the server only after the signal returns", () => {
    const offline = play(scan("ada"), signal, scan("tunde"));
    expect(offline.result).toMatchObject({ kind: "admitted", offline: true });
    expect(offline.usedOnServer).toEqual(["ada"]);
    expect(offline.queue).toEqual(["tunde"]);

    const synced = simulate(offline, signal);
    expect(synced.usedOnServer).toEqual(["ada", "tunde"]);
    expect(synced.queue).toEqual([]);
    expect(synced.result).toEqual({ kind: "online", uploaded: 1 });
  });

  it("uploads repeat scans without counting a guest twice", () => {
    const synced = play(signal, scan("ada"), scan("ada"), signal);
    expect(synced.result).toEqual({ kind: "online", uploaded: 2 });
    expect(synced.usedOnServer).toEqual(["ada"]);
  });

  it("refuses an edited code with and without a signal", () => {
    expect(play(scan("copy")).result).toMatchObject({ kind: "invalid" });
    const offline = play(signal, scan("copy"));
    expect(offline.result).toMatchObject({ kind: "invalid" });
    expect(offline.queue).toEqual([]);
  });

  it("finishes every step on the suggested path, and starts again on reset", () => {
    const end = play(scan("ada"), scan("ada"), signal, scan("tunde"), signal);
    expect(Object.values(end.done).every(Boolean)).toBe(true);
    expect(simulate(end, { type: "reset" })).toEqual({ ...initialSim, turn: end.turn + 1 });
  });

  it("uses sample codes that the real scanner refuses", async () => {
    for (const { id } of [...SAMPLE_TICKETS, { id: "hero" }]) {
      const check = await checkTicketCode(sampleCode(id), 1, { keyId: "aaaaaaaaaa", publicKey: "" });
      expect(check).toEqual({ ok: false, reason: "invalid" });
    }
  });
});
