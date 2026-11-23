import type { Metadata } from "next";
import { Suspense } from "react";
import { ClaimFromEmail } from "./claim-from-email";

export const metadata: Metadata = {
  title: "Opening your tickets | Gatepass",
  robots: { index: false, follow: false },
  // The token is in the URL fragment; never leak this page's URL onwards.
  referrer: "no-referrer",
};

/**
 * Static shell: the order id comes from the URL and the token from the
 * fragment, both read in the browser.
 */
export default function ClaimPage() {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-4 px-4 py-16">
      <Suspense fallback={<p className="text-neutral-600 dark:text-neutral-400">Opening your tickets...</p>}>
        <ClaimFromEmail />
      </Suspense>
    </main>
  );
}
