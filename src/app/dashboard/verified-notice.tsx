import Link from "next/link";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { readSession } from "@/lib/session";
import { me } from "@/server/auth/accounts";
import { attempt } from "@/server/errors";

export async function VerifiedNotice() {
  await connection(); // Once per request: see requireUser.
  const token = await readSession();
  if (!token) redirect("/login?next=/dashboard");
  const user = await attempt(() => me(token)).catch((error: unknown) => {
    console.error("Could not check whether the email is confirmed:", error);
    return null;
  });
  if (user && !user.ok && user.error.status === 401) redirect("/login?next=/dashboard");
  // Only a reminder: when it cannot be checked, the page below says what is wrong.
  if (!user?.ok || user.data.email_verified) return null;

  return (
    <p className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-center text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
      Confirm your email to create events and invite staff.{" "}
      <Link href="/verify-email" className="font-medium underline underline-offset-4">
        Enter your code
      </Link>
    </p>
  );
}
