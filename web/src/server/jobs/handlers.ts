import "server-only";
import { ORDER_TOKEN_CONTEXT } from "@/server/checkout/reserve";
import { config } from "@/server/config";
import { decrypt } from "@/server/crypto";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import type { JobType } from "@/server/jobs/queue";
import { sendMail } from "@/server/mail/send";
import { codeMail, invitationMail, ticketsMail } from "@/server/mail/templates";
import { submitRefund } from "@/server/payments/refunds";
import { processPaystackWebhook } from "@/server/payments/webhook";

type Payload = Record<string, unknown>;

/** Codes and invitation tokens wait in the jobs table encrypted with this context. */
export const JOB_SECRET = "jobs.payload.secret";
export const CODE_TTL_MINUTES = 15;

/**
 * Handlers may run twice (see runDueJobs), so each one either checks its state
 * first or is harmless to repeat. A repeated email is better than a lost one.
 */
export const handlers: Record<JobType, (payload: Payload) => Promise<void>> = {
  /** { user_id, code_id, secret }. A retry may come after the code ended or was replaced; then it is of no use. */
  async "mail.code"(payload) {
    const user = await db.row<{ email: string }>(sql`
      SELECT u.email FROM ${T.users} u JOIN ${T.email_verification_codes} c ON c.user_id = u.id
      WHERE u.id = ${payload.user_id} AND c.id = ${payload.code_id} AND u.email_verified_at IS NULL AND c.consumed_at IS NULL AND c.expires_at > now()`);
    if (user) await sendMail(codeMail(user.email, decrypt(String(payload.secret), JOB_SECRET), CODE_TTL_MINUTES));
  },

  /** { invitation_id, secret } */
  async "mail.invitation"(payload) {
    const invitation = await db.row<{ email: string; role: string; expires_at: Date; title: string; venue_name: string }>(sql`
      SELECT i.email, i.role, i.expires_at, e.title, e.venue_name
      FROM ${T.staff_invitations} i JOIN ${T.events} e ON e.id = i.event_id
      WHERE i.id = ${payload.invitation_id} AND i.revoked_at IS NULL AND i.accepted_at IS NULL`);
    if (!invitation) return;
    await sendMail(
      invitationMail({
        to: invitation.email,
        eventTitle: invitation.title,
        venue: invitation.venue_name,
        role: invitation.role,
        expiresAt: invitation.expires_at,
        // In the fragment: browsers never send it to a server, so it is not logged.
        acceptUrl: `${config.appUrl()}/invitations/accept#t=${decrypt(String(payload.secret), JOB_SECRET)}`,
      }),
    );
  },

  /** { order_id } */
  async "mail.tickets"(payload) {
    const order = await db.row<{
      id: string; reference: string; buyer_name: string; buyer_email: string; access_token: string;
      title: string; venue_name: string; starts_at: Date; timezone: string;
    }>(sql`
      SELECT o.id, o.reference, o.buyer_name, o.buyer_email, o.access_token, e.title, e.venue_name, e.starts_at, e.timezone
      FROM ${T.orders} o JOIN ${T.events} e ON e.id = o.event_id WHERE o.id = ${payload.order_id} AND o.status = 'paid'`);
    if (!order) return;
    const counts = await db.rows<{ name: string; count: number }>(sql`
      SELECT t.name, count(*) AS count FROM ${T.tickets} k JOIN ${T.ticket_types} t ON t.id = k.ticket_type_id
      WHERE k.order_id = ${order.id} GROUP BY t.id, t.name ORDER BY t.id`);
    await sendMail(
      ticketsMail({
        to: order.buyer_email,
        buyerName: order.buyer_name,
        reference: order.reference,
        eventTitle: order.title,
        venue: order.venue_name,
        startsAt: order.starts_at,
        timezone: order.timezone,
        counts,
        claimUrl: `${config.appUrl()}/orders/${order.id}/claim#t=${decrypt(order.access_token, ORDER_TOKEN_CONTEXT)}`,
      }),
    );
  },

  /** { webhook_event_id } */
  "webhook.paystack": (payload) => processPaystackWebhook(Number(payload.webhook_event_id)),

  /** { refund_id } */
  "refund.submit": (payload) => submitRefund(Number(payload.refund_id)),
};
