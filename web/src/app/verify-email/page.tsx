import type { Metadata } from "next";
import { redirect } from "next/navigation";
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
  const token = await readSession();
  const user = token ? await attempt(() => me(token)) : null;
  if (!user?.ok) redirect("/login?next=/verify-email");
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
