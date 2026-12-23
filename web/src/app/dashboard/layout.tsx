import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { readSession } from "@/lib/session";
import { me } from "@/server/auth/accounts";
import { attempt } from "@/server/errors";
import { signOut } from "../login/actions";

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

async function VerifiedNotice() {
  const token = await readSession();
  if (!token) redirect("/login?next=/dashboard");
  const user = await attempt(() => me(token));
  if (!user.ok) redirect("/login?next=/dashboard");
  if (user.data.email_verified) return null;

  return (
    <p className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-center text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
      Confirm your email to create events and invite staff.{" "}
      <Link href="/verify-email" className="font-medium underline underline-offset-4">
        Enter your code
      </Link>
    </p>
  );
}
