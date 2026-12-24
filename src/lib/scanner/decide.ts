import type { CodeCheck } from "./ticket-code";

export type LocalTicket = {
  id: string;
  typeId: number;
  status: "valid" | "used" | "void";
  usedAt: string | null;
  usedBy: string | null;
  holder: string;
};

export type OfflineDecision = {
  result: "admitted" | "already_used" | "invalid" | "wrong_event" | "void";
  /** Signed by the server but missing from this phone's list: issued after the last sync. */
  unknownTicket: boolean;
  ticket: LocalTicket | null;
  /** Whether the scan must be uploaded when the network returns. */
  queue: boolean;
};

/**
 * What a phone does with a scan when it cannot reach the server.
 *
 * - A bad or foreign signature is rejected outright (no network needed).
 * - A ticket this phone has seen used is "already used".
 * - A valid ticket, or a genuine one newer than the last sync, is admitted
 *   and queued. If another offline phone admitted the same ticket, the
 *   server reports it as a conflict when both have synced; no offline
 *   design can prevent that, only detect it (ADR 0005).
 */
export function decideOffline(check: CodeCheck, local: LocalTicket | undefined): OfflineDecision {
  if (!check.ok) {
    return { result: check.reason, unknownTicket: false, ticket: null, queue: false };
  }

  if (!local) {
    return { result: "admitted", unknownTicket: true, ticket: null, queue: true };
  }

  if (local.status === "void") {
    return { result: "void", unknownTicket: false, ticket: local, queue: false };
  }

  if (local.status === "used") {
    return { result: "already_used", unknownTicket: false, ticket: local, queue: true };
  }

  return { result: "admitted", unknownTicket: false, ticket: local, queue: true };
}
