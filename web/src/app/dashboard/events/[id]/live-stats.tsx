"use client";

import { useEffect, useState } from "react";

type Counts = { admitted: number; sold: number };

const POLL_MS = 20_000;

/**
 * Live sold and checked-in counts. Uses the Reverb websocket when configured
 * (instant), and always polls as a fallback, so the numbers stay right even
 * if the socket drops.
 */
export function LiveStats({ eventId, initial, capacity }: { eventId: number; initial: Counts; capacity: number }) {
  const [counts, setCounts] = useState(initial);
  const [live, setLive] = useState(false);
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    const apply = (next: Counts) =>
      setCounts((prev) => {
        if (next.admitted !== prev.admitted || next.sold !== prev.sold) {
          setFlash(true);
          setTimeout(() => setFlash(false), 600);
        }
        return next;
      });

    const poll = setInterval(async () => {
      const response = await fetch(`/dashboard/events/${eventId}/live`, { cache: "no-store" }).catch(() => null);
      if (response?.ok) apply((await response.json()) as Counts);
    }, POLL_MS);

    let disconnect: (() => void) | undefined;
    const key = process.env.NEXT_PUBLIC_REVERB_APP_KEY;
    const wsHost = process.env.NEXT_PUBLIC_REVERB_HOST;

    // Without a configured websocket the counter still updates by polling.
    if (key && wsHost) {
      void (async () => {
        const [{ default: Echo }, { default: Pusher }] = await Promise.all([import("laravel-echo"), import("pusher-js")]);
        const scheme = process.env.NEXT_PUBLIC_REVERB_SCHEME === "https" ? "https" : "http";
        const port = Number(process.env.NEXT_PUBLIC_REVERB_PORT || (scheme === "https" ? 443 : 80));
        const echo = new Echo<"reverb">({
          broadcaster: "reverb",
          key,
          wsHost,
          wsPort: port,
          wssPort: port,
          forceTLS: scheme === "https",
          enabledTransports: ["ws", "wss"],
          Pusher,
          authorizer: (channel: { name: string }) => ({
            authorize: (socketId: string, callback: (error: Error | null, data: { auth: string } | null) => void) => {
              fetch("/dashboard/broadcasting/auth", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ socket_id: socketId, channel_name: channel.name }),
              })
                .then(async (r) => (r.ok ? callback(null, await r.json()) : callback(new Error(`auth ${r.status}`), null)))
                .catch((e: Error) => callback(e, null));
            },
          }),
        } as ConstructorParameters<typeof Echo<"reverb">>[0]);

        echo.private(`events.${eventId}.live`).listen(".stats.changed", (e: Counts) => apply({ admitted: e.admitted, sold: e.sold }));

        const connection = (echo.connector as unknown as { pusher: InstanceType<typeof Pusher> }).pusher.connection;
        connection.bind("connected", () => setLive(true));
        connection.bind("unavailable", () => setLive(false));
        connection.bind("disconnected", () => setLive(false));

        disconnect = () => echo.disconnect();
      })();
    }

    return () => {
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
