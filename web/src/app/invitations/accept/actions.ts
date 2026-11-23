"use server";

import { acceptInvitation } from "@/lib/api";
import { readSession } from "@/lib/session";

export type AcceptResult =
  | { status: "accepted"; eventTitle: string; role: string }
  | { status: "signed_out" }
  | { status: "error"; message: string };

export async function accept(invitationToken: string): Promise<AcceptResult> {
  if (!/^[a-f0-9]{64}$/.test(invitationToken)) {
    return { status: "error", message: "This invitation link is incomplete. Open it again from the email." };
  }

  const session = await readSession();
  if (!session) {
    return { status: "signed_out" };
  }

  const result = await acceptInvitation(session, invitationToken);
  if (result.ok) {
    return { status: "accepted", eventTitle: result.eventTitle, role: result.role };
  }

  return result.error.status === 401 ? { status: "signed_out" } : { status: "error", message: result.error.message };
}
