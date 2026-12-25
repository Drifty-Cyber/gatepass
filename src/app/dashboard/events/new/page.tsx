import type { Metadata } from "next";
import Link from "next/link";
import { CreateEventForm } from "./create-event-form";

export const metadata: Metadata = {
  title: "New event | Gatepass",
  robots: { index: false, follow: false },
};

export default function NewEventPage() {
  return (
    <>
      <div className="flex flex-col gap-1">
        <Link href="/dashboard" className="text-sm text-neutral-500 underline-offset-4 hover:underline">
          Your events
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">New event</h1>
      </div>
      <CreateEventForm />
    </>
  );
}
