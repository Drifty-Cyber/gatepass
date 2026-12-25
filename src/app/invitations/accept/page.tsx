import type { Metadata } from "next";
import { Suspense } from "react";
import { AcceptInvitation } from "./accept-invitation";

export const metadata: Metadata = {
  title: "Accept invitation | Gatepass",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function AcceptInvitationPage() {
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-4 px-4 py-16">
      <Suspense fallback={<p>Checking your invitation...</p>}>
        <AcceptInvitation />
      </Suspense>
    </main>
  );
}
