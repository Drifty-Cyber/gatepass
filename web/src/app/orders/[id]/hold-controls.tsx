"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

function remainingSeconds(expiresAt: string): number {
  return Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
}

export function HoldCountdown({ expiresAt }: { expiresAt: string }) {
  const router = useRouter();
  const [seconds, setSeconds] = useState<number | null>(null);

  useEffect(() => {
    const tick = () => {
      const left = remainingSeconds(expiresAt);
      setSeconds(left);
      if (left === 0) {
        clearInterval(timer);
        router.refresh();
      }
    };
    const timer = setInterval(tick, 1000);
    tick();
    return () => clearInterval(timer);
  }, [expiresAt, router]);

  if (seconds === null) {
    return <span className="tabular-nums">--:--</span>;
  }

  const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");
  return (
    <span className="tabular-nums" aria-live="off">
      {mm}:{ss}
    </span>
  );
}

export function PayButton({ label, action }: { label: string; action: () => Promise<{ error?: string } | undefined> }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            // On success the action redirects to Paystack and never returns.
            const result = await action();
            setError(result?.error ?? null);
          })
        }
        className="h-12 rounded-lg bg-neutral-900 px-6 font-medium text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
      >
        {pending ? "Opening Paystack..." : label}
      </button>
      {error && (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
    </div>
  );
}

export function CancelHoldButton({ action }: { action: () => Promise<{ error?: string }> }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const result = await action();
            setError(result.error ?? null);
          })
        }
        className="h-11 rounded-lg border border-neutral-300 px-5 text-sm font-medium disabled:opacity-50 dark:border-neutral-700"
      >
        {pending ? "Releasing..." : "Release these tickets"}
      </button>
      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
