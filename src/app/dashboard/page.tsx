import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { RefusalNotice } from "@/components/error-notice";
import { formatEventDate } from "@/lib/format";
import { readSession } from "@/lib/session";
import type { DashboardEvent } from "@/lib/types";
import { attempt } from "@/server/errors";
import { listEvents } from "@/server/events/events";

export const instant = false;

export const metadata: Metadata = {
  title: "Dashboard | Gatepass",
  robots: { index: false, follow: false },
};

const STATUS_STYLES: Record<DashboardEvent["status"], string> = {
  draft: "bg-neutral-200 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-200",
  published: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  cancelled: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
};

export default async function DashboardPage() {
  await connection(); // Once per request: see requireUser.
  const token = await readSession();
  if (!token) redirect("/login?next=/dashboard");

  const result = await attempt(() => listEvents(token));
  if (!result.ok) {
    if (result.error.status === 401) redirect("/login?next=/dashboard");
    return <RefusalNotice error={result.error} />;
  }

  const events = result.data.data.filter((e) => e.my_role === "owner" || e.my_role === "manager");

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Your events</h1>
        <Link href="/dashboard/events/new" className="flex h-10 items-center rounded-lg bg-neutral-900 px-4 text-sm font-medium text-white dark:bg-white dark:text-neutral-900">
          New event
        </Link>
      </div>

      {events.length === 0 ? (
        <p className="text-neutral-600 dark:text-neutral-400">No events yet. Create your first one to start selling tickets.</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {events.map((event) => (
            <li key={event.id}>
              <Link
                href={`/dashboard/events/${event.id}`}
                className="flex h-full flex-col gap-2 rounded-xl border border-neutral-200 p-4 hover:border-neutral-400 dark:border-neutral-800 dark:hover:border-neutral-600"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="font-medium">{event.title}</span>
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[event.status]}`}>{event.status}</span>
                </div>
                <span className="text-sm text-neutral-500">
                  {formatEventDate(event.starts_at, event.timezone)} · {event.venue_name}
                </span>
                <span className="text-xs text-neutral-500">You are {event.my_role}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
