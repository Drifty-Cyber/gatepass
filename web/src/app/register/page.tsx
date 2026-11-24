import type { Metadata } from "next";
import Link from "next/link";
import { RegisterForm } from "./register-form";

export const metadata: Metadata = {
  title: "Create an organiser account | Gatepass",
  robots: { index: false, follow: false },
};

export default function RegisterPage() {
  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-4 py-16">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Sell tickets with Gatepass</h1>
        <p className="text-sm text-neutral-500">Create an organiser account. We will email you a code to confirm it.</p>
      </div>
      <RegisterForm />
      <p className="text-sm text-neutral-500">
        Already have an account?{" "}
        <Link href="/login?next=/dashboard" className="underline underline-offset-4">
          Sign in
        </Link>
      </p>
    </main>
  );
}
