import "server-only";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import nodemailer, { type Transporter } from "nodemailer";
import { config, isProduction } from "@/server/config";

export type Mail = { to: string; subject: string; html: string; text: string };

let transport: { url: string; mailer: Transporter } | undefined;

/**
 * Sends through SMTP_URL. Without one, a development machine writes the mail
 * to web/.mail (gitignored), and production refuses, so nothing is lost silently.
 */
export async function sendMail(mail: Mail): Promise<void> {
  const { smtpUrl, from } = config.mail();
  if (!smtpUrl) {
    if (isProduction()) throw new Error("SMTP_URL is not set, so email cannot be sent.");
    if (process.env.NODE_ENV === "test") return;
    const dir = path.join(process.cwd(), ".mail");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${Date.now()}.txt`), `To: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`);
    return;
  }
  if (transport?.url !== smtpUrl) {
    transport = {
      url: smtpUrl,
      mailer: nodemailer.createTransport({ url: smtpUrl, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000, disableFileAccess: true, disableUrlAccess: true } as never),
    };
  }
  await transport.mailer.sendMail({ from, ...mail });
}
