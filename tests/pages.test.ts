import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VerifiedNotice } from "@/app/dashboard/verified-notice";
import EventPage from "@/app/dashboard/events/[id]/page";
import DashboardPage from "@/app/dashboard/page";
import OrderPage from "@/app/orders/[id]/page";
import ScanEventPage from "@/app/scan/[eventId]/page";
import ScanHome from "@/app/scan/page";
import VerifyEmailPage from "@/app/verify-email/page";
import { issueToken } from "@/server/auth/sessions";
import { db, T } from "@/server/db/client";
import { sql } from "@/server/db/sql";
import { settleCancelledEvent } from "@/server/events/cancellation";
import { confirmPayment } from "@/server/payments/confirm";
import { limits, rateLimit } from "@/server/rate-limit";
import { hours, makeEvent, makeUser } from "./support/factories";
import { fakePaystack, heldOrder, startedPayment, tokenOf } from "./support/paystack";

fakePaystack();
const browser = vi.hoisted(() => ({ cookies: new Map<string, string>(), connection: Promise.resolve() }));
vi.mock("next/server", async (actual) => ({ ...(await actual<object>()), connection: () => browser.connection }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (browser.cookies.has(name) ? { name, value: browser.cookies.get(name) } : undefined) }),
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`); },
  notFound: () => { throw new Error("not found"); },
  useRouter: () => ({ refresh: () => {} }),
}));
// Drawn asynchronously, which this renderer cannot wait for.
vi.mock("@/components/ticket-qr", () => ({ TicketQr: () => null }));
vi.mock("@/lib/order-cookie", () => ({ readOrderToken: async () => browser.cookies.get("order") ?? null, rememberOrderToken: async () => {} }));

beforeEach(() => {
  browser.cookies.clear();
  browser.connection = Promise.resolve();
});
afterEach(() => vi.restoreAllMocks());

const sessionFor = async (userId: number) => (await issueToken(db, { userId, name: "web", ability: "*", expiresAt: hours(1) })).token;
const params = <K extends string>(key: K, id: number | string) => ({ params: Promise.resolve({ [key]: String(id) }), searchParams: Promise.resolve({}) }) as never;
const outcome = async (page: () => Promise<unknown>) => {
  try {
    const element = await page();
    return element === null ? "nothing" : renderToStaticMarkup(element as ReactElement);
  } catch (error) {
    return (error as Error).message;
  }
};
const pages = (eventId: number): Record<string, () => Promise<unknown>> => ({
  dashboard: () => DashboardPage(),
  event: () => EventPage(params("id", eventId)),
  "scan home": () => ScanHome(),
  "scan event": () => ScanEventPage(params("eventId", eventId)),
  "verify email": () => VerifyEmailPage(),
});

describe("signed-in pages", () => {
  it("say so when the account made too many requests, and never look signed out", async () => {
    const event = await makeEvent();
    browser.cookies.set("gp_session", await sessionFor(event.organiser_id));
    await rateLimit(...limits.account(event.organiser_id));
    await db.run(sql`UPDATE ${T.rate_limits} SET hits = 120`);

    for (const [name, page] of Object.entries(pages(event.id))) {
      const html = await outcome(page);
      expect(html, name).toContain("Too many requests");
      expect(html, name).toMatch(/Wait \d+ seconds?, then try again/);
    }
    expect(await outcome(() => VerifiedNotice())).toBe("nothing");
  });

  it("go to sign-in only when the session has ended", async () => {
    const event = await makeEvent();
    browser.cookies.set("gp_session", await sessionFor(event.organiser_id));
    await db.run(sql`UPDATE ${T.auth_tokens} SET expires_at = now() - interval '1 second'`);

    for (const [name, page] of Object.entries(pages(event.id))) expect(await outcome(page), name).toMatch(/^redirect \/login\?next=/);
    expect(await outcome(() => VerifiedNotice())).toBe("redirect /login?next=/dashboard");
  });

  it("let a failure reach the error page instead of signing the person out", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const event = await makeEvent();
    browser.cookies.set("gp_session", await sessionFor(event.organiser_id));
    vi.spyOn(db, "row").mockRejectedValue(new Error("database is down"));

    for (const [name, page] of Object.entries(pages(event.id))) expect(await outcome(page), name).toBe("database is down");
    // Only a banner: it steps aside, so the page's own message is what people see.
    expect(await outcome(() => VerifiedNotice())).toBe("nothing");
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("do nothing in the extra render Next makes for its prefetch cache", async () => {
    const { event, order } = await heldOrder();
    browser.cookies.set("gp_session", await sessionFor(event.organiser_id));
    browser.cookies.set("order", tokenOf(order));
    browser.connection = new Promise(() => {}); // What connection() is in that render.
    const reads = [vi.spyOn(db, "row"), vi.spyOn(db, "rows")];

    for (const page of [...Object.values(pages(event.id)), () => VerifiedNotice(), () => OrderPage(params("id", order.id))]) void page();
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it("still hide other people's events", async () => {
    const event = await makeEvent();
    browser.cookies.set("gp_session", await sessionFor((await makeUser()).id));
    expect(await outcome(pages(event.id).event)).toBe("not found");
    expect(await outcome(pages(event.id)["scan event"])).toBe("not found");
  });
});

it("tells the buyer and the organiser how refunds stand after a cancellation", async () => {
  const { event, order } = await heldOrder();
  const payment = await startedPayment(order);
  browser.cookies.set("gp_session", await sessionFor(event.organiser_id));
  browser.cookies.set("order", tokenOf(order));
  const orderPage = () => outcome(() => OrderPage(params("id", order.id)));
  await confirmPayment(payment.id, order.id, {
    reference: order.reference, status: "success", amountKobo: order.total_kobo, currency: "NGN", transactionId: "1", channel: "card", paidAt: new Date(),
  });
  expect(await orderPage()).toContain("Show these at the gate");

  await db.run(sql`UPDATE ${T.events} SET status = 'cancelled' WHERE id = ${event.id}`);
  const cancelled = await orderPage();
  expect(cancelled).toContain("This event was cancelled");
  expect(cancelled).not.toContain("Show these at the gate");

  await settleCancelledEvent(event.id);
  expect(await orderPage()).toContain("We are refunding you");
  expect(await outcome(pages(event.id).event)).toContain("0 refunded, 1 on the way, 0 failed.");

  await db.run(sql`UPDATE ${T.orders} SET status = 'needs_review'`);
  expect(await orderPage()).toContain("Your refund has not gone through yet");
  const dashboard = await outcome(pages(event.id).event);
  expect(dashboard).toContain("0 refunded, 0 on the way, 1 failed.");
  expect(dashboard).toContain("Try refunds again");
});

it("tells a buyer who reloads too often to wait", async () => {
  const { order } = await heldOrder();
  browser.cookies.set("order", tokenOf(order));
  await rateLimit(...limits.orderAccess("203.0.113.9"));
  await db.run(sql`UPDATE ${T.rate_limits} SET hits = 30`);
  expect(await outcome(() => OrderPage(params("id", order.id)))).toContain("Too many requests");
});

it("counts one hit for each page view, and never shares a session between views", async () => {
  const [a, b] = [await makeEvent(), await makeEvent()];
  const [tokenA, tokenB] = [await sessionFor(a.organiser_id), await sessionFor(b.organiser_id)];
  const views = [{ token: tokenA, eventId: a.id }, { token: tokenA, eventId: a.id }, { token: tokenB, eventId: b.id }];

  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--conditions=react-server", "tests/support/render-worker.ts", JSON.stringify(views)], { env: process.env });

  expect(JSON.parse(stdout)).toEqual([
    { userId: a.organiser_id, hits: 1 },
    { userId: a.organiser_id, hits: 2 },
    { userId: b.organiser_id, hits: 3 },
  ]);
});
