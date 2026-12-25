"use client";

import { UnexpectedError } from "@/components/error-notice";

export default function AppError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center px-4 py-16">
      <UnexpectedError retry={retry} />
    </main>
  );
}
