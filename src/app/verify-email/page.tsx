import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { RefusalNotice } from "@/components/error-notice";
import { readSession } from "@/lib/session";
import { me } from "@/server/auth/accounts";
import { attempt } from "@/server/errors";
import { VerifyForms } from "./verify-forms";

export const instant = false;

export const metadata: Metadata = {
  title: "Confirm your email | Gatepass",
  robots: { index: false, follow: false },
};

export default async function VerifyEmailPage() {
  await connection(); // Once per request: see requireUser.
  const token = await readSession();
  const user = token ? await attempt(() => me(token)) : null;
  if (!user || (!user.ok && user.error.status === 401)) redirect("/login?next=/verify-email");
  if (!user.ok) {
    return (
      <main className="mx-auto w-full max-w-xl flex-1 px-4 py-10">
        <RefusalNotice error={user.error} />
      </main>
    );
  }
  if (user.data.email_verified) redirect("/dashboard");

  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-4 py-16">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Check your email</h1>
        <p className="text-sm text-neutral-500">
          We sent a 6-digit code to {user.data.email}. It expires in 15 minutes.
        </p>
      </div>
      <VerifyForms />
    </main>
  );
}
