export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-4 px-4 py-16">
      <h1 className="text-4xl font-semibold tracking-tight">Gatepass</h1>
      <p className="text-lg text-neutral-600 dark:text-neutral-400">
        Sell tickets through Paystack, email signed QR codes, and admit every
        guest exactly once, even when the venue has no signal.
      </p>
      <p className="text-sm text-neutral-500">Work in progress: milestone M0.</p>
    </main>
  );
}
