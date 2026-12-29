import "server-only";
import type { Mail } from "@/server/mail/send";

const escape = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

type Block = { p: string } | { code: string } | { button: string; url: string } | { rows: [string, string][] };

/** Builds the HTML and plain text versions together, escaping every value. */
function compose(to: string, subject: string, heading: string, blocks: Block[]): Mail {
  const html = blocks.map((block) => {
    if ("p" in block) return `<p style="margin:0 0 16px">${escape(block.p)}</p>`;
    if ("code" in block) return `<p style="margin:0 0 16px;font-size:28px;letter-spacing:6px;font-weight:700">${escape(block.code)}</p>`;
    if ("button" in block) {
      return `<p style="margin:24px 0"><a href="${escape(block.url)}" style="background:#18181b;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">${escape(block.button)}</a></p>`;
    }
    return `<table style="margin:0 0 16px;border-collapse:collapse">${block.rows
      .map(([left, right]) => `<tr><td style="padding:4px 24px 4px 0">${escape(left)}</td><td style="padding:4px 0">${escape(right)}</td></tr>`)
      .join("")}</table>`;
  });
  const text = blocks.map((block) => {
    if ("p" in block) return block.p;
    if ("code" in block) return block.code;
    if ("button" in block) return `${block.button}: ${block.url}`;
    return block.rows.map(([left, right]) => `${left}: ${right}`).join("\n");
  });
  return {
    to,
    subject,
    html: `<!doctype html><html lang="en"><body style="margin:0;padding:32px 16px;background:#f4f4f5;font-family:system-ui,sans-serif;color:#18181b"><div style="max-width:560px;margin:auto;background:#fff;border-radius:12px;padding:32px"><h1 style="font-size:20px;margin:0 0 16px">${escape(heading)}</h1>${html.join("")}<p style="margin:24px 0 0;color:#71717a">Gatepass</p></div></body></html>`,
    text: [heading, ...text, "Gatepass"].join("\n\n"),
  };
}

export const codeMail = (to: string, code: string, minutes: number): Mail =>
  compose(to, `Your Gatepass code: ${code}`, "Confirm your email", [
    { p: "Enter this code in Gatepass to confirm your email address:" },
    { code },
    { p: `It expires in ${minutes} minutes. If you did not create a Gatepass account, ignore this email; nobody can use it without the code.` },
  ]);

export const invitationMail = (input: { to: string; eventTitle: string; venue: string; role: string; expiresAt: Date; acceptUrl: string }): Mail =>
  compose(input.to, "You have been invited to work an event on Gatepass", `Join the team for ${input.eventTitle}`, [
    { p: `You have been invited as a ${input.role} for ${input.eventTitle} at ${input.venue}.` },
    {
      p: `Sign in (or create an account) with ${input.to}, then accept below. The link expires on ${new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "Africa/Lagos" }).format(input.expiresAt)} and works once.`,
    },
    { button: "Accept invitation", url: input.acceptUrl },
    { p: "If you were not expecting this, you can ignore this email." },
  ]);

export const ticketsMail = (input: {
  to: string;
  buyerName: string;
  reference: string;
  eventTitle: string;
  venue: string;
  startsAt: Date;
  timezone: string;
  counts: { name: string; count: number }[];
  claimUrl: string;
}): Mail =>
  compose(input.to, `Your tickets for ${input.eventTitle}`, `You're going to ${input.eventTitle}`, [
    { p: `Hi ${input.buyerName}, thanks for your order ${input.reference}.` },
    {
      rows: [
        ["When", new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: input.timezone }).format(input.startsAt)],
        ["Where", input.venue],
        ...input.counts.map(({ name, count }): [string, string] => [name, String(count)]),
      ],
    },
    { button: "View your tickets", url: input.claimUrl },
    { p: "Each ticket admits one person once. Do not share your QR codes." },
  ]);

export const cancelledMail = (input: {
  to: string;
  buyerName: string;
  reference: string;
  eventTitle: string;
  startsAt: Date;
  timezone: string;
  /** What is being paid back, or null for free tickets. */
  refund: string | null;
  claimUrl: string;
}): Mail =>
  compose(input.to, `Cancelled: ${input.eventTitle}`, `${input.eventTitle} has been cancelled`, [
    {
      p: `Hi ${input.buyerName}, the organiser has cancelled this event, planned for ${new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: input.timezone }).format(input.startsAt)}. The tickets in your order ${input.reference} can no longer be used.`,
    },
    {
      p: input.refund
        ? `You are getting a full refund of ${input.refund} to the card or account you paid with. You do not need to do anything. Paystack usually completes it within a few working days.`
        : "Your tickets were free, so there is nothing to refund.",
    },
    { button: "View your order", url: input.claimUrl },
  ]);
