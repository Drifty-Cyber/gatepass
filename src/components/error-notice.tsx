"use client";

import { useRouter } from "next/navigation";
import type { ApiError } from "@/lib/types";

/** For something that failed but may work soon. `retry` defaults to loading the page's data again. */
export function ErrorNotice({ title, message, retry }: { title: string; message: string; retry?: () => void }) {
  const router = useRouter();
  return (
    <div role="alert" className="flex flex-col items-start gap-4">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      <p className="text-neutral-600 dark:text-neutral-400">{message}</p>
      <button
        type="button"
        onClick={() => (retry ? retry() : router.refresh())}
        className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-medium text-white dark:bg-white dark:text-neutral-900"
      >
        Try again
      </button>
    </div>
  );
}

/** A refusal other than "sign in": the person is still signed in, so say what is wrong instead. */
export function RefusalNotice({ error }: { error: Pick<ApiError, "status" | "message" | "details"> }) {
  if (error.status !== 429) return <ErrorNotice title="This page could not be loaded" message={error.message} />;
  const seconds = Number(error.details?.retry_after);
  const wait = seconds > 0 ? `${seconds} second${seconds === 1 ? "" : "s"}` : "a minute";
  return <ErrorNotice title="Too many requests" message={`You have opened a lot of pages in a short time. Wait ${wait}, then try again.`} />;
}

/** The body of every error.tsx. Details stay in the server log. */
export function UnexpectedError({ retry }: { retry: () => void }) {
  return <ErrorNotice title="Something went wrong" message="This is a problem on our side. Please try again in a moment." retry={retry} />;
}
