"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { claimOrder } from "../actions";

/**
 * Reads the order token from the URL fragment (#t=...), which the browser
 * never sends to any server, swaps it for an httpOnly cookie, then removes
 * it from the address bar and history.
 */
export function ClaimFromEmail() {
  const { id: orderId } = useParams<{ id: string }>();
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  // Read once: React may run the effect twice (Strict Mode), and the first
  // run has already wiped the fragment.
  const tokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (tokenRef.current === null) {
      tokenRef.current = new URLSearchParams(window.location.hash.slice(1)).get("t") ?? "";
      window.history.replaceState(null, "", window.location.pathname);
    }
    const token = tokenRef.current;

    let cancelled = false;
    claimOrder(orderId, token)
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          router.replace(`/orders/${orderId}`);
        } else {
          setFailed(true);
        }
      })
      .catch(() => !cancelled && setFailed(true));

    return () => {
      cancelled = true;
    };
  }, [orderId, router]);

  if (!failed) {
    return <p className="text-neutral-600 dark:text-neutral-400">Opening your tickets...</p>;
  }

  return (
    <>
      <h1 className="text-3xl font-semibold tracking-tight">This link did not work</h1>
      <p className="text-neutral-600 dark:text-neutral-400">
        Open the most recent tickets email and use its button. If it still fails, contact the organiser with your order
        reference.
      </p>
      <Link href="/" className="text-sm font-medium underline underline-offset-4">
        Back to Gatepass
      </Link>
    </>
  );
}
