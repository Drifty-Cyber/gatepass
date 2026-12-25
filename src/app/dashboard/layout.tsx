import Link from "next/link";
import { Suspense } from "react";
import { signOut } from "../login/actions";
import { VerifiedNotice } from "./verified-notice";

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-1 flex-col">
      <header className="border-b border-neutral-200 dark:border-neutral-800">
        <nav className="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-4 py-3">
          <Link href="/dashboard" className="font-semibold tracking-tight">
            Gatepass
          </Link>
          <div className="flex items-center gap-4 text-sm">
            <Link href="/scan" className="underline-offset-4 hover:underline">
              Scanner
            </Link>
            <form action={signOut}>
              <button type="submit" className="underline-offset-4 hover:underline">
                Sign out
              </button>
            </form>
          </div>
        </nav>
      </header>
      <Suspense fallback={null}>
        <VerifiedNotice />
      </Suspense>
      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8">{children}</main>
    </div>
  );
}
