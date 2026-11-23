"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { type AcceptResult, accept } from "./actions";

const STORAGE_KEY = "gp_pending_invitation";

/**
 * The token arrives in the URL fragment. If the person must sign in first,
 * it waits in sessionStorage (this tab only) and is removed once used.
 */
export function AcceptInvitation() {
  const tokenRef = useRef<string | null>(null);
  const [state, setState] = useState<AcceptResult | { status: "working" }>({ status: "working" });

  useEffect(() => {
    if (tokenRef.current === null) {
      const fromHash = new URLSearchParams(window.location.hash.slice(1)).get("t");
      if (fromHash) {
        window.history.replaceState(null, "", window.location.pathname);
        try {
          sessionStorage.setItem(STORAGE_KEY, fromHash);
        } catch {}
      }
      let stored: string | null = null;
      try {
        stored = sessionStorage.getItem(STORAGE_KEY);
      } catch {}
      tokenRef.current = fromHash ?? stored ?? "";
    }

    let cancelled = false;
    accept(tokenRef.current)
      .then((result) => {
        if (cancelled) return;
        if (result.status !== "signed_out") {
          try {
            sessionStorage.removeItem(STORAGE_KEY);
          } catch {}
        }
        setState(result);
      })
      .catch(() => !cancelled && setState({ status: "error", message: "Something went wrong. Try the link again." }));

    return () => {
      cancelled = true;
    };
  }, []);

  if (state.status === "working") {
    return <p className="text-neutral-600 dark:text-neutral-400">Checking your invitation...</p>;
  }

  if (state.status === "signed_out") {
    return (
      <>
        <h1 className="text-2xl font-semibold tracking-tight">Sign in to accept</h1>
        <p className="text-neutral-600 dark:text-neutral-400">Sign in with the email address the invitation was sent to.</p>
        <Link
          href="/login?next=/invitations/accept"
          className="flex h-12 items-center justify-center rounded-lg bg-neutral-900 font-medium text-white dark:bg-white dark:text-neutral-900"
        >
          Sign in
        </Link>
      </>
    );
  }

  if (state.status === "error") {
    return (
      <>
        <h1 className="text-2xl font-semibold tracking-tight">This invitation did not work</h1>
        <p className="text-neutral-600 dark:text-neutral-400">{state.message}</p>
      </>
    );
  }

  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">You are on the team</h1>
      <p className="text-neutral-600 dark:text-neutral-400">
        You joined {state.eventTitle} as a {state.role}.
      </p>
      <Link
        href="/scan"
        className="flex h-12 items-center justify-center rounded-lg bg-neutral-900 font-medium text-white dark:bg-white dark:text-neutral-900"
      >
        Open the scanner
      </Link>
    </>
  );
}
