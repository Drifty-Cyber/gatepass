"use client";

import { useEffect, useState } from "react";

type Counts = { admitted: number; sold: number };

const POLL_MS = 20_000;

type RealtimePass = { url: string; key: string; topic: string; event: string; token: string };

/**
 * Live sold and checked-in counts. Uses a private Supabase Realtime channel
 * when the server is set up for it (instant), and always polls as well, so the
 * numbers stay right if the socket drops or was never there.
 */
export function LiveStats({ eventId, initial, capacity }: { eventId: number; initial: Counts; capacity: number }) {
  const [counts, setCounts] = useState(initial);
  const [live, setLive] = useState(false);
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    let stopped = false;
    let disconnect: (() => void) | undefined;

    const apply = (next: Counts) =>
      setCounts((prev) => {
        if (next.admitted !== prev.admitted || next.sold !== prev.sold) {
          setFlash(true);
          setTimeout(() => setFlash(false), 600);
        }
        return { admitted: next.admitted, sold: next.sold };
      });

    const load = async (query = ""): Promise<(Counts & { realtime?: RealtimePass | null }) | null> => {
      const response = await fetch(`/dashboard/events/${eventId}/live${query}`, { cache: "no-store" }).catch(() => null);
      return response?.ok ? response.json() : null;
    };

    const poll = setInterval(async () => {
      const next = await load();
      if (next && !stopped) apply(next);
    }, POLL_MS);

    void (async () => {
      const pass = (await load("?token=1"))?.realtime;
      if (!pass || stopped) return;
      const { RealtimeClient } = await import("@supabase/realtime-js");
      if (stopped) return;

      // Passes last minutes. The client asks for the current one on every
      // heartbeat, so a new one is fetched shortly before the old one ends. If
      // the server refuses (signed out, role removed), the channel closes.
      let current = pass.token;
      const accessToken = async () => {
        if (expiresAt(current) - Date.now() < 90_000) current = (await load("?token=1"))?.realtime?.token ?? current;
        return current;
      };
      const client = new RealtimeClient(`${pass.url.replace(/^http/, "ws")}/realtime/v1`, { params: { apikey: pass.key }, accessToken });
      disconnect = () => void client.disconnect();
      await client.setAuth();
      if (stopped) return client.disconnect();
      client
        .channel(pass.topic, { config: { private: true } })
        .on("broadcast", { event: pass.event }, ({ payload }) => apply(payload as Counts))
        .subscribe((status) => {
          if (!stopped) setLive(status === "SUBSCRIBED");
        });
    })().catch(() => setLive(false));

    return () => {
      stopped = true;
      clearInterval(poll);
      disconnect?.();
    };
  }, [eventId]);

  const percent = capacity > 0 ? Math.round((counts.sold / capacity) * 100) : 0;
  const checkedIn = counts.sold > 0 ? Math.round((counts.admitted / counts.sold) * 100) : 0;

  return (
    <section aria-label="Live numbers" className="grid gap-3 sm:grid-cols-2">
      <Stat label="Tickets sold" value={`${counts.sold} / ${capacity}`} sub={`${percent}% of capacity`} flash={flash} />
      <Stat
        label="Checked in"
        value={String(counts.admitted)}
        sub={`${checkedIn}% of tickets sold`}
        flash={flash}
        badge={live ? "Live" : "Updates every 20s"}
        badgeLive={live}
      />
    </section>
  );
}

function expiresAt(jwt: string): number {
  try {
    return Number(JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp) * 1000;
  } catch {
    return 0;
  }
}

function Stat({ label, value, sub, flash, badge, badgeLive }: { label: string; value: string; sub: string; flash: boolean; badge?: string; badgeLive?: boolean }) {
  return (
    <div className={`flex flex-col gap-1 rounded-xl border p-4 transition-colors ${flash ? "border-emerald-400" : "border-neutral-200 dark:border-neutral-800"}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-neutral-500">{label}</span>
        {badge && (
          <span className="flex items-center gap-1.5 text-xs text-neutral-500">
            <span className={`h-2 w-2 rounded-full ${badgeLive ? "bg-emerald-500" : "bg-neutral-400"}`} aria-hidden="true" />
            {badge}
          </span>
        )}
      </div>
      <span className="text-3xl font-semibold tabular-nums" aria-live="polite">
        {value}
      </span>
      <span className="text-xs text-neutral-500">{sub}</span>
    </div>
  );
}
