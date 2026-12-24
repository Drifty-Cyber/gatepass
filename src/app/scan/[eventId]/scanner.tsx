"use client";

import jsQR from "jsqr";
import { useCallback, useEffect, useRef, useState } from "react";
import { forgetEvent } from "@/lib/scanner/store";
import { type GateResult, useGate } from "./use-gate";

type Props = {
  eventId: number;
  eventTitle: string;
  deviceName: string;
  /** Null when the page was rendered without reaching the database. */
  initialStats: { admitted: number; issued: number } | null;
  forget: () => Promise<void>;
};

/** Ignore the same code for this long, so one ticket held in view is not re-sent every frame. */
const SAME_CODE_COOLDOWN_MS = 4000;
const RESULT_VISIBLE_MS = 2500;

export function Scanner({ eventId, eventTitle, deviceName, initialStats, forget }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const lastCode = useRef<{ code: string; at: number } | null>(null);
  const busy = useRef(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [result, setResult] = useState<GateResult | null>(null);
  const [admittedHere, setAdmittedHere] = useState(0);
  const [manual, setManual] = useState("");
  const gate = useGate(eventId, deviceName || "This device");
  const { scan } = gate;

  const submit = useCallback(async (payload: string) => {
    const now = Date.now();
    if (busy.current) return;
    if (lastCode.current && lastCode.current.code === payload && now - lastCode.current.at < SAME_CODE_COOLDOWN_MS) return;
    lastCode.current = { code: payload, at: now };
    busy.current = true;
    try {
      const outcome = await scan(payload);
      setResult(outcome);
      if (outcome.result === "admitted") setAdmittedHere((n) => n + 1);
      navigator.vibrate?.(outcome.result === "admitted" ? 80 : [200, 100, 200]);
    } finally {
      busy.current = false;
    }
  }, [scan]);

  // Camera loop: read a frame every 150 ms and look for a QR code.
  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let stopped = false;

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError("This browser cannot use the camera. Type the code below instead.");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
      } catch {
        setCameraError("Camera blocked or unavailable. Allow camera access, or type the code below.");
        return;
      }
      if (stopped || !videoRef.current) return;
      videoRef.current.srcObject = stream;
      await videoRef.current.play().catch(() => undefined);

      timer = setInterval(() => {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas || video.readyState < 2) return;
        const width = video.videoWidth;
        const height = video.videoHeight;
        if (!width || !height) return;
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, width, height);
        const code = jsQR(ctx.getImageData(0, 0, width, height).data, width, height, { inversionAttempts: "dontInvert" });
        if (code?.data) void submit(code.data);
      }, 150);
    }

    void start();
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [submit]);

  useEffect(() => {
    if (!result) return;
    const t = setTimeout(() => setResult(null), RESULT_VISIBLE_MS);
    return () => clearTimeout(t);
  }, [result]);

  // Cache the scanner page and its scripts so it opens with no signal.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register("/sw.js", { scope: "/scan/" })
      .then(async () => {
        const registration = await navigator.serviceWorker.ready;
        const urls = [
          window.location.pathname,
          ...performance
            .getEntriesByType("resource")
            .map((entry) => entry.name)
            .filter((url) => url.startsWith(`${window.location.origin}/_next/static/`)),
        ];
        registration.active?.postMessage({ type: "cache-urls", urls });
      })
      .catch(() => undefined);
  }, []);

  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col gap-4 px-4 py-6">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold leading-tight">{eventTitle || gate.meta?.eventTitle || "Scanner"}</h1>
          <p className="text-sm text-neutral-500">{deviceName || "This device"}</p>
        </div>
        <p className="text-right text-sm tabular-nums" aria-label="Admitted on this device">
          <span className="text-2xl font-semibold">{admittedHere}</span>
          <span className="block text-xs text-neutral-500">
            admitted here{initialStats ? ` · ${initialStats.issued} issued` : ""}
          </span>
        </p>
      </header>

      <StatusBar online={gate.online} pending={gate.pending} ticketCount={gate.ticketCount} syncedAt={gate.meta?.syncedAt ?? null} />

      {gate.conflicts > 0 && (
        <p role="alert" className="rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          {gate.conflicts} ticket{gate.conflicts > 1 ? "s were" : " was"} also admitted by another gate while this phone was offline. The organiser
          can see the details.
        </p>
      )}
      {gate.deviceRevoked && (
        <p role="alert" className="rounded-lg border border-red-400 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100">
          This device has been signed out or removed from the event. Set it up again to keep scanning.
        </p>
      )}

      <div className="relative aspect-square overflow-hidden rounded-2xl bg-neutral-900">
        <video ref={videoRef} muted playsInline className="h-full w-full object-cover" aria-label="Camera view" />
        <canvas ref={canvasRef} className="hidden" />
        {cameraError && <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-neutral-200">{cameraError}</p>}
        {result && <ResultPanel result={result} />}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (manual.trim()) {
            lastCode.current = null;
            void submit(manual.trim());
            setManual("");
          }
        }}
        className="flex gap-2"
      >
        <label htmlFor="manual-code" className="sr-only">
          Ticket code
        </label>
        <input
          id="manual-code"
          value={manual}
          onChange={(e) => setManual(e.target.value)}
          placeholder="Or paste a ticket code"
          maxLength={500}
          className="h-11 min-w-0 flex-1 rounded-lg border border-neutral-300 bg-transparent px-3 font-mono text-xs dark:border-neutral-700"
        />
        <button type="submit" className="h-11 rounded-lg border border-neutral-300 px-4 text-sm font-medium dark:border-neutral-700">
          Check
        </button>
      </form>

      <button
        type="button"
        onClick={async () => {
          if (gate.pending > 0 && !window.confirm(`${gate.pending} scans have not uploaded yet and will be lost. Stop anyway?`)) return;
          await forgetEvent(eventId);
          await forget();
        }}
        className="self-start text-sm text-neutral-500 underline underline-offset-4"
      >
        Stop scanning on this device
      </button>
    </main>
  );
}

function StatusBar({ online, pending, ticketCount, syncedAt }: { online: boolean | null; pending: number; ticketCount: number; syncedAt: string | null }) {
  const label = online === null ? "Connecting..." : online ? "Online" : "Offline";
  const dot = online === null ? "bg-neutral-400" : online ? "bg-emerald-500" : "bg-amber-500";

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-neutral-200 px-3 py-2 text-xs dark:border-neutral-800" aria-live="polite">
      <span className="flex items-center gap-1.5 font-medium">
        <span className={`h-2 w-2 rounded-full ${dot}`} aria-hidden="true" />
        {label}
      </span>
      <span>{pending === 0 ? "All scans uploaded" : `${pending} waiting to upload`}</span>
      <span className="text-neutral-500">
        {ticketCount > 0 ? `${ticketCount} tickets ready offline` : "Ticket list not downloaded yet"}
        {syncedAt ? ` · updated ${new Date(syncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
      </span>
    </div>
  );
}

function ResultPanel({ result }: { result: GateResult }) {
  const good = result.result === "admitted";
  const title =
    {
      admitted: "Admit",
      already_used: "Already used",
      invalid: "Not valid",
      wrong_event: "Wrong event",
      void: "Cancelled ticket",
      event_cancelled: "Event cancelled",
      error: "Problem",
    }[result.result] ?? "Problem";

  const detail =
    result.result === "invalid"
      ? "Not a Gatepass ticket, or it has been tampered with."
      : result.result === "wrong_event"
        ? "This ticket is for a different event."
        : result.message;

  return (
    <div
      role="status"
      aria-live="assertive"
      className={`absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center text-white ${good ? "bg-emerald-600/95" : "bg-red-700/95"}`}
    >
      <p className="text-4xl font-bold">{title}</p>
      {result.ticket && (
        <p className="text-lg">
          {result.ticket.type} · {result.ticket.holder}
        </p>
      )}
      {result.result === "already_used" && result.used_at && (
        <p className="text-base">
          at {new Date(result.used_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          {result.used_by ? ` by ${result.used_by}` : ""}
        </p>
      )}
      {good && result.unknownTicket && <p className="text-sm opacity-90">Genuine ticket bought after the last download.</p>}
      {result.offline && <p className="rounded-full bg-black/25 px-3 py-0.5 text-xs uppercase tracking-wide">Offline · will upload later</p>}
      {!good && result.result !== "already_used" && detail && <p className="text-sm opacity-90">{detail}</p>}
    </div>
  );
}
