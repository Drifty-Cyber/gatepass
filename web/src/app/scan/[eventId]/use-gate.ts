"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { decideOffline } from "@/lib/scanner/decide";
import {
  applyManifest,
  countPending,
  countTickets,
  enqueueScan,
  type EventMeta,
  getMeta,
  getTicket,
  type ManifestResponse,
  markUsedLocally,
  pendingScans,
  removeFromQueue,
} from "@/lib/scanner/store";
import { whileVisible } from "@/lib/while-visible";
import { type CodeCheck, checkTicketCode } from "@/lib/scanner/ticket-code";

export type GateResult = {
  result: "admitted" | "already_used" | "invalid" | "wrong_event" | "void" | "event_cancelled" | "error";
  message?: string;
  ticket?: { type: string; holder: string } | null;
  used_at?: string | null;
  used_by?: string | null;
  offline?: boolean;
  unknownTicket?: boolean;
};

const ONLINE_TIMEOUT_MS = 2500;
const SYNC_EVERY_MS = 10_000;
const MANIFEST_EVERY_MS = 30_000;
/** After a failed request, skip the online attempt for this long so each scan is instant. */
const OFFLINE_FAST_PATH_MS = 15_000;

/**
 * Online first, offline when it must. Each scan is tried against the server
 * (the authority); if the server cannot be reached in time, the phone decides
 * from its own copy of the ticket list and queues the scan for upload. Once a
 * request has failed, scans go straight to the offline path for a while, and
 * the background sync brings the phone back online when the server answers.
 */
export function useGate(eventId: number, deviceName: string) {
  const [meta, setMeta] = useState<EventMeta | null>(null);
  const [ticketCount, setTicketCount] = useState(0);
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState<boolean | null>(null);
  const [conflicts, setConflicts] = useState(0);
  const [deviceRevoked, setDeviceRevoked] = useState(false);
  const metaRef = useRef<EventMeta | null>(null);
  const syncing = useRef(false);
  const lastFailureAt = useRef<number | null>(null);

  const markOnline = useCallback((isOnline: boolean) => {
    lastFailureAt.current = isOnline ? null : Date.now();
    setOnline(isOnline);
  }, []);

  const refreshCounts = useCallback(async () => {
    setPending(await countPending(eventId));
    setTicketCount(await countTickets(eventId));
  }, [eventId]);

  const refreshManifest = useCallback(async () => {
    const since = metaRef.current?.cursor;
    try {
      const response = await fetch(`/scan/${eventId}/manifest${since ? `?since=${encodeURIComponent(since)}` : ""}`, { cache: "no-store" });
      if (response.status === 401 || response.status === 403) {
        setDeviceRevoked(true);
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      const updated = await applyManifest(eventId, (await response.json()) as ManifestResponse);
      metaRef.current = updated;
      setMeta(updated);
      markOnline(true);
      await refreshCounts();
    } catch {
      markOnline(false);
    }
  }, [eventId, refreshCounts, markOnline]);

  const syncQueue = useCallback(async () => {
    if (syncing.current) return;
    syncing.current = true;
    try {
      const batch = await pendingScans(eventId);
      if (batch.length === 0) return;
      const response = await fetch(`/scan/${eventId}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scans: batch.map((s) => ({ client_scan_id: s.client_scan_id, payload: s.payload, scanned_at: s.scanned_at, offline_result: s.offline_result })),
        }),
      });
      if (response.status === 401 || response.status === 403) {
        setDeviceRevoked(true);
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      const { results } = (await response.json()) as { results: { client_scan_id: string; result: string }[] };
      await removeFromQueue(results.map((r) => r.client_scan_id));
      setConflicts((c) => c + results.filter((r) => r.result === "conflict").length);
      markOnline(true);
    } catch {
      markOnline(false);
    } finally {
      syncing.current = false;
      await refreshCounts();
    }
  }, [eventId, refreshCounts, markOnline]);

  // Load what the phone already has, then fetch updates and keep syncing.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const stored = await getMeta(eventId);
      if (cancelled) return;
      metaRef.current = stored ?? null;
      setMeta(stored ?? null);
      await refreshCounts();
      await refreshManifest();
      await syncQueue();
    })();

    const syncTimer = setInterval(() => void syncQueue(), SYNC_EVERY_MS);
    // Waiting scans are always sent, but a phone in a pocket needs no new list.
    const stopManifest = whileVisible((cameBack) => {
      if (cameBack) void refreshManifest();
      const timer = setInterval(() => void refreshManifest(), MANIFEST_EVERY_MS);
      return () => clearInterval(timer);
    });
    const onOnline = () => {
      void syncQueue();
      void refreshManifest();
    };
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      clearInterval(syncTimer);
      stopManifest();
      window.removeEventListener("online", onOnline);
    };
  }, [eventId, refreshCounts, refreshManifest, syncQueue]);

  /** Returns the server's answer, or null when the server could not be reached. */
  const tryOnline = useCallback(
    async (payload: string, check: CodeCheck | null): Promise<GateResult | null> => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ONLINE_TIMEOUT_MS);
        const response = await fetch(`/scan/${eventId}/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ payload }),
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));

        if (response.status === 401 || response.status === 403) {
          setDeviceRevoked(true);
          return { result: "error", message: "This device can no longer scan. Set it up again." };
        }
        if (response.ok) {
          const body = (await response.json()) as GateResult;
          markOnline(true);
          if (body.result === "admitted" && check?.ok) {
            await markUsedLocally(eventId, check.ticketId, deviceName, body.ticket?.holder ?? "");
          }
          return body;
        }
        if (response.status < 500) {
          return { result: "error", message: "Could not check this ticket. Try again." };
        }
        return null; // 5xx: the server cannot reach its database.
      } catch {
        return null; // Network down or too slow.
      }
    },
    [eventId, deviceName, markOnline],
  );

  const decideHere = useCallback(
    async (payload: string, currentMeta: EventMeta | null, check: CodeCheck | null): Promise<GateResult> => {
      if (!currentMeta || !check?.ok) {
        return { result: "error", message: "No connection, and this phone has not downloaded the ticket list yet." };
      }

      const local = await getTicket(eventId, check.ticketId);
      const decision = decideOffline(check, local);

      if (decision.result === "admitted") {
        await markUsedLocally(eventId, check.ticketId, deviceName);
      }
      if (decision.queue) {
        await enqueueScan({
          client_scan_id: crypto.randomUUID(),
          eventId,
          payload,
          scanned_at: new Date().toISOString(),
          offline_result: decision.result === "admitted" ? "admitted" : "already_used",
        });
        await refreshCounts();
      }

      return {
        result: decision.result,
        offline: true,
        unknownTicket: decision.unknownTicket,
        ticket: decision.ticket
          ? { type: currentMeta.ticketTypes[String(decision.ticket.typeId)] ?? "Ticket", holder: decision.ticket.holder }
          : null,
        used_at: decision.result === "already_used" ? decision.ticket?.usedAt : null,
        used_by: decision.result === "already_used" ? decision.ticket?.usedBy : null,
      };
    },
    [eventId, deviceName, refreshCounts],
  );

  const scan = useCallback(
    async (payload: string): Promise<GateResult> => {
      const currentMeta = metaRef.current;
      const check = currentMeta ? await checkTicketCode(payload, eventId, currentMeta) : null;

      // A forged or foreign code is rejected on the phone; no network needed.
      if (check && !check.ok) {
        return { result: check.reason };
      }

      const recentlyFailed = lastFailureAt.current !== null && Date.now() - lastFailureAt.current < OFFLINE_FAST_PATH_MS;
      if (!recentlyFailed) {
        const answer = await tryOnline(payload, check);
        if (answer) return answer;
        markOnline(false);
      }

      return decideHere(payload, currentMeta, check);
    },
    [eventId, markOnline, tryOnline, decideHere],
  );

  return { meta, ticketCount, pending, online, conflicts, deviceRevoked, scan, syncNow: syncQueue };
}
