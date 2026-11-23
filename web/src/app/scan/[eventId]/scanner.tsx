"use client";

import jsQR from "jsqr";
import { useCallback, useEffect, useRef, useState } from "react";

type Result = {
  result: "admitted" | "already_used" | "invalid" | "wrong_event" | "void" | "event_cancelled" | "error";
  message: string;
  ticket?: { type: string; holder: string } | null;
  used_at?: string | null;
  used_by?: string | null;
};

type Props = {
  eventId: number;
  eventTitle: string;
  deviceName: string;
  initialStats: { admitted: number; issued: number };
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
  const [result, setResult] = useState<Result | null>(null);
  const [stats, setStats] = useState(initialStats);
  const [manual, setManual] = useState("");

  const submit = useCallback(
    async (payload: string) => {
      const now = Date.now();
      if (busy.current) return;
      if (lastCode.current && lastCode.current.code === payload && now - lastCode.current.at < SAME_CODE_COOLDOWN_MS) return;
      lastCode.current = { code: payload, at: now };
      busy.current = true;

      try {
        const response = await fetch(`/scan/${eventId}/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ payload }),
        });
        const body = (await response.json().catch(() => ({}))) as Result & { code?: string };

        if (response.status === 401 || response.status === 403) {
          setResult({ result: "error", message: body.message ?? "This device can no longer scan. Set it up again." });
        } else if (!response.ok) {
          setResult({ result: "error", message: "Could not check this ticket. Try again." });
        } else {
          setResult(body);
          if (body.result === "admitted") setStats((s) => ({ ...s, admitted: s.admitted + 1 }));
          navigator.vibrate?.(body.result === "admitted" ? 80 : [200, 100, 200]);
        }
      } catch {
        setResult({ result: "error", message: "No connection. Offline scanning arrives in the next milestone." });
      } finally {
        busy.current = false;
      }
    },
    [eventId],
  );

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

  // Keep the counter honest while other gates scan too.
  useEffect(() => {
    const t = setInterval(async () => {
      const response = await fetch(`/scan/${eventId}/check`).catch(() => null);
      if (response?.ok) {
        const body = (await response.json()) as { stats: { admitted: number; issued: number } };
        setStats(body.stats);
      }
    }, 15000);
    return () => clearInterval(t);
  }, [eventId]);

  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col gap-4 px-4 py-6">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold leading-tight">{eventTitle}</h1>
          <p className="text-sm text-neutral-500">{deviceName}</p>
        </div>
        <p className="text-right text-sm tabular-nums" aria-label="Admitted so far">
          <span className="text-2xl font-semibold">{stats.admitted}</span>
          <span className="text-neutral-500"> / {stats.issued}</span>
        </p>
      </header>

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

      <form action={forget}>
        <button type="submit" className="text-sm text-neutral-500 underline underline-offset-4">
          Stop scanning on this device
        </button>
      </form>
    </main>
  );
}

function ResultPanel({ result }: { result: Result }) {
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
      {!good && result.result !== "already_used" && <p className="text-sm opacity-90">{result.message}</p>}
    </div>
  );
}
