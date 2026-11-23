import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getMyEvents, scannerStatus } from "@/lib/api";
import { readDeviceToken, readSession } from "@/lib/session";
import { forgetDevice, registerDevice } from "./actions";
import { RegisterDeviceForm } from "./register-device-form";
import { Scanner } from "./scanner";

export const instant = false;

export const metadata: Metadata = {
  title: "Scanner | Gatepass",
  robots: { index: false, follow: false },
};

type Status = { device: { name: string }; event: { title: string }; stats: { admitted: number; issued: number } };

export default async function ScanEventPage({ params }: PageProps<"/scan/[eventId]">) {
  const eventId = Number((await params).eventId);
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    notFound();
  }

  const deviceToken = await readDeviceToken(eventId);
  if (deviceToken) {
    const status = await scannerStatus(deviceToken).catch(() => ({ status: 503, body: null }));
    if (status.status === 200) {
      const data = status.body as Status;
      return (
        <Scanner
          eventId={eventId}
          eventTitle={data.event.title}
          deviceName={data.device.name}
          initialStats={data.stats}
          forget={forgetDevice.bind(null, eventId)}
        />
      );
    }
    if (status.status >= 500) {
      // The API is unreachable. Keep the gate working: the scanner fills in
      // the event from the copy stored on this phone.
      return (
        <Scanner eventId={eventId} eventTitle="" deviceName="" initialStats={null} forget={forgetDevice.bind(null, eventId)} />
      );
    }
    // Revoked or expired: fall through and offer to register again.
  }

  const session = await readSession();
  const events = session ? await getMyEvents(session) : null;
  if (!events) {
    redirect(`/login?next=/scan/${eventId}`);
  }

  const event = events.find((e) => e.id === eventId);
  if (!event) {
    notFound();
  }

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
