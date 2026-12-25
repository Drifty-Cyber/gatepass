import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { RefusalNotice } from "@/components/error-notice";
import { formatEventDate } from "@/lib/format";
import { readSession } from "@/lib/session";
import { attempt } from "@/server/errors";
import { listEvents } from "@/server/events/events";
import { signOut } from "../login/actions";

export const instant = false;

export const metadata: Metadata = {
  title: "Scan tickets | Gatepass",
  robots: { index: false, follow: false },
};

export default async function ScanHome() {
  await connection(); // Once per request: see requireUser.
  const token = await readSession();
  const events = token ? await attempt(() => listEvents(token)) : null;

  if (!events || (!events.ok && events.error.status === 401)) redirect("/login?next=/scan");
  if (!events.ok) {
    return (
      <main className="mx-auto w-full max-w-xl flex-1 px-4 py-10">
        <RefusalNotice error={events.error} />
      </main>
    );
  }

  // The server refuses devices for finished events, so only the status is filtered here.
  const scannable = events.data.data.filter((e) => e.status === "published");

  return (
    <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-6 px-4 py-10">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Choose an event to scan</h1>
        <form action={signOut}>
          <button type="submit" className="text-sm underline underline-offset-4">
            Sign out
          </button>
        </form>
      </header>

      {scannable.length === 0 ? (
        <p className="text-neutral-600 dark:text-neutral-400">
          You are not on the staff for any upcoming events. Ask the organiser to invite you.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {scannable.map((event) => (
            <li key={event.id}>
              <Link
                href={`/scan/${event.id}`}
                className="flex flex-col gap-1 rounded-xl border border-neutral-200 px-4 py-4 hover:border-neutral-400 dark:border-neutral-800 dark:hover:border-neutral-600"
              >
                <span className="font-medium">{event.title}</span>
                <span className="text-sm text-neutral-500">
                  {formatEventDate(event.starts_at, event.timezone)} · {event.venue_name} · {event.my_role}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
