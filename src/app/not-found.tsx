import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-4 px-4 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">Not found</h1>
      <p className="text-neutral-600 dark:text-neutral-400">
        This page does not exist, or the event is not public yet.
      </p>
      <Link href="/" className="text-sm font-medium underline underline-offset-4">
        Back to Gatepass
      </Link>
    </main>
  );
}
