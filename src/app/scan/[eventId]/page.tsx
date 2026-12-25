import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { RefusalNotice } from "@/components/error-notice";
import { readDeviceToken, readSession } from "@/lib/session";
import { attempt } from "@/server/errors";
import { getEvent } from "@/server/events/events";
import { scannerMe } from "@/server/scanning/devices";
import { forgetDevice, registerDevice } from "./actions";
import { RegisterDeviceForm } from "./register-device-form";
import { Scanner } from "./scanner";

export const instant = false;

export const metadata: Metadata = {
  title: "Scanner | Gatepass",
  robots: { index: false, follow: false },
};

export default async function ScanEventPage({ params }: PageProps<"/scan/[eventId]">) {
  await connection(); // Once per request: see requireUser.
  const eventId = Number((await params).eventId);
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    notFound();
  }

  const deviceToken = await readDeviceToken(eventId);
  if (deviceToken) {
    const status = await attempt(() => scannerMe(deviceToken)).catch(() => null);
    if (status?.ok) {
      const { event, device, stats } = status.data;
      return (
        <Scanner eventId={eventId} eventTitle={event.title} deviceName={device.name} initialStats={stats} forget={forgetDevice.bind(null, eventId)} />
      );
    }
    if (!status || (status.error.status !== 401 && status.error.status !== 403)) {
      // The database is unreachable or busy. Keep the gate working: the
      // scanner fills in the event from the copy stored on this phone.
      return <Scanner eventId={eventId} eventTitle="" deviceName="" initialStats={null} forget={forgetDevice.bind(null, eventId)} />;
    }
    // Revoked or expired: fall through and offer to register again.
  }

  const session = await readSession();
  const result = session ? await attempt(() => getEvent(session, eventId)) : null;
  if (!result || (!result.ok && result.error.status === 401)) redirect(`/login?next=/scan/${eventId}`);
  if (!result.ok) {
    if (result.error.status === 404) notFound();
    return (
      <main className="mx-auto w-full max-w-xl flex-1 px-4 py-10">
        <RefusalNotice error={result.error} />
      </main>
    );
  }
  const event = result.data;

  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-4 py-16">
      <div className="flex flex-col gap-1">
        <p className="text-sm text-neutral-500">
          <Link href="/scan" className="underline underline-offset-4">
            All events
          </Link>
        </p>
        <h1 className="text-2xl font-semibold tracking-tight">Set up this phone for {event.title}</h1>
        <p className="text-sm text-neutral-500">
          The phone gets its own key that can only scan this event and stops working after it ends.
        </p>
      </div>
      <RegisterDeviceForm action={registerDevice.bind(null, eventId)} />
    </main>
  );
}
