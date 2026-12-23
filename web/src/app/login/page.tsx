import type { Metadata } from "next";
import { Suspense } from "react";
import { safeNextPath } from "@/lib/safe-path";
import { LoginForm } from "./login-form";

export const metadata: Metadata = {
  title: "Sign in | Gatepass",
  robots: { index: false, follow: false },
};

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-4 py-16">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Sign in to Gatepass</h1>
        <p className="text-sm text-neutral-500">For organisers and gate staff.</p>
      </div>
      <Suspense fallback={null}>
        <LoginWithNext searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function LoginWithNext({ searchParams }: Pick<PageProps<"/login">, "searchParams">) {
  const { next } = await searchParams;
  return <LoginForm next={safeNextPath(next)} />;
}
