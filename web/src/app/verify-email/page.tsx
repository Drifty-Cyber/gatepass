import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { call, type Me } from "@/lib/organiser-api";
import { readSession } from "@/lib/session";
import { VerifyForms } from "./verify-forms";

export const instant = false;

export const metadata: Metadata = {
  title: "Confirm your email | Gatepass",
  robots: { index: false, follow: false },
};

export default async function VerifyEmailPage() {
  const token = await readSession();
  const me = token ? await call<{ data: Me }>(token, "GET", "/me") : null;
  if (!me?.ok) redirect("/login?next=/verify-email");
  if (me.data.data.email_verified) redirect("/dashboard");

  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-4 py-16">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Check your email</h1>
        <p className="text-sm text-neutral-500">
          We sent a 6-digit code to {me.data.data.email}. It expires in 15 minutes.
        </p>
      </div>
      <VerifyForms />
    </main>
  );
}
